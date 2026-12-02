// ============================================================================
// Engine：C++ 引擎的“总调度器”
//
// 本地模式：main.cpp 读取 stdin 的 JSON Lines，交给 Engine::Handle。
// 服务模式：service_pipe.cpp 读取命名管道，交给同一个 Engine::Handle。
//
// 这里不直接做文件 I/O，而是负责：
//   1. 命令分发（get_state/start_job/start_watch/update_config/...）
//   2. 保存配置、历史、日志
//   3. 创建并持有 TaskPipeline / WatchService
//   4. 通过 Emit 把 ready/state/job/log 事件广播给所有客户端
//
// 关键理解：Engine 是单例语义，但桌面端和服务端各自持有一个实例；
// 二者不会同时处理同一批文件，而是由桌面端检测到服务后只连接服务。
// ============================================================================
#include "engine.h"
#include "file_processor.h"
#include "logger.h"
#include "util.h"

#include <algorithm>
#include <chrono>
#include <fstream>
#include <set>
#include <thread>

#pragma comment(lib, "PowrProf.lib")

namespace fu {

namespace {
constexpr const char* kVersion = "1.0.20";

std::string JsonString(const Json& value, const char* key, const std::string& fallback = {}) {
    if (value.contains(key) && value[key].is_string()) {
        return value[key].get<std::string>();
    }
    return fallback;
}

bool JsonBool(const Json& value, const char* key, bool fallback) {
    if (value.contains(key) && value[key].is_boolean()) {
        return value[key].get<bool>();
    }
    return fallback;
}

Json Error(const std::string& message) {
    Json result;
    result["ok"] = false;
    result["error"] = message;
    return result;
}

Json Success(Json data) {
    Json result;
    result["ok"] = true;
    result["data"] = std::move(data);
    return result;
}

std::wstring ThreadName(const wchar_t* name) {
    SetThreadDescription(GetCurrentThread(), name);
    return name;
}

} // namespace

Engine::Engine(std::wstring data_dir)
    : data_dir_(std::move(data_dir)), config_store_(data_dir_) {}

Engine::~Engine() {
    Shutdown();
}

bool Engine::Initialize(SendFn send, std::wstring* error) {
    send_ = std::move(send);
    started_ms_ = NowMillis();
    Logger::Instance().Init(data_dir_);
    Logger::Instance().SetSink([this](const LogEntry& entry) {
        Json value;
        value["time"] = entry.time_ms;
        value["timeText"] = entry.time_text;
        value["level"] = entry.level_text;
        value["levelText"] = entry.level_text;
        value["jobId"] = entry.job_id;
        value["message"] = entry.message;
        Emit("log", value);
    });

    std::wstring config_error;
    if (!config_store_.Load(&config_error)) {
        Logger::Instance().Warn("读取配置失败，使用默认配置：" + Utf8(config_error));
    }
    Logger::Instance().SetDebugEnabled(config_store_.Get().log_debug);
    Logger::Instance().Info("FileUpdate Core v" + std::string(kVersion) + " 启动");
    Logger::Instance().Info("数据目录：" + Utf8(data_dir_));
    const Config& startup_config = config_store_.Get();
    Logger::Instance().Info("配置：监控目录=" + startup_config.source_dir +
                            "；输出目录=" + startup_config.output_dir +
                            "；线程=" + std::to_string(startup_config.file_workers) +
                            "；在途窗口=" + FormatBytes(static_cast<uint64_t>(startup_config.inflight_bytes)));
    Logger::Instance().Info("归档工具：7-Zip=" +
                            (startup_config.resolved_7z.empty() ? std::string("未检测到") : startup_config.resolved_7z) +
                            "；WinRAR=" +
                            (startup_config.resolved_rar.empty() ? std::string("未检测到（RAR 将输出 ZIP）") : startup_config.resolved_rar));
    LoadHistory();
    running_.store(true);

    Json ready = CurrentState();
    Emit("ready", ready);
    progress_thread_ = std::thread([this]() { ProgressLoop(); });

    const bool resumed_job = ResumeInterruptedJob();
    if (config_store_.Get().auto_start_watch && !resumed_job) {
        const Config& config = config_store_.Get();
        std::wstring mkdir_error;
        // 首次安装/换机后默认目录可能还不存在；自动创建后再启动监控，
        // 否则服务会一直处于“等待桌面端配置”，用户看到监控默认未开启。
        if (!DirectoryExists(fs::path(Wide(config.source_dir)))) {
            EnsureDirectory(fs::path(Wide(config.source_dir)), &mkdir_error);
        }
        if (!DirectoryExists(fs::path(Wide(config.output_dir)))) {
            EnsureDirectory(fs::path(Wide(config.output_dir)), &mkdir_error);
        }
        if (DirectoryExists(fs::path(Wide(config.source_dir)))) {
            StartWatchInternal(Wide(config.source_dir), Wide(config.output_dir),
                               config.watch_scan_on_start, true);
        } else {
            Logger::Instance().Warn("自动监控未启动：监控目录不存在且无法创建：" +
                                    config.source_dir);
        }
    }
    (void)error;
    return true;
}

PipelineOptions Engine::OptionsFromConfig(const Config& config, bool inplace, bool watch) const {
    PipelineOptions options;
    options.inplace = inplace;
    options.watch = watch;
    options.include_archives = config.include_archives;
    options.archive_nested = config.archive_nested;
    options.keep_archive_folder = config.keep_archive_folder;
    options.preserve_timestamps = config.preserve_timestamps;
    options.skip_existing = config.skip_existing;
    options.verify_hash = config.verify_hash;
    options.content_check = config.content_check;
    options.backup_before_replace = config.inplace_backup;
    options.retry_count = config.retry_count;
    options.min_free_space_mb = config.min_free_space_mb;
    return options;
}

std::wstring Engine::ActiveJobDescriptorPath() const {
    return Join(data_dir_, L"active-job.json");
}

bool Engine::PersistJobDescriptor(const std::string& mode,
                                  const std::wstring& source,
                                  const std::wstring& output,
                                  const PipelineOptions& options,
                                  bool reset_resume,
                                  std::wstring* error) {
    const fs::path path(ActiveJobDescriptorPath());
    const fs::path temp = path.wstring() + L".tmp";
    Json descriptor = {
        {"version", 1},
        {"state", "running"},
        {"mode", mode},
        {"source", Utf8(source)},
        {"output", Utf8(output)},
        {"resetResume", reset_resume},
        {"options", {
            {"includeArchives", options.include_archives},
            {"archiveNested", options.archive_nested},
            {"keepArchiveFolder", options.keep_archive_folder},
            {"preserveTimestamps", options.preserve_timestamps},
            {"skipExisting", options.skip_existing},
            {"verifyHash", options.verify_hash},
            {"contentCheck", options.content_check},
            {"inplaceBackup", options.backup_before_replace},
            {"retryCount", options.retry_count},
            {"minFreeSpaceMb", options.min_free_space_mb}
        }},
        {"startedAt", NowMillis()}
    };
    try {
        if (!EnsureDirectory(data_dir_, error)) {
            return false;
        }
        {
            std::ofstream output_file(temp, std::ios::binary | std::ios::trunc);
            if (!output_file.is_open()) {
                if (error) *error = L"无法写入中断恢复描述文件";
                return false;
            }
            output_file << descriptor.dump(2);
            output_file.flush();
            if (!output_file) {
                if (error) *error = L"无法保存中断恢复描述文件";
                DeleteFileNative(temp);
                return false;
            }
        }
        if (!MoveReplace(temp, path, true)) {
            DeleteFileNative(temp);
            if (error) *error = L"无法原子保存中断恢复描述文件";
            return false;
        }
        return true;
    } catch (const std::exception& ex) {
        DeleteFileNative(temp);
        if (error) *error = L"保存中断恢复描述文件失败：" + Wide(ex.what());
        return false;
    }
}

void Engine::ClearJobDescriptor() const {
    const fs::path path(ActiveJobDescriptorPath());
    if (PathExists(path) && !DeleteFileNative(path)) {
        Logger::Instance().Warn("无法删除已结束任务的恢复描述文件：" + Utf8(path.wstring()));
    }
}

bool Engine::ResumeInterruptedJob() {
    const fs::path path(ActiveJobDescriptorPath());
    if (!PathExists(path)) {
        return false;
    }
    try {
        std::ifstream input(path, std::ios::binary);
        Json descriptor;
        input >> descriptor;
        if (!input || descriptor.value("version", 0) != 1 ||
            descriptor.value("state", std::string()) != "running") {
            Logger::Instance().Warn("忽略无效的中断恢复描述文件");
            ClearJobDescriptor();
            return false;
        }
        const std::string mode = descriptor.value("mode", std::string());
        if (mode != "directory" && mode != "inplace") {
            Logger::Instance().Warn("忽略不支持恢复的任务类型：" + mode);
            ClearJobDescriptor();
            return false;
        }
        const std::wstring source = Wide(descriptor.value("source", std::string()));
        const std::wstring output = Wide(descriptor.value("output", std::string()));
        const bool inplace = mode == "inplace";
        if (source.empty() || output.empty() || (inplace && !SamePath(source, output))) {
            Logger::Instance().Warn("中断任务的源或输出路径无效");
            ClearJobDescriptor();
            return false;
        }
        Config config = config_store_.Get();
        std::wstring validation;
        if (!config_store_.Validate(source, output, inplace, &validation)) {
            Logger::Instance().Warn("中断任务无法恢复：" + Utf8(validation));
            ClearJobDescriptor();
            return false;
        }
        if (!inplace && !EnsureDirectory(output, &validation)) {
            Logger::Instance().Warn("中断任务无法恢复：" + Utf8(validation));
            ClearJobDescriptor();
            return false;
        }

        PipelineOptions options = OptionsFromConfig(config, inplace, false);
        if (descriptor.contains("options") && descriptor["options"].is_object()) {
            const Json& saved = descriptor["options"];
            auto restore_bool = [&saved](const char* name, bool& value) {
                if (saved.contains(name) && saved[name].is_boolean()) {
                    value = saved[name].get<bool>();
                }
            };
            restore_bool("includeArchives", options.include_archives);
            restore_bool("archiveNested", options.archive_nested);
            restore_bool("keepArchiveFolder", options.keep_archive_folder);
            restore_bool("preserveTimestamps", options.preserve_timestamps);
            restore_bool("skipExisting", options.skip_existing);
            restore_bool("verifyHash", options.verify_hash);
            restore_bool("contentCheck", options.content_check);
            restore_bool("inplaceBackup", options.backup_before_replace);
            if (saved.contains("retryCount") && saved["retryCount"].is_number_integer()) {
                options.retry_count = saved["retryCount"].get<int>();
            }
            if (saved.contains("minFreeSpaceMb") && saved["minFreeSpaceMb"].is_number_integer()) {
                options.min_free_space_mb = saved["minFreeSpaceMb"].get<int>();
            }
        }
        // resetResume only applies to the original submission. Reapplying it would erase
        // completed-file checkpoints before ResumeStore can skip them.
        options.reset_resume = false;
        auto job = std::make_shared<Job>(NewJobId(), mode, source, output, inplace, false);
        job->SetState("running", "正在恢复中断任务");
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (active_job_ && !active_job_->IsFinished()) {
                return false;
            }
            active_job_ = job;
        }
        Emit("job", job->Snapshot());
        job_thread_ = std::thread([this, job, config, source, output, options]() {
            StartDirectoryThread(job, config, fs::path(source), fs::path(output), options);
        });
        Logger::Instance().Info("[job] 正在恢复中断任务：" + Utf8(source), job->Id());
        return true;
    } catch (const std::exception& ex) {
        Logger::Instance().Warn("读取中断恢复描述文件失败：" + std::string(ex.what()));
        ClearJobDescriptor();
        return false;
    }
}

