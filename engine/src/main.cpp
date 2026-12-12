#include "engine.h"
#include "util.h"

#include <fcntl.h>
#include <io.h>
#include <iostream>
#include <mutex>
#include <string>

#include <windows.h>

using namespace fu;

namespace {

std::mutex g_output_mutex;

void WriteJsonLine(const Json& value) {
    std::lock_guard<std::mutex> lock(g_output_mutex);
    std::string line = value.dump(-1, ' ', false, Json::error_handler_t::replace);
    line.push_back('\n');
    std::fwrite(line.data(), 1, line.size(), stdout);
    std::fflush(stdout);
}

void SendProtocol(const Json& value) {
    WriteJsonLine(value);
}

BOOL WINAPI ConsoleHandler(DWORD type) {
    if (type == CTRL_C_EVENT || type == CTRL_BREAK_EVENT || type == CTRL_CLOSE_EVENT) {
        Json message;
        message["type"] = "event";
        message["event"] = "shutdown";
        message["data"] = {{"reason", "console"}};
        WriteJsonLine(message);
        return TRUE;
    }
    return FALSE;
}

std::wstring DefaultDataDirectory() {
    std::wstring appdata = GetKnownFolder(FOLDERID_RoamingAppData);
    if (appdata.empty()) {
        appdata = GetKnownFolder(FOLDERID_LocalAppData);
    }
    if (appdata.empty()) {
        appdata = L"C:\\Users\\Public";
    }
    return Join(appdata, L"FileUpdate");
}

std::wstring ArgValue(int argc, wchar_t** argv, const std::wstring& name) {
    for (int index = 1; index + 1 < argc; ++index) {
        if (_wcsicmp(argv[index], name.c_str()) == 0) {
            return argv[index + 1];
        }
    }
    return {};
}

} // namespace

int wmain(int argc, wchar_t** argv) {
    SetErrorMode(SEM_FAILCRITICALERRORS | SEM_NOGPFAULTERRORBOX | SEM_NOOPENFILEERRORBOX);
    _setmode(_fileno(stdin), _O_BINARY);
    _setmode(_fileno(stdout), _O_BINARY);
    _setmode(_fileno(stderr), _O_BINARY);
    SetConsoleOutputCP(CP_UTF8);
    SetConsoleCtrlHandler(ConsoleHandler, TRUE);
    _wsetlocale(LC_ALL, L"");

    if (argc > 1 && (_wcsicmp(argv[1], L"--version") == 0 || _wcsicmp(argv[1], L"-v") == 0)) {
        std::printf("FileUpdateCore 1.0.25\n");
        return 0;
    }

    std::wstring data_dir = ArgValue(argc, argv, L"--data-dir");
    if (data_dir.empty()) {
        data_dir = DefaultDataDirectory();
    }
    data_dir = NormalizeAbsolute(data_dir);
    std::wstring mkdir_error;
    if (!EnsureDirectory(data_dir, &mkdir_error)) {
        Json error;
        error["type"] = "event";
        error["event"] = "fatal";
        error["data"] = {{"message", Utf8(mkdir_error)}};
        WriteJsonLine(error);
        return 2;
    }

    Engine engine(data_dir);
    std::wstring init_error;
    if (!engine.Initialize([](const Json& value) { SendProtocol(value); }, &init_error)) {
        Json error;
        error["type"] = "event";
        error["event"] = "fatal";
        error["data"] = {{"message", Utf8(init_error)}};
        WriteJsonLine(error);
        return 3;
    }

    std::string line;
    bool shutdown_requested = false;
    while (!shutdown_requested && std::getline(std::cin, line)) {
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
            SendProtocol(response);
            continue;
        }
        const Json id = request.contains("id") ? request["id"] : Json(nullptr);
        const std::string command = request.value("cmd", std::string());
        Json result = engine.Handle(request);
        Json response;
        response["type"] = "response";
        response["id"] = id;
        response["ok"] = result.value("ok", false);
        if (response["ok"].get<bool>()) {
            response["data"] = result.contains("data") ? result["data"] : Json(nullptr);
        } else {
            response["error"] = result.value("error", std::string("unknown error"));
        }
        SendProtocol(response);
        if (command == "shutdown" || engine.ShuttingDown()) {
            shutdown_requested = true;
        }
    }

    engine.Shutdown();
    return 0;
}
