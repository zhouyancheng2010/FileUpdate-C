#include "config.h"
#include "util.h"
#include "logger.h"
#include "file_processor.h"
#include "trusted_reader.h"

#include <algorithm>
#include <fstream>
#include <knownfolders.h>
#include <map>
#include <mutex>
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

// 受信任归档工具的文件名 -> 内置 SHA-256 基线。
// 7z.exe 的官方发行版没有 Authenticode 签名，因此用构建时固定的哈希作为
// “受信任二进制”锚点；Rar.exe 同时带有 win.rar GmbH 的有效签名。
// 升级 engine/tools 下的工具时，必须同步更新这里的基线（见
// docs/security/P0-修复说明-1.0.22.md），否则工具会因校验失败而不可用。
struct KnownToolHash {
    const wchar_t* name;
    const wchar_t* sha256;
};

const KnownToolHash kKnownToolHashes[] = {
    {L"7z.exe", L"83967f1b02b43c4efeda302795722c809e0e81b8307de73558d10484d5676a7d"},
    {L"rar.exe", L"f561764bc3e9ed208744321a89a819b562edeaf06e203c02a06976121fda1991"},
    // 7z.exe 会加载同目录的 7z.dll；仅校验 exe 会留下 DLL 侧加载缺口（P1-3）。
    {L"7z.dll", L"69fd4df057985c40e510e2fac182881c7f85e90aa13ec703f763a8fdb2ce61f8"},
};

const wchar_t* KnownHashFor(const std::wstring& name) {
    for (const auto& item : kKnownToolHashes) {
        if (IEquals(name, item.name)) {
            return item.sha256;
        }
    }
    return nullptr;
}

// 1.0.23：不再接受“任意受信任 CA 签名”的回退。官方 7-Zip 没有 Authenticode
// 签名，工具身份必须由内置 SHA-256 基线锚定；签名回退会把任意有有效签名的
// 程序（例如 curl.exe）重命名成 7z.exe 后放行，等价于 SYSTEM 任意代码执行。
std::wstring DefaultRoot() {
    // 服务以 LocalSystem 运行时，“我的文档”位于 systemprofile 下（受保护），
    // 默认根目录改用 Public Documents，保证默认自动监控既安全又可用。
    const KNOWNFOLDERID* folder = IsProcessSystem() ? &FOLDERID_PublicDocuments
                                                    : &FOLDERID_Documents;
    std::wstring documents = GetKnownFolder(*folder);
    if (documents.empty()) {
        documents = GetKnownFolder(FOLDERID_Public);
    }
    if (documents.empty()) {
        documents = IsProcessSystem() ? L"C:\\Users\\Public\\Documents" : L"C:\\Users\\Public";
    }
    return Join(documents, L"FileUpdate");
}

// 服务模式下安装目录内的 tools 必须是 SYSTEM/Administrators 专属；否则任意
// 本地用户可替换 7z.exe/7z.dll，SYSTEM 服务启动归档即代码执行（P1-3）。
void HardenPackagedToolRoots() {
    if (!IsProcessSystem()) {
        return;
    }
    const std::wstring module = GetModuleDirectory();
    const std::wstring module_key = PathKey(module);
    const bool packaged =
        EndsWithI(module_key, L"\\resources\\engine\\service") ||
        EndsWithI(module_key, L"\\resources\\engine");
    if (!packaged) {
        return;
    }
    std::vector<std::wstring> candidates = {
        Join(module, L"tools"),
        Join(module, L"..\\tools")
    };
    for (const auto& candidate : candidates) {
        const std::wstring normalized = NormalizeAbsolute(candidate);
        if (!DirectoryExists(normalized)) {
            continue;
        }
        std::wstring error;
        if (!HardenPrivilegedAcl(fs::path(normalized), true, &error)) {
            Logger::Instance().Warn("[security] 收紧归档工具目录 ACL 失败：" + Utf8(error));
        }
    }
}

