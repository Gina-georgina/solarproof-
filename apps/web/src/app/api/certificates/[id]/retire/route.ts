import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import { createServiceClient } from '@/lib/supabase'
import { retireCertificate } from '@/lib/stellar'
import { fireWebhook } from '@/lib/webhooks'
import { triggerIRecRetirement } from '@/lib/irec-bridge'
import { sendRetiredEmail } from '@/lib/email'
import { emitCertificateEvent } from '@/lib/notifications'
import { invalidateCertificateCache, invalidateCertificateListCache } from '@/lib/cache'
import { purgeVerifyCache } from '@/lib/cdn-cache'
import { requireAuth, isAuthError } from '@/lib/auth'
import { requireRole } from '@/lib/cooperative-rbac'

const RetireSchema = z.object({ wallet_address: z.string().trim().min(1) })
const ParamsSchema = z.object({ id: z.string().uuid() })

/**
 * POST /api/certificates/:id/retire
 *
 * Retires a certificate by calling the energy_token burn function on Soroban,
 * records the retirement in Supabase, and emits a retirement_events audit record.
 *
 * Requires an operator session with the `admin` role in the certificate's
 * cooperative: viewers get 403, and certificates of other cooperatives read as
 * 404 (#801).
 *
 * Body: { wallet_address }
 * Returns 409 if certificate already retired.
 */
export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const auth = await requireAuth(req)
  if (isAuthError(auth)) return auth

  const forbidden = await requireRole(auth, ['admin'])
  if (forbidden) return forbidden

  const parsedParams = ParamsSchema.safeParse(await params)
  if (!parsedParams.success) {
    return NextResponse.json({ error: parsedParams.error.flatten() }, { status: 400 })
  }
  const { id } = parsedParams.data

  const body = await req.json().catch(() => null)
  const parsed = RetireSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const { wallet_address } = parsed.data
  const db = createServiceClient()

  const { data: cert } = await db.from('certificates').select('*').eq('id', id).single()
  // Cross-cooperative access is reported as "not found" to avoid leaking ids.
  if (!cert || cert.cooperative_id !== auth.cooperativeId) {
    return NextResponse.json({ error: 'Certificate not found' }, { status: 404 })
  }

  if (cert.retired) {
    return NextResponse.json({ error: 'Certificate already retired' }, { status: 409 })
  }

  if (cert.expires_at && new Date(cert.expires_at).getTime() <= Date.now()) {
    return NextResponse.json(
      {
        error: `Certificate expired on ${new Date(cert.expires_at).toISOString()} and can no longer be retired`,
      },
      { status: 400 }
    )
  }

  // Call energy_token burn on Soroban
  let retireTxHash: string
  try {
    retireTxHash = await retireCertificate(wallet_address, cert.kwh)
  } catch (err) {
    const message = err instanceof Error ? err.message : 'Retire transaction failed'
    return NextResponse.json({ error: message }, { status: 500 })
  }

  const retiredAt = new Date().toISOString()

  // Update certificate with retirement details and tx hash.
  // This UPDATE is broadcast via Supabase Realtime (certificates publication)
  // to the matching cooperative_id channel; cooperative_id is included in the
  // returned row so subscribers can route the event.
  const { data: updated, error: updateErr } = await db
    .from('certificates')
    .update({
      retired: true,
      retired_at: retiredAt,
      retired_by: wallet_address,
      retire_tx_hash: retireTxHash,
    })
    .eq('id', id)
    .select('id, cooperative_id, retired, retired_at, retired_by, retire_tx_hash')
    .single()

  if (updateErr || !updated) {
    return NextResponse.json({ error: 'Failed to update certificate status' }, { status: 500 })
  }

  // Invalidate Redis caches so neither the public /verify endpoint nor the
  // cooperative certificate list serves stale retired=false data.
  await Promise.allSettled([
    invalidateCertificateCache(updated.id, cert.cert_hash ?? updated.cert_hash),
    invalidateCertificateListCache(updated.cooperative_id),
    purgeVerifyCache(updated.id, cert.cert_hash ?? updated.cert_hash),
  ])

  void emitCertificateEvent(updated.cooperative_id, updated.id, 'retired', {
    retired_by: updated.retired_by ?? wallet_address,
    retire_tx_hash: retireTxHash,
    kwh: cert.kwh,
  })

  void fireWebhook(updated.cooperative_id, 'retire', {
    certificate_id: updated.id,
    retired_by: updated.retired_by,
    retire_tx_hash: retireTxHash,
  })

  const notifyEmail = process.env.NOTIFICATION_EMAIL
  if (notifyEmail) {
    void sendRetiredEmail(notifyEmail, {
      certificate_id: updated.id,
      retired_by: updated.retired_by ?? wallet_address,
      retire_tx_hash: retireTxHash,
      kwh: cert.kwh,
    })
  }

  // Level 3 integration: Bridge retirement to I-REC registry
  void triggerIRecRetirement({
    beneficiary: wallet_address,
    volumeWh: cert.kwh * 1000,
    vintageStart: new Date(cert.issued_at).toISOString(),
    vintageEnd: new Date(cert.expires_at ?? cert.issued_at).toISOString(),
    notes: `Retired via SolarProof: ${cert.id}`,
  })

  return NextResponse.json({
    id: updated.id,
    retired: updated.retired,
    retired_at: updated.retired_at,
    retired_by: updated.retired_by,
    retire_tx_hash: retireTxHash,
  })
}
