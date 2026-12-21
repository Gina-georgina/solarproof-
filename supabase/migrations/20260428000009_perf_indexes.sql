-- Migration 009: performance indexes for filtered queries

create index if not exists readings_meter_id_timestamp_idx
  on readings(meter_id, timestamp);

create index if not exists certificates_status_created_at_idx
  on certificates(status, created_at);

create index if not exists audit_anchors_tx_hash_idx
  on audit_anchors(tx_hash);

-- Cursor pagination support for GET /api/certificates (issue #845)
-- The endpoint paginates by (issued_at, id) with an optional status filter.
-- Composite indexes allow the planner to satisfy the ORDER BY + cursor
-- predicate with an index-only scan instead of sorting the full table.

create index if not exists certificates_issued_at_id_idx
  on certificates(issued_at desc, id desc);

create index if not exists certificates_status_issued_at_id_idx
  on certificates(status, issued_at desc, id desc);