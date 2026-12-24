import { NextRequest, NextResponse } from 'next/server';
import * as Sentry from '@sentry/nextjs';
import { createClient } from '@supabase/supabase-js';
import { isAnchored } from '@/lib/stellar';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const BATCH_SIZE = 100;

interface AnchoredReading {
  id: string;
  reading_hash: string;
  meter_id: string | null;
  created_at: string | null;
}

interface MismatchDetail {
  reading_id: string;
  reading_hash: string;
  meter_id: string | null;
  created_at: string | null;
}

function getSupabaseAdmin() {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

  if (!url || !serviceKey) {
    throw new Error('Supabase admin credentials are not configured');
  }

  return createClient(url, serviceKey, {
    auth: { persistSession: false, autoRefreshToken: false },
  });
}

function isAuthorized(request: NextRequest): boolean {
  const cronSecret = process.env.CRON_SECRET;
  if (!cronSecret) {
    return false;
  }

  const authHeader = request.headers.get('authorization');
  if (authHeader === `Bearer ${cronSecret}`) {
    return true;
  }

  const headerSecret = request.headers.get('x-cron-secret');
  return headerSecret === cronSecret;
}

export async function GET(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const startedAt = new Date();
  const supabase = getSupabaseAdmin();

  let totalChecked = 0;
  const mismatches: MismatchDetail[] = [];
  const errors: string[] = [];

  try {
    let from = 0;

    // Paginate through all anchored readings with a non-null reading_hash.
    // eslint-disable-next-line no-constant-condition
    while (true) {
      const { data, error } = await supabase
        .from('readings')
        .select('id, reading_hash, meter_id, created_at')
        .not('reading_hash', 'is', null)
        .eq('is_anchored', true)
        .order('id', { ascending: true })
        .range(from, from + BATCH_SIZE - 1);

      if (error) {
        throw new Error(`Failed to query readings: ${error.message}`);
      }

      const rows = (data ?? []) as AnchoredReading[];
      if (rows.length === 0) {
        break;
      }

      for (const row of rows) {
        totalChecked += 1;

        try {
          const anchored = await isAnchored(row.reading_hash);
          if (!anchored) {
            mismatches.push({
              reading_id: row.id,
              reading_hash: row.reading_hash,
              meter_id: row.meter_id,
              created_at: row.created_at,
            });
          }
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          errors.push(`reading ${row.id}: ${message}`);
        }
      }

      if (rows.length < BATCH_SIZE) {
        break;
      }
      from += BATCH_SIZE;
    }

    const checkedAt = new Date().toISOString();
    const mismatchCount = mismatches.length;

    const { error: insertError } = await supabase.from('integrity_checks').insert({
      checked_at: checkedAt,
      total_checked: totalChecked,
      mismatches: mismatchCount,
      details: {
        mismatches,
        errors,
        duration_ms: Date.now() - startedAt.getTime(),
      },
    });

    if (insertError) {
      errors.push(`Failed to store integrity check: ${insertError.message}`);
    }

    if (mismatchCount > 0) {
      Sentry.captureMessage(
        `Integrity check failed: ${mismatchCount} anchored reading(s) do not match on-chain anchors`,
        {
          level: 'fatal',
          tags: { job: 'integrity-check', severity: 'critical' },
          extra: {
            total_checked: totalChecked,
            mismatch_count: mismatchCount,
            mismatches: mismatches.slice(0, 50),
            checked_at: checkedAt,
          },
        },
      );
    }

    if (errors.length > 0) {
      Sentry.captureMessage(
        `Integrity check completed with ${errors.length} error(s)`,
        {
          level: 'error',
          tags: { job: 'integrity-check' },
          extra: { errors: errors.slice(0, 50), total_checked: totalChecked },
        },
      );
    }

    return NextResponse.json({
      ok: errors.length === 0,
      checked_at: checkedAt,
      total_checked: totalChecked,
      mismatches: mismatchCount,
      mismatch_details: mismatches,
      errors,
      duration_ms: Date.now() - startedAt.getTime(),
    });
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);

    Sentry.captureMessage(`Integrity check job failed: ${message}`, {
      level: 'error',
      tags: { job: 'integrity-check' },
      extra: { total_checked: totalChecked, mismatches: mismatches.length },
    });

    return NextResponse.json(
      {
        ok: false,
        error: message,
        total_checked: totalChecked,
        mismatches: mismatches.length,
      },
      { status: 500 },
    );
  }
}