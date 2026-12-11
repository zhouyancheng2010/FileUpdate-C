#pragma once

#include <windows.h>
#include <atomic>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include "engine.h"
#include "json.hpp"

namespace fu {

class PipeServer {
public:
    PipeServer(Engine& engine, std::wstring pipe_name);
    ~PipeServer();

    void Start();
    void Stop();
    void Broadcast(const Json& message);

private:
    struct ClientSession {
        HANDLE pipe = INVALID_HANDLE_VALUE;
        CallerContext caller;
    };

    struct ClientWorker {
        std::thread thread;
        std::shared_ptr<std::atomic<bool>> done;
    };

    void AcceptLoop();
    void ClientLoop(HANDLE pipe, const CallerContext& caller);
    void SendToClient(HANDLE pipe, const Json& message);
    void RemoveClient(HANDLE pipe);
    HANDLE CreateInstance();

    Engine& engine_;
    std::wstring pipe_name_;
    HANDLE stop_event_ = nullptr;
    HANDLE listening_pipe_ = INVALID_HANDLE_VALUE;
    std::atomic<bool> running_{false};
    std::thread accept_thread_;
    std::vector<ClientWorker> client_threads_;
    std::mutex clients_mutex_;
    std::vector<ClientSession> clients_;
    std::mutex command_mutex_;
    std::mutex write_mutex_;
};

} // namespace fu
