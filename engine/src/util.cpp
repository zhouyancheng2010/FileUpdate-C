#include "util.h"

#include <shlobj.h>
#include <knownfolders.h>
#include <algorithm>
#include <chrono>
#include <cctype>
#include <cwctype>
#include <iomanip>
#include <random>
#include <sstream>

namespace fu {

namespace {

std::wstring StripExtended(const std::wstring& path) {
    if (path.rfind(L"\\\\?\\UNC\\", 0) == 0) {
        return L"\\\\" + path.substr(8);
    }
    if (path.rfind(L"\\\\?\\", 0) == 0) {
        return path.substr(4);
    }
    return path;
}

int64_t FileTimeToMillis(const FILETIME& value) {
    ULARGE_INTEGER ticks{};
    ticks.LowPart = value.dwLowDateTime;
    ticks.HighPart = value.dwHighDateTime;
    if (ticks.QuadPart == 0) {
        return 0;
    }
    return static_cast<int64_t>(ticks.QuadPart / 10000ULL) - 11644473600000LL;
}

FILETIME MillisToFileTime(int64_t millis) {
    ULARGE_INTEGER ticks{};
    if (millis <= 0) {
        return FILETIME{0, 0};
    }
    ticks.QuadPart = static_cast<ULONGLONG>(millis + 11644473600000LL) * 10000ULL;
    FILETIME result{};
    result.dwLowDateTime = ticks.LowPart;
    result.dwHighDateTime = ticks.HighPart;
    return result;
}

bool ReadFileBytes(const std::wstring& path, std::vector<char>& bytes) {
    HANDLE file = CreateFileW(path.c_str(), GENERIC_READ,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        return false;
    }
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(file, &size) || size.QuadPart <= 0 || size.QuadPart > (64LL << 20)) {
        CloseHandle(file);
        return false;
    }
    bytes.resize(static_cast<size_t>(size.QuadPart));
    DWORD read = 0;
    const bool ok = ReadFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr) != FALSE;
    CloseHandle(file);
    if (!ok) {
        bytes.clear();
        return false;
    }
    bytes.resize(read);
    return true;
}

std::wstring DecodeConsoleBytes(const std::vector<char>& bytes) {
    if (bytes.empty()) {
        return {};
    }
    const char* data = bytes.data();
    const int length = static_cast<int>(bytes.size());
    int chars = MultiByteToWideChar(CP_UTF8, MB_ERR_INVALID_CHARS, data, length, nullptr, 0);
    UINT code_page = CP_UTF8;
    if (chars <= 0) {
        code_page = CP_OEMCP;
        chars = MultiByteToWideChar(code_page, 0, data, length, nullptr, 0);
    }
    if (chars <= 0) {
        code_page = CP_ACP;
        chars = MultiByteToWideChar(code_page, 0, data, length, nullptr, 0);
    }
    if (chars <= 0) {
        return {};
    }
    std::wstring result(static_cast<size_t>(chars), L'\0');
    MultiByteToWideChar(code_page, 0, data, length, result.data(), chars);
    while (!result.empty() && (result.back() == L'\0' || result.back() == L'\r')) {
        result.pop_back();
    }
    return result;
}

} // namespace

std::string Utf8(const std::wstring& value) {
    if (value.empty()) {
        return {};
    }
    const int length = WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                           nullptr, 0, nullptr, nullptr);
    if (length <= 0) {
        return {};
    }
    std::string result(static_cast<size_t>(length), '\0');
    WideCharToMultiByte(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                        result.data(), length, nullptr, nullptr);
    return result;
}

std::string Utf8(const fs::path& value) {
    return Utf8(value.wstring());
}

std::wstring Wide(std::string_view value) {
    if (value.empty()) {
        return {};
    }
    const int length = MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                                           nullptr, 0);
    if (length <= 0) {
        return {};
    }
    std::wstring result(static_cast<size_t>(length), L'\0');
    MultiByteToWideChar(CP_UTF8, 0, value.data(), static_cast<int>(value.size()),
                        result.data(), length);
    return result;
}

