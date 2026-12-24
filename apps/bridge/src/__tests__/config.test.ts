import { describe, it, expect } from 'vitest'
import { loadConfig, ConfigError } from '../config'

const VALID = {
  SUPABASE_URL: 'http://127.0.0.1:54321',
  SUPABASE_SERVICE_ROLE_KEY: 'service-role',
  EW_RPC_URL: 'https://rpc.energyweb.org',
  EW_ISSUER_PRIVATE_KEY: 'a'.repeat(64),
  EW_ISSUANCE_CONTRACT: '0x' + '1'.repeat(40),
}

describe('loadConfig (#918)', () => {
  it('loads a valid configuration with defaults', () => {
    const c = loadConfig(VALID)
    expect(c.issuerPrivateKey).toBe('0x' + 'a'.repeat(64))
    expect(c.certificateTopic).toBe(1n)
    expect(c.beneficiary).toBeNull()
    expect(c.maxRetries).toBe(3)
    expect(c.confirmations).toBe(1)
    expect(c.reconcileIntervalMs).toBe(60_000)
  })

  it('falls back to NEXT_PUBLIC_SUPABASE_URL', () => {
    const { SUPABASE_URL: _omit, ...rest } = VALID
    expect(loadConfig({ ...rest, NEXT_PUBLIC_SUPABASE_URL: 'http://x' }).supabaseUrl).toBe('http://x')
  })

  it('lists every missing required variable at once', () => {
    expect(() => loadConfig({})).toThrowError(
      /SUPABASE_URL.*SUPABASE_SERVICE_ROLE_KEY.*EW_RPC_URL.*EW_ISSUER_PRIVATE_KEY.*EW_ISSUANCE_CONTRACT/
    )
    expect(() => loadConfig({ ...VALID, EW_RPC_URL: '  ' })).toThrowError(/EW_RPC_URL/)
  })

  it('rejects a malformed contract address, key or beneficiary without echoing the key', () => {
    expect(() => loadConfig({ ...VALID, EW_ISSUANCE_CONTRACT: '0x123' })).toThrow(ConfigError)
    expect(() => loadConfig({ ...VALID, EW_BENEFICIARY_ADDRESS: 'nope' })).toThrow(ConfigError)
    try {
      loadConfig({ ...VALID, EW_ISSUER_PRIVATE_KEY: 'super-secret-not-hex' })
      throw new Error('expected to throw')
    } catch (err) {
      expect(err).toBeInstanceOf(ConfigError)
      expect((err as Error).message).not.toContain('super-secret-not-hex')
    }
  })

  it('validates numeric settings', () => {
    expect(() => loadConfig({ ...VALID, BRIDGE_MAX_RETRIES: '0' })).toThrow(/BRIDGE_MAX_RETRIES/)
    expect(() => loadConfig({ ...VALID, BRIDGE_RETRY_BASE_MS: 'abc' })).toThrow(/BRIDGE_RETRY_BASE_MS/)
    expect(() => loadConfig({ ...VALID, EW_CERTIFICATE_TOPIC: '-1' })).toThrow(/EW_CERTIFICATE_TOPIC/)
    const c = loadConfig({ ...VALID, BRIDGE_MAX_RETRIES: '5', EW_CERTIFICATE_TOPIC: '7', EW_CONFIRMATIONS: '3' })
    expect(c.maxRetries).toBe(5)
    expect(c.certificateTopic).toBe(7n)
    expect(c.confirmations).toBe(3)
  })
})
