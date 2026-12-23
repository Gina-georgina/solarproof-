import { describe, it, expect, beforeAll } from 'vitest';
import { createAnonClient } from './supabase';

/**
 * Regression test for issue #904: Enforce Supabase Row-Level Security on the
 * `readings` table.
 *
 * Expected RLS behavior:
 *  - The `readings` table has RLS enabled.
 *  - An operator (anon/authenticated role) can only SELECT rows where the
 *    referenced meter belongs to their cooperative.
 *  - An unauthenticated anon client must never be able to read readings that
 *    belong to any cooperative, and a cross-cooperative read must return zero
 *    rows rather than leaking data.
 *
 * These tests require a Supabase instance (local CLI or staging) with the
 * migrations applied. When the required environment variables are not set the
 * suite is skipped so that unit test runs do not fail spuriously.
 */

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL;
const SUPABASE_ANON_KEY = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

const hasSupabaseEnv = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY);

// Meter belonging to a cooperative other than the one the anon client is
// scoped to. Overridable via env for local migration tests.
const OTHER_COOP_METER_ID =
  process.env.RLS_TEST_OTHER_COOP_METER_ID ?? '00000000-0000-0000-0000-000000000000';

describe.skipIf(!hasSupabaseEnv)('readings RLS (#904)', () => {
  let anon: ReturnType<typeof createAnonClient>;

  beforeAll(() => {
    anon = createAnonClient();
  });

  it('returns zero rows when an anon client reads readings for another cooperative meter', async () => {
    const { data, error } = await anon
      .from('readings')
      .select('id, meter_id, value, created_at')
      .eq('meter_id', OTHER_COOP_METER_ID);

    // RLS should filter rows out rather than error. If the query errors, the
    // policy is misconfigured (e.g. RLS not enabled or policy missing).
    expect(error).toBeNull();
    expect(data).toEqual([]);
    expect(data?.length ?? 0).toBe(0);
  });

  it('returns no data for an unauthenticated anon read of readings', async () => {
    const { data, error } = await anon.from('readings').select('*').limit(1);

    expect(error).toBeNull();
    expect(data).toEqual([]);
    expect(data?.length ?? 0).toBe(0);
  });

  it('does not allow anon to insert readings', async () => {
    const { error } = await anon.from('readings').insert({
      meter_id: OTHER_COOP_METER_ID,
      value: 0,
    });

    // RLS should reject the write for the anon role.
    expect(error).not.toBeNull();
  });
});