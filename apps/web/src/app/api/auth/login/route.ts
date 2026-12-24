import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createClient } from '@supabase/supabase-js'
import { createHash, randomBytes, randomUUID } from 'crypto'
import { env } from '@/env'
import {
  isAccountLocked,
  recordFailedAttempt,
  resetFailedAttempts,
  lockoutRemainingSeconds,
} from '@/lib/account-lockout'
import { sendLockoutEmail } from '@/lib/email'
import { hashRefreshToken, storeRefreshToken } from '@/lib/refresh-token-store'
import { getClientIp } from '@/lib/rate-limit'
import {
  checkLoginRateLimit,
  recordLoginFailure,
  resetLoginRateLimit,
} from '@/lib/login-rate-limit'

const LoginSchema = z.object({
  email: z.string().trim().email(),
  password: z.string().trim().min(8),
})

// Cookie names used for auth token storage.
// These must match the names read by requireAuth() in src/lib/auth.ts.
const ACCESS_TOKEN_COOKIE = 'sp_access_token'
const REFRESH_TOKEN_COOKIE = 'sp_refresh_token'

/**
 * POST /api/auth/login
 *
 * Exchanges email + password for Supabase session tokens and stores them in
 * HttpOnly, Secure, SameSite=Strict cookies (issue #113).
 *
 * Brute-force protection (issue #115):
 *   - Checks whether the account is currently locked before attempting auth.
 *   - Records failed attempts in Redis; locks the account after MAX_ATTEMPTS
 *     failures within the 15-minute window and notifies the user via email.
 *   - Resets the counter on successful login.
 */
export async function POST(req: NextRequest) {
  const body = await req.json().catch(() => null)
  const parsed = LoginSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const { email, password } = parsed.data

  // ── Per-IP login rate limit (issue #903) ──────────────────────────────────
  const ip = getClientIp(req)
  const rateLimit = await checkLoginRateLimit(ip)
  if (!rateLimit.allowed) {
    return NextResponse.json(
      {
        error: 'Too many login attempts. Please try again later.',
        retry_after_seconds: rateLimit.retryAfterSeconds,
      },
      {
        status: 429,
        headers: { 'Retry-After': String(rateLimit.retryAfterSeconds) },
      }
    )
  }

  // ── Account lockout check (issue #115) ────────────────────────────────────
  const locked = await isAccountLocked(email)
  if (locked) {
    const remaining = await lockoutRemainingSeconds(email)
    return NextResponse.json(
      {
        error: 'Account temporarily locked due to too many failed login attempts.',
        retry_after_seconds: remaining,
      },
      { status: 429 }
    )
  }

  // ── Supabase authentication ───────────────────────────────────────────────
  const supabase = createClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    { auth: { persistSession: false } }
  )

  const { data, error } = await supabase.auth.signInWithPassword({ email, password })
  if (error || !data.session) {
    // Record per-IP failure (issue #903)
    await recordLoginFailure(ip)

    // Record failure; lock if threshold reached
    const justLocked = await recordFailedAttempt(email)
    if (justLocked) {
      // Fire-and-forget — do not let email failure block the response
      sendLockoutEmail(email).catch((err: unknown) =>
        console.error('[lockout] email send failed', err)
      )
    }
    // Feed the IP-level ban counter (issue #863). Uses the same IP extraction
    // as middleware: first entry of x-forwarded-for, falling back to x-real-ip.
    const clientIp =
      req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
      req.headers.get('x-real-ip')?.trim() ||
      null
    if (clientIp) {
      try {
        await recordUnauthorizedAttempt(clientIp)
      } catch (err) {
        console.error('[ip-ban] failed to record unauthorized attempt', err)
      }
    }
    return NextResponse.json({ error: 'Invalid credentials' }, { status: 401 })
  }

  // Successful login — reset failure counters
  await resetFailedAttempts(email)
  await resetLoginRateLimit(ip)

  // ── Start a new refresh-token session family (issue #770) ─────────────────
  // Every login begins a fresh family; the issued refresh token is the root
  // (parent_token_id = null) of that family.
  const sessionFamilyId = randomUUID()
  try {
    await storeRefreshToken({
      tokenHash: hashRefreshToken(data.session.refresh_token),
      sessionFamilyId,
      parentTokenId: null,
      userId: data.user?.id ?? null,
    })
  } catch (err) {
    console.error('[refresh-token] failed to persist session family', err)
    return NextResponse.json({ error: 'Authentication failed' }, { status: 500 })
  }

  // ── Set HttpOnly cookies (issue #113) ─────────────────────────────────────
  const isProduction = process.env.NODE_ENV === 'production'
  const cookieOptions = {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'strict' as const,
    path: '/',
  }

  const res = NextResponse.json({
    ok: true,
    expires_in: data.session.expires_in,
    token_type: 'Bearer',
  })

  res.cookies.set(ACCESS_TOKEN_COOKIE, data.session.access_token, {
    ...cookieOptions,
    maxAge: data.session.expires_in ?? 3600,
  })

  res.cookies.set(REFRESH_TOKEN_COOKIE, data.session.refresh_token, {
    ...cookieOptions,
    maxAge: 60 * 24 * 60 * 60, // 60 days
  })

  return res
}

/**
 * GET /api/auth/login?provider=<provider>&redirect_to=<path>
 *
 * Initiates the Supabase OAuth flow using PKCE (issue #868).
 *
 * The code verifier is generated server-side and stored in an HttpOnly cookie;
 * only the S256 code_challenge is sent to Supabase. The authorization code is
 * exchanged for a session server-side in /api/auth/callback, so no access
 * token is ever exposed in the URL fragment (implicit flow is not used).
 */
export async function GET(req: NextRequest) {
  const provider = req.nextUrl.searchParams.get('provider') ?? 'github'
  const redirectTo = req.nextUrl.searchParams.get('redirect_to') ?? '/'

  // Only allow same-origin relative redirect targets to avoid open redirects.
  const safeRedirectTo = redirectTo.startsWith('/') && !redirectTo.startsWith('//')
    ? redirectTo
    : '/'

  const codeVerifier = generateCodeVerifier()
  const codeChallenge = generateCodeChallenge(codeVerifier)

  const supabase = createClient(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    { auth: { persistSession: false, flowType: 'pkce' } }
  )

  const callbackUrl = new URL('/api/auth/callback', req.nextUrl.origin)
  callbackUrl.searchParams.set('redirect_to', safeRedirectTo)

  const { data, error } = await supabase.auth.signInWithOAuth({
    provider: provider as Parameters<typeof supabase.auth.signInWithOAuth>[0]['provider'],
    options: {
      redirectTo: callbackUrl.toString(),
      skipBrowserRedirect: true,
      queryParams: {
        code_challenge: codeChallenge,
        code_challenge_method: 'S256',
      },
    },
  })

  if (error || !data?.url) {
    console.error('[oauth] failed to initiate PKCE flow', error)
    return NextResponse.json({ error: 'Failed to initiate OAuth login' }, { status: 500 })
  }

  const isProduction = process.env.NODE_ENV === 'production'
  const res = NextResponse.redirect(data.url, { status: 302 })

  res.cookies.set(PKCE_VERIFIER_COOKIE, codeVerifier, {
    httpOnly: true,
    secure: isProduction,
    sameSite: 'lax' as const,
    path: '/',
    maxAge: PKCE_COOKIE_MAX_AGE,
  })

  return res
}
