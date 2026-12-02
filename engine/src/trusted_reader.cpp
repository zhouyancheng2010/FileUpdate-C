#include "trusted_reader.h"
#include "util.h"

#include <algorithm>
#include <array>
#include <memory>
#include <vector>

namespace fu {

namespace {

std::wstring FirstLine(const std::wstring& text) {
    const size_t pos = text.find_first_of(L"\r\n");
    return Trim(pos == std::wstring::npos ? text : text.substr(0, pos));
}

std::wstring FindJavaUnderRoot(const std::wstring& root) {
    if (!DirectoryExists(root)) {
        return {};
    }
    const std::wstring pattern = root + L"\\*";
    WIN32_FIND_DATAW data{};
    HANDLE find = FindFirstFileW(pattern.c_str(), &data);
    if (find == INVALID_HANDLE_VALUE) {
        return {};
    }
    std::wstring found;
    do {
        if (!(data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY)) {
            continue;
        }
        const std::wstring name = data.cFileName;
        if (name == L"." || name == L"..") {
            continue;
        }
        const std::wstring candidate = root + L"\\" + name + L"\\bin\\java.exe";
        if (FileExists(candidate)) {
            found = candidate;
            break;
        }
    } while (FindNextFileW(find, &data));
    FindClose(find);
    return found;
}

class ReaderSession {
public:
    ReaderSession(std::wstring java, std::wstring class_dir)
        : java_(std::move(java)), class_dir_(std::move(class_dir)) {}

    ~ReaderSession() { Stop(); }

