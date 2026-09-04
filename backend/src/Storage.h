#pragma once

#include <functional>
#include <cstdint>
#include <string>
#include <vector>

namespace xichat
{
struct UploadResult
{
    bool ok{};
    std::string key;
    std::string error;
};

struct PresignedUploadResult
{
    bool ok{};
    std::string key;
    std::string uploadUrl;
    std::string error;
};

struct StorageObject
{
    std::string key;
    std::string lastModified;
    std::string etag;
    int64_t size{};
};

struct StorageListResult
{
    bool ok{};
    std::vector<StorageObject> objects;
    std::string nextContinuationToken;
    std::string error;
};

struct StorageDeleteResult
{
    bool ok{};
    std::string error;
};

class Storage
{
  public:
    using Callback = std::function<void(UploadResult)>;
    using HealthCallback = std::function<void(bool)>;
    using ListCallback = std::function<void(StorageListResult)>;
    using DeleteCallback = std::function<void(StorageDeleteResult)>;
    static Storage &instance();
    void upload(std::string body, const std::string &mimeType, Callback callback);
    PresignedUploadResult presignUpload(const std::string &mimeType,
                                        int expiresSeconds = 300) const;
    void list(const std::string &prefix,
              const std::string &continuationToken,
              int maxKeys,
              ListCallback callback);
    void remove(const std::string &key, DeleteCallback callback);
    void health(HealthCallback callback);
    static bool allowedMime(const std::string &mimeType);
    static std::string extensionFor(const std::string &mimeType);

  private:
    Storage();
    std::string sign(const std::string &method,
                     const std::string &path,
                     const std::string &payloadHash,
                     const std::string &amzDate,
                     const std::string &shortDate,
                     const std::string &canonicalQuery = "") const;
    std::string endpoint_;
    std::string host_;
    std::string accessKey_;
    std::string secretKey_;
    std::string bucket_;
    std::string region_;
};
}  // namespace xichat
