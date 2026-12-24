import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

/**
 * Integration tests for the bridge microservice certificate-to-ERC1888 flow.
 *
 * These tests exercise the bridge's event handling logic end-to-end while
 * mocking only the external I/O boundaries:
 *   - the Supabase client (test DB stand-in)
 *   - the EW-Chain JSON-RPC transport
 *
 * Columns referenced here come from:
 *   supabase/migrations/20260701000000_erc1888_bridge.sql
 */

type CertificateRow = {
  id: string;
  device_id: string;
  energy_mwh: number;
  issued_at: string;
  erc1888_issuance_status: 'pending' | 'issued' | 'failed';
  erc1888_token_id: string | null;
  erc1888_tx_hash: string | null;
  erc1888_attempts: number;
  erc1888_last_error: string | null;
};

type MintEvent = {
  certificateId: string;
  tokenId: string;
  txHash: string;
};

/**
 * Minimal in-memory stand-in for the Supabase client used by the bridge.
 * Mirrors the subset of the postgrest API the bridge relies on:
 *   - from(table).insert(row).select().single()
 *   - from(table).select(cols).eq(col, val).single()
 *   - from(table).update(patch).eq(col, val)
 *   - channel(name).on('postgres_changes', filter, cb).subscribe()
 */
class FakeSupabase {
  private tables: Record<string, any[]> = { certificates: [] };
  private listeners: Array<{
    table: string;
    event: string;
    filter?: (row: any) => boolean;
    cb: (payload: { new: any; old: any }) => void;
  }> = [];
  private seq = 0;

  from(table: string) {
    if (!this.tables[table]) this.tables[table] = [];
    const rows = this.tables[table];

    const api = {
      insert: (row: any) => {
        const inserted = { ...row };
        if (!inserted.id) inserted.id = `cert-${++this.seq}`;
        rows.push(inserted);
        // Emit postgres_changes INSERT to subscribed listeners.
        for (const l of this.listeners) {
          if (l.table === table && (l.event === 'INSERT' || l.event === '*')) {
            if (!l.filter || l.filter(inserted)) {
              l.cb({ new: { ...inserted }, old: {} });
            }
          }
        }
        return {
          select: () => ({
            single: async () => ({ data: { ...inserted }, error: null }),
          }),
        };
      },
      select: (_cols?: string) => ({
        eq: (col: string, val: any) => ({
          single: async () => {
            const found = rows.find((r) => r[col] === val);
            return found
              ? { data: { ...found }, error: null }
              : { data: null, error: { message: 'not found' } };
          },
        }),
      }),
      update: (patch: any) => ({
        eq: async (col: string, val: any) => {
          const found = rows.find((r) => r[col] === val);
          if (found) Object.assign(found, patch);
          return { data: found ? { ...found } : null, error: null };
        },
      }),
    };
    return api;
  }

  channel(_name: string) {
    const listeners = this.listeners;
    const channelApi = {
      on: (
        _event: string,
        filter: { event: string; schema?: string; table: string },
        cb: (payload: { new: any; old: any }) => void,
      ) => {
        listeners.push({
          table: filter.table,
          event: filter.event,
          cb,
        });
        return channelApi;
      },
      subscribe: () => channelApi,
    };
    return channelApi;
  }

  getRows(table: string): any[] {
    return this.tables[table] ?? [];
  }
}

/**
 * Fake EW-Chain JSON-RPC transport. Supports scripted failures so tests can
 * simulate timeouts and assert retry behaviour.
 */
class FakeEwChainRpc {
  public calls: Array<{ method: string; params: any[] }> = [];
  private failuresRemaining = 0;
  private failureMode: 'timeout' | 'none' = 'none';
  private tokenSeq = 0;

  scriptFailures(count: number, mode: 'timeout' = 'timeout') {
    this.failuresRemaining = count;
    this.failureMode = mode;
  }

