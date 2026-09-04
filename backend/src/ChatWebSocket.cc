#include "ChatWebSocket.h"
#include "AiService.h"
#include "Auth.h"
#include "Common.h"
#include "Metrics.h"
#include "RealtimeHub.h"
#include "RedisBus.h"

#include <drogon/drogon.h>
#include <algorithm>
#include <memory>
#include <string>
#include <vector>

namespace xichat
{
namespace
{
Json::Value packet(const std::string &type, const std::string &requestId = "")
{
    Json::Value event;
    event["type"] = type;
    if (!requestId.empty()) event["requestId"] = requestId;
    event["data"] = Json::objectValue;
    return event;
}

}  // namespace

void ChatWebSocket::handleNewConnection(const drogon::HttpRequestPtr &request,
                                        const drogon::WebSocketConnectionPtr &connection)
{
    const auto claims = Auth::verifyAccessToken(request->getParameter("token"));
    if (!claims)
    {
        auto event = packet("auth.error");
        event["data"]["error"] = "登录已失效";
        connection->sendJson(event);
        connection->shutdown(drogon::CloseCode::kViolation, "unauthorized");
        return;
    }

    drogon::app().getDbClient()->execSqlAsync(
        "SELECT status,username::text AS username FROM users WHERE id=$1",
        [connection, claims](const drogon::orm::Result &result) {
            if (result.empty() || result[0]["status"].as<std::string>() != "active")
            {
                auto event = packet("auth.error");
                event["data"]["error"] = "账户已被封禁或不存在";
                connection->sendJson(event);
                connection->shutdown(drogon::CloseCode::kViolation, "account unavailable");
                return;
            }
            auto session = std::make_shared<SocketSession>();
            session->userId = claims->userId;
            session->username = result[0]["username"].as<std::string>();
            connection->setContext(session);
            RealtimeHub::instance().add(session->userId, connection);
            RedisBus::instance().markOnline(session->userId);

            auto authenticated = packet("auth.ok");
            authenticated["data"]["userId"] = Json::Int64(session->userId);
            authenticated["data"]["username"] = session->username;
            connection->sendJson(authenticated);

            auto snapshot = packet("presence.snapshot");
            for (const auto userId : RedisBus::instance().onlineUsers())
                snapshot["data"]["userIds"].append(Json::Int64(userId));
            connection->sendJson(snapshot);

            // A reconnect may happen after the original thinking.start frame.
            // Replay current group-AI thinking state to this member so the UI
            // remains accurate without exposing jobs from unrelated groups.
            drogon::app().getDbClient()->execSqlAsync(
                "SELECT job.conversation_id,job.character_id,job.trigger_message_id,"
                " character.name "
                "FROM group_ai_generation_jobs job "
                "JOIN group_ai_characters character ON character.id=job.character_id "
                "JOIN conversation_members member ON member.conversation_id=job.conversation_id "
                "JOIN conversations conversation ON conversation.id=job.conversation_id "
                "WHERE job.status='running' AND member.user_id=$1 "
                " AND conversation.deleted_at IS NULL AND character.enabled",
                [connection](const drogon::orm::Result &jobs) {
                    for (const auto &row : jobs)
                    {
                        auto event = packet("group_ai.thinking.start");
                        event["data"]["conversationId"] =
                            Json::Int64(row["conversation_id"].as<int64_t>());
                        event["data"]["characterId"] =
                            Json::Int64(row["character_id"].as<int64_t>());
                        event["data"]["characterName"] =
                            row["name"].as<std::string>();
                        event["data"]["triggerMessageId"] =
                            Json::Int64(row["trigger_message_id"].as<int64_t>());
                        connection->sendJson(event);
                    }
                },
                [](const drogon::orm::DrogonDbException &error) {
                    LOG_WARN << "Group AI thinking snapshot failed: "
                             << error.base().what();
                },
                session->userId);

            if (RealtimeHub::instance().connectionCount(session->userId) == 1)
            {
                auto presence = packet("presence.online");
                presence["data"]["userId"] = Json::Int64(session->userId);
                presence["data"]["username"] = session->username;
                RealtimeHub::instance().broadcast(presence);
            }
        },
        [connection](const drogon::orm::DrogonDbException &error) {
            LOG_ERROR << "WebSocket account check failed: " << error.base().what();
            connection->shutdown(drogon::CloseCode::kUnexpectedCondition, "service unavailable");
        },
        claims->userId);
}

void ChatWebSocket::handleConnectionClosed(const drogon::WebSocketConnectionPtr &connection)
{
    const auto session = connection->getContext<SocketSession>();
    if (!session) return;
    if (RealtimeHub::instance().remove(session->userId, connection))
    {
        RedisBus::instance().markOffline(session->userId);
        auto presence = packet("presence.offline");
        presence["data"]["userId"] = Json::Int64(session->userId);
        presence["data"]["username"] = session->username;
        RealtimeHub::instance().broadcast(presence);
    }
}

void ChatWebSocket::sendError(const drogon::WebSocketConnectionPtr &connection,
                              const std::string &requestId,
                              const std::string &message)
{
    auto event = packet("message.error", requestId);
    event["data"]["error"] = message;
    connection->sendJson(event);
}

void ChatWebSocket::handleNewMessage(const drogon::WebSocketConnectionPtr &connection,
                                     std::string &&message,
                                     const drogon::WebSocketMessageType &type)
{
    const auto session = connection->getContext<SocketSession>();
    if (!session || type != drogon::WebSocketMessageType::Text) return;
    if (message.size() > 24 * 1024)
    {
        sendError(connection, "", "消息帧过大");
        return;
    }
    Json::Value input;
    if (!parseJson(message, input))
    {
        sendError(connection, "", "消息格式无效");
        return;
    }
    const auto eventType = input["type"].asString();
    const auto requestId = input["requestId"].asString();
    const auto data = input["data"];

    if (eventType == "heartbeat")
    {
        RedisBus::instance().refreshPresence(session->userId);
        connection->sendJson(packet("heartbeat.ack", requestId));
        return;
    }

    if (eventType == "message.send")
    {
        const auto conversationId = data["conversationId"].asInt64();
        const auto content = data["content"].asString();
        const auto messageType = data.get("messageType", "text").asString();
        if (requestId.empty() || requestId.size() > 80 || conversationId <= 0 || content.empty() || content.size() > 8000 ||
            (messageType != "text" && messageType != "image" && messageType != "file"))
        {
            sendError(connection, requestId, "消息内容无效");
            return;
        }
        Json::Value metadata = data["metadata"];
        if (!metadata.isObject()) metadata = Json::objectValue;
        int64_t quoteMessageId = 0;
        if (metadata.isMember("quote"))
        {
            const auto &quote = metadata["quote"];
            if (!quote.isObject() || !quote["messageId"].isIntegral())
            {
                sendError(connection, requestId, "引用消息无效");
                return;
            }
            try { quoteMessageId = quote["messageId"].asInt64(); }
            catch (...) { quoteMessageId = 0; }
            if (quoteMessageId <= 0)
            {
                sendError(connection, requestId, "引用消息无效");
                return;
            }
        }
        auto metadataText = jsonText(metadata);
        if (metadataText.size() > 4096)
        {
            sendError(connection, requestId, "消息附件信息过大");
            return;
        }
        const auto rateLimit = RedisBus::instance().consumeRateLimit(session->userId, "message_send", 60, 60);
        if (!rateLimit.allowed)
        {
            sendError(connection, requestId, "消息发送过于频繁，请稍后再试");
            return;
        }
        drogon::app().getDbClient()->execSqlAsync(
            "WITH quote_source AS ("
            "  SELECT quoted.id, COALESCE(quoted.sender_id,quoted.group_ai_character_id) AS sender_id,"
            "         CASE WHEN quoted.group_ai_character_id IS NULL THEN 'user' ELSE 'ai' END AS sender_type,"
            "         COALESCE(sender.username::text,ai_sender.name) AS sender_name, "
            "         LEFT(quoted.content, 500) AS content, quoted.message_type "
            "  FROM messages quoted LEFT JOIN users sender ON sender.id=quoted.sender_id "
            "  LEFT JOIN group_ai_characters ai_sender ON ai_sender.id=quoted.group_ai_character_id "
            "  WHERE $7::bigint>0 AND quoted.id=$7 AND quoted.conversation_id=$1 "
            "  AND quoted.deleted_at IS NULL AND quoted.recalled_at IS NULL"
            "), stored AS ("
            "  INSERT INTO messages(conversation_id, sender_id, client_request_id, content, message_type, metadata) "
            "  SELECT $1, $2, $3, $4, $5, CASE WHEN $7::bigint=0 THEN $6::jsonb ELSE "
            "    jsonb_set($6::jsonb, '{quote}', (SELECT jsonb_build_object("
            "      'messageId', id, 'senderId', sender_id, 'senderType', sender_type,"
            "      'senderName', sender_name, "
            "      'content', content, 'messageType', message_type) FROM quote_source), true) END "
            "  WHERE EXISTS ("
            "    SELECT 1 FROM conversation_members self_member JOIN conversations conversation "
            "    ON conversation.id=self_member.conversation_id "
            "    WHERE self_member.conversation_id=$1 AND self_member.user_id=$2 "
            "    AND conversation.deleted_at IS NULL AND (conversation.type='group' OR EXISTS ("
            "      SELECT 1 FROM conversation_members peer_member JOIN friendships friendship "
            "      ON friendship.user_id=LEAST($2::bigint,peer_member.user_id) "
            "      AND friendship.friend_id=GREATEST($2::bigint,peer_member.user_id) "
            "      WHERE peer_member.conversation_id=$1 AND peer_member.user_id<>$2 AND friendship.status='accepted'"
            "    ))) "
            "  AND ($7::bigint=0 OR EXISTS (SELECT 1 FROM quote_source)) "
            "  ON CONFLICT(sender_id, client_request_id) DO UPDATE SET client_request_id=EXCLUDED.client_request_id "
            "  RETURNING id, created_at, metadata::text AS metadata_text, (xmax=0) AS inserted"
            ") SELECT stored.id, " + isoTimestampSql("stored.created_at") + " AS created_at, "
            "stored.metadata_text, stored.inserted, member.user_id "
            "FROM stored JOIN conversation_members member ON member.conversation_id=$1",
            [connection, session, conversationId, requestId, content, messageType](const drogon::orm::Result &result) {
                if (result.empty())
                {
                    sendError(connection, requestId, "你不在这个会话中、对方还不是你的好友，或引用消息无效");
                    return;
                }
                const auto messageId = result[0]["id"].as<int64_t>();
                const auto createdAt = result[0]["created_at"].as<std::string>();
                const auto inserted = result[0]["inserted"].as<bool>();
                if (inserted)
                    Metrics::instance().recordAcceptedMessage();
                Json::Value canonicalMetadata(Json::objectValue);
                if (!result[0]["metadata_text"].isNull())
                    parseJson(result[0]["metadata_text"].as<std::string>(), canonicalMetadata);
                auto ack = packet("message.ack", requestId);
                ack["data"]["messageId"] = Json::Int64(messageId);
                ack["data"]["createdAt"] = createdAt;
                connection->sendJson(ack);

                auto fresh = packet("message.new");
                fresh["data"]["id"] = Json::Int64(messageId);
                fresh["data"]["clientRequestId"] = requestId;
                fresh["data"]["conversationId"] = Json::Int64(conversationId);
                fresh["data"]["senderId"] = Json::Int64(session->userId);
                fresh["data"]["senderType"] = "user";
                fresh["data"]["senderName"] = session->username;
                fresh["data"]["senderAvatar"] = "";
                fresh["data"]["content"] = content;
                fresh["data"]["messageType"] = messageType;
                fresh["data"]["metadata"] = canonicalMetadata;
                fresh["data"]["createdAt"] = createdAt;
                std::vector<int64_t> targets;
                targets.reserve(result.size());
                for (const auto &row : result) targets.push_back(row["user_id"].as<int64_t>());
                RealtimeHub::instance().sendToTargets(targets, fresh);
                if (inserted && messageType == "text")
                    AiService::instance().maybeEnqueueGroupReply(
                        conversationId, messageId, session->userId, content);
            },
            [connection, requestId](const drogon::orm::DrogonDbException &error) {
                LOG_ERROR << "Message insert failed: " << error.base().what();
                sendError(connection, requestId, "消息保存失败");
            },
            conversationId,
            session->userId,
            requestId,
            content,
            messageType,
            metadataText,
            quoteMessageId);
        return;
    }

    if (eventType == "typing.start" || eventType == "typing.stop")
    {
        const auto conversationId = data["conversationId"].asInt64();
        if (conversationId <= 0) return;
        const auto rateLimit = RedisBus::instance().consumeRateLimit(session->userId, "typing", 120, 60);
        if (!rateLimit.allowed)
        {
            sendError(connection, requestId, "输入状态更新过于频繁");
            return;
        }
        drogon::app().getDbClient()->execSqlAsync(
            "SELECT recipient.user_id FROM conversation_members self_member "
            "JOIN conversation_members recipient ON recipient.conversation_id=self_member.conversation_id "
            "JOIN conversations conversation ON conversation.id=self_member.conversation_id "
            "WHERE self_member.conversation_id=$1 AND self_member.user_id=$2 "
            "AND conversation.deleted_at IS NULL",
            [conversationId, eventType, session](const drogon::orm::Result &result) {
                if (result.empty()) return;
                auto typing = packet(eventType);
                typing["data"]["conversationId"] = Json::Int64(conversationId);
                typing["data"]["userId"] = Json::Int64(session->userId);
                typing["data"]["username"] = session->username;
                std::vector<int64_t> targets;
                targets.reserve(result.size());
                for (const auto &row : result) targets.push_back(row["user_id"].as<int64_t>());
                RealtimeHub::instance().sendToTargets(targets, typing);
            },
            [](const drogon::orm::DrogonDbException &error) { LOG_ERROR << error.base().what(); },
            conversationId,
            session->userId);
        return;
    }

    if (eventType == "message.read")
    {
        const auto conversationId = data["conversationId"].asInt64();
        if (conversationId <= 0) return;
        const auto rateLimit = RedisBus::instance().consumeRateLimit(session->userId, "message_read", 120, 60);
        if (!rateLimit.allowed)
        {
            sendError(connection, requestId, "已读状态更新过于频繁");
            return;
        }
        drogon::app().getDbClient()->execSqlAsync(
            "WITH updated AS ("
            "  UPDATE conversation_members SET last_read_message_id=(SELECT MAX(id) FROM messages WHERE conversation_id=$1) "
            "  WHERE conversation_id=$1 AND user_id=$2 "
            "  AND EXISTS(SELECT 1 FROM conversations conversation "
            "    WHERE conversation.id=$1 AND conversation.deleted_at IS NULL) "
            "  RETURNING last_read_message_id"
            ") SELECT updated.last_read_message_id, recipient.user_id FROM updated "
            "JOIN conversation_members recipient ON recipient.conversation_id=$1",
            [conversationId, session](const drogon::orm::Result &result) {
                if (result.empty()) return;
                auto read = packet("message.read");
                read["data"]["conversationId"] = Json::Int64(conversationId);
                read["data"]["userId"] = Json::Int64(session->userId);
                if (!result[0]["last_read_message_id"].isNull())
                    read["data"]["messageId"] = Json::Int64(result[0]["last_read_message_id"].as<int64_t>());
                std::vector<int64_t> targets;
                targets.reserve(result.size());
                for (const auto &row : result) targets.push_back(row["user_id"].as<int64_t>());
                RealtimeHub::instance().sendToTargets(targets, read);
            },
            [](const drogon::orm::DrogonDbException &error) { LOG_ERROR << error.base().what(); },
            conversationId,
            session->userId);
        return;
    }

    sendError(connection, requestId, "不支持的事件类型");
}
}  // namespace xichat
