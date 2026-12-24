import type { SupabaseClient } from '@supabase/supabase-js'
import type { CertificateRow, CertificateStore, IssuanceResult } from './types'

const COLUMNS =
  'id, cooperative_id, reading_id, reading_hash, anchor_tx_hash, mint_tx_hash, kwh, issued_at, ' +
  'erc1888_token_id, erc1888_issuance_status, erc1888_attempts'

/**
 * Supabase-backed certificate store. Uses the service role (the bridge is a
 * trusted backend service with no user session) and writes only the erc1888_*
 * columns. See docs/adr/007-supabase-service-role-usage.md.
 */
export function createSupabaseStore(client: SupabaseClient): CertificateStore {
  return {
    async getCertificate(id) {
      const { data, error } = await client.from('certificates').select(COLUMNS).eq('id', id).maybeSingle()
      if (error) throw new Error(`failed to load certificate ${id}: ${error.message}`)
      return (data as CertificateRow | null) ?? null
    },

    async listPending(limit) {
      const { data, error } = await client
        .from('certificates')
        .select(COLUMNS)
        .eq('erc1888_issuance_status', 'pending')
        .is('erc1888_token_id', null)
        .order('issued_at', { ascending: true })
        .limit(limit)
      if (error) throw new Error(`failed to list pending certificates: ${error.message}`)
      return (data as CertificateRow[] | null) ?? []
    },

    async markIssued(id, result: IssuanceResult) {
      // `is null` guard: never overwrite a token id that is already recorded.
      const { error } = await client
        .from('certificates')
        .update({
          erc1888_token_id: result.tokenId,
          erc1888_tx_hash: result.txHash,
          erc1888_issuance_status: 'issued',
          erc1888_issued_at: new Date().toISOString(),
          erc1888_last_error: null,
        })
        .eq('id', id)
        .is('erc1888_token_id', null)
      if (error) throw new Error(`failed to persist token id for ${id}: ${error.message}`)
    },

    async markFailed(id, reason, attempts) {
      const { error } = await client
        .from('certificates')
        .update({
          erc1888_issuance_status: 'failed',
          erc1888_last_error: reason.slice(0, 500),
          erc1888_attempts: attempts,
        })
        .eq('id', id)
        .is('erc1888_token_id', null)
      if (error) throw new Error(`failed to record failure for ${id}: ${error.message}`)
    },
  }
}
