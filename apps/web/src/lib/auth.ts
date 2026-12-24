import { createClient } from '@supabase/supabase-js'
import { NextRequest, NextResponse } from 'next/server'
import type { Database } from './database.types'
import { env } from '@/env'
import { redis } from './redis'
import { auditLog } from './audit'

/**
 * Create a Supabase client that validates the caller's JWT (anon key, RLS enforced).
 */
export function createUserClient(accessToken: string) {
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.NEXT_PUBLIC_SUPABASE_ANON_KEY,
    {
      global: { headers: { Authorization: `Bearer ${accessToken}` } },
      auth: { persistSession: false },
    }
  )
}

/** Service-role client — bypasses RLS, used for revocation list writes. */
function createServiceClient() {
  return createClient<Database>(
    env.NEXT_PUBLIC_SUPABASE_URL,
    env.SUPABASE_SERVICE_ROLE_KEY,
    { auth: { persistSession: false } }
  )
}

/**
 * Decode the JTI claim from a JWT without verifying the signature.
 * Verification is handled by Supabase's getUser() call.
 */
function extractJti(token: string): string | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    return typeof payload.jti === 'string' ? payload.jti : null
  } catch {
    return null
  }
}

/**
 * Decode the `exp` claim (seconds since epoch) from a JWT without verifying
 * the signature. Returns `null` when the claim is missing or malformed.
 */
function extractExp(token: string): number | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : null
  } catch {
    return null
  }
}

// Revocation cache TTL (seconds) — minimizes DB queries on hot auth paths.
const REVOCATION_CACHE_TTL = 30

// Maximum access-token lifetime (seconds). Used as the DB `expires_at` offset
// and as the defensive fallback TTL when a token's `exp` claim is unavailable.
const MAX_ACCESS_TOKEN_LIFETIME_SECONDS = 15 * 60

// Defensive fallback TTL (seconds) for revoked-token Redis keys when the
// token's expiry cannot be determined. Never write a key without an expiry.
const REVOCATION_KEY_FALLBACK_TTL = MAX_ACCESS_TOKEN_LIFETIME_SECONDS

/**
 * Expected key-count ceiling for the `revoked_token:*` Redis keyspace (#860).
 *
 * Every revoked JTI key is written with a TTL equal to the token's remaining
 * lifetime (capped at MAX_ACCESS_TOKEN_LIFETIME_SECONDS), so the number of
 * live keys is bounded by:
 *
 *   max concurrent revoked tokens = peak token issuance rate × max token lifetime
 *
 * With a 15-minute max access-token lifetime, the ceiling is
 * `peak revocations per second × 900`. E.g. at 10 revocations/sec the ceiling
 * is ~9,000 keys. Keys self-expire; no manual cleanup job is required.
 */
export const REVOKED_TOKEN_KEY_CEILING_FORMULA =
  'peak token issuance rate × max token lifetime (15 min)'

function revocationCacheKey(jti: string): string {
  return `revoked_token:${jti}`
}

/**
 * Read a JTI's revocation status from the Redis cache.
 * Returns `null` on a cache miss (or if Redis is unavailable).
 */
async function getCachedRevocation(jti: string): Promise<boolean | null> {
  try {
    const cached = await redis.get(revocationCacheKey(jti))
    if (cached === null || cached === undefined) return null
    return cached === '1' || cached === 'true' || cached === 1 || cached === true
  } catch {
    return null
  }
}

/**
 * Cache a JTI's revocation status (positive or negative) for 30s.
 * Failures are swallowed — the DB remains the source of truth.
 */
async function setCachedRevocation(jti: string, revoked: boolean): Promise<void> {
  try {
    await redis.set(revocationCacheKey(jti), revoked ? '1' : '0', {
      ex: REVOCATION_CACHE_TTL,
    })
  } catch {
    // Ignore cache write failures.
  }
}