bool IsToolDirectorySecure(const fs::path& tool_dir, std::wstring* error) {
    if (!IsProcessSystem()) {
        // 本地/便携模式下引擎以当前用户运行，工具目录属于该用户自己，
        // 以 SYSTEM 提权为前提的“目录可写”检查不适用。
        return true;
    }
    std::wstring reason;
    if (!IsAclPrivilegedOnly(tool_dir, true, &reason)) {
        if (error) {
            *error = L"归档工具目录可被非特权用户写入（" + reason + L"）";
        }
        return false;
    }
    return true;
}

// 生成 7z.exe 的同目录依赖校验（DLL 侧加载）。Rar.exe 为独立可执行文件，
// 目前没有需要一并锚定的同目录代码依赖。
bool ValidateToolDependencies(const std::wstring& tool_path,
                              const std::wstring& expected_name,
                              std::wstring* error) {
    if (!IEquals(expected_name, L"7z.exe")) {
        return true;
    }
    const fs::path dll_path = fs::path(tool_path).parent_path() / L"7z.dll";
    if (!FileExists(dll_path) || !IsRegularFile(dll_path)) {
        if (error) *error = L"缺少 7z.exe 依赖的 7z.dll：" + dll_path.wstring();
        return false;
    }
    if (IsReparsePoint(dll_path)) {
        if (error) *error = L"7z.dll 不能是符号链接或联接点";
        return false;
    }
    const std::wstring hash = ToLower(Sha256File(dll_path));
    const wchar_t* baseline = KnownHashFor(L"7z.dll");
    if (baseline == nullptr || hash.empty() || hash != baseline) {
        if (error) {
            *error = L"7z.dll 未通过内置 SHA-256 基线校验（实际 " +
                     (hash.empty() ? std::wstring(L"<读取失败>") : hash) + L"）";
        }
        return false;
    }
    return true;
}

} // namespace

std::vector<std::wstring> TrustedToolRoots() {
    const std::wstring module_dir = GetModuleDirectory();
    std::vector<std::wstring> candidates = {
        Join(module_dir, L"tools"),
        Join(module_dir, L"..\\tools"),
        Join(module_dir, L"..\\..\\tools")
    };
    std::vector<std::wstring> roots;
    for (const auto& candidate : candidates) {
        if (candidate.empty()) {
            continue;
        }
        const std::wstring normalized = NormalizeAbsolute(candidate);
        if (!DirectoryExists(normalized)) {
            continue;
        }
        const std::wstring key = PathKey(normalized);
        if (std::find(roots.begin(), roots.end(), key) == roots.end()) {
            roots.push_back(key);
        }
    }
    return roots;
}

bool IsProtectedSystemPath(const std::wstring& path_key) {
    // 防御性：调用方应传 PathKey()，这里再剥离一次 \\?\ 前缀，避免任何遗漏
    // 直接把扩展路径当成普通字符串绕过保护目录判断（P0-3）。
    std::wstring key = PathKey(fs::path(StripExtendedPrefix(path_key)));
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
    std::vector<std::wstring> protected_roots;
    wchar_t drives[512]{};
    const DWORD length = GetLogicalDriveStringsW(511, drives);
    if (length > 0) {
        for (DWORD index = 0; index < length;) {
            std::wstring drive(drives + index);
            index += static_cast<DWORD>(drive.size()) + 1;
            while (!drive.empty() && (drive.back() == L'\\' || drive.back() == L'/')) {
                drive.pop_back();
            }
            if (drive.empty()) {
                continue;
            }
            const std::wstring base = ToLower(drive);
            for (const wchar_t* name : {L"windows", L"windows.old", L"program files",
                                         L"program files (x86)", L"programdata",
                                         L"$recycle.bin", L"system volume information",
                                         L"recovery", L"boot", L"perflogs", L"config.msi"}) {
                protected_roots.push_back(base + L"\\" + name);
            }
            // 旧版系统/兼容联接：即使最终路径解析失败也必须拒绝。
            for (const wchar_t* name : {L"users\\all users", L"users\\default",
                                         L"users\\default user", L"documents and settings"}) {
                protected_roots.push_back(base + L"\\" + name);
            }
        }
    }
    const std::vector<std::wstring> fixed_roots = {
        L"c:\\windows", L"c:\\windows.old", L"c:\\program files", L"c:\\program files (x86)",
        L"c:\\programdata", L"c:\\$recycle.bin", L"c:\\system volume information",
        L"c:\\recovery", L"c:\\boot", L"c:\\perflogs", L"c:\\config.msi",
        L"c:\\users\\all users", L"c:\\users\\default", L"c:\\users\\default user",
        L"c:\\documents and settings"
    };
    protected_roots.insert(protected_roots.end(), fixed_roots.begin(), fixed_roots.end());
    for (const auto& root : protected_roots) {
        if (key == root || key.rfind(root + L"\\", 0) == 0) {
            return true;
        }
    }
    return false;
}

