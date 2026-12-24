import { describe, it, expect } from 'vitest'
import { toIssuanceRequest, MappingError } from '../mapper'
import { makeCert } from './helpers'

const OPTS = { beneficiary: '0x' + '2'.repeat(40), topic: 1n }

describe('toIssuanceRequest (#918)', () => {
  it('converts kWh to Wh and targets the beneficiary/topic', () => {
    const r = toIssuanceRequest(makeCert({ kwh: 12.5 }), OPTS)
    expect(r.value).toBe(12_500n)
    expect(r.to).toBe(OPTS.beneficiary)
    expect(r.topic).toBe(1n)
    expect(r.validityData).toBe('0x')
  })

  it('accepts kWh delivered as a numeric string and rounds sub-Wh precision', () => {
    expect(toIssuanceRequest(makeCert({ kwh: '0.0015' }), OPTS).value).toBe(2n)
    expect(toIssuanceRequest(makeCert({ kwh: '1.2345' }), OPTS).value).toBe(1235n)
  })

  it('embeds a verifiable link to the Stellar transactions in the data field', () => {
    const cert = makeCert()
    const r = toIssuanceRequest(cert, OPTS)
    const json = JSON.parse(Buffer.from(r.data.slice(2), 'hex').toString('utf8'))
    expect(json).toMatchObject({
      source: 'solarproof',
      certificate_id: cert.id,
      reading_hash: cert.reading_hash,
      anchor_tx_hash: 'anchor-tx',
      mint_tx_hash: 'mint-tx',
      kwh: 12.5,
    })
  })

  it.each([0, -1, NaN, Infinity, 'abc', '', 0.0001])('rejects invalid kWh %p', (kwh) => {
    expect(() => toIssuanceRequest(makeCert({ kwh: kwh as number }), OPTS)).toThrow(MappingError)
  })
})
