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
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif

#include "engine.h"
#include "file_processor.h"
#include "logger.h"
#include "util.h"

#include <aclapi.h>

#include <algorithm>
#include <chrono>
#include <fstream>
#include <set>
#include <thread>

#pragma comment(lib, "PowrProf.lib")

namespace fu {

namespace {
constexpr const char* kVersion = "1.0.25";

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

// ---------------------------------------------------------------------------
// 调用方能力检查（1.0.22 P0-1）
//
// 服务以 LocalSystem 运行；命名管道对普通用户开放连接，但 Engine 必须按调用方
// 令牌判断能力。这里用调用方进程令牌做文件 ACL 检查（AccessCheck），而不是让
// 客户端自报身份，也不依赖“普通用户可访问的目录”这种字符串假设。
// ---------------------------------------------------------------------------

bool AccessCheckOnHandle(HANDLE object, HANDLE token, DWORD desired_access) {
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD status = GetSecurityInfo(
        object, SE_FILE_OBJECT,
        OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        nullptr, nullptr, nullptr, nullptr, &descriptor);
    if (status != ERROR_SUCCESS || descriptor == nullptr) {
        return false;
    }
    GENERIC_MAPPING mapping{};
    mapping.GenericRead = FILE_GENERIC_READ;
    mapping.GenericWrite = FILE_GENERIC_WRITE;
    mapping.GenericExecute = FILE_GENERIC_EXECUTE;
    mapping.GenericAll = FILE_ALL_ACCESS;
    PRIVILEGE_SET privileges{};
    DWORD privileges_size = sizeof(privileges);
    DWORD granted = 0;
    BOOL access_status = FALSE;
    const BOOL ok = AccessCheck(descriptor, token, desired_access, &mapping, &privileges,
                                &privileges_size, &granted, &access_status);
    LocalFree(descriptor);
    return ok != FALSE && access_status != FALSE;
}

CallerContext ServiceCaller() {
    CallerContext service;
    service.privileged = true;
    service.authenticated = true;
    service.system = true;
    service.elevated = true;
    service.administrator = true;
    service.service_entry = true;
    service.account = "NT AUTHORITY\\SYSTEM";
    service.sid = "S-1-5-18";
    return service;
}


bool PathUnderKey(const std::wstring& key, const std::wstring& root) {
    if (root.empty()) {
        return false;
    }
    if (key == root) {
        return true;
    }
    if (key.size() <= root.size() || key.compare(0, root.size(), root) != 0) {
        return false;
    }
    return key[root.size()] == L'\\' || root.back() == L'\\';
}

std::wstring FirstComponentAfter(const std::wstring& key, const std::wstring& root) {
    if (key.size() <= root.size() + 1) {
        return {};
    }
    const size_t begin = root.size() + 1;
    const size_t end = key.find(L'\\', begin);
    return key.substr(begin, end == std::wstring::npos ? std::wstring::npos : end - begin);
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
        if (IsProcessSystem()) {
            // 无法建立可信配置（目录 ACL 不安全/配置损坏）时，SYSTEM 服务
            // 不能回退到“默认自动监控 + Web 开启”，必须默认关闭高风险入口。
            Config& fallback = config_store_.Get();
            fallback.auto_start_watch = false;
            fallback.web_enabled = false;
            fallback.web_allow_path_jobs = false;
        }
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
        CallerContext boot;
        boot.privileged = true;
        boot.authenticated = true;
        if (IsProcessSystem()) {
            boot = ServiceCaller();
        }
        std::wstring source_resolved;
        std::wstring output_resolved;
        std::wstring path_error;
        std::wstring validation;
        // 自动监控是“无交互调用方”的 SYSTEM 入口：必须按服务路径策略校验
        // （拒绝保护目录、UNC/设备路径、其他用户 Profile、联接点），不能直接
        // 复用 privileged=true 绕过检查（P0-2）。
        if (!CheckCallerPathAccess(boot, Wide(config.source_dir), false, true,
                                   &source_resolved, &path_error) ||
            !CheckCallerPathAccess(boot, Wide(config.output_dir), true, true,
                                   &output_resolved, &path_error) ||
            !config_store_.Validate(source_resolved, output_resolved, false, &validation,
                                    boot.system || boot.service_entry)) {
            const std::wstring reason = path_error.empty() ? validation : path_error;
            Logger::Instance().Warn("[security] 自动监控未启动：启动目录未通过安全策略：" +
                                    Utf8(reason));
        } else {
            std::wstring mkdir_error;
            // 首次安装/换机后默认目录可能还不存在；自动创建后再启动监控，
            // 否则服务会一直处于“等待桌面端配置”，用户看到监控默认未开启。
            if (!EnsureDirectory(fs::path(source_resolved), &mkdir_error) ||
                !EnsureDirectory(fs::path(output_resolved), &mkdir_error)) {
                Logger::Instance().Warn("[security] 自动监控未启动：无法创建目录：" +
                                        Utf8(mkdir_error));
            } else if (!RevalidateResolvedPath(boot, output_resolved, true, &path_error) ||
                       !RevalidateResolvedPath(boot, source_resolved, true, &path_error)) {
                Logger::Instance().Warn("[security] 自动监控未启动：" + Utf8(path_error));
            } else {
                StartWatchInternal(source_resolved, output_resolved,
                                   config.watch_scan_on_start, true);
            }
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
        // active-job.json 位于数据目录；1.0.23 起配置目录已收紧为管理员专属，
        // 但仍按“不可信输入”处理：规范化最终路径并套用服务路径策略。
        const bool system_context = IsProcessSystem();
        std::wstring source_final;
        std::wstring output_final;
        std::wstring path_error;
        if (!CanonicalizePathForPolicy(source, false, !system_context, &source_final, &path_error) ||
            (!inplace &&
             !CanonicalizePathForPolicy(output, true, !system_context, &output_final, &path_error))) {
            Logger::Instance().Warn("中断任务的源或输出路径无效：" + Utf8(path_error));
            ClearJobDescriptor();
            return false;
        }
        if (inplace) {
            output_final = source_final;
        }
        if (system_context) {
            std::wstring reparse;
            if (HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(source_final)),
                                         &reparse) ||
                (!inplace &&
                 HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(output_final)),
                                          &reparse))) {
                Logger::Instance().Warn("中断任务路径包含联接点/符号链接：" + Utf8(reparse));
                ClearJobDescriptor();
                return false;
            }
        }
        Config config = config_store_.Get();
        std::wstring validation;
        if (!config_store_.Validate(source_final, output_final, inplace, &validation,
                                    system_context)) {
            Logger::Instance().Warn("中断任务无法恢复：" + Utf8(validation));
            ClearJobDescriptor();
            return false;
        }
        if (!inplace && !EnsureDirectory(output_final, &validation)) {
            Logger::Instance().Warn("中断任务无法恢复：" + Utf8(validation));
            ClearJobDescriptor();
            return false;
        }
        if (!inplace) {
            CallerContext review_caller;
            review_caller.privileged = true;
            review_caller.authenticated = true;
            if (system_context) {
                review_caller = ServiceCaller();
            }
            if (!RevalidateResolvedPath(review_caller, output_final, true, &path_error)) {
                Logger::Instance().Warn("中断任务无法恢复：" + Utf8(path_error));
                ClearJobDescriptor();
                return false;
            }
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
        auto job = std::make_shared<Job>(NewJobId(), mode, source_final, output_final, inplace, false);
        job->SetState("running", "正在恢复中断任务");
        {
            std::lock_guard<std::mutex> lock(mutex_);
            if (active_job_ && !active_job_->IsFinished()) {
                return false;
            }
            active_job_ = job;
        }
        Emit("job", job->Snapshot());
        job_thread_ = std::thread([this, job, config, source_final, output_final, options]() {
            StartDirectoryThread(job, config, fs::path(source_final), fs::path(output_final),
                                 options);
        });
        Logger::Instance().Info("[job] 正在恢复中断任务：" + Utf8(source_final), job->Id());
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

Json Engine::CurrentStateForCaller(const CallerContext& caller) const {
    Json state = CurrentState();
    if (state.contains("config") && state["config"].is_object()) {
        RedactConfigForCaller(state["config"], caller);
    }
    return state;
}

bool Engine::IsServiceOwnedPath(const std::wstring& path_key) const {
    if (path_key.empty()) {
        return false;
    }
    std::vector<std::wstring> roots;
    roots.push_back(PathKey(data_dir_));
    for (const auto& root : TrustedToolRoots()) {
        roots.push_back(root);
    }
    // 只在真实的打包布局下把整个安装根当作服务目录；开发/测试目录
    // （...\engine\build\FileUpdateCore.exe）不能被误判成安装根，否则
    // test/runtime 等测试路径会被拒绝。
    const fs::path module(GetModuleDirectory());
    const std::wstring module_key = PathKey(module);
    if (EndsWithI(module_key, L"\\resources\\engine\\service") ||
        EndsWithI(module_key, L"\\resources\\engine")) {
        fs::path install_root = module;
        if (IEquals(module.filename().wstring(), L"service")) {
            install_root = install_root.parent_path(); // engine
        }
        install_root = install_root.parent_path();     // resources
        install_root = install_root.parent_path();     // install root
        if (!install_root.empty()) {
            roots.push_back(PathKey(install_root));
        }
    }
    for (const auto& root : roots) {
        if (root.empty()) {
            continue;
        }
        if (path_key == root ||
            (path_key.size() > root.size() && path_key.compare(0, root.size(), root) == 0 &&
             (path_key[root.size()] == L'\\' || root.back() == L'\\'))) {
            return true;
        }
    }
    return false;
}

bool Engine::IsPathForbiddenForCaller(const CallerContext& caller,
                                      const std::wstring& path_key,
                                      std::wstring* error) const {
    auto fail = [&](const std::wstring& message) {
        if (error) {
            *error = message;
        }
        return true;
    };
    if (path_key.empty()) {
        return fail(L"路径为空");
    }
    const bool system_context = caller.system || caller.service_entry;
    const bool internal_upload = caller.origin == "web-upload";
    const std::wstring data_key = PathKey(data_dir_);
    const bool under_data = path_key == data_key ||
                            (path_key.size() > data_key.size() &&
                             path_key.compare(0, data_key.size(), data_key) == 0 &&
                             path_key[data_key.size()] == L'\\');
    // 1.0.23：系统保护目录对所有调用方生效。特权只绕过“用户 ACL”检查，
    // 不绕过系统保护策略（P0-3）。应用自己的 data 目录除外（Web 上传需要）。
    if (!under_data && IsProtectedSystemPath(path_key)) {
        return fail(L"禁止对系统保护目录执行该操作");
    }
    // FileUpdate 数据/安装/工具目录：只允许 Web 上传内部任务使用，
    // 普通路径任务（含 Web 路径任务/原地任务）一律拒绝，防止覆盖 config.json、
    // active-job.json 或 tools 下的程序。
    if (!internal_upload && IsServiceOwnedPath(path_key)) {
        return fail(L"该路径属于 FileUpdate 服务/安装目录，路径任务不可使用");
    }
    // 卷根（D:\ 等）会被 SYSTEM 递归读取整盘。
    const std::wstring volume_root = PathKey(VolumeRootOf(path_key));
    if (!volume_root.empty() && volume_root.size() <= 3 && path_key == volume_root) {
        if (!caller.privileged) {
            return fail(L"非管理员不能直接处理整个磁盘根目录");
        }
        if (system_context) {
            return fail(L"服务自动入口不能直接处理整个磁盘根目录");
        }
    }
    // SYSTEM/服务上下文：拒绝其他用户 Profile（Public 除外），避免 SYSTEM
    // 读取他人私有目录或把数据写入他人可读位置。
    if (system_context && IsOtherUserProfilePath(path_key)) {
        return fail(L"服务上下文只能处理 Public 或非 Profile 目录，不能处理其他用户 Profile");
    }
    if (caller.privileged) {
        return false;
    }
    // 非管理员：只能处理自己的用户目录（Public/Default 等公共目录除外）。
    if (IsOtherUserProfilePath(path_key)) {
        const std::wstring profile_key = caller.profile_dir.empty()
                                             ? std::wstring()
                                             : PathKey(caller.profile_dir);
        if (profile_key.empty() || path_key != profile_key &&
            (path_key.size() <= profile_key.size() ||
             path_key.compare(0, profile_key.size(), profile_key) != 0 ||
             path_key[profile_key.size()] != L'\\')) {
            return fail(L"非管理员只能处理自己的用户目录");
        }
    }
    return false;
}

bool Engine::CheckCallerPathAccess(const CallerContext& caller,
                                   const std::wstring& raw_path,
                                   bool write,
                                   bool allow_missing_leaf,
                                   std::wstring* resolved,
                                   std::wstring* error) const {
    auto fail = [&](const std::wstring& message) {
        if (error) {
            *error = message;
        }
        return false;
    };
    const bool system_context = caller.system || caller.service_entry;
    // 特权调用方只允许普通 DOS 绝对路径；SYSTEM 上下文拒绝 UNC（避免
    // SYSTEM 向攻击者 SMB 认证）。非特权用户同样不允许 UNC/设备路径。
    const bool allow_unc = caller.privileged && !system_context;
    std::wstring final_path;
    std::wstring reason;
    if (!CanonicalizePathForPolicy(raw_path, allow_missing_leaf, allow_unc,
                                   &final_path, &reason)) {
        return fail(reason);
    }
    if (system_context) {
        std::wstring reparse;
        if (HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(raw_path)),
                                     &reparse)) {
            return fail(L"路径包含符号链接/联接点：" + reparse);
        }
    }
    if (IsPathForbiddenForCaller(caller, PathKey(final_path), error)) {
        return false;
    }
    if (caller.privileged) {
        if (resolved) {
            *resolved = final_path;
        }
        return true;
    }
    if (!caller.authenticated || caller.token == nullptr) {
        return fail(L"无法验证调用方身份，已拒绝该路径");
    }
    // 找到最近的已存在祖先；输出目录允许尚不存在。
    std::wstring existing = final_path;
    std::vector<std::wstring> missing;
    while (!PathExists(existing)) {
        if (!allow_missing_leaf) {
            return fail(L"路径不存在：" + final_path);
        }
        const fs::path current(existing);
        const std::wstring leaf = current.filename().wstring();
        if (leaf.empty() || !current.has_parent_path()) {
            return fail(L"路径不存在：" + final_path);
        }
        missing.insert(missing.begin(), leaf);
        const std::wstring parent = current.parent_path().wstring();
        if (parent.empty() || parent == existing) {
            return fail(L"路径不存在：" + final_path);
        }
        existing = parent;
    }
    HANDLE handle = CreateFileW(ExtendedPath(existing).c_str(),
                                FILE_READ_ATTRIBUTES | READ_CONTROL,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        return fail(L"调用方无权访问该路径：" + existing);
    }
    const DWORD attributes = GetFileAttributesW(ExtendedPath(existing).c_str());
    const bool is_directory = attributes != INVALID_FILE_ATTRIBUTES &&
                              (attributes & FILE_ATTRIBUTE_DIRECTORY) != 0;
    DWORD desired = 0;
    if (write) {
        desired = is_directory ? (FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY)
                               : (FILE_WRITE_DATA | FILE_APPEND_DATA);
    } else {
        desired = is_directory ? (FILE_LIST_DIRECTORY | FILE_READ_ATTRIBUTES)
                               : (FILE_READ_DATA | FILE_READ_ATTRIBUTES);
    }
    const bool allowed = AccessCheckOnHandle(handle, static_cast<HANDLE>(caller.token), desired);
    std::wstring handle_final = FinalPathOfHandle(handle);
    CloseHandle(handle);
    if (!allowed) {
        return fail(write ? L"调用方无权写入该路径：" + existing
                          : L"调用方无权读取该路径：" + existing);
    }
    if (!handle_final.empty() && !missing.empty()) {
        for (const auto& component : missing) {
            handle_final = Join(handle_final, component);
        }
    }
    if (!handle_final.empty() && PathKey(handle_final) != PathKey(final_path)) {
        // 两次解析结果不一致：路径在检查期间发生变化（junction/重命名）。
        return fail(L"路径在安全检查期间发生变化，请重试");
    }
    if (IsPathForbiddenForCaller(caller, PathKey(final_path), error)) {
        return false;
    }
    if (resolved) {
        *resolved = final_path;
    }
    return true;
}

