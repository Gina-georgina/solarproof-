import { Keypair, TransactionBuilder, Networks, BASE_FEE, Contract, Address, xdr } from '@stellar/stellar-sdk'
import * as SorobanRpc from '@stellar/stellar-sdk/rpc'
import { kwhToStroops, amountToScVal, addressToScVal, bytesToScVal } from '@solarproof/stellar'
import { env } from '@/env'
import { createHash } from 'crypto'
import { connect as tlsConnect } from 'tls'
import { logger } from '@/lib/logger'
import { AppError, ErrorCategory } from '@/lib/errors'
import * as Sentry from '@sentry/nextjs'

const NETWORK_PASSPHRASE = Networks.TESTNET
const RPC_TIMEOUT_MS = parseInt(process.env.STELLAR_RPC_TIMEOUT_MS ?? '10000', 10)

// ---------------------------------------------------------------------------
// Retry / backoff config (configurable via env)
// ---------------------------------------------------------------------------
const RETRY_MAX     = parseInt(process.env.STELLAR_RETRY_MAX     ?? '3',    10)
const RETRY_BASE_MS = parseInt(process.env.STELLAR_RETRY_BASE_MS ?? '500',  10)
const RETRY_MAX_MS  = parseInt(process.env.STELLAR_RETRY_MAX_MS  ?? '8000', 10)

// ---------------------------------------------------------------------------
// Circuit breaker — opens after 5 consecutive timeouts, resets after 60 s
// ---------------------------------------------------------------------------
const CB = {
  failures: 0,
  openUntil: 0,
  THRESHOLD: 5,
  RESET_MS: 60_000,
}

export class StellarTimeoutError extends Error {
  readonly correlationId: string
  constructor(correlationId: string) {
    super(`Stellar RPC timeout [${correlationId}]`)
    this.name = 'StellarTimeoutError'
    this.correlationId = correlationId
  }
}

export class CircuitOpenError extends Error {
  readonly retryAfter: number
  constructor(retryAfter: number) {
    super('Stellar RPC circuit open — too many recent timeouts')
    this.name = 'CircuitOpenError'
    this.retryAfter = retryAfter
  }
}

export class PinningError extends Error {
  readonly expected: string
  readonly actual: string
  constructor(expected: string, actual: string) {
    super(`Stellar RPC TLS certificate fingerprint mismatch (expected ${expected}, got ${actual})`)
    this.name = 'PinningError'
    this.expected = expected
    this.actual = actual
  }
}

// ---------------------------------------------------------------------------
// TLS certificate pinning for the Stellar RPC endpoint
// ---------------------------------------------------------------------------
const PINNED_FINGERPRINT = (process.env.STELLAR_RPC_TLS_FINGERPRINT ?? '').trim().toLowerCase().replace(/:/g, '')
const SKIP_RPC_PINNING = process.env.SKIP_RPC_PINNING === 'true'
const PIN_VERIFY_TIMEOUT_MS = parseInt(process.env.STELLAR_RPC_PIN_TIMEOUT_MS ?? '5000', 10)

let pinVerified = false
let pinVerification: Promise<void> | null = null

function normalizeFingerprint(fp: string): string {
  return fp.trim().toLowerCase().replace(/:/g, '')
}

/**
 * Fetch the SHA-256 fingerprint of the TLS certificate presented by the
 * configured Stellar RPC endpoint.
 */
function fetchPeerFingerprint(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tlsConnect(
      { host, port, servername: host, rejectUnauthorized: true, timeout: PIN_VERIFY_TIMEOUT_MS },
      () => {
        const cert = socket.getPeerCertificate()
        socket.end()
        if (!cert || !cert.fingerprint256) {
          reject(new Error('Stellar RPC endpoint did not present a TLS certificate'))
          return
        }
        resolve(normalizeFingerprint(cert.fingerprint256))
      }
    )
    socket.on('timeout', () => {
      socket.destroy()
      reject(new Error('Timed out fetching Stellar RPC TLS certificate'))
    })
    socket.on('error', (err) => reject(err))
  })
}

/**
 * Verify the Stellar RPC endpoint's TLS certificate fingerprint against
 * STELLAR_RPC_TLS_FINGERPRINT. Result is cached for the process lifetime.
 *
 * Pinning is skipped when SKIP_RPC_PINNING=true (development only) or when no
 * fingerprint is configured.
 */
