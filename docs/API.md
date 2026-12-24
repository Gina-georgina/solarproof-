# API Reference

Base URL: `https://solarproof.vercel.app` (production) · `http://localhost:3000` (local)

All responses are JSON. Timestamps are ISO 8601 strings unless noted.

---

## Interactive API playground

An interactive **Swagger UI** playground is available for exploring and testing the API without Postman:

| Resource | URL |
|---|---|
| Swagger UI playground | [`/api/docs/ui`](https://solarproof.vercel.app/api/docs/ui) |
| Raw OpenAPI spec (JSON) | [`/api/docs`](https://solarproof.vercel.app/api/docs) |
| OpenAPI source | [`openapi.yaml`](../openapi.yaml) |

The playground is rendered from [`openapi.yaml`](../openapi.yaml) and is **enabled in staging and local development** (`http://localhost:3000/api/docs/ui`). It is not gated in production, so the same routes are reachable there.

**Try-it-out** is enabled: expand any operation, click *Try it out*, and the request body is pre-filled with the example values from the spec. Adjust the values and click *Execute* to send a live request.

---

## Authentication

Endpoints that accept meter readings require an **Ed25519 signature** produced by the registered meter device. The signature is passed in the request body as `signature_hex` — there are no HTTP-level API keys or bearer tokens for this endpoint.

The `GET /api/verify` and `GET /api/health` endpoints are **public** and require no authentication.

---

## CSRF Protection

All browser-facing state-mutating routes (`POST`, `PUT`, `PATCH`, `DELETE`) require a valid CSRF token using the **double-submit cookie pattern**.

### How to obtain a token

```http
GET /api/csrf
```

**Response**

```json
{ "csrf_token": "<nonce>.<hmac>.<timestamp>" }
```

The server also sets an `HttpOnly: false` cookie named `csrf_token` so the browser can read it.

### How to use the token

Include the token value in the `x-csrf-token` request header on every state-mutating request:

```http
POST /api/v1/certificates/retire
Content-Type: application/json
x-csrf-token: <token>
Cookie: csrf_token=<token>

{ "id": "cert-uuid" }
```

### Error response

A missing, mismatched, or expired token returns **HTTP 403**:

```json
{ "error": "CSRF token missing" }
```

Possible `error` values:
- `"CSRF token missing"` — header or cookie absent
- `"CSRF token mismatch"` — header value differs from cookie
- `"CSRF token invalid or expired"` — HMAC validation failed or token older than 1 hour

### Exempt routes

The following routes are **exempt** from CSRF validation (they use independent authentication mechanisms):

| Route | Reason |
|---|---|
| `POST /api/readings` | Ed25519 meter signature + API key |
| `POST /api/v1/readings` | Ed25519 meter signature + API key |
| `POST /api/webhooks/**` | HMAC webhook secret |
| `POST /api/billing/webhook` | Stripe webhook signature (`stripe-signature`) |
| `GET /api/csrf` | Token issuance endpoint itself |

---

## Endpoints

### POST /api/readings

Submit a signed meter reading. The server verifies the Ed25519 signature, anchors the reading hash on Stellar, and mints energy certificates.

**Request body**

| Field | Type | Description |
|---|---|---|
| `meter_id` | `string` (UUID) | Registered meter identifier |
| `kwh` | `number` | Energy generated (positive, kWh) |
| `timestamp` | `number` | Unix timestamp in seconds (integer) |
| `signature_hex` | `string` (128 hex chars) | Ed25519 signature of the canonical reading hash, hex-encoded (64 bytes) |
| `metadata` | `object` (optional) | Device metadata stored in `readings.metadata`; see below |

**`metadata` fields** (all optional; unknown fields are rejected; not part of the signed hash)

| Field | Type | Constraint |
|---|---|---|
| `firmware_version` | `string` | 1–64 characters |
| `hardware_model` | `string` | 1–128 characters |
| `manufacturer` | `string` | 1–128 characters |
| `location_lat` | `number` | -90 to 90; must be sent together with `location_lon` |
| `location_lon` | `number` | -180 to 180; must be sent together with `location_lat` |

An invalid `metadata` value returns `400` with the offending field under `details.fieldErrors.metadata`.

**Canonical reading hash**

The signature must cover the hash produced by `computeReadingHash(meter_id, kwhStroops, BigInt(timestamp))` where `kwhStroops = kwh × 10_000_000`. See [`apps/web/src/lib/crypto.ts`](../apps/web/src/lib/crypto.ts) and [`scripts/send-reading.mjs`](../scripts/send-reading.mjs) for the reference implementation.

**Example request**

```http
POST /api/readings
Content-Type: application/json

{
  "meter_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "kwh": 12.5,
  "timestamp": 1745366400,
  "signature_hex": "4b3e...f09a"
}
```

**Responses**

| Status | Meaning | Body |
|---|---|---|
| `201 Created` | Reading accepted, anchored, and certificates minted | `{ reading_id, anchor_tx_hash, mint_tx_hash }` |
| `400 Bad Request` | Validation failed | `{ error: { fieldErrors, formErrors } }` |
| `401 Unauthorized` | Ed25519 signature invalid | `{ error: "Invalid meter signature" }` |
| `404 Not Found` | `meter_id` not registered or inactive | `{ error: "Meter not found or inactive" }` |
| `429 Too Many Requests` | Rate limit exceeded (10 req/60s per IP, 60 req/60s per meter key) | `{ error: "Rate limit exceeded" }` |
| `500 Internal Server Error` | Anchor or mint failed | `{ error: string, reading_id: string, anchor_tx_hash?: string }` |

**201 response body**

```json
{
  "reading_id": "uuid",
  "anchor_tx_hash": "stellar-tx-hash",
  "mint_tx_hash": "stellar-tx-hash"
}
```

---

### GET /api/explore/certificates

Public, unauthenticated listing of all verified certificates. Powers the public `/explore` page (issue #782). Results are paginated at **20 per page** by default and each certificate links to `/verify/[id]`.

**Auth:** Not required.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `page` | `integer` | `1` | 1-based page number |
| `limit` | `integer` | `20` | Page size (max 100) |
| `cooperative` | `string` | — | Case-insensitive substring match on cooperative name |
| `date_from` | ISO date | — | Inclusive lower bound on `issued_at` |
| `date_to` | ISO date | — | Inclusive upper bound on `issued_at` |
| `kwh_min` | `number` | — | Inclusive lower bound on `kwh` |
| `kwh_max` | `number` | — | Inclusive upper bound on `kwh` |
| `energy_type` | `string` | — | Filter by energy type: `solar`, `wind`, `hydro`, or `biomass` (issue #854) |

**Example request**

```http
GET /api/explore/certificates?cooperative=Sunshine&date_from=2026-01-01&kwh_min=1&kwh_max=100&energy_type=wind&page=2
```

**200 response body**

```json
{
  "data": [
    {
      "id": "cert-uuid",
      "kwh": 12.5,
      "issued_at": "2026-04-23T10:00:00.000Z",
      "expires_at": "2027-04-23T10:00:00.000Z",
      "retired": false,
      "energy_type": "solar",
      "gs1_link": "https://id.gs1.org/01/09506000134352/21/cert-uuid",
      "cooperative_id": "coop-uuid",
      "cooperative_name": "Sunshine Coop",
      "meter_id": "meter-uuid",
      "verify_url": "/verify/cert-uuid"
    }
  ],
  "page": 2,
  "limit": 20,
  "total": 142,
  "total_pages": 8
}
```

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Certificate page |
| `400 Bad Request` | Invalid query params (`{ "error": string }`) |
| `500 Internal Server Error` | Database error |

---

### GET /api/verify

Retrieve the full chain of custody for a certificate. Accepts a certificate ID, reading hash, or Stellar transaction hash (anchor or mint).

**Query parameters**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `id` | `string` | ✅ | Certificate UUID, reading hash (hex), or Stellar transaction hash (anchor or mint) |

**Accepted identifier formats**

| Format | Example | Matched against |
|---|---|---|
| Certificate UUID | `a1b2c3d4-e5f6-7890-abcd-ef1234567890` | `certificates.id` |
| 64-char hex hash | `4b3e…f09a` (64 hex chars) | `readings.reading_hash`, `anchor_tx_hash`, or `mint_tx_hash` |

A 64-character hex value is looked up as a reading hash first, then as an anchor transaction hash, then as a mint transaction hash. This lets users arriving from a Stellar Explorer transaction link (`https://stellar.expert/explorer/testnet/tx/<hash>`) paste the hash directly.

**Example requests**

```http
GET /api/verify?id=a1b2c3d4-e5f6-7890-abcd-ef1234567890
```

```http
GET /api/verify?id=4b3e8c1a2d5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9
```

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Certificate found — returns chain of custody |
| `400 Bad Request` | `id` parameter missing |
| `404 Not Found` | No certificate matches the given `id` (including unknown transaction hashes) |
| `429 Too Many Requests` | Rate limit exceeded (30 req/60s per IP) |

**404 response body**

```json
{ "error": "Certificate not found" }
```

The same `404` response is returned for a well-formed but unknown 64-char hex hash, so callers cannot distinguish "hash not found" from "certificate not found".

**200 response body**

```json
{
  "certificate": {
    "id": "uuid",
    "kwh": 12.5,
    "issued_at": "2026-04-23T00:00:00.000Z",
    "expires_at": "2027-04-23T00:00:00.000Z",
    "expired": false,
    "retired": false,
    "retired_at": null,
    "retired_by": null,
    "energy_type": "solar",
    "gs1_link": "https://id.gs1.org/01/09506000134352/21/uuid"
  },
  "on_chain": {
    "anchor_tx": "stellar-tx-hash",
    "anchor_explorer": "https://stellar.expert/explorer/testnet/tx/<hash>",
    "mint_tx": "stellar-tx-hash",
    "mint_explorer": "https://stellar.expert/explorer/testnet/tx/<hash>"
  },
  "meter_proof": {
    "meter_id": "uuid",
    "reading_hash": "hex-string",
    "signature_hex": "128-char-hex",
    "kwh": 12.5,
    "timestamp": "2026-04-23T00:00:00.000Z",
    "verified": true
  }
}
```

`meter_proof` is `null` if the associated reading record cannot be found.

`expires_at` is `null` when the certificate has no validity period. `expired` is `true` when `expires_at` is in the past and the certificate has not been retired.

**GS1 Digital Link (issue #853)**

Each certificate carries a GS1 Digital Link URI in the `gs1_link` column of the `certificates` table, formatted as:

```
https://id.gs1.org/01/<gtin>/21/<cert_id>
```

- `01` is the GS1 Application Identifier for the GTIN of the issuing cooperative's product.
- `21` is the GS1 Application Identifier for the serial number, which is the certificate ID.
- The URI is generated when the certificate is minted and stored in `certificates.gs1_link`.
- It is displayed on the certificate detail page and encoded in the QR code shown on the `/verify` page, so scanning the code resolves to the GS1 Digital Link URI.

**Energy type (issue #854)**

`energy_type` identifies the generation source of the certificate and is one of `solar`, `wind`, `hydro`, or `biomass`. Certificates minted before the field was introduced default to `solar`. The value is passed through to I-REC(E) issuance and is used to colour-code dashboard charts.

---

### POST /api/webhooks

Register a webhook endpoint that receives event notifications (anchor, mint, retire, etc.).

> **Signature verification (issue #29)**
> When the `WEBHOOK_SECRET` environment variable is set, every incoming `POST /api/webhooks`
> request **must** include an `X-SolarProof-Signature` header containing the
> HMAC-SHA256 hex digest of the raw request body, computed with `WEBHOOK_SECRET` as the key.
> Requests with a missing or invalid signature are rejected with **HTTP 401**.
> The comparison uses constant-time equality (`timingSafeEqual`) to prevent timing attacks.

**Computing the signature (sender side)**

```js
import { createHmac } from 'crypto'
const sig = createHmac('sha256', WEBHOOK_SECRET).update(rawBody).digest('hex')
// Include as: X-SolarProof-Signature: <sig>
```

**Request headers**

| Header | Required | Description |
|---|---|---|
| `X-SolarProof-Signature` | ✅ (when `WEBHOOK_SECRET` is set) | HMAC-SHA256 hex digest of raw body |
| `Content-Type` | ✅ | `application/json` |

**Request body**

| Field | Type | Description |
|---|---|---|
| `cooperative_id` | `string` (UUID) | Cooperative to subscribe |
| `url` | `string` (URL) | Endpoint that will receive webhook events |
| `secret` | `string` (≥16 chars) | Shared secret for outgoing webhook signatures |
| `events` | `string[]` | One or more of: `anchor`, `mint`, `retire`, `mint_failed`, `certificate.minted`, `certificate.transferred`, `certificate.retired` |

**Responses**

| Status | Meaning |
|---|---|
| `201 Created` | Webhook registered successfully |
| `400 Bad Request` | Validation failed |
| `401 Unauthorized` | Missing or invalid `X-SolarProof-Signature` |
| `500 Internal Server Error` | Database write failed |

---

### GET /api/webhooks?cooperative_id=UUID

List registered webhook endpoints for a cooperative.

---

### GET /api/cooperative/retirement-report

Monthly cooperative summary report (issue #785). Returns the total kWh retired in the requested period, a per-buyer breakdown, the retired certificate IDs, and a **production summary** covering total kWh produced, certificates issued and retired, broken down by meter. The report can be returned as JSON, CSV, or PDF.

**Authentication**

Requires a cooperative admin session (Supabase auth cookie). The authenticated user must be an admin of the cooperative whose report is requested; otherwise the request is rejected with `403 Forbidden`.

**Query parameters**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `month` | `string` (`YYYY-MM`) | ❌* | Calendar month (UTC) to report on, e.g. `2026-04` |
| `date_from` | ISO date | ❌* | Inclusive start of an arbitrary date range |
| `date_to` | ISO date | ❌* | Inclusive end of an arbitrary date range |
| `format` | `string` | ❌ | `json` (default), `csv`, or `pdf` |

\* Either `month` or both `date_from` and `date_to` must be supplied. When `month` is given it takes precedence.

**Example requests**

```http
GET /api/cooperative/retirement-report?month=2026-04
```

```http
GET /api/cooperative/retirement-report?date_from=2026-01-01&date_to=2026-03-31&format=csv
```

```http
GET /api/cooperative/retirement-report?month=2026-04&format=pdf
```

**Responses**

| Status | Meaning | Body |
|---|---|---|
| `200 OK` | Report generated | JSON report, or CSV (`text/csv`) / PDF (`application/pdf`) attachment |
| `400 Bad Request` | No period supplied, invalid date format, or invalid `format` | `{ error: string }` |
| `401 Unauthorized` | No authenticated session | `{ error: string }` |
| `403 Forbidden` | Authenticated user is not a cooperative admin | `{ error: string }` |
| `500 Internal Server Error` | Database query failed | `{ error: string }` |

**200 response body (JSON)**

```json
{
  "month": "2026-04",
  "date_from": "2026-04-01",
  "date_to": "2026-04-30",
  "cooperative_id": "uuid",
  "total_kwh_retired": 1250.5,
  "total_certificates": 42,
  "buyers": [
    {
      "buyer_id": "uuid",
      "buyer_name": "Acme Corp",
      "total_kwh": 750.25,
      "certificate_count": 25,
      "certificate_ids": ["uuid", "uuid"]
    }
  ],
  "production": {
    "total_kwh_produced": 2100.0,
    "certificates_issued": 2100,
    "certificates_retired": 42,
    "by_meter": [
      {
        "meter_id": "uuid",
        "meter_name": "Roof Panel A",
        "kwh_produced": 840.0,
        "certificates_issued": 840,
        "certificates_retired": 18
      }
    ]
  }
}
```

**CSV response**

When `format=csv` is requested, the response has `Content-Type: text/csv` and `Content-Disposition: attachment; filename="cooperative-report-<period>.csv"`. The file contains two sections: retirement rows (`buyer_id`, `buyer_name`, `certificate_id`, `kwh`, `retired_at`) followed by production rows (`meter_id`, `meter_name`, `kwh_produced`, `certificates_issued`, `certificates_retired`).

**PDF response**

When `format=pdf` is requested, the response has `Content-Type: application/pdf` and `Content-Disposition: attachment; filename="cooperative-report-<period>.pdf"`. The PDF contains the same retirement and production summary tables.

**Automated monthly delivery**

Monthly email delivery of the report is configurable per cooperative. When enabled, a scheduled cron job (`/api/cron/monthly-report`, protected by the `CRON_SECRET` bearer token) generates the previous month's report and emails it to the configured recipients. Configure recipients and enable/disable delivery via the cooperative settings; the cron endpoint is not intended for direct public use.

---

### Billing & subscriptions

Cooperative subscription billing is handled through **Stripe Checkout** (issue #850). Plans are attached to the cooperative record (`cooperatives.plan`) and updated by the Stripe webhook handler.

#### Plan tiers and limits

| Plan | Meters | Readings per month | Notes |
|---|---|---|---|
| `free` (default) | 1 | 100 | No payment method required |
| `paid` | Unlimited | Unlimited | Monthly or annual subscription via Stripe Checkout |

Requests that would exceed the free-tier limits are rejected with **HTTP 402 Payment Required** and `{ "error": "Plan limit reached" }`.

#### POST /api/billing/checkout

Create a Stripe Checkout session for a cooperative subscription.

**Auth:** Bearer JWT required; the caller must be an admin of the cooperative.

**Request body**

| Field | Type | Required | Description |
|---|---|---|---|
| `cooperative_id` | `string` (UUID) | ✅ | Cooperative to upgrade |
| `interval` | `"month"` \| `"year"` | ✅ | Billing interval |
| `success_url` | `string` (URL) | ✗ | Redirect after successful payment (defaults to `/settings/billing`) |
| `cancel_url` | `string` (URL) | ✗ | Redirect when the user cancels (defaults to `/settings/billing`) |

**Example request**

```http
POST /api/billing/checkout
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "cooperative_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "interval": "month"
}
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "checkout_url": "https://checkout.stripe.com/c/pay/…", "session_id": "cs_…" }` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...}, "formErrors": [] } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "You do not have access to this cooperative" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

#### POST /api/billing/webhook

Stripe webhook receiver. **Exempt from CSRF**; authenticity is verified with the `stripe-signature` header against `STRIPE_WEBHOOK_SECRET`. Requests with a missing or invalid signature are rejected with **HTTP 400**.

On `checkout.session.completed` (and `customer.subscription.updated` / `customer.subscription.deleted`) the handler updates `cooperatives.plan` in Supabase to `paid` or `free` respectively.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "received": true }` |
| `400 Bad Request` | `{ "error": "Invalid signature" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

#### GET /api/billing/invoices

List invoices for the authenticated cooperative. Powers the invoice list on `/settings/billing`.

**Auth:** Bearer JWT required.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | `integer` | `20` | Page size (max 100) |
| `cursor` | `string` | — | Pagination cursor from previous response |

**200 response body**

```json
{
  "data": [
    {
      "id": "in_…",
      "amount_due": 4900,
      "currency": "eur",
      "status": "paid",
      "created_at": "2026-04-01T00:00:00.000Z",
      "invoice_pdf": "https://invoice.stripe.com/i/…"
    }
  ],
  "next_cursor": null
}
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Invoice page |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/cooperative/sustainability-report

Auto-generated sustainability report for the cooperative dashboard (issue #851). Covers total kWh produced, estimated CO₂ avoided, and certificates issued and retired. Downloadable as JSON, CSV, or PDF.

**Auth:** Bearer JWT required; the caller must be an admin of the cooperative.

**Query parameters**

| Parameter | Type | Required | Description |
|---|---|---|---|
| `month` | `string` (`YYYY-MM`) | ❌* | Calendar month (UTC) to report on |
| `date_from` | ISO date | ❌* | Inclusive start of an arbitrary date range |
| `date_to` | ISO date | ❌* | Inclusive end of an arbitrary date range |
| `format` | `string` | ❌ | `json` (default), `csv`, or `pdf` |

\* Either `month` or both `date_from` and `date_to` must be supplied.

**CO₂ conversion factor**

Estimated CO₂ avoided is `total_kwh_produced × co2_factor`, where `co2_factor` defaults to **0.233 kg/kWh**. The factor is configurable per cooperative via `cooperative_settings.co2_factor` (see [Branding & settings](#branding--settings)).

**Example request**

```http
GET /api/cooperative/sustainability-report?month=2026-04&format=pdf
Authorization: Bearer <jwt>
```

**200 response body (JSON)**

```json
{
  "month": "2026-04",
  "date_from": "2026-04-01",
  "date_to": "2026-04-30",
  "cooperative_id": "uuid",
  "total_kwh_produced": 2100.0,
  "co2_factor": 0.233,
  "co2_avoided_kg": 489.3,
  "certificates_issued": 2100,
  "certificates_retired": 42
}
```

**CSV / PDF responses**

`format=csv` returns `Content-Type: text/csv`; `format=pdf` returns `Content-Type: application/pdf`. Both are sent as attachments with `Content-Disposition: attachment; filename="sustainability-report-<period>.<ext>"`.

**Automated monthly delivery**

When `cooperative_settings.report_email_enabled` is `true`, the `/api/cron/monthly-report` cron job (protected by the `CRON_SECRET` bearer token) generates the previous month's report and emails it to `cooperative_settings.report_recipients`.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Report (JSON, CSV, or PDF) |
| `400 Bad Request` | `{ "error": string }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "You do not have access to this cooperative" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### Branding & settings

Cooperative branding (issue #852) is stored in the `cooperative_settings` table and the `cooperative-branding` Supabase storage bucket. The settings UI lives at `/settings/branding`.

#### Fields

| Field | Type | Description |
|---|---|---|
| `logo_url` | `string` \| `null` | Public URL of the uploaded logo. `null` falls back to the default SolarProof logo |
| `primary_color` | `string` | Hex colour, e.g. `#16a34a` |
| `co2_factor` | `number` | CO₂ conversion factor in kg/kWh (default `0.233`) |
| `report_email_enabled` | `boolean` | Enable automated monthly sustainability report emails |
| `report_recipients` | `string[]` | Email addresses that receive the monthly report |

#### Logo validation

Uploaded logos must satisfy all of the following, otherwise the upload is rejected with **HTTP 400**:

| Rule | Requirement |
|---|---|
| Format | PNG or JPG |
| Size | Max 2 MB |
| Dimensions | Min 100 × 100 px |

#### GET /api/v1/cooperative/settings

Return the authenticated cooperative's branding and settings.

**Auth:** Bearer JWT required.

**200 response body**

```json
{
  "cooperative_id": "uuid",
  "logo_url": "https://<project>.supabase.co/storage/v1/object/public/cooperative-branding/coop-uuid/logo.png",
  "primary_color": "#16a34a",
  "co2_factor": 0.233,
  "report_email_enabled": true,
  "report_recipients": ["admin@coop.example"]
}
```

#### PATCH /api/v1/cooperative/settings

Update branding and settings. All fields are optional; only supplied fields are changed.

**Auth:** Bearer JWT required; the caller must be an admin of the cooperative.

**Request body**

| Field | Type | Description |
|---|---|---|
| `primary_color` | `string` | Hex colour (`#RRGGBB`) |
| `co2_factor` | `number` | Positive number (kg/kWh) |
| `report_email_enabled` | `boolean` | Toggle monthly report emails |
| `report_recipients` | `string[]` | Valid email addresses |

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Updated settings object |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...}, "formErrors": [] } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "You do not have access to this cooperative" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

#### POST /api/v1/cooperative/logo

Upload a cooperative logo to Supabase storage and store its URL in `cooperative_settings.logo_url`.

**Auth:** Bearer JWT required; the caller must be an admin of the cooperative.

**Request:** `multipart/form-data` with a single `file` field.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "logo_url": "https://…" }` |
| `400 Bad Request` | `{ "error": "Logo must be a PNG or JPG image" }`, `{ "error": "Logo must be 2 MB or smaller" }`, or `{ "error": "Logo must be at least 100x100 px" }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "You do not have access to this cooperative" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

The logo is displayed on the cooperative public profile page (`/cooperatives/[id]`). When `logo_url` is `null`, the default SolarProof logo is shown.

---

### GET /api/ws/readings

**Not implemented.** This route currently responds with `501 Not Implemented` JSON; it does not accept WebSocket upgrades or publish events. Real-time certificate alerts require a WebSocket-capable event service or an authorized Supabase Realtime subscription before the frontend can receive issuance, failure, and retirement notifications. The event source and payload contract must be defined before a client integration can be implemented. See [issue #11](https://github.com/katecatherinaa/solarproof/issues/11).

---

### GET /api/health

Liveness check used by uptime monitoring.

**No parameters.**

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "status": "ok", "ts": <unix-ms> }` |

---

### Cooperative invitations and roles

Cooperatives can have several operators. Each member has a role stored in `cooperative_members`:

| Role | Can do |
|---|---|
| `admin` | Everything: register meters, retire certificates, manage invitations |
| `viewer` | Read-only. `POST /api/meters` and certificate retirement return `403 FORBIDDEN` |

Operators created before invitations existed have no membership row and are treated as `admin`.

#### POST /api/cooperative/invite

Admin only. Body: `{ "email": "teammate@example.com", "role": "viewer" | "admin" }` (`role` defaults to `viewer`).
Creates a single-use invitation that **expires after 48 hours** and emails it (best-effort). Returns
`201 { id, email, role, expires_at, invite_url }`; `409` if a pending invitation for that email exists.

#### POST /api/cooperative/invite/accept

Public (the token is the credential). Body: `{ "token": "<from the link>", "password": "<min 8 chars>" }`.
Without a session this registers a new account for the invited email and links it to the cooperative;
with a session (e.g. an existing account using the invited email) the account is linked and `password` is not needed.
Returns `200 { cooperative_id, email, role, created_account }`. Errors: `404` unknown token, `409` already used,
`410` revoked or expired, `403` signed in with a different email.

#### GET /api/cooperative/invitations

Admin only. Returns `{ invitations: [{ id, email, role, status, expires_at, … }] }` where `status` is
`pending`, `accepted`, `revoked` or `expired`. Token hashes are never returned.

#### DELETE /api/cooperative/invitations/:id

Admin only. Revokes a pending invitation (`200 { id, status: "revoked" }`); `409` if it was already accepted.

The Settings page (`/settings`) provides a **Team access** section for sending, listing and revoking invitations.

---

## Rate Limits

Rate limits are enforced per client and per scope. Every limited response includes the standard `X-RateLimit-*` headers, and rejected requests additionally include `Retry-After`.

### Policies

| Scope | Applies to | Limit | Window |
|---|---|---|---|
| Per IP address | `POST /api/readings` | 10 requests | 60 seconds |
| Per IP address | `GET /api/verify` | 30 requests | 60 seconds |
| Per meter public key | Reading submissions (`POST /api/readings`, `POST /api/v1/readings`, `POST /api/v1/readings/batch`) | 60 requests | 60 seconds |

The per-IP and per-meter limits are independent: a request must satisfy both to succeed. Batch submissions count each contained reading against the submitting meter's public key.

### Sliding window

Limits use a **sliding window** rather than a fixed window. Each request is timestamped, and the counter reflects only requests made within the trailing window (e.g. the last 60 seconds). A client that stops sending requests regains capacity gradually as older requests age out of the window — there is no hard reset at a fixed clock boundary.

### Response headers

| Header | Description |
|---|---|
| `X-RateLimit-Limit` | Maximum number of requests permitted in the current window for the applicable scope |
| `X-RateLimit-Remaining` | Number of requests still available in the current window |
| `X-RateLimit-Reset` | Unix timestamp (seconds) at which the oldest counted request leaves the window and capacity is restored |
| `Retry-After` | Seconds the client must wait before retrying. Only present on `429` responses |

### Exceeding a limit

When a limit is exceeded the server responds with **HTTP 429 Too Many Requests** and does not process the request.

```http
HTTP/1.1 429 Too Many Requests
Content-Type: application/json
X-RateLimit-Limit: 10
X-RateLimit-Remaining: 0
X-RateLimit-Reset: 1745366460
Retry-After: 42

{ "error": "Rate limit exceeded" }
```

Clients should **back off until `Retry-After` seconds have elapsed** before retrying, and should honour `X-RateLimit-Remaining` to avoid hitting the limit again. Retrying earlier will continue to receive `429` responses.

---

## Status page, changelog, and deprecation policy

Integrators can track API changes and service health without watching the GitHub releases page.

### Status page

| Resource | URL |
|---|---|
| Status page | [`https://status.solarproof.app`](https://status.solarproof.app) |
| Uptime & incident history | [`https://status.solarproof.app/history`](https://status.solarproof.app/history) |

The status page shows current uptime for the API and the bridge service, plus the full incident history (outages, degraded performance, and post-incident notes). Subscribe to it for notifications when an incident is opened or resolved.

### Changelog

| Resource | URL |
|---|---|
| Changelog | [`https://docs.solarproof.app`](https://docs.solarproof.app) |
| RSS feed | [`https://docs.solarproof.app/changelog.xml`](https://docs.solarproof.app/changelog.xml) |

The changelog is **auto-generated from [`CHANGELOG.md`](../CHANGELOG.md)** on every release, so the published page and the RSS feed always match the repository. Add an RSS reader pointed at the feed URL above to receive changelog updates.

### API deprecation notices

API deprecations are announced **at least 90 days in advance**:

- Every deprecation is posted to the changelog (and therefore the RSS feed) with the affected endpoint, the replacement, and the planned removal date.
- Deprecated endpoints return a `Deprecation` header (RFC 8594) with the announcement date and a `Sunset` header (RFC 8594) with the planned removal date, plus a `Link` header pointing at the changelog entry.
- Deprecated endpoints continue to behave as documented until the sunset date; breaking changes are never introduced without a 90-day notice.

---

## Error format

All error responses follow this shape:
=======

```json
{ "error": "human-readable message" }
```

Validation errors from `POST /api/readings` return a Zod flatten structure:

```json
{
  "error": {
    "fieldErrors": { "kwh": ["Expected number, received string"] },
    "formErrors": []
  }
}
```

---

## Error codes

| HTTP Status | Cause |
|---|---|
| `400` | Missing or invalid request parameters |
| `401` | Ed25519 signature verification failed |
| `402` | Free-tier plan limit reached (meters or monthly readings) |
| `404` | Resource (meter or certificate) not found |
| `429` | Rate limit exceeded — see [Rate Limits](#rate-limits) |
| `500` | Upstream failure: Supabase write, Stellar anchor, or certificate mint |

---

## v1 API endpoints (`/api/v1/`)

All routes under `/api/v1/` are aliases of the corresponding unversioned routes and behave identically. The `/api/v1/` prefix is provided for forward-compatibility.

Base URL prefix: `/api/v1`

### Endpoint summary

Every `/api/v1/` route documented below (and present in [`openapi.yaml`](../openapi.yaml)) is listed here. "Auth" is the authentication required: **JWT** = `Authorization: Bearer <jwt>`, **None** = public, **Signature** = Ed25519 `signature_hex` in the request body.

| Method | Path | Auth | Description |
|---|---|---|---|
| `POST` | `/api/v1/auth/login` | None | Exchange email + password for a JWT |
| `POST` | `/api/v1/auth/logout` | JWT | Invalidate the current session token |
| `POST` | `/api/v1/auth/refresh` | JWT | Refresh an expiring JWT |
| `POST` | `/api/v1/auth/switch-cooperative` | JWT | Switch the active cooperative and issue a new JWT |
| `GET` | `/api/v1/meters` | JWT | List meters belonging to the authenticated cooperative |
| `POST` | `/api/v1/meters` | JWT | Register a new meter (returns one-time `api_key`) |
| `GET` | `/api/v1/meters/:id` | JWT | Get a single meter by ID |
| `DELETE` | `/api/v1/meters/:id` | JWT | Deregister a meter |
| `POST` | `/api/v1/meters/:id/revoke` | JWT | Revoke a meter's API key and issue a new one |
| `POST` | `/api/v1/readings` | Signature | Submit a signed meter reading (alias of `POST /api/readings`) |
| `POST` | `/api/v1/readings/batch` | Signature | Submit multiple signed meter readings in one request |
| `GET` | `/api/v1/certificates` | None | List energy certificates with cursor pagination |
| `POST` | `/api/v1/certificates/:id/retire` | JWT | Permanently retire (burn) a certificate |
| `GET` | `/api/v1/certificates/:id/irec-export` | JWT | Export a certificate in I-REC(E) issuance format |
| `POST` | `/api/v1/certificates/:id/transfer` | JWT | Transfer a certificate to another cooperative |
| `GET` | `/api/v1/verify` | None | Verify a certificate by UUID or 64-char hex hash |
| `GET` | `/api/v1/verify/:id` | None | Path-param form of certificate verification |
| `GET` | `/api/v1/marketplace/listings` | None | List certificates available for OTC transfer |
| `POST` | `/api/v1/marketplace/listings` | JWT | Create a listing for a certificate |
| `DELETE` | `/api/v1/marketplace/listings/:id` | JWT | Cancel an open listing |
| `POST` | `/api/v1/marketplace/listings/:id/buy` | JWT | Initiate a transfer for a listed certificate |
| `GET` | `/api/v1/cooperative/me` | JWT | Return the authenticated user's cooperative profile |
| `GET` | `/api/v1/cooperative/stats` | JWT | Aggregated energy and certificate statistics |
| `GET` | `/api/v1/cooperatives/:id` | None | Public cooperative profile (no PII) |
| `GET` | `/api/v1/notifications` | JWT | List notifications for the authenticated user |
| `POST` | `/api/v1/notifications` | JWT | Mark notifications as read / update notification state |
| `GET` | `/api/v1/governance` | JWT | List governance proposals for the cooperative |
| `POST` | `/api/v1/governance` | JWT | Create a new governance proposal |
| `POST` | `/api/v1/governance/:id/vote` | JWT | Cast a vote on an active proposal |
| `GET` | `/api/v1/audit-log` | JWT | Return the structured audit log for the cooperative |
| `GET` | `/api/v1/jobs/:id` | JWT | Poll the status of a long-running background job |
| `GET` | `/api/v1/webhooks` | JWT | List registered webhook endpoints |
| `POST` | `/api/v1/webhooks` | JWT | Register a new webhook endpoint |
| `GET` | `/api/v1/health` | None | Liveness check (alias of `GET /api/health`) |

---

### Authentication (JWT)

Most `/api/v1/` routes (meters, certificates, cooperative, governance) require a **Bearer JWT** issued at login.

```
Authorization: Bearer <jwt>
```

Obtain a JWT via `POST /api/v1/auth/login`.

---

### POST /api/v1/auth/login

Exchange email + password for a JWT.

**Request body**

| Field | Type | Description |
|---|---|---|
| `email` | `string` | Operator email address |
| `password` | `string` | Account password |

**Example request**

```http
POST /api/v1/auth/login
Content-Type: application/json

{
  "email": "admin@coop.example",
  "password": "s3cr3t!"
}
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "access_token": "<jwt>", "token_type": "Bearer", "expires_in": 3600 }` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...}, "formErrors": [] } }` |
| `401 Unauthorized` | `{ "error": "Invalid credentials" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### POST /api/v1/auth/logout

Invalidate the current session token. Requires a valid Bearer JWT.

**Example request**

```http
POST /api/v1/auth/logout
Authorization: Bearer <jwt>
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "message": "Logged out" }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |

---

### POST /api/v1/auth/switch-cooperative

Switch the active cooperative for an account that holds roles in more than one cooperative (issue #783). Issues a new JWT whose `cooperative_id` claim is set to the requested cooperative, so all subsequent data views are scoped to it.

**Auth:** Bearer JWT required.

**Request body**

| Field | Type | Description |
|---|---|---|
| `cooperative_id` | `string` (UUID) | Cooperative to switch to; the user must hold a role in it |

**Example request**

```http
POST /api/v1/auth/switch-cooperative
Authorization: Bearer <jwt>
Content-Type: application/json

{ "cooperative_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890" }
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "access_token": "<new-jwt>", "token_type": "Bearer", "expires_in": 3600, "cooperative": { "id": "uuid", "name": "Sunshine Coop" } }` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...}, "formErrors": [] } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "You do not have access to this cooperative" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### POST /api/v1/auth/refresh

Refresh an expiring JWT.

**Example request**

```http
POST /api/v1/auth/refresh
Authorization: Bearer <expired-or-near-expiry-jwt>
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "access_token": "<new-jwt>", "expires_in": 3600 }` |
| `401 Unauthorized` | `{ "error": "Invalid or expired token" }` |

---

### GET /api/v1/meters

List all meters belonging to the authenticated cooperative.

**Auth:** Bearer JWT required.

**Example request**

```http
GET /api/v1/meters
Authorization: Bearer <jwt>
```

**200 response body**

```json
[
  {
    "id": "f47ac10b-58cc-4372-a567-0e02b2c3d479",
    "name": "Roof Panel A",
    "serial_number": "METER-001",
    "pubkey_hex": "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
    "active": true,
    "created_at": "2026-01-15T10:00:00.000Z",
    "cooperative_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
    "meter_group": "rooftop",
    "tags": ["phase-1", "south-facing"]
  }
]
```

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Array of meter objects |
| `401 Unauthorized` | Missing or invalid JWT |
| `500 Internal Server Error` | Database error |

---

### POST /api/v1/meters

Register a new meter for the authenticated cooperative.

**Auth:** Bearer JWT required, **admin** role (viewers receive `403 FORBIDDEN`).

**Request body**

| Field | Type | Required | Description |
|---|---|---|---|
| `name` | `string` | ✅ | Human-readable label (max 128 chars) |
| `serial_number` | `string` | ✅ | Unique device serial number (max 64 chars) |
| `pubkey_hex` | `string` | ✅ | Ed25519 public key — exactly 64 hex chars (32 bytes) |
| `meter_group` | `string` | ✗ | Logical group label (max 64 chars) |
| `tags` | `string[]` | ✗ | Array of tag strings (each max 32 chars) |
| `energy_type` | `string` | ✗ | Energy source for certificates minted from this meter: `solar` (default), `wind`, `hydro`, or `biomass` (issue #854) |

> **Note:** Individual accounts are limited to 1 meter. Cooperative accounts may register unlimited meters on the `paid` plan; cooperatives on the `free` plan are limited to 1 meter and 100 readings per month (see [Billing & subscriptions](#billing--subscriptions)).

**Example request**

```http
POST /api/v1/meters
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "name": "Roof Panel A",
  "serial_number": "METER-001",
  "pubkey_hex": "aabbccddeeff00112233445566778899aabbccddeeff00112233445566778899",
  "meter_group": "rooftop",
  "tags": ["phase-1", "south-facing"],
  "energy_type": "solar"
}
```

**Responses**

| Status | Meaning | Body |
|---|---|---|
| `201 Created` | Meter registered | Full meter object including one-time `api_key` |
| `400 Bad Request` | Validation failed | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | Invalid JWT | `{ "error": "Unauthorized" }` |
| `402 Payment Required` | Free-tier meter limit reached | `{ "error": "Plan limit reached" }` |
| `403 Forbidden` | Individual account meter limit reached | `{ "error": "Individual accounts are limited to 1 meter…" }` |
| `404 Not Found` | Cooperative record missing | `{ "error": "Cooperative not found" }` |
| `409 Conflict` | Public key already registered | `{ "error": "A meter with this public key already exists" }` |
| `500 Internal Server Error` | Database error | `{ "error": "<message>" }` |

> **Important:** The `api_key` field (`mk_…`) in the 201 response is shown exactly once. Store it securely; it cannot be retrieved again.

---

### GET /api/v1/meters/:id

Get a single meter by ID.

**Auth:** Bearer JWT required.

**Path parameter:** `id` — meter UUID.

**Example request**

```http
GET /api/v1/meters/f47ac10b-58cc-4372-a567-0e02b2c3d479
Authorization: Bearer <jwt>
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Meter object |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Meter not found" }` |

---

### DELETE /api/v1/meters/:id

Delete (deregister) a meter. Does not delete associated reading history.

**Auth:** Bearer JWT required.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "success": true }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Meter not found" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### POST /api/v1/meters/:id/revoke

Revoke a meter's API key, generating and returning a new one.

**Auth:** Bearer JWT required.

**Example request**

```http
POST /api/v1/meters/f47ac10b-58cc-4372-a567-0e02b2c3d479/revoke
Authorization: Bearer <jwt>
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "api_key": "mk_<new-hex>" }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Meter not found" }` |

---

### POST /api/v1/readings

Submit a signed meter reading. Identical to `POST /api/readings` — see [that endpoint](#post-apireadings) for the full specification.

---

### POST /api/v1/readings/batch

Submit multiple signed meter readings in a single request.

**Auth:** No bearer token; each reading includes its own `signature_hex`.

**Request body**

```json
{
  "readings": [
    {
      "meter_id": "uuid",
      "kwh": 12.5,
      "timestamp": 1745366400,
      "signature_hex": "4b3e...f09a"
    },
    {
      "meter_id": "uuid",
      "kwh": 8.2,
      "timestamp": 1745370000,
      "signature_hex": "9c1a...b72e"
    }
  ]
}
```

**Responses**

| Status | Meaning | Body |
|---|---|---|
| `207 Multi-Status` | Batch processed (some may have failed) | `{ "results": [ { "index": 0, "status": 201, "data": {...} }, { "index": 1, "status": 401, "error": "..." } ] }` |
| `400 Bad Request` | Top-level schema invalid | `{ "error": { "fieldErrors": {...} } }` |

---

### GET /api/v1/certificates

List energy certificates with cursor-based pagination.

**Auth:** Not required (public endpoint).

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | `integer` | `20` | Page size (max 100) |
| `cursor` | `string` | — | ISO timestamp of `issued_at` from previous page's `next_cursor` |
| `q` | `string` | — | Prefix search on certificate ID or meter ID |
| `status` | `"active"` \| `"retired"` | — | Filter by retirement status |
| `energy_type` | `"solar"` \| `"wind"` \| `"hydro"` \| `"biomass"` | — | Filter by energy type (issue #854) |
| `date_from` | ISO date | — | Inclusive lower bound on `issued_at` |
| `date_to` | ISO date | — | Inclusive upper bound on `issued_at` |

**Example request**

```http
GET /api/v1/certificates?limit=10&status=active&energy_type=hydro&date_from=2026-01-01
```

**200 response body**

```json
{
  "data": [
    {
      "id": "cert-uuid",
      "kwh": 12.5,
      "issued_at": "2026-04-23T10:00:00.000Z",
      "expires_at": "2027-04-23T10:00:00.000Z",
      "expired": false,
      "retired": false,
      "retired_at": null,
      "retired_by": null,
      "energy_type": "solar",
      "gs1_link": "https://id.gs1.org/01/09506000134352/21/cert-uuid",
      "mint_tx_hash": "stellar-tx-hash",
      "meter_id": "meter-uuid"
    }
  ],
  "next_cursor": "2026-04-22T08:00:00.000Z",
  "total": 142
}
```

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Certificate page |
| `400 Bad Request` | Invalid query params |
| `500 Internal Server Error` | Database error |

---

### POST /api/v1/certificates/:id/retire

Permanently retire (burn) a certificate.

**Auth:** Bearer JWT required, **admin** role (viewers receive `403`; certificates of other cooperatives return `404`).

**Path parameter:** `id` — certificate UUID.

**Example request**

```http
POST /api/v1/certificates/cert-uuid/retire
Authorization: Bearer <jwt>
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "success": true, "retired_at": "<iso-timestamp>" }` |
| `400 Bad Request` | `{ "error": "Certificate already retired" }` or `{ "error": "Certificate expired on <iso-timestamp> and cannot be retired" }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "Insufficient permissions…", "code": "FORBIDDEN" }` (viewer role) |
| `404 Not Found` | `{ "error": "Certificate not found" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

> **Warning:** Retirement is irreversible. The certificate token is burned on-chain.

> **Expiry (issue #784):** Certificates may carry an `expires_at` timestamp. Retirement of a certificate whose `expires_at` is in the past is rejected with `400 Bad Request` and the descriptive error shown above. Certificates with `expires_at: null` never expire.

---

### GET /api/v1/certificates/:id/irec-export

Export a certificate in I-REC(E) issuance request format (JSON).

**Auth:** Bearer JWT required.

**Example request**

```http
GET /api/v1/certificates/cert-uuid/irec-export
Authorization: Bearer <jwt>
```

**200 response body**

```json
{
  "deviceId": "meter-uuid",
  "productionStart": "2026-04-23T00:00:00.000Z",
  "productionEnd": "2026-04-23T23:59:59.000Z",
  "volume": 0.0000125,
  "energyType": "solar",
  "validityPeriod": {
    "start": "2026-04-23T00:00:00.000Z",
    "end": "2027-04-23T00:00:00.000Z"
  },
  "mrvDocumentUrl": "https://solarproof.vercel.app/verify?id=cert-uuid"
}
```

`validityPeriod.end` is derived from the certificate's `expires_at`; it is `null` when the certificate has no expiry. `energyType` is the certificate's `energy_type` (`solar`, `wind`, `hydro`, or `biomass`) and is forwarded to EAC issuance by the I-REC bridge (issue #854).

**Responses**

| Status | Body |
|---|---|
| `200 OK` | I-REC payload object |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Certificate not found" }` |

---

### POST /api/v1/certificates/:id/transfer

Transfer a certificate to another cooperative.

**Auth:** Bearer JWT required.

**Request body**

| Field | Type | Description |
|---|---|---|
| `recipient_cooperative_id` | `string` (UUID) | Destination cooperative |

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "success": true }` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Certificate not found" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/verify

Identical to `GET /api/verify` — see [that endpoint](#get-apiverify). Also available at `GET /api/v1/verify/:id` (path-param form).

The path-param form accepts the same identifier formats as the query-param form: a certificate UUID or a 64-char hex reading/anchor/mint transaction hash.

**Example request**

```http
GET /api/v1/verify/4b3e8c1a2d5f60718293a4b5c6d7e8f90a1b2c3d4e5f60718293a4b5c6d7e8f9
```

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Certificate found — returns chain of custody |
| `404 Not Found` | No certificate matches the given `id` (including unknown transaction hashes) |

---

## Marketplace (OTC transfers)

The `/marketplace` page lets cooperatives list certificates for peer-to-peer (OTC) transfer. Listings are stored **off-chain**; the actual ownership change is performed by the existing `POST /api/v1/certificates/:id/transfer` endpoint, and each transfer is recorded in `transfer_history`.

> **Scope (v1):** Escrow and payment settlement are **out of scope**. Buyers and sellers settle payment manually off-platform. The marketplace only advertises listings and initiates the on-chain transfer.

### GET /api/v1/marketplace/listings

List certificates currently available for transfer.

**Auth:** Not required (public endpoint).

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | `integer` | `20` | Page size (max 100) |
| `cursor` | `string` | — | Pagination cursor from previous response |
| `cooperative_id` | `string` (UUID) | — | Filter by seller cooperative |

**Example request**

```http
GET /api/v1/marketplace/listings?limit=10
```

**200 response body**

```json
{
  "data": [
    {
      "id": "listing-uuid",
      "certificate_id": "cert-uuid",
      "seller_cooperative_id": "coop-uuid",
      "seller_name": "Sunshine Coop",
      "kwh": 12.5,
      "asking_price": 25.0,
      "currency": "EUR",
      "status": "open",
      "created_at": "2026-04-23T10:00:00.000Z"
    }
  ],
  "next_cursor": "2026-04-22T08:00:00.000Z"
}
```

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Listing page |
| `400 Bad Request` | Invalid query params |
| `500 Internal Server Error` | Database error |

---

### POST /api/v1/marketplace/listings

Create a listing for one of the authenticated cooperative's certificates.

**Auth:** Bearer JWT required. The certificate must belong to the caller's cooperative.

**Request body**

| Field | Type | Required | Description |
|---|---|---|---|
| `certificate_id` | `string` (UUID) | ✅ | Certificate to list |
| `asking_price` | `number` | ✅ | Asking price (positive, off-chain) |
| `currency` | `string` | ✗ | Currency code (default `EUR`) |

**Example request**

```http
POST /api/v1/marketplace/listings
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "certificate_id": "cert-uuid",
  "asking_price": 25.0,
  "currency": "EUR"
}
```

**Responses**

| Status | Body |
|---|---|
| `201 Created` | Listing object |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Certificate not found" }` |
| `409 Conflict` | `{ "error": "Certificate already listed" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### DELETE /api/v1/marketplace/listings/:id

Cancel an open listing. Only the seller cooperative may cancel.

**Auth:** Bearer JWT required.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "success": true }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `403 Forbidden` | `{ "error": "Not the listing owner" }` |
| `404 Not Found` | `{ "error": "Listing not found" }` |

---

### POST /api/v1/marketplace/listings/:id/buy

Initiate a transfer for a listed certificate. This is a thin wrapper around `POST /api/v1/certificates/:id/transfer`; the resulting transfer is recorded in `transfer_history` and the listing is marked `sold`.

**Auth:** Bearer JWT required.

**Request body**

| Field | Type | Required | Description |
|---|---|---|---|
| `recipient_cooperative_id` | `string` (UUID) | ✅ | Buyer cooperative (must match the caller) |

**Example request**

```http
POST /api/v1/marketplace/listings/listing-uuid/buy
Authorization: Bearer <jwt>
Content-Type: application/json

{ "recipient_cooperative_id": "buyer-coop-uuid" }
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "success": true, "transfer_id": "uuid" }` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Listing not found" }` |
| `409 Conflict` | `{ "error": "Listing is no longer open" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

> **Note:** Payment is settled manually between the parties. No escrow or funds movement occurs through the API in v1.

---

### GET /api/v1/cooperative/me

Return the authenticated user's cooperative profile.

**Auth:** Bearer JWT required.

**Example request**

```http
GET /api/v1/cooperative/me
Authorization: Bearer <jwt>
```

**200 response body**

```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "name": "Sunshine Coop",
  "account_type": "cooperative",
  "admin_address": "GABC...XYZ",
  "suspended": false,
  "plan": "free",
  "created_at": "2026-01-01T00:00:00.000Z",
  "memberships": [
    { "cooperative_id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890", "name": "Sunshine Coop", "role": "admin" },
    { "cooperative_id": "b2c3d4e5-f6a7-8901-bcde-f12345678901", "name": "Windy Coop", "role": "operator" }
  ]
}
```

`memberships` lists every cooperative the authenticated user can access and is used to populate the cooperative switcher in the navbar (issue #783). Switch the active cooperative with `POST /api/v1/auth/switch-cooperative`.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Cooperative object |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/cooperatives/:id

Return the **public** cooperative profile used by the `/cooperatives/[id]` page. This endpoint is public and exposes no PII — `admin_address`, operator emails, and other private fields are never included.

**Auth:** Not required (public endpoint).

**Path parameter:** `id` — cooperative UUID.

**Example request**

```http
GET /api/v1/cooperatives/a1b2c3d4-e5f6-7890-abcd-ef1234567890
```

**200 response body**

```json
{
  "id": "a1b2c3d4-e5f6-7890-abcd-ef1234567890",
  "name": "Sunshine Coop",
  "location": "Lisbon, Portugal",
  "total_kwh_produced": 4210.5,
  "active_meters": 5,
  "certificates_issued": 4210,
  "created_at": "2026-01-01T00:00:00.000Z",
  "logo_url": "https://<project>.supabase.co/storage/v1/object/public/cooperative-branding/coop-uuid/logo.png",
  "primary_color": "#16a34a"
}
```

`logo_url` is `null` when the cooperative has not uploaded a logo; clients should fall back to the default SolarProof logo. `primary_color` is `null` when unset.

> **Privacy:** The public profile intentionally omits `admin_address`, operator email addresses, and any other personally identifiable information.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Public cooperative profile object |
| `404 Not Found` | `{ "error": "Cooperative not found" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/notifications

List notifications for the authenticated user (e.g. certificate issuance, retirement, and governance events).

**Auth:** Bearer JWT required.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | `integer` | `20` | Page size (max 100) |
| `cursor` | `string` | — | Pagination cursor from previous response |
| `unread_only` | `boolean` | `false` | Return only unread notifications |

**Example request**

```http
GET /api/v1/notifications?limit=10&unread_only=true
Authorization: Bearer <jwt>
```

**200 response body**

```json
{
  "data": [
    {
      "id": "notif-uuid",
      "type": "certificate.retired",
      "title": "Certificate retired",
      "body": "Certificate cert-uuid was retired by Acme Corp.",
      "read": false,
      "created_at": "2026-04-23T10:00:00.000Z"
    }
  ],
  "next_cursor": "2026-04-22T08:00:00.000Z",
  "unread_count": 3
}
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Notification page |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### POST /api/v1/notifications

Mark one or more notifications as read.

**Auth:** Bearer JWT required.

**Request body**

| Field | Type | Required | Description |
|---|---|---|---|
| `ids` | `string[]` (UUID) | ✅ | Notification IDs to mark as read |
| `read` | `boolean` | ✗ | Target read state (default `true`) |

**Example request**

```http
POST /api/v1/notifications
Authorization: Bearer <jwt>
Content-Type: application/json

{ "ids": ["notif-uuid"], "read": true }
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "updated": 1 }` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Notification not found" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/cooperative/stats

Return aggregated energy and certificate statistics for the authenticated cooperative.

**Auth:** Bearer JWT required.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `date_from` | ISO datetime | 30 days ago | Range start |
| `date_to` | ISO datetime | now | Range end |
| `granularity` | `"day"` \| `"month"` \| `"year"` | `"day"` | Trend bucket size |

**Example request**

```http
GET /api/v1/cooperative/stats?granularity=month&date_from=2026-01-01T00:00:00.000Z
Authorization: Bearer <jwt>
```

**200 response body**

```json
{
  "summary": {
    "total_kwh": 4210.5,
    "certificates_issued": 4210,
    "certificates_retired": 300,
    "active_meters": 5
  },
  "trends": [
    { "period": "2026-01", "kwh": 1200.0, "certs_issued": 1200, "certs_retired": 80 }
  ],
  "meter_stats": [
    { "meter_id": "uuid", "name": "Roof Panel A", "kwh": 840.0, "readings_count": 168 }
  ],
  "range": {
    "start": "2026-01-01T00:00:00.000Z",
    "end": "2026-10-19T00:00:00.000Z",
    "granularity": "month"
  }
}
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Stats object |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/governance

List governance proposals for the authenticated cooperative.

**Auth:** Bearer JWT required.

**Example request**

```http
GET /api/v1/governance
Authorization: Bearer <jwt>
```

**200 response body**

```json
[
  {
    "id": "prop-uuid",
    "title": "Reduce platform fee to 1%",
    "description": "Proposal to lower the cooperative fee...",
    "status": "active",
    "ends_at": "2026-10-26T00:00:00.000Z",
    "created_at": "2026-10-19T00:00:00.000Z",
    "tally": { "for": 12, "against": 3, "abstain": 1 }
  }
]
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Array of proposal objects |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### POST /api/v1/governance

Create a new governance proposal.

**Auth:** Bearer JWT required.

**Request body**

| Field | Type | Required | Description |
|---|---|---|---|
| `title` | `string` | ✅ | Proposal title (max 120 chars) |
| `description` | `string` | ✅ | Full description (max 2000 chars) |
| `action` | `string` | ✗ | Machine-readable action identifier (max 200 chars) |
| `days` | `integer` | ✗ | Voting period in days (1–30, default 7) |

**Example request**

```http
POST /api/v1/governance
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "title": "Reduce platform fee to 1%",
  "description": "We propose lowering the cooperative fee from 2% to 1% of minted certificates.",
  "days": 14
}
```

**Responses**

| Status | Body |
|---|---|
| `201 Created` | Proposal object |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### POST /api/v1/governance/:id/vote

Cast a vote on an active proposal.

**Auth:** Bearer JWT required.

**Path parameter:** `id` — proposal UUID.

**Request body**

| Field | Type | Description |
|---|---|---|
| `choice` | `"for"` \| `"against"` \| `"abstain"` | Your vote |

**Example request**

```http
POST /api/v1/governance/prop-uuid/vote
Authorization: Bearer <jwt>
Content-Type: application/json

