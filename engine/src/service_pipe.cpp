// ============================================================================
// service_pipe：命名管道服务端
//
// 每个客户端一个线程；协议与本地 stdio 完全一致：
//   请求  {"id":1,"cmd":"get_state"}
//   响应  {"type":"response","id":1,"ok":true,"data":...}
//   事件  {"type":"event","event":"job","data":...}
//
// 这样桌面端/诊断工具/未来的其它前端都能复用同一个协议。
// 管道 SDDL 只允许 System/Administrators/Authenticated Users，
// 并拒绝远程客户端。
// ============================================================================
#include "service_pipe.h"
#include "logger.h"
#include "util.h"

#include <algorithm>
#include <sddl.h>

namespace fu {

namespace {
constexpr DWORD kPipeBufferSize = 64 * 1024;
constexpr DWORD kReadChunk = 16 * 1024;
}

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
        for (HANDLE client : clients_) {
            CancelIoEx(client, nullptr);
        }
    }
    if (accept_thread_.joinable()) {
        accept_thread_.join();
    }
    for (auto& thread : client_threads_) {
        if (thread.joinable()) {
            thread.join();
        }
    }
    client_threads_.clear();
    {
        std::lock_guard<std::mutex> lock(clients_mutex_);
        for (HANDLE client : clients_) {
            DisconnectNamedPipe(client);
            CloseHandle(client);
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
    // 系统、管理员、本机已认证用户可连接；拒绝远程客户端。
    const wchar_t* sddl = L"D:(A;;GA;;;SY)(A;;GA;;;BA)(A;;GA;;;AU)";
    if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl, SDDL_REVISION_1, &descriptor, nullptr)) {
        sa.lpSecurityDescriptor = descriptor;
    }
    const HANDLE pipe = CreateNamedPipeW(
        pipe_name_.c_str(),
        PIPE_ACCESS_DUPLEX | FILE_FLAG_OVERLAPPED,
        PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT | PIPE_REJECT_REMOTE_CLIENTS,
        PIPE_UNLIMITED_INSTANCES,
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
        {
            std::lock_guard<std::mutex> lock(clients_mutex_);
            const bool owns_pipe = listening_pipe_ == pipe;
            if (owns_pipe) {
                listening_pipe_ = INVALID_HANDLE_VALUE;
            }
            if (!connected || !running_.load(std::memory_order_relaxed)) {
                if (owns_pipe) {
                    CloseHandle(pipe);
                }
                if (!running_.load(std::memory_order_relaxed)) {
                    break;
                }
                continue;
            }
            clients_.push_back(pipe);
        }
        client_threads_.emplace_back([this, pipe]() { ClientLoop(pipe); });
        Logger::Instance().Info("[service] 桌面端已连接命名管道");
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
    std::vector<HANDLE> targets;
    {
        std::lock_guard<std::mutex> lock(clients_mutex_);
        targets = clients_;
    }
    for (HANDLE client : targets) {
        SendToClient(client, message);
    }
}

void PipeServer::ClientLoop(HANDLE pipe) {
    const auto send_ready = [&]() {
        Json request;
        request["cmd"] = "get_state";
        const Json state = engine_.Handle(request);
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
                result = Json{{"ok", false}, {"error", "服务模式请使用 Windows 服务管理器停止"}};
            } else {
                std::lock_guard<std::mutex> lock(command_mutex_);
                result = engine_.Handle(request);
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
    {
        std::lock_guard<std::mutex> lock(write_mutex_);
        std::lock_guard<std::mutex> clients_lock(clients_mutex_);
        auto iterator = std::find(clients_.begin(), clients_.end(), pipe);
        if (iterator != clients_.end()) {
            clients_.erase(iterator);
        }
    }
    DisconnectNamedPipe(pipe);
    CloseHandle(pipe);
    Logger::Instance().Info("[service] 桌面端断开命名管道");
}

} // namespace fu
