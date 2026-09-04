#pragma once

#include <string_view>

namespace xichat
{
bool validUsername(std::string_view username);
bool validStoredFileUrl(std::string_view url, bool allowEmpty = true);
}  // namespace xichat