bool Engine::RevalidateResolvedPath(const CallerContext& caller,
                                    const std::wstring& expected,
                                    bool directory,
                                    std::wstring* error) const {
    const bool system_context = caller.system || caller.service_entry;
    std::wstring final_path;
    std::wstring reason;
    if (!CanonicalizePathForPolicy(expected, false, caller.privileged && !system_context,
                                   &final_path, &reason)) {
        if (error) *error = L"目录创建后无法复核：" + reason;
        return false;
    }
    if (PathKey(final_path) != PathKey(expected)) {
        if (error) *error = L"目录在检查后发生变化（可能存在联接点/重命名竞态）";
        return false;
    }
    if (directory ? !DirectoryExists(final_path) : !PathExists(final_path)) {
        if (error) *error = L"目录在检查后消失";
        return false;
    }
    if (system_context) {
        std::wstring reparse;
        if (HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(expected)),
                                     &reparse)) {
            if (error) *error = L"目录包含符号链接/联接点：" + reparse;
            return false;
        }
    }
    return true;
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
    CallerContext local;
    local.privileged = true;
    local.authenticated = true;
    // 如果本地 stdio 引擎本身就是 SYSTEM（例如由服务/计划任务启动），
    // 仍然按 SYSTEM 路径策略执行，不能因为“本地进程”而放行。
    local.system = IsProcessSystem();
    local.service_entry = local.system;
    local.account = local.system ? "NT AUTHORITY\\SYSTEM" : "local";
    local.sid = local.system ? "S-1-5-18" : "local";
    // 1.0.24：本地 stdio 路径同样要带上请求里的 origin。Web 上传任务
    // （origin=web-upload）依赖它放行 <data>\web-uploads，否则会被
    // IsServiceOwnedPath 当成“服务/安装目录”拒绝。
    local.origin = JsonString(request, "origin");
    return Handle(request, local);
}

