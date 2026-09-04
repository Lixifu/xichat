#include "Auth.h"
#include "Argon2Compat.h"
#include "Common.h"

#include <json/json.h>
#include <openssl/crypto.h>
#include <openssl/evp.h>
#include <openssl/hmac.h>
#include <openssl/rand.h>
#include <openssl/sha.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <iomanip>
#include <sstream>
#include <stdexcept>

namespace xichat
{
std::string Auth::base64Url(const unsigned char *data, size_t size)
{
    std::string encoded(4 * ((size + 2) / 3), '\0');
    const int length = EVP_EncodeBlock(reinterpret_cast<unsigned char *>(encoded.data()), data, static_cast<int>(size));
    encoded.resize(static_cast<size_t>(length));
    while (!encoded.empty() && encoded.back() == '=')
        encoded.pop_back();
    for (auto &character : encoded)
    {
        if (character == '+') character = '-';
        else if (character == '/') character = '_';
    }
    return encoded;
}

std::vector<unsigned char> Auth::base64UrlDecode(const std::string &value)
{
    std::string padded = value;
    for (auto &character : padded)
    {
        if (character == '-') character = '+';
        else if (character == '_') character = '/';
    }
    while (padded.size() % 4) padded.push_back('=');
    std::vector<unsigned char> decoded((padded.size() / 4) * 3 + 1);
    const int length = EVP_DecodeBlock(decoded.data(),
                                       reinterpret_cast<const unsigned char *>(padded.data()),
                                       static_cast<int>(padded.size()));
    if (length < 0) return {};
    size_t padding = 0;
    if (!padded.empty() && padded.back() == '=') ++padding;
    if (padded.size() > 1 && padded[padded.size() - 2] == '=') ++padding;
    decoded.resize(static_cast<size_t>(length) - padding);
    return decoded;
}

std::string Auth::randomToken(size_t byteCount)
{
    std::vector<unsigned char> bytes(byteCount);
    if (RAND_bytes(bytes.data(), static_cast<int>(bytes.size())) != 1)
        throw std::runtime_error("secure random generator failed");
    return base64Url(bytes.data(), bytes.size());
}

std::string Auth::sha256Hex(const std::string &value)
{
    std::array<unsigned char, SHA256_DIGEST_LENGTH> digest{};
    SHA256(reinterpret_cast<const unsigned char *>(value.data()), value.size(), digest.data());
    std::ostringstream output;
    output << std::hex << std::setfill('0');
    for (auto byte : digest) output << std::setw(2) << static_cast<int>(byte);
    return output.str();
}

std::string Auth::hashPassword(const std::string &password)
{
    std::array<unsigned char, 16> salt{};
    if (RAND_bytes(salt.data(), static_cast<int>(salt.size())) != 1)
        throw std::runtime_error("secure random generator failed");
    std::array<char, 256> encoded{};
    constexpr uint32_t iterations = 2;
    constexpr uint32_t memoryKiB = 19456;
    constexpr uint32_t lanes = 1;
    constexpr size_t hashLength = 32;
    const int result = argon2id_hash_encoded(iterations,
                                             memoryKiB,
                                             lanes,
                                             password.data(),
                                             password.size(),
                                             salt.data(),
                                             salt.size(),
                                             hashLength,
                                             encoded.data(),
                                             encoded.size());
    if (result != 0)
        throw std::runtime_error(argon2_error_message(result));
    return encoded.data();
}

bool Auth::verifyPassword(const std::string &password, const std::string &encoded)
{
    return argon2id_verify(encoded.c_str(), password.data(), password.size()) == 0;
}

std::string Auth::createAccessToken(int64_t userId,
                                    const std::string &username,
                                    int64_t lifetimeSeconds)
{
    return createScopedAccessToken(userId, username, lifetimeSeconds, "user", env("JWT_SECRET"));
}

std::string Auth::createAdminAccessToken(int64_t userId,
                                         const std::string &username,
                                         int64_t lifetimeSeconds)
{
    return createScopedAccessToken(userId, username, lifetimeSeconds, "admin", env("ADMIN_JWT_SECRET"));
}

std::string Auth::createScopedAccessToken(int64_t userId,
                                          const std::string &username,
                                          int64_t lifetimeSeconds,
                                          const std::string &scope,
                                          const std::string &secret)
{
    Json::Value header;
    header["alg"] = "HS256";
    header["typ"] = "JWT";
    Json::Value payload;
    payload["sub"] = std::to_string(userId);
    payload["username"] = username;
    payload["scope"] = scope;
    payload["iat"] = static_cast<Json::Int64>(std::chrono::system_clock::to_time_t(std::chrono::system_clock::now()));
    lifetimeSeconds = std::clamp<int64_t>(lifetimeSeconds, 60, 12 * 60 * 60);
    payload["exp"] = payload["iat"].asInt64() + lifetimeSeconds;

    const auto headerText = jsonText(header);
    const auto payloadText = jsonText(payload);
    const auto encodedHeader = base64Url(reinterpret_cast<const unsigned char *>(headerText.data()), headerText.size());
    const auto encodedPayload = base64Url(reinterpret_cast<const unsigned char *>(payloadText.data()), payloadText.size());
    const auto signingInput = encodedHeader + "." + encodedPayload;
    unsigned int digestLength = 0;
    std::array<unsigned char, EVP_MAX_MD_SIZE> digest{};
    HMAC(EVP_sha256(), secret.data(), static_cast<int>(secret.size()),
         reinterpret_cast<const unsigned char *>(signingInput.data()), signingInput.size(), digest.data(), &digestLength);
    return signingInput + "." + base64Url(digest.data(), digestLength);
}

std::optional<Claims> Auth::verifyAccessToken(const std::string &token)
{
    return verifyScopedAccessToken(token, "user", env("JWT_SECRET"));
}

std::optional<Claims> Auth::verifyAdminAccessToken(const std::string &token)
{
    return verifyScopedAccessToken(token, "admin", env("ADMIN_JWT_SECRET"));
}

std::optional<Claims> Auth::verifyScopedAccessToken(const std::string &token,
                                                    const std::string &expectedScope,
                                                    const std::string &secret)
{
    const auto first = token.find('.');
    const auto second = token.find('.', first == std::string::npos ? 0 : first + 1);
    if (first == std::string::npos || second == std::string::npos || token.find('.', second + 1) != std::string::npos)
        return std::nullopt;

    const auto signingInput = token.substr(0, second);
    const auto receivedSignature = base64UrlDecode(token.substr(second + 1));
    unsigned int digestLength = 0;
    std::array<unsigned char, EVP_MAX_MD_SIZE> digest{};
    HMAC(EVP_sha256(), secret.data(), static_cast<int>(secret.size()),
         reinterpret_cast<const unsigned char *>(signingInput.data()), signingInput.size(), digest.data(), &digestLength);
    if (receivedSignature.size() != digestLength || CRYPTO_memcmp(receivedSignature.data(), digest.data(), digestLength) != 0)
        return std::nullopt;

    const auto decodedPayload = base64UrlDecode(token.substr(first + 1, second - first - 1));
    Json::Value payload;
    if (!parseJson(std::string(reinterpret_cast<const char *>(decodedPayload.data()), decodedPayload.size()), payload))
        return std::nullopt;
    const auto now = std::chrono::system_clock::to_time_t(std::chrono::system_clock::now());
    if (!payload.isMember("exp") || payload["exp"].asInt64() < now)
        return std::nullopt;
    try
    {
        Claims claims;
        claims.userId = std::stoll(payload["sub"].asString());
        claims.username = payload["username"].asString();
        claims.scope = payload.get("scope", "user").asString();
        if (claims.scope != expectedScope) return std::nullopt;
        if (claims.userId <= 0 || claims.username.empty()) return std::nullopt;
        return claims;
    }
    catch (...)
    {
        return std::nullopt;
    }
}

std::optional<Claims> Auth::fromRequest(const drogon::HttpRequestPtr &request)
{
    const auto header = request->getHeader("Authorization");
    constexpr std::string_view prefix = "Bearer ";
    if (header.size() <= prefix.size() || header.compare(0, prefix.size(), prefix) != 0)
        return std::nullopt;
    return verifyAccessToken(header.substr(prefix.size()));
}

std::optional<Claims> Auth::fromAdminRequest(const drogon::HttpRequestPtr &request)
{
    const auto header = request->getHeader("Authorization");
    constexpr std::string_view prefix = "Bearer ";
    if (header.size() <= prefix.size() || header.compare(0, prefix.size(), prefix) != 0)
        return std::nullopt;
    return verifyAdminAccessToken(header.substr(prefix.size()));
}
}  // namespace xichat
