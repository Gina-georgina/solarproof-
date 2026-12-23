# Reliability

This document describes how the application behaves when its dependencies fail, with a focus on the Redis cache. It also explains how to verify that behaviour with the chaos test.

## Redis cache failure fallback

The application uses Redis (`redis-cache` in `docker-compose.yml`) for two things:

1. **Response/data caching** — read-through cache in front of the database.
2. **Rate limiting** — counters used to throttle requests.

When Redis becomes unreachable (container stopped, network partition, connection refused, or timeouts), the application degrades gracefully instead of failing requests.

### Cache reads and writes

- **Cache reads** that fail (connection error, timeout, or malformed response) are treated as a cache miss. The request handler continues and loads the data from the database.
- **Cache writes** that fail are logged at `WARN` level and ignored. The response is still returned to the client; the data simply is not cached for that request.
- Errors are logged with the cache key and the underlying Redis error so operators can see the failure, but they are never surfaced to the client as a 5xx.
- Once Redis is reachable again, caching resumes automatically on the next request. No restart is required.

In short: **Redis is an optimisation, not a source of truth.** The database remains the authoritative store, and API endpoints that use the cache continue to return correct results when Redis is down.

### Rate limiting

Rate limiting **fails open** when Redis is unavailable:

- If the rate-limit counter cannot be read or incremented because Redis is unreachable, the request is **allowed** rather than blocked.
- The failure is logged at `WARN` level (including the route and client identifier) so that the fail-open condition is visible in logs and metrics.
- This is a deliberate trade-off: a Redis outage should not take down the API for all clients. Operators should alert on Redis availability and on the fail-open log/metric so that the reduced protection is noticed.

> Note: fail-open means that during a Redis outage, rate limits are not enforced. If you need strict enforcement during outages, configure an alert on the fail-open signal and/or a local in-process fallback limiter.

### Health endpoints

Health endpoints report the state of Redis without failing the whole service:

- **Liveness** (`/health/live` or equivalent) does **not** depend on Redis and continues to report healthy as long as the process is running.
- **Readiness / detailed health** (`/health`, `/health/ready` or equivalent) includes a `redis` component. When Redis is unreachable, the component is reported as `degraded` (with the connection error), while the overall status reflects that the service can still serve requests from the database.
- A `degraded` Redis status is intended to be visible to monitoring and load balancers without causing the instance to be removed from rotation, since the API still works via the database fallback.

## Chaos test: Redis failure

A chaos test verifies the fallback behaviour end to end by stopping the `redis-cache` container mid-test and asserting that the API keeps working.

### Prerequisites

- Docker and Docker Compose v2
- The application stack defined in `docker-compose.yml`
- The chaos profile (see below) enabled

### Compose chaos profile

`docker-compose.yml` defines a `chaos` profile that provides the tooling/configuration needed to stop `redis-cache` during the test without affecting the rest of the stack. Run the stack with the chaos profile enabled:

```bash
docker compose --profile chaos up -d
```

### Running the test

Run the chaos test script (or test target) from the repository root:

```bash
# Example: run the Redis chaos test
./scripts/chaos/redis-failure.sh
```

or, if the test is exposed through the project's test runner:

```bash
npm run test:chaos:redis
```

The test performs the following steps:

1. Waits for the API and `redis-cache` to be healthy.
2. Warms the cache by calling the cached API endpoints and confirming they succeed.
3. Stops the Redis container:
   ```bash
   docker compose stop redis-cache
   ```
4. Calls the API endpoints that use the Redis cache and asserts that:
   - each endpoint still returns a successful response (2xx) served from the database,
   - responses contain the expected data (not empty/error payloads),
   - no 5xx responses are returned.
5. Sends a burst of requests to a rate-limited endpoint and asserts that requests are **allowed** (fail-open), not blocked with `429`.
6. Checks the health endpoint and asserts that Redis is reported as `degraded` while the service remains usable.
7. Restarts Redis:
   ```bash
   docker compose start redis-cache
   ```
8. Confirms that caching resumes (subsequent requests hit the cache again) and that rate limiting is enforced again.

### Expected results

| Check | Expected behaviour with `redis-cache` stopped |
| --- | --- |
| Cached API endpoints | Return 2xx with correct data from the database |
| Cache writes | Logged as warnings, request still succeeds |
| Rate-limited endpoint | Requests allowed (fail-open), warning logged |
| Health endpoint | Redis reported as `degraded`; service still serving |
| After Redis restart | Caching and rate limiting resume automatically |

### Cleanup

If the test is interrupted, bring the stack back to a clean state:

```bash
docker compose start redis-cache
docker compose --profile chaos down
```

## Operational guidance

- **Alerting:** alert on Redis connectivity and on the rate-limit fail-open signal. A Redis outage will not break the API, but it will remove rate limiting and increase database load.
- **Capacity:** while Redis is down, all cached reads hit the database. Ensure the database can absorb the extra load, or shed non-critical traffic if needed.
- **Recovery:** no manual action is required after Redis returns; the application reconnects and resumes caching and rate limiting automatically.
- **Logs:** search for cache/rate-limit warnings (e.g. `redis` + `fallback` / `fail-open`) to confirm the fallback path is active during an incident.