/**
 * Check whether a token's JTI appears in the revocation list.
 * Consults the Redis cache first; on a miss queries the DB and caches
 * both positive and negative results for 30s.
 * Returns true if the token has been revoked.
 */
async function isRevoked(jti: string): Promise<boolean> {
  const cached = await getCachedRevocation(jti)
  if (cached !== null) return cached

  const db = createServiceClient()
  const { data } = await db
    .from('revoked_tokens')
    .select('jti')
    .eq('jti', jti)
    .maybeSingle()
  const revoked = data !== null
  await setCachedRevocation(jti, revoked)
  return revoked
}

/**
 * Compute the remaining lifetime (seconds) of an access token, clamped to
 * `[1, MAX_ACCESS_TOKEN_LIFETIME_SECONDS]`. Falls back to the defensive
 * fallback TTL when the `exp` claim is missing or already in the past.
 */
function remainingTokenTtlSeconds(accessToken: string): number {
  const exp = extractExp(accessToken)
  if (exp === null) return REVOCATION_KEY_FALLBACK_TTL
  const remaining = Math.floor(exp - Date.now() / 1000)
  if (!Number.isFinite(remaining) || remaining <= 0) return REVOCATION_KEY_FALLBACK_TTL
  return Math.min(remaining, MAX_ACCESS_TOKEN_LIFETIME_SECONDS)
}

/**
 * Add a token's JTI to the revocation list.
 *
 * The DB row's `expires_at` is set to the token's expiry (capped at the
 * 15-minute max access-token lifetime). The Redis revocation key is written
 * with an explicit TTL equal to the token's remaining lifetime so revoked
 * keys self-expire and cannot accumulate unboundedly (#860). If the expiry
 * cannot be determined, a defensive fallback TTL is applied — no code path
 * writes a `revoked_token:*` key without an expiry.
 */
export async function revokeToken(accessToken: string): Promise<void> {
  const jti = extractJti(accessToken)
  if (!jti) return

  const ttlSeconds = remainingTokenTtlSeconds(accessToken)
  const db = createServiceClient()
  const expiresAt = new Date(Date.now() + ttlSeconds * 1000).toISOString()
  await db.from('revoked_tokens').upsert({ jti, expires_at: expiresAt })

  // Write the revocation key with an explicit TTL so it self-expires with the
  // token. Failures are swallowed — the DB remains the source of truth.
  try {
    await redis.set(revocationCacheKey(jti), '1', { ex: ttlSeconds })
  } catch {
    // Ignore cache write failures.
  }
}

// Cookie name that /api/auth/login sets with the access token.
// Must stay in sync with the name used in the login/logout route handlers.
const ACCESS_TOKEN_COOKIE = 'sp_access_token'

/**
 * Whether auth cookies should be marked `Secure`.
 * Derived from the app URL so staging (HTTPS) also gets Secure cookies,
 * while local HTTP development does not (issue #764).
 */
export function shouldUseSecureCookies(): boolean {
  return env.NEXT_PUBLIC_APP_URL.startsWith('https')
}

/**
 * Extract and validate the Bearer JWT from either:
 *   1. The `sp_access_token` HttpOnly cookie (set by /api/auth/login), or
 *   2. The `Authorization: Bearer <token>` header (for API / non-browser clients).
 *
 * Cookie auth is preferred — it prevents JavaScript from accessing the token
 * and mitigates XSS token theft (issue #113).
 *
 * Also checks the revocation list before accepting the token.
 */
export interface AuthContext {
  user: { id: string; email?: string }
  accessToken: string
  /** The cooperative currently active for this session (JWT cooperative_id claim). */
  cooperativeId: string
  /** All cooperatives the user may switch to (includes the current one). */
  cooperativeIds: string[]
}

/**
 * Resolve the full set of cooperatives a user may access.
 *
 * Prefers the `cooperative_ids` app_metadata claim (multi-cooperative accounts).
 * Falls back to the single `cooperative_id` claim for backward compatibility.
 * The current cooperative is always included, even if the claims disagree.
 */
