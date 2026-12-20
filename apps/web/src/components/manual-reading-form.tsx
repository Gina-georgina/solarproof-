'use client';

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { kwhToStroops } from '@solarproof/stellar';
import { computeReadingHash } from '@/lib/crypto';
import { useWallet } from '@/hooks/useWallet';

interface Meter {
  id: string;
  name?: string;
  serial?: string;
  serial_number?: string;
  meter_number?: string;
}

interface JobResult {
  job_id?: string;
  id?: string;
  status?: string;
  result?: unknown;
  error?: string;
  message?: string;
  [key: string]: unknown;
}

type PollState =
  | { kind: 'idle' }
  | { kind: 'polling'; jobId: string }
  | { kind: 'completed'; jobId: string; job: JobResult }
  | { kind: 'failed'; jobId: string; job?: JobResult; error: string };

const HEX_128 = /^[0-9a-fA-F]{128}$/;
const POLL_INTERVAL_MS = 2000;
const POLL_MAX_ATTEMPTS = 60;

function toUnixSeconds(input: string): number | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Pure integer => treat as Unix seconds (allow ms if very large? keep seconds per spec)
  if (/^\d+$/.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return null;
    return Math.floor(n);
  }

  // ISO / date string
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return null;
  return Math.floor(parsed / 1000);
}

function nowUnixSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

function meterLabel(m: Meter): string {
  const serial = m.serial ?? m.serial_number ?? m.meter_number ?? '';
  const name = m.name ?? m.id;
  return serial ? `${name} (${serial})` : name;
}

function normalizeHex(sig: string): string {
  const s = sig.trim();
  return s.startsWith('0x') || s.startsWith('0X') ? s.slice(2) : s;
}

