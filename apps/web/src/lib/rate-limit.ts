/**
 * In-memory IP-based rate limiter for public API endpoints.
 *
 * Abuse protection rules (documented):
 *   POST /api/readings — 10 requests / 60 s per IP
 *   GET  /api/verify   — 30 requests / 60 s per IP
 *   POST /api/auth/refresh — 10 requests / 15 min per IP
 *   POST /api/auth/refresh — 20 requests / 60 min per refresh token
 *
 * In production, replace the in-memory store with an edge KV store
 * (e.g. Upstash Redis / Vercel KV) so limits are enforced across all
 * serverless instances.
 *
 * Failure mode (fail open): when the Redis-backed limiter is unreachable
 * (connection refused, timeout, missing config), rate limiting degrades to
 * allow-all rather than block-all so a cache outage cannot take down the
 * public API. A warning is logged once per failure window. The in-memory
 * limiter below remains the local/dev implementation and is unaffected.
 */

import { getRedisClient } from './redis'

interface Bucket {
  count: number
  resetAt: number
}

const store = new Map<string, Bucket>()

/**
 * Clear all rate-limit buckets. Intended for tests so state does not leak
 * between cases; safe to call at runtime (e.g. on hot reload).
 */
export function resetRateLimitStore(): void {
  store.clear()
}

export interface RateLimitResult {
  allowed: boolean
  remaining: number
  resetAt: number
}

/** Result returned when the limiter backend is unavailable (fail open). */
export const FAIL_OPEN_RATE_LIMIT_RESULT: RateLimitResult = {
  allowed: true,
  remaining: Number.POSITIVE_INFINITY,
  resetAt: 0,
}

let lastFailOpenWarningAt = 0
const FAIL_OPEN_WARNING_INTERVAL_MS = 60_000

/**
 * Log a warning that the rate-limit backend is unavailable and that requests
 * are being allowed through (fail open). Throttled to avoid log spam during
 * an outage.
 */
export function logRateLimitFailOpen(reason: unknown): void {
  const now = Date.now()
  if (now - lastFailOpenWarningAt < FAIL_OPEN_WARNING_INTERVAL_MS) return
  lastFailOpenWarningAt = now
  console.warn(
    '[rate-limit] Redis backend unavailable — failing open (allow-all). ' +
      'Rate limits are NOT being enforced until the backend recovers.',
    reason instanceof Error ? reason.message : reason,
  )
}

/**
 * Reset the fail-open warning throttle. Intended for tests.
 */
export function resetRateLimitFailOpenState(): void {
  lastFailOpenWarningAt = 0
}

/**
 * Optional Redis-backed limiter hook. When configured (e.g. via
 * `RATE_LIMIT_REDIS_URL`), it is consulted before the in-memory store.
 * Any error thrown by the hook is treated as backend unavailability and
 * results in fail-open (allow-all) behaviour.
 */
export type RedisRateLimitChecker = (
  key: string,
  limit: number,
  windowMs: number,
) => Promise<RateLimitResult>

let redisChecker: RedisRateLimitChecker | null = null

/**
 * Register (or clear, with `null`) the Redis-backed rate-limit checker.
 * Intended for wiring the production KV/Redis store and for tests.
 */
export function setRedisRateLimitChecker(checker: RedisRateLimitChecker | null): void {
  redisChecker = checker
}

/**
 * Async rate-limit check that prefers the Redis-backed limiter when one is
 * registered and falls back to the in-memory store otherwise.
 *
 * If the Redis checker throws (e.g. Redis container stopped / unreachable),
 * this fails open: the request is allowed and a throttled warning is logged.
 */
export async function checkRateLimitAsync(
  key: string,
  limit: number,
  windowMs: number,
): Promise<RateLimitResult> {
  if (redisChecker) {
    try {
      return await redisChecker(key, limit, windowMs)
    } catch (err) {
      logRateLimitFailOpen(err)
      return { ...FAIL_OPEN_RATE_LIMIT_RESULT }
    }
  }
  return checkRateLimit(key, limit, windowMs)
}

/** Verify endpoint policy for authenticated / verified callers: 30 requests / 60 s per IP. */
export const VERIFY_RATE_LIMIT = {
  limit: 30,
  windowMs: 60_000,
} as const

