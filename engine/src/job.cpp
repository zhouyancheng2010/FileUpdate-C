#include "job.h"
#include "util.h"

#include <cmath>
#include <iomanip>
#include <random>
#include <sstream>

namespace fu {

std::string NewJobId() {
    static std::atomic<uint64_t> counter{0};
    const uint64_t value = static_cast<uint64_t>(NowMillis()) * 1000ULL +
                           (counter.fetch_add(1) & 999ULL);
    std::ostringstream os;
    os << std::hex << value;
    return os.str();
}

Job::Job(std::string id,
         std::string mode,
         std::wstring source,
         std::wstring output,
         bool inplace,
         bool watch)
    : id_(std::move(id)),
      mode_(std::move(mode)),
      source_(std::move(source)),
      output_(std::move(output)),
      inplace_(inplace),
      watch_(watch),
      started_ms_(NowMillis()) {}

void Job::SetState(const std::string& state, const std::string& message) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    state_ = state;
    if (!message.empty()) {
        message_ = message;
    }
}

void Job::SetCurrent(const std::wstring& path) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    current_ = Utf8(path);
}

void Job::SetCurrentText(const std::string& text) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    current_ = text;
}

void Job::SetStage(const std::string& stage) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    stage_ = stage;
}

void Job::Finish(const std::string& state, const std::string& message) {
    std::lock_guard<std::mutex> lock(state_mutex_);
    state_ = state;
    if (!message.empty()) {
        message_ = message;
    }
    if (finished_ms_ == 0) {
        finished_ms_ = NowMillis();
    }
}

bool Job::IsFinished() const {
    std::lock_guard<std::mutex> lock(state_mutex_);
    return state_ == "completed" || state_ == "completed_with_warnings" ||
           state_ == "cancelled" || state_ == "error" || state_ == "stopped";
}

void Job::AddDiscovered(uint64_t count) {
    discovered.fetch_add(count, std::memory_order_relaxed);
}

void Job::AddCompleted(uint64_t count) {
    completed.fetch_add(count, std::memory_order_relaxed);
}

void Job::AddSkipped(uint64_t count) {
    skipped.fetch_add(count, std::memory_order_relaxed);
}

void Job::AddFailed(uint64_t count) {
    failed.fetch_add(count, std::memory_order_relaxed);
}

void Job::AddWarning(const std::wstring& path,
                     const std::wstring& reason,
                     const std::wstring& head,
                     uint64_t size) {
    warnings.fetch_add(1, std::memory_order_relaxed);
    std::lock_guard<std::mutex> lock(warnings_mutex_);
    // 最多保留 1000 条路径，避免异常目录把内存和状态 JSON 撑爆。
    if (warning_items_.size() >= 1000) {
        return;
    }
    warning_items_.push_back(Json{
        {"path", Utf8(path)},
        {"reason", Utf8(reason)},
        {"head", Utf8(head)},
        {"size", size},
    });
}

void Job::AddTotalBytes(uint64_t bytes) {
    bytes_total.fetch_add(bytes, std::memory_order_relaxed);
}

void Job::AddDoneBytes(uint64_t bytes) {
    bytes_done.fetch_add(bytes, std::memory_order_relaxed);
}

void Job::SetResumeCount(size_t count) {
    resume_count_.store(count, std::memory_order_relaxed);
}

void Job::SetQueueDepth(uint64_t depth) {
    queue_depth.store(depth, std::memory_order_relaxed);
}

Json Job::Snapshot() const {
    Json value;
    value["id"] = id_;
    value["mode"] = mode_;
    value["source"] = Utf8(source_);
    value["output"] = Utf8(output_);
    value["inplace"] = inplace_;
    value["watch"] = watch_;
    const uint64_t done_bytes = bytes_done.load(std::memory_order_relaxed);
    const uint64_t total_bytes = bytes_total.load(std::memory_order_relaxed);
    const uint64_t done = completed.load(std::memory_order_relaxed);
    const uint64_t failed_count = failed.load(std::memory_order_relaxed);
    const uint64_t skipped_count = skipped.load(std::memory_order_relaxed);
    value["discovered"] = discovered.load(std::memory_order_relaxed);
    value["completed"] = done + skipped_count;
    value["completedFiles"] = done;
    value["skipped"] = skipped_count;
    value["failed"] = failed_count;
    value["warningCount"] = warnings.load(std::memory_order_relaxed);
    {
        std::lock_guard<std::mutex> lock(warnings_mutex_);
        value["warnings"] = warning_items_;
    }
    value["bytesTotal"] = total_bytes;
    value["bytesDone"] = done_bytes;
    value["queueDepth"] = queue_depth.load(std::memory_order_relaxed);
    value["resumeCount"] = resume_count_.load(std::memory_order_relaxed);
    value["cancelRequested"] = cancel_requested_.load(std::memory_order_relaxed);

    int64_t started = 0;
    int64_t finished = 0;
    {
        std::lock_guard<std::mutex> lock(state_mutex_);
        value["state"] = state_;
        value["message"] = message_;
        value["current"] = current_;
        value["stage"] = stage_;
        started = started_ms_;
        finished = finished_ms_;
    }
    const int64_t end = finished > 0 ? finished : NowMillis();
    const int64_t elapsed = std::max<int64_t>(1, end - started);
    value["startedAt"] = started;
    value["finishedAt"] = finished;
    value["elapsedMs"] = elapsed;
    const double seconds = static_cast<double>(elapsed) / 1000.0;
    uint64_t speed = static_cast<uint64_t>(static_cast<double>(done_bytes) / seconds);
    value["speed"] = speed;
    value["speedText"] = FormatBytes(speed) + "/s";

    double percent = 0.0;
    if (total_bytes > 0) {
        percent = static_cast<double>(done_bytes) * 100.0 / static_cast<double>(total_bytes);
    } else if (done + failed_count + skipped_count > 0) {
        percent = 100.0;
    }
    value["percent"] = std::clamp(percent, 0.0, 100.0);
    int64_t eta = -1;
    if (total_bytes > done_bytes && speed > 0) {
        eta = static_cast<int64_t>((total_bytes - done_bytes) / speed) * 1000;
    }
    value["etaMs"] = eta;
    value["etaText"] = eta >= 0 ? FormatDuration(eta) : std::string("--");
    return value;
}

Json Job::Summary() const {
    Json value = Snapshot();
    value["finishedAtText"] = NowIso();
    return value;
}

} // namespace fu
