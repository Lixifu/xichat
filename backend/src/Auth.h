#pragma once

#include <drogon/HttpRequest.h>
#include <cstdint>
#include <optional>
#include <string>
#include <vector>

namespace xichat
{
struct Claims
{
    int64_t userId{};
    std::string username;
    std::string scope{"user"};
};

class Auth
{
  public:
    static std::string hashPassword(const std::string &password);
    static bool verifyPassword(const std::string &password, const std::string &encoded);
    static std::string createAccessToken(int64_t userId,
                                         const std::string &username,
                                         int64_t lifetimeSeconds = 12 * 60 * 60);
    static std::string createAdminAccessToken(int64_t userId,
                                              const std::string &username,
                                              int64_t lifetimeSeconds = 60 * 60);
    static std::optional<Claims> verifyAccessToken(const std::string &token);
    static std::optional<Claims> verifyAdminAccessToken(const std::string &token);
    static std::optional<Claims> fromRequest(const drogon::HttpRequestPtr &request);
    static std::optional<Claims> fromAdminRequest(const drogon::HttpRequestPtr &request);
    static std::string randomToken(size_t byteCount = 32);
    static std::string sha256Hex(const std::string &value);
    static std::string base64Url(const unsigned char *data, size_t size);

  private:
    static std::string createScopedAccessToken(int64_t userId,
                                               const std::string &username,
                                               int64_t lifetimeSeconds,
                                               const std::string &scope,
                                               const std::string &secret);
    static std::optional<Claims> verifyScopedAccessToken(const std::string &token,
                                                        const std::string &expectedScope,
                                                        const std::string &secret);
    static std::vector<unsigned char> base64UrlDecode(const std::string &value);
};
}  // namespace xichat
