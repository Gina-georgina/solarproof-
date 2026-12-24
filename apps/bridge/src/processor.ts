import { toIssuanceRequest } from './mapper'
import type { CertificateRow, CertificateStore, EnergyWebIssuer, IssuanceResult, Logger } from './types'

export type ProcessOutcome = 'issued' | 'skipped' | 'failed'

export interface ProcessorOptions {
  store: CertificateStore
  issuer: EnergyWebIssuer
  logger: Logger
  /** Recipient of issued tokens. */
  beneficiary: string
  topic: bigint
  maxRetries: number
  retryBaseMs: number
  /** Injectable for tests. */
  sleep?: (ms: number) => Promise<void>
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function describe(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/**
 * Issues ERC-1888 tokens for certificates, strictly best-effort (#918):
 *
 *  - `processCertificate` NEVER throws or rejects. Anything that goes wrong on
 *    the Energy Web side is retried, then recorded as `failed` on the
 *    certificate and logged. SolarProof's own Stellar certificate is already
 *    minted and is never affected.
 *  - Issuance is serialised through one queue: a single issuer wallet must not
 *    submit concurrent transactions (nonce clashes).
 *  - A certificate is never issued twice: a fresh row is read before issuing,
 *    in-flight ids are de-duplicated, and a token that was minted but could not
 *    be saved is remembered so the retry only re-attempts the DB write.
 */
export function createProcessor(options: ProcessorOptions) {
  const { store, issuer, logger, beneficiary, topic, maxRetries, retryBaseMs } = options
  const sleep = options.sleep ?? defaultSleep

  const inFlight = new Set<string>()
  /** Tokens minted on chain whose id could not be persisted yet. */
  const unpersisted = new Map<string, IssuanceResult>()
  let queue: Promise<unknown> = Promise.resolve()

  async function persistIssued(id: string, result: IssuanceResult): Promise<boolean> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        await store.markIssued(id, result)
        unpersisted.delete(id)
        return true
      } catch (err) {
        logger.warn({ certificate_id: id, attempt, error: describe(err) }, 'bridge.persist_token_failed')
        if (attempt < maxRetries) await sleep(retryBaseMs * 2 ** (attempt - 1))
      }
    }
    // The token exists on chain. Remember it so a later retry never re-issues.
    unpersisted.set(id, result)
    logger.error(
      { certificate_id: id, token_id: result.tokenId, tx_hash: result.txHash },
      'bridge.token_issued_but_not_persisted'
    )
    return false
  }

  async function recordFailure(id: string, reason: string, attempts: number): Promise<void> {
    try {
      await store.markFailed(id, reason, attempts)
    } catch (err) {
      logger.error({ certificate_id: id, error: describe(err) }, 'bridge.record_failure_failed')
    }
  }

  async function run(certificateId: string): Promise<ProcessOutcome> {
    let cert: CertificateRow | null
    try {
      cert = await store.getCertificate(certificateId)
    } catch (err) {
      logger.warn({ certificate_id: certificateId, error: describe(err) }, 'bridge.load_failed')
      return 'failed'
    }

    if (!cert) {
      logger.warn({ certificate_id: certificateId }, 'bridge.certificate_not_found')
      return 'skipped'
    }
    if (cert.erc1888_token_id || cert.erc1888_issuance_status === 'issued') {
      return 'skipped'
    }
    if (cert.erc1888_issuance_status !== 'pending') {
      // Failed (or not requested) certificates are only retried when an operator
      // resets them to `pending`; see docs/IREC_ENERGYWEB_INTEROP.md.
      return 'skipped'
    }

    // A previous run minted the token but could not save it: only save it.
    const minted = unpersisted.get(cert.id)
    if (minted) {
      return (await persistIssued(cert.id, minted)) ? 'issued' : 'failed'
    }

    let request
    try {
      request = toIssuanceRequest(cert, { beneficiary, topic })
    } catch (err) {
      const reason = describe(err)
      logger.error({ certificate_id: cert.id, error: reason }, 'bridge.mapping_failed')
      await recordFailure(cert.id, reason, (cert.erc1888_attempts ?? 0) + 1)
      return 'failed'
    }

    let lastError = 'unknown error'
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        const result = await issuer.issue(request)
        logger.info(
          { certificate_id: cert.id, token_id: result.tokenId, tx_hash: result.txHash, attempt },
          'bridge.issued'
        )
        return (await persistIssued(cert.id, result)) ? 'issued' : 'failed'
      } catch (err) {
        lastError = describe(err)
        logger.warn({ certificate_id: cert.id, attempt, error: lastError }, 'bridge.issue_attempt_failed')
        if (attempt < maxRetries) await sleep(retryBaseMs * 2 ** (attempt - 1))
      }
    }

    logger.error({ certificate_id: cert.id, attempts: maxRetries, error: lastError }, 'bridge.issue_failed')
    await recordFailure(cert.id, lastError, (cert.erc1888_attempts ?? 0) + maxRetries)
    return 'failed'
  }

  /** Process one certificate. Resolves (never rejects) with the outcome. */
  function processCertificate(certificateId: string): Promise<ProcessOutcome> {
    if (inFlight.has(certificateId)) return Promise.resolve('skipped')
    inFlight.add(certificateId)

    const task = queue.then(async () => {
      try {
        return await run(certificateId)
      } catch (err) {
        // Last line of defence: nothing may escape and break the queue.
        logger.error({ certificate_id: certificateId, error: describe(err) }, 'bridge.unexpected_error')
        return 'failed' as ProcessOutcome
      } finally {
        inFlight.delete(certificateId)
      }
    })
    queue = task
    return task
  }

  return { processCertificate }
}

export type Processor = ReturnType<typeof createProcessor>
