#include "resume_store.h"
#include "util.h"

#include <array>
#include <vector>

namespace fu {

namespace {
constexpr char kMagic[8] = {'F', 'U', 'R', 'E', 'S', '0', '0', '1'};
} // namespace

ResumeStore::ResumeStore(const std::wstring& data_dir,
                         const std::string& mode,
                         const std::wstring& source,
                         const std::wstring& output,
                         bool reset)
    : path_(BuildPath(data_dir, mode, source, output)) {
    const fs::path parent = fs::path(path_).parent_path();
    EnsureDirectory(parent);
    if (reset) {
        DeleteFileNative(path_);
    }
    LoadFromDisk();
    file_.open(path_, std::ios::binary | std::ios::app);
}

ResumeStore::~ResumeStore() {
    Flush();
    if (file_.is_open()) {
        file_.close();
    }
}

std::wstring ResumeStore::BuildPath(const std::wstring& data_dir,
                                    const std::string& mode,
                                    const std::wstring& source,
                                    const std::wstring& output) const {
    std::string seed = mode;
    seed += "|";
    seed += Utf8(PathKey(source));
    seed += "|";
    seed += Utf8(PathKey(output));
    const uint64_t key = Fnv1a64(seed);
    wchar_t name[40]{};
    std::swprintf(name, 40, L"%016llx.bin", static_cast<unsigned long long>(key));
    return Join(Join(data_dir, L"resume"), name);
}

void ResumeStore::LoadFromDisk() {
    std::lock_guard<std::mutex> lock(mutex_);
    loaded_ = true;
    HANDLE file = CreateFileW(ExtendedPath(path_).c_str(), GENERIC_READ,
                              FILE_SHARE_READ | FILE_SHARE_WRITE,
                              nullptr, OPEN_EXISTING, FILE_ATTRIBUTE_NORMAL, nullptr);
    if (file == INVALID_HANDLE_VALUE) {
        return;
    }
    LARGE_INTEGER size{};
    if (!GetFileSizeEx(file, &size) || size.QuadPart < 8) {
        CloseHandle(file);
        return;
    }
    std::array<char, 8> magic{};
    DWORD read = 0;
    ReadFile(file, magic.data(), 8, &read, nullptr);
    if (read != 8 || std::memcmp(magic.data(), kMagic, 8) != 0) {
        CloseHandle(file);
        return;
    }
    const uint64_t count = static_cast<uint64_t>(size.QuadPart - 8) / 8;
    hashes_.reserve(static_cast<size_t>(std::min<uint64_t>(count, 40000000ULL)));
    std::array<uint64_t, 8192> buffer{};
    while (true) {
        DWORD bytes = 0;
        if (!ReadFile(file, buffer.data(), static_cast<DWORD>(buffer.size() * sizeof(uint64_t)), &bytes, nullptr) ||
            bytes < sizeof(uint64_t)) {
            break;
        }
        const size_t items = bytes / sizeof(uint64_t);
        for (size_t index = 0; index < items; ++index) {
            hashes_.insert(buffer[index]);
        }
        if (bytes < sizeof(uint64_t) * buffer.size()) {
            break;
        }
    }
    CloseHandle(file);
}

size_t ResumeStore::Count() const {
    std::lock_guard<std::mutex> lock(mutex_);
    return hashes_.size();
}

bool ResumeStore::Contains(uint64_t hash) const {
    std::lock_guard<std::mutex> lock(mutex_);
    return hashes_.find(hash) != hashes_.end();
}

void ResumeStore::Add(uint64_t hash) {
    std::lock_guard<std::mutex> lock(mutex_);
    const auto result = hashes_.insert(hash);
    if (!result.second) {
        return;
    }
    dirty_ = true;
    ++pending_writes_;
    if (file_.is_open()) {
        // 第一页写入魔数，之后只追加 8 字节哈希。
        if (hashes_.size() == 1) {
            file_.write(kMagic, 8);
        }
        file_.write(reinterpret_cast<const char*>(&hash), sizeof(hash));
        if (pending_writes_ >= 128) {
            file_.flush();
            pending_writes_ = 0;
        }
    }
}

void ResumeStore::Flush() {
    std::lock_guard<std::mutex> lock(mutex_);
    if (file_.is_open() && dirty_) {
        file_.flush();
        dirty_ = false;
        pending_writes_ = 0;
    }
}

} // namespace fu
