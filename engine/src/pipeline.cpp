// ============================================================================
// TaskPipeline：大目录处理的核心流水线
//
// 设计目标：500GB/百万文件也不能把目录或任务一次性读进内存。
//
// 数据流：
//   Scan() 流式扫描 -> file_queue_/archive_queue_ -> 工作线程
//   -> ProcessFileCopy/ProcessArchive -> 结果回到 Job 计数
//
// 并发控制：
//   - 文件线程池与压缩包线程池分离
//   - CapacityGate 用“在途字节数”限制内存/磁盘压力
//   - queueCapacity 限制待处理文件数量
//   - 每个任务一个 Job，进度/失败/跳过实时上报
//
// 失败策略：
//   - 普通 I/O 错误按 retry_count 重试
//   - 明文头校验失败不可重试（输入不是明文，重试不会改变）
// ============================================================================
#include "pipeline.h"
#include "file_processor.h"
#include "logger.h"
#include "util.h"

#include <algorithm>
#include <chrono>
#include <thread>

namespace fu {

namespace {

std::wstring ThreadName(bool archive) {
    return archive ? L"FileUpdate-Archive" : L"FileUpdate-Worker";
}

// 明文校验失败属于“输入根本不是明文”，重试不会改变结果，立即失败。
bool IsPlaintextTrustFailure(const std::wstring& message) {
    return message.find(L"文件头") != std::wstring::npos ||
           message.find(L"明文") != std::wstring::npos ||
           message.find(L"全零") != std::wstring::npos ||
           message.find(L"OLE") != std::wstring::npos;
}

} // namespace

bool TaskPipeline::CapacityGate::Reserve(uint64_t bytes, const std::atomic<bool>& stopping) {
    std::unique_lock<std::mutex> lock(mutex_);
    while (!stopping.load(std::memory_order_relaxed)) {
        if (outstanding_ == 0 || bytes == 0 || outstanding_ + bytes <= limit_) {
            outstanding_ += bytes;
            return true;
        }
        cv_.wait_for(lock, std::chrono::milliseconds(200));
    }
    return false;
}

void TaskPipeline::CapacityGate::Release(uint64_t bytes) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        outstanding_ = outstanding_ >= bytes ? outstanding_ - bytes : 0;
    }
    cv_.notify_all();
}

void TaskPipeline::CapacityGate::Wake() {
    cv_.notify_all();
}

uint64_t TaskPipeline::CapacityGate::Outstanding() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return outstanding_;
}

TaskPipeline::TaskPipeline(const Config& config,
                           const std::wstring& data_dir,
                           Job& job,
                           const fs::path& source_root,
                           const fs::path& output_root,
                           PipelineOptions options)
    : config_(config),
      data_dir_(data_dir),
      job_(job),
      source_root_(source_root),
      output_root_(output_root),
      options_(options) {}

TaskPipeline::~TaskPipeline() {
    Stop();
}

bool TaskPipeline::Start(std::wstring* error) {
    if (started_) {
        return true;
    }
    if (!PathExists(source_root_)) {
        if (error) *error = L"源路径不存在：" + source_root_.wstring();
        return false;
    }
    resume_ = std::make_unique<ResumeStore>(data_dir_,
                                            job_.Mode(),
                                            source_root_,
                                            options_.inplace ? source_root_ : output_root_,
                                            options_.reset_resume);
    job_.SetResumeCount(resume_->Count());
    gate_ = std::make_unique<CapacityGate>(
        static_cast<uint64_t>(std::max<int64_t>(64LL * 1024 * 1024, config_.inflight_bytes)));

    const int regular_count = std::max(1, config_.file_workers);
    const int archive_count = options_.include_archives ? std::max(1, config_.archive_workers) : 0;
    workers_.reserve(static_cast<size_t>(regular_count + archive_count));
    for (int index = 0; index < regular_count; ++index) {
        workers_.emplace_back([this]() { WorkerLoop(false); });
    }
    for (int index = 0; index < archive_count; ++index) {
        workers_.emplace_back([this]() { WorkerLoop(true); });
    }
    started_ = true;
    return true;
}

