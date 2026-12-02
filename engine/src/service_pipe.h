#pragma once

#include <windows.h>
#include <atomic>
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
    void AcceptLoop();
    void ClientLoop(HANDLE pipe);
    void SendToClient(HANDLE pipe, const Json& message);
    void RemoveClient(HANDLE pipe);
    HANDLE CreateInstance();

    Engine& engine_;
    std::wstring pipe_name_;
    HANDLE stop_event_ = nullptr;
    HANDLE listening_pipe_ = INVALID_HANDLE_VALUE;
    std::atomic<bool> running_{false};
    std::thread accept_thread_;
    std::vector<std::thread> client_threads_;
    std::mutex clients_mutex_;
    std::vector<HANDLE> clients_;
    std::mutex command_mutex_;
    std::mutex write_mutex_;
};

} // namespace fu
