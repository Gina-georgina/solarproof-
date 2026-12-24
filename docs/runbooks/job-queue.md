# Job Queue Architecture & Failure Recovery Runbook

This runbook documents the async job queue used for anchoring and minting operations, how to inspect stuck jobs, and how to recover from common failure modes.

## Overview

The job queue is a critical path for on-chain operations. Jobs are enqueued by API handlers and processed asynchronously by a BullMQ worker. The primary job type is `anchor_and_mint`, which anchors a record on Stellar and mints the corresponding token.

### Components

| Component | Location | Responsibility |
| --- | --- | --- |
| Enqueue helper | `src/lib/queue/enqueue.ts` | Validates payload, writes a `jobs` row, and pushes the job onto the BullMQ queue. |
| BullMQ worker | `src/workers/anchor-and-mint.worker.ts` | Consumes `anchor_and_mint` jobs, calls the Stellar service, and updates job state. |
| Queue backend | Redis (BullMQ) | Holds pending/active jobs and retry metadata. |
| Job ledger | Supabase `jobs` table | Durable record of every job and its lifecycle state. |
| Requeue utility | `scripts/requeue-job.mjs` | Operator tool to re-enqueue a failed or dead-letter job. |

### Flow

1. An API request calls `enqueue({ type: 'anchor_and_mint', payload })`.
2. `enqueue` inserts a row into the Supabase `jobs` table with `status = 'queued'` and returns the job ID.
3. The row ID is added to the BullMQ `anchor_and_mint` queue.
4. The worker picks up the job, transitions the row to `status = 'running'`, and performs the anchor + mint calls against Stellar.
5. On success the row is updated to `status = 'completed'` with the resulting transaction hash.
6. On failure the worker records the error and either schedules a retry (BullMQ backoff) or, once retries are exhausted, marks the row `status = 'dead-letter'`.

## Job Lifecycle States

| State | Meaning | Set by |
| --- | --- | --- |
| `queued` | Job accepted and waiting for a worker. | `enqueue` |
| `running` | Worker has picked up the job and is processing it. | Worker (on start) |
| `completed` | Anchor and mint succeeded; result stored. | Worker (on success) |
| `failed` | A processing attempt failed but retries remain. | Worker (on error) |
| `dead-letter` | All retries exhausted; requires manual intervention. | Worker (after max attempts) |

State transitions are one-directional except for manual requeue, which moves a `failed` or `dead-letter` job back to `queued`.

## Inspecting Stuck Jobs

### Via the Supabase Dashboard

1. Open the project in the Supabase dashboard and go to **Table Editor → `jobs`**.
2. Filter by `status` to find jobs in `running`, `failed`, or `dead-letter`.
3. Sort by `updated_at` ascending to surface the oldest stuck jobs.
4. Inspect the `error`, `attempts`, and `payload` columns for context.

### Via SQL

Jobs stuck in `running` for more than 10 minutes (likely orphaned by a crashed worker):

```sql
select id, type, status, attempts, updated_at, error
from jobs
where status = 'running'
  and updated_at < now() - interval '10 minutes'
order by updated_at asc;
```

Failed jobs awaiting retry:

```sql
select id, type, status, attempts, updated_at, error
from jobs
where status = 'failed'
order by updated_at asc;
```

Dead-letter jobs needing manual recovery:

```sql
select id, type, status, attempts, updated_at, error
from jobs
where status = 'dead-letter'
order by updated_at asc;
```

## Manually Re-enqueueing a Failed Job

Use `scripts/requeue-job.mjs` to move a `failed` or `dead-letter` job back to `queued` and push it onto the BullMQ queue.

```bash
# Requeue a single job by ID
node scripts/requeue-job.mjs --job-id <job-id>

# Requeue all dead-letter jobs of a given type
node scripts/requeue-job.mjs --status dead-letter --type anchor_and_mint

# Dry run (prints what would be requeued without changing state)
node scripts/requeue-job.mjs --status dead-letter --dry-run
```

The script:

1. Loads the job row from Supabase and verifies its current status is `failed` or `dead-letter`.
2. Resets `status` to `queued`, clears `error`, and resets `attempts` to `0`.
3. Pushes the job ID back onto the BullMQ `anchor_and_mint` queue.
4. Prints the job ID and new state.

> **Note:** Before requeueing, confirm the underlying cause has been resolved (see the failure-mode table below). Requeueing into a still-broken dependency will simply re-fail the job.

## Common Failure Modes & Recovery

| Failure mode | Symptom in `jobs.error` | Likely cause | Recovery steps |
| --- | --- | --- | --- |
| **Stellar RPC timeout** | `timeout`, `ETIMEDOUT`, `request to horizon timed out` | Stellar RPC/Horizon is slow or unreachable. | 1. Check Stellar status page and RPC endpoint health. 2. Confirm network egress from the worker. 3. Once RPC is healthy, requeue with `scripts/requeue-job.mjs --status dead-letter --type anchor_and_mint`. |
| **Circuit breaker open** | `circuit open`, `CircuitBreakerOpenError` | Repeated downstream failures tripped the circuit breaker protecting the Stellar service. | 1. Identify and fix the downstream failure (usually RPC). 2. Wait for the breaker's cool-down window to elapse, or restart the worker to reset breaker state. 3. Requeue affected jobs. |
| **DB constraint violation** | `duplicate key`, `violates unique constraint`, `23505` | A job was enqueued twice for the same record, or a unique index on the anchor/mint result was hit. | 1. Inspect the conflicting row in the relevant table. 2. If the work already succeeded, mark the job `completed` manually rather than requeueing. 3. If it is a genuine duplicate, delete or archive the duplicate job row. 4. Only requeue if the constraint was transient. |

### General recovery checklist

1. Identify the stuck/failed jobs using the queries above.
2. Determine the failure mode from the `error` column.
3. Resolve the root cause.
4. Requeue with `scripts/requeue-job.mjs`.
5. Monitor the job until it reaches `completed` or fails again.

## Escalation

If a job repeatedly fails after the root cause appears resolved, capture the job ID, the full `error` text, and the worker logs, then escalate to the on-call engineer.