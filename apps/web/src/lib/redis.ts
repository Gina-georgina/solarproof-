/**
 * Shared ioredis connection for BullMQ.
 *
 * The connection is lazily created on first use so Next.js build-time
 * import of this module does not fail when REDIS_URL is not set.
 *
 * Redis is treated as an optional dependency: connection errors are caught
 * and logged rather than crashing callers, so the application can degrade
 * gracefully (e.g. fall back to the database) when Redis is unreachable.
 */
import IORedis from 'ioredis'

let connection: IORedis | null = null
let errorListenerAttached = false

function logRedisError(context: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err)
  console.error(`[redis] ${context}: ${message}`)
}

function attachErrorHandlers(redis: IORedis): void {
  if (errorListenerAttached) return
  errorListenerAttached = true

  // Without an 'error' listener ioredis emits unhandled error events, which
  // can crash the process when the Redis container is stopped.
  redis.on('error', (err) => {
    logRedisError('connection error', err)
  })

  redis.on('end', () => {
    console.warn('[redis] connection closed')
  })

  redis.on('reconnecting', () => {
    console.warn('[redis] reconnecting')
  })
}

export function getRedisConnection(): IORedis {
  if (!connection) {
    const url = process.env.REDIS_URL ?? 'redis://localhost:6379'
    connection = new IORedis(url, {
      maxRetriesPerRequest: null, // required by BullMQ
      enableReadyCheck: false,
      // Keep retrying in the background, but never block callers indefinitely.
      connectTimeout: 2000,
      retryStrategy: (times) => Math.min(times * 200, 5000),
    })
    attachErrorHandlers(connection)
  }
  return connection
}

export interface RedisHealth {
  available: boolean
  latencyMs?: number
  error?: string
}

/**
 * Safe health check for Redis. Never throws: reports unavailability instead.
 *
 * Used by health endpoints and chaos tests to verify the app degrades
 * gracefully when Redis is unreachable.
 */
export async function pingRedis(timeoutMs = 1000): Promise<RedisHealth> {
  const started = Date.now()
  try {
    const redis = getRedisConnection()
    const result = await Promise.race([
      redis.ping(),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error('ping timeout')), timeoutMs),
      ),
    ])
    if (result !== 'PONG') {
      return { available: false, error: `unexpected ping response: ${String(result)}` }
    }
    return { available: true, latencyMs: Date.now() - started }
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err)
    logRedisError('ping failed', err)
    return { available: false, error: message }
  }
}

/**
 * Returns true when Redis responds to a ping within the timeout.
 * Never throws.
 */
export async function isRedisAvailable(timeoutMs = 1000): Promise<boolean> {
  const health = await pingRedis(timeoutMs)
  return health.available
}

/**
 * Closes the shared connection (used in tests and graceful shutdown).
 * Never throws.
 */
export async function closeRedisConnection(): Promise<void> {
  if (!connection) return
  const redis = connection
  connection = null
  errorListenerAttached = false
  try {
    await redis.quit()
  } catch (err) {
    logRedisError('quit failed, forcing disconnect', err)
    try {
      redis.disconnect()
    } catch (disconnectErr) {
      logRedisError('disconnect failed', disconnectErr)
    }
  }
}