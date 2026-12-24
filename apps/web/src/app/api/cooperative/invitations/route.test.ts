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
vi.mock('@/lib/audit', () => ({ auditLog: vi.fn().mockResolvedValue(undefined) }))

import { createServiceClient } from '@/lib/supabase'
import { requireAuth } from '@/lib/auth'
import { requireRole } from '@/lib/cooperative-rbac'
import { GET } from './route'
import { DELETE } from './[id]/route'

const INV_ID = '11111111-1111-4111-8111-111111111111'
const FUTURE = new Date(Date.now() + 3600_000).toISOString()
const PAST = new Date(Date.now() - 3600_000).toISOString()

function req() {
  return { headers: new Headers() } as unknown as Parameters<typeof GET>[0]
}
const params = (id: string = INV_ID) => ({ params: Promise.resolve({ id }) })

function useDb(tables: Parameters<typeof createSupabaseDouble>[0]) {
  const double = createSupabaseDouble(tables)
  vi.mocked(createServiceClient).mockReturnValue(double.db as unknown as ReturnType<typeof createServiceClient>)
  return double
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(requireAuth).mockResolvedValue({
    user: { id: 'admin-1' }, cooperativeId: 'coop-1', cooperativeIds: ['coop-1'], accessToken: 'tok',
  })
  vi.mocked(requireRole).mockResolvedValue(null)
})

describe('GET /api/cooperative/invitations (#801)', () => {
  it('returns 403 for viewers', async () => {
    vi.mocked(requireRole).mockResolvedValue(NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 }))
    expect((await GET(req())).status).toBe(403)
    expect(createServiceClient).not.toHaveBeenCalled()
  })

  it('lists invitations scoped to the caller\'s cooperative with derived status and no token hash', async () => {
    const { callsFor } = useDb({
      cooperative_invitations: {
        select: {
          data: [
            { id: 'a', email: 'a@x.co', role: 'viewer', expires_at: FUTURE, accepted_at: null, revoked_at: null, created_at: PAST },
            { id: 'b', email: 'b@x.co', role: 'admin', expires_at: PAST, accepted_at: null, revoked_at: null, created_at: PAST },
            { id: 'c', email: 'c@x.co', role: 'viewer', expires_at: FUTURE, accepted_at: PAST, revoked_at: null, created_at: PAST },
            { id: 'd', email: 'd@x.co', role: 'viewer', expires_at: FUTURE, accepted_at: null, revoked_at: PAST, created_at: PAST },
          ],
          error: null,
        },
      },
    })
    const res = await GET(req())
    expect(res.status).toBe(200)
    const { invitations } = await res.json()
    expect(invitations.map((i: { status: string }) => i.status)).toEqual(['pending', 'expired', 'accepted', 'revoked'])
    expect(JSON.stringify(invitations)).not.toContain('token_hash')
    expect(callsFor('cooperative_invitations', 'select', 'eq')[0].args).toEqual(['cooperative_id', 'coop-1'])
    // The selected columns must not include the token hash.
    expect(String(callsFor('cooperative_invitations', 'select', 'select')[0].args[0])).not.toContain('token_hash')
  })

  it('returns 500 when the query fails', async () => {
    useDb({ cooperative_invitations: { select: { data: null, error: { message: 'db' } } } })
    expect((await GET(req())).status).toBe(500)
  })
})

describe('DELETE /api/cooperative/invitations/:id (#801)', () => {
  const pending = { id: INV_ID, email: 'a@x.co', accepted_at: null, revoked_at: null, expires_at: FUTURE }

  it('returns 403 for viewers', async () => {
    vi.mocked(requireRole).mockResolvedValue(NextResponse.json({ error: 'Insufficient permissions' }, { status: 403 }))
    expect((await DELETE(req(), params())).status).toBe(403)
  })

  it('returns 400 for a non-UUID id', async () => {
    useDb({})
    expect((await DELETE(req(), params('nope'))).status).toBe(400)
  })

  it('returns 404 when the invitation is not in the caller\'s cooperative', async () => {
    const { callsFor } = useDb({ cooperative_invitations: { select: { data: null, error: null } } })
    expect((await DELETE(req(), params())).status).toBe(404)
    const eqs = callsFor('cooperative_invitations', 'select', 'eq').map((c) => c.args)
    expect(eqs).toContainEqual(['cooperative_id', 'coop-1'])
  })

  it('revokes a pending invitation', async () => {
    const { callsFor } = useDb({
      cooperative_invitations: { select: { data: pending, error: null }, update: { error: null } },
    })
    const res = await DELETE(req(), params())
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ id: INV_ID, status: 'revoked' })
    const [update] = callsFor('cooperative_invitations', 'update', 'update')
    expect(update.args[0]).toHaveProperty('revoked_at')
  })

  it('refuses to revoke an accepted invitation (409)', async () => {
    useDb({ cooperative_invitations: { select: { data: { ...pending, accepted_at: PAST }, error: null } } })
    expect((await DELETE(req(), params())).status).toBe(409)
  })

  it('is idempotent for an already revoked invitation and does not write', async () => {
    const { callsFor } = useDb({ cooperative_invitations: { select: { data: { ...pending, revoked_at: PAST }, error: null } } })
    const res = await DELETE(req(), params())
    expect(res.status).toBe(200)
    expect(callsFor('cooperative_invitations', 'update')).toHaveLength(0)
  })

  it('returns 500 when the update fails', async () => {
    useDb({ cooperative_invitations: { select: { data: pending, error: null }, update: { error: { message: 'db' } } } })
    expect((await DELETE(req(), params())).status).toBe(500)
  })
})
