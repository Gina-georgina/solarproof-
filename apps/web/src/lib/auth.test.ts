import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// Mock @supabase/supabase-js before importing auth
vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
    SUPABASE_SERVICE_ROLE_KEY: 'service-key',
  },
}))

vi.mock('@/lib/cache', () => ({
  getCachedRevocation: vi.fn(),
  setCachedRevocation: vi.fn(),
}))

// In-memory Redis stand-in that honours TTLs so we can assert on key expiry
const redisStore = new Map<string, { value: string; expiresAt: number }>()
const mockRedisSet = vi.fn(
  (key: string, value: string, ...args: Array<string | number>) => {
    let ttlSeconds: number | undefined
    for (let i = 0; i < args.length; i++) {
      const arg = String(args[i]).toUpperCase()
      if (arg === 'EX') ttlSeconds = Number(args[i + 1])
      if (arg === 'PX') ttlSeconds = Number(args[i + 1]) / 1000
    }
    redisStore.set(key, {
      value,
      expiresAt: ttlSeconds === undefined ? Infinity : Date.now() + ttlSeconds * 1000,
    })
    return Promise.resolve('OK')
  }
)
const mockRedisGet = vi.fn((key: string) => {
  const entry = redisStore.get(key)
  if (!entry) return Promise.resolve(null)
  if (entry.expiresAt <= Date.now()) {
    redisStore.delete(key)
    return Promise.resolve(null)
  }
  return Promise.resolve(entry.value)
})
const mockRedisDel = vi.fn((key: string) => {
  redisStore.delete(key)
  return Promise.resolve(1)
})

vi.mock('@/lib/redis', () => ({
  redis: {
    set: mockRedisSet,
    get: mockRedisGet,
    del: mockRedisDel,
  },
}))

vi.mock('@/lib/audit', () => ({
  auditLog: vi.fn(),
}))

import { createClient } from '@supabase/supabase-js'
import {
  requireAuth,
  isAuthError,
  revokeToken,
  hashRefreshToken,
  rotateRefreshToken,
  revokeSessionFamily,
} from '@/lib/auth'
import { getCachedRevocation, setCachedRevocation } from '@/lib/cache'
import { auditLog } from '@/lib/audit'
import { redis } from '@/lib/redis'

const mockGetUser = vi.fn()
const mockCreateClient = vi.mocked(createClient)
const mockGetCachedRevocation = vi.mocked(getCachedRevocation)
const mockSetCachedRevocation = vi.mocked(setCachedRevocation)
const mockAuditLog = vi.mocked(auditLog)

const mockRevokedMaybeSingle = vi.fn()
const mockRevokedInsert = vi.fn()
const mockFrom = vi.fn()

const mockRefreshMaybeSingle = vi.fn()
const mockRefreshInsert = vi.fn()
const mockRefreshUpdateEq = vi.fn()
const mockRefreshUpdate = vi.fn()
const mockRefreshSelectEq = vi.fn()
const mockRefreshSelect = vi.fn()

beforeEach(() => {
  vi.clearAllMocks()
  mockGetCachedRevocation.mockResolvedValue(null)
  mockSetCachedRevocation.mockResolvedValue(undefined)
  mockAuditLog.mockResolvedValue(undefined)
  mockRevokedMaybeSingle.mockResolvedValue({ data: null, error: null })
  mockRevokedInsert.mockResolvedValue({ error: null })
  mockRefreshMaybeSingle.mockResolvedValue({ data: null, error: null })
  mockRefreshInsert.mockResolvedValue({ error: null })
  mockRefreshUpdateEq.mockResolvedValue({ error: null })
  mockRefreshUpdate.mockReturnValue({ eq: mockRefreshUpdateEq })
  mockRefreshSelectEq.mockReturnValue({ maybeSingle: mockRefreshMaybeSingle })
  mockRefreshSelect.mockReturnValue({ eq: mockRefreshSelectEq })
  mockFrom.mockImplementation((table: string) => {
    if (table === 'revoked_tokens') {
      return {
        select: () => ({
          eq: () => ({ maybeSingle: mockRevokedMaybeSingle }),
        }),
        insert: mockRevokedInsert,
      }
    }
    if (table === 'refresh_tokens') {
      return {
        select: mockRefreshSelect,
        insert: mockRefreshInsert,
        update: mockRefreshUpdate,
      }
    }
    return {}
  })
  mockCreateClient.mockReturnValue({
    auth: { getUser: mockGetUser },
    from: mockFrom,
  } as never)
})

function makeRequest(authHeader?: string) {
  return new NextRequest('http://localhost/api/meters', {
    headers: authHeader ? { authorization: authHeader } : {},
  })
}