/** Verify endpoint policy for unverified callers: 5 requests / 60 s per IP. */
export const VERIFY_UNVERIFIED_RATE_LIMIT = {
  limit: 5,
  windowMs: 60_000,
} as const

/**
 * Rate-limit helper for the public verifier (authenticated tier).
 * Uses the key `<ip>:verify:<ip>` so it never collides with other routes.
 */
export function checkVerifyRateLimit(ip: string): RateLimitResult {
  return checkRateLimit(`ip:verify:${ip}`, VERIFY_RATE_LIMIT.limit, VERIFY_RATE_LIMIT.windowMs)
}

/**
 * Async variant of {@link checkVerifyRateLimit} that uses the Redis-backed
 * limiter when available and fails open on backend failure.
 */
export async function checkVerifyRateLimitAsync(ip: string): Promise<RateLimitResult> {
  return checkRateLimitAsync(
    `ip:verify:${ip}`,
    VERIFY_RATE_LIMIT.limit,
    VERIFY_RATE_LIMIT.windowMs,
  )
}

/**
 * Rate-limit helper for unverified callers of the public verifier.
 * Uses a distinct key (`ip:verify:unverified:<ip>`) so the stricter
 * unverified tier never collides with the authenticated tier.
 */
export function checkUnverifiedVerifyRateLimit(ip: string): RateLimitResult {
  return checkRateLimit(
    `ip:verify:unverified:${ip}`,
    VERIFY_UNVERIFIED_RATE_LIMIT.limit,
    VERIFY_UNVERIFIED_RATE_LIMIT.windowMs,
  )
}

/** Refresh endpoint policy per IP: 10 refresh attempts / 15 min per IP. */
export const REFRESH_IP_RATE_LIMIT = {
  limit: 10,
  windowMs: 15 * 60_000,
} as const

/** Refresh endpoint policy per refresh token: 20 refresh attempts / 60 min per token. */
export const REFRESH_TOKEN_RATE_LIMIT = {
  limit: 20,
  windowMs: 60 * 60_000,
} as const

/**
 * Rate-limit helper for the auth refresh endpoint, keyed by client IP.
 * Uses the key `ip:refresh:<ip>` so it never collides with other routes.
 */
export function checkRefreshIpRateLimit(ip: string): RateLimitResult {
  return checkRateLimit(`ip:refresh:${ip}`, REFRESH_IP_RATE_LIMIT.limit, REFRESH_IP_RATE_LIMIT.windowMs)
}

/**
 * Rate-limit helper for the auth refresh endpoint, keyed by a hash of the
 * presented refresh token (never the raw token). Uses the key
 * `token:refresh:<hash>` so it never collides with the IP-scoped bucket.
 */
export function checkRefreshTokenRateLimit(tokenHash: string): RateLimitResult {
  return checkRateLimit(
    `token:refresh:${tokenHash}`,
    REFRESH_TOKEN_RATE_LIMIT.limit,
    REFRESH_TOKEN_RATE_LIMIT.windowMs,
  )
}

/**
 * Async variant of {@link checkUnverifiedVerifyRateLimit} that uses the
 * Redis-backed limiter when available and fails open on backend failure.
 */
export async function checkUnverifiedVerifyRateLimitAsync(ip: string): Promise<RateLimitResult> {
  return checkRateLimitAsync(
    `ip:verify:unverified:${ip}`,
    VERIFY_UNVERIFIED_RATE_LIMIT.limit,
    VERIFY_UNVERIFIED_RATE_LIMIT.windowMs,
  )
}

/**
 * Login endpoint policy: 10 attempts / 15 minutes per IP.
 */
export const LOGIN_RATE_LIMIT = {
  limit: 10,
  windowMs: 15 * 60_000,
} as const

const LOGIN_KEY_PREFIX = 'ip:login:'

function loginKey(ip: string): string {
  return `${LOGIN_KEY_PREFIX}${ip}`
}

/**
 * Lazily resolve the Redis connection so tests can mock the module before
 * the client is created. Returns null when Redis is unavailable.
 */
async function getLoginRedis(): Promise<{
  incr: (key: string) => Promise<number>
  expire: (key: string, seconds: number) => Promise<number>
  ttl: (key: string) => Promise<number>
  del: (key: string) => Promise<number>
} | null> {
  try {
    const mod = await import('./redis')
    const conn = mod.getRedisConnection?.()
    if (!conn) return null
    return conn as unknown as {
      incr: (key: string) => Promise<number>
      expire: (key: string, seconds: number) => Promise<number>
      ttl: (key: string) => Promise<number>
      del: (key: string) => Promise<number>
    }
  } catch {
    return null
  }
}

