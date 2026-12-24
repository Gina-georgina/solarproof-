import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

// Mock Supabase and cache before importing the route
vi.mock('@/lib/supabase', () => ({
  createAnonClient: vi.fn(),
  createServiceClient: vi.fn(),
}))
vi.mock('@/lib/cache', () => ({
  getCachedCert: vi.fn().mockResolvedValue(null),
  setCachedCert: vi.fn().mockResolvedValue(undefined),
}))
vi.mock('@/lib/bot-protection', () => ({
  verifyBotToken: vi.fn(),
}))
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: vi.fn(),
}))

import { GET } from '@/app/api/verify/route'
import { createAnonClient } from '@/lib/supabase'
import { getCachedCert } from '@/lib/cache'
import { verifyBotToken } from '@/lib/bot-protection'
import { checkRateLimit } from '@/lib/rate-limit'

const VALID_UUID = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890'
const VALID_HASH = 'a'.repeat(64)
const ADMIN_TOKEN = 'test-admin-token'
const BOT_TOKEN = 'test-bot-token'

function makeRequest(
  id: string | null,
  opts: {
    botToken?: string
    adminToken?: string
    ip?: string
    correlationId?: string
  } = {}
) {
  const url = new URL(`http://localhost/api/verify${id ? `?id=${id}` : ''}`)
  const headers: Record<string, string> = {}
  if (opts.botToken) headers['cf-turnstile-response'] = opts.botToken
  if (opts.adminToken) headers['x-admin-token'] = opts.adminToken
  if (opts.ip) headers['x-forwarded-for'] = opts.ip
  if (opts.correlationId) headers['x-correlation-id'] = opts.correlationId
  return new NextRequest(url, { headers })
}

// Normalize volatile values (IDs, tx hashes, timestamps) so inline snapshots
// stay stable across runs while still catching field additions/removals.
function normalizeVerifyBody(body: unknown): unknown {
  const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  const HEX_RE = /^[0-9a-f]{32,}$/i
  const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/
  const walk = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(walk)
    if (value && typeof value === 'object') {
      return Object.fromEntries(
        Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, walk(v)])
      )
    }
    if (typeof value === 'string') {
      if (UUID_RE.test(value)) return '<uuid>'
      if (HEX_RE.test(value)) return '<hex>'
      if (ISO_RE.test(value)) return '<timestamp>'
    }
    return value
  }
  return walk(body)
}

function makeDb(cert: unknown, reading: unknown) {
  const single = vi.fn()
  const maybeSingle = vi.fn()
  const eq = vi.fn().mockReturnValue({ maybeSingle, single })
  const select = vi.fn().mockReturnValue({ eq })
  const from = vi.fn().mockReturnValue({ select })
  maybeSingle.mockResolvedValue({ data: cert })
  single.mockResolvedValue({ data: reading })
  return from
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(getCachedCert).mockResolvedValue(null)
  vi.mocked(verifyBotToken).mockResolvedValue(true)
  vi.mocked(checkRateLimit).mockResolvedValue({ allowed: true, remaining: 4 })
  process.env.ADMIN_API_TOKEN = ADMIN_TOKEN
})

