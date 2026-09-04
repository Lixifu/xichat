#include "ApiRoutes.h"
#include "AiRoutes.h"
#include "AiService.h"
#include "AdminRoutes.h"
#include "ChatWebSocket.h"
#include "Common.h"
#include "RedisBus.h"

#include <drogon/drogon.h>
#include <iostream>

int main()
{
    try
    {
        using namespace xichat;
        const auto jwtSecret = env("JWT_SECRET");
        const auto adminJwtSecret = env("ADMIN_JWT_SECRET");
        const auto aiCredentialsKey = env("AI_CREDENTIALS_KEY");
        if (jwtSecret.size() < 32)
        {
            std::cerr << "JWT_SECRET must contain at least 32 characters\n";
            return 1;
        }
        if (adminJwtSecret.size() < 32 || adminJwtSecret == jwtSecret)
        {
            std::cerr << "ADMIN_JWT_SECRET must contain at least 32 characters and differ from JWT_SECRET\n";
            return 1;
        }
        if (aiCredentialsKey.size() < 32 || aiCredentialsKey == jwtSecret || aiCredentialsKey == adminJwtSecret)
        {
            std::cerr << "AI_CREDENTIALS_KEY must contain at least 32 characters and differ from JWT secrets\n";
            return 1;
        }

        const int httpPortValue = envIntInRange("HTTP_PORT", 8080, 1, 65535);
        const int dbPortValue = envIntInRange("DB_PORT", 5432, 1, 65535);
        const auto httpPort = static_cast<unsigned short>(httpPortValue);
        const auto dbPort = static_cast<unsigned short>(dbPortValue);
        const int httpThreads = envIntInRange("HTTP_THREADS", 3, 1, 64);
        const int dbPoolSize = envIntInRange("DB_POOL_SIZE", 4, 1, 32);
        auto &redisBus = RedisBus::instance();

        auto &application = drogon::app();
        application.setLogLevel(trantor::Logger::kInfo)
                   .addListener("0.0.0.0", httpPort)
                   .setThreadNum(httpThreads)
                   .setClientMaxBodySize(11 * 1024 * 1024)
                   .createDbClient("postgresql",
                                   env("DB_HOST", "postgres"),
                                   dbPort,
                                   env("DB_NAME", "xichat"),
                                   env("DB_USER", "xichat"),
                                   env("DB_PASSWORD"),
                                   dbPoolSize);

        ApiRoutes::registerRoutes();
        AiRoutes::registerRoutes();
        AdminRoutes::registerRoutes();
        redisBus.start();
        application.registerBeginningAdvice([] {
            AiService::instance().start();
        });
        LOG_INFO << "XiChat C++ backend is starting on port " << httpPort;
        application.run();
        AiService::instance().stop();
        redisBus.stop();
        return 0;
    }
    catch (const xichat::EnvironmentConfigError &error)
    {
        std::cerr << "Backend configuration error: " << error.what() << '\n';
        return 1;
    }
}