Json Engine::BuildEngineInfo() const {
    Json value;
    value["version"] = kVersion;
    value["pid"] = static_cast<int>(GetCurrentProcessId());
    value["startedAt"] = started_ms_;
    value["uptimeMs"] = NowMillis() - started_ms_;
    value["dataDir"] = Utf8(data_dir_);
    value["logPath"] = Utf8(Logger::Instance().LogFilePath());
    value["running"] = running_.load();
    value["shuttingDown"] = shutting_down_.load();

    SYSTEM_INFO info{};
    GetNativeSystemInfo(&info);
    value["cpuCount"] = static_cast<int>(info.dwNumberOfProcessors);
    MEMORYSTATUSEX memory{};
    memory.dwLength = sizeof(memory);
    if (GlobalMemoryStatusEx(&memory)) {
        value["memoryTotal"] = memory.ullTotalPhys;
        value["memoryAvailable"] = memory.ullAvailPhys;
    }
    return value;
}

Json Engine::CurrentState() const {
    Json state;
    state["engine"] = BuildEngineInfo();
    state["config"] = config_store_.ToJson();
    const Config& config = config_store_.Get();
    state["tools"] = {
        {"sevenZip", config.resolved_7z},
        {"rar", config.resolved_rar},
        {"archiveReady", config.archive_ready},
        {"rarReady", config.rar_ready}
    };
    const fs::path output = fs::path(Wide(config.output_dir));
    uint64_t disk_free = 0;
    uint64_t disk_total = 0;
    ULARGE_INTEGER free_bytes{};
    ULARGE_INTEGER total_bytes{};
    if (GetDiskFreeSpaceExW(VolumeRootOf(output).c_str(), &free_bytes, &total_bytes, nullptr)) {
        disk_free = free_bytes.QuadPart;
        disk_total = total_bytes.QuadPart;
    }
    state["disk"] = {
        {"outputFree", disk_free},
        {"outputTotal", disk_total},
        {"outputPath", config.output_dir},
        {"tempPath", config.temp_dir}
    };

    std::shared_ptr<Job> active_job;
    std::shared_ptr<Job> watch_job;
    bool watch_running = false;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        active_job = active_job_;
        if (watch_) {
            watch_job = watch_->GetJob();
            watch_running = watch_->Running();
        }
    }
    if (active_job && !active_job->IsWatch()) {
        state["activeJob"] = active_job->Snapshot();
    } else {
        state["activeJob"] = nullptr;
    }
    if (watch_job) {
        state["watch"] = {
            {"running", watch_running},
            {"job", watch_job->Snapshot()}
        };
    } else {
        state["watch"] = nullptr;
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        state["history"] = Json::array();
        for (const auto& item : history_) {
            state["history"].push_back(item);
        }
    }
    return state;
}

