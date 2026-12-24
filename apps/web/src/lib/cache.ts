/**
 * Thin Upstash Redis cache wrapper.
 * Falls back to no-op when UPSTASH_REDIS_REST_URL is not set (local dev / CI).
 */

const { UPSTASH_REDIS_REST_URL, UPSTASH_REDIS_REST_TOKEN } = process.env

const CERT_TTL = 60 // seconds

function redisUrl(path: string) {
  if (!UPSTASH_REDIS_REST_URL) {
    throw new Error('UPSTASH_REDIS_REST_URL is not configured')
  }
  return `${UPSTASH_REDIS_REST_URL}${path}`
}

async function redisFetch(path: string, options: RequestInit = {}) {
  if (!UPSTASH_REDIS_REST_URL) {
    throw new Error('UPSTASH_REDIS_REST_URL is not configured')
  }

  const res = await fetch(redisUrl(path), {
    headers: {
      Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
      'Content-Type': 'application/json',
    },
    cache: 'no-store',
    ...options,
  })

  const json = await res.json()
  if (!res.ok) {
    throw new Error(json.error || 'Redis request failed')
  }
  return json
}

async function redisGet<T>(key: string): Promise<T | null> {
  if (!UPSTASH_REDIS_REST_URL) return null
  try {
    const json = await redisFetch(`/get/${encodeURIComponent(key)}`)
    if (json.result == null) return null
    console.log(`[cache] HIT ${key}`)
    return JSON.parse(json.result) as T
  } catch (err) {
    console.warn(`[cache] GET failed for ${key}, falling back to DB:`, err)
    return null
  }
}

async function redisSet(key: string, value: unknown, ttl: number): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    await redisFetch(`/set/${encodeURIComponent(key)}`, {
      method: 'POST',
      body: JSON.stringify({ value: JSON.stringify(value), ex: ttl }),
    })
    console.log(`[cache] SET ${key} ttl=${ttl}s`)
  } catch (err) {
    console.warn(`[cache] SET failed for ${key}, continuing without cache:`, err)
  }
}

async function redisDel(key: string): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    await redisFetch(`/del/${encodeURIComponent(key)}`, {
      method: 'POST',
    })
    console.log(`[cache] DEL ${key}`)
  } catch (err) {
    console.warn(`[cache] DEL failed for ${key}, continuing without cache:`, err)
  }
}

/**
 * Build the Redis key for a certificate cache entry.
 *
 * @param id - Certificate UUID, reading hash, or mint transaction hash.
 * @returns Redis key string in the form `cert:<id>`.
 */
export function certCacheKey(id: string) {
  return `cert:${id}`
}

/**
 * Retrieve a cached certificate chain-of-custody from Redis.
 *
 * @param id - Certificate UUID, reading hash, or mint transaction hash.
 * @returns The cached value, or `null` on a cache miss or when Redis is unavailable.
 */
export async function getCachedCert<T>(id: string): Promise<T | null> {
  const hit = await redisGet<T>(certCacheKey(id))
  if (!hit) console.log(`[cache] MISS ${certCacheKey(id)}`)
  return hit
}

/**
 * Store a certificate chain-of-custody in Redis with a 60-second TTL.
 *
 * @param id - Cache key (certificate UUID, reading hash, or mint tx hash).
 * @param value - Serialisable chain-of-custody object to cache.
 */
export async function setCachedCert(id: string, value: unknown): Promise<void> {
  await redisSet(certCacheKey(id), value, CERT_TTL)
}

/**
 * Delete one or more certificate cache entries from Redis.
 * Called after a mint or retirement to prevent stale data being served.
 *
 * @param ids - One or more cache keys to invalidate.
 */
export async function invalidateCert(...ids: string[]): Promise<void> {
  await Promise.all(ids.map((id) => redisDel(certCacheKey(id))))
}

// ── Certificate list caching ─────────────────────────────────────────────────

const CERT_LIST_TTL = 30 // seconds

/**
 * Build the Redis key for a certificate list cache entry.
 * Keyed by cooperative id plus the normalised query params so different
 * filters/pagination never collide.
 *
 * @param cooperativeId - Cooperative UUID.
 * @param params - Query params (e.g. `page`, `limit`, `status`).
 * @returns Redis key string in the form `cert:list:<cooperativeId>:<params>`.
 */
export function certListCacheKey(
  cooperativeId: string,
  params: Record<string, string | number | boolean | undefined | null> = {},
) {
  const normalised = Object.keys(params)
    .filter((k) => params[k] !== undefined && params[k] !== null && params[k] !== '')
    .sort()
    .map((k) => `${k}=${String(params[k])}`)
    .join('&')
  return `cert:list:${cooperativeId}:${normalised}`
}

/**
 * Retrieve a cached certificate list from Redis.
 * Falls back to `null` (cache miss) when Redis is unavailable.
 *
 * @param cooperativeId - Cooperative UUID.
 * @param params - Query params used to build the cache key.
 * @returns The cached list payload, or `null` on a cache miss.
 */
export async function getCachedCertList<T>(
  cooperativeId: string,
  params: Record<string, string | number | boolean | undefined | null> = {},
): Promise<T | null> {
  if (!UPSTASH_REDIS_REST_URL) return null
  try {
    return await redisGet<T>(certListCacheKey(cooperativeId, params))
  } catch {
    return null
  }
}

