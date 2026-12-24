import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@/lib/supabase', () => ({ createServiceClient: vi.fn() }))

import { createServiceClient } from '@/lib/supabase'
import {
  INVITE_TTL_MS,
  buildInviteUrl,
  generateInviteToken,
  getMemberRole,
  hashInviteToken,
  invitationStatus,
  isCooperativeRole,
  normalizeEmail,
  requireRole,
} from '@/lib/cooperative-rbac'

function mockMember(result: { data: unknown; error: unknown }) {
  vi.mocked(createServiceClient).mockReturnValue({
    from: vi.fn().mockReturnValue({
      select: vi.fn().mockReturnValue({
        eq: vi.fn().mockReturnValue({
          eq: vi.fn().mockReturnValue({ maybeSingle: vi.fn().mockResolvedValue(result) }),
        }),
      }),
    }),
  } as unknown as ReturnType<typeof createServiceClient>)
}

describe('cooperative roles (#801)', () => {
  beforeEach(() => vi.clearAllMocks())

  it('treats a user with no membership row as the legacy sole operator (admin)', async () => {
    mockMember({ data: null, error: null })
    expect(await getMemberRole('coop-1', 'user-1')).toBe('admin')
  })

  it('returns the stored role', async () => {
    mockMember({ data: { role: 'viewer' }, error: null })
    expect(await getMemberRole('coop-1', 'user-1')).toBe('viewer')
    mockMember({ data: { role: 'admin' }, error: null })
    expect(await getMemberRole('coop-1', 'user-1')).toBe('admin')
  })

  it('fails closed to viewer on a database error or an unknown stored role', async () => {
    mockMember({ data: null, error: { message: 'db down' } })
    expect(await getMemberRole('coop-1', 'user-1')).toBe('viewer')
    mockMember({ data: { role: 'superuser' }, error: null })
    expect(await getMemberRole('coop-1', 'user-1')).toBe('viewer')
  })

  it('requireRole lets admins through and blocks viewers with 403', async () => {
    const auth = { cooperativeId: 'coop-1', user: { id: 'user-1' } }

    mockMember({ data: { role: 'admin' }, error: null })
    expect(await requireRole(auth, ['admin'])).toBeNull()

    mockMember({ data: { role: 'viewer' }, error: null })
    const blocked = await requireRole(auth, ['admin'])
    expect(blocked?.status).toBe(403)
    expect(await blocked?.json()).toMatchObject({ code: 'FORBIDDEN', required_role: 'admin', role: 'viewer' })
  })

  it('isCooperativeRole accepts only admin/viewer', () => {
    expect(isCooperativeRole('admin')).toBe(true)
    expect(isCooperativeRole('viewer')).toBe(true)
    expect(isCooperativeRole('owner')).toBe(false)
    expect(isCooperativeRole(undefined)).toBe(false)
  })
})

describe('invitation tokens (#801)', () => {
  it('generates unique URL-safe tokens with 256 bits of entropy', () => {
    const a = generateInviteToken()
    const b = generateInviteToken()
    expect(a).not.toBe(b)
    expect(a).toMatch(/^[A-Za-z0-9_-]{43}$/)
  })

  it('hashes deterministically with SHA-256 and never returns the token', () => {
    const token = generateInviteToken()
    const hash = hashInviteToken(token)
    expect(hash).toMatch(/^[0-9a-f]{64}$/)
    expect(hash).toBe(hashInviteToken(token))
    expect(hash).not.toContain(token)
  })

  it('expires after exactly 48 hours', () => {
    expect(INVITE_TTL_MS).toBe(48 * 60 * 60 * 1000)
  })

  it('normalizes emails', () => {
    expect(normalizeEmail('  Alice@Example.COM ')).toBe('alice@example.com')
  })

  describe('invitationStatus', () => {
    const now = Date.parse('2026-07-03T12:00:00Z')
    const future = '2026-07-04T12:00:00Z'
    const past = '2026-07-02T12:00:00Z'

    it('derives pending / accepted / revoked / expired', () => {
      expect(invitationStatus({ accepted_at: null, revoked_at: null, expires_at: future }, now)).toBe('pending')
      expect(invitationStatus({ accepted_at: '2026-07-03T00:00:00Z', revoked_at: null, expires_at: future }, now)).toBe('accepted')
      expect(invitationStatus({ accepted_at: null, revoked_at: '2026-07-03T00:00:00Z', expires_at: future }, now)).toBe('revoked')
      expect(invitationStatus({ accepted_at: null, revoked_at: null, expires_at: past }, now)).toBe('expired')
    })

    it('is expired exactly at the expiry instant', () => {
      expect(invitationStatus({ accepted_at: null, revoked_at: null, expires_at: '2026-07-03T12:00:00Z' }, now)).toBe('expired')
    })

    it('accepted wins over expired, revoked wins over expired', () => {
      expect(invitationStatus({ accepted_at: '2026-07-01T00:00:00Z', revoked_at: null, expires_at: past }, now)).toBe('accepted')
      expect(invitationStatus({ accepted_at: null, revoked_at: '2026-07-01T00:00:00Z', expires_at: past }, now)).toBe('revoked')
    })
  })

  describe('buildInviteUrl', () => {
    const OLD = process.env.NEXT_PUBLIC_APP_URL
    afterEach(() => {
      if (OLD === undefined) delete process.env.NEXT_PUBLIC_APP_URL
      else process.env.NEXT_PUBLIC_APP_URL = OLD
    })

    it('builds an /invite link and trims a trailing slash', () => {
      process.env.NEXT_PUBLIC_APP_URL = 'https://solarproof.app/'
      expect(buildInviteUrl('abc_DEF-123')).toBe('https://solarproof.app/invite?token=abc_DEF-123')
    })
  })
})
