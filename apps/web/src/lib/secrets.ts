/**
 * Stellar signing key rotation via AWS Secrets Manager.
 *
 * - Loads the active key (and optional previous key) from Secrets Manager.
 * - Previous key remains valid for 24 h after rotation (ROTATION_GRACE_MS).
 * - Every key load is written to the Supabase audit log.
 *
 * Secret JSON shape:
 *   { "key": "<Stellar secret>", "rotatedAt": "<ISO-8601>" }
 *
 * Required env vars:
 *   AWS_REGION, MINTER_SECRET_ARN
 * Optional:
 *   MINTER_PREVIOUS_SECRET_ARN  — set during the 24-h grace window
 *
 * Internal bridge secret (zero-trust auth between Next.js and bridge):
 *   INTERNAL_BRIDGE_SECRET_ARN  — Secrets Manager ARN (prod)
 *   INTERNAL_BRIDGE_SECRET      — plain env fallback (local dev only)
 * Secret JSON shape: { "secret": "<shared secret>", "rotatedAt": "<ISO-8601>" }
 */

import {
  SecretsManagerClient,
  GetSecretValueCommand,
} from '@aws-sdk/client-secrets-manager'
import { Keypair } from '@stellar/stellar-sdk'
import { createClient } from '@supabase/supabase-js'

const ROTATION_GRACE_MS = 24 * 60 * 60 * 1000 // 24 hours

/**
 * Comma-separated list of retired minter public keys (G...). Any signature
 * produced by one of these keys after rotation triggers a canary alert.
 */
function getRetiredMinterPublicKeys(): string[] {
  return (process.env.RETIRED_MINTER_PUBLIC_KEYS ?? '')
    .split(',')
    .map((k) => k.trim())
    .filter(Boolean)
}

async function sendSlackAlert(text: string): Promise<void> {
  const webhook = process.env.SLACK_ALERT_WEBHOOK_URL
  if (!webhook) {
    console.error('[secrets] SLACK_ALERT_WEBHOOK_URL not set; alert dropped', { text })
    return
  }
  try {
    await fetch(webhook, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text }),
    })
  } catch {
    console.error('[secrets] failed to send Slack alert', { text })
  }
}

export interface RetiredMinterCheckResult {
  retired: boolean
  publicKey: string
}

/**
 * Canary check: returns whether `publicKey` is a retired minter key. When it
 * is, emits a Slack alert and writes an audit log entry.
 */
export async function checkRetiredMinterSignature(
  publicKey: string,
  context: Record<string, unknown> = {},
): Promise<RetiredMinterCheckResult> {
  const retired = getRetiredMinterPublicKeys().includes(publicKey)
  if (retired) {
    await auditLog('retired_minter_key_used', { publicKey, ...context })
    await sendSlackAlert(
      `:rotating_light: Retired Stellar minter key ${publicKey} signed a transaction after rotation. ${JSON.stringify(context)}`,
    )
  }
  return { retired, publicKey }
}

/**
 * Throws if `publicKey` is a retired minter key (after alerting + auditing).
 */
export async function assertNotRetiredMinter(
  publicKey: string,
  context: Record<string, unknown> = {},
): Promise<void> {
  const { retired } = await checkRetiredMinterSignature(publicKey, context)
  if (retired) {
    throw new Error(`Retired minter key ${publicKey} must not sign transactions`)
  }
}

/**
 * Service-role credentials are long-lived and bypass RLS, so they must be
 * rotated on a fixed schedule. Alerting fires once the credential is within
 * SERVICE_ROLE_ALERT_WINDOW_MS of its expiry.
 */
export const SERVICE_ROLE_ROTATION_INTERVAL_MS = 90 * 24 * 60 * 60 * 1000 // 90 days
export const SERVICE_ROLE_ALERT_WINDOW_MS = 14 * 24 * 60 * 60 * 1000 // 14 days

interface SecretPayload {
  key: string
  rotatedAt: string
}

interface InternalSecretPayload {
  secret: string
  rotatedAt: string
}

