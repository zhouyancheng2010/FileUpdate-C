#pragma once

#include <filesystem>
#include <functional>
#include <string>

namespace fu {

namespace fs = std::filesystem;

struct ArchiveOptions {
    std::wstring tool_7z;
    std::wstring tool_rar;
    std::wstring temp_root;
    bool nested = true;
    bool keep_folder = false;
    bool preserve_timestamps = true;
    bool inplace = false;
    bool rar_fallback_zip = true;
    int min_free_space_mb = 512;
    int depth = 0;
    std::string job_id;
    // 受信任读取器：非空时优先用它把源压缩包原样读到中转副本，再交给 7z/Rar
    // 解压，规避透明加解密网关只信任 java.exe 导致外部工具读到密文的问题。
    std::wstring trusted_reader_java;
    std::wstring trusted_reader_class_dir;
};

struct ArchiveResult {
    bool ok = false;
    bool skipped = false;
    // 源文件头不是有效的 ZIP/RAR/7Z：属于“损坏源文件”，调用方应按
    // 跳过 + 警告处理，而不是计为失败（与损坏 xlsx 语义一致）。
    bool invalid_source = false;
    bool format_fallback = false;
    bool retryable = true;
    uint64_t bytes = 0;
    fs::path output;
    std::wstring message;
};

using ArchiveProgress = std::function<void(uint64_t bytes)>;
using ArchiveCancel = std::function<bool()>;

bool IsArchiveFile(const fs::path& path);
// 仅按文件头判断是否是有效的 ZIP/RAR/7Z；用于区分“损坏源文件”和
// 工具/权限/磁盘错误，避免把损坏归档计为普通失败。
bool ArchiveHeaderLooksValid(const fs::path& path);
fs::path ResolveArchiveTarget(const fs::path& source,
                              const fs::path& desired,
                              const ArchiveOptions& options,
                              bool* fallback);
ArchiveResult ProcessArchive(const fs::path& source,
                             const fs::path& target,
                             const ArchiveOptions& options,
                             const ArchiveProgress& progress,
                             const ArchiveCancel& cancelled);

} // namespace fu