fs::path PathFromUtf8(std::string_view value) {
    return fs::path(Wide(value));
}

std::wstring Trim(const std::wstring& value) {
    size_t begin = 0;
    size_t end = value.size();
    while (begin < end && std::iswspace(value[begin])) {
        ++begin;
    }
    while (end > begin && std::iswspace(value[end - 1])) {
        --end;
    }
    return value.substr(begin, end - begin);
}

std::wstring ToLower(std::wstring value) {
    std::transform(value.begin(), value.end(), value.begin(),
                   [](wchar_t c) { return static_cast<wchar_t>(std::towlower(c)); });
    return value;
}

std::wstring ToUpper(std::wstring value) {
    std::transform(value.begin(), value.end(), value.begin(),
                   [](wchar_t c) { return static_cast<wchar_t>(std::towupper(c)); });
    return value;
}

bool IEquals(std::wstring_view a, std::wstring_view b) {
    return CompareStringOrdinal(a.data(), static_cast<int>(a.size()),
                                b.data(), static_cast<int>(b.size()), TRUE) == CSTR_EQUAL;
}

bool StartsWithI(std::wstring_view value, std::wstring_view prefix) {
    if (value.size() < prefix.size()) {
        return false;
    }
    return IEquals(value.substr(0, prefix.size()), prefix);
}

bool EndsWithI(std::wstring_view value, std::wstring_view suffix) {
    if (value.size() < suffix.size()) {
        return false;
    }
    return IEquals(value.substr(value.size() - suffix.size()), suffix);
}

bool ContainsI(std::wstring_view value, std::wstring_view needle) {
    if (needle.empty()) {
        return true;
    }
    const std::wstring lower_value = ToLower(std::wstring(value));
    const std::wstring lower_needle = ToLower(std::wstring(needle));
    return lower_value.find(lower_needle) != std::wstring::npos;
}

std::wstring NormalizeAbsolute(const fs::path& path) {
    std::error_code ec;
    fs::path absolute = fs::absolute(path, ec);
    if (ec) {
        absolute = path;
    }
    absolute = absolute.lexically_normal();
    std::wstring text = absolute.wstring();
    while (text.size() > 3 && (text.back() == L'\\' || text.back() == L'/')) {
        text.pop_back();
    }
    return text;
}

std::wstring ExtendedPath(const fs::path& path) {
    std::wstring text = path.wstring();
    if (text.rfind(L"\\\\?\\", 0) == 0) {
        return text;
    }
    if (text.rfind(L"\\\\", 0) == 0) {
        return L"\\\\?\\UNC\\" + text.substr(2);
    }
    if (text.size() >= 2 && text[1] == L':') {
        return L"\\\\?\\" + text;
    }
    return text;
}

std::wstring PathKey(const fs::path& path) {
    std::wstring text = ToLower(NormalizeAbsolute(path));
    std::replace(text.begin(), text.end(), L'/', L'\\');
    return text;
}

std::wstring Join(const std::wstring& base, const std::wstring& child) {
    if (base.empty()) {
        return child;
    }
    std::wstring result = base;
    if (result.back() != L'\\' && result.back() != L'/') {
        result.push_back(L'\\');
    }
    size_t start = 0;
    while (start < child.size() && (child[start] == L'\\' || child[start] == L'/')) {
        ++start;
    }
    result.append(child.substr(start));
    return result;
}

bool IsSubPath(const fs::path& child, const fs::path& parent) {
    const std::wstring c = PathKey(child);
    const std::wstring p = PathKey(parent);
    if (c == p) {
        return true;
    }
    if (p.empty()) {
        return false;
    }
    if (c.size() <= p.size()) {
        return false;
    }
    if (c.compare(0, p.size(), p) != 0) {
        return false;
    }
    return c[p.size()] == L'\\' || p.back() == L'\\';
}

bool SamePath(const fs::path& a, const fs::path& b) {
    return PathKey(a) == PathKey(b);
}

std::wstring FileNameOf(const fs::path& path) {
    return path.filename().wstring();
}

