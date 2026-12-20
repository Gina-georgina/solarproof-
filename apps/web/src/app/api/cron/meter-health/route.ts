import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { sendMeterSilentEmail } from '@/lib/email';
import { createNotification } from '@/lib/notifications';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const DEFAULT_INTERVAL_MINUTES = 60;

type Severity = 'amber' | 'red';

interface MeterRow {
  id: string;
  name: string | null;
  cooperative_id: string | null;
  expected_reading_interval_minutes: number | null;
  last_reading_at: string | null;
  status: string | null;
}

interface CooperativeSettings {
  id: string;
  name: string | null;
  admin_email: string | null;
  meter_health_amber_minutes: number | null;
  meter_health_red_minutes: number | null;
}

function isAuthorized(request: NextRequest): boolean {
  const secret = process.env.CRON_SECRET;
  if (!secret) return false;

  const headerSecret = request.headers.get('x-cron-secret');
  if (headerSecret && headerSecret === secret) return true;

  const authHeader = request.headers.get('authorization');
  if (authHeader && authHeader.startsWith('Bearer ')) {
    const token = authHeader.slice('Bearer '.length).trim();
    if (token === secret) return true;
  }

  return false;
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

function resolveSeverity(
  minutesSinceLastReading: number,
  intervalMinutes: number,
  settings: CooperativeSettings | undefined
): Severity {
  const redThreshold =
    settings?.meter_health_red_minutes && settings.meter_health_red_minutes > 0
      ? settings.meter_health_red_minutes
      : intervalMinutes * 4;
  const amberThreshold =
    settings?.meter_health_amber_minutes && settings.meter_health_amber_minutes > 0
      ? settings.meter_health_amber_minutes
      : intervalMinutes * 2;

  if (minutesSinceLastReading >= redThreshold) return 'red';
  if (minutesSinceLastReading >= amberThreshold) return 'amber';
  return 'amber';
}

async function handleCron(request: NextRequest) {
  if (!isAuthorized(request)) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  let supabase;
  try {
    supabase = getSupabaseAdmin();
  } catch (err) {
    return NextResponse.json(
      { error: err instanceof Error ? err.message : 'Server configuration error' },
      { status: 500 }
    );
  }

  const counts = { checked: 0, alerted: 0, skipped: 0, failed: 0 };

  try {
    const { data: meters, error: metersError } = await supabase
      .from('meters')
      .select(
        'id, name, cooperative_id, expected_reading_interval_minutes, last_reading_at, status'
      )
      .eq('status', 'active');

    if (metersError) {
      return NextResponse.json(
        { error: `Failed to load meters: ${metersError.message}` },
        { status: 500 }
      );
    }

    const meterRows = (meters ?? []) as MeterRow[];
    counts.checked = meterRows.length;

    if (meterRows.length === 0) {
      return NextResponse.json({ ...counts });
    }

    const cooperativeIds = Array.from(
      new Set(meterRows.map((m) => m.cooperative_id).filter((id): id is string => !!id))
    );

    const settingsByCoop = new Map<string, CooperativeSettings>();
    if (cooperativeIds.length > 0) {
      const { data: settingsRows, error: settingsError } = await supabase
        .from('cooperatives')
        .select(
          'id, name, admin_email, meter_health_amber_minutes, meter_health_red_minutes'
        )
        .in('id', cooperativeIds);

      if (settingsError) {
        return NextResponse.json(
          { error: `Failed to load cooperative settings: ${settingsError.message}` },
          { status: 500 }
        );
      }

      for (const row of (settingsRows ?? []) as CooperativeSettings[]) {
        settingsByCoop.set(row.id, row);
      }
    }

    const now = Date.now();

    for (const meter of meterRows) {
      const intervalMinutes =
        meter.expected_reading_interval_minutes &&
        meter.expected_reading_interval_minutes > 0
          ? meter.expected_reading_interval_minutes
          : DEFAULT_INTERVAL_MINUTES;

      let lastReadingAt = meter.last_reading_at;

      if (!lastReadingAt) {
        const { data: latestReading, error: readingError } = await supabase
          .from('readings')
          .select('recorded_at')
          .eq('meter_id', meter.id)
          .order('recorded_at', { ascending: false })
          .limit(1)
          .maybeSingle();

        if (readingError) {
          counts.failed += 1;
          continue;
        }
        lastReadingAt = latestReading?.recorded_at ?? null;
      }

      const lastReadingMs = lastReadingAt ? Date.parse(lastReadingAt) : NaN;
      const hasReading = Number.isFinite(lastReadingMs);
      const minutesSince = hasReading
        ? (now - lastReadingMs) / 60000
        : Number.POSITIVE_INFINITY;

      if (hasReading && minutesSince <= intervalMinutes) {
        continue;
      }

      const settings = meter.cooperative_id
        ? settingsByCoop.get(meter.cooperative_id)
        : undefined;

      const severity = hasReading
        ? resolveSeverity(minutesSince, intervalMinutes, settings)
        : 'red';

      // Deduplicate: skip if an unread meter_silent notification for this meter
      // already exists within the expected interval window.
      const dedupeSince = new Date(
        now - intervalMinutes * 60000
      ).toISOString();

      const { data: existing, error: existingError } = await supabase
        .from('notifications')
        .select('id')
        .eq('type', 'meter_silent')
        .eq('meter_id', meter.id)
        .eq('read', false)
        .gte('created_at', dedupeSince)
        .limit(1);

      if (existingError) {
        counts.failed += 1;
        continue;
      }

      if (existing && existing.length > 0) {
        counts.skipped += 1;
        continue;
      }

      const meterLabel = meter.name || meter.id;
      const silentForText = hasReading
        ? `${Math.round(minutesSince)} minutes`
        : 'an unknown period (no readings on record)';

      const title = `Meter "${meterLabel}" is silent`;
      const message = `Meter "${meterLabel}" has not sent a reading for ${silentForText}. Expected interval: ${intervalMinutes} minutes. Severity: ${severity}.`;

      try {
        await createNotification({
          cooperativeId: meter.cooperative_id,
          type: 'meter_silent',
          title,
          message,
          severity,
          meterId: meter.id,
          metadata: {
            meter_id: meter.id,
            meter_name: meter.name,
            severity,
            minutes_since_last_reading: hasReading ? Math.round(minutesSince) : null,
            expected_interval_minutes: intervalMinutes,
          },
        });
      } catch {
        counts.failed += 1;
        continue;
      }

      const adminEmail = settings?.admin_email;
      if (adminEmail) {
        try {
          await sendMeterSilentEmail({
            to: adminEmail,
            cooperativeName: settings?.name ?? undefined,
            meterName: meterLabel,
            meterId: meter.id,
            severity,
            minutesSinceLastReading: hasReading ? Math.round(minutesSince) : null,
            expectedIntervalMinutes: intervalMinutes,
          });
        } catch {
          // Notification was created; email failure should not fail the meter.
        }
      }

      counts.alerted += 1;
    }

    return NextResponse.json({ ...counts });
  } catch (err) {
    return NextResponse.json(
      {
        error: err instanceof Error ? err.message : 'Unexpected error',
        ...counts,
      },
      { status: 500 }
    );
  }
}

export async function GET(request: NextRequest) {
  return handleCron(request);
}

export async function POST(request: NextRequest) {
  return handleCron(request);
}