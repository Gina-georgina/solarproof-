import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { mintCertificates } from '@/lib/stellar'
import { mintEvmNft } from '@/lib/bridge'
import { getRedis } from '@/lib/redis'

const MAX_PAGE_SIZE = 100
const CERTIFICATES_CACHE_TTL_SECONDS = 30
const CERTIFICATES_CACHE_PREFIX = 'certificates:list:'

/**
 * Builds a deterministic cache key from the cooperative id and the normalized
 * query parameters. Undefined/empty values are omitted so equivalent requests
 * (e.g. `?limit=20` vs no `limit`) map to the same key.
 */
export function buildCertificatesCacheKey(
  cooperativeId: string,
  params: Record<string, unknown>
): string {
  const normalized = Object.keys(params)
    .filter((key) => params[key] !== undefined && params[key] !== null && params[key] !== '')
    .sort()
    .map((key) => `${key}=${String(params[key])}`)
    .join('&')
  return `${CERTIFICATES_CACHE_PREFIX}${cooperativeId}:${normalized}`
}

/**
 * Invalidates all cached certificate list responses for a cooperative.
 * Cache failures are swallowed so callers never fail because of Redis.
 */
export async function invalidateCertificatesCache(cooperativeId: string): Promise<void> {
  try {
    const redis = getRedis()
    if (!redis) return
    const pattern = `${CERTIFICATES_CACHE_PREFIX}${cooperativeId}:*`
    if (typeof redis.scanIterator === 'function') {
      const keys: string[] = []
      for await (const key of redis.scanIterator({ MATCH: pattern, COUNT: 100 })) {
        keys.push(typeof key === 'string' ? key : String(key))
      }
      if (keys.length > 0) await redis.del(keys)
    } else if (typeof redis.keys === 'function') {
      const keys = await redis.keys(pattern)
      if (keys.length > 0) await redis.del(keys)
    }
  } catch {
    // Redis unavailable — cache will expire naturally via TTL
  }
}

// Allowlist for free-text search input. Supabase's `.or()` builds a raw
// PostgREST filter string, so any interpolated value must be strictly
// constrained to characters that cannot alter the filter grammar
// (no commas, dots, parentheses, quotes, wildcards, etc.).
const SAFE_SEARCH_PATTERN = /^[A-Za-z0-9_-]+$/

const ENERGY_TYPES = ['solar', 'wind', 'hydro', 'biomass'] as const
type EnergyType = (typeof ENERGY_TYPES)[number]

const QuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(20),
  cursor: z.string().optional(),
  // Backward-compatible offset pagination (deprecated — prefer cursor)
  page: z.coerce.number().int().min(1).optional(),
  q: z
    .string()
    .trim()
    .default('')
    .refine((value) => value === '' || SAFE_SEARCH_PATTERN.test(value), {
      message: 'q may only contain letters, numbers, hyphens and underscores',
    }),
  status: z.enum(['active', 'retired']).nullable().optional(),
  energy_type: z.enum(ENERGY_TYPES).optional(),
  date_from: z.string().optional(),
  date_to: z.string().optional(),
  min_kwh: z.coerce.number().nonnegative().optional(),
  max_kwh: z.coerce.number().nonnegative().optional(),
})

/**
 * Build a GS1 Digital Link URI for a certificate:
 *   https://id.gs1.org/01/<gtin>/21/<cert_id>
 *
 * The GTIN (14 digits) is derived from the certificate/meter metadata when
 * available; otherwise a deterministic placeholder is derived from the
 * certificate id so the URI is always well-formed and stable.
 */
function buildGs1Link(certId: string, gtin?: string | null): string {
  const digits = (gtin ?? '').replace(/\D/g, '')
  let resolvedGtin: string
  if (digits.length === 13 || digits.length === 14) {
    resolvedGtin = digits.padStart(14, '0')
  } else {
    // Deterministic 14-digit placeholder derived from the certificate id
    let hash = 0
    for (let i = 0; i < certId.length; i++) {
      hash = (hash * 31 + certId.charCodeAt(i)) >>> 0
    }
    resolvedGtin = String(hash).padStart(14, '0').slice(0, 14)
  }
  return `https://id.gs1.org/01/${resolvedGtin}/21/${encodeURIComponent(certId)}`
}

