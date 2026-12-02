#pragma once

#include <cstdint>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <string>
#include <unordered_set>

namespace fu {

class ResumeStore {
public:
    ResumeStore(const std::wstring& data_dir,
                const std::string& mode,
                const std::wstring& source,
                const std::wstring& output,
                bool reset);

    ~ResumeStore();

    bool Loaded() const { return loaded_; }
    size_t Count() const;
    bool Contains(uint64_t hash) const;
    void Add(uint64_t hash);
    void Flush();
    std::wstring Path() const { return path_; }

private:
    void LoadFromDisk();
    std::wstring BuildPath(const std::wstring& data_dir,
                           const std::string& mode,
                           const std::wstring& source,
                           const std::wstring& output) const;

    mutable std::mutex mutex_;
    std::unordered_set<uint64_t> hashes_;
    std::wstring path_;
    std::ofstream file_;
    bool loaded_ = false;
    bool dirty_ = false;
    size_t pending_writes_ = 0;
};

} // namespace fu
