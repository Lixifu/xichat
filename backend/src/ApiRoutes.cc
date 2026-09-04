#include "ApiRoutes.h"
#include "AiService.h"
#include "Auth.h"
#include "Common.h"
#include "Metrics.h"
#include "RealtimeHub.h"
#include "RedisBus.h"
#include "RouteSupport.h"
#include "Storage.h"
#include "Validation.h"

#include <drogon/drogon.h>
#include <algorithm>
#include <cctype>
#include <functional>
#include <memory>
#include <set>
#include <sstream>
#include <unordered_set>
#include <vector>

namespace xichat
{
namespace
{
void dbFailure(const SharedCallback &callback, const drogon::orm::DrogonDbException &error)
{
    respondDbFailure(callback, error,
                     "Database error",
                     "服务暂时不可用");
}

drogon::HttpResponsePtr codedErrorResponse(const std::string &message,
                                           const std::string &code,
                                           drogon::HttpStatusCode status)
{
    Json::Value body;
    body["error"] = message;
    body["code"] = code;
    return jsonResponse(body, status);
}

bool safeMomentImageUrl(const std::string &url)
{
    if (!validStoredFileUrl(url, false)) return false;
    auto lower = url;
    std::transform(lower.begin(), lower.end(), lower.begin(), [](unsigned char character) {
        return static_cast<char>(std::tolower(character));
    });
    static const std::vector<std::string> imageExtensions = {".jpg", ".jpeg", ".png", ".gif", ".webp"};
    return std::any_of(imageExtensions.begin(), imageExtensions.end(), [&lower](const std::string &extension) {
        return lower.size() >= extension.size() &&
               lower.compare(lower.size() - extension.size(), extension.size(), extension) == 0;
    });
}

bool validMomentPayload(const Json::Value &json,
                        std::string &content,
                        Json::Value &imageUrls,
                        std::string &error)
{
    content = json.get("content", "").asString();
    imageUrls = json.get("imageUrls", Json::Value(Json::arrayValue));
    if (utf8Length(content) > 2000)
    {
        error = "动态内容不能超过 2000 个字";
        return false;
    }
    if (!imageUrls.isArray() || imageUrls.size() > 9)
    {
        error = "动态最多可以添加 9 张图片";
        return false;
    }
    for (const auto &url : imageUrls)
    {
        if (!url.isString() || !safeMomentImageUrl(url.asString()))
        {
            error = "动态中包含无效的图片";
            return false;
        }
    }
    const auto hasText = std::any_of(content.begin(), content.end(), [](unsigned char character) {
        return !std::isspace(character);
    });
    if (!hasText && imageUrls.empty())
    {
        error = "请输入内容或添加图片";
        return false;
    }
    return true;
}

Json::Value userJson(int64_t id,
                     const std::string &username,
                     const std::string &avatar,
                     const std::string &bio = "",
                     const std::string &background = "")
{
    Json::Value user;
    user["id"] = Json::Int64(id);
    user["username"] = username;
    user["avatarUrl"] = avatar;
    user["bio"] = bio;
    user["backgroundUrl"] = background;
    return user;
}

void issueSession(int64_t userId,
                  const std::string &username,
                  const std::string &avatar,
                  const std::string &bio,
                  const std::string &background,
                  const SharedCallback &callback,
                  const drogon::HttpRequestPtr &request,
                  bool mustChangePassword = false,
                  const std::string &role = "user")
{
    std::string refresh;
    try { refresh = Auth::randomToken(48); }
    catch (const std::exception &error)
    {
        LOG_ERROR << error.what();
        (*callback)(errorResponse("无法创建登录会话", drogon::k500InternalServerError));
        return;
    }
    const auto hash = Auth::sha256Hex(refresh);
    drogon::app().getDbClient()->execSqlAsync(
        "WITH touched AS (UPDATE users SET last_login_at=NOW() WHERE id=$1) "
        "INSERT INTO refresh_tokens(user_id, token_hash, expires_at, user_agent, ip_address) "
        "VALUES($1, $2, NOW() + INTERVAL '30 days', $3, $4)",
        [callback, userId, username, avatar, bio, background, mustChangePassword, role, refresh = std::move(refresh)](const drogon::orm::Result &) {
            Json::Value body;
            body["accessToken"] = Auth::createAccessToken(userId, username);
            body["user"] = userJson(userId, username, avatar, bio, background);
            body["user"]["mustChangePassword"] = mustChangePassword;
            body["user"]["role"] = role;
            auto response = jsonResponse(body);
            std::string cookie = "refresh_token=" + refresh + "; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=2592000";
            if (env("COOKIE_SECURE", "false") == "true") cookie += "; Secure";
            response->addHeader("Set-Cookie", cookie);
            (*callback)(response);
        },
        [callback](const drogon::orm::DrogonDbException &error) { dbFailure(callback, error); },
        userId,
        hash,
        request->getHeader("User-Agent").substr(0, 500),
        clientIp(request));
}

Json::Value messageFromRow(const drogon::orm::Row &row)
{
    Json::Value message;
    message["id"] = Json::Int64(row["id"].as<int64_t>());
    message["clientRequestId"] = row["client_request_id"].as<std::string>();
    message["conversationId"] = Json::Int64(row["conversation_id"].as<int64_t>());
    message["senderId"] = Json::Int64(row["sender_id"].as<int64_t>());
    const auto senderType = row["sender_type"].as<std::string>();
    message["senderType"] = senderType;
    if (senderType == "ai")
        message["groupAiCharacterId"] = Json::Int64(row["sender_id"].as<int64_t>());
    message["senderName"] = row["sender_name"].as<std::string>();
    message["senderAvatar"] = row["sender_avatar"].isNull() ? "" : row["sender_avatar"].as<std::string>();
    const auto recalled = !row["recalled_at"].isNull();
    const auto senderId = row["sender_id"].as<int64_t>();
    const auto senderName = row["sender_name"].as<std::string>();
    if (recalled)
    {
        const auto recallerId = row["recalled_by"].isNull() ? senderId : row["recalled_by"].as<int64_t>();
        const auto recallerName = row["recaller_name"].isNull()
            ? senderName
            : row["recaller_name"].as<std::string>();
        message["content"] = senderType == "user" && recallerId == senderId
            ? senderName + " 撤回了一条消息"
            : recallerName + " 以管理员身份撤回了 " + senderName + " 的消息";
    }
    else
    {
        message["content"] = row["content"].as<std::string>();
    }
    message["messageType"] = recalled ? "system" : row["message_type"].as<std::string>();
    message["createdAt"] = row["created_at"].as<std::string>();
    Json::Value metadata(Json::objectValue);
    if (recalled)
    {
        metadata["recalled"] = true;
    }
    else if (!row["metadata_text"].isNull())
    {
        parseJson(row["metadata_text"].as<std::string>(), metadata);
    }
    message["metadata"] = metadata;
    message["recalled"] = recalled;
    return message;
}

Json::Value momentFromRow(const drogon::orm::Row &row)
{
    Json::Value moment;
    moment["id"] = Json::Int64(row["id"].as<int64_t>());
    moment["author"] = userJson(row["author_id"].as<int64_t>(),
                                 row["author_name"].as<std::string>(),
                                 row["author_avatar"].as<std::string>());
    moment["content"] = row["content"].as<std::string>();
    Json::Value imageUrls(Json::arrayValue);
    parseJson(row["image_urls_text"].as<std::string>(), imageUrls);
    if (!imageUrls.isArray()) imageUrls = Json::Value(Json::arrayValue);
    moment["imageUrls"] = imageUrls;
    moment["createdAt"] = row["created_at"].as<std::string>();
    moment["updatedAt"] = row["updated_at"].as<std::string>();
    moment["edited"] = row["edited"].as<bool>();
    moment["likeCount"] = row["like_count"].as<int64_t>();
    moment["commentCount"] = row["comment_count"].as<int64_t>();
    moment["likedByMe"] = row["liked_by_me"].as<bool>();
    moment["comments"] = Json::arrayValue;
    return moment;
}

Json::Value momentCommentFromRow(const drogon::orm::Row &row)
{
    Json::Value comment;
    comment["id"] = Json::Int64(row["id"].as<int64_t>());
    comment["user"] = userJson(row["user_id"].as<int64_t>(),
                                row["username"].as<std::string>(),
                                row["avatar_url"].as<std::string>());
    comment["content"] = row["content"].as<std::string>();
    comment["createdAt"] = row["created_at"].as<std::string>();
    return comment;
}

void createConversation(const std::string &type,
                        const std::string &name,
                        int64_t ownerId,
                        const std::set<int64_t> &memberIds,
                        const SharedCallback &callback)
{
    std::ostringstream array;
    array << '{';
    bool first = true;
    for (const auto id : memberIds)
    {
        if (!first) array << ',';
        first = false;
        array << id;
    }
    array << '}';
    drogon::app().getDbClient()->execSqlAsync(
        "WITH created AS ("
        "  INSERT INTO conversations(type, name, owner_id) VALUES($1, NULLIF($2, ''), $3) "
        "  RETURNING id, type, COALESCE(name, '') AS name, created_at"
        "), inserted AS ("
        "  INSERT INTO conversation_members(conversation_id, user_id, role) "
        "  SELECT created.id, member_id, CASE WHEN member_id = $3 THEN 'owner' ELSE 'member' END "
        "  FROM created CROSS JOIN unnest($4::bigint[]) AS member_id RETURNING conversation_id"
        ") SELECT id, type, name, " + isoTimestampSql("created_at") + " AS created_at FROM created",
        [callback](const drogon::orm::Result &result) {
            if (result.empty())
            {
                (*callback)(errorResponse("无法创建会话", drogon::k500InternalServerError));
                return;
            }
            Json::Value conversation;
            conversation["id"] = Json::Int64(result[0]["id"].as<int64_t>());
            conversation["type"] = result[0]["type"].as<std::string>();
            conversation["name"] = result[0]["name"].as<std::string>();
            Json::Value body;
            body["conversation"] = conversation;
            (*callback)(jsonResponse(body, drogon::k201Created));
        },
        [callback](const drogon::orm::DrogonDbException &error) { dbFailure(callback, error); },
        type,
        name,
        ownerId,
        array.str());
}

void notifyConversationUpdated(int64_t conversationId)
{
    drogon::app().getDbClient()->execSqlAsync(
        "SELECT user_id FROM conversation_members WHERE conversation_id=$1",
        [conversationId](const drogon::orm::Result &result) {
            std::vector<int64_t> targets;
            targets.reserve(result.size());
            for (const auto &row : result) targets.push_back(row["user_id"].as<int64_t>());
            Json::Value event;
            event["type"] = "conversation.updated";
            event["data"]["conversationId"] = Json::Int64(conversationId);
            RealtimeHub::instance().sendToTargets(targets, event);
        },
        [](const drogon::orm::DrogonDbException &error) {
            LOG_ERROR << "Conversation update broadcast failed: " << error.base().what();
        },
        conversationId);
}

void notifyRequestsUpdated(const std::vector<int64_t> &targets)
{
    Json::Value event;
    event["type"] = "requests.updated";
    RealtimeHub::instance().sendToTargets(targets, event);
}
}  // namespace

void ApiRoutes::registerRoutes()
{
    using namespace drogon;

    app().registerHandler("/api/health",
        [](const HttpRequestPtr &, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto finish = [done](bool postgresOk) {
                const auto redisOk = RedisBus::instance().ping();
                Storage::instance().health(
                    [done, postgresOk, redisOk](bool storageOk) {
                        const auto healthy = postgresOk && redisOk && storageOk;
                        Json::Value body;
                        body["status"] = healthy ? "ok" : "degraded";
                        body["service"] = "xichat-cpp";
                        body["version"] = "1.0.0";
                        body["dependencies"]["postgres"] = postgresOk ? "ok" : "error";
                        body["dependencies"]["redis"] = redisOk ? "ok" : "error";
                        body["dependencies"]["objectStorage"] = storageOk ? "ok" : "error";
                        (*done)(jsonResponse(body,
                            healthy ? k200OK : k503ServiceUnavailable));
                    });
            };
            app().getDbClient()->execSqlAsync(
                "SELECT 1",
                [finish](const orm::Result &) { finish(true); },
                [finish](const orm::DrogonDbException &error) {
                    LOG_WARN << "Health database probe failed: " << error.base().what();
                    finish(false);
                });
        }, {Get});

    app().registerHandler("/metrics",
        [](const HttpRequestPtr &, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto respond = [done](int64_t queued,
                                        int64_t running,
                                        int64_t groupQueued,
                                        int64_t groupRunning,
                                        int64_t groupCompleted,
                                        int64_t groupFailed,
                                        bool databaseOk) {
                std::ostringstream output;
                output
                    << "# HELP xichat_websocket_connections Current WebSocket connections.\n"
                    << "# TYPE xichat_websocket_connections gauge\n"
                    << "xichat_websocket_connections "
                    << RealtimeHub::instance().totalConnectionCount() << "\n"
                    << "# HELP xichat_messages_accepted_total Persisted chat messages accepted by this process.\n"
                    << "# TYPE xichat_messages_accepted_total counter\n"
                    << "xichat_messages_accepted_total "
                    << Metrics::instance().acceptedMessages() << "\n"
                    << "# HELP xichat_ai_jobs Current AI generation jobs by active status.\n"
                    << "# TYPE xichat_ai_jobs gauge\n"
                    << "xichat_ai_jobs{status=\"queued\"} " << queued << "\n"
                    << "xichat_ai_jobs{status=\"running\"} " << running << "\n"
                    << "# HELP xichat_group_ai_jobs Group AI generation jobs by status.\n"
                    << "# TYPE xichat_group_ai_jobs gauge\n"
                    << "xichat_group_ai_jobs{status=\"queued\"} " << groupQueued << "\n"
                    << "xichat_group_ai_jobs{status=\"running\"} " << groupRunning << "\n"
                    << "xichat_group_ai_jobs{status=\"completed\"} " << groupCompleted << "\n"
                    << "xichat_group_ai_jobs{status=\"failed\"} " << groupFailed << "\n"
                    << "# HELP xichat_metrics_database_query_up Whether the metrics database query succeeded.\n"
                    << "# TYPE xichat_metrics_database_query_up gauge\n"
                    << "xichat_metrics_database_query_up " << (databaseOk ? 1 : 0) << "\n";
                auto response = HttpResponse::newHttpResponse();
                response->setStatusCode(k200OK);
                response->setContentTypeString(
                    "text/plain; version=0.0.4; charset=utf-8");
                response->setBody(output.str());
                (*done)(response);
            };
            app().getDbClient()->execSqlAsync(
                "SELECT "
                "(SELECT COUNT(*) FROM ai_generation_jobs WHERE status='queued')::bigint AS queued,"
                "(SELECT COUNT(*) FROM ai_generation_jobs WHERE status='running')::bigint AS running,"
                "COUNT(*) FILTER(WHERE status='queued')::bigint AS group_queued,"
                "COUNT(*) FILTER(WHERE status='running')::bigint AS group_running,"
                "COUNT(*) FILTER(WHERE status='completed')::bigint AS group_completed,"
                "COUNT(*) FILTER(WHERE status='failed')::bigint AS group_failed "
                "FROM group_ai_generation_jobs",
                [respond](const orm::Result &result) {
                    respond(result[0]["queued"].as<int64_t>(),
                            result[0]["running"].as<int64_t>(),
                            result[0]["group_queued"].as<int64_t>(),
                            result[0]["group_running"].as<int64_t>(),
                            result[0]["group_completed"].as<int64_t>(),
                            result[0]["group_failed"].as<int64_t>(),
                            true);
                },
                [respond](const orm::DrogonDbException &error) {
                    LOG_WARN << "Metrics database query failed: " << error.base().what();
                    respond(0, 0, 0, 0, 0, 0, false);
                });
        }, {Get});

    app().registerHandler("/api/auth/register",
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
            if (!validUsername(username))
            {
                (*done)(errorResponse("用户名需为 3–32 个非空白字符", k400BadRequest));
                return;
            }
            if (password.size() < 8 || password.size() > 128)
            {
                (*done)(errorResponse("密码长度需为 8–128 个字符", k400BadRequest));
                return;
            }
            std::string passwordHash;
            try { passwordHash = Auth::hashPassword(password); }
            catch (const std::exception &error)
            {
                LOG_ERROR << "Password hashing failed: " << error.what();
                (*done)(errorResponse("注册暂时不可用", k500InternalServerError));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "WITH created AS ("
                "  INSERT INTO users(username, password_hash) VALUES($1, $2) "
                "  RETURNING id, username, avatar_url, bio, background_url, interaction_restricted"
                "), mandatory_memberships AS ("
                "  INSERT INTO conversation_members(conversation_id,user_id,role) "
                "  SELECT conversation.id,created.id,'member' FROM conversations conversation CROSS JOIN created "
                "  WHERE conversation.type='group' AND conversation.is_mandatory "
                "  AND conversation.deleted_at IS NULL "
                "  AND NOT created.interaction_restricted "
                "  ON CONFLICT DO NOTHING"
                ") SELECT id,username::text AS username,COALESCE(avatar_url,'') AS avatar_url,"
                "bio,COALESCE(background_url,'') AS background_url FROM created",
                [done, request](const orm::Result &result) {
                    const auto id = result[0]["id"].as<int64_t>();
                    issueSession(id,
                                 result[0]["username"].as<std::string>(),
                                 result[0]["avatar_url"].as<std::string>(),
                                 result[0]["bio"].as<std::string>(),
                                 result[0]["background_url"].as<std::string>(),
                                 done,
                                 request);
                },
                [done](const orm::DrogonDbException &error) {
                    LOG_WARN << "Registration failed: " << error.base().what();
                    (*done)(errorResponse("用户名已被使用", k409Conflict));
                },
                username,
                passwordHash);
        }, {Post});

