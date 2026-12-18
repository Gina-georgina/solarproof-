import { describe, it, expect, vi } from 'vitest'
import { createProcessor } from '../processor'
import { makeCert, makeIssuer, makeLogger, makeStore } from './helpers'

const BENEFICIARY = '0x' + '2'.repeat(40)

function setup(
  cert = makeCert(),
  opts: { maxRetries?: number } = {}
) {
  const store = makeStore(cert)
  const issuer = makeIssuer()
  const logger = makeLogger()
  const sleep = vi.fn().mockResolvedValue(undefined)
  const processor = createProcessor({
    store,
    issuer,
    logger,
    beneficiary: BENEFICIARY,
    topic: 1n,
    maxRetries: opts.maxRetries ?? 3,
    retryBaseMs: 100,
    sleep,
  })
  return { store, issuer, logger, sleep, processor }
}

describe('bridge processor (#918)', () => {
  it('issues a token and persists the token id back to the certificate', async () => {
    const { processor, issuer, store } = setup()
    expect(await processor.processCertificate('cert-1')).toBe('issued')

    expect(issuer.issue).toHaveBeenCalledTimes(1)
    expect(issuer.issue.mock.calls[0][0]).toMatchObject({ to: BENEFICIARY, value: 12_500n, topic: 1n })
    expect(store.markIssued).toHaveBeenCalledWith('cert-1', { tokenId: '42', txHash: '0xhash' })
    expect(store.markFailed).not.toHaveBeenCalled()
  })

  it.each([
    ['already has a token id', makeCert({ erc1888_token_id: '7', erc1888_issuance_status: 'issued' })],
    ['status is issued', makeCert({ erc1888_issuance_status: 'issued' })],
    ['status is failed (needs an operator reset)', makeCert({ erc1888_issuance_status: 'failed' })],
    ['status is not requested', makeCert({ erc1888_issuance_status: null })],
  ])('skips a certificate that %s', async (_label, cert) => {
    const { processor, issuer, store } = setup(cert)
    expect(await processor.processCertificate('cert-1')).toBe('skipped')
    expect(issuer.issue).not.toHaveBeenCalled()
    expect(store.markIssued).not.toHaveBeenCalled()
  })

  it('skips a missing certificate', async () => {
    const store = makeStore(null)
    const processor = createProcessor({
      store, issuer: makeIssuer(), logger: makeLogger(), beneficiary: BENEFICIARY, topic: 1n, maxRetries: 3, retryBaseMs: 1,
      sleep: async () => {},
    })
    expect(await processor.processCertificate('nope')).toBe('skipped')
  })

  describe('best-effort failure isolation', () => {
    it('retries with exponential backoff and then succeeds', async () => {
      const { processor, issuer, sleep, store } = setup()
      issuer.issue
        .mockRejectedValueOnce(new Error('rpc timeout'))
        .mockRejectedValueOnce(new Error('nonce too low'))
        .mockResolvedValueOnce({ tokenId: '99', txHash: '0xok' })

      expect(await processor.processCertificate('cert-1')).toBe('issued')
      expect(issuer.issue).toHaveBeenCalledTimes(3)
      expect(sleep.mock.calls.map((c) => c[0])).toEqual([100, 200])
      expect(store.markIssued).toHaveBeenCalledWith('cert-1', { tokenId: '99', txHash: '0xok' })
    })

    it('records the failure after exhausting retries and never throws', async () => {
      const { processor, issuer, store, logger } = setup(makeCert({ erc1888_attempts: 1 }))
      issuer.issue.mockRejectedValue(new Error('EW-Chain unavailable'))

      await expect(processor.processCertificate('cert-1')).resolves.toBe('failed')
      expect(issuer.issue).toHaveBeenCalledTimes(3)
      expect(store.markFailed).toHaveBeenCalledWith('cert-1', 'EW-Chain unavailable', 4)
      expect(store.markIssued).not.toHaveBeenCalled()
      expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ certificate_id: 'cert-1' }), 'bridge.issue_failed')
    })

    it('does not reject even when recording the failure also fails', async () => {
      const { processor, issuer, store } = setup()
      issuer.issue.mockRejectedValue(new Error('chain down'))
      store.markFailed.mockRejectedValue(new Error('db down'))
      await expect(processor.processCertificate('cert-1')).resolves.toBe('failed')
    })

    it('does not reject when loading the certificate fails', async () => {
      const { processor, store, issuer } = setup()
      store.getCertificate.mockRejectedValue(new Error('db down'))
      await expect(processor.processCertificate('cert-1')).resolves.toBe('failed')
      expect(issuer.issue).not.toHaveBeenCalled()
    })

    it('marks an unmappable certificate failed without calling the chain', async () => {
      const { processor, issuer, store } = setup(makeCert({ kwh: 0 }))
      expect(await processor.processCertificate('cert-1')).toBe('failed')
      expect(issuer.issue).not.toHaveBeenCalled()
      expect(store.markFailed).toHaveBeenCalledWith('cert-1', expect.stringMatching(/invalid kWh/), 1)
    })

    it('one failing certificate does not stop the next one from being issued', async () => {
      const store = makeStore()
      store.getCertificate.mockImplementation(async (id: string) => makeCert({ id }))
      const issuer = makeIssuer()
      issuer.issue
        .mockRejectedValueOnce(new Error('boom'))
        .mockRejectedValueOnce(new Error('boom'))
        .mockRejectedValueOnce(new Error('boom'))
        .mockResolvedValueOnce({ tokenId: '5', txHash: '0x5' })
      const processor = createProcessor({
        store, issuer, logger: makeLogger(), beneficiary: BENEFICIARY, topic: 1n, maxRetries: 3, retryBaseMs: 1,
        sleep: async () => {},
      })

      const [a, b] = await Promise.all([processor.processCertificate('a'), processor.processCertificate('b')])
      expect(a).toBe('failed')
      expect(b).toBe('issued')
      expect(store.markIssued).toHaveBeenCalledWith('b', { tokenId: '5', txHash: '0x5' })
    })
  })

  describe('never double-issues', () => {
    it('de-duplicates a certificate that is already in flight', async () => {
      const { processor, issuer } = setup()
      let release!: () => void
      issuer.issue.mockImplementation(
        () => new Promise((resolve) => { release = () => resolve({ tokenId: '1', txHash: '0x1' }) })
      )

      const first = processor.processCertificate('cert-1')
      const second = processor.processCertificate('cert-1')
      expect(await second).toBe('skipped')
      await vi.waitFor(() => expect(issuer.issue).toHaveBeenCalledTimes(1))
      release()
      expect(await first).toBe('issued')
      expect(issuer.issue).toHaveBeenCalledTimes(1)
    })

    it('serialises issuance so the wallet never sends concurrent transactions', async () => {
      const store = makeStore()
      store.getCertificate.mockImplementation(async (id: string) => makeCert({ id }))
      const issuer = makeIssuer()
      let active = 0
      let maxActive = 0
      issuer.issue.mockImplementation(async () => {
        active++
        maxActive = Math.max(maxActive, active)
        await new Promise((r) => setTimeout(r, 5))
        active--
        return { tokenId: '1', txHash: '0x1' }
      })
      const processor = createProcessor({
        store, issuer, logger: makeLogger(), beneficiary: BENEFICIARY, topic: 1n, maxRetries: 1, retryBaseMs: 0,
        sleep: async () => {},
      })
      await Promise.all(['a', 'b', 'c'].map((id) => processor.processCertificate(id)))
      expect(maxActive).toBe(1)
    })

    it('does not re-issue when the token was minted but saving it failed; it only retries the save', async () => {
      const { processor, issuer, store, logger } = setup()
      store.markIssued.mockRejectedValue(new Error('db down'))

      expect(await processor.processCertificate('cert-1')).toBe('failed')
      expect(issuer.issue).toHaveBeenCalledTimes(1)
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ token_id: '42', tx_hash: '0xhash' }),
        'bridge.token_issued_but_not_persisted'
      )

      // Database recovers; the certificate is still `pending` so it is picked up again.
      store.markIssued.mockResolvedValue(undefined)
      expect(await processor.processCertificate('cert-1')).toBe('issued')
      expect(issuer.issue).toHaveBeenCalledTimes(1)
      expect(store.markIssued).toHaveBeenLastCalledWith('cert-1', { tokenId: '42', txHash: '0xhash' })
    })
  })
})
