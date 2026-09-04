#include "RedisBus.h"
#include "Common.h"
#include "RealtimeHub.h"

#include <algorithm>
#include <chrono>
#include <cstdlib>
#include <memory>
#include <thread>
#include <unordered_set>

namespace xichat
{
namespace
{
using ReplyPtr = std::unique_ptr<redisReply, decltype(&freeReplyObject)>;

constexpr auto kPresenceLifetimeSeconds = 70;
constexpr auto kPresenceKeyLifetimeSeconds = 180;
constexpr auto kPresenceCleanupIntervalSeconds = 30;

constexpr auto kRateLimitScript = R"(
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[1] - ARGV[2])
local count = redis.call('ZCARD', KEYS[1])
if count >= tonumber(ARGV[3]) then
    local oldest = redis.call('ZRANGE', KEYS[1], 0, 0, 'WITHSCORES')
    local retryAfter = 1
    if oldest[2] then
        retryAfter = math.max(1, math.ceil((oldest[2] + ARGV[2] - ARGV[1]) / 1000))
    end
    redis.call('EXPIRE', KEYS[1], ARGV[5])
    return {0, retryAfter}
end
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[4])
redis.call('EXPIRE', KEYS[1], ARGV[5])
return {1, 0}
)";

constexpr auto kMarkOnlineScript = R"(
redis.call('ZADD', KEYS[1], ARGV[1], ARGV[2])
redis.call('ZADD', KEYS[2], ARGV[1], ARGV[2])
redis.call('EXPIRE', KEYS[2], ARGV[3])
return 1
)";

constexpr auto kMarkOfflineScript = R"(
local removed = redis.call('ZREM', KEYS[1], ARGV[1])
redis.call('ZREM', KEYS[2], ARGV[1])
if redis.call('ZCARD', KEYS[2]) == 0 then
    redis.call('DEL', KEYS[2])
end
return removed
)";

constexpr auto kForceOfflineScript = R"(
local members = redis.call('ZRANGE', KEYS[2], 0, -1)
for _, member in ipairs(members) do
    redis.call('ZREM', KEYS[1], member)
end
redis.call('DEL', KEYS[2])
return #members
)";

bool commandOk(redisContext *context, const char *format, const std::string &value)
{
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context, format, value.data(), value.size())), freeReplyObject);
    return reply && reply->type != REDIS_REPLY_ERROR;
}

int64_t epochSeconds()
{
    return std::chrono::duration_cast<std::chrono::seconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
}

std::string presenceUserKey(int64_t userId)
{
    return "xichat:presence:user:" + std::to_string(userId);
}
}  // namespace

RedisBus &RedisBus::instance()
{
    static RedisBus bus;
    return bus;
}

RedisBus::RedisBus()
    : host_(env("REDIS_HOST", "redis")),
      port_(envIntInRange("REDIS_PORT", 6379, 1, 65535)),
      password_(env("REDIS_PASSWORD")),
      nodeId_(env("NODE_ID", "xichat-1"))
{
}

RedisBus::~RedisBus()
{
    stop();
}

redisContext *RedisBus::connect()
{
    timeval timeout{2, 0};
    auto *context = redisConnectWithTimeout(host_.c_str(), port_, timeout);
    if (!context || context->err)
    {
        if (context) redisFree(context);
        return nullptr;
    }
    redisSetTimeout(context, timeout);
    if (!password_.empty() && !commandOk(context, "AUTH %b", password_))
    {
        redisFree(context);
        return nullptr;
    }
    return context;
}

redisContext *RedisBus::connection(RedisSlot &slot)
{
    if (!slot.context || slot.context->err)
    {
        resetConnection(slot);
        slot.context = connect();
    }
    return slot.context;
}

void RedisBus::resetConnection(RedisSlot &slot)
{
    if (slot.context)
    {
        redisFree(slot.context);
        slot.context = nullptr;
    }
}