void Engine::Emit(const std::string& event, const Json& data) const {
    if (!send_) {
        return;
    }
    Json message;
    message["type"] = "event";
    message["event"] = event;
    message["data"] = data;
    send_(message);
}

void Engine::EmitState() const {
    Emit("state", CurrentState());
}

Json Engine::Handle(const Json& request) {
    try {
        const std::string command = JsonString(request, "cmd");
        if (command == "ping") {
            return Success({{"pong", true}, {"now", NowMillis()}});
        }
        if (command == "get_state") {
            return Success(CurrentState());
        }
        if (command == "get_config") {
            return Success(config_store_.ToJson());
        }
        if (command == "update_config") {
            return HandleUpdateConfig(request);
        }
        if (command == "clear_history") {
            return HandleClearHistory(request);
        }
        if (command == "start_job") {
            return HandleStartJob(request);
        }
        if (command == "start_watch") {
            return HandleStartWatch(request);
        }
        if (command == "stop_watch") {
            return HandleStopWatch();
        }
        if (command == "scan_watch_now") {
            return HandleScanWatchNow();
        }
        if (command == "cancel_job") {
            return HandleCancelJob(request);
        }
        if (command == "get_logs") {
            const size_t limit = static_cast<size_t>(std::clamp<int64_t>(
                request.value("limit", static_cast<int64_t>(1000)), 1, 5000));
            Json logs = Json::array();
            for (const auto& entry : Logger::Instance().Recent(limit)) {
                logs.push_back({
                    {"time", entry.time_ms},
                    {"timeText", entry.time_text},
                    {"level", entry.level_text},
                    {"jobId", entry.job_id},
                    {"message", entry.message}
                });
            }
            return Success({{"logs", logs}});
        }
        if (command == "list_directory") {
            return HandleListDirectory(request);
        }
        if (command == "validate") {
            return HandleValidate(request);
        }
        if (command == "get_roots") {
            Json roots = Json::array();
            wchar_t buffer[512]{};
            const DWORD length = GetLogicalDriveStringsW(511, buffer);
            if (length > 0) {
                for (DWORD index = 0; index < length;) {
                    const std::wstring root(buffer + index);
                    index += static_cast<DWORD>(root.size()) + 1;
                    if (!root.empty()) {
                        roots.push_back({
                            {"name", Utf8(root)},
                            {"path", Utf8(root)},
                            {"type", static_cast<int>(GetDriveTypeW(root.c_str()))}
                        });
                    }
                }
            }
            return Success({{"roots", roots}});
        }
        if (command == "shutdown") {
            shutting_down_.store(true);
            return Success({{"shutdown", true}});
        }
        return Error("未知命令：" + command);
    } catch (const std::exception& ex) {
        Logger::Instance().Error(std::string("命令处理异常：") + ex.what());
        return Error(std::string("命令处理异常：") + ex.what());
    }
}

