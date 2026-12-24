import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { randomBytes } from 'crypto'
import { createServiceClient } from '@/lib/supabase'
import { requireAuth, isAuthError } from '@/lib/auth'
import { requireRole } from '@/lib/cooperative-rbac'

const ENERGY_TYPES = ['solar', 'wind', 'hydro', 'biomass'] as const

const RegisterSchema = z.object({
  name: z.string().trim().min(1).max(128),
  serial_number: z.string().trim().min(1).max(64),
  pubkey_hex: z.string().trim().length(64),
  meter_group: z.string().trim().max(64).optional().nullable(),
  tags: z.array(z.string().trim().max(32)).optional().default([]),
  energy_type: z.enum(ENERGY_TYPES).optional().default('solar'),
})

/** Generate a unique meter API key: "mk_" + 32 random bytes as hex. */
function generateApiKey(): string {
  return 'mk_' + randomBytes(32).toString('hex')
}

/** Parse a coordinate value from reading metadata into a finite number, or null. */
function parseCoordinate(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'string' && value.trim() !== '') {
    const n = Number(value)
    return Number.isFinite(n) ? n : null
  }
  return null
}

/** Extract location_lat / location_lon from a reading metadata object. */
function extractLocation(metadata: unknown): { location_lat: number | null; location_lon: number | null } {
  if (!metadata || typeof metadata !== 'object') {
    return { location_lat: null, location_lon: null }
  }
  const meta = metadata as Record<string, unknown>
  const lat = parseCoordinate(meta.location_lat)
  const lon = parseCoordinate(meta.location_lon)
  // Reject out-of-range or half-specified coordinates
  if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
    return { location_lat: null, location_lon: null }
  }
  return { location_lat: lat, location_lon: lon }
}

/**
 * GET /api/meters — list all meters (requires operator JWT).
 * Each meter includes location_lat / location_lon (nullable) taken from its
 * most recent reading metadata. Pass ?with_coordinates=true to return only
 * meters that have valid coordinates (used by the map view).
 */
export async function GET(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  const withCoordinates = req.nextUrl.searchParams.get('with_coordinates') === 'true'

  const db = createServiceClient()
  const { data, error } = await db
    .from('meters')
    .select('id, name, serial_number, pubkey_hex, active, created_at, cooperative_id, meter_group, tags, energy_type')
    .eq('cooperative_id', auth.cooperativeId)
    .order('created_at', { ascending: false })

  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const meters = data ?? []
  const meterIds = meters.map((m) => m.id)

  // Fetch the latest reading per meter to derive geographic coordinates.
  const latestMetadata = new Map<string, unknown>()
  if (meterIds.length > 0) {
    const { data: readings, error: readingsError } = await db
      .from('readings')
      .select('meter_id, metadata, timestamp')
      .in('meter_id', meterIds)
      .order('timestamp', { ascending: false })

    if (readingsError) {
      return NextResponse.json({ error: readingsError.message }, { status: 500 })
    }

    for (const reading of readings ?? []) {
      // Readings are ordered newest-first, so the first seen per meter wins.
      if (!latestMetadata.has(reading.meter_id)) {
        latestMetadata.set(reading.meter_id, reading.metadata)
      }
    }
  }

  const enriched = meters.map((meter) => ({
    ...meter,
    ...extractLocation(latestMetadata.get(meter.id)),
  }))

  const result = withCoordinates
    ? enriched.filter((m) => m.location_lat !== null && m.location_lon !== null)
    : enriched

  return NextResponse.json(result)
}

/** POST /api/meters — register a new meter (requires operator JWT with the admin role) */
export async function POST(req: NextRequest) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  // Viewers are read-only and may not register meters (#801).
  const forbidden = await requireRole(auth, ['admin'])
  if (forbidden) return forbidden

  const body = await req.json().catch(() => null)
  const parsed = RegisterSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const db = createServiceClient()

  // Fetch cooperative account type and current meter count
  const [{ data: coop }, { count: meterCount }] = await Promise.all([
    db.from('cooperatives').select('account_type').eq('id', auth.cooperativeId).single(),
    db.from('meters').select('id', { count: 'exact', head: true }).eq('cooperative_id', auth.cooperativeId),
  ])

  if (!coop) {
    return NextResponse.json({ error: 'Cooperative not found' }, { status: 404 })
  }

  // Enforce 1-meter limit for individual accounts
  if (coop.account_type === 'individual' && (meterCount ?? 0) >= 1) {
    return NextResponse.json(
      { error: 'Individual accounts are limited to 1 meter. Please upgrade to a Cooperative account for multi-meter management.' },
      { status: 403 }
    )
  }

  // Check for duplicate public key
  const { data: existing } = await db
    .from('meters')
    .select('id')
    .eq('pubkey_hex', parsed.data.pubkey_hex)
    .maybeSingle()

  if (existing) {
    return NextResponse.json(
      { error: 'This public key is already registered to another meter' },
      { status: 409 }
    )
  }

  const { data, error } = await db
    .from('meters')
    .insert({
      ...parsed.data,
      energy_type: parsed.data.energy_type,
      cooperative_id: auth.cooperativeId,
      active: true,
      api_key: generateApiKey(),
    })
    .select()
    .single()

  if (error) {
    // Handle race condition / global UNIQUE constraint violation on pubkey_hex
    if (error.code === '23505') {
      return NextResponse.json(
        { error: 'This public key is already registered to another meter' },
        { status: 409 }
      )
    }
    return NextResponse.json({ error: error.message }, { status: 500 })
  }
  // Return full row including api_key — only shown once at registration
  return NextResponse.json(data, { status: 201 })
}
