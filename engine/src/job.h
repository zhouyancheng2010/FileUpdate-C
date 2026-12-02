#pragma once

#include <atomic>
#include <cstdint>
#include <mutex>
#include <string>
#include <vector>

#include "json.hpp"

namespace fu {

using Json = nlohmann::json;

class Job {
public:
    Job(std::string id,
        std::string mode,
        std::wstring source,
        std::wstring output,
        bool inplace,
        bool watch);

    const std::string& Id() const { return id_; }
    const std::string& Mode() const { return mode_; }
    const std::wstring& Source() const { return source_; }
    const std::wstring& Output() const { return output_; }
    bool InPlace() const { return inplace_; }
    bool IsWatch() const { return watch_; }

    void SetState(const std::string& state, const std::string& message = {});
    void SetCurrent(const std::wstring& path);
    void SetCurrentText(const std::string& text);
    void SetStage(const std::string& stage);
    void Finish(const std::string& state, const std::string& message = {});
    void RequestCancel() { cancel_requested_.store(true, std::memory_order_relaxed); }
    bool CancelRequested() const { return cancel_requested_.load(std::memory_order_relaxed); }
    bool IsFinished() const;

    void AddDiscovered(uint64_t count = 1);
    void AddCompleted(uint64_t count = 1);
    void AddSkipped(uint64_t count = 1);
    void AddFailed(uint64_t count = 1);
    void AddWarning(const std::wstring& path,
                    const std::wstring& reason,
                    const std::wstring& head,
                    uint64_t size);
    void AddTotalBytes(uint64_t bytes);
    void AddDoneBytes(uint64_t bytes);
    void SetResumeCount(size_t count);
    void SetQueueDepth(uint64_t depth);

    Json Snapshot() const;
    Json Summary() const;

    std::atomic<uint64_t> discovered{0};
    std::atomic<uint64_t> completed{0};
    std::atomic<uint64_t> failed{0};
    std::atomic<uint64_t> skipped{0};
    std::atomic<uint64_t> warnings{0};
    std::atomic<uint64_t> bytes_total{0};
    std::atomic<uint64_t> bytes_done{0};
    std::atomic<uint64_t> queue_depth{0};

private:
    std::string id_;
    std::string mode_;
    std::wstring source_;
    std::wstring output_;
    bool inplace_ = false;
    bool watch_ = false;
    std::atomic<bool> cancel_requested_{false};
    std::atomic<size_t> resume_count_{0};
    mutable std::mutex state_mutex_;
    mutable std::mutex warnings_mutex_;
    std::vector<Json> warning_items_;
    std::string state_ = "queued";
    std::string message_;
    std::string current_;
    std::string stage_;
    int64_t started_ms_ = 0;
    int64_t finished_ms_ = 0;
};

std::string NewJobId();

} // namespace fu