Json Engine::HandleStartJob(const Json& request) {
    const std::string mode = JsonString(request, "mode", "directory");
    if (mode != "directory" && mode != "inplace" && mode != "files") {
        return Error("未知任务类型：" + mode);
    }
    bool had_watch = false;
    std::shared_ptr<Job> watched_job;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        had_watch = watch_ && watch_->Running();
        if (had_watch && watch_) watched_job = watch_->GetJob();
        if (active_job_ && !active_job_->IsFinished() &&
            (!had_watch || active_job_ != watched_job)) {
            return Error("已有任务正在运行，请先等待完成或取消");
        }
    }
    if (had_watch && watch_) {
        // 监控与手动任务各自使用独立 TaskPipeline，允许并行处理。
        // 同一目录重复处理最多是多做一次，不停止监控。
        Logger::Instance().Info("[job] 手动任务启动，监控继续并行运行");
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (active_job_ && !active_job_->IsFinished() &&
            (!had_watch || active_job_ != watched_job)) {
            return Error("已有任务正在运行，请先等待完成或取消");
        }
        if (active_job_) {
            active_job_.reset();
        }
    }
    // 上一个任务线程必须回收后再创建新线程；否则对 joinable
    // std::thread 赋值会触发 std::terminate，表现为第二个 start_job 无响应。
    if (job_thread_.joinable()) {
        job_thread_.join();
    }

    Config config = config_store_.Get();
    const std::wstring source = Wide(JsonString(request, "source"));
    const std::wstring output = Wide(JsonString(request, "output"));
    const bool reset_resume = JsonBool(request, "resetResume", false);
    if (request.contains("options")) {
        const auto& options = request["options"];
        if (options.contains("includeArchives") && options["includeArchives"].is_boolean()) {
            config.include_archives = options["includeArchives"].get<bool>();
        }
        if (options.contains("keepArchiveFolder") && options["keepArchiveFolder"].is_boolean()) {
            config.keep_archive_folder = options["keepArchiveFolder"].get<bool>();
        }
    }

    if (mode == "files") {
        if (!request.contains("files") || !request["files"].is_array() || request["files"].empty()) {
            return Error("未选择文件");
        }
        if (output.empty()) {
            return Error("请选择输出目录");
        }
        std::wstring mkdir_error;
        if (!EnsureDirectory(output, &mkdir_error)) {
            return Error(Utf8(mkdir_error));
        }
        std::vector<fs::path> files;
        for (const auto& item : request["files"]) {
            if (!item.is_string()) {
                continue;
            }
            const fs::path path(Wide(item.get<std::string>()));
            if (!FileExists(path)) {
                return Error("文件不存在：" + Utf8(path.wstring()));
            }
            std::wstring validation;
            if (!config_store_.Validate(path.wstring(), output, false, &validation)) {
                return Error(Utf8(validation));
            }
            files.push_back(path);
            if (files.size() >= 5000) {
                break;
            }
        }
        if (files.empty()) {
            return Error("没有可处理的文件");
        }
        auto job = std::make_shared<Job>(NewJobId(), "files",
                                         files.size() == 1 ? files.front().wstring()
                                                           : std::to_wstring(files.size()) + L" 个文件",
                                         output, false, false);
        job->SetState("running", "准备处理");
        PipelineOptions options = OptionsFromConfig(config, false, false);
        options.reset_resume = reset_resume;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            active_job_ = job;
        }
        Emit("job", job->Snapshot());
        job_thread_ = std::thread([this, job, config, output, files, options, had_watch]() {
            StartFilesThread(job, config, output, files, options);
            ResumeWatchAfterJob(had_watch, config);
        });
        return Success({{"accepted", true}, {"job", job->Snapshot()}});
    }

    if (source.empty()) {
        return Error("请选择源路径");
    }
    if (mode == "inplace") {
        std::wstring validation;
        if (!config_store_.Validate(source, source, true, &validation)) {
            return Error(Utf8(validation));
        }
        auto job = std::make_shared<Job>(NewJobId(), "inplace", source, source, true, false);
        job->SetState("running", "准备原地下载");
        PipelineOptions options = OptionsFromConfig(config, true, false);
        options.reset_resume = reset_resume;
        std::wstring descriptor_error;
        if (!PersistJobDescriptor(mode, source, source, options, reset_resume, &descriptor_error)) {
            return Error(Utf8(descriptor_error));
        }
        {
            std::lock_guard<std::mutex> lock(mutex_);
            active_job_ = job;
        }
        Emit("job", job->Snapshot());
        job_thread_ = std::thread([this, job, config, source, options, had_watch]() {
            StartDirectoryThread(job, config, fs::path(source), fs::path(source), options);
            ResumeWatchAfterJob(had_watch, config);
        });
        return Success({{"accepted", true}, {"job", job->Snapshot()}});
    }

    if (output.empty()) {
        return Error("请选择输出目录");
    }
    std::wstring validation;
    if (!config_store_.Validate(source, output, false, &validation)) {
        return Error(Utf8(validation));
    }
    std::wstring mkdir_error;
    if (!EnsureDirectory(output, &mkdir_error)) {
        return Error(Utf8(mkdir_error));
    }
    auto job = std::make_shared<Job>(NewJobId(), "directory", source, output, false, false);
    job->SetState("running", "准备处理");
    PipelineOptions options = OptionsFromConfig(config, false, false);
    options.reset_resume = reset_resume;
    std::wstring descriptor_error;
    if (!PersistJobDescriptor(mode, source, output, options, reset_resume, &descriptor_error)) {
        return Error(Utf8(descriptor_error));
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        active_job_ = job;
    }
    Emit("job", job->Snapshot());
    job_thread_ = std::thread([this, job, config, source, output, options, had_watch]() {
        StartDirectoryThread(job, config, fs::path(source), fs::path(output), options);
        ResumeWatchAfterJob(had_watch, config);
    });
    return Success({{"accepted", true}, {"job", job->Snapshot()}});
}