void RedisBus::start()
{
    if (running_.exchange(true)) return;
    presenceCleanupThread_ = std::thread([this] { presenceCleanupLoop(); });
    subscriberThread_ = std::thread([this] { subscriberLoop(); });
}

void RedisBus::stop()
{
    if (!running_.exchange(false)) return;
    if (subscriberThread_.joinable()) subscriberThread_.join();
    if (presenceCleanupThread_.joinable()) presenceCleanupThread_.join();
    const auto closeSlot = [this](RedisSlot &slot) {
        std::lock_guard lock(slot.mutex);
        resetConnection(slot);
    };
    closeSlot(publisherSlot_);
    closeSlot(cacheSlot_);
    closeSlot(presenceWriterSlot_);
    for (auto &slot : presenceReaderSlots_) closeSlot(slot);
    for (auto &slot : rateLimitSlots_) closeSlot(slot);
}

void RedisBus::publishEvent(const std::vector<int64_t> &targets, const Json::Value &event, bool broadcast)
{
    Json::Value envelope;
    envelope["nodeId"] = nodeId_;
    envelope["broadcast"] = broadcast;
    envelope["event"] = event;
    for (const auto target : targets) envelope["targets"].append(Json::Int64(target));
    const auto payload = jsonText(envelope);

    std::lock_guard lock(publisherSlot_.mutex);
    auto *context = connection(publisherSlot_);
    if (!context) return;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "PUBLISH xichat:events %b",
                                                          payload.data(),
                                                          payload.size())),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(publisherSlot_);
}

void RedisBus::markOnline(int64_t userId)
{
    const auto expiresAt = epochSeconds() + kPresenceLifetimeSeconds;
    const auto member = std::to_string(userId) + ":" + nodeId_;
    const auto userKey = presenceUserKey(userId);
    std::lock_guard lock(presenceWriterSlot_.mutex);
    auto *context = connection(presenceWriterSlot_);
    if (!context) return;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "EVAL %s 2 xichat:presence %b %lld %b %d",
                                                          kMarkOnlineScript,
                                                          userKey.data(),
                                                          userKey.size(),
                                                          static_cast<long long>(expiresAt),
                                                          member.data(),
                                                          member.size(),
                                                          kPresenceKeyLifetimeSeconds)),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(presenceWriterSlot_);
}

void RedisBus::refreshPresence(int64_t userId)
{
    markOnline(userId);
}

void RedisBus::markOffline(int64_t userId)
{
    const auto member = std::to_string(userId) + ":" + nodeId_;
    const auto userKey = presenceUserKey(userId);
    std::lock_guard lock(presenceWriterSlot_.mutex);
    auto *context = connection(presenceWriterSlot_);
    if (!context) return;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "EVAL %s 2 xichat:presence %b %b",
                                                          kMarkOfflineScript,
                                                          userKey.data(),
                                                          userKey.size(),
                                                          member.data(),
                                                          member.size())),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(presenceWriterSlot_);
}

void RedisBus::forceOffline(int64_t userId)
{
    const auto userKey = presenceUserKey(userId);
    std::lock_guard lock(presenceWriterSlot_.mutex);
    auto *context = connection(presenceWriterSlot_);
    if (!context) return;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "EVAL %s 2 xichat:presence %b",
                                                          kForceOfflineScript,
                                                          userKey.data(),
                                                          userKey.size())),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(presenceWriterSlot_);
}

bool RedisBus::isOnline(int64_t userId)
{
    const auto userKey = presenceUserKey(userId);
    const auto now = epochSeconds();
    auto &slot = presenceReaderSlots_[
        nextPresenceReader_.fetch_add(1, std::memory_order_relaxed) % presenceReaderSlots_.size()];
    std::lock_guard lock(slot.mutex);
    auto *context = connection(slot);
    if (!context) return false;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "ZCOUNT %b %lld +inf",
                                                          userKey.data(),
                                                          userKey.size(),
                                                          static_cast<long long>(now))),
                   freeReplyObject);
    if (!reply || reply->type != REDIS_REPLY_INTEGER)
    {
        if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(slot);
        return false;
    }
    return reply->integer > 0;
}