std::wstring StemOf(const fs::path& path) {
    return path.stem().wstring();
}

std::wstring ExtensionOf(const fs::path& path) {
    return ToLower(path.extension().wstring());
}

std::wstring VolumeRootOf(const fs::path& path) {
    const std::wstring abs = NormalizeAbsolute(path);
    if (abs.size() >= 3 && abs[1] == L':') {
        return abs.substr(0, 3);
    }
    if (abs.rfind(L"\\\\", 0) == 0) {
        return L"\\\\";
    }
    return abs;
}

uint64_t Fnv1a64(std::string_view data) {
    uint64_t value = 1469598103934665603ULL;
    for (unsigned char c : data) {
        value ^= c;
        value *= 1099511628211ULL;
    }
    return value;
}

uint64_t ResumeHash(const fs::path& path, uint64_t size, int64_t mtime_ms) {
    std::string seed = Utf8(PathKey(path));
    seed.push_back('|');
    seed += std::to_string(size);
    seed.push_back('|');
    seed += std::to_string(mtime_ms);
    return Fnv1a64(seed);
}

uint64_t StableHash(const std::wstring& text) {
    const auto* bytes = reinterpret_cast<const char*>(text.data());
    return Fnv1a64(std::string_view(bytes, text.size() * sizeof(wchar_t)));
}

int64_t NowMillis() {
    FILETIME ft{};
    GetSystemTimeAsFileTime(&ft);
    return FileTimeToMillis(ft);
}

int64_t SteadyMillis() {
    static const auto start = std::chrono::steady_clock::now();
    return std::chrono::duration_cast<std::chrono::milliseconds>(
               std::chrono::steady_clock::now() - start)
        .count();
}

std::string NowIso() {
    SYSTEMTIME st{};
    GetLocalTime(&st);
    char buffer[64]{};
    std::snprintf(buffer, sizeof(buffer), "%04d-%02d-%02d %02d:%02d:%02d",
                  st.wYear, st.wMonth, st.wDay, st.wHour, st.wMinute, st.wSecond);
    return std::string(buffer);
}

std::string FormatDuration(int64_t ms) {
    if (ms < 0) {
        return "--";
    }
    const int64_t seconds = ms / 1000;
    const int64_t hours = seconds / 3600;
    const int64_t minutes = (seconds % 3600) / 60;
    const int64_t secs = seconds % 60;
    std::ostringstream os;
    if (hours > 0) {
        os << hours << " 小时 " << minutes << " 分";
    } else if (minutes > 0) {
        os << minutes << " 分 " << secs << " 秒";
    } else {
        os << secs << " 秒";
    }
    return os.str();
}

std::string FormatBytes(uint64_t bytes) {
    static const char* units[] = {"B", "KB", "MB", "GB", "TB", "PB"};
    double value = static_cast<double>(bytes);
    int unit = 0;
    while (value >= 1024.0 && unit < 5) {
        value /= 1024.0;
        ++unit;
    }
    std::ostringstream os;
    os << std::fixed << std::setprecision(value >= 100 || unit == 0 ? 0 : 1) << value << " " << units[unit];
    return os.str();
}

std::string FormatRate(uint64_t bytes, int64_t elapsed_ms) {
    if (elapsed_ms <= 0) {
        return "0 B/s";
    }
    const double rate = static_cast<double>(bytes) * 1000.0 / static_cast<double>(elapsed_ms);
    return FormatBytes(static_cast<uint64_t>(rate)) + "/s";
}

