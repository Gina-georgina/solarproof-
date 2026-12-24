import http from 'k6/http';
import { check } from 'k6';
import { Counter, Rate } from 'k6/metrics';

// Custom counter tracking how many responses were rate limited (HTTP 429).
const rateLimited = new Counter('rate_limited');

// Custom rate tracking how many verify responses were served from cache.
const cacheHits = new Rate('cache_hits');

// Base URL of the deployment under test (e.g. https://verifier.example.com).
const BASE_URL = __ENV.BASE_URL || 'http://localhost:3000';

// Placeholder verification id to hit the public verifier endpoint.
const VERIFY_ID = __ENV.VERIFY_ID || 'load-test-placeholder';

// Determine whether a response was served from the CDN cache.
// Supports common CDN cache headers (Vercel/Cloudflare/Fastly style).
function isCacheHit(res) {
  const headers = res.headers || {};
  const xCache = (headers['X-Cache'] || headers['x-cache'] || '').toUpperCase();
  if (xCache.includes('HIT')) {
    return true;
  }
  const cfCache = (headers['CF-Cache-Status'] || headers['cf-cache-status'] || '').toUpperCase();
  if (cfCache === 'HIT') {
    return true;
  }
  const xVercelCache = (headers['X-Vercel-Cache'] || headers['x-vercel-cache'] || '').toUpperCase();
  if (xVercelCache === 'HIT' || xVercelCache === 'STALE') {
    return true;
  }
  const age = headers['Age'] || headers['age'];
  if (age !== undefined && Number(age) > 0) {
    return true;
  }
  return false;
}

// Send a burst of >30 requests within 60 seconds from a single VU/IP so that
// the 30 requests/minute per-IP rate limit is guaranteed to be exceeded, and
// run a sustained load scenario to verify CDN cache hit ratio.
export const options = {
  scenarios: {
    burst: {
      executor: 'per-vu-iterations',
      vus: 1,
      iterations: 40,
      maxDuration: '60s',
      exec: 'burstScenario',
    },
    sustained: {
      executor: 'constant-vus',
      vus: 10,
      duration: '30s',
      exec: 'sustainedScenario',
    },
  },
  thresholds: {
    // At least one 429 must be observed during the burst.
    rate_limited: ['count>0'],
    // Every 429 response must include a Retry-After header.
    checks: ['rate==1'],
    // At least 90% of verify responses must be served from the CDN cache.
    cache_hits: ['rate>=0.9'],
  },
};

export function burstScenario() {
  const url = `${BASE_URL}/api/verify?id=${encodeURIComponent(VERIFY_ID)}`;

  const res = http.get(url, {
    tags: { name: 'verify' },
  });

  if (res.status === 429) {
    rateLimited.add(1);
  }

  check(res, {
    'status is 200 or 429': (r) => r.status === 200 || r.status === 429,
    '429 responses include Retry-After header': (r) =>
      r.status !== 429 || r.headers['Retry-After'] !== undefined,
  });
}

export function sustainedScenario() {
  const url = `${BASE_URL}/api/verify?id=${encodeURIComponent(VERIFY_ID)}`;

  const res = http.get(url, {
    tags: { name: 'verify' },
  });

  // Only count successful (non-rate-limited) responses toward cache hit ratio.
  if (res.status === 200) {
    cacheHits.add(isCacheHit(res));
  }

  check(res, {
    'status is 200 or 429': (r) => r.status === 200 || r.status === 429,
  });
}

export default function () {
  burstScenario();
}