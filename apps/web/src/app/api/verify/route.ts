import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createAnonClient } from '@/lib/supabase'
import { getCachedCert, setCachedCert } from '@/lib/cache'
import { stellarExplorerUrl, type NetworkName } from '@solarproof/stellar'
import { env } from '@/env'
import { verifyBotToken } from '@/lib/bot-protection'
import { checkRateLimit } from '@/lib/rate-limit'
import { createRequestLogger } from '@/lib/logger'

const UNVERIFIED_RATE_LIMIT = 5
const RATE_LIMIT_WINDOW_MS = 60_000

function getClientIp(req: NextRequest): string {
  const forwarded = req.headers.get('x-forwarded-for')
  if (forwarded) return forwarded.split(',')[0]!.trim()
  return req.headers.get('x-real-ip') ?? 'unknown'
}

function isAdminRequest(req: NextRequest): boolean {
  const adminToken = env.ADMIN_API_TOKEN
  if (!adminToken) return false
  const provided = req.headers.get('x-admin-token')
  return provided === adminToken
}

// UUID or 64-char hex hash (reading_hash / tx_hash)
const VerifyQuerySchema = z.object({
  id: z.string().trim().regex(/^[0-9a-f]{64}$|^[0-9a-f-]{36}$/i, 'id must be a UUID or 64-char hex hash'),
})

// 64-char hex reading hash
const ReadingVerifyQuerySchema = z.object({
  reading: z.string().trim().regex(/^[0-9a-f]{64}$/i, 'reading must be a 64-char hex hash'),
})

/**
 * GET /api/verify?id=<certificate_id_or_reading_hash_or_tx_hash>
 *
 * Public endpoint — no auth required.
 * Returns the full chain of custody for a certificate.
 * Results are cached in Redis for 60 s (TTL defined in cache.ts).
 */
