import type { SupabaseClient } from '@supabase/supabase-js'
import { startRealtime, type RealtimeHandle } from './realtime'
import type { Processor } from './processor'
import type { CertificateStore, Logger } from './types'

const RECONCILE_BATCH = 50

export interface BridgeDeps {
  client: SupabaseClient
  store: CertificateStore
  processor: Processor
  logger: Logger
  reconcileIntervalMs: number
}

/**
 * Wires realtime events to the processor and adds a periodic reconcile pass.
 * Realtime is the fast path; reconcile catches certificates whose event was
 * missed (bridge restart, dropped websocket) and runs once at startup.
 */
export function createBridge(deps: BridgeDeps) {
  const { client, store, processor, logger, reconcileIntervalMs } = deps
  let realtime: RealtimeHandle | null = null
  let timer: ReturnType<typeof setInterval> | null = null
  let reconciling = false

  async function reconcile(): Promise<number> {
    if (reconciling) return 0
    reconciling = true
    try {
      const pending = await store.listPending(RECONCILE_BATCH)
      if (pending.length > 0) logger.info({ count: pending.length }, 'bridge.reconcile_pending')
      for (const cert of pending) {
        await processor.processCertificate(cert.id)
      }
      return pending.length
    } catch (err) {
      // Best-effort: a failed reconcile pass is retried on the next tick.
      logger.warn({ error: err instanceof Error ? err.message : String(err) }, 'bridge.reconcile_failed')
      return 0
    } finally {
      reconciling = false
    }
  }

  return {
    reconcile,

    async start(): Promise<void> {
      realtime = startRealtime(client, (id) => processor.processCertificate(id), logger)
      await reconcile()
      timer = setInterval(() => void reconcile(), reconcileIntervalMs)
      // Do not keep the process alive just for the timer.
      timer.unref?.()
      logger.info({ reconcile_interval_ms: reconcileIntervalMs }, 'bridge.started')
    },

    async stop(): Promise<void> {
      if (timer) clearInterval(timer)
      timer = null
      await realtime?.stop()
      realtime = null
      logger.info({}, 'bridge.stopped')
    },
  }
}
