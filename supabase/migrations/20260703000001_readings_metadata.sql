-- Migration: reading metadata (#803)
-- Optional device metadata (firmware_version, hardware_model, manufacturer,
-- location_lat, location_lon) submitted with a reading. Validated by the API
-- (apps/web/src/lib/reading-metadata.ts); the constraint below is a last line
-- of defence so only JSON objects can be stored.

alter table readings
  add column if not exists metadata jsonb;

alter table readings
  drop constraint if exists readings_metadata_is_object;
alter table readings
  add constraint readings_metadata_is_object
  check (metadata is null or jsonb_typeof(metadata) = 'object');

comment on column readings.metadata is
  'Optional device metadata sent with the reading (firmware_version, hardware_model, manufacturer, location_lat, location_lon). Not part of the signed reading hash.';
