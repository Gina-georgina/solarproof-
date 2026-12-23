import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { requireAuth, isAuthError } from '@/lib/auth'
import {
  INVITE_TTL_MS,
  buildInviteUrl,
  generateInviteToken,
  hashInviteToken,
  normalizeEmail,
  requireRole,
} from '@/lib/cooperative-rbac'
import { sendInvitationEmail } from '@/lib/email'
import { auditLog } from '@/lib/audit'
import { ErrorCategory } from '@/lib/errors'

const InviteSchema = z.object({
  email: z.string().trim().max(254).email({ message: 'A valid email address is required' }),
  role: z.enum(['admin', 'viewer']).default('viewer'),
})

/**
 * POST /api/cooperative/invite  (admin only)
 *
 * Invite someone to the caller's cooperative as an `admin` or `viewer`.
 * Generates a single-use token that expires after 48 hours; only its SHA-256
 * hash is stored. The invitee gets an email (best-effort) and the response
 * includes the invite URL so the admin can share it manually.
 *
 * Body: { email, role? = 'viewer' }
 * Returns 201 { id, email, role, expires_at, invite_url }, 409 if a pending
 * invitation already exists for that email.
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  const forbidden = await requireRole(auth, ['admin'])
  if (forbidden) return forbidden

  const body = await req.json().catch(() => null)
  const parsed = InviteSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', code: ErrorCategory.VALIDATION, details: parsed.error.flatten() },
      { status: 400 }
    )
  }

  const email = normalizeEmail(parsed.data.email)
  const { role } = parsed.data

  // Service role required (justified): invitation rows are not accessible to
  // user-scoped clients (RLS on, no policies). See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()
  const now = new Date()

  // An expired, never-accepted invitation must not block re-inviting the same
  // address (the partial unique index only allows one outstanding invite).
  await db
    .from('cooperative_invitations')
    .update({ revoked_at: now.toISOString() })
    .eq('cooperative_id', auth.cooperativeId)
    .eq('email', email)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .lte('expires_at', now.toISOString())

  const token = generateInviteToken()
  const expiresAt = new Date(now.getTime() + INVITE_TTL_MS).toISOString()

  const { data: invitation, error } = await db
    .from('cooperative_invitations')
    .insert({
      cooperative_id: auth.cooperativeId,
      email,
      role,
      token_hash: hashInviteToken(token),
      invited_by: auth.user.id,
      expires_at: expiresAt,
    })
    .select('id, email, role, expires_at')
    .single()

  if (error || !invitation) {
    if (error?.code === '23505') {
      return NextResponse.json(
        { error: 'A pending invitation already exists for this email. Revoke it first to send a new one.', code: ErrorCategory.DB_CONSTRAINT },
        { status: 409 }
      )
    }
    return NextResponse.json({ error: 'Failed to create invitation', code: ErrorCategory.DB_QUERY }, { status: 500 })
  }

  const inviteUrl = buildInviteUrl(token)

  // Best-effort side effects: neither may fail the request.
  try {
    const { data: coop } = await db
      .from('cooperatives')
      .select('name')
      .eq('id', auth.cooperativeId)
      .single()
    await sendInvitationEmail(email, {
      cooperative_name: coop?.name ?? 'a cooperative',
      role,
      invite_url: inviteUrl,
      expires_at: expiresAt,
    })
  } catch {
    // Email failures are logged inside sendEmail; the admin still has the link.
  }
  void auditLog(req, {
    operator_id: auth.user.id,
    action: 'cooperative.invite',
    resource_id: invitation.id,
    metadata: { cooperative_id: auth.cooperativeId, email, role },
  })

  return NextResponse.json(
    { id: invitation.id, email: invitation.email, role: invitation.role, expires_at: invitation.expires_at, invite_url: inviteUrl },
    { status: 201 }
  )
}