bool ValidateTrustedToolPath(const std::wstring& tool_path,
                             const std::wstring& expected_name,
                             std::wstring* error) {
    auto fail = [&](const std::wstring& message) {
        if (error) {
            *error = message;
        }
        return false;
    };
    if (tool_path.empty()) {
        return fail(L"工具路径为空");
    }
    const fs::path path(tool_path);
    if (!path.is_absolute()) {
        return fail(L"工具路径必须是绝对路径");
    }
    const std::wstring normalized = NormalizeAbsolute(path);
    if (!IEquals(FileNameOf(normalized), expected_name)) {
        return fail(L"工具文件名必须是 " + expected_name);
    }
    const std::wstring key = PathKey(normalized);
    const std::vector<std::wstring> roots = TrustedToolRoots();
    bool under_trusted_root = false;
    for (const auto& root : roots) {
        if (key == root || key.rfind(root + L"\\", 0) == 0) {
            under_trusted_root = true;
            break;
        }
    }
    if (!under_trusted_root) {
        return fail(L"工具必须位于安装目录 resources\\engine\\tools 内");
    }
    if (!FileExists(normalized) || !IsRegularFile(normalized)) {
        return fail(L"工具文件不存在或不是普通文件：" + normalized);
    }
    // 拒绝重解析点，防止用符号链接/联接把工具目录内的文件名指向任意可执行文件。
    if (IsReparsePoint(normalized)) {
        return fail(L"工具文件不能是符号链接或联接点");
    }
    if (!IsToolDirectorySecure(path.parent_path(), error)) {
        return false;
    }
    // 工具身份只认内置 SHA-256 基线；不接受任意受信任 CA 的签名回退。
    const std::wstring hash = ToLower(Sha256File(normalized));
    const wchar_t* baseline = KnownHashFor(FileNameOf(normalized));
    if (baseline == nullptr || hash.empty() || hash != baseline) {
        return fail(L"工具未通过内置 SHA-256 基线校验（实际 " +
                    (hash.empty() ? std::wstring(L"<读取失败>") : hash) + L"）：" + normalized);
    }
    if (!ValidateToolDependencies(normalized, expected_name, error)) {
        return false;
    }
    return true;
}