    bool Copy(const fs::path& source, const fs::path& dest,
              const std::function<bool()>& cancelled, std::wstring& error) {
        if (!process_) {
            if (!Start(error)) {
                return false;
            }
        }
        const std::wstring source_text = source.wstring();
        const std::wstring dest_text = dest.wstring();
        if (source_text.find(L'\t') != std::wstring::npos ||
            source_text.find(L'\n') != std::wstring::npos ||
            dest_text.find(L'\t') != std::wstring::npos ||
            dest_text.find(L'\n') != std::wstring::npos) {
            error = L"路径包含控制字符，受信任读取器无法处理";
            return false;
        }
        const std::string line = Utf8(source_text) + "\t" + Utf8(dest_text) + "\n";
        if (!WriteAll(line)) {
            error = L"无法写入受信任读取器进程";
            Stop();
            return false;
        }
        std::string response;
        if (!ReadLine(response, cancelled, error)) {
            Stop();
            return false;
        }
        if (response == "OK") {
            return true;
        }
        if (response.rfind("ERR:", 0) == 0) {
            error = Wide(response.substr(4));
        } else {
            error = L"受信任读取器返回未知响应";
        }
        return false;
    }

private:
    bool Start(std::wstring& error) {
        SECURITY_ATTRIBUTES sa{};
        sa.nLength = sizeof(sa);
        sa.bInheritHandle = TRUE;
        HANDLE in_read = nullptr;
        HANDLE in_write = nullptr;
        HANDLE out_read = nullptr;
        HANDLE out_write = nullptr;
        if (!CreatePipe(&in_read, &in_write, &sa, 0) ||
            !CreatePipe(&out_read, &out_write, &sa, 0)) {
            if (in_read) CloseHandle(in_read);
            if (in_write) CloseHandle(in_write);
            if (out_read) CloseHandle(out_read);
            if (out_write) CloseHandle(out_write);
            error = L"无法创建受信任读取器管道";
            return false;
        }
        SetHandleInformation(in_write, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(out_read, HANDLE_FLAG_INHERIT, 0);
        HANDLE nul = CreateFileW(L"NUL", GENERIC_WRITE, FILE_SHARE_READ | FILE_SHARE_WRITE,
                                 &sa, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
        STARTUPINFOW si{};
        si.cb = sizeof(si);
        si.dwFlags = STARTF_USESTDHANDLES;
        si.hStdInput = in_read;
        si.hStdOutput = out_write;
        si.hStdError = nul != INVALID_HANDLE_VALUE ? nul : out_write;
        PROCESS_INFORMATION pi{};
        std::wstring command = L"\"" + java_ + L"\" -Dfile.encoding=UTF-8 -Xmx64m -cp \"" +
                               class_dir_ + L"\" TrustedReader --server";
        std::vector<wchar_t> mutable_command(command.begin(), command.end());
        mutable_command.push_back(L'\0');
        const BOOL created = CreateProcessW(nullptr, mutable_command.data(), nullptr, nullptr,
                                            TRUE, CREATE_NO_WINDOW, nullptr, nullptr, &si, &pi);
        CloseHandle(in_read);
        CloseHandle(out_write);
        if (nul != INVALID_HANDLE_VALUE) {
            CloseHandle(nul);
        }
        if (!created) {
            CloseHandle(in_write);
            CloseHandle(out_read);
            error = L"无法启动受信任读取器进程，错误码 " + std::to_wstring(GetLastError());
            return false;
        }
        CloseHandle(pi.hThread);
        process_ = pi.hProcess;
        stdin_write_ = in_write;
        stdout_read_ = out_read;
        return true;
    }

    bool WriteAll(const std::string& data) {
        size_t offset = 0;
        while (offset < data.size()) {
            DWORD written = 0;
            const DWORD chunk = static_cast<DWORD>(
                std::min<size_t>(data.size() - offset, 64 * 1024));
            if (!WriteFile(stdin_write_, data.data() + offset, chunk, &written, nullptr) ||
                written == 0) {
                return false;
            }
            offset += written;
        }
        return true;
    }

    bool ReadLine(std::string& line, const std::function<bool()>& cancelled, std::wstring& error) {
        for (;;) {
            const size_t newline = buffer_.find('\n');
            if (newline != std::string::npos) {
                line = buffer_.substr(0, newline);
                buffer_.erase(0, newline + 1);
                if (!line.empty() && line.back() == '\r') {
                    line.pop_back();
                }
                return true;
            }
            if (cancelled && cancelled()) {
                error = L"任务已取消";
                return false;
            }
            DWORD available = 0;
            if (!PeekNamedPipe(stdout_read_, nullptr, 0, nullptr, &available, nullptr)) {
                error = L"受信任读取器进程已退出";
                return false;
            }
            if (available == 0) {
                if (WaitForSingleObject(process_, 0) == WAIT_OBJECT_0) {
                    error = L"受信任读取器进程已退出";
                    return false;
                }
                Sleep(10);
                continue;
            }
            char chunk[4096];
            DWORD read = 0;
            const DWORD want = std::min<DWORD>(available, sizeof(chunk));
            if (!ReadFile(stdout_read_, chunk, want, &read, nullptr) || read == 0) {
                error = L"无法读取受信任读取器响应";
                return false;
            }
            buffer_.append(chunk, read);
        }
    }

    void Stop() {
        if (stdin_write_) {
            const char quit[] = "QUIT\n";
            DWORD written = 0;
            WriteFile(stdin_write_, quit, sizeof(quit) - 1, &written, nullptr);
        }
        if (process_) {
            if (WaitForSingleObject(process_, 800) == WAIT_TIMEOUT) {
                TerminateProcess(process_, 0);
            }
            CloseHandle(process_);
            process_ = nullptr;
        }
        if (stdin_write_) {
            CloseHandle(stdin_write_);
            stdin_write_ = nullptr;
        }
        if (stdout_read_) {
            CloseHandle(stdout_read_);
            stdout_read_ = nullptr;
        }
        buffer_.clear();
    }

    std::wstring java_;
    std::wstring class_dir_;
    HANDLE process_ = nullptr;
    HANDLE stdin_write_ = nullptr;
    HANDLE stdout_read_ = nullptr;
    std::string buffer_;
};

} // namespace

std::wstring FindJavaExecutable() {
    wchar_t env_buffer[32768]{};
    const DWORD env_len = GetEnvironmentVariableW(L"JAVA_HOME", env_buffer, 32768);
    if (env_len > 0 && env_len < 32768) {
        const std::wstring candidate = Join(env_buffer, L"bin\\java.exe");
        if (FileExists(candidate)) {
            return NormalizeAbsolute(candidate);
        }
    }

    std::wstring output;
    std::wstring error;
    const int code = RunProcess(L"where.exe", {L"java"}, L"", nullptr, &output, &error);
    if (code == 0) {
        const std::wstring first = FirstLine(output);
        if (!first.empty() && FileExists(first)) {
            return NormalizeAbsolute(first);
        }
    }

    static const std::array<std::wstring, 3> roots = {
        L"C:\\Program Files\\Java", L"D:\\Program Files\\Java", L"C:\\Program Files (x86)\\Java"
    };
    for (const auto& root : roots) {
        const std::wstring candidate = FindJavaUnderRoot(root);
        if (!candidate.empty()) {
            return NormalizeAbsolute(candidate);
        }
    }
    return {};
}

bool TrustedReaderCopy(const std::wstring& java_exe,
                       const std::wstring& class_dir,
                       const fs::path& source,
                       const fs::path& dest,
                       const std::function<bool()>& cancelled,
                       std::wstring& error) {
    if (java_exe.empty() || class_dir.empty()) {
        error = L"未检测到可用的 Java 运行时，受信任读取器不可用";
        return false;
    }
    thread_local std::unique_ptr<ReaderSession> session;
    thread_local std::wstring session_java;
    thread_local std::wstring session_class_dir;
    if (!session || session_java != java_exe || session_class_dir != class_dir) {
        session = std::make_unique<ReaderSession>(java_exe, class_dir);
        session_java = java_exe;
        session_class_dir = class_dir;
    }
    if (!session->Copy(source, dest, cancelled, error)) {
        return false;
    }
    const uint64_t source_size = FileSizeOf(source);
    if (source_size > 0 && (!FileExists(dest) || FileSizeOf(dest) == 0)) {
        error = L"受信任读取器未生成有效输出";
        return false;
    }
    return true;
}

} // namespace fu