/**
 * Store a certificate list in Redis with a 30-second TTL.
 * No-op when Redis is unavailable.
 *
 * @param cooperativeId - Cooperative UUID.
 * @param params - Query params used to build the cache key.
 * @param value - Serialisable list payload to cache.
 */
export async function setCachedCertList(
  cooperativeId: string,
  params: Record<string, string | number | boolean | undefined | null>,
  value: unknown,
): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    await redisSet(certListCacheKey(cooperativeId, params), value, CERT_LIST_TTL)
  } catch {
    // The database remains authoritative when Redis is unavailable.
  }
}

/**
 * Invalidate all cached certificate list entries for a cooperative.
 * Called after a certificate mint or retirement so the next read repopulates
 * from Supabase.
 *
 * @param cooperativeId - Cooperative UUID whose list cache should be cleared.
 */
export async function invalidateCertList(cooperativeId: string): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    const pattern = `cert:list:${cooperativeId}:*`
    const json = await redisFetch(`/keys/${encodeURIComponent(pattern)}`)
    const keys = (json.result as string[] | null) ?? []
    if (keys.length === 0) return
    await Promise.all(keys.map((key) => redisDel(key)))
  } catch {
    // A short TTL bounds stale list state if invalidation is unavailable.
  }
}

// ── Token revocation ─────────────────────────────────────────────────────────

const REVOCATION_TTL = 30 // seconds

/**
 * Build the Redis key for a token revocation cache entry.
 *
 * @param jti - JWT ID of the token.
 * @returns Redis key string in the form `revoked:token:<jti>`.
 */
export function revocationCacheKey(jti: string) {
  return `revoked:token:${jti}`
}

/**
 * Retrieve the cached revocation status of a token.
 * Falls back to `null` (cache miss) when Redis is unavailable.
 *
 * @param jti - JWT ID of the token.
 * @returns `true` if revoked, `false` if not revoked, or `null` on a cache miss.
 */
export async function getCachedRevocation(jti: string): Promise<boolean | null> {
  if (!UPSTASH_REDIS_REST_URL) return null
  try {
    return await redisGet<boolean>(revocationCacheKey(jti))
  } catch {
    return null
  }
}

/**
 * Cache the revocation status of a token with a 30-second TTL.
 * No-op when Redis is unavailable.
 *
 * @param jti - JWT ID of the token.
 * @param revoked - Whether the token has been revoked.
 */
export async function setCachedRevocation(jti: string, revoked: boolean): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    await redisSet(revocationCacheKey(jti), revoked, REVOCATION_TTL)
  } catch {
    // The database remains authoritative when Redis is unavailable.
  }
}

const METER_REVOCATION_TTL = 300 // seconds

export function meterRevocationCacheKey(meterId: string) {
  return `revoked:meter:${meterId}`
}

export async function getCachedMeterRevocation(meterId: string): Promise<boolean | null> {
  if (!UPSTASH_REDIS_REST_URL) return null
  try {
    return await redisGet<boolean>(meterRevocationCacheKey(meterId))
  } catch {
    return null
  }
}

export async function setCachedMeterRevocation(meterId: string, revoked: boolean): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    await redisSet(meterRevocationCacheKey(meterId), revoked, METER_REVOCATION_TTL)
  } catch {
    // The database remains authoritative when Redis is unavailable.
  }
}

export async function invalidateMeterRevocation(meterId: string): Promise<void> {
  if (!UPSTASH_REDIS_REST_URL) return
  try {
    await redisDel(meterRevocationCacheKey(meterId))
  } catch {
    // A short TTL bounds stale revocation state if invalidation is unavailable.
  }
}

// ── Rate limiting ─────────────────────────────────────────────────────────────

const RATE_LIMIT_WINDOW = 60 // seconds
const RATE_LIMIT_MAX = 60    // requests per window

/**
 * Sliding-window rate limiter keyed by meter public key.
 * Returns { allowed: true } or { allowed: false, retryAfter: number }.
 * Falls back to allowing all requests when Redis is unavailable.
 */
export async function checkRateLimit(pubkeyHex: string): Promise<{ allowed: true } | { allowed: false; retryAfter: number }> {
  if (!UPSTASH_REDIS_REST_URL) return { allowed: true }

  const key = `rl:${pubkeyHex}`
  const now = Math.floor(Date.now() / 1000)
  const windowStart = now - RATE_LIMIT_WINDOW

  // Use Upstash pipeline: ZREMRANGEBYSCORE + ZADD + ZCARD + EXPIRE
  const pipeline = [
    ['ZREMRANGEBYSCORE', key, '-inf', String(windowStart)],
    ['ZADD', key, String(now), `${now}-${Math.random()}`],
    ['ZCARD', key],
    ['EXPIRE', key, String(RATE_LIMIT_WINDOW * 2)],
  ]

  try {
    const res = await fetch(redisUrl('/pipeline'), {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${UPSTASH_REDIS_REST_TOKEN}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(pipeline),
      cache: 'no-store',
    })

    if (!res.ok) {
      console.warn(`[cache] rate limit pipeline failed (status ${res.status}), failing open`)
      return { allowed: true }
    }

    const results = await res.json() as Array<{ result: unknown }>
    const count = results[2]?.result as number ?? 0

    if (count > RATE_LIMIT_MAX) {
      return { allowed: false, retryAfter: RATE_LIMIT_WINDOW }
    }
    return { allowed: true }
  } catch (err) {
    // Fail open: never block all traffic because the rate-limit store is down.
    console.warn('[cache] rate limit check failed, failing open:', err)
    return { allowed: true }
  }
}
