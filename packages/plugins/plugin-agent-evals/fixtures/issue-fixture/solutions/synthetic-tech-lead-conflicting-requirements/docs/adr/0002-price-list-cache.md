# 2. Cache the vendor price list

Status: Proposed

## Context

Operations wants prices that are always current; the vendor API allows 10 requests
per minute and blocks us for an hour above that. Fetching per request violates the
rate limit at peak; caching makes prices stale for up to the cache TTL. Both cannot
hold at once.

## Decision

One shared cache refreshed every 60 s (6 requests/minute, under the limit), so a
price is at most 60 s stale. On a vendor error the last list is served and marked
with its age.

## Consequences

Operations must accept up to 60 s of staleness; this needs their sign-off before
implementation. The vendor's change webhook would remove it, if they offer one.