async function ensureRpcPinned(): Promise<void> {
  if (SKIP_RPC_PINNING) {
    logger.warn('stellar.rpc.pinning.disabled', { reason: 'SKIP_RPC_PINNING=true' })
    return
  }
  if (!PINNED_FINGERPRINT) {
    logger.warn('stellar.rpc.pinning.disabled', { reason: 'STELLAR_RPC_TLS_FINGERPRINT not set' })
    return
  }
  if (pinVerified) return
  if (!pinVerification) {
    pinVerification = (async () => {
      const url = new URL(env.NEXT_PUBLIC_STELLAR_RPC_URL)
      const host = url.hostname
      const port = url.port ? parseInt(url.port, 10) : 443
      const actual = await fetchPeerFingerprint(host, port)
      if (actual !== PINNED_FINGERPRINT) {
        const err = new PinningError(PINNED_FINGERPRINT, actual)
        logger.error('stellar.rpc.pinning.mismatch', { host, expected: PINNED_FINGERPRINT, actual })
        Sentry.captureException(err, { level: 'fatal', tags: { component: 'stellar-rpc-pinning' } })
        throw err
      }
      pinVerified = true
      logger.info('stellar.rpc.pinning.verified', { host })
    })().finally(() => {
      pinVerification = null
    })
  }
  await pinVerification
}

function checkCircuit(correlationId: string) {
  if (CB.openUntil && Date.now() < CB.openUntil) {
    const retryAfter = Math.ceil((CB.openUntil - Date.now()) / 1000)
    throw new AppError(
      ErrorCategory.STELLAR_CIRCUIT,
      `Stellar RPC circuit open — retry after ${retryAfter}s`,
      { correlationId, retryAfter }
    )
  }
  if (CB.openUntil && Date.now() >= CB.openUntil) {
    CB.failures = 0
    CB.openUntil = 0
  }
}

function recordSuccess() {
  CB.failures = 0
  CB.openUntil = 0
}

function recordFailure(correlationId: string) {
  CB.failures++
  logger.warn('stellar.rpc.timeout', { correlationId, failures: CB.failures })
  if (CB.failures >= CB.THRESHOLD) {
    CB.openUntil = Date.now() + CB.RESET_MS
    logger.error('stellar.circuit.opened', { openUntil: new Date(CB.openUntil).toISOString() })
  }
}

/** Returns true for transient errors that should be retried. */
function isTransient(err: unknown): boolean {
  return (
    err instanceof StellarTimeoutError ||
    (err instanceof Error && /timeout|ECONNRESET|ENOTFOUND|503|429/i.test(err.message))
  )
}

async function withTimeout<T>(promise: Promise<T>, correlationId: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new StellarTimeoutError(correlationId)), RPC_TIMEOUT_MS)
  })
  try {
    const result = await Promise.race([promise, timeout])
    clearTimeout(timer!)
    return result
  } catch (err) {
    clearTimeout(timer!)
    throw err
  }
}

/**
 * Execute an RPC call with timeout, exponential backoff retry, and
 * circuit-breaker protection.
 *
 * Transient errors (timeout, network reset, 503/429) are retried up to
 * RETRY_MAX times with exponential backoff capped at RETRY_MAX_MS.
 * Permanent failures are surfaced immediately without retrying.
 *
 * @param fn - Factory that returns the RPC promise to execute.
 * @param correlationId - Identifier propagated to timeout errors and logs.
 * @returns The resolved value of `fn()`.
 * @throws {AppError} STELLAR_CIRCUIT when the circuit breaker is open.
 * @throws {AppError} STELLAR_TIMEOUT / STELLAR_RPC on unrecoverable failure.
 */
async function rpcCall<T>(fn: () => Promise<T>, correlationId: string): Promise<T> {
  checkCircuit(correlationId)
  await ensureRpcPinned()

  let attempt = 0
  while (true) {
    try {
      const result = await withTimeout(fn(), correlationId)
      recordSuccess()
      return result
    } catch (err) {
      if (err instanceof StellarTimeoutError) {
        recordFailure(correlationId)
      }

      const canRetry = isTransient(err) && attempt < RETRY_MAX
      if (!canRetry) {
        // Wrap in AppError with appropriate category
        if (err instanceof AppError) throw err
        if (err instanceof StellarTimeoutError) {
          throw new AppError(ErrorCategory.STELLAR_TIMEOUT, err.message, { correlationId })
        }
        throw new AppError(ErrorCategory.STELLAR_RPC, err instanceof Error ? err.message : String(err), { correlationId })
      }

      const delay = Math.min(RETRY_BASE_MS * 2 ** attempt, RETRY_MAX_MS)
      logger.warn('stellar.rpc.retry', { correlationId, attempt: attempt + 1, delayMs: delay })
      await new Promise((resolve) => setTimeout(resolve, delay))
      attempt++
    }
  }
}