export interface LoginRateLimitResult extends RateLimitResult {
  /** Seconds until the client may retry (0 when allowed). */
  retryAfter: number
}

/**
 * Atomically increments the per-IP login attempt counter and ensures the
 * 15-minute TTL is set. Returns whether the attempt is allowed along with
 * the remaining attempts and a Retry-After value derived from the key TTL.
 */
export async function checkLoginRateLimit(ip: string): Promise<LoginRateLimitResult> {
  const key = loginKey(ip)
  const windowSeconds = Math.ceil(LOGIN_RATE_LIMIT.windowMs / 1000)
  const redis = await getLoginRedis()

  if (!redis) {
    // Fall back to the in-memory limiter when Redis is unavailable.
    const result = checkRateLimit(key, LOGIN_RATE_LIMIT.limit, LOGIN_RATE_LIMIT.windowMs)
    const retryAfter = result.allowed
      ? 0
      : Math.max(1, Math.ceil((result.resetAt - Date.now()) / 1000))
    return { ...result, retryAfter }
  }

  const count = await redis.incr(key)
  if (count === 1) {
    await redis.expire(key, windowSeconds)
  }

  const ttl = await redis.ttl(key)
  const effectiveTtl = ttl > 0 ? ttl : windowSeconds
  const allowed = count <= LOGIN_RATE_LIMIT.limit
  const remaining = Math.max(0, LOGIN_RATE_LIMIT.limit - count)
  const resetAt = Date.now() + effectiveTtl * 1000

  return {
    allowed,
    remaining,
    resetAt,
    retryAfter: allowed ? 0 : Math.max(1, effectiveTtl),
  }
}

/**
 * Records a failed login attempt for the given IP, incrementing the counter
 * and (re)applying the 15-minute TTL on first write.
 */
export async function recordLoginFailure(ip: string): Promise<void> {
  const key = loginKey(ip)
  const windowSeconds = Math.ceil(LOGIN_RATE_LIMIT.windowMs / 1000)
  const redis = await getLoginRedis()

  if (!redis) {
    checkRateLimit(key, LOGIN_RATE_LIMIT.limit, LOGIN_RATE_LIMIT.windowMs)
    return
  }

  const count = await redis.incr(key)
  if (count === 1) {
    await redis.expire(key, windowSeconds)
  }
}

/**
 * Clears the login attempt counter for the given IP after a successful login.
 */
export async function resetLoginRateLimit(ip: string): Promise<void> {
  const key = loginKey(ip)
  const redis = await getLoginRedis()

  if (!redis) {
    store.delete(key)
    return
  }

  await redis.del(key)
}

/**
 * Returns true when the request carries a valid internal admin token,
 * allowing verification (bot challenge + rate limit) to be bypassed for
 * trusted service-to-service calls.
 */
export function hasAdminToken(req: Request): boolean {
  const expected = process.env.ADMIN_TOKEN
  if (!expected) return false

  const headers = req instanceof Request ? req.headers : (req as { headers: Headers }).headers
  const auth = headers.get('authorization')
  const bearer = auth?.toLowerCase().startsWith('bearer ') ? auth.slice(7).trim() : undefined
  const provided = bearer ?? headers.get('x-admin-token') ?? undefined

  if (!provided || provided.length !== expected.length) return false

  // Constant-time comparison to avoid leaking the token via timing.
  let mismatch = 0
  for (let i = 0; i < expected.length; i += 1) {
    mismatch |= provided.charCodeAt(i) ^ expected.charCodeAt(i)
  }
  return mismatch === 0
}

/**
 * Applies the appropriate verify rate-limit tier for a request.
 * Admin-token callers bypass rate limiting entirely; unverified callers
 * get the stricter 5 req/min tier, verified callers the 30 req/min tier.
 */
export function checkVerifyRateLimitForRequest(
  req: Request,
  options: { verified: boolean },
): RateLimitResult {
  if (hasAdminToken(req)) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, resetAt: 0 }
  }

  const ip = getClientIp(req)
  return options.verified ? checkVerifyRateLimit(ip) : checkUnverifiedVerifyRateLimit(ip)
}

