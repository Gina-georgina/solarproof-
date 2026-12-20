import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { requireAdmin } from '@/lib/admin-auth'

/**
 * GET /api/admin/operators
 * Returns all cooperatives with id, name, admin_address, suspended, created_at.
 */
export async function GET(req: NextRequest) {
  const err = requireAdmin(req)
  if (err) return err

  // Service role required: admin endpoint needs cross-cooperative visibility
  // to list all cooperatives. See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()
  const { data, error } = await db
    .from('cooperatives')
    .select('id, name, admin_address, suspended, created_at')
    .order('created_at', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })
  return NextResponse.json({ data })
}

// ---------------------------------------------------------------------------
// Public (non-operator) API keys — issue #871
//
// POST /api/admin/api-keys
//   Body: { cooperative_id: string, name?: string, scopes?: string[] }
//   Creates a read-only API key scoped to GET /api/v1/certificates and
//   GET /api/v1/verify. The plaintext key is returned exactly once; only its
//   SHA-256 hash is persisted.
//
// POST /api/admin/api-keys/:id/revoke
//   Marks the key revoked so it can no longer authenticate.
// ---------------------------------------------------------------------------

const ALLOWED_SCOPES = ['certificates:read', 'verify:read'] as const
const DEFAULT_SCOPES: string[] = [...ALLOWED_SCOPES]
const RATE_LIMIT_PER_MINUTE = 100

function generateApiKey(): string {
  const bytes = new Uint8Array(32)
  crypto.getRandomValues(bytes)
  const hex = Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
  return `pk_${hex}`
}

async function hashApiKey(key: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key))
  return Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('')
}

export async function POST(req: NextRequest) {
  const err = requireAdmin(req)
  if (err) return err

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  if (!body || typeof body !== 'object') {
    return NextResponse.json({ error: 'Invalid request body' }, { status: 400 })
  }

  const { cooperative_id, name, scopes } = body as {
    cooperative_id?: unknown
    name?: unknown
    scopes?: unknown
  }

  if (typeof cooperative_id !== 'string' || cooperative_id.trim() === '') {
    return NextResponse.json({ error: 'cooperative_id is required' }, { status: 400 })
  }

  if (name !== undefined && (typeof name !== 'string' || name.trim() === '')) {
    return NextResponse.json({ error: 'name must be a non-empty string' }, { status: 400 })
  }

  let resolvedScopes: string[] = DEFAULT_SCOPES
  if (scopes !== undefined) {
    if (!Array.isArray(scopes) || scopes.some((s) => typeof s !== 'string')) {
      return NextResponse.json({ error: 'scopes must be an array of strings' }, { status: 400 })
    }
    const invalid = scopes.filter((s) => !ALLOWED_SCOPES.includes(s as (typeof ALLOWED_SCOPES)[number]))
    if (invalid.length > 0) {
      return NextResponse.json(
        { error: `Invalid scopes: ${invalid.join(', ')}. Allowed: ${ALLOWED_SCOPES.join(', ')}` },
        { status: 400 }
      )
    }
    resolvedScopes = scopes.length > 0 ? scopes : DEFAULT_SCOPES
  }

  // Service role required: admin endpoint needs cross-cooperative visibility.
  // See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()

  const { data: cooperative, error: coopError } = await db
    .from('cooperatives')
    .select('id')
    .eq('id', cooperative_id)
    .maybeSingle()

  if (coopError) return NextResponse.json({ error: coopError.message }, { status: 500 })
  if (!cooperative) {
    return NextResponse.json({ error: 'Cooperative not found' }, { status: 404 })
  }

  const plaintextKey = generateApiKey()
  const keyHash = await hashApiKey(plaintextKey)

  const { data: created, error: insertError } = await db
    .from('api_keys')
    .insert({
      cooperative_id,
      name: typeof name === 'string' ? name.trim() : null,
      key_hash: keyHash,
      key_prefix: plaintextKey.slice(0, 10),
      key_type: 'public',
      scopes: resolvedScopes,
      rate_limit_per_minute: RATE_LIMIT_PER_MINUTE,
      revoked: false,
    })
    .select('id, cooperative_id, name, key_prefix, key_type, scopes, rate_limit_per_minute, revoked, created_at')
    .single()

  if (insertError) return NextResponse.json({ error: insertError.message }, { status: 500 })

  return NextResponse.json(
    {
      data: created,
      // Plaintext key is shown exactly once and never stored.
      api_key: plaintextKey,
    },
    { status: 201 }
  )
}