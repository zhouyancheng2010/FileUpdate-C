#pragma once

#include <atomic>
#include <deque>
#include <functional>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "config.h"
#include "job.h"
#include "watch.h"

namespace fu {

class Engine {
public:
    using SendFn = std::function<void(const Json&)>;

    explicit Engine(std::wstring data_dir);
    ~Engine();

    bool Initialize(SendFn send, std::wstring* error);
    Json Handle(const Json& request);
    void Shutdown();
    bool ShuttingDown() const { return shutting_down_.load(); }

private:
    Json HandleStartJob(const Json& request);
    Json HandleStartWatch(const Json& request);
    Json HandleStopWatch();
    Json HandleScanWatchNow();
    Json HandleCancelJob(const Json& request);
    Json HandleUpdateConfig(const Json& request);
    Json HandleClearHistory(const Json& request);
    Json HandleListDirectory(const Json& request);
    Json HandleValidate(const Json& request);
    Json CurrentState() const;
    Json BuildEngineInfo() const;

    void StartWatchInternal(const std::wstring& source,
                            const std::wstring& output,
                            bool scan_on_start,
                            bool automatic);
    void StartDirectoryThread(std::shared_ptr<Job> job,
                              const Config& config,
                              const fs::path& source,
                              const fs::path& output,
                              PipelineOptions options);
    void StartFilesThread(std::shared_ptr<Job> job,
                          const Config& config,
                          const fs::path& output,
                          std::vector<fs::path> files,
                          PipelineOptions options);
    void ResumeWatchAfterJob(bool had_watch, const Config& config);
    void AcquirePowerRequest();
    void ReleasePowerRequest();
    void OnJobFinished(const std::shared_ptr<Job>& job);
    void ProgressLoop();
    void Emit(const std::string& event, const Json& data) const;
    void EmitState() const;
    void LoadHistory();
    void SaveHistory() const;
    void AppendHistory(const Json& summary);
    PipelineOptions OptionsFromConfig(const Config& config, bool inplace, bool watch) const;
    Json BuildHistoryEntry(const Job& job) const;
    std::wstring ActiveJobDescriptorPath() const;
    bool PersistJobDescriptor(const std::string& mode,
                              const std::wstring& source,
                              const std::wstring& output,
                              const PipelineOptions& options,
                              bool reset_resume,
                              std::wstring* error);
    void ClearJobDescriptor() const;
    bool ResumeInterruptedJob();

    std::wstring data_dir_;
    ConfigStore config_store_;
    mutable std::mutex mutex_;
    SendFn send_;
    std::atomic<bool> running_{false};
    std::atomic<bool> shutting_down_{false};
    std::thread progress_thread_;
    std::thread job_thread_;
    std::shared_ptr<Job> active_job_;
    std::unique_ptr<WatchService> watch_;
    void* power_request_ = nullptr;
    std::deque<Json> history_;
    int64_t started_ms_ = 0;
};

} // namespace fu