{ "choice": "for" }
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | `{ "message": "Vote recorded successfully" }` |
| `400 Bad Request` | `{ "error": "Voting is closed for this proposal" }` or validation error |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Proposal not found" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/audit-log

Return the structured audit log for the authenticated cooperative.

**Auth:** Bearer JWT required.

**Query parameters**

| Parameter | Type | Description |
|---|---|---|
| `limit` | `integer` | Page size (max 100, default 20) |
| `cursor` | `string` | Pagination cursor from previous response |
| `event_type` | `string` | Filter by event type (e.g. `reading.anchored`, `certificate.retired`) |

**Example request**

```http
GET /api/v1/audit-log?limit=10&event_type=certificate.retired
Authorization: Bearer <jwt>
```

**200 response body**

```json
{
  "data": [
    {
      "id": "log-uuid",
      "event_type": "certificate.retired",
      "actor_id": "user-uuid",
      "resource_id": "cert-uuid",
      "meta": {},
      "created_at": "2026-04-23T10:00:00.000Z"
    }
  ],
  "next_cursor": "2026-04-22T08:00:00.000Z"
}
```

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Audit log page |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/jobs/:id

Poll the status of a long-running background job (e.g. a batch reading import).

**Auth:** Bearer JWT required.

**Path parameter:** `id` — job UUID.

