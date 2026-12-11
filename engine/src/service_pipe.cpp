// ============================================================================
// service_pipe：命名管道服务端
//
// 每个客户端一个线程；协议与本地 stdio 完全一致：
//   请求  {"id":1,"cmd":"get_state"}
//   响应  {"type":"response","id":1,"ok":true,"data":...}
//   事件  {"type":"event","event":"job","data":...}
//
// 1.0.22 安全修复（P0-1）：
//   1. 管道 DACL 不再给 Authenticated Users GENERIC_ALL，只给
//      FILE_GENERIC_READ | FILE_GENERIC_WRITE 所需的位（可连接、可收发，
//      不能改 DACL/所有权，不能删除/实例化）；
//   2. 每个连接都由内核取得调用方进程令牌（GetNamedPipeClientProcessId /
//      ImpersonateNamedPipeClient），据此标记 SYSTEM / 已提权管理员；
//   3. Engine::Handle 按调用方能力执行命令，广播事件对非管理员脱敏。
// ============================================================================
#ifndef _WIN32_WINNT
#define _WIN32_WINNT 0x0601
#endif

#include "service_pipe.h"
#include "logger.h"
#include "util.h"

#include <sddl.h>
#include <userenv.h>

#include <algorithm>
#include <sddl.h>

#pragma comment(lib, "userenv.lib")

