import { describe, it, expect, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { needsIssuance, startRealtime, type CertificateChange } from '../realtime'
import { createBridge } from '../bridge'
import { makeCert, makeLogger, makeStore } from './helpers'

function fakeClient() {
  let handler: ((payload: CertificateChange) => void) | null = null
  let statusCb: ((status: string, err?: Error) => void) | null = null
  const channel = {
    on: vi.fn((_type: string, _filter: unknown, cb: (p: CertificateChange) => void) => {
      handler = cb
      return channel
    }),
    subscribe: vi.fn((cb: (status: string, err?: Error) => void) => {
      statusCb = cb
      return channel
    }),
  }
  const client = {
    channel: vi.fn().mockReturnValue(channel),
    removeChannel: vi.fn().mockResolvedValue('ok'),
  }
  return {
    client: client as unknown as SupabaseClient,
    raw: client,
    channel,
    emit: (p: CertificateChange) => handler?.(p),
    status: (s: string, e?: Error) => statusCb?.(s, e),
  }
}

describe('needsIssuance (#918)', () => {
  it('fires for pending INSERT and UPDATE events without a token id', () => {
    expect(needsIssuance({ eventType: 'INSERT', new: { id: 'c1', erc1888_issuance_status: 'pending', erc1888_token_id: null } })).toBe('c1')
    expect(needsIssuance({ eventType: 'UPDATE', new: { id: 'c2', erc1888_issuance_status: 'pending' } })).toBe('c2')
  })

  it.each([
    [{ eventType: 'DELETE', new: {} }],
    [{ eventType: 'INSERT', new: { id: 'c', erc1888_issuance_status: 'issued' } }],
    [{ eventType: 'UPDATE', new: { id: 'c', erc1888_issuance_status: 'failed' } }],
    [{ eventType: 'UPDATE', new: { id: 'c', erc1888_issuance_status: 'pending', erc1888_token_id: '5' } }],
    [{ eventType: 'INSERT', new: { erc1888_issuance_status: 'pending' } }],
    [{ eventType: 'INSERT', new: { id: 'c', erc1888_issuance_status: null } }],
  ] as [CertificateChange][])('ignores %j', (change) => {
    expect(needsIssuance(change)).toBeNull()
  })
})

describe('startRealtime (#918)', () => {
  it('subscribes to public.certificates changes', () => {
    const f = fakeClient()
    startRealtime(f.client, async () => {}, makeLogger())
    expect(f.raw.channel).toHaveBeenCalledWith('bridge-certificates')
    expect(f.channel.on).toHaveBeenCalledWith(
      'postgres_changes',
      { event: '*', schema: 'public', table: 'certificates' },
      expect.any(Function)
    )
  })

  it('invokes the handler for new pending certificates only', async () => {
    const f = fakeClient()
    const onCertificate = vi.fn().mockResolvedValue(undefined)
    startRealtime(f.client, onCertificate, makeLogger())

    f.emit({ eventType: 'INSERT', new: { id: 'c1', erc1888_issuance_status: 'pending', erc1888_token_id: null } })
    f.emit({ eventType: 'UPDATE', new: { id: 'c1', erc1888_issuance_status: 'issued', erc1888_token_id: '9' } })
    await vi.waitFor(() => expect(onCertificate).toHaveBeenCalledTimes(1))
    expect(onCertificate).toHaveBeenCalledWith('c1')
  })

  it('contains handler failures (sync and async) so the subscription survives', async () => {
    const f = fakeClient()
    const logger = makeLogger()
    const onCertificate = vi
      .fn()
      .mockImplementationOnce(() => { throw new Error('sync boom') })
      .mockRejectedValueOnce(new Error('async boom'))
      .mockResolvedValue(undefined)
    startRealtime(f.client, onCertificate, logger)

    const pending = (id: string): CertificateChange => ({ eventType: 'INSERT', new: { id, erc1888_issuance_status: 'pending' } })
    expect(() => f.emit(pending('a'))).not.toThrow()
    expect(() => f.emit(pending('b'))).not.toThrow()
    f.emit(pending('c'))

    await vi.waitFor(() => expect(onCertificate).toHaveBeenCalledTimes(3))
    await vi.waitFor(() => expect(logger.error).toHaveBeenCalledTimes(2))
  })

  it('logs when the channel becomes unavailable and removes it on stop', async () => {
    const f = fakeClient()
    const logger = makeLogger()
    const handle = startRealtime(f.client, async () => {}, logger)
    f.status('CHANNEL_ERROR', new Error('socket closed'))
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ status: 'CHANNEL_ERROR' }), 'bridge.realtime_unavailable')

    await handle.stop()
    expect(f.raw.removeChannel).toHaveBeenCalledWith(f.channel)
  })
})

describe('createBridge (#918)', () => {
  it('reconciles pending certificates at startup and routes realtime events to the processor', async () => {
    const f = fakeClient()
    const store = makeStore()
    store.listPending.mockResolvedValue([makeCert({ id: 'old-1' }), makeCert({ id: 'old-2' })])
    const processor = { processCertificate: vi.fn().mockResolvedValue('issued') }
    const bridge = createBridge({ client: f.client, store, processor, logger: makeLogger(), reconcileIntervalMs: 60_000 })

    await bridge.start()
    expect(processor.processCertificate.mock.calls.map((c) => c[0])).toEqual(['old-1', 'old-2'])

    f.emit({ eventType: 'INSERT', new: { id: 'new-1', erc1888_issuance_status: 'pending' } })
    await vi.waitFor(() => expect(processor.processCertificate).toHaveBeenCalledWith('new-1'))

    await bridge.stop()
    expect(f.raw.removeChannel).toHaveBeenCalled()
  })

  it('survives a failing reconcile pass (best-effort)', async () => {
    const f = fakeClient()
    const store = makeStore()
    store.listPending.mockRejectedValue(new Error('db down'))
    const logger = makeLogger()
    const bridge = createBridge({
      client: f.client, store, processor: { processCertificate: vi.fn() }, logger, reconcileIntervalMs: 60_000,
    })

    await expect(bridge.start()).resolves.toBeUndefined()
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ error: 'db down' }), 'bridge.reconcile_failed')
    await bridge.stop()
  })
})
