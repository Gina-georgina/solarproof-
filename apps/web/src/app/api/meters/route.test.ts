import { describe, it, expect, vi, beforeEach } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireAuth: vi.fn().mockResolvedValue({ user: { id: 'user-1' }, cooperativeId: 'coop-1', accessToken: 'tok' }),
  isAuthError: vi.fn().mockReturnValue(false),
}))

vi.mock('@/lib/cooperative-rbac', () => ({ requireRole: vi.fn().mockResolvedValue(null) }))

import { createServiceClient } from '@/lib/supabase'
import { GET, POST } from '@/app/api/meters/route'
import { requireAuth } from '@/lib/auth'
import { requireRole } from '@/lib/cooperative-rbac'
import { NextResponse } from 'next/server'

function makeGetRequest() {
  return {
    headers: { get: (_: string) => null },
    nextUrl: { searchParams: new URLSearchParams() },
  } as unknown as Parameters<typeof GET>[0]
}

function mockDbGet(data: unknown[], error: unknown = null) {
  vi.mocked(createServiceClient).mockReturnValue({
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          order: vi.fn().mockResolvedValue({ data, error }),
        }),
      }),
    }),
  } as unknown as ReturnType<typeof createServiceClient>)
}

function makeRequest(body: unknown) {
  return {
    json: () => Promise.resolve(body),
    headers: { get: (_: string) => null },
  } as unknown as Parameters<typeof POST>[0]
}

const VALID_BODY = {
  name: 'Solar Panel A',
  serial_number: 'SN-001',
  pubkey_hex: 'a'.repeat(64),
}

// Normalize volatile fields (generated IDs, API keys) so inline snapshots stay stable.
function normalizeMeterResponse(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(normalizeMeterResponse)
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {}
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      if (key === 'id' || key === 'meter_id') out[key] = '<meter-id>'
      else if (key === 'api_key' || key === 'apiKey') out[key] = '<api-key>'
      else out[key] = normalizeMeterResponse(val)
    }
    return out
  }
  return value
}

function mockDb({
  existing = null as unknown,
  accountType = 'cooperative',
  plan = 'paid',
  meterCount = 0,
  insertData = { id: 'meter-1', ...VALID_BODY, active: true }
} = {}) {
  const maybeSingle = vi.fn().mockResolvedValue({ data: existing })
  const insertSingle = vi.fn().mockResolvedValue({ data: insertData, error: null })

  vi.mocked(createServiceClient).mockReturnValue({
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockImplementation((_fields, options) => {
        if (options?.count) return Promise.resolve({ count: meterCount, error: null })
        return {
          eq: vi.fn().mockReturnValue({
            maybeSingle: vi.fn().mockResolvedValue({ data: existing }),
            single: vi.fn().mockResolvedValue({ data: { account_type: accountType, plan }, error: null }),
          }),
        }
      }),
      insert: vi.fn().mockReturnValue({
        select: vi.fn().mockReturnValue({ single: insertSingle }),
      }),
    }),
  } as unknown as ReturnType<typeof createServiceClient>)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAuth).mockResolvedValue({ user: { id: 'user-1' }, cooperativeId: 'coop-1', accessToken: 'tok' })
})