namespace fu {

namespace {
constexpr DWORD kPipeBufferSize = 64 * 1024;
constexpr DWORD kReadChunk = 16 * 1024;

// 资源上限（P2-2/P2-3）：
//   - 去掉 FILE_CREATE_PIPE_INSTANCE 后，低权限用户不能再抢占同名管道实例；
//   - 实例数/并发连接数/单行请求都有上限，避免任意本机用户耗尽 SYSTEM 服务；
//   - 单个连接请求行最多 1 MiB，超过即断开。
constexpr int kMaxPipeInstances = 64;
constexpr size_t kMaxClients = 32;
constexpr size_t kMaxLineBytes = 1024 * 1024;
constexpr size_t kMaxBufferedBytes = 2 * 1024 * 1024;

// SY/BA：完全控制；AU：只给读写数据所需的访问位。
// 1.0.23：0x12019B = 0x12019F 去掉 FILE_CREATE_PIPE_INSTANCE(0x4)，
// 低权限用户不能再创建同名管道实例（PipeSquat）；不含 WRITE_DAC/WRITE_OWNER/DELETE。
// 注意：这不是授权，真正的授权在 Engine::Handle 里按令牌做能力分级。
constexpr wchar_t kPipeSddl[] = L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;0x12019B;;;AU)";

std::wstring SidToString(PSID sid) {
    LPWSTR text = nullptr;
    if (!ConvertSidToStringSidW(sid, &text) || text == nullptr) {
        return {};
    }
    std::wstring result(text);
    LocalFree(text);
    return result;
}

std::wstring AccountNameForSid(PSID sid) {
    wchar_t name[256]{};
    wchar_t domain[256]{};
    DWORD name_size = static_cast<DWORD>(std::size(name));
    DWORD domain_size = static_cast<DWORD>(std::size(domain));
    SID_NAME_USE use = SidTypeUnknown;
    if (!LookupAccountSidW(nullptr, sid, name, &name_size, domain, &domain_size, &use)) {
        return {};
    }
    return std::wstring(domain) + L"\\" + name;
}

// 从 ProfileList 注册表按 SID 解析用户目录（GetUserProfileDirectoryW 失败时的兜底）。
std::wstring ProfileFromRegistry(const std::wstring& sid) {
    if (sid.empty()) {
        return {};
    }
    const std::wstring key = L"SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion\\ProfileList\\" + sid;
    HKEY handle = nullptr;
    if (RegOpenKeyExW(HKEY_LOCAL_MACHINE, key.c_str(), 0, KEY_READ, &handle) != ERROR_SUCCESS) {
        return {};
    }
    wchar_t value[32768]{};
    DWORD size = sizeof(value) - sizeof(wchar_t);
    DWORD type = 0;
    const LONG status = RegQueryValueExW(handle, L"ProfileImagePath", nullptr, &type,
                                         reinterpret_cast<LPBYTE>(value), &size);
    RegCloseKey(handle);
    if (status != ERROR_SUCCESS || type != REG_EXPAND_SZ && type != REG_SZ) {
        return {};
    }
    std::wstring path(value, size / sizeof(wchar_t));
    while (!path.empty() && path.back() == L'\0') {
        path.pop_back();
    }
    return path;
}

void FillTokenIdentity(HANDLE token, CallerContext* caller) {
    caller->authenticated = true;
    caller->token = token;

    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    std::vector<unsigned char> buffer(size);
    if (size > 0 && GetTokenInformation(token, TokenUser, buffer.data(), size, &size)) {
        const TOKEN_USER* user = reinterpret_cast<const TOKEN_USER*>(buffer.data());
        caller->sid = Utf8(SidToString(user->User.Sid));
        caller->account = Utf8(AccountNameForSid(user->User.Sid));
        caller->system = IsWellKnownSid(user->User.Sid, WinLocalSystemSid) != FALSE;
    }

    TOKEN_ELEVATION elevation{};
    size = sizeof(elevation);
    if (GetTokenInformation(token, TokenElevation, &elevation, sizeof(elevation), &size)) {
        caller->elevated = elevation.TokenIsElevated != 0;
    }

    SID_IDENTIFIER_AUTHORITY authority = SECURITY_NT_AUTHORITY;
    PSID administrators = nullptr;
    if (AllocateAndInitializeSid(&authority, 2, SECURITY_BUILTIN_DOMAIN_RID,
                                 DOMAIN_ALIAS_RID_ADMINS, 0, 0, 0, 0, 0, 0,
                                 &administrators)) {
        BOOL member = FALSE;
        if (CheckTokenMembership(token, administrators, &member)) {
            caller->administrator = member != FALSE;
        }
        FreeSid(administrators);
    }

    caller->privileged = caller->system || (caller->administrator && caller->elevated);

    wchar_t profile[32768]{};
    DWORD profile_size = static_cast<DWORD>(std::size(profile));
    if (GetUserProfileDirectoryW(token, profile, &profile_size)) {
        caller->profile_dir = profile;
    } else {
        caller->profile_dir = ProfileFromRegistry(Wide(caller->sid));
    }
}

// 取管道调用方令牌。优先用内核提供的客户端 PID 打开其进程令牌（完整的
// 主令牌副本），避免客户端自报身份；失败时退回 ImpersonateNamedPipeClient。
bool IdentifyClient(HANDLE pipe, CallerContext* caller) {
    DWORD pid = 0;
    if (!GetNamedPipeClientProcessId(pipe, &pid)) {
        pid = 0;
    }
    caller->pid = pid;

    HANDLE token = nullptr;
    if (pid != 0) {
        HANDLE process = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid);
        if (process != nullptr) {
            HANDLE process_token = nullptr;
            if (OpenProcessToken(process, TOKEN_QUERY | TOKEN_DUPLICATE, &process_token)) {
                if (!DuplicateTokenEx(process_token,
                                      TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE,
                                      nullptr, SecurityImpersonation, TokenImpersonation,
                                      &token)) {
                    token = nullptr;
                }
                CloseHandle(process_token);
            }
            CloseHandle(process);
        }
    }

    if (token == nullptr) {
        // 兜底：内核把客户端令牌绑定在管道实例上，impersonation 不依赖 PID。
        if (ImpersonateNamedPipeClient(pipe)) {
            HANDLE thread_token = nullptr;
            if (OpenThreadToken(GetCurrentThread(), TOKEN_QUERY | TOKEN_DUPLICATE, TRUE,
                                &thread_token)) {
                if (!DuplicateTokenEx(thread_token,
                                      TOKEN_QUERY | TOKEN_DUPLICATE | TOKEN_IMPERSONATE,
                                      nullptr, SecurityImpersonation, TokenImpersonation,
                                      &token)) {
                    token = nullptr;
                }
                CloseHandle(thread_token);
            }
            RevertToSelf();
        }
    }