bool FileExists(const fs::path& path) {
    const DWORD attrs = GetFileAttributesW(ExtendedPath(path).c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && !(attrs & FILE_ATTRIBUTE_DIRECTORY);
}

bool DirectoryExists(const fs::path& path) {
    const DWORD attrs = GetFileAttributesW(ExtendedPath(path).c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_DIRECTORY);
}

bool PathExists(const fs::path& path) {
    return GetFileAttributesW(ExtendedPath(path).c_str()) != INVALID_FILE_ATTRIBUTES;
}

bool IsDirectory(const fs::path& path) {
    return DirectoryExists(path);
}

bool IsRegularFile(const fs::path& path) {
    return FileExists(path);
}

bool IsReparsePoint(const fs::path& path) {
    const DWORD attrs = GetFileAttributesW(ExtendedPath(path).c_str());
    return attrs != INVALID_FILE_ATTRIBUTES && (attrs & FILE_ATTRIBUTE_REPARSE_POINT);
}

bool EnsureDirectory(const fs::path& path, std::wstring* error) {
    std::wstring target = NormalizeAbsolute(path);
    if (target.empty()) {
        if (error) *error = L"目录路径为空";
        return false;
    }
    if (DirectoryExists(target)) {
        return true;
    }
    // 逐级创建，保证超长路径与网络路径都能工作。
    size_t position = 0;
    if (target.size() >= 2 && target[1] == L':') {
        // 跳过 "C:" / "C:\" 这类卷前缀，它不是可创建的目录。
        position = target.size() >= 3 && target[2] == L'\\' ? 3 : 2;
    } else if (target.rfind(L"\\\\", 0) == 0) {
        // UNC：跳过 \\server\share 前缀。
        size_t cursor = 2;
        int separators = 0;
        while (cursor < target.size() && separators < 2) {
            if (target[cursor] == L'\\') {
                ++separators;
                if (separators == 2) {
                    ++cursor;
                    break;
                }
            }
            ++cursor;
        }
        position = cursor;
        const std::wstring share_root = target.substr(0, cursor > 0 ? cursor - 1 : 0);
        if (!share_root.empty() && !DirectoryExists(share_root)) {
            if (!CreateDirectoryW(ExtendedPath(share_root).c_str(), nullptr)) {
                const DWORD code = GetLastError();
                if (code != ERROR_ALREADY_EXISTS) {
                    if (error) {
                        *error = L"无法创建网络目录：" + share_root +
                                 L"（错误码 " + std::to_wstring(code) + L"）";
                    }
                    return false;
                }
            }
        }
    }
    while (position <= target.size()) {
        const size_t next = target.find(L'\\', position);
        const std::wstring current = target.substr(0, next == std::wstring::npos ? target.size() : next);
        if (!current.empty() && current != L"\\" && current != L"/" &&
            !(current.size() == 2 && current[1] == L':') && !DirectoryExists(current)) {
            if (!CreateDirectoryW(ExtendedPath(current).c_str(), nullptr)) {
                const DWORD code = GetLastError();
                if (code != ERROR_ALREADY_EXISTS) {
                    if (error) {
                        *error = L"无法创建目录：" + current + L"（错误码 " + std::to_wstring(code) + L"）";
                    }
                    return false;
                }
            }
        }
        if (next == std::wstring::npos) {
            break;
        }
        position = next + 1;
    }
    return DirectoryExists(target);
}

bool EnsureParentDirectory(const fs::path& path, std::wstring* error) {
    const fs::path parent = path.parent_path();
    if (parent.empty()) {
        return true;
    }
    return EnsureDirectory(parent, error);
}

uint64_t FileSizeOf(const fs::path& path) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(ExtendedPath(path).c_str(), GetFileExInfoStandard, &data)) {
        return 0;
    }
    ULARGE_INTEGER value{};
    value.LowPart = data.nFileSizeLow;
    value.HighPart = data.nFileSizeHigh;
    return value.QuadPart;
}

int64_t FileMtimeMs(const fs::path& path) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(ExtendedPath(path).c_str(), GetFileExInfoStandard, &data)) {
        return 0;
    }
    return FileTimeToMillis(data.ftLastWriteTime);
}

bool GetFileStat(const fs::path& path, uint64_t& size, int64_t& mtime_ms, DWORD* attributes) {
    WIN32_FILE_ATTRIBUTE_DATA data{};
    if (!GetFileAttributesExW(ExtendedPath(path).c_str(), GetFileExInfoStandard, &data)) {
        return false;
    }
    ULARGE_INTEGER value{};
    value.LowPart = data.nFileSizeLow;
    value.HighPart = data.nFileSizeHigh;
    size = value.QuadPart;
    mtime_ms = FileTimeToMillis(data.ftLastWriteTime);
    if (attributes) {
        *attributes = data.dwFileAttributes;
    }
    return true;
}

