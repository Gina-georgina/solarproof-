import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { createClient, type SupabaseClient, type RealtimeChannel } from '@supabase/supabase-js';

const SUPABASE_URL = process.env.NEXT_PUBLIC_SUPABASE_URL ?? process.env.SUPABASE_URL;
const SUPABASE_ANON_KEY =
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ?? process.env.SUPABASE_ANON_KEY;
const SUPABASE_SERVICE_ROLE_KEY = process.env.SUPABASE_SERVICE_ROLE_KEY;

const hasRealtimeEnv = Boolean(SUPABASE_URL && SUPABASE_ANON_KEY && SUPABASE_SERVICE_ROLE_KEY);

const describeIfRealtime = hasRealtimeEnv ? describe : describe.skip;

const RECEIVE_TIMEOUT_MS = 2000;

function channelNameForCooperative(cooperativeId: string): string {
  return `certificates:cooperative:${cooperativeId}`;
}

function waitForBroadcast(
  channel: RealtimeChannel,
  predicate: (payload: Record<string, unknown>) => boolean,
  timeoutMs: number,
): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`Timed out after ${timeoutMs}ms waiting for Realtime broadcast`));
    }, timeoutMs);

    channel.on('broadcast', { event: 'certificate_status_changed' }, (message) => {
      const payload = (message?.payload ?? {}) as Record<string, unknown>;
      if (predicate(payload)) {
        clearTimeout(timer);
        resolve(payload);
      }
    });
  });
}

describeIfRealtime('useRealtimeCertificates integration', () => {
  let adminClient: SupabaseClient;
  let realtimeClient: SupabaseClient;
  let channel: RealtimeChannel | null = null;

  const cooperativeId = `test-coop-${Date.now()}`;
  const otherCooperativeId = `test-coop-other-${Date.now()}`;
  const createdCertificateIds: string[] = [];

  beforeAll(async () => {
    adminClient = createClient(SUPABASE_URL as string, SUPABASE_SERVICE_ROLE_KEY as string, {
      auth: { persistSession: false, autoRefreshToken: false },
    });
    realtimeClient = createClient(SUPABASE_URL as string, SUPABASE_ANON_KEY as string, {
      auth: { persistSession: false, autoRefreshToken: false },
      realtime: { params: { eventsPerSecond: 10 } },
    });
  });

  afterAll(async () => {
    if (channel) {
      await realtimeClient.removeChannel(channel);
      channel = null;
    }

    if (createdCertificateIds.length > 0) {
      await adminClient.from('certificates').delete().in('id', createdCertificateIds);
    }
  });

  it('receives a broadcast on the cooperative-scoped channel within 2s of INSERT and UPDATE', async () => {
    const channelName = channelNameForCooperative(cooperativeId);
    channel = realtimeClient.channel(channelName, {
      config: { broadcast: { self: true } },
    });

    const subscribed = new Promise<void>((resolve, reject) => {
      channel!.subscribe((status) => {
        if (status === 'SUBSCRIBED') resolve();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          reject(new Error(`Realtime channel subscription failed: ${status}`));
        }
      });
    });

    await subscribed;

    const insertPayloadPromise = waitForBroadcast(
      channel,
      (payload) => payload.event === 'INSERT' && payload.cooperative_id === cooperativeId,
      RECEIVE_TIMEOUT_MS,
    );

    const { data: inserted, error: insertError } = await adminClient
      .from('certificates')
      .insert({
        cooperative_id: cooperativeId,
        status: 'issued',
        certificate_number: `TEST-${Date.now()}`,
      })
      .select('id, cooperative_id, status')
      .single();

    expect(insertError).toBeNull();
    expect(inserted).toBeTruthy();
    createdCertificateIds.push(inserted!.id as string);

    const insertPayload = await insertPayloadPromise;
    expect(insertPayload.cooperative_id).toBe(cooperativeId);
    expect(insertPayload.event).toBe('INSERT');

    const updatePayloadPromise = waitForBroadcast(
      channel,
      (payload) =>
        payload.event === 'UPDATE' &&
        payload.cooperative_id === cooperativeId &&
        payload.status === 'retired',
      RECEIVE_TIMEOUT_MS,
    );

    const { error: updateError } = await adminClient
      .from('certificates')
      .update({ status: 'retired' })
      .eq('id', inserted!.id);

    expect(updateError).toBeNull();

    const updatePayload = await updatePayloadPromise;
    expect(updatePayload.cooperative_id).toBe(cooperativeId);
    expect(updatePayload.status).toBe('retired');
  });

  it('does not broadcast to a channel scoped to a different cooperative', async () => {
    const otherChannelName = channelNameForCooperative(otherCooperativeId);
    const otherChannel = realtimeClient.channel(otherChannelName, {
      config: { broadcast: { self: true } },
    });

    const subscribed = new Promise<void>((resolve, reject) => {
      otherChannel.subscribe((status) => {
        if (status === 'SUBSCRIBED') resolve();
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
          reject(new Error(`Realtime channel subscription failed: ${status}`));
        }
      });
    });

    await subscribed;

    let receivedOnOtherChannel = false;
    otherChannel.on('broadcast', { event: 'certificate_status_changed' }, () => {
      receivedOnOtherChannel = true;
    });

    const { data: inserted, error: insertError } = await adminClient
      .from('certificates')
      .insert({
        cooperative_id: cooperativeId,
        status: 'issued',
        certificate_number: `TEST-${Date.now()}`,
      })
      .select('id')
      .single();

    expect(insertError).toBeNull();
    createdCertificateIds.push(inserted!.id as string);

    await new Promise((resolve) => setTimeout(resolve, RECEIVE_TIMEOUT_MS));

    expect(receivedOnOtherChannel).toBe(false);

    await realtimeClient.removeChannel(otherChannel);
  });
});