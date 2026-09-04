#pragma once

#include <json/json.h>
#include <hiredis/hiredis.h>
#include <array>
#include <atomic>
#include <cstddef>
#include <cstdint>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <vector>

namespace xichat
{
struct RateLimitResult
{
    bool allowed{true};
    int retryAfterSeconds{};
};

class RedisBus
{
  public:
    static RedisBus &instance();
    void start();
    void stop();
    void publishEvent(const std::vector<int64_t> &targets, const Json::Value &event, bool broadcast);
    void markOnline(int64_t userId);
    void refreshPresence(int64_t userId);
    void markOffline(int64_t userId);
    void forceOffline(int64_t userId);
    bool isOnline(int64_t userId);
    std::vector<int64_t> onlineUsers();
    bool ping();
    RateLimitResult consumeRateLimit(int64_t userId,
                                     const std::string &action,
                                     int limit,
                                     int windowSeconds);
    std::optional<std::string> cachedValue(const std::string &key);
    void cacheValue(const std::string &key, const std::string &value, int ttlSeconds);

    RedisBus(const RedisBus &) = delete;
    RedisBus &operator=(const RedisBus &) = delete;

  private:
    struct RedisSlot
    {
        std::mutex mutex;
        redisContext *context{};
    };

    static constexpr size_t kPresenceReadConnectionCount = 4;
    static constexpr size_t kRateLimitConnectionCount = 4;

    RedisBus();
    ~RedisBus();
    redisContext *connect();
    redisContext *connection(RedisSlot &slot);
    void resetConnection(RedisSlot &slot);
    void presenceCleanupLoop();
    void cleanupExpiredPresence();
    void subscriberLoop();
    void handleEnvelope(const std::string &payload);

    std::string host_;
    int port_{};
    std::string password_;
    std::string nodeId_;
    RedisSlot publisherSlot_;
    RedisSlot cacheSlot_;
    RedisSlot presenceWriterSlot_;
    std::array<RedisSlot, kPresenceReadConnectionCount> presenceReaderSlots_;
    std::atomic<size_t> nextPresenceReader_{0};
    std::array<RedisSlot, kRateLimitConnectionCount> rateLimitSlots_;
    std::atomic<size_t> nextRateLimitSlot_{0};
    std::atomic<uint64_t> rateLimitSequence_{0};
    std::atomic<bool> running_{false};
    std::thread presenceCleanupThread_;
    std::thread subscriberThread_;
};
}  // namespace xichat