Json Engine::HandleStartWatch(const Json& request) {
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (watch_ && watch_->Running()) {
            return Error("监控已在运行");
        }
        if (active_job_ && !active_job_->IsFinished()) {
            return Error("已有任务正在运行，请先等待完成或取消");
        }
    }
    if (job_thread_.joinable()) {
        job_thread_.join();
    }
    Config config = config_store_.Get();
    const std::wstring source = Wide(JsonString(request, "source", config.source_dir));
    const std::wstring output = Wide(JsonString(request, "output", config.output_dir));
    const bool scan_on_start = JsonBool(request, "scanOnStart", config.watch_scan_on_start);
    std::wstring validation;
    if (!config_store_.Validate(source, output, false, &validation)) {
        return Error(Utf8(validation));
    }
    std::wstring mkdir_error;
    if (!EnsureDirectory(output, &mkdir_error)) {
        return Error(Utf8(mkdir_error));
    }
    StartWatchInternal(source, output, scan_on_start, false);
    std::shared_ptr<Job> job;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (watch_) {
            job = watch_->GetJob();
        }
    }
    if (!job || job->IsFinished()) {
        return Error("监控启动失败，请查看运行日志");
    }
    return Success({{"accepted", true}, {"job", job->Snapshot()}});
}

void Engine::StartWatchInternal(const std::wstring& source,
                                const std::wstring& output,
                                bool scan_on_start,
                                bool automatic) {
    Config config = config_store_.Get();
    config.watch_scan_on_start = scan_on_start;
    auto job = std::make_shared<Job>(NewJobId(), "watch",
                                     fs::path(source).wstring(), fs::path(output).wstring(),
                                     false, true);
    job->SetState("running", scan_on_start ? "正在启动监控并扫描" : "正在启动监控");
    PipelineOptions options = OptionsFromConfig(config, false, true);
    auto service = std::make_unique<WatchService>(config, data_dir_, job,
                                                  fs::path(source), fs::path(output), options);
    std::wstring error;
    if (!service->Start(&error)) {
        job->Finish("error", Utf8(error));
        Logger::Instance().Error("[watch] 启动失败：" + Utf8(error), job->Id());
        Emit("job", job->Snapshot());
        return;
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        watch_ = std::move(service);
        active_job_ = job;
    }
    Emit("job", job->Snapshot());
    EmitState();
    Logger::Instance().Info(std::string(automatic ? "[watch] 自动监控已启动" : "[watch] 监控已启动") +
                                "：" + Utf8(source) + " -> " + Utf8(output),
                            job->Id());
}