bool VerifyTrustedToolForExecution(const std::wstring& tool_path,
                                   const std::wstring& expected_name,
                                   std::wstring* error) {
    struct CacheEntry {
        uint64_t size = 0;
        int64_t mtime = 0;
        uint64_t dep_size = 0;
        int64_t dep_mtime = 0;
        bool valid = false;
        std::wstring error;
    };
    static std::mutex cache_mutex;
    static std::map<std::wstring, CacheEntry> cache;
    const std::wstring key = PathKey(fs::path(tool_path)) + L"|" + ToLower(expected_name);
    uint64_t size = 0;
    int64_t mtime = 0;
    if (!GetFileStat(fs::path(tool_path), size, mtime)) {
        if (error) *error = L"归档工具不存在：" + tool_path;
        return false;
    }
    uint64_t dep_size = 0;
    int64_t dep_mtime = 0;
    bool has_dep = false;
    if (IEquals(expected_name, L"7z.exe")) {
        const fs::path dll = fs::path(tool_path).parent_path() / L"7z.dll";
        has_dep = GetFileStat(dll, dep_size, dep_mtime);
    }
    {
        std::lock_guard<std::mutex> lock(cache_mutex);
        const auto found = cache.find(key);
        if (found != cache.end() && found->second.size == size &&
            found->second.mtime == mtime && found->second.dep_size == dep_size &&
            found->second.dep_mtime == dep_mtime) {
            if (error) *error = found->second.error;
            return found->second.valid;
        }
    }
    std::wstring validation_error;
    const bool valid = ValidateTrustedToolPath(tool_path, expected_name, &validation_error);
    {
        std::lock_guard<std::mutex> lock(cache_mutex);
        CacheEntry& entry = cache[key];
        entry.size = size;
        entry.mtime = mtime;
        entry.dep_size = dep_size;
        entry.dep_mtime = dep_mtime;
        entry.valid = valid;
        entry.error = validation_error;
    }
    if (!valid && !has_dep && IEquals(expected_name, L"7z.exe")) {
        if (error) *error = L"7z.dll 缺失或无法读取：" + tool_path;
        return false;
    }
    if (error) *error = validation_error;
    return valid;
}


ConfigStore::ConfigStore(const std::wstring& data_dir) : data_dir_(data_dir) {
    EnsureDirectory(data_dir_);
    // 1.0.23：服务以 LocalSystem 运行时，先把 data/config.json 与安装目录内的
    // tools 收紧为 SYSTEM/Administrators 专属，再读取配置/校验工具。这样即使
    // 安装器把 data 的 Modify 授予了安装时交互用户（P0-2），也不会被采信。
    if (IsProcessSystem()) {
        std::wstring harden_error;
        if (!HardenServiceDataAcl(data_dir_, &harden_error)) {
            Logger::Instance().Warn("[security] 服务数据目录 ACL 加固失败，将进入安全模式：" +
                                    Utf8(harden_error));
        }
        HardenPackagedToolRoots();
    }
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

bool ConfigStore::LoadTrustedState(std::wstring* error) {
    if (!IsProcessSystem()) {
        // 本地/便携模式：配置属于当前运行用户，按原有语义采信。
        config_trusted_ = true;
        return true;
    }
    const fs::path root(data_dir_);
    std::wstring reason;
    if (IsReparsePoint(root)) {
        config_trusted_ = false;
        if (error) *error = L"服务数据目录是符号链接/联接点";
        return false;
    }
    if (!IsAclPrivilegedOnly(root, true, &reason)) {
        config_trusted_ = false;
        if (error) *error = reason;
        return false;
    }
    const fs::path config_path(ConfigPath());
    if (PathExists(config_path) && !IsAclPrivilegedOnly(config_path, false, &reason)) {
        config_trusted_ = false;
        if (error) *error = reason;
        return false;
    }
    config_trusted_ = true;
    return true;
}

void ConfigStore::SanitizeStartupPaths() {
    const bool system_context = IsProcessSystem();
    const std::wstring base = DefaultRoot();
    const std::string default_source = Utf8(fs::path(Join(base, L"Source")));
    const std::string default_output = Utf8(fs::path(Join(base, L"Output")));
    auto sanitize = [&](std::string& field, bool is_source) {
        const std::wstring raw = Wide(field);
        std::wstring final_path;
        std::wstring reason;
        if (raw.empty() ||
            !CanonicalizePathForPolicy(raw, true, !system_context, &final_path, &reason)) {
            Logger::Instance().Warn("[security] 忽略无效的启动目录配置（" +
                                    (is_source ? std::string("sourceDir") : std::string("outputDir")) +
                                    "）：" + Utf8(field) + "；" + Utf8(reason));
            field = is_source ? default_source : default_output;
            return;
        }
        const std::wstring key = PathKey(final_path);
        if (system_context) {
            std::wstring reparse;
            if (HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(raw)), &reparse)) {
                Logger::Instance().Warn("[security] 启动目录包含符号链接/联接点，已重置：" +
                                        Utf8(raw) + "；组件=" + Utf8(reparse));
                field = is_source ? default_source : default_output;
                return;
            }
        }
        if (IsProtectedSystemPath(key) ||
            key == PathKey(VolumeRootOf(final_path)) ||
            (system_context && IsOtherUserProfilePath(key))) {
            Logger::Instance().Warn("[security] 启动目录位于受保护位置，已重置：" + Utf8(raw));
            field = is_source ? default_source : default_output;
            return;
        }
        field = Utf8(final_path);
    };
    sanitize(config_.source_dir, true);
    sanitize(config_.output_dir, false);
}