bool TaskPipeline::ShouldSkipName(const std::wstring& name) const {
    if (name == L"." || name == L"..") {
        return true;
    }
    if (IEquals(name, L".fileupdate-staging") || IEquals(name, L".update-staging") ||
        IEquals(name, L".inplace") || IEquals(name, L".fileupdate_meta") ||
        IEquals(name, L"$RECYCLE.BIN") || IEquals(name, L"System Volume Information") ||
        IEquals(name, L"Recovery") || IEquals(name, L"Config.Msi") ||
        IEquals(name, L"$WinREAgent") || IEquals(name, L"Windows.old")) {
        return true;
    }
    if (StartsWithI(name, L".fu-") || EndsWithI(name, L".fu-tmp") ||
        EndsWithI(name, L".fu-backup") || StartsWithI(name, L"~$")) {
        return true;
    }
    return false;
}

fs::path TaskPipeline::BuildTarget(const fs::path& source, const fs::path& relative) const {
    if (options_.inplace) {
        return source;
    }
    return output_root_ / relative;
}

fs::path TaskPipeline::ArchiveOutputFor(const fs::path& source,
                                        const fs::path& target,
                                        bool* fallback) const {
    ArchiveOptions archive_options;
    archive_options.tool_7z = Wide(config_.resolved_7z);
    archive_options.tool_rar = Wide(config_.resolved_rar);
    archive_options.inplace = options_.inplace;
    archive_options.rar_fallback_zip = true;
    return ResolveArchiveTarget(source, target, archive_options, fallback);
}

bool TaskPipeline::AlreadyCompleted(const fs::path& source,
                                    const fs::path& target,
                                    uint64_t hash,
                                    bool archive) const {
    if (!resume_ || !resume_->Contains(hash)) {
        return false;
    }
    if (options_.inplace) {
        if (options_.content_check) {
            std::wstring content_error;
            return ValidatePlaintextFile(target, &content_error, &target);
        }
        return true;
    }
    if (archive) {
        if (options_.keep_archive_folder) {
            fs::path folder = target;
            folder.replace_extension();
            return DirectoryExists(folder);
        }
        return FileExists(target);
    }
    if (!FileExists(target)) {
        return false;
    }
    if (options_.content_check) {
        std::wstring content_error;
        return ValidatePlaintextFile(target, &content_error);
    }
    return true;
}

bool TaskPipeline::SubmitTask(Task task, std::wstring* error) {
    if (stopping_.load(std::memory_order_relaxed) || job_.CancelRequested()) {
        return false;
    }
    const std::wstring key = PathKey(task.source);
    {
        std::lock_guard<std::mutex> lock(queue_mutex_);
        if (active_paths_.find(key) != active_paths_.end()) {
            return true;
        }
        active_paths_.insert(key);
    }
    if (!gate_->Reserve(task.size, stopping_)) {
        std::lock_guard<std::mutex> lock(queue_mutex_);
        active_paths_.erase(key);
        return false;
    }

    {
        std::unique_lock<std::mutex> lock(queue_mutex_);
        while (!stopping_.load(std::memory_order_relaxed) &&
               file_queue_.size() + archive_queue_.size() >=
                   static_cast<size_t>(std::max(64, config_.queue_capacity))) {
            queue_cv_.wait_for(lock, std::chrono::milliseconds(200));
        }
        if (stopping_.load(std::memory_order_relaxed)) {
            active_paths_.erase(key);
            lock.unlock();
            gate_->Release(task.size);
            return false;
        }
        if (task.archive && options_.include_archives) {
            archive_queue_.push_back(std::move(task));
        } else {
            file_queue_.push_back(std::move(task));
        }
        job_.SetQueueDepth(file_queue_.size() + archive_queue_.size());
    }
    queue_cv_.notify_all();
    (void)error;
    return true;
}

void TaskPipeline::MarkCurrent(const fs::path& path) {
    job_.SetCurrent(path);
}

