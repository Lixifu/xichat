#include "Metrics.h"

namespace xichat
{
Metrics &Metrics::instance()
{
    static Metrics metrics;
    return metrics;
}

void Metrics::recordAcceptedMessage()
{
    acceptedMessages_.fetch_add(1, std::memory_order_relaxed);
}

uint64_t Metrics::acceptedMessages() const
{
    return acceptedMessages_.load(std::memory_order_relaxed);
}
}  // namespace xichat