bool ConfigStore::Load(std::wstring* error) {
    const std::wstring path = ConfigPath();
    std::wstring trust_error;
    const bool trusted = LoadTrustedState(&trust_error);
    if (!trusted) {
        Logger::Instance().Warn(
            "[security] 服务配置目录/文件可被非特权用户改写，已进入安全模式："
            "忽略 sourceDir/outputDir/webToken/webAllowPathJobs/autoStartWatch，"
            "Web 控制台默认关闭。原因：" + Utf8(trust_error));
    }
    if (!PathExists(path)) {
        // 新配置：路径任务默认关闭，并写入 configured 标记，后续不会被旧默认值“反迁移”。
        config_.web_allow_path_jobs = false;
        config_.web_allow_path_jobs_configured = true;
        if (!trusted) {
            config_.auto_start_watch = false;
            config_.web_enabled = false;
            config_.web_token.clear();
        }
        if (!Save(error)) {
            return false;
        }
        if (IsProcessSystem()) {
            std::wstring harden_error;
            if (!HardenPrivilegedAcl(fs::path(path), false, &harden_error)) {
                Logger::Instance().Warn("[security] 新配置 ACL 加固失败：" + Utf8(harden_error));
            }
            config_trusted_ = LoadTrustedState(&harden_error);
            if (!config_trusted_) {
                Logger::Instance().Warn("[security] 新配置仍可被非特权用户改写，安全模式生效：" +
                                        Utf8(harden_error));
            }
        } else {
            config_trusted_ = true;
        }
        return true;
    }
    std::ifstream input(path, std::ios::binary);
    if (!input.is_open()) {
        if (error) *error = L"无法读取配置文件";
        return false;
    }
    try {
        Json value;
        input >> value;
        // 用户可写配置里的策略字段一律不采信（P0-2 / 红队用例 3）：
        // sourceDir/outputDir/autoStartWatch/webToken/webAllowPathJobs 都可能
        // 被普通用户注入，进而让 SYSTEM 自动监控任意路径或以已知令牌驱动 Web。
        config_.source_dir = trusted ? GetString(value, "sourceDir", config_.source_dir)
                                     : config_.source_dir;
        config_.output_dir = trusted ? GetString(value, "outputDir", config_.output_dir)
                                     : config_.output_dir;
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
        config_.temp_dir = GetString(value, "tempDir", config_.temp_dir);
        if (trusted) {
            config_.archive_tool = GetString(value, "archiveTool", config_.archive_tool);
            config_.rar_tool = GetString(value, "rarTool", config_.rar_tool);
        } else {
            config_.archive_tool.clear();
            config_.rar_tool.clear();
        }
        if (trusted && value.contains("autoStartWatch")) {
            // 显式 false 必须生效，不能因为缺少 configured 标记又强制改回 true。
            config_.auto_start_watch = GetBool(value, "autoStartWatch", true);
            config_.auto_start_watch_configured = true;
        } else if (trusted) {
            config_.auto_start_watch_configured = GetBool(value, "autoStartWatchConfigured", false);
            if (!config_.auto_start_watch_configured) {
                config_.auto_start_watch = true;
            }
        } else {
            config_.auto_start_watch = false;
            config_.auto_start_watch_configured = true;
        }
        config_.launch_at_login = GetBool(value, "launchAtLogin", config_.launch_at_login);
        config_.minimize_to_tray = GetBool(value, "minimizeToTray", config_.minimize_to_tray);
        config_.close_to_tray = GetBool(value, "closeToTray", config_.close_to_tray);
        config_.context_menu = GetBool(value, "contextMenu", config_.context_menu);
        config_.context_menu_copy = GetBool(value, "contextMenuCopy", config_.context_menu_copy);
        config_.log_debug = GetBool(value, "logDebug", config_.log_debug);
        config_.theme = GetString(value, "theme", config_.theme);
        config_.web_enabled = trusted ? GetBool(value, "webEnabled", config_.web_enabled) : false;
        config_.web_port = GetInt(value, "webPort", config_.web_port);
        config_.web_bind = GetString(value, "webBind", config_.web_bind);
        config_.web_token = trusted ? GetString(value, "webToken", config_.web_token) : std::string();
        config_.web_max_upload_mb = GetInt(value, "webMaxUploadMb", config_.web_max_upload_mb);
        bool needs_persist = false;
        // 1.0.22 安全迁移：旧版本默认 webAllowPathJobs=true 并把它写进了 config.json。
        // 仅当配置显式带 webAllowPathJobsConfigured=true（新版本或管理员显式开启）
        // 时才采信 webAllowPathJobs；否则一律关闭并回写迁移结果。
        const bool stored_path_jobs = trusted && GetBool(value, "webAllowPathJobs", false);
        const bool path_jobs_configured = trusted && GetBool(value, "webAllowPathJobsConfigured", false);
        if (path_jobs_configured) {
            config_.web_allow_path_jobs = stored_path_jobs;
            config_.web_allow_path_jobs_configured = true;
        } else {
            config_.web_allow_path_jobs = false;
            config_.web_allow_path_jobs_configured = true;
            if (trusted) {
                needs_persist = true;
            }
            if (stored_path_jobs) {
                Logger::Instance().Warn(
                    "[security] 旧配置的 webAllowPathJobs=true 已按 1.0.22 安全基线迁移为 false；"
                    "如确需 Web 路径任务，请由管理员重新开启");
            }
        }
        // 1.0.22 安全基线：config.json 中被篡改/注入的 archiveTool/rarTool 不得生效。
        auto sanitize_tool = [&](const char* key, std::string& field, const wchar_t* expected) {
            if (field.empty()) {
                return;
            }
            std::wstring reason;
            if (!ValidateTrustedToolPath(Wide(field), expected, &reason)) {
                Logger::Instance().Warn(std::string("[security] 忽略不可信的 ") + key +
                                        " 配置：" + Utf8(reason));
                field.clear();
                needs_persist = true;
            }
        };
        sanitize_tool("archiveTool", config_.archive_tool, L"7z.exe");
        sanitize_tool("rarTool", config_.rar_tool, L"Rar.exe");
        config_.trusted_reader_enabled = false;
        Clamp();
        SanitizeStartupPaths();
        DetectTools();
        if (trusted && needs_persist) {
            std::wstring save_error;
            if (!Save(&save_error)) {
                Logger::Instance().Warn("[security] 安全迁移结果未能写回配置：" +
                                        Utf8(save_error));
            }
        }
        config_trusted_ = trusted;
        return true;
    } catch (const std::exception& ex) {
        if (error) *error = L"配置文件格式错误：" + Wide(ex.what());
        return false;
    }
}

