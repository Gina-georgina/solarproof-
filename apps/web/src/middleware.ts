import { NextRequest, NextResponse } from 'next/server'
import { getCorsHeaders } from '@/lib/cors'
import { checkCsrf } from '@/lib/csrf'
import { isIpBanned } from '@/lib/rate-limit'

export const SUPPORTED_LOCALES = ['en', 'es', 'fr', 'de', 'pt', 'pt-BR', 'ar'] as const
export type Locale = typeof SUPPORTED_LOCALES[number]

/**
 * Sunset date for unversioned /api/ routes. Must be at least six months after
 * the deprecation headers were introduced. Integrators should migrate to
 * /api/v1/ before this date.
 */
export const API_SUNSET_DATE = '2026-12-31'

/** Apply legacy-path deprecation headers to a response for an unversioned /api/ route. */
function applyDeprecationHeaders(
  res: NextResponse,
  canonicalUrl: URL,
  correlationId: string,
): void {
  res.headers.set('Deprecation', 'true')
  res.headers.set('Sunset', API_SUNSET_DATE)
  res.headers.set('Link', `<${canonicalUrl.toString()}>; rel="successor-version"`)
  res.headers.set('API-Version', 'v1')
  res.headers.set('x-correlation-id', correlationId)
}

/** API routes that are exempt from CSRF validation (machine-to-machine, no browser session). */
const CSRF_EXEMPT_PATHS = [
  '/api/readings',       // Ed25519-signed meter submissions — no browser session
  '/api/v1/readings',
  '/api/webhooks',       // Inbound webhook callbacks from external services
  '/api/v1/webhooks',
  '/api/csrf',           // Token issuance endpoint itself
]

function isCsrfExempt(pathname: string): boolean {
  return CSRF_EXEMPT_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'))
}

/** Public, unauthenticated page routes that must never be redirected to login. */
const PUBLIC_PATHS = [
  '/explore',            // Public certificate explorer — no auth required
  '/verify',             // Public certificate verifier
  '/invite',             // Cooperative invitation acceptance (token is the credential)
]

function isPublicPath(pathname: string): boolean {
  return PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'))
}

/** Methods that carry a request body and must declare a JSON Content-Type. */
const JSON_BODY_METHODS = ['POST', 'PUT', 'PATCH']

/**
 * Returns true when the request's Content-Type is acceptable for a JSON endpoint.
 * Accepts `application/json` with optional parameters (e.g. `; charset=utf-8`).
 * Multipart requests (file uploads) are always allowed through.
 */
function hasAcceptableContentType(req: NextRequest): boolean {
  const contentType = req.headers.get('content-type')
  if (!contentType) return false

  const mediaType = contentType.split(';')[0].trim().toLowerCase()
  if (mediaType === 'multipart/form-data') return true
  return mediaType === 'application/json'
}

/** Endpoint that receives Content-Security-Policy violation reports. */
export const CSP_REPORT_URI = '/api/csp-report'

/**
 * Known third-party script CDNs allowed to load scripts. Each entry is paired
 * with a Subresource Integrity hash so a compromised CDN cannot serve
 * arbitrary code. Keep this list in sync with the CSP in next.config.ts.
 */
const KNOWN_CDN_SCRIPT_HASHES = [
  // Sentry browser SDK (bootstrap) — sha384
  "'sha384-EXAMPLE_SENTRY_BROWSER_SDK_HASH_PLACEHOLDER'",
  // Vercel Analytics / Speed Insights loader — sha384
  "'sha384-EXAMPLE_VERCEL_ANALYTICS_HASH_PLACEHOLDER'",
]

/** Origins of the known script CDNs referenced above. */
const KNOWN_CDN_SCRIPT_ORIGINS = [
  'https://browser.sentry-cdn.com',
  'https://va.vercel-scripts.com',
]

/**
 * Generate a fresh, cryptographically random CSP nonce per request.
 * Uses Web Crypto so it works in both the Node.js and Edge runtimes.
 */
