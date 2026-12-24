import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn() }))
vi.mock('@/lib/logger', () => ({ logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn() } }))

import * as Sentry from '@sentry/nextjs'
import { POST } from './route'

function makeReq(body: unknown, headers: Record<string, string> = {}) {
  return {
    headers: new Headers(headers),
    json: () => Promise.resolve(body),
  } as unknown as Parameters<typeof POST>[0]
}

describe('POST /api/cron/job-expiry-alert', () => {
  const OLD_SECRET = process.env.CRON_SECRET

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.CRON_SECRET = 'test-secret'
  })
  afterEach(() => {
    if (OLD_SECRET === undefined) delete process.env.CRON_SECRET
    else process.env.CRON_SECRET = OLD_SECRET
  })

  it('rejects requests without the cron secret', async () => {
    const res = await POST(makeReq({ expired_count: 11 }))
    expect(res.status).toBe(401)
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it('fails closed when CRON_SECRET is not configured', async () => {
    delete process.env.CRON_SECRET
    const res = await POST(makeReq({ expired_count: 11 }, { 'x-cron-secret': 'anything' }))
    expect(res.status).toBe(401)
  })

  it('returns 400 for an invalid body', async () => {
    const res = await POST(makeReq({ expired_count: 'many' }, { 'x-cron-secret': 'test-secret' }))
    expect(res.status).toBe(400)
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })

  it('sends a Sentry alert when more than 10 jobs expired', async () => {
    const res = await POST(
      makeReq({ expired_count: 11, threshold: 10, max_age: '01:00:00' }, { 'x-cron-secret': 'test-secret' })
    )
    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ alerted: true, expired_count: 11 })
    expect(Sentry.captureMessage).toHaveBeenCalledTimes(1)
    expect(vi.mocked(Sentry.captureMessage).mock.calls[0][1]).toMatchObject({
      level: 'error',
      tags: { error: 'worker_timeout' },
    })
  })

  it('does not alert at or below the threshold', async () => {
    const res = await POST(makeReq({ expired_count: 10, threshold: 10 }, { 'x-cron-secret': 'test-secret' }))
    expect(await res.json()).toEqual({ alerted: false, reason: 'below_threshold' })
    expect(Sentry.captureMessage).not.toHaveBeenCalled()
  })
})
