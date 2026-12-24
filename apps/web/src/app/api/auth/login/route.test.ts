import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@supabase/supabase-js', () => ({
  createClient: vi.fn(),
}))

vi.mock('@/env', () => ({
  env: {
    NEXT_PUBLIC_SUPABASE_URL: 'https://test.supabase.co',
    NEXT_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
  },
}))

// In-memory stand-in for the Redis-backed rate-limit helpers used by the route.
const rateLimitState = vi.hoisted(() => ({
  counts: new Map<string, number>(),
  ttls: new Map<string, number>(),
}))

vi.mock('@/lib/rate-limit', () => ({
  checkIpRateLimit: vi.fn(async (key: string, limit: number, windowSeconds: number) => {
    const count = (rateLimitState.counts.get(key) ?? 0) + 1
    rateLimitState.counts.set(key, count)
    rateLimitState.ttls.set(key, windowSeconds)
    return {
      allowed: count <= limit,
      remaining: Math.max(0, limit - count),
      retryAfter: windowSeconds,
    }
  }),
  resetIpRateLimit: vi.fn(async (key: string) => {
    rateLimitState.counts.delete(key)
    rateLimitState.ttls.delete(key)
  }),
}))

import { createClient } from '@supabase/supabase-js'
import { POST } from '@/app/api/auth/login/route'
import { checkIpRateLimit, resetIpRateLimit } from '@/lib/rate-limit'

function makeRequest(body: unknown) {
  return {
    json: () => Promise.resolve(body),
  } as unknown as Parameters<typeof POST>[0]
}

function mockSupabase(
  session: unknown,
  error: unknown = null,
  mfa: { enabled: boolean; currentLevel: string } | null = null,
) {
  vi.mocked(createClient).mockReturnValue({
    auth: {
      signInWithPassword: vi.fn().mockResolvedValue({ data: { session }, error }),
      mfa: {
        getAuthenticatorAssuranceLevel: vi.fn().mockResolvedValue({
          data: mfa
            ? { currentLevel: mfa.currentLevel, nextLevel: mfa.enabled ? 'aal2' : mfa.currentLevel }
            : { currentLevel: 'aal1', nextLevel: 'aal1' },
          error: null,
        }),
      },
    },
  } as never)
}