    if (token == nullptr) {
        caller->authenticated = false;
        caller->privileged = false;
        return false;
    }
    FillTokenIdentity(token, caller);
    return true;
}

// 广播事件里包含配置（可能带 webToken）。非管理员客户端必须脱敏，
// 否则一次 state/config 广播就会把 Web 令牌泄露给任意本地用户。
Json RedactEventForCaller(const Json& message, const CallerContext& caller) {
    if (caller.privileged) {
        return message;
    }
    if (!message.is_object() || message.value("type", std::string()) != "event") {
        return message;
    }
    const std::string event = message.value("event", std::string());
    if (event != "state" && event != "config" && event != "ready") {
        return message;
    }
    Json copy = message;
    if (!copy.contains("data") || !copy["data"].is_object()) {
        return copy;
    }
    if (event == "config") {
        copy["data"]["webToken"] = "";
        copy["data"]["callerPrivileged"] = false;
        return copy;
    }
    if (copy["data"].contains("config") && copy["data"]["config"].is_object()) {
        copy["data"]["config"]["webToken"] = "";
        copy["data"]["config"]["callerPrivileged"] = false;
    }
    return copy;
}

} // namespace

PipeServer::PipeServer(Engine& engine, std::wstring pipe_name)
    : engine_(engine), pipe_name_(std::move(pipe_name)) {
    stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
}

PipeServer::~PipeServer() {
    Stop();
}

void PipeServer::Start() {
    if (running_.exchange(true)) {
        return;
    }
    if (stop_event_ == nullptr) {
        stop_event_ = CreateEventW(nullptr, TRUE, FALSE, nullptr);
    }
    accept_thread_ = std::thread([this]() { AcceptLoop(); });
    Logger::Instance().Info("[service] 命名管道已启动：" + Utf8(pipe_name_));
}

void PipeServer::Stop() {
    if (!running_.exchange(false)) {
        // 仍然关闭可能残留的句柄/线程。
    }
    if (stop_event_) {
        SetEvent(stop_event_);
    }
    {
        std::lock_guard<std::mutex> lock(clients_mutex_);
        if (listening_pipe_ != INVALID_HANDLE_VALUE) {
            CancelIoEx(listening_pipe_, nullptr);
            CloseHandle(listening_pipe_);
            listening_pipe_ = INVALID_HANDLE_VALUE;
        }
        for (const auto& client : clients_) {
            CancelIoEx(client.pipe, nullptr);
        }
    }
    if (accept_thread_.joinable()) {
        accept_thread_.join();
    }
    for (auto& worker : client_threads_) {
        if (worker.thread.joinable()) {
            worker.thread.join();
        }
    }
    client_threads_.clear();
    {
        std::lock_guard<std::mutex> lock(clients_mutex_);
        for (auto& client : clients_) {
            DisconnectNamedPipe(client.pipe);
            CloseHandle(client.pipe);
            if (client.caller.token != nullptr) {
                CloseHandle(static_cast<HANDLE>(client.caller.token));
                client.caller.token = nullptr;
            }
        }
        clients_.clear();
    }
    if (stop_event_) {
        CloseHandle(stop_event_);
        stop_event_ = nullptr;
    }
}

HANDLE PipeServer::CreateInstance() {
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = FALSE;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    // 系统/管理员完全控制；Authenticated Users 仅读写数据（见文件头注释）。
    if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
            kPipeSddl, SDDL_REVISION_1, &descriptor, nullptr)) {
        sa.lpSecurityDescriptor = descriptor;
    }
    const HANDLE pipe = CreateNamedPipeW(
        pipe_name_.c_str(),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        kMaxPipeInstances,
        kPipeBufferSize,
        kPipeBufferSize,
        0,
        &sa);
    if (descriptor) {
        LocalFree(descriptor);
    }
    return pipe;
}

