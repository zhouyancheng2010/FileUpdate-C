#pragma once

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif

#include <windows.h>
#include <shlobj.h>
#include <string>
#include <string_view>
#include <vector>
#include <filesystem>
#include <cstdint>
#include <functional>

namespace fu {

namespace fs = std::filesystem;

std::string Utf8(const std::wstring& value);
std::string Utf8(const fs::path& value);
std::wstring Wide(std::string_view value);
fs::path PathFromUtf8(std::string_view value);

std::wstring Trim(const std::wstring& value);
std::wstring ToLower(std::wstring value);
std::wstring ToUpper(std::wstring value);
bool IEquals(std::wstring_view a, std::wstring_view b);
bool StartsWithI(std::wstring_view value, std::wstring_view prefix);
bool EndsWithI(std::wstring_view value, std::wstring_view suffix);
bool ContainsI(std::wstring_view value, std::wstring_view needle);

std::wstring NormalizeAbsolute(const fs::path& path);
std::wstring ExtendedPath(const fs::path& path);
std::wstring PathKey(const fs::path& path);
std::wstring StripExtendedPrefix(const std::wstring& path);
bool IsUncPath(const std::wstring& path);
bool IsDevicePath(const std::wstring& path);
std::wstring Join(const std::wstring& base, const std::wstring& child);
bool IsSubPath(const fs::path& child, const fs::path& parent);
bool SamePath(const fs::path& a, const fs::path& b);
std::wstring FileNameOf(const fs::path& path);
std::wstring StemOf(const fs::path& path);
std::wstring ExtensionOf(const fs::path& path);
std::wstring VolumeRootOf(const fs::path& path);

uint64_t Fnv1a64(std::string_view data);
uint64_t ResumeHash(const fs::path& path, uint64_t size, int64_t mtime_ms);
uint64_t StableHash(const std::wstring& text);

int64_t NowMillis();
int64_t SteadyMillis();
std::string NowIso();
std::string FormatDuration(int64_t ms);
std::string FormatBytes(uint64_t bytes);
std::string FormatRate(uint64_t bytes, int64_t elapsed_ms);

bool FileExists(const fs::path& path);
bool DirectoryExists(const fs::path& path);
bool PathExists(const fs::path& path);
bool IsDirectory(const fs::path& path);
bool IsRegularFile(const fs::path& path);
bool IsReparsePoint(const fs::path& path);
// 路径上任意已存在的组件为 reparse point（junction/符号链接）时返回 true，
// 并通过 component 返回命中的前缀。用于拒绝“检查时是普通目录、执行时被换成
// junction”的路径（P1-2 缓解）。
bool HasReparsePointComponent(const std::wstring& absolute_path, std::wstring* component = nullptr);

// 规范化用户/服务提供的路径，供安全策略判断使用：
//   - 拒绝 \\.\、\\?\GLOBALROOT、\\?\Volume{...} 等设备路径；
//   - 剥离 \\?\ / \\?\UNC\ 前缀；allow_unc=false 时拒绝 UNC；
//   - 通过打开句柄 + GetFinalPathNameByHandleW 解析已存在部分的最终路径
//     （junction / 符号链接 / 8.3 短名 / 大小写），缺失尾部原样追加。
// 返回的 final_path 是普通 DOS 绝对路径（不带 \\?\ 前缀）。
bool CanonicalizePathForPolicy(const std::wstring& raw_path,
                               bool allow_missing_leaf,
                               bool allow_unc,
                               std::wstring* final_path,
                               std::wstring* error);
std::wstring FinalPathOfHandle(HANDLE handle);

// 当前进程是否以 LocalSystem 运行（Windows 服务）。
bool IsProcessSystem();

// 判断路径是否位于某盘符 \Users\<x> 下，且 <x> 不是 Public/Default/All Users。
// 用于 SYSTEM/服务上下文拒绝跨用户 Profile 访问。
bool IsOtherUserProfilePath(const std::wstring& path_key);

// 目录/文件 ACL 是否只允许 SYSTEM / Administrators / TrustedInstaller /
// LocalService / NetworkService 写入。用于确认服务配置与归档工具目录没有被
// 交互用户写入（P0-2 / P1-3）。
bool IsAclPrivilegedOnly(const fs::path& path, bool directory, std::wstring* reason = nullptr);

// 把服务数据目录/配置文件/工具目录收紧为 SYSTEM + Administrators 专属。
// 仅在以 LocalSystem 运行时调用；失败时返回 false（调用方应进入安全模式）。
bool HardenServiceDataAcl(const std::wstring& data_dir, std::wstring* error = nullptr);
bool HardenPrivilegedAcl(const fs::path& path, bool directory, std::wstring* error = nullptr);
bool EnsureDirectory(const fs::path& path, std::wstring* error = nullptr);
bool EnsureParentDirectory(const fs::path& path, std::wstring* error = nullptr);
uint64_t FileSizeOf(const fs::path& path);
int64_t FileMtimeMs(const fs::path& path);
bool GetFileStat(const fs::path& path, uint64_t& size, int64_t& mtime_ms, DWORD* attributes = nullptr);
bool SetFileTimesMs(const fs::path& path, int64_t mtime_ms, int64_t atime_ms = 0);
bool CopyFileTimes(const fs::path& source, const fs::path& target);
bool DeleteFileNative(const fs::path& path);
bool RemoveTree(const fs::path& path);
bool MoveReplace(const fs::path& from, const fs::path& to, bool write_through = false);
bool CopyFileTransparent(const fs::path& source, const fs::path& target, std::wstring* error = nullptr,
                         DWORD extra_attributes = 0);
bool MakeHiddenSystem(const fs::path& path, bool hidden, bool system);

// 两个路径是否位于同一个卷（按卷 GUID 判断，能正确处理挂载点/junction）。
// 只有同卷时 MoveFileEx 才是“改名”而不是“复制+删除”，原地替换的原子性依赖它。
bool SameVolume(const fs::path& a, const fs::path& b);
// 把 from 的所有者/组/DACL 复制到 to（尽力而为，失败只影响权限保真度）。
bool CopyFileSecurity(const fs::path& from, const fs::path& to);
// 让从“隐藏中转目录”改名过来的文件重新继承目标目录的权限。
// 仅当目标目录存在可继承 ACE 时生效（用空 DACL + UNPROTECTED 触发系统继承，
// 效果与在该目录里新建文件一致）；否则返回 false，调用方保留原 ACL。
bool ApplyDirectoryInheritance(const fs::path& file, const fs::path& directory);
// 原地替换用的“同卷、用户看不到”的中转目录（HIDDEN+SYSTEM）：
//   1) <目标卷根>\.fileupdate-staging
//   2) %LOCALAPPDATA%\FileUpdate\staging（仅当与目标同卷）
// 返回空表示两个位置都不可用，调用方只能退回“目标同目录临时文件”。
fs::path InplaceStagingDirectory(const fs::path& target);
uint64_t DiskFreeBytes(const fs::path& path);
std::wstring GetTempDirectory();
std::wstring GetModuleDirectory();
std::wstring GetKnownFolder(REFKNOWNFOLDERID id);
std::wstring SanitizeFileName(const std::wstring& value);
std::wstring UniqueSuffix();

std::wstring QuoteArg(const std::wstring& arg);
std::wstring BuildCommandLine(const std::wstring& exe, const std::vector<std::wstring>& args);
int RunProcess(const std::wstring& exe,
               const std::vector<std::wstring>& args,
               const std::wstring& working_dir,
               const std::function<bool()>& should_cancel,
               std::wstring* output_tail,
               std::wstring* error);

std::wstring ReadTextFileTail(const fs::path& path, size_t max_bytes);

struct FileStat {
    uint64_t size = 0;
    int64_t mtime_ms = 0;
    DWORD attributes = 0;
    bool valid = false;
};

} // namespace fu
