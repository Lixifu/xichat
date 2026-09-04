#pragma once

#include <drogon/WebSocketController.h>

namespace xichat
{
class ChatWebSocket : public drogon::WebSocketController<ChatWebSocket>
{
  public:
    void handleNewMessage(const drogon::WebSocketConnectionPtr &connection,
                          std::string &&message,
                          const drogon::WebSocketMessageType &type) override;
    void handleNewConnection(const drogon::HttpRequestPtr &request,
                             const drogon::WebSocketConnectionPtr &connection) override;
    void handleConnectionClosed(const drogon::WebSocketConnectionPtr &connection) override;

    WS_PATH_LIST_BEGIN
    WS_PATH_ADD("/ws", drogon::Get);
    WS_PATH_LIST_END

  private:
    static void sendError(const drogon::WebSocketConnectionPtr &connection,
                          const std::string &requestId,
                          const std::string &message);
};
}  // namespace xichat
