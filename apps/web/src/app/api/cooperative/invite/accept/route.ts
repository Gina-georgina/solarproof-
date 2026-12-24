import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient, createUserClient } from '@/lib/supabase'
import { hashInviteToken, invitationStatus, normalizeEmail } from '@/lib/cooperative-rbac'
import { ErrorCategory } from '@/lib/errors'

const ACCESS_TOKEN_COOKIE = 'sp_access_token'

const AcceptSchema = z.object({
  token: z.string().trim().min(20).max(256),
  // Required when the invitee has no account yet (registration).
  password: z.string().min(8).max(128).optional(),
})

function extractAccessToken(req: NextRequest): string | null {
  const header = req.headers.get('authorization') ?? ''
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim() || null
  return req.cookies.get(ACCESS_TOKEN_COOKIE)?.value ?? null
}

/**
 * POST /api/cooperative/invite/accept  (public: the token is the credential)
 *
 * Accepts a cooperative invitation and associates the account with the
 * inviting cooperative:
 *  - no session  -> registers a new account with `password` (email is taken
 *    from the invitation and treated as verified, since only that inbox got
 *    the token);
 *  - with a session -> links the already-signed-in account, which must use the
 *    invited email address.
 *
 * Tokens are single use and expire 48 hours after issue. Invalid/unknown tokens
 * return 404, revoked or expired ones 410, already-used ones 409.
 *
 * Body: { token, password? }
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null)
  const parsed = AcceptSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid request body', code: ErrorCategory.VALIDATION, details: parsed.error.flatten() },
      { status: 400 }
    )
  }
  const { token, password } = parsed.data

  // Service role required (justified): the invitee has no cooperative claim yet
  // and invitation/membership tables are not user-readable.
  // See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()

  const { data: invitation } = await db
    .from('cooperative_invitations')
    .select('id, cooperative_id, email, role, accepted_at, revoked_at, expires_at')
    .eq('token_hash', hashInviteToken(token))
    .maybeSingle()

  if (!invitation) {
    return NextResponse.json({ error: 'Invitation not found', code: ErrorCategory.VALIDATION }, { status: 404 })
  }

  const status = invitationStatus(invitation)
  if (status === 'accepted') {
    return NextResponse.json({ error: 'This invitation has already been used' }, { status: 409 })
  }
  if (status === 'revoked') {
    return NextResponse.json({ error: 'This invitation has been revoked' }, { status: 410 })
  }
  if (status === 'expired') {
    return NextResponse.json({ error: 'This invitation has expired. Ask an admin for a new one.' }, { status: 410 })
  }

  // Identify the caller (existing account) before consuming the token.
  const accessToken = extractAccessToken(req)
  let existingUserId: string | null = null
  if (accessToken) {
    const { data, error } = await createUserClient(accessToken).auth.getUser()
    if (error || !data.user) {
      return NextResponse.json({ error: 'Invalid or expired session' }, { status: 401 })
    }
    if (normalizeEmail(data.user.email ?? '') !== normalizeEmail(invitation.email)) {
      return NextResponse.json(
        { error: 'This invitation was sent to a different email address' },
        { status: 403 }
      )
    }
    existingUserId = data.user.id
  } else if (!password) {
    return NextResponse.json(
      { error: 'password is required to create your account', code: ErrorCategory.VALIDATION },
      { status: 400 }
    )
  }

  // Atomically consume the token so concurrent accepts cannot both succeed.
  const nowIso = new Date().toISOString()
  const { data: claimed } = await db
    .from('cooperative_invitations')
    .update({ accepted_at: nowIso })
    .eq('id', invitation.id)
    .is('accepted_at', null)
    .is('revoked_at', null)
    .gt('expires_at', nowIso)
    .select('id')
    .maybeSingle()

  if (!claimed) {
    return NextResponse.json({ error: 'This invitation is no longer valid' }, { status: 409 })
  }

  const release = async () => {
    await db.from('cooperative_invitations').update({ accepted_at: null }).eq('id', invitation.id)
  }

  let userId = existingUserId
  let createdAccount = false

  try {
    if (!userId) {
      const { data: created, error: createError } = await db.auth.admin.createUser({
        email: invitation.email,
        password: password as string,
        email_confirm: true,
        // NOTE: never set app_metadata.role here — RLS treats role='admin' as a
        // platform super user. The cooperative role lives in cooperative_members.
        app_metadata: {
          cooperative_id: invitation.cooperative_id,
          cooperative_ids: [invitation.cooperative_id],
        },
      })
      if (createError || !created?.user) {
        await release()
        const exists = /already|registered|exists/i.test(createError?.message ?? '')
        return NextResponse.json(
          {
            error: exists
              ? 'An account with this email already exists. Sign in, then open the invitation link again.'
              : 'Failed to create account',
          },
          { status: exists ? 409 : 500 }
        )
      }
      userId = created.user.id
      createdAccount = true
    } else {
      const { data: current, error: getError } = await db.auth.admin.getUserById(userId)
      if (getError || !current?.user) throw new Error('Failed to load account')
      const meta = (current.user.app_metadata ?? {}) as Record<string, unknown>
      const ids = new Set<string>(
        Array.isArray(meta.cooperative_ids) ? (meta.cooperative_ids as unknown[]).filter((v): v is string => typeof v === 'string') : []
      )
      ids.add(invitation.cooperative_id)
      const { error: updateError } = await db.auth.admin.updateUserById(userId, {
        app_metadata: {
          ...meta,
          cooperative_id: typeof meta.cooperative_id === 'string' && meta.cooperative_id ? meta.cooperative_id : invitation.cooperative_id,
          cooperative_ids: Array.from(ids),
        },
      })
      if (updateError) throw new Error('Failed to link account')
    }

    // Never downgrade someone who is already an admin of this cooperative.
    const { data: existingMember } = await db
      .from('cooperative_members')
      .select('role')
      .eq('cooperative_id', invitation.cooperative_id)
      .eq('user_id', userId)
      .maybeSingle()
    const role = existingMember?.role === 'admin' ? 'admin' : invitation.role

    const { error: memberError } = await db
      .from('cooperative_members')
      .upsert(
        { cooperative_id: invitation.cooperative_id, user_id: userId, role },
        { onConflict: 'cooperative_id,user_id' }
      )
    if (memberError) throw new Error('Failed to record membership')

    await db.from('cooperative_invitations').update({ accepted_by: userId }).eq('id', invitation.id)

    return NextResponse.json({
      cooperative_id: invitation.cooperative_id,
      email: invitation.email,
      role,
      created_account: createdAccount,
    })
  } catch (err) {
    await release()
    const message = err instanceof Error ? err.message : 'Failed to accept invitation'
    return NextResponse.json({ error: message, code: ErrorCategory.INTERNAL }, { status: 500 })
  }
}
