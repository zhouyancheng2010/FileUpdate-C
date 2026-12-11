// ============================================================================
// archive：压缩包解压 -> 逐文件处理 -> 重新打包
//
// 不直接修改源压缩包：
//   源包 -> 隐藏 staging/workspace -> 逐文件处理
//   -> 7z a -mx0 / Rar a -m0 -> 临时包 -> 原子替换目标
//
// 这样即使中途失败，源压缩包也不会损坏。
// 包内文件同样执行明文校验；校验失败不会重新打包出“看似成功”的坏包。
// ============================================================================
#include "archive.h"
#include "file_processor.h"
#include "logger.h"
#include "util.h"
#include "trusted_reader.h"

#include <algorithm>
#include <vector>

namespace fu {

namespace {

fs::path StagingRootFor(const fs::path& target) {
    // 中转目录放在“输出盘根目录”，而不是输出业务子目录或 C 盘 Temp：
    //   - 不在桌面/源目录/输出目录里，普通文件对话框看不到
    //   - 与最终压缩包同卷，MoveFileEx 改名不复制数据
    //   - 避免 F: 源 -> C: 解压 -> I: 输出 的跨三盘 I/O
    fs::path root = target.root_path();
    if (root.empty()) {
        root = fs::temp_directory_path();
    }
    root /= L".fileupdate-staging";
    std::wstring error;
    if (!EnsureDirectory(root, &error)) {
        return fs::temp_directory_path() / L".fileupdate-staging";
    }
    MakeHiddenSystem(root, true, true);
    return root;
}

struct StagingGuard {
    fs::path path;
    ~StagingGuard() {
        if (path.empty()) {
            return;
        }
        const fs::path parent = path.parent_path();
        RemoveTree(path);
        if (parent.filename() == L".fileupdate-staging" && DirectoryExists(parent)) {
            // 只删除空的、由本程序创建的隐藏中转目录。
            const std::wstring pattern = ExtendedPath(parent) + L"\\*";
            WIN32_FIND_DATAW data{};
            HANDLE find = FindFirstFileW(pattern.c_str(), &data);
            bool empty = true;
            if (find != INVALID_HANDLE_VALUE) {
                do {
                    if (wcscmp(data.cFileName, L".") != 0 && wcscmp(data.cFileName, L"..") != 0) {
                        empty = false;
                        break;
                    }
                } while (FindNextFileW(find, &data));
                FindClose(find);
            }
            if (empty) {
                RemoveDirectoryW(ExtendedPath(parent).c_str());
            }
        }
    }
};

std::wstring ToolName(const std::wstring& path) {
    return ToLower(fs::path(path).filename().wstring());
}

bool RunTool(const std::wstring& exe,
             const std::vector<std::wstring>& args,
             const std::wstring& cwd,
             const std::wstring& action,
             const ArchiveCancel& cancelled,
             const std::string& job_id,
             int& exit_code,
             std::wstring& error) {
    Logger::Instance().Debug("[archive] " + Utf8(action) + "：" + Utf8(BuildCommandLine(exe, args)), job_id);
    std::wstring output;
    exit_code = RunProcess(exe, args, cwd, [&]() { return cancelled && cancelled(); }, &output, &error);
    if (exit_code < 0) {
        return false;
    }
    if (exit_code == 0 || exit_code == 1) {
        if (exit_code == 1 && !output.empty()) {
            Logger::Instance().Warn("[archive] " + Utf8(action) + " 有警告：" + Utf8(output), job_id);
        }
        return true;
    }
    if (error.empty()) {
        error = L"退出码 " + std::to_wstring(exit_code);
        if (!output.empty()) {
            error += L"：" + output;
        }
    }
    return false;
}

bool HasEntries(const fs::path& dir) {
    std::error_code ec;
    fs::directory_iterator iterator(dir, fs::directory_options::skip_permission_denied, ec);
    return !ec && iterator != fs::directory_iterator();
}

bool MoveDirectory(const fs::path& from, const fs::path& to) {
    if (MoveFileExW(ExtendedPath(from).c_str(), ExtendedPath(to).c_str(),
                    MOVEFILE_REPLACE_EXISTING)) {
        return true;
    }
    std::error_code ec;
    fs::rename(from, to, ec);
    return !ec;
}

bool MoveChildrenUp(const fs::path& wrapper, const fs::path& parent) {
    std::error_code ec;
    std::vector<fs::path> children;
    for (const auto& entry : fs::directory_iterator(wrapper, fs::directory_options::skip_permission_denied, ec)) {
        children.push_back(entry.path());
    }
    if (ec) {
        return false;
    }
    for (const auto& child : children) {
        const fs::path destination = parent / child.filename();
        if (PathExists(destination)) {
            if (DirectoryExists(destination) && !IsReparsePoint(destination)) {
                RemoveTree(destination);
            } else {
                DeleteFileNative(destination);
            }
        }
        if (DirectoryExists(child)) {
            if (!MoveDirectory(child, destination)) {
                return false;
            }
        } else if (!MoveReplace(child, destination)) {
            return false;
        }
    }
    RemoveTree(wrapper);
    return true;
}

void CollapseSingleWrapper(const fs::path& workspace) {
    for (int depth = 0; depth < 4; ++depth) {
        std::error_code ec;
        std::vector<fs::path> entries;
        for (const auto& entry : fs::directory_iterator(workspace, fs::directory_options::skip_permission_denied, ec)) {
            entries.push_back(entry.path());
        }
        if (ec || entries.size() != 1) {
            return;
        }
        if (!DirectoryExists(entries.front()) || IsReparsePoint(entries.front())) {
            return;
        }
        if (!MoveChildrenUp(entries.front(), workspace)) {
            return;
        }
        if (HasEntries(workspace)) {
            continue;
        }
        return;
    }
}

bool ExtractArchive(const fs::path& source,
                    const fs::path& workspace,
                    const ArchiveOptions& options,
                    const std::string& job_id,
                    const ArchiveCancel& cancelled,
                    std::wstring& error) {
    if (options.tool_7z.empty()) {
        error = L"未找到 7z.exe，无法处理压缩包";
        return false;
    }
    const std::wstring tool = options.tool_7z;
    const std::wstring work = workspace.wstring();

    // 优先通过受信任读取器（java.exe + TrustedReader.class）把源压缩包原样
    // 读到中转副本，规避透明加解密网关只信任 java.exe 导致 7z.exe 读到密文。
    fs::path effective_source = source;
    fs::path staged;
    if (!options.trusted_reader_java.empty() && !options.trusted_reader_class_dir.empty()) {
        staged = workspace.parent_path() / (L"trusted-" + UniqueSuffix() + source.extension().wstring());
        std::wstring trusted_error;
        if (TrustedReaderCopy(options.trusted_reader_java, options.trusted_reader_class_dir,
                              source, staged, cancelled, trusted_error)) {
            effective_source = staged;
        } else {
            Logger::Instance().Debug("[archive] 受信任读取器不可用，使用原生读取：" + Utf8(source.wstring()) +
                                         "，" + Utf8(trusted_error), job_id);
            DeleteFileNative(staged);
            staged.clear();
        }
    }

    const std::wstring archive = effective_source.wstring();
    std::vector<std::wstring> args = {
        L"x", L"-y", L"-bd", L"-bso0", L"-bsp0", L"-o" + work, archive
    };
    int code = 0;
    Logger::Instance().Info("[archive] 解压：" + Utf8(source.filename().wstring()), job_id);
    if (RunTool(tool, args, L"", L"解压", cancelled, job_id, code, error)) {
        if (!staged.empty()) {
            DeleteFileNative(staged);
        }
        return true;
    }
    if (cancelled && cancelled()) {
        if (!staged.empty()) {
            DeleteFileNative(staged);
        }
        return false;
    }

    Logger::Instance().Warn("[archive] 直接解压失败，尝试读取重写后解压：" + Utf8(source.wstring()), job_id);
    const fs::path rewritten = workspace.parent_path() / (L"rewrite-" + UniqueSuffix() + source.extension().wstring());
    std::wstring copy_error;
    if (!CopyFileTransparent(effective_source, rewritten, &copy_error)) {
        error = L"读取压缩包失败：" + copy_error;
        if (!staged.empty()) {
            DeleteFileNative(staged);
        }
        return false;
    }
    args.back() = rewritten.wstring();
    const bool ok = RunTool(tool, args, L"", L"重写后解压", cancelled, job_id, code, error);
    DeleteFileNative(rewritten);
    if (!staged.empty()) {
        DeleteFileNative(staged);
    }
    return ok;
}

bool RepackArchive(const fs::path& workspace,
                   const fs::path& target,
                   const ArchiveOptions& options,
                   const std::string& job_id,
                   const ArchiveCancel& cancelled,
                   std::wstring& error) {
    const std::wstring ext = ExtensionOf(target);
    // 重打包临时文件也放在中转目录，避免在输出目录出现 .fu-pack-*。
    const fs::path temp = workspace.parent_path() / (L".fu-pack-" + UniqueSuffix() + ext);
    DeleteFileNative(temp);
    int code = 0;
    if (ext == L".rar") {
        if (options.tool_rar.empty()) {
            error = L"重新打包 RAR 需要安装 WinRAR（Rar.exe）";
            return false;
        }
        const std::wstring tool = options.tool_rar;
        std::vector<std::wstring> args = {L"a", L"-m0", L"-r", L"-y", L"-ep1"};
        if (ToolName(tool) == L"winrar.exe") {
            args.push_back(L"-ibck");
        }
        args.push_back(temp.wstring());
        args.push_back(L"*");
        Logger::Instance().Info("[archive] 重新打包（RAR 不压缩）：" + Utf8(target.filename().wstring()), job_id);
        if (!RunTool(tool, args, workspace.wstring(), L"重新打包 RAR", cancelled, job_id, code, error)) {
            DeleteFileNative(temp);
            return false;
        }
    } else if (ext == L".zip" || ext == L".7z") {
        if (options.tool_7z.empty()) {
            error = L"未找到 7z.exe，无法重新打包";
            return false;
        }
        const std::wstring type = ext == L".zip" ? L"zip" : L"7z";
        // ZIP 条目名默认按本机 ANSI/OEM（中文 Windows 为 GBK）写入且不置
        // UTF-8 标志位，非中文系统解压会乱码。ZIP 格式支持 UTF-8 + bit 11，
        // 用 -mcu=on 强制 UTF-8；7z 格式本身以 UTF-16 存名，无需该开关。
        const bool force_utf8 = ext == L".zip";
        const auto build_args = [&](bool unicode_names) {
            std::vector<std::wstring> args = {
                L"a", L"-t" + type, L"-mx0", L"-y", L"-bso0", L"-bsp0"
            };
            if (unicode_names) {
                args.push_back(L"-mcu=on");
            }
            args.push_back(temp.wstring());
            args.push_back(L".");
            return args;
        };
        Logger::Instance().Info(std::string("[archive] 重新打包（") + Utf8(ToUpper(type)) +
                                    " 仅存储）：" + Utf8(target.filename().wstring()),
                                job_id);
        bool repacked = RunTool(options.tool_7z, build_args(force_utf8), workspace.wstring(),
                                L"重新打包", cancelled, job_id, code, error);
        if (!repacked && force_utf8 && !(cancelled && cancelled())) {
            // 兼容旧版 7-Zip：不认识 -mcu=on 时会直接失败，退化为原参数打包，
            // 保证“能出包”优先；此时名称编码可能仍是 GBK（记录警告）。
            DeleteFileNative(temp);
            Logger::Instance().Warn("[archive] 7-Zip 不支持 -mcu=on，回退为默认名称编码：" +
                                        Utf8(error),
                                    job_id);
            std::wstring fallback_error;
            repacked = RunTool(options.tool_7z, build_args(false), workspace.wstring(),
                               L"重新打包", cancelled, job_id, code, fallback_error);
            if (repacked) {
                error.clear();
            } else {
                error = fallback_error;
            }
        }
        if (!repacked) {
            DeleteFileNative(temp);
            return false;
        }
    } else {
        error = L"不支持的压缩包格式：" + ext;
        return false;
    }
    if (!FileExists(temp)) {
        error = L"重新打包后未生成文件";
        return false;
    }
    if (FileSizeOf(temp) == 0) {
        DeleteFileNative(temp);
        error = L"重新打包结果为空";
        return false;
    }
    if (FileExists(target)) {
        SetFileAttributesW(ExtendedPath(target).c_str(), FILE_ATTRIBUTE_NORMAL);
    }
    if (!MoveReplace(temp, target, true)) {
        DeleteFileNative(temp);
        error = L"无法写入目标压缩包：" + target.wstring();
        return false;
    }
    return true;
}

bool ProcessWorkspace(const fs::path& workspace,
                      const ArchiveOptions& options,
                      const std::string& job_id,
                      const ArchiveCancel& cancelled,
                      std::wstring& error) {
    std::vector<fs::path> directories;
    directories.push_back(workspace);
    FileProcessOptions file_options;
    // 包内文件由 7z 解压后同样处于绿盾环境中，必须继续走受信任 Java 字节流读取，
    // 否则 C++ 直接 ReadFile 会读到密文，导致整个压缩包被误判为损坏。
    file_options.trusted_reader_java = options.trusted_reader_java;
    file_options.trusted_reader_class_dir = options.trusted_reader_class_dir;
    while (!directories.empty()) {
        if (cancelled && cancelled()) {
            error = L"任务已取消";
            return false;
        }
        const fs::path current = directories.back();
        directories.pop_back();
        std::error_code ec;
        for (const auto& entry : fs::directory_iterator(current, fs::directory_options::skip_permission_denied, ec)) {
            const fs::path path = entry.path();
            const std::wstring name = path.filename().wstring();
            if (name == L".fileupdate-staging" || StartsWithI(name, L".fu-") ||
                EndsWithI(name, L".fu-tmp")) {
                continue;
            }
            if (IsReparsePoint(path)) {
                continue;
            }
            if (DirectoryExists(path)) {
                directories.push_back(path);
                continue;
            }
            if (!FileExists(path)) {
                continue;
            }
            if (IsArchiveFile(path) && options.nested && options.depth < 3) {
                Logger::Instance().Info("[archive] 处理嵌套压缩包：" + Utf8(path.filename().wstring()), job_id);
                ArchiveOptions nested = options;
                nested.depth = options.depth + 1;
                nested.inplace = true;
                nested.keep_folder = false;
                ArchiveResult nested_result = ProcessArchive(path, path, nested, nullptr, cancelled);
                if (!nested_result.ok) {
                    error = L"嵌套压缩包处理失败：" + path.filename().wstring() + L"：" + nested_result.message;
                    return false;
                }
                continue;
            }
            const FileProcessResult result = ProcessFileInPlace(path, file_options, nullptr, cancelled);
            if (!result.ok) {
                error = L"包内文件处理失败：" + path.wstring() + L"：" + result.message;
                return false;
            }
        }
        if (ec) {
            // 单个目录读失败不应破坏整个包；继续其它目录。
            Logger::Instance().Warn("[archive] 读取目录失败：" + Utf8(current.wstring()) + "，" + Utf8(ec.message()), job_id);
        }
    }
    return true;
}

bool IsSkippableArchiveName(const std::wstring& name) {
    return StartsWithI(name, L".fu-") || EndsWithI(name, L".fu-tmp") ||
           IEquals(name, L".fileupdate-staging");
}

} // namespace

bool IsArchiveFile(const fs::path& path) {
    const std::wstring ext = ExtensionOf(path);
    return ext == L".zip" || ext == L".rar" || ext == L".7z";
}

bool ArchiveHeaderLooksValid(const fs::path& path) {
    const std::wstring ext = ExtensionOf(path);
    if (ext != L".zip" && ext != L".rar" && ext != L".7z") {
        return false;
    }
    HANDLE handle = CreateFileW(ExtendedPath(path).c_str(), GENERIC_READ,
                                FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE,
                                nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (handle == INVALID_HANDLE_VALUE) {
        return false;
    }
    unsigned char head[8] = {};
    DWORD read = 0;
    const bool read_ok = ReadFile(handle, head, sizeof(head), &read, nullptr) != 0;
    CloseHandle(handle);
    if (!read_ok) {
        return false;
    }
    if (ext == L".zip") {
        // 本地文件头 PK\x03\x04 / 空归档 PK\x05\x06 / 分卷 PK\x07\x08
        return read >= 4 && head[0] == 'P' && head[1] == 'K' &&
               ((head[2] == 0x03 && head[3] == 0x04) ||
                (head[2] == 0x05 && head[3] == 0x06) ||
                (head[2] == 0x07 && head[3] == 0x08));
    }
    if (ext == L".rar") {
        return read >= 7 && head[0] == 'R' && head[1] == 'a' && head[2] == 'r' &&
               head[3] == '!' && head[4] == 0x1A && head[5] == 0x07;
    }
    // 7z: 37 7A BC AF 27 1C
    return read >= 6 && head[0] == 0x37 && head[1] == 0x7A && head[2] == 0xBC &&
           head[3] == 0xAF && head[4] == 0x27 && head[5] == 0x1C;
}

fs::path ResolveArchiveTarget(const fs::path& source,
                              const fs::path& desired,
                              const ArchiveOptions& options,
                              bool* fallback) {
    if (fallback) *fallback = false;
    if (ExtensionOf(source) == L".rar" && !options.inplace && options.tool_rar.empty() &&
        options.rar_fallback_zip) {
        if (fallback) *fallback = true;
        fs::path result = desired;
        result.replace_extension(L".zip");
        return result;
    }
    return desired;
}

ArchiveResult ProcessArchive(const fs::path& source,
                             const fs::path& target_input,
                             const ArchiveOptions& options,
                             const ArchiveProgress& progress,
                             const ArchiveCancel& cancelled) {
    ArchiveResult result;
    if (!FileExists(source)) {
        result.message = L"压缩包不存在";
        return result;
    }
    if (!IsArchiveFile(source)) {
        result.message = L"不支持的压缩包格式";
        return result;
    }
    if (cancelled && cancelled()) {
        result.message = L"任务已取消";
        return result;
    }
    // 损坏源文件优先按“文件头无效”识别：不调用 7z/Rar，避免把文本冒充的
    // 压缩包当作普通处理失败；上层据此按跳过 + 警告统计。
    if (!ArchiveHeaderLooksValid(source)) {
        result.invalid_source = true;
        result.retryable = false;
        result.message = L"压缩包文件头损坏或不是有效的归档文件：" + source.filename().wstring();
        Logger::Instance().Warn("[archive] 源压缩包文件头无效：" + Utf8(source.wstring()),
                                options.job_id);
        return result;
    }

    bool fallback = false;
    const fs::path target = ResolveArchiveTarget(source, target_input, options, &fallback);
    result.format_fallback = fallback;
    result.output = target;
    if (fallback) {
        Logger::Instance().Warn("[archive] 未安装 WinRAR，RAR 将输出为 ZIP：" +
                                    Utf8(source.filename().wstring()),
                                options.job_id);
    }
    if (options.tool_7z.empty()) {
        result.message = L"未找到 7z.exe，无法处理压缩包";
        return result;
    }
    if (!EnsureParentDirectory(target, &result.message)) {
        return result;
    }

    const uint64_t source_size = FileSizeOf(source);
    const uint64_t free_bytes = DiskFreeBytes(target.parent_path());
    const uint64_t min_free = static_cast<uint64_t>(std::max(0, options.min_free_space_mb)) * 1024ULL * 1024ULL;
    if (free_bytes > 0 && free_bytes < source_size + min_free) {
        result.message = L"输出磁盘可用空间不足（需要至少 " +
                         Wide(FormatBytes(source_size + min_free)) + L"，当前 " +
                         Wide(FormatBytes(free_bytes)) + L"）";
        return result;
    }

    // 中转目录放到系统临时目录，而不是源/输出目录。
    // Windows 的 Hidden/System 属性只能让资源管理器默认不显示，Creo 等
    // 文件对话框仍可能列出；放到 Temp 后普通用户目录里不会出现该文件夹。
    const fs::path staging = StagingRootFor(target) / (L"arch-" + UniqueSuffix());
    StagingGuard guard{staging};
    std::wstring error;
    if (!EnsureDirectory(staging, &error)) {
        result.message = L"无法创建压缩包中转目录：" + error;
        return result;
    }
    MakeHiddenSystem(staging, true, true);
    MakeHiddenSystem(staging.parent_path(), true, true);

    const fs::path workspace = staging / L"workspace";
    if (!EnsureDirectory(workspace, &error)) {
        result.message = L"无法创建压缩包工作目录：" + error;
        return result;
    }

    Logger::Instance().Info("[archive] 开始处理：" + Utf8(source.wstring()) + "，目标：" +
                                Utf8(target.wstring()),
                            options.job_id);
    if (!ExtractArchive(source, workspace, options, options.job_id, cancelled, error)) {
        result.message = L"解压失败：" + error;
        return result;
    }
    if (!HasEntries(workspace)) {
        Logger::Instance().Warn("[archive] 压缩包为空或解压结果为空：" + Utf8(source.filename().wstring()),
                                options.job_id);
    }
    CollapseSingleWrapper(workspace);

    const uint64_t after_extract_free = DiskFreeBytes(target.parent_path());
    if (after_extract_free > 0 && after_extract_free < min_free) {
        result.message = L"解压后输出盘可用空间低于安全阈值（" + Wide(FormatBytes(after_extract_free)) + L"）";
        return result;
    }

    if (!ProcessWorkspace(workspace, options, options.job_id, cancelled, error)) {
        result.message = error;
        result.retryable = error.find(L"文件头") == std::wstring::npos &&
                           error.find(L"明文") == std::wstring::npos &&
                           error.find(L"全零") == std::wstring::npos;
        return result;
    }
    if (cancelled && cancelled()) {
        result.message = L"任务已取消";
        return result;
    }

    if (options.keep_folder) {
        const fs::path folder = target.parent_path() / target.stem();
        if (PathExists(folder)) {
            RemoveTree(folder);
        }
        if (!MoveDirectory(workspace, folder)) {
            result.message = L"无法输出解压文件夹：" + folder.wstring();
            return result;
        }
        result.output = folder;
        result.ok = true;
        result.bytes = source_size;
        if (options.preserve_timestamps) {
            const int64_t mtime = FileMtimeMs(source);
            if (mtime > 0) {
                SetFileTimesMs(folder, mtime, mtime);
            }
        }
        Logger::Instance().Info("[archive] 已输出文件夹：" + Utf8(folder.wstring()), options.job_id);
        return result;
    }

    if (!RepackArchive(workspace, target, options, options.job_id, cancelled, error)) {
        result.message = L"重新打包失败：" + error;
        return result;
    }
    if (options.preserve_timestamps) {
        const int64_t mtime = FileMtimeMs(source);
        if (mtime > 0) {
            SetFileTimesMs(target, mtime, mtime);
        }
    }
    result.ok = true;
    result.bytes = source_size;
    Logger::Instance().Info("[archive] 完成：" + Utf8(target.wstring()), options.job_id);
    return result;
}

} // namespace fu