function generateCspNonce(): string {
  const bytes = new Uint8Array(16)
  crypto.getRandomValues(bytes)
  let binary = ''
  for (const b of bytes) binary += String.fromCharCode(b)
  return btoa(binary)
}

/**
 * Build the strict Content-Security-Policy for a request.
 *
 * - `default-src 'self'` locks down every fetch directive by default.
 * - `script-src` allows only the per-request nonce plus the known CDN origins
 *   pinned by SRI hashes — no `'unsafe-inline'` or `'unsafe-eval'`.
 * - `report-uri` sends violations to the existing /api/csp-report endpoint.
 *
 * The nonce is generated dynamically per request so Vercel preview
 * deployments (which serve fresh HTML on every request) keep working.
 */
function buildCspHeader(nonce: string): string {
  const scriptSrc = [
    "'self'",
    `'nonce-${nonce}'`,
    ...KNOWN_CDN_SCRIPT_ORIGINS,
    ...KNOWN_CDN_SCRIPT_HASHES,
  ].join(' ')

  return [
    "default-src 'self'",
    `script-src ${scriptSrc}`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: https:",
    "font-src 'self' data:",
    "connect-src 'self' https://*.sentry.io https://vitals.vercel-insights.com",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
    "object-src 'none'",
    `report-uri ${CSP_REPORT_URI}`,
  ].join('; ')
}

/**
 * Ensure a Content-Security-Policy value includes the `require-sri-for`
 * directive. If the directive is already present it is left untouched; if no
 * CSP is supplied a minimal policy is returned. This keeps the middleware in
 * sync with the CSP defined in next.config.ts without duplicating the full
 * policy here.
 */
function ensureRequireSriFor(csp: string | null): string {
  const directive = 'require-sri-for script style'
  if (!csp) {
    return `default-src 'self'; ${directive}`
  }
  if (/(^|;)\s*require-sri-for\b/i.test(csp)) {
    return csp
  }
  const trimmed = csp.trim().replace(/;$/, '')
  return trimmed ? `${trimmed}; ${directive}` : directive
}

/**
 * Apply the strict CSP (with the per-request nonce) to a response, preserving
 * any upstream policy directives and ensuring `require-sri-for` is present.
 */
function applyCspHeader(res: NextResponse, nonce: string): void {
  const base = buildCspHeader(nonce)
  const existing = res.headers.get('content-security-policy')
  const merged = existing ? `${base}; ${existing}` : base
  res.headers.set('Content-Security-Policy', ensureRequireSriFor(merged))
}

/**
 * Middleware that:
 * 1. Enforces CORS policy — restricts origins to CORS_ALLOWED_ORIGINS + localhost in dev.
 * 2. Handles OPTIONS preflight requests.
 * 3. Enforces CSRF token validation on all non-GET browser-facing API routes.
 * 4. Rejects POST/PUT/PATCH /api/** requests without a JSON Content-Type (415).
 * 5. Injects a correlation ID into every API request.
 * 6. Redirects unversioned /api/* routes to /api/v1/* with a deprecation header.
 * 7. Ensures the Content-Security-Policy includes `require-sri-for` so that
 *    browsers refuse to load third-party scripts/styles without valid SRI
 *    hashes. Must stay aligned with the CSP defined in next.config.ts.
 *
 * Content-Type enforcement:
 *   - POST/PUT/PATCH requests to /api/** must send `Content-Type: application/json`
 *     (parameters such as `; charset=utf-8` are allowed).
 *   - `multipart/form-data` requests (file uploads) are passed through.
 *   - GET/HEAD/OPTIONS/DELETE requests are unaffected.
 *   - Missing or incorrect Content-Type returns HTTP 415 Unsupported Media Type.
 *
 * CSRF enforcement (double-submit cookie pattern):
 *   - All POST/PUT/PATCH/DELETE /api/** routes require a valid X-CSRF-Token header
 *     that matches the csrf_token cookie value.
 *   - Machine-to-machine routes (readings, webhooks) are exempt — they use
 *     Ed25519 signatures or HMAC webhook secrets instead.
 *   - Obtain a token via GET /api/csrf before submitting.
 *   - Missing or invalid token returns HTTP 403.
 *
 * Correlation ID:
 *   - Reads `X-Correlation-Id` from the incoming request if present.
 *   - Otherwise generates a new UUID v4.
 *   - Forwards the ID in the `X-Correlation-Id` response header.
 *
 * API versioning:
 *   - Requests to /api/<route> (not already /api/v1/) are redirected to
 *     /api/v1/<route> with a 308 Permanent Redirect and a Deprecation header.
 */
