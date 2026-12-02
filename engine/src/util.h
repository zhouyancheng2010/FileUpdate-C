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
bool CopyFileTransparent(const fs::path& source, const fs::path& target, std::wstring* error = nullptr);
bool MakeHiddenSystem(const fs::path& path, bool hidden, bool system);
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