export interface ServiceRoleRotationMeta {
  /** Identifier/version of the credential being replaced. */
  oldKeyVersion: string
  /** Identifier/version of the newly issued credential. */
  newKeyVersion: string
  /** Who (or what) performed the rotation. */
  actor: string
  /** ISO-8601 timestamp of the rotation. Defaults to now. */
  rotatedAt?: string
}

export interface ServiceRoleCredentialStatus {
  keyVersion: string
  rotatedAt: string
  expiresAt: string
  ageMs: number
  msUntilExpiry: number
  /** True once the credential is inside the alerting window (or already expired). */
  approachingExpiry: boolean
}

const smClient = new SecretsManagerClient({
  region: process.env.AWS_REGION ?? 'us-east-1',
})

async function fetchSecret(arn: string): Promise<SecretPayload> {
  const res = await smClient.send(new GetSecretValueCommand({ SecretId: arn }))
  if (!res.SecretString) throw new Error(`Secret ${arn} has no string value`)
  return JSON.parse(res.SecretString) as SecretPayload
}

async function fetchInternalSecret(arn: string): Promise<InternalSecretPayload> {
  const res = await smClient.send(new GetSecretValueCommand({ SecretId: arn }))
  if (!res.SecretString) throw new Error(`Secret ${arn} has no string value`)
  return JSON.parse(res.SecretString) as InternalSecretPayload
}

async function auditLog(event: string, meta: Record<string, unknown>) {
  try {
    const supabase = createClient(
      process.env.NEXT_PUBLIC_SUPABASE_URL!,
      process.env.SUPABASE_SERVICE_ROLE_KEY!,
    )
    await supabase.from('audit_log').insert({
      event,
      meta,
      created_at: new Date().toISOString(),
    })
  } catch {
    // audit failures must never break the hot path
    console.error('[secrets] audit log write failed', { event })
  }
}

/**
 * Records a service-role credential rotation in the audit log.
 * Failures are non-fatal (see auditLog) so rotation is never blocked by
 * an audit outage.
 */
export async function recordServiceRoleRotation(
  meta: ServiceRoleRotationMeta,
): Promise<void> {
  const rotatedAt = meta.rotatedAt ?? new Date().toISOString()
  await auditLog('service_role_key_rotated', {
    oldKeyVersion: meta.oldKeyVersion,
    newKeyVersion: meta.newKeyVersion,
    actor: meta.actor,
    rotatedAt,
    expiresAt: new Date(
      new Date(rotatedAt).getTime() + SERVICE_ROLE_ROTATION_INTERVAL_MS,
    ).toISOString(),
  })
}

/**
 * Computes rotation/expiry status for a service-role credential so alerting
 * can detect credentials approaching expiry.
 */
export function getServiceRoleCredentialStatus(
  keyVersion: string,
  rotatedAt: string,
  now: number = Date.now(),
): ServiceRoleCredentialStatus {
  const rotatedMs = new Date(rotatedAt).getTime()
  const expiresMs = rotatedMs + SERVICE_ROLE_ROTATION_INTERVAL_MS
  const msUntilExpiry = expiresMs - now
  return {
    keyVersion,
    rotatedAt: new Date(rotatedMs).toISOString(),
    expiresAt: new Date(expiresMs).toISOString(),
    ageMs: now - rotatedMs,
    msUntilExpiry,
    approachingExpiry: msUntilExpiry <= SERVICE_ROLE_ALERT_WINDOW_MS,
  }
}

/**
 * Returns the active Keypair loaded from Secrets Manager.
 * Falls back to MINTER_SECRET_KEY env var for local development.
 * Logs a rotation event on every cold load.
 */
export async function getMinterKeypair(): Promise<Keypair> {
  const arn = process.env.MINTER_SECRET_ARN

  // Local dev fallback
  if (!arn) {
    const localKey = process.env.MINTER_SECRET_KEY
    if (!localKey) throw new Error('Set MINTER_SECRET_ARN (prod) or MINTER_SECRET_KEY (dev)')
    return Keypair.fromSecret(localKey)
  }

  const payload = await fetchSecret(arn)
  const keypair = Keypair.fromSecret(payload.key)

  await auditLog('minter_key_loaded', {
    publicKey: keypair.publicKey(),
    rotatedAt: payload.rotatedAt,
  })

  return keypair
}

