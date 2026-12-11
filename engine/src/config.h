#pragma once

#include <string>
#include <vector>

#include "json.hpp"

namespace fu {

using Json = nlohmann::json;

struct Config {
    std::string source_dir;
    std::string output_dir;

    bool watch_scan_on_start = true;
    int watch_debounce_ms = 1200;

    int file_workers = 8;
    int archive_workers = 4;
    int queue_capacity = 8192;
    int64_t inflight_bytes = 1024LL * 1024LL * 1024LL;

    bool include_archives = true;
    bool preserve_timestamps = true;
    bool skip_existing = true;
    bool verify_hash = false;
    bool content_check = true;
    bool keep_archive_folder = false;
    bool archive_nested = true;
    bool inplace_backup = false;
    bool allow_volume_root = false;

    int retry_count = 2;
    int min_free_space_mb = 512;

    std::string archive_tool;
    std::string rar_tool;
    std::string temp_dir;

    bool auto_start_watch = true;
    // 旧配置没有该标记：首次升级强制打开自动监控；用户手动切换后记住选择。
    bool auto_start_watch_configured = false;
    bool launch_at_login = false;
    bool minimize_to_tray = true;
    // 默认关闭窗口时隐藏到托盘，只有托盘菜单“退出”才销毁进程和图标。
    // 监控/Web 仍由 Windows 服务承载，关闭窗口不中断后台。
    bool close_to_tray = true;
    bool context_menu = true;
    // false（默认）：右键就地覆盖源文件；true：生成安全副本，不覆盖源文件。
    bool context_menu_copy = false;
    bool log_debug = false;
    std::string theme = "light";

    bool web_enabled = true;
    int web_port = 980;
    std::string web_bind = "127.0.0.1";
    std::string web_token;
    // 1.0.22 安全修复：路径任务默认关闭（原默认 true）。
    // 旧版本把默认值 true 写进了 config.json；为区分“旧默认”和“管理员显式开启”，
    // 只有带 webAllowPathJobsConfigured=true 的配置才采信 webAllowPathJobs，
    // 其余（含旧配置/缺字段）一律迁移为 false，见 ConfigStore::Load。
    bool web_allow_path_jobs = false;
    bool web_allow_path_jobs_configured = false;
    int web_max_upload_mb = 8192;

    // 遗留字段：正式版本不再调用 Java。引擎自身以 java.exe 进程名运行，
    // 直接使用 Win32 字节流读取，全部由 C++ 完成。
    bool trusted_reader_enabled = false;

    // 运行时探测结果，不落盘。
    std::string resolved_7z;
    std::string resolved_rar;
    std::string resolved_java;
    std::string trusted_reader_class_dir;
    bool archive_ready = false;
    bool rar_ready = false;
    bool trusted_reader_ready = false;
};

class ConfigStore {
public:
    explicit ConfigStore(const std::wstring& data_dir);

    bool Load(std::wstring* error = nullptr);
    bool Save(std::wstring* error = nullptr) const;
    void Apply(const Json& patch, std::wstring* error = nullptr);
    Json ToJson() const;

    Config& Get() { return config_; }
    const Config& Get() const { return config_; }
    const std::wstring& DataDir() const { return data_dir_; }
    std::wstring ConfigPath() const;

    void DetectTools();
    // 1.0.23：路径在进入保护目录/ACL 判断前必须先规范化为最终路径。
    // system_context=true 时额外拒绝 UNC/设备路径、其他用户 Profile 与
    // 重解析点组件（SYSTEM 自动监控/服务内部入口）。
    bool Validate(const std::wstring& source,
                  const std::wstring& output,
                  bool inplace,
                  std::wstring* error,
                  bool system_context = false) const;

    // 当前 config.json 是否可被非特权用户改写。服务（LocalSystem）只在
    // SYSTEM/Administrators 专属 ACL 下采信 sourceDir/outputDir/webToken/
    // webAllowPathJobsConfigured 等策略字段。
    bool Trusted() const { return config_trusted_; }

private:
    void Clamp();
    bool LoadTrustedState(std::wstring* error);
    void SanitizeStartupPaths();

    std::wstring data_dir_;
    Config config_;
    bool config_trusted_ = false;
};

Json ConfigToJson(const Config& config);

// ---------------------------------------------------------------------------
// 1.0.22 安全边界：归档工具只能来自安装目录内的受信任工具目录，
// 且必须命中内置 SHA-256 基线（7z.exe / Rar.exe / 7z.dll）。
// 这两个函数由 config.cpp 实现，engine.cpp 复用其“受保护系统目录”判断。
// ---------------------------------------------------------------------------

// 返回受信任的工具目录（已存在的候选根，PathKey 形式由调用方比较）。
std::vector<std::wstring> TrustedToolRoots();

// 校验一个归档工具路径是否可以作为 archiveTool / rarTool 使用。
// expected_name 为 "7z.exe" 或 "Rar.exe"。
// 校验内容：绝对路径、文件名、位于受信任工具目录内、非重解析点、
// 同目录依赖（7z.dll）哈希命中，且工具自身 SHA-256 命中内置基线。
// 1.0.23 起不再接受“任意受信任 CA 签名”的回退。
bool ValidateTrustedToolPath(const std::wstring& tool_path,
                             const std::wstring& expected_name,
                             std::wstring* error);

// 任务执行前复核工具（哈希 + 依赖 + ACL）。结果按“路径+大小+修改时间”缓存，
// 文件发生变化时会重新计算，避免每个压缩包都做完整哈希。
bool VerifyTrustedToolForExecution(const std::wstring& tool_path,
                                   const std::wstring& expected_name,
                                   std::wstring* error);

// 系统保护目录判断（任意盘符的 Windows/Program Files/ProgramData 等）。
// 参数是 PathKey() 形式的小写路径。FileUpdate 自己的 data 目录例外。
bool IsProtectedSystemPath(const std::wstring& path_key);

} // namespace fu