std::vector<int64_t> RedisBus::onlineUsers()
{
    std::vector<int64_t> users;
    std::unordered_set<int64_t> unique;
    const auto now = epochSeconds();
    auto &slot = presenceReaderSlots_[
        nextPresenceReader_.fetch_add(1, std::memory_order_relaxed) % presenceReaderSlots_.size()];
    std::lock_guard lock(slot.mutex);
    auto *context = connection(slot);
    if (!context) return users;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "ZRANGEBYSCORE xichat:presence %lld +inf",
                                                          static_cast<long long>(now))),
                   freeReplyObject);
    if (!reply || reply->type != REDIS_REPLY_ARRAY)
    {
        if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(slot);
        return users;
    }
    for (size_t index = 0; index < reply->elements; ++index)
    {
        const auto *item = reply->element[index];
        if (!item || !item->str) continue;
        const std::string member(item->str, item->len);
        const auto separator = member.find(':');
        if (separator == std::string::npos) continue;
        try { unique.insert(std::stoll(member.substr(0, separator))); } catch (...) { }
    }
    users.assign(unique.begin(), unique.end());
    std::sort(users.begin(), users.end());
    return users;
}

bool RedisBus::ping()
{
    std::lock_guard lock(cacheSlot_.mutex);
    auto *context = connection(cacheSlot_);
    if (!context) return false;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context, "PING")),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR)
    {
        resetConnection(cacheSlot_);
        return false;
    }
    return (reply->type == REDIS_REPLY_STATUS || reply->type == REDIS_REPLY_STRING) &&
           reply->str && std::string(reply->str, reply->len) == "PONG";
}

RateLimitResult RedisBus::consumeRateLimit(int64_t userId,
                                           const std::string &action,
                                           int limit,
                                           int windowSeconds)
{
    if (userId <= 0 || action.empty() || limit <= 0 || windowSeconds <= 0) return {};
    const auto now = std::chrono::duration_cast<std::chrono::milliseconds>(
        std::chrono::system_clock::now().time_since_epoch()).count();
    const auto sequence = rateLimitSequence_.fetch_add(1, std::memory_order_relaxed);
    const auto key = "xichat:ratelimit:" + action + ":" + std::to_string(userId);
    const auto member = std::to_string(now) + ":" + nodeId_ + ":" + std::to_string(sequence);
    auto &slot = rateLimitSlots_[
        nextRateLimitSlot_.fetch_add(1, std::memory_order_relaxed) % rateLimitSlots_.size()];
    std::lock_guard lock(slot.mutex);
    auto *context = connection(slot);
    if (!context) return {};
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "EVAL %s 1 %b %lld %lld %d %b %d",
                                                          kRateLimitScript,
                                                          key.data(),
                                                          key.size(),
                                                          static_cast<long long>(now),
                                                          static_cast<long long>(windowSeconds) * 1000,
                                                          limit,
                                                          member.data(),
                                                          member.size(),
                                                          windowSeconds + 5)),
                   freeReplyObject);
    if (!reply || reply->type != REDIS_REPLY_ARRAY || reply->elements < 2 ||
        !reply->element[0] || !reply->element[1] ||
        reply->element[0]->type != REDIS_REPLY_INTEGER || reply->element[1]->type != REDIS_REPLY_INTEGER)
    {
        if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(slot);
        return {};
    }
    RateLimitResult result;
    result.allowed = reply->element[0]->integer != 0;
    result.retryAfterSeconds = static_cast<int>(reply->element[1]->integer);
    return result;
}

