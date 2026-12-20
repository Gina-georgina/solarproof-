/**
 * In-memory IP-based rate limiter for public API endpoints.
 *
 * Abuse protection rules (documented):
 *   POST /api/readings — 10 requests / 60 s per IP
 *   GET  /api/verify   — 30 requests / 60 s per IP
 *
 * In production, replace the in-memory store with an edge KV store
 * (e.g. Upstash Redis / Vercel KV) so limits are enforced across all
 * serverless instances.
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