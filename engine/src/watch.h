#pragma once

#include <windows.h>

#include <atomic>
#include <condition_variable>
#include <filesystem>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

#include "config.h"
#include "job.h"
#include "pipeline.h"

namespace fu {

namespace fs = std::filesystem;

class WatchService {
public:
    WatchService(const Config& config,
                 const std::wstring& data_dir,
                 std::shared_ptr<Job> job,
                 const fs::path& source,
                 const fs::path& output,
                 PipelineOptions options);
    ~WatchService();

    bool Start(std::wstring* error);
    void Stop();
    void Pause();
    void Resume();
    bool Paused() const { return paused_.load(std::memory_order_relaxed); }
    bool ScanNow(std::wstring* error);
    bool Running() const { return running_.load(std::memory_order_relaxed); }
    std::shared_ptr<Job> GetJob() const { return job_; }

private:
    struct Pending {
        fs::path path;
        int64_t due_ms = 0;
    };

    void WatchLoop();
    void DebounceLoop();
    void InitialScanLoop();
    void OverflowRescan();
    void AddPending(const fs::path& path);
    void SetThreadName(const wchar_t* name);

    Config config_;
    std::wstring data_dir_;
    std::shared_ptr<Job> job_;
    fs::path source_;
    fs::path output_;
    PipelineOptions options_;
    std::unique_ptr<TaskPipeline> pipeline_;

    std::atomic<bool> running_{false};
    std::atomic<bool> paused_{false};
    std::atomic<bool> stopping_{false};
    std::atomic<bool> scan_done_{false};
    std::atomic<bool> rescan_running_{false};
    std::atomic<bool> manual_scan_running_{false};
    HANDLE stop_event_ = nullptr;
    HANDLE directory_handle_ = INVALID_HANDLE_VALUE;
    std::thread watch_thread_;
    std::thread debounce_thread_;
    std::thread scan_thread_;
    std::thread rescan_thread_;
    std::thread manual_scan_thread_;

    std::mutex pending_mutex_;
    std::unordered_map<std::wstring, Pending> pending_;
    std::mutex scan_mutex_;
};

} // namespace fu
