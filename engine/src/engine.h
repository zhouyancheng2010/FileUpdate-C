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

// 命名管道调用方身份。由 service_pipe.cpp 用 Windows 内核提供的调用方令牌
// （GetNamedPipeClientProcessId / ImpersonateNamedPipeClient）填充，绝不采信
// 客户端在 JSON 里自报的身份。
struct CallerContext {
    // true：本地 stdio 引擎（进程即调用方）或 SYSTEM/已提权管理员。
    bool privileged = false;
    // 是否成功取得调用方令牌；false 时一律拒绝服务。
    bool authenticated = false;
    bool system = false;
    bool elevated = false;
    bool administrator = false;
    // 服务自身发起的入口（自动监控、恢复）。system=true 时按 SYSTEM 路径策略
    // 执行：拒绝 UNC/设备路径、其他用户 Profile、重解析点与系统保护目录。
    bool service_entry = false;
    unsigned long pid = 0;
    std::string sid;
    std::string account;
    // 请求来源："web"（浏览器路径任务/原地任务）或 "web-upload"（Web 上传
    // 内部任务）。Web 路径任务必须同时满足 webAllowPathJobs 与调用方特权。
    std::string origin;
    // 调用方自己的用户目录（GetUserProfileDirectoryW）。用于把非管理员限制在
    // 自己的用户目录内，防止 SYSTEM 引擎代读其他用户的 Profile。
    std::wstring profile_dir;
    // 调用方进程令牌复制出的模拟令牌（HANDLE），生命周期由 service_pipe 管理。
    void* token = nullptr;
};

class Engine {
public:
    using SendFn = std::function<void(const Json&)>;

    explicit Engine(std::wstring data_dir);
    ~Engine();

    bool Initialize(SendFn send, std::wstring* error);
    // 本地 stdio 模式：进程所有者即调用方，等价于受信任调用方。
    Json Handle(const Json& request);
    // 服务自身入口（自动监控/恢复）：使用 SYSTEM 调用方上下文执行路径策略，
    // 不能因为“调用方是 SYSTEM”就跳过保护目录/UNC/Profile 检查（P0-2）。
    Json HandleAsService(const Json& request);
    // 命名管道模式：按调用方能力分级执行命令。
    Json Handle(const Json& request, const CallerContext& caller);
    void Shutdown();
    bool ShuttingDown() const { return shutting_down_.load(); }

private:
    Json HandleStartJob(const Json& request, const CallerContext& caller);
    Json HandleStartWatch(const Json& request, const CallerContext& caller);
    Json HandleStopWatch();
    Json HandleScanWatchNow();
    Json HandleCancelJob(const Json& request);
    Json HandleUpdateConfig(const Json& request, const CallerContext& caller);
    Json HandleClearHistory(const Json& request);
    Json HandleListDirectory(const Json& request, const CallerContext& caller);
    Json HandleValidate(const Json& request, const CallerContext& caller);
    Json CurrentState() const;
    Json CurrentStateForCaller(const CallerContext& caller) const;
    Json BuildEngineInfo() const;
    std::string CheckCommandCapability(const std::string& command,
                                       const Json& request,
                                       const CallerContext& caller) const;
    bool CheckCallerPathAccess(const CallerContext& caller,
                               const std::wstring& raw_path,
                               bool write,
                               bool allow_missing_leaf,
                               std::wstring* resolved,
                               std::wstring* error) const;
    bool IsPathForbiddenForCaller(const CallerContext& caller,
                                  const std::wstring& path_key,
                                  std::wstring* error) const;
    bool IsServiceOwnedPath(const std::wstring& path_key) const;
    bool RevalidateResolvedPath(const CallerContext& caller,
                                const std::wstring& expected,
                                bool directory,
                                std::wstring* error) const;
    void RedactConfigForCaller(Json& config, const CallerContext& caller) const;
    void LogDeniedCaller(const std::string& command, const CallerContext& caller) const;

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