Json Engine::HandleStopWatch() {
    std::unique_ptr<WatchService> service;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        service = std::move(watch_);
    }
    if (!service) {
        return Error("当前没有运行中的监控");
    }
    service->Stop();
    auto job = service->GetJob();
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (active_job_ == job) {
            active_job_.reset();
        }
    }
    Json summary = BuildHistoryEntry(*job);
    AppendHistory(summary);
    SaveHistory();
    Emit("job", job->Snapshot());
    Emit("history", summary);
    EmitState();
    return Success({{"stopped", true}, {"job", job->Snapshot()}});
}

void Engine::AcquirePowerRequest() {
    if (power_request_) return;
    POWER_REQUEST_CONTEXT context{};
    context.Version = POWER_REQUEST_CONTEXT_VERSION;
    context.Flags = POWER_REQUEST_CONTEXT_SIMPLE_STRING;
    context.Reason.SimpleReasonString = const_cast<LPWSTR>(L"FileUpdate 正在处理大型任务");
    power_request_ = PowerCreateRequest(&context);
    if (power_request_) {
        PowerSetRequest(static_cast<HANDLE>(power_request_), PowerRequestSystemRequired);
        Logger::Instance().Info("[power] 已阻止系统自动休眠，任务完成后释放");
    }
}

void Engine::ReleasePowerRequest() {
    if (!power_request_) return;
    PowerClearRequest(static_cast<HANDLE>(power_request_), PowerRequestSystemRequired);
    CloseHandle(static_cast<HANDLE>(power_request_));
    power_request_ = nullptr;
    Logger::Instance().Info("[power] 已释放防休眠请求");
}

void Engine::ResumeWatchAfterJob(bool had_watch, const Config& config) {
    if (!had_watch) return;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        // 正常路径：监控从未暂停，继续运行即可。
        if (watch_ && watch_->Running()) {
            return;
        }
    }
    if (!config.auto_start_watch) return;
    if (!DirectoryExists(fs::path(Wide(config.source_dir)))) {
        Logger::Instance().Warn("[watch] 手动任务结束，但监控目录不存在，未恢复监控");
        return;
    }
    try {
        Logger::Instance().Info("[watch] 手动任务结束，恢复自动文件监控");
        StartWatchInternal(Wide(config.source_dir), Wide(config.output_dir), false, true);
    } catch (const std::exception& ex) {
        Logger::Instance().Warn(std::string("[watch] 恢复自动监控失败：") + ex.what());
    }
}

Json Engine::HandleScanWatchNow() {
    WatchService* service = nullptr;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        service = watch_.get();
    }
    if (!service || !service->Running()) {
        return Error("监控未运行");
    }
    std::wstring error;
    if (!service->ScanNow(&error)) {
        return Error(Utf8(error));
    }
    return Success({{"accepted", true}});
}

Json Engine::HandleCancelJob(const Json& request) {
    const std::string id = JsonString(request, "jobId");
    std::shared_ptr<Job> job;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        job = active_job_;
    }
    if (!job) {
        return Error("没有可取消的任务");
    }
    if (job->IsWatch()) {
        return Error("监控任务请使用“停止监控”");
    }
    if (!id.empty() && job->Id() != id) {
        return Error("任务号不匹配");
    }
    job->RequestCancel();
    job->SetState("cancelling", "正在取消");
    Emit("job", job->Snapshot());
    return Success({{"cancelling", true}, {"job", job->Snapshot()}});
}

Json Engine::HandleClearHistory(const Json& request) {
    const std::string scope = JsonString(request, "scope", "all");
    if (scope != "all" && scope != "directory" && scope != "inplace") {
        return Error("不支持的历史清理范围");
    }
    size_t remaining = 0;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        const size_t before = history_.size();
        history_.erase(
            std::remove_if(history_.begin(), history_.end(), [&](const Json& item) {
                if (scope == "all") return true;
                const std::string mode = item.value("mode", std::string());
                if (scope == "directory") return mode == "directory" || mode == "files";
                return mode == "inplace";
            }),
            history_.end());
        remaining = history_.size();
        Logger::Instance().Info("[history] 清理任务记录：" + scope + "，清理 " +
                                std::to_string(before - remaining) + " 条");
    }
    SaveHistory();
    Emit("history", {{"cleared", true}, {"scope", scope}, {"remaining", remaining}});
    EmitState();
    return Success({{"cleared", true}, {"scope", scope}, {"remaining", remaining}});
}

Json Engine::HandleUpdateConfig(const Json& request) {
    if (!request.contains("config") || !request["config"].is_object()) {
        return Error("缺少配置内容");
    }
    std::wstring error;
    config_store_.Apply(request["config"], &error);
    if (!error.empty()) {
        return Error(Utf8(error));
    }
    if (!config_store_.Save(&error)) {
        return Error(Utf8(error));
    }
    Logger::Instance().SetDebugEnabled(config_store_.Get().log_debug);
    Emit("config", config_store_.ToJson());
    return Success(config_store_.ToJson());
}

