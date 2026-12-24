// k6 load test for POST /api/readings — Issue #525
// Also covers GET /api/v1/certificates (Redis-cached) — Issue #920
// Run: k6 run --env BASE_URL=http://localhost:3000 scripts/load-test-readings.mjs
// Run a specific scenario: k6 run --env BASE_URL=... --env SCENARIO=smoke scripts/load-test-readings.mjs
// Certificates endpoint requires auth: pass --env AUTH_TOKEN=<bearer token> (optional; skipped if unset)

import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';
const AUTH_TOKEN = __ENV.AUTH_TOKEN || '';
const COOPERATIVE_ID = __ENV.COOPERATIVE_ID || '';

const errorRate = new Rate('error_rate');
const p95Latency = new Trend('p95_latency', true);
const certificatesErrorRate = new Rate('certificates_error_rate');
const certificatesLatency = new Trend('certificates_latency', true);
const certificatesCacheHitRate = new Rate('certificates_cache_hit_rate');
=======

export const options = {
  scenarios: {
    smoke: {
      executor: 'constant-vus',
      vus: 1,
      duration: '30s',
      tags: { scenario: 'smoke' },
    },
    load: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '1m', target: 50 },
        { duration: '3m', target: 50 },
        { duration: '1m', target: 0 },
      ],
      tags: { scenario: 'load' },
    },
    stress: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '2m', target: 200 },
        { duration: '30s', target: 0 },
      ],
      tags: { scenario: 'stress' },
    },
  },
  thresholds: {
    http_req_duration: ['p(95)<2000'],
    // error_rate threshold applies to smoke only via tag filtering
    'error_rate{scenario:smoke}': ['rate<0.1'],
    // Issue #920: cached certificate list must stay under 200 ms P95
    'certificates_latency{scenario:smoke}': ['p(95)<200'],
    'certificates_latency{scenario:load}': ['p(95)<200'],
    'certificates_latency{scenario:stress}': ['p(95)<200'],
    'certificates_error_rate{scenario:smoke}': ['rate<0.1'],
  },
};

function uuid() {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function certificatesUrl() {
  const params = new URLSearchParams({ limit: '20', offset: '0' });
  if (COOPERATIVE_ID) params.set('cooperative_id', COOPERATIVE_ID);
  return `${BASE_URL}/api/v1/certificates?${params.toString()}`;
}

function certificatesHeaders() {
  const headers = { Accept: 'application/json' };
  if (AUTH_TOKEN) headers.Authorization = `Bearer ${AUTH_TOKEN}`;
  return headers;
}

function hitCertificates() {
  const res = http.get(certificatesUrl(), {
    headers: certificatesHeaders(),
    tags: { endpoint: 'certificates' },
  });

  const ok = check(res, {
    'certificates status 200': (r) => r.status === 200,
    'certificates response time < 200ms': (r) => r.timings.duration < 200,
    'certificates X-Cache header present': (r) =>
      r.headers['X-Cache'] === 'HIT' || r.headers['X-Cache'] === 'MISS',
  });

  certificatesErrorRate.add(!ok);
  certificatesLatency.add(res.timings.duration);
  certificatesCacheHitRate.add(res.headers['X-Cache'] === 'HIT');
}

export default function () {
  const payload = JSON.stringify({
    meter_id: uuid(),
    kwh: Math.random() * 99 + 1,
    timestamp: new Date().toISOString(),
    signature_hex: '0'.repeat(128),
  });

  const res = http.post(`${BASE_URL}/api/readings`, payload, {
    headers: { 'Content-Type': 'application/json' },
  });

  const ok = check(res, {
    'status not 5xx': (r) => r.status < 500,
    'response time < 2s': (r) => r.timings.duration < 2000,
  });

  errorRate.add(!ok);
  p95Latency.add(res.timings.duration);

  // Issue #920: exercise the Redis-cached certificate list endpoint
  hitCertificates();

  sleep(0.1);
}