bool TaskPipeline::ProcessSingleFile(Task& task) {
    FileProcessOptions file_options{
        options_.preserve_timestamps,
        options_.skip_existing,
        options_.verify_hash,
        options_.backup_before_replace,
        options_.content_check
    };
    if (config_.trusted_reader_ready) {
        file_options.trusted_reader_java = Wide(config_.resolved_java);
        file_options.trusted_reader_class_dir = Wide(config_.trusted_reader_class_dir);
    }
    const auto progress = [this](uint64_t bytes) { job_.AddDoneBytes(bytes); };
    const auto cancelled = [this]() {
        return stopping_.load(std::memory_order_relaxed) || job_.CancelRequested();
    };

    FileProcessResult result;
    for (int attempt = 0; attempt <= options_.retry_count; ++attempt) {
        if (cancelled()) {
            return false;
        }
        if (options_.inplace) {
            result = ProcessFileInPlace(task.source, file_options, progress, cancelled);
        } else {
            result = ProcessFileCopy(task.source, task.target, file_options, progress, cancelled);
        }
        if (result.ok || cancelled()) {
            break;
        }
        if (!result.retryable || IsPlaintextTrustFailure(result.message)) {
            Logger::Instance().Warn("[file] 明文校验失败，不重试：" +
                                        Utf8(task.source.filename().wstring()) + "，" +
                                        Utf8(result.message),
                                    job_.Id());
            break;
        }
        Logger::Instance().Warn("[file] 处理失败，第 " + std::to_string(attempt + 1) + " 次：" +
                                    Utf8(task.source.wstring()) + "，" + Utf8(result.message),
                                job_.Id());
        if (attempt < options_.retry_count) {
            std::this_thread::sleep_for(std::chrono::milliseconds(300 * (attempt + 1)));
        }
    }

    if (!result.ok) {
        if (!cancelled()) {
            if (result.invalid_source) {
                // 源文件头损坏：不是绿盾读取失败，也不应生成坏输出。
                // 跳过并记录完整路径，任务最终显示 completed_with_warnings。
                job_.AddSkipped();
                job_.AddDoneBytes(task.size);
                job_.AddWarning(task.source.wstring(), result.message,
                                result.validation_head, task.size);
                Logger::Instance().Warn("[file] 跳过损坏源文件：" + Utf8(task.source.wstring()) +
                                            "，原因：" + Utf8(result.message) +
                                            "，head=" + Utf8(result.validation_head),
                                        job_.Id());
                return true;
            }
            job_.AddFailed();
            Logger::Instance().Error("[file] 放弃处理：" + Utf8(task.source.wstring()) +
                                         "，原因：" + Utf8(result.message),
                                     job_.Id());
        }
        return false;
    }
    if (result.skipped) {
        job_.AddSkipped();
        job_.AddDoneBytes(task.size);
        if (Logger::Instance().DebugEnabled()) {
            Logger::Instance().Debug("[file] 跳过未变化：" + Utf8(task.source.wstring()), job_.Id());
        }
    } else {
        job_.AddCompleted();
        if (Logger::Instance().DebugEnabled()) {
            Logger::Instance().Debug("[file] 完成：" + Utf8(task.source.wstring()) +
                                         " -> " + Utf8(task.target.wstring()),
                                     job_.Id());
        }
    }

    if (resume_) {
        uint64_t size = 0;
        int64_t mtime = 0;
        if (GetFileStat(task.source, size, mtime)) {
            resume_->Add(ResumeHash(task.source, size, mtime));
        } else {
            resume_->Add(task.resume_hash);
        }
    }
    return true;
}

