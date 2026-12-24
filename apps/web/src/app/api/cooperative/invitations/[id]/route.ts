import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { requireAuth, isAuthError } from '@/lib/auth'
import { invitationStatus, requireRole } from '@/lib/cooperative-rbac'
import { auditLog } from '@/lib/audit'
import { ErrorCategory } from '@/lib/errors'

const ParamsSchema = z.object({ id: z.string().uuid() })

/**
 * DELETE /api/cooperative/invitations/:id  (admin only)
 *
 * Revokes a pending invitation so its token can no longer be accepted.
 * 404 if the invitation does not belong to the caller's cooperative,
 * 409 if it was already accepted. Revoking twice is idempotent.
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  const forbidden = await requireRole(auth, ['admin'])
  if (forbidden) return forbidden

  const parsedParams = ParamsSchema.safeParse(await params)
  if (!parsedParams.success) {
    return NextResponse.json({ error: 'Invalid invitation id', code: ErrorCategory.VALIDATION }, { status: 400 })
  }
  const { id } = parsedParams.data

  // Service role required (justified): invitation rows are not user-writable.
  // See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()
  const { data: invitation } = await db
    .from('cooperative_invitations')
    .select('id, email, accepted_at, revoked_at, expires_at')
    .eq('id', id)
    .eq('cooperative_id', auth.cooperativeId)
    .maybeSingle()

  if (!invitation) {
    return NextResponse.json({ error: 'Invitation not found' }, { status: 404 })
  }

  const status = invitationStatus(invitation)
  if (status === 'accepted') {
    return NextResponse.json({ error: 'Invitation was already accepted and cannot be revoked' }, { status: 409 })
  }
  if (status === 'revoked') {
    return NextResponse.json({ id, status: 'revoked' })
  }

  const { error } = await db
    .from('cooperative_invitations')
    .update({ revoked_at: new Date().toISOString() })
    .eq('id', id)
    .eq('cooperative_id', auth.cooperativeId)
    .is('accepted_at', null)

  if (error) {
    return NextResponse.json({ error: 'Failed to revoke invitation', code: ErrorCategory.DB_QUERY }, { status: 500 })
  }

  void auditLog(req, {
    operator_id: auth.user.id,
    action: 'cooperative.invite_revoke',
    resource_id: id,
    metadata: { cooperative_id: auth.cooperativeId, email: invitation.email },
  })

  return NextResponse.json({ id, status: 'revoked' })
}
