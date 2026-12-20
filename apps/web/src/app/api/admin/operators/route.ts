import { NextRequest, NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase'
import { requireAdmin } from '@/lib/admin-auth'

const DEFAULT_LIMIT = 20
const MAX_LIMIT = 100

interface CursorPayload {
  created_at: string
  id: string
}

function encodeCursor(payload: CursorPayload): string {
  return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
}

function decodeCursor(cursor: string): CursorPayload | null {
  try {
    const decoded = Buffer.from(cursor, 'base64url').toString('utf8')
    const parsed = JSON.parse(decoded)
    if (
      parsed &&
      typeof parsed === 'object' &&
      typeof parsed.created_at === 'string' &&
      typeof parsed.id === 'string' &&
      parsed.created_at.length > 0 &&
      parsed.id.length > 0
    ) {
      return { created_at: parsed.created_at, id: parsed.id }
    }
    return null
  } catch {
    return null
  }
}

/**
 * GET /api/admin/operators
 * Returns cooperatives with id, name, admin_address, suspended, created_at.
 *
 * Query params:
 *   limit  - page size (default 20, max 100)
 *   cursor - opaque cursor returned as `next_cursor` from a previous page
 *
 * Response:
 *   { data, next_cursor, total }
 */
export async function GET(req: NextRequest) {
  const err = requireAdmin(req)
  if (err) return err

  const { searchParams } = new URL(req.url)

  // Parse and validate limit
  const limitParam = searchParams.get('limit')
  let limit = DEFAULT_LIMIT
  if (limitParam !== null) {
    if (!/^\d+$/.test(limitParam)) {
      return NextResponse.json(
        { error: 'Invalid limit: must be a positive integer' },
        { status: 400 }
      )
    }
    const parsedLimit = Number.parseInt(limitParam, 10)
    if (!Number.isFinite(parsedLimit) || parsedLimit < 1) {
      return NextResponse.json(
        { error: 'Invalid limit: must be a positive integer' },
        { status: 400 }
      )
    }
    limit = Math.min(parsedLimit, MAX_LIMIT)
  }

  // Parse and validate cursor
  const cursorParam = searchParams.get('cursor')
  let cursor: CursorPayload | null = null
  if (cursorParam !== null && cursorParam !== '') {
    cursor = decodeCursor(cursorParam)
    if (!cursor) {
      return NextResponse.json(
        { error: 'Invalid cursor' },
        { status: 400 }
      )
    }
  }

  // Service role required: admin endpoint needs cross-cooperative visibility
  // to list all cooperatives. See docs/adr/007-supabase-service-role-usage.md
  const db = createServiceClient()

  // Fetch limit + 1 rows to determine whether another page exists.
  let query = db
    .from('cooperatives')
    .select('id, name, admin_address, suspended, created_at')
    .order('created_at', { ascending: false })
    .order('id', { ascending: false })
    .limit(limit + 1)

  if (cursor) {
    // Keyset pagination: rows strictly after the cursor in (created_at DESC, id DESC) order.
    query = query.or(
      `created_at.lt.${cursor.created_at},and(created_at.eq.${cursor.created_at},id.lt.${cursor.id})`
    )
  }

  const { data, error } = await query

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = data ?? []
  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows

  let nextCursor: string | null = null
  if (hasMore && pageRows.length > 0) {
    const last = pageRows[pageRows.length - 1]
    nextCursor = encodeCursor({
      created_at: last.created_at,
      id: last.id,
    })
  }

  // Total count of cooperatives (independent of pagination).
  const { count, error: countError } = await db
    .from('cooperatives')
    .select('id', { count: 'exact', head: true })

  if (countError) {
    return NextResponse.json({ error: countError.message }, { status: 500 })
  }

  return NextResponse.json({
    data: pageRows,
    next_cursor: nextCursor,
    total: count ?? 0,
  })
}