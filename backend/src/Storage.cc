#include "Storage.h"
#include "Auth.h"
#include "Common.h"

#include <drogon/HttpClient.h>
#include <openssl/hmac.h>
#include <openssl/sha.h>
#include <algorithm>
#include <array>
#include <chrono>
#include <cctype>
#include <ctime>
#include <iomanip>
#include <map>
#include <memory>
#include <sstream>
#include <utility>
#include <vector>

namespace xichat
{
namespace
{
std::string sha256Hex(const std::string &value)
{
    std::array<unsigned char, SHA256_DIGEST_LENGTH> digest{};
    SHA256(reinterpret_cast<const unsigned char *>(value.data()), value.size(), digest.data());
    std::ostringstream output;
    output << std::hex << std::setfill('0');
    for (auto byte : digest) output << std::setw(2) << static_cast<int>(byte);
    return output.str();
}

std::vector<unsigned char> hmac(const std::vector<unsigned char> &key, const std::string &value)
{
    unsigned int length = 0;
    std::vector<unsigned char> output(EVP_MAX_MD_SIZE);
    HMAC(EVP_sha256(), key.data(), static_cast<int>(key.size()),
         reinterpret_cast<const unsigned char *>(value.data()), value.size(), output.data(), &length);
    output.resize(length);
    return output;
}

std::string hex(const std::vector<unsigned char> &value)
{
    std::ostringstream output;
    output << std::hex << std::setfill('0');
    for (auto byte : value) output << std::setw(2) << static_cast<int>(byte);
    return output.str();
}

std::pair<std::string, std::string> awsTimestamp()
{
    const auto now = std::chrono::system_clock::now();
    const auto nowTime = std::chrono::system_clock::to_time_t(now);
    std::tm utc{};
    gmtime_r(&nowTime, &utc);
    std::ostringstream longDate;
    std::ostringstream shortDate;
    longDate << std::put_time(&utc, "%Y%m%dT%H%M%SZ");
    shortDate << std::put_time(&utc, "%Y%m%d");
    return {longDate.str(), shortDate.str()};
}

std::string uriEncode(const std::string &value, bool preserveSlash = false)
{
    static constexpr char hexDigits[] = "0123456789ABCDEF";
    std::string encoded;
    encoded.reserve(value.size());
    for (const auto character : value)
    {
        const auto byte = static_cast<unsigned char>(character);
        const auto unreserved = std::isalnum(byte) || byte == '-' || byte == '_' || byte == '.' || byte == '~';
        if (unreserved || (preserveSlash && byte == '/'))
        {
            encoded.push_back(static_cast<char>(byte));
        }
        else
        {
            encoded.push_back('%');
            encoded.push_back(hexDigits[(byte >> 4) & 0x0f]);
            encoded.push_back(hexDigits[byte & 0x0f]);
        }
    }
    return encoded;
}

std::string xmlDecode(std::string value)
{
    static const std::vector<std::pair<std::string, std::string>> entities{
        {"&amp;", "&"}, {"&lt;", "<"}, {"&gt;", ">"},
        {"&quot;", "\""}, {"&apos;", "'"}};
    for (const auto &[encoded, decoded] : entities)
    {
        size_t position = 0;
        while ((position = value.find(encoded, position)) != std::string::npos)
        {
            value.replace(position, encoded.size(), decoded);
            position += decoded.size();
        }
    }
    return value;
}

std::string xmlValue(const std::string &xml, const std::string &tag)
{
    const auto opening = "<" + tag + ">";
    const auto closing = "</" + tag + ">";
    const auto start = xml.find(opening);
    if (start == std::string::npos) return {};
    const auto contentStart = start + opening.size();
    const auto end = xml.find(closing, contentStart);
    if (end == std::string::npos) return {};
    return xmlDecode(xml.substr(contentStart, end - contentStart));
}

bool safeObjectKey(const std::string &key)
{
    return !key.empty() && key.size() <= 1024 && key.front() != '/' &&
           key.find("..") == std::string::npos &&
           std::none_of(key.begin(), key.end(), [](unsigned char character) {
               return std::iscntrl(character);
           });
}

std::string newObjectKey(const std::string &mimeType)
{
    const auto now = std::chrono::system_clock::now();
    const auto nowTime = std::chrono::system_clock::to_time_t(now);
    std::tm utc{};
    gmtime_r(&nowTime, &utc);
    std::ostringstream prefix;
    prefix << std::put_time(&utc, "%Y/%m/");
    return prefix.str() + Auth::randomToken(18) + Storage::extensionFor(mimeType);
}
}  // namespace

Storage &Storage::instance()
{
    static Storage storage;
    return storage;
}

Storage::Storage()
    : endpoint_(env("MINIO_ENDPOINT", "http://minio:9000")),
      host_("minio:9000"),
      accessKey_(env("MINIO_ACCESS_KEY")),
      secretKey_(env("MINIO_SECRET_KEY")),
      bucket_(env("MINIO_BUCKET", "xichat")),
      region_(env("MINIO_REGION", "us-east-1"))
{
    const auto scheme = endpoint_.find("://");
    if (scheme != std::string::npos) host_ = endpoint_.substr(scheme + 3);
}

bool Storage::allowedMime(const std::string &mimeType)
{
    static const std::map<std::string, std::string> allowed = {
        {"image/jpeg", ".jpg"}, {"image/png", ".png"}, {"image/gif", ".gif"},
        {"image/webp", ".webp"}, {"application/pdf", ".pdf"}, {"text/plain", ".txt"},
        {"application/zip", ".zip"}, {"application/x-zip-compressed", ".zip"},
        {"application/msword", ".doc"},
        {"application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"}};
    return allowed.contains(mimeType);
}

std::string Storage::extensionFor(const std::string &mimeType)
{
    static const std::map<std::string, std::string> extensions = {
        {"image/jpeg", ".jpg"}, {"image/png", ".png"}, {"image/gif", ".gif"},
        {"image/webp", ".webp"}, {"application/pdf", ".pdf"}, {"text/plain", ".txt"},
        {"application/zip", ".zip"}, {"application/x-zip-compressed", ".zip"},
        {"application/msword", ".doc"},
        {"application/vnd.openxmlformats-officedocument.wordprocessingml.document", ".docx"}};
    const auto iterator = extensions.find(mimeType);
    return iterator == extensions.end() ? ".bin" : iterator->second;
}

std::string Storage::sign(const std::string &method,
                          const std::string &path,
                          const std::string &payloadHash,
                          const std::string &amzDate,
                          const std::string &shortDate,
                          const std::string &canonicalQuery) const
{
    const std::string signedHeaders = "host;x-amz-content-sha256;x-amz-date";
    const std::string canonicalHeaders = "host:" + host_ + "\n" +
                                         "x-amz-content-sha256:" + payloadHash + "\n" +
                                         "x-amz-date:" + amzDate + "\n";
    const std::string canonicalRequest = method + "\n" + path + "\n" + canonicalQuery + "\n" +
                                         canonicalHeaders + "\n" + signedHeaders + "\n" + payloadHash;
    const std::string scope = shortDate + "/" + region_ + "/s3/aws4_request";
    const std::string stringToSign = "AWS4-HMAC-SHA256\n" + amzDate + "\n" + scope + "\n" + sha256Hex(canonicalRequest);
    const std::string initial = "AWS4" + secretKey_;
    auto key = hmac(std::vector<unsigned char>(initial.begin(), initial.end()), shortDate);
    key = hmac(key, region_);
    key = hmac(key, "s3");
    key = hmac(key, "aws4_request");
    return "AWS4-HMAC-SHA256 Credential=" + accessKey_ + "/" + scope +
           ", SignedHeaders=" + signedHeaders + ", Signature=" + hex(hmac(key, stringToSign));
}

void Storage::upload(std::string body, const std::string &mimeType, Callback callback)
{
    const auto [longDate, shortDate] = awsTimestamp();
    const std::string key = newObjectKey(mimeType);
    const std::string path = "/" + bucket_ + "/" + key;
    const std::string payloadHash = sha256Hex(body);

    auto request = drogon::HttpRequest::newHttpRequest();
    request->setMethod(drogon::Put);
    request->setPath(path);
    request->setBody(std::move(body));
    request->setContentTypeCode(drogon::CT_APPLICATION_OCTET_STREAM);
    request->addHeader("Host", host_);
    request->addHeader("Content-Type", mimeType);
    request->addHeader("x-amz-date", longDate);
    request->addHeader("x-amz-content-sha256", payloadHash);
    request->addHeader("Authorization", sign("PUT", path, payloadHash, longDate, shortDate));

    auto client = drogon::HttpClient::newHttpClient(endpoint_);
    client->sendRequest(request, [callback = std::move(callback), key, client](drogon::ReqResult result, const drogon::HttpResponsePtr &response) mutable {
        if (result != drogon::ReqResult::Ok || !response || response->statusCode() < 200 || response->statusCode() >= 300)
        {
            callback({false, {}, "对象存储暂时不可用"});
            return;
        }
        callback({true, key, {}});
    }, 12.0);
}

PresignedUploadResult Storage::presignUpload(const std::string &mimeType,
                                              int expiresSeconds) const
{
    if (!allowedMime(mimeType) || accessKey_.empty() || secretKey_.empty() ||
        expiresSeconds < 1 || expiresSeconds > 900)
    {
        return {false, {}, {}, "无法创建文件上传地址"};
    }

    const auto [longDate, shortDate] = awsTimestamp();
    const auto key = newObjectKey(mimeType);
    const auto path = "/" + bucket_ + "/" + uriEncode(key, true);
    const auto scope = shortDate + "/" + region_ + "/s3/aws4_request";
    const auto signedHeaders = std::string("content-type;host");
    std::map<std::string, std::string> parameters{
        {"X-Amz-Algorithm", "AWS4-HMAC-SHA256"},
        {"X-Amz-Credential", accessKey_ + "/" + scope},
        {"X-Amz-Date", longDate},
        {"X-Amz-Expires", std::to_string(expiresSeconds)},
        {"X-Amz-SignedHeaders", signedHeaders}};

    std::string canonicalQuery;
    for (const auto &[name, value] : parameters)
    {
        if (!canonicalQuery.empty()) canonicalQuery += "&";
        canonicalQuery += uriEncode(name) + "=" + uriEncode(value);
    }
    const std::string canonicalHeaders =
        "content-type:" + mimeType + "\n" +
        "host:" + host_ + "\n";
    const std::string canonicalRequest =
        "PUT\n" + path + "\n" + canonicalQuery + "\n" +
        canonicalHeaders + "\n" + signedHeaders + "\nUNSIGNED-PAYLOAD";
    const std::string stringToSign =
        "AWS4-HMAC-SHA256\n" + longDate + "\n" + scope + "\n" +
        sha256Hex(canonicalRequest);
    const std::string initial = "AWS4" + secretKey_;
    auto signingKey = hmac(std::vector<unsigned char>(initial.begin(), initial.end()), shortDate);
    signingKey = hmac(signingKey, region_);
    signingKey = hmac(signingKey, "s3");
    signingKey = hmac(signingKey, "aws4_request");
    const auto signature = hex(hmac(signingKey, stringToSign));

    return {
        true,
        key,
        "/object-upload" + path + "?" + canonicalQuery +
            "&X-Amz-Signature=" + signature,
        {}};
}

void Storage::list(const std::string &prefix,
                   const std::string &continuationToken,
                   int maxKeys,
                   ListCallback callback)
{
    if (prefix.size() > 512 || continuationToken.size() > 2048)
    {
        callback({false, {}, {}, "对象存储分页参数无效"});
        return;
    }
    maxKeys = std::clamp(maxKeys, 1, 200);
    const auto [longDate, shortDate] = awsTimestamp();
    const std::string path = "/" + bucket_;
    std::map<std::string, std::string> parameters{
        {"list-type", "2"},
        {"max-keys", std::to_string(maxKeys)}};
    if (!prefix.empty()) parameters["prefix"] = prefix;
    if (!continuationToken.empty()) parameters["continuation-token"] = continuationToken;

    std::string canonicalQuery;
    for (const auto &[key, value] : parameters)
    {
        if (!canonicalQuery.empty()) canonicalQuery += "&";
        canonicalQuery += uriEncode(key) + "=" + uriEncode(value);
    }
    const auto payloadHash = sha256Hex("");
    auto request = drogon::HttpRequest::newHttpRequest();
    request->setMethod(drogon::Get);
    request->setPath(path);
    for (const auto &[key, value] : parameters) request->setParameter(key, value);
    request->addHeader("Host", host_);
    request->addHeader("x-amz-date", longDate);
    request->addHeader("x-amz-content-sha256", payloadHash);
    request->addHeader("Authorization", sign("GET", path, payloadHash, longDate, shortDate, canonicalQuery));

    auto client = drogon::HttpClient::newHttpClient(endpoint_);
    client->sendRequest(request, [callback = std::move(callback), client](drogon::ReqResult result,
                                                                         const drogon::HttpResponsePtr &response) mutable {
        if (result != drogon::ReqResult::Ok || !response ||
            response->statusCode() < 200 || response->statusCode() >= 300)
        {
            callback({false, {}, {}, "无法读取对象存储文件列表"});
            return;
        }
        const std::string xml(response->body());
        StorageListResult output;
        output.ok = true;
        size_t position = 0;
        while ((position = xml.find("<Contents>", position)) != std::string::npos)
        {
            const auto end = xml.find("</Contents>", position);
            if (end == std::string::npos) break;
            const auto block = xml.substr(position, end + 11 - position);
            StorageObject object;
            object.key = xmlValue(block, "Key");
            object.lastModified = xmlValue(block, "LastModified");
            object.etag = xmlValue(block, "ETag");
            try { object.size = std::stoll(xmlValue(block, "Size")); } catch (...) { object.size = 0; }
            if (!object.key.empty()) output.objects.push_back(std::move(object));
            position = end + 11;
        }
        if (xmlValue(xml, "IsTruncated") == "true")
            output.nextContinuationToken = xmlValue(xml, "NextContinuationToken");
        callback(std::move(output));
    }, 12.0);
}

void Storage::remove(const std::string &key, DeleteCallback callback)
{
    if (!safeObjectKey(key))
    {
        callback({false, "文件标识无效"});
        return;
    }
    const auto [longDate, shortDate] = awsTimestamp();
    const std::string path = "/" + bucket_ + "/" + uriEncode(key, true);
    const auto payloadHash = sha256Hex("");
    auto request = drogon::HttpRequest::newHttpRequest();
    request->setMethod(drogon::Delete);
    request->setPath(path);
    request->addHeader("Host", host_);
    request->addHeader("x-amz-date", longDate);
    request->addHeader("x-amz-content-sha256", payloadHash);
    request->addHeader("Authorization", sign("DELETE", path, payloadHash, longDate, shortDate));

    auto client = drogon::HttpClient::newHttpClient(endpoint_);
    client->sendRequest(request, [callback = std::move(callback), client](drogon::ReqResult result,
                                                                         const drogon::HttpResponsePtr &response) mutable {
        if (result != drogon::ReqResult::Ok || !response ||
            response->statusCode() < 200 || response->statusCode() >= 300)
        {
            callback({false, "对象存储文件删除失败"});
            return;
        }
        callback({true, {}});
    }, 12.0);
}

void Storage::health(HealthCallback callback)
{
    const auto [longDate, shortDate] = awsTimestamp();
    const std::string path = "/" + bucket_;
    const auto payloadHash = sha256Hex("");
    auto request = drogon::HttpRequest::newHttpRequest();
    request->setMethod(drogon::Head);
    request->setPath(path);
    request->addHeader("Host", host_);
    request->addHeader("x-amz-date", longDate);
    request->addHeader("x-amz-content-sha256", payloadHash);
    request->addHeader("Authorization", sign("HEAD", path, payloadHash, longDate, shortDate));

    auto client = drogon::HttpClient::newHttpClient(endpoint_);
    client->sendRequest(
        request,
        [callback = std::move(callback), client](drogon::ReqResult result,
                                                 const drogon::HttpResponsePtr &response) mutable {
            callback(result == drogon::ReqResult::Ok && response &&
                     response->statusCode() >= 200 && response->statusCode() < 300);
        },
        3.0);
}
}  // namespace xichat
