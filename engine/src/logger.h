#pragma once

#include <deque>
#include <fstream>
#include <functional>
#include <mutex>
#include <string>
#include <vector>

namespace fu {

enum class LogLevel {
    Debug = 0,
    Info = 1,
    Warn = 2,
    Error = 3
};

struct LogEntry {
    int64_t time_ms = 0;
    std::string time_text;
    LogLevel level = LogLevel::Info;
    std::string level_text;
    std::string job_id;
    std::string message;
};

class Logger {
public:
    static Logger& Instance();

    void Init(const std::wstring& data_dir);
    void Shutdown();
    void SetSink(std::function<void(const LogEntry&)> sink);
    void SetDebugEnabled(bool enabled);
    bool DebugEnabled() const;

    void Debug(const std::string& message, const std::string& job_id = {});
    void Info(const std::string& message, const std::string& job_id = {});
    void Warn(const std::string& message, const std::string& job_id = {});
    void Error(const std::string& message, const std::string& job_id = {});

    std::vector<LogEntry> Recent(size_t limit) const;
    std::wstring LogFilePath() const;

private:
    Logger() = default;
    void Write(LogLevel level, const std::string& message, const std::string& job_id);
    void RotateIfNeeded();

    mutable std::mutex mutex_;
    std::ofstream file_;
    std::wstring log_path_;
    std::deque<LogEntry> recent_;
    std::function<void(const LogEntry&)> sink_;
    bool debug_enabled_ = false;
    uint64_t bytes_written_ = 0;
    bool initialized_ = false;
};

const char* LogLevelName(LogLevel level);

} // namespace fu
