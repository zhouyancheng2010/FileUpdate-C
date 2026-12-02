#pragma once

#include <filesystem>
#include <functional>
#include <string>

namespace fu {

namespace fs = std::filesystem;

struct FileProcessOptions {
    bool preserve_timestamps = true;
    bool skip_existing = true;
    bool verify_hash = false;
    bool backup_before_replace = false;
    bool content_check = true;
    // 受信任读取器：非空时优先尝试通过该 java.exe + TrustedReader.class 原样
    // 读出 source 字节，读取失败或未配置时回退到原生 CreateFileW/ReadFile。
    std::wstring trusted_reader_java;
    std::wstring trusted_reader_class_dir;
};

struct FileProcessResult {
    bool ok = false;
    bool skipped = false;
    bool replaced = false;
    bool retryable = true;
    // 源文件头明显不是有效格式（xlsx/docx/PDF 等），属于源文件损坏；
    // 与“绿盾没有返回明文”的全零/读取失败区分开。
    bool invalid_source = false;
    uint64_t bytes = 0;
    std::wstring message;
    std::wstring validation_head;
    fs::path output;
};

using ProgressCallback = std::function<void(uint64_t bytes)>;
using CancelCallback = std::function<bool()>;

FileProcessResult ProcessFileCopy(const fs::path& source,
                                 const fs::path& target,
                                 const FileProcessOptions& options,
                                 const ProgressCallback& progress,
                                 const CancelCallback& cancelled);

FileProcessResult ProcessFileInPlace(const fs::path& source,
                                     const FileProcessOptions& options,
                                     const ProgressCallback& progress,
                                     const CancelCallback& cancelled);

bool OutputLooksCurrent(const fs::path& source,
                        const fs::path& target,
                        bool verify_hash);

bool ValidatePlaintextFile(const fs::path& path,
                           std::wstring* error = nullptr,
                           const fs::path* name_hint = nullptr,
                           bool* invalid_source = nullptr,
                           std::wstring* head_hex = nullptr);

std::wstring Sha256File(const fs::path& path, std::wstring* error = nullptr);

} // namespace fu