/** Return a Soroban RPC server pointed at the configured testnet endpoint. */
function getServer() {
  return new SorobanRpc.Server(env.NEXT_PUBLIC_STELLAR_RPC_URL)
}

/**
 * Check whether a reading hash is anchored in the `audit_registry` contract.
 *
 * Simulates a read-only call to `audit_registry.is_anchored(reading_hash)`.
 *
 * @param readingHash - 32-byte SHA-256 digest of the canonical reading.
 * @param correlationId - Optional trace ID for logs and error messages.
 * @returns `true` if the hash is anchored on-chain, `false` otherwise.
 * @throws {AppError} STELLAR_CIRCUIT / STELLAR_TIMEOUT / STELLAR_RPC on failure.
 */
export async function isAnchored(
  readingHash: Buffer,
  correlationId = crypto.randomUUID()
): Promise<boolean> {
  if (readingHash.length !== 32) {
    throw new AppError(
      ErrorCategory.STELLAR_RPC,
      `readingHash must be 32 bytes, got ${readingHash.length}`,
      { correlationId }
    )
  }

  const server = getServer()
  const contract = new Contract(env.NEXT_PUBLIC_AUDIT_REGISTRY_ID)
  const sourceKey = Keypair.random().publicKey()

  const tx = new TransactionBuilder(
    new (await import('@stellar/stellar-sdk')).Account(sourceKey, '0'),
    { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE }
  )
    .addOperation(contract.call('is_anchored', bytesToScVal(readingHash)))
    .setTimeout(30)
    .build()

  const sim = await rpcCall(() => server.simulateTransaction(tx), correlationId)

  if (SorobanRpc.Api.isSimulationError(sim)) {
    throw new AppError(
      ErrorCategory.STELLAR_RPC,
      `is_anchored simulation failed: ${sim.error}`,
      { correlationId }
    )
  }

  const retval = (sim as SorobanRpc.Api.SimulateTransactionSuccessResponse).result?.retval
  if (!retval) {
    throw new AppError(
      ErrorCategory.STELLAR_RPC,
      'is_anchored simulation returned no value',
      { correlationId }
    )
  }

  return retval.b()
}

async function submitTx(
  tx: ReturnType<typeof TransactionBuilder.prototype.build>,
  signer: Keypair,
  correlationId: string
) {
  const server = getServer()
  const prepared = await rpcCall(() => server.prepareTransaction(tx), correlationId)
  prepared.sign(signer)
  const result = await rpcCall(() => server.sendTransaction(prepared), correlationId)
  if (result.status === 'ERROR') {
    throw new Error(`Transaction failed: ${JSON.stringify(result.errorResult)}`)
  }

  return result.hash
}

/**
 * Anchor a reading hash in the `audit_registry` Soroban contract.
 *
 * Derives a 32-byte nonce hash from `params.nonce` (SHA-256) and calls
 * `audit_registry.anchor(reading_hash, nonce_hash)`. The nonce prevents
 * duplicate anchors for the same reading hash.
 *
 * @param params.readingHash - 32-byte SHA-256 digest of the canonical reading.
 * @param params.nonce - Optional idempotency nonce; hashed before submission.
 * @param params.correlationId - Optional trace ID for logs and error messages.
 * @returns Stellar transaction hash of the anchor transaction.
 * @throws {CircuitOpenError} When the Stellar RPC circuit breaker is open.
 * @throws {StellarTimeoutError} When an RPC call exceeds the timeout.
 */