bool TaskPipeline::ProcessArchiveTask(Task& task) {
    // 1.0.23：工具在任务开始后可能被替换（自定义安装根/可写目录），执行前
    // 必须再次按 SHA-256 基线 + 7z.dll 依赖 + 目录 ACL 复核（P1-3）。
    {
        std::wstring tool_error;
        const bool has_7z = !config_.resolved_7z.empty();
        const bool has_rar = !config_.resolved_rar.empty();
        if ((has_7z && !VerifyTrustedToolForExecution(Wide(config_.resolved_7z), L"7z.exe",
                                                      &tool_error)) ||
            (has_rar && !VerifyTrustedToolForExecution(Wide(config_.resolved_rar), L"Rar.exe",
                                                       &tool_error))) {
            job_.AddFailed();
            Logger::Instance().Error("[archive] 归档工具未通过执行前校验，拒绝执行：" +
                                         Utf8(tool_error),
                                     job_.Id());
            return false;
        }
    }
    ArchiveOptions archive_options;
    archive_options.tool_7z = Wide(config_.resolved_7z);
    archive_options.tool_rar = Wide(config_.resolved_rar);
    archive_options.temp_root = Wide(config_.temp_dir);
    archive_options.nested = options_.archive_nested;
    archive_options.keep_folder = options_.keep_archive_folder;
    archive_options.preserve_timestamps = options_.preserve_timestamps;
    archive_options.inplace = options_.inplace;
    archive_options.rar_fallback_zip = true;
    archive_options.min_free_space_mb = options_.min_free_space_mb;
    archive_options.job_id = job_.Id();
    if (config_.trusted_reader_ready) {
        archive_options.trusted_reader_java = Wide(config_.resolved_java);
        archive_options.trusted_reader_class_dir = Wide(config_.trusted_reader_class_dir);
    }

    const auto cancelled = [this]() {
        return stopping_.load(std::memory_order_relaxed) || job_.CancelRequested();
    };

    ArchiveResult result;
    for (int attempt = 0; attempt <= options_.retry_count; ++attempt) {
        if (cancelled()) {
            return false;
        }
        result = ProcessArchive(task.source, task.target, archive_options, nullptr, cancelled);
        if (result.ok || cancelled()) {
            break;
        }
        if (!result.retryable || IsPlaintextTrustFailure(result.message)) {
            Logger::Instance().Warn("[archive] 包内文件非明文，不重试：" +
                                        Utf8(task.source.filename().wstring()) + "，" +
                                        Utf8(result.message),
                                    job_.Id());
            break;
        }
        Logger::Instance().Warn("[archive] 处理失败，第 " + std::to_string(attempt + 1) + " 次：" +
                                    Utf8(task.source.wstring()) + "，" + Utf8(result.message),
                                job_.Id());
        if (attempt < options_.retry_count) {
            std::this_thread::sleep_for(std::chrono::milliseconds(500 * (attempt + 1)));
        }
    }

    if (!result.ok) {
        if (!cancelled()) {
            if (result.invalid_source) {
                // 文件头无效的 ZIP/RAR/7Z：与损坏 xlsx 语义一致，跳过 + 警告，
                // 不生成输出；任务最终显示 completed_with_warnings。
                job_.AddSkipped();
                job_.AddDoneBytes(task.size);
                job_.AddWarning(task.source.wstring(), result.message, std::wstring(), task.size);
                Logger::Instance().Warn("[archive] 跳过损坏压缩包：" + Utf8(task.source.wstring()) +
                                            "，原因：" + Utf8(result.message),
                                        job_.Id());
                return true;
            }
            job_.AddFailed();
            Logger::Instance().Error("[archive] 放弃处理：" + Utf8(task.source.wstring()) +
                                         "，原因：" + Utf8(result.message),
                                     job_.Id());
        }
        return false;
    }
    job_.AddCompleted();
    job_.AddDoneBytes(result.bytes);
    if (resume_) {
        uint64_t size = 0;
        int64_t mtime = 0;
        if (GetFileStat(task.source, size, mtime)) {
            resume_->Add(ResumeHash(task.source, size, mtime));
        }
    }
    if (result.format_fallback) {
        Logger::Instance().Warn("[archive] 已使用 ZIP 替代 RAR 输出：" +
                                    Utf8(result.output.wstring()),
                                job_.Id());
    }
    return true;
}

bool TaskPipeline::ProcessTask(Task& task) {
    MarkCurrent(task.source);
    job_.SetStage(task.archive ? "压缩包处理" : (options_.inplace ? "原地下载" : "复制下载"));
    if (task.archive && options_.include_archives) {
        return ProcessArchiveTask(task);
    }
    return ProcessSingleFile(task);
}