describe('requireAuth', () => {
  it('returns 401 when Authorization header is missing', async () => {
    const result = await requireAuth(makeRequest())
    expect(isAuthError(result)).toBe(true)
    const res = result as Response
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toMatch(/missing/i)
  })

  it('returns 401 when token is invalid', async () => {
    mockGetUser.mockResolvedValue({ data: { user: null }, error: new Error('invalid') })
    const result = await requireAuth(makeRequest('Bearer bad-token'))
    expect(isAuthError(result)).toBe(true)
    const res = result as Response
    expect(res.status).toBe(401)
  })

  it('returns user when token is valid', async () => {
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user-1', email: 'op@example.com', app_metadata: { cooperative_id: 'coop-1' } } },
      error: null,
    })
    const result = await requireAuth(makeRequest('Bearer valid-token'))
    expect(isAuthError(result)).toBe(false)
    const auth = result as { user: { id: string; email?: string }; accessToken: string }
    expect(auth.user.id).toBe('user-1')
    expect(auth.accessToken).toBe('valid-token')
  })
})

describe('requireAuth revocation', () => {
  it('returns 401 when token JTI is in revoked_tokens and logs audit', async () => {
    mockGetCachedRevocation.mockResolvedValue(null)
    mockRevokedMaybeSingle.mockResolvedValue({ data: { jti: 'jti-1' }, error: null })
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user-1', email: 'op@example.com' } },
      error: null,
    })

    const result = await requireAuth(makeRequest('Bearer revoked-token'))
    expect(isAuthError(result)).toBe(true)
    const res = result as Response
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toMatch(/Token has been revoked/)
    expect(mockAuditLog).toHaveBeenCalledTimes(1)
    expect(mockGetUser).not.toHaveBeenCalled()
  })

  it('short-circuits DB query when revocation is cached', async () => {
    mockGetCachedRevocation.mockResolvedValue(true)

    const result = await requireAuth(makeRequest('Bearer revoked-token'))
    expect(isAuthError(result)).toBe(true)
    const res = result as Response
    expect(res.status).toBe(401)
    expect(mockFrom).not.toHaveBeenCalled()
    expect(mockAuditLog).toHaveBeenCalledTimes(1)
  })

  it('proceeds to getUser when token is not revoked', async () => {
    mockGetCachedRevocation.mockResolvedValue(null)
    mockRevokedMaybeSingle.mockResolvedValue({ data: null, error: null })
    mockGetUser.mockResolvedValue({
      data: { user: { id: 'user-1', email: 'op@example.com' } },
      error: null,
    })

    const result = await requireAuth(makeRequest('Bearer valid-token'))
    expect(isAuthError(result)).toBe(false)
    const auth = result as { user: { id: string } }
    expect(auth.user.id).toBe('user-1')
    expect(mockGetUser).toHaveBeenCalledTimes(1)
    expect(mockSetCachedRevocation).toHaveBeenCalled()
  })
})

describe('revokeToken', () => {
  beforeEach(() => {
    redisStore.clear()
  })

  it('inserts into revoked_tokens and primes the cache', async () => {
    await revokeToken('jti-1', 'user-1')

    expect(mockFrom).toHaveBeenCalledWith('revoked_tokens')
    expect(mockRevokedInsert).toHaveBeenCalledWith(
      expect.objectContaining({ jti: 'jti-1' })
    )
    expect(mockSetCachedRevocation).toHaveBeenCalledWith('jti-1', true)
  })

  it('sets the Redis key with a TTL equal to the token expiry', async () => {
    const expiresAt = new Date(Date.now() + 15 * 60 * 1000)
    await revokeToken('jti-ttl', 'user-1', expiresAt)

    const setCall = vi
      .mocked(redis.set)
      .mock.calls.find(([key]) => key === 'revoked_tokens:jti-ttl')
    expect(setCall).toBeDefined()

    const args = setCall!.slice(2).map((a) => String(a).toUpperCase())
    const exIndex = args.indexOf('EX')
    const pxIndex = args.indexOf('PX')
    expect(exIndex !== -1 || pxIndex !== -1).toBe(true)

    const ttlSeconds =
      exIndex !== -1
        ? Number(setCall![2 + exIndex + 1])
        : Number(setCall![2 + pxIndex + 1]) / 1000
    const expectedSeconds = Math.round((expiresAt.getTime() - Date.now()) / 1000)
    expect(ttlSeconds).toBeGreaterThan(0)
    expect(Math.abs(ttlSeconds - expectedSeconds)).toBeLessThanOrEqual(2)
  })

  it('removes the Redis key once its TTL elapses', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const expiresAt = new Date(Date.now() + 60 * 1000)
      await revokeToken('jti-expiring', 'user-1', expiresAt)

      expect(await redis.get('revoked_tokens:jti-expiring')).not.toBeNull()

      vi.advanceTimersByTime(61 * 1000)
      expect(await redis.get('revoked_tokens:jti-expiring')).toBeNull()
      expect(redisStore.has('revoked_tokens:jti-expiring')).toBe(false)
    } finally {
      vi.useRealTimers()
    }
  })

  it('keeps the Redis key count bounded over a simulated 7-day soak', async () => {
    vi.useFakeTimers()
    try {
      vi.setSystemTime(new Date('2025-01-01T00:00:00Z'))
      const tokenLifetimeMs = 15 * 60 * 1000
      const revocationsPerMinute = 20
      const soakMinutes = 7 * 24 * 60
      // Documented ceiling: tokens issued within one token lifetime can be revoked
      // concurrently, so the key count never exceeds revocationsPerMinute * lifetime.
      const documentedCeiling = revocationsPerMinute * (tokenLifetimeMs / 60_000)

      let maxKeys = 0
      for (let minute = 0; minute < soakMinutes; minute++) {
        for (let i = 0; i < revocationsPerMinute; i++) {
          const jti = `soak-${minute}-${i}`
          await revokeToken(jti, 'user-1', new Date(Date.now() + tokenLifetimeMs))
        }
        // Prune expired entries the way Redis would
        for (const [key, entry] of redisStore) {
          if (entry.expiresAt <= Date.now()) redisStore.delete(key)
        }
        maxKeys = Math.max(maxKeys, redisStore.size)
        vi.advanceTimersByTime(60 * 1000)
      }

      expect(maxKeys).toBeLessThanOrEqual(documentedCeiling)
      expect(redisStore.size).toBeLessThanOrEqual(documentedCeiling)
    } finally {
      vi.useRealTimers()
    }
  })
})

