// ============================================================================
// WatchService：目录实时监控
//
// 两路机制：
//   1. ReadDirectoryChangesW 监听新增/修改，事件经过 debounce 后入队
//   2. 初始扫描 / 溢出补扫 / 手动补扫，防止漏文件
//
// 监控任务在 Job 中保持 running，表示“监听中”而不是一次性任务；
// Web/桌面端据此显示“文件监控运行中”，不要误认为任务卡住。
// ============================================================================
#include "watch.h"
#include "logger.h"
#include "util.h"

#include <algorithm>
#include <chrono>
#include <thread>

namespace fu {

WatchService::WatchService(const Config& config,
                           const std::wstring& data_dir,
                           std::shared_ptr<Job> job,
                           const fs::path& source,
                           const fs::path& output,
                           PipelineOptions options)
    : config_(config),
      data_dir_(data_dir),
      job_(std::move(job)),
      source_(source),
      output_(output),
      options_(options) {}

WatchService::~WatchService() {
    Stop();
}

void WatchService::SetThreadName(const wchar_t* name) {
    SetThreadDescription(GetCurrentThread(), name);
}

bool WatchService::Start(std::wstring* error) {
    if (running_.load()) {
        return true;
    }
    if (!DirectoryExists(source_)) {
        if (error) *error = L"监控目录不存在：" + source_.wstring();
        return false;
    }
    if (!options_.inplace) {
        if (!EnsureDirectory(output_, error)) {
            return false;
        }
    }
    pipeline_ = std::make_unique<TaskPipeline>(config_, data_dir_, *job_, source_, output_, options_);
    if (!pipeline_->Start(error)) {
        return false;
    }
    stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (stop_event_ == nullptr) {
        if (error) *error = L"无法创建监控停止事件";
        pipeline_->Stop();
        return false;
    }
    const std::wstring source_extended = ExtendedPath(source_);
    directory_handle_ = CreateFileW(source_extended.c_str(), FILE_LIST_DIRECTORY,
                                    FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                    nullptr, OPEN_EXISTING,
                                    FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OVERLAPPED,
                                    nullptr);
    if (directory_handle_ == INVALID_HANDLE_VALUE) {
        if (error) {
            *error = L"无法打开监控目录（错误码 " + std::to_wstring(GetLastError()) + L"）";
        }
        CloseHandle(stop_event_);
        stop_event_ = nullptr;
        pipeline_->Stop();
        return false;
    }

    running_.store(true);
    stopping_.store(false);
    job_->SetState("running", "监控运行中");
    debounce_thread_ = std::thread([this]() { DebounceLoop(); });
    watch_thread_ = std::thread([this]() { WatchLoop(); });
    if (config_.watch_scan_on_start) {
        scan_thread_ = std::thread([this]() { InitialScanLoop(); });
    }
    Logger::Instance().Info("[watch] 开始监控：" + Utf8(source_.wstring()) + " -> " + Utf8(output_.wstring()),
                            job_->Id());
    return true;
}

void WatchService::Pause() {
    if (!running_.load()) return;
    paused_.store(true);
    Logger::Instance().Info("[watch] 手动任务期间保持监听，暂停自动处理", job_->Id());
}

void WatchService::Resume() {
    if (!running_.load()) return;
    paused_.store(false);
    Logger::Instance().Info("[watch] 手动任务结束，恢复自动处理", job_->Id());
    // 补扫暂停期间可能发生变化但事件已被合并/丢失的文件。
    std::wstring error;
    ScanNow(&error);
}

void WatchService::Stop() {
    if (!running_.load() &&
        !watch_thread_.joinable() && !debounce_thread_.joinable() &&
        !scan_thread_.joinable() && !rescan_thread_.joinable() &&
        !manual_scan_thread_.joinable()) {
        return;
    }
    stopping_.store(true);
    if (stop_event_) {
        SetEvent(stop_event_);
    }
    if (directory_handle_ != INVALID_HANDLE_VALUE) {
        CancelIoEx(directory_handle_, nullptr);
    }
    if (pipeline_) {
        pipeline_->Stop();
    }
    if (watch_thread_.joinable()) {
        watch_thread_.join();
    }
    if (debounce_thread_.joinable()) {
        debounce_thread_.join();
    }
    if (scan_thread_.joinable()) {
        scan_thread_.join();
    }
    if (rescan_thread_.joinable()) {
        rescan_thread_.join();
    }
    if (manual_scan_thread_.joinable()) {
        manual_scan_thread_.join();
    }
    if (directory_handle_ != INVALID_HANDLE_VALUE) {
        CloseHandle(directory_handle_);
        directory_handle_ = INVALID_HANDLE_VALUE;
    }
    if (stop_event_) {
        CloseHandle(stop_event_);
        stop_event_ = nullptr;
    }
    running_.store(false);
    job_->Finish("stopped", "监控已停止");
    Logger::Instance().Info("[watch] 已停止监控", job_->Id());
}

bool WatchService::ScanNow(std::wstring* error) {
    if (!running_.load() || stopping_.load()) {
        if (error) *error = L"监控未运行";
        return false;
    }
    if (manual_scan_running_.exchange(true)) {
        if (error) *error = L"扫描已在进行中";
        return false;
    }
    if (manual_scan_thread_.joinable()) {
        manual_scan_thread_.join();
    }
    manual_scan_thread_ = std::thread([this]() {
        SetThreadName(L"FileUpdate-ManualScan");
        std::lock_guard<std::mutex> lock(scan_mutex_);
        if (!stopping_.load()) {
            Logger::Instance().Info("[watch] 手动补扫开始", job_->Id());
            std::wstring scan_error;
            if (!pipeline_->Scan(&scan_error) && !stopping_.load() && !scan_error.empty()) {
                Logger::Instance().Warn("[watch] 手动补扫失败：" + Utf8(scan_error), job_->Id());
            }
        }
        manual_scan_running_.store(false);
    });
    return true;
}

void WatchService::AddPending(const fs::path& path) {
    const std::wstring key = PathKey(path);
    const int64_t due = SteadyMillis() + std::max(100, config_.watch_debounce_ms);
    std::lock_guard<std::mutex> lock(pending_mutex_);
    auto iterator = pending_.find(key);
    if (iterator == pending_.end()) {
        pending_.emplace(key, Pending{path, due});
    } else {
        iterator->second.due_ms = due;
        iterator->second.path = path;
    }
}

void WatchService::WatchLoop() {
    SetThreadName(L"FileUpdate-Watch");
    constexpr DWORD kBufferSize = 256 * 1024;
    std::vector<unsigned char> buffer(kBufferSize);
    HANDLE overlapped_event = CreateEventW(nullptr, FALSE, FALSE, nullptr);
    if (!overlapped_event) {
        Logger::Instance().Error("[watch] 无法创建重叠事件", job_->Id());
        return;
    }
    const DWORD filters = FILE_NOTIFY_CHANGE_FILE_NAME | FILE_NOTIFY_CHANGE_DIR_NAME |
                          FILE_NOTIFY_CHANGE_SIZE | FILE_NOTIFY_CHANGE_LAST_WRITE |
                          FILE_NOTIFY_CHANGE_CREATION;
    while (!stopping_.load(std::memory_order_relaxed)) {
        OVERLAPPED overlapped{};
        overlapped.hEvent = overlapped_event;
        const BOOL started = ReadDirectoryChangesW(directory_handle_, buffer.data(), kBufferSize, TRUE,
                                                   filters, nullptr, &overlapped, nullptr);
        if (!started) {
            if (GetLastError() != ERROR_IO_PENDING) {
                if (!stopping_.load()) {
                    Logger::Instance().Error("[watch] ReadDirectoryChangesW 失败，错误码 " +
                                                 std::to_string(GetLastError()),
                                             job_->Id());
                }
                break;
            }
        }
        HANDLE handles[2] = {stop_event_, overlapped_event};
        const DWORD wait = WaitForMultipleObjects(2, handles, FALSE, INFINITE);
        if (wait == WAIT_OBJECT_0) {
            CancelIoEx(directory_handle_, &overlapped);
            break;
        }
        if (wait != WAIT_OBJECT_0 + 1) {
            break;
        }
        DWORD transferred = 0;
        if (!GetOverlappedResult(directory_handle_, &overlapped, &transferred, FALSE)) {
            const DWORD code = GetLastError();
            if (code == ERROR_OPERATION_ABORTED) {
                break;
            }
            Logger::Instance().Warn("[watch] 读取目录变化失败，错误码 " + std::to_string(code), job_->Id());
            continue;
        }
        if (transferred == 0) {
            Logger::Instance().Warn("[watch] 目录变化缓冲区溢出，将执行一次补扫", job_->Id());
            if (!rescan_running_.exchange(true)) {
                if (rescan_thread_.joinable()) {
                    rescan_thread_.join();
                }
                rescan_thread_ = std::thread([this]() { OverflowRescan(); });
            }
            continue;
        }
        size_t offset = 0;
        while (offset + sizeof(FILE_NOTIFY_INFORMATION) <= transferred) {
            const auto* info = reinterpret_cast<const FILE_NOTIFY_INFORMATION*>(buffer.data() + offset);
            if (info->FileNameLength > 0 && info->FileNameLength < 32768) {
                const std::wstring name(info->FileName, info->FileNameLength / sizeof(wchar_t));
                if (!name.empty()) {
                    const fs::path changed = source_ / name;
                    if (info->Action == FILE_ACTION_ADDED || info->Action == FILE_ACTION_MODIFIED ||
                        info->Action == FILE_ACTION_RENAMED_NEW_NAME) {
                        AddPending(changed);
                    }
                }
            }
            if (info->NextEntryOffset == 0) {
                break;
            }
            offset += info->NextEntryOffset;
        }
    }
    CloseHandle(overlapped_event);
}

void WatchService::DebounceLoop() {
    SetThreadName(L"FileUpdate-Debounce");
    while (!stopping_.load(std::memory_order_relaxed)) {
        std::this_thread::sleep_for(std::chrono::milliseconds(150));
        if (stopping_.load(std::memory_order_relaxed)) {
            break;
        }
        if (paused_.load(std::memory_order_relaxed)) {
            // 持续监听并保留 pending，只是不在手动任务期间提交处理。
            continue;
        }
        std::vector<Pending> ready;
        const int64_t now = SteadyMillis();
        {
            std::lock_guard<std::mutex> lock(pending_mutex_);
            for (auto iterator = pending_.begin(); iterator != pending_.end();) {
                if (iterator->second.due_ms <= now) {
                    ready.push_back(iterator->second);
                    iterator = pending_.erase(iterator);
                    if (ready.size() >= 256) {
                        break;
                    }
                } else {
                    ++iterator;
                }
            }
        }
        for (const auto& item : ready) {
            if (stopping_.load(std::memory_order_relaxed)) {
                break;
            }
            if (!PathExists(item.path)) {
                continue;
            }
            if (!DirectoryExists(item.path)) {
                const int64_t mtime = FileMtimeMs(item.path);
                if (mtime > 0 && NowMillis() - mtime < 250) {
                    AddPending(item.path);
                    continue;
                }
            }
            std::wstring error;
            if (!pipeline_->SubmitEvent(item.path, &error)) {
                if (!error.empty()) {
                    Logger::Instance().Warn("[watch] 事件入队失败：" + Utf8(item.path.wstring()) +
                                                "，" + Utf8(error),
                                            job_->Id());
                }
            }
        }
    }
}

void WatchService::InitialScanLoop() {
    SetThreadName(L"FileUpdate-InitialScan");
    std::lock_guard<std::mutex> lock(scan_mutex_);
    if (stopping_.load(std::memory_order_relaxed)) {
        return;
    }
    Logger::Instance().Info("[watch] 开始初始扫描（断点续跑已启用）", job_->Id());
    std::wstring error;
    if (!pipeline_->Scan(&error)) {
        if (!stopping_.load() && !error.empty()) {
            Logger::Instance().Error("[watch] 初始扫描失败：" + Utf8(error), job_->Id());
            job_->SetState("running", "初始扫描失败：" + Utf8(error));
        }
    } else {
        Logger::Instance().Info("[watch] 初始扫描完成", job_->Id());
    }
    scan_done_.store(true);
}

void WatchService::OverflowRescan() {
    SetThreadName(L"FileUpdate-Rescan");
    std::this_thread::sleep_for(std::chrono::milliseconds(500));
    if (!stopping_.load(std::memory_order_relaxed)) {
        std::lock_guard<std::mutex> lock(scan_mutex_);
        Logger::Instance().Info("[watch] 缓冲溢出补扫开始", job_->Id());
        std::wstring error;
        if (!pipeline_->Scan(&error) && !stopping_.load() && !error.empty()) {
            Logger::Instance().Warn("[watch] 补扫失败：" + Utf8(error), job_->Id());
        }
    }
    rescan_running_.store(false);
}

} // namespace fu
