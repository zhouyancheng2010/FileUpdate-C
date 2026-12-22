#include "util.h"
#include "logger.h"

#include <aclapi.h>
#include <sddl.h>
#include <shlobj.h>
#include <knownfolders.h>
#include <algorithm>
#include <chrono>
#include <cctype>
#include <cwctype>
#include <iomanip>
#include <iterator>
#include <random>
#include <sstream>

namespace fu {

namespace {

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

std::wstring StripExtendedPrefix(const std::wstring& path) {
    if (path.rfind(L"\\\\?\\UNC\\", 0) == 0) {
        return L"\\\\" + path.substr(8);
    }
    if (path.rfind(L"\\\\?\\", 0) == 0) {
        return path.substr(4);
    }
    if (path.rfind(L"\\\\.\\", 0) == 0) {
        return path.substr(4);
    }
    return path;
}

bool IsUncPath(const std::wstring& path) {
    if (path.size() < 3) {
        return false;
    }
    if (path.rfind(L"\\\\", 0) != 0) {
        return false;
    }
    // \\?\ 与 \\.\ 是设备命名空间，不是 UNC。
    if (path.rfind(L"\\\\?\\", 0) == 0 || path.rfind(L"\\\\.\\", 0) == 0) {
        return false;
    }
    return true;
}

bool IsDevicePath(const std::wstring& path) {
    if (path.rfind(L"\\\\.\\", 0) == 0) {
        return true;
    }
    if (path.rfind(L"\\\\?\\", 0) == 0) {
        const std::wstring rest = path.substr(4);
        if (StartsWithI(rest, L"GLOBALROOT")) {
            return true;
        }
        if (StartsWithI(rest, L"Volume{")) {
            return true;
        }
        if (StartsWithI(rest, L"UNC\\")) {
            return false; // 由 IsUncPath 处理
        }
        // \\?\C:\... 是扩展长度的普通 DOS 路径，允许并剥离前缀。
        return false;
    }
    return false;
}

std::wstring NormalizeAbsolute(const fs::path& path) {
    std::error_code ec;
    const std::wstring stripped = StripExtendedPrefix(path.wstring());
    fs::path absolute = fs::absolute(fs::path(stripped), ec);
    if (ec) {
        absolute = fs::path(stripped);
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
    if (text.rfind(L"\\\\.\\", 0) == 0) {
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

std::wstring FinalPathOfHandle(HANDLE handle) {
    if (handle == nullptr || handle == INVALID_HANDLE_VALUE) {
        return {};
    }
    std::vector<wchar_t> buffer(32768, L'\0');
    const DWORD length = GetFinalPathNameByHandleW(
        handle, buffer.data(), static_cast<DWORD>(buffer.size()),
        FILE_NAME_NORMALIZED | VOLUME_NAME_DOS);
    if (length == 0 || length >= buffer.size()) {
        return {};
    }
    return StripExtendedPrefix(std::wstring(buffer.data(), length));
}

bool CanonicalizePathForPolicy(const std::wstring& raw_path,
                               bool allow_missing_leaf,
                               bool allow_unc,
                               std::wstring* final_path,
                               std::wstring* error) {
    auto fail = [&](const std::wstring& message) {
        if (error) {
            *error = message;
        }
        return false;
    };
    if (final_path) {
        final_path->clear();
    }
    std::wstring raw = Trim(raw_path);
    if (raw.empty()) {
        return fail(L"路径为空");
    }
    std::replace(raw.begin(), raw.end(), L'/', L'\\');
    if (IsDevicePath(raw)) {
        return fail(L"不允许使用设备路径（\\\\.\\ 或 \\\\?\\GLOBALROOT）");
    }
    if (raw.rfind(L"\\\\?\\UNC\\", 0) == 0) {
        if (!allow_unc) {
            return fail(L"不允许使用网络（UNC）路径");
        }
        raw = L"\\\\" + raw.substr(8);
    } else if (raw.rfind(L"\\\\?\\", 0) == 0) {
        raw = raw.substr(4);
    }
    if (IsUncPath(raw) && !allow_unc) {
        return fail(L"不允许使用网络（UNC）路径");
    }
    // 只接受普通 DOS 绝对路径或允许的 UNC；拒绝盘符相对路径（C:foo）。
    if (!IsUncPath(raw)) {
        if (raw.size() < 3 || raw[1] != L':' || raw[2] != L'\\' ||
            !((raw[0] >= L'a' && raw[0] <= L'z') || (raw[0] >= L'A' && raw[0] <= L'Z'))) {
            return fail(L"路径必须是绝对路径：" + raw);
        }
        const size_t extra_colon = raw.find(L':', 2);
        if (extra_colon != std::wstring::npos) {
            return fail(L"路径包含非法字符：" + raw);
        }
    }
    const std::wstring normalized = NormalizeAbsolute(raw);
    if (IsUncPath(normalized)) {
        // 远程路径不打开句柄（会触发 SMB 认证/阻塞），直接按规范化字符串返回。
        if (final_path) {
            *final_path = normalized;
        }
        return true;
    }

    // 找到最近的已存在祖先；缺失的尾部组件在最终路径后追加。
    std::wstring existing = normalized;
    std::vector<std::wstring> missing;
    while (!PathExists(existing)) {
        if (!allow_missing_leaf) {
            return fail(L"路径不存在：" + normalized);
        }
        const fs::path current(existing);
        const std::wstring leaf = current.filename().wstring();
        if (leaf.empty() || !current.has_parent_path()) {
            return fail(L"路径不存在：" + normalized);
        }
        missing.insert(missing.begin(), leaf);
        const std::wstring parent = current.parent_path().wstring();
        if (parent.empty() || parent == existing) {
            return fail(L"路径不存在：" + normalized);
        }
        existing = parent;
        if (missing.size() > 128) {
            return fail(L"路径层级过深：" + normalized);
        }
    }

    HANDLE handle = CreateFileW(ExtendedPath(existing).c_str(),
                                FILE_READ_ATTRIBUTES | READ_CONTROL,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        return fail(L"无法解析路径（错误码 " + std::to_wstring(GetLastError()) + L"）：" + existing);
    }
    std::wstring final = FinalPathOfHandle(handle);
    CloseHandle(handle);
    if (final.empty()) {
        return fail(L"无法解析最终路径：" + existing);
    }
    if (IsUncPath(final) && !allow_unc) {
        return fail(L"不允许使用网络（UNC）路径");
    }
    if (!IsUncPath(final)) {
        if (final.size() < 3 || final[1] != L':' || final[2] != L'\\') {
            return fail(L"路径不是普通 DOS 绝对路径：" + final);
        }
    }
    for (const auto& component : missing) {
        final = Join(final, component);
    }
    final = NormalizeAbsolute(final);
    if (final.empty()) {
        return fail(L"路径规范化失败：" + normalized);
    }
    if (final_path) {
        *final_path = final;
    }
    return true;
}

bool HasReparsePointComponent(const std::wstring& absolute_path, std::wstring* component) {
    std::wstring normalized = NormalizeAbsolute(absolute_path);
    if (normalized.empty() || IsUncPath(normalized)) {
        return false;
    }
    size_t position = 3; // 跳过 "C:\"
    while (position <= normalized.size()) {
        const size_t next = normalized.find(L'\\', position);
        const std::wstring prefix = normalized.substr(
            0, next == std::wstring::npos ? normalized.size() : next);
        if (!prefix.empty()) {
            const DWORD attributes = GetFileAttributesW(ExtendedPath(prefix).c_str());
            if (attributes != INVALID_FILE_ATTRIBUTES &&
                (attributes & FILE_ATTRIBUTE_REPARSE_POINT)) {
                if (component) {
                    *component = prefix;
                }
                return true;
            }
        }
        if (next == std::wstring::npos) {
            break;
        }
        position = next + 1;
    }
    return false;
}

bool IsProcessSystem() {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &token)) {
        return false;
    }
    DWORD size = 0;
    GetTokenInformation(token, TokenUser, nullptr, 0, &size);
    std::vector<unsigned char> buffer(size);
    bool system = false;
    if (size > 0 && GetTokenInformation(token, TokenUser, buffer.data(), size, &size)) {
        const TOKEN_USER* user = reinterpret_cast<const TOKEN_USER*>(buffer.data());
        system = IsWellKnownSid(user->User.Sid, WinLocalSystemSid) != FALSE;
    }
    CloseHandle(token);
    return system;
}

bool IsOtherUserProfilePath(const std::wstring& path_key) {
    if (path_key.size() < 3 || path_key[1] != L':') {
        return false;
    }
    const std::wstring users_root = path_key.substr(0, 3) + L"users";
    if (path_key == users_root) {
        return true; // 整个 \Users 根：服务上下文不允许
    }
    if (path_key.size() <= users_root.size() ||
        path_key.compare(0, users_root.size(), users_root) != 0 ||
        path_key[users_root.size()] != L'\\') {
        return false;
    }
    const size_t begin = users_root.size() + 1;
    const size_t end = path_key.find(L'\\', begin);
    const std::wstring first = path_key.substr(
        begin, end == std::wstring::npos ? std::wstring::npos : end - begin);
    return !(IEquals(first, L"public") || IEquals(first, L"default") ||
             IEquals(first, L"default user") || IEquals(first, L"all users"));
}

namespace {

bool SidToText(PSID sid, std::wstring* text) {
    if (sid == nullptr) {
        return false;
    }
    LPWSTR value = nullptr;
    if (!ConvertSidToStringSidW(sid, &value) || value == nullptr) {
        return false;
    }
    if (text) {
        *text = value;
    }
    LocalFree(value);
    return true;
}

bool IsTrustedServiceSid(PSID sid) {
    if (sid == nullptr) {
        return false;
    }
    if (IsWellKnownSid(sid, WinLocalSystemSid) ||
        IsWellKnownSid(sid, WinBuiltinAdministratorsSid) ||
        IsWellKnownSid(sid, WinLocalServiceSid) ||
        IsWellKnownSid(sid, WinNetworkServiceSid)) {
        return true;
    }
    std::wstring text;
    if (!SidToText(sid, &text)) {
        return false;
    }
    // NT SERVICE\TrustedInstaller
    return IEquals(text, L"S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464");
}

bool EnablePrivilege(const wchar_t* name) {
    HANDLE token = nullptr;
    if (!OpenProcessToken(GetCurrentProcess(),
                          TOKEN_ADJUST_PRIVILEGES | TOKEN_QUERY, &token)) {
        return false;
    }
    LUID luid{};
    bool ok = false;
    if (LookupPrivilegeValueW(nullptr, name, &luid)) {
        TOKEN_PRIVILEGES privileges{};
        privileges.PrivilegeCount = 1;
        privileges.Privileges[0].Luid = luid;
        privileges.Privileges[0].Attributes = SE_PRIVILEGE_ENABLED;
        ok = AdjustTokenPrivileges(token, FALSE, &privileges, 0, nullptr, nullptr) != FALSE &&
             GetLastError() == ERROR_SUCCESS;
    }
    CloseHandle(token);
    return ok;
}

bool SetPrivilegedAcl(const fs::path& path, bool directory, bool take_ownership,
                      std::wstring* error) {
    const wchar_t* sddl = directory
        ? L"O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)"
        : L"O:SYG:SYD:P(A;;FA;;;SY)(A;;FA;;;BA)";
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    if (!ConvertStringSecurityDescriptorToSecurityDescriptorW(
            sddl, SDDL_REVISION_1, &descriptor, nullptr) || descriptor == nullptr) {
        if (error) *error = L"无法构造安全描述符";
        return false;
    }
    PSID owner = nullptr;
    PSID group = nullptr;
    PACL dacl = nullptr;
    BOOL owner_defaulted = FALSE;
    BOOL group_defaulted = FALSE;
    BOOL dacl_present = FALSE;
    BOOL dacl_defaulted = FALSE;
    GetSecurityDescriptorOwner(descriptor, &owner, &owner_defaulted);
    GetSecurityDescriptorGroup(descriptor, &group, &group_defaulted);
    GetSecurityDescriptorDacl(descriptor, &dacl_present, &dacl, &dacl_defaulted);

    if (take_ownership) {
        EnablePrivilege(SE_TAKE_OWNERSHIP_NAME);
        EnablePrivilege(SE_RESTORE_NAME);
    }
    SECURITY_INFORMATION info = DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION;
    if (take_ownership) {
        info |= OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION;
    }
    const std::wstring native = ExtendedPath(path);
    DWORD status = SetNamedSecurityInfoW(
        const_cast<LPWSTR>(native.c_str()), SE_FILE_OBJECT, info,
        take_ownership ? owner : nullptr, take_ownership ? group : nullptr, dacl, nullptr);
    if (status != ERROR_SUCCESS && take_ownership) {
        // 某些环境不允许改所有者；退化为只收紧 DACL，由 ACL 复核决定是否安全模式。
        status = SetNamedSecurityInfoW(
            const_cast<LPWSTR>(native.c_str()), SE_FILE_OBJECT,
            DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
            nullptr, nullptr, dacl, nullptr);
    }
    LocalFree(descriptor);
    if (status != ERROR_SUCCESS) {
        if (error) {
            *error = L"设置 ACL 失败（错误码 " + std::to_wstring(status) + L"）：" + native;
        }
        return false;
    }
    return true;
}

} // namespace

bool IsAclPrivilegedOnly(const fs::path& path, bool directory, std::wstring* reason) {
    auto fail = [&](const std::wstring& message) {
        if (reason) {
            *reason = message;
        }
        return false;
    };
    if (PathExists(path) && IsReparsePoint(path)) {
        return fail(L"路径是符号链接或联接点：" + path.wstring());
    }
    HANDLE handle = CreateFileW(ExtendedPath(path).c_str(), READ_CONTROL,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                nullptr, OPEN_EXISTING, FILE_FLAG_BACKUP_SEMANTICS, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        return fail(L"无法打开对象读取 ACL（错误码 " +
                    std::to_wstring(GetLastError()) + L"）：" + path.wstring());
    }
    PSID owner = nullptr;
    PACL dacl = nullptr;
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    const DWORD status = GetSecurityInfo(
        handle, SE_FILE_OBJECT, OWNER_SECURITY_INFORMATION | DACL_SECURITY_INFORMATION,
        &owner, nullptr, &dacl, nullptr, &descriptor);
    CloseHandle(handle);
    if (status != ERROR_SUCCESS || descriptor == nullptr) {
        if (descriptor) LocalFree(descriptor);
        return fail(L"无法读取安全信息（错误码 " + std::to_wstring(status) + L"）：" + path.wstring());
    }
    bool ok = true;
    std::wstring failure;
    if (!IsTrustedServiceSid(owner)) {
        std::wstring owner_text;
        SidToText(owner, &owner_text);
        failure = L"所有者不是 SYSTEM/Administrators/TrustedInstaller：" + owner_text;
        ok = false;
    }
    if (ok && dacl == nullptr) {
        failure = L"对象没有 DACL（等价于所有人完全控制）";
        ok = false;
    }
    if (ok) {
        const DWORD write_mask =
            FILE_WRITE_DATA | FILE_APPEND_DATA | FILE_WRITE_EA | FILE_WRITE_ATTRIBUTES |
            FILE_ADD_FILE | FILE_ADD_SUBDIRECTORY | FILE_DELETE_CHILD |
            DELETE | WRITE_DAC | WRITE_OWNER | GENERIC_WRITE | GENERIC_ALL;
        ACL_SIZE_INFORMATION size_info{};
        if (!GetAclInformation(dacl, &size_info, sizeof(size_info), AclSizeInformation)) {
            failure = L"无法读取 DACL 大小";
            ok = false;
        } else {
            for (DWORD index = 0; ok && index < size_info.AceCount; ++index) {
                LPVOID raw = nullptr;
                if (!GetAce(dacl, index, &raw) || raw == nullptr) {
                    continue;
                }
                const ACE_HEADER* header = static_cast<const ACE_HEADER*>(raw);
                if (header->AceType != ACCESS_ALLOWED_ACE_TYPE) {
                    continue;
                }
                if ((header->AceFlags & INHERIT_ONLY_ACE) != 0) {
                    continue;
                }
                const ACCESS_ALLOWED_ACE* ace = static_cast<const ACCESS_ALLOWED_ACE*>(raw);
                if ((ace->Mask & write_mask) == 0) {
                    continue;
                }
                PSID trustee = const_cast<PSID>(reinterpret_cast<const void*>(&ace->SidStart));
                if (IsTrustedServiceSid(trustee)) {
                    continue;
                }
                std::wstring trustee_text;
                SidToText(trustee, &trustee_text);
                std::wstring account = trustee_text;
                wchar_t name[256]{};
                wchar_t domain[256]{};
                DWORD name_size = static_cast<DWORD>(std::size(name));
                DWORD domain_size = static_cast<DWORD>(std::size(domain));
                SID_NAME_USE use = SidTypeUnknown;
                if (LookupAccountSidW(nullptr, trustee, name, &name_size, domain,
                                      &domain_size, &use)) {
                    account = std::wstring(domain) + L"\\" + name;
                }
                failure = L"ACL 允许非特权账户写入：" + account + L"（" + trustee_text + L"）";
                ok = false;
            }
        }
    }
    LocalFree(descriptor);
    if (!ok) {
        return fail(failure + L"；对象=" + path.wstring());
    }
    return true;
}

bool HardenPrivilegedAcl(const fs::path& path, bool directory, std::wstring* error) {
    if (!PathExists(path)) {
        if (error) *error = L"对象不存在：" + path.wstring();
        return false;
    }
    if (IsReparsePoint(path)) {
        if (error) *error = L"拒绝收紧符号链接/联接点的 ACL：" + path.wstring();
        return false;
    }
    std::wstring acl_error;
    const bool set_ok = SetPrivilegedAcl(path, directory, true, &acl_error) ||
                        SetPrivilegedAcl(path, directory, false, &acl_error);
    std::wstring reason;
    if (!IsAclPrivilegedOnly(path, directory, &reason)) {
        if (error) {
            *error = set_ok ? reason : acl_error + L"；复核失败：" + reason;
        }
        return false;
    }
    return true;
}

bool HardenServiceDataAcl(const std::wstring& data_dir, std::wstring* error) {
    auto fail = [&](const std::wstring& message) {
        if (error) {
            *error = message;
        }
        return false;
    };
    const fs::path root(data_dir);
    if (!DirectoryExists(root)) {
        std::wstring mkdir_error;
        if (!EnsureDirectory(root, &mkdir_error)) {
            return fail(mkdir_error);
        }
    }
    if (IsReparsePoint(root)) {
        return fail(L"服务数据目录是符号链接/联接点，拒绝使用：" + root.wstring());
    }
    std::wstring acl_error;
    if (!HardenPrivilegedAcl(root, true, &acl_error)) {
        return fail(acl_error);
    }
    // 服务自己的敏感文件/目录：配置、令牌、历史、恢复描述、日志、上传缓存。
    // 目录使用可继承 DACL；文件单独收紧，避免依赖父目录继承。
    for (const wchar_t* name : {L"config.json", L"config.json.tmp", L"history.json",
                                L"active-job.json"}) {
        const fs::path file = root / name;
        if (FileExists(file)) {
            std::wstring file_error;
            if (!HardenPrivilegedAcl(file, false, &file_error)) {
                Logger::Instance().Warn("[security] 收紧服务文件 ACL 失败：" + Utf8(file_error));
            }
        }
    }
    for (const wchar_t* name : {L"logs", L"resume", L"web-uploads"}) {
        const fs::path directory = root / name;
        if (!DirectoryExists(directory)) {
            continue;
        }
        std::wstring directory_error;
        if (!HardenPrivilegedAcl(directory, true, &directory_error)) {
            Logger::Instance().Warn("[security] 收紧服务目录 ACL 失败：" + Utf8(directory_error));
        }
    }
    // 更新包目录必须允许交互用户写入（桌面端以普通用户身份下载安装包），
    // 但所有者/权限仍由 SYSTEM 控制，且不会作为 SYSTEM 执行路径使用。
    const fs::path updates = root / L"updates";
    if (!DirectoryExists(updates)) {
        std::wstring mkdir_error;
        if (!EnsureDirectory(updates, &mkdir_error)) {
            Logger::Instance().Warn("[security] 创建更新目录失败：" + Utf8(mkdir_error));
        }
    }
    if (DirectoryExists(updates)) {
        PSECURITY_DESCRIPTOR descriptor = nullptr;
        const wchar_t* sddl = L"O:SYG:SYD:P(A;OICI;FA;;;SY)(A;OICI;FA;;;BA)(A;OICI;M;;;AU)";
        if (ConvertStringSecurityDescriptorToSecurityDescriptorW(
                sddl, SDDL_REVISION_1, &descriptor, nullptr) && descriptor != nullptr) {
            PSID owner = nullptr;
            PSID group = nullptr;
            PACL dacl = nullptr;
            BOOL defaulted = FALSE;
            GetSecurityDescriptorOwner(descriptor, &owner, &defaulted);
            GetSecurityDescriptorGroup(descriptor, &group, &defaulted);
            GetSecurityDescriptorDacl(descriptor, &defaulted, &dacl, &defaulted);
            EnablePrivilege(SE_TAKE_OWNERSHIP_NAME);
            EnablePrivilege(SE_RESTORE_NAME);
            const std::wstring native = ExtendedPath(updates);
            const DWORD status = SetNamedSecurityInfoW(
                const_cast<LPWSTR>(native.c_str()), SE_FILE_OBJECT,
                OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION |
                    DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                owner, group, dacl, nullptr);
            LocalFree(descriptor);
            if (status != ERROR_SUCCESS) {
                Logger::Instance().Warn("[security] 设置更新目录 ACL 失败，错误码 " +
                                        std::to_string(status));
            }
        }
    }
    return true;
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

bool CopyFileTransparent(const fs::path& source, const fs::path& target, std::wstring* error,
                         DWORD extra_attributes) {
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
    // extra_attributes 用于“用户不该看到”的备份文件（HIDDEN|SYSTEM）；
    // 传 0 时保持原来的普通文件语义。
    const DWORD create_attributes =
        (extra_attributes != 0 ? extra_attributes : FILE_ATTRIBUTE_NORMAL) | FILE_FLAG_SEQUENTIAL_SCAN;
    HANDLE output = CreateFileW(ExtendedPath(target).c_str(), GENERIC_WRITE, 0, nullptr,
                                CREATE_ALWAYS, create_attributes, nullptr);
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

bool SameVolume(const fs::path& a, const fs::path& b) {
    wchar_t volume_a[MAX_PATH]{};
    wchar_t volume_b[MAX_PATH]{};
    const std::wstring path_a = NormalizeAbsolute(a);
    const std::wstring path_b = NormalizeAbsolute(b);
    if (!GetVolumePathNameW(path_a.c_str(), volume_a, MAX_PATH) ||
        !GetVolumePathNameW(path_b.c_str(), volume_b, MAX_PATH)) {
        return false;
    }
    wchar_t name_a[MAX_PATH]{};
    wchar_t name_b[MAX_PATH]{};
    if (!GetVolumeNameForVolumeMountPointW(volume_a, name_a, MAX_PATH) ||
        !GetVolumeNameForVolumeMountPointW(volume_b, name_b, MAX_PATH)) {
        return false;
    }
    return _wcsicmp(name_a, name_b) == 0;
}

bool CopyFileSecurity(const fs::path& from, const fs::path& to) {
    PSECURITY_DESCRIPTOR descriptor = nullptr;
    PSID owner = nullptr;
    PSID group = nullptr;
    PACL dacl = nullptr;
    const std::wstring from_path = ExtendedPath(from);
    const std::wstring to_path = ExtendedPath(to);
    if (GetNamedSecurityInfoW(const_cast<LPWSTR>(from_path.c_str()), SE_FILE_OBJECT,
                              OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION |
                                  DACL_SECURITY_INFORMATION,
                              &owner, &group, &dacl, nullptr, &descriptor) != ERROR_SUCCESS) {
        return false;
    }
    DWORD status = SetNamedSecurityInfoW(const_cast<LPWSTR>(to_path.c_str()), SE_FILE_OBJECT,
                                         OWNER_SECURITY_INFORMATION | GROUP_SECURITY_INFORMATION |
                                             DACL_SECURITY_INFORMATION,
                                         owner, group, dacl, nullptr);
    if (status != ERROR_SUCCESS) {
        // 修改所有者可能需要 SeRestorePrivilege；退化为只复制 DACL。
        status = SetNamedSecurityInfoW(const_cast<LPWSTR>(to_path.c_str()), SE_FILE_OBJECT,
                                       DACL_SECURITY_INFORMATION, nullptr, nullptr, dacl, nullptr);
    }
    LocalFree(descriptor);
    return status == ERROR_SUCCESS;
}

bool ApplyDirectoryInheritance(const fs::path& file, const fs::path& directory) {
    PSECURITY_DESCRIPTOR directory_descriptor = nullptr;
    PACL directory_dacl = nullptr;
    const std::wstring directory_path = ExtendedPath(directory);
    if (GetNamedSecurityInfoW(const_cast<LPWSTR>(directory_path.c_str()), SE_FILE_OBJECT,
                              DACL_SECURITY_INFORMATION, nullptr, nullptr, &directory_dacl,
                              nullptr, &directory_descriptor) != ERROR_SUCCESS) {
        return false;
    }
    bool has_inheritable = false;
    ACL_SIZE_INFORMATION size_info{};
    if (directory_dacl != nullptr &&
        GetAclInformation(directory_dacl, &size_info, sizeof(size_info), AclSizeInformation)) {
        for (DWORD index = 0; index < size_info.AceCount && !has_inheritable; ++index) {
            LPVOID raw = nullptr;
            if (!GetAce(directory_dacl, index, &raw) || raw == nullptr) {
                continue;
            }
            const ACE_HEADER* header = static_cast<const ACE_HEADER*>(raw);
            if (header->AceType != ACCESS_ALLOWED_ACE_TYPE &&
                header->AceType != ACCESS_DENIED_ACE_TYPE) {
                continue;
            }
            // 目录里“会传播给子文件”的 ACE：只要有 OBJECT_INHERIT 即可。
            // 不能要求“非 INHERIT_ONLY”：很多数据盘根目录（如 E:\）的 ACE 是
            // “仅子文件夹和文件”（INHERIT_ONLY + OBJECT_INHERIT + CONTAINER_INHERIT），
            // 这些 ACE 同样会传播给子文件；旧判断会导致整盘输出都报
            // “恢复目标目录继承权限失败”。
            if ((header->AceFlags & OBJECT_INHERIT_ACE) != 0) {
                has_inheritable = true;
            }
        }
    }
    LocalFree(directory_descriptor);
    if (!has_inheritable) {
        SetLastError(ERROR_NOT_FOUND);
        return false;
    }
    // 设成“空 DACL + 未保护”，Windows 会按父目录重新传播可继承 ACE，
    // 结果与在该目录里新建文件得到的权限一致（不会像 NULL DACL 那样放开所有人）。
    ACL empty_acl{};
    if (!InitializeAcl(&empty_acl, sizeof(empty_acl), ACL_REVISION)) {
        return false;
    }
    const std::wstring file_path = ExtendedPath(file);
    const DWORD status = SetNamedSecurityInfoW(
        const_cast<LPWSTR>(file_path.c_str()), SE_FILE_OBJECT,
        DACL_SECURITY_INFORMATION | UNPROTECTED_DACL_SECURITY_INFORMATION, nullptr, nullptr,
        &empty_acl, nullptr);
    return status == ERROR_SUCCESS;
}

fs::path InplaceStagingDirectory(const fs::path& target) {
    std::vector<fs::path> candidates;
    const std::wstring root = VolumeRootOf(target);
    if (root.size() >= 3 && root[1] == L':') {
        candidates.push_back(fs::path(root) / L".fileupdate-staging");
    }
    const std::wstring local = GetKnownFolder(FOLDERID_LocalAppData);
    if (!local.empty()) {
        candidates.push_back(fs::path(local) / L"FileUpdate" / L"staging");
    }
    for (const fs::path& dir : candidates) {
        std::wstring error;
        if (!EnsureDirectory(dir, &error) || !DirectoryExists(dir)) {
            continue;
        }
        // 必须与目标同卷，MoveFileEx 才会执行“改名”而不是跨卷复制。
        if (!SameVolume(dir, target)) {
            continue;
        }
        MakeHiddenSystem(dir, true, true);
        const fs::path probe = dir / (L".fu-probe-" + UniqueSuffix());
        HANDLE handle = CreateFileW(ExtendedPath(probe).c_str(), GENERIC_WRITE, 0, nullptr,
                                    CREATE_NEW,
                                    FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_HIDDEN |
                                        FILE_ATTRIBUTE_SYSTEM | FILE_FLAG_DELETE_ON_CLOSE,
                                    nullptr);
        if (handle == INVALID_HANDLE_VALUE) {
            continue;
        }
        CloseHandle(handle);
        return dir;
    }
    return {};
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
