import { NextRequest, NextResponse } from 'next/server'
import { verifyAsync } from '@noble/ed25519'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { anchorReading, mintCertificates } from '@/lib/stellar'
import { computeReadingHash } from '@/lib/crypto'
import { kwhToStroops } from '@solarproof/stellar'
import { invalidateCert } from '@/lib/cache'
import { getIdempotentResponse, storeIdempotentResponse } from '@/lib/idempotency'
import { isApiKeyExpired } from '@/lib/meter-api-keys'

const ReadingSchema = z.object({
  meter_id: z.string().uuid(),
  kwh: z.number().positive(),
  timestamp: z.number().int().positive(),
  signature_hex: z.string().trim().length(128),
})

const MAX_BATCH_SIZE = 50
const BATCH_RATE_LIMIT_SECONDS = 10

const BatchSchema = z.array(ReadingSchema).min(1).max(MAX_BATCH_SIZE)

function extractErrorMessage(err: unknown): string {
  if (err instanceof Error) return err.message
  if (typeof err === 'string') return err
  try { return JSON.stringify(err) } catch { return 'Unknown error' }
}

function isAlreadyAnchoredError(err: unknown): boolean {
  const msg = extractErrorMessage(err).toLowerCase()
  return msg.includes('alreadyanchored') || msg.includes('reading already anchored') || msg.includes('duplicate')
}

type ReadingResult =
  | { index: number; status: 'success'; reading_id: string; anchor_tx_hash: string; mint_tx_hash: string }
  | { index: number; status: 'error'; error: string; code: number }

type SucceededReading = { index: number; reading_id: string; anchor_tx_hash: string; mint_tx_hash: string }
type FailedReading = { index: number; error: string }

type MeterRow = { id: string; pubkey_hex: string; cooperative_id: string; api_key_expires_at: string | null; cooperatives: { admin_address: string } | null }

/**
 * POST /api/readings/batch
 *
 * Accepts up to 50 signed meter readings. Each is validated, anchored,
 * and minted independently; partial success is returned.
 *
 * Supports idempotency via the `Idempotency-Key` header, which applies to the
 * entire batch. Duplicate requests with the same key return the cached
 * response without re-processing.
 *
 * Rate limited to 1 batch per 10 seconds per meter.
 *
 * Body: Array of { meter_id, kwh, timestamp, signature_hex }
 * Response: { succeeded: [...], failed: [{ index, error }] }
 */