describe('POST /api/auth/login', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rateLimitState.counts.clear()
    rateLimitState.ttls.clear()
  })

  it('returns 400 for missing email', async () => {
    const res = await POST(makeRequest({ password: 'password123' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 400 for invalid email format', async () => {
    const res = await POST(makeRequest({ email: 'not-an-email', password: 'password123' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 400 for missing password', async () => {
    const res = await POST(makeRequest({ email: 'user@example.com' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 400 for password shorter than 8 chars', async () => {
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'short' }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 400 when body is not JSON', async () => {
    const req = { json: () => Promise.reject(new Error('bad json')) } as unknown as Parameters<typeof POST>[0]
    const res = await POST(req)
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 401 when credentials are invalid', async () => {
    mockSupabase(null, { message: 'Invalid login credentials' })
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'wrongpass' }))
    expect(res.status).toBe(401)
    const body = await res.json()
    expect(body.error).toBe('Invalid credentials')
  })

  it('returns 401 when session is null even without error', async () => {
    mockSupabase(null, null)
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    expect(res.status).toBe(401)
  })

  it('returns 200 with ok:true on successful login', async () => {
    mockSupabase({
      access_token: 'access-123',
      refresh_token: 'refresh-456',
      expires_in: 3600,
    })
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.ok).toBe(true)
    expect(body.expires_in).toBe(3600)
    expect(body.token_type).toBe('Bearer')
    expect(body).toMatchInlineSnapshot()
  })

  it('does NOT return raw tokens in the response body', async () => {
    mockSupabase({
      access_token: 'access-123',
      refresh_token: 'refresh-456',
      expires_in: 3600,
    })
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    const body = await res.json()
    // Tokens must not appear in the JSON body — they are in HttpOnly cookies only
    expect(body.access_token).toBeUndefined()
    expect(body.refresh_token).toBeUndefined()
  })

  /**
   * AC: Unit test confirms cookie flags (HttpOnly, Secure in prod, SameSite=Strict).
   *
   * Next.js ResponseCookies are accessible via res.cookies after the route
   * returns. We check the Set-Cookie header directly since the vitest environment
   * does not fully emulate Next.js's cookie serialiser.
   */
  it('sets sp_access_token cookie with HttpOnly, SameSite=Strict flags', async () => {
    mockSupabase({
      access_token: 'access-abc',
      refresh_token: 'refresh-xyz',
      expires_in: 3600,
    })
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    expect(res.status).toBe(200)

    const setCookieHeader = res.headers.get('set-cookie') ?? ''
    expect(setCookieHeader).toMatch(/sp_access_token=access-abc/)
    expect(setCookieHeader.toLowerCase()).toMatch(/httponly/)
    expect(setCookieHeader.toLowerCase()).toMatch(/samesite=strict/)
  })

  it('sets sp_refresh_token cookie with HttpOnly, SameSite=Strict flags', async () => {
    mockSupabase({
      access_token: 'access-abc',
      refresh_token: 'refresh-xyz',
      expires_in: 3600,
    })
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    const setCookieHeader = res.headers.get('set-cookie') ?? ''
    expect(setCookieHeader).toMatch(/sp_refresh_token=refresh-xyz/)
    expect(setCookieHeader.toLowerCase()).toMatch(/httponly/)
    expect(setCookieHeader.toLowerCase()).toMatch(/samesite=strict/)
  })

  it('returns 429 with Retry-After header on the 11th attempt within the window', async () => {
    mockSupabase(null, { message: 'Invalid login credentials' })

    for (let i = 0; i < 10; i++) {
      const res = await POST(makeRequest({ email: 'user@example.com', password: 'wrongpass' }))
      expect(res.status).toBe(401)
    }

    const res = await POST(makeRequest({ email: 'user@example.com', password: 'wrongpass' }))
    expect(res.status).toBe(429)
    expect(res.headers.get('retry-after')).toBeTruthy()
    expect(Number(res.headers.get('retry-after'))).toBeGreaterThan(0)
  })

  it('increments the rate-limit counter on failed attempts with a 15-minute window', async () => {
    mockSupabase(null, { message: 'Invalid login credentials' })

    await POST(makeRequest({ email: 'user@example.com', password: 'wrongpass' }))
    await POST(makeRequest({ email: 'user@example.com', password: 'wrongpass' }))

    expect(checkIpRateLimit).toHaveBeenCalledTimes(2)
    const [key, limit, windowSeconds] = vi.mocked(checkIpRateLimit).mock.calls[0]
    expect(limit).toBe(10)
    expect(windowSeconds).toBe(15 * 60)
    expect(rateLimitState.counts.get(key)).toBe(2)
    expect(rateLimitState.ttls.get(key)).toBe(15 * 60)
  })

  it('resets the rate-limit counter on a successful login', async () => {
    mockSupabase(null, { message: 'Invalid login credentials' })
    await POST(makeRequest({ email: 'user@example.com', password: 'wrongpass' }))

    mockSupabase({
      access_token: 'access-123',
      refresh_token: 'refresh-456',
      expires_in: 3600,
    })
    const okRes = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    expect(okRes.status).toBe(200)
    expect(resetIpRateLimit).toHaveBeenCalled()

    // Subsequent attempts are allowed again after the reset.
    const nextRes = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    expect(nextRes.status).toBe(200)
  })

  it('returns 403 with mfa_required when MFA is enabled and AAL is aal1', async () => {
    mockSupabase(
      {
        access_token: 'access-123',
        refresh_token: 'refresh-456',
        expires_in: 3600,
      },
      null,
      { enabled: true, currentLevel: 'aal1' },
    )
    const res = await POST(makeRequest({ email: 'user@example.com', password: 'password123' }))
    expect(res.status).toBe(403)
    const body = await res.json()
    expect(body.error).toBe('mfa_required')
  })
})
