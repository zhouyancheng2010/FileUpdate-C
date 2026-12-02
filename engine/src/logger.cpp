#include "logger.h"
#include "util.h"

#include <filesystem>

namespace fu {

namespace {
constexpr size_t kMaxRecent = 5000;
constexpr uint64_t kRotateBytes = 8ull * 1024ull * 1024ull;
constexpr int kMaxArchives = 5;
} // namespace

Logger& Logger::Instance() {
    static Logger logger;
    return logger;
}

const char* LogLevelName(LogLevel level) {
    switch (level) {
    case LogLevel::Debug: return "debug";
    case LogLevel::Info: return "info";
    case LogLevel::Warn: return "warn";
    case LogLevel::Error: return "error";
    }
    return "info";
}

void Logger::Init(const std::wstring& data_dir) {
    std::lock_guard<std::mutex> lock(mutex_);
    if (initialized_) {
        return;
    }
    const fs::path log_dir = fs::path(data_dir) / L"logs";
    std::wstring error;
    EnsureDirectory(log_dir, &error);
    log_path_ = (log_dir / L"engine.log").wstring();
    file_.open(log_path_, std::ios::binary | std::ios::app);
    if (file_.is_open()) {
        file_.seekp(0, std::ios::end);
        const auto position = file_.tellp();
        if (position > 0) {
            bytes_written_ = static_cast<uint64_t>(position);
        }
    }
    initialized_ = true;
}

void Logger::Shutdown() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (file_.is_open()) {
        file_.flush();
        file_.close();
    }
    initialized_ = false;
}

void Logger::SetSink(std::function<void(const LogEntry&)> sink) {
    std::lock_guard<std::mutex> lock(mutex_);
    sink_ = std::move(sink);
}

void Logger::SetDebugEnabled(bool enabled) {
    std::lock_guard<std::mutex> lock(mutex_);
    debug_enabled_ = enabled;
}

bool Logger::DebugEnabled() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return debug_enabled_;
}

void Logger::Debug(const std::string& message, const std::string& job_id) {
    Write(LogLevel::Debug, message, job_id);
}

void Logger::Info(const std::string& message, const std::string& job_id) {
    Write(LogLevel::Info, message, job_id);
}

void Logger::Warn(const std::string& message, const std::string& job_id) {
    Write(LogLevel::Warn, message, job_id);
}

void Logger::Error(const std::string& message, const std::string& job_id) {
    Write(LogLevel::Error, message, job_id);
}

void Logger::Write(LogLevel level, const std::string& message, const std::string& job_id) {
    LogEntry entry;
    entry.time_ms = NowMillis();
    entry.time_text = NowIso();
    entry.level = level;
    entry.level_text = LogLevelName(level);
    entry.job_id = job_id;
    entry.message = message;

    std::function<void(const LogEntry&)> sink;
    bool should_emit = true;
    {
        std::lock_guard<std::mutex> lock(mutex_);
        if (level == LogLevel::Debug && !debug_enabled_) {
            should_emit = false;
        }
        if (should_emit) {
            recent_.push_back(entry);
            if (recent_.size() > kMaxRecent) {
                recent_.pop_front();
            }
        }
        if (file_.is_open()) {
            std::string line = "[" + entry.time_text + "][" + entry.level_text + "]";
            if (!job_id.empty()) {
                line += "[" + job_id + "]";
            }
            line += " " + message + "\r\n";
            file_.write(line.data(), static_cast<std::streamsize>(line.size()));
            file_.flush();
            bytes_written_ += line.size();
            RotateIfNeeded();
        }
        sink = sink_;
    }
    if (should_emit && sink) {
        sink(entry);
    }
}

void Logger::RotateIfNeeded() {
    if (bytes_written_ < kRotateBytes || !file_.is_open()) {
        return;
    }
    file_.flush();
    file_.close();
    for (int index = kMaxArchives - 1; index >= 1; --index) {
        const std::wstring from = log_path_ + L"." + std::to_wstring(index);
        const std::wstring to = log_path_ + L"." + std::to_wstring(index + 1);
        if (PathExists(from)) {
            DeleteFileNative(to);
            MoveFileExW(from.c_str(), to.c_str(), MOVEFILE_REPLACE_EXISTING);
        }
    }
    const std::wstring first = log_path_ + L".1";
    DeleteFileNative(first);
    MoveFileExW(log_path_.c_str(), first.c_str(), MOVEFILE_REPLACE_EXISTING);
    file_.open(log_path_, std::ios::binary | std::ios::trunc);
    bytes_written_ = 0;
}

std::vector<LogEntry> Logger::Recent(size_t limit) const {
    std::lock_guard<std::mutex> lock(mutex_);
    std::vector<LogEntry> result;
    const size_t start = recent_.size() > limit ? recent_.size() - limit : 0;
    result.reserve(recent_.size() - start);
    for (size_t index = start; index < recent_.size(); ++index) {
        result.push_back(recent_[index]);
    }
    return result;
}

std::wstring Logger::LogFilePath() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return log_path_;
}

} // namespace fu