describe('POST /api/meters', () => {
  it('returns 403 and registers nothing when the caller is a viewer (#801)', async () => {
    mockDb()
    vi.mocked(requireRole).mockResolvedValueOnce(
      NextResponse.json({ error: 'Insufficient permissions', code: 'FORBIDDEN' }, { status: 403 })
    )
    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(403)
    expect(createServiceClient).not.toHaveBeenCalled()
    expect(requireRole).toHaveBeenCalledWith(expect.objectContaining({ cooperativeId: 'coop-1' }), ['admin'])
  })

  it('returns 400 when name is missing', async () => {
    mockDb()
    const { name: _, ...body } = VALID_BODY
    const res = await POST(makeRequest(body))
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json).toMatchInlineSnapshot(`
      {
        "error": "name is required",
      }
    `)
  })

  it('returns 409 when pubkey already exists', async () => {
    mockDb({ existing: { id: 'existing-meter' } })
    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.error).toMatch(/already exists/i)
    expect(json).toMatchInlineSnapshot(`
      {
        "error": "A meter with this public key already exists",
      }
    `)
  })

  it('returns 409 when pubkey is already registered by a different cooperative', async () => {
    mockDb({ existing: { id: 'other-coop-meter', cooperative_id: 'coop-2' } })
    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.error).toMatch(/already exists/i)
    expect(json.error).toMatch(/pubkey|public key/i)
  })

  it('returns 409 when insert fails with a unique violation', async () => {
    const insertSingle = vi.fn().mockResolvedValue({
      data: null,
      error: { code: '23505', message: 'duplicate key value violates unique constraint "meters_pubkey_hex_key"' },
    })
    vi.mocked(createServiceClient).mockReturnValue({
      from: vi.fn().mockReturnValue({
        select: vi.fn().mockImplementation((_fields, options) => {
          if (options?.count) return Promise.resolve({ count: 0, error: null })
          return {
            eq: vi.fn().mockReturnValue({
              maybeSingle: vi.fn().mockResolvedValue({ data: null }),
              single: vi.fn().mockResolvedValue({ data: { account_type: 'cooperative' }, error: null }),
            }),
          }
        }),
        insert: vi.fn().mockReturnValue({
          select: vi.fn().mockReturnValue({ single: insertSingle }),
        }),
      }),
    } as unknown as ReturnType<typeof createServiceClient>)

    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(409)
    const json = await res.json()
    expect(json.error).toMatch(/already exists/i)
  })

  it('returns 201 when meter is registered successfully', async () => {
    mockDb()
    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(201)
    const json = await res.json()
    expect(normalizeMeterResponse(json)).toMatchInlineSnapshot(`
      {
        "active": true,
        "id": "<meter-id>",
        "name": "Solar Panel A",
        "pubkey_hex": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "serial_number": "SN-001",
      }
    `)
  })

  it('returns 403 when individual account limit is reached', async () => {
    mockDb({ accountType: 'individual', meterCount: 1 })
    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json).toMatchInlineSnapshot(`
      {
        "error": "Individual accounts are limited to 1 meter",
      }
    `)
  })

  it('returns 403 when free plan meter limit is reached', async () => {
    mockDb({ accountType: 'cooperative', plan: 'free', meterCount: 1 })
    const res = await POST(makeRequest(VALID_BODY))
    expect(res.status).toBe(403)
    const json = await res.json()
    expect(json).toMatchInlineSnapshot(`
      {
        "error": "Free plan is limited to 1 meter. Upgrade to add more.",
      }
    `)
  })

  it('returns 400 when pubkey_hex is wrong length', async () => {
    mockDb()
    const res = await POST(makeRequest({ ...VALID_BODY, pubkey_hex: 'short' }))
    expect(res.status).toBe(400)
    const json = await res.json()
    expect(json).toMatchInlineSnapshot(`
      {
        "error": "pubkey_hex must be 64 hex characters",
      }
    `)
  })
})

describe('GET /api/meters', () => {
  it('returns 200 with meters list', async () => {
    mockDbGet([{ id: 'meter-1', serial_number: 'SN-001' }])
    const res = await GET(makeGetRequest())
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(Array.isArray(body)).toBe(true)
    expect(normalizeMeterResponse(body)).toMatchInlineSnapshot(`
      [
        {
          "id": "<meter-id>",
          "serial_number": "SN-001",
        },
      ]
    `)
  })

  it('returns 500 when DB errors', async () => {
    mockDbGet([], { message: 'db failure' })
    const res = await GET(makeGetRequest())
    expect(res.status).toBe(500)
    const body = await res.json()
    expect(body.error).toBe('db failure')
    expect(body).toMatchInlineSnapshot(`
      {
        "error": "db failure",
      }
    `)
  })
})
