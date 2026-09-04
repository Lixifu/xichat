#pragma once

#include <drogon/HttpResponse.h>
#include <json/json.h>
#include <cstdint>
#include <memory>
#include <string>

namespace xichat
{
class AiService
{
  public:
    static AiService &instance();

    void start();
    void stop();
    void notifyQueue();
    void requestCancel(int64_t jobId, bool alreadyCancelled);
    void requestGroupCancel(int64_t jobId, bool alreadyCancelled);
    void maybeEnqueueGroupReply(int64_t conversationId,
                                int64_t triggerMessageId,
                                int64_t triggeredBy,
                                const std::string &content);
    void cancelGroupJobsForConversation(int64_t conversationId,
                                        const std::string &reason);
    void cancelGroupJobForTrigger(int64_t triggerMessageId,
                                  const std::string &reason);
    void attachStream(int64_t jobId,
                      const Json::Value &initialEvents,
                      bool terminal,
                      drogon::ResponseStreamPtr stream);

    static std::string encryptApiKey(const std::string &plainText);
    static std::string decryptApiKey(const std::string &encrypted);
    static bool validProviderBaseUrl(const std::string &baseUrl, bool allowHttp = false);

    AiService(const AiService &) = delete;
    AiService &operator=(const AiService &) = delete;

  private:
    AiService();
    ~AiService();

    struct Impl;
    std::unique_ptr<Impl> impl_;
};
}  // namespace xichat
