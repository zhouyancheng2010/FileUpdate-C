#pragma once

#include <filesystem>
#include <functional>
#include <string>

namespace fu {

namespace fs = std::filesystem;

// 在本机环境中查找可用的 java.exe（JAVA_HOME、PATH、常见安装目录）。
// 找不到时返回空字符串。
std::wstring FindJavaExecutable();

// 通过受信任的 java.exe 进程（搭配内置的 TrustedReader.class）原样读出 source
// 的字节并写入 dest。用于规避“透明加解密网关只信任旧 Java 服务进程”导致
// C++ 引擎读到密文的问题：继续复用同一个已被授信的 java.exe 可执行文件，
// 只代理原始字节读取这一步，其余扫描/归档/续传逻辑仍由 C++ 完成。
bool TrustedReaderCopy(const std::wstring& java_exe,
                      const std::wstring& class_dir,
                      const fs::path& source,
                      const fs::path& dest,
                      const std::function<bool()>& cancelled,
                      std::wstring& error);

} // namespace fu