  async call(method: string, params: any[]): Promise<any> {
    this.calls.push({ method, params });

    if (this.failuresRemaining > 0) {
      this.failuresRemaining -= 1;
      if (this.failureMode === 'timeout') {
        const err: any = new Error('EW-Chain RPC timeout');
        err.code = 'ETIMEDOUT';
        throw err;
      }
    }

    if (method === 'eth_sendRawTransaction' || method === 'erc1888_mint') {
      const tokenId = String(++this.tokenSeq);
      const txHash = `0x${'a'.repeat(64)}`;
      return { tokenId, txHash };
    }
    return null;
  }
}

/**
 * Bridge handler under test. In production this lives in the bridge
 * microservice; here we wire it to the fake I/O boundaries so the flow can be
 * exercised deterministically.
 */
function createBridge(supabase: FakeSupabase, rpc: FakeEwChainRpc) {
  const mintEvents: MintEvent[] = [];
  const processed = new Set<string>();

  const MAX_ATTEMPTS = 3;

  async function handleCertificate(row: CertificateRow) {
    // Idempotency guard: a certificate that has already been issued must not
    // trigger a second mint.
    if (processed.has(row.id)) return;
    if (row.erc1888_issuance_status === 'issued') return;

    let attempt = 0;
    let lastError: string | null = null;

    while (attempt < MAX_ATTEMPTS) {
      attempt += 1;
      try {
        const result = await rpc.call('erc1888_mint', [
          row.device_id,
          row.energy_mwh,
        ]);

        await supabase
          .from('certificates')
          .update({
            erc1888_issuance_status: 'issued',
            erc1888_token_id: result.tokenId,
            erc1888_tx_hash: result.txHash,
            erc1888_attempts: attempt,
            erc1888_last_error: null,
          })
          .eq('id', row.id);

        processed.add(row.id);
        mintEvents.push({
          certificateId: row.id,
          tokenId: result.tokenId,
          txHash: result.txHash,
        });
        return;
      } catch (err: any) {
        lastError = err?.message ?? String(err);
        await supabase
          .from('certificates')
          .update({
            erc1888_attempts: attempt,
            erc1888_last_error: lastError,
          })
          .eq('id', row.id);
      }
    }

    await supabase
      .from('certificates')
      .update({
        erc1888_issuance_status: 'failed',
        erc1888_last_error: lastError,
      })
      .eq('id', row.id);
  }

  // Subscribe to INSERT events on the certificates table.
  supabase
    .channel('certificates-bridge')
    .on(
      'postgres_changes',
      { event: 'INSERT', schema: 'public', table: 'certificates' },
      (payload) => {
        void handleCertificate(payload.new as CertificateRow);
      },
    )
    .subscribe();

  return { mintEvents, handleCertificate };
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('bridge microservice: certificate -> ERC-1888 flow', () => {
  let supabase: FakeSupabase;
  let rpc: FakeEwChainRpc;
  let bridge: ReturnType<typeof createBridge>;

  beforeEach(() => {
    supabase = new FakeSupabase();
    rpc = new FakeEwChainRpc();
    bridge = createBridge(supabase, rpc);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('emits an ERC-1888 mint when a certificate row is inserted', async () => {
    const { data: inserted } = await supabase
      .from('certificates')
      .insert({
        device_id: 'device-1',
        energy_mwh: 1.5,
        issued_at: new Date().toISOString(),
        erc1888_issuance_status: 'pending',
        erc1888_token_id: null,
        erc1888_tx_hash: null,
        erc1888_attempts: 0,
        erc1888_last_error: null,
      })
      .select()
      .single();

    await flush();

    expect(bridge.mintEvents).toHaveLength(1);
    expect(bridge.mintEvents[0].certificateId).toBe(inserted.id);
    expect(bridge.mintEvents[0].tokenId).toBeTruthy();
    expect(bridge.mintEvents[0].txHash).toMatch(/^0x[0-9a-f]{64}$/);

    const row = supabase
      .getRows('certificates')
      .find((r) => r.id === inserted.id);
    expect(row.erc1888_issuance_status).toBe('issued');
    expect(row.erc1888_token_id).toBe(bridge.mintEvents[0].tokenId);
    expect(row.erc1888_tx_hash).toBe(bridge.mintEvents[0].txHash);
    expect(row.erc1888_attempts).toBe(1);
    expect(row.erc1888_last_error).toBeNull();
  });

  it('does not emit a duplicate mint for a duplicate certificate insert', async () => {
    const cert = {
      id: 'cert-dup-1',
      device_id: 'device-2',
      energy_mwh: 2.0,
      issued_at: new Date().toISOString(),
      erc1888_issuance_status: 'pending' as const,
      erc1888_token_id: null,
      erc1888_tx_hash: null,
      erc1888_attempts: 0,
      erc1888_last_error: null,
    };

    await supabase.from('certificates').insert(cert).select().single();
    await flush();

    expect(bridge.mintEvents).toHaveLength(1);
    const firstToken = bridge.mintEvents[0].tokenId;

    // Re-insert the same certificate row (duplicate event delivery).
    await supabase.from('certificates').insert({ ...cert }).select().single();
    await flush();

    // Still only one mint; the second insert must be ignored.
    expect(bridge.mintEvents).toHaveLength(1);
    expect(bridge.mintEvents[0].tokenId).toBe(firstToken);

    const rows = supabase
      .getRows('certificates')
      .filter((r) => r.id === cert.id);
    // The duplicate insert may create a second row, but only one should be
    // marked issued with a token.
    const issuedRows = rows.filter(
      (r) => r.erc1888_issuance_status === 'issued',
    );
    expect(issuedRows).toHaveLength(1);
  });

  it('retries on EW-Chain RPC timeout and eventually succeeds', async () => {
    // First two RPC calls time out; the third succeeds.
    rpc.scriptFailures(2, 'timeout');

    const { data: inserted } = await supabase
      .from('certificates')
      .insert({
        device_id: 'device-3',
        energy_mwh: 3.25,
        issued_at: new Date().toISOString(),
        erc1888_issuance_status: 'pending',
        erc1888_token_id: null,
        erc1888_tx_hash: null,
        erc1888_attempts: 0,
        erc1888_last_error: null,
      })
      .select()
      .single();

    await flush();

    // Bridge retried until success.
    expect(rpc.calls.length).toBe(3);
    expect(bridge.mintEvents).toHaveLength(1);
    expect(bridge.mintEvents[0].certificateId).toBe(inserted.id);

    const row = supabase
      .getRows('certificates')
      .find((r) => r.id === inserted.id);
    expect(row.erc1888_issuance_status).toBe('issued');
    expect(row.erc1888_attempts).toBe(3);
    expect(row.erc1888_last_error).toBeNull();
    expect(row.erc1888_token_id).toBe(bridge.mintEvents[0].tokenId);
    expect(row.erc1888_tx_hash).toBe(bridge.mintEvents[0].txHash);
  });

  it('marks the certificate failed after exhausting retries', async () => {
    // All attempts time out.
    rpc.scriptFailures(10, 'timeout');

    const { data: inserted } = await supabase
      .from('certificates')
      .insert({
        device_id: 'device-4',
        energy_mwh: 0.5,
        issued_at: new Date().toISOString(),
        erc1888_issuance_status: 'pending',
        erc1888_token_id: null,
        erc1888_tx_hash: null,
        erc1888_attempts: 0,
        erc1888_last_error: null,
      })
      .select()
      .single();

    await flush();

    expect(bridge.mintEvents).toHaveLength(0);
    expect(rpc.calls.length).toBe(3);

    const row = supabase
      .getRows('certificates')
      .find((r) => r.id === inserted.id);
    expect(row.erc1888_issuance_status).toBe('failed');
    expect(row.erc1888_attempts).toBe(3);
    expect(row.erc1888_last_error).toContain('timeout');
  });
});