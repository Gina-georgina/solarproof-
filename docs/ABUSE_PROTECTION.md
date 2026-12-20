# Abuse Protection

SolarProof's public API endpoints are protected against abuse via IP-based rate limiting, strict request validation, and response headers.

---

## Endpoints covered

| Endpoint | Limit | Window |
|---|---|---|
| `POST /api/readings` | 10 requests | 60 seconds per IP |
| `GET /api/verify` | 5 requests | 60 seconds per IP (unverified) |
| `GET /api/verify/{id}` | 5 requests | 60 seconds per IP (unverified) |
| `GET /api/v1/verify` | 5 requests | 60 seconds per IP (unverified) |
| `GET /api/v1/verify/{id}` | 5 requests | 60 seconds per IP (unverified) |

The public verifier endpoints (`/api/verify`, `/api/verify/{id}` and their `/api/v1` equivalents) are limited to **5 requests per 60 seconds per IP** for callers that have not passed a bot-detection challenge. Internal service calls authenticated with an admin token bypass the challenge and are not subject to the unverified limit (see [CAPTCHA / bot detection](#captcha--bot-detection)).

---

## Rate limiting

Rate limiting for the public verifier is enforced in `apps/web/src/middleware.ts`, which applies the policy to every matching request before it reaches the route handler. The underlying counter store lives in `apps/web/src/lib/rate-limit.ts`.

When the limit is exceeded the API returns:

```
HTTP 429 Too Many Requests
Retry-After: <seconds until reset>
X-RateLimit-Limit: <limit>
X-RateLimit-Remaining: 0
```

**Current backend:** in-memory store (per serverless instance).  
**Recommended for production:** replace with an edge-distributed KV store (e.g. [Upstash Redis](https://upstash.com/) or Vercel KV) so limits are enforced consistently across all instances. The in-memory store is intended for local development and single-instance deployments only.

---

## Request validation

All `POST /api/readings` requests are validated with [Zod](https://zod.dev/) before any DB or chain operation:

| Field | Rule |
|---|---|
| `meter_id` | Valid UUID |
| `kwh` | Positive number |
| `timestamp` | Positive integer (Unix seconds) |
| `signature_hex` | 128-character hex string (64-byte Ed25519) |

Invalid payloads receive `HTTP 400` with a structured error body.

---

## Ed25519 signature verification

The server rejects any reading whose Ed25519 signature does not verify against the registered meter public key.  
This prevents fabricated readings from untrusted sources (`HTTP 401`).

---

## CAPTCHA / bot detection

The public verifier (`/verify` page and the `/api/verify` endpoints) is protected by a bot-detection challenge to prevent scraping and certificate enumeration. The provider is selected with the `BOT_DETECTION_PROVIDER` environment variable:

| `BOT_DETECTION_PROVIDER` | Provider | Required secret |
|---|---|---|
| unset / empty | Disabled (rate limiting only) | — |
| `turnstile` | [Cloudflare Turnstile](https://developers.cloudflare.com/turnstile/) | `TURNSTILE_SECRET_KEY` |
| `hcaptcha` | [hCaptcha](https://www.hcaptcha.com/) | `HCAPTCHA_SECRET_KEY` |

When enabled:

- The `/verify` page renders the provider's challenge widget and obtains a token on success.
- The client passes the token to the API; the `/api/verify/[id]` handler validates it server-side against the provider's siteverify endpoint before processing the request.
- Requests with a missing or invalid token are rejected with `HTTP 403`.
- Callers that have not passed the challenge are held to the stricter **5 requests per 60 seconds per IP** limit.

- **Cloudflare Turnstile** — zero-friction, works with edge middleware
- **hCaptcha** — open alternative

### Internal service calls

Trusted internal services may bypass the challenge by sending an admin token in the `Authorization: Bearer <ADMIN_TOKEN>` header. When the token is valid, the `/api/verify/[id]` handler skips token validation and the unverified rate limit. Invalid or missing admin tokens fall back to the normal challenge and rate-limit path.

---

## IP auto-ban (Fail2Ban equivalent)

Beyond per-email lockout, repeated `401` responses from a single IP address (a typical credential-stuffing pattern) trigger an automatic IP-level ban.

| Setting | Value |
|---|---|
| Trigger threshold | 50 `401` responses from one IP |
| Counting window | 10 minutes (sliding) |
| Ban duration | 1 hour |
| Response while banned | `HTTP 403 Forbidden` on all API routes |

### Behaviour

- Every `401` response returned by an API route increments a per-IP counter in Redis.
- When the counter reaches **50 within a 10-minute window**, the IP is added to the ban list and receives `HTTP 403` for **all** API routes for **1 hour**.
- The ban is enforced in `apps/web/src/middleware.ts` before any route handler runs, so banned IPs never reach the application logic.
- Bans expire automatically when their Redis TTL elapses; no cleanup job is required.

### Redis key layout

| Key | Type | TTL | Purpose |
|---|---|---|---|
| `abuse:401:<ip>` | counter | 10 minutes | Number of `401` responses seen from `<ip>` in the current window |
| `abuse:ban:<ip>` | string | 1 hour | Present while `<ip>` is banned; value records the ban timestamp/reason |

The counter key is refreshed on each `401` so the window slides; the ban key is written once the threshold is crossed and is left to expire on its own.

### Admin unban

Administrators can inspect and lift bans through `/api/admin/bans` (requires a valid admin token, see [Internal service calls](#internal-service-calls)):

| Method | Path | Description |
|---|---|---|
| `GET` | `/api/admin/bans` | List currently banned IPs with their remaining TTL |
| `DELETE` | `/api/admin/bans` | Unban a single IP; body: `{ "ip": "<address>" }` |

A successful `DELETE` removes the `abuse:ban:<ip>` key immediately, so the IP regains access without waiting for the TTL to expire.

---

## Legitimate clients

Legitimate meter devices operate well within the rate limits (typically one reading every few minutes per device).  
The Zod schema is designed to accept all valid meter payloads without false rejections.

---

## Escalation

If automated abuse is detected (patterns consistent with replay attacks or scanning), report via [GitHub Security Advisories](../../../security/advisories/new) or rotate the affected meter keypair.