Json Engine::HandleAsService(const Json& request) {
    const CallerContext service = ServiceCaller();
    return Handle(request, service);
}

Json Engine::Handle(const Json& request, const CallerContext& caller) {
    try {
        const std::string command = JsonString(request, "cmd");
        const std::string denial = CheckCommandCapability(command, request, caller);
        if (!denial.empty()) {
            LogDeniedCaller(command, caller);
            return Error("拒绝访问：" + denial);
        }
        if (command == "ping") {
            return Success({{"pong", true}, {"now", NowMillis()}});
        }
        if (command == "get_state") {
            return Success(CurrentStateForCaller(caller));
        }
        if (command == "get_config") {
            Json config = config_store_.ToJson();
            RedactConfigForCaller(config, caller);
            return Success(config);
        }
        if (command == "update_config") {
            return HandleUpdateConfig(request, caller);
        }
        if (command == "clear_history") {
            return HandleClearHistory(request);
        }
        if (command == "start_job") {
            return HandleStartJob(request, caller);
        }
        if (command == "start_watch") {
            return HandleStartWatch(request, caller);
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
            return HandleListDirectory(request, caller);
        }
        if (command == "validate") {
            return HandleValidate(request, caller);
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

std::string Engine::CheckCommandCapability(const std::string& command,
                                           const Json& request,
                                           const CallerContext& caller) const {
    (void)request;
    if (caller.privileged) {
        return {};
    }
    if (!caller.authenticated) {
        return "无法验证调用方身份（缺少有效 Windows 令牌）";
    }
    // 只读状态 / 日志 / 磁盘枚举：所有已认证本机用户可用。
    if (command == "ping" || command == "get_state" || command == "get_config" ||
        command == "get_logs" || command == "get_roots" || command == "clear_history") {
        return {};
    }
    // 任务/监控控制：允许，但 start_job / start_watch / update_config /
    // list_directory / validate 会在各自处理器里做路径级 ACL 检查。
    if (command == "stop_watch" || command == "scan_watch_now" || command == "cancel_job" ||
        command == "start_job" || command == "start_watch" || command == "update_config" ||
        command == "list_directory" || command == "validate") {
        return {};
    }
    if (command == "shutdown") {
        return "关闭引擎需要管理员权限（请使用 Windows 服务管理器）";
    }
    // 未知命令交给分发器返回“未知命令”，避免向调用方泄露能力矩阵。
    return {};
}

void Engine::LogDeniedCaller(const std::string& command, const CallerContext& caller) const {
    Logger::Instance().Warn(
        "[security] 拒绝低权限调用方命令：" + command +
        "；账号=" + (caller.account.empty() ? std::string("unknown") : caller.account) +
        "；SID=" + (caller.sid.empty() ? std::string("unknown") : caller.sid) +
        "；PID=" + std::to_string(caller.pid));
}

void Engine::RedactConfigForCaller(Json& config, const CallerContext& caller) const {
    if (caller.privileged) {
        return;
    }
    // Web 令牌等价于 Web 控制台密码。非管理员不通过管道下发；
    // 需要 Web 控制台的用户应由管理员安装/配置（见安全说明文档）。
    if (config.contains("webToken")) {
        config["webToken"] = "";
    }
    // 明确告知客户端：该调用方不能修改这些字段（仍回显当前值）。
    config["callerPrivileged"] = false;
    config["callerSid"] = caller.sid;
}

Json Engine::HandleStartJob(const Json& request, const CallerContext& caller) {
    const std::string mode = JsonString(request, "mode", "directory");
    if (mode != "directory" && mode != "inplace" && mode != "files") {
        return Error("未知任务类型：" + mode);
    }
    const std::string origin = JsonString(request, "origin");
    const bool web_origin = origin == "web";
    const bool web_upload = origin == "web-upload";
    if (web_origin) {
        // 1.0.23 P0-1：/api/inplace 与 /api/path-job 共用 webAllowPathJobs 授权；
        // confirm 只是防误触，不是授权。授权在引擎侧再检查一次，桌面端运行时
        // 关闭开关立即生效，且即使 Web 层代码退化也不能驱动 SYSTEM。
        if (!config_store_.Get().web_allow_path_jobs) {
            return Error("拒绝访问：Web 路径任务已在桌面端关闭");
        }
        if (!caller.authenticated) {
            return Error("拒绝访问：无法验证 Web 任务调用方身份");
        }
        if (!caller.privileged) {
            return Error("拒绝访问：Web 路径任务需要特权调用方（管理员/服务）");
        }
        if (mode == "files") {
            return Error("Web 请求不能直接提交文件列表");
        }
    }
    if (!web_upload && origin.empty() && mode == "inplace" && caller.system) {
        // 服务 Web 宿主以 SYSTEM 连接管道；未标记来源的 SYSTEM 原地任务无法
        // 区分是桌面端管理员还是 Web 请求，一律要求管理员显式授权。
        if (!config_store_.Get().web_allow_path_jobs) {
            return Error("拒绝访问：SYSTEM 调用方的原地任务需要先由管理员开启 Web 路径任务开关");
        }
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

    // 所有任务类型统一做最低磁盘空间预检，避免任务开始后写满磁盘。
    auto free_space_error = [&](const std::wstring& target) -> std::string {
        if (target.empty() || config.min_free_space_mb <= 0) return {};
        const uint64_t free_bytes = DiskFreeBytes(fs::path(target));
        const uint64_t required = static_cast<uint64_t>(config.min_free_space_mb) * 1024ULL * 1024ULL;
        if (free_bytes > 0 && free_bytes < required) {
            return "目标磁盘可用空间不足：需要至少 " +
                   std::to_string(config.min_free_space_mb) + " MB，当前仅 " +
                   std::to_string(free_bytes / (1024ULL * 1024ULL)) + " MB";
        }
        return {};
    };

    if (mode == "files") {
        if (!request.contains("files") || !request["files"].is_array() || request["files"].empty()) {
            return Error("未选择文件");
        }
        if (output.empty()) {
            return Error("请选择输出目录");
        }
        std::wstring output_resolved = output;
        std::wstring path_error;
        if (!CheckCallerPathAccess(caller, output, true, true, &output_resolved, &path_error)) {
            LogDeniedCaller("start_job:output", caller);
            return Error("拒绝访问：" + Utf8(path_error));
        }
        std::wstring mkdir_error;
        if (!EnsureDirectory(output_resolved, &mkdir_error)) {
            return Error(Utf8(mkdir_error));
        }
        if (!RevalidateResolvedPath(caller, output_resolved, true, &path_error)) {
            return Error("拒绝访问：" + Utf8(path_error));
        }
        if (const auto space_error = free_space_error(output_resolved); !space_error.empty()) {
            return Error(space_error);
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
            std::wstring file_resolved = path.wstring();
            if (!CheckCallerPathAccess(caller, path.wstring(), false, false, &file_resolved,
                                       &path_error)) {
                LogDeniedCaller("start_job:file", caller);
                return Error("拒绝访问：" + Utf8(path_error));
            }
            std::wstring validation;
            if (!config_store_.Validate(file_resolved, output_resolved, false, &validation,
                                        caller.system || caller.service_entry)) {
                return Error(Utf8(validation));
            }
            files.emplace_back(file_resolved);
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
                                         output_resolved, false, false);
        job->SetState("running", "准备处理");
        PipelineOptions options = OptionsFromConfig(config, false, false);
        options.reset_resume = reset_resume;
        {
            std::lock_guard<std::mutex> lock(mutex_);
            active_job_ = job;
        }
        Emit("job", job->Snapshot());
        job_thread_ = std::thread([this, job, config, output_resolved, files, options, had_watch]() {
            StartFilesThread(job, config, output_resolved, files, options);
            ResumeWatchAfterJob(had_watch, config);
        });
        return Success({{"accepted", true}, {"job", job->Snapshot()}});
    }

    if (source.empty()) {
        return Error("请选择源路径");
    }
    if (mode == "inplace") {
        std::wstring source_resolved = source;
        std::wstring path_error;
        if (!CheckCallerPathAccess(caller, source, false, false, &source_resolved, &path_error) ||
            !CheckCallerPathAccess(caller, source, true, false, &source_resolved, &path_error)) {
            LogDeniedCaller("start_job:inplace", caller);
            return Error("拒绝访问：" + Utf8(path_error));
        }
        std::wstring validation;
        if (!config_store_.Validate(source_resolved, source_resolved, true, &validation,
                                    caller.system || caller.service_entry)) {
            return Error(Utf8(validation));
        }
        if (!RevalidateResolvedPath(caller, source_resolved, false, &path_error)) {
            return Error("拒绝访问：" + Utf8(path_error));
        }
        if (const auto space_error = free_space_error(source_resolved); !space_error.empty()) {
            return Error(space_error);
        }
        auto job = std::make_shared<Job>(NewJobId(), "inplace", source_resolved, source_resolved,
                                         true, false);
        job->SetState("running", "准备原地下载");
        PipelineOptions options = OptionsFromConfig(config, true, false);
        options.reset_resume = reset_resume;
        std::wstring descriptor_error;
        if (!PersistJobDescriptor(mode, source_resolved, source_resolved, options, reset_resume,
                                  &descriptor_error)) {
            return Error(Utf8(descriptor_error));
        }
        {
            std::lock_guard<std::mutex> lock(mutex_);
            active_job_ = job;
        }
        Emit("job", job->Snapshot());
        job_thread_ = std::thread([this, job, config, source_resolved, options, had_watch]() {
            StartDirectoryThread(job, config, fs::path(source_resolved), fs::path(source_resolved),
                                 options);
            ResumeWatchAfterJob(had_watch, config);
        });
        return Success({{"accepted", true}, {"job", job->Snapshot()}});
    }

    if (output.empty()) {
        return Error("请选择输出目录");
    }
    std::wstring source_resolved = source;
    std::wstring output_resolved = output;
    std::wstring path_error;
    if (!CheckCallerPathAccess(caller, source, false, false, &source_resolved, &path_error) ||
        !CheckCallerPathAccess(caller, output, true, true, &output_resolved, &path_error)) {
        LogDeniedCaller("start_job:directory", caller);
        return Error("拒绝访问：" + Utf8(path_error));
    }
    std::wstring validation;
    if (!config_store_.Validate(source_resolved, output_resolved, false, &validation,
                                caller.system || caller.service_entry)) {
        return Error(Utf8(validation));
    }
    std::wstring mkdir_error;
    if (!EnsureDirectory(output_resolved, &mkdir_error)) {
        return Error(Utf8(mkdir_error));
    }
    if (!RevalidateResolvedPath(caller, output_resolved, true, &path_error)) {
        return Error("拒绝访问：" + Utf8(path_error));
    }
    if (const auto space_error = free_space_error(output_resolved); !space_error.empty()) {
        return Error(space_error);
    }
    auto job = std::make_shared<Job>(NewJobId(), "directory", source_resolved, output_resolved,
                                     false, false);
    job->SetState("running", "准备处理");
    PipelineOptions options = OptionsFromConfig(config, false, false);
    options.reset_resume = reset_resume;
    std::wstring descriptor_error;
    if (!PersistJobDescriptor(mode, source_resolved, output_resolved, options, reset_resume,
                              &descriptor_error)) {
        return Error(Utf8(descriptor_error));
    }
    {
        std::lock_guard<std::mutex> lock(mutex_);
        active_job_ = job;
    }
    Emit("job", job->Snapshot());
    job_thread_ = std::thread([this, job, config, source_resolved, output_resolved, options, had_watch]() {
        StartDirectoryThread(job, config, fs::path(source_resolved), fs::path(output_resolved),
                             options);
        ResumeWatchAfterJob(had_watch, config);
    });
    return Success({{"accepted", true}, {"job", job->Snapshot()}});
}

Json Engine::HandleStartWatch(const Json& request, const CallerContext& caller) {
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
    std::wstring source_resolved = source;
    std::wstring output_resolved = output;
    std::wstring path_error;
    if (!CheckCallerPathAccess(caller, source, false, false, &source_resolved, &path_error) ||
        !CheckCallerPathAccess(caller, output, true, true, &output_resolved, &path_error)) {
        LogDeniedCaller("start_watch", caller);
        return Error("拒绝访问：" + Utf8(path_error));
    }
    std::wstring validation;
    if (!config_store_.Validate(source_resolved, output_resolved, false, &validation,
                                caller.system || caller.service_entry)) {
        return Error(Utf8(validation));
    }
    std::wstring mkdir_error;
    if (!EnsureDirectory(output_resolved, &mkdir_error)) {
        return Error(Utf8(mkdir_error));
    }
    if (!RevalidateResolvedPath(caller, output_resolved, true, &path_error)) {
        return Error("拒绝访问：" + Utf8(path_error));
    }
    StartWatchInternal(source_resolved, output_resolved, scan_on_start, false);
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

Json Engine::HandleUpdateConfig(const Json& request, const CallerContext& caller) {
    if (!request.contains("config") || !request["config"].is_object()) {
        return Error("缺少配置内容");
    }
    Json patch = request["config"];
    if (!caller.privileged) {
        const Json current = config_store_.ToJson();
        static const char* const kPrivilegedKeys[] = {
            "archiveTool", "rarTool", "tempDir",
            "webEnabled", "webPort", "webBind", "webAllowPathJobs",
            "webAllowPathJobsConfigured", "webMaxUploadMb"
        };
        Json filtered = Json::object();
        for (auto item = patch.begin(); item != patch.end(); ++item) {
            const std::string key = item.key();
            // Web 令牌绝不允许非管理员轮换。读取配置时已脱敏为空串，
            // 因此空值视为“原样保存”直接忽略；非空且不同则明确拒绝。
            if (key == "webToken") {
                const std::string value = item.value().is_string()
                                              ? item.value().get<std::string>()
                                              : std::string();
                if (!value.empty() &&
                    (!current.contains("webToken") || current["webToken"] != value)) {
                    LogDeniedCaller("update_config:webToken", caller);
                    return Error("拒绝访问：Web 令牌仅允许管理员修改");
                }
                continue;
            }
            bool privileged_key = false;
            for (const char* name : kPrivilegedKeys) {
                if (key == name) {
                    privileged_key = true;
                    break;
                }
            }
            if (privileged_key) {
                const bool unchanged = current.contains(key) && current[key] == item.value();
                if (!unchanged) {
                    LogDeniedCaller("update_config:" + key, caller);
                    return Error("拒绝访问：字段 " + key + " 仅允许管理员修改");
                }
                continue;
            }
            if ((key == "sourceDir" || key == "outputDir") &&
                (!current.contains(key) || current[key] != item.value())) {
                if (!item.value().is_string()) {
                    return Error("拒绝访问：路径字段必须是字符串");
                }
                const std::string value = item.value().get<std::string>();
                const bool is_source = key == "sourceDir";
                std::wstring reason;
                if (value.empty() ||
                    !CheckCallerPathAccess(caller, Wide(value), !is_source, !is_source,
                                           nullptr, &reason)) {
                    LogDeniedCaller("update_config:" + key, caller);
                    return Error("拒绝访问：不能把 " + key + " 设置为该路径（" +
                                 Utf8(reason.empty() ? std::wstring(L"权限不足") : reason) + "）");
                }
            }
            filtered[key] = item.value();
        }
        patch = std::move(filtered);
    }
    std::wstring error;
    config_store_.Apply(patch, &error);
    if (!error.empty()) {
        return Error(Utf8(error));
    }
    if (!config_store_.Save(&error)) {
        return Error(Utf8(error));
    }
    Logger::Instance().SetDebugEnabled(config_store_.Get().log_debug);
    Emit("config", config_store_.ToJson());
    Json result = config_store_.ToJson();
    RedactConfigForCaller(result, caller);
    return Success(result);
}

Json Engine::HandleListDirectory(const Json& request, const CallerContext& caller) {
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
    std::wstring resolved = raw;
    std::wstring path_error;
    if (!CheckCallerPathAccess(caller, raw, false, false, &resolved, &path_error)) {
        LogDeniedCaller("list_directory", caller);
        return Error("拒绝访问：" + Utf8(path_error));
    }
    const fs::path directory(resolved);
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

Json Engine::HandleValidate(const Json& request, const CallerContext& caller) {
    const std::wstring source = Wide(JsonString(request, "source"));
    const std::wstring output = Wide(JsonString(request, "output"));
    const bool inplace = JsonBool(request, "inplace", false);
    std::wstring source_resolved = source;
    std::wstring output_resolved = output;
    std::wstring path_error;
    if (!source.empty() &&
        !CheckCallerPathAccess(caller, source, inplace, false, &source_resolved, &path_error)) {
        LogDeniedCaller("validate:source", caller);
        Json denied;
        denied["valid"] = false;
        denied["error"] = "拒绝访问：" + Utf8(path_error);
        return Success(denied);
    }
    if (!inplace && !output.empty() &&
        !CheckCallerPathAccess(caller, output, true, true, &output_resolved, &path_error)) {
        LogDeniedCaller("validate:output", caller);
        Json denied;
        denied["valid"] = false;
        denied["error"] = "拒绝访问：" + Utf8(path_error);
        return Success(denied);
    }
    std::wstring error;
    const bool valid = config_store_.Validate(source_resolved, output_resolved, inplace, &error,
                                              caller.system || caller.service_entry);
    Json result;
    result["valid"] = valid;
    result["error"] = Utf8(error);
    if (!source_resolved.empty()) {
        result["sourceExists"] = PathExists(source_resolved);
        result["sourceIsDirectory"] = DirectoryExists(source_resolved);
        if (FileExists(source_resolved)) {
            result["sourceSize"] = FileSizeOf(source_resolved);
        }
    }
    if (!output_resolved.empty()) {
        result["outputFree"] = DiskFreeBytes(output_resolved);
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
        // 有失败文件时不能声称“完成”：UI/Web/历史统一显示带警告的完成态。
        job->Finish("completed_with_warnings", message);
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
        job->Finish("completed_with_warnings", message);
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