Json Engine::HandleListDirectory(const Json& request) {
    const std::wstring raw = Wide(JsonString(request, "path"));
    Json entries = Json::array();
    if (raw.empty()) {
        wchar_t buffer[512]{};
        const DWORD length = GetLogicalDriveStringsW(511, buffer);
        if (length > 0) {
            for (DWORD index = 0; index < length;) {
                const std::wstring root(buffer + index);
                index += static_cast<DWORD>(root.size()) + 1;
                if (!root.empty()) {
                    entries.push_back({{"name", Utf8(root)}, {"path", Utf8(root)}, {"directory", true}});
                }
            }
        }
        return Success({{"path", ""}, {"entries", entries}});
    }
    const fs::path directory(raw);
    if (!DirectoryExists(directory)) {
        return Error("目录不存在：" + Utf8(raw));
    }
    const std::wstring pattern = ExtendedPath(directory) + L"\\*";
    WIN32_FIND_DATAW data{};
    HANDLE find = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &data,
                                   FindExSearchLimitToDirectories, nullptr,
                                   FIND_FIRST_EX_LARGE_FETCH);
    if (find == INVALID_HANDLE_VALUE) {
        // 部分文件系统不支持 LimitToDirectories，回退到全量枚举。
        find = FindFirstFileExW(pattern.c_str(), FindExInfoBasic, &data,
                                FindExSearchNameMatch, nullptr, FIND_FIRST_EX_LARGE_FETCH);
    }
    std::vector<std::pair<std::wstring, std::wstring>> directories;
    if (find != INVALID_HANDLE_VALUE) {
        do {
            const std::wstring name = data.cFileName;
            if (name == L"." || name == L"..") {
                continue;
            }
            if (!(data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
                continue;
            }
            if (data.dwFileAttributes & (FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM | FILE_ATTRIBUTE_REPARSE_POINT)) {
                continue;
            }
            directories.emplace_back(name, (directory / name).wstring());
        } while (FindNextFileW(find, &data));
        FindClose(find);
    }
    std::sort(directories.begin(), directories.end(), [](const auto& left, const auto& right) {
        return CompareStringOrdinal(left.first.c_str(), -1, right.first.c_str(), -1, TRUE) == CSTR_LESS_THAN;
    });
    for (const auto& item : directories) {
        entries.push_back({{"name", Utf8(item.first)}, {"path", Utf8(item.second)}, {"directory", true}});
    }
    return Success({{"path", Utf8(directory.wstring())}, {"entries", entries}});
}

Json Engine::HandleValidate(const Json& request) {
    const std::wstring source = Wide(JsonString(request, "source"));
    const std::wstring output = Wide(JsonString(request, "output"));
    const bool inplace = JsonBool(request, "inplace", false);
    std::wstring error;
    const bool valid = config_store_.Validate(source, output, inplace, &error);
    Json result;
    result["valid"] = valid;
    result["error"] = Utf8(error);
    if (!source.empty()) {
        result["sourceExists"] = PathExists(source);
        result["sourceIsDirectory"] = DirectoryExists(source);
        if (FileExists(source)) {
            result["sourceSize"] = FileSizeOf(source);
        }
    }
    if (!output.empty()) {
        result["outputFree"] = DiskFreeBytes(output);
    }
    return Success(result);
}

void Engine::StartDirectoryThread(std::shared_ptr<Job> job,
                                  const Config& config,
                                  const fs::path& source,
                                  const fs::path& output,
                                  PipelineOptions options) {
    ThreadName(L"FileUpdate-Job");
    AcquirePowerRequest();
    TaskPipeline pipeline(config, data_dir_, *job, source, output, options);
    std::wstring start_error;
    if (!pipeline.Start(&start_error)) {
        job->Finish("error", Utf8(start_error));
        OnJobFinished(job);
        return;
    }
    std::wstring scan_error;
    const bool scan_ok = pipeline.Scan(&scan_error);
    pipeline.Finish(nullptr);
    if (job->CancelRequested()) {
        job->Finish("cancelled", "任务已取消");
    } else if (!scan_ok) {
        job->Finish("error", scan_error.empty() ? "扫描失败" : Utf8(scan_error));
    } else if (job->failed.load() > 0) {
        std::string message = "完成，但有 " + std::to_string(job->failed.load()) + " 个文件失败";
        if (job->warnings.load() > 0) {
            message += "，" + std::to_string(job->warnings.load()) + " 个损坏文件被跳过";
        }
        job->Finish("completed", message);
    } else if (job->warnings.load() > 0) {
        job->Finish("completed_with_warnings",
                    "完成，但有 " + std::to_string(job->warnings.load()) + " 个损坏文件被跳过");
    } else {
        job->Finish("completed", "处理完成");
    }
    OnJobFinished(job);
}