void PipeServer::AcceptLoop() {
    while (running_.load(std::memory_order_relaxed)) {
        // 回收已结束的连接线程（std::thread 对象不能在结束后重复 join）。
        for (auto iterator = client_threads_.begin(); iterator != client_threads_.end();) {
            if (iterator->done && iterator->done->load()) {
                if (iterator->thread.joinable()) {
                    iterator->thread.join();
                }
                iterator = client_threads_.erase(iterator);
            } else {
                ++iterator;
            }
        }
        {
            std::lock_guard<std::mutex> lock(clients_mutex_);
            if (clients_.size() >= kMaxClients) {
                // 达到并发连接上限：不再创建新实例，客户端会快速失败而不是
                // 让服务端为每个连接创建线程（P2-3 连接洪泛缓解）。
                if (!running_.load(std::memory_order_relaxed)) {
                    break;
                }
                Sleep(100);
                continue;
            }
        }
        HANDLE pipe = CreateInstance();
        if (pipe == INVALID_HANDLE_VALUE) {
            Logger::Instance().Error("[service] 创建命名管道实例失败，错误码 " +
                                     std::to_string(GetLastError()));
            Sleep(500);
            continue;
        }
        {
            std::lock_guard<std::mutex> lock(clients_mutex_);
            listening_pipe_ = pipe;
        }
        OVERLAPPED overlapped{};
        overlapped.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (overlapped.hEvent == nullptr) {
            CloseHandle(pipe);
            continue;
        }
        BOOL connected = ConnectNamedPipe(pipe, &overlapped);
        if (!connected) {
            const DWORD error = GetLastError();
            if (error == ERROR_PIPE_CONNECTED) {
                connected = TRUE;
            } else if (error == ERROR_IO_PENDING) {
                HANDLE events[2] = {stop_event_, overlapped.hEvent};
                const DWORD wait = WaitForMultipleObjects(2, events, FALSE, INFINITE);
                if (wait == WAIT_OBJECT_0) {
                    CancelIoEx(pipe, &overlapped);
                    CloseHandle(overlapped.hEvent);
                    bool close_here = false;
                    {
                        std::lock_guard<std::mutex> lock(clients_mutex_);
                        if (listening_pipe_ == pipe) {
                            listening_pipe_ = INVALID_HANDLE_VALUE;
                            close_here = true;
                        }
                    }
                    if (close_here) CloseHandle(pipe);
                    break;
                }
                DWORD transferred = 0;
                connected = GetOverlappedResult(pipe, &overlapped, &transferred, FALSE) != FALSE;
            }
        }
        CloseHandle(overlapped.hEvent);
        if (!connected || !running_.load(std::memory_order_relaxed)) {
            std::lock_guard<std::mutex> lock(clients_mutex_);
            if (listening_pipe_ == pipe) {
                listening_pipe_ = INVALID_HANDLE_VALUE;
            }
            CloseHandle(pipe);
            if (!running_.load(std::memory_order_relaxed)) {
                break;
            }
            continue;
        }

        ClientSession session;
        session.pipe = pipe;
        // 身份必须在内核仍持有客户端连接信息时取得；失败也不阻止连接建立，
        // 但 Engine 会因 authenticated=false 拒绝所有命令。
        if (!IdentifyClient(pipe, &session.caller)) {
            Logger::Instance().Warn("[service] 无法验证命名管道客户端身份，将按低权限/拒绝处理");
        } else {
            Logger::Instance().Info(
                "[service] 桌面端已连接：账号=" +
                (session.caller.account.empty() ? std::string("unknown") : session.caller.account) +
                "；SID=" + (session.caller.sid.empty() ? std::string("unknown") : session.caller.sid) +
                "；PID=" + std::to_string(session.caller.pid) +
                "；管理员=" + (session.caller.administrator ? "是" : "否") +
                "；已提权=" + (session.caller.elevated ? "是" : "否") +
                "；SYSTEM=" + (session.caller.system ? "是" : "否"));
        }
        {
            std::lock_guard<std::mutex> lock(clients_mutex_);
            if (listening_pipe_ == pipe) {
                listening_pipe_ = INVALID_HANDLE_VALUE;
            }
            clients_.push_back(session);
        }
        auto done = std::make_shared<std::atomic<bool>>(false);
        client_threads_.push_back(ClientWorker{
            std::thread([this, pipe, caller = session.caller, done]() {
                ClientLoop(pipe, caller);
                done->store(true);
            }),
            done});
    }
}

