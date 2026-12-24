import { describe, it, expect } from 'vitest'
import { Interface, ZeroAddress } from 'ethers'
import { ERC1888_ABI, extractTokenId, IssuerError } from '../issuer'

const iface = new Interface(ERC1888_ABI)
const ISSUER = '0x' + '3'.repeat(40)

function issuanceLog(id: bigint) {
  const { topics, data } = iface.encodeEventLog('IssuanceSingle', [ISSUER, 1n, id, 12_500n])
  return { topics, data }
}

describe('extractTokenId (#918)', () => {
  it('reads the token id from the IssuanceSingle event', () => {
    expect(extractTokenId([issuanceLog(42n)], iface)).toBe('42')
  })

  it('handles ids larger than 2^53 without precision loss', () => {
    const big = 2n ** 80n + 7n
    expect(extractTokenId([issuanceLog(big)], iface)).toBe(big.toString())
  })

  it('ignores unrelated logs before the event', () => {
    const noise = {
      topics: ['0x' + 'dd'.repeat(32), '0x' + '00'.repeat(12) + ZeroAddress.slice(2)],
      data: '0x',
    }
    expect(extractTokenId([noise, issuanceLog(9n)], iface)).toBe('9')
  })

  it('throws when the event is missing', () => {
    expect(() => extractTokenId([], iface)).toThrow(IssuerError)
    expect(() => extractTokenId([{ topics: ['0x' + 'ee'.repeat(32)], data: '0x' }], iface)).toThrow(IssuerError)
  })
})