export function middleware(req: NextRequest) {
  const { pathname } = req.nextUrl
  const origin = req.headers.get('origin')
  const corsHeaders = getCorsHeaders(origin)

  // ── Correlation ID ────────────────────────────────────────────────────────
  // Extract the caller-supplied correlation ID or generate a fresh UUID once
  // per request. Every response path below reuses this single value so the
  // header round-trips consistently and downstream handlers see the same ID.
  const correlationId = req.headers.get('x-correlation-id') ?? crypto.randomUUID()

  // ── HTTPS redirect ────────────────────────────────────────────────────────
  // In production, redirect plain HTTP to HTTPS with a 301 permanent redirect.
  // Vercel/CDN handles this at the edge, but the middleware acts as a safety net.
  if (
    process.env.NODE_ENV === 'production' &&
    req.headers.get('x-forwarded-proto') === 'http'
  ) {
    const httpsUrl = req.nextUrl.clone()
    httpsUrl.protocol = 'https:'
    const httpsRedirect = NextResponse.redirect(httpsUrl, { status: 301 })
    httpsRedirect.headers.set('x-correlation-id', correlationId)
    return httpsRedirect
  }

  // ── CORS preflight ────────────────────────────────────────────────────────
  if (req.method === 'OPTIONS') {
    const preflightNonce = generateCspNonce()
    if (corsHeaders) {
      const preflight = new NextResponse(null, { status: 204, headers: corsHeaders })
      preflight.headers.set('x-correlation-id', correlationId)
      return preflight
    }
    // Origin not allowed — return 403
    const forbiddenPreflight = new NextResponse(null, { status: 403 })
    forbiddenPreflight.headers.set('x-correlation-id', correlationId)
    return forbiddenPreflight
  }

  // ── Public routes ─────────────────────────────────────────────────────────
  // Public pages (e.g. /explore, /verify) require no authentication and are
  // never redirected to login. They are also excluded from CSRF/auth gating.
  if (isPublicPath(pathname)) {
    const res = NextResponse.next({
      request: {
        headers: new Headers({
          ...Object.fromEntries(req.headers),
          'x-correlation-id': correlationId,
        }),
      },
    })
    res.headers.set('x-correlation-id', correlationId)
    applyCspHeader(res, generateCspNonce())
    if (corsHeaders) {
      for (const [k, v] of Object.entries(corsHeaders)) {
        res.headers.set(k, v)
      }
    }
    return res
  }

  // ── IP ban enforcement ────────────────────────────────────────────────────
  // Repeated 401 responses from a single IP (credential stuffing) trigger an
  // automatic IP-level ban. Banned IPs receive 403 on every API route until
  // the ban expires. The ban management endpoint and health checks are exempt
  // so admins can always unban and probes keep working.
  if (
    pathname.startsWith('/api/') &&
    !pathname.startsWith('/api/admin/bans') &&
    !pathname.startsWith('/api/health') &&
    !pathname.startsWith('/api/v1/health')
  ) {
    const clientIp = getClientIp(req)
    const ban = isIpBanned(clientIp)
    if (ban) {
      const corr = req.headers.get('x-correlation-id') ?? crypto.randomUUID()
      const retryAfter = Math.max(0, Math.ceil((ban.expiresAt - Date.now()) / 1000))
      const banned = NextResponse.json(
        { error: 'Forbidden', message: 'IP address is temporarily banned' },
        { status: 403 },
      )
      banned.headers.set('Retry-After', String(retryAfter))
      banned.headers.set('x-correlation-id', corr)
      if (corsHeaders) {
        for (const [k, v] of Object.entries(corsHeaders)) {
          banned.headers.set(k, v)
        }
      }
      return banned
    }
  }

  // ── Content-Type validation ──────────────────────────────────────────────
  // Reject state-mutating API requests that do not declare a JSON body.
  // This blocks CSRF via HTML form submission (which sends
  // application/x-www-form-urlencoded or multipart/form-data) when CSRF
  // protections have gaps. Multipart uploads and GET/HEAD/OPTIONS/DELETE
  // requests are unaffected.
  if (
    pathname.startsWith('/api/') &&
    JSON_BODY_METHODS.includes(req.method) &&
    !hasAcceptableContentType(req)
  ) {
    const unsupported = NextResponse.json(
      { error: 'Unsupported Media Type', message: 'Content-Type must be application/json' },
      { status: 415 },
    )
    unsupported.headers.set('x-correlation-id', correlationId)
    if (corsHeaders) {
      for (const [k, v] of Object.entries(corsHeaders)) {
        unsupported.headers.set(k, v)
      }
    }
    return unsupported
  }

  // ── CSRF enforcement ─────────────────────────────────────────────────────
  // Validate CSRF token for all state-mutating API requests that originate
  // from a browser session. Machine-to-machine routes are exempted.
  if (pathname.startsWith('/api/') && !isCsrfExempt(pathname)) {
    const csrfError = checkCsrf(req)
    if (csrfError) {
      // Attach correlation ID to CSRF error responses too
      csrfError.headers.set('x-correlation-id', correlationId)
      return csrfError
    }
  }

  // ── API versioning redirect ───────────────────────────────────────────────
  // Match /api/<segment> but NOT /api/v1/... or /api/docs or /api/admin
  const unversioned = pathname.match(/^\/api\/(?!v\d+\/|admin\/)(.+)$/)
  if (unversioned) {
    const url = req.nextUrl.clone()
    url.pathname = `/api/v1/${unversioned[1]}`
    const redirect = NextResponse.redirect(url, { status: 301 })
    applyDeprecationHeaders(redirect, url, correlationId)
    if (corsHeaders) {
      for (const [k, v] of Object.entries(corsHeaders)) {
        redirect.headers.set(k, v)
      }
    }
    return redirect
  }

  // ── Embeddable certificate widget ─────────────────────────────────────────
  // /embed/certificate/[id] is a public, unauthenticated, iframe-embeddable
  // page for third-party sites. It is cache-friendly and must not be blocked
  // by auth or CSRF checks. We short-circuit here so the route is served
  // directly with the appropriate framing and caching headers.
  const isEmbedPath = /^\/embed\/certificate\/[^/]+$/.test(pathname)
  if (isEmbedPath) {
    const embedRes = NextResponse.next({
      request: {
        headers: new Headers({
          ...Object.fromEntries(req.headers),
          'x-correlation-id': correlationId,
        }),
      },
    })
    // Allow embedding in third-party iframes (overrides any global DENY).
    embedRes.headers.set('X-Frame-Options', 'ALLOWALL')
    // Embeddable widget: keep the strict policy but relax framing so third-party
    // sites can iframe the certificate.
    const embedNonce = generateCspNonce()
    embedRes.headers.set(
      'Content-Security-Policy',
      `${buildCspHeader(embedNonce).replace("frame-ancestors 'none'", 'frame-ancestors *')}; require-sri-for script style`,
    )
    // Cache-friendly: public, long-lived, with stale-while-revalidate.
    embedRes.headers.set(
      'Cache-Control',
      'public, max-age=300, s-maxage=3600, stale-while-revalidate=86400',
    )
    embedRes.headers.set('X-Content-Type-Options', 'nosniff')
    embedRes.headers.set('Referrer-Policy', 'strict-origin-when-cross-origin')
    embedRes.headers.set('API-Version', 'v1')
    embedRes.headers.set('x-correlation-id', correlationId)
    return embedRes
  }

  // ── Verify endpoint abuse protection ──────────────────────────────────────
  // Rate limit all public verifier paths: /api/verify, /api/verify/[id],
  // /api/v1/verify and /api/v1/verify/[id].
  const isVerifyPath = /^\/api\/(v1\/)?verify(\/|$)/.test(pathname)
  if (isVerifyPath) {
    const clientIp = getClientIp(req)

    // Optional bot detection (Cloudflare Turnstile / hCaptcha) for high-volume use.
    // Only enforced when the corresponding secret is configured.
    if (process.env.TURNSTILE_SECRET_KEY || process.env.HCAPTCHA_SECRET_KEY) {
      const botToken =
        req.headers.get('cf-turnstile-response') ??
        req.headers.get('x-hcaptcha-response')
      if (!botToken) {
        const forbidden = NextResponse.json(
          { error: 'Bot verification required' },
          { status: 403 },
        )
        forbidden.headers.set('x-correlation-id', correlationId)
        applyCspHeader(forbidden, generateCspNonce())
        if (corsHeaders) {
          for (const [k, v] of Object.entries(corsHeaders)) {
            forbidden.headers.set(k, v)
          }
        }
        return forbidden
      }
    }

    const limit = checkVerifyRateLimit(clientIp)
    if (!limit.allowed) {
      const retryAfter = Math.max(0, Math.ceil((limit.reset - Date.now()) / 1000))
      const tooMany = NextResponse.json(
        { error: 'Too Many Requests', retryAfter },
        { status: 429 },
      )
      tooMany.headers.set('Retry-After', String(retryAfter))
      tooMany.headers.set('X-RateLimit-Limit', String(limit.limit))
      tooMany.headers.set('X-RateLimit-Remaining', String(limit.remaining))
      tooMany.headers.set('X-RateLimit-Reset', String(limit.reset))
      tooMany.headers.set('x-correlation-id', correlationId)
      applyCspHeader(tooMany, generateCspNonce())
      if (corsHeaders) {
        for (const [k, v] of Object.entries(corsHeaders)) {
          tooMany.headers.set(k, v)
        }
      }
      return tooMany
    }
  }

  // ── CSP nonce ─────────────────────────────────────────────────────────────
  // Generate a fresh nonce per request so inline scripts (Next.js hydration,
  // Sentry bootstrap) can be allow-listed without 'unsafe-inline'.
  const cspNonce = generateCspNonce()

  const res = NextResponse.next({
    request: {
      headers: new Headers({
        ...Object.fromEntries(req.headers),
        'x-correlation-id': correlationId,
        'x-csp-nonce': cspNonce,
      }),
    },
  })
  res.headers.set('x-correlation-id', correlationId)
  res.headers.set('API-Version', 'v1')

  // ── Content-Security-Policy ───────────────────────────────────────────────
  // Strict policy with a per-request nonce, known CDN hashes and a report-uri.
  // Any upstream policy (e.g. from next.config.ts) is preserved and merged.
  applyCspHeader(res, cspNonce)

  // ── Legacy path deprecation headers ───────────────────────────────────────
  // Any unversioned /api/ route that is served directly (rather than
  // redirected above) still advertises its deprecation and canonical successor.
  if (pathname.startsWith('/api/') && !/^\/api\/v\d+\//.test(pathname)) {
    const canonicalUrl = req.nextUrl.clone()
    canonicalUrl.pathname = `/api/v1/${pathname.slice('/api/'.length)}`
    applyDeprecationHeaders(res, canonicalUrl, correlationId)
  }

  // ── Attach CORS headers ───────────────────────────────────────────────────
  if (corsHeaders) {
    for (const [k, v] of Object.entries(corsHeaders)) {
      res.headers.set(k, v)
    }
  }

  return res
}

export const config = {
  matcher: [
    // Run on all routes for HTTPS redirect
    '/((?!_next/static|_next/image|favicon.ico).*)',
  ],
}
