-- Migration 009: performance indexes for filtered queries

create index if not exists readings_meter_id_timestamp_idx
  on readings(meter_id, timestamp);

create index if not exists certificates_status_created_at_idx
  on certificates(status, created_at);

create index if not exists audit_anchors_tx_hash_idx
  on audit_anchors(tx_hash);

-- Issue #821: enable pg_stat_statements for query performance monitoring.
-- Requires `pg_stat_statements` to be listed in shared_preload_libraries
-- (configured in Supabase project settings / SQL settings).
create extension if not exists pg_stat_statements;

-- Helper view exposing per-query latency statistics (p95 in milliseconds).
-- Only statements executed at least 5 times are included to avoid noise
-- from one-off migrations and ad-hoc queries.
create or replace view public.query_latency_stats as
select
  queryid,
  calls,
  round(total_exec_time::numeric, 2) as total_exec_time_ms,
  round(mean_exec_time::numeric, 2) as mean_exec_time_ms,
  round(stddev_exec_time::numeric, 2) as stddev_exec_time_ms,
  round(
    percentile_cont(0.95) within group (order by mean_exec_time)::numeric,
    2
  ) as p95_exec_time_ms,
  rows,
  round(100.0 * shared_blks_hit / nullif(shared_blks_hit + shared_blks_read, 0), 2) as cache_hit_pct,
  left(query, 500) as query
from pg_stat_statements
where calls >= 5
  and query not ilike '%pg_stat_statements%'
group by queryid, calls, total_exec_time, mean_exec_time, stddev_exec_time, rows,
         shared_blks_hit, shared_blks_read, query;

comment on view public.query_latency_stats is
  'Per-query latency statistics from pg_stat_statements (p95 in ms). Used by the scheduled slow-query alert job.';

-- Supporting index to speed up lookups of recent slow queries by queryid.
create index if not exists pg_stat_statements_queryid_idx
  on pg_stat_statements(queryid);