    app().registerHandler("/api/auth/login",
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
            app().getDbClient()->execSqlAsync(
                "SELECT id, username::text AS username, password_hash, COALESCE(avatar_url, '') AS avatar_url, "
                "bio, COALESCE(background_url, '') AS background_url, status, role, must_change_password "
                "FROM users WHERE username = $1",
                [done, password, request](const orm::Result &result) {
                    if (result.empty() || !Auth::verifyPassword(password, result[0]["password_hash"].as<std::string>()))
                    {
                        (*done)(errorResponse("用户名或密码不正确", k401Unauthorized));
                        return;
                    }
                    if (result[0]["status"].as<std::string>() != "active")
                    {
                        (*done)(errorResponse("账户已被封禁，请联系管理员", k403Forbidden));
                        return;
                    }
                    issueSession(result[0]["id"].as<int64_t>(),
                                 result[0]["username"].as<std::string>(),
                                 result[0]["avatar_url"].as<std::string>(),
                                 result[0]["bio"].as<std::string>(),
                                 result[0]["background_url"].as<std::string>(),
                                 done,
                                 request,
                                 result[0]["must_change_password"].as<bool>(),
                                 result[0]["role"].as<std::string>());
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                username);
        }, {Post});

    app().registerHandler("/api/auth/refresh",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto refresh = request->getCookie("refresh_token");
            if (refresh.empty())
            {
                (*done)(errorResponse("刷新会话无效", k401Unauthorized));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT u.id, u.username::text AS username, COALESCE(u.avatar_url, '') AS avatar_url, "
                "u.bio, COALESCE(u.background_url, '') AS background_url, u.role, u.must_change_password "
                "FROM refresh_tokens r JOIN users u ON u.id = r.user_id "
                "WHERE r.token_hash = $1 AND r.expires_at > NOW() AND u.status='active'",
                [done, refreshHash = Auth::sha256Hex(refresh)](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("刷新会话已过期", k401Unauthorized));
                        return;
                    }
                    Json::Value body;
                    const auto id = result[0]["id"].as<int64_t>();
                    const auto username = result[0]["username"].as<std::string>();
                    body["accessToken"] = Auth::createAccessToken(id, username);
                    body["user"] = userJson(id,
                                            username,
                                            result[0]["avatar_url"].as<std::string>(),
                                            result[0]["bio"].as<std::string>(),
                                            result[0]["background_url"].as<std::string>());
                    body["user"]["role"] = result[0]["role"].as<std::string>();
                    body["user"]["mustChangePassword"] = result[0]["must_change_password"].as<bool>();
                    app().getDbClient()->execSqlAsync(
                        "UPDATE refresh_tokens SET last_used_at=NOW() WHERE token_hash=$1",
                        [](const orm::Result &) {},
                        [](const orm::DrogonDbException &) {},
                        refreshHash);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                Auth::sha256Hex(refresh));
        }, {Post});

    app().registerHandler("/api/auth/logout",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto refresh = request->getCookie("refresh_token");
            if (refresh.empty())
            {
                Json::Value body;
                body["ok"] = true;
                (*done)(jsonResponse(body));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "DELETE FROM refresh_tokens WHERE token_hash = $1",
                [done](const orm::Result &) {
                    Json::Value body;
                    body["ok"] = true;
                    auto response = jsonResponse(body);
                    response->addHeader("Set-Cookie", "refresh_token=; HttpOnly; SameSite=Strict; Path=/api/auth; Max-Age=0");
                    (*done)(response);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                Auth::sha256Hex(refresh));
        }, {Post});

    app().registerHandler("/api/users",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "SELECT id, username::text AS username, COALESCE(avatar_url, '') AS avatar_url, bio, "
                "COALESCE(background_url, '') AS background_url "
                "FROM users WHERE id <> $1 AND status='active' AND interaction_restricted=FALSE ORDER BY username LIMIT 500",
                [done](const orm::Result &result) {
                    const auto onlineUsers = RedisBus::instance().onlineUsers();
                    const std::unordered_set<int64_t> online(onlineUsers.begin(), onlineUsers.end());
                    Json::Value body;
                    body["users"] = Json::arrayValue;
                    for (const auto &row : result)
                    {
                        auto user = userJson(row["id"].as<int64_t>(),
                                             row["username"].as<std::string>(),
                                             row["avatar_url"].as<std::string>(),
                                             row["bio"].as<std::string>(),
                                             row["background_url"].as<std::string>());
                        user["online"] = online.contains(row["id"].as<int64_t>());
                        body["users"].append(user);
                    }
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId);
        }, {Get});

    app().registerHandler("/api/users/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t userId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || userId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "SELECT id, username::text AS username, COALESCE(avatar_url, '') AS avatar_url, bio, "
                "COALESCE(background_url, '') AS background_url FROM users WHERE id = $1",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("用户不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["user"] = userJson(result[0]["id"].as<int64_t>(),
                                            result[0]["username"].as<std::string>(),
                                            result[0]["avatar_url"].as<std::string>(),
                                            result[0]["bio"].as<std::string>(),
                                            result[0]["background_url"].as<std::string>());
                    body["user"]["online"] = RedisBus::instance().isOnline(result[0]["id"].as<int64_t>());
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                userId);
        }, {Get});

    app().registerHandler("/api/profile",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto username = (*json)["username"].asString();
            const auto bio = (*json)["bio"].asString();
            const auto avatar = (*json)["avatarUrl"].asString();
            const auto background = (*json)["backgroundUrl"].asString();
            if (!validUsername(username))
            {
                (*done)(errorResponse("用户名需为 3–32 个非空白字符", k400BadRequest));
                return;
            }
            const auto bioLength = std::count_if(bio.begin(), bio.end(), [](unsigned char character) {
                return (character & 0xc0) != 0x80;
            });
            if (bioLength > 160)
            {
                (*done)(errorResponse("简介不能超过 160 个字符", k400BadRequest));
                return;
            }
            if (!validStoredFileUrl(avatar) || !validStoredFileUrl(background))
            {
                (*done)(errorResponse("头像或背景地址无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "UPDATE users SET username=$2, bio=$3, avatar_url=NULLIF($4, ''), background_url=NULLIF($5, '') "
                "WHERE id=$1 RETURNING id, username::text AS username, bio, COALESCE(avatar_url, '') AS avatar_url, "
                "COALESCE(background_url, '') AS background_url",
                [done](const orm::Result &result) {
                    Json::Value body;
                    const auto id = result[0]["id"].as<int64_t>();
                    const auto username = result[0]["username"].as<std::string>();
                    body["accessToken"] = Auth::createAccessToken(id, username);
                    body["user"] = userJson(id,
                                            username,
                                            result[0]["avatar_url"].as<std::string>(),
                                            result[0]["bio"].as<std::string>(),
                                            result[0]["background_url"].as<std::string>());
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) {
                    LOG_WARN << "Profile update failed: " << error.base().what();
                    (*done)(errorResponse("用户名已被使用或资料格式无效", k409Conflict));
                },
                claims->userId, username, bio, avatar, background);
        }, {Patch});

    app().registerHandler("/api/auth/password",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto oldPassword = (*json)["oldPassword"].asString();
            const auto newPassword = (*json)["newPassword"].asString();
            const auto confirmation = (*json)["confirmPassword"].asString();
            if (newPassword != confirmation)
            {
                (*done)(errorResponse("两次输入的新密码不一致", k400BadRequest));
                return;
            }
            if (newPassword.size() < 8 || newPassword.size() > 128)
            {
                (*done)(errorResponse("新密码长度需为 8–128 个字符", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT password_hash FROM users WHERE id=$1",
                [done, claims, oldPassword, newPassword, refresh = request->getCookie("refresh_token")](const orm::Result &result) {
                    if (result.empty() || !Auth::verifyPassword(oldPassword, result[0]["password_hash"].as<std::string>()))
                    {
                        (*done)(errorResponse("旧密码不正确", k401Unauthorized));
                        return;
                    }
                    std::string passwordHash;
                    try { passwordHash = Auth::hashPassword(newPassword); }
                    catch (const std::exception &error)
                    {
                        LOG_ERROR << "Password hashing failed: " << error.what();
                        (*done)(errorResponse("暂时无法修改密码", k500InternalServerError));
                        return;
                    }
                    const auto currentRefreshHash = refresh.empty() ? "" : Auth::sha256Hex(refresh);
                    app().getDbClient()->execSqlAsync(
                        "WITH updated AS (UPDATE users SET password_hash=$2, must_change_password=FALSE WHERE id=$1 RETURNING id) "
                        "DELETE FROM refresh_tokens WHERE user_id=$1 AND ($3='' OR token_hash<>$3)",
                        [done](const orm::Result &) {
                            Json::Value body;
                            body["ok"] = true;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        claims->userId, passwordHash, currentRefreshHash);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId);
        }, {Post});

    app().registerHandler("/api/conversations",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "SELECT c.id, c.type, COALESCE(NULLIF(c.name, ''), peer.username, '未命名会话') AS display_name, "
                "       CASE WHEN c.type='group' THEN COALESCE(c.avatar_url, '') ELSE COALESCE(peer.avatar_url, '') END AS avatar_url, "
                "       CASE WHEN c.type='direct' THEN peer.id END AS peer_id, cm.role AS current_user_role, c.is_mandatory, "
                "       lm.content AS last_message, lm.message_type AS last_message_type, "
                "       " + isoTimestampSql("lm.created_at") + " AS last_message_at, "
                "       (SELECT COUNT(*) FROM messages unread_m WHERE unread_m.conversation_id = c.id "
                "          AND unread_m.id > COALESCE(cm.last_read_message_id, 0) "
                "          AND (unread_m.sender_id IS NULL OR unread_m.sender_id <> $1) "
                "          AND unread_m.deleted_at IS NULL AND unread_m.recalled_at IS NULL) AS unread, "
                "       ((SELECT COUNT(*) FROM conversation_members count_cm WHERE count_cm.conversation_id = c.id)"
                "        + (SELECT COUNT(*) FROM group_ai_characters group_ai "
                "           WHERE group_ai.conversation_id=c.id AND group_ai.enabled)) AS member_count "
                "FROM conversation_members cm JOIN conversations c ON c.id = cm.conversation_id "
                "LEFT JOIN LATERAL (SELECT u.id, u.username::text AS username, u.avatar_url FROM conversation_members pcm "
                "  JOIN users u ON u.id = pcm.user_id WHERE c.type='direct' AND pcm.conversation_id = c.id AND pcm.user_id <> $1 LIMIT 1) peer ON TRUE "
                "LEFT JOIN LATERAL (SELECT CASE WHEN last_m.recalled_at IS NOT NULL THEN "
                "  CASE WHEN last_m.group_ai_character_id IS NOT NULL OR "
                "                 (last_m.recalled_by IS NOT NULL AND last_m.recalled_by <> last_m.sender_id) "
                "    THEN COALESCE(recaller.username::text,last_u.username::text,last_ai.name) || ' 以管理员身份撤回了 ' || "
                "         COALESCE(last_u.username::text,last_ai.name) || ' 的消息' "
                "    ELSE COALESCE(last_u.username::text,last_ai.name) || ' 撤回了一条消息' END "
                "  ELSE last_m.content END AS content, "
                "  CASE WHEN last_m.recalled_at IS NOT NULL THEN 'system' ELSE last_m.message_type END AS message_type, last_m.created_at "
                "  FROM messages last_m LEFT JOIN users last_u ON last_u.id=last_m.sender_id "
                "  LEFT JOIN group_ai_characters last_ai ON last_ai.id=last_m.group_ai_character_id "
                "  LEFT JOIN users recaller ON recaller.id=last_m.recalled_by "
                "  WHERE last_m.conversation_id = c.id AND last_m.deleted_at IS NULL ORDER BY last_m.id DESC LIMIT 1) lm ON TRUE "
                "WHERE cm.user_id = $1 AND c.deleted_at IS NULL "
                "ORDER BY lm.created_at DESC NULLS LAST, c.created_at DESC",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["conversations"] = Json::arrayValue;
                    for (const auto &row : result)
                    {
                        Json::Value conversation;
                        conversation["id"] = Json::Int64(row["id"].as<int64_t>());
                        conversation["type"] = row["type"].as<std::string>();
                        conversation["name"] = row["display_name"].as<std::string>();
                        conversation["avatarUrl"] = row["avatar_url"].as<std::string>();
                        if (!row["peer_id"].isNull()) conversation["peerId"] = Json::Int64(row["peer_id"].as<int64_t>());
                        conversation["currentUserRole"] = row["current_user_role"].as<std::string>();
                        conversation["mandatory"] = row["is_mandatory"].as<bool>();
                        conversation["lastMessage"] = row["last_message"].isNull() ? "" : row["last_message"].as<std::string>();
                        conversation["lastMessageType"] = row["last_message_type"].isNull() ? "" : row["last_message_type"].as<std::string>();
                        conversation["lastMessageAt"] = row["last_message_at"].isNull() ? "" : row["last_message_at"].as<std::string>();
                        conversation["unread"] = row["unread"].as<int>();
                        conversation["memberCount"] = row["member_count"].as<int>();
                        body["conversations"].append(conversation);
                    }
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId);
        }, {Get});

    app().registerHandler("/api/conversations/{1}/details",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "SELECT c.id, COALESCE(c.name, '') AS name, COALESCE(c.avatar_url, '') AS avatar_url, "
                "COALESCE(c.background_url, '') AS background_url, c.description, c.is_mandatory, cm.role AS current_user_role "
                "FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id "
                "WHERE c.id=$1 AND c.type='group' AND c.deleted_at IS NULL AND cm.user_id=$2",
                [done, conversationId](const orm::Result &groupResult) {
                    if (groupResult.empty())
                    {
                        (*done)(errorResponse("群聊不存在或你不是群成员", k404NotFound));
                        return;
                    }
                    Json::Value group;
                    group["id"] = Json::Int64(groupResult[0]["id"].as<int64_t>());
                    group["name"] = groupResult[0]["name"].as<std::string>();
                    group["avatarUrl"] = groupResult[0]["avatar_url"].as<std::string>();
                    group["backgroundUrl"] = groupResult[0]["background_url"].as<std::string>();
                    group["description"] = groupResult[0]["description"].as<std::string>();
                    group["mandatory"] = groupResult[0]["is_mandatory"].as<bool>();
                    group["currentUserRole"] = groupResult[0]["current_user_role"].as<std::string>();
                    app().getDbClient()->execSqlAsync(
                        "SELECT * FROM (SELECT u.id, u.username::text AS username, COALESCE(u.avatar_url, '') AS avatar_url, "
                        "u.bio, cm.role,'user'::text AS member_type,''::text AS background_url "
                        "FROM conversation_members cm JOIN users u ON u.id=cm.user_id "
                        "WHERE cm.conversation_id=$1 "
                        "UNION ALL "
                        "SELECT ai.id,ai.name,COALESCE(ai.avatar_url,''),ai.description,'ai'::text,"
                        "'ai'::text,COALESCE(ai.background_url,'') "
                        "FROM group_ai_characters ai WHERE ai.conversation_id=$1 AND ai.enabled) all_members "
                        "ORDER BY CASE role WHEN 'owner' THEN 0 WHEN 'admin' THEN 1 WHEN 'ai' THEN 2 ELSE 3 END, username",
                        [done, group](const orm::Result &memberResult) mutable {
                            Json::Value body;
                            body["group"] = group;
                            body["members"] = Json::arrayValue;
                            for (const auto &row : memberResult)
                            {
                                auto member = userJson(row["id"].as<int64_t>(),
                                                       row["username"].as<std::string>(),
                                                       row["avatar_url"].as<std::string>(),
                                                       row["bio"].as<std::string>());
                                member["role"] = row["role"].as<std::string>();
                                member["memberType"] = row["member_type"].as<std::string>();
                                member["backgroundUrl"] = row["background_url"].as<std::string>();
                                body["members"].append(member);
                            }
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        conversationId);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, claims->userId);
        }, {Get});

    app().registerHandler("/api/conversations/{1}/ai-character",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "SELECT character.id,character.name,character.description,"
                " COALESCE(character.avatar_url,'') AS avatar_url,"
                " COALESCE(character.background_url,'') AS background_url,character.enabled "
                "FROM group_ai_characters character "
                "JOIN conversations conversation ON conversation.id=character.conversation_id "
                "JOIN conversation_members member ON member.conversation_id=conversation.id "
                "WHERE character.conversation_id=$1 AND member.user_id=$2 "
                " AND conversation.type='group' AND conversation.deleted_at IS NULL",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("AI 角色不存在或你不是群成员", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["character"]["id"] = Json::Int64(result[0]["id"].as<int64_t>());
                    body["character"]["name"] = result[0]["name"].as<std::string>();
                    body["character"]["description"] = result[0]["description"].as<std::string>();
                    body["character"]["avatarUrl"] = result[0]["avatar_url"].as<std::string>();
                    body["character"]["backgroundUrl"] = result[0]["background_url"].as<std::string>();
                    body["character"]["enabled"] = result[0]["enabled"].as<bool>();
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId,
                claims->userId);
        }, {Get});

    app().registerHandler("/api/conversations/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json || conversationId <= 0)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto name = (*json)["name"].asString();
            const auto description = (*json)["description"].asString();
            const auto avatar = (*json)["avatarUrl"].asString();
            const auto background = (*json)["backgroundUrl"].asString();
            if (utf8Length(name) < 1 || utf8Length(name) > 80 || utf8Length(description) > 500)
            {
                (*done)(errorResponse("群名需为 1–80 个字符，简介不能超过 500 个字符", k400BadRequest));
                return;
            }
            if (!validStoredFileUrl(avatar) || !validStoredFileUrl(background))
            {
                (*done)(errorResponse("群头像或背景地址无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "UPDATE conversations c SET name=$3, description=$4, avatar_url=NULLIF($5,''), background_url=NULLIF($6,'') "
                "WHERE c.id=$1 AND c.type='group' AND c.deleted_at IS NULL "
                "AND EXISTS (SELECT 1 FROM conversation_members cm "
                "WHERE cm.conversation_id=c.id AND cm.user_id=$2 AND cm.role IN ('owner','admin')) "
                "RETURNING id, name, description, COALESCE(avatar_url,'') AS avatar_url, COALESCE(background_url,'') AS background_url",
                [done, conversationId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("只有群主或管理员可以修改群资料", k403Forbidden));
                        return;
                    }
                    Json::Value body;
                    body["group"]["id"] = Json::Int64(result[0]["id"].as<int64_t>());
                    body["group"]["name"] = result[0]["name"].as<std::string>();
                    body["group"]["description"] = result[0]["description"].as<std::string>();
                    body["group"]["avatarUrl"] = result[0]["avatar_url"].as<std::string>();
                    body["group"]["backgroundUrl"] = result[0]["background_url"].as<std::string>();
                    notifyConversationUpdated(conversationId);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, claims->userId, name, description, avatar, background);
        }, {Patch});

    app().registerHandler("/api/conversations/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0)
            {
                if (claims) (*done)(errorResponse("会话无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT cm.user_id FROM conversation_members cm WHERE cm.conversation_id=$1 "
                "AND EXISTS (SELECT 1 FROM conversations c JOIN conversation_members owner_cm "
                "ON owner_cm.conversation_id=c.id WHERE c.id=$1 AND c.type='group' "
                "AND c.deleted_at IS NULL AND NOT c.is_mandatory "
                "AND owner_cm.user_id=$2 AND owner_cm.role='owner')",
                [done, conversationId, userId = claims->userId](const orm::Result &memberResult) {
                    if (memberResult.empty())
                    {
                        (*done)(errorResponse("只有群主可以解散普通群聊，特殊群聊只能由后台管理员解散",
                                              k403Forbidden));
                        return;
                    }
                    std::vector<int64_t> targets;
                    targets.reserve(memberResult.size());
                    for (const auto &row : memberResult) targets.push_back(row["user_id"].as<int64_t>());
                    app().getDbClient()->execSqlAsync(
                        "UPDATE conversations SET deleted_at=NOW(),deleted_by=$2 "
                        "WHERE id=$1 AND type='group' AND NOT is_mandatory "
                        "AND deleted_at IS NULL RETURNING id",
                        [done, conversationId, targets = std::move(targets)](const orm::Result &result) {
                            if (result.empty())
                            {
                                (*done)(errorResponse("群聊不存在或已解散", k404NotFound));
                                return;
                            }
                            Json::Value event;
                            event["type"] = "conversation.deleted";
                            event["data"]["conversationId"] = Json::Int64(conversationId);
                            RealtimeHub::instance().sendToTargets(targets, event);
                            AiService::instance().cancelGroupJobsForConversation(
                                conversationId, "group dissolved");
                            Json::Value body;
                            body["ok"] = true;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        conversationId, userId);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, claims->userId);
        }, {Delete});

    app().registerHandler("/api/conversations/{1}/members/{2}/role",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId, int64_t memberId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            const auto role = json ? (*json)["role"].asString() : "";
            if (!claims || conversationId <= 0 || memberId <= 0 || (role != "admin" && role != "member"))
            {
                if (claims) (*done)(errorResponse("成员角色无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "UPDATE conversation_members target SET role=$3 WHERE target.conversation_id=$1 AND target.user_id=$2 "
                "AND target.role<>'owner' AND EXISTS (SELECT 1 FROM conversation_members owner_cm "
                "JOIN conversations c ON c.id=owner_cm.conversation_id AND c.type='group' "
                "WHERE owner_cm.conversation_id=$1 AND owner_cm.user_id=$4 "
                "AND owner_cm.role='owner' AND c.deleted_at IS NULL) RETURNING role",
                [done, conversationId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("只有群主可以设置管理员，且不能修改群主角色", k403Forbidden));
                        return;
                    }
                    Json::Value body;
                    body["role"] = result[0]["role"].as<std::string>();
                    notifyConversationUpdated(conversationId);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, memberId, role, claims->userId);
        }, {Patch});

    app().registerHandler("/api/conversations/{1}/invitations",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            const auto inviteeId = json ? (*json)["inviteeId"].asInt64() : 0;
            if (!claims || conversationId <= 0 || inviteeId <= 0 || inviteeId == claims->userId)
            {
                if (claims) (*done)(errorResponse("邀请对象无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "group_invite", 30, 600)) return;
            app().getDbClient()->execSqlAsync(
                "INSERT INTO group_invitations(conversation_id, inviter_id, invitee_id) "
                "SELECT c.id, $2, $3 FROM conversations c "
                "JOIN conversation_members inviter ON inviter.conversation_id=c.id AND inviter.user_id=$2 "
                "WHERE c.id=$1 AND c.type='group' AND c.deleted_at IS NULL "
                "AND EXISTS (SELECT 1 FROM users WHERE id=$3) "
                "AND NOT EXISTS (SELECT 1 FROM conversation_members member WHERE member.conversation_id=c.id AND member.user_id=$3) "
                "ON CONFLICT(conversation_id, invitee_id) WHERE status='pending' DO NOTHING "
                "RETURNING id",
                [done, inviterId = claims->userId, inviteeId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(codedErrorResponse("该用户已在群聊中，或已有待处理的邀请",
                                                   "GROUP_INVITATION_CONFLICT",
                                                   k409Conflict));
                        return;
                    }
                    notifyRequestsUpdated({inviterId, inviteeId});
                    Json::Value body;
                    body["invitationId"] = Json::Int64(result[0]["id"].as<int64_t>());
                    body["status"] = "pending";
                    (*done)(jsonResponse(body, k201Created));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, claims->userId, inviteeId);
        }, {Post});

    app().registerHandler("/api/group-invitations/{1}/accept",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t invitationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || invitationId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "WITH accepted AS ("
                "  UPDATE group_invitations SET status='accepted', updated_at=NOW() "
                "  WHERE id=$1 AND invitee_id=$2 AND status='pending' "
                "  AND EXISTS(SELECT 1 FROM conversations conversation "
                "    WHERE conversation.id=group_invitations.conversation_id "
                "    AND conversation.deleted_at IS NULL) "
                "  RETURNING conversation_id, inviter_id, invitee_id"
                "), inserted AS ("
                "  INSERT INTO conversation_members(conversation_id, user_id, role) "
                "  SELECT conversation_id, invitee_id, 'member' FROM accepted ON CONFLICT DO NOTHING"
                ") SELECT conversation_id, inviter_id FROM accepted",
                [done, userId = claims->userId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("群聊邀请不存在或已处理", k404NotFound));
                        return;
                    }
                    const auto conversationId = result[0]["conversation_id"].as<int64_t>();
                    const auto inviterId = result[0]["inviter_id"].as<int64_t>();
                    notifyConversationUpdated(conversationId);
                    notifyRequestsUpdated({userId, inviterId});
                    Json::Value body;
                    body["conversationId"] = Json::Int64(conversationId);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                invitationId, claims->userId);
        }, {Post});

    app().registerHandler("/api/group-invitations/{1}/reject",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t invitationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || invitationId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "UPDATE group_invitations SET status='rejected', updated_at=NOW() "
                "WHERE id=$1 AND invitee_id=$2 AND status='pending' RETURNING inviter_id",
                [done, userId = claims->userId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("群聊邀请不存在或已处理", k404NotFound));
                        return;
                    }
                    notifyRequestsUpdated({userId, result[0]["inviter_id"].as<int64_t>()});
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                invitationId, claims->userId);
        }, {Post});

    app().registerHandler("/api/conversations/{1}/members/me",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "WITH removed AS ("
                "  DELETE FROM conversation_members member USING conversations conversation "
                "  WHERE member.conversation_id=$1 AND member.user_id=$2 AND member.role<>'owner' "
                "  AND conversation.id=member.conversation_id AND conversation.type='group' "
                "  AND conversation.deleted_at IS NULL "
                "  AND NOT conversation.is_mandatory RETURNING member.user_id"
                ") SELECT removed.user_id AS removed_user_id, remaining.user_id AS target_user_id "
                "FROM removed LEFT JOIN conversation_members remaining "
                "ON remaining.conversation_id=$1 AND remaining.user_id<>removed.user_id",
                [done, conversationId, userId = claims->userId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("群主或特殊群聊成员不能退出群聊", k403Forbidden));
                        return;
                    }
                    Json::Value removed;
                    removed["type"] = "conversation.left";
                    removed["data"]["conversationId"] = Json::Int64(conversationId);
                    removed["data"]["userId"] = Json::Int64(userId);
                    RealtimeHub::instance().sendToTargets({userId}, removed);
                    std::vector<int64_t> targets;
                    targets.reserve(result.size());
                    for (const auto &row : result)
                        if (!row["target_user_id"].isNull()) targets.push_back(row["target_user_id"].as<int64_t>());
                    Json::Value updated;
                    updated["type"] = "conversation.updated";
                    updated["data"]["conversationId"] = Json::Int64(conversationId);
                    RealtimeHub::instance().sendToTargets(targets, updated);
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, claims->userId);
        }, {Delete});

    app().registerHandler("/api/conversations/{1}/members/{2}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId, int64_t memberId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0 || memberId <= 0 || memberId == claims->userId)
            {
                if (claims) (*done)(errorResponse("成员无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "group_kick", 30, 600)) return;
            app().getDbClient()->execSqlAsync(
                "WITH removed AS ("
                "  DELETE FROM conversation_members target USING conversation_members actor, conversations conversation "
                "  WHERE target.conversation_id=$1 AND target.user_id=$2 AND target.role<>'owner' "
                "  AND actor.conversation_id=target.conversation_id AND actor.user_id=$3 "
                "  AND conversation.id=target.conversation_id AND conversation.type='group' "
                "  AND conversation.deleted_at IS NULL AND NOT conversation.is_mandatory "
                "  AND (actor.role='owner' OR (actor.role='admin' AND target.role='member')) "
                "  RETURNING target.user_id"
                ") SELECT removed.user_id AS removed_user_id, remaining.user_id AS target_user_id "
                "FROM removed LEFT JOIN conversation_members remaining "
                "ON remaining.conversation_id=$1 AND remaining.user_id<>removed.user_id",
                [done, conversationId, memberId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("没有权限移除该成员，特殊群聊成员不能被移出", k403Forbidden));
                        return;
                    }
                    Json::Value removed;
                    removed["type"] = "conversation.kicked";
                    removed["data"]["conversationId"] = Json::Int64(conversationId);
                    removed["data"]["userId"] = Json::Int64(memberId);
                    RealtimeHub::instance().sendToTargets({memberId}, removed);
                    std::vector<int64_t> targets;
                    targets.reserve(result.size());
                    for (const auto &row : result)
                        if (!row["target_user_id"].isNull()) targets.push_back(row["target_user_id"].as<int64_t>());
                    Json::Value updated;
                    updated["type"] = "conversation.updated";
                    updated["data"]["conversationId"] = Json::Int64(conversationId);
                    RealtimeHub::instance().sendToTargets(targets, updated);
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, memberId, claims->userId);
        }, {Delete});

    app().registerHandler("/api/conversations",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            const auto json = request->getJsonObject();
            if (!json || !(*json)["memberIds"].isArray())
            {
                (*done)(errorResponse("请选择会话成员", k400BadRequest));
                return;
            }
            const auto type = (*json)["type"].asString();
            std::set<int64_t> members{claims->userId};
            for (const auto &value : (*json)["memberIds"])
            {
                const auto id = value.asInt64();
                if (id > 0) members.insert(id);
            }
            if ((type != "direct" && type != "group") || members.size() < 2 || members.size() > 100)
            {
                (*done)(errorResponse("会话类型或成员数量无效", k400BadRequest));
                return;
            }
            const auto name = (*json)["name"].asString();
            if (type == "group" && (name.empty() || name.size() > 80))
            {
                (*done)(errorResponse("群聊名称不能为空且不能超过 80 个字符", k400BadRequest));
                return;
            }
            if (type == "direct" && members.size() != 2)
            {
                (*done)(errorResponse("私聊只能包含两位成员", k400BadRequest));
                return;
            }
            if (type == "group" &&
                !enforceRateLimit(done, claims->userId, "group_create", 5, 3600)) return;
            if (type == "direct")
            {
                const auto other = *std::find_if(members.begin(), members.end(), [&](int64_t id) { return id != claims->userId; });
                app().getDbClient()->execSqlAsync(
                    "SELECT existing.id FROM (SELECT 1 AS allowed WHERE EXISTS ("
                    "  SELECT 1 FROM friendships friendship WHERE friendship.user_id=LEAST($1::bigint,$2::bigint) "
                    "  AND friendship.friend_id=GREATEST($1::bigint,$2::bigint) AND friendship.status='accepted' "
                    ")) authorized_user LEFT JOIN LATERAL ("
                    "  SELECT c.id FROM conversations c JOIN conversation_members cm ON cm.conversation_id=c.id "
                    "  WHERE c.type='direct' AND c.deleted_at IS NULL GROUP BY c.id "
                    "  HAVING COUNT(*)=2 AND COUNT(*) FILTER (WHERE cm.user_id IN ($1,$2))=2 LIMIT 1"
                    ") existing ON TRUE",
                    [done, claims, other, members](const orm::Result &result) {
                        if (result.empty())
                        {
                            (*done)(errorResponse("只有成为好友后才能发起私聊", k403Forbidden));
                            return;
                        }
                        if (!result[0]["id"].isNull())
                        {
                            Json::Value body;
                            body["conversation"]["id"] = Json::Int64(result[0]["id"].as<int64_t>());
                            body["conversation"]["type"] = "direct";
                            (*done)(jsonResponse(body));
                            return;
                        }
                        createConversation("direct", "", claims->userId, members, done);
                    },
                    [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                    claims->userId,
                    other);
                return;
            }
            std::ostringstream friendArray;
            friendArray << '{';
            bool firstFriend = true;
            for (const auto id : members)
            {
                if (id == claims->userId) continue;
                if (!firstFriend) friendArray << ',';
                firstFriend = false;
                friendArray << id;
            }
            friendArray << '}';
            app().getDbClient()->execSqlAsync(
                "SELECT COUNT(*) AS friend_count FROM unnest($2::bigint[]) candidate(user_id) "
                "WHERE EXISTS (SELECT 1 FROM friendships friendship "
                "WHERE friendship.user_id=LEAST($1::bigint,candidate.user_id) "
                "AND friendship.friend_id=GREATEST($1::bigint,candidate.user_id) AND friendship.status='accepted')",
                [done, claims, name, members](const orm::Result &result) {
                    const auto count = result[0]["friend_count"].as<int64_t>();
                    if (count != static_cast<int64_t>(members.size() - 1))
                    {
                        (*done)(errorResponse("创建群聊时只能选择已添加的好友", k403Forbidden));
                        return;
                    }
                    createConversation("group", name, claims->userId, members, done);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId, friendArray.str());
        }, {Post});

    app().registerHandler("/api/conversations/{1}/messages",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0) return;
            int64_t before = 0;
            int limit = 30;
            try
            {
                if (!request->getParameter("before").empty()) before = std::stoll(request->getParameter("before"));
                if (!request->getParameter("limit").empty()) limit = std::clamp(std::stoi(request->getParameter("limit")), 1, 100);
            }
            catch (...)
            {
                (*done)(errorResponse("分页参数无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT m.id, m.client_request_id, m.conversation_id,"
                "       COALESCE(m.sender_id,m.group_ai_character_id) AS sender_id,"
                "       CASE WHEN m.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END AS sender_type,"
                "       COALESCE(u.username::text,group_ai.name) AS sender_name, "
                "       COALESCE(u.avatar_url,group_ai.avatar_url) AS sender_avatar,"
                "       m.content, m.message_type, m.metadata::text AS metadata_text, "
                "       m.recalled_at, m.recalled_by, recaller.username::text AS recaller_name, "
                "       " + isoTimestampSql("m.created_at") + " AS created_at "
                "FROM messages m LEFT JOIN users u ON u.id = m.sender_id "
                "LEFT JOIN group_ai_characters group_ai ON group_ai.id=m.group_ai_character_id "
                "LEFT JOIN users recaller ON recaller.id=m.recalled_by "
                "WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND ($3::bigint = 0 OR m.id < $3) "
                "  AND EXISTS (SELECT 1 FROM conversation_members cm "
                "  JOIN conversations conversation ON conversation.id=cm.conversation_id "
                "  WHERE cm.conversation_id=m.conversation_id AND cm.user_id=$2 "
                "  AND conversation.deleted_at IS NULL) "
                "ORDER BY m.id DESC LIMIT $4::int",
                [done, limit](const orm::Result &result) {
                    Json::Value body;
                    body["messages"] = Json::arrayValue;
                    for (auto iterator = result.rbegin(); iterator != result.rend(); ++iterator)
                        body["messages"].append(messageFromRow(*iterator));
                    body["hasMore"] = static_cast<int>(result.size()) == limit;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId,
                claims->userId,
                before,
                limit);
        }, {Get});

    app().registerHandler("/api/messages/{1}/recall",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t messageId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || messageId <= 0)
            {
                if (claims) (*done)(errorResponse("消息无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "message_recall", 30, 600)) return;
            app().getDbClient()->execSqlAsync(
                "SELECT message.conversation_id,"
                " COALESCE(message.sender_id,message.group_ai_character_id) AS sender_id,"
                " CASE WHEN message.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END AS sender_type,"
                " COALESCE(sender.username::text,group_ai.name) AS sender_name, "
                "CASE WHEN message.recalled_at IS NOT NULL THEN 1 ELSE 0 END AS recalled, "
                "CASE WHEN message.created_at >= NOW() - INTERVAL '10 minutes' THEN 1 ELSE 0 END AS within_window, "
                "conversation.type AS conversation_type, COALESCE(actor.role, '') AS actor_role "
                "FROM messages message "
                "JOIN conversations conversation ON conversation.id=message.conversation_id "
                "LEFT JOIN users sender ON sender.id=message.sender_id "
                "LEFT JOIN group_ai_characters group_ai ON group_ai.id=message.group_ai_character_id "
                "LEFT JOIN conversation_members actor ON actor.conversation_id=message.conversation_id AND actor.user_id=$2 "
                "WHERE message.id=$1 AND message.deleted_at IS NULL "
                "AND conversation.deleted_at IS NULL",
                [done, messageId, actorId = claims->userId, actorName = claims->username](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(codedErrorResponse("消息不存在或已删除", "MESSAGE_NOT_FOUND", k404NotFound));
                        return;
                    }
                    const auto conversationId = result[0]["conversation_id"].as<int64_t>();
                    const auto senderId = result[0]["sender_id"].as<int64_t>();
                    const auto senderName = result[0]["sender_name"].as<std::string>();
                    const auto actorRole = result[0]["actor_role"].as<std::string>();
                    const auto ownMessage =
                        result[0]["sender_type"].as<std::string>() == "user" &&
                        senderId == actorId;
                    const auto canModerate = result[0]["conversation_type"].as<std::string>() == "group" &&
                        (actorRole == "owner" || actorRole == "admin");
                    if (actorRole.empty() || (!ownMessage && !canModerate))
                    {
                        (*done)(codedErrorResponse("这不是你的消息，且你没有群管理撤回权限",
                                                   "MESSAGE_RECALL_FORBIDDEN",
                                                   k403Forbidden));
                        return;
                    }
                    if (result[0]["recalled"].as<int>() != 0)
                    {
                        (*done)(codedErrorResponse("这条消息已经撤回", "MESSAGE_ALREADY_RECALLED", k409Conflict));
                        return;
                    }
                    if (result[0]["within_window"].as<int>() == 0)
                    {
                        (*done)(codedErrorResponse("消息发送超过 10 分钟，无法撤回",
                                                   "MESSAGE_RECALL_EXPIRED",
                                                   k409Conflict));
                        return;
                    }
                    const auto notice = ownMessage
                        ? actorName + " 撤回了一条消息"
                        : actorName + " 以管理员身份撤回了 " + senderName + " 的消息";
                    app().getDbClient()->execSqlAsync(
                        "WITH updated AS ("
                        "  UPDATE messages SET recalled_at=NOW(), recalled_by=$2 "
                        "  WHERE id=$1 AND recalled_at IS NULL AND deleted_at IS NULL "
                        "  AND created_at >= NOW() - INTERVAL '10 minutes' "
                        "  AND EXISTS(SELECT 1 FROM conversations conversation "
                        "    WHERE conversation.id=messages.conversation_id "
                        "    AND conversation.deleted_at IS NULL) RETURNING conversation_id"
                        ") SELECT updated.conversation_id, member.user_id "
                        "FROM updated JOIN conversation_members member ON member.conversation_id=updated.conversation_id",
                        [done, conversationId, messageId, notice](const orm::Result &updated) {
                            if (updated.empty())
                            {
                                (*done)(codedErrorResponse("消息状态已变化，无法撤回",
                                                           "MESSAGE_RECALL_CONFLICT",
                                                           k409Conflict));
                                return;
                            }
                            std::vector<int64_t> targets;
                            targets.reserve(updated.size());
                            for (const auto &row : updated) targets.push_back(row["user_id"].as<int64_t>());
                            Json::Value event;
                            event["type"] = "message.recalled";
                            event["data"]["conversationId"] = Json::Int64(conversationId);
                            event["data"]["messageId"] = Json::Int64(messageId);
                            event["data"]["content"] = notice;
                            RealtimeHub::instance().sendToTargets(targets, event);
                            Json::Value conversationEvent;
                            conversationEvent["type"] = "conversation.updated";
                            conversationEvent["data"]["conversationId"] =
                                Json::Int64(conversationId);
                            RealtimeHub::instance().sendToTargets(targets, conversationEvent);
                            AiService::instance().cancelGroupJobForTrigger(
                                messageId, "trigger message recalled");
                            Json::Value body;
                            body["ok"] = true;
                            body["content"] = notice;
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        messageId, actorId);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                messageId, claims->userId);
        }, {Post});

    app().registerHandler("/api/conversations/{1}/search",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto query = request->getParameter("q");
            if (!claims || query.size() < 2 || query.size() > 100)
            {
                if (claims) (*done)(errorResponse("搜索词需为 2–100 个字符", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT m.id, m.client_request_id, m.conversation_id,"
                "COALESCE(m.sender_id,m.group_ai_character_id) AS sender_id,"
                "CASE WHEN m.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END AS sender_type,"
                "COALESCE(u.username::text,group_ai.name) AS sender_name,"
                "COALESCE(u.avatar_url,group_ai.avatar_url) AS sender_avatar,"
                "m.content, m.message_type, m.metadata::text AS metadata_text, "
                "m.recalled_at, m.recalled_by, recaller.username::text AS recaller_name, " +
                isoTimestampSql("m.created_at") + " AS created_at FROM messages m LEFT JOIN users u ON u.id=m.sender_id "
                "LEFT JOIN group_ai_characters group_ai ON group_ai.id=m.group_ai_character_id "
                "LEFT JOIN users recaller ON recaller.id=m.recalled_by "
                "WHERE m.conversation_id=$1 AND m.deleted_at IS NULL AND m.recalled_at IS NULL AND m.content ILIKE '%' || $3 || '%' "
                "AND EXISTS (SELECT 1 FROM conversation_members cm "
                "JOIN conversations conversation ON conversation.id=cm.conversation_id "
                "WHERE cm.conversation_id=$1 AND cm.user_id=$2 AND conversation.deleted_at IS NULL) "
                "ORDER BY m.id DESC LIMIT 50",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["messages"] = Json::arrayValue;
                    for (const auto &row : result) body["messages"].append(messageFromRow(row));
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId, claims->userId, query);
        }, {Get});

    app().registerHandler("/api/friends",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "SELECT u.id, u.username::text AS username, COALESCE(u.avatar_url,'') AS avatar_url, u.bio, "
                "COALESCE(u.background_url, '') AS background_url, "
                "f.status, f.requested_by FROM friendships f JOIN users u ON u.id = CASE WHEN f.user_id=$1 THEN f.friend_id ELSE f.user_id END "
                "WHERE f.user_id=$1 OR f.friend_id=$1 ORDER BY u.username",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["friends"] = Json::arrayValue;
                    for (const auto &row : result)
                    {
                        auto friendItem = userJson(row["id"].as<int64_t>(), row["username"].as<std::string>(), row["avatar_url"].as<std::string>(), row["bio"].as<std::string>(), row["background_url"].as<std::string>());
                        friendItem["friendshipStatus"] = row["status"].as<std::string>();
                        friendItem["requestedBy"] = Json::Int64(row["requested_by"].as<int64_t>());
                        body["friends"].append(friendItem);
                    }
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId);
        }, {Get});

    app().registerHandler("/api/friends",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            const auto friendId = json ? (*json)["friendId"].asInt64() : 0;
            if (!claims || friendId <= 0 || friendId == claims->userId)
            {
                if (claims) (*done)(errorResponse("好友用户无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "friend_request", 20, 600)) return;
            app().getDbClient()->execSqlAsync(
                "INSERT INTO friendships(user_id, friend_id, requested_by) "
                "SELECT LEAST($1::bigint,$2::bigint), GREATEST($1::bigint,$2::bigint), $1::bigint "
                "FROM users WHERE id=$2::bigint AND status='active' AND interaction_restricted=FALSE "
                "ON CONFLICT(user_id, friend_id) DO UPDATE SET updated_at=NOW() RETURNING status",
                [done, requesterId = claims->userId, friendId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("用户不存在", k404NotFound));
                        return;
                    }
                    notifyRequestsUpdated({requesterId, friendId});
                    Json::Value body;
                    body["status"] = result[0]["status"].as<std::string>();
                    (*done)(jsonResponse(body, k201Created));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId, friendId);
        }, {Post});

    app().registerHandler("/api/friends/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t friendId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || friendId <= 0 || friendId == claims->userId) return;
            app().getDbClient()->execSqlAsync(
                "DELETE FROM friendships WHERE user_id=LEAST($1::bigint,$2::bigint) "
                "AND friend_id=GREATEST($1::bigint,$2::bigint) AND status='accepted' RETURNING requested_by",
                [done, userId = claims->userId, friendId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("好友关系不存在", k404NotFound));
                        return;
                    }
                    notifyRequestsUpdated({userId, friendId});
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId,
                friendId);
        }, {Delete});

    app().registerHandler("/api/friends/{1}/accept",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t friendId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "UPDATE friendships SET status='accepted', updated_at=NOW() "
                "WHERE user_id=LEAST($1::bigint,$2::bigint) AND friend_id=GREATEST($1::bigint,$2::bigint) "
                "AND requested_by<>$1::bigint "
                "AND NOT EXISTS (SELECT 1 FROM users WHERE id IN ($1::bigint,$2::bigint) AND interaction_restricted=TRUE) "
                "RETURNING status",
                [done, userId = claims->userId, friendId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("好友请求不存在", k404NotFound));
                        return;
                    }
                    notifyRequestsUpdated({userId, friendId});
                    Json::Value body;
                    body["status"] = "accepted";
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId, friendId);
        }, {Post});

    app().registerHandler("/api/friends/{1}/reject",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t friendId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || friendId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "DELETE FROM friendships WHERE user_id=LEAST($1::bigint,$2::bigint) "
                "AND friend_id=GREATEST($1::bigint,$2::bigint) "
                "AND status='pending' AND requested_by<>$1::bigint RETURNING requested_by",
                [done, userId = claims->userId, friendId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("好友请求不存在", k404NotFound));
                        return;
                    }
                    notifyRequestsUpdated({userId, friendId});
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId, friendId);
        }, {Post});

    app().registerHandler("/api/requests",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "SELECT u.id, u.username::text AS username, COALESCE(u.avatar_url,'') AS avatar_url, u.bio "
                "FROM friendships friendship JOIN users u ON u.id=friendship.requested_by "
                "WHERE friendship.status='pending' AND friendship.requested_by<>$1 "
                "AND (friendship.user_id=$1 OR friendship.friend_id=$1) ORDER BY friendship.updated_at DESC",
                [done, userId = claims->userId](const orm::Result &friendResult) {
                    app().getDbClient()->execSqlAsync(
                        "SELECT invitation.id, invitation.conversation_id, conversation.name, "
                        "inviter.id AS inviter_id, inviter.username::text AS inviter_name, COALESCE(conversation.avatar_url,'') AS avatar_url "
                        "FROM group_invitations invitation "
                        "JOIN conversations conversation ON conversation.id=invitation.conversation_id "
                        "JOIN users inviter ON inviter.id=invitation.inviter_id "
                        "WHERE invitation.invitee_id=$1 AND invitation.status='pending' "
                        "AND conversation.deleted_at IS NULL "
                        "ORDER BY invitation.updated_at DESC",
                        [done, friendResult](const orm::Result &groupResult) {
                            Json::Value body;
                            body["friendRequests"] = Json::arrayValue;
                            for (const auto &row : friendResult)
                            {
                                body["friendRequests"].append(userJson(row["id"].as<int64_t>(),
                                                                        row["username"].as<std::string>(),
                                                                        row["avatar_url"].as<std::string>(),
                                                                        row["bio"].as<std::string>()));
                            }
                            body["groupInvitations"] = Json::arrayValue;
                            for (const auto &row : groupResult)
                            {
                                Json::Value invitation;
                                invitation["id"] = Json::Int64(row["id"].as<int64_t>());
                                invitation["conversationId"] = Json::Int64(row["conversation_id"].as<int64_t>());
                                invitation["groupName"] = row["name"].as<std::string>();
                                invitation["avatarUrl"] = row["avatar_url"].as<std::string>();
                                invitation["inviterId"] = Json::Int64(row["inviter_id"].as<int64_t>());
                                invitation["inviterName"] = row["inviter_name"].as<std::string>();
                                body["groupInvitations"].append(invitation);
                            }
                            body["count"] = static_cast<Json::UInt64>(friendResult.size() + groupResult.size());
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        userId);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId);
        }, {Get});

    app().registerHandler("/api/reports",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json) return;
            const auto targetType = (*json).get("targetType", "").asString();
            const auto targetId = (*json).get("targetId", Json::Int64(0)).asInt64();
            const auto reason = (*json).get("reason", "").asString();
            const auto hasReason = std::any_of(reason.begin(), reason.end(), [](unsigned char character) {
                return !std::isspace(character);
            });
            if ((targetType != "message" && targetType != "moment" &&
                 targetType != "user" && targetType != "conversation") ||
                targetId <= 0 || !hasReason || utf8Length(reason) < 3 || utf8Length(reason) > 500)
            {
                (*done)(errorResponse("举报目标无效，举报原因必须为 3–500 个字符", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "report_create", 10, 3600)) return;
            app().getDbClient()->execSqlAsync(
                "WITH target AS ("
                " SELECT CASE $2::text "
                " WHEN 'message' THEN ("
                "   SELECT jsonb_build_object('content',message.content,'messageType',message.message_type,"
                "     'senderId',COALESCE(message.sender_id,message.group_ai_character_id),"
                "     'senderType',CASE WHEN message.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END,"
                "     'senderName',COALESCE(sender.username::text,group_ai.name),"
                "     'conversationId',message.conversation_id,'recalled',message.recalled_at IS NOT NULL)"
                "   FROM messages message LEFT JOIN users sender ON sender.id=message.sender_id "
                "   LEFT JOIN group_ai_characters group_ai ON group_ai.id=message.group_ai_character_id "
                "   WHERE message.id=$3 AND message.deleted_at IS NULL "
                "   AND (message.sender_id IS NULL OR message.sender_id<>$1) "
                "   AND EXISTS(SELECT 1 FROM conversation_members member "
                "     WHERE member.conversation_id=message.conversation_id AND member.user_id=$1)"
                " ) WHEN 'moment' THEN ("
                "   SELECT jsonb_build_object('content',moment.content,'imageUrls',moment.image_urls,"
                "     'authorId',moment.author_id,'authorName',author.username::text)"
                "   FROM moments moment JOIN users author ON author.id=moment.author_id "
                "   WHERE moment.id=$3 AND moment.author_id<>$1 AND moment.moderation_status='visible'"
                " ) WHEN 'user' THEN ("
                "   SELECT jsonb_build_object('username',target_user.username::text,'bio',target_user.bio)"
                "   FROM users target_user WHERE target_user.id=$3 AND target_user.id<>$1"
                " ) WHEN 'conversation' THEN ("
                "   SELECT jsonb_build_object('name',conversation.name,'type',conversation.type,"
                "     'ownerId',conversation.owner_id)"
                "   FROM conversations conversation "
                "   WHERE conversation.id=$3 AND conversation.deleted_at IS NULL "
                "   AND EXISTS(SELECT 1 FROM conversation_members member "
                "     WHERE member.conversation_id=conversation.id AND member.user_id=$1)"
                " ) END AS snapshot"
                "), inserted AS ("
                " INSERT INTO reports(reporter_id,target_type,target_id,reason,target_snapshot) "
                " SELECT $1,$2,$3,$4,target.snapshot FROM target WHERE target.snapshot IS NOT NULL "
                " ON CONFLICT DO NOTHING RETURNING id,status," + isoTimestampSql("created_at") + " AS created_at"
                ") SELECT target.snapshot IS NOT NULL AS target_exists,inserted.id,inserted.status,inserted.created_at "
                "FROM target LEFT JOIN inserted ON TRUE",
                [done](const orm::Result &result) {
                    if (result.empty() || !result[0]["target_exists"].as<bool>())
                    {
                        (*done)(errorResponse("举报目标不存在或你无权举报该内容", k404NotFound));
                        return;
                    }
                    if (result[0]["id"].isNull())
                    {
                        (*done)(errorResponse("你已经举报过该内容，请等待管理员处理", k409Conflict));
                        return;
                    }
                    Json::Value body;
                    body["report"]["id"] = Json::Int64(result[0]["id"].as<int64_t>());
                    body["report"]["status"] = result[0]["status"].as<std::string>();
                    body["report"]["createdAt"] = result[0]["created_at"].as<std::string>();
                    (*done)(jsonResponse(body, k201Created));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId, targetType, targetId, reason);
        }, {Post});

    app().registerHandler("/api/moments",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            int64_t before = 0;
            int limit = 20;
            try
            {
                const auto beforeParameter = request->getParameter("before");
                const auto limitParameter = request->getParameter("limit");
                if (!beforeParameter.empty()) before = std::max<int64_t>(0, std::stoll(beforeParameter));
                if (!limitParameter.empty()) limit = std::clamp(std::stoi(limitParameter), 1, 50);
            }
            catch (...)
            {
                (*done)(errorResponse("分页参数无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT m.id, m.author_id, u.username::text AS author_name, "
                "       COALESCE(u.avatar_url, '') AS author_avatar, m.content, "
                "       m.image_urls::text AS image_urls_text, "
                "       " + isoTimestampSql("m.created_at") + " AS created_at, "
                "       " + isoTimestampSql("m.updated_at") + " AS updated_at, "
                "       (m.updated_at > m.created_at + INTERVAL '1 millisecond') AS edited, "
                "       (SELECT COUNT(*) FROM moment_likes ml WHERE ml.moment_id=m.id) AS like_count, "
                "       (SELECT COUNT(*) FROM moment_comments mc WHERE mc.moment_id=m.id) AS comment_count, "
                "       EXISTS(SELECT 1 FROM moment_likes mine WHERE mine.moment_id=m.id AND mine.user_id=$3) AS liked_by_me "
                "FROM moments m JOIN users u ON u.id=m.author_id "
                "WHERE m.moderation_status='visible' AND ($1::bigint=0 OR m.id < $1) "
                "ORDER BY m.id DESC LIMIT $2::int",
                [done, limit](const orm::Result &result) {
                    Json::Value body;
                    body["moments"] = Json::arrayValue;
                    const auto visibleCount = std::min(result.size(), static_cast<size_t>(limit));
                    for (size_t index = 0; index < visibleCount; ++index)
                        body["moments"].append(momentFromRow(result[index]));
                    body["hasMore"] = result.size() > static_cast<size_t>(limit);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                before,
                limit + 1,
                claims->userId);
        }, {Get});

    app().registerHandler("/api/moments",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "moment_create", 20, 3600)) return;
            std::string content;
            std::string validationError;
            Json::Value imageUrls;
            if (!validMomentPayload(*json, content, imageUrls, validationError))
            {
                (*done)(errorResponse(validationError, k400BadRequest));
                return;
            }
            const auto serializedImages = jsonText(imageUrls);
            app().getDbClient()->execSqlAsync(
                "WITH created AS ("
                "  INSERT INTO moments(author_id, content, image_urls) VALUES($1, $2, $3::jsonb) "
                "  RETURNING *"
                ") SELECT m.id, m.author_id, u.username::text AS author_name, "
                "         COALESCE(u.avatar_url, '') AS author_avatar, m.content, "
                "         m.image_urls::text AS image_urls_text, "
                "         " + isoTimestampSql("m.created_at") + " AS created_at, "
                "         " + isoTimestampSql("m.updated_at") + " AS updated_at, "
                "         false AS edited, 0::bigint AS like_count, 0::bigint AS comment_count, false AS liked_by_me "
                "FROM created m JOIN users u ON u.id=m.author_id",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["moment"] = momentFromRow(result[0]);
                    (*done)(jsonResponse(body, k201Created));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId,
                content,
                serializedImages);
        }, {Post});

    app().registerHandler("/api/moments/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json || momentId <= 0)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "moment_update", 30, 600)) return;
            std::string content;
            std::string validationError;
            Json::Value imageUrls;
            if (!validMomentPayload(*json, content, imageUrls, validationError))
            {
                (*done)(errorResponse(validationError, k400BadRequest));
                return;
            }
            const auto serializedImages = jsonText(imageUrls);
            app().getDbClient()->execSqlAsync(
                "WITH changed AS ("
                "  UPDATE moments SET content=$3, image_urls=$4::jsonb, updated_at=NOW() "
                "  WHERE id=$1 AND author_id=$2 AND moderation_status='visible' RETURNING *"
                ") SELECT m.id, m.author_id, u.username::text AS author_name, "
                "         COALESCE(u.avatar_url, '') AS author_avatar, m.content, "
                "         m.image_urls::text AS image_urls_text, "
                "         " + isoTimestampSql("m.created_at") + " AS created_at, "
                "         " + isoTimestampSql("m.updated_at") + " AS updated_at, "
                "         true AS edited, "
                "         (SELECT COUNT(*) FROM moment_likes ml WHERE ml.moment_id=m.id) AS like_count, "
                "         (SELECT COUNT(*) FROM moment_comments mc WHERE mc.moment_id=m.id) AS comment_count, "
                "         EXISTS(SELECT 1 FROM moment_likes mine WHERE mine.moment_id=m.id AND mine.user_id=$2) AS liked_by_me "
                "FROM changed m JOIN users u ON u.id=m.author_id",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("动态不存在或只能修改自己的动态", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["moment"] = momentFromRow(result[0]);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                momentId,
                claims->userId,
                content,
                serializedImages);
        }, {Patch});

    app().registerHandler("/api/moments/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || momentId <= 0) return;
            if (!enforceRateLimit(done, claims->userId, "moment_delete", 30, 600)) return;
            app().getDbClient()->execSqlAsync(
                "DELETE FROM moments WHERE id=$1 AND author_id=$2 RETURNING id",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("动态不存在或只能删除自己的动态", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                momentId,
                claims->userId);
        }, {Delete});

    app().registerHandler("/api/moments/{1}/likes",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || momentId <= 0) return;
            if (!enforceRateLimit(done, claims->userId, "moment_like", 120, 600)) return;
            app().getDbClient()->execSqlAsync(
                "WITH inserted AS ("
                "  INSERT INTO moment_likes(moment_id,user_id) "
                "  SELECT id,$2 FROM moments WHERE id=$1 AND moderation_status='visible' "
                "  ON CONFLICT DO NOTHING RETURNING moment_id"
                ") SELECT EXISTS(SELECT 1 FROM moments WHERE id=$1 AND moderation_status='visible') AS exists, "
                "         (SELECT COUNT(*) FROM moment_likes WHERE moment_id=$1) "
                "         + (SELECT COUNT(*) FROM inserted) AS like_count",
                [done](const orm::Result &result) {
                    if (!result[0]["exists"].as<bool>())
                    {
                        (*done)(errorResponse("动态不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["liked"] = true;
                    body["likeCount"] = Json::Int64(result[0]["like_count"].as<int64_t>());
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                momentId,
                claims->userId);
        }, {Post});

    app().registerHandler("/api/moments/{1}/likes",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || momentId <= 0) return;
            if (!enforceRateLimit(done, claims->userId, "moment_like", 120, 600)) return;
            app().getDbClient()->execSqlAsync(
                "WITH removed AS (DELETE FROM moment_likes WHERE moment_id=$1 AND user_id=$2 "
                " AND EXISTS(SELECT 1 FROM moments WHERE id=$1 AND moderation_status='visible') RETURNING moment_id) "
                "SELECT EXISTS(SELECT 1 FROM moments WHERE id=$1 AND moderation_status='visible') AS exists, "
                "       (SELECT COUNT(*) FROM moment_likes WHERE moment_id=$1) "
                "       - (SELECT COUNT(*) FROM removed) AS like_count",
                [done](const orm::Result &result) {
                    if (!result[0]["exists"].as<bool>())
                    {
                        (*done)(errorResponse("动态不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["liked"] = false;
                    body["likeCount"] = Json::Int64(result[0]["like_count"].as<int64_t>());
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                momentId,
                claims->userId);
        }, {Delete});

    app().registerHandler("/api/moments/{1}/comments",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || momentId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "SELECT c.id,c.user_id,u.username::text AS username,COALESCE(u.avatar_url,'') AS avatar_url,"
                "c.content," + isoTimestampSql("c.created_at") + " AS created_at "
                "FROM moment_comments c JOIN users u ON u.id=c.user_id "
                "JOIN moments m ON m.id=c.moment_id AND m.moderation_status='visible' "
                "WHERE c.moment_id=$1 ORDER BY c.id ASC LIMIT 100",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["comments"] = Json::arrayValue;
                    for (const auto &row : result) body["comments"].append(momentCommentFromRow(row));
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                momentId);
        }, {Get});

    app().registerHandler("/api/moments/{1}/comments",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            const auto content = json ? (*json)["content"].asString() : "";
            const auto hasText = std::any_of(content.begin(), content.end(), [](unsigned char character) {
                return !std::isspace(character);
            });
            if (!claims || momentId <= 0 || !hasText || utf8Length(content) > 500)
            {
                if (claims) (*done)(errorResponse("评价需为 1–500 个字符", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "moment_comment", 30, 600)) return;
            app().getDbClient()->execSqlAsync(
                "WITH inserted AS ("
                "  INSERT INTO moment_comments(moment_id,user_id,content) "
                "  SELECT id,$2,$3 FROM moments WHERE id=$1 AND moderation_status='visible' RETURNING *"
                ") SELECT c.id,c.user_id,u.username::text AS username,COALESCE(u.avatar_url,'') AS avatar_url,"
                "c.content," + isoTimestampSql("c.created_at") + " AS created_at "
                "FROM inserted c JOIN users u ON u.id=c.user_id",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("动态不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["comment"] = momentCommentFromRow(result[0]);
                    (*done)(jsonResponse(body, k201Created));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                momentId,
                claims->userId,
                content);
        }, {Post});

    app().registerHandler("/api/moments/{1}/comments/{2}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t momentId, int64_t commentId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || momentId <= 0 || commentId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "DELETE FROM moment_comments WHERE id=$1 AND moment_id=$2 AND user_id=$3 RETURNING id",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("评价不存在或只能删除自己的评价", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["ok"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                commentId,
                momentId,
                claims->userId);
        }, {Delete});

    app().registerHandler("/api/uploads/presign",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            if (!enforceRateLimit(done, claims->userId, "upload", 10, 600)) return;
            const auto json = request->getJsonObject();
            if (!json)
            {
                (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto fileName = (*json).get("fileName", "").asString();
            const auto mimeType = (*json).get("mimeType", "").asString();
            const auto size = (*json).get("size", Json::UInt64(0)).asUInt64();
            if (fileName.empty() || fileName.size() > 255 || size == 0 ||
                size > 10 * 1024 * 1024)
            {
                (*done)(errorResponse("文件名无效，且文件不能超过 10MB",
                                      k413RequestEntityTooLarge));
                return;
            }
            if (!Storage::allowedMime(mimeType))
            {
                (*done)(errorResponse("不支持这种文件类型", k415UnsupportedMediaType));
                return;
            }
            const auto result = Storage::instance().presignUpload(mimeType);
            if (!result.ok)
            {
                (*done)(errorResponse(result.error, k502BadGateway));
                return;
            }
            Json::Value body;
            body["uploadUrl"] = result.uploadUrl;
            body["url"] = "/files/" + result.key;
            body["fileName"] = fileName;
            body["size"] = size;
            body["mimeType"] = mimeType;
            (*done)(jsonResponse(body));
        }, {Post});

    // Kept for older native clients. The web client uses the presigned route
    // above so file bytes no longer pass through the backend process.
    app().registerHandler("/api/uploads",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            if (!enforceRateLimit(done, claims->userId, "upload", 10, 600)) return;
            const auto mimeType = request->getHeader("Content-Type");
            const auto fileName = request->getHeader("X-File-Name");
            const auto bodyView = request->body();
            if (bodyView.empty() || bodyView.size() > 10 * 1024 * 1024)
            {
                (*done)(errorResponse("文件不能为空且不能超过 10MB", k413RequestEntityTooLarge));
                return;
            }
            if (!Storage::allowedMime(mimeType))
            {
                (*done)(errorResponse("不支持这种文件类型", k415UnsupportedMediaType));
                return;
            }
            Storage::instance().upload(std::string(bodyView), mimeType, [done, fileName, mimeType, size = bodyView.size()](UploadResult result) {
                if (!result.ok)
                {
                    (*done)(errorResponse(result.error, k502BadGateway));
                    return;
                }
                Json::Value body;
                body["url"] = "/files/" + result.key;
                body["fileName"] = fileName;
                body["size"] = Json::UInt64(size);
                body["mimeType"] = mimeType;
                (*done)(jsonResponse(body, k201Created));
            });
        }, {Post});
}
}  // namespace xichat