**200 response body**

```json
{
  "id": "job-uuid",
  "status": "completed",
  "progress": 100,
  "result": { "processed": 50, "failed": 0 },
  "created_at": "2026-04-23T10:00:00.000Z",
  "completed_at": "2026-04-23T10:00:05.000Z"
}
```

**Job statuses:** `pending` · `running` · `completed` · `failed`

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Job status object |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `404 Not Found` | `{ "error": "Job not found" }` |

---

### GET /api/v1/webhooks

List registered webhook endpoints for the authenticated cooperative.

**Auth:** Bearer JWT required.

**Responses**

| Status | Body |
|---|---|
| `200 OK` | Array of webhook objects |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |

---

### POST /api/v1/webhooks

Register a new webhook endpoint to receive reading and certificate events.

**Auth:** Bearer JWT required.

**Request body**

| Field | Type | Description |
|---|---|---|
| `url` | `string` | HTTPS endpoint to receive POST events |
| `events` | `string[]` | Event types to subscribe to (e.g. `["reading.anchored", "certificate.minted", "certificate.retired"]`) |
| `secret` | `string` | HMAC-SHA256 signing secret for payload verification |

**Example request**

```http
POST /api/v1/webhooks
Authorization: Bearer <jwt>
Content-Type: application/json

{
  "url": "https://your-system.example/webhooks/solar",
  "events": ["reading.anchored", "certificate.retired"],
  "secret": "whsec_your-secret-here"
}
```

