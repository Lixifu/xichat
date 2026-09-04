#include "AiRoutes.h"
#include "AiService.h"
#include "Auth.h"
#include "Common.h"
#include "RedisBus.h"
#include "RouteSupport.h"

#include <drogon/drogon.h>
#include <algorithm>
#include <cctype>
#include <functional>
#include <memory>
#include <string>

namespace xichat
{
namespace
{
void dbFailure(const SharedCallback &callback, const drogon::orm::DrogonDbException &error)
{
    respondDbFailure(callback, error,
                     "AI database error",
                     "AI 服务暂时不可用");
}

bool hasVisibleText(const std::string &value)
{
    return std::any_of(value.begin(), value.end(), [](unsigned char character) {
        return !std::isspace(character);
    });
}

bool validColor(const std::string &value)
{
    return value.size() == 7 && value.front() == '#' &&
           std::all_of(value.begin() + 1, value.end(), [](unsigned char character) {
               return std::isxdigit(character);
           });
}

Json::Value characterFromRow(const drogon::orm::Row &row)
{
    Json::Value character;
    character["id"] = Json::Int64(row["id"].as<int64_t>());
    character["name"] = row["name"].as<std::string>();
    character["description"] = row["description"].as<std::string>();
    character["systemPrompt"] = row["system_prompt"].as<std::string>();
    character["avatarColor"] = row["avatar_color"].as<std::string>();
    character["conversationId"] = row["conversation_id"].isNull()
        ? Json::Value()
        : Json::Value(Json::Int64(row["conversation_id"].as<int64_t>()));
    character["lastMessage"] = row["last_message"].isNull()
        ? ""
        : row["last_message"].as<std::string>();
    character["updatedAt"] = row["updated_at"].as<std::string>();
    return character;
}

Json::Value aiMessageFromRow(const drogon::orm::Row &row)
{
    Json::Value message;
    message["id"] = Json::Int64(row["id"].as<int64_t>());
    message["conversationId"] = Json::Int64(row["conversation_id"].as<int64_t>());
    message["role"] = row["role"].as<std::string>();
    message["content"] = row["content"].as<std::string>();
    message["finishReason"] = row["finish_reason"].as<std::string>();
    message["createdAt"] = row["created_at"].as<std::string>();
    return message;
}

struct QueueAvailability
{
    int64_t providerId{};
    int userQueued{};
    int totalQueued{};
    int maxUserQueued{};
    int maxTotalQueued{};
    bool accepting{};
    bool conversationBusy{};
};

std::optional<QueueAvailability> queueAvailability(const drogon::orm::Row &row)
{
    QueueAvailability availability;
    availability.accepting = row["accepting_jobs"].as<bool>();
    availability.maxUserQueued = row["max_queued_per_user"].as<int>();
    availability.maxTotalQueued = row["max_total_queued"].as<int>();
    availability.userQueued = row["user_queued"].as<int>();
    availability.totalQueued = row["total_queued"].as<int>();
    availability.conversationBusy = row["conversation_busy"].as<bool>();
    if (!row["provider_id"].isNull()) availability.providerId = row["provider_id"].as<int64_t>();
    return availability;
}

bool validateQueue(const SharedCallback &callback, const QueueAvailability &availability)
{
    if (!availability.accepting)
    {
        (*callback)(errorResponse("AI 服务暂时停止接收新任务", drogon::k503ServiceUnavailable));
        return false;
    }
    if (availability.providerId <= 0)
    {
        (*callback)(errorResponse("管理员尚未配置可用的 AI 供应商",
                                  drogon::k503ServiceUnavailable));
        return false;
    }
    if (availability.conversationBusy)
    {
        Json::Value body;
        body["error"] = "这个角色正在生成回复，请先等待或停止当前任务";
        body["code"] = "CONVERSATION_BUSY";
        (*callback)(jsonResponse(body, drogon::k409Conflict));
        return false;
    }
    if (availability.userQueued >= availability.maxUserQueued)
    {
        Json::Value body;
        body["error"] = "你的排队任务已达到上限，请等待已有任务完成";
        body["code"] = "USER_QUEUE_FULL";
        (*callback)(jsonResponse(body, drogon::k429TooManyRequests));
        return false;
    }
    if (availability.totalQueued >= availability.maxTotalQueued)
    {
        Json::Value body;
        body["error"] = "当前 AI 排队人数较多，请稍后再试";
        body["code"] = "QUEUE_FULL";
        (*callback)(jsonResponse(body, drogon::k503ServiceUnavailable));
        return false;
    }
    return true;
}

Json::Value jobJson(const drogon::orm::Row &row)
{
    Json::Value job;
    job["id"] = Json::Int64(row["job_id"].as<int64_t>());
    job["status"] = row["status"].as<std::string>();
    job["output"] = row["output_text"].as<std::string>();
    job["error"] = row["error_message"].as<std::string>();
    job["queuePosition"] = row["queue_position"].as<int>();
    return job;
}

Json::Value initialJobEvents(const drogon::orm::Row &row, bool &terminal)
{
    Json::Value events(Json::arrayValue);
    Json::Value status;
    status["jobId"] = Json::Int64(row["job_id"].as<int64_t>());
    status["status"] = row["status"].as<std::string>();
    status["queuePosition"] = row["queue_position"].as<int>();
    status["provider"] = row["provider_name"].as<std::string>();
    Json::Value statusEvent;
    statusEvent["event"] = "status";
    statusEvent["data"] = status;
    events.append(statusEvent);

    const auto output = row["output_text"].as<std::string>();
    if (!output.empty() && row["status"].as<std::string>() == "running")
    {
        Json::Value snapshotEvent;
        snapshotEvent["event"] = "snapshot";
        snapshotEvent["data"]["jobId"] = Json::Int64(row["job_id"].as<int64_t>());
        snapshotEvent["data"]["content"] = output;
        events.append(snapshotEvent);
    }

    const auto state = row["status"].as<std::string>();
    terminal = state == "completed" || state == "failed" || state == "cancelled";
    if (state == "completed" || state == "cancelled")
    {
        Json::Value completeEvent;
        completeEvent["event"] = state == "completed" ? "done" : "stopped";
        completeEvent["data"]["jobId"] = Json::Int64(row["job_id"].as<int64_t>());
        completeEvent["data"]["status"] = state;
        if (!row["assistant_message_id"].isNull())
        {
            completeEvent["data"]["message"]["id"] =
                Json::Int64(row["assistant_message_id"].as<int64_t>());
            completeEvent["data"]["message"]["conversationId"] =
                Json::Int64(row["conversation_id"].as<int64_t>());
            completeEvent["data"]["message"]["role"] = "assistant";
            completeEvent["data"]["message"]["content"] = output;
            completeEvent["data"]["message"]["finishReason"] =
                row["finish_reason"].as<std::string>();
            completeEvent["data"]["message"]["createdAt"] =
                row["assistant_created_at"].as<std::string>();
        }
        events.append(completeEvent);
    }
    else if (state == "failed")
    {
        Json::Value errorEvent;
        errorEvent["event"] = "error";
        errorEvent["data"]["jobId"] = Json::Int64(row["job_id"].as<int64_t>());
        errorEvent["data"]["message"] = row["error_message"].as<std::string>();
        events.append(errorEvent);
    }
    return events;
}

const std::string jobStatusSql =
    "SELECT job.id AS job_id,job.conversation_id,job.status,job.output_text,job.error_message,"
    " job.assistant_message_id,provider.name AS provider_name,"
    " COALESCE(message.finish_reason,'') AS finish_reason,"
    " COALESCE(" + isoTimestampSql("message.created_at") + ",'') AS assistant_created_at,"
    " CASE WHEN job.status='queued' THEN ("
    "   SELECT COUNT(*)::integer FROM ai_generation_jobs earlier "
    "   WHERE earlier.status='queued' AND earlier.provider_id=job.provider_id "
    "     AND (earlier.created_at,earlier.id)<=(job.created_at,job.id)"
    " ) ELSE 0 END AS queue_position "
    "FROM ai_generation_jobs job "
    "JOIN ai_providers provider ON provider.id=job.provider_id "
    "LEFT JOIN ai_messages message ON message.id=job.assistant_message_id "
    "WHERE job.id=$1 AND job.user_id=$2";
}  // namespace

void AiRoutes::registerRoutes()
{
    using namespace drogon;

    app().registerHandler("/api/ai/status",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "SELECT settings.accepting_jobs,"
                " EXISTS(SELECT 1 FROM ai_providers WHERE enabled AND deleted_at IS NULL) AS available,"
                " ((SELECT COUNT(*) FROM ai_generation_jobs WHERE status='queued') + "
                "  (SELECT COUNT(*) FROM group_ai_generation_jobs WHERE status='queued'))::integer AS queued,"
                " ((SELECT COUNT(*) FROM ai_generation_jobs WHERE status='running') + "
                "  (SELECT COUNT(*) FROM group_ai_generation_jobs WHERE status='running'))::integer AS running "
                "FROM ai_system_settings settings",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["available"] = !result.empty() && result[0]["available"].as<bool>();
                    body["acceptingJobs"] = !result.empty() && result[0]["accepting_jobs"].as<bool>();
                    body["queued"] = result.empty() ? 0 : result[0]["queued"].as<int>();
                    body["running"] = result.empty() ? 0 : result[0]["running"].as<int>();
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); });
        }, {Get});

    app().registerHandler("/api/ai/characters",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims) return;
            app().getDbClient()->execSqlAsync(
                "SELECT character.id,character.name,character.description,character.system_prompt,"
                " character.avatar_color,conversation.id AS conversation_id,"
                " last_message.content AS last_message,"
                " " + isoTimestampSql("GREATEST(character.updated_at,"
                " COALESCE(conversation.updated_at,character.updated_at))") + " AS updated_at "
                "FROM ai_characters character "
                "LEFT JOIN ai_conversations conversation "
                "  ON conversation.character_id=character.id AND conversation.user_id=$1 "
                "LEFT JOIN LATERAL ("
                " SELECT content FROM ai_messages "
                " WHERE conversation_id=conversation.id AND superseded_at IS NULL "
                " ORDER BY id DESC LIMIT 1"
                ") last_message ON TRUE "
                "WHERE character.owner_id=$1 AND character.deleted_at IS NULL "
                "ORDER BY GREATEST(character.updated_at,"
                " COALESCE(conversation.updated_at,character.updated_at)) DESC,character.id DESC",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["characters"] = Json::arrayValue;
                    for (const auto &row : result) body["characters"].append(characterFromRow(row));
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId);
        }, {Get});

    app().registerHandler("/api/ai/characters",
        [](const HttpRequestPtr &request, ResponseCallback &&callback) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "ai_character_create", 20, 3600)) return;
            const auto name = (*json).get("name", "").asString();
            const auto description = (*json).get("description", "").asString();
            const auto prompt = (*json).get("systemPrompt", "").asString();
            auto color = (*json).get("avatarColor", "#75b6e5").asString();
            if (!hasVisibleText(name) || utf8Length(name) > 40 ||
                utf8Length(description) > 500 || !hasVisibleText(prompt) ||
                utf8Length(prompt) > 8000)
            {
                (*done)(errorResponse("角色名称、人设或简介长度不符合要求", k400BadRequest));
                return;
            }
            if (!validColor(color)) color = "#75b6e5";
            app().getDbClient()->execSqlAsync(
                "INSERT INTO ai_characters(owner_id,name,description,system_prompt,avatar_color) "
                "VALUES($1,$2,$3,$4,$5) "
                "RETURNING id,name,description,system_prompt,avatar_color,NULL::bigint AS conversation_id,"
                " NULL::text AS last_message," + isoTimestampSql("updated_at") + " AS updated_at",
                [done](const orm::Result &result) {
                    Json::Value body;
                    body["character"] = characterFromRow(result[0]);
                    (*done)(jsonResponse(body, k201Created));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId,
                name,
                description,
                prompt,
                color);
        }, {Post});

    app().registerHandler("/api/ai/characters/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t characterId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json || characterId <= 0)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto name = (*json).get("name", "").asString();
            const auto description = (*json).get("description", "").asString();
            const auto prompt = (*json).get("systemPrompt", "").asString();
            auto color = (*json).get("avatarColor", "#75b6e5").asString();
            if (!hasVisibleText(name) || utf8Length(name) > 40 ||
                utf8Length(description) > 500 || !hasVisibleText(prompt) ||
                utf8Length(prompt) > 8000)
            {
                (*done)(errorResponse("角色名称、人设或简介长度不符合要求", k400BadRequest));
                return;
            }
            if (!validColor(color)) color = "#75b6e5";
            app().getDbClient()->execSqlAsync(
                "UPDATE ai_characters SET name=$3,description=$4,system_prompt=$5,"
                " avatar_color=$6,updated_at=NOW() "
                "WHERE id=$1 AND owner_id=$2 AND deleted_at IS NULL "
                "RETURNING id,name,description,system_prompt,avatar_color,"
                " (SELECT id FROM ai_conversations WHERE character_id=$1 AND user_id=$2) AS conversation_id,"
                " NULL::text AS last_message," + isoTimestampSql("updated_at") + " AS updated_at",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("角色不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["character"] = characterFromRow(result[0]);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                characterId,
                claims->userId,
                name,
                description,
                prompt,
                color);
        }, {Patch});

    app().registerHandler("/api/ai/characters/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t characterId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || characterId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "UPDATE ai_characters character SET deleted_at=NOW(),updated_at=NOW() "
                "WHERE character.id=$1 AND character.owner_id=$2 AND character.deleted_at IS NULL "
                "AND NOT EXISTS ("
                " SELECT 1 FROM ai_conversations conversation "
                " JOIN ai_generation_jobs job ON job.conversation_id=conversation.id "
                " WHERE conversation.character_id=character.id AND job.status IN ('queued','running')"
                ") RETURNING character.id",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse(
                            "角色不存在，或仍有回复正在排队/生成", k409Conflict));
                        return;
                    }
                    Json::Value body;
                    body["deleted"] = true;
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                characterId,
                claims->userId);
        }, {Delete});

    app().registerHandler("/api/ai/characters/{1}/conversation",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t characterId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || characterId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "INSERT INTO ai_conversations(user_id,character_id,title) "
                "SELECT $1,character.id,character.name FROM ai_characters character "
                "WHERE character.id=$2 AND character.owner_id=$1 AND character.deleted_at IS NULL "
                "ON CONFLICT(user_id,character_id) DO UPDATE SET updated_at=ai_conversations.updated_at "
                "RETURNING id,character_id,title,summary<>'' AS has_summary,"
                + isoTimestampSql("created_at") + " AS created_at",
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("角色不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["conversation"]["id"] = Json::Int64(result[0]["id"].as<int64_t>());
                    body["conversation"]["characterId"] =
                        Json::Int64(result[0]["character_id"].as<int64_t>());
                    body["conversation"]["title"] = result[0]["title"].as<std::string>();
                    body["conversation"]["hasSummary"] = result[0]["has_summary"].as<bool>();
                    body["conversation"]["createdAt"] = result[0]["created_at"].as<std::string>();
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                claims->userId,
                characterId);
        }, {Post});

    app().registerHandler("/api/ai/conversations/{1}/messages",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || conversationId <= 0) return;
            int64_t before = 0;
            int limit = 60;
            try
            {
                if (!request->getParameter("before").empty())
                    before = std::stoll(request->getParameter("before"));
                if (!request->getParameter("limit").empty())
                    limit = std::clamp(std::stoi(request->getParameter("limit")), 1, 100);
            }
            catch (...)
            {
                (*done)(errorResponse("分页参数无效", k400BadRequest));
                return;
            }
            app().getDbClient()->execSqlAsync(
                "SELECT conversation.summary,character.id AS character_id,character.name,"
                " character.description,character.system_prompt,character.avatar_color "
                "FROM ai_conversations conversation "
                "JOIN ai_characters character ON character.id=conversation.character_id "
                "WHERE conversation.id=$1 AND conversation.user_id=$2",
                [done, conversationId, userId = claims->userId, before, limit](const orm::Result &details) {
                    if (details.empty())
                    {
                        (*done)(errorResponse("AI 会话不存在", k404NotFound));
                        return;
                    }
                    app().getDbClient()->execSqlAsync(
                        "SELECT id,conversation_id,role,content,finish_reason,"
                        + isoTimestampSql("created_at") + " AS created_at "
                        "FROM ai_messages WHERE conversation_id=$1 AND superseded_at IS NULL "
                        "AND ($2::bigint=0 OR id<$2) ORDER BY id DESC LIMIT $3::int",
                        [done, details, limit](const orm::Result &messages) {
                            Json::Value body;
                            body["messages"] = Json::arrayValue;
                            for (auto iterator = messages.rbegin(); iterator != messages.rend(); ++iterator)
                                body["messages"].append(aiMessageFromRow(*iterator));
                            body["hasMore"] = static_cast<int>(messages.size()) == limit;
                            body["memorySummary"] = details[0]["summary"].as<std::string>();
                            body["character"]["id"] =
                                Json::Int64(details[0]["character_id"].as<int64_t>());
                            body["character"]["name"] = details[0]["name"].as<std::string>();
                            body["character"]["description"] =
                                details[0]["description"].as<std::string>();
                            body["character"]["systemPrompt"] =
                                details[0]["system_prompt"].as<std::string>();
                            body["character"]["avatarColor"] =
                                details[0]["avatar_color"].as<std::string>();
                            (*done)(jsonResponse(body));
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        conversationId,
                        before,
                        limit);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId,
                claims->userId);
        }, {Get});

    app().registerHandler("/api/ai/conversations/{1}/messages",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t conversationId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            const auto json = request->getJsonObject();
            if (!claims || !json || conversationId <= 0)
            {
                if (claims) (*done)(errorResponse("请求格式无效", k400BadRequest));
                return;
            }
            const auto content = (*json).get("content", "").asString();
            if (!hasVisibleText(content) || utf8Length(content) > 4000)
            {
                (*done)(errorResponse("消息需要包含内容且不能超过 4000 个字符",
                                      k400BadRequest));
                return;
            }
            if (!enforceRateLimit(done, claims->userId, "ai_generate", 20, 600)) return;
            app().getDbClient()->execSqlAsync(
                "SELECT conversation.id,settings.accepting_jobs,settings.max_queued_per_user,"
                " settings.max_total_queued,"
                " provider.id AS provider_id,"
                " (SELECT COUNT(*)::integer FROM ai_generation_jobs "
                "  WHERE user_id=$2 AND status='queued') AS user_queued,"
                " ((SELECT COUNT(*) FROM ai_generation_jobs WHERE status='queued') + "
                "  (SELECT COUNT(*) FROM group_ai_generation_jobs WHERE status='queued'))::integer "
                " AS total_queued,"
                " EXISTS(SELECT 1 FROM ai_generation_jobs "
                "  WHERE conversation_id=$1 AND status IN ('queued','running')) AS conversation_busy "
                "FROM ai_conversations conversation "
                "JOIN ai_characters character ON character.id=conversation.character_id "
                "CROSS JOIN ai_system_settings settings "
                "LEFT JOIN LATERAL ("
                " SELECT id FROM ai_providers "
                " WHERE enabled AND deleted_at IS NULL "
                " ORDER BY is_default DESC,"
                "   (active_jobs::double precision/concurrency_limit) ASC,id ASC LIMIT 1"
                ") provider ON TRUE "
                "WHERE conversation.id=$1 AND conversation.user_id=$2 "
                "AND character.deleted_at IS NULL",
                [done, conversationId, userId = claims->userId, content](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("AI 会话不存在", k404NotFound));
                        return;
                    }
                    const auto availability = queueAvailability(result[0]).value();
                    if (!validateQueue(done, availability)) return;
                    app().getDbClient()->execSqlAsync(
                        "WITH user_message AS ("
                        " INSERT INTO ai_messages(conversation_id,role,content) "
                        " VALUES($1,'user',$3) RETURNING id,created_at"
                        "), job AS ("
                        " INSERT INTO ai_generation_jobs("
                        " user_id,conversation_id,provider_id,user_message_id"
                        " ) SELECT $2,$1,$4,user_message.id FROM user_message "
                        " RETURNING id,status,provider_id,created_at"
                        "), touched AS ("
                        " UPDATE ai_conversations SET updated_at=NOW() WHERE id=$1"
                        ") "
                        "SELECT user_message.id AS message_id,"
                        + isoTimestampSql("user_message.created_at") + " AS message_created_at,"
                        " job.id AS job_id,job.status,"
                        " (SELECT COUNT(*)::integer FROM ai_generation_jobs queued "
                        "  WHERE queued.provider_id=job.provider_id AND queued.status='queued' "
                        "  AND (queued.created_at,queued.id)<=(job.created_at,job.id)"
                        " )+1 AS queue_position "
                        "FROM user_message CROSS JOIN job",
                        [done, conversationId, content](const orm::Result &created) {
                            Json::Value body;
                            body["message"]["id"] =
                                Json::Int64(created[0]["message_id"].as<int64_t>());
                            body["message"]["conversationId"] = Json::Int64(conversationId);
                            body["message"]["role"] = "user";
                            body["message"]["content"] = content;
                            body["message"]["finishReason"] = "";
                            body["message"]["createdAt"] =
                                created[0]["message_created_at"].as<std::string>();
                            body["job"]["id"] = Json::Int64(created[0]["job_id"].as<int64_t>());
                            body["job"]["status"] = created[0]["status"].as<std::string>();
                            body["job"]["queuePosition"] =
                                created[0]["queue_position"].as<int>();
                            (*done)(jsonResponse(body, k202Accepted));
                            AiService::instance().notifyQueue();
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        conversationId,
                        userId,
                        content,
                        availability.providerId);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                conversationId,
                claims->userId);
        }, {Post});

    app().registerHandler("/api/ai/messages/{1}/regenerate",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t messageId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || messageId <= 0) return;
            if (!enforceRateLimit(done, claims->userId, "ai_regenerate", 12, 600)) return;
            app().getDbClient()->execSqlAsync(
                "SELECT answer.conversation_id,previous_user.id AS user_message_id,"
                " settings.accepting_jobs,settings.max_queued_per_user,settings.max_total_queued,"
                " provider.id AS provider_id,"
                " (SELECT COUNT(*)::integer FROM ai_generation_jobs "
                "  WHERE user_id=$2 AND status='queued') AS user_queued,"
                " ((SELECT COUNT(*) FROM ai_generation_jobs WHERE status='queued') + "
                "  (SELECT COUNT(*) FROM group_ai_generation_jobs WHERE status='queued'))::integer "
                " AS total_queued,"
                " EXISTS(SELECT 1 FROM ai_generation_jobs "
                "  WHERE conversation_id=answer.conversation_id "
                "  AND status IN ('queued','running')) AS conversation_busy "
                "FROM ai_messages answer "
                "JOIN ai_conversations conversation ON conversation.id=answer.conversation_id "
                "CROSS JOIN ai_system_settings settings "
                "JOIN LATERAL ("
                " SELECT id FROM ai_messages WHERE conversation_id=answer.conversation_id "
                " AND role='user' AND superseded_at IS NULL AND id<answer.id "
                " ORDER BY id DESC LIMIT 1"
                ") previous_user ON TRUE "
                "LEFT JOIN LATERAL ("
                " SELECT id FROM ai_providers WHERE enabled AND deleted_at IS NULL "
                " ORDER BY is_default DESC,"
                " (active_jobs::double precision/concurrency_limit) ASC,id ASC LIMIT 1"
                ") provider ON TRUE "
                "WHERE answer.id=$1 AND answer.role='assistant' "
                "AND answer.superseded_at IS NULL AND conversation.user_id=$2",
                [done, messageId, userId = claims->userId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("可重新生成的回复不存在", k404NotFound));
                        return;
                    }
                    const auto availability = queueAvailability(result[0]).value();
                    if (!validateQueue(done, availability)) return;
                    const auto conversationId = result[0]["conversation_id"].as<int64_t>();
                    const auto userMessageId = result[0]["user_message_id"].as<int64_t>();
                    app().getDbClient()->execSqlAsync(
                        "INSERT INTO ai_generation_jobs("
                        " user_id,conversation_id,provider_id,user_message_id,regenerate_message_id"
                        ") VALUES($1,$2,$3,$4,$5) "
                        "RETURNING id,status,"
                        " (SELECT COUNT(*)::integer FROM ai_generation_jobs queued "
                        "  WHERE queued.provider_id=$3 AND queued.status='queued')+1 AS queue_position",
                        [done](const orm::Result &created) {
                            Json::Value body;
                            body["job"]["id"] = Json::Int64(created[0]["id"].as<int64_t>());
                            body["job"]["status"] = created[0]["status"].as<std::string>();
                            body["job"]["queuePosition"] =
                                created[0]["queue_position"].as<int>();
                            (*done)(jsonResponse(body, k202Accepted));
                            AiService::instance().notifyQueue();
                        },
                        [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                        userId,
                        conversationId,
                        availability.providerId,
                        userMessageId,
                        messageId);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                messageId,
                claims->userId);
        }, {Post});

    app().registerHandler("/api/ai/jobs/{1}/cancel",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t jobId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || jobId <= 0) return;
            app().getDbClient()->execSqlAsync(
                "UPDATE ai_generation_jobs SET cancel_requested=TRUE,"
                " status=CASE WHEN status='queued' THEN 'cancelled' ELSE status END,"
                " completed_at=CASE WHEN status='queued' THEN NOW() ELSE completed_at END "
                "WHERE id=$1 AND user_id=$2 AND status IN ('queued','running') "
                "RETURNING status",
                [done, jobId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("生成任务不存在或已经结束", k409Conflict));
                        return;
                    }
                    const auto alreadyCancelled =
                        result[0]["status"].as<std::string>() == "cancelled";
                    AiService::instance().requestCancel(jobId, alreadyCancelled);
                    Json::Value body;
                    body["status"] = alreadyCancelled ? "cancelled" : "stopping";
                    (*done)(jsonResponse(body, k202Accepted));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                jobId,
                claims->userId);
        }, {Post});

    app().registerHandler("/api/ai/jobs/{1}",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t jobId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || jobId <= 0) return;
            app().getDbClient()->execSqlAsync(
                jobStatusSql,
                [done](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("生成任务不存在", k404NotFound));
                        return;
                    }
                    Json::Value body;
                    body["job"] = jobJson(result[0]);
                    (*done)(jsonResponse(body));
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                jobId,
                claims->userId);
        }, {Get});

    app().registerHandler("/api/ai/jobs/{1}/stream",
        [](const HttpRequestPtr &request, ResponseCallback &&callback, int64_t jobId) {
            auto done = sharedCallback(std::move(callback));
            const auto claims = requireAuth(request, done);
            if (!claims || jobId <= 0) return;
            app().getDbClient()->execSqlAsync(
                jobStatusSql,
                [done, jobId](const orm::Result &result) {
                    if (result.empty())
                    {
                        (*done)(errorResponse("生成任务不存在", k404NotFound));
                        return;
                    }
                    bool terminal = false;
                    const auto events = initialJobEvents(result[0], terminal);
                    auto response = HttpResponse::newAsyncStreamResponse(
                        [jobId, events, terminal](ResponseStreamPtr stream) mutable {
                            AiService::instance().attachStream(
                                jobId, events, terminal, std::move(stream));
                        },
                        true);
                    response->setContentTypeString("text/event-stream; charset=utf-8");
                    response->addHeader("Cache-Control", "no-cache, no-transform");
                    response->addHeader("X-Accel-Buffering", "no");
                    (*done)(response);
                },
                [done](const orm::DrogonDbException &error) { dbFailure(done, error); },
                jobId,
                claims->userId);
        }, {Get});
}
}  // namespace xichat
