#include "AdminRoutes.h"
#include "AiService.h"
#include "Auth.h"
#include "Common.h"
#include "RealtimeHub.h"
#include "RedisBus.h"
#include "RouteSupport.h"
#include "Storage.h"
#include "Validation.h"

#include <drogon/drogon.h>
#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <functional>
#include <memory>
#include <string>
#include <vector>

namespace xichat
{
namespace
{
struct AdminPrincipal
{
    int64_t id{};
    std::string username;
    std::string role;
    std::string ip;
    std::vector<std::string> permissions;
};

void dbFailure(const SharedCallback &callback, const drogon::orm::DrogonDbException &error)
{
    respondDbFailure(callback, error,
                     "Admin database error",
                     "管理服务暂时不可用");
}

bool validAuditReason(const std::string &reason)
{
    const auto length = utf8Length(reason);
    return length >= 3 && length <= 500 &&
           std::any_of(reason.begin(), reason.end(), [](unsigned char character) {
               return !std::isspace(character);
           });
}

int64_t rateLimitSubjectId(const std::string &subject)
{
    return std::stoll(Auth::sha256Hex(subject).substr(0, 15), nullptr, 16);
}

bool enforceAdminLoginRateLimit(const SharedCallback &callback,
                                const std::string &subject,
                                const std::string &action,
                                int limit)
{
    const auto result = RedisBus::instance().consumeRateLimit(
        rateLimitSubjectId(subject), action, limit, 15 * 60);
    if (result.allowed) return true;
    const auto retryAfter = std::max(1, result.retryAfterSeconds);
    Json::Value body;
    body["error"] = "管理员登录尝试过于频繁，请稍后再试";
    body["code"] = "RATE_LIMITED";
    body["retryAfter"] = retryAfter;
    auto response = jsonResponse(body, drogon::k429TooManyRequests);
    response->addHeader("Retry-After", std::to_string(retryAfter));
    (*callback)(response);
    return false;
}

bool hasAdminPermission(const AdminPrincipal &admin, const std::string &permission)
{
    return permission.empty() || admin.role == "super_admin" ||
           std::find(admin.permissions.begin(), admin.permissions.end(), permission) != admin.permissions.end();
}

std::vector<std::string> parseAdminPermissions(const std::string &text)
{
    Json::Value value(Json::arrayValue);
    std::vector<std::string> permissions;
    if (!parseJson(text, value) || !value.isArray()) return permissions;
    for (const auto &entry : value)
    {
        if (entry.isString()) permissions.push_back(entry.asString());
    }
    return permissions;
}

const std::vector<std::string> &allowedAdminPermissions()
{
    static const std::vector<std::string> permissions{
        "dashboard", "users", "groups", "messages", "moments", "reports", "files", "audit", "ai"
    };
    return permissions;
}

constexpr auto kAdminDashboardCacheKey = "xichat:cache:admin:dashboard:v1";
constexpr auto kAdminDashboardCacheSeconds = 60;

bool normalizeAdminPermissions(const Json::Value &value, std::vector<std::string> &permissions)
{
    if (!value.isArray() || value.size() > allowedAdminPermissions().size()) return false;
    permissions.clear();
    for (const auto &entry : value)
    {
        if (!entry.isString()) return false;
        const auto permission = entry.asString();
        if (std::find(allowedAdminPermissions().begin(), allowedAdminPermissions().end(), permission) ==
            allowedAdminPermissions().end())
            return false;
        if (std::find(permissions.begin(), permissions.end(), permission) == permissions.end())
            permissions.push_back(permission);
    }
    return true;
}

std::string adminPermissionsJson(const std::vector<std::string> &permissions)
{
    Json::Value value(Json::arrayValue);
    for (const auto &permission : permissions) value.append(permission);
    return jsonText(value);
}

void withAdmin(const drogon::HttpRequestPtr &request,
               const SharedCallback &callback,
               const std::string &requiredPermission,
               std::function<void(const AdminPrincipal &)> action)
{
    const auto claims = Auth::fromAdminRequest(request);
    if (!claims)
    {
        (*callback)(errorResponse("管理员登录已失效", drogon::k401Unauthorized));
        return;
    }
    if (claims->scope != "admin")
    {
        (*callback)(errorResponse("请使用管理员登录凭证", drogon::k403Forbidden));
        return;
    }
    drogon::app().getDbClient()->execSqlAsync(
        "SELECT username::text AS username,role,status,admin_permissions::text AS admin_permissions "
        "FROM users WHERE id=$1",
        [callback, action = std::move(action), claims, ip = clientIp(request),
         requiredPermission](const drogon::orm::Result &result) {
            if (result.empty() || result[0]["status"].as<std::string>() != "active" ||
                result[0]["role"].as<std::string>() == "user")
            {
                (*callback)(errorResponse("无管理员权限", drogon::k403Forbidden));
                return;
            }
            AdminPrincipal admin{claims->userId,
                                 result[0]["username"].as<std::string>(),
                                 result[0]["role"].as<std::string>(),
                                 ip,
                                 parseAdminPermissions(result[0]["admin_permissions"].as<std::string>())};
            if (!hasAdminPermission(admin, requiredPermission))
            {
                (*callback)(errorResponse("当前管理员没有此模块权限", drogon::k403Forbidden));
                return;
            }
            action(admin);
        },
        [callback](const drogon::orm::DrogonDbException &error) { dbFailure(callback, error); },
        claims->userId);
}

void maybeArchiveAuditLogs();

void audit(const AdminPrincipal &admin,
           const std::string &action,
           const std::string &targetType,
           int64_t targetId,
           const Json::Value &details = Json::Value(Json::objectValue))
{
    drogon::app().getDbClient()->execSqlAsync(
        "INSERT INTO admin_audit_logs(admin_id,admin_name,action,target_type,target_id,details,ip_address) "
        "VALUES($1,$2,$3,$4,NULLIF($5::bigint,0),$6::jsonb,$7)",
        [](const drogon::orm::Result &) {},
        [](const drogon::orm::DrogonDbException &error) {
            LOG_ERROR << "Admin audit insert failed: " << error.base().what();
        },
        admin.id,
        admin.username,
        action,
        targetType,
        targetId,
        jsonText(details),
        admin.ip);
    maybeArchiveAuditLogs();
}

void maybeArchiveAuditLogs()
{
    static std::atomic<int64_t> nextRunAt{0};
    const auto now = std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    auto expected = nextRunAt.load(std::memory_order_relaxed);
    if (now < expected ||
        !nextRunAt.compare_exchange_strong(expected, now + 24 * 60 * 60, std::memory_order_relaxed))
        return;
    drogon::app().getDbClient()->execSqlAsync(
        "SELECT archive_admin_audit_logs(180,5000) AS archived_count",
        [](const drogon::orm::Result &result) {
            if (!result.empty() && result[0]["archived_count"].as<int>() > 0)
                LOG_INFO << "Archived " << result[0]["archived_count"].as<int>() << " admin audit rows";
        },
        [](const drogon::orm::DrogonDbException &error) {
            LOG_WARN << "Admin audit archive maintenance failed: " << error.base().what();
        });
}

std::pair<int, int> pagination(const drogon::HttpRequestPtr &request)
{
    int page = 1;
    int pageSize = 20;
    try
    {
        if (!request->getParameter("page").empty()) page = std::max(1, std::stoi(request->getParameter("page")));
        if (!request->getParameter("pageSize").empty())
            pageSize = std::clamp(std::stoi(request->getParameter("pageSize")), 1, 100);
    }
    catch (...) {}
    return {page, pageSize};
}

std::string numericFilter(std::string value)
{
    if (value.empty() || value.size() > 20 ||
        !std::all_of(value.begin(), value.end(), [](unsigned char character) {
            return std::isdigit(character);
        }))
        return {};
    return value;
}

Json::Value parseJsonArray(const drogon::orm::Row &row, const std::string &column)
{
    Json::Value value(Json::arrayValue);
    if (!row[column].isNull()) parseJson(row[column].as<std::string>(), value);
    if (!value.isArray()) value = Json::Value(Json::arrayValue);
    return value;
}

Json::Value adminUserFromRow(const drogon::orm::Row &row)
{
    Json::Value user;
    user["id"] = Json::Int64(row["id"].as<int64_t>());
    user["username"] = row["username"].as<std::string>();
    user["avatarUrl"] = row["avatar_url"].as<std::string>();
    user["backgroundUrl"] = row["background_url"].as<std::string>();
    user["bio"] = row["bio"].as<std::string>();
    user["role"] = row["role"].as<std::string>();
    user["status"] = row["status"].as<std::string>();
    user["mustChangePassword"] = row["must_change_password"].as<bool>();
    user["interactionRestricted"] = row["interaction_restricted"].as<bool>();
    user["createdAt"] = row["created_at"].as<std::string>();
    user["lastLoginAt"] = row["last_login_at"].isNull() ? "" : row["last_login_at"].as<std::string>();
    user["online"] = RedisBus::instance().isOnline(row["id"].as<int64_t>());
    return user;
}

Json::Value adminMomentFromRow(const drogon::orm::Row &row)
{
    Json::Value moment;
    moment["id"] = Json::Int64(row["id"].as<int64_t>());
    moment["author"]["id"] = Json::Int64(row["author_id"].as<int64_t>());
    moment["author"]["username"] = row["author_name"].as<std::string>();
    moment["author"]["avatarUrl"] = row["author_avatar"].as<std::string>();
    moment["content"] = row["content"].as<std::string>();
    Json::Value images(Json::arrayValue);
    parseJson(row["image_urls_text"].as<std::string>(), images);
    if (!images.isArray()) images = Json::Value(Json::arrayValue);
    moment["imageUrls"] = images;
    moment["status"] = row["moderation_status"].as<std::string>();
    moment["moderationReason"] = row["moderation_reason"].as<std::string>();
    moment["moderatedAt"] = row["moderated_at"].isNull() ? "" : row["moderated_at"].as<std::string>();
    moment["moderatedBy"] = row["moderated_by"].isNull() ? Json::Value() : Json::Value(Json::Int64(row["moderated_by"].as<int64_t>()));
    moment["createdAt"] = row["created_at"].as<std::string>();
    moment["updatedAt"] = row["updated_at"].as<std::string>();
    moment["likeCount"] = Json::Int64(row["like_count"].as<int64_t>());
    moment["commentCount"] = Json::Int64(row["comment_count"].as<int64_t>());
    return moment;
}

void adminLoginSession(const drogon::HttpRequestPtr &request,
                       const SharedCallback &callback,
                       const drogon::orm::Row &row)
{
    std::string refresh;
    try { refresh = Auth::randomToken(48); }
    catch (...)
    {
        (*callback)(errorResponse("无法创建管理员会话", drogon::k500InternalServerError));
        return;
    }
    const auto userId = row["id"].as<int64_t>();
    const auto username = row["username"].as<std::string>();
    const auto role = row["role"].as<std::string>();
    const auto mustChange = row["must_change_password"].as<bool>();
    const auto permissions = parseAdminPermissions(row["admin_permissions"].as<std::string>());
    drogon::app().getDbClient()->execSqlAsync(
        "WITH touched AS (UPDATE users SET last_login_at=NOW() WHERE id=$1) "
        "INSERT INTO admin_refresh_tokens(user_id,token_hash,expires_at,user_agent,ip_address) "
        "VALUES($1,$2,NOW()+INTERVAL '8 hours',$3,$4)",
        [callback, userId, username, role, mustChange, permissions,
         refresh = std::move(refresh)](const drogon::orm::Result &) {
            Json::Value body;
            body["accessToken"] = Auth::createAdminAccessToken(userId, username);
            body["admin"]["id"] = Json::Int64(userId);
            body["admin"]["username"] = username;
            body["admin"]["role"] = role;
            body["admin"]["mustChangePassword"] = mustChange;
            body["admin"]["permissions"] = Json::arrayValue;
            for (const auto &permission : permissions)
                body["admin"]["permissions"].append(permission);
            auto response = jsonResponse(body);
            std::string cookie = "admin_refresh_token=" + refresh +
                                 "; HttpOnly; SameSite=Strict; Path=/api/admin/auth; Max-Age=28800";
            if (env("COOKIE_SECURE", "false") == "true") cookie += "; Secure";
            response->addHeader("Set-Cookie", cookie);
            (*callback)(response);
        },
        [callback](const drogon::orm::DrogonDbException &error) { dbFailure(callback, error); },
        userId,
        Auth::sha256Hex(refresh),
        request->getHeader("User-Agent").substr(0, 500),
        clientIp(request));
}

struct AiProviderInput
{
    std::string name;
    std::string providerType;
    std::string apiFormat;
    std::string baseUrl;
    std::string model;
    std::string apiKey;
    int concurrencyLimit{};
    int timeoutSeconds{};
    int maxOutputTokens{};
    double temperature{};
    bool enabled{};
    bool isDefault{};
    std::string reason;
};

bool parseAiProviderInput(const Json::Value &json,
                          bool requireApiKey,
                          AiProviderInput &input,
                          std::string &error)
{
    input.name = json.get("name", "").asString();
    input.providerType = json.get("providerType", "").asString();
    input.apiFormat = json.get("apiFormat", "openai").asString();
    input.baseUrl = json.get("baseUrl", "").asString();
    input.model = json.get("model", "").asString();
    input.apiKey = json.get("apiKey", "").asString();
    input.concurrencyLimit = json.get("concurrencyLimit", 2).asInt();
    input.timeoutSeconds = json.get("timeoutSeconds", 180).asInt();
    input.maxOutputTokens = json.get("maxOutputTokens", 2048).asInt();
    input.temperature = json.get("temperature", 0.8).asDouble();
    input.enabled = json.get("enabled", true).asBool();
    input.isDefault = json.get("isDefault", false).asBool();
    input.reason = json.get("reason", "").asString();
    static const std::vector<std::string> providerTypes{
        "openai", "deepseek", "claude", "gemini", "glm", "custom"
    };
    if (!validAuditReason(input.reason))
        error = "操作原因必须为 3–500 个字符";
    else if (utf8Length(input.name) < 1 || utf8Length(input.name) > 80)
        error = "供应商名称需要 1–80 个字符";
    else if (std::find(providerTypes.begin(), providerTypes.end(), input.providerType) ==
             providerTypes.end())
        error = "供应商类型无效";
    else if (input.apiFormat != "openai" && input.apiFormat != "anthropic")
        error = "API 协议格式无效";
    else if (!AiService::validProviderBaseUrl(
                 input.baseUrl, input.providerType == "custom"))
        error = "仅自定义供应商可以使用 HTTP 地址；其他供应商必须使用 HTTPS";
    else if (input.model.empty() || input.model.size() > 160)
        error = "模型名称不能为空且不能超过 160 个字符";
    else if (requireApiKey && input.apiKey.empty())
        error = "首次配置必须填写 API Key";
    else if (input.apiKey.size() > 4096)
        error = "API Key 长度无效";
    else if (input.concurrencyLimit < 1 || input.concurrencyLimit > 64)
        error = "单供应商并发数需要在 1–64 之间";
    else if (input.timeoutSeconds < 10 || input.timeoutSeconds > 600)
        error = "请求超时需要在 10–600 秒之间";
    else if (input.maxOutputTokens < 64 || input.maxOutputTokens > 32768)
        error = "最大输出 Token 需要在 64–32768 之间";
    else if (input.temperature < 0 || input.temperature > 2)
        error = "温度参数需要在 0–2 之间";
    return error.empty();
}

Json::Value adminAiProviderFromRow(const drogon::orm::Row &row)
{
    Json::Value provider;
    provider["id"] = Json::Int64(row["id"].as<int64_t>());
    provider["name"] = row["name"].as<std::string>();
    provider["providerType"] = row["provider_type"].as<std::string>();
    provider["apiFormat"] = row["api_format"].as<std::string>();
    provider["baseUrl"] = row["base_url"].as<std::string>();
    provider["model"] = row["model"].as<std::string>();
    provider["hasApiKey"] = row["has_api_key"].as<bool>();
    provider["enabled"] = row["enabled"].as<bool>();
    provider["isDefault"] = row["is_default"].as<bool>();
    provider["concurrencyLimit"] = row["concurrency_limit"].as<int>();
    provider["activeJobs"] = row["active_jobs"].as<int>();
    provider["queuedJobs"] = row["queued_jobs"].as<int>();
    provider["timeoutSeconds"] = row["timeout_seconds"].as<int>();
    provider["maxOutputTokens"] = row["max_output_tokens"].as<int>();
    provider["temperature"] = row["temperature"].as<double>();
    provider["createdAt"] = row["created_at"].as<std::string>();
    provider["updatedAt"] = row["updated_at"].as<std::string>();
    return provider;
}
}  // namespace

void AdminRoutes::registerRoutes()
{
    using namespace drogon;

    app().registerHandler("/api/admin/auth/login",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto username = (*json)["username"].asString();
            const auto password = (*json)["password"].asString();
            auto normalizedUsername = username;
            std::transform(normalizedUsername.begin(), normalizedUsername.end(), normalizedUsername.begin(),
                           [](unsigned char character) { return static_cast<char>(std::tolower(character)); });
            if (!enforceAdminLoginRateLimit(done, clientIp(request), "admin_login_ip", 30) ||
                !enforceAdminLoginRateLimit(done, normalizedUsername, "admin_login_account", 8))
                return;
            app().getDbClient()->execSqlAsync(
                "SELECT id,username::text AS username,password_hash,role,status,must_change_password,"
                "admin_permissions::text AS admin_permissions "
                "FROM users WHERE username=$1",
                [done, request, password](const orm::Result &result) {
                    if (result.empty() ||
                        !Auth::verifyPassword(password, result[0]["password_hash"].as<std::string>()))
                    {
                        (*done)(errorResponse("管理员账号或密码不正确", k401Unauthorized));
                        return;
                    }
                    if (result[0]["status"].as<std::string>() != "active")
                    {
                        (*done)(errorResponse("管理员账户已被封禁", k403Forbidden));
                        return;
                    }
                    if (result[0]["role"].as<std::string>() == "user")
                    {
                        (*done)(errorResponse("此账号没有管理员权限", k403Forbidden));
                        return;
                    }
                    adminLoginSession(request, done, result[0]);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                username);
        }, {Post});

    app().registerHandler("/api/admin/auth/refresh",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto refresh = request->getCookie("admin_refresh_token");
            if (refresh.empty())
            {
                (*done)(errorResponse("管理员会话已失效", k401Unauthorized));
                return;
            }
            const auto tokenHash = Auth::sha256Hex(refresh);
            app().getDbClient()->execSqlAsync(
                "SELECT u.id,u.username::text AS username,u.role,u.status,u.must_change_password,"
                "u.admin_permissions::text AS admin_permissions "
                "FROM admin_refresh_tokens token JOIN users u ON u.id=token.user_id "
                "WHERE token.token_hash=$1 AND token.expires_at>NOW()",
                [done, tokenHash](const orm::Result &result) {
                    if (result.empty() || result[0]["status"].as<std::string>() != "active" ||
                        result[0]["role"].as<std::string>() == "user")
                    {
                        (*done)(errorResponse("管理员会话已失效", k401Unauthorized));
                        return;
                    }
                    const auto userId = result[0]["id"].as<int64_t>();
                    const auto username = result[0]["username"].as<std::string>();
                    const auto permissions =
                        parseAdminPermissions(result[0]["admin_permissions"].as<std::string>());
                    app().getDbClient()->execSqlAsync(
                        "UPDATE admin_refresh_tokens SET last_used_at=NOW() WHERE token_hash=$1",
                        [](const orm::Result &) {},
                        [](const orm::DrogonDbException &error) {
                            LOG_ERROR << "Admin refresh timestamp update failed: " << error.base().what();
                        },
                        tokenHash);
                    Json::Value body;
                    body["accessToken"] = Auth::createAdminAccessToken(userId, username);
                    body["admin"]["id"] = Json::Int64(userId);
                    body["admin"]["username"] = username;
                    body["admin"]["role"] = result[0]["role"].as<std::string>();
                    body["admin"]["mustChangePassword"] = result[0]["must_change_password"].as<bool>();
                    body["admin"]["permissions"] = Json::arrayValue;
                    for (const auto &permission : permissions)
                        body["admin"]["permissions"].append(permission);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                tokenHash);
        }, {Post});

    app().registerHandler("/api/admin/auth/logout",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto refresh = request->getCookie("admin_refresh_token");
            if (refresh.empty())
            {
                Json::Value body;
                body["ok"] = true;
                (*done)(jsonResponse(body));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "DELETE FROM admin_refresh_tokens WHERE token_hash=$1",
                [done](const orm::Result &) {
                    Json::Value body;
                    body["ok"] = true;
                    auto response = jsonResponse(body);
                    response->addHeader("Set-Cookie",
                                        "admin_refresh_token=; HttpOnly; SameSite=Strict; Path=/api/admin/auth; Max-Age=0");
                    (*done)(response);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                Auth::sha256Hex(refresh));
        }, {Post});

    app().registerHandler("/api/admin/auth/password",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            withAdmin(request, done, "", [done, json, refresh = request->getCookie("admin_refresh_token")](const AdminPrincipal &admin) {
                if (!json)
                {
                    (*done)(errorResponse("请求格式无效", k400BadRequest));
                    return;
                }
                const auto oldPassword = (*json)["oldPassword"].asString();
                const auto newPassword = (*json)["newPassword"].asString();
                const auto confirmation = (*json)["confirmPassword"].asString();
                if (newPassword != confirmation || newPassword.size() < 8 || newPassword.size() > 128)
                {
                    (*done)(errorResponse("两次密码需一致，且新密码长度为 8–128 个字符", k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "SELECT password_hash FROM users WHERE id=$1",
                    [done, admin, oldPassword, newPassword, refresh](const orm::Result &result) {
                        if (result.empty() ||
                            !Auth::verifyPassword(oldPassword, result[0]["password_hash"].as<std::string>()))
                        {
                            (*done)(errorResponse("旧密码不正确", k401Unauthorized));
                            return;
                        }
                        std::string passwordHash;
                        try { passwordHash = Auth::hashPassword(newPassword); }
                        catch (...)
                        {
                            (*done)(errorResponse("暂时无法修改密码", k500InternalServerError));
                            return;
                        }
                        app().getDbClient()->execSqlAsync(
                            "WITH changed AS (UPDATE users SET password_hash=$2,must_change_password=FALSE WHERE id=$1),"
                            "revoked_users AS (DELETE FROM refresh_tokens WHERE user_id=$1) "
                            "DELETE FROM admin_refresh_tokens WHERE user_id=$1 AND ($3='' OR token_hash<>$3)",
                            [done, admin](const orm::Result &) {
                                audit(admin, "admin.password.changed", "admin", admin.id);
                                Json::Value body;
                                body["ok"] = true;
                                (*done)(jsonResponse(body));
                            },
                            [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                            admin.id,
                            passwordHash,
                            refresh.empty() ? "" : Auth::sha256Hex(refresh));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    admin.id);
            });
        }, {Post});

    app().registerHandler("/api/admin/admins",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto query = request->getParameter("q").substr(0, 100);
            withAdmin(request, done, "", [=](const AdminPrincipal &admin) {
                if (admin.role != "super_admin")
                {
                    (*done)(errorResponse("只有超级管理员可以管理管理员", k403Forbidden));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "SELECT id,username::text AS username,COALESCE(avatar_url,'') AS avatar_url,"
                    "role,status,admin_permissions::text AS admin_permissions,"
                    + isoTimestampSql("created_at") + " AS created_at,"
                    + isoTimestampSql("last_login_at") + " AS last_login_at,COUNT(*) OVER() AS total "
                    "FROM users WHERE role IN ('admin','super_admin') "
                    "AND ($1='' OR username::text ILIKE '%'||$1||'%' OR id::text=$1) "
                    "ORDER BY CASE WHEN role='super_admin' THEN 0 ELSE 1 END,id ASC "
                    "LIMIT $2::int OFFSET $3::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["admins"] = Json::arrayValue;
                        for (const auto &row : result)
                        {
                            Json::Value item;
                            item["id"] = Json::Int64(row["id"].as<int64_t>());
                            item["username"] = row["username"].as<std::string>();
                            item["avatarUrl"] = row["avatar_url"].as<std::string>();
                            item["role"] = row["role"].as<std::string>();
                            item["status"] = row["status"].as<std::string>();
                            item["permissions"] = Json::arrayValue;
                            for (const auto &permission :
                                 parseAdminPermissions(row["admin_permissions"].as<std::string>()))
                                item["permissions"].append(permission);
                            item["createdAt"] = row["created_at"].as<std::string>();
                            item["lastLoginAt"] =
                                row["last_login_at"].isNull() ? "" : row["last_login_at"].as<std::string>();
                            body["admins"].append(item);
                        }
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    query, pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/admins/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            std::vector<std::string> permissions;
            if (!json || userId <= 0 || !validAuditReason(reason))
            {
                (*done)(errorResponse("管理员设置无效，原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            if ((*json).isMember("permissions"))
            {
                if (!normalizeAdminPermissions((*json)["permissions"], permissions))
                {
                    (*done)(errorResponse("管理员权限设置无效", k400BadRequest));
                    return;
                }
            }
            else
            {
                permissions = allowedAdminPermissions();
            }
            withAdmin(request, done, "", [done, userId, reason,
                                           permissions = std::move(permissions)](const AdminPrincipal &admin) {
                if (admin.role != "super_admin" || userId == admin.id)
                {
                    (*done)(errorResponse("只有超级管理员可以设置其他管理员", k403Forbidden));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH target AS MATERIALIZED ("
                    " SELECT id,username::text AS username,role,status FROM users WHERE id=$1"
                    "), changed AS ("
                    " UPDATE users candidate SET role='admin',admin_permissions=$2::jsonb FROM target"
                    " WHERE candidate.id=target.id AND target.role='user' AND target.status='active'"
                    " RETURNING candidate.id"
                    ") SELECT target.username,target.role,target.status,"
                    "EXISTS(SELECT 1 FROM changed) AS changed FROM target",
                    [done, admin, userId, reason, permissions](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在", k404NotFound));
                            return;
                        }
                        if (!result[0]["changed"].as<bool>())
                        {
                            (*done)(errorResponse("只能将正常状态的普通用户设置为管理员", k409Conflict));
                            return;
                        }
                        Json::Value details;
                        details["reason"] = reason;
                        details["permissions"] = Json::arrayValue;
                        for (const auto &permission : permissions)
                            details["permissions"].append(permission);
                        audit(admin, "admin.created", "admin", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["role"] = "admin";
                        body["permissions"] = details["permissions"];
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId, adminPermissionsJson(permissions));
            });
        }, {Post});

    app().registerHandler("/api/admin/admins/{1}/permissions",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            std::vector<std::string> permissions;
            if (!json || userId <= 0 || !validAuditReason(reason) ||
                !normalizeAdminPermissions((*json)["permissions"], permissions))
            {
                (*done)(errorResponse("管理员权限设置无效，原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "", [done, userId, reason,
                                           permissions = std::move(permissions)](const AdminPrincipal &admin) {
                if (admin.role != "super_admin" || userId == admin.id)
                {
                    (*done)(errorResponse("只有超级管理员可以限制其他管理员权限", k403Forbidden));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH changed AS ("
                    " UPDATE users SET admin_permissions=$2::jsonb"
                    " WHERE id=$1 AND role='admin' RETURNING id"
                    "), revoked AS ("
                    " DELETE FROM admin_refresh_tokens WHERE user_id IN (SELECT id FROM changed)"
                    ") SELECT EXISTS(SELECT 1 FROM changed) AS changed",
                    [done, admin, userId, reason, permissions](const orm::Result &result) {
                        if (result.empty() || !result[0]["changed"].as<bool>())
                        {
                            (*done)(errorResponse("普通管理员不存在", k404NotFound));
                            return;
                        }
                        Json::Value details;
                        details["reason"] = reason;
                        details["permissions"] = Json::arrayValue;
                        for (const auto &permission : permissions)
                            details["permissions"].append(permission);
                        audit(admin, "admin.permissions.updated", "admin", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["permissions"] = details["permissions"];
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId, adminPermissionsJson(permissions));
            });
        }, {Patch});

    app().registerHandler("/api/admin/admins/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (userId <= 0 || !validAuditReason(reason))
            {
                (*done)(errorResponse("移除管理员的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "", [done, userId, reason](const AdminPrincipal &admin) {
                if (admin.role != "super_admin" || userId == admin.id)
                {
                    (*done)(errorResponse("只有超级管理员可以移除其他普通管理员", k403Forbidden));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH changed AS ("
                    " UPDATE users SET role='user',admin_permissions='[]'::jsonb"
                    " WHERE id=$1 AND role='admin' RETURNING id,username::text AS username"
                    "), revoked AS ("
                    " DELETE FROM admin_refresh_tokens WHERE user_id IN (SELECT id FROM changed)"
                    ") SELECT id,username FROM changed",
                    [done, admin, userId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("普通管理员不存在", k404NotFound));
                            return;
                        }
                        Json::Value details;
                        details["reason"] = reason;
                        details["username"] = result[0]["username"].as<std::string>();
                        audit(admin, "admin.removed", "admin", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId);
            });
        }, {Delete});

    app().registerHandler("/api/admin/dashboard",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            withAdmin(request, done, "dashboard", [done](const AdminPrincipal &) {
                if (const auto cached = RedisBus::instance().cachedValue(kAdminDashboardCacheKey))
                {
                    Json::Value body;
                    if (parseJson(*cached, body) && body.isObject())
                    {
                        (*done)(jsonResponse(body));
                        return;
                    }
                }
                app().getDbClient()->execSqlAsync(
                    "SELECT "
                    "(SELECT COUNT(*) FROM users) AS users_total,"
                    "(SELECT COUNT(*) FROM users WHERE created_at>=CURRENT_DATE) AS users_today,"
                    "(SELECT COUNT(*) FROM users WHERE status='suspended') AS users_suspended,"
                    "(SELECT COUNT(*) FROM users WHERE interaction_restricted) AS users_restricted,"
                    "(SELECT COUNT(*) FROM conversations WHERE type='group' AND deleted_at IS NULL) AS groups_total,"
                    "(SELECT COUNT(*) FROM messages message JOIN conversations conversation "
                    " ON conversation.id=message.conversation_id "
                    " WHERE message.created_at>=CURRENT_DATE AND conversation.deleted_at IS NULL) AS messages_today,"
                    "(SELECT COUNT(DISTINCT message.conversation_id) FROM messages message "
                    " JOIN conversations conversation ON conversation.id=message.conversation_id "
                    " WHERE message.created_at>=CURRENT_DATE AND conversation.deleted_at IS NULL) AS active_today",
                    [done](const orm::Result &result) {
                        const auto &row = result[0];
                        Json::Value body;
                        body["usersTotal"] = Json::Int64(row["users_total"].as<int64_t>());
                        body["usersToday"] = Json::Int64(row["users_today"].as<int64_t>());
                        body["usersOnline"] = static_cast<Json::UInt64>(RedisBus::instance().onlineUsers().size());
                        body["usersSuspended"] = Json::Int64(row["users_suspended"].as<int64_t>());
                        body["usersRestricted"] = Json::Int64(row["users_restricted"].as<int64_t>());
                        body["groupsTotal"] = Json::Int64(row["groups_total"].as<int64_t>());
                        body["messagesToday"] = Json::Int64(row["messages_today"].as<int64_t>());
                        body["activeConversationsToday"] = Json::Int64(row["active_today"].as<int64_t>());
                        RedisBus::instance().cacheValue(
                            kAdminDashboardCacheKey, jsonText(body), kAdminDashboardCacheSeconds);
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); });
            });
        }, {Get});

    app().registerHandler("/api/admin/users",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto query = request->getParameter("q").substr(0, 100);
            const auto status = request->getParameter("status");
            const auto role = request->getParameter("role");
            const auto restrictedParameter = request->getParameter("restricted");
            const auto restricted = restrictedParameter == "true" || restrictedParameter == "false"
                                        ? restrictedParameter
                                        : "";
            const auto from = request->getParameter("from");
            const auto to = request->getParameter("to");
            withAdmin(request, done, "users", [=](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT id,username::text AS username,COALESCE(avatar_url,'') AS avatar_url,"
                    "COALESCE(background_url,'') AS background_url,bio,role,status,must_change_password,"
                    "interaction_restricted," + isoTimestampSql("created_at") + " AS created_at,"
                    + isoTimestampSql("last_login_at") + " AS last_login_at,COUNT(*) OVER() AS total "
                    "FROM users WHERE ($1='' OR username::text ILIKE '%'||$1||'%' "
                    "OR id::text=$1 OR status::text ILIKE '%'||$1||'%') "
                    "AND ($2='' OR status=$2) AND ($3='' OR role=$3) "
                    "AND ($4::text='' OR interaction_restricted=$4::boolean) "
                    "AND ($5::text='' OR created_at >= NULLIF($5::text,'')::timestamptz) "
                    "AND ($6::text='' OR created_at < (NULLIF($6::text,'')::date + INTERVAL '1 day')) "
                    "ORDER BY id DESC LIMIT $7::int OFFSET $8::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["users"] = Json::arrayValue;
                        for (const auto &row : result) body["users"].append(adminUserFromRow(row));
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    query, status, role, restricted, from, to, pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/users/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            if (userId <= 0)
            {
                (*done)(errorResponse("用户无效", k400BadRequest));
                return;
            }
            withAdmin(request, done, "users", [done, userId](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "SELECT u.id,u.username::text AS username,COALESCE(u.avatar_url,'') AS avatar_url,"
                    "COALESCE(u.background_url,'') AS background_url,u.bio,u.role,u.status,u.must_change_password,"
                    "u.interaction_restricted," + isoTimestampSql("u.created_at") + " AS created_at,"
                    + isoTimestampSql("u.last_login_at") + " AS last_login_at,"
                    "COALESCE((SELECT json_agg(item)::text FROM ("
                    " SELECT c.id,c.type,COALESCE(c.name,'') AS name,cm.role," + isoTimestampSql("c.created_at") + " AS \"createdAt\""
                    " FROM conversation_members cm JOIN conversations c ON c.id=cm.conversation_id"
                    " WHERE cm.user_id=u.id AND c.deleted_at IS NULL ORDER BY c.id DESC LIMIT 50) item),'[]') AS conversations_json,"
                    "COALESCE((SELECT json_agg(item)::text FROM ("
                    " SELECT peer.id,peer.username::text AS username,f.status"
                    " FROM friendships f JOIN users peer ON peer.id=CASE WHEN f.user_id=u.id THEN f.friend_id ELSE f.user_id END"
                    " WHERE f.user_id=u.id OR f.friend_id=u.id ORDER BY peer.username LIMIT 100) item),'[]') AS friends_json,"
                    "COALESCE((SELECT json_agg(item)::text FROM ("
                    " SELECT session.id,session.user_agent AS \"userAgent\",session.ip_address AS \"ipAddress\","
                    " session.session_type AS \"sessionType\","
                    + isoTimestampSql("session.created_at") + " AS \"createdAt\","
                    + isoTimestampSql("session.last_used_at") + " AS \"lastUsedAt\","
                    + isoTimestampSql("session.expires_at") + " AS \"expiresAt\" FROM ("
                    " SELECT id,user_agent,ip_address,created_at,last_used_at,expires_at,'user'::text AS session_type"
                    " FROM refresh_tokens WHERE user_id=u.id UNION ALL"
                    " SELECT id,user_agent,ip_address,created_at,last_used_at,expires_at,'admin'::text AS session_type"
                    " FROM admin_refresh_tokens WHERE user_id=u.id"
                    " ) session ORDER BY session.last_used_at DESC LIMIT 20"
                    " ) item),'[]') AS devices_json,"
                    "(SELECT COUNT(*) FROM messages WHERE sender_id=u.id) AS messages_total,"
                    "(SELECT COUNT(*) FROM messages WHERE sender_id=u.id AND created_at>=NOW()-INTERVAL '7 days') AS messages_week "
                    "FROM users u WHERE u.id=$1",
                    [done, admin, userId](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在", k404NotFound));
                            return;
                        }
                        Json::Value body;
                        body["user"] = adminUserFromRow(result[0]);
                        body["conversations"] = parseJsonArray(result[0], "conversations_json");
                        body["friends"] = parseJsonArray(result[0], "friends_json");
                        body["devices"] = parseJsonArray(result[0], "devices_json");
                        body["messageStats"]["total"] = Json::Int64(result[0]["messages_total"].as<int64_t>());
                        body["messageStats"]["last7Days"] = Json::Int64(result[0]["messages_week"].as<int64_t>());
                        Json::Value details;
                        details["sections"] = Json::arrayValue;
                        details["sections"].append("profile");
                        details["sections"].append("conversations");
                        details["sections"].append("friends");
                        details["sections"].append("login_devices");
                        details["sections"].append("message_statistics");
                        details["conversationCount"] =
                            static_cast<Json::UInt64>(body["conversations"].size());
                        details["friendCount"] =
                            static_cast<Json::UInt64>(body["friends"].size());
                        details["deviceCount"] =
                            static_cast<Json::UInt64>(body["devices"].size());
                        audit(admin, "user.details.viewed", "user", userId, details);
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId);
            });
        }, {Get});

    app().registerHandler("/api/admin/users/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            withAdmin(request, done, "users", [done, json, userId](const AdminPrincipal &admin) {
                if (!json || !validUsername((*json)["username"].asString()))
                {
                    (*done)(errorResponse("用户名格式无效", k400BadRequest));
                    return;
                }
                const auto username = (*json)["username"].asString();
                const auto bio = (*json).get("bio", "").asString();
                const auto avatar = (*json).get("avatarUrl", "").asString();
                const auto background = (*json).get("backgroundUrl", "").asString();
                if (utf8Length(bio) > 160 || !validStoredFileUrl(avatar) || !validStoredFileUrl(background))
                {
                    (*done)(errorResponse("用户资料格式无效", k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "UPDATE users SET username=$2,bio=$3,avatar_url=NULLIF($4,''),background_url=NULLIF($5,'') "
                    "WHERE id=$1 AND (role='user' OR $6='super_admin') RETURNING id",
                    [done, admin, userId, username](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在或无权修改此管理员", k404NotFound));
                            return;
                        }
                        Json::Value details;
                        details["username"] = username;
                        audit(admin, "user.profile.updated", "user", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) {
                        LOG_WARN << error.base().what();
                        (*done)(errorResponse("用户名已存在或资料无效", k409Conflict));
                    },
                    userId, username, bio, avatar, background, admin.role);
            });
        }, {Patch});

    app().registerHandler("/api/admin/users/{1}/status",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto status = json ? (*json)["status"].asString() : "";
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            withAdmin(request, done, "users", [done, userId, status, reason](const AdminPrincipal &admin) {
                if ((status != "active" && status != "suspended") || userId == admin.id ||
                    !validAuditReason(reason))
                {
                    (*done)(errorResponse("状态操作无效；原因必须为 3–500 个字符，且不能操作自己",
                                          k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH target AS MATERIALIZED ("
                    " SELECT id,username::text AS username,role FROM users WHERE id=$1"
                    "), changed AS ("
                    " UPDATE users candidate SET status=$2::varchar,"
                    " suspended_at=CASE WHEN $2::text='suspended' THEN NOW() ELSE NULL END "
                    " FROM target WHERE candidate.id=target.id AND (target.role='user' OR $3='super_admin') "
                    " RETURNING candidate.id"
                    ") SELECT target.username,target.role,EXISTS(SELECT 1 FROM changed) AS changed FROM target",
                    [done, admin, userId, status, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在或无权操作此管理员", k404NotFound));
                            return;
                        }
                        if (!result[0]["changed"].as<bool>())
                        {
                            (*done)(errorResponse("普通管理员不能封禁或解封其他管理员", k403Forbidden));
                            return;
                        }
                        if (status == "suspended")
                        {
                            app().getDbClient()->execSqlAsync(
                                "WITH revoked_users AS (DELETE FROM refresh_tokens WHERE user_id=$1) "
                                "DELETE FROM admin_refresh_tokens WHERE user_id=$1",
                                [](const orm::Result &) {},
                                [](const orm::DrogonDbException &) {},
                                userId);
                            RealtimeHub::instance().disconnectUser(userId, "账户已被管理员封禁");
                        }
                        Json::Value details;
                        details["status"] = status;
                        details["reason"] = reason;
                        audit(admin, status == "suspended" ? "user.suspended" : "user.unsuspended",
                              "user", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["status"] = status;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId, status, admin.role);
            });
        }, {Patch});

    app().registerHandler("/api/admin/users/{1}/restriction",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json || !(*json).isMember("restricted") || !(*json)["restricted"].isBool())
            {
                (*done)(errorResponse("限制状态无效", k400BadRequest));
                return;
            }
            const auto restricted = (*json)["restricted"].asBool();
            withAdmin(request, done, "users", [done, userId, restricted](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH changed AS ("
                    " UPDATE users SET interaction_restricted=$2::boolean "
                    " WHERE id=$1 AND (role='user' OR $3='super_admin') RETURNING id"
                    "), cleared_owner AS ("
                    " UPDATE conversations SET owner_id=NULL WHERE $2::boolean AND is_mandatory "
                    " AND deleted_at IS NULL "
                    " AND owner_id IN (SELECT id FROM changed) RETURNING id"
                    "), removed AS ("
                    " DELETE FROM conversation_members membership USING conversations conversation "
                     " WHERE $2::boolean AND membership.user_id IN (SELECT id FROM changed) "
                    " AND conversation.id=membership.conversation_id AND conversation.is_mandatory "
                    " AND conversation.deleted_at IS NULL "
                    " RETURNING membership.conversation_id"
                    "), added AS ("
                    " INSERT INTO conversation_members(conversation_id,user_id,role) "
                    " SELECT conversation.id,changed.id,'member' FROM conversations conversation CROSS JOIN changed "
                    " WHERE NOT $2::boolean AND conversation.type='group' AND conversation.is_mandatory "
                    " AND conversation.deleted_at IS NULL "
                    " ON CONFLICT DO NOTHING RETURNING conversation_id"
                    ") SELECT changed.id,"
                    "COALESCE((SELECT json_agg(conversation_id)::text FROM removed),'[]') AS removed_json,"
                    "COALESCE((SELECT json_agg(conversation_id)::text FROM added),'[]') AS added_json "
                    "FROM changed",
                    [done, admin, userId, restricted](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在或无权操作", k404NotFound));
                            return;
                        }
                        Json::Value removedGroups(Json::arrayValue);
                        Json::Value addedGroups(Json::arrayValue);
                        parseJson(result[0]["removed_json"].as<std::string>(), removedGroups);
                        parseJson(result[0]["added_json"].as<std::string>(), addedGroups);
                        for (const auto &conversationId : removedGroups)
                        {
                            Json::Value event;
                            event["type"] = "conversation.kicked";
                            event["data"]["conversationId"] = conversationId;
                            event["data"]["userId"] = Json::Int64(userId);
                            event["data"]["reason"] = "受限账号不会加入特殊群聊";
                            RealtimeHub::instance().sendToTargets({userId}, event);
                            Json::Value updated;
                            updated["type"] = "conversation.updated";
                            updated["data"]["conversationId"] = conversationId;
                            RealtimeHub::instance().broadcast(updated);
                        }
                        for (const auto &conversationId : addedGroups)
                        {
                            Json::Value event;
                            event["type"] = "conversation.updated";
                            event["data"]["conversationId"] = conversationId;
                            event["data"]["forced"] = true;
                            RealtimeHub::instance().sendToTargets({userId}, event);
                            RealtimeHub::instance().broadcast(event);
                        }
                        Json::Value details;
                        details["restricted"] = restricted;
                        details["removedMandatoryGroups"] = static_cast<Json::UInt64>(removedGroups.size());
                        details["addedMandatoryGroups"] = static_cast<Json::UInt64>(addedGroups.size());
                        audit(admin, restricted ? "user.interaction.restricted" : "user.interaction.restored",
                              "user", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["restricted"] = restricted;
                        body["removedMandatoryGroups"] = static_cast<Json::UInt64>(removedGroups.size());
                        body["addedMandatoryGroups"] = static_cast<Json::UInt64>(addedGroups.size());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId, restricted, admin.role);
            });
        }, {Patch});

    app().registerHandler("/api/admin/users/{1}/role",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto role = json ? (*json)["role"].asString() : "";
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            withAdmin(request, done, "users", [done, userId, role, reason](const AdminPrincipal &admin) {
                if (admin.role != "super_admin")
                {
                    (*done)(errorResponse("只有超级管理员可以修改角色", k403Forbidden));
                    return;
                }
                if (userId <= 0 || userId == admin.id ||
                    (role != "user" && role != "admin" && role != "super_admin") ||
                    !validAuditReason(reason))
                {
                    (*done)(errorResponse("角色操作无效；不能修改自己，原因必须为 3–500 个字符",
                                          k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH target AS MATERIALIZED ("
                    " SELECT id,username::text AS username,role AS old_role FROM users WHERE id=$1"
                    "), changed AS ("
                    " UPDATE users candidate SET role=$2::varchar,admin_permissions=CASE "
                    " WHEN $2::varchar='user' THEN '[]'::jsonb"
                    " WHEN target.old_role='user' AND $2::varchar='admin' "
                    " THEN $3::jsonb"
                    " ELSE candidate.admin_permissions END FROM target "
                    " WHERE candidate.id=target.id AND target.old_role<>$2::varchar "
                    " RETURNING candidate.id"
                    "), revoked_users AS ("
                    " DELETE FROM refresh_tokens WHERE user_id IN (SELECT id FROM changed)"
                    "), revoked_admins AS ("
                    " DELETE FROM admin_refresh_tokens WHERE user_id IN (SELECT id FROM changed)"
                    ") SELECT target.username,target.old_role,"
                    "EXISTS(SELECT 1 FROM changed) AS changed FROM target",
                    [done, admin, userId, role, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在", k404NotFound));
                            return;
                        }
                        if (!result[0]["changed"].as<bool>())
                        {
                            (*done)(errorResponse("用户已经是该角色", k409Conflict));
                            return;
                        }
                        Json::Value details;
                        details["oldRole"] = result[0]["old_role"].as<std::string>();
                        details["newRole"] = role;
                        details["reason"] = reason;
                        audit(admin, "user.role.changed", "user", userId, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["role"] = role;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId, role, adminPermissionsJson(allowedAdminPermissions()));
            });
        }, {Patch});

    app().registerHandler("/api/admin/users/{1}/reset-password",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            withAdmin(request, done, "users", [done, userId, reason](const AdminPrincipal &admin) {
                if (userId == admin.id || !validAuditReason(reason))
                {
                    (*done)(errorResponse("不能重置自己的密码，且重置原因必须为 3–500 个字符",
                                          k400BadRequest));
                    return;
                }
                std::string temporaryPassword;
                std::string passwordHash;
                try
                {
                    temporaryPassword = "Xi!" + Auth::randomToken(9);
                    passwordHash = Auth::hashPassword(temporaryPassword);
                }
                catch (...)
                {
                    (*done)(errorResponse("无法生成临时密码", k500InternalServerError));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH target AS MATERIALIZED (SELECT id,role FROM users WHERE id=$1),"
                    "changed AS (UPDATE users candidate SET password_hash=$2,must_change_password=TRUE "
                    " FROM target WHERE candidate.id=target.id AND (target.role='user' OR $3='super_admin') "
                    " RETURNING candidate.id),"
                    "revoked_users AS (DELETE FROM refresh_tokens WHERE user_id IN (SELECT id FROM changed)),"
                    "revoked_admins AS (DELETE FROM admin_refresh_tokens WHERE user_id IN (SELECT id FROM changed)) "
                    "SELECT target.id,EXISTS(SELECT 1 FROM changed) AS changed FROM target",
                    [done, admin, userId, temporaryPassword, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("用户不存在或无权重置此管理员", k404NotFound));
                            return;
                        }
                        if (!result[0]["changed"].as<bool>())
                        {
                            (*done)(errorResponse("普通管理员不能重置其他管理员的密码", k403Forbidden));
                            return;
                        }
                        RealtimeHub::instance().disconnectUser(userId, "密码已被管理员重置");
                        Json::Value details;
                        details["reason"] = reason;
                        audit(admin, "user.password.reset", "user", userId, details);
                        Json::Value body;
                        body["temporaryPassword"] = temporaryPassword;
                        body["mustChangePassword"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    userId, passwordHash, admin.role);
            });
        }, {Post});

    app().registerHandler("/api/admin/messages",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto query = request->getParameter("q").substr(0, 200);
            const auto conversationId = numericFilter(request->getParameter("conversationId"));
            const auto senderId = numericFilter(request->getParameter("senderId"));
            const auto requestedStatus = request->getParameter("status");
            const auto status = requestedStatus == "active" || requestedStatus == "recalled" ||
                                requestedStatus == "deleted" ? requestedStatus : "";
            const auto requestedType = request->getParameter("type");
            const auto messageType = requestedType == "text" || requestedType == "image" ||
                                     requestedType == "file" || requestedType == "system"
                                         ? requestedType : "";
            const auto from = request->getParameter("from");
            const auto to = request->getParameter("to");
            withAdmin(request, done, "messages", [=](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT message.id,message.conversation_id,conversation.type AS conversation_type,"
                    "COALESCE(conversation.name,'') AS conversation_name,"
                    "COALESCE(message.sender_id,message.group_ai_character_id) AS sender_id,"
                    "CASE WHEN message.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END AS sender_type,"
                    "COALESCE(sender.username::text,group_ai.name) AS sender_name,"
                    "COALESCE(sender.avatar_url,group_ai.avatar_url,'') AS sender_avatar,"
                    "char_length(message.content) AS content_length,message.message_type,"
                    "message.recalled_by,recaller.username::text AS recaller_name,"
                    "message.admin_deleted_by,deleter.username::text AS deleter_name,message.admin_delete_reason,"
                    + isoTimestampSql("message.created_at") + " AS created_at,"
                    + isoTimestampSql("message.recalled_at") + " AS recalled_at,"
                    + isoTimestampSql("message.deleted_at") + " AS deleted_at,"
                    "COUNT(*) OVER() AS total "
                    "FROM messages message "
                    "LEFT JOIN users sender ON sender.id=message.sender_id "
                    "LEFT JOIN group_ai_characters group_ai ON group_ai.id=message.group_ai_character_id "
                    "JOIN conversations conversation ON conversation.id=message.conversation_id "
                    "LEFT JOIN users recaller ON recaller.id=message.recalled_by "
                    "LEFT JOIN users deleter ON deleter.id=message.admin_deleted_by "
                    "WHERE ($1='' OR message.content ILIKE '%'||$1||'%' "
                    " OR COALESCE(sender.username::text,group_ai.name) ILIKE '%'||$1||'%' "
                    " OR message.id::text=$1) "
                    "AND ($2::text='' OR message.conversation_id=NULLIF($2::text,'')::bigint) "
                    "AND ($3::text='' OR COALESCE(message.sender_id,message.group_ai_character_id)"
                    " =NULLIF($3::text,'')::bigint) "
                    "AND ($4::text='' OR ($4='active' AND message.recalled_at IS NULL AND message.deleted_at IS NULL) "
                    " OR ($4='recalled' AND message.recalled_at IS NOT NULL AND message.deleted_at IS NULL) "
                    " OR ($4='deleted' AND message.deleted_at IS NOT NULL)) "
                    "AND ($5::text='' OR message.message_type=$5::varchar) "
                    "AND ($6::text='' OR message.created_at>=NULLIF($6::text,'')::timestamptz) "
                    "AND ($7::text='' OR message.created_at<(NULLIF($7::text,'')::date+INTERVAL '1 day')) "
                    "ORDER BY message.id DESC LIMIT $8::int OFFSET $9::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["messages"] = Json::arrayValue;
                        for (const auto &row : result)
                        {
                            Json::Value message;
                            message["id"] = Json::Int64(row["id"].as<int64_t>());
                            message["conversationId"] = Json::Int64(row["conversation_id"].as<int64_t>());
                            message["conversationType"] = row["conversation_type"].as<std::string>();
                            message["conversationName"] = row["conversation_name"].as<std::string>();
                            message["sender"]["id"] = Json::Int64(row["sender_id"].as<int64_t>());
                            message["sender"]["type"] = row["sender_type"].as<std::string>();
                            message["sender"]["username"] = row["sender_name"].as<std::string>();
                            message["sender"]["avatarUrl"] = row["sender_avatar"].as<std::string>();
                            message["contentLength"] = row["content_length"].as<int>();
                            message["messageType"] = row["message_type"].as<std::string>();
                            message["createdAt"] = row["created_at"].as<std::string>();
                            message["recalledAt"] = row["recalled_at"].isNull()
                                ? "" : row["recalled_at"].as<std::string>();
                            message["recalledBy"] = row["recalled_by"].isNull()
                                ? Json::Value() : Json::Value(Json::Int64(row["recalled_by"].as<int64_t>()));
                            message["recallerName"] = row["recaller_name"].isNull()
                                ? "" : row["recaller_name"].as<std::string>();
                            message["deletedAt"] = row["deleted_at"].isNull()
                                ? "" : row["deleted_at"].as<std::string>();
                            message["deletedBy"] = row["admin_deleted_by"].isNull()
                                ? Json::Value() : Json::Value(Json::Int64(row["admin_deleted_by"].as<int64_t>()));
                            message["deleterName"] = row["deleter_name"].isNull()
                                ? "" : row["deleter_name"].as<std::string>();
                            message["deleteReason"] = row["admin_delete_reason"].isNull()
                                ? "" : row["admin_delete_reason"].as<std::string>();
                            body["messages"].append(message);
                        }
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    query, conversationId, senderId, status, messageType, from, to,
                    pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/messages/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t messageId) {
            auto done = sharedCallback(std::move(callback));
            if (messageId <= 0)
            {
                (*done)(errorResponse("消息 ID 无效", k400BadRequest));
                return;
            }
            withAdmin(request, done, "messages", [done, messageId](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "SELECT message.id,message.conversation_id,conversation.type AS conversation_type,"
                    "COALESCE(conversation.name,'') AS conversation_name,"
                    "COALESCE(message.sender_id,message.group_ai_character_id) AS sender_id,"
                    "CASE WHEN message.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END AS sender_type,"
                    "COALESCE(sender.username::text,group_ai.name) AS sender_name,"
                    "COALESCE(sender.avatar_url,group_ai.avatar_url,'') AS sender_avatar,"
                    "message.content,message.message_type,message.metadata::text AS metadata_text,"
                    "message.recalled_by,recaller.username::text AS recaller_name,"
                    "message.admin_deleted_by,deleter.username::text AS deleter_name,message.admin_delete_reason,"
                    + isoTimestampSql("message.created_at") + " AS created_at,"
                    + isoTimestampSql("message.recalled_at") + " AS recalled_at,"
                    + isoTimestampSql("message.deleted_at") + " AS deleted_at "
                    "FROM messages message "
                    "LEFT JOIN users sender ON sender.id=message.sender_id "
                    "LEFT JOIN group_ai_characters group_ai ON group_ai.id=message.group_ai_character_id "
                    "JOIN conversations conversation ON conversation.id=message.conversation_id "
                    "LEFT JOIN users recaller ON recaller.id=message.recalled_by "
                    "LEFT JOIN users deleter ON deleter.id=message.admin_deleted_by "
                    "WHERE message.id=$1",
                    [done, admin, messageId](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("消息不存在", k404NotFound));
                            return;
                        }
                        const auto &row = result[0];
                        Json::Value message;
                        message["id"] = Json::Int64(row["id"].as<int64_t>());
                        message["conversationId"] = Json::Int64(row["conversation_id"].as<int64_t>());
                        message["conversationType"] = row["conversation_type"].as<std::string>();
                        message["conversationName"] = row["conversation_name"].as<std::string>();
                        message["sender"]["id"] = Json::Int64(row["sender_id"].as<int64_t>());
                        message["sender"]["type"] = row["sender_type"].as<std::string>();
                        message["sender"]["username"] = row["sender_name"].as<std::string>();
                        message["sender"]["avatarUrl"] = row["sender_avatar"].as<std::string>();
                        message["content"] = row["content"].as<std::string>();
                        message["contentLength"] = static_cast<Json::UInt64>(
                            utf8Length(row["content"].as<std::string>()));
                        message["messageType"] = row["message_type"].as<std::string>();
                        Json::Value metadata(Json::objectValue);
                        parseJson(row["metadata_text"].as<std::string>(), metadata);
                        message["metadata"] = metadata;
                        message["createdAt"] = row["created_at"].as<std::string>();
                        message["recalledAt"] = row["recalled_at"].isNull()
                            ? "" : row["recalled_at"].as<std::string>();
                        message["recalledBy"] = row["recalled_by"].isNull()
                            ? Json::Value() : Json::Value(Json::Int64(row["recalled_by"].as<int64_t>()));
                        message["recallerName"] = row["recaller_name"].isNull()
                            ? "" : row["recaller_name"].as<std::string>();
                        message["deletedAt"] = row["deleted_at"].isNull()
                            ? "" : row["deleted_at"].as<std::string>();
                        message["deletedBy"] = row["admin_deleted_by"].isNull()
                            ? Json::Value() : Json::Value(Json::Int64(row["admin_deleted_by"].as<int64_t>()));
                        message["deleterName"] = row["deleter_name"].isNull()
                            ? "" : row["deleter_name"].as<std::string>();
                        message["deleteReason"] = row["admin_delete_reason"].isNull()
                            ? "" : row["admin_delete_reason"].as<std::string>();
                        Json::Value details;
                        details["conversationId"] =
                            Json::Int64(row["conversation_id"].as<int64_t>());
                        details["senderId"] = Json::Int64(row["sender_id"].as<int64_t>());
                        details["messageType"] = row["message_type"].as<std::string>();
                        audit(admin, "message.content.viewed", "message", messageId, details);
                        (*done)(jsonResponse(message));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    messageId);
            });
        }, {Get});

    app().registerHandler("/api/admin/messages/{1}/recall",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t messageId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (messageId <= 0 || !validAuditReason(reason))
            {
                (*done)(errorResponse("撤回消息的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "messages", [done, messageId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH changed AS ("
                    " UPDATE messages SET recalled_at=NOW(),recalled_by=$2 "
                    " WHERE id=$1 AND recalled_at IS NULL AND deleted_at IS NULL "
                    " RETURNING conversation_id,sender_id,group_ai_character_id"
                    ") SELECT changed.conversation_id,"
                    "COALESCE(changed.sender_id,changed.group_ai_character_id) AS sender_id,"
                    "COALESCE(sender.username::text,group_ai.name) AS sender_name,"
                    "member.user_id FROM changed LEFT JOIN users sender ON sender.id=changed.sender_id "
                    "LEFT JOIN group_ai_characters group_ai ON group_ai.id=changed.group_ai_character_id "
                    "JOIN conversation_members member ON member.conversation_id=changed.conversation_id",
                    [done, admin, messageId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("消息不存在、已撤回或已删除", k409Conflict));
                            return;
                        }
                        const auto conversationId = result[0]["conversation_id"].as<int64_t>();
                        const auto senderId = result[0]["sender_id"].as<int64_t>();
                        const auto senderName = result[0]["sender_name"].as<std::string>();
                        std::vector<int64_t> targets;
                        targets.reserve(result.size());
                        for (const auto &row : result) targets.push_back(row["user_id"].as<int64_t>());
                        Json::Value event;
                        event["type"] = "message.recalled";
                        event["data"]["conversationId"] = Json::Int64(conversationId);
                        event["data"]["messageId"] = Json::Int64(messageId);
                        event["data"]["content"] = admin.username + " 以管理员身份撤回了 " + senderName + " 的消息";
                        RealtimeHub::instance().sendToTargets(targets, event);
                        Json::Value conversationEvent;
                        conversationEvent["type"] = "conversation.updated";
                        conversationEvent["data"]["conversationId"] =
                            Json::Int64(conversationId);
                        RealtimeHub::instance().sendToTargets(targets, conversationEvent);
                        AiService::instance().cancelGroupJobForTrigger(
                            messageId, "trigger message recalled by administrator");
                        Json::Value details;
                        details["reason"] = reason;
                        details["conversationId"] = Json::Int64(conversationId);
                        details["senderId"] = Json::Int64(senderId);
                        audit(admin, "message.recalled", "message", messageId, details);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    messageId, admin.id);
            });
        }, {Patch});

    app().registerHandler("/api/admin/messages/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t messageId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (messageId <= 0 || !validAuditReason(reason))
            {
                (*done)(errorResponse("删除消息的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "messages", [done, messageId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH changed AS ("
                    " UPDATE messages SET deleted_at=NOW(),admin_deleted_by=$2,admin_delete_reason=$3 "
                    " WHERE id=$1 AND deleted_at IS NULL "
                    " RETURNING conversation_id,sender_id,group_ai_character_id"
                    ") SELECT changed.conversation_id,"
                    "COALESCE(changed.sender_id,changed.group_ai_character_id) AS sender_id,"
                    "member.user_id "
                    "FROM changed JOIN conversation_members member "
                    "ON member.conversation_id=changed.conversation_id",
                    [done, admin, messageId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("消息不存在或已经删除", k409Conflict));
                            return;
                        }
                        const auto conversationId = result[0]["conversation_id"].as<int64_t>();
                        const auto senderId = result[0]["sender_id"].as<int64_t>();
                        std::vector<int64_t> targets;
                        targets.reserve(result.size());
                        for (const auto &row : result) targets.push_back(row["user_id"].as<int64_t>());
                        Json::Value event;
                        event["type"] = "message.deleted";
                        event["data"]["conversationId"] = Json::Int64(conversationId);
                        event["data"]["messageId"] = Json::Int64(messageId);
                        event["data"]["reason"] = "消息已被管理员删除";
                        RealtimeHub::instance().sendToTargets(targets, event);
                        Json::Value conversationEvent;
                        conversationEvent["type"] = "conversation.updated";
                        conversationEvent["data"]["conversationId"] =
                            Json::Int64(conversationId);
                        RealtimeHub::instance().sendToTargets(targets, conversationEvent);
                        AiService::instance().cancelGroupJobForTrigger(
                            messageId, "trigger message deleted by administrator");
                        Json::Value details;
                        details["reason"] = reason;
                        details["conversationId"] = Json::Int64(conversationId);
                        details["senderId"] = Json::Int64(senderId);
                        audit(admin, "message.deleted", "message", messageId, details);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    messageId, admin.id, reason);
            });
        }, {Delete});

    app().registerHandler("/api/admin/reports",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto query = request->getParameter("q").substr(0, 200);
            const auto requestedStatus = request->getParameter("status");
            const auto status = requestedStatus == "pending" || requestedStatus == "reviewing" ||
                                requestedStatus == "resolved" || requestedStatus == "rejected"
                                    ? requestedStatus : "";
            const auto requestedType = request->getParameter("type");
            const auto targetType = requestedType == "message" || requestedType == "moment" ||
                                    requestedType == "user" || requestedType == "conversation"
                                        ? requestedType : "";
            const auto from = request->getParameter("from");
            const auto to = request->getParameter("to");
            withAdmin(request, done, "reports", [=](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT report.id,report.reporter_id,COALESCE(reporter.username::text,'已注销用户') AS reporter_name,"
                    "report.target_type,report.target_id,report.reason,report.target_snapshot::text AS snapshot_text,"
                    "report.status,report.handled_by,COALESCE(handler.username::text,'') AS handler_name,"
                    "report.resolution," + isoTimestampSql("report.created_at") + " AS created_at,"
                    + isoTimestampSql("report.updated_at") + " AS updated_at,"
                    + isoTimestampSql("report.handled_at") + " AS handled_at,COUNT(*) OVER() AS total "
                    "FROM reports report LEFT JOIN users reporter ON reporter.id=report.reporter_id "
                    "LEFT JOIN users handler ON handler.id=report.handled_by "
                    "WHERE ($1='' OR report.reason ILIKE '%'||$1||'%' "
                    " OR reporter.username::text ILIKE '%'||$1||'%' OR report.id::text=$1 "
                    " OR report.target_id::text=$1) "
                    "AND ($2::text='' OR report.status=$2::varchar) "
                    "AND ($3::text='' OR report.target_type=$3::varchar) "
                    "AND ($4::text='' OR report.created_at>=NULLIF($4::text,'')::timestamptz) "
                    "AND ($5::text='' OR report.created_at<(NULLIF($5::text,'')::date+INTERVAL '1 day')) "
                    "ORDER BY CASE report.status WHEN 'pending' THEN 0 WHEN 'reviewing' THEN 1 ELSE 2 END,"
                    "report.id DESC LIMIT $6::int OFFSET $7::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["reports"] = Json::arrayValue;
                        for (const auto &row : result)
                        {
                            Json::Value report;
                            report["id"] = Json::Int64(row["id"].as<int64_t>());
                            if (!row["reporter_id"].isNull())
                                report["reporter"]["id"] = Json::Int64(row["reporter_id"].as<int64_t>());
                            report["reporter"]["username"] = row["reporter_name"].as<std::string>();
                            report["targetType"] = row["target_type"].as<std::string>();
                            report["targetId"] = Json::Int64(row["target_id"].as<int64_t>());
                            report["reason"] = row["reason"].as<std::string>();
                            Json::Value snapshot(Json::objectValue);
                            parseJson(row["snapshot_text"].as<std::string>(), snapshot);
                            report["targetSnapshot"] = snapshot;
                            report["status"] = row["status"].as<std::string>();
                            if (!row["handled_by"].isNull())
                                report["handler"]["id"] = Json::Int64(row["handled_by"].as<int64_t>());
                            report["handler"]["username"] = row["handler_name"].as<std::string>();
                            report["resolution"] = row["resolution"].as<std::string>();
                            report["createdAt"] = row["created_at"].as<std::string>();
                            report["updatedAt"] = row["updated_at"].as<std::string>();
                            report["handledAt"] = row["handled_at"].isNull()
                                ? "" : row["handled_at"].as<std::string>();
                            body["reports"].append(report);
                        }
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    query, status, targetType, from, to, pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/reports/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t reportId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto status = json ? (*json).get("status", "").asString() : "";
            const auto resolution = json ? (*json).get("resolution", "").asString() : "";
            if (reportId <= 0 || (status != "reviewing" && status != "resolved" && status != "rejected") ||
                !validAuditReason(resolution))
            {
                (*done)(errorResponse("举报处理状态无效，处理说明必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "reports", [done, reportId, status, resolution](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "UPDATE reports SET status=$2::varchar,resolution=$3,handled_by=$4,"
                    "handled_at=CASE WHEN $2::text IN ('resolved','rejected') THEN NOW() ELSE NULL END,"
                    "updated_at=NOW() WHERE id=$1 RETURNING reporter_id,target_type,target_id",
                    [done, admin, reportId, status, resolution](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("举报不存在", k404NotFound));
                            return;
                        }
                        Json::Value details;
                        details["status"] = status;
                        details["resolution"] = resolution;
                        details["targetType"] = result[0]["target_type"].as<std::string>();
                        details["targetId"] = Json::Int64(result[0]["target_id"].as<int64_t>());
                        audit(admin, "report." + status, "report", reportId, details);
                        if (!result[0]["reporter_id"].isNull())
                        {
                            Json::Value event;
                            event["type"] = "report.updated";
                            event["data"]["reportId"] = Json::Int64(reportId);
                            event["data"]["status"] = status;
                            RealtimeHub::instance().sendToTargets(
                                {result[0]["reporter_id"].as<int64_t>()}, event);
                        }
                        Json::Value body;
                        body["ok"] = true;
                        body["status"] = status;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    reportId, status, resolution, admin.id);
            });
        }, {Patch});

    app().registerHandler("/api/admin/files",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto prefix = request->getParameter("prefix").substr(0, 512);
            const auto continuationToken = request->getParameter("continuationToken").substr(0, 2048);
            int limit = 100;
            try
            {
                if (!request->getParameter("limit").empty())
                    limit = std::clamp(std::stoi(request->getParameter("limit")), 1, 200);
            }
            catch (...)
            {
                (*done)(errorResponse("文件分页参数无效", k400BadRequest));
                return;
            }
            withAdmin(request, done, "files", [done, prefix, continuationToken, limit](const AdminPrincipal &) {
                Storage::instance().list(prefix, continuationToken, limit,
                    [done](StorageListResult result) {
                        if (!result.ok)
                        {
                            (*done)(errorResponse(result.error, k502BadGateway));
                            return;
                        }
                        Json::Value body;
                        body["files"] = Json::arrayValue;
                        for (const auto &object : result.objects)
                        {
                            Json::Value file;
                            file["key"] = object.key;
                            file["url"] = "/files/" + object.key;
                            file["size"] = Json::Int64(object.size);
                            file["etag"] = object.etag;
                            file["lastModified"] = object.lastModified;
                            body["files"].append(file);
                        }
                        body["nextContinuationToken"] = result.nextContinuationToken;
                        (*done)(jsonResponse(body));
                    });
            });
        }, {Get});

    app().registerHandler("/api/admin/files",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto key = json ? (*json).get("key", "").asString() : "";
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (key.empty() || !validAuditReason(reason))
            {
                (*done)(errorResponse("文件标识无效，删除原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "files", [done, key, reason](const AdminPrincipal &admin) {
                Storage::instance().remove(key, [done, admin, key, reason](StorageDeleteResult result) {
                    if (!result.ok)
                    {
                        (*done)(errorResponse(result.error, k502BadGateway));
                        return;
                    }
                    Json::Value details;
                    details["key"] = key;
                    details["reason"] = reason;
                    audit(admin, "file.deleted", "file", 0, details);
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                });
            });
        }, {Delete});

    app().registerHandler("/api/admin/moments",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto query = request->getParameter("q").substr(0, 100);
            const auto requestedStatus = request->getParameter("status");
            const auto status = requestedStatus == "visible" || requestedStatus == "hidden"
                                    ? requestedStatus
                                    : "";
            const auto from = request->getParameter("from");
            const auto to = request->getParameter("to");
            withAdmin(request, done, "moments", [=](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT m.id,m.author_id,u.username::text AS author_name,"
                    "COALESCE(u.avatar_url,'') AS author_avatar,m.content,m.image_urls::text AS image_urls_text,"
                    "m.moderation_status,m.moderation_reason,m.moderated_by,"
                    + isoTimestampSql("m.moderated_at") + " AS moderated_at,"
                    + isoTimestampSql("m.created_at") + " AS created_at,"
                    + isoTimestampSql("m.updated_at") + " AS updated_at,"
                    "(SELECT COUNT(*) FROM moment_likes ml WHERE ml.moment_id=m.id) AS like_count,"
                    "(SELECT COUNT(*) FROM moment_comments mc WHERE mc.moment_id=m.id) AS comment_count,"
                    "COUNT(*) OVER() AS total "
                    "FROM moments m JOIN users u ON u.id=m.author_id "
                    "WHERE ($1='' OR m.content ILIKE '%'||$1||'%' OR u.username::text ILIKE '%'||$1||'%' "
                    " OR m.id::text=$1 OR m.author_id::text=$1) "
                    "AND ($2::text='' OR m.moderation_status=$2::varchar) "
                    "AND ($3::text='' OR m.created_at>=NULLIF($3::text,'')::timestamptz) "
                    "AND ($4::text='' OR m.created_at<(NULLIF($4::text,'')::date+INTERVAL '1 day')) "
                    "ORDER BY m.id DESC LIMIT $5::int OFFSET $6::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["moments"] = Json::arrayValue;
                        for (const auto &row : result) body["moments"].append(adminMomentFromRow(row));
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    query, status, from, to, pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/moments/{1}/moderation",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto status = json ? (*json)["status"].asString() : "";
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            withAdmin(request, done, "moments", [done, momentId, status, reason](const AdminPrincipal &admin) {
                if ((status != "visible" && status != "hidden") || utf8Length(reason) > 500)
                {
                    (*done)(errorResponse("动态审核状态或原因无效", k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "UPDATE moments SET moderation_status=$2::varchar,"
                    "moderation_reason=CASE WHEN $2::text='hidden' THEN $3 ELSE '' END,"
                    "moderated_at=CASE WHEN $2::text='hidden' THEN NOW() ELSE NULL END,"
                    "moderated_by=CASE WHEN $2::text='hidden' THEN $4::bigint ELSE NULL END "
                    "WHERE id=$1 RETURNING author_id",
                    [done, admin, momentId, status, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("动态不存在", k404NotFound));
                            return;
                        }
                        const auto authorId = result[0]["author_id"].as<int64_t>();
                        Json::Value details;
                        details["status"] = status;
                        details["reason"] = reason;
                        audit(admin, status == "hidden" ? "moment.hidden" : "moment.restored",
                              "moment", momentId, details);
                        Json::Value event;
                        event["type"] = "moment.moderated";
                        event["data"]["momentId"] = Json::Int64(momentId);
                        event["data"]["status"] = status;
                        event["data"]["reason"] = reason;
                        RealtimeHub::instance().sendToTargets({authorId}, event);
                        Json::Value body;
                        body["ok"] = true;
                        body["status"] = status;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    momentId, status, reason, admin.id);
            });
        }, {Patch});

    app().registerHandler("/api/admin/moments/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (!validAuditReason(reason))
            {
                (*done)(errorResponse("删除动态的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "moments", [done, momentId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "DELETE FROM moments WHERE id=$1 RETURNING author_id,content",
                    [done, admin, momentId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("动态不存在", k404NotFound));
                            return;
                        }
                        const auto authorId = result[0]["author_id"].as<int64_t>();
                        Json::Value details;
                        details["authorId"] = Json::Int64(authorId);
                        details["content"] = result[0]["content"].as<std::string>();
                        details["reason"] = reason;
                        audit(admin, "moment.deleted", "moment", momentId, details);
                        Json::Value event;
                        event["type"] = "moment.deleted";
                        event["data"]["momentId"] = Json::Int64(momentId);
                        event["data"]["reason"] = "动态因不符合社区规范被管理员删除";
                        RealtimeHub::instance().sendToTargets({authorId}, event);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    momentId);
            });
        }, {Delete});

    app().registerHandler("/api/admin/groups",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto query = request->getParameter("q").substr(0, 100);
            const auto type = request->getParameter("type");
            const auto mandatoryParameter = request->getParameter("mandatory");
            const auto mandatory = mandatoryParameter == "true" || mandatoryParameter == "false"
                                       ? mandatoryParameter
                                       : "";
            const auto deletedParameter = request->getParameter("deleted");
            const auto deleted = deletedParameter == "true" || deletedParameter == "all"
                                     ? deletedParameter
                                     : "false";
            const auto from = request->getParameter("from");
            const auto to = request->getParameter("to");
            int minMembers = 0;
            int maxMembers = 100000;
            try
            {
                if (!request->getParameter("minMembers").empty()) minMembers = std::max(0, std::stoi(request->getParameter("minMembers")));
                if (!request->getParameter("maxMembers").empty()) maxMembers = std::max(minMembers, std::stoi(request->getParameter("maxMembers")));
            }
            catch (...) {}
            withAdmin(request, done, "groups", [=](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT c.id,c.type,COALESCE(c.name,'') AS name,COALESCE(c.avatar_url,'') AS avatar_url,"
                    "c.owner_id,c.is_mandatory,c.deleted_by," + isoTimestampSql("c.deleted_at") + " AS deleted_at,"
                    + isoTimestampSql("c.created_at") + " AS created_at,"
                    "(COUNT(cm.user_id)+(SELECT COUNT(*) FROM group_ai_characters group_ai "
                    " WHERE group_ai.conversation_id=c.id AND group_ai.enabled)) AS member_count,"
                    "COUNT(*) OVER() AS total "
                    "FROM conversations c LEFT JOIN conversation_members cm ON cm.conversation_id=c.id "
                    "WHERE ($1='' OR c.name ILIKE '%'||$1||'%' OR c.id::text=$1) "
                    "AND ($2::text='' OR c.type=$2::varchar) AND ($3::text='' OR c.created_at >= NULLIF($3::text,'')::timestamptz) "
                    "AND ($4::text='' OR c.created_at < (NULLIF($4::text,'')::date + INTERVAL '1 day')) "
                    "AND ($5::text='' OR c.is_mandatory=$5::boolean) "
                    "AND ($6::text='all' OR ($6::text='true' AND c.deleted_at IS NOT NULL) "
                    " OR ($6::text='false' AND c.deleted_at IS NULL)) "
                    "GROUP BY c.id HAVING "
                    "(COUNT(cm.user_id)+(SELECT COUNT(*) FROM group_ai_characters group_ai "
                    " WHERE group_ai.conversation_id=c.id AND group_ai.enabled)) >= $7::int AND "
                    "(COUNT(cm.user_id)+(SELECT COUNT(*) FROM group_ai_characters group_ai "
                    " WHERE group_ai.conversation_id=c.id AND group_ai.enabled)) <= $8::int "
                    "ORDER BY c.id DESC LIMIT $9::int OFFSET $10::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["groups"] = Json::arrayValue;
                        for (const auto &row : result)
                        {
                            Json::Value group;
                            group["id"] = Json::Int64(row["id"].as<int64_t>());
                            group["type"] = row["type"].as<std::string>();
                            group["name"] = row["name"].as<std::string>();
                            group["avatarUrl"] = row["avatar_url"].as<std::string>();
                            group["mandatory"] = row["is_mandatory"].as<bool>();
                            if (!row["owner_id"].isNull()) group["ownerId"] = Json::Int64(row["owner_id"].as<int64_t>());
                            if (!row["deleted_by"].isNull()) group["deletedBy"] = Json::Int64(row["deleted_by"].as<int64_t>());
                            group["deletedAt"] = row["deleted_at"].isNull() ? "" : row["deleted_at"].as<std::string>();
                            group["createdAt"] = row["created_at"].as<std::string>();
                            group["memberCount"] = Json::Int64(row["member_count"].as<int64_t>());
                            body["groups"].append(group);
                        }
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    query, type, from, to, mandatory, deleted,
                    minMembers, maxMembers, pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/groups/{1}/ai-character",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            withAdmin(request, done, "groups", [done, groupId](const AdminPrincipal &admin) {
                if (!hasAdminPermission(admin, "ai"))
                {
                    (*done)(errorResponse("需要同时拥有群聊管理和 AI 管理权限",
                                          k403Forbidden));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "SELECT conversation.type,conversation.deleted_at,"
                    " character.id,character.name,character.description,"
                    " COALESCE(character.avatar_url,'') AS avatar_url,"
                    " COALESCE(character.background_url,'') AS background_url,"
                    " character.system_prompt,character.context_message_count,character.enabled,"
                    + isoTimestampSql("character.created_at") + " AS created_at,"
                    + isoTimestampSql("character.updated_at") + " AS updated_at "
                    "FROM conversations conversation "
                    "LEFT JOIN group_ai_characters character "
                    " ON character.conversation_id=conversation.id "
                    "WHERE conversation.id=$1",
                    [done](const orm::Result &result) {
                        if (result.empty() ||
                            result[0]["type"].as<std::string>() != "group")
                        {
                            (*done)(errorResponse("仅群聊可以配置 AI 角色", k404NotFound));
                            return;
                        }
                        Json::Value body;
                        body["configured"] = !result[0]["id"].isNull();
                        if (!body["configured"].asBool())
                        {
                            body["character"] = Json::nullValue;
                            (*done)(jsonResponse(body));
                            return;
                        }
                        body["character"]["id"] =
                            Json::Int64(result[0]["id"].as<int64_t>());
                        body["character"]["name"] = result[0]["name"].as<std::string>();
                        body["character"]["description"] =
                            result[0]["description"].as<std::string>();
                        body["character"]["avatarUrl"] =
                            result[0]["avatar_url"].as<std::string>();
                        body["character"]["backgroundUrl"] =
                            result[0]["background_url"].as<std::string>();
                        body["character"]["systemPrompt"] =
                            result[0]["system_prompt"].as<std::string>();
                        body["character"]["contextMessageCount"] =
                            result[0]["context_message_count"].as<int>();
                        body["character"]["enabled"] = result[0]["enabled"].as<bool>();
                        body["character"]["createdAt"] =
                            result[0]["created_at"].as<std::string>();
                        body["character"]["updatedAt"] =
                            result[0]["updated_at"].as<std::string>();
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) {
                        dbFailure(done, error);
                    },
                    groupId);
            });
        }, {Get});

    app().registerHandler("/api/admin/groups/{1}/ai-character",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto name = (*json).get("name", "").asString();
            const auto description = (*json).get("description", "").asString();
            const auto avatarUrl = (*json).get("avatarUrl", "").asString();
            const auto backgroundUrl = (*json).get("backgroundUrl", "").asString();
            const auto systemPrompt = (*json).get("systemPrompt", "").asString();
            const auto contextMessageCount =
                (*json).get("contextMessageCount", 30).asInt();
            const auto enabled = (*json).get("enabled", true).asBool();
            const auto reason = (*json).get("reason", "").asString();
            if (utf8Length(name) < 2 || utf8Length(name) > 40 ||
                utf8Length(description) > 500 ||
                utf8Length(systemPrompt) < 1 || utf8Length(systemPrompt) > 8000 ||
                contextMessageCount < 10 || contextMessageCount > 100 ||
                !validStoredFileUrl(avatarUrl) ||
                !validStoredFileUrl(backgroundUrl) ||
                !validAuditReason(reason))
            {
                (*done)(errorResponse(
                    "角色名需为 2–40 个字符，人设不能为空，上下文条数需为 10–100，且必须填写操作原因",
                    k400BadRequest));
                return;
            }
            withAdmin(request, done, "groups",
                [=](const AdminPrincipal &admin) {
                    if (!hasAdminPermission(admin, "ai"))
                    {
                        (*done)(errorResponse("需要同时拥有群聊管理和 AI 管理权限",
                                              k403Forbidden));
                        return;
                    }
                    app().getDbClient()->execSqlAsync(
                        "WITH target AS MATERIALIZED ("
                        " SELECT id FROM conversations WHERE id=$1 AND type='group' "
                        " AND deleted_at IS NULL"
                        "), previous AS MATERIALIZED ("
                        " SELECT * FROM group_ai_characters WHERE conversation_id=$1"
                        "), saved AS ("
                        " INSERT INTO group_ai_characters("
                        " conversation_id,name,description,avatar_url,background_url,"
                        " system_prompt,context_message_count,enabled,created_by,updated_by)"
                        " SELECT target.id,$2,$3,NULLIF($4,''),NULLIF($5,''),$6,$7,$8,$9,$9 "
                        " FROM target "
                        " ON CONFLICT(conversation_id) DO UPDATE SET "
                        " name=EXCLUDED.name,description=EXCLUDED.description,"
                        " avatar_url=EXCLUDED.avatar_url,background_url=EXCLUDED.background_url,"
                        " system_prompt=EXCLUDED.system_prompt,"
                        " context_message_count=EXCLUDED.context_message_count,"
                        " enabled=EXCLUDED.enabled,updated_by=EXCLUDED.updated_by,updated_at=NOW() "
                        " RETURNING *"
                        ") SELECT saved.id,saved.name,saved.description,"
                        " COALESCE(saved.avatar_url,'') AS avatar_url,"
                        " COALESCE(saved.background_url,'') AS background_url,"
                        " saved.context_message_count,saved.enabled,"
                        " NOT EXISTS(SELECT 1 FROM previous) AS created,"
                        " COALESCE((SELECT name<>$2 FROM previous),TRUE) AS name_changed,"
                        " COALESCE((SELECT system_prompt<>$6 FROM previous),TRUE) AS prompt_changed,"
                        " COALESCE((SELECT description<>$3 FROM previous),TRUE) AS description_changed,"
                        " COALESCE((SELECT COALESCE(avatar_url,'')<>$4 FROM previous),TRUE) AS avatar_changed,"
                        " COALESCE((SELECT COALESCE(background_url,'')<>$5 FROM previous),TRUE) AS background_changed,"
                        " COALESCE((SELECT enabled FROM previous),FALSE) AS previous_enabled "
                        "FROM saved",
                        [=](const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse(
                                    "群聊不存在、已解散或不是群聊",
                                    k404NotFound));
                                return;
                            }
                            const auto characterId = result[0]["id"].as<int64_t>();
                            const auto created = result[0]["created"].as<bool>();
                            const auto previousEnabled =
                                result[0]["previous_enabled"].as<bool>();
                            if (!enabled)
                                AiService::instance().cancelGroupJobsForConversation(
                                    groupId, "group AI disabled");

                            Json::Value details;
                            details["reason"] = reason;
                            details["name"] = name;
                            details["nameChanged"] =
                                result[0]["name_changed"].as<bool>();
                            details["enabled"] = enabled;
                            details["contextMessageCount"] = contextMessageCount;
                            details["promptChanged"] =
                                result[0]["prompt_changed"].as<bool>();
                            details["descriptionChanged"] =
                                result[0]["description_changed"].as<bool>();
                            details["avatarChanged"] =
                                result[0]["avatar_changed"].as<bool>();
                            details["backgroundChanged"] =
                                result[0]["background_changed"].as<bool>();
                            audit(admin,
                                  created ? "group_ai.created"
                                          : (previousEnabled != enabled
                                              ? (enabled ? "group_ai.enabled"
                                                         : "group_ai.disabled")
                                              : "group_ai.updated"),
                                  "group_ai_character",
                                  characterId,
                                  details);
                            Json::Value event;
                            event["type"] = "conversation.updated";
                            event["data"]["conversationId"] = Json::Int64(groupId);
                            event["data"]["groupAiChanged"] = true;
                            RealtimeHub::instance().broadcast(event);

                            Json::Value body;
                            body["character"]["id"] = Json::Int64(characterId);
                            body["character"]["name"] = name;
                            body["character"]["description"] = description;
                            body["character"]["avatarUrl"] = avatarUrl;
                            body["character"]["backgroundUrl"] = backgroundUrl;
                            body["character"]["systemPrompt"] = systemPrompt;
                            body["character"]["contextMessageCount"] =
                                contextMessageCount;
                            body["character"]["enabled"] = enabled;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) {
                            dbFailure(done, error);
                        },
                        groupId, name, description, avatarUrl, backgroundUrl,
                        systemPrompt, contextMessageCount, enabled, admin.id);
                });
        }, {Put});

    app().registerHandler("/api/admin/groups/{1}/ai-character/uploads/presign",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto fileName = (*json).get("fileName", "").asString();
            const auto mimeType = (*json).get("mimeType", "").asString();
            const auto size = (*json).get("size", Json::UInt64(0)).asUInt64();
            if (fileName.empty() || fileName.size() > 255 ||
                mimeType.rfind("image/", 0) != 0 ||
                !Storage::allowedMime(mimeType) ||
                size == 0 || size > 10 * 1024 * 1024)
            {
                (*done)(errorResponse("仅支持不超过 10MB 的图片", k415UnsupportedMediaType));
                return;
            }
            withAdmin(request, done, "groups",
                [=](const AdminPrincipal &admin) {
                    if (!hasAdminPermission(admin, "ai"))
                    {
                        (*done)(errorResponse("需要同时拥有群聊管理和 AI 管理权限",
                                              k403Forbidden));
                        return;
                    }
                    const auto rate = RedisBus::instance().consumeRateLimit(
                        admin.id, "admin_group_ai_upload", 20, 600);
                    if (!rate.allowed)
                    {
                        (*done)(errorResponse("上传操作过于频繁", k429TooManyRequests));
                        return;
                    }
                    app().getDbClient()->execSqlAsync(
                        "SELECT 1 FROM conversations WHERE id=$1 AND type='group' "
                        "AND deleted_at IS NULL",
                        [=](const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse("群聊不存在或已解散",
                                                      k404NotFound));
                                return;
                            }
                            const auto upload =
                                Storage::instance().presignUpload(mimeType);
                            if (!upload.ok)
                            {
                                (*done)(errorResponse(upload.error, k502BadGateway));
                                return;
                            }
                            Json::Value body;
                            body["uploadUrl"] = upload.uploadUrl;
                            body["url"] = "/files/" + upload.key;
                            body["fileName"] = fileName;
                            body["size"] = size;
                            body["mimeType"] = mimeType;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) {
                            dbFailure(done, error);
                        },
                        groupId);
                });
        }, {Post});

    app().registerHandler("/api/admin/groups/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            withAdmin(request, done, "groups", [done, groupId](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT c.id,c.type,COALESCE(c.name,'') AS name,COALESCE(c.avatar_url,'') AS avatar_url,"
                    "COALESCE(c.background_url,'') AS background_url,c.description,c.owner_id,c.is_mandatory,c.deleted_by,"
                    + isoTimestampSql("c.deleted_at") + " AS deleted_at,"
                    + isoTimestampSql("c.created_at") + " AS created_at,"
                    "COALESCE((SELECT json_agg(item)::text FROM ("
                    " SELECT u.id,u.username::text AS username,COALESCE(u.avatar_url,'') AS \"avatarUrl\",cm.role,"
                    + isoTimestampSql("cm.joined_at") + " AS \"joinedAt\""
                    " FROM conversation_members cm JOIN users u ON u.id=cm.user_id"
                    " WHERE cm.conversation_id=c.id ORDER BY CASE cm.role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 ELSE 2 END,u.id) item),'[]') AS members_json,"
                    "COALESCE((SELECT json_build_object("
                    " 'id',group_ai.id,'username',group_ai.name,'avatarUrl',COALESCE(group_ai.avatar_url,''),"
                    " 'backgroundUrl',COALESCE(group_ai.background_url,''),'bio',group_ai.description,"
                    " 'role','ai','memberType','ai')::text "
                    " FROM group_ai_characters group_ai "
                    " WHERE group_ai.conversation_id=c.id AND group_ai.enabled),'') AS ai_member_json,"
                    "(SELECT COUNT(*) FROM messages WHERE conversation_id=c.id) AS messages_total,"
                    "(SELECT COUNT(*) FROM messages WHERE conversation_id=c.id AND created_at>=CURRENT_DATE) AS messages_today "
                    "FROM conversations c WHERE c.id=$1",
                    [done](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("会话不存在", k404NotFound));
                            return;
                        }
                        const auto &row = result[0];
                        Json::Value body;
                        body["group"]["id"] = Json::Int64(row["id"].as<int64_t>());
                        body["group"]["type"] = row["type"].as<std::string>();
                        body["group"]["name"] = row["name"].as<std::string>();
                        body["group"]["avatarUrl"] = row["avatar_url"].as<std::string>();
                        body["group"]["backgroundUrl"] = row["background_url"].as<std::string>();
                        body["group"]["description"] = row["description"].as<std::string>();
                        body["group"]["mandatory"] = row["is_mandatory"].as<bool>();
                        body["group"]["deletedAt"] = row["deleted_at"].isNull() ? "" : row["deleted_at"].as<std::string>();
                        if (!row["deleted_by"].isNull())
                            body["group"]["deletedBy"] = Json::Int64(row["deleted_by"].as<int64_t>());
                        body["group"]["createdAt"] = row["created_at"].as<std::string>();
                        if (!row["owner_id"].isNull()) body["group"]["ownerId"] = Json::Int64(row["owner_id"].as<int64_t>());
                        body["members"] = parseJsonArray(row, "members_json");
                        if (!row["ai_member_json"].isNull() &&
                            !row["ai_member_json"].as<std::string>().empty())
                        {
                            Json::Value aiMember;
                            if (parseJson(row["ai_member_json"].as<std::string>(), aiMember))
                                body["members"].append(aiMember);
                        }
                        body["messageStats"]["total"] = Json::Int64(row["messages_total"].as<int64_t>());
                        body["messageStats"]["today"] = Json::Int64(row["messages_today"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId);
            });
        }, {Get});

