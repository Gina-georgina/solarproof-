import { NextRequest, NextResponse } from 'next/server'
import { z } from 'zod'
import * as Sentry from '@sentry/nextjs'
import { logger } from '@/lib/logger'

export const dynamic = 'force-dynamic'
export const runtime = 'nodejs'

const AlertSchema = z.object({
  expired_count: z.number().int().positive(),
  threshold: z.number().int().nonnegative().default(10),
  max_age: z.string().max(64).optional(),
})

function isAuthorized(req: NextRequest): boolean {
  const secret = process.env.CRON_SECRET
  // Fail closed: without a configured secret nobody may raise alerts.
  if (!secret) return false
  const provided =
    req.headers.get('x-cron-secret') ??
    req.headers.get('authorization')?.replace(/^Bearer\s+/i, '') ??
    null
  return provided === secret
}

/**
 * POST /api/cron/job-expiry-alert
 *
 * Called by the `expire_stale_pending_jobs()` pg_cron function (via pg_net)
 * when more than `threshold` jobs were failed with `worker_timeout` in a
 * single run. Raises a Sentry alert so on-call learns the worker is down.
 * See docs/runbooks/stale-job-expiry.md.
 */
export async function POST(req: NextRequest) {
  if (!isAuthorized(req)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const body = await req.json().catch(() => null)
  const parsed = AlertSchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.flatten() }, { status: 400 })
  }

  const { expired_count, threshold, max_age } = parsed.data
  const message = `${expired_count} pending jobs expired with worker_timeout in one run (threshold ${threshold})`

  // Only alert when the threshold is actually exceeded; anything else is a
  // caller bug, not an incident.
  if (expired_count <= threshold) {
    return NextResponse.json({ alerted: false, reason: 'below_threshold' })
  }

  logger.error('jobs.expiry.threshold_exceeded', { expired_count, threshold, max_age })

  Sentry.captureMessage(message, {
    level: 'error',
    tags: { component: 'job-expiry', error: 'worker_timeout' },
    extra: { expired_count, threshold, max_age },
  })

  return NextResponse.json({ alerted: true, expired_count })
}