export function resolveCooperativeIds(
  appMetadata: Record<string, unknown>,
  currentCooperativeId: string
): string[] {
  const ids = new Set<string>()

  const rawList = appMetadata.cooperative_ids
  if (Array.isArray(rawList)) {
    for (const value of rawList) {
      if (typeof value === 'string' && value.length > 0) ids.add(value)
    }
  }

  const single = appMetadata.cooperative_id
  if (typeof single === 'string' && single.length > 0) ids.add(single)

  ids.add(currentCooperativeId)

  return Array.from(ids)
}

export async function requireAuth(
  req: NextRequest
): Promise<AuthContext | NextResponse> {
  // Prefer HttpOnly cookie over Authorization header.
  const cookieToken = req.cookies.get(ACCESS_TOKEN_COOKIE)?.value ?? null
  const authHeader = req.headers.get('authorization') ?? ''
  const headerToken = authHeader.startsWith('Bearer ') ? authHeader.slice(7) : null
  const accessToken = cookieToken ?? headerToken

  if (!accessToken) {
    return NextResponse.json({ error: 'Missing Authorization header' }, { status: 401 })
  }

  // Check revocation list (Redis-cached) before hitting Supabase
  const jti = extractJti(accessToken)
  if (jti && (await isRevoked(jti))) {
    await auditLog({
      action: 'auth.revoked_token',
      metadata: { jti, path: req.nextUrl.pathname },
    })
    return NextResponse.json({ error: 'Token has been revoked' }, { status: 401 })
  }

  const client = createUserClient(accessToken)
  const { data, error } = await client.auth.getUser()

  if (error || !data.user) {
    return NextResponse.json({ error: 'Invalid or expired token' }, { status: 401 })
  }

  const appMetadata = (data.user.app_metadata ?? {}) as Record<string, unknown>
  const cooperativeId = appMetadata.cooperative_id
  if (typeof cooperativeId !== 'string' || !cooperativeId) {
    return NextResponse.json({ error: 'User has no associated cooperative' }, { status: 403 })
  }

  return {
    user: { id: data.user.id, email: data.user.email },
    accessToken,
    cooperativeId,
    cooperativeIds: resolveCooperativeIds(appMetadata, cooperativeId),
  }
}

/**
 * Type guard: returns `true` when `requireAuth` returned a `NextResponse`.
 */
export function isAuthError(result: unknown): result is NextResponse {
  return result instanceof NextResponse
}

// ---------------------------------------------------------------------------
// Public API keys (issue #871)
//
// Third-party developers (auditors, marketplaces) need read-only access to
// certificate data without an operator account. Public API keys are prefixed
// with `pk_`, stored hashed (SHA-256) in the `api_keys` table, and are limited
// to a fixed set of read-only scopes.
// ---------------------------------------------------------------------------

/** Prefix identifying a public (non-operator) API key. */
export const PUBLIC_API_KEY_PREFIX = 'pk_'

/** Scopes a public API key may hold. All are read-only. */
export const PUBLIC_API_KEY_SCOPES = [
  'certificates:read',
  'verify:read',
] as const

export type PublicApiKeyScope = (typeof PUBLIC_API_KEY_SCOPES)[number]

/** Rate limit applied to every public API key (requests per minute). */
export const PUBLIC_API_KEY_RATE_LIMIT_PER_MINUTE = 100

/**
 * Map of read-only endpoint paths to the scope required to access them.
 * Public API keys are only accepted on these paths.
 */
const PUBLIC_API_KEY_ROUTE_SCOPES: Record<string, PublicApiKeyScope> = {
  '/api/v1/certificates': 'certificates:read',
  '/api/v1/verify': 'verify:read',
}

export interface PublicApiKeyContext {
  keyId: string
  cooperativeId: string
  scopes: PublicApiKeyScope[]
}

export interface ApiKeyRecord {
  id: string
  cooperative_id: string
  key_hash: string
  scopes: string[] | null
  revoked_at: string | null
  expires_at: string | null
}

