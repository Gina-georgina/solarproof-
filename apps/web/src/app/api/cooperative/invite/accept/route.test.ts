import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createSupabaseDouble, type TableResults } from '@/test-utils/supabase-chain'

vi.mock('@/lib/supabase', () => ({ createServiceClient: vi.fn(), createUserClient: vi.fn() }))

import { createServiceClient, createUserClient } from '@/lib/supabase'
import { hashInviteToken } from '@/lib/cooperative-rbac'
import { POST } from './route'

const TOKEN = 'x'.repeat(43)
const FUTURE = new Date(Date.now() + 24 * 3600 * 1000).toISOString()
const PAST = new Date(Date.now() - 1000).toISOString()

const baseInvitation = {
  id: 'inv-1',
  cooperative_id: 'coop-1',
  email: 'invitee@example.com',
  role: 'viewer',
  accepted_at: null,
  revoked_at: null,
  expires_at: FUTURE,
}

function makeReq(body: unknown, headers: Record<string, string> = {}) {
  return {
    json: () => Promise.resolve(body),
    headers: new Headers(headers),
    cookies: { get: () => undefined },
  } as unknown as Parameters<typeof POST>[0]
}

function setup(opts: {
  invitation?: Record<string, unknown> | null
  claim?: { data: unknown; error?: unknown }
  member?: Record<string, unknown> | null
  memberUpsert?: { error: unknown }
} = {}) {
  const tables: Record<string, TableResults> = {
    cooperative_invitations: {
      select: { data: opts.invitation === undefined ? baseInvitation : opts.invitation, error: null },
      update: opts.claim ?? { data: { id: 'inv-1' }, error: null },
    },
    cooperative_members: {
      select: { data: opts.member ?? null, error: null },
      upsert: opts.memberUpsert ?? { error: null },
    },
  }
  const double = createSupabaseDouble(tables)
  double.db.auth.admin.createUser.mockResolvedValue({ data: { user: { id: 'new-user-1' } }, error: null })
  double.db.auth.admin.getUserById.mockResolvedValue({
    data: { user: { id: 'user-9', app_metadata: { cooperative_id: 'other-coop', cooperative_ids: ['other-coop'] } } },
    error: null,
  })
  double.db.auth.admin.updateUserById.mockResolvedValue({ data: {}, error: null })
  vi.mocked(createServiceClient).mockReturnValue(double.db as unknown as ReturnType<typeof createServiceClient>)
  return double
}