/**
 * Async variant of {@link checkVerifyRateLimitForRequest} that uses the
 * Redis-backed limiter when available and fails open on backend failure.
 */
export async function checkVerifyRateLimitForRequestAsync(
  req: Request,
  options: { verified: boolean },
): Promise<RateLimitResult> {
  if (hasAdminToken(req)) {
    return { allowed: true, remaining: Number.POSITIVE_INFINITY, resetAt: 0 }
  }

  const ip = getClientIp(req)
  return options.verified
    ? checkVerifyRateLimitAsync(ip)
    : checkUnverifiedVerifyRateLimitAsync(ip)
}

/**
 * Check whether the given key (typically `<ip>:<route>`) is within
 * the allowed request window.
 *
 * @param key     Identifier for this client + route combination
 * @param limit   Maximum requests allowed per window
 * @param windowMs Duration of the rate-limit window in milliseconds
 */
export function checkRateLimit(key: string, limit: number, windowMs: number): RateLimitResult {
  const now = Date.now()
  let bucket = store.get(key)

  if (!bucket || now >= bucket.resetAt) {
    bucket = { count: 0, resetAt: now + windowMs }
    store.set(key, bucket)
  }

  bucket.count += 1
  const remaining = Math.max(0, limit - bucket.count)
  const allowed = bucket.count <= limit
  return { allowed, remaining, resetAt: bucket.resetAt }
}

/**
 * Extract the real client IP from a Next.js request, respecting common
 * reverse-proxy headers (Vercel / Cloudflare / standard X-Forwarded-For).
 */
export function getClientIp(req: Request): string {
  const headers = req instanceof Request ? req.headers : (req as { headers: Headers }).headers
  return (
    headers.get('x-real-ip') ??
    headers.get('x-forwarded-for')?.split(',')[0].trim() ??
    'unknown'
  )
}

type BotProvider = 'turnstile' | 'hcaptcha'

const SITEVERIFY_ENDPOINTS: Record<BotProvider, string> = {
  turnstile: 'https://challenges.cloudflare.com/turnstile/v0/siteverify',
  hcaptcha: 'https://hcaptcha.com/siteverify',
}

const TOKEN_HEADERS: Record<BotProvider, string> = {
  turnstile: 'cf-turnstile-response',
  hcaptcha: 'h-captcha-response',
}

function getBotProvider(): BotProvider | null {
  const provider = process.env.BOT_DETECTION_PROVIDER
  return provider === 'turnstile' || provider === 'hcaptcha' ? provider : null
}

function getBotSecret(provider: BotProvider): string | undefined {
  return provider === 'turnstile'
    ? process.env.TURNSTILE_SECRET_KEY
    : process.env.HCAPTCHA_SECRET_KEY
}

/**
 * Optional bot-detection hook for the public verifier.
 *
 * Disabled (returns true) unless `BOT_DETECTION_PROVIDER` is set to
 * 'turnstile' or 'hcaptcha'. When enabled, the client token is read from
 * the provider header (`cf-turnstile-response` / `h-captcha-response`) or,
 * failing that, from the JSON body, and verified against the provider's
 * siteverify endpoint using the matching secret env var.
 */
export async function verifyBotToken(req: Request): Promise<boolean> {
  const provider = getBotProvider()
  if (!provider) return true

  const secret = getBotSecret(provider)
  if (!secret) return false

  const headers = req instanceof Request ? req.headers : (req as { headers: Headers }).headers
  let token = headers.get(TOKEN_HEADERS[provider]) ?? undefined

  if (!token && req.method !== 'GET' && req.method !== 'HEAD') {
    try {
      const body = (await req.clone().json()) as Record<string, unknown>
      const fromBody = body?.[TOKEN_HEADERS[provider]]
      if (typeof fromBody === 'string') token = fromBody
    } catch {
      // No JSON body — fall through to failure below.
    }
  }

  if (!token) return false

  try {
    const res = await fetch(SITEVERIFY_ENDPOINTS[provider], {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ secret, response: token }).toString(),
    })
    if (!res.ok) return false
    const data = (await res.json()) as { success?: boolean }
    return data.success === true
  } catch {
    return false
  }
}