bool SetFileTimesMs(const fs::path& path, int64_t mtime_ms, int64_t atime_ms) {
    if (mtime_ms <= 0) {
        return false;
    }
    HANDLE file = CreateFileW(ExtendedPath(path).c_str(), FILE_WRITE_ATTRIBUTES,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        return false;
    }
    FILETIME mtime = MillisToFileTime(mtime_ms);
    FILETIME atime = MillisToFileTime(atime_ms > 0 ? atime_ms : mtime_ms);
    const bool ok = SetFileTime(file, nullptr, &atime, &mtime) != FALSE;
    CloseHandle(file);
    return ok;
}

bool CopyFileTimes(const fs::path& source, const fs::path& target) {
    if (!FileExists(target)) {
        return false;
    }
    const int64_t mtime = FileMtimeMs(source);
    if (mtime <= 0) {
        return false;
    }
    return SetFileTimesMs(target, mtime, mtime);
}

bool DeleteFileNative(const fs::path& path) {
    std::wstring full = ExtendedPath(path);
    if (!DeleteFileW(full.c_str())) {
        const DWORD attrs = GetFileAttributesW(full.c_str());
        if (attrs != INVALID_FILE_ATTRIBUTES) {
            SetFileAttributesW(full.c_str(), FILE_ATTRIBUTE_NORMAL);
            return DeleteFileW(full.c_str()) != FALSE;
        }
        return false;
    }
    return true;
}