std::optional<std::string> RedisBus::cachedValue(const std::string &key)
{
    if (key.empty()) return std::nullopt;
    std::lock_guard lock(cacheSlot_.mutex);
    auto *context = connection(cacheSlot_);
    if (!context) return std::nullopt;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "GET %b",
                                                          key.data(),
                                                          key.size())),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR)
    {
        resetConnection(cacheSlot_);
        return std::nullopt;
    }
    if (reply->type != REDIS_REPLY_STRING || !reply->str) return std::nullopt;
    return std::string(reply->str, reply->len);
}

void RedisBus::cacheValue(const std::string &key, const std::string &value, int ttlSeconds)
{
    if (key.empty() || ttlSeconds <= 0) return;
    std::lock_guard lock(cacheSlot_.mutex);
    auto *context = connection(cacheSlot_);
    if (!context) return;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "SET %b %b EX %d",
                                                          key.data(),
                                                          key.size(),
                                                          value.data(),
                                                          value.size(),
                                                          ttlSeconds)),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(cacheSlot_);
}

void RedisBus::presenceCleanupLoop()
{
    while (running_)
    {
        cleanupExpiredPresence();
        for (int elapsed = 0; elapsed < kPresenceCleanupIntervalSeconds && running_; ++elapsed)
        {
            std::this_thread::sleep_for(std::chrono::seconds(1));
        }
    }
}

void RedisBus::cleanupExpiredPresence()
{
    const auto now = epochSeconds();
    std::lock_guard lock(presenceWriterSlot_.mutex);
    auto *context = connection(presenceWriterSlot_);
    if (!context) return;
    ReplyPtr reply(static_cast<redisReply *>(redisCommand(context,
                                                          "ZREMRANGEBYSCORE xichat:presence -inf %lld",
                                                          static_cast<long long>(now))),
                   freeReplyObject);
    if (!reply || reply->type == REDIS_REPLY_ERROR) resetConnection(presenceWriterSlot_);
}

void RedisBus::subscriberLoop()
{
    while (running_)
    {
        auto *context = connect();
        if (!context)
        {
            std::this_thread::sleep_for(std::chrono::seconds(1));
            continue;
        }
        auto *subscribeReply = static_cast<redisReply *>(redisCommand(context, "SUBSCRIBE xichat:events"));
        if (subscribeReply) freeReplyObject(subscribeReply);

        while (running_ && !context->err)
        {
            void *rawReply = nullptr;
            if (redisGetReply(context, &rawReply) != REDIS_OK || !rawReply) break;
            ReplyPtr reply(static_cast<redisReply *>(rawReply), freeReplyObject);
            if (reply->type == REDIS_REPLY_ARRAY && reply->elements == 3 &&
                reply->element[0] && reply->element[0]->str &&
                std::string(reply->element[0]->str, reply->element[0]->len) == "message" &&
                reply->element[2] && reply->element[2]->str)
            {
                handleEnvelope(std::string(reply->element[2]->str, reply->element[2]->len));
            }
        }
        redisFree(context);
        if (running_) std::this_thread::sleep_for(std::chrono::milliseconds(750));
    }
}

void RedisBus::handleEnvelope(const std::string &payload)
{
    Json::Value envelope;
    if (!parseJson(payload, envelope) || envelope["nodeId"].asString() == nodeId_) return;
    const auto event = envelope["event"];
    if (!event.isObject()) return;
    if (envelope["broadcast"].asBool())
    {
        RealtimeHub::instance().broadcast(event, false);
        return;
    }
    std::vector<int64_t> targets;
    for (const auto &value : envelope["targets"]) targets.push_back(value.asInt64());
    if (event["type"].asString() == "auth.suspended")
    {
        const auto reason = event["data"]["reason"].asString();
        for (const auto userId : targets)
            RealtimeHub::instance().disconnectUser(userId, reason, false);
        return;
    }
    RealtimeHub::instance().sendToTargets(targets, event, false);
}
}  // namespace xichat
