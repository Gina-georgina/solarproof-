-- Rollback: reading metadata (#803)
alter table readings drop constraint if exists readings_metadata_is_object;
alter table readings drop column if exists metadata;