/**
 * GET /api/v1/certificates
 *
 * Cursor-based pagination via `cursor` (opaque ISO timestamp of `issued_at`)
 * and `limit` (max 100). Returns `{ data, next_cursor, has_more, total }`.
 *
 * Backward-compatible: `page` + `limit` offset pagination is still accepted
 * but `cursor` takes precedence when both are present.
 *
 * Filter params:
 *   q           — prefix search on certificate id or meter_id (via readings join)
 *   status      — "active" | "retired"
 *   energy_type — "solar" | "wind" | "hydro" | "biomass"
 *   date_from   — ISO date string (inclusive lower bound on issued_at)
 *   date_to    — ISO date string (inclusive upper bound on issued_at)
 *   min_kwh    — inclusive lower bound on kwh
 *   max_kwh    — inclusive upper bound on kwh
 *
 * Cursor design:
 *   - The cursor encodes the `issued_at` timestamp of the last-seen row.
 *   - The DB query uses `.lt('issued_at', cursor)` which hits the indexed
 *     column directly — no sequential scan or OFFSET needed.
 *   - `next_cursor` in the response is the `issued_at` of the last row
 *     returned; pass it as `cursor` in the next request.
 *   - When `has_more` is false, `next_cursor` is null.
 */
export async function GET(req: NextRequest) {
  const { searchParams } = req.nextUrl
  const queryParams = Object.fromEntries(searchParams.entries())
  const parsedQuery = QuerySchema.safeParse(queryParams)

  if (!parsedQuery.success) {
    return NextResponse.json({ error: parsedQuery.error.flatten() }, { status: 400 })
  }

  const {
    limit,
    cursor,
    page,
    q,
    status,
    energy_type: energyType,
    date_from: dateFrom,
    date_to: dateTo,
    min_kwh: minKwh,
    max_kwh: maxKwh,
  } = parsedQuery.data

  const cooperativeId = searchParams.get('cooperative_id') ?? 'all'
  const cacheKey = buildCertificatesCacheKey(cooperativeId, {
    limit,
    cursor,
    page,
    q,
    status,
    date_from: dateFrom,
    date_to: dateTo,
    min_kwh: minKwh,
    max_kwh: maxKwh,
  })

  // Try Redis cache first; any failure degrades transparently to Supabase.
  try {
    const redis = getRedis()
    if (redis) {
      const cached = await redis.get(cacheKey)
      if (cached) {
        const payload = typeof cached === 'string' ? JSON.parse(cached) : cached
        return NextResponse.json(payload, { headers: { 'X-Cache': 'HIT' } })
      }
    }
  } catch {
    // Cache read failed — fall through to Supabase
  }

  const db = createServiceClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  let query = (db as any)
    .from('certificates')
    .select(
      'id, kwh, issued_at, expires_at, retired, retired_at, retired_by, mint_tx_hash, energy_type, gs1_link, readings!inner(meter_id)',
      { count: 'exact' }
    )
    .order('issued_at', { ascending: false })
    .limit(limit + 1) // fetch one extra to detect whether there is a next page

  // Cursor-based pagination (preferred): filter by indexed issued_at column
  if (cursor) {
    query = query.lt('issued_at', cursor)
  } else if (page && page > 1) {
    // Fallback: offset pagination for backward compat (deprecated)
    query = query.range((page - 1) * limit, page * limit)
  }

  if (status === 'active') query = query.eq('retired', false)
  if (status === 'retired') query = query.eq('retired', true)
  if (energyType) query = query.eq('energy_type', energyType)
  if (dateFrom) query = query.gte('issued_at', dateFrom)
  if (dateTo) query = query.lte('issued_at', dateTo + 'T23:59:59.999Z')
  if (minKwh !== undefined) query = query.gte('kwh', minKwh)
  if (maxKwh !== undefined) query = query.lte('kwh', maxKwh)

  // Text search: match cert id prefix OR meter_id prefix via the joined reading.
  // `q` has already been validated against SAFE_SEARCH_PATTERN by QuerySchema,
  // so it cannot break out of the PostgREST filter expression. The `%` wildcard
  // is appended outside the interpolated value.
  if (q) {
    query = query.or(`id.ilike.${q}%,readings.meter_id.ilike.${q}%`)
  }

  const { data, error, count } = await query
  if (error) return NextResponse.json({ error: error.message }, { status: 500 })

  const rows = (data ?? []) as Array<{
    id: string
    kwh: number
    issued_at: string
    expires_at: string | null
    retired: boolean
    retired_at: string | null
    retired_by: string | null
    mint_tx_hash: string | null
    energy_type: EnergyType | null
    gs1_link: string | null
    readings: { meter_id: string } | { meter_id: string }[]
  }>

  const hasMore = rows.length > limit
  const page_data = hasMore ? rows.slice(0, limit) : rows
  const next_cursor = hasMore ? page_data[page_data.length - 1].issued_at : null

  // Flatten the joined meter_id onto each row
  const normalized = page_data.map(({ readings, ...cert }) => ({
    ...cert,
    meter_id: Array.isArray(readings) ? readings[0]?.meter_id : readings?.meter_id ?? null,
  }))

  const responseBody = {
    data: normalized,
    next_cursor,
    has_more: hasMore,
    total: count ?? 0,
  }

  // Populate cache (best-effort; failures must not affect the response).
  try {
    const redis = getRedis()
    if (redis) {
      await redis.set(cacheKey, JSON.stringify(responseBody), {
        EX: CERTIFICATES_CACHE_TTL_SECONDS,
      })
    }
  } catch {
    // Cache write failed — response still returned normally
  }

  return NextResponse.json(responseBody, { headers: { 'X-Cache': 'MISS' } })
}