void TaskPipeline::WorkerLoop(bool archive_worker) {
    if (archive_worker) {
        SetThreadDescription(GetCurrentThread(), ThreadName(true).c_str());
    } else {
        SetThreadDescription(GetCurrentThread(), ThreadName(false).c_str());
    }
    while (true) {
        Task task;
        bool has_task = false;
        {
            std::unique_lock<std::mutex> lock(queue_mutex_);
            if (archive_worker) {
                queue_cv_.wait(lock, [this]() {
                    return stopping_.load(std::memory_order_relaxed) || closing_ ||
                           !archive_queue_.empty();
                });
                if (!archive_queue_.empty()) {
                    task = std::move(archive_queue_.front());
                    archive_queue_.pop_front();
                    has_task = true;
                }
            } else {
                queue_cv_.wait(lock, [this]() {
                    return stopping_.load(std::memory_order_relaxed) || closing_ ||
                           !file_queue_.empty();
                });
                if (!file_queue_.empty()) {
                    task = std::move(file_queue_.front());
                    file_queue_.pop_front();
                    has_task = true;
                }
            }
            job_.SetQueueDepth(file_queue_.size() + archive_queue_.size());
            if (!has_task && (stopping_.load(std::memory_order_relaxed) || closing_)) {
                break;
            }
        }
        if (!has_task) {
            continue;
        }
        queue_cv_.notify_all();
        ProcessTask(task);
        {
            std::lock_guard<std::mutex> lock(queue_mutex_);
            active_paths_.erase(PathKey(task.source));
        }
        gate_->Release(task.size);
        queue_cv_.notify_all();
    }
}

bool TaskPipeline::SubmitEvent(const fs::path& path, std::wstring* error) {
    if (stopping_.load(std::memory_order_relaxed) || job_.CancelRequested()) {
        return false;
    }
    if (!PathExists(path)) {
        return false;
    }
    if (IsReparsePoint(path)) {
        return false;
    }
    if (output_root_.empty() == false && !options_.inplace && IsSubPath(path, output_root_)) {
        return false;
    }
    std::error_code ec;
    fs::path relative = fs::relative(path, source_root_, ec);
    if (ec || relative.empty() || relative.native().rfind(L"..", 0) == 0) {
        return false;
    }
    if (ShouldSkipName(path.filename().wstring())) {
        return false;
    }
    if (DirectoryExists(path)) {
        if (!options_.inplace) {
            const fs::path target = output_root_ / relative;
            std::wstring mkdir_error;
            if (!EnsureDirectory(target, &mkdir_error)) {
                Logger::Instance().Warn("[watch] 无法创建目标目录：" + Utf8(target.wstring()) +
                                            "，" + Utf8(mkdir_error),
                                        job_.Id());
            }
        }
        return true;
    }
    if (!FileExists(path)) {
        return false;
    }
    uint64_t size = 0;
    int64_t mtime = 0;
    if (!GetFileStat(path, size, mtime)) {
        return false;
    }
    const bool archive = options_.include_archives && IsArchiveFile(path);
    fs::path target = BuildTarget(path, relative);
    if (archive) {
        target = ArchiveOutputFor(path, target, nullptr);
    }
    const uint64_t hash = ResumeHash(path, size, mtime);
    job_.AddDiscovered();
    job_.AddTotalBytes(size);
    if (AlreadyCompleted(path, target, hash, archive)) {
        job_.AddSkipped();
        job_.AddDoneBytes(size);
        return true;
    }
    if (!options_.inplace && options_.skip_existing && !archive && FileExists(target) &&
        OutputLooksCurrent(path, target, options_.verify_hash)) {
        job_.AddSkipped();
        job_.AddDoneBytes(size);
        if (resume_) {
            resume_->Add(hash);
        }
        return true;
    }
    Task task;
    task.source = path;
    task.target = target;
    task.size = size;
    task.resume_hash = hash;
    task.archive = archive;
    return SubmitTask(std::move(task), error);
}

