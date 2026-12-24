import type { SupabaseClient } from '@supabase/supabase-js'
import type { CertificateRow, Logger } from './types'

export interface RealtimeHandle {
  stop(): Promise<void>
}

/** Minimal shape of the Supabase realtime payload we rely on. */
export interface CertificateChange {
  eventType: 'INSERT' | 'UPDATE' | 'DELETE'
  new: Partial<CertificateRow> | Record<string, never>
}

/** True when a change means "this certificate needs an ERC-1888 token". */
export function needsIssuance(change: CertificateChange): string | null {
  if (change.eventType !== 'INSERT' && change.eventType !== 'UPDATE') return null
  const row = change.new as Partial<CertificateRow>
  if (!row || typeof row.id !== 'string') return null
  if (row.erc1888_token_id) return null
  return row.erc1888_issuance_status === 'pending' ? row.id : null
}

/**
 * Subscribe to certificate INSERT/UPDATE events. New rows are created with
 * `erc1888_issuance_status = 'pending'`, and operators re-queue failed ones by
 * resetting that column, so both feed the same handler.
 *
 * The handler is invoked fire-and-forget and any error it throws is contained:
 * a failing certificate can never tear down the subscription. supabase-js
 * rejoins dropped channels on its own; the periodic reconcile pass in
 * `bridge.ts` covers events missed while disconnected.
 */
export function startRealtime(
  client: SupabaseClient,
  onCertificate: (certificateId: string) => Promise<unknown>,
  logger: Logger
): RealtimeHandle {
  const channel = client
    .channel('bridge-certificates')
    .on(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'certificates' },
      (raw: unknown) => {
        const payload = raw as CertificateChange
        const id = needsIssuance(payload)
        if (!id) return
        logger.info({ certificate_id: id, event: payload.eventType }, 'bridge.certificate_event')
        Promise.resolve()
          .then(() => onCertificate(id))
          .catch((err: unknown) => {
            logger.error(
              { certificate_id: id, error: err instanceof Error ? err.message : String(err) },
              'bridge.handler_error'
            )
          })
      }
    )
    .subscribe((status: string, err?: Error) => {
      if (status === 'SUBSCRIBED') logger.info({}, 'bridge.realtime_subscribed')
      else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        logger.warn({ status, error: err?.message }, 'bridge.realtime_unavailable')
      }
    })

  return {
    async stop() {
      try {
        await client.removeChannel(channel)
      } catch (err) {
        logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'bridge.realtime_stop_failed')
      }
    },
  }
}