export async function anchorReading(params: {
  readingHash: Buffer
  nonce?: string
  correlationId?: string
}): Promise<string> {
  const correlationId = params.correlationId ?? crypto.randomUUID()
  const minter = Keypair.fromSecret(env.MINTER_SECRET_KEY!)
  const server = getServer()
  const account = await rpcCall(() => server.getAccount(minter.publicKey()), correlationId)
  const contract = new Contract(env.NEXT_PUBLIC_AUDIT_REGISTRY_ID)

  // Derive a 32-byte hash from the nonce if provided, else use all zeros (for backwards compatibility in tests if any)
  const nonceBytes = params.nonce 
    ? createHash('sha256').update(params.nonce).digest() 
    : Buffer.alloc(32)

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(contract.call('anchor', bytesToScVal(params.readingHash), bytesToScVal(nonceBytes)))
    .setTimeout(30)
    .build()

  return submitTx(tx, minter, correlationId)
}

/**
 * Retire energy certificates on-chain by calling `energy_token.retire`.
 *
 * @param ownerAddress - Stellar G-address of the certificate holder.
 * @param kwh - Amount to retire in kilowatt-hours (converted to stroops internally).
 * @param correlationId - Optional trace ID for logs and error messages.
 * @returns Stellar transaction hash of the retire transaction.
 * @throws {CircuitOpenError} When the Stellar RPC circuit breaker is open.
 * @throws {StellarTimeoutError} When an RPC call exceeds the timeout.
 */
export async function retireCertificate(
  ownerAddress: string,
  kwh: number,
  correlationId = crypto.randomUUID()
): Promise<string> {
  const minter = Keypair.fromSecret(env.MINTER_SECRET_KEY!)
  const server = getServer()
  const account = await rpcCall(() => server.getAccount(minter.publicKey()), correlationId)
  const contract = new Contract(env.NEXT_PUBLIC_ENERGY_TOKEN_ID)

    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(contract.call('retire', addressToScVal(ownerAddress), amountToScVal(kwhToStroops(kwh))))
      .setTimeout(30)
      .build()

  return submitTx(tx, minter, correlationId)
}

/**
 * Pre-flight check before minting: verifies the recipient account exists on
 * Stellar and has established a trustline for the energy_token contract.
 *
 * Throws a descriptive error with setup instructions if either check fails.
 */
export async function assertMintable(recipientAddress: string): Promise<void> {
  const server = getServer()

  // 1. Check account exists (Soroban RPC throws if not found)
  try {
    await server.getAccount(recipientAddress)
  } catch {
    throw new Error(
      `Recipient account ${recipientAddress} does not exist on Stellar. ` +
      `The account must be funded (minimum 1 XLM) before certificates can be minted. ` +
      `Fund it at https://laboratory.stellar.org/#account-creator?network=test`
    )
  }

  // 2. Check SAC trustline: a Balance entry must exist in the energy_token contract storage
  const recipientScAddress = Address.account(Keypair.fromPublicKey(recipientAddress).rawPublicKey())
  const balanceKey = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({
      key: xdr.ScVal.scvSymbol('Balance'),
      val: recipientScAddress.toScVal(),
    }),
  ])

  try {
    await server.getContractData(env.NEXT_PUBLIC_ENERGY_TOKEN_ID, balanceKey, SorobanRpc.Durability.Persistent)
  } catch {
    throw new Error(
      `Recipient account ${recipientAddress} has no trustline for the energy_token contract (${env.NEXT_PUBLIC_ENERGY_TOKEN_ID}). ` +
      `The account holder must call \`add_trustline\` on the contract to establish a trustline before certificates can be minted.`
    )
  }
}

/**
 * Transfer energy certificates from one account to another via SEP-41 transfer.
 *
 * @param fromAddress - Stellar G-address of the current certificate holder.
 * @param toAddress - Stellar G-address of the recipient.
 * @param kwh - Amount to transfer in kilowatt-hours.
 * @param correlationId - Optional trace ID for logs and error messages.
 * @returns Stellar transaction hash of the transfer transaction.
 */
export async function transferCertificate(
  fromAddress: string,
  toAddress: string,
  kwh: number,
  correlationId = crypto.randomUUID()
): Promise<string> {
  const minter = Keypair.fromSecret(env.MINTER_SECRET_KEY!)
  const server = getServer()
  const account = await rpcCall(() => server.getAccount(minter.publicKey()), correlationId)
  const contract = new Contract(env.NEXT_PUBLIC_ENERGY_TOKEN_ID)

  const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
    .addOperation(contract.call(
      'transfer',
      addressToScVal(fromAddress),
      addressToScVal(toAddress),
      amountToScVal(kwhToStroops(kwh))
    ))
    .setTimeout(30)
    .build()

  return submitTx(tx, minter, correlationId)
}

