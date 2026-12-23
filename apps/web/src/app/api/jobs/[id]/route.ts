import { NextRequest, NextResponse } from 'next/server'
import { createUserClient } from '@/lib/supabase'
import { createRequestLogger } from '@/lib/logger'

/**
 * GET /api/jobs/[id] — query job status
 *
 * Uses createUserClient() (RLS-enforced) rather than createServiceClient().
 * The jobs table has an RLS policy allowing the owning cooperative to read
 * its own job rows, so service-role privileges are not required here.
 * See docs/adr/007 for the service-role audit policy.
 */
export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  const { id } = await params
  const { logger, correlationId } = createRequestLogger(req)
  const db = createUserClient()

  logger.info('Fetching job status', { jobId: id })

  const { data, error } = await db
    .from('jobs')
    .select('id, type, status, attempts, result, error, created_at, updated_at')
    .eq('id', id)
    .single()

  if (error || !data) {
    logger.warn('Job not found', { jobId: id })
    return NextResponse.json(
      { error: 'Job not found' },
      { status: 404, headers: { 'X-Correlation-Id': correlationId } }
    )
  }

  logger.info('Job status retrieved', { jobId: id, status: data.status })
  return NextResponse.json(data, {
    headers: { 'X-Correlation-Id': correlationId },
  })
}