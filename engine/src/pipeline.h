#pragma once

#include <atomic>
#include <condition_variable>
#include <cstdint>
#include <deque>
#include <filesystem>
#include <memory>
#include <mutex>
#include <set>
#include <string>
#include <thread>
#include <vector>

#include "archive.h"
#include "config.h"
#include "job.h"
#include "resume_store.h"

namespace fu {

namespace fs = std::filesystem;

struct PipelineOptions {
    bool inplace = false;
    bool watch = false;
    bool include_archives = true;
    bool archive_nested = true;
    bool keep_archive_folder = false;
    bool preserve_timestamps = true;
    bool skip_existing = true;
    bool verify_hash = false;
    bool content_check = true;
    bool backup_before_replace = false;
    bool reset_resume = false;
    int retry_count = 2;
    int min_free_space_mb = 512;
};

class TaskPipeline {
public:
    TaskPipeline(const Config& config,
                 const std::wstring& data_dir,
                 Job& job,
                 const fs::path& source_root,
                 const fs::path& output_root,
                 PipelineOptions options);
    ~TaskPipeline();

    bool Start(std::wstring* error);
    bool Scan(std::wstring* error);
    bool SubmitEvent(const fs::path& path, std::wstring* error);
    bool SubmitDirect(const fs::path& source, const fs::path& target, std::wstring* error);
    void Finish(std::wstring* error);
    void Stop();
    bool IsStopping() const { return stopping_.load(std::memory_order_relaxed); }
    size_t ResumeCount() const { return resume_ ? resume_->Count() : 0; }

private:
    struct Task {
        fs::path source;
        fs::path target;
        uint64_t size = 0;
        uint64_t resume_hash = 0;
        bool archive = false;
    };

    class CapacityGate {
    public:
        explicit CapacityGate(uint64_t limit) : limit_(limit) {}
        bool Reserve(uint64_t bytes, const std::atomic<bool>& stopping);
        void Release(uint64_t bytes);
        void Wake();
        uint64_t Outstanding() const;

    private:
        mutable std::mutex mutex_;
        std::condition_variable cv_;
        uint64_t limit_ = 0;
        uint64_t outstanding_ = 0;
    };

    void WorkerLoop(bool archive_worker);
    bool SubmitTask(Task task, std::wstring* error);
    bool ProcessTask(Task& task);
    bool ProcessSingleFile(Task& task);
    bool ProcessArchiveTask(Task& task);
    fs::path BuildTarget(const fs::path& source, const fs::path& relative) const;
    fs::path ArchiveOutputFor(const fs::path& source, const fs::path& target, bool* fallback) const;
    bool ShouldSkipName(const std::wstring& name) const;
    bool AlreadyCompleted(const fs::path& source, const fs::path& target, uint64_t hash, bool archive) const;
    void MarkCurrent(const fs::path& path);

    const Config& config_;
    std::wstring data_dir_;
    Job& job_;
    fs::path source_root_;
    fs::path output_root_;
    PipelineOptions options_;
    std::unique_ptr<ResumeStore> resume_;

    std::mutex queue_mutex_;
    std::condition_variable queue_cv_;
    std::deque<Task> file_queue_;
    std::deque<Task> archive_queue_;
    std::set<std::wstring> active_paths_;
    bool closing_ = false;
    std::atomic<bool> stopping_{false};
    std::vector<std::thread> workers_;
    std::unique_ptr<CapacityGate> gate_;
    uint64_t queued_bytes_ = 0;
    bool started_ = false;
};

} // namespace fu