/** Hash a raw public API key for at-rest storage/lookup (SHA-256, hex). */
export function hashApiKey(rawKey: string): string {
  return createHash('sha256').update(rawKey).digest('hex')
}

/** Generate a cryptographically random raw public API key. */
export function generatePublicApiKey(): string {
  return `${PUBLIC_API_KEY_PREFIX}${randomBytes(24).toString('base64url')}`
}

/**
 * Extract a raw public API key from the Authorization header, if present.
 * Returns `null` when the header is absent or does not carry a `pk_` key.
 */
export function extractPublicApiKey(req: NextRequest): string | null {
  const authHeader = req.headers.get('authorization') ?? ''
  if (!authHeader.startsWith('Bearer ')) return null
  const token = authHeader.slice(7).trim()
  return token.startsWith(PUBLIC_API_KEY_PREFIX) ? token : null
}

/**
 * Determine the scope required for a request path, if the path is one that
 * public API keys may access. Returns `null` for any other path.
 */
export function requiredScopeForPath(pathname: string): PublicApiKeyScope | null {
  const normalized = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname
  return PUBLIC_API_KEY_ROUTE_SCOPES[normalized] ?? null
}

/**
 * Authenticate a public API key and enforce read-only scope access.
 *
 * - Only GET requests to the documented read-only endpoints are permitted.
 * - The key must exist, be unrevoked, unexpired, and hold the scope required
 *   by the request path.
 *
 * Returns a `PublicApiKeyContext` on success, or a `NextResponse` error.
 */
export async function requirePublicApiKey(
  req: NextRequest
): Promise<PublicApiKeyContext | NextResponse> {
  const rawKey = extractPublicApiKey(req)
  if (!rawKey) {
    return NextResponse.json({ error: 'Missing API key' }, { status: 401 })
  }

  if (req.method !== 'GET') {
    return NextResponse.json(
      { error: 'API keys are read-only' },
      { status: 403 }
    )
  }

  const requiredScope = requiredScopeForPath(req.nextUrl.pathname)
  if (!requiredScope) {
    return NextResponse.json(
      { error: 'API key is not permitted for this endpoint' },
      { status: 403 }
    )
  }

  const db = createServiceClient()
  const { data, error } = await db
    .from('api_keys')
    .select('id, cooperative_id, key_hash, scopes, revoked_at, expires_at')
    .eq('key_hash', hashApiKey(rawKey))
    .maybeSingle()

  if (error || !data) {
    return NextResponse.json({ error: 'Invalid API key' }, { status: 401 })
  }

  const record = data as ApiKeyRecord

  if (record.revoked_at) {
    await auditLog({
      action: 'auth.revoked_api_key',
      metadata: { keyId: record.id, path: req.nextUrl.pathname },
    })
    return NextResponse.json({ error: 'API key has been revoked' }, { status: 401 })
  }

  if (record.expires_at && new Date(record.expires_at).getTime() <= Date.now()) {
    return NextResponse.json({ error: 'API key has expired' }, { status: 401 })
  }

  const granted = (record.scopes ?? []).filter((scope): scope is PublicApiKeyScope =>
    (PUBLIC_API_KEY_SCOPES as readonly string[]).includes(scope)
  )

  if (!granted.includes(requiredScope)) {
    return NextResponse.json(
      { error: `API key lacks required scope: ${requiredScope}` },
      { status: 403 }
    )
  }

  return {
    keyId: record.id,
    cooperativeId: record.cooperative_id,
    scopes: granted,
  }
}

// ---------------------------------------------------------------------------
// Refresh-token session management (issue #770)
//
// Refresh tokens are stored hashed in the `refresh_tokens` table. Each token
// belongs to a "family" (one per login session). Every refresh call rotates the
// token: the presented token is marked used and a child token is inserted into
// the same family. Presenting an already-used token is treated as theft and
// invalidates the entire family.
// ---------------------------------------------------------------------------

