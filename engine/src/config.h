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
    bool web_allow_path_jobs = true;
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
    bool Validate(const std::wstring& source,
                  const std::wstring& output,
                  bool inplace,
                  std::wstring* error) const;

private:
    void Clamp();

    std::wstring data_dir_;
    Config config_;
};

Json ConfigToJson(const Config& config);

} // namespace fu