bool TaskPipeline::SubmitDirect(const fs::path& source, const fs::path& target_input, std::wstring* error) {
    if (stopping_.load(std::memory_order_relaxed) || job_.CancelRequested()) {
        return false;
    }
    if (!FileExists(source)) {
        if (error) *error = L"文件不存在：" + source.wstring();
        return false;
    }
    uint64_t size = 0;
    int64_t mtime = 0;
    if (!GetFileStat(source, size, mtime)) {
        if (error) *error = L"无法读取文件属性：" + source.wstring();
        return false;
    }
    const bool archive = options_.include_archives && IsArchiveFile(source);
    fs::path target = options_.inplace ? source : target_input;
    if (archive) {
        target = ArchiveOutputFor(source, target, nullptr);
    }
    const uint64_t hash = ResumeHash(source, size, mtime);
    job_.AddDiscovered();
    job_.AddTotalBytes(size);
    if (AlreadyCompleted(source, target, hash, archive)) {
        job_.AddSkipped();
        job_.AddDoneBytes(size);
        return true;
    }
    if (!options_.inplace && options_.skip_existing && !archive && FileExists(target) &&
        OutputLooksCurrent(source, target, options_.verify_hash)) {
        job_.AddSkipped();
        job_.AddDoneBytes(size);
        if (resume_) {
            resume_->Add(hash);
        }
        return true;
    }
    Task task;
    task.source = source;
    task.target = target;
    task.size = size;
    task.resume_hash = hash;
    task.archive = archive;
    return SubmitTask(std::move(task), error);
}