const IssueSchema = z.object({
  cooperative_id: z.string().uuid(),
  reading_ids: z.array(z.string().uuid()).min(1),
  energy_type: z.enum(ENERGY_TYPES).optional(),
})

const SplitSchema = z.object({
  parts: z.number().int().min(2).max(100),
})

/**
 * POST /api/certificates/:id/split
 *
 * Fractionalises a certificate into `parts` equal child certificates, each
 * carrying `kwh / parts`. The original certificate is marked as split (it is
 * NOT retired) and a `split` entry is recorded in `transfer_history`.
 *
 * On-chain: one mint call per fractional amount. If any mint fails, the
 * database changes are rolled back and the split is marked as failed.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params

  if (!z.string().uuid().safeParse(id).success) {
    return NextResponse.json({ error: 'Invalid certificate id' }, { status: 400 })
  }

  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = SplitSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const { parts } = parsed.data
  const db = createServiceClient()

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: cert, error: certError } = await (db as any)
    .from('certificates')
    .select(
      'id, kwh, retired, status, split_at, cooperative_id, owner_id, recipient_id, metadata, reading_id'
    )
    .eq('id', id)
    .single()

  if (certError || !cert) {
    return NextResponse.json({ error: 'Certificate not found' }, { status: 404 })
  }

  if (cert.retired) {
    return NextResponse.json(
      { error: 'Retired certificates cannot be split' },
      { status: 409 }
    )
  }

  if (cert.status === 'split' || cert.split_at) {
    return NextResponse.json(
      { error: 'Certificate has already been split' },
      { status: 409 }
    )
  }

  const kwhPerPart = Number(cert.kwh) / parts

  // Mark the original as split (not retired) and create the child rows.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { data: children, error: insertError } = await (db as any)
    .from('certificates')
    .insert(
      Array.from({ length: parts }, () => ({
        kwh: kwhPerPart,
        cooperative_id: cert.cooperative_id,
        owner_id: cert.owner_id ?? null,
        recipient_id: cert.recipient_id ?? null,
        metadata: cert.metadata ?? null,
        reading_id: cert.reading_id ?? null,
        parent_certificate_id: cert.id,
        retired: false,
      }))
    )
    .select('id, kwh')

  if (insertError || !children) {
    return NextResponse.json(
      { error: insertError?.message ?? 'Failed to create fractional certificates' },
      { status: 500 }
    )
  }

  const childRows = children as Array<{ id: string; kwh: number }>

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: updateError } = await (db as any)
    .from('certificates')
    .update({
      status: 'split',
      split_at: new Date().toISOString(),
      split_into: parts,
    })
    .eq('id', cert.id)

  if (updateError) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any)
      .from('certificates')
      .delete()
      .in('id', childRows.map((c) => c.id))
    return NextResponse.json({ error: updateError.message }, { status: 500 })
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { error: historyError } = await (db as any).from('transfer_history').insert({
    certificate_id: cert.id,
    event_type: 'split',
    from_owner: cert.owner_id ?? null,
    to_owner: cert.owner_id ?? null,
    metadata: {
      parts,
      kwh_per_part: kwhPerPart,
      child_ids: childRows.map((c) => c.id),
    },
  })

  if (historyError) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any)
      .from('certificates')
      .update({ status: null, split_at: null, split_into: null })
      .eq('id', cert.id)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any)
      .from('certificates')
      .delete()
      .in('id', childRows.map((c) => c.id))
    return NextResponse.json({ error: historyError.message }, { status: 500 })
  }

  // On-chain: one mint call per fractional amount.
  const mintedHashes: Array<{ id: string; mint_tx_hash: string }> = []
  try {
    for (const child of childRows) {
      const [minted] = await mintCertificates({
        cooperativeId: cert.cooperative_id,
        readingIds: cert.reading_id ? [cert.reading_id] : [],
        kwh: child.kwh,
      })
      if (!minted) throw new Error('Mint returned no certificate')
      mintedHashes.push({ id: child.id, mint_tx_hash: minted.mint_tx_hash })
    }
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Mint failed'
    // Roll back the split and mark it as failed.
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any)
      .from('certificates')
      .update({ status: 'split_failed', split_at: null, split_into: null })
      .eq('id', cert.id)
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await (db as any)
      .from('certificates')
      .delete()
      .in('id', childRows.map((c) => c.id))
    return NextResponse.json({ error: message }, { status: 502 })
  }

  for (const { id: childId, mint_tx_hash } of mintedHashes) {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { error: mintUpdateError } = await (db as any)
      .from('certificates')
      .update({ mint_tx_hash })
      .eq('id', childId)
    if (mintUpdateError) {
      return NextResponse.json({ error: mintUpdateError.message }, { status: 500 })
    }
  }

  return NextResponse.json(
    {
      data: childRows.map((child) => ({
        ...child,
        mint_tx_hash:
          mintedHashes.find((m) => m.id === child.id)?.mint_tx_hash ?? null,
      })),
      parent_id: cert.id,
      parts,
    },
    { status: 201 }
  )
}

/**
 * POST /api/v1/certificates
 *
 * Issues certificates for the given readings by minting SKWH tokens on
 * Stellar. When the owning cooperative has opted in to EVM NFTs
 * (`evm_nft_enabled`), an ERC-721 token is also minted on the secondary
 * chain via the bridge microservice, with metadata pointing at
 * `/verify/[id]`. EVM mint failures are non-fatal: the Stellar issuance
 * stands and the EVM status is recorded for later retry.
 */
