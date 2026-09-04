cmake_minimum_required(VERSION 3.16)
project(xichat_backend VERSION 1.0.0 LANGUAGES CXX)

set(CMAKE_CXX_STANDARD 20)
set(CMAKE_CXX_STANDARD_REQUIRED ON)
set(CMAKE_CXX_EXTENSIONS OFF)
set(CMAKE_POSITION_INDEPENDENT_CODE ON)

find_package(Drogon CONFIG REQUIRED)
find_package(OpenSSL REQUIRED)
find_package(CURL REQUIRED)
find_library(HIREDIS_LIBRARY NAMES hiredis REQUIRED)
find_library(ARGON2_LIBRARY NAMES argon2 libargon2.so.1 PATHS /lib/x86_64-linux-gnu /usr/lib/x86_64-linux-gnu REQUIRED)

add_executable(xichat_backend
  src/main.cc
  src/AiService.cc
  src/AiRoutes.cc
  src/Auth.cc
  src/ApiRoutes.cc
  src/AdminRoutes.cc
  src/ChatWebSocket.cc
  src/Metrics.cc
  src/RealtimeHub.cc
  src/RedisBus.cc
  src/RouteSupport.cc
  src/Storage.cc
  src/Validation.cc
)

target_include_directories(xichat_backend PRIVATE src)
target_link_libraries(xichat_backend PRIVATE
  Drogon::Drogon
  OpenSSL::Crypto
  CURL::libcurl
  ${HIREDIS_LIBRARY}
  ${ARGON2_LIBRARY}
)

target_compile_options(xichat_backend PRIVATE -Wall -Wextra -Wpedantic)
