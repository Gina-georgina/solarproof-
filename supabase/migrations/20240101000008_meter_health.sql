-- Meter health monitoring (#915)
-- Adds per-meter expected reading interval, per-cooperative alert thresholds,
-- and an index to support efficient last-reading lookups.

-- 1. Per-meter expected reading interval (minutes). Default: 60 (1 hour).
alter table public.meters
  add column if not exists expected_reading_interval_minutes integer not null default 60;

comment on column public.meters.expected_reading_interval_minutes is
  'Expected interval (in minutes) between readings for this meter. Used by the meter health cron job to detect silent meters. Defaults to 60 (1 hour).';

-- 2. Per-cooperative alert thresholds.
--    amber: meter is considered "warning" once elapsed time exceeds
--           expected_interval * health_amber_multiplier.
--    red:   meter is considered "silent" once elapsed time exceeds
--           expected_interval * health_red_multiplier.
alter table public.cooperatives
  add column if not exists health_amber_multiplier numeric not null default 1.5,
  add column if not exists health_red_multiplier numeric not null default 2.0;

comment on column public.cooperatives.health_amber_multiplier is
  'Multiplier applied to a meter''s expected reading interval to determine the amber (warning) health threshold. Default 1.5.';
comment on column public.cooperatives.health_red_multiplier is
  'Multiplier applied to a meter''s expected reading interval to determine the red (silent) health threshold. Default 2.0.';

-- 3. Index to support efficient last-reading lookups per meter.
create index if not exists readings_meter_id_timestamp_desc_idx
  on public.readings (meter_id, "timestamp" desc);

comment on index public.readings_meter_id_timestamp_desc_idx is
  'Supports meter health checks that look up the most recent reading for each meter.';
</｜｜DSML｜｜ parameter>
</｜｜DSML｜｜ invoke>
</｜｜DSML｜｜ calls>