describe('GET /api/verify', () => {
  it('returns 400 when id is missing', async () => {
    const res = await GET(makeRequest(null, { botToken: BOT_TOKEN }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 400 when id is invalid format', async () => {
    const res = await GET(makeRequest('not-valid', { botToken: BOT_TOKEN }))
    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 403 when bot token is missing for unverified caller', async () => {
    const res = await GET(makeRequest(VALID_UUID))
    expect(res.status).toBe(403)
    expect(verifyBotToken).not.toHaveBeenCalled()
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 403 when bot token validation fails', async () => {
    vi.mocked(verifyBotToken).mockResolvedValue(false)
    const res = await GET(makeRequest(VALID_UUID, { botToken: 'bad-token' }))
    expect(res.status).toBe(403)
    expect(verifyBotToken).toHaveBeenCalledWith('bad-token', expect.any(String))
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 429 when unverified caller exceeds 5 req/min', async () => {
    vi.mocked(checkRateLimit).mockResolvedValue({ allowed: false, remaining: 0 })
    const res = await GET(makeRequest(VALID_UUID, { botToken: BOT_TOKEN }))
    expect(res.status).toBe(429)
    expect(checkRateLimit).toHaveBeenCalledWith(
      expect.stringContaining('verify'),
      expect.objectContaining({ limit: 5, windowMs: 60_000 })
    )
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('bypasses bot check and rate limit for valid admin token', async () => {
    const cert = {
      id: VALID_UUID,
      kwh: 10,
      issued_at: '2026-01-01T00:00:00Z',
      retired: false,
      retired_at: null,
      retired_by: null,
      reading_id: 'r1',
      anchor_tx_hash: 'a'.repeat(64),
      mint_tx_hash: 'b'.repeat(64),
    }
    const reading = {
      meter_id: 'meter-1',
      reading_hash: VALID_HASH,
      signature_hex: 'c'.repeat(128),
      kwh: 10,
      timestamp: '2026-01-01T00:00:00Z',
    }
    const from = makeDb(cert, reading)
    vi.mocked(createAnonClient).mockReturnValue({ from } as never)
    const res = await GET(makeRequest(VALID_UUID, { adminToken: ADMIN_TOKEN }))
    expect(res.status).toBe(200)
    expect(verifyBotToken).not.toHaveBeenCalled()
    expect(checkRateLimit).not.toHaveBeenCalled()
    expect(normalizeVerifyBody(await res.json())).toMatchInlineSnapshot()
  })

  it('rejects an invalid admin token and falls back to bot check', async () => {
    const res = await GET(makeRequest(VALID_UUID, { adminToken: 'wrong-token' }))
    expect(res.status).toBe(403)
    expect(verifyBotToken).not.toHaveBeenCalled()
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 404 when certificate not found', async () => {
    const from = makeDb(null, null)
    vi.mocked(createAnonClient).mockReturnValue({ from } as never)
    const res = await GET(makeRequest(VALID_UUID, { botToken: BOT_TOKEN }))
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  it('returns 200 with chain of custody for a valid UUID', async () => {
    const cert = {
      id: VALID_UUID,
      kwh: 10,
      issued_at: '2026-01-01T00:00:00Z',
      retired: false,
      retired_at: null,
      retired_by: null,
      reading_id: 'r1',
      anchor_tx_hash: 'a'.repeat(64),
      mint_tx_hash: 'b'.repeat(64),
    }
    const reading = {
      meter_id: 'meter-1',
      reading_hash: VALID_HASH,
      signature_hex: 'c'.repeat(128),
      kwh: 10,
      timestamp: '2026-01-01T00:00:00Z',
    }
    const from = makeDb(cert, reading)
    vi.mocked(createAnonClient).mockReturnValue({ from } as never)
    const res = await GET(makeRequest(VALID_UUID, { botToken: BOT_TOKEN }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.certificate.id).toBe(VALID_UUID)
    expect(body.meter_proof.verified).toBe(true)
    expect(normalizeVerifyBody(body)).toMatchInlineSnapshot()
  })

  it('returns cached result on cache hit', async () => {
    const cached = { certificate: { id: VALID_UUID }, on_chain: {}, meter_proof: null }
    vi.mocked(getCachedCert).mockResolvedValue(cached)
    const res = await GET(makeRequest(VALID_UUID, { botToken: BOT_TOKEN }))
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.certificate.id).toBe(VALID_UUID)
    expect(res.headers.get('X-Cache')).toBe('HIT')
    expect(normalizeVerifyBody(body)).toMatchInlineSnapshot()
  })

  it('accepts a 64-char hex hash as id', async () => {
    const from = makeDb(null, null)
    vi.mocked(createAnonClient).mockReturnValue({ from } as never)
    const res = await GET(makeRequest(VALID_HASH, { botToken: BOT_TOKEN }))
    expect(res.status).toBe(404)
    expect(await res.json()).toMatchInlineSnapshot()
  })

  describe('correlation ID propagation', () => {
    const UUID_RE =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

    it('echoes an explicit x-correlation-id header back on the response', async () => {
      const correlationId = 'b2c3d4e5-f6a7-4890-bcde-f12345678901'
      const from = makeDb(null, null)
      vi.mocked(createAnonClient).mockReturnValue({ from } as never)
      const res = await GET(
        makeRequest(VALID_UUID, { botToken: BOT_TOKEN, correlationId })
      )
      expect(res.headers.get('X-Correlation-Id')).toBe(correlationId)
    })

    it('generates a UUID correlation ID when the header is absent', async () => {
      const from = makeDb(null, null)
      vi.mocked(createAnonClient).mockReturnValue({ from } as never)
      const res = await GET(makeRequest(VALID_UUID, { botToken: BOT_TOKEN }))
      const header = res.headers.get('X-Correlation-Id')
      expect(header).toBeTruthy()
      expect(header).toMatch(UUID_RE)
    })

    it('includes the correlation ID header on 400 error responses', async () => {
      const correlationId = 'c3d4e5f6-a7b8-4901-cdef-234567890123'
      const res = await GET(
        makeRequest(null, { botToken: BOT_TOKEN, correlationId })
      )
      expect(res.status).toBe(400)
      expect(res.headers.get('X-Correlation-Id')).toBe(correlationId)
    })

    it('includes the correlation ID header on 404 error responses', async () => {
      const correlationId = 'd4e5f6a7-b8c9-4012-def0-345678901234'
      const from = makeDb(null, null)
      vi.mocked(createAnonClient).mockReturnValue({ from } as never)
      const res = await GET(
        makeRequest(VALID_UUID, { botToken: BOT_TOKEN, correlationId })
      )
      expect(res.status).toBe(404)
      expect(res.headers.get('X-Correlation-Id')).toBe(correlationId)
    })

    it('generates a UUID correlation ID on error responses without the header', async () => {
      const res = await GET(makeRequest(null, { botToken: BOT_TOKEN }))
      expect(res.status).toBe(400)
      const header = res.headers.get('X-Correlation-Id')
      expect(header).toBeTruthy()
      expect(header).toMatch(UUID_RE)
    })
  })
})
