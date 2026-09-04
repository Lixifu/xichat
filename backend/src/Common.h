#pragma once

#include <drogon/drogon.h>
#include <json/json.h>
#include <algorithm>
#include <charconv>
#include <cstddef>
#include <cstdlib>
#include <optional>
#include <stdexcept>
#include <string>
#include <string_view>
#include <system_error>

namespace xichat
{
inline std::string env(const char *name, const std::string &fallback = "")
{
    const char *value = std::getenv(name);
    return value && *value ? value : fallback;
}

inline std::size_t utf8Length(std::string_view value)
{
    return static_cast<std::size_t>(
        std::count_if(value.begin(), value.end(), [](unsigned char character) {
            return (character & 0xc0) != 0x80;
        }));
}

class EnvironmentConfigError final : public std::runtime_error
{
  public:
    using std::runtime_error::runtime_error;
};

inline int envIntInRange(const char *name,
                         int fallback,
                         int minValue,
                         int maxValue)
{
    if (name == nullptr || *name == '\0')
    {
        throw std::invalid_argument("Environment variable name must not be empty");
    }
    if (minValue > maxValue)
    {
        throw std::invalid_argument("Invalid range for environment variable " +
                                    std::string(name));
    }
    if (fallback < minValue || fallback > maxValue)
    {
        throw std::invalid_argument("Default value for environment variable " +
                                    std::string(name) + " is outside [" +
                                    std::to_string(minValue) + ", " +
                                    std::to_string(maxValue) + "]");
    }

    const char *rawValue = std::getenv(name);
    if (rawValue == nullptr)
    {
        return fallback;
    }

    const std::string_view text(rawValue);
    int parsedValue = 0;
    const auto [parseEnd, parseError] =
        std::from_chars(text.data(), text.data() + text.size(), parsedValue, 10);

    if (parseError != std::errc{} || parseEnd != text.data() + text.size() ||
        parsedValue < minValue || parsedValue > maxValue)
    {
        throw EnvironmentConfigError(
            "Invalid value for environment variable " + std::string(name) +
            ": expected a base-10 integer in range [" +
            std::to_string(minValue) + ", " + std::to_string(maxValue) +
            "], got \"" + std::string(text) + "\"");
    }

    return parsedValue;
}

inline std::string jsonText(const Json::Value &value)
{
    Json::StreamWriterBuilder writer;
    writer["indentation"] = "";
    return Json::writeString(writer, value);
}

inline drogon::HttpResponsePtr jsonResponse(const Json::Value &body,
                                            drogon::HttpStatusCode status = drogon::k200OK)
{
    auto response = drogon::HttpResponse::newHttpJsonResponse(body);
    response->setStatusCode(status);
    response->addHeader("Cache-Control", "no-store");
    return response;
}

inline drogon::HttpResponsePtr errorResponse(const std::string &message,
                                             drogon::HttpStatusCode status)
{
    Json::Value body;
    body["error"] = message;
    return jsonResponse(body, status);
}

inline std::string isoTimestampSql(const std::string &column)
{
    return "to_char(" + column + " AT TIME ZONE 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"')";
}

inline bool parseJson(const std::string &text, Json::Value &out)
{
    Json::CharReaderBuilder builder;
    std::string errors;
    auto reader = std::unique_ptr<Json::CharReader>(builder.newCharReader());
    return reader->parse(text.data(), text.data() + text.size(), &out, &errors);
}
}  // namespace xichat