export default function ManualReadingForm() {
  const { address, signMessage, isConnected } = useWallet() as {
    address?: string | null;
    signMessage?: (message: string) => Promise<string | { signature?: string }>;
    isConnected?: boolean;
  };

  const [meters, setMeters] = useState<Meter[]>([]);
  const [metersLoading, setMetersLoading] = useState(true);
  const [metersError, setMetersError] = useState<string | null>(null);

  const [meterId, setMeterId] = useState('');
  const [kwh, setKwh] = useState('');
  const [timestamp, setTimestamp] = useState<string>(() => String(nowUnixSeconds()));
  const [signature, setSignature] = useState('');

  const [signing, setSigning] = useState(false);
  const [signError, setSignError] = useState<string | null>(null);

  const [submitting, setSubmitting] = useState(false);
  const [submitError, setSubmitError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});

  const [poll, setPoll] = useState<PollState>({ kind: 'idle' });

  const pollTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const pollAttemptsRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (pollTimerRef.current) {
        clearTimeout(pollTimerRef.current);
        pollTimerRef.current = null;
      }
    };
  }, []);

  // Load meters
  useEffect(() => {
    let cancelled = false;
    async function load() {
      setMetersLoading(true);
      setMetersError(null);
      try {
        const res = await fetch('/api/meters', { headers: { Accept: 'application/json' } });
        if (!res.ok) {
          throw new Error(`Failed to load meters (${res.status})`);
        }
        const data = await res.json();
        const list: Meter[] = Array.isArray(data)
          ? data
          : Array.isArray(data?.meters)
            ? data.meters
            : Array.isArray(data?.data)
              ? data.data
              : [];
        if (!cancelled) {
          setMeters(list);
          if (list.length > 0) {
            setMeterId((prev) => prev || String(list[0].id));
          }
        }
      } catch (err) {
        if (!cancelled) {
          setMetersError(err instanceof Error ? err.message : 'Failed to load meters');
        }
      } finally {
        if (!cancelled) setMetersLoading(false);
      }
    }
    load();
    return () => {
      cancelled = true;
    };
  }, []);

  const parsedTimestamp = useMemo(() => toUnixSeconds(timestamp), [timestamp]);

  const validate = useCallback((): Record<string, string> => {
    const errors: Record<string, string> = {};

    if (!meterId) {
      errors.meter_id = 'Please select a meter.';
    }

    const kwhNum = Number(kwh);
    if (!kwh.trim()) {
      errors.kwh = 'kWh value is required.';
    } else if (!Number.isFinite(kwhNum) || kwhNum <= 0) {
      errors.kwh = 'kWh value must be a positive number.';
    }

    if (!timestamp.trim()) {
      errors.timestamp = 'Timestamp is required.';
    } else if (parsedTimestamp === null) {
      errors.timestamp = 'Enter Unix seconds or a valid ISO date.';
    }

    const hex = normalizeHex(signature);
    if (!hex) {
      errors.signature_hex = 'Signature is required.';
    } else if (!HEX_128.test(hex)) {
      errors.signature_hex = 'Signature must be a 128-character hex string.';
    }

    return errors;
  }, [meterId, kwh, timestamp, signature, parsedTimestamp]);

  const handleSignWithFreighter = useCallback(async () => {
    setSignError(null);

    const kwhNum = Number(kwh);
    if (!meterId) {
      setSignError('Select a meter before signing.');
      return;
    }
    if (!kwh.trim() || !Number.isFinite(kwhNum) || kwhNum <= 0) {
      setSignError('Enter a valid kWh value before signing.');
      return;
    }
    if (parsedTimestamp === null) {
      setSignError('Enter a valid timestamp before signing.');
      return;
    }
    if (!signMessage) {
      setSignError('Wallet signing is not available. Connect Freighter first.');
      return;
    }

    setSigning(true);
    try {
      const stroops = kwhToStroops(kwhNum);
      const hash = computeReadingHash({
        meterId,
        kwh: stroops,
        timestamp: parsedTimestamp,
      } as Parameters<typeof computeReadingHash>[0]);

      const hashHex =
        typeof hash === 'string'
          ? hash
          : hash instanceof Uint8Array
            ? Array.from(hash)
                .map((b) => b.toString(16).padStart(2, '0'))
                .join('')
            : String(hash);

      const signed = await signMessage(hashHex);
      const sig =
        typeof signed === 'string'
          ? signed
          : signed && typeof signed === 'object' && 'signature' in signed
            ? String((signed as { signature?: string }).signature ?? '')
            : '';

      const normalized = normalizeHex(sig);
      if (!normalized) {
        throw new Error('Wallet did not return a signature.');
      }
      setSignature(normalized);
    } catch (err) {
      setSignError(err instanceof Error ? err.message : 'Failed to sign with Freighter.');
    } finally {
      if (mountedRef.current) setSigning(false);
    }
  }, [meterId, kwh, parsedTimestamp, signMessage]);

  const pollJob = useCallback((jobId: string) => {
    if (pollTimerRef.current) {
      clearTimeout(pollTimerRef.current);
      pollTimerRef.current = null;
    }
    pollAttemptsRef.current = 0;

    const tick = async () => {
      pollAttemptsRef.current += 1;
      try {
        const res = await fetch(`/api/jobs/${encodeURIComponent(jobId)}`, {
          headers: { Accept: 'application/json' },
        });

        if (!res.ok) {
          const text = await res.text().catch(() => '');
          throw new Error(text || `Job poll failed (${res.status})`);
        }

        const job: JobResult = await res.json();
        const status = String(job.status ?? '').toLowerCase();

        if (!mountedRef.current) return;

        if (status === 'completed' || status === 'succeeded' || status === 'success') {
          setPoll({ kind: 'completed', jobId, job });
          return;
        }
        if (status === 'failed' || status === 'error') {
          setPoll({
            kind: 'failed',
            jobId,
            job,
            error: job.error || job.message || 'Job failed.',
          });
          return;
        }

        if (pollAttemptsRef.current >= POLL_MAX_ATTEMPTS) {
          setPoll({
            kind: 'failed',
            jobId,
            job,
            error: 'Timed out waiting for job completion.',
          });
          return;
        }

        setPoll({ kind: 'polling', jobId });
        pollTimerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
      } catch (err) {
        if (!mountedRef.current) return;
        if (pollAttemptsRef.current >= POLL_MAX_ATTEMPTS) {
          setPoll({
            kind: 'failed',
            jobId,
            error: err instanceof Error ? err.message : 'Failed to poll job.',
          });
          return;
        }
        setPoll({ kind: 'polling', jobId });
        pollTimerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
      }
    };

    setPoll({ kind: 'polling', jobId });
    pollTimerRef.current = setTimeout(tick, POLL_INTERVAL_MS);
  }, []);

  const handleSubmit = useCallback(
    async (e: React.FormEvent<HTMLFormElement>) => {
      e.preventDefault();
      setSubmitError(null);

      const errors = validate();
      setFieldErrors(errors);
      if (Object.keys(errors).length > 0) return;

      const kwhNum = Number(kwh);
      const ts = parsedTimestamp as number;
      const hex = normalizeHex(signature);

      setSubmitting(true);
      try {
        const res = await fetch('/api/readings', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            meter_id: meterId,
            kwh: kwhNum,
            timestamp: ts,
            signature_hex: hex,
          }),
        });

        const text = await res.text();
        let data: Record<string, unknown> = {};
        if (text) {
          try {
            data = JSON.parse(text);
          } catch {
            data = {};
          }
        }

        if (res.status !== 201 && res.status !== 202 && !res.ok) {
          const msg =
            (typeof data.error === 'string' && data.error) ||
            (typeof data.message === 'string' && data.message) ||
            text ||
            `Submission failed (${res.status})`;
          throw new Error(msg);
        }

        const jobId =
          (typeof data.job_id === 'string' && data.job_id) ||
          (typeof data.jobId === 'string' && data.jobId) ||
          (typeof data.reading_id === 'string' && data.reading_id) ||
          (typeof data.id === 'string' && data.id) ||
          '';

        if (!jobId) {
          setPoll({
            kind: 'completed',
            jobId: '',
            job: { status: 'completed', result: data },
          });
          return;
        }

        pollJob(jobId);
      } catch (err) {
        setSubmitError(err instanceof Error ? err.message : 'Failed to submit reading.');
      } finally {
        if (mountedRef.current) setSubmitting(false);
      }
    },
    [validate, kwh, parsedTimestamp, signature, meterId, pollJob],
  );

  const isBusy = submitting || poll.kind === 'polling';

  return (
    <form onSubmit={handleSubmit} className="space-y-4" noValidate>
      <div>
        <label htmlFor="meter_id" className="block text-sm font-medium">
          Meter
        </label>
        <select
          id="meter_id"
          name="meter_id"
          value={meterId}
          onChange={(e) => setMeterId(e.target.value)}
          disabled={metersLoading || isBusy}
          className="mt-1 block w-full rounded border px-3 py-2"
        >
          {metersLoading && <option value="">Loading meters…</option>}
          {!metersLoading && meters.length === 0 && <option value="">No meters available</option>}
          {meters.map((m) => (
            <option key={m.id} value={m.id}>
              {meterLabel(m)}
            </option>
          ))}
        </select>
        {metersError && <p className="mt-1 text-sm text-red-600">{metersError}</p>}
        {fieldErrors.meter_id && <p className="mt-1 text-sm text-red-600">{fieldErrors.meter_id}</p>}
      </div>

      <div>
        <label htmlFor="kwh" className="block text-sm font-medium">
          kWh value
        </label>
        <input
          id="kwh"
          name="kwh"
          type="number"
          step="any"
          min="0"
          value={kwh}
          onChange={(e) => setKwh(e.target.value)}
          disabled={isBusy}
          className="mt-1 block w-full rounded border px-3 py-2"
          placeholder="e.g. 12.5"
        />
        {fieldErrors.kwh && <p className="mt-1 text-sm text-red-600">{fieldErrors.kwh}</p>}
      </div>

      <div>
        <label htmlFor="timestamp" className="block text-sm font-medium">
          Timestamp (Unix seconds or ISO)
        </label>
        <input
          id="timestamp"
          name="timestamp"
          type="text"
          value={timestamp}
          onChange={(e) => setTimestamp(e.target.value)}
          disabled={isBusy}
          className="mt-1 block w-full rounded border px-3 py-2"
          placeholder="Unix seconds or ISO date"
        />
        <p className="mt-1 text-xs text-gray-500">
          {parsedTimestamp !== null
            ? `Resolved: ${parsedTimestamp} (${new Date(parsedTimestamp * 1000).toISOString()})`
            : 'Enter Unix seconds or an ISO date string.'}
        </p>
        {fieldErrors.timestamp && (
          <p className="mt-1 text-sm text-red-600">{fieldErrors.timestamp}</p>
        )}
      </div>

      <div>
        <label htmlFor="signature" className="block text-sm font-medium">
          Signature (128-char hex)
        </label>
        <input
          id="signature"
          name="signature"
          type="text"
          value={signature}
          onChange={(e) => setSignature(e.target.value)}
          disabled={isBusy || signing}
          className="mt-1 block w-full rounded border px-3 py-2 font-mono text-xs"
          placeholder="0x… or 128-char hex"
        />
        <div className="mt-2">
          <button
            type="button"
            onClick={handleSignWithFreighter}
            disabled={isBusy || signing || !isConnected}
            className="rounded border px-3 py-1 text-sm disabled:opacity-50"
          >
            {signing ? 'Signing…' : 'Sign with Freighter'}
          </button>
          {!isConnected && (
            <span className="ml-2 text-xs text-gray-500">Connect Freighter to sign.</span>
          )}
          {address && <span className="ml-2 text-xs text-gray-500">Wallet: {address}</span>}
        </div>
        {signError && <p className="mt-1 text-sm text-red-600">{signError}</p>}
        {fieldErrors.signature_hex && (
          <p className="mt-1 text-sm text-red-600">{fieldErrors.signature_hex}</p>
        )}
      </div>

      <div>
        <button
          type="submit"
          disabled={isBusy || metersLoading}
          className="rounded bg-blue-600 px-4 py-2 text-white disabled:opacity-50"
        >
          {submitting ? 'Submitting…' : 'Submit reading'}
        </button>
      </div>

      {submitError && (
        <div role="alert" className="rounded border border-red-300 bg-red-50 p-3 text-sm text-red-700">
          {submitError}
        </div>
      )}

      {poll.kind !== 'idle' && (
        <div className="rounded border p-3 text-sm">
          <div>
            <strong>Job ID:</strong>{' '}
            <span className="font-mono">{poll.jobId || '(none)'}</span>
          </div>
          {poll.kind === 'polling' && (
            <div className="mt-1 text-gray-600">Polling job status…</div>
          )}
          {poll.kind === 'completed' && (
            <div className="mt-1 text-green-700">
              Completed
              {poll.job?.result !== undefined && (
                <pre className="mt-1 overflow-auto rounded bg-gray-50 p-2 text-xs">
                  {JSON.stringify(poll.job.result, null, 2)}
                </pre>
              )}
            </div>
          )}
          {poll.kind === 'failed' && (
            <div className="mt-1 text-red-700">
              Failed: {poll.error}
              {poll.job && (
                <pre className="mt-1 overflow-auto rounded bg-gray-50 p-2 text-xs">
                  {JSON.stringify(poll.job, null, 2)}
                </pre>
              )}
            </div>
          )}
        </div>
      )}
    </form>
  );
}