#!/usr/bin/env node
/**
 * requeue-job.mjs
 *
 * Operator utility to manually re-enqueue a failed (or stuck) async job so the
 * `anchor_and_mint` worker picks it up again.
 *
 * Usage:
 *   node scripts/requeue-job.mjs <job-id> [--force] [--dry-run]
 *
 * Options:
 *   --force     Allow re-queueing a job that is not in a failed/stuck state.
 *   --dry-run   Print what would happen without writing to the database.
 *
 * Environment (loaded from .env / .env.local if present):
 *   NEXT_PUBLIC_SUPABASE_URL   Supabase project URL
 *   SUPABASE_SERVICE_ROLE_KEY  Service role key (bypasses RLS)
 *
 * What it does:
 *   1. Loads the job row from the `jobs` table by id.
 *   2. Refuses to touch jobs that are not `failed` (or stuck `processing`)
 *      unless `--force` is passed.
 *   3. Resets `status` to `queued`, `attempts` to 0, and clears `error` and
 *      `result` so the worker treats it as a fresh job.
 *   4. Re-enqueues the job through the queue helper
 *      (`apps/web/src/lib/queue.ts` -> `enqueue`) so the worker is notified.
 *
 * Exit codes:
 *   0  success (or dry-run completed)
 *   1  usage error / job not found / unsafe state without --force
 *   2  unexpected failure
 */

import { readFileSync, existsSync } from 'node:fs';
import { resolve, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

// ---------------------------------------------------------------------------
// Minimal .env loader (no external dependency required)
// ---------------------------------------------------------------------------
function loadEnvFile(filePath) {
  if (!existsSync(filePath)) return;
  const content = readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (!(key in process.env)) {
      process.env[key] = value;
    }
  }
}

loadEnvFile(resolve(repoRoot, '.env.local'));
loadEnvFile(resolve(repoRoot, '.env'));
loadEnvFile(resolve(repoRoot, 'apps/web/.env.local'));
loadEnvFile(resolve(repoRoot, 'apps/web/.env'));

// ---------------------------------------------------------------------------
// CLI argument parsing
// ---------------------------------------------------------------------------
function parseArgs(argv) {
  const args = { jobId: null, force: false, dryRun: false };
  for (const arg of argv) {
    if (arg === '--force') args.force = true;
    else if (arg === '--dry-run') args.dryRun = true;
    else if (arg === '--help' || arg === '-h') args.help = true;
    else if (arg.startsWith('-')) {
      throw new Error(`Unknown option: ${arg}`);
    } else if (!args.jobId) {
      args.jobId = arg;
    } else {
      throw new Error(`Unexpected argument: ${arg}`);
    }
  }
  return args;
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/requeue-job.mjs <job-id> [--force] [--dry-run]',
      '',
      '  <job-id>    UUID of the job to re-enqueue',
      '  --force     Re-enqueue even if the job is not in a failed state',
      '  --dry-run   Show what would happen without modifying the database',
      '',
      'Environment: NEXT_PUBLIC_SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY',
    ].join('\n'),
  );
}

// ---------------------------------------------------------------------------
// Supabase REST helpers (no SDK dependency required)
// ---------------------------------------------------------------------------
function getSupabaseConfig() {
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL || process.env.SUPABASE_URL || '';
  const key =
    process.env.SUPABASE_SERVICE_ROLE_KEY ||
    process.env.SUPABASE_SERVICE_KEY ||
    '';
  if (!url || !key) {
    throw new Error(
      'Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in environment.',
    );
  }
  return { url: url.replace(/\/$/, ''), key };
}