    app().registerHandler("/api/admin/groups/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            withAdmin(request, done, "groups", [done, json, groupId, reason](const AdminPrincipal &admin) {
                if (!json)
                {
                    (*done)(errorResponse("请求格式无效", k400BadRequest));
                    return;
                }
                const auto name = (*json).get("name", "").asString();
                const auto description = (*json).get("description", "").asString();
                const auto avatar = (*json).get("avatarUrl", "").asString();
                const auto background = (*json).get("backgroundUrl", "").asString();
                if (name.empty() || utf8Length(name) > 80 || utf8Length(description) > 500 ||
                    !validStoredFileUrl(avatar) || !validStoredFileUrl(background) ||
                    !validAuditReason(reason))
                {
                    (*done)(errorResponse("群资料格式无效，操作原因必须为 3–500 个字符", k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "UPDATE conversations SET name=$2,description=$3,avatar_url=NULLIF($4,''),background_url=NULLIF($5,'') "
                    "WHERE id=$1 AND type='group' AND deleted_at IS NULL RETURNING id",
                    [done, admin, groupId, name, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("群聊不存在", k404NotFound));
                            return;
                        }
                        Json::Value details;
                        details["name"] = name;
                        details["reason"] = reason;
                        audit(admin, "group.profile.updated", "conversation", groupId, details);
                        Json::Value event;
                        event["type"] = "conversation.updated";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        RealtimeHub::instance().broadcast(event);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId, name, description, avatar, background);
            });
        }, {Patch});

    app().registerHandler("/api/admin/groups/{1}/mandatory",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json || !(*json).isMember("mandatory") || !(*json)["mandatory"].isBool())
            {
                (*done)(errorResponse("特殊群聊设置无效", k400BadRequest));
                return;
            }
            const auto mandatory = (*json)["mandatory"].asBool();
            const auto reason = (*json).get("reason", "").asString();
            if (!validAuditReason(reason))
            {
                (*done)(errorResponse("切换特殊群聊的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "groups", [done, groupId, mandatory, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH changed AS ("
                    " UPDATE conversations conversation SET is_mandatory=$2::boolean,"
                    " owner_id=CASE WHEN $2::boolean AND EXISTS("
                    "   SELECT 1 FROM users owner_user WHERE owner_user.id=conversation.owner_id "
                    "   AND owner_user.interaction_restricted"
                    " ) THEN NULL ELSE conversation.owner_id END "
                    " WHERE conversation.id=$1 AND conversation.type='group' "
                    " AND conversation.deleted_at IS NULL RETURNING conversation.id"
                    "), removed AS ("
                    " DELETE FROM conversation_members membership USING changed,users member_user "
                    " WHERE $2::boolean AND membership.conversation_id=changed.id "
                    " AND membership.user_id=member_user.id AND member_user.interaction_restricted "
                    " RETURNING membership.user_id"
                    "), added AS ("
                    " INSERT INTO conversation_members(conversation_id,user_id,role) "
                    " SELECT changed.id,users.id,'member' FROM changed CROSS JOIN users "
                    " WHERE $2::boolean AND NOT users.interaction_restricted "
                    " ON CONFLICT DO NOTHING RETURNING user_id"
                    ") SELECT changed.id,(SELECT COUNT(*) FROM added) AS added_count,"
                    "COALESCE((SELECT json_agg(user_id)::text FROM removed),'[]') AS removed_users_json "
                    "FROM changed",
                    [done, admin, groupId, mandatory, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("群聊不存在", k404NotFound));
                            return;
                        }
                        const auto addedCount = result[0]["added_count"].as<int64_t>();
                        Json::Value removedUsers(Json::arrayValue);
                        parseJson(result[0]["removed_users_json"].as<std::string>(), removedUsers);
                        for (const auto &removedUserId : removedUsers)
                        {
                            Json::Value removed;
                            removed["type"] = "conversation.kicked";
                            removed["data"]["conversationId"] = Json::Int64(groupId);
                            removed["data"]["userId"] = removedUserId;
                            removed["data"]["reason"] = "受限账号不会加入特殊群聊";
                            RealtimeHub::instance().sendToTargets({removedUserId.asInt64()}, removed);
                        }
                        Json::Value details;
                        details["mandatory"] = mandatory;
                        details["reason"] = reason;
                        details["addedCount"] = Json::Int64(addedCount);
                        details["removedRestrictedCount"] = static_cast<Json::UInt64>(removedUsers.size());
                        audit(admin, mandatory ? "group.mandatory.enabled" : "group.mandatory.disabled",
                              "conversation", groupId, details);
                        Json::Value event;
                        event["type"] = "conversation.updated";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        event["data"]["mandatory"] = mandatory;
                        RealtimeHub::instance().broadcast(event);
                        Json::Value body;
                        body["ok"] = true;
                        body["mandatory"] = mandatory;
                        body["addedCount"] = Json::Int64(addedCount);
                        body["removedRestrictedCount"] = static_cast<Json::UInt64>(removedUsers.size());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId, mandatory);
            });
        }, {Patch});

    app().registerHandler("/api/admin/groups/{1}/members",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto userId = json ? (*json)["userId"].asInt64() : 0;
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (groupId <= 0 || userId <= 0 || !validAuditReason(reason))
            {
                (*done)(errorResponse("群聊或用户无效，操作原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "groups", [done, groupId, userId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH group_info AS (SELECT id FROM conversations "
                    " WHERE id=$1 AND type='group' AND deleted_at IS NULL),"
                    "user_info AS (SELECT id,interaction_restricted FROM users WHERE id=$2),"
                    "inserted AS ("
                    " INSERT INTO conversation_members(conversation_id,user_id,role) "
                    " SELECT group_info.id,user_info.id,'member' FROM group_info CROSS JOIN user_info "
                    " WHERE NOT user_info.interaction_restricted "
                    " ON CONFLICT DO NOTHING RETURNING user_id"
                    ") SELECT EXISTS(SELECT 1 FROM group_info) AS group_exists,"
                    "EXISTS(SELECT 1 FROM user_info) AS user_exists,"
                    "COALESCE((SELECT interaction_restricted FROM user_info),FALSE) AS restricted,"
                    "EXISTS(SELECT 1 FROM inserted) AS added",
                    [done, admin, groupId, userId, reason](const orm::Result &result) {
                        const auto &row = result[0];
                        if (!row["group_exists"].as<bool>() || !row["user_exists"].as<bool>())
                        {
                            (*done)(errorResponse("群聊或用户不存在", k404NotFound));
                            return;
                        }
                        if (row["restricted"].as<bool>())
                        {
                            (*done)(errorResponse("受限账号不能被强制加入群聊", k409Conflict));
                            return;
                        }
                        const auto added = row["added"].as<bool>();
                        Json::Value details;
                        details["userId"] = Json::Int64(userId);
                        details["added"] = added;
                        details["reason"] = reason;
                        audit(admin, "group.member.force_added", "conversation", groupId, details);
                        Json::Value event;
                        event["type"] = "conversation.updated";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        event["data"]["forced"] = true;
                        RealtimeHub::instance().sendToTargets({userId}, event);
                        Json::Value body;
                        body["ok"] = true;
                        body["added"] = added;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId, userId);
            });
        }, {Post});

    app().registerHandler("/api/admin/groups/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (!validAuditReason(reason))
            {
                (*done)(errorResponse("解散群聊的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "groups", [done, groupId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH deleted AS ("
                    " UPDATE conversations SET deleted_at=NOW(),deleted_by=$2 "
                    " WHERE id=$1 AND type='group' AND deleted_at IS NULL RETURNING id"
                    ") SELECT deleted.id,COALESCE(("
                    " SELECT json_agg(user_id)::text FROM conversation_members WHERE conversation_id=deleted.id"
                    "),'[]') AS targets_json FROM deleted",
                    [done, admin, groupId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("群聊不存在", k404NotFound));
                            return;
                        }
                        std::vector<int64_t> targets;
                        Json::Value targetValues(Json::arrayValue);
                        parseJson(result[0]["targets_json"].as<std::string>(), targetValues);
                        for (const auto &target : targetValues) targets.push_back(target.asInt64());
                        Json::Value event;
                        event["type"] = "conversation.deleted";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        event["data"]["reason"] = "群聊已被管理员解散";
                        RealtimeHub::instance().sendToTargets(targets, event);
                        AiService::instance().cancelGroupJobsForConversation(
                            groupId, "group dissolved by administrator");
                        Json::Value details;
                        details["reason"] = reason;
                        audit(admin, "group.dissolved", "conversation", groupId, details);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId, admin.id);
            });
        }, {Delete});

    app().registerHandler("/api/admin/groups/{1}/restore",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (!validAuditReason(reason))
            {
                (*done)(errorResponse("恢复群聊的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "groups", [done, groupId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "WITH restored AS ("
                    " UPDATE conversations SET deleted_at=NULL,deleted_by=NULL "
                    " WHERE id=$1 AND type='group' AND deleted_at IS NOT NULL "
                    " RETURNING id,is_mandatory"
                    "), removed AS ("
                    " DELETE FROM conversation_members membership USING restored,users member_user "
                    " WHERE membership.conversation_id=restored.id AND membership.user_id=member_user.id "
                    " AND member_user.interaction_restricted RETURNING membership.user_id"
                    "), added AS ("
                    " INSERT INTO conversation_members(conversation_id,user_id,role) "
                    " SELECT restored.id,users.id,'member' FROM restored CROSS JOIN users "
                    " WHERE restored.is_mandatory AND NOT users.interaction_restricted "
                    " ON CONFLICT DO NOTHING RETURNING user_id"
                    ") SELECT restored.id,restored.is_mandatory,"
                    "COALESCE((SELECT json_agg(target.user_id)::text FROM ("
                    " SELECT membership.user_id FROM conversation_members membership "
                    " JOIN users member_user ON member_user.id=membership.user_id "
                    " WHERE membership.conversation_id=restored.id AND NOT member_user.interaction_restricted "
                    " UNION SELECT user_id FROM added"
                    ") target),'[]') AS targets_json,"
                    "(SELECT COUNT(*) FROM added) AS added_count FROM restored",
                    [done, admin, groupId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("已解散群聊不存在", k404NotFound));
                            return;
                        }
                        Json::Value targetValues(Json::arrayValue);
                        parseJson(result[0]["targets_json"].as<std::string>(), targetValues);
                        std::vector<int64_t> targets;
                        targets.reserve(targetValues.size());
                        for (const auto &target : targetValues) targets.push_back(target.asInt64());
                        Json::Value event;
                        event["type"] = "conversation.updated";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        event["data"]["restored"] = true;
                        RealtimeHub::instance().sendToTargets(targets, event);
                        Json::Value details;
                        details["mandatory"] = result[0]["is_mandatory"].as<bool>();
                        details["addedCount"] = Json::Int64(result[0]["added_count"].as<int64_t>());
                        details["reason"] = reason;
                        audit(admin, "group.restored", "conversation", groupId, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["addedCount"] = Json::Int64(result[0]["added_count"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId);
            });
        }, {Post});

    app().registerHandler("/api/admin/groups/{1}/owner",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto newOwnerId = json ? (*json)["newOwnerId"].asInt64() : 0;
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            withAdmin(request, done, "groups", [done, groupId, newOwnerId, reason](const AdminPrincipal &admin) {
                if (newOwnerId <= 0 || !validAuditReason(reason))
                {
                    (*done)(errorResponse("新群主无效，操作原因必须为 3–500 个字符", k400BadRequest));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "WITH active_group AS (SELECT id FROM conversations "
                    " WHERE id=$1 AND type='group' AND deleted_at IS NULL),"
                    "candidate AS (SELECT member.user_id FROM conversation_members member "
                    " WHERE member.conversation_id IN (SELECT id FROM active_group) "
                    " AND member.user_id=$2 AND member.role<>'owner' "
                    " AND NOT EXISTS(SELECT 1 FROM users candidate_user "
                    " WHERE candidate_user.id=member.user_id AND candidate_user.interaction_restricted)),"
                    "demoted AS (UPDATE conversation_members SET role='member' WHERE conversation_id=$1 AND role='owner' "
                    " AND EXISTS(SELECT 1 FROM candidate) RETURNING user_id),"
                    "promoted AS (UPDATE conversation_members SET role='owner' WHERE conversation_id=$1 "
                    " AND user_id IN (SELECT user_id FROM candidate) RETURNING user_id),"
                    "changed AS (UPDATE conversations SET owner_id=$2 WHERE id IN (SELECT id FROM active_group) "
                    " AND EXISTS(SELECT 1 FROM promoted) RETURNING id) SELECT id FROM changed",
                    [done, admin, groupId, newOwnerId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("群聊或目标成员不存在", k404NotFound));
                            return;
                        }
                        Json::Value details;
                        details["newOwnerId"] = Json::Int64(newOwnerId);
                        details["reason"] = reason;
                        audit(admin, "group.owner.transferred", "conversation", groupId, details);
                        Json::Value event;
                        event["type"] = "conversation.updated";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        RealtimeHub::instance().broadcast(event);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId, newOwnerId);
            });
        }, {Patch});

    app().registerHandler("/api/admin/groups/{1}/members/{2}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t groupId, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (!validAuditReason(reason))
            {
                (*done)(errorResponse("移除群成员的原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "groups", [done, groupId, userId, reason](const AdminPrincipal &admin) {
                app().getDbClient()->execSqlAsync(
                    "DELETE FROM conversation_members cm USING conversations c "
                    "WHERE cm.conversation_id=$1 AND cm.user_id=$2 AND cm.role<>'owner' "
                    "AND c.id=cm.conversation_id AND c.type='group' AND c.deleted_at IS NULL "
                    "AND NOT c.is_mandatory RETURNING cm.user_id",
                    [done, admin, groupId, userId, reason](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("成员不存在、不能直接移除群主，或特殊群聊不允许移出成员",
                                                  k409Conflict));
                            return;
                        }
                        Json::Value event;
                        event["type"] = "conversation.kicked";
                        event["data"]["conversationId"] = Json::Int64(groupId);
                        event["data"]["userId"] = Json::Int64(userId);
                        event["data"]["reason"] = "已被管理员移出群聊";
                        RealtimeHub::instance().sendToTargets({userId}, event);
                        Json::Value details;
                        details["userId"] = Json::Int64(userId);
                        details["reason"] = reason;
                        audit(admin, "group.member.removed", "conversation", groupId, details);
                        Json::Value body;
                        body["ok"] = true;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    groupId, userId);
            });
        }, {Delete});

    app().registerHandler("/api/admin/audit",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto adminFilter = request->getParameter("admin").substr(0, 100);
            const auto actionFilter = request->getParameter("action").substr(0, 100);
            const auto targetFilter = request->getParameter("target").substr(0, 100);
            const auto from = request->getParameter("from");
            const auto to = request->getParameter("to");
            const auto archived = request->getParameter("archived") == "true";
            withAdmin(request, done, "audit", [=](const AdminPrincipal &admin) {
                maybeArchiveAuditLogs();
                const std::string table = archived ? "admin_audit_logs_archive" : "admin_audit_logs";
                app().getDbClient()->execSqlAsync(
                    "SELECT id,admin_id,admin_name,action,target_type,target_id,details::text AS details_text,"
                    "ip_address," + isoTimestampSql("created_at") + " AS created_at,COUNT(*) OVER() AS total "
                    "FROM " + table + " WHERE ($1='super_admin' OR admin_id=$2) "
                    "AND ($3='' OR admin_name ILIKE '%'||$3||'%' OR admin_id::text=$3) "
                    "AND ($4='' OR action ILIKE '%'||$4||'%') "
                    "AND ($5='' OR target_type ILIKE '%'||$5||'%' OR target_id::text=$5) "
                    "AND ($6::text='' OR created_at >= NULLIF($6::text,'')::timestamptz) "
                    "AND ($7::text='' OR created_at < (NULLIF($7::text,'')::date+INTERVAL '1 day')) "
                    "ORDER BY id DESC LIMIT $8::int OFFSET $9::int",
                    [done, page, pageSize, archived](const orm::Result &result) {
                        Json::Value body;
                        body["logs"] = Json::arrayValue;
                        for (const auto &row : result)
                        {
                            Json::Value log;
                            log["id"] = Json::Int64(row["id"].as<int64_t>());
                            if (!row["admin_id"].isNull()) log["adminId"] = Json::Int64(row["admin_id"].as<int64_t>());
                            log["adminName"] = row["admin_name"].as<std::string>();
                            log["action"] = row["action"].as<std::string>();
                            log["targetType"] = row["target_type"].as<std::string>();
                            if (!row["target_id"].isNull()) log["targetId"] = Json::Int64(row["target_id"].as<int64_t>());
                            Json::Value details(Json::objectValue);
                            parseJson(row["details_text"].as<std::string>(), details);
                            log["details"] = details;
                            log["ipAddress"] = row["ip_address"].as<std::string>();
                            log["createdAt"] = row["created_at"].as<std::string>();
                            body["logs"].append(log);
                        }
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty() ? 0 : Json::Int64(result[0]["total"].as<int64_t>());
                        body["archived"] = archived;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    admin.role, admin.id, adminFilter, actionFilter, targetFilter, from, to,
                    pageSize, (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/audit/archive",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            const auto retentionDays = json ? (*json).get("retentionDays", 180).asInt() : 180;
            if (!validAuditReason(reason) || retentionDays < 30 || retentionDays > 3650)
            {
                (*done)(errorResponse("归档原因必须为 3–500 个字符，保留天数应为 30–3650",
                                      k400BadRequest));
                return;
            }
            withAdmin(request, done, "audit", [done, reason, retentionDays](const AdminPrincipal &admin) {
                if (admin.role != "super_admin")
                {
                    (*done)(errorResponse("只有超级管理员可以手动归档审计日志", k403Forbidden));
                    return;
                }
                app().getDbClient()->execSqlAsync(
                    "SELECT archive_admin_audit_logs($1::int,50000) AS archived_count",
                    [done, admin, reason, retentionDays](const orm::Result &result) {
                        const auto archivedCount = result[0]["archived_count"].as<int>();
                        Json::Value details;
                        details["reason"] = reason;
                        details["retentionDays"] = retentionDays;
                        details["archivedCount"] = archivedCount;
                        audit(admin, "audit.archived", "audit", 0, details);
                        Json::Value body;
                        body["ok"] = true;
                        body["archivedCount"] = archivedCount;
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    retentionDays);
            });
        }, {Post});

    app().registerHandler("/api/admin/ai/providers",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            withAdmin(request, done, "ai", [done](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT provider.id,provider.name,provider.provider_type,provider.api_format,"
                    " provider.base_url,provider.model,provider.api_key_encrypted<>'' AS has_api_key,"
                    " provider.enabled,provider.is_default,provider.concurrency_limit,"
                    " provider.active_jobs,provider.timeout_seconds,provider.max_output_tokens,"
                    " provider.temperature::double precision AS temperature,"
                    " " + isoTimestampSql("provider.created_at") + " AS created_at,"
                    " " + isoTimestampSql("provider.updated_at") + " AS updated_at,"
                    " ((SELECT COUNT(*) FROM ai_generation_jobs job "
                    "   WHERE job.provider_id=provider.id AND job.status='queued') + "
                    "  (SELECT COUNT(*) FROM group_ai_generation_jobs job "
                    "   WHERE job.provider_id=provider.id AND job.status='queued'))::integer AS queued_jobs "
                    "FROM ai_providers provider WHERE provider.deleted_at IS NULL "
                    "ORDER BY provider.is_default DESC,provider.enabled DESC,provider.id",
                    [done](const orm::Result &result) {
                        Json::Value body;
                        body["providers"] = Json::arrayValue;
                        for (const auto &row : result)
                            body["providers"].append(adminAiProviderFromRow(row));
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); });
            });
        }, {Get});

    app().registerHandler("/api/admin/ai/providers",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            AiProviderInput input;
            std::string validationError;
            if (!parseAiProviderInput(*json, true, input, validationError))
            {
                (*done)(errorResponse(validationError, k400BadRequest));
                return;
            }
            std::string encryptedKey;
            try { encryptedKey = AiService::encryptApiKey(input.apiKey); }
            catch (const std::exception &error)
            {
                (*done)(errorResponse(error.what(), k500InternalServerError));
                return;
            }
            withAdmin(request, done, "ai",
                [done, input, encryptedKey = std::move(encryptedKey)](const AdminPrincipal &admin) {
                    app().getDbClient()->execSqlAsync(
                        "WITH cleared AS ("
                        " UPDATE ai_providers SET is_default=FALSE,updated_at=NOW() "
                        " WHERE $12::boolean AND is_default AND deleted_at IS NULL"
                        "), inserted AS ("
                        " INSERT INTO ai_providers("
                        " name,provider_type,api_format,base_url,model,api_key_encrypted,"
                        " enabled,is_default,concurrency_limit,timeout_seconds,max_output_tokens,"
                        " temperature,created_by"
                        ") VALUES($1,$2,$3,$4,$5,$6,$7,"
                        " CASE WHEN $12::boolean OR NOT EXISTS("
                        "   SELECT 1 FROM ai_providers WHERE is_default AND deleted_at IS NULL"
                        " ) THEN TRUE ELSE FALSE END,"
                        " $8,$9,$10,$11,$13) "
                        " RETURNING *"
                        ") "
                        "SELECT inserted.id,inserted.name,inserted.provider_type,inserted.api_format,"
                        " inserted.base_url,inserted.model,TRUE AS has_api_key,inserted.enabled,"
                        " inserted.is_default,inserted.concurrency_limit,inserted.active_jobs,"
                        " inserted.timeout_seconds,inserted.max_output_tokens,"
                        " inserted.temperature::double precision AS temperature,"
                        " " + isoTimestampSql("inserted.created_at") + " AS created_at,"
                        " " + isoTimestampSql("inserted.updated_at") + " AS updated_at,"
                        " 0::integer AS queued_jobs FROM inserted",
                        [done, admin, input](const orm::Result &result) {
                            const auto providerId = result[0]["id"].as<int64_t>();
                            Json::Value details;
                            details["reason"] = input.reason;
                            details["providerType"] = input.providerType;
                            details["apiFormat"] = input.apiFormat;
                            details["model"] = input.model;
                            details["concurrencyLimit"] = input.concurrencyLimit;
                            details["apiKeyConfigured"] = true;
                            audit(admin, "ai.provider.created", "ai_provider", providerId, details);
                            Json::Value body;
                            body["provider"] = adminAiProviderFromRow(result[0]);
                            (*done)(jsonResponse(body, k201Created));
                            AiService::instance().notifyQueue();
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        input.name,
                        input.providerType,
                        input.apiFormat,
                        input.baseUrl,
                        input.model,
                        encryptedKey,
                        input.enabled,
                        input.concurrencyLimit,
                        input.timeoutSeconds,
                        input.maxOutputTokens,
                        input.temperature,
                        input.isDefault,
                        admin.id);
                });
        }, {Post});

    app().registerHandler("/api/admin/ai/providers/{1}",
        [](const HttpRequestPtr &request,
           ResponseCallback &&callback,
           int64_t providerId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json || providerId <= 0)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            AiProviderInput input;
            std::string validationError;
            if (!parseAiProviderInput(*json, false, input, validationError))
            {
                (*done)(errorResponse(validationError, k400BadRequest));
                return;
            }
            std::string encryptedKey;
            if (!input.apiKey.empty())
            {
                try { encryptedKey = AiService::encryptApiKey(input.apiKey); }
                catch (const std::exception &error)
                {
                    (*done)(errorResponse(error.what(), k500InternalServerError));
                    return;
                }
            }
            withAdmin(request, done, "ai",
                [done, providerId, input, encryptedKey = std::move(encryptedKey)](
                    const AdminPrincipal &admin) {
                    app().getDbClient()->execSqlAsync(
                        "WITH cleared AS ("
                        " UPDATE ai_providers SET is_default=FALSE,updated_at=NOW() "
                        " WHERE $13::boolean AND id<>$1 AND is_default AND deleted_at IS NULL"
                        "), updated AS ("
                        " UPDATE ai_providers SET name=$2,provider_type=$3,api_format=$4,"
                        " base_url=$5,model=$6,"
                        " api_key_encrypted=CASE WHEN $7='' THEN api_key_encrypted ELSE $7 END,"
                        " enabled=$8,is_default=$13,concurrency_limit=$9,timeout_seconds=$10,"
                        " max_output_tokens=$11,temperature=$12,updated_at=NOW() "
                        " WHERE id=$1 AND deleted_at IS NULL RETURNING *"
                        ") "
                        "SELECT updated.id,updated.name,updated.provider_type,updated.api_format,"
                        " updated.base_url,updated.model,updated.api_key_encrypted<>'' AS has_api_key,"
                        " updated.enabled,updated.is_default,updated.concurrency_limit,"
                        " updated.active_jobs,updated.timeout_seconds,updated.max_output_tokens,"
                        " updated.temperature::double precision AS temperature,"
                        " " + isoTimestampSql("updated.created_at") + " AS created_at,"
                        " " + isoTimestampSql("updated.updated_at") + " AS updated_at,"
                        " ((SELECT COUNT(*) FROM ai_generation_jobs job "
                        "   WHERE job.provider_id=updated.id AND job.status='queued') + "
                        "  (SELECT COUNT(*) FROM group_ai_generation_jobs job "
                        "   WHERE job.provider_id=updated.id AND job.status='queued'))::integer AS queued_jobs "
                        "FROM updated",
                        [done, admin, providerId, input, keyUpdated = !encryptedKey.empty()](
                            const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse("供应商配置不存在", k404NotFound));
                                return;
                            }
                            Json::Value details;
                            details["reason"] = input.reason;
                            details["providerType"] = input.providerType;
                            details["apiFormat"] = input.apiFormat;
                            details["model"] = input.model;
                            details["concurrencyLimit"] = input.concurrencyLimit;
                            details["enabled"] = input.enabled;
                            details["apiKeyUpdated"] = keyUpdated;
                            audit(admin, "ai.provider.updated", "ai_provider", providerId, details);
                            Json::Value body;
                            body["provider"] = adminAiProviderFromRow(result[0]);
                            (*done)(jsonResponse(body));
                            AiService::instance().notifyQueue();
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        providerId,
                        input.name,
                        input.providerType,
                        input.apiFormat,
                        input.baseUrl,
                        input.model,
                        encryptedKey,
                        input.enabled,
                        input.concurrencyLimit,
                        input.timeoutSeconds,
                        input.maxOutputTokens,
                        input.temperature,
                        input.isDefault);
                });
        }, {Patch});

    app().registerHandler("/api/admin/ai/providers/{1}",
        [](const HttpRequestPtr &request,
           ResponseCallback &&callback,
           int64_t providerId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            if (providerId <= 0 || !validAuditReason(reason))
            {
                (*done)(errorResponse("删除原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "ai",
                [done, providerId, reason](const AdminPrincipal &admin) {
                    app().getDbClient()->execSqlAsync(
                        "WITH candidate AS ("
                        " SELECT provider.id,provider.is_default AS was_default "
                        " FROM ai_providers provider "
                        " WHERE provider.id=$1 AND provider.deleted_at IS NULL "
                        " AND NOT EXISTS("
                        "   SELECT 1 FROM ai_generation_jobs job "
                        "   WHERE job.provider_id=provider.id AND job.status IN ('queued','running')"
                        " ) AND NOT EXISTS("
                        "   SELECT 1 FROM group_ai_generation_jobs job "
                        "   WHERE job.provider_id=provider.id AND job.status IN ('queued','running')"
                        " ) FOR UPDATE"
                        "), removed AS ("
                        " UPDATE ai_providers provider "
                        " SET enabled=FALSE,is_default=FALSE,deleted_at=NOW(),updated_at=NOW() "
                        " FROM candidate WHERE provider.id=candidate.id "
                        " RETURNING provider.id,candidate.was_default"
                        "), fallback AS ("
                        " UPDATE ai_providers SET is_default=TRUE,updated_at=NOW() "
                        " WHERE id=("
                        "   SELECT id FROM ai_providers WHERE deleted_at IS NULL AND enabled "
                        "   AND id<>$1 ORDER BY id LIMIT 1"
                        " ) AND COALESCE((SELECT was_default FROM removed),FALSE)"
                        ") SELECT id FROM removed",
                        [done, admin, providerId, reason](const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse(
                                    "供应商不存在，或仍有任务正在排队/生成", k409Conflict));
                                return;
                            }
                            Json::Value details;
                            details["reason"] = reason;
                            audit(admin, "ai.provider.deleted", "ai_provider", providerId, details);
                            Json::Value body;
                            body["deleted"] = true;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        providerId);
                });
        }, {Delete});

    app().registerHandler("/api/admin/ai/settings",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            withAdmin(request, done, "ai", [done](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "SELECT accepting_jobs,max_queued_per_user,max_total_queued,"
                    " recent_message_count,summary_trigger_messages,"
                    " " + isoTimestampSql("updated_at") + " AS updated_at,"
                    " ((SELECT COUNT(*) FROM ai_generation_jobs WHERE status='queued') + "
                    "  (SELECT COUNT(*) FROM group_ai_generation_jobs WHERE status='queued'))::integer "
                    " AS queued_jobs,"
                    " ((SELECT COUNT(*) FROM ai_generation_jobs WHERE status='running') + "
                    "  (SELECT COUNT(*) FROM group_ai_generation_jobs WHERE status='running'))::integer "
                    " AS running_jobs "
                    "FROM ai_system_settings",
                    [done](const orm::Result &result) {
                        Json::Value body;
                        if (!result.empty())
                        {
                            const auto &row = result[0];
                            body["settings"]["acceptingJobs"] =
                                row["accepting_jobs"].as<bool>();
                            body["settings"]["maxQueuedPerUser"] =
                                row["max_queued_per_user"].as<int>();
                            body["settings"]["maxTotalQueued"] =
                                row["max_total_queued"].as<int>();
                            body["settings"]["recentMessageCount"] =
                                row["recent_message_count"].as<int>();
                            body["settings"]["summaryTriggerMessages"] =
                                row["summary_trigger_messages"].as<int>();
                            body["settings"]["updatedAt"] =
                                row["updated_at"].as<std::string>();
                            body["stats"]["queued"] = row["queued_jobs"].as<int>();
                            body["stats"]["running"] = row["running_jobs"].as<int>();
                        }
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); });
            });
        }, {Get});

    app().registerHandler("/api/admin/ai/settings",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            if (!json)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto accepting = (*json).get("acceptingJobs", true).asBool();
            const auto maxUser = (*json).get("maxQueuedPerUser", 3).asInt();
            const auto maxTotal = (*json).get("maxTotalQueued", 500).asInt();
            const auto recent = (*json).get("recentMessageCount", 16).asInt();
            const auto summaryTrigger = (*json).get("summaryTriggerMessages", 28).asInt();
            const auto reason = (*json).get("reason", "").asString();
            if (!validAuditReason(reason) || maxUser < 1 || maxUser > 20 ||
                maxTotal < 10 || maxTotal > 5000 || recent < 4 || recent > 50 ||
                summaryTrigger < 12 || summaryTrigger > 200 || summaryTrigger <= recent)
            {
                (*done)(errorResponse(
                    "队列或记忆设置无效；摘要触发数必须大于最近消息数",
                    k400BadRequest));
                return;
            }
            withAdmin(request, done, "ai",
                [=](const AdminPrincipal &admin) {
                    app().getDbClient()->execSqlAsync(
                        "UPDATE ai_system_settings SET accepting_jobs=$1,"
                        " max_queued_per_user=$2,max_total_queued=$3,recent_message_count=$4,"
                        " summary_trigger_messages=$5,updated_by=$6,updated_at=NOW() "
                        "RETURNING " + isoTimestampSql("updated_at") + " AS updated_at",
                        [=](const orm::Result &result) {
                            Json::Value details;
                            details["reason"] = reason;
                            details["acceptingJobs"] = accepting;
                            details["maxQueuedPerUser"] = maxUser;
                            details["maxTotalQueued"] = maxTotal;
                            details["recentMessageCount"] = recent;
                            details["summaryTriggerMessages"] = summaryTrigger;
                            audit(admin, "ai.settings.updated", "ai_settings", 0, details);
                            Json::Value body;
                            body["ok"] = true;
                            body["updatedAt"] = result[0]["updated_at"].as<std::string>();
                            (*done)(jsonResponse(body));
                            AiService::instance().notifyQueue();
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        accepting,
                        maxUser,
                        maxTotal,
                        recent,
                        summaryTrigger,
                        admin.id);
                });
        }, {Patch});

    app().registerHandler("/api/admin/ai/jobs",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto [page, pageSize] = pagination(request);
            const auto status = request->getParameter("status").substr(0, 20);
            withAdmin(request, done, "ai", [=](const AdminPrincipal &) {
                app().getDbClient()->execSqlAsync(
                    "WITH jobs AS ("
                    " SELECT 'personal'::text AS job_type,id,status,user_id,conversation_id,"
                    "        provider_id,error_message,created_at,started_at,completed_at"
                    " FROM ai_generation_jobs"
                    " UNION ALL"
                    " SELECT 'group'::text,id,status,triggered_by AS user_id,conversation_id,"
                    "        provider_id,error_message,created_at,started_at,completed_at"
                    " FROM group_ai_generation_jobs"
                    ") SELECT job.job_type,job.id,job.status,job.user_id,"
                    " user_account.username::text AS username,"
                    " job.conversation_id,job.provider_id,provider.name AS provider_name,"
                    " LEFT(job.error_message,300) AS error_message,"
                    " " + isoTimestampSql("job.created_at") + " AS created_at,"
                    " COALESCE(" + isoTimestampSql("job.started_at") + ",'') AS started_at,"
                    " COALESCE(" + isoTimestampSql("job.completed_at") + ",'') AS completed_at,"
                    " COUNT(*) OVER() AS total "
                    "FROM jobs job "
                    "JOIN users user_account ON user_account.id=job.user_id "
                    "JOIN ai_providers provider ON provider.id=job.provider_id "
                    "WHERE ($1='' OR job.status=$1) "
                    "ORDER BY CASE job.status WHEN 'running' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,"
                    " job.id DESC LIMIT $2::int OFFSET $3::int",
                    [done, page, pageSize](const orm::Result &result) {
                        Json::Value body;
                        body["jobs"] = Json::arrayValue;
                        for (const auto &row : result)
                        {
                            Json::Value job;
                            job["jobType"] = row["job_type"].as<std::string>();
                            job["id"] = Json::Int64(row["id"].as<int64_t>());
                            job["status"] = row["status"].as<std::string>();
                            job["userId"] = Json::Int64(row["user_id"].as<int64_t>());
                            job["username"] = row["username"].as<std::string>();
                            job["conversationId"] =
                                Json::Int64(row["conversation_id"].as<int64_t>());
                            job["providerId"] =
                                Json::Int64(row["provider_id"].as<int64_t>());
                            job["providerName"] = row["provider_name"].as<std::string>();
                            job["error"] = row["error_message"].as<std::string>();
                            job["createdAt"] = row["created_at"].as<std::string>();
                            job["startedAt"] = row["started_at"].as<std::string>();
                            job["completedAt"] = row["completed_at"].as<std::string>();
                            body["jobs"].append(job);
                        }
                        body["page"] = page;
                        body["pageSize"] = pageSize;
                        body["total"] = result.empty()
                            ? 0
                            : Json::Int64(result[0]["total"].as<int64_t>());
                        (*done)(jsonResponse(body));
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    status,
                    pageSize,
                    (page - 1) * pageSize);
            });
        }, {Get});

    app().registerHandler("/api/admin/ai/jobs/{1}",
        [](const HttpRequestPtr &request,
           ResponseCallback &&callback,
           int64_t jobId) {
            auto done = sharedCallback(std::move(callback));
            const auto jobType = request->getParameter("type");
            if (jobId <= 0 || (jobType != "personal" && jobType != "group"))
            {
                (*done)(errorResponse("任务类型或任务 ID 无效", k400BadRequest));
                return;
            }
            withAdmin(request, done, "ai",
                [done, jobId, jobType](const AdminPrincipal &admin) {
                    app().getDbClient()->execSqlAsync(
                        "WITH selected AS ("
                        " SELECT 'personal'::text AS job_type,job.id,job.status,job.user_id,"
                        " job.conversation_id,job.provider_id,job.user_message_id AS source_message_id,"
                        " COALESCE(job.assistant_message_id,0) AS assistant_message_id,"
                        " COALESCE(job.regenerate_message_id,0) AS regenerate_message_id,"
                        " conversation.title AS conversation_title,character.name AS character_name,"
                        " source.role AS source_message_type,source.content AS source_content,"
                        " job.request_snapshot::text AS request_snapshot_text,job.output_text,"
                        " job.error_message,job.cancel_requested,job.worker_id,"
                        " job.created_at,job.started_at,job.heartbeat_at,job.completed_at"
                        " FROM ai_generation_jobs job"
                        " JOIN ai_conversations conversation ON conversation.id=job.conversation_id"
                        " JOIN ai_characters character ON character.id=conversation.character_id"
                        " JOIN ai_messages source ON source.id=job.user_message_id"
                        " WHERE $1='personal' AND job.id=$2"
                        " UNION ALL"
                        " SELECT 'group'::text,job.id,job.status,job.triggered_by AS user_id,"
                        " job.conversation_id,job.provider_id,job.trigger_message_id,"
                        " COALESCE(job.assistant_message_id,0),0::bigint,"
                        " COALESCE(conversation.name,'') AS conversation_title,"
                        " character.name AS character_name,trigger.message_type,trigger.content,"
                        " job.request_snapshot::text,job.output_text,job.error_message,"
                        " job.cancel_requested,job.worker_id,job.created_at,job.started_at,"
                        " job.heartbeat_at,job.completed_at"
                        " FROM group_ai_generation_jobs job"
                        " JOIN conversations conversation ON conversation.id=job.conversation_id"
                        " JOIN group_ai_characters character ON character.id=job.character_id"
                        " JOIN messages trigger ON trigger.id=job.trigger_message_id"
                        " WHERE $1='group' AND job.id=$2"
                        ") SELECT selected.*,user_account.username::text AS username,"
                        " provider.name AS provider_name,provider.provider_type,provider.api_format,"
                        " provider.base_url,provider.model,provider.timeout_seconds,"
                        " provider.max_output_tokens,provider.temperature::double precision AS temperature,"
                        " " + isoTimestampSql("selected.created_at") + " AS created_at_text,"
                        " COALESCE(" + isoTimestampSql("selected.started_at") + ",'') AS started_at_text,"
                        " COALESCE(" + isoTimestampSql("selected.heartbeat_at") + ",'') AS heartbeat_at_text,"
                        " COALESCE(" + isoTimestampSql("selected.completed_at") + ",'') AS completed_at_text"
                        " FROM selected"
                        " JOIN users user_account ON user_account.id=selected.user_id"
                        " JOIN ai_providers provider ON provider.id=selected.provider_id",
                        [done, admin, jobId, jobType](const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse("生成任务不存在", k404NotFound));
                                return;
                            }
                            const auto &row = result[0];
                            Json::Value snapshot(Json::objectValue);
                            const auto snapshotText =
                                row["request_snapshot_text"].as<std::string>();
                            const auto snapshotAvailable =
                                parseJson(snapshotText, snapshot) &&
                                snapshot.isObject() && snapshot.isMember("request");

                            Json::Value job;
                            job["jobType"] = row["job_type"].as<std::string>();
                            job["id"] = Json::Int64(row["id"].as<int64_t>());
                            job["status"] = row["status"].as<std::string>();
                            job["userId"] = Json::Int64(row["user_id"].as<int64_t>());
                            job["username"] = row["username"].as<std::string>();
                            job["conversationId"] =
                                Json::Int64(row["conversation_id"].as<int64_t>());
                            job["conversationTitle"] =
                                row["conversation_title"].as<std::string>();
                            job["characterName"] = row["character_name"].as<std::string>();
                            job["sourceMessageId"] =
                                Json::Int64(row["source_message_id"].as<int64_t>());
                            job["sourceMessageType"] =
                                row["source_message_type"].as<std::string>();
                            job["sourceContent"] = row["source_content"].as<std::string>();
                            job["assistantMessageId"] =
                                Json::Int64(row["assistant_message_id"].as<int64_t>());
                            job["regenerateMessageId"] =
                                Json::Int64(row["regenerate_message_id"].as<int64_t>());
                            job["providerId"] = Json::Int64(row["provider_id"].as<int64_t>());
                            job["providerName"] = row["provider_name"].as<std::string>();
                            job["providerType"] = row["provider_type"].as<std::string>();
                            job["apiFormat"] = row["api_format"].as<std::string>();
                            job["baseUrl"] = row["base_url"].as<std::string>();
                            job["model"] = row["model"].as<std::string>();
                            job["timeoutSeconds"] = row["timeout_seconds"].as<int>();
                            job["maxOutputTokens"] = row["max_output_tokens"].as<int>();
                            job["temperature"] = row["temperature"].as<double>();
                            job["snapshotAvailable"] = snapshotAvailable;
                            job["requestSnapshot"] = snapshotAvailable
                                ? snapshot
                                : Json::Value(Json::nullValue);
                            job["output"] = row["output_text"].as<std::string>();
                            job["error"] = row["error_message"].as<std::string>();
                            job["cancelRequested"] = row["cancel_requested"].as<bool>();
                            job["workerId"] = row["worker_id"].as<std::string>();
                            job["createdAt"] = row["created_at_text"].as<std::string>();
                            job["startedAt"] = row["started_at_text"].as<std::string>();
                            job["heartbeatAt"] = row["heartbeat_at_text"].as<std::string>();
                            job["completedAt"] = row["completed_at_text"].as<std::string>();

                            Json::Value auditDetails;
                            auditDetails["jobType"] = jobType;
                            auditDetails["userId"] = job["userId"];
                            auditDetails["conversationId"] = job["conversationId"];
                            auditDetails["providerId"] = job["providerId"];
                            auditDetails["snapshotAvailable"] = snapshotAvailable;
                            audit(admin,
                                  "ai.job.details.viewed",
                                  jobType == "group" ? "group_ai_job" : "ai_job",
                                  jobId,
                                  auditDetails);
                            Json::Value body;
                            body["job"] = job;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        jobType,
                        jobId);
                });
        }, {Get});

    app().registerHandler("/api/admin/ai/jobs/{1}/cancel",
        [](const HttpRequestPtr &request,
           ResponseCallback &&callback,
           int64_t jobId) {
            auto done = sharedCallback(std::move(callback));
            const auto json = request->getJsonObject();
            const auto reason = json ? (*json).get("reason", "").asString() : "";
            auto jobType = request->getParameter("type");
            if (jobType.empty()) jobType = "personal";
            if (jobId <= 0 || (jobType != "personal" && jobType != "group") ||
                !validAuditReason(reason))
            {
                (*done)(errorResponse("停止原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            withAdmin(request, done, "ai",
                [done, jobId, reason, jobType](const AdminPrincipal &admin) {
                    const auto statement = jobType == "group"
                        ? "UPDATE group_ai_generation_jobs SET cancel_requested=TRUE,"
                          " status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,"
                          " completed_at=CASE WHEN status='queued' THEN NOW() ELSE completed_at END,"
                          " active_slot=CASE WHEN status='queued' THEN NULL ELSE active_slot END "
                          "WHERE id=$1 AND status IN ('queued','running') "
                          "RETURNING status,triggered_by AS user_id"
                        : "UPDATE ai_generation_jobs SET cancel_requested=TRUE,"
                          " status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,"
                          " completed_at=CASE WHEN status='queued' THEN NOW() ELSE completed_at END "
                          "WHERE id=$1 AND status IN ('queued','running') RETURNING status,user_id";
                    app().getDbClient()->execSqlAsync(
                        statement,
                        [done, admin, jobId, reason, jobType](const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse(
                                    "任务不存在或已经结束", k409Conflict));
                                return;
                            }
                            const auto cancelled =
                                result[0]["status"].as<std::string>() == "cancelled";
                            if (jobType == "group")
                                AiService::instance().requestGroupCancel(jobId, cancelled);
                            else
                                AiService::instance().requestCancel(jobId, cancelled);
                            Json::Value details;
                            details["reason"] = reason;
                            details["jobType"] = jobType;
                            details["userId"] =
                                Json::Int64(result[0]["user_id"].as<int64_t>());
                            audit(admin,
                                  "ai.job.cancelled",
                                  jobType == "group" ? "group_ai_job" : "ai_job",
                                  jobId,
                                  details);
                            Json::Value body;
                            body["status"] = cancelled ? "cancelled" : "stopping";
                            (*done)(jsonResponse(body, k202Accepted));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        jobId);
                });
        }, {Post});
}
}  // namespace xichat