/**
 * Mint energy certificates after a successful anchor.
 *
 * Calls `energy_token.mint(recipient, amount_in_stroops)`. The recipient
 * must have an established trustline — call `assertMintable` first if unsure.
 *
 * @param recipientAddress - Stellar G-address that will receive the tokens.
 * @param kwh - Energy amount in kilowatt-hours (converted to stroops internally).
 * @param correlationId - Optional trace ID for logs and error messages.
 * @returns Stellar transaction hash of the mint transaction.
 * @throws {CircuitOpenError} When the Stellar RPC circuit breaker is open.
 * @throws {StellarTimeoutError} When an RPC call exceeds the timeout.
 */
export async function mintCertificates(
  recipientAddress: string,
  kwh: number,
  correlationId = crypto.randomUUID()
): Promise<string> {
  const minter = Keypair.fromSecret(env.MINTER_SECRET_KEY!)
  const server = getServer()
  const account = await rpcCall(() => server.getAccount(minter.publicKey()), correlationId)
  const contract = new Contract(env.NEXT_PUBLIC_ENERGY_TOKEN_ID)

    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(contract.call('mint', addressToScVal(recipientAddress), amountToScVal(kwhToStroops(kwh))))
      .setTimeout(30)
      .build()

  return submitTx(tx, minter, correlationId)
}

/**
 * Split a total stroop amount into `parts` equal integer parts, distributing
 * any remainder stroops to the first part so no stroops are lost.
 *
 * @param totalStroops - Total amount in stroops (integer).
 * @param parts - Number of parts to split into (>= 1).
 * @returns Array of `parts` stroop amounts summing exactly to `totalStroops`.
 */
export function splitStroops(totalStroops: number, parts: number): number[] {
  if (!Number.isInteger(parts) || parts < 1) {
    throw new Error(`Invalid parts count: ${parts}`)
  }
  const base = Math.floor(totalStroops / parts)
  const remainder = totalStroops - base * parts
  return Array.from({ length: parts }, (_, i) => (i === 0 ? base + remainder : base))
}

/**
 * Mint fractional energy certificates by issuing `parts` separate mint calls
 * for equal fractional amounts of `kwhPerPart` (total = kwhPerPart * parts).
 *
 * Each fractional amount is converted to stroops and any rounding remainder
 * is added to the first part so the total minted equals the original amount.
 * Reuses the same retry / circuit-breaker behaviour as `mintCertificates`.
 *
 * @param recipientAddress - Stellar G-address that will receive the tokens.
 * @param kwhPerPart - Energy amount per part in kilowatt-hours.
 * @param parts - Number of fractional certificates to mint (2–100).
 * @param correlationId - Optional trace ID for logs and error messages.
 * @returns Array of Stellar transaction hashes, one per mint call.
 * @throws {CircuitOpenError} When the Stellar RPC circuit breaker is open.
 * @throws {StellarTimeoutError} When an RPC call exceeds the timeout.
 */
export async function mintFractionalCertificates(
  recipientAddress: string,
  kwhPerPart: number,
  parts: number,
  correlationId = crypto.randomUUID()
): Promise<string[]> {
  if (!Number.isInteger(parts) || parts < 2 || parts > 100) {
    throw new Error(`Invalid parts count: ${parts} (must be an integer between 2 and 100)`)
  }

  const totalStroops = kwhToStroops(kwhPerPart) * parts
  const partStroops = splitStroops(totalStroops, parts)

  const minter = Keypair.fromSecret(env.MINTER_SECRET_KEY!)
  const server = getServer()
  const contract = new Contract(env.NEXT_PUBLIC_ENERGY_TOKEN_ID)

  const hashes: string[] = []
  for (const stroops of partStroops) {
    const account = await rpcCall(() => server.getAccount(minter.publicKey()), correlationId)
    const tx = new TransactionBuilder(account, { fee: BASE_FEE, networkPassphrase: NETWORK_PASSPHRASE })
      .addOperation(contract.call('mint', addressToScVal(recipientAddress), amountToScVal(stroops)))
      .setTimeout(30)
      .build()
    hashes.push(await submitTx(tx, minter, correlationId))
  }

  return hashes
}