export async function POST(req: NextRequest) {
  // --- Idempotency check (applies to the entire batch) ---
  const idempotencyKey = req.headers.get('Idempotency-Key')
  if (idempotencyKey) {
    const cached = await getIdempotentResponse(idempotencyKey)
    if (cached) {
      return NextResponse.json(cached.body, { status: cached.status })
    }
  }

  const body = await req.json().catch(() => null)
  if (!Array.isArray(body)) {
    return NextResponse.json({ error: 'Request body must be an array of readings' }, { status: 400 })
  }
  if (body.length === 0) {
    return NextResponse.json({ error: 'Batch must contain at least 1 reading' }, { status: 400 })
  }
  if (body.length > MAX_BATCH_SIZE) {
    return NextResponse.json(
      { error: `Batch must contain at most ${MAX_BATCH_SIZE} readings` },
      { status: 400 }
    )
  }

  const db = createServiceClient()

  // Validate each reading independently so one bad entry doesn't fail the batch.
  const parsedEntries = body.map((entry, index) => {
    const result = ReadingSchema.safeParse(entry)
    return { index, result }
  })

  const validReadings = parsedEntries
    .filter((e): e is { index: number; result: z.SafeParseSuccess<z.infer<typeof ReadingSchema>> } => e.result.success)
    .map(e => ({ index: e.index, reading: e.result.data }))

  const preFailures: ReadingResult[] = parsedEntries
    .filter(e => !e.result.success)
    .map(e => ({
      index: e.index,
      status: 'error' as const,
      error: e.result.success ? 'Invalid reading' : (e.result.error.issues[0]?.message ?? 'Invalid reading'),
      code: 400,
    }))

  // Fetch all unique meters in one query
  const meterIds = [...new Set(validReadings.map(r => r.reading.meter_id))]
  const { data: meters } = meterIds.length > 0
    ? await db
        .from('meters')
        .select('id, pubkey_hex, cooperative_id, revoked_at, api_key_expires_at, cooperatives(admin_address)')
        .in('id', meterIds)
        .eq('active', true)
        .is('revoked_at', null) as { data: (MeterRow & { revoked_at: string | null })[] | null }
    : { data: [] as (MeterRow & { revoked_at: string | null })[] }

  const meterMap = new Map((meters ?? []).map(m => [m.id, m]))

  // --- Per-meter rate limit: 1 batch per 10 seconds ---
  const rateLimitedMeters = new Set<string>()
  const nowMs = Date.now()
  const windowStart = new Date(nowMs - BATCH_RATE_LIMIT_SECONDS * 1000).toISOString()

  if (meterIds.length > 0) {
    const { data: recentBatches } = await db
      .from('reading_batches')
      .select('meter_id')
      .in('meter_id', meterIds)
      .gte('created_at', windowStart) as { data: { meter_id: string }[] | null }

    for (const row of recentBatches ?? []) {
      rateLimitedMeters.add(row.meter_id)
    }
  }

  const processedResults = await Promise.all(
    validReadings.map(async ({ index, reading }): Promise<ReadingResult> => {
      const { meter_id, kwh, timestamp, signature_hex } = reading

      const meter = meterMap.get(meter_id)
      if (!meter) return { index, status: 'error', error: 'Meter not found or inactive', code: 404 }

      if (isApiKeyExpired(meter.api_key_expires_at)) {
        return { index, status: 'error', error: 'Meter API key expired', code: 401 }
      }

      if (rateLimitedMeters.has(meter_id)) {
        return {
          index,
          status: 'error',
          error: `Rate limit exceeded: only 1 batch per ${BATCH_RATE_LIMIT_SECONDS}s per meter`,
          code: 429,
        }
      }

      const kwhStroops = kwhToStroops(kwh)
      const readingHash = computeReadingHash(meter_id, kwhStroops, BigInt(timestamp))

      const sigValid = await verifyAsync(
        Buffer.from(signature_hex, 'hex'),
        readingHash,
        Buffer.from(meter.pubkey_hex, 'hex')
      ).catch(() => false)

      if (!sigValid) return { index, status: 'error', error: 'Invalid meter signature', code: 401 }

      const { data: row, error: insertErr } = await db
        .from('readings')
        .insert({
          meter_id,
          kwh,
          timestamp: new Date(timestamp * 1000).toISOString(),
          reading_hash: readingHash.toString('hex'),
          signature_hex,
          anchored: false,
          minted: false,
        })
        .select()
        .single()

      if (insertErr || !row) return { index, status: 'error', error: 'Failed to save reading', code: 500 }

      let anchorTxHash: string
      try {
        anchorTxHash = await anchorReading({ readingHash })
        await db.from('readings').update({ anchored: true, anchor_tx_hash: anchorTxHash }).eq('id', row.id)
      } catch (err) {
        const error = isAlreadyAnchoredError(err) ? 'Reading already anchored' : extractErrorMessage(err)
        const code = isAlreadyAnchoredError(err) ? 409 : 500
        return { index, status: 'error', error, code }
      }

      try {
        const cooperative = meter.cooperatives as { admin_address: string } | null
        const recipient = cooperative?.admin_address
        if (!recipient) throw new Error('No cooperative admin address')

        const mintTxHash = await mintCertificates(recipient, kwh)
        await db.from('readings').update({ minted: true, mint_tx_hash: mintTxHash }).eq('id', row.id)
        await db.from('certificates').insert({
          cooperative_id: meter.cooperative_id,
          reading_id: row.id,
          reading_hash: readingHash.toString('hex'),
          anchor_tx_hash: anchorTxHash,
          mint_tx_hash: mintTxHash,
          kwh,
          issued_at: new Date().toISOString(),
          retired: false,
        })
        await invalidateCert(row.id, readingHash.toString('hex'), mintTxHash)

        return { index, status: 'success', reading_id: row.id, anchor_tx_hash: anchorTxHash, mint_tx_hash: mintTxHash }
      } catch (err) {
        return { index, status: 'error', error: extractErrorMessage(err), code: 500 }
      }
    })
  )

  const results: ReadingResult[] = [...preFailures, ...processedResults].sort((a, b) => a.index - b.index)

  const succeeded: SucceededReading[] = results
    .filter((r): r is Extract<ReadingResult, { status: 'success' }> => r.status === 'success')
    .map(r => ({
      index: r.index,
      reading_id: r.reading_id,
      anchor_tx_hash: r.anchor_tx_hash,
      mint_tx_hash: r.mint_tx_hash,
    }))

  const failed: FailedReading[] = results
    .filter((r): r is Extract<ReadingResult, { status: 'error' }> => r.status === 'error')
    .map(r => ({ index: r.index, error: r.error }))

  // Record the batch for each meter that had at least one successful reading
  // so the per-meter rate limit applies to the whole batch.
  const succeededMeterIds = [
    ...new Set(
      results
        .filter((r): r is Extract<ReadingResult, { status: 'success' }> => r.status === 'success')
        .map(r => validReadings.find(v => v.index === r.index)?.reading.meter_id)
        .filter((id): id is string => Boolean(id))
    ),
  ]

  if (succeededMeterIds.length > 0) {
    await db.from('reading_batches').insert(
      succeededMeterIds.map(meter_id => ({ meter_id, created_at: new Date(nowMs).toISOString() }))
    )
  }

  const httpStatus = succeeded.length === 0 ? 400 : 207

  const responseBody = { succeeded, failed }

  if (idempotencyKey) {
    await storeIdempotentResponse(idempotencyKey, { body: responseBody, status: httpStatus })
  }

  return NextResponse.json(responseBody, { status: httpStatus })
}
