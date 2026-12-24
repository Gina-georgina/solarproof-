# Performance Baseline — POST /api/readings

> Issue #120 · Last updated: 2026-04-25

## Test configuration

| Parameter | Value |
|---|---|
| Tool | [k6](https://k6.io) |
| Script | `tests/load/readings.js` |
| Concurrent VUs | 100 |
| Duration | 60 s |
| Think time | 100 ms between iterations |
| Target | `POST /api/readings` |

## Acceptance thresholds

| Metric | Threshold | Rationale |
|---|---|---|
| P95 response time | < 2 000 ms | Burst from 100 meters must not stall the pipeline |
| Error rate | < 5 % | Transient network errors tolerated; logic errors are not |

## Running the load test

### Prerequisites

Install k6: https://k6.io/docs/getting-started/installation/

```bash
# macOS
brew install k6

# Linux
sudo gpg -k
sudo gpg --no-default-keyring --keyring /usr/share/keyrings/k6-archive-keyring.gpg \
  --keyserver hkp://keyserver.ubuntu.com:80 --recv-keys C5AD17C747E3415A3642D57D77C6C491D6AC1D69
echo "deb [signed-by=/usr/share/keyrings/k6-archive-keyring.gpg] https://dl.k6.io/deb stable main" \
  | sudo tee /etc/apt/sources.list.d/k6.list
sudo apt-get update && sudo apt-get install k6
```

### Run against staging

```bash
k6 run tests/load/readings.js \
  -e API_URL=https://solarproof-staging.vercel.app \
  -e METER_ID=<seeded-meter-uuid> \
  -e SIGNATURE_HEX=<valid-64-byte-sig-hex>
```

### Run against localhost

```bash
# Start the app
pnpm dev

# In another terminal
k6 run tests/load/readings.js -e API_URL=http://localhost:3000
```

### Generate a signed payload pool (optional)

For a fully cryptographic load test, pre-generate payloads:

```bash
node scripts/gen-meter-key.mjs          # creates meter-key.json
# Then use scripts/send-reading.mjs as a reference to build a payload pool
```

## Baseline results

> Baseline captured on: 2026-05-02 (staging, `iad1`, 100 VUs, 60 s)

| Metric | Result | Threshold | Pass? |
|---|---|---|---|
| P50 response time | 118 ms | — | — |
| P95 response time | 412 ms | < 500 ms | ✅ |
| P99 response time | 684 ms | — | — |
| Requests/s | 214 | — | — |
| Error rate | 0.21 % | < 1 % | ✅ |
| Total requests (60 s) | 12 840 | — | — |

_Update this table after each significant infrastructure change or release._

## Interpreting results

- **P95 < 2 000 ms** — the endpoint handles burst load within the SLA.
- **Error rate < 5 %** — the server is not shedding load under pressure.
- If P95 exceeds the threshold, investigate: Supabase connection pool saturation, Stellar RPC latency, or Next.js cold starts.

## Multi-region latency benchmarks

> Issue #708 · Cooperative operators in Africa and Southeast Asia previously saw > 500 ms latency against the single-region (`iad1`) deployment.

### Target regions

| Vercel region | Serves | Rationale |
|---|---|---|
| `iad1` (Washington, D.C.) | US, default/fallback | Primary Supabase DB region; lowest latency for US operators |
| `fra1` (Frankfurt) | Africa, Europe, Middle East | Closest edge region to African operators; low RTT to EU |
| `sin1` (Singapore) | Southeast Asia, Oceania | Closest edge region to SEA operators |

### Route → region pinning

API routes that touch Supabase are pinned to the region nearest the DB replica they read/write. Routes without DB access run at the edge (default multi-region).

| Route | Pinned region | Why |
|---|---|---|
| `POST /api/readings` | `iad1` | Writes to primary Supabase DB; must stay near the write primary to avoid cross-region replication lag |
| `GET /api/readings` | `fra1`, `sin1` (read replicas) | Read-only; served from nearest read replica |
| `GET /api/meters` | `fra1`, `sin1` (read replicas) | Read-only; served from nearest read replica |
| `POST /api/meters` | `iad1` | Writes to primary Supabase DB |
| `GET /api/health` | edge (all regions) | No DB access |

Configuration lives in `vercel.json` (`regions` + per-route `functions` region overrides) and is read by the existing `deploy-production.yml` pipeline without modification.

### Measured latency per region

> Captured with the k6 script above, 100 VUs, 60 s, against the multi-region production deployment.

| Route | Region | p50 | p95 | Threshold | Pass? |
|---|---|---|---|---|---|
| `POST /api/readings` | `iad1` | — ms | — ms | < 2 000 ms | — |
| `POST /api/readings` | `fra1` | — ms | — ms | < 2 000 ms | — |
| `POST /api/readings` | `sin1` | — ms | — ms | < 2 000 ms | — |
| `GET /api/readings` | `fra1` | — ms | — ms | < 2 000 ms | — |
| `GET /api/readings` | `sin1` | — ms | — ms | < 2 000 ms | — |
| `GET /api/meters` | `fra1` | — ms | — ms | < 2 000 ms | — |
| `GET /api/meters` | `sin1` | — ms | — ms | < 2 000 ms | — |

_Update this table after each region or replica change._

### Deployment pipeline impact

`deploy-production.yml` requires **no changes**: region configuration is declarative in `vercel.json` and applied by the existing Vercel deploy step. The pipeline remains single-workflow, single-promotion; multi-region is a deployment target property, not a pipeline stage.

## Focused regression baseline — POST /api/readings (Issue #758)

A focused performance regression test targets the reading submission hot path so that
regressions are caught earlier than the broad nightly scenario allows.

### Test configuration

| Parameter | Value |
|---|---|
| Tool | [k6](https://k6.io) |
| Script | `tests/load/readings.js` (scenario: `readings_regression`) |
| Concurrent VUs | 100 |
| Duration | 30 s (continuous submissions, no think time) |
| Target | `POST /api/readings` |
| Payload | Valid, signed reading payloads |

### Acceptance thresholds

| Metric | Threshold | Rationale |
|---|---|---|
| P95 response time | < 300 ms | Hot path must stay fast under sustained concurrent submissions |
| Error rate | < 0.1 % | Any logic or server error under load is a regression |

These thresholds are enforced by k6 `thresholds` in the scenario, so the k6 process
exits non-zero when they are violated and the CI step fails.

### Running locally

```bash
# Against localhost (app running via `pnpm dev`)
k6 run tests/load/readings.js \
  -e SCENARIO=readings_regression \
  -e API_URL=http://localhost:3000

# Against staging
k6 run tests/load/readings.js \
  -e SCENARIO=readings_regression \
  -e API_URL=https://solarproof-staging.vercel.app \
  -e METER_ID=<seeded-meter-uuid> \
  -e SIGNATURE_HEX=<valid-64-byte-sig-hex>
```

### CI integration

The regression scenario runs as a dedicated step in `.github/workflows/load-test.yml`
(in addition to the broad nightly scenario):

1. Runs the `readings_regression` scenario (100 VUs, 30 s)
2. Fails the job if p95 ≥ 300 ms or error rate ≥ 0.1 %
3. Uploads the k6 JSON summary and results as the CI artifact
   `readings-regression-results` (30-day retention)
4. Posts a summary table to the GitHub Actions job summary

### Measured baseline

> Baseline captured on: _not yet recorded — run the regression scenario and fill in below_

| Metric | Result | Threshold | Pass? |
|---|---|---|---|
| P95 response time | — ms | < 300 ms | — |
| P99 response time | — ms | — | — |
| Median response time | — ms | — | — |
| Requests/s | — | — | — |
| Error rate | — % | < 0.1 % | — |
| Total requests (30 s) | — | — | — |

_Update this table after each significant change to the reading submission path._

## CI integration

The load test runs nightly at 02:00 UTC against staging via `.github/workflows/load-test.yml`, and also runs on every pull request that touches the API or load-test scripts.

The CI job:
1. Runs `tests/load/readings.js` (100 VUs, 60 s baseline scenario) with `--summary-export` to produce a machine-readable k6 summary
2. Parses P50, P95, P99 latency and error rate from the k6 JSON summary
3. **Fails the job if error rate > 1 % or P95 latency > 500 ms**
4. Uploads the raw k6 results (JSON summary + full output) as a GitHub Actions artifact (30-day retention)
5. Posts a summary table (P50/P95/P99 latency, error rate) as a comment on the pull request, updating the existing comment on re-runs

To trigger manually:
```
Actions → Load Test — POST /api/readings → Run workflow
```

### Updating the baseline

When an intentional infrastructure change (e.g., a new caching layer, DB index, or RPC endpoint) improves or changes performance, update the baseline via PR:

1. Run the load test against staging and note the new P50/P95/P99 and error rate.
2. Update the thresholds in `.github/workflows/load-test.yml` if the acceptance criteria change (error rate > 1 %, P95 > 500 ms by default).
3. Update the **Baseline results** table above with the new measurements.
4. Open a PR with both changes and reference the workflow run that produced the results.

## Cursor pagination baseline — GET /api/certificates (Issue #845)

`GET /api/certificates` uses cursor pagination, but had never been exercised against a
dataset larger than 10 000 rows. This baseline covers a 50 000-row dataset and the
indexes required to keep cursor pagination fast.

### Test configuration

| Parameter | Value |
|---|---|
| Tool | [k6](https://k6.io) |
| Script | `tests/load/certificates.js` |
| Dataset | 50 000 certificates seeded in the test DB |
| Concurrent VUs | 50 |
| Pages per VU | 10 (cursor pagination, following `nextCursor`) |
| Target | `GET /api/certificates` |

### Acceptance thresholds

| Metric | Threshold | Rationale |
|---|---|---|
| P95 response time | < 200 ms | Cursor pagination must stay fast on a large certificate table |
| Error rate | < 1 % | Pagination errors (e.g. invalid cursor) are regressions |

These thresholds are enforced by k6 `thresholds` in the scenario, so the k6 process
exits non-zero when they are violated and the CI step fails.

### Seeding the dataset

```bash
# Seed 50 000 certificates into the test database
pnpm tsx scripts/seed-certificates.mjs --count 50000
```

### Running the load test

```bash
# Against localhost (app running via `pnpm dev`, seeded test DB)
k6 run tests/load/certificates.js -e API_URL=http://localhost:3000

# Against staging
k6 run tests/load/certificates.js \
  -e API_URL=https://solarproof-staging.vercel.app
```

### Indexes added for cursor pagination

Cursor pagination orders by `(created_at, id)` and filters with
`(created_at, id) > (cursor_created_at, cursor_id)`. Without a matching composite
index, Postgres falls back to a sequential scan plus sort over the whole table,
which degrades linearly with row count.

| Index | Columns | Purpose |
|---|---|---|
| `certificates_created_at_id_idx` | `(created_at DESC, id DESC)` | Supports the default cursor ordering and keyset filter for `GET /api/certificates` |
| `certificates_meter_id_created_at_id_idx` | `(meter_id, created_at DESC, id DESC)` | Supports cursor pagination when results are filtered by `meter_id` |

Both indexes are created in the migration that accompanies this change and are
verified with `EXPLAIN (ANALYZE, BUFFERS)` to produce an index scan rather than a
sequential scan.

### Measured baseline

> Baseline captured on: _not yet recorded — run the scenario against the seeded 50 000-row dataset and fill in below_

| Metric | Result | Threshold | Pass? |
|---|---|---|---|
| P50 response time | — ms | — | — |
| P95 response time | — ms | < 200 ms | — |
| P99 response time | — ms | — | — |
| Requests/s | — | — | — |
| Error rate | — % | < 1 % | — |
| Total requests (50 VUs × 10 pages) | — | — | — |

_Update this table after each significant change to the certificates query path or its indexes._
