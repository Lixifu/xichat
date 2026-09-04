#include "Validation.h"

#include "Common.h"

#include <algorithm>
#include <cctype>

namespace xichat
{
bool validUsername(std::string_view username)
{
    const auto characterCount = utf8Length(username);
    return characterCount >= 3 && characterCount <= 32 &&
           std::none_of(username.begin(), username.end(), [](unsigned char character) {
               return std::iscntrl(character) || std::isspace(character);
           });
}

bool validStoredFileUrl(std::string_view url, bool allowEmpty)
{
    if (url.empty()) return allowEmpty;
    return url.size() <= 2048 && url.starts_with("/files/");
}
}  // namespace xichat
