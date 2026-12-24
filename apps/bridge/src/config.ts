import type { BridgeConfig } from './types'

export class ConfigError extends Error {}

type Env = Record<string, string | undefined>

function intEnv(env: Env, name: string, fallback: number, min: number): number {
  const raw = env[name]
  if (raw === undefined || raw.trim() === '') return fallback
  const value = Number(raw)
  if (!Number.isInteger(value) || value < min) {
    throw new ConfigError(`${name} must be an integer >= ${min} (got "${raw}")`)
  }
  return value
}

/**
 * Read and validate the bridge configuration. Misconfiguration is reported at
 * startup (all problems at once) rather than as a failure on the first
 * certificate, so a broken deployment is obvious immediately.
 */
export function loadConfig(env: Env = process.env): BridgeConfig {
  const required = {
    supabaseUrl: env.SUPABASE_URL ?? env.NEXT_PUBLIC_SUPABASE_URL,
    supabaseServiceRoleKey: env.SUPABASE_SERVICE_ROLE_KEY,
    rpcUrl: env.EW_RPC_URL,
    issuerPrivateKey: env.EW_ISSUER_PRIVATE_KEY,
    issuanceContract: env.EW_ISSUANCE_CONTRACT,
  }
  const names: Record<keyof typeof required, string> = {
    supabaseUrl: 'SUPABASE_URL',
    supabaseServiceRoleKey: 'SUPABASE_SERVICE_ROLE_KEY',
    rpcUrl: 'EW_RPC_URL',
    issuerPrivateKey: 'EW_ISSUER_PRIVATE_KEY',
    issuanceContract: 'EW_ISSUANCE_CONTRACT',
  }
  const missing = (Object.keys(required) as (keyof typeof required)[])
    .filter((key) => !required[key] || required[key]!.trim() === '')
    .map((key) => names[key])
  if (missing.length > 0) {
    throw new ConfigError(`Missing required environment variables: ${missing.join(', ')}`)
  }

  if (!/^0x[0-9a-fA-F]{40}$/.test(required.issuanceContract!.trim())) {
    throw new ConfigError('EW_ISSUANCE_CONTRACT must be a 0x-prefixed 20-byte address')
  }
  if (!/^(0x)?[0-9a-fA-F]{64}$/.test(required.issuerPrivateKey!.trim())) {
    // Deliberately do not echo the value.
    throw new ConfigError('EW_ISSUER_PRIVATE_KEY must be a 32-byte hex private key')
  }

  const beneficiary = env.EW_BENEFICIARY_ADDRESS?.trim() || null
  if (beneficiary && !/^0x[0-9a-fA-F]{40}$/.test(beneficiary)) {
    throw new ConfigError('EW_BENEFICIARY_ADDRESS must be a 0x-prefixed 20-byte address')
  }

  const topicRaw = env.EW_CERTIFICATE_TOPIC?.trim() || '1'
  if (!/^\d+$/.test(topicRaw)) {
    throw new ConfigError(`EW_CERTIFICATE_TOPIC must be a non-negative integer (got "${topicRaw}")`)
  }

  const key = required.issuerPrivateKey!.trim()
  return {
    supabaseUrl: required.supabaseUrl!.trim(),
    supabaseServiceRoleKey: required.supabaseServiceRoleKey!.trim(),
    rpcUrl: required.rpcUrl!.trim(),
    issuerPrivateKey: key.startsWith('0x') ? key : `0x${key}`,
    issuanceContract: required.issuanceContract!.trim(),
    certificateTopic: BigInt(topicRaw),
    beneficiary,
    confirmations: intEnv(env, 'EW_CONFIRMATIONS', 1, 1),
    maxRetries: intEnv(env, 'BRIDGE_MAX_RETRIES', 3, 1),
    retryBaseMs: intEnv(env, 'BRIDGE_RETRY_BASE_MS', 1000, 0),
    reconcileIntervalMs: intEnv(env, 'BRIDGE_RECONCILE_INTERVAL_MS', 60_000, 1000),
  }
}
