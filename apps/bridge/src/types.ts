/** Minimal logger contract (pino satisfies it). */
export interface Logger {
  info(obj: Record<string, unknown>, msg?: string): void
  warn(obj: Record<string, unknown>, msg?: string): void
  error(obj: Record<string, unknown>, msg?: string): void
}

export type IssuanceStatus = 'pending' | 'issued' | 'failed'

/** The subset of a `certificates` row the bridge reads. */
export interface CertificateRow {
  id: string
  cooperative_id: string
  reading_id: string
  reading_hash: string
  anchor_tx_hash: string
  mint_tx_hash: string
  /** numeric(12,4) — PostgREST may deliver it as a number or a string. */
  kwh: number | string
  issued_at: string
  erc1888_token_id: string | null
  erc1888_issuance_status: IssuanceStatus | null
  erc1888_attempts?: number | null
}

/** Parameters of ERC-1888 `issue(_to, _validityData, _topic, _value, _data)`. */
export interface IssuanceRequest {
  to: string
  validityData: string
  topic: bigint
  /** Energy in Wh. */
  value: bigint
  /** 0x-prefixed hex of the JSON metadata linking the two chains. */
  data: string
}

export interface IssuanceResult {
  tokenId: string
  txHash: string
}

export interface EnergyWebIssuer {
  issue(request: IssuanceRequest): Promise<IssuanceResult>
}

export interface CertificateStore {
  getCertificate(id: string): Promise<CertificateRow | null>
  /** Certificates awaiting issuance (status pending, no token id), oldest first. */
  listPending(limit: number): Promise<CertificateRow[]>
  markIssued(id: string, result: IssuanceResult): Promise<void>
  markFailed(id: string, reason: string, attempts: number): Promise<void>
}

export interface BridgeConfig {
  supabaseUrl: string
  supabaseServiceRoleKey: string
  rpcUrl: string
  issuerPrivateKey: string
  issuanceContract: string
  certificateTopic: bigint
  /** Recipient of issued tokens; defaults to the issuer wallet address. */
  beneficiary: string | null
  confirmations: number
  maxRetries: number
  retryBaseMs: number
  reconcileIntervalMs: number
}
