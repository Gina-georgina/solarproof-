import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/auth/require-admin';
import { createRequestLogger } from '@/lib/logger';
import { getDb } from '@/lib/db';
import { enqueueJob } from '@/lib/queue';

export const dynamic = 'force-dynamic';

interface JobRow {
  id: string;
  type: string;
  payload: unknown;
  status: string;
  attempts: number;
  max_attempts?: number;
  last_error?: string | null;
  created_at?: string;
  updated_at?: string;
}

function withCorrelation(res: NextResponse, correlationId: string): NextResponse {
  res.headers.set('X-Correlation-Id', correlationId);
  return res;
}

export async function POST(
  req: NextRequest,
  context: { params: Promise<{ id: string }> | { id: string } }
) {
  const { logger, correlationId } = createRequestLogger(req);

  const auth = await requireAdmin(req);
  if (!auth.ok) {
    logger.warn('Admin job retry unauthorized', { correlationId });
    return withCorrelation(
      NextResponse.json(
        { error: auth.error ?? 'Unauthorized' },
        { status: auth.status ?? 401 }
      ),
      correlationId
    );
  }

  const params = await context.params;
  const jobId = params?.id;

  if (!jobId) {
    logger.warn('Admin job retry missing job id', { correlationId });
    return withCorrelation(
      NextResponse.json({ error: 'Job id is required' }, { status: 400 }),
      correlationId
    );
  }

  try {
    const db = getDb();

    const existing = await db.query<JobRow>(
      'SELECT id, type, payload, status, attempts, max_attempts, last_error, created_at, updated_at FROM jobs WHERE id = $1',
      [jobId]
    );

    const job = existing.rows?.[0];

    if (!job) {
      logger.warn('Admin job retry: job not found', { correlationId, jobId });
      return withCorrelation(
        NextResponse.json({ error: 'Job not found' }, { status: 404 }),
        correlationId
      );
    }

    if (job.status !== 'failed') {
      logger.warn('Admin job retry: job is not in failed state', {
        correlationId,
        jobId,
        status: job.status,
      });
      return withCorrelation(
        NextResponse.json(
          { error: `Job is not in a failed state (current status: ${job.status})` },
          { status: 409 }
        ),
        correlationId
      );
    }

    const updated = await db.query<JobRow>(
      `UPDATE jobs
       SET status = 'pending',
           attempts = 0,
           last_error = NULL,
           updated_at = NOW()
       WHERE id = $1
       RETURNING id, type, payload, status, attempts, max_attempts, last_error, created_at, updated_at`,
      [jobId]
    );

    const updatedJob = updated.rows?.[0];

    await enqueueJob({
      id: updatedJob.id,
      type: updatedJob.type,
      payload: updatedJob.payload,
    });

    logger.info('Admin job retry: job re-queued', {
      correlationId,
      jobId,
      type: updatedJob.type,
    });

    return withCorrelation(
      NextResponse.json({ job: updatedJob }, { status: 200 }),
      correlationId
    );
  } catch (error) {
    logger.error('Admin job retry failed', {
      correlationId,
      jobId,
      error: error instanceof Error ? error.message : String(error),
    });
    return withCorrelation(
      NextResponse.json({ error: 'Failed to retry job' }, { status: 500 }),
      correlationId
    );
  }
}