export async function GET(req: NextRequest) {
  const logger = createRequestLogger(req)
  const correlationHeaders = { 'X-Correlation-Id': logger.correlationId }

  // Internal service calls (admin token) bypass bot protection and rate limiting
  const isAdmin = isAdminRequest(req)

  if (!isAdmin) {
    const ip = getClientIp(req)
    const rate = await checkRateLimit(`verify:${ip}`, UNVERIFIED_RATE_LIMIT, RATE_LIMIT_WINDOW_MS)
    if (!rate.allowed) {
      logger.warn('verify rate limit exceeded', { ip })
      return NextResponse.json(
        { error: 'Too many requests' },
        {
          status: 429,
          headers: {
            ...correlationHeaders,
            'Retry-After': String(Math.ceil(rate.resetMs / 1000)),
            'Cache-Control': 'no-store',
          },
        },
      )
    }

    const botToken =
      req.headers.get('cf-turnstile-response') ??
      req.headers.get('x-hcaptcha-response') ??
      req.nextUrl.searchParams.get('bot_token') ??
      undefined
    const botOk = await verifyBotToken(botToken, ip)
    if (!botOk) {
      logger.warn('verify bot verification failed', { ip })
      return NextResponse.json(
        { error: 'Bot verification failed' },
        { status: 403, headers: { ...correlationHeaders, 'Cache-Control': 'no-store' } },
      )
    }
  }

  const queryParams = Object.fromEntries(req.nextUrl.searchParams.entries())

  // Reading-level verification: /api/verify?reading=<64_hex>
  if (queryParams.reading !== undefined) {
    const parsedReading = ReadingVerifyQuerySchema.safeParse(queryParams)
    if (!parsedReading.success) {
      logger.warn('verify invalid reading param', { errors: parsedReading.error.flatten() })
      return NextResponse.json(
        { error: parsedReading.error.flatten() },
        { status: 400, headers: correlationHeaders },
      )
    }
    const readingHash = parsedReading.data.reading

    const db = createAnonClient()
    const { data: reading } = await db
      .from('readings')
      .select('*')
      .eq('reading_hash', readingHash)
      .maybeSingle()

    if (!reading) {
      logger.info('verify reading not found', { readingHash })
      return NextResponse.json(
        { error: 'Reading not found', message: `No reading found for "${readingHash}".` },
        { status: 404, headers: correlationHeaders },
      )
    }

    const { data: cert } = await db
      .from('certificates')
      .select('*')
      .eq('reading_id', reading.id)
      .maybeSingle()

    const network = (env.NEXT_PUBLIC_STELLAR_NETWORK ?? 'testnet') as NetworkName
    const anchorTx: string | null = cert?.anchor_tx_hash ?? reading.anchor_tx_hash ?? null
    const anchorLedger: number | null = cert?.anchor_ledger ?? reading.anchor_ledger ?? null
    const anchored = Boolean(anchorTx || anchorLedger)

    logger.info('verify reading resolved', {
      readingHash,
      anchored,
      certificateId: cert?.id ?? null,
    })

    return NextResponse.json(
      {
        reading: {
          id: reading.id,
          meter_id: reading.meter_id,
          meter_name: reading.meter_name ?? null,
          reading_hash: reading.reading_hash,
          kwh: reading.kwh,
          timestamp: reading.timestamp,
          signature_hex: reading.signature_hex,
        },
        anchored,
        anchor_status: anchored ? 'anchored' : 'not_yet_anchored',
        anchor_ledger: anchorLedger,
        anchor_tx: anchorTx,
        anchor_explorer: anchorTx ? stellarExplorerUrl('tx', anchorTx, network) : null,
        certificate_id: cert?.id ?? null,
        certificate: cert
          ? {
              id: cert.id,
              kwh: cert.kwh,
              issued_at: cert.issued_at,
              retired: cert.retired,
              retired_at: cert.retired_at,
              retired_by: cert.retired_by,
            }
          : null,
      },
      {
        headers: {
          ...correlationHeaders,
          'Cache-Control': 'public, max-age=60, stale-while-revalidate=30',
        },
      },
    )
  }

  const parsed = VerifyQuerySchema.safeParse(queryParams)
  if (!parsed.success) {
    logger.warn('verify invalid query', { errors: parsed.error.flatten() })
    return NextResponse.json(
      { error: parsed.error.flatten() },
      { status: 400, headers: { ...correlationHeaders, 'Cache-Control': 'no-store' } },
    )
  }
  const { id } = parsed.data

  // Cache lookup
  const cached = await getCachedCert<unknown>(id)
  if (cached) {
    logger.info('verify cache hit', { id })
    return NextResponse.json(cached, {
      headers: {
        ...correlationHeaders,
        'Cache-Control': 'public, max-age=60, stale-while-revalidate=30',
        'X-Cache': 'HIT',
      },
    })
  }

  // Try certificate ID first, then reading_hash, then mint_tx_hash, then anchor_tx_hash
  // Use separate parameterised filters instead of raw .or() interpolation
  const db = createAnonClient()
  let cert = null
  for (const column of ['id', 'reading_hash', 'mint_tx_hash', 'anchor_tx_hash'] as const) {
    const { data } = await db.from('certificates').select('*').eq(column, id).maybeSingle()
    if (data) { cert = data; break }
  }

  if (!cert) {
    logger.info('verify certificate not found', { id })
    return NextResponse.json(
      { error: 'Certificate not found', message: `No certificate found for "${id}".` },
      { status: 404, headers: { ...correlationHeaders, 'Cache-Control': 'no-store' } },
    )
  }

  // Fetch the associated reading for full audit trail
  const { data: reading } = await db
    .from('readings')
    .select('*')
    .eq('id', cert.reading_id)
    .single()

  const network = (env.NEXT_PUBLIC_STELLAR_NETWORK ?? 'testnet') as NetworkName

  const chain = {
    certificate: {
      id: cert.id,
      kwh: cert.kwh,
      issued_at: cert.issued_at,
      retired: cert.retired,
      retired_at: cert.retired_at,
      retired_by: cert.retired_by,
    },
    on_chain: {
      anchor_tx: cert.anchor_tx_hash,
      anchor_explorer: stellarExplorerUrl('tx', cert.anchor_tx_hash, network),
      mint_tx: cert.mint_tx_hash,
      mint_explorer: stellarExplorerUrl('tx', cert.mint_tx_hash, network),
      energy_token_id: env.NEXT_PUBLIC_ENERGY_TOKEN_ID,
      energy_token_explorer: stellarExplorerUrl('contract', env.NEXT_PUBLIC_ENERGY_TOKEN_ID, network),
      audit_registry_id: env.NEXT_PUBLIC_AUDIT_REGISTRY_ID,
      audit_registry_explorer: stellarExplorerUrl('contract', env.NEXT_PUBLIC_AUDIT_REGISTRY_ID, network),
    },
    meter_proof: reading
      ? {
          meter_id: reading.meter_id,
          reading_hash: reading.reading_hash,
          signature_hex: reading.signature_hex,
          kwh: reading.kwh,
          timestamp: reading.timestamp,
          verified: true,
        }
      : null,
  }

  await setCachedCert(id, chain)

  logger.info('verify cache miss', { id })
  return NextResponse.json(chain, {
    headers: {
      ...correlationHeaders,
      'Cache-Control': 'public, max-age=60, stale-while-revalidate=30',
      'X-Cache': 'MISS',
    },
  })
}