void PipeServer::SendToClient(HANDLE pipe, const Json& message) {
    std::string line = message.dump(-1, ' ', false, Json::error_handler_t::replace);
    line.push_back('\n');
    std::lock_guard<std::mutex> lock(write_mutex_);
    size_t offset = 0;
    while (offset < line.size() && running_.load(std::memory_order_relaxed)) {
        OVERLAPPED overlapped{};
        overlapped.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!overlapped.hEvent) {
            return;
        }
        const DWORD chunk = static_cast<DWORD>(
            std::min<size_t>(line.size() - offset, kPipeBufferSize));
        DWORD written = 0;
        const BOOL ok = WriteFile(pipe, line.data() + offset, chunk, &written, &overlapped);
        if (!ok && GetLastError() != ERROR_IO_PENDING) {
            CloseHandle(overlapped.hEvent);
            return;
        }
        if (!ok) {
            HANDLE events[2] = {stop_event_, overlapped.hEvent};
            const DWORD wait = WaitForMultipleObjects(2, events, FALSE, 10000);
            if (wait != WAIT_OBJECT_0 + 1 ||
                !GetOverlappedResult(pipe, &overlapped, &written, FALSE)) {
                CancelIoEx(pipe, &overlapped);
                CloseHandle(overlapped.hEvent);
                return;
            }
        }
        CloseHandle(overlapped.hEvent);
        if (written == 0) {
            return;
        }
        offset += written;
    }
}

void PipeServer::Broadcast(const Json& message) {
    std::vector<ClientSession> targets;
    {
        std::lock_guard<std::mutex> lock(clients_mutex_);
        targets = clients_;
    }
    for (const auto& client : targets) {
        const Json payload = RedactEventForCaller(message, client.caller);
        SendToClient(client.pipe, payload);
    }
}

