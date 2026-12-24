import { vi } from 'vitest'
import type { CertificateRow, CertificateStore, EnergyWebIssuer, Logger } from '../types'

export function makeLogger(): Logger & { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn>; error: ReturnType<typeof vi.fn> } {
  return { info: vi.fn(), warn: vi.fn(), error: vi.fn() }
}

export function makeCert(overrides: Partial<CertificateRow> = {}): CertificateRow {
  return {
    id: 'cert-1',
    cooperative_id: 'coop-1',
    reading_id: 'reading-1',
    reading_hash: 'ab'.repeat(32),
    anchor_tx_hash: 'anchor-tx',
    mint_tx_hash: 'mint-tx',
    kwh: 12.5,
    issued_at: '2026-07-03T10:00:00.000Z',
    erc1888_token_id: null,
    erc1888_issuance_status: 'pending',
    erc1888_attempts: 0,
    ...overrides,
  }
}

export function makeStore(cert: CertificateRow | null = makeCert()): CertificateStore & {
  getCertificate: ReturnType<typeof vi.fn>
  listPending: ReturnType<typeof vi.fn>
  markIssued: ReturnType<typeof vi.fn>
  markFailed: ReturnType<typeof vi.fn>
} {
  return {
    getCertificate: vi.fn().mockResolvedValue(cert),
    listPending: vi.fn().mockResolvedValue([]),
    markIssued: vi.fn().mockResolvedValue(undefined),
    markFailed: vi.fn().mockResolvedValue(undefined),
  }
}

export function makeIssuer(): EnergyWebIssuer & { issue: ReturnType<typeof vi.fn> } {
  return { issue: vi.fn().mockResolvedValue({ tokenId: '42', txHash: '0xhash' }) }
}
