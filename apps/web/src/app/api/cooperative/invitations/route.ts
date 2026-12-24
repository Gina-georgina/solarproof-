import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { requireAuth, isAuthError } from '@/lib/auth'
import { invitationStatus, requireRole } from '@/lib/cooperative-rbac'
import { ErrorCategory } from '@/lib/errors'

/**
 * GET /api/cooperative/invitations  (admin only)
 *
 * Lists the cooperative's invitations (newest first) with a derived `status`
 * of pending | accepted | revoked | expired. Token hashes are never returned.
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  const forbidden = await requireRole(auth, ['admin'])
  if (forbidden) return forbidden

  // Service role required (justified): invitation rows are not user-readable.
  // See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()
  const { data, error } = await db
    .from('cooperative_invitations')
    .select('id, email, role, expires_at, accepted_at, revoked_at, created_at')
    .eq('cooperative_id', auth.cooperativeId)
    .order('created_at', { ascending: false })
    .limit(200)

  if (error) {
    return NextResponse.json({ error: 'Failed to load invitations', code: ErrorCategory.DB_QUERY }, { status: 500 })
  }

  const invitations = (data ?? []).map((row) => ({ ...row, status: invitationStatus(row) }))
  return NextResponse.json({ invitations })
}
