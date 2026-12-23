import { NextRequest, NextResponse } from 'next/server';
import { requireAdmin } from '@/lib/admin-auth';
import { createRequestLogger } from '@/lib/request-logger';
import { createClient } from '@/lib/supabase/server';

const VALID_STATUSES = ['pending', 'running', 'done', 'failed'] as const;
type JobStatus = (typeof VALID_STATUSES)[number];

const DEFAULT_PAGE = 1;
const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 100;

function parsePositiveInt(value: string | null, fallback: number): number {
  if (!value) return fallback;
  const parsed = Number.parseInt(value, 10);
  if (!Number.isFinite(parsed) || parsed < 1) return fallback;
  return parsed;
}

export async function GET(req: NextRequest) {
  const logger = createRequestLogger(req);
  const correlationId = logger.correlationId;

  const respond = (body: unknown, status = 200) => {
    const res = NextResponse.json(body, { status });
    res.headers.set('X-Correlation-Id', correlationId);
    return res;
  };

  try {
    const auth = await requireAdmin(req);
    if (!auth.ok) {
      logger.warn('admin jobs list unauthorized', { status: auth.status });
      return respond({ error: auth.error ?? 'Unauthorized' }, auth.status);
    }

    const { searchParams } = new URL(req.url);

    const page = parsePositiveInt(searchParams.get('page'), DEFAULT_PAGE);
    const requestedLimit = parsePositiveInt(searchParams.get('limit'), DEFAULT_LIMIT);
    const limit = Math.min(requestedLimit, MAX_LIMIT);

    const statusParam = searchParams.get('status');
    let status: JobStatus | undefined;
    if (statusParam) {
      if (!VALID_STATUSES.includes(statusParam as JobStatus)) {
        logger.warn('admin jobs list invalid status filter', { status: statusParam });
        return respond(
          { error: `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}` },
          400,
        );
      }
      status = statusParam as JobStatus;
    }

    const from = (page - 1) * limit;
    const to = from + limit - 1;

    const supabase = await createClient();

    let query = supabase
      .from('jobs')
      .select('*', { count: 'exact' })
      .order('created_at', { ascending: false })
      .range(from, to);

    if (status) {
      query = query.eq('status', status);
    }

    const { data, error, count } = await query;

    if (error) {
      logger.error('admin jobs list query failed', { error: error.message });
      return respond({ error: 'Failed to fetch jobs' }, 500);
    }

    logger.info('admin jobs list fetched', {
      page,
      limit,
      status: status ?? 'all',
      count: count ?? 0,
    });

    return respond({
      data: data ?? [],
      page,
      limit,
      total: count ?? 0,
    });
  } catch (err) {
    logger.error('admin jobs list unexpected error', {
      error: err instanceof Error ? err.message : String(err),
    });
    return respond({ error: 'Internal server error' }, 500);
  }
}