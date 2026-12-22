// ============================================================================
// file_processor：单个文件的读取、校验、写入、原子替换
//
// 一个文件的安全写入顺序：
//   1. 写同目录隐藏临时文件（.fu-xxxx.tmp，HIDDEN + SYSTEM + TEMPORARY）
//   2. 可选：ValidatePlaintextFile 校验明文头/全零
//   3. MoveFileEx(REPLACE_EXISTING) 原子替换目标
//   4. 失败删除临时文件，绝不留下半个目标文件
//
// 为什么临时文件同时带 HIDDEN 和 SYSTEM：
//   只设 HIDDEN 时，用户只要在资源管理器里勾选“显示隐藏的文件”，桌面/源目录里
//   就会冒出一个 .fu-xxxx.tmp，看起来像多了一个文件。SYSTEM 属性让文件归入
//   “受保护的操作系统文件”，而资源管理器默认勾选“隐藏受保护的操作系统文件”，
//   因此即使打开了“显示隐藏文件”也看不到。落地后按原文件属性恢复，不会污染结果。
//
// 原地模式复用同一套逻辑，只是目标等于源文件。
//
// 注意：本文件不依赖 Java；发布版由 java.exe（C++ 程序）进程名
// 匹配绿盾的进程名规则，实际仍是 Win32 CreateFile/ReadFile。
// ============================================================================
#include "file_processor.h"
#include "util.h"
#include "logger.h"
#include "trusted_reader.h"

#include <bcrypt.h>
#include <algorithm>
#include <array>
#include <cstdio>
#include <cstring>
#include <vector>

#pragma comment(lib, "bcrypt.lib")