/* -------------------------------------------------------------------------- */
/* IP-level ban tracking (Fail2Ban equivalent)                                */
/* -------------------------------------------------------------------------- */

/** Number of 401 responses within the window that triggers an IP ban. */
export const IP_BAN_THRESHOLD = 50

/** Sliding window (seconds) in which 401 responses are counted. */
export const IP_BAN_WINDOW_SECONDS = 600

/** Duration (seconds) an IP remains banned once the threshold is reached. */
export const IP_BAN_DURATION_SECONDS = 3600

const IP_401_KEY_PREFIX = 'ip:401:'
const IP_BAN_KEY_PREFIX = 'ip:ban:'

function unauthorizedKey(ip: string): string {
  return `${IP_401_KEY_PREFIX}${ip}`
}

function banKey(ip: string): string {
  return `${IP_BAN_KEY_PREFIX}${ip}`
}

/**
 * Record a 401 (unauthorized) response for the given IP.
 *
 * Increments the `ip:401:<ip>` counter (setting a 10-minute TTL on the first
 * increment) and, once the count reaches {@link IP_BAN_THRESHOLD}, sets the
 * `ip:ban:<ip>` key with a 1-hour TTL.
 *
 * Fails open: any Redis error is swallowed so auth handling is never blocked
 * by a Redis outage (mirrors account-lockout.ts).
 *
 * @returns true when the IP is banned as a result of this attempt.
 */
export async function recordUnauthorizedAttempt(ip: string): Promise<boolean> {
  if (!ip || ip === 'unknown') return false

  try {
    const redis = getRedisClient()
    const key = unauthorizedKey(ip)
    const count = await redis.incr(key)

    if (count === 1) {
      await redis.expire(key, IP_BAN_WINDOW_SECONDS)
    }

    if (count >= IP_BAN_THRESHOLD) {
      await redis.set(banKey(ip), String(Date.now()), { ex: IP_BAN_DURATION_SECONDS })
      return true
    }

    return false
  } catch {
    // Fail open on Redis errors.
    return false
  }
}

/**
 * Returns true when the given IP is currently banned.
 * Fails open (returns false) on Redis errors.
 */
export async function isIpBanned(ip: string): Promise<boolean> {
  if (!ip || ip === 'unknown') return false

  try {
    const redis = getRedisClient()
    const value = await redis.get(banKey(ip))
    return value !== null && value !== undefined
  } catch {
    return false
  }
}

/**
 * Returns the number of seconds remaining on an IP ban, or 0 when the IP
 * is not banned. Fails open (returns 0) on Redis errors.
 */
export async function banRemainingSeconds(ip: string): Promise<number> {
  if (!ip || ip === 'unknown') return 0

  try {
    const redis = getRedisClient()
    const ttl = await redis.ttl(banKey(ip))
    return typeof ttl === 'number' && ttl > 0 ? ttl : 0
  } catch {
    return 0
  }
}

/**
 * Manually remove an IP ban (admin action). Also clears the 401 counter so
 * the IP starts fresh. Fails open on Redis errors.
 */
export async function unbanIp(ip: string): Promise<void> {
  if (!ip) return

  try {
    const redis = getRedisClient()
    await redis.del(banKey(ip))
    await redis.del(unauthorizedKey(ip))
  } catch {
    // Fail open on Redis errors.
  }
}

export interface BannedIpEntry {
  ip: string
  remainingSeconds: number
}

/**
 * List all currently banned IPs along with their remaining ban duration.
 * Uses SCAN over `ip:ban:*` so it is safe for large keyspaces.
 * Fails open (returns an empty list) on Redis errors.
 */
export async function listBannedIps(): Promise<BannedIpEntry[]> {
  try {
    const redis = getRedisClient()
    const entries: BannedIpEntry[] = []
    let cursor = '0'

    do {
      const [nextCursor, keys] = await redis.scan(cursor, {
        match: `${IP_BAN_KEY_PREFIX}*`,
        count: 100,
      })
      cursor = nextCursor

      for (const key of keys) {
        const ip = key.slice(IP_BAN_KEY_PREFIX.length)
        const ttl = await redis.ttl(key)
        entries.push({
          ip,
          remainingSeconds: typeof ttl === 'number' && ttl > 0 ? ttl : 0,
        })
      }
    } while (cursor !== '0')

    return entries
  } catch {
    return []
  }
}