import { createHash, randomBytes } from 'node:crypto'

/** Hash a raw refresh token for at-rest storage/lookup (SHA-256, hex). */
export function hashRefreshToken(rawToken: string): string {
  return createHash('sha256').update(rawToken).digest('hex')
}

/** Generate a cryptographically random raw refresh token. */
export function generateRefreshToken(): string {
  return randomBytes(32).toString('base64url')
}

export interface RefreshTokenRecord {
  id: string
  family_id: string
  user_id: string
  token_hash: string
  parent_id: string | null
  used_at: string | null
  revoked_at: string | null
  expires_at: string
  created_at: string
}

/**
 * Create a brand-new refresh-token family (one per login session).
 * Returns the raw token (to hand to the client) and the stored record.
 */
export async function createRefreshTokenRecord(params: {
  userId: string
  ttlSeconds?: number
}): Promise<{ rawToken: string; record: RefreshTokenRecord }> {
  const db = createServiceClient()
  const rawToken = generateRefreshToken()
  const tokenHash = hashRefreshToken(rawToken)
  const familyId = randomBytes(16).toString('hex')
  const ttl = params.ttlSeconds ?? 30 * 24 * 60 * 60
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString()

  const { data, error } = await db
    .from('refresh_tokens')
    .insert({
      family_id: familyId,
      user_id: params.userId,
      token_hash: tokenHash,
      parent_id: null,
      expires_at: expiresAt,
    })
    .select()
    .single()

  if (error || !data) {
    throw new Error(`Failed to create refresh token: ${error?.message ?? 'unknown error'}`)
  }

  return { rawToken, record: data as RefreshTokenRecord }
}

export type RotateRefreshTokenResult =
  | { status: 'rotated'; rawToken: string; record: RefreshTokenRecord; userId: string }
  | { status: 'reuse'; userId: string; familyId: string }
  | { status: 'invalid' }
  | { status: 'expired'; userId: string; familyId: string }

/**
 * Rotate a refresh token.
 *
 * - Looks up the presented token by hash.
 * - If it has already been used or revoked, this is a reuse/theft signal:
 *   the whole family is revoked and `status: 'reuse'` is returned.
 * - Otherwise the token is marked used and a child token is inserted into the
 *   same family, atomically-ish (mark-then-insert; a failed insert revokes the
 *   family to fail closed).
 */
export async function rotateRefreshToken(params: {
  rawToken: string
  ttlSeconds?: number
}): Promise<RotateRefreshTokenResult> {
  const db = createServiceClient()
  const tokenHash = hashRefreshToken(params.rawToken)

  const { data: existing, error: lookupError } = await db
    .from('refresh_tokens')
    .select('*')
    .eq('token_hash', tokenHash)
    .maybeSingle()

  if (lookupError || !existing) return { status: 'invalid' }

  const current = existing as RefreshTokenRecord

  // Reuse detection: a token that was already used or revoked means the
  // credential has been replayed. Nuke the entire family.
  if (current.used_at || current.revoked_at) {
    await revokeSessionFamily(current.family_id)
    return { status: 'reuse', userId: current.user_id, familyId: current.family_id }
  }

  if (new Date(current.expires_at).getTime() <= Date.now()) {
    await revokeSessionFamily(current.family_id)
    return { status: 'expired', userId: current.user_id, familyId: current.family_id }
  }

  // Mark the presented token as used. Guard on `used_at IS NULL` so a
  // concurrent replay cannot both succeed.
  const { data: marked, error: markError } = await db
    .from('refresh_tokens')
    .update({ used_at: new Date().toISOString() })
    .eq('id', current.id)
    .is('used_at', null)
    .select('id')
    .maybeSingle()

  if (markError || !marked) {
    // Lost the race (or DB error) — treat as reuse and fail closed.
    await revokeSessionFamily(current.family_id)
    return { status: 'reuse', userId: current.user_id, familyId: current.family_id }
  }

  const rawToken = generateRefreshToken()
  const ttl = params.ttlSeconds ?? 30 * 24 * 60 * 60
  const expiresAt = new Date(Date.now() + ttl * 1000).toISOString()

  const { data: child, error: insertError } = await db
    .from('refresh_tokens')
    .insert({
      family_id: current.family_id,
      user_id: current.user_id,
      token_hash: hashRefreshToken(rawToken),
      parent_id: current.id,
      expires_at: expiresAt,
    })
    .select()
    .single()

  if (insertError || !child) {
    await revokeSessionFamily(current.family_id)
    return { status: 'reuse', userId: current.user_id, familyId: current.family_id }
  }

  return {
    status: 'rotated',
    rawToken,
    record: child as RefreshTokenRecord,
    userId: current.user_id,
  }
}

