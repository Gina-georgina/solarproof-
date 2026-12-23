/**
 * Cooperative membership roles and invitation helpers (#801).
 *
 * Roles:
 *   admin  - full access (register meters, retire certificates, manage invites)
 *   viewer - read-only
 *
 * Roles are stored in `cooperative_members`, not in JWT claims. A user who has
 * no membership row for their active cooperative is the legacy sole operator
 * (accounts created before invitations existed) and is treated as `admin`.
 */
import { createHash, randomBytes } from 'node:crypto'
import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'

export type CooperativeRole = 'admin' | 'viewer'

export const COOPERATIVE_ROLES: readonly CooperativeRole[] = ['admin', 'viewer']

/** Invitation tokens are valid for 48 hours. */
export const INVITE_TTL_MS = 48 * 60 * 60 * 1000

export function isCooperativeRole(value: unknown): value is CooperativeRole {
  return value === 'admin' || value === 'viewer'
}

/**
 * Resolve a user's role in a cooperative.
 * No membership row => legacy sole operator => admin.
 * An unreadable membership (DB error) fails closed to `viewer`.
 */
export async function getMemberRole(cooperativeId: string, userId: string): Promise<CooperativeRole> {
  // Service role required (justified): membership rows are not readable by
  // user-scoped clients (RLS on, no policies). See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()
  const { data, error } = await db
    .from('cooperative_members')
    .select('role')
    .eq('cooperative_id', cooperativeId)
    .eq('user_id', userId)
    .maybeSingle()

  if (error) return 'viewer'
  if (!data) return 'admin'
  return isCooperativeRole(data.role) ? data.role : 'viewer'
}

/**
 * Guard for mutating endpoints. Returns a 403 response when the caller's role
 * is not in `allowed`, otherwise `null`.
 */
export async function requireRole(
  auth: { cooperativeId: string; user: { id: string } },
  allowed: readonly CooperativeRole[]
): Promise<NextResponse | null> {
  const role = await getMemberRole(auth.cooperativeId, auth.user.id)
  if (allowed.includes(role)) return null
  return NextResponse.json(
    {
      error: 'Insufficient permissions: this action requires the admin role',
      code: 'FORBIDDEN',
      required_role: allowed[0],
      role,
    },
    { status: 403 }
  )
}

/** Generate a URL-safe single-use invitation token (256 bits). */
export function generateInviteToken(): string {
  return randomBytes(32).toString('base64url')
}

/** SHA-256 hex digest used to store/look up a token without keeping it. */
export function hashInviteToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

export type InvitationStatus = 'pending' | 'accepted' | 'revoked' | 'expired'

export function invitationStatus(
  row: { accepted_at: string | null; revoked_at: string | null; expires_at: string },
  now: number = Date.now()
): InvitationStatus {
  if (row.accepted_at) return 'accepted'
  if (row.revoked_at) return 'revoked'
  if (new Date(row.expires_at).getTime() <= now) return 'expired'
  return 'pending'
}

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase()
}

export function buildInviteUrl(token: string): string {
  const base = (process.env.NEXT_PUBLIC_APP_URL ?? 'http://localhost:3000').replace(/\/$/, '')
  return `${base}/invite?token=${encodeURIComponent(token)}`
}