bool ConfigStore::Save(std::wstring* error) const {
    try {
        if (IsProcessSystem()) {
            // 服务配置只能写入 SYSTEM/Administrators 专属目录；否则用户可预置
            // config.json.tmp 联接点，让 SYSTEM 的写入落到任意文件（P0-2）。
            std::wstring reason;
            if (!IsAclPrivilegedOnly(fs::path(data_dir_), true, &reason)) {
                if (error) *error = L"拒绝写入不安全的服务配置目录：" + reason;
                return false;
            }
            const std::wstring temp_probe = ConfigPath() + L".tmp";
            if (PathExists(temp_probe) && IsReparsePoint(temp_probe)) {
                if (error) *error = L"拒绝写入符号链接/联接点配置临时文件";
                return false;
            }
        }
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
        // 工具路径在修改任何字段之前先做完整校验，避免“部分应用”留下半更新状态。
        std::string next_archive_tool = config_.archive_tool;
        std::string next_rar_tool = config_.rar_tool;
        if (patch.contains("archiveTool") && patch["archiveTool"].is_string()) {
            next_archive_tool = patch["archiveTool"].get<std::string>();
        }
        if (patch.contains("rarTool") && patch["rarTool"].is_string()) {
            next_rar_tool = patch["rarTool"].get<std::string>();
        }
        if (next_archive_tool != config_.archive_tool && !next_archive_tool.empty()) {
            std::wstring reason;
            if (!ValidateTrustedToolPath(Wide(next_archive_tool), L"7z.exe", &reason)) {
                if (error) *error = L"归档工具不受信任：" + reason;
                return;
            }
        }
        if (next_rar_tool != config_.rar_tool && !next_rar_tool.empty()) {
            std::wstring reason;
            if (!ValidateTrustedToolPath(Wide(next_rar_tool), L"Rar.exe", &reason)) {
                if (error) *error = L"归档工具不受信任：" + reason;
                return;
            }
        }
        if (patch.contains("tempDir") && patch["tempDir"].is_string()) {
            const std::string next_temp = patch["tempDir"].get<std::string>();
            if (!next_temp.empty() && !fs::path(Wide(next_temp)).is_absolute()) {
                if (error) *error = L"临时目录必须是绝对路径";
                return;
            }
        }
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
        if (patch.contains("webAllowPathJobs")) {
            config_.web_allow_path_jobs = GetBool(patch, "webAllowPathJobs", config_.web_allow_path_jobs);
            // 显式开启/关闭后写标记，后续 Load 不再按“旧默认值”迁移。
            config_.web_allow_path_jobs_configured = true;
        }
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
    value["webAllowPathJobsConfigured"] = config.web_allow_path_jobs_configured;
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
    // 1.0.22 安全基线：只接受安装目录内受信任工具目录中的、通过哈希/签名校验的
    // 7z.exe / Rar.exe。不再回退到 C:\Program Files、D:\Program Files 等
    // 任意用户可控制位置（那会把 SYSTEM 服务变成任意程序启动器）。
    const std::wstring module_dir = GetModuleDirectory();
    auto first_trusted = [&](const std::wstring& expected, const std::string& configured) -> std::wstring {
        std::vector<std::wstring> candidates;
        if (!configured.empty()) {
            candidates.push_back(Wide(configured));
        }
        candidates.push_back(Join(module_dir, L"tools\\" + expected));
        candidates.push_back(Join(module_dir, L"..\\tools\\" + expected));
        candidates.push_back(Join(module_dir, L"..\\..\\tools\\" + expected));
        for (const auto& candidate : candidates) {
            if (candidate.empty()) {
                continue;
            }
            const std::wstring normalized = NormalizeAbsolute(candidate);
            std::wstring reason;
            if (ValidateTrustedToolPath(normalized, expected, &reason)) {
                return normalized;
            }
            if (!configured.empty() && IEquals(normalized, NormalizeAbsolute(Wide(configured)))) {
                Logger::Instance().Warn("[security] 配置的归档工具不可信，已忽略：" +
                                        Utf8(reason));
            }
        }
        return {};
    };

    config_.resolved_7z = Utf8(fs::path(first_trusted(L"7z.exe", config_.archive_tool)));
    config_.resolved_rar = Utf8(fs::path(first_trusted(L"Rar.exe", config_.rar_tool)));
    if (config_.resolved_7z.empty() && !config_.archive_tool.empty()) {
        config_.archive_tool.clear();
    }
    if (config_.resolved_rar.empty() && !config_.rar_tool.empty()) {
        config_.rar_tool.clear();
    }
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
                           std::wstring* error,
                           bool system_context) const {
    if (source.empty()) {
        if (error) *error = L"请选择源路径";
        return false;
    }
    std::wstring source_final;
    std::wstring reason;
    if (!CanonicalizePathForPolicy(source, false, !system_context, &source_final, &reason)) {
        if (error) *error = reason;
        return false;
    }
    if (system_context) {
        std::wstring reparse;
        if (HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(source)), &reparse)) {
            if (error) *error = L"源路径包含符号链接/联接点：" + reparse;
            return false;
        }
    }
    if (!PathExists(source_final)) {
        if (error) *error = L"源路径不存在：" + source_final;
        return false;
    }
    const std::wstring source_key = PathKey(source_final);
    const std::wstring data_key = PathKey(data_dir_);
    auto under_data_dir = [&](const std::wstring& key) {
        return key == data_key ||
               (key.size() > data_key.size() && key.compare(0, data_key.size(), data_key) == 0 &&
                key[data_key.size()] == L'\\');
    };
    const std::wstring system_drive = ToLower(GetKnownFolder(FOLDERID_Windows).substr(0, 3));
    const std::wstring source_root = ToLower(VolumeRootOf(source_final));
    if (DirectoryExists(source_final) &&
        source_key == ToLower(NormalizeAbsolute(source_root))) {
        if (!system_drive.empty() && source_root == system_drive) {
            if (error) *error = L"禁止处理 Windows 系统盘根目录";
            return false;
        }
        if (!config_.allow_volume_root) {
            if (error) *error = L"整盘处理默认关闭，请在设置中开启“允许整盘/卷根目录”";
            return false;
        }
    }
    if (IsProtectedSystemPath(source_key) && !under_data_dir(source_key)) {
        if (error) *error = L"禁止处理受保护的系统目录：" + source_final;
        return false;
    }
    if (system_context && IsOtherUserProfilePath(source_key)) {
        if (error) *error = L"服务自动监控不能处理其他用户的 Profile：" + source_final;
        return false;
    }
    if (inplace) {
        return true;
    }
    if (output.empty()) {
        if (error) *error = L"请选择输出目录";
        return false;
    }
    std::wstring output_final;
    if (!CanonicalizePathForPolicy(output, true, !system_context, &output_final, &reason)) {
        if (error) *error = reason;
        return false;
    }
    if (system_context) {
        std::wstring reparse;
        if (HasReparsePointComponent(NormalizeAbsolute(StripExtendedPrefix(output)), &reparse)) {
            if (error) *error = L"输出路径包含符号链接/联接点：" + reparse;
            return false;
        }
    }
    const std::wstring output_key = PathKey(output_final);
    if (source_key == output_key) {
        if (error) *error = L"输出目录不能与源路径相同";
        return false;
    }
    if (DirectoryExists(source_final) && IsSubPath(output_final, source_final)) {
        if (error) *error = L"输出目录不能位于源目录内部，否则会造成递归处理";
        return false;
    }
    if (IsProtectedSystemPath(output_key) && !under_data_dir(output_key)) {
        if (error) *error = L"输出目录不能位于系统保护目录：" + output_final;
        return false;
    }
    if (system_context && IsOtherUserProfilePath(output_key)) {
        if (error) *error = L"服务输出目录不能位于其他用户的 Profile：" + output_final;
        return false;
    }
    return true;
}

} // namespace fu