/**
 * Revoke every token in a session family. Used on reuse detection and logout.
 */
export async function revokeSessionFamily(familyId: string): Promise<void> {
  const db = createServiceClient()
  await db
    .from('refresh_tokens')
    .update({ revoked_at: new Date().toISOString() })
    .eq('family_id', familyId)
    .is('revoked_at', null)
}

// ---------------------------------------------------------------------------
// MFA / Authenticator Assurance Level helpers (issue #905)
//
// Supabase tracks the assurance level of an access token in its `aal` claim
// (`aal1` = single factor, `aal2` = MFA satisfied). The claim is only trusted
// after Supabase has verified the token via getUser().
// ---------------------------------------------------------------------------

export type SessionAal = 'aal1' | 'aal2'

/**
 * Read the `aal` claim from a JWT without verifying the signature.
 * Returns `null` when the claim is missing or malformed.
 */
function extractAalClaim(token: string): SessionAal | null {
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString())
    if (payload.aal === 'aal1' || payload.aal === 'aal2') return payload.aal
    return null
  } catch {
    return null
  }
}

/**
 * Resolve the session assurance level for an access token.
 *
 * Verifies the token with Supabase first (so a forged `aal2` claim is never
 * trusted), then reads the `aal` claim. Defaults to `aal1` when the claim is
 * absent, which fails closed for MFA-protected operations.
 */
export async function getSessionAal(accessToken: string): Promise<SessionAal> {
  const client = createUserClient(accessToken)
  const { data, error } = await client.auth.getUser()
  if (error || !data.user) return 'aal1'
  return extractAalClaim(accessToken) ?? 'aal1'
}

/**
 * Whether the user has at least one verified TOTP factor enrolled.
 * Uses the service-role client so it works regardless of the caller's AAL.
 */
export async function hasVerifiedTotpFactor(userId: string): Promise<boolean> {
  const db = createServiceClient()
  const { data, error } = await db.auth.admin.mfa.listFactors({ userId })
  if (error || !data) return false
  const factors = (data as { factors?: Array<{ factor_type?: string; status?: string }> }).factors ?? []
  return factors.some(
    (factor) => factor.factor_type === 'totp' && factor.status === 'verified'
  )
}

/**
 * Guard for routes that require an MFA-elevated session (AAL2).
 *
 * Returns the authenticated context when the caller's session is at AAL2,
 * otherwise a 403 `NextResponse` (with `mfa_required` when the user has a
 * verified TOTP factor but has not completed the challenge yet).
 */
export async function requireAal2(
  req: NextRequest
): Promise<AuthContext | NextResponse> {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  const aal = await getSessionAal(auth.accessToken)
  if (aal === 'aal2') return auth

  const mfaEnabled = await hasVerifiedTotpFactor(auth.user.id)
  if (mfaEnabled) {
    return NextResponse.json(
      { error: 'MFA verification required', code: 'mfa_required' },
      { status: 403 }
    )
  }

  return NextResponse.json(
    { error: 'This action requires two-factor authentication to be enabled', code: 'aal2_required' },
    { status: 403 }
  )
}