/**
 * Returns all currently valid Keypairs (active + previous if within grace window).
 * Used by signature-verification paths that must accept keys rotated < 24 h ago.
 */
export async function getValidMinterKeypairs(): Promise<Keypair[]> {
  const keypairs: Keypair[] = [await getMinterKeypair()]

  const prevArn = process.env.MINTER_PREVIOUS_SECRET_ARN
  if (!prevArn) return keypairs

  try {
    const prev = await fetchSecret(prevArn)
    const age = Date.now() - new Date(prev.rotatedAt).getTime()
    const prevKeypair = Keypair.fromSecret(prev.key)
    if (age < ROTATION_GRACE_MS) {
      keypairs.push(prevKeypair)
      await auditLog('previous_key_still_valid', {
        publicKey: prevKeypair.publicKey(),
        rotatedAt: prev.rotatedAt,
        ageMs: age,
      })
    } else {
      // Grace window elapsed: retire the previous key immediately so it can
      // never be accepted again, and record it for canary detection.
      await auditLog('previous_key_retired', {
        publicKey: prevKeypair.publicKey(),
        rotatedAt: prev.rotatedAt,
        ageMs: age,
      })
      await sendSlackAlert(
        `Stellar minter previous key ${prevKeypair.publicKey()} retired after grace window; remove MINTER_PREVIOUS_SECRET_ARN.`,
      )
    }
  } catch {
    // previous secret may have been deleted after grace window — that's fine
  }

  return keypairs
}

/**
 * Returns the shared internal secret used to authenticate Next.js → bridge calls.
 * Loaded from Secrets Manager (INTERNAL_BRIDGE_SECRET_ARN) so it rotates through
 * the same process as the minter key, with a plain-env fallback for local dev.
 * Every load is written to the audit log.
 */
export async function getInternalBridgeSecret(): Promise<string> {
  const arn = process.env.INTERNAL_BRIDGE_SECRET_ARN

  // Local dev fallback
  if (!arn) {
    const localSecret = process.env.INTERNAL_BRIDGE_SECRET
    if (!localSecret) {
      throw new Error(
        'Set INTERNAL_BRIDGE_SECRET_ARN (prod) or INTERNAL_BRIDGE_SECRET (dev)',
      )
    }
    return localSecret
  }

  const payload = await fetchInternalSecret(arn)
  if (!payload.secret) {
    throw new Error(`Secret ${arn} is missing the "secret" field`)
  }

  await auditLog('internal_bridge_secret_loaded', {
    rotatedAt: payload.rotatedAt,
  })

  return payload.secret
}

// ---------------------------------------------------------------------------
// Supabase Vault (pgsodium) helpers for encrypting sensitive columns (#861)
//
// Columns such as webhooks.webhook_secret and
// cooperative_notification_preferences.webhook_secret are stored as a Vault
// secret id (uuid) instead of plaintext. Encryption/decryption happens inside
// Postgres via the `vault` extension; the API layer only ever handles the
// secret id and decrypts on read through authenticated routes.
//
// See docs/SECRETS.md for the key management procedure.
// ---------------------------------------------------------------------------

/** Tables whose `webhook_secret` column holds a Vault secret id. */
export type VaultWebhookSecretTable =
  | 'webhooks'
  | 'cooperative_notification_preferences'

function getServiceRoleClient() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !serviceRoleKey) {
    throw new Error(
      'NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are required for Vault operations',
    )
  }
  return createClient(url, serviceRoleKey)
}

/**
 * Encrypts a plaintext webhook secret into Supabase Vault and returns the
 * generated secret id. The plaintext never leaves this function in logs.
 */
export async function encryptWebhookSecret(
  plaintext: string,
  name?: string,
): Promise<string> {
  if (!plaintext) throw new Error('Cannot encrypt an empty webhook secret')

  const supabase = getServiceRoleClient()
  const { data, error } = await supabase.rpc('vault_create_secret', {
    secret: plaintext,
    name: name ?? `webhook_secret_${Date.now()}`,
  })

  if (error) {
    throw new Error(`Failed to encrypt webhook secret: ${error.message}`)
  }

  const secretId = typeof data === 'string' ? data : (data as { id?: string })?.id
  if (!secretId) {
    throw new Error('Vault did not return a secret id')
  }

  await auditLog('webhook_secret_encrypted', { secretId })
  return secretId
}