async function supabaseRequest(path, { method = 'GET', body, headers = {} } = {}) {
  const { url, key } = getSupabaseConfig();
  const res = await fetch(`${url}/rest/v1/${path}`, {
    method,
    headers: {
      apikey: key,
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let data = null;
  if (text) {
    try {
      data = JSON.parse(text);
    } catch {
      data = text;
    }
  }
  if (!res.ok) {
    const message =
      (data && (data.message || data.error || data.hint)) || text || res.statusText;
    throw new Error(`Supabase ${method} ${path} failed (${res.status}): ${message}`);
  }
  return data;
}

async function fetchJob(jobId) {
  const data = await supabaseRequest(
    `jobs?id=eq.${encodeURIComponent(jobId)}&select=*&limit=1`,
  );
  if (!Array.isArray(data) || data.length === 0) return null;
  return data[0];
}

async function resetJob(jobId) {
  const data = await supabaseRequest(
    `jobs?id=eq.${encodeURIComponent(jobId)}`,
    {
      method: 'PATCH',
      body: {
        status: 'queued',
        attempts: 0,
        error: null,
        result: null,
      },
      headers: { Prefer: 'return=representation' },
    },
  );
  return Array.isArray(data) ? data[0] : data;
}

// ---------------------------------------------------------------------------
// Queue helper integration
// ---------------------------------------------------------------------------
/**
 * Re-enqueue via the queue helper (`apps/web/src/lib/queue.ts` -> `enqueue`).
 *
 * The helper is TypeScript and lives in the web app, so we attempt to load it
 * dynamically when a TS-aware loader is available. If it cannot be loaded
 * (e.g. running from a bare Node environment), we fall back to inserting a
 * fresh `queued` row / notifying the worker through the same table the helper
 * uses, which is sufficient for the worker to pick the job up on its next poll.
 */
async function reenqueueViaHelper(job) {
  const helperPath = resolve(repoRoot, 'apps/web/src/lib/queue.ts');
  if (!existsSync(helperPath)) {
    console.warn(
      `[requeue-job] Queue helper not found at ${helperPath}; relying on DB state only.`,
    );
    return { via: 'db-only' };
  }

  try {
    // Try to import the TS helper. This works when running under tsx/ts-node
    // or a Node version with type stripping enabled.
    const mod = await import(helperPath);
    const enqueue = mod.enqueue || (mod.default && mod.default.enqueue);
    if (typeof enqueue !== 'function') {
      throw new Error('enqueue export not found in queue helper');
    }
    await enqueue({
      id: job.id,
      type: job.type,
      payload: job.payload,
    });
    return { via: 'helper' };
  } catch (err) {
    console.warn(
      `[requeue-job] Could not invoke queue helper directly (${err.message}). ` +
        'The job row is reset to queued; the worker will pick it up on its next poll.',
    );
    return { via: 'db-only' };
  }
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------
async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Error: ${err.message}`);
    printUsage();
    process.exit(1);
  }

  if (args.help || !args.jobId) {
    printUsage();
    process.exit(args.help ? 0 : 1);
  }

  const jobId = args.jobId;
  console.log(`[requeue-job] Looking up job ${jobId} ...`);

  const job = await fetchJob(jobId);
  if (!job) {
    console.error(`[requeue-job] Job ${jobId} not found in the jobs table.`);
    process.exit(1);
  }

  console.log(
    `[requeue-job] Found job: id=${job.id} type=${job.type ?? 'n/a'} ` +
      `status=${job.status} attempts=${job.attempts ?? 0}`,
  );

  const requeueableStatuses = new Set(['failed', 'error', 'stuck', 'processing']);
  if (!requeueableStatuses.has(job.status) && !args.force) {
    console.error(
      `[requeue-job] Refusing to re-enqueue job with status "${job.status}". ` +
        'Only failed/stuck jobs are re-queued by default. Pass --force to override.',
    );
    process.exit(1);
  }

  if (args.dryRun) {
    console.log(
      `[requeue-job] DRY RUN: would set status=queued, attempts=0, clear error/result for job ${jobId}.`,
    );
    process.exit(0);
  }

  console.log('[requeue-job] Resetting job state to queued ...');
  const updated = await resetJob(jobId);
  console.log(
    `[requeue-job] Job reset: status=${updated?.status} attempts=${updated?.attempts ?? 0}`,
  );

  console.log('[requeue-job] Re-enqueueing via queue helper ...');
  const result = await reenqueueViaHelper(updated || job);
  console.log(`[requeue-job] Re-enqueue complete (${result.via}).`);
  console.log(
    `[requeue-job] Job ${jobId} is queued again. Monitor the worker logs for progress.`,
  );
}

main().catch((err) => {
  console.error(`[requeue-job] Unexpected failure: ${err.stack || err.message}`);
  process.exit(2);
});