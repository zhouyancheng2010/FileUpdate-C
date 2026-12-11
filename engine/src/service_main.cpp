// ============================================================================
// service_main：Windows 服务宿主
//
// SCM 启动 javaw.exe（纯 C++ 服务）后：
//   1. 初始化 Engine（ProgramData 配置）
//   2. 启动命名管道 PipeServer
//   3. 可选启动自动监控
//   4. 启动 FileUpdate.exe --web-only 作为常驻 Web 宿主
//   5. 等待 SERVICE_CONTROL_STOP，按顺序停止 Web/Engine/Pipe
//
// Web 宿主和 SCM 服务是两个进程：
//   服务进程名：javaw.exe
//   Web 进程名：FileUpdate.exe --web-only
// 关闭桌面 UI 不会影响它们。
// ============================================================================
#include "engine.h"
#include "logger.h"
#include "service_pipe.h"
#include "util.h"

#include <windows.h>
#include <iostream>
#include <iterator>
#include <memory>
#include <string>
#include <thread>
#include <vector>

using namespace fu;

namespace {

constexpr wchar_t kServiceName[] = L"FileUpdateService";
SERVICE_STATUS_HANDLE g_status_handle = nullptr;
SERVICE_STATUS g_status{};
HANDLE g_stop_event = nullptr;
std::unique_ptr<Engine> g_engine;
std::unique_ptr<PipeServer> g_pipe;
HANDLE g_web_job = nullptr;
HANDLE g_web_process = nullptr;

std::wstring InstallRoot() {
    wchar_t buffer[MAX_PATH * 4]{};
    const DWORD length = GetModuleFileNameW(nullptr, buffer, static_cast<DWORD>(std::size(buffer)));
    if (length == 0 || length >= std::size(buffer)) {
        return {};
    }
    fs::path path(buffer);
    // ...\resources\engine\service\javaw.exe -> ...\resources\engine\service -> engine -> resources -> install root
    return path.parent_path().parent_path().parent_path().parent_path().wstring();
}

void StopWebHost() {
    if (g_web_job) {
        TerminateJobObject(g_web_job, 0);
        CloseHandle(g_web_job);
        g_web_job = nullptr;
    }
    if (g_web_process) {
        WaitForSingleObject(g_web_process, 1000);
        CloseHandle(g_web_process);
        g_web_process = nullptr;
    }
}

bool StartWebHost() {
    const std::wstring root = InstallRoot();
    if (root.empty()) {
        Logger::Instance().Error("[service] 无法定位安装目录，Web 服务未启动");
        return false;
    }
    const fs::path app = fs::path(root) / L"FileUpdate.exe";
    if (!FileExists(app)) {
        Logger::Instance().Warn("[service] 未找到桌面程序，Web 服务未启动：" + Utf8(app.wstring()));
        return false;
    }
    g_web_job = CreateJobObjectW(nullptr, nullptr);
    if (g_web_job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(g_web_job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
    }
    std::wstring command = L"\"" + app.wstring() + L"\" --web-only";
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');
    STARTUPINFOW startup{};
    startup.cb = sizeof(startup);
    PROCESS_INFORMATION process{};
    if (!CreateProcessW(nullptr, mutable_command.data(), nullptr, nullptr, FALSE,
                        0, nullptr, root.c_str(), &startup, &process)) {
        Logger::Instance().Error("[service] Web 进程启动失败，错误码 " +
                                 std::to_string(GetLastError()));
        if (g_web_job) {
            CloseHandle(g_web_job);
            g_web_job = nullptr;
        }
        return false;
    }
    CloseHandle(process.hThread);
    g_web_process = process.hProcess;
    if (g_web_job) {
        AssignProcessToJobObject(g_web_job, g_web_process);
    }
    Logger::Instance().Info("[service] Web 进程已启动，桌面端关闭后浏览器仍可访问");
    return true;
}

std::wstring ServiceDataDirectory() {
    // 服务程序位于：<安装根目录>\resources\engine\service\javaw.exe
    // 数据固定为：  <安装根目录>\data
    // 不再使用 C:\ProgramData 引导文件。
    const fs::path module_dir(GetModuleDirectory());
    const fs::path install_root = module_dir.parent_path().parent_path().parent_path();
    return (install_root / L"data").wstring();
}

void ReportStatus(DWORD state, DWORD exit_code = NO_ERROR, DWORD wait_hint = 0) {
    static DWORD checkpoint = 1;
    g_status.dwServiceType = SERVICE_WIN32_OWN_PROCESS;
    g_status.dwCurrentState = state;
    g_status.dwWin32ExitCode = exit_code;
    g_status.dwWaitHint = wait_hint;
    g_status.dwControlsAccepted =
        state == SERVICE_RUNNING ? (SERVICE_ACCEPT_STOP | SERVICE_ACCEPT_SHUTDOWN) : 0;
    g_status.dwCheckPoint =
        (state == SERVICE_START_PENDING || state == SERVICE_STOP_PENDING) ? checkpoint++ : 0;
    if (g_status_handle) {
        SetServiceStatus(g_status_handle, &g_status);
    }
}

void StartAutomaticWatch(Engine& engine) {
    // 服务自身入口按 SYSTEM 调用方策略执行：自动监控的 source/output 即使来自
    // config.json，也要经过保护目录/UNC/其他用户 Profile/联接点检查（P0-2）。
    const Json config_result = engine.HandleAsService(Json{{"cmd", "get_config"}});
    if (!config_result.value("ok", false) || !config_result.contains("data")) {
        Logger::Instance().Warn("[service] 无法读取服务配置，等待桌面端设置");
        return;
    }
    const Json& config = config_result["data"];
    if (!config.value("autoStartWatch", false)) {
        Logger::Instance().Info("[service] 未开启“应用启动时自动监控”，等待桌面端操作");
        return;
    }
    const Json state_result = engine.HandleAsService(Json{{"cmd", "get_state"}});
    if (state_result.value("ok", false) && state_result.contains("data") &&
        state_result["data"].contains("watch") && !state_result["data"]["watch"].is_null()) {
        Logger::Instance().Info("[service] 初始化阶段监控已由引擎启动");
        return;
    }
    const std::string source = config.value("sourceDir", std::string());
    const std::string output = config.value("outputDir", std::string());
    if (source.empty() || !DirectoryExists(fs::path(Wide(source)))) {
        Logger::Instance().Warn("[service] 监控源目录不存在，服务等待桌面端配置：" + source);
        return;
    }
    Json request;
    request["cmd"] = "start_watch";
    request["source"] = source;
    request["output"] = output;
    request["scanOnStart"] = config.value("watchScanOnStart", true);
    const Json result = engine.HandleAsService(request);
    if (result.value("ok", false)) {
        Logger::Instance().Info("[service] 已启动目录监控：" + source + " -> " + output);
    } else {
        Logger::Instance().Error("[service] 启动目录监控失败：" +
                                 result.value("error", std::string("unknown")));
    }
}

int RunConsole(const std::wstring& data_dir) {
    g_stop_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    std::wcout << L"FileUpdateService console mode. Data: " << data_dir << std::endl;
    std::wcout << L"Pipe: \\\\.\\pipe\\FileUpdateControl. Press Ctrl+C to stop." << std::endl;
    Logger::Instance().Init(data_dir);
    g_engine = std::make_unique<Engine>(data_dir);
    g_pipe = std::make_unique<PipeServer>(*g_engine, L"\\\\.\\pipe\\FileUpdateControl");
    std::wstring error;
    if (!g_engine->Initialize([&](const Json& event) { g_pipe->Broadcast(event); }, &error)) {
        std::wcerr << L"Engine init failed: " << error << std::endl;
        return 2;
    }
    g_pipe->Start();
    StartAutomaticWatch(*g_engine);
    StartWebHost();
    WaitForSingleObject(g_stop_event, INFINITE);
    StopWebHost();
    g_engine->Shutdown();
    g_pipe->Stop();
    return 0;
}

DWORD WINAPI ServiceHandlerEx(DWORD control, DWORD, LPVOID, LPVOID) {
    switch (control) {
    case SERVICE_CONTROL_STOP:
    case SERVICE_CONTROL_SHUTDOWN:
        ReportStatus(SERVICE_STOP_PENDING, NO_ERROR, 30000);
        if (g_stop_event) {
            SetEvent(g_stop_event);
        }
        return NO_ERROR;
    case SERVICE_CONTROL_INTERROGATE:
        ReportStatus(g_status.dwCurrentState);
        return NO_ERROR;
    default:
        return ERROR_CALL_NOT_IMPLEMENTED;
    }
}

void WINAPI ServiceMain(DWORD, LPWSTR*) {
    g_status_handle = RegisterServiceCtrlHandlerExW(kServiceName, ServiceHandlerEx, nullptr);
    if (!g_status_handle) {
        return;
    }
    ReportStatus(SERVICE_START_PENDING, NO_ERROR, 15000);
    g_stop_event = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    if (!g_stop_event) {
        ReportStatus(SERVICE_STOPPED, GetLastError());
        return;
    }
    const std::wstring data_dir = ServiceDataDirectory();
    std::wstring mkdir_error;
    if (!EnsureDirectory(data_dir, &mkdir_error)) {
        Logger::Instance().Init(data_dir);
        Logger::Instance().Error("[service] 无法创建服务数据目录：" + Utf8(mkdir_error));
        ReportStatus(SERVICE_STOPPED, ERROR_ACCESS_DENIED);
        return;
    }
    Logger::Instance().Init(data_dir);
    Logger::Instance().Info("[service] FileUpdateService 启动，数据目录：" + Utf8(data_dir));

    g_engine = std::make_unique<Engine>(data_dir);
    g_pipe = std::make_unique<PipeServer>(*g_engine, L"\\\\.\\pipe\\FileUpdateControl");
    std::wstring error;
    if (!g_engine->Initialize([&](const Json& event) { g_pipe->Broadcast(event); }, &error)) {
        Logger::Instance().Error("[service] 引擎初始化失败：" + Utf8(error));
        ReportStatus(SERVICE_STOPPED, ERROR_SERVICE_SPECIFIC_ERROR);
        return;
    }
    g_pipe->Start();
    StartAutomaticWatch(*g_engine);
    StartWebHost();
    ReportStatus(SERVICE_RUNNING);
    Logger::Instance().Info("[service] 服务运行中，命名管道与 Web 进程已就绪");

    WaitForSingleObject(g_stop_event, INFINITE);
    ReportStatus(SERVICE_STOP_PENDING, NO_ERROR, 20000);
    Logger::Instance().Info("[service] 正在停止服务");
    StopWebHost();
    g_engine->Shutdown();
    g_pipe->Stop();
    Logger::Instance().Info("[service] 服务已停止");
    Logger::Instance().Shutdown();
    ReportStatus(SERVICE_STOPPED);
}

BOOL WINAPI ConsoleHandler(DWORD type) {
    if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
        if (g_stop_event) {
            SetEvent(g_stop_event);
        }
        return TRUE;
    }
    return FALSE;
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX);
    _wsetlocale(LC_ALL, L"");
    std::wstring data_dir;
    bool console = false;
    for (int index = 1; index < argc; ++index) {
        if (_wcsicmp(argv[index], L"--console") == 0) {
            console = true;
        } else if (_wcsicmp(argv[index], L"--data-dir") == 0 && index + 1 < argc) {
            data_dir = NormalizeAbsolute(argv[++index]);
        }
    }
    if (console) {
        SetConsoleCtrlHandler(ConsoleHandler, TRUE);
        if (data_dir.empty()) {
            data_dir = ServiceDataDirectory();
        }
        return RunConsole(data_dir);
    }

    SERVICE_TABLE_ENTRYW table[] = {
        {const_cast<LPWSTR>(kServiceName), ServiceMain},
        {nullptr, nullptr}
    };
    if (!StartServiceCtrlDispatcherW(table)) {
        return 1;
    }
    return 0;
}
