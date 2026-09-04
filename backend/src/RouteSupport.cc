#include "RouteSupport.h"

#include "Common.h"
#include "RedisBus.h"

#include <algorithm>
#include <string>
#include <utility>

namespace xichat
{
SharedCallback sharedCallback(ResponseCallback &&callback)
{
    return std::make_shared<ResponseCallback>(std::move(callback));
}

std::string clientIp(const drogon::HttpRequestPtr &request)
{
    const auto realIp = request->getHeader("X-Real-IP");
    if (!realIp.empty()) return realIp.substr(0, 64);
    return request->peerAddr().toIp().substr(0, 64);
}

std::optional<Claims> requireAuth(const drogon::HttpRequestPtr &request,
                                  const SharedCallback &callback)
{
    const auto claims = Auth::fromRequest(request);
    if (!claims)
        (*callback)(errorResponse("登录已失效，请重新登录",
                                  drogon::k401Unauthorized));
    return claims;
}

bool enforceRateLimit(const SharedCallback &callback,
                      int64_t userId,
                      const std::string &action,
                      int limit,
                      int windowSeconds)
{
    const auto result = RedisBus::instance().consumeRateLimit(
        userId, action, limit, windowSeconds);
    if (result.allowed) return true;

    const auto retryAfter = std::max(1, result.retryAfterSeconds);
    Json::Value body;
    body["error"] = "操作过于频繁，请稍后再试";
    body["code"] = "RATE_LIMITED";
    body["retryAfter"] = retryAfter;
    auto response = jsonResponse(body, drogon::k429TooManyRequests);
    response->addHeader("Retry-After", std::to_string(retryAfter));
    (*callback)(response);
    return false;
}

void respondDbFailure(const SharedCallback &callback,
                      const drogon::orm::DrogonDbException &error,
                      std::string_view logContext,
                      std::string_view clientMessage)
{
    LOG_ERROR << std::string(logContext) << ": " << error.base().what();
    (*callback)(errorResponse(std::string(clientMessage),
                              drogon::k500InternalServerError));
}
}  // namespace xichat
