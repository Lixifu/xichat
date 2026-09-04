#pragma once

#include <atomic>
#include <cstdint>

namespace xichat
{
class Metrics
{
  public:
    static Metrics &instance();
    void recordAcceptedMessage();
    uint64_t acceptedMessages() const;

  private:
    std::atomic<uint64_t> acceptedMessages_{0};
};
}  // namespace xichat