describe('POST /api/cooperative/invite/accept (#801)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('returns 400 for a malformed body', async () => {
    setup()
    expect((await POST(makeReq({}))).status).toBe(400)
    expect((await POST(makeReq({ token: 'short' }))).status).toBe(400)
  })

  it('looks the invitation up by token hash and returns 404 when unknown', async () => {
    const { callsFor } = setup({ invitation: null })
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(404)
    const eqCall = callsFor('cooperative_invitations', 'select', 'eq')[0]
    expect(eqCall.args).toEqual(['token_hash', hashInviteToken(TOKEN)])
  })

  it('returns 410 for an expired invitation (older than 48 hours)', async () => {
    const { db } = setup({ invitation: { ...baseInvitation, expires_at: PAST } })
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(410)
    expect((await res.json()).error).toMatch(/expired/i)
    expect(db.auth.admin.createUser).not.toHaveBeenCalled()
  })

  it('returns 410 for a revoked invitation', async () => {
    const { db } = setup({ invitation: { ...baseInvitation, revoked_at: PAST } })
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(410)
    expect(db.auth.admin.createUser).not.toHaveBeenCalled()
  })

  it('returns 409 for an already accepted invitation (single use)', async () => {
    setup({ invitation: { ...baseInvitation, accepted_at: PAST } })
    expect((await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))).status).toBe(409)
  })

  it('requires a password when registering a new account', async () => {
    const { db } = setup()
    const res = await POST(makeReq({ token: TOKEN }))
    expect(res.status).toBe(400)
    expect(db.auth.admin.createUser).not.toHaveBeenCalled()
  })

  it('registers a new account linked to the cooperative with the invited role', async () => {
    const { db, callsFor } = setup()
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({
      cooperative_id: 'coop-1', email: 'invitee@example.com', role: 'viewer', created_account: true,
    })

    const createArg = db.auth.admin.createUser.mock.calls[0][0]
    expect(createArg).toMatchObject({ email: 'invitee@example.com', email_confirm: true })
    expect(createArg.app_metadata).toEqual({ cooperative_id: 'coop-1', cooperative_ids: ['coop-1'] })
    // Must never grant the platform-wide super-user role via app_metadata.
    expect(createArg.app_metadata).not.toHaveProperty('role')

    const [upsert] = callsFor('cooperative_members', 'upsert', 'upsert')
    expect(upsert.args[0]).toEqual({ cooperative_id: 'coop-1', user_id: 'new-user-1', role: 'viewer' })
  })

  it('consumes the token atomically (only unaccepted, unrevoked, unexpired rows)', async () => {
    const { callsFor } = setup()
    await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    const claim = callsFor('cooperative_invitations', 'update')
    expect(claim.some((c) => c.method === 'is' && c.args[0] === 'accepted_at')).toBe(true)
    expect(claim.some((c) => c.method === 'is' && c.args[0] === 'revoked_at')).toBe(true)
    expect(claim.some((c) => c.method === 'gt' && c.args[0] === 'expires_at')).toBe(true)
  })

  it('returns 409 when a concurrent request already consumed the token', async () => {
    const { db } = setup({ claim: { data: null, error: null } })
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(409)
    expect(db.auth.admin.createUser).not.toHaveBeenCalled()
  })

  it('releases the token and returns 409 when the email already has an account', async () => {
    const { db, callsFor } = setup()
    db.auth.admin.createUser.mockResolvedValue({ data: { user: null }, error: { message: 'User already registered' } })
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(409)
    // Second update on invitations un-claims the token (accepted_at -> null).
    const updates = callsFor('cooperative_invitations', 'update', 'update')
    expect(updates.at(-1)?.args[0]).toEqual({ accepted_at: null })
  })

  it('releases the token when recording the membership fails', async () => {
    const { callsFor } = setup({ memberUpsert: { error: { message: 'db' } } })
    const res = await POST(makeReq({ token: TOKEN, password: 'correct-horse' }))
    expect(res.status).toBe(500)
    expect(callsFor('cooperative_invitations', 'update', 'update').at(-1)?.args[0]).toEqual({ accepted_at: null })
  })

  describe('with an existing signed-in account', () => {
    function signedInAs(email: string | undefined) {
      vi.mocked(createUserClient).mockReturnValue({
        auth: { getUser: vi.fn().mockResolvedValue({ data: { user: email ? { id: 'user-9', email } : null }, error: email ? null : { message: 'bad' } }) },
      } as unknown as ReturnType<typeof createUserClient>)
    }
    const authed = { authorization: 'Bearer user-access-token' }

    it('returns 401 for an invalid session', async () => {
      setup()
      signedInAs(undefined)
      expect((await POST(makeReq({ token: TOKEN }, authed))).status).toBe(401)
    })

    it('returns 403 when the account email differs from the invited email', async () => {
      const { db } = setup()
      signedInAs('someone-else@example.com')
      const res = await POST(makeReq({ token: TOKEN }, authed))
      expect(res.status).toBe(403)
      expect(db.auth.admin.updateUserById).not.toHaveBeenCalled()
    })

    it('links the account (case-insensitive email match) without needing a password', async () => {
      const { db, callsFor } = setup({ invitation: { ...baseInvitation, role: 'admin' } })
      signedInAs('Invitee@Example.com')
      const res = await POST(makeReq({ token: TOKEN }, authed))
      expect(res.status).toBe(200)
      expect(await res.json()).toMatchObject({ role: 'admin', created_account: false })
      expect(db.auth.admin.createUser).not.toHaveBeenCalled()

      const update = db.auth.admin.updateUserById.mock.calls[0]
      expect(update[0]).toBe('user-9')
      // Keeps the active cooperative, adds the new one to the list.
      expect(update[1].app_metadata.cooperative_id).toBe('other-coop')
      expect(update[1].app_metadata.cooperative_ids).toEqual(['other-coop', 'coop-1'])
      expect(callsFor('cooperative_members', 'upsert', 'upsert')[0].args[0]).toMatchObject({ user_id: 'user-9', role: 'admin' })
    })

    it('never downgrades an existing admin to viewer', async () => {
      const { callsFor } = setup({ member: { role: 'admin' } })
      signedInAs('invitee@example.com')
      const res = await POST(makeReq({ token: TOKEN }, authed))
      expect((await res.json()).role).toBe('admin')
      expect(callsFor('cooperative_members', 'upsert', 'upsert')[0].args[0]).toMatchObject({ role: 'admin' })
    })
  })
})