void PipeServer::ClientLoop(HANDLE pipe, const CallerContext& caller) {
    const auto send_ready = [&]() {
        Json request;
        request["cmd"] = "get_state";
        const Json state = engine_.Handle(request, caller);
        if (state.value("ok", false)) {
            Json event;
            event["type"] = "event";
            event["event"] = "ready";
            event["data"] = state["data"];
            SendToClient(pipe, event);
        }
    };
    send_ready();

    std::string buffer;
    char chunk[kReadChunk];
    while (running_.load(std::memory_order_relaxed)) {
        OVERLAPPED overlapped{};
        overlapped.hEvent = CreateEventW(nullptr, TRUE, FALSE, nullptr);
        if (!overlapped.hEvent) {
            break;
        }
        DWORD read = 0;
        const BOOL ok = ReadFile(pipe, chunk, sizeof(chunk), &read, &overlapped);
        if (!ok && GetLastError() != ERROR_IO_PENDING) {
            CloseHandle(overlapped.hEvent);
            break;
        }
        if (!ok) {
            HANDLE events[2] = {stop_event_, overlapped.hEvent};
            const DWORD wait = WaitForMultipleObjects(2, events, FALSE, INFINITE);
            if (wait == WAIT_OBJECT_0) {
                CancelIoEx(pipe, &overlapped);
                CloseHandle(overlapped.hEvent);
                break;
            }
            if (wait != WAIT_OBJECT_0 + 1 ||
                !GetOverlappedResult(pipe, &overlapped, &read, FALSE)) {
                CloseHandle(overlapped.hEvent);
                break;
            }
        }
        CloseHandle(overlapped.hEvent);
        if (read == 0) {
            break;
        }
        buffer.append(chunk, read);
        // 单行请求上限：超过后立即断开，避免任意本机用户用超长无换行数据
        // 让服务线程无限累积内存（P2-3）。
        if (buffer.size() > kMaxLineBytes && buffer.find('\n') == std::string::npos) {
            Json response;
            response["type"] = "response";
            response["id"] = nullptr;
            response["ok"] = false;
            response["error"] = "请求行过长，连接已断开";
            SendToClient(pipe, response);
            Logger::Instance().Warn("[service] 命名管道请求行超过上限，已断开连接");
            break;
        }
        if (buffer.size() > kMaxBufferedBytes) {
            break;
        }
        size_t newline = 0;
        while ((newline = buffer.find('\n')) != std::string::npos) {
            std::string line = buffer.substr(0, newline);
            buffer.erase(0, newline + 1);
            if (!line.empty() && line.back() == '\r') {
                line.pop_back();
            }
            if (line.empty()) {
                continue;
            }
            Json request;
            try {
                request = Json::parse(line);
            } catch (const std::exception& ex) {
                Json response;
                response["type"] = "response";
                response["id"] = nullptr;
                response["ok"] = false;
                response["error"] = std::string("JSON 解析失败：") + ex.what();
                SendToClient(pipe, response);
                continue;
            }
            const Json id = request.contains("id") ? request["id"] : Json(nullptr);
            const std::string command = request.value("cmd", std::string());
            Json result;
            if (command == "shutdown") {
                // 服务模式不允许通过管道关闭服务；本地高权限调用也走 Engine 判定。
                if (!caller.privileged) {
                    result = Json{{"ok", false},
                                  {"error", "拒绝访问：关闭引擎需要管理员权限（请使用 Windows 服务管理器停止）"}};
                } else {
                    result = Json{{"ok", false}, {"error", "服务模式请使用 Windows 服务管理器停止"}};
                }
            } else {
                std::lock_guard<std::mutex> lock(command_mutex_);
                // 1.0.24：把请求里的 origin 传给调用方上下文。Web 上传任务带
                // origin=web-upload，引擎的路径策略据此放行 <data>\web-uploads；
                // 原来管道调用不传 origin，上传会被 IsServiceOwnedPath 误拒。
                CallerContext effective = caller;
                effective.origin = request.value("origin", std::string());
                result = engine_.Handle(request, effective);
            }
            Json response;
            response["type"] = "response";
            response["id"] = id;
            response["ok"] = result.value("ok", false);
            if (response["ok"].get<bool>()) {
                response["data"] = result.contains("data") ? result["data"] : Json(nullptr);
            } else {
                response["error"] = result.value("error", std::string("unknown error"));
            }
            SendToClient(pipe, response);
        }
    }
    RemoveClient(pipe);
}

void PipeServer::RemoveClient(HANDLE pipe) {
    void* token = nullptr;
    {
        std::lock_guard<std::mutex> lock(write_mutex_);
        std::lock_guard<std::mutex> clients_lock(clients_mutex_);
        auto iterator = std::find_if(clients_.begin(), clients_.end(),
                                     [pipe](const ClientSession& session) {
                                         return session.pipe == pipe;
                                     });
        if (iterator != clients_.end()) {
            token = iterator->caller.token;
            clients_.erase(iterator);
        }
    }
    DisconnectNamedPipe(pipe);
    CloseHandle(pipe);
    if (token != nullptr) {
        CloseHandle(static_cast<HANDLE>(token));
    }
    Logger::Instance().Info("[service] 桌面端断开命名管道");
}

} // namespace fu