void Engine::StartFilesThread(std::shared_ptr<Job> job,
                              const Config& config,
                              const fs::path& output,
                              std::vector<fs::path> files,
                              PipelineOptions options) {
    ThreadName(L"FileUpdate-Job");
    AcquirePowerRequest();
    TaskPipeline pipeline(config, data_dir_, *job, output, output, options);
    std::wstring start_error;
    if (!pipeline.Start(&start_error)) {
        job->Finish("error", Utf8(start_error));
        OnJobFinished(job);
        return;
    }
    std::set<std::wstring> used_names;
    for (const auto& file : files) {
        if (job->CancelRequested()) {
            break;
        }
        std::wstring name = file.filename().wstring();
        const std::wstring extension = fs::path(name).extension().wstring();
        const std::wstring stem = fs::path(name).stem().wstring();
        int suffix = 1;
        while (!used_names.insert(ToLower(name)).second) {
            name = stem + L" (" + std::to_wstring(++suffix) + L")" + extension;
        }
        const fs::path target = output / name;
        std::wstring submit_error;
        if (!pipeline.SubmitDirect(file, target, &submit_error)) {
            job->AddFailed();
            Logger::Instance().Error("[files] 无法提交文件：" + Utf8(file.wstring()) +
                                         "，" + Utf8(submit_error),
                                     job->Id());
        }
    }
    pipeline.Finish(nullptr);
    if (job->CancelRequested()) {
        job->Finish("cancelled", "任务已取消");
    } else if (job->failed.load() > 0) {
        std::string message = "完成，但有 " + std::to_string(job->failed.load()) + " 个文件失败";
        if (job->warnings.load() > 0) {
            message += "，" + std::to_string(job->warnings.load()) + " 个损坏文件被跳过";
        }
        job->Finish("completed", message);
    } else if (job->warnings.load() > 0) {
        job->Finish("completed_with_warnings",
                    "完成，但有 " + std::to_string(job->warnings.load()) + " 个损坏文件被跳过");
    } else {
        job->Finish("completed", "处理完成");
    }
    OnJobFinished(job);
}

Json Engine::BuildHistoryEntry(const Job& job) const {
    Json entry = job.Snapshot();
    entry["finishedAtText"] = NowIso();
    return entry;
}

void Engine::OnJobFinished(const std::shared_ptr<Job>& job) {
    if (!job->IsWatch()) {
        ReleasePowerRequest();
    }
    if (!job->IsWatch() && (job->Mode() == "directory" || job->Mode() == "inplace")) {
        ClearJobDescriptor();
    }
    Json summary = BuildHistoryEntry(*job);
    AppendHistory(summary);
    SaveHistory();
    Emit("job", job->Snapshot());
    Emit("history", summary);
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (active_job_ == job) {
            active_job_.reset();
        }
    }
    const std::string message = job->Snapshot().value("message", std::string());
    Logger::Instance().Info("[job] 任务结束：" + message, job->Id());
    EmitState();
}

void Engine::AppendHistory(const Json& summary) {
    std::lock_guard<std::mutex> lock(mutex_);
    history_.push_front(summary);
    while (history_.size() > 30) {
        history_.pop_back();
    }
}

void Engine::LoadHistory() {
    const std::wstring path = Join(data_dir_, L"history.json");
    if (!PathExists(path)) {
        return;
    }
    try {
        std::ifstream input(path, std::ios::binary);
        if (!input.is_open()) {
            return;
        }
        Json value;
        input >> value;
        if (!value.is_array()) {
            return;
        }
        std::lock_guard<std::mutex> lock(mutex_);
        for (const auto& item : value) {
            if (item.is_object()) {
                history_.push_back(item);
                if (history_.size() >= 30) {
                    break;
                }
            }
        }
    } catch (...) {
    }
}

void Engine::SaveHistory() const {
    try {
        Json value = Json::array();
        {
            std::lock_guard<std::mutex> lock(mutex_);
            for (const auto& item : history_) {
                value.push_back(item);
            }
        }
        const std::wstring path = Join(data_dir_, L"history.json");
        const std::wstring temp = path + L".tmp";
        {
            std::ofstream output(temp, std::ios::binary | std::ios::trunc);
            if (!output.is_open()) {
                return;
            }
            output << value.dump(2);
        }
        MoveReplace(temp, path);
    } catch (...) {
    }
}

void Engine::ProgressLoop() {
    ThreadName(L"FileUpdate-Progress");
    int tick = 0;
    while (running_.load()) {
        std::this_thread::sleep_for(std::chrono::milliseconds(600));
        std::shared_ptr<Job> job;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            job = active_job_;
        }
        if (job && !job->IsFinished()) {
            Emit("job", job->Snapshot());
        }
        if (++tick % 10 == 0) {
            EmitState();
        }
    }
}

void Engine::Shutdown() {
    ReleasePowerRequest();
    if (!running_.exchange(false)) {
        if (shutting_down_.load()) {
            Logger::Instance().SetSink(nullptr);
        }
        return;
    }
    shutting_down_.store(true);
    std::unique_ptr<WatchService> watch;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        watch = std::move(watch_);
    }
    if (watch) {
        watch->Stop();
    }
    std::shared_ptr<Job> job;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        job = active_job_;
    }
    if (job && !job->IsWatch()) {
        job->RequestCancel();
    }
    if (job_thread_.joinable()) {
        job_thread_.join();
    }
    if (progress_thread_.joinable()) {
        progress_thread_.join();
    }
    SaveHistory();
    Logger::Instance().SetSink(nullptr);
    Logger::Instance().Shutdown();
}

} // namespace fu