/**
 * Decrypts a Vault secret id back to plaintext. Callers must only expose the
 * result through authenticated routes.
 */
export async function decryptWebhookSecret(secretId: string): Promise<string> {
  if (!secretId) throw new Error('A Vault secret id is required')

  const supabase = getServiceRoleClient()
  const { data, error } = await supabase.rpc('vault_read_secret', {
    secret_id: secretId,
  })

  if (error) {
    throw new Error(`Failed to decrypt webhook secret: ${error.message}`)
  }

  const plaintext =
    typeof data === 'string' ? data : (data as { decrypted_secret?: string })?.decrypted_secret
  if (!plaintext) {
    throw new Error(`Vault secret ${secretId} could not be decrypted`)
  }

  return plaintext
}

/**
 * Rotates a webhook secret: encrypts the new plaintext into Vault, updates the
 * target row's `webhook_secret` column to the new secret id, and deletes the
 * previous Vault secret. Returns the new secret id.
 */
export async function rotateWebhookSecret(
  table: VaultWebhookSecretTable,
  rowId: string,
  newPlaintext: string,
): Promise<string> {
  const supabase = getServiceRoleClient()

  const { data: existing, error: readError } = await supabase
    .from(table)
    .select('webhook_secret')
    .eq('id', rowId)
    .maybeSingle()

  if (readError) {
    throw new Error(`Failed to read existing webhook secret: ${readError.message}`)
  }

  const previousSecretId = (existing as { webhook_secret?: string | null } | null)
    ?.webhook_secret

  const newSecretId = await encryptWebhookSecret(newPlaintext)

  const { error: updateError } = await supabase
    .from(table)
    .update({ webhook_secret: newSecretId })
    .eq('id', rowId)

  if (updateError) {
    // Roll back the freshly created Vault secret so it does not leak.
    await supabase.rpc('vault_delete_secret', { secret_id: newSecretId }).catch(() => {})
    throw new Error(`Failed to update webhook secret: ${updateError.message}`)
  }

  if (previousSecretId && previousSecretId !== newSecretId) {
    await supabase
      .rpc('vault_delete_secret', { secret_id: previousSecretId })
      .catch(() => {})
  }

  await auditLog('webhook_secret_rotated', { table, rowId, secretId: newSecretId })
  return newSecretId
}

/**
 * Migrates a single row whose `webhook_secret` is still stored in plaintext:
 * encrypts the value into Vault and replaces the column with the secret id.
 * Idempotent — rows that already hold a Vault secret id are skipped.
 */
export async function migrateWebhookSecretToVault(
  table: VaultWebhookSecretTable,
  rowId: string,
): Promise<{ migrated: boolean; secretId?: string }> {
  const supabase = getServiceRoleClient()

  const { data: existing, error: readError } = await supabase
    .from(table)
    .select('webhook_secret')
    .eq('id', rowId)
    .maybeSingle()

  if (readError) {
    throw new Error(`Failed to read webhook secret for migration: ${readError.message}`)
  }

  const current = (existing as { webhook_secret?: string | null } | null)?.webhook_secret
  if (!current) return { migrated: false }

  // Vault secret ids are UUIDs; anything else is treated as legacy plaintext.
  const uuidRe = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
  if (uuidRe.test(current)) return { migrated: false, secretId: current }

  const secretId = await encryptWebhookSecret(current, `${table}_${rowId}`)

  const { error: updateError } = await supabase
    .from(table)
    .update({ webhook_secret: secretId })
    .eq('id', rowId)

  if (updateError) {
    await supabase.rpc('vault_delete_secret', { secret_id: secretId }).catch(() => {})
    throw new Error(`Failed to migrate webhook secret: ${updateError.message}`)
  }

  await auditLog('webhook_secret_migrated', { table, rowId, secretId })
  return { migrated: true, secretId }
}