namespace fu {

namespace {

struct HandleGuard {
    HANDLE handle = INVALID_HANDLE_VALUE;
    ~HandleGuard() {
        if (handle != INVALID_HANDLE_VALUE) {
            CloseHandle(handle);
        }
    }
};

bool CopyCore(const fs::path& source,
              const fs::path& temp,
              const FileProcessOptions& options,
              const ProgressCallback& progress,
              const CancelCallback& cancelled,
              uint64_t& bytes_copied,
              std::wstring& error) {
    bytes_copied = 0;
    HandleGuard input;
    input.handle = CreateFileW(ExtendedPath(source).c_str(), GENERIC_READ,
                               FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                               nullptr, OPEN_EXISTING,
                               FILE_FLAG_SEQUENTIAL_SCAN | FILE_ATTRIBUTE_NORMAL, nullptr);
    if (input.handle == INVALID_HANDLE_VALUE) {
        error = L"无法读取源文件（错误码 " + std::to_wstring(GetLastError()) + L"）：" + source.wstring();
        return false;
    }
    LARGE_INTEGER source_size{};
    if (!GetFileSizeEx(input.handle, &source_size)) {
        error = L"无法获取源文件大小：" + source.wstring();
        return false;
    }

    HandleGuard output;
    output.handle = CreateFileW(ExtendedPath(temp).c_str(), GENERIC_WRITE, 0, nullptr,
                                CREATE_NEW,
                                FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_HIDDEN |
                                    FILE_ATTRIBUTE_SYSTEM | FILE_FLAG_SEQUENTIAL_SCAN,
                                nullptr);
    if (output.handle == INVALID_HANDLE_VALUE) {
        error = L"无法创建临时文件（错误码 " + std::to_wstring(GetLastError()) + L"）：" + temp.wstring();
        return false;
    }
    // 网络盘/部分文件系统会忽略 CreateFile 的属性参数，再显式设置一次；
    // 失败不致命（最多退回“只隐藏”），不影响写入与原子替换。
    const DWORD created_attrs = GetFileAttributesW(ExtendedPath(temp).c_str());
    if (created_attrs != INVALID_FILE_ATTRIBUTES) {
        SetFileAttributesW(ExtendedPath(temp).c_str(),
                           created_attrs | FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM |
                               FILE_ATTRIBUTE_TEMPORARY);
    }

    if (source_size.QuadPart > 8LL * 1024 * 1024) {
        LARGE_INTEGER position{};
        position.QuadPart = source_size.QuadPart;
        if (!SetFilePointerEx(output.handle, position, nullptr, FILE_BEGIN) ||
            !SetEndOfFile(output.handle)) {
            error = L"预分配临时文件失败（错误码 " + std::to_wstring(GetLastError()) + L"）：" + temp.wstring();
            return false;
        }
        LARGE_INTEGER start{};
        if (!SetFilePointerEx(output.handle, start, nullptr, FILE_BEGIN)) {
            error = L"重置临时文件写入位置失败（错误码 " + std::to_wstring(GetLastError()) + L"）：" + temp.wstring();
            return false;
        }
    }

    constexpr DWORD kBufferSize = 1024 * 1024;
    std::vector<unsigned char> buffer(kBufferSize);
    uint64_t total = 0;
    while (true) {
        if (cancelled && cancelled()) {
            error = L"任务已取消";
            return false;
        }
        DWORD read = 0;
        if (!ReadFile(input.handle, buffer.data(), kBufferSize, &read, nullptr)) {
            const DWORD code = GetLastError();
            if (code == ERROR_HANDLE_EOF) {
                break;
            }
            error = L"读取源文件失败（错误码 " + std::to_wstring(code) + L"）：" + source.wstring();
            return false;
        }
        if (read == 0) {
            break;
        }
        DWORD written = 0;
        if (!WriteFile(output.handle, buffer.data(), read, &written, nullptr) || written != read) {
            error = L"写入临时文件失败（错误码 " + std::to_wstring(GetLastError()) + L"）：" + temp.wstring();
            return false;
        }
        total += read;
        if (progress) {
            progress(read);
        }
    }

    LARGE_INTEGER end_position{};
    end_position.QuadPart = static_cast<LONGLONG>(total);
    SetFilePointerEx(output.handle, end_position, nullptr, FILE_BEGIN);
    SetEndOfFile(output.handle);

    if (source_size.QuadPart >= 0 && total != static_cast<uint64_t>(source_size.QuadPart)) {
        // 文件在读取过程中发生变化时仍保留已读取内容，但给出明确提示。
        error = L"源文件在读取过程中发生变化：" + source.wstring();
        return false;
    }

    if (options.preserve_timestamps) {
        // 句柄关闭后再设置，避免部分文件系统忽略。
    }
    bytes_copied = total;
    return true;
}

std::wstring TemporarySibling(const fs::path& target) {
    return (target.parent_path() / (L".fu-" + UniqueSuffix() + L".tmp")).wstring();
}

// 优先尝试受信任读取器（见 trusted_reader.h），失败或未配置时回退到原生读取。
bool CopyAny(const fs::path& source,
            const fs::path& temp,
            const FileProcessOptions& options,
            const ProgressCallback& progress,
            const CancelCallback& cancelled,
            uint64_t& bytes_copied,
            std::wstring& error) {
    bytes_copied = 0;
    if (!options.trusted_reader_java.empty() && !options.trusted_reader_class_dir.empty()) {
        std::wstring trusted_error;
        DeleteFileNative(temp);
        if (TrustedReaderCopy(options.trusted_reader_java, options.trusted_reader_class_dir,
                              source, temp, cancelled, trusted_error)) {
            bytes_copied = FileSizeOf(temp);
            Logger::Instance().Info("[trusted-reader] 成功：" + Utf8(source.filename().wstring()) +
                                    " -> " + std::to_string(bytes_copied) + " 字节");
            if (progress) {
                progress(bytes_copied);
            }
            return true;
        }
        Logger::Instance().Warn("[trusted-reader] 失败：" + Utf8(source.filename().wstring()) +
                                    "，" + Utf8(trusted_error));
        DeleteFileNative(temp);
    }
    return CopyCore(source, temp, options, progress, cancelled, bytes_copied, error);
}

} // namespace

bool OutputLooksCurrent(const fs::path& source, const fs::path& target, bool verify_hash) {
    uint64_t source_size = 0;
    uint64_t target_size = 0;
    int64_t source_mtime = 0;
    int64_t target_mtime = 0;
    if (!GetFileStat(source, source_size, source_mtime) ||
        !GetFileStat(target, target_size, target_mtime)) {
        return false;
    }
    if (source_size != target_size) {
        return false;
    }
    if (!verify_hash) {
        return source_mtime == target_mtime;
    }
    std::wstring error;
    const std::wstring source_hash = Sha256File(source, &error);
    if (source_hash.empty()) {
        return false;
    }
    const std::wstring target_hash = Sha256File(target, &error);
    return !target_hash.empty() && source_hash == target_hash;
}

bool ValidatePlaintextFile(const fs::path& path, std::wstring* error, const fs::path* name_hint,
                           bool* invalid_source, std::wstring* head_hex) {
    if (invalid_source) *invalid_source = false;
    if (head_hex) head_hex->clear();
    const uint64_t size = FileSizeOf(path);
    if (size == 0) {
        return true;
    }
    HANDLE file = CreateFileW(ExtendedPath(path).c_str(), GENERIC_READ,
                              FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                              nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        if (error) *error = L"无法读取待校验文件";
        return false;
    }
    // 只需要识别文件头；1MB 会把小文件整体多读一遍，造成双倍 I/O。
    std::vector<unsigned char> head(64 * 1024);
    DWORD read = 0;
    const BOOL read_ok = ReadFile(file, head.data(), static_cast<DWORD>(head.size()), &read, nullptr);
    CloseHandle(file);
    if (!read_ok || read == 0) {
        if (error) *error = L"无法读取待校验文件内容";
        return false;
    }
    head.resize(read);
    bool all_zero = true;
    for (unsigned char byte : head) {
        if (byte != 0) {
            all_zero = false;
            break;
        }
    }
    const std::wstring actual_name = (name_hint ? *name_hint : path).filename().wstring();
    // Word/Excel 的 ~$ 开头文件是锁/所有者临时文件，不是正常文档，
    // 内容可能是用户名等任意字节，不能按 OLE/PK 头校验。
    if (actual_name.rfind(L"~$", 0) == 0) {
        return true;
    }
    if (all_zero) {
        // 全零更像透明读取失败，不当作“源文件损坏”，不能静默跳过。
        if (error) {
            *error = L"读取结果全部为零，透明读取未返回明文。请确认绿盾规则允许 java.exe 进程读取";
        }
        return false;
    }

    const std::wstring ext = ExtensionOf(name_hint ? *name_hint : path);
    auto starts_with = [&](const char* marker, size_t length) {
        return head.size() >= length && std::memcmp(head.data(), marker, length) == 0;
    };
    auto contains_ascii = [&](const char* marker) {
        const std::string needle(marker);
        if (head.size() < needle.size()) {
            return false;
        }
        return std::search(head.begin(), head.end(), needle.begin(), needle.end()) != head.end();
    };
    bool valid = true;
    std::wstring detail;
    if (ext == L".pdf") {
        valid = starts_with("%PDF", 4);
        detail = L"PDF 文件头不是 %PDF";
    } else if (ext == L".dxf") {
        valid = contains_ascii("SECTION") || contains_ascii("HEADER");
        detail = L"DXF 内容中未找到 SECTION/HEADER";
    } else if (ext == L".stp" || ext == L".step") {
        valid = starts_with("ISO-10303-21", 12);
        detail = L"STEP 文件头不是 ISO-10303-21";
    } else if (ext == L".docx" || ext == L".xlsx" || ext == L".pptx" || ext == L".zip") {
        valid = starts_with("PK\x03\x04", 4) || starts_with("PK\x05\x06", 4);
        detail = L"Office/ZIP 文件头不是 PK";
    } else if (ext == L".doc" || ext == L".xls" || ext == L".ppt") {
        // 旧扩展名并不一定代表 OLE：很多企业把 xlsx/pptx 直接另存成 .xls/.ppt。
        // 这种文件头是 PK，应视为有效的 OpenXML，而不是损坏/密文。
        const unsigned char ole[] = {0xD0, 0xCF, 0x11, 0xE0, 0xA1, 0xB1, 0x1A, 0xE1};
        const bool is_ole = head.size() >= sizeof(ole) &&
                            std::memcmp(head.data(), ole, sizeof(ole)) == 0;
        const bool is_zip = starts_with("PK\x03\x04", 4) || starts_with("PK\x05\x06", 4);
        valid = is_ole || is_zip;
        detail = L"Office 文件头既不是 OLE 也不是 PK";
    } else if (ext == L".dwg") {
        valid = starts_with("AC", 2);
        detail = L"DWG 文件头不是 AC";
    }
    if (!valid) {
        std::string preview;
        for (size_t index = 0; index < head.size() && index < 16; ++index) {
            char part[4]{};
            std::snprintf(part, sizeof(part), "%02x", head[index]);
            preview += part;
        }
        if (head_hex) *head_hex = Wide(preview);
        if (invalid_source) *invalid_source = true;
        Logger::Instance().Warn("[validate] 源文件头无效：" + Utf8(path.filename().wstring()) +
                                "，ext=" + Utf8(ext) + "，head=" + preview);
        if (error) {
            *error = detail + L"；源文件可能已损坏或不是有效的 " + ext + L" 文件";
        }
        return false;
    }
    return true;
}

FileProcessResult ProcessFileCopy(const fs::path& source,
                                 const fs::path& target,
                                 const FileProcessOptions& options,
                                 const ProgressCallback& progress,
                                 const CancelCallback& cancelled) {
    FileProcessResult result;
    result.output = target;
    if (!FileExists(source)) {
        result.message = L"源文件不存在";
        return result;
    }
    if (options.skip_existing && FileExists(target) && OutputLooksCurrent(source, target, options.verify_hash)) {
        std::wstring content_error;
        if (!options.content_check || ValidatePlaintextFile(target, &content_error, &target)) {
            result.ok = true;
            result.skipped = true;
            return result;
        }
        // 目标文件是旧版本留下的密文/空文件，继续重新处理。
    }
    std::wstring error;
    if (!EnsureParentDirectory(target, &error)) {
        result.message = error;
        return result;
    }
    if (DirectoryExists(target)) {
        RemoveTree(target);
    }
    // 与原地模式一致：中转文件放到同卷隐藏目录，输出目录里不要出现 .fu-*.tmp。
    const fs::path staging = InplaceStagingDirectory(target);
    const fs::path temp_path = staging.empty()
        ? fs::path(TemporarySibling(target))
        : staging / (L".fu-" + UniqueSuffix() + L".tmp");
    const std::wstring temp = temp_path.wstring();
    DeleteFileNative(temp);
    uint64_t bytes = 0;
    if (!CopyAny(source, temp, options, progress, cancelled, bytes, error)) {
        DeleteFileNative(temp);
        result.message = error;
        return result;
    }
    if (options.content_check) {
        std::wstring content_error;
        if (!ValidatePlaintextFile(temp, &content_error, &target, &result.invalid_source,
                                   &result.validation_head)) {
            DeleteFileNative(temp);
            result.message = content_error;
            result.retryable = false;
            return result;
        }
    }
    if (options.preserve_timestamps) {
        const int64_t mtime = FileMtimeMs(source);
        if (mtime > 0) {
            SetFileTimesMs(temp, mtime, mtime);
        }
    }
    SetFileAttributesW(ExtendedPath(target).c_str(), FILE_ATTRIBUTE_NORMAL);
    if (!MoveReplace(temp, target)) {
        DeleteFileNative(temp);
        result.message = L"无法落盘目标文件：" + target.wstring();
        return result;
    }
    if (!staging.empty()) {
        // 文件从中转目录改名过来会带着中转目录的 ACL；按目标目录重新继承，
        // 保证输出文件和“直接在该目录新建文件”权限一致（共享目录尤其重要）。
        SetLastError(0);
        if (!ApplyDirectoryInheritance(target, target.parent_path())) {
            const DWORD acl_error = GetLastError();
            Logger::Instance().Warn(
                "[file] 恢复目标目录继承权限失败：" + Utf8(target.wstring()) +
                (acl_error != 0 ? "（Win32 " + std::to_string(acl_error) + "）" : std::string()));
        }
    }
    if (options.preserve_timestamps) {
        const int64_t mtime = FileMtimeMs(source);
        if (mtime > 0) {
            SetFileTimesMs(target, mtime, mtime);
        }
    }
    // 临时文件带有 HIDDEN/TEMPORARY 标记，落盘后恢复为正常可见属性。
    DWORD source_attrs = GetFileAttributesW(ExtendedPath(source).c_str());
    if (source_attrs == INVALID_FILE_ATTRIBUTES) {
        source_attrs = FILE_ATTRIBUTE_NORMAL;
    }
    source_attrs &= ~(FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM |
                      FILE_ATTRIBUTE_TEMPORARY | FILE_ATTRIBUTE_REPARSE_POINT);
    SetFileAttributesW(ExtendedPath(target).c_str(), source_attrs);
    result.ok = true;
    result.bytes = bytes;
    return result;
}

FileProcessResult ProcessFileInPlace(const fs::path& source,
                                     const FileProcessOptions& options,
                                     const ProgressCallback& progress,
                                     const CancelCallback& cancelled) {
    FileProcessResult result;
    result.output = source;
    if (!FileExists(source)) {
        result.message = L"源文件不存在";
        return result;
    }
    const DWORD original_attrs = GetFileAttributesW(ExtendedPath(source).c_str());
    if (original_attrs == INVALID_FILE_ATTRIBUTES) {
        result.message = L"无法读取源文件属性";
        return result;
    }
    if (original_attrs & FILE_ATTRIBUTE_READONLY) {
        SetFileAttributesW(ExtendedPath(source).c_str(), original_attrs & ~FILE_ATTRIBUTE_READONLY);
    }

    // 原地替换的中转文件必须“用户看不见”，否则打开“显示隐藏文件”的用户会在
    // 桌面/源目录里看到多出一个 .fu-xxxx.tmp（只设 HIDDEN 挡不住这种设置）。
    // 因此优先放到与源文件同卷、但不属于用户浏览目录的隐藏中转目录：
    //   <卷根>\.fileupdate-staging  或  %LOCALAPPDATA%\FileUpdate\staging
    // 同卷保证 MoveFileEx 仍是原子改名；两个位置都不可用时才退回源目录。
    const fs::path staging = InplaceStagingDirectory(source);
    const fs::path temp_path = staging.empty()
        ? fs::path(TemporarySibling(source))
        : staging / (L".fu-" + UniqueSuffix() + L".tmp");
    const std::wstring temp = temp_path.wstring();
    DeleteFileNative(temp);
    std::wstring error;
    uint64_t bytes = 0;
    if (!CopyAny(source, temp, options, progress, cancelled, bytes, error)) {
        DeleteFileNative(temp);
        SetFileAttributesW(ExtendedPath(source).c_str(), original_attrs);
        result.message = error;
        return result;
    }

    if (options.content_check) {
        std::wstring content_error;
        if (!ValidatePlaintextFile(temp, &content_error, &source, &result.invalid_source,
                                   &result.validation_head)) {
            DeleteFileNative(temp);
            SetFileAttributesW(ExtendedPath(source).c_str(), original_attrs);
            result.message = content_error;
            result.retryable = false;
            return result;
        }
    }
    if (options.preserve_timestamps) {
        const int64_t mtime = FileMtimeMs(source);
        if (mtime > 0) {
            SetFileTimesMs(temp, mtime, mtime);
        }
    }

    if (options.backup_before_replace) {
        // 备份也是“用户不该看到”的中间产物：直接以 HIDDEN+SYSTEM 创建，
        // 否则打开“显示隐藏文件”的用户会在桌面/源目录里多出一个
        // xxx.fu-backup（关闭“隐藏受保护的系统文件”才可见）。
        const fs::path backup = source.parent_path() / (source.filename().wstring() + L".fu-backup");
        if (!FileExists(backup)) {
            std::wstring backup_error;
            if (!CopyFileTransparent(source, backup, &backup_error,
                                     FILE_ATTRIBUTE_HIDDEN | FILE_ATTRIBUTE_SYSTEM)) {
                Logger::Instance().Warn("[file] 备份源文件失败（继续替换）：" +
                                            Utf8(source.wstring()) + "，" + Utf8(backup_error));
            }
        } else {
            // 旧版本留下的可见备份，顺手收回隐藏属性。
            MakeHiddenSystem(backup, true, true);
        }
    }

    if (!staging.empty()) {
        // 文件从中转目录改名过来会带着中转目录的 ACL；把源文件原有的
        // 所有者/组/DACL 先复制到临时文件，保证原地替换后权限不变。
        if (!CopyFileSecurity(source, temp)) {
            Logger::Instance().Warn("[file] 保留源文件权限失败（继续替换）：" +
                                        Utf8(source.wstring()));
        }
    }

    SetFileAttributesW(ExtendedPath(source).c_str(), FILE_ATTRIBUTE_NORMAL);
    if (!MoveReplace(temp, source)) {
        DeleteFileNative(temp);
        SetFileAttributesW(ExtendedPath(source).c_str(), original_attrs);
        result.message = L"无法替换源文件：" + source.wstring();
        return result;
    }
    if (options.preserve_timestamps) {
        const int64_t mtime = FileMtimeMs(source);
        if (mtime > 0) {
            SetFileTimesMs(source, mtime, mtime);
        }
    }
    SetFileAttributesW(ExtendedPath(source).c_str(), original_attrs);
    result.ok = true;
    result.bytes = bytes;
    result.replaced = true;
    return result;
}

std::wstring Sha256File(const fs::path& path, std::wstring* error) {
    BCRYPT_ALG_HANDLE algorithm = nullptr;
    BCRYPT_HASH_HANDLE hash = nullptr;
    DWORD object_size = 0;
    DWORD result_size = 0;
    DWORD hash_size = 0;
    std::vector<unsigned char> object;
    std::vector<unsigned char> digest;
    HANDLE file = INVALID_HANDLE_VALUE;

    auto cleanup = [&]() {
        if (hash) BCryptDestroyHash(hash);
        if (algorithm) BCryptCloseAlgorithmProvider(algorithm, 0);
        if (file != INVALID_HANDLE_VALUE) CloseHandle(file);
    };

    if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&algorithm, BCRYPT_SHA256_ALGORITHM, nullptr, 0)) ||
        !BCRYPT_SUCCESS(BCryptGetProperty(algorithm, BCRYPT_OBJECT_LENGTH,
                                          reinterpret_cast<PUCHAR>(&object_size),
                                          sizeof(object_size), &result_size, 0)) ||
        !BCRYPT_SUCCESS(BCryptGetProperty(algorithm, BCRYPT_HASH_LENGTH,
                                          reinterpret_cast<PUCHAR>(&hash_size),
                                          sizeof(hash_size), &result_size, 0))) {
        cleanup();
        if (error) *error = L"SHA-256 初始化失败";
        return {};
    }
    object.resize(object_size);
    digest.resize(hash_size);
    if (!BCRYPT_SUCCESS(BCryptCreateHash(algorithm, &hash, object.data(), object_size, nullptr, 0, 0))) {
        cleanup();
        if (error) *error = L"SHA-256 初始化失败";
        return {};
    }
    file = CreateFileW(ExtendedPath(path).c_str(), GENERIC_READ,
                       FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                       nullptr, OPEN_EXISTING, FILE_FLAG_SEQUENTIAL_SCAN, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        cleanup();
        if (error) *error = L"无法读取文件以计算哈希";
        return {};
    }
    std::vector<unsigned char> buffer(1u << 20);
    DWORD read = 0;
    while (ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size()), &read, nullptr) && read > 0) {
        if (!BCRYPT_SUCCESS(BCryptHashData(hash, buffer.data(), read, 0))) {
            cleanup();
            if (error) *error = L"SHA-256 计算失败";
            return {};
        }
    }
    if (!BCRYPT_SUCCESS(BCryptFinishHash(hash, digest.data(), hash_size, 0))) {
        cleanup();
        if (error) *error = L"SHA-256 计算失败";
        return {};
    }
    cleanup();
    std::wstring hex;
    static const wchar_t* digits = L"0123456789abcdef";
    for (unsigned char byte : digest) {
        hex.push_back(digits[byte >> 4]);
        hex.push_back(digits[byte & 0x0F]);
    }
    return hex;
}

} // namespace fu
