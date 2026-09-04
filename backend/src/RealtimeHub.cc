#include "RealtimeHub.h"
#include "Common.h"
#include "RedisBus.h"
#include <algorithm>
#include <unordered_set>

namespace xichat
{
RealtimeHub &RealtimeHub::instance()
{
    static RealtimeHub hub;
    return hub;
}

void RealtimeHub::add(int64_t userId, const drogon::WebSocketConnectionPtr &connection)
{
    std::lock_guard lock(mutex_);
    connections_[userId].push_back(connection);
}

bool RealtimeHub::remove(int64_t userId, const drogon::WebSocketConnectionPtr &connection)
{
    std::lock_guard lock(mutex_);
    auto iterator = connections_.find(userId);
    if (iterator == connections_.end()) return true;
    auto &items = iterator->second;
    items.erase(std::remove_if(items.begin(), items.end(), [&](const auto &weak) {
        const auto current = weak.lock();
        return !current || current == connection;
    }), items.end());
    if (items.empty())
    {
        connections_.erase(iterator);
        return true;
    }
    return false;
}

void RealtimeHub::sendToUser(int64_t userId, const Json::Value &event)
{
    std::vector<drogon::WebSocketConnectionPtr> live;
    {
        std::lock_guard lock(mutex_);
        auto iterator = connections_.find(userId);
        if (iterator == connections_.end()) return;
        auto &items = iterator->second;
        for (auto it = items.begin(); it != items.end();)
        {
            if (auto connection = it->lock())
            {
                live.push_back(std::move(connection));
                ++it;
            }
            else
            {
                it = items.erase(it);
            }
        }
        if (items.empty()) connections_.erase(iterator);
    }
    const auto payload = jsonText(event);
    for (const auto &connection : live) connection->send(payload);
}

void RealtimeHub::sendToTargets(const std::vector<int64_t> &targets, const Json::Value &event, bool publish)
{
    std::unordered_set<int64_t> unique(targets.begin(), targets.end());
    for (const auto userId : unique) sendToUser(userId, event);
    if (publish) RedisBus::instance().publishEvent(std::vector<int64_t>(unique.begin(), unique.end()), event, false);
}

void RealtimeHub::broadcast(const Json::Value &event, bool publish)
{
    std::vector<int64_t> users;
    {
        std::lock_guard lock(mutex_);
        users.reserve(connections_.size());
        for (const auto &[userId, _] : connections_) users.push_back(userId);
    }
    for (const auto userId : users) sendToUser(userId, event);
    if (publish) RedisBus::instance().publishEvent({}, event, true);
}

size_t RealtimeHub::connectionCount(int64_t userId)
{
    std::lock_guard lock(mutex_);
    const auto iterator = connections_.find(userId);
    return iterator == connections_.end() ? 0 : iterator->second.size();
}

size_t RealtimeHub::totalConnectionCount()
{
    std::lock_guard lock(mutex_);
    size_t total = 0;
    for (auto mapIterator = connections_.begin(); mapIterator != connections_.end();)
    {
        auto &items = mapIterator->second;
        items.erase(std::remove_if(items.begin(), items.end(), [](const auto &connection) {
            return connection.expired();
        }), items.end());
        if (items.empty())
        {
            mapIterator = connections_.erase(mapIterator);
            continue;
        }
        total += items.size();
        ++mapIterator;
    }
    return total;
}

void RealtimeHub::disconnectUser(int64_t userId, const std::string &reason, bool publish)
{
    std::vector<drogon::WebSocketConnectionPtr> live;
    {
        std::lock_guard lock(mutex_);
        const auto iterator = connections_.find(userId);
        if (iterator != connections_.end())
        {
            for (const auto &weak : iterator->second)
                if (auto connection = weak.lock()) live.push_back(std::move(connection));
            connections_.erase(iterator);
        }
    }
    RedisBus::instance().forceOffline(userId);
    Json::Value event;
    event["type"] = "auth.suspended";
    event["data"]["reason"] = reason;
    const auto payload = jsonText(event);
    for (const auto &connection : live)
    {
        connection->send(payload);
        connection->shutdown(drogon::CloseCode::kViolation, "account suspended");
    }
    if (publish)
    {
        Json::Value presence;
        presence["type"] = "presence.offline";
        presence["data"]["userId"] = Json::Int64(userId);
        broadcast(presence);
        RedisBus::instance().publishEvent({userId}, event, false);
    }
}
}  // namespace xichat
