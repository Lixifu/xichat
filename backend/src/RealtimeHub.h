#pragma once

#include <drogon/WebSocketConnection.h>
#include <json/json.h>
#include <cstdint>
#include <mutex>
#include <string>
#include <unordered_map>
#include <vector>

namespace xichat
{
struct SocketSession
{
    int64_t userId{};
    std::string username;
};

class RealtimeHub
{
  public:
    static RealtimeHub &instance();
    void add(int64_t userId, const drogon::WebSocketConnectionPtr &connection);
    bool remove(int64_t userId, const drogon::WebSocketConnectionPtr &connection);
    void sendToUser(int64_t userId, const Json::Value &event);
    void sendToTargets(const std::vector<int64_t> &targets, const Json::Value &event, bool publish = true);
    void broadcast(const Json::Value &event, bool publish = true);
    size_t connectionCount(int64_t userId);
    size_t totalConnectionCount();
    void disconnectUser(int64_t userId, const std::string &reason, bool publish = true);

  private:
    std::mutex mutex_;
    std::unordered_map<int64_t, std::vector<std::weak_ptr<drogon::WebSocketConnection>>> connections_;
};
}  // namespace xichat