export async function POST(req: NextRequest) {
  let body: unknown
  try {
    body = await req.json()
  } catch {
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = IssueSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const {
    cooperative_id: cooperativeId,
    reading_ids: readingIds,
    energy_type: requestedEnergyType,
  } = parsed.data
  const db = createServiceClient()
>>>> End of SEARCH

<<<<<<< SEARCH
  const evmEnabled = Boolean(
    (cooperative as { evm_nft_enabled?: boolean | null }).evm_nft_enabled
  )

  const results: Array<{
    id: string
    kwh: number
    mint_tx_hash: string
    evm_token_id: string | null
    evm_tx_hash: string | null
    evm_issuance_status: 'skipped' | 'pending' | 'minted' | 'failed'
  }> = []

  for (const cert of minted) {
    let evmTokenId: string | null = null
    let evmTxHash: string | null = null
    let evmStatus: 'skipped' | 'pending' | 'minted' | 'failed' = 'skipped'

    if (evmEnabled) {
      evmStatus = 'pending'
      try {
        const evm = await mintEvmNft({
          certificateId: cert.id,
          cooperativeId,
          kwh: cert.kwh,
          metadataUri: `/verify/${cert.id}`,
        })
        evmTokenId = evm.tokenId
        evmTxHash = evm.txHash
        evmStatus = 'minted'
      } catch {
        // Non-fatal: Stellar issuance already succeeded; record for retry
        evmStatus = 'failed'
      }
    }

    const { error: updateError } = await db
      .from('certificates')
      .update({
        evm_token_id: evmTokenId,
        evm_tx_hash: evmTxHash,
        evm_issuance_status: evmStatus,
      })
      .eq('id', cert.id)

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }

    results.push({
      id: cert.id,
      kwh: cert.kwh,
      mint_tx_hash: cert.mint_tx_hash,
      evm_token_id: evmTokenId,
      evm_tx_hash: evmTxHash,
      evm_issuance_status: evmStatus,
    })
  }
=======
  const evmEnabled = Boolean(
    (cooperative as { evm_nft_enabled?: boolean | null }).evm_nft_enabled
  )

  // Resolve energy_type and GTIN from the source readings' meters so each
  // certificate inherits its meter's energy type and metadata.
  const meterByReading = new Map<string, { energy_type: EnergyType | null; gtin: string | null }>()
  try {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const { data: readingRows } = await (db as any)
      .from('readings')
      .select('id, meters(energy_type, gtin)')
      .in('id', readingIds)

    for (const row of (readingRows ?? []) as Array<{
      id: string
      meters:
        | { energy_type: EnergyType | null; gtin: string | null }
        | Array<{ energy_type: EnergyType | null; gtin: string | null }>
        | null
    }>) {
      const meter = Array.isArray(row.meters) ? row.meters[0] : row.meters
      meterByReading.set(row.id, {
        energy_type: meter?.energy_type ?? null,
        gtin: meter?.gtin ?? null,
      })
    }
  } catch {
    // Non-fatal: fall back to requested energy_type / placeholder GTIN
  }

  const fallbackMeter = meterByReading.values().next().value as
    | { energy_type: EnergyType | null; gtin: string | null }
    | undefined
  const resolvedEnergyType: EnergyType =
    requestedEnergyType ?? fallbackMeter?.energy_type ?? 'solar'
  const resolvedGtin = fallbackMeter?.gtin ?? null

  const results: Array<{
    id: string
    kwh: number
    mint_tx_hash: string
    energy_type: EnergyType
    gs1_link: string
    evm_token_id: string | null
    evm_tx_hash: string | null
    evm_issuance_status: 'skipped' | 'pending' | 'minted' | 'failed'
  }> = []

  for (const cert of minted) {
    let evmTokenId: string | null = null
    let evmTxHash: string | null = null
    let evmStatus: 'skipped' | 'pending' | 'minted' | 'failed' = 'skipped'

    const gs1Link = buildGs1Link(cert.id, resolvedGtin)

    if (evmEnabled) {
      evmStatus = 'pending'
      try {
        const evm = await mintEvmNft({
          certificateId: cert.id,
          cooperativeId,
          kwh: cert.kwh,
          metadataUri: `/verify/${cert.id}`,
        })
        evmTokenId = evm.tokenId
        evmTxHash = evm.txHash
        evmStatus = 'minted'
      } catch {
        // Non-fatal: Stellar issuance already succeeded; record for retry
        evmStatus = 'failed'
      }
    }

    const { error: updateError } = await db
      .from('certificates')
      .update({
        evm_token_id: evmTokenId,
        evm_tx_hash: evmTxHash,
        evm_issuance_status: evmStatus,
        energy_type: resolvedEnergyType,
        gs1_link: gs1Link,
      })
      .eq('id', cert.id)

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }

    results.push({
      id: cert.id,
      kwh: cert.kwh,
      mint_tx_hash: cert.mint_tx_hash,
      energy_type: resolvedEnergyType,
      gs1_link: gs1Link,
      evm_token_id: evmTokenId,
      evm_tx_hash: evmTxHash,
      evm_issuance_status: evmStatus,
    })
  }

  // Verify the cooperative exists and read its EVM opt-in flag
  const { data: cooperative, error: coopError } = await db
    .from('cooperatives')
    .select('id, evm_nft_enabled')
    .eq('id', cooperativeId)
    .single()

  if (coopError || !cooperative) {
    return NextResponse.json({ error: 'Cooperative not found' }, { status: 404 })
  }

  // Mint the SKWH tokens on Stellar
  let minted: Array<{ id: string; kwh: number; mint_tx_hash: string }>
  try {
    minted = await mintCertificates({ cooperativeId, readingIds })
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Mint failed'
    return NextResponse.json({ error: message }, { status: 502 })
  }

  const evmEnabled = Boolean(
    (cooperative as { evm_nft_enabled?: boolean | null }).evm_nft_enabled
  )

  const results: Array<{
    id: string
    kwh: number
    mint_tx_hash: string
    evm_token_id: string | null
    evm_tx_hash: string | null
    evm_issuance_status: 'skipped' | 'pending' | 'minted' | 'failed'
  }> = []

  for (const cert of minted) {
    let evmTokenId: string | null = null
    let evmTxHash: string | null = null
    let evmStatus: 'skipped' | 'pending' | 'minted' | 'failed' = 'skipped'

    if (evmEnabled) {
      evmStatus = 'pending'
      try {
        const evm = await mintEvmNft({
          certificateId: cert.id,
          cooperativeId,
          kwh: cert.kwh,
          metadataUri: `/verify/${cert.id}`,
        })
        evmTokenId = evm.tokenId
        evmTxHash = evm.txHash
        evmStatus = 'minted'
      } catch {
        // Non-fatal: Stellar issuance already succeeded; record for retry
        evmStatus = 'failed'
      }
    }

    // The certificates table is part of the Supabase Realtime publication, so
    // this UPDATE is broadcast to the `cooperative:<cooperative_id>` channel.
    // cooperative_id is included in the payload so the channel filter matches.
    const { error: updateError } = await db
      .from('certificates')
      .update({
        cooperative_id: cooperativeId,
        evm_token_id: evmTokenId,
        evm_tx_hash: evmTxHash,
        evm_issuance_status: evmStatus,
      })
      .eq('id', cert.id)

    if (updateError) {
      return NextResponse.json({ error: updateError.message }, { status: 500 })
    }

    results.push({
      id: cert.id,
      kwh: cert.kwh,
      mint_tx_hash: cert.mint_tx_hash,
      evm_token_id: evmTokenId,
      evm_tx_hash: evmTxHash,
      evm_issuance_status: evmStatus,
    })
  }

  // Invalidate cached certificate lists for this cooperative after minting
  await invalidateCertificatesCache(cooperativeId)

  // Issuance INSERTs into `certificates` are published via Supabase Realtime
  // and broadcast to the matching `cooperative:<cooperative_id>` channel.
  return NextResponse.json({ data: results }, { status: 201 })
}
