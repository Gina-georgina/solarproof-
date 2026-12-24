import { describe, it, expect, vi, beforeEach } from 'vitest'
import { NextResponse } from 'next/server'
import { createSupabaseDouble } from '@/test-utils/supabase-chain'

vi.mock('@/lib/supabase', () => ({ createServiceClient: vi.fn() }))
vi.mock('@/lib/auth', () => ({
  requireAuth: vi.fn(),
  isAuthError: (v: unknown) => v instanceof NextResponse,
}))
vi.mock('@/lib/cooperative-rbac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/cooperative-rbac')>()),
  requireRole: vi.fn(),
}))
vi.mock('@/lib/email', () => ({ sendInvitationEmail: vi.fn().mockResolvedValue(undefined) }))
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn().mockResolvedValue(undefined) }))

import { createServiceClient } from '@/lib/supabase'
import { requireAuth } from '@/lib/auth'
import { requireRole, hashInviteToken, INVITE_TTL_MS } from '@/lib/cooperative-rbac'
import { sendInvitationEmail } from '@/lib/email'
import { POST } from './route'

function makeReq(body: unknown) {
  return { json: () => Promise.resolve(body), headers: new Headers() } as unknown as Parameters<typeof POST>[0]
}

function setup(insertResult: { data?: unknown; error?: unknown } = {
  data: { id: 'inv-1', email: 'new@example.com', role: 'viewer', expires_at: '2026-07-05T00:00:00Z' },
  error: null,
}) {
  const double = createSupabaseDouble({
    cooperative_invitations: { insert: insertResult, update: { error: null } },
    cooperatives: { select: { data: { name: 'Sunny Co-op' }, error: null } },
  })
  vi.mocked(createServiceClient).mockReturnValue(double.db as unknown as ReturnType<typeof createServiceClient>)
  return double
}

describe('POST /api/cooperative/invite (#801)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(requireAuth).mockResolvedValue({
      user: { id: 'admin-1' }, cooperativeId: 'coop-1', cooperativeIds: ['coop-1'], accessToken: 'tok',
    })
    vi.mocked(requireRole).mockResolvedValue(null)
    process.env.NEXT_PUBLIC_APP_URL = 'https://solarproof.app'
  })

  it('returns 401 when unauthenticated', async () => {
    vi.mocked(requireAuth).mockResolvedValue(NextResponse.json({ error: 'Missing Authorization header' }, { status: 401 }))
    const res = await POST(makeReq({ email: 'new@example.com' }))
    expect(res.status).toBe(401)
  })

  it('returns 403 for viewers and creates nothing', async () => {
    vi.mocked(requireRole).mockResolvedValue(NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 }))
    const res = await POST(makeReq({ email: 'new@example.com' }))
    expect(res.status).toBe(403)
    expect(createServiceClient).not.toHaveBeenCalled()
    expect(requireRole).toHaveBeenCalledWith(expect.objectContaining({ cooperativeId: 'coop-1' }), ['admin'])
  })

  it.each([
    [{}],
    [{ email: 'not-an-email' }],
    [{ email: 'a@b.co', role: 'owner' }],
    [{ email: 5 }],
  ])('returns 400 for invalid body %j', async (body) => {
    setup()
    const res = await POST(makeReq(body))
    expect(res.status).toBe(400)
  })

  it('returns 400 when the body is not JSON', async () => {
    setup()
    const req = { json: () => Promise.reject(new Error('bad')), headers: new Headers() } as unknown as Parameters<typeof POST>[0]
    expect((await POST(req)).status).toBe(400)
  })

  it('creates a 48-hour invitation, stores only the token hash and defaults the role to viewer', async () => {
    const { callsFor } = setup()
    const before = Date.now()
    const res = await POST(makeReq({ email: '  New@Example.com ' }))
    expect(res.status).toBe(201)

    const body = await res.json()
    const [insertCall] = callsFor('cooperative_invitations', 'insert', 'insert')
    const row = insertCall.args[0] as Record<string, string>

    expect(row.email).toBe('new@example.com')
    expect(row.role).toBe('viewer')
    expect(row.cooperative_id).toBe('coop-1')
    expect(row.invited_by).toBe('admin-1')

    // Expires 48h after creation.
    const expiresIn = new Date(row.expires_at).getTime() - before
    expect(expiresIn).toBeGreaterThan(INVITE_TTL_MS - 5_000)
    expect(expiresIn).toBeLessThan(INVITE_TTL_MS + 5_000)

    // Link carries the raw token; the DB only has its hash.
    const token = new URL(body.invite_url).searchParams.get('token') as string
    expect(body.invite_url.startsWith('https://solarproof.app/invite?token=')).toBe(true)
    expect(row.token_hash).toBe(hashInviteToken(token))
    expect(JSON.stringify(row)).not.toContain(token)
    expect(body).toMatchObject({ id: 'inv-1', role: 'viewer' })
  })

  it('accepts the admin role and emails the invitee', async () => {
    const { callsFor } = setup({
      data: { id: 'inv-2', email: 'boss@example.com', role: 'admin', expires_at: '2026-07-05T00:00:00Z' },
      error: null,
    })
    const res = await POST(makeReq({ email: 'boss@example.com', role: 'admin' }))
    expect(res.status).toBe(201)
    expect((callsFor('cooperative_invitations', 'insert', 'insert')[0].args[0] as { role: string }).role).toBe('admin')
    expect(sendInvitationEmail).toHaveBeenCalledWith(
      'boss@example.com',
      expect.objectContaining({ cooperative_name: 'Sunny Co-op', role: 'admin' })
    )
  })

  it('revokes an expired, never-accepted invitation for the same email before inserting', async () => {
    const { callsFor } = setup()
    await POST(makeReq({ email: 'new@example.com' }))
    const updates = callsFor('cooperative_invitations', 'update')
    expect(updates.some((c) => c.method === 'lte' && c.args[0] === 'expires_at')).toBe(true)
  })

  it('returns 409 when a pending invitation already exists', async () => {
    setup({ data: null, error: { code: '23505', message: 'duplicate key' } })
    const res = await POST(makeReq({ email: 'new@example.com' }))
    expect(res.status).toBe(409)
  })

  it('returns 500 on other database errors', async () => {
    setup({ data: null, error: { code: 'XX000', message: 'boom' } })
    expect((await POST(makeReq({ email: 'new@example.com' }))).status).toBe(500)
  })

  it('still succeeds when sending the email fails (best-effort)', async () => {
    setup()
    vi.mocked(sendInvitationEmail).mockRejectedValueOnce(new Error('resend down'))
    const res = await POST(makeReq({ email: 'new@example.com' }))
    expect(res.status).toBe(201)
    expect((await res.json()).invite_url).toContain('/invite?token=')
  })
})
