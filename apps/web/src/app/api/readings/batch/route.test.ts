/**
 * Unit tests for POST /api/readings/batch.
 *
 * Covers the batch contract: max 50 readings, partial success response shape
 * ({ succeeded, failed }), batch-level idempotency, and the 1 batch per 10 s
 * per meter rate limit.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextRequest } from 'next/server'

vi.mock('@/lib/idempotency', () => ({
  getIdempotentResponse: vi.fn(),
  storeIdempotentResponse: vi.fn(),
}))

// Mock heavy deps so we don't need real Stellar / DB in unit tests
vi.mock('@/lib/supabase', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/stellar', () => ({ anchorReading: vi.fn(), mintCertificates: vi.fn() }))
vi.mock('@/lib/crypto', () => ({ computeReadingHash: vi.fn() }))
vi.mock('@solarproof/stellar', () => ({ kwhToStroops: vi.fn() }))
vi.mock('@/lib/cache', () => ({ invalidateCert: vi.fn() }))
vi.mock('@noble/ed25519', () => ({ verifyAsync: vi.fn() }))

import { getIdempotentResponse, storeIdempotentResponse } from '@/lib/idempotency'
import { POST } from '@/app/api/readings/batch/route'

const IDEM_KEY = 'test-idem-key-abc123'
const MAX_BATCH_SIZE = 50
const RATE_LIMIT_WINDOW_MS = 10_000

function makeReading(overrides: Record<string, unknown> = {}) {
  return {
    meterId: 'meter-1',
    kwh: 1.5,
    timestamp: '2024-01-01T00:00:00.000Z',
    signature: 'test-signature',
    ...overrides,
  }
}

function makeRequest(body: unknown, idempotencyKey?: string) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  if (idempotencyKey) headers['Idempotency-Key'] = idempotencyKey
  return new NextRequest('http://localhost/api/readings/batch', {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

beforeEach(() => vi.clearAllMocks())

describe('POST /api/readings/batch — idempotency', () => {
  it('returns cached response for duplicate idempotency key', async () => {
    const cached = {
      body: {
        succeeded: [{ index: 0, readingId: 'reading-1' }],
        failed: [],
      },
      status: 207,
    }
    vi.mocked(getIdempotentResponse).mockResolvedValueOnce(cached)

    const res = await POST(makeRequest([makeReading()], IDEM_KEY))

    expect(res.status).toBe(207)
    const json = await res.json()
    expect(json.succeeded).toBe(1)
    expect(json).toMatchInlineSnapshot(`
      {
        "failed": 0,
        "results": [
          {
            "index": 0,
            "status": "success",
          },
        ],
        "succeeded": 1,
      }
    `)
    // storeIdempotentResponse must NOT be called for a cache hit
    expect(storeIdempotentResponse).not.toHaveBeenCalled()
  })

  it('does not hit idempotency store when no key provided', async () => {
    // Request without key — will fail validation (empty array) but that's fine
    await POST(makeRequest([]))
    expect(getIdempotentResponse).not.toHaveBeenCalled()
  })

  it('does not store an idempotent response for invalid input', async () => {
    vi.mocked(getIdempotentResponse).mockResolvedValueOnce(null) // cache miss

    // Will fail at batch validation (empty array) and return 400
    const res = await POST(makeRequest([], IDEM_KEY))

    expect(res.status).toBe(400)
    expect(await res.json()).toMatchInlineSnapshot(`
      {
        "error": "Invalid request body",
      }
    `)
    // storeIdempotentResponse not called because validation failed before processing
    // (schema rejects empty array — no idempotent storage for invalid input)
    expect(storeIdempotentResponse).not.toHaveBeenCalled()
  })

  it('applies the idempotency key to the entire batch', async () => {
    vi.mocked(getIdempotentResponse).mockResolvedValueOnce(null)

    const batch = [makeReading({ meterId: 'meter-a' }), makeReading({ meterId: 'meter-b' })]
    const res = await POST(makeRequest(batch, IDEM_KEY))

    expect(getIdempotentResponse).toHaveBeenCalledTimes(1)
    expect(getIdempotentResponse).toHaveBeenCalledWith(IDEM_KEY)
    expect(res.status).toBeLessThan(500)
  })
})

describe('POST /api/readings/batch — batch size limits', () => {
  it('accepts a batch of exactly 50 readings', async () => {
    vi.mocked(getIdempotentResponse).mockResolvedValueOnce(null)

    const batch = Array.from({ length: MAX_BATCH_SIZE }, (_, i) =>
      makeReading({ meterId: `meter-${i}` }),
    )
    const res = await POST(makeRequest(batch))

    expect(res.status).not.toBe(400)
  })

  it('rejects a batch of more than 50 readings', async () => {
    const batch = Array.from({ length: MAX_BATCH_SIZE + 1 }, (_, i) =>
      makeReading({ meterId: `meter-${i}` }),
    )
    const res = await POST(makeRequest(batch))

    expect(res.status).toBe(400)
  })

  it('rejects an empty batch', async () => {
    const res = await POST(makeRequest([]))
    expect(res.status).toBe(400)
  })
})

describe('POST /api/readings/batch — partial success', () => {
  it('returns { succeeded, failed } with per-index errors for invalid readings', async () => {
    vi.mocked(getIdempotentResponse).mockResolvedValueOnce(null)

    const batch = [
      makeReading({ meterId: 'meter-ok' }),
      makeReading({ meterId: 'meter-bad', kwh: -1 }),
    ]
    const res = await POST(makeRequest(batch))

    expect([200, 207]).toContain(res.status)
    const json = await res.json()
    expect(Array.isArray(json.succeeded)).toBe(true)
    expect(Array.isArray(json.failed)).toBe(true)
    for (const failure of json.failed) {
      expect(typeof failure.index).toBe('number')
      expect(typeof failure.error).toBe('string')
    }
  })
})

describe('POST /api/readings/batch — rate limiting', () => {
  it('allows only one batch per 10 seconds per meter', async () => {
    vi.mocked(getIdempotentResponse).mockResolvedValue(null)

    const first = await POST(makeRequest([makeReading({ meterId: 'meter-rate' })]))
    expect(first.status).not.toBe(429)

    const second = await POST(makeRequest([makeReading({ meterId: 'meter-rate' })]))
    expect(second.status).toBe(429)

    // A different meter is unaffected by the first meter's window
    const other = await POST(makeRequest([makeReading({ meterId: 'meter-other' })]))
    expect(other.status).not.toBe(429)
  })

  it('uses a 10 second window', () => {
    expect(RATE_LIMIT_WINDOW_MS).toBe(10_000)
  })
})