bool RemoveTree(const fs::path& path) {
    if (!PathExists(path)) {
        return true;
    }
    // 中转目录被标记为隐藏/系统属性，先恢复 NORMAL，否则 RemoveDirectory 会拒绝。
    SetFileAttributesW(ExtendedPath(path).c_str(), FILE_ATTRIBUTE_NORMAL);
    if (!DirectoryExists(path) || IsReparsePoint(path)) {
        return DeleteFileNative(path);
    }
    const std::wstring pattern = ExtendedPath(path) + L"\\*";
    WIN32_FIND_DATAW data{};
    HANDLE find = FindFirstFileW(pattern.c_str(), &data);
    if (find != INVALID_HANDLE_VALUE) {
        do {
            if (wcscmp(data.cFileName, L".") == 0 || wcscmp(data.cFileName, L"..") == 0) {
                continue;
            }
            const fs::path child = path / data.cFileName;
            SetFileAttributesW(ExtendedPath(child).c_str(), FILE_ATTRIBUTE_NORMAL);
            if ((data.dwFileAttributes & FILE_ATTRIBUTE_DIRECTORY) &&
                !(data.dwFileAttributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
                RemoveTree(child);
            } else {
                DeleteFileNative(child);
            }
        } while (FindNextFileW(find, &data));
        FindClose(find);
    }
    return RemoveDirectoryW(ExtendedPath(path).c_str()) != FALSE || !PathExists(path);
}

bool MoveReplace(const fs::path& from, const fs::path& to, bool write_through) {
    DWORD flags = MOVEFILE_REPLACE_EXISTING;
    if (write_through) {
        flags |= MOVEFILE_WRITE_THROUGH;
    }
    if (MoveFileExW(ExtendedPath(from).c_str(), ExtendedPath(to).c_str(), flags)) {
        return true;
    }
    // 目标与源不在同一个卷时，MoveFileEx 可能无法替换，回退为复制 + 删除。
    std::wstring error;
    if (!CopyFileTransparent(from, to, &error)) {
        return false;
    }
    DeleteFileNative(from);
    return true;
}

bool CopyFileTransparent(const fs::path& source, const fs::path& target, std::wstring* error) {
    if (!EnsureParentDirectory(target, error)) {
        return false;
    }
    HANDLE input = CreateFileW(ExtendedPath(source).c_str(), GENERIC_READ,
                               FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                               nullptr, OPEN_EXISTING,
                               FILE_FLAG_SEQUENTIAL_SCAN | FILE_ATTRIBUTE_NORMAL, nullptr);
    if (input == INVALID_HANDLE_VALUE) {
        if (error) *error = L"无法读取源文件（错误码 " + std::to_wstring(GetLastError()) + L"）";
        return false;
    }
    HANDLE output = CreateFileW(ExtendedPath(target).c_str(), GENERIC_WRITE, 0, nullptr,
                                CREATE_ALWAYS, FILE_ATTRIBUTE_NORMAL | FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (output == INVALID_HANDLE_VALUE) {
        CloseHandle(input);
        if (error) *error = L"无法创建目标文件（错误码 " + std::to_wstring(GetLastError()) + L"）";
        return false;
    }
    std::vector<unsigned char> buffer(1u << 20);
    bool ok = true;
    while (true) {
        DWORD read = 0;
        if (!ReadFile(input, buffer.data(), static_cast<DWORD>(buffer.size()), &read, nullptr)) {
            const DWORD code = GetLastError();
            if (code != ERROR_HANDLE_EOF) {
                ok = false;
                if (error) *error = L"读取源文件失败（错误码 " + std::to_wstring(code) + L"）";
            }
            break;
        }
        if (read == 0) {
            break;
        }
        DWORD written = 0;
        if (!WriteFile(output, buffer.data(), read, &written, nullptr) || written != read) {
            ok = false;
            if (error) *error = L"写入目标文件失败（错误码 " + std::to_wstring(GetLastError()) + L"）";
            break;
        }
    }
    CloseHandle(input);
    CloseHandle(output);
    if (!ok) {
        DeleteFileNative(target);
        return false;
    }
    CopyFileTimes(source, target);
    return true;
}

bool MakeHiddenSystem(const fs::path& path, bool hidden, bool system) {
    const DWORD attrs = GetFileAttributesW(ExtendedPath(path).c_str());
    if (attrs == INVALID_FILE_ATTRIBUTES) {
        return false;
    }
    DWORD next = attrs;
    if (hidden) {
        next |= FILE_ATTRIBUTE_HIDDEN;
    } else {
        next &= ~FILE_ATTRIBUTE_HIDDEN;
    }
    if (system) {
        next |= FILE_ATTRIBUTE_SYSTEM;
    } else {
        next &= ~FILE_ATTRIBUTE_SYSTEM;
    }
    return SetFileAttributesW(ExtendedPath(path).c_str(), next) != FALSE;
}

uint64_t DiskFreeBytes(const fs::path& path) {
    std::wstring root = VolumeRootOf(path);
    ULARGE_INTEGER free_bytes{};
    if (!GetDiskFreeSpaceExW(root.c_str(), &free_bytes, nullptr, nullptr)) {
        return 0;
    }
    return free_bytes.QuadPart;
}

std::wstring GetTempDirectory() {
    wchar_t buffer[MAX_PATH + 2]{};
    const DWORD length = GetTempPathW(MAX_PATH, buffer);
    if (length == 0) {
        return L"C:\\Windows\\Temp";
    }
    std::wstring value(buffer, length);
    while (!value.empty() && (value.back() == L'\\' || value.back() == L'/')) {
        value.pop_back();
    }
    return value;
}

std::wstring GetModuleDirectory() {
    std::wstring buffer(32768, L'\0');
    const DWORD length = GetModuleFileNameW(nullptr, buffer.data(), static_cast<DWORD>(buffer.size()));
    buffer.resize(length);
    const fs::path path(buffer);
    return path.parent_path().wstring();
}

std::wstring GetKnownFolder(REFKNOWNFOLDERID id) {
    PWSTR path = nullptr;
    if (FAILED(SHGetKnownFolderPath(id, KF_FLAG_DEFAULT, nullptr, &path)) || path == nullptr) {
        if (path) {
            CoTaskMemFree(path);
        }
        return {};
    }
    std::wstring result(path);
    CoTaskMemFree(path);
    return result;
}

std::wstring SanitizeFileName(const std::wstring& value) {
    std::wstring result = value;
    for (wchar_t& c : result) {
        if (c < 32 || c == L'<' || c == L'>' || c == L':' || c == L'"' || c == L'/' ||
            c == L'\\' || c == L'|' || c == L'?' || c == L'*') {
            c = L'_';
        }
    }
    while (!result.empty() && (result.back() == L' ' || result.back() == L'.')) {
        result.pop_back();
    }
    if (result.empty()) {
        result = L"file";
    }
    return result;
}

std::wstring UniqueSuffix() {
    static std::atomic<uint64_t> counter{0};
    const uint64_t value = static_cast<uint64_t>(NowMillis()) * 1000ULL +
                           (counter.fetch_add(1) & 999ULL);
    wchar_t buffer[32]{};
    std::swprintf(buffer, 32, L"%llx", static_cast<unsigned long long>(value));
    return buffer;
}

std::wstring QuoteArg(const std::wstring& arg) {
    if (arg.empty()) {
        return L"\"\"";
    }
    bool need_quote = false;
    for (wchar_t c : arg) {
        if (c == L' ' || c == L'\t' || c == L'"') {
            need_quote = true;
            break;
        }
    }
    if (!need_quote) {
        return arg;
    }
    std::wstring result;
    result.push_back(L'"');
    size_t backslashes = 0;
    for (wchar_t c : arg) {
        if (c == L'\\') {
            ++backslashes;
        } else if (c == L'"') {
            result.append(backslashes * 2 + 1, L'\\');
            result.push_back(L'"');
            backslashes = 0;
        } else {
            result.append(backslashes, L'\\');
            backslashes = 0;
            result.push_back(c);
        }
    }
    result.append(backslashes * 2, L'\\');
    result.push_back(L'"');
    return result;
}

std::wstring BuildCommandLine(const std::wstring& exe, const std::vector<std::wstring>& args) {
    std::wstring command = QuoteArg(exe);
    for (const auto& arg : args) {
        command.push_back(L' ');
        command.append(QuoteArg(arg));
    }
    return command;
}

int RunProcess(const std::wstring& exe,
               const std::vector<std::wstring>& args,
               const std::wstring& working_dir,
               const std::function<bool()>& should_cancel,
               std::wstring* output_tail,
               std::wstring* error) {
    if (output_tail) output_tail->clear();
    if (error) error->clear();

    wchar_t temp_file[MAX_PATH + 2]{};
    if (GetTempFileNameW(GetTempDirectory().c_str(), L"fup", 0, temp_file) == 0) {
        if (error) *error = L"无法创建进程输出临时文件";
        return -1;
    }
    SECURITY_ATTRIBUTES sa{};
    sa.nLength = sizeof(sa);
    sa.bInheritHandle = TRUE;
    HANDLE log = CreateFileW(temp_file, GENERIC_READ | GENERIC_WRITE,
                             FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                             CREATE_ALWAYS, FILE_ATTRIBUTE_TEMPORARY, nullptr);
    if (log == INVALID_HANDLE_VALUE) {
        DeleteFileW(temp_file);
        if (error) *error = L"无法打开进程输出临时文件";
        return -1;
    }
    HANDLE nul = CreateFileW(L"NUL", GENERIC_READ,
                             FILE_SHARE_READ | FILE_SHARE_WRITE, &sa,
                             OPEN_EXISTING, 0, nullptr);
    STARTUPINFOW si{};
    si.cb = sizeof(si);
    si.dwFlags = STARTF_USESTDHANDLES | STARTF_USESHOWWINDOW;
    si.wShowWindow = SW_HIDE;
    si.hStdInput = nul;
    si.hStdOutput = log;
    si.hStdError = log;
    PROCESS_INFORMATION pi{};
    std::wstring command = BuildCommandLine(exe, args);
    std::vector<wchar_t> mutable_command(command.begin(), command.end());
    mutable_command.push_back(L'\0');

    const std::wstring cwd = working_dir.empty() ? std::wstring() : working_dir;
    const BOOL started = CreateProcessW(nullptr, mutable_command.data(), nullptr, nullptr, TRUE,
                                        CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT,
                                        nullptr, cwd.empty() ? nullptr : cwd.c_str(), &si, &pi);
    CloseHandle(log);
    if (nul != INVALID_HANDLE_VALUE) {
        CloseHandle(nul);
    }
    if (!started) {
        if (error) *error = L"无法启动进程：" + exe + L"（错误码 " + std::to_wstring(GetLastError()) + L"）";
        DeleteFileW(temp_file);
        return -1;
    }

    HANDLE job = CreateJobObjectW(nullptr, nullptr);
    if (job) {
        JOBOBJECT_EXTENDED_LIMIT_INFORMATION limits{};
        limits.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
        SetInformationJobObject(job, JobObjectExtendedLimitInformation, &limits, sizeof(limits));
        AssignProcessToJobObject(job, pi.hProcess);
    }

    const DWORD timeout_ms = 24u * 60u * 60u * 1000u;
    const ULONGLONG started_at = GetTickCount64();
    bool cancelled = false;
    bool timed_out = false;
    while (true) {
        const DWORD wait = WaitForSingleObject(pi.hProcess, 500);
        if (wait == WAIT_OBJECT_0) {
            break;
        }
        if (should_cancel && should_cancel()) {
            cancelled = true;
            if (job) TerminateJobObject(job, 2);
            TerminateProcess(pi.hProcess, 2);
            WaitForSingleObject(pi.hProcess, 2000);
            break;
        }
        if (GetTickCount64() - started_at > timeout_ms) {
            timed_out = true;
            if (job) TerminateJobObject(job, 3);
            TerminateProcess(pi.hProcess, 3);
            WaitForSingleObject(pi.hProcess, 2000);
            break;
        }
    }
    DWORD exit_code = 0;
    GetExitCodeProcess(pi.hProcess, &exit_code);
    CloseHandle(pi.hThread);
    CloseHandle(pi.hProcess);
    if (job) {
        CloseHandle(job);
    }

    if (output_tail) {
        *output_tail = ReadTextFileTail(temp_file, 64 * 1024);
    }
    DeleteFileW(temp_file);

    if (cancelled) {
        if (error) *error = L"进程已取消";
        return -2;
    }
    if (timed_out) {
        if (error) *error = L"进程执行超时";
        return -3;
    }
    if (exit_code != 0 && error) {
        *error = output_tail && !output_tail->empty()
                     ? *output_tail
                     : (L"进程退出码 " + std::to_wstring(exit_code));
    }
    return static_cast<int>(exit_code);
}

std::wstring ReadTextFileTail(const fs::path& path, size_t max_bytes) {
    std::vector<char> bytes;
    HANDLE file = CreateFileW(ExtendedPath(path).c_str(), GENERIC_READ,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        return {};
    }
    LARGE_INTEGER size{};
    if (GetFileSizeEx(file, &size) && size.QuadPart > 0) {
        const size_t wanted = static_cast<size_t>(std::min<int64_t>(size.QuadPart, static_cast<int64_t>(max_bytes)));
        LARGE_INTEGER offset{};
        offset.QuadPart = size.QuadPart - static_cast<int64_t>(wanted);
        SetFilePointerEx(file, offset, nullptr, FILE_BEGIN);
        bytes.resize(wanted);
        DWORD read = 0;
        ReadFile(file, bytes.data(), static_cast<DWORD>(bytes.size()), &read, nullptr);
        bytes.resize(read);
    }
    CloseHandle(file);
    std::wstring text = DecodeConsoleBytes(bytes);
    // 只保留最后 40 行，避免错误消息过长。
    size_t newline_count = 0;
    size_t cut = std::wstring::npos;
    for (size_t i = text.size(); i > 0; --i) {
        if (text[i - 1] == L'\n') {
            ++newline_count;
            if (newline_count > 40) {
                cut = i;
                break;
            }
        }
    }
    if (cut != std::wstring::npos) {
        text = text.substr(cut);
    }
    return Trim(text);
}

} // namespace fu