bool TaskPipeline::Scan(std::wstring* error) {
    if (stopping_.load(std::memory_order_relaxed)) {
        return false;
    }
    const fs::path root = fs::path(NormalizeAbsolute(source_root_));
    if (!PathExists(root)) {
        if (error) *error = L"源路径不存在：" + root.wstring();
        return false;
    }
    job_.SetStage("扫描目录");
    if (FileExists(root)) {
        const fs::path target = options_.inplace ? root : output_root_ / root.filename();
        uint64_t size = 0;
        int64_t mtime = 0;
        if (!GetFileStat(root, size, mtime)) {
            if (error) *error = L"无法读取源文件";
            return false;
        }
        const bool archive = options_.include_archives && IsArchiveFile(root);
        fs::path actual_target = archive ? ArchiveOutputFor(root, target, nullptr) : target;
        const uint64_t hash = ResumeHash(root, size, mtime);
        job_.AddDiscovered();
        job_.AddTotalBytes(size);
        if (AlreadyCompleted(root, actual_target, hash, archive)) {
            job_.AddSkipped();
            job_.AddDoneBytes(size);
            return true;
        }
        Task task{root, actual_target, size, hash, archive};
        return SubmitTask(std::move(task), error);
    }

    if (!options_.inplace) {
        if (!EnsureDirectory(output_root_, error)) {
            return false;
        }
    }

    struct ScanItem {
        fs::path source;
        fs::path relative;
    };
    std::vector<ScanItem> stack;
    stack.push_back({root, fs::path()});
    uint64_t scanned_files = 0;
    uint64_t scanned_bytes = 0;

    while (!stack.empty()) {
        if (stopping_.load(std::memory_order_relaxed) || job_.CancelRequested()) {
            return false;
        }
        ScanItem item = std::move(stack.back());
        stack.pop_back();
        const std::wstring pattern = ExtendedPath(item.source) + L"\\*";
        WIN32_FIND_DATAW data{};
        HANDLE find = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &data,
                                       FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
        if (find == INVALID_HANDLE_VALUE) {
            Logger::Instance().Warn("[scan] 无法读取目录：" + Utf8(item.source.wstring()), job_.Id());
            continue;
        }
        do {
            if (stopping_.load(std::memory_order_relaxed) || job_.CancelRequested()) {
                break;
            }
            const std::wstring name = data.cFileName;
            if (ShouldSkipName(name)) {
                continue;
            }
            if (data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT) {
                continue;
            }
            const fs::path child_source = item.source / name;
            const fs::path child_relative = item.relative / name;
            if (output_root_.empty() == false && !options_.inplace &&
                IsSubPath(child_source, output_root_)) {
                continue;
            }
            if (data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) {
                if (!options_.inplace) {
                    const fs::path target_dir = output_root_ / child_relative;
                    std::wstring mkdir_error;
                    if (!EnsureDirectory(target_dir, &mkdir_error)) {
                        Logger::Instance().Warn("[scan] 创建目录失败：" + Utf8(target_dir.wstring()) +
                                                    "，" + Utf8(mkdir_error),
                                                job_.Id());
                        continue;
                    }
                }
                stack.push_back({child_source, child_relative});
                continue;
            }

            uint64_t size = 0;
            int64_t mtime = 0;
            if (!GetFileStat(child_source, size, mtime)) {
                continue;
            }
            const bool archive = options_.include_archives && IsArchiveFile(child_source);
            fs::path target = BuildTarget(child_source, child_relative);
            if (archive) {
                target = ArchiveOutputFor(child_source, target, nullptr);
            }
            const uint64_t hash = ResumeHash(child_source, size, mtime);
            job_.AddDiscovered();
            job_.AddTotalBytes(size);
            ++scanned_files;
            scanned_bytes += size;

            if (AlreadyCompleted(child_source, target, hash, archive)) {
                job_.AddSkipped();
                job_.AddDoneBytes(size);
                continue;
            }
            if (!options_.inplace && options_.skip_existing && !archive && FileExists(target) &&
                OutputLooksCurrent(child_source, target, options_.verify_hash)) {
                job_.AddSkipped();
                job_.AddDoneBytes(size);
                if (resume_) {
                    resume_->Add(hash);
                }
                continue;
            }
            Task task;
            task.source = child_source;
            task.target = target;
            task.size = size;
            task.resume_hash = hash;
            task.archive = archive;
            if (!SubmitTask(std::move(task), error)) {
                FindClose(find);
                return false;
            }
            if (scanned_files % 10000 == 0) {
                Logger::Instance().Info("[scan] 已发现 " + std::to_string(scanned_files) +
                                            " 个文件，" + FormatBytes(scanned_bytes),
                                        job_.Id());
            }
        } while (FindNextFileW(find, &data));
        FindClose(find);
    }
    job_.SetStage("等待队列完成");
    Logger::Instance().Info("[scan] 扫描完成，共发现 " + std::to_string(scanned_files) +
                                " 个文件，" + FormatBytes(scanned_bytes),
                            job_.Id());
    return true;
}

void TaskPipeline::Finish(std::wstring* error) {
    if (!started_) {
        return;
    }
    {
        std::lock_guard<std::mutex> lock(queue_mutex_);
        closing_ = true;
    }
    queue_cv_.notify_all();
    for (auto& worker : workers_) {
        if (worker.joinable()) {
            worker.join();
        }
    }
    workers_.clear();
    if (resume_) {
        resume_->Flush();
    }
    started_ = false;
    (void)error;
}

void TaskPipeline::Stop() {
    if (!started_) {
        if (resume_) {
            resume_->Flush();
        }
        return;
    }
    stopping_.store(true, std::memory_order_relaxed);
    job_.RequestCancel();
    {
        std::lock_guard<std::mutex> lock(queue_mutex_);
        closing_ = true;
        for (auto& task : file_queue_) {
            gate_->Release(task.size);
        }
        for (auto& task : archive_queue_) {
            gate_->Release(task.size);
        }
        file_queue_.clear();
        archive_queue_.clear();
        job_.SetQueueDepth(0);
    }
    if (gate_) {
        gate_->Wake();
    }
    queue_cv_.notify_all();
    for (auto& worker : workers_) {
        if (worker.joinable()) {
            worker.join();
        }
    }
    workers_.clear();
    if (resume_) {
        resume_->Flush();
    }
    started_ = false;
}

} // namespace fu