**Responses**

| Status | Body |
|---|---|
| `201 Created` | Webhook object with `id` |
| `400 Bad Request` | `{ "error": { "fieldErrors": {...} } }` |
| `401 Unauthorized` | `{ "error": "Unauthorized" }` |
| `500 Internal Server Error` | `{ "error": "<message>" }` |

---

### GET /api/v1/health

Liveness check. Identical to `GET /api/health`.

**No parameters. No auth required.**

```json
{ "status": "ok", "ts": 1745366400000 }
```

---

## Admin endpoints

### GET /api/admin/operators

List platform operators with cursor-based pagination (issue #882). Results are ordered by `created_at` descending and backed by a database index on `cooperatives.created_at`.

**Auth:** Admin session required.

**Query parameters**

| Parameter | Type | Default | Description |
|---|---|---|---|
| `limit` | `integer` | `20` | Page size (max 100) |
| `cursor` | `string` | — | Opaque cursor from the previous page's `next_cursor` |

**Example request**

```http
GET /api/admin/operators?limit=20
```

**200 response body**

```json
{
  "data": [
    {
      "id": "coop-uuid",
      "name": "Sunshine Coop",
      "account_type": "cooperative",
      "suspended": false,
      "created_at": "2026-04-23T10:00:00.000Z"
    }
  ],
  "next_cursor": "2026-04-22T08:00:00.000Z",
  "total": 142
}
```

`next_cursor` is `null` when there are no further pages. Pass it back as the `cursor` query parameter to fetch the next page. `total` is the total number of operators matching the query, independent of pagination.

**Responses**

| Status | Meaning |
|---|---|
| `200 OK` | Operator page |
| `400 Bad Request` | Invalid query params (`{ "error": string }`) |
| `401 Unauthorized` | Missing or invalid admin session |
| `500 Internal Server Error` | Database error |

---

## Postman / Insomnia collection

A collection is available at [`docs/solarproof-api-v1.postman_collection.json`](./solarproof-api-v1.postman_collection.json) and can be imported directly into Postman or Insomnia. Set the `baseUrl` collection variable to your target environment (`https://solarproof.vercel.app` for production, `http://localhost:3000` for local).

---

## Bridge API Postman collection

The bridge microservice has its own Postman collection covering all of its endpoints: [`docs/bridge-api.postman_collection.json`](./bridge-api.postman_collection.json).

### Importing

1. Open Postman and click **Import**.
2. Select `docs/bridge-api.postman_collection.json` (or drag the file into the Postman window).
3. The collection and its environments are imported in one step.

### Selecting an environment

The collection ships with two environments:

| Environment | Use for |
|---|---|
| `Bridge — Testnet` | Manual testing against Stellar testnet |
| `Bridge — Staging` | Manual testing against the staging deployment |

Pick the environment from the environment selector in the top-right corner of Postman before sending requests.

### Required variables

Set the following variables in the selected environment (or in the collection variables for a quick local run):

| Variable | Description |
|---|---|
| `bridgeBaseUrl` | Base URL of the bridge service (e.g. `http://localhost:8080` locally) |
| `stellarNetwork` | Stellar network passphrase target (`testnet` or `staging`) |
| `bridgeApiKey` | API key/token accepted by the bridge service, if required |
| `sourceAccount` | Stellar account used as the transaction source |
| `destinationAccount` | Stellar account receiving bridged assets |
| `assetCode` / `assetIssuer` | Asset to bridge |
| `amount` | Amount to bridge in the asset's base units |

Once the variables are set, requests can be sent individually or run as a folder to exercise the full bridge flow.
