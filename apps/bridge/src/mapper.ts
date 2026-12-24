import type { CertificateRow, IssuanceRequest } from './types'

/** A certificate that can never be issued (retrying will not help). */
export class MappingError extends Error {}

function toHex(text: string): string {
  return '0x' + Buffer.from(text, 'utf8').toString('hex')
}

/**
 * Map a SolarProof certificate to ERC-1888 `issue()` parameters.
 *
 * 1 SolarProof certificate unit = 1 kWh, ERC-1888 value is in Wh. The `data`
 * field carries JSON linking the EAC back to the Stellar anchor/mint
 * transactions so each side can be verified from the other.
 */
export function toIssuanceRequest(
  cert: CertificateRow,
  options: { beneficiary: string; topic: bigint }
): IssuanceRequest {
  const kwh = typeof cert.kwh === 'string' ? Number(cert.kwh) : cert.kwh
  if (!Number.isFinite(kwh) || kwh <= 0) {
    throw new MappingError(`certificate ${cert.id} has an invalid kWh value: ${String(cert.kwh)}`)
  }
  const wh = Math.round(kwh * 1000)
  if (wh <= 0 || !Number.isSafeInteger(wh)) {
    throw new MappingError(`certificate ${cert.id} energy (${wh} Wh) is out of range`)
  }

  const metadata = JSON.stringify({
    source: 'solarproof',
    certificate_id: cert.id,
    reading_hash: cert.reading_hash,
    anchor_tx_hash: cert.anchor_tx_hash,
    mint_tx_hash: cert.mint_tx_hash,
    kwh,
    issued_at: cert.issued_at,
  })

  return {
    to: options.beneficiary,
    validityData: '0x',
    topic: options.topic,
    value: BigInt(wh),
    data: toHex(metadata),
  }
}
