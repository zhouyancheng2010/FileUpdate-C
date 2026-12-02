#include "config.h"
#include "util.h"
#include "logger.h"
#include "trusted_reader.h"

#include <algorithm>
#include <fstream>
#include <knownfolders.h>
#include <shlobj.h>

namespace fu {

namespace {

std::string GetString(const Json& value, const char* key, const std::string& fallback) {
    if (!value.contains(key)) {
        return fallback;
    }
    const auto& item = value.at(key);
    if (item.is_string()) {
        return item.get<std::string>();
    }
    return fallback;
}

bool GetBool(const Json& value, const char* key, bool fallback) {
    if (!value.contains(key)) {
        return fallback;
    }
    const auto& item = value.at(key);
    if (item.is_boolean()) {
        return item.get<bool>();
    }
    if (item.is_number_integer()) {
        return item.get<int64_t>() != 0;
    }
    return fallback;
}

int GetInt(const Json& value, const char* key, int fallback) {
    if (!value.contains(key)) {
        return fallback;
    }
    const auto& item = value.at(key);
    if (item.is_number_integer()) {
        return static_cast<int>(item.get<int64_t>());
    }
    return fallback;
}

int64_t GetInt64(const Json& value, const char* key, int64_t fallback) {
    if (!value.contains(key)) {
        return fallback;
    }
    const auto& item = value.at(key);
    if (item.is_number_integer()) {
        return item.get<int64_t>();
    }
    return fallback;
}

bool IsProtectedSystemPath(const std::wstring& key) {
    // 单根目录模式下，安装目录内的 FileUpdate\data 是应用自己的数据，
    // 即使程序装在 C:\Program Files 也不应被当成系统目录拒绝。
    const std::wstring app_data_marker = L"\\fileupdate\\data";
    const size_t app_data_at = key.find(app_data_marker);
    if (app_data_at != std::wstring::npos) {
        const size_t after = app_data_at + app_data_marker.size();
        if (after == key.size() || key[after] == L'\\') {
            return false;
        }
    }
    const std::vector<std::wstring> protected_roots = {
        L"c:\\windows",
        L"c:\\program files",
        L"c:\\program files (x86)",
        L"c:\\programdata",
        L"c:\\$recycle.bin",
        L"c:\\system volume information",
        L"c:\\recovery",
        L"c:\\boot",
        L"c:\\perflogs",
        L"c:\\config.msi"
    };
    for (const auto& root : protected_roots) {
        if (key == root || key.rfind(root + L"\\", 0) == 0) {
            return true;
        }
    }
    return false;
}

std::wstring DefaultRoot() {
    std::wstring documents = GetKnownFolder(FOLDERID_Documents);
    if (documents.empty()) {
        documents = GetKnownFolder(FOLDERID_Profile);
    }
    if (documents.empty()) {
        documents = L"C:\\Users\\Public";
    }
    return Join(documents, L"FileUpdate");
}

} // namespace

ConfigStore::ConfigStore(const std::wstring& data_dir) : data_dir_(data_dir) {
    EnsureDirectory(data_dir_);
    const std::wstring base = DefaultRoot();
    config_.source_dir = Utf8(fs::path(Join(base, L"Source")));
    config_.output_dir = Utf8(fs::path(Join(base, L"Output")));
    EnsureDirectory(fs::path(Wide(config_.source_dir)));
    EnsureDirectory(fs::path(Wide(config_.output_dir)));
    DetectTools();
}

std::wstring ConfigStore::ConfigPath() const {
    return Join(data_dir_, L"config.json");
}

bool ConfigStore::Load(std::wstring* error) {
    const std::wstring path = ConfigPath();
    if (!PathExists(path)) {
        return Save(error);
    }
    std::ifstream input(path, std::ios::binary);
    if (!input.is_open()) {
        if (error) *error = L"无法读取配置文件";
        return false;
    }
    try {
        Json value;
        input >> value;
        config_.source_dir = GetString(value, "sourceDir", config_.source_dir);
        config_.output_dir = GetString(value, "outputDir", config_.output_dir);
        config_.watch_scan_on_start = GetBool(value, "watchScanOnStart", config_.watch_scan_on_start);
        config_.watch_debounce_ms = GetInt(value, "watchDebounceMs", config_.watch_debounce_ms);
        config_.file_workers = GetInt(value, "fileWorkers", config_.file_workers);
        config_.archive_workers = GetInt(value, "archiveWorkers", config_.archive_workers);
        config_.queue_capacity = GetInt(value, "queueCapacity", config_.queue_capacity);
        config_.inflight_bytes = GetInt64(value, "inflightBytes", config_.inflight_bytes);
        config_.include_archives = GetBool(value, "includeArchives", config_.include_archives);
        config_.preserve_timestamps = GetBool(value, "preserveTimestamps", config_.preserve_timestamps);
        config_.skip_existing = GetBool(value, "skipExisting", config_.skip_existing);
        config_.verify_hash = GetBool(value, "verifyHash", config_.verify_hash);
        config_.content_check = GetBool(value, "contentCheck", config_.content_check);
        config_.keep_archive_folder = GetBool(value, "keepArchiveFolder", config_.keep_archive_folder);
        config_.archive_nested = GetBool(value, "archiveNested", config_.archive_nested);
        config_.inplace_backup = GetBool(value, "inplaceBackup", config_.inplace_backup);
        config_.allow_volume_root = GetBool(value, "allowVolumeRoot", config_.allow_volume_root);
        config_.retry_count = GetInt(value, "retryCount", config_.retry_count);
        config_.min_free_space_mb = GetInt(value, "minFreeSpaceMb", config_.min_free_space_mb);
        config_.archive_tool = GetString(value, "archiveTool", config_.archive_tool);
        config_.rar_tool = GetString(value, "rarTool", config_.rar_tool);
        config_.temp_dir = GetString(value, "tempDir", config_.temp_dir);
        if (value.contains("autoStartWatch")) {
            // 显式 false 必须生效，不能因为缺少 configured 标记又强制改回 true。
            config_.auto_start_watch = GetBool(value, "autoStartWatch", true);
            config_.auto_start_watch_configured = true;
        } else {
            config_.auto_start_watch_configured = GetBool(value, "autoStartWatchConfigured", false);
            if (!config_.auto_start_watch_configured) {
                config_.auto_start_watch = true;
            }
        }
        config_.launch_at_login = GetBool(value, "launchAtLogin", config_.launch_at_login);
        config_.minimize_to_tray = GetBool(value, "minimizeToTray", config_.minimize_to_tray);
        config_.close_to_tray = GetBool(value, "closeToTray", config_.close_to_tray);
        config_.context_menu = GetBool(value, "contextMenu", config_.context_menu);
        config_.context_menu_copy = GetBool(value, "contextMenuCopy", config_.context_menu_copy);
        config_.log_debug = GetBool(value, "logDebug", config_.log_debug);
        config_.theme = GetString(value, "theme", config_.theme);
        config_.web_enabled = GetBool(value, "webEnabled", config_.web_enabled);
        config_.web_port = GetInt(value, "webPort", config_.web_port);
        config_.web_bind = GetString(value, "webBind", config_.web_bind);
        config_.web_token = GetString(value, "webToken", config_.web_token);
        config_.web_allow_path_jobs = GetBool(value, "webAllowPathJobs", config_.web_allow_path_jobs);
        config_.web_max_upload_mb = GetInt(value, "webMaxUploadMb", config_.web_max_upload_mb);
        config_.trusted_reader_enabled = false;
        Clamp();
        DetectTools();
        return true;
    } catch (const std::exception& ex) {
        if (error) *error = L"配置文件格式错误：" + Wide(ex.what());
        return false;
    }
}

bool ConfigStore::Save(std::wstring* error) const {
    try {
        EnsureDirectory(data_dir_);
        Json value = ToJson();
        value.erase("resolved7z");
        value.erase("resolvedRar");
        value.erase("archiveReady");
        value.erase("rarReady");
        value.erase("resolvedJava");
        value.erase("trustedReaderClassDir");
        value.erase("trustedReaderReady");
        const std::wstring temp = ConfigPath() + L".tmp";
        {
            std::ofstream output(temp, std::ios::binary | std::ios::trunc);
            if (!output.is_open()) {
                if (error) *error = L"无法写入配置文件";
                return false;
            }
            output << value.dump(2);
            output.flush();
        }
        if (!MoveReplace(temp, ConfigPath())) {
            DeleteFileNative(temp);
            if (error) *error = L"保存配置文件失败";
            return false;
        }
        return true;
    } catch (const std::exception& ex) {
        if (error) *error = L"保存配置文件失败：" + Wide(ex.what());
        return false;
    }
}

void ConfigStore::Apply(const Json& patch, std::wstring* error) {
    try {
        if (patch.contains("sourceDir") && patch["sourceDir"].is_string())
            config_.source_dir = patch["sourceDir"].get<std::string>();
        if (patch.contains("outputDir") && patch["outputDir"].is_string())
            config_.output_dir = patch["outputDir"].get<std::string>();
        if (patch.contains("watchScanOnStart")) config_.watch_scan_on_start = GetBool(patch, "watchScanOnStart", config_.watch_scan_on_start);
        if (patch.contains("watchDebounceMs")) config_.watch_debounce_ms = GetInt(patch, "watchDebounceMs", config_.watch_debounce_ms);
        if (patch.contains("fileWorkers")) config_.file_workers = GetInt(patch, "fileWorkers", config_.file_workers);
        if (patch.contains("archiveWorkers")) config_.archive_workers = GetInt(patch, "archiveWorkers", config_.archive_workers);
        if (patch.contains("queueCapacity")) config_.queue_capacity = GetInt(patch, "queueCapacity", config_.queue_capacity);
        if (patch.contains("inflightBytes")) config_.inflight_bytes = GetInt64(patch, "inflightBytes", config_.inflight_bytes);
        if (patch.contains("includeArchives")) config_.include_archives = GetBool(patch, "includeArchives", config_.include_archives);
        if (patch.contains("preserveTimestamps")) config_.preserve_timestamps = GetBool(patch, "preserveTimestamps", config_.preserve_timestamps);
        if (patch.contains("skipExisting")) config_.skip_existing = GetBool(patch, "skipExisting", config_.skip_existing);
        if (patch.contains("verifyHash")) config_.verify_hash = GetBool(patch, "verifyHash", config_.verify_hash);
        if (patch.contains("contentCheck")) config_.content_check = GetBool(patch, "contentCheck", config_.content_check);
        if (patch.contains("keepArchiveFolder")) config_.keep_archive_folder = GetBool(patch, "keepArchiveFolder", config_.keep_archive_folder);
        if (patch.contains("archiveNested")) config_.archive_nested = GetBool(patch, "archiveNested", config_.archive_nested);
        if (patch.contains("inplaceBackup")) config_.inplace_backup = GetBool(patch, "inplaceBackup", config_.inplace_backup);
        if (patch.contains("allowVolumeRoot")) config_.allow_volume_root = GetBool(patch, "allowVolumeRoot", config_.allow_volume_root);
        if (patch.contains("retryCount")) config_.retry_count = GetInt(patch, "retryCount", config_.retry_count);
        if (patch.contains("minFreeSpaceMb")) config_.min_free_space_mb = GetInt(patch, "minFreeSpaceMb", config_.min_free_space_mb);
        if (patch.contains("archiveTool") && patch["archiveTool"].is_string())
            config_.archive_tool = patch["archiveTool"].get<std::string>();
        if (patch.contains("rarTool") && patch["rarTool"].is_string())
            config_.rar_tool = patch["rarTool"].get<std::string>();
        if (patch.contains("tempDir") && patch["tempDir"].is_string())
            config_.temp_dir = patch["tempDir"].get<std::string>();
        if (patch.contains("autoStartWatch")) {
            config_.auto_start_watch = GetBool(patch, "autoStartWatch", config_.auto_start_watch);
            config_.auto_start_watch_configured = true;
        }
        if (patch.contains("launchAtLogin")) config_.launch_at_login = GetBool(patch, "launchAtLogin", config_.launch_at_login);
        if (patch.contains("minimizeToTray")) config_.minimize_to_tray = GetBool(patch, "minimizeToTray", config_.minimize_to_tray);
        if (patch.contains("closeToTray")) config_.close_to_tray = GetBool(patch, "closeToTray", config_.close_to_tray);
        if (patch.contains("contextMenu")) config_.context_menu = GetBool(patch, "contextMenu", config_.context_menu);
        if (patch.contains("contextMenuCopy")) config_.context_menu_copy = GetBool(patch, "contextMenuCopy", config_.context_menu_copy);
        if (patch.contains("logDebug")) config_.log_debug = GetBool(patch, "logDebug", config_.log_debug);
        if (patch.contains("theme") && patch["theme"].is_string())
            config_.theme = patch["theme"].get<std::string>();
        if (patch.contains("webEnabled")) config_.web_enabled = GetBool(patch, "webEnabled", config_.web_enabled);
        if (patch.contains("webPort")) config_.web_port = GetInt(patch, "webPort", config_.web_port);
        if (patch.contains("webBind") && patch["webBind"].is_string())
            config_.web_bind = patch["webBind"].get<std::string>();
        if (patch.contains("webToken") && patch["webToken"].is_string())
            config_.web_token = patch["webToken"].get<std::string>();
        if (patch.contains("webAllowPathJobs")) config_.web_allow_path_jobs = GetBool(patch, "webAllowPathJobs", config_.web_allow_path_jobs);
        if (patch.contains("webMaxUploadMb")) config_.web_max_upload_mb = GetInt(patch, "webMaxUploadMb", config_.web_max_upload_mb);
        config_.trusted_reader_enabled = false;
        Clamp();
        DetectTools();
    } catch (const std::exception& ex) {
        if (error) *error = L"应用设置失败：" + Wide(ex.what());
    }
}

void ConfigStore::Clamp() {
    config_.file_workers = std::clamp(config_.file_workers, 1, 32);
    config_.archive_workers = std::clamp(config_.archive_workers, 1, 8);
    config_.queue_capacity = std::clamp(config_.queue_capacity, 64, 200000);
    config_.inflight_bytes = std::clamp<int64_t>(config_.inflight_bytes, 64LL * 1024 * 1024, 16LL * 1024 * 1024 * 1024);
    config_.watch_debounce_ms = std::clamp(config_.watch_debounce_ms, 100, 30000);
    config_.retry_count = std::clamp(config_.retry_count, 0, 10);
    config_.min_free_space_mb = std::clamp(config_.min_free_space_mb, 0, 1024 * 100);
    config_.web_port = std::clamp(config_.web_port, 1, 65535);
    config_.web_max_upload_mb = std::clamp(config_.web_max_upload_mb, 16, 1024 * 1024);
    if (config_.web_bind != "0.0.0.0" && config_.web_bind != "::" && config_.web_bind != "localhost") {
        config_.web_bind = "127.0.0.1";
    }
    if (config_.theme != "light" && config_.theme != "dark") {
        config_.theme = "light";
    }
}

Json ConfigToJson(const Config& config) {
    Json value;
    value["sourceDir"] = config.source_dir;
    value["outputDir"] = config.output_dir;
    value["watchScanOnStart"] = config.watch_scan_on_start;
    value["watchDebounceMs"] = config.watch_debounce_ms;
    value["fileWorkers"] = config.file_workers;
    value["archiveWorkers"] = config.archive_workers;
    value["queueCapacity"] = config.queue_capacity;
    value["inflightBytes"] = config.inflight_bytes;
    value["includeArchives"] = config.include_archives;
    value["preserveTimestamps"] = config.preserve_timestamps;
    value["skipExisting"] = config.skip_existing;
    value["verifyHash"] = config.verify_hash;
    value["contentCheck"] = config.content_check;
    value["keepArchiveFolder"] = config.keep_archive_folder;
    value["archiveNested"] = config.archive_nested;
    value["inplaceBackup"] = config.inplace_backup;
    value["allowVolumeRoot"] = config.allow_volume_root;
    value["retryCount"] = config.retry_count;
    value["minFreeSpaceMb"] = config.min_free_space_mb;
    value["archiveTool"] = config.archive_tool;
    value["rarTool"] = config.rar_tool;
    value["tempDir"] = config.temp_dir;
    value["autoStartWatch"] = config.auto_start_watch;
    value["autoStartWatchConfigured"] = config.auto_start_watch_configured;
    value["launchAtLogin"] = config.launch_at_login;
    value["minimizeToTray"] = config.minimize_to_tray;
    value["closeToTray"] = config.close_to_tray;
    value["contextMenu"] = config.context_menu;
    value["contextMenuCopy"] = config.context_menu_copy;
    value["logDebug"] = config.log_debug;
    value["theme"] = config.theme;
    value["webEnabled"] = config.web_enabled;
    value["webPort"] = config.web_port;
    value["webBind"] = config.web_bind;
    value["webToken"] = config.web_token;
    value["webAllowPathJobs"] = config.web_allow_path_jobs;
    value["webMaxUploadMb"] = config.web_max_upload_mb;
    value["trustedReaderEnabled"] = config.trusted_reader_enabled;
    value["resolved7z"] = config.resolved_7z;
    value["resolvedRar"] = config.resolved_rar;
    value["archiveReady"] = config.archive_ready;
    value["rarReady"] = config.rar_ready;
    value["resolvedJava"] = config.resolved_java;
    value["trustedReaderClassDir"] = config.trusted_reader_class_dir;
    value["trustedReaderReady"] = config.trusted_reader_ready;
    return value;
}

Json ConfigStore::ToJson() const {
    return ConfigToJson(config_);
}

void ConfigStore::DetectTools() {
    auto first_existing = [](const std::vector<std::wstring>& candidates) -> std::wstring {
        for (const auto& candidate : candidates) {
            if (candidate.empty()) {
                continue;
            }
            const std::wstring normalized = NormalizeAbsolute(candidate);
            if (FileExists(normalized)) {
                return normalized;
            }
        }
        return {};
    };

    const std::wstring module_dir = GetModuleDirectory();
    const std::wstring program_files = GetKnownFolder(FOLDERID_ProgramFiles);
    const std::wstring program_files_x86 = GetKnownFolder(FOLDERID_ProgramFilesX86);

    std::vector<std::wstring> seven_candidates;
    if (!config_.archive_tool.empty()) {
        seven_candidates.push_back(Wide(config_.archive_tool));
    }
    seven_candidates.push_back(Join(module_dir, L"tools\\7z.exe"));
    seven_candidates.push_back(Join(module_dir, L"7z.exe"));
    seven_candidates.push_back(Join(GetModuleDirectory(), L"..\\tools\\7z.exe"));
    if (!program_files.empty()) {
        seven_candidates.push_back(Join(program_files, L"7-Zip\\7z.exe"));
    }
    if (!program_files_x86.empty()) {
        seven_candidates.push_back(Join(program_files_x86, L"7-Zip\\7z.exe"));
    }
    seven_candidates.push_back(L"D:\\Program Files\\7-Zip\\7z.exe");

    std::vector<std::wstring> rar_candidates;
    if (!config_.rar_tool.empty()) {
        rar_candidates.push_back(Wide(config_.rar_tool));
    }
    rar_candidates.push_back(Join(module_dir, L"tools\\Rar.exe"));
    rar_candidates.push_back(Join(module_dir, L"..\\tools\\Rar.exe"));
    if (!program_files.empty()) {
        rar_candidates.push_back(Join(program_files, L"WinRAR\\Rar.exe"));
        rar_candidates.push_back(Join(program_files, L"WinRAR\\WinRAR.exe"));
    }
    if (!program_files_x86.empty()) {
        rar_candidates.push_back(Join(program_files_x86, L"WinRAR\\Rar.exe"));
        rar_candidates.push_back(Join(program_files_x86, L"WinRAR\\WinRAR.exe"));
    }
    rar_candidates.push_back(L"D:\\Program Files\\WinRAR\\Rar.exe");
    rar_candidates.push_back(L"D:\\Program Files\\WinRAR\\WinRAR.exe");

    config_.resolved_7z = Utf8(fs::path(first_existing(seven_candidates)));
    config_.resolved_rar = Utf8(fs::path(first_existing(rar_candidates)));
    config_.archive_ready = !config_.resolved_7z.empty();
    config_.rar_ready = !config_.resolved_rar.empty();

    config_.resolved_java.clear();
    config_.trusted_reader_class_dir.clear();
    config_.trusted_reader_ready = false;
    if (config_.trusted_reader_enabled) {
        std::vector<std::wstring> class_dir_candidates = {
            Join(module_dir, L"tools\\trusted-reader"),
            Join(module_dir, L"..\\tools\\trusted-reader")
        };
        std::wstring class_dir;
        for (const auto& candidate : class_dir_candidates) {
            const std::wstring normalized = NormalizeAbsolute(candidate);
            if (FileExists(Join(normalized, L"TrustedReader.class"))) {
                class_dir = normalized;
                break;
            }
        }
        if (!class_dir.empty()) {
            const std::wstring java = FindJavaExecutable();
            if (!java.empty()) {
                config_.resolved_java = Utf8(fs::path(java));
                config_.trusted_reader_class_dir = Utf8(fs::path(class_dir));
                config_.trusted_reader_ready = true;
            }
        }
    }
}

bool ConfigStore::Validate(const std::wstring& source,
                           const std::wstring& output,
                           bool inplace,
                           std::wstring* error) const {
    if (source.empty()) {
        if (error) *error = L"请选择源路径";
        return false;
    }
    if (!PathExists(source)) {
        if (error) *error = L"源路径不存在：" + source;
        return false;
    }
    const std::wstring source_key = PathKey(source);
    const std::wstring system_drive = ToLower(GetKnownFolder(FOLDERID_Windows).substr(0, 3));
    const std::wstring source_root = ToLower(VolumeRootOf(source));
    if (DirectoryExists(source) && source_key == ToLower(NormalizeAbsolute(source_root))) {
        if (!system_drive.empty() && source_root == system_drive) {
            if (error) *error = L"禁止处理 Windows 系统盘根目录";
            return false;
        }
        if (!config_.allow_volume_root) {
            if (error) *error = L"整盘处理默认关闭，请在设置中开启“允许整盘/卷根目录”";
            return false;
        }
    }
    if (IsProtectedSystemPath(source_key)) {
        if (error) *error = L"禁止处理受保护的系统目录：" + source;
        return false;
    }
    if (inplace) {
        return true;
    }
    if (output.empty()) {
        if (error) *error = L"请选择输出目录";
        return false;
    }
    const std::wstring output_key = PathKey(output);
    if (source_key == output_key) {
        if (error) *error = L"输出目录不能与源路径相同";
        return false;
    }
    if (DirectoryExists(source) && IsSubPath(output, source)) {
        if (error) *error = L"输出目录不能位于源目录内部，否则会造成递归处理";
        return false;
    }
    if (IsProtectedSystemPath(output_key)) {
        if (error) *error = L"输出目录不能位于系统保护目录：" + output;
        return false;
    }
    return true;
}

} // namespace fu