describe('hashRefreshToken', () => {
  it('is deterministic for the same input', () => {
    const a = hashRefreshToken('refresh-token-value')
    const b = hashRefreshToken('refresh-token-value')
    expect(a).toBe(b)
  })

  it('produces different hashes for different inputs', () => {
    expect(hashRefreshToken('token-a')).not.toBe(hashRefreshToken('token-b'))
  })

  it('does not return the raw token', () => {
    const raw = 'refresh-token-value'
    expect(hashRefreshToken(raw)).not.toBe(raw)
  })
})

describe('rotateRefreshToken', () => {
  it('inserts a child token in the same session family and marks the parent used', async () => {
    mockRefreshMaybeSingle.mockResolvedValue({
      data: {
        id: 'rt-parent',
        user_id: 'user-1',
        session_family_id: 'family-1',
        used_at: null,
        revoked_at: null,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      error: null,
    })

    const result = await rotateRefreshToken('parent-token', 'new-token')

    expect(result).not.toBeNull()
    expect(result?.sessionFamilyId).toBe('family-1')
    expect(result?.userId).toBe('user-1')

    // Parent marked used
    expect(mockFrom).toHaveBeenCalledWith('refresh_tokens')
    expect(mockRefreshUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ used_at: expect.any(String) })
    )
    expect(mockRefreshUpdateEq).toHaveBeenCalledWith('id', 'rt-parent')

    // Child inserted with same family
    expect(mockRefreshInsert).toHaveBeenCalledWith(
      expect.objectContaining({
        user_id: 'user-1',
        session_family_id: 'family-1',
        token_hash: hashRefreshToken('new-token'),
      })
    )
  })

  it('detects reuse of an already-used token and revokes the whole family', async () => {
    mockRefreshMaybeSingle.mockResolvedValue({
      data: {
        id: 'rt-parent',
        user_id: 'user-1',
        session_family_id: 'family-1',
        used_at: new Date().toISOString(),
        revoked_at: null,
        expires_at: new Date(Date.now() + 60_000).toISOString(),
      },
      error: null,
    })

    const result = await rotateRefreshToken('parent-token', 'new-token')

    expect(result).toBeNull()
    // Whole family revoked
    expect(mockRefreshUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ revoked_at: expect.any(String) })
    )
    expect(mockRefreshUpdateEq).toHaveBeenCalledWith('session_family_id', 'family-1')
    // No new child issued
    expect(mockRefreshInsert).not.toHaveBeenCalled()
    // Reuse logged
    expect(mockAuditLog).toHaveBeenCalledWith(
      expect.objectContaining({ action: expect.stringMatching(/reuse/i) })
    )
  })

  it('returns null when the refresh token is unknown', async () => {
    mockRefreshMaybeSingle.mockResolvedValue({ data: null, error: null })

    const result = await rotateRefreshToken('unknown-token', 'new-token')

    expect(result).toBeNull()
    expect(mockRefreshInsert).not.toHaveBeenCalled()
  })
})

describe('revokeSessionFamily', () => {
  it('marks every row in the family revoked', async () => {
    await revokeSessionFamily('family-1')

    expect(mockFrom).toHaveBeenCalledWith('refresh_tokens')
    expect(mockRefreshUpdate).toHaveBeenCalledWith(
      expect.objectContaining({ revoked_at: expect.any(String) })
    )
    expect(mockRefreshUpdateEq).toHaveBeenCalledWith('session_family_id', 'family-1')
  })
})
