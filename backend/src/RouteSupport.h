#pragma once

#include "Auth.h"

#include <drogon/drogon.h>
#include <functional>
#include <memory>
#include <optional>
#include <string>
#include <string_view>

namespace xichat
{
using ResponseCallback = std::function<void(const drogon::HttpResponsePtr &)>;
using SharedCallback = std::shared_ptr<ResponseCallback>;

SharedCallback sharedCallback(ResponseCallback &&callback);

std::string clientIp(const drogon::HttpRequestPtr &request);

std::optional<Claims> requireAuth(const drogon::HttpRequestPtr &request,
                                  const SharedCallback &callback);

bool enforceRateLimit(const SharedCallback &callback,
                      int64_t userId,
                      const std::string &action,
                      int limit,
                      int windowSeconds);

void respondDbFailure(const SharedCallback &callback,
                      const drogon::orm::DrogonDbException &error,
                      std::string_view logContext,
                      std::string_view clientMessage);
}  // namespace xichat
