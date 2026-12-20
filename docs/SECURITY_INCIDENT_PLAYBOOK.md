# Security Incident Response Playbook — Contract Compromise

This playbook covers response to a suspected or confirmed compromise of SolarProof's Soroban smart contracts or the minter key.

---

## 1. Severity Levels

| Level | Condition | Response Time |
|-------|-----------|--------------|
| P0 | Minter key leaked / unauthorized minting in progress | Immediate (< 1 hour) |
| P1 | Contract upgrade key compromised or suspicious admin call | < 4 hours |
| P2 | Suspected unauthorized anchor write or governance manipulation | < 24 hours |
| P3 | Anomaly detected, impact unclear | < 48 hours |

---

## 2. Detection Sources

- Stellar Explorer transaction alerts on contract addresses
- Supabase log anomalies (unexpected `minted=true` without a valid reading)
- Automated monitoring on `NEXT_PUBLIC_ENERGY_TOKEN_ID` / `NEXT_PUBLIC_AUDIT_REGISTRY_ID`
- GitHub Actions deploy log review
- Community or external reporter via [GitHub Security Advisory](../../security/advisories/new)

---

## 3. Immediate Containment (P0 / P1)

### 3.1 Freeze new deployments

1. Disable the **Deploy Contracts** GitHub Actions workflow:
   - Go to **Actions → Deploy Contracts → ⋯ → Disable workflow**
2. Revoke `DEPLOYER_SECRET_KEY` in GitHub secrets immediately.

### 3.2 Rotate the minter key

```bash
# Generate a replacement minter keypair
stellar keys generate minter-replacement --network mainnet

# Update the on-chain admin via the energy_token contract
stellar contract invoke \
  --id $NEXT_PUBLIC_ENERGY_TOKEN_ID \
  --source <ADMIN_SECRET> \
  --network mainnet \
  -- set_minter --minter <NEW_MINTER_ADDRESS>
```

3. Update `MINTER_SECRET_KEY` in Vercel environment variables and redeploy.

### 3.3 Pause minting in the API

Set the environment variable `MINT_PAUSED=true` in Vercel and redeploy. The readings API checks this flag and returns `503` for mint requests without rejecting anchoring.

---

## 4. Investigation

1. **Export transaction history** for all three contract addresses from the Stellar Horizon API:
   ```bash
   curl "https://horizon.stellar.org/accounts/<CONTRACT_ID>/transactions?limit=200&order=desc"
   ```
2. Identify the first suspicious transaction (unexpected `invoke_contract`, large mint, or unauthorized `set_admin`).
3. Cross-reference with `readings` and `certificates` tables in Supabase to find corresponding records.
4. Capture the full chain: ledger sequence → operation → source account → signing key.

---

## 5. Communication

| Audience | Channel | Timing |
|----------|---------|--------|
| Internal team | Private Slack / Signal | Within 30 min of P0 confirmation |
| Affected cooperatives | Direct email via admin_address on record | Within 2 hours |
| Public disclosure | GitHub Security Advisory (limited details until patched) | After fix is deployed |
| Stellar community | [Stellar Developer Discord](https://discord.gg/stellar) | If Stellar-network-level issue suspected |

Do **not** post key material, exploit details, or transaction IDs in public channels before the fix is deployed.

---

## 6. Recovery

1. **Deploy patched contracts** using the mainnet-gated workflow (requires approver sign-off — see `deploy-contracts.yml`).
2. **Re-initialize contracts** with new admin/minter addresses if keys were rotated.
3. **Audit minted certificates**: query `certificates` table for all records created during the incident window and mark suspect ones `retired=true` with a note.
4. **Re-enable** the deploy workflow and `MINT_PAUSED` flag after verification.

---

## 7. Post-Incident Review

Complete within 5 business days of resolution:

- [ ] Root cause identified and documented
- [ ] Timeline of events written up
- [ ] Affected records in Supabase audited and corrected
- [ ] Monitoring/alerting improved to detect same class of issue earlier
- [ ] `SECURITY.md` updated if scope changes
- [ ] CVE filed if applicable

---

## 8. Internal-Service Authentication Threats

The zero-trust boundary between the Next.js API and the internal bridge service is enforced by a shared secret (`BRIDGE_SHARED_SECRET`) plus a request signature. The following threats are in scope for this playbook.

### 8.1 Threat summary

| Threat | Description | Severity |
|--------|-------------|----------|
| Shared-secret leakage | `BRIDGE_SHARED_SECRET` exposed via logs, CI output, or a compromised environment | P0 |
| Replay attack | A captured, validly signed bridge request is re-submitted to trigger duplicate anchoring/minting | P1 |
| Rotation gap | Secret rotated on one side only, or old secret left valid, allowing continued use of a leaked value | P1 |
| Signature downgrade | Requests accepted without a signature or with a weak/absent timestamp check | P1 |

### 8.2 Detection

- Alert on bridge requests whose signature timestamp is outside the accepted skew window (default ±5 min).
- Alert on duplicate `(request_id, nonce)` pairs or repeated idempotency keys within the replay window.
- Alert on bridge 401/403 spikes, or on successful bridge calls originating from unexpected source IPs/regions.
- Monitor for `BRIDGE_SHARED_SECRET` appearing in application logs, error traces, or GitHub Actions output (secret-scanning + log grep).
- Alert when the bridge and API report different secret versions/fingerprints during the handshake.

### 8.3 Immediate response

1. **Rotate the shared secret** on both sides in a single coordinated change:
   - Generate a new high-entropy value (≥32 bytes) and store it in Vercel and the bridge's secret store.
   - Deploy the bridge first (accepting old + new during a short overlap), then the API, then retire the old secret.
2. **Invalidate replay state**: flush the nonce/idempotency cache for the affected window so replayed requests cannot be silently accepted.
3. **Block the source**: if a specific caller is implicated, deny it at the bridge ingress and review its recent requests.
4. **Assess impact**: query `certificates` and `readings` for records created via bridge calls during the exposure window and mark suspect records `retired=true` with a note.

### 8.4 Recovery and hardening

- Confirm both services report the same secret fingerprint before re-enabling traffic.
- Enforce timestamp + nonce validation and reject unsigned requests at the bridge.
- Add automated rotation with a documented schedule and a canary check that fails closed if the two sides disagree.
- Ensure the secret is never logged; redact it in error handlers and CI output.

---

## 9. Content-Security-Policy (CSP) Violation Triage

The app sends every CSP violation to `/api/csp-report` (and, when configured, to Sentry). CSP violations are noisy by nature — most are benign third-party script additions — so triage before escalating.

### 9.1 Where reports land

| Source | Location | Notes |
|--------|----------|-------|
| Violation endpoint | `POST /api/csp-report` | Accepts both `application/csp-report` (legacy) and `application/reports+json` (Reporting API). Logs a structured record and forwards to Sentry. |
| Sentry | Issue stream filtered by `event.type:csp-violation` or tag `csp=true` | Grouped by `blocked-uri` + `violated-directive`. |
| Vercel logs | Function logs for `/api/csp-report` | Use for raw payloads when Sentry sampling drops an event. |

### 9.2 Inspecting a report

1. Pull the raw payload from the `/api/csp-report` function logs (or the Sentry event's `extra` field). Key fields:
   - `document-uri` — the page that triggered the violation.
   - `violated-directive` / `effective-directive` — which policy clause blocked the resource.
   - `blocked-uri` — the resource that was blocked (`self`, `inline`, `eval`, or an origin).
   - `source-file` + `line-number` — where in our code the load originated.
   - `script-sample` — first ~40 chars of the blocked inline script (present for `script-src` violations).
2. Group by `blocked-uri` origin. A single new origin appearing across many pages is almost always a legitimate dependency change; a single page with `blocked-uri: inline` and a suspicious `script-sample` is a potential XSS.
3. Correlate with deploys: check whether the first occurrence lines up with a merge to `main` or a dependency bump (`git log --since=<first-seen>`).

### 9.3 Legitimate third-party addition vs. XSS attempt

| Signal | Likely legitimate | Likely XSS |
|--------|-------------------|------------|
| `blocked-uri` | A known CDN/analytics origin (e.g. `https://*.vercel-insights.com`) | `inline`, `eval`, `data:`, or an unknown origin |
| `script-sample` | Empty or matches a known snippet | Contains `document.cookie`, `fetch(`, `atob(`, `eval(`, or obfuscated base64 |
| Scope | Many pages, consistent after a deploy | One page or one user session, often with unusual query params |
| `document-uri` | Normal app routes | Routes reflecting user input (search, query params, error pages) |
| Timing | Clustered at deploy time | Isolated, repeated, or from a single IP/user agent |

If any "likely XSS" signal is present, treat as a **P1** and follow §9.5. Otherwise continue to §9.4.

### 9.4 Updating the CSP allow-list (legitimate addition)

1. Confirm the origin is expected: verify the dependency in `package.json` / the vendor's documented domains, and that it is loaded over HTTPS.
2. Add the **narrowest** possible source to the relevant directive in the CSP definition (prefer a full origin such as `https://cdn.example.com` over a wildcard; never add `'unsafe-inline'` or `'unsafe-eval'` to `script-src`).
3. Open a PR titled `chore(csp): allow <origin> in <directive>` and include a link to the Sentry issue that prompted it.
4. After merge, verify the violation stops appearing in Sentry for 24 hours, then close the Sentry issue with a note referencing the PR.

### 9.5 Escalating a suspected XSS incident

1. **Confirm** by reproducing the payload in a staging environment; capture the request, the reflected/stored input, and the blocked `script-sample`.
2. **Contain**: if the payload is stored (e.g. in Supabase), sanitize or remove the affected records; if reflected, consider temporarily blocking the offending route at the edge.
3. **Rotate** any credentials reachable from the affected page (session cookies are `HttpOnly`, but review any tokens exposed to client JS).
4. **Notify** per §5 (internal within 30 min, affected cooperatives within 2 hours if data was exposed).
5. **Fix** the injection point (output encoding / input validation), add a regression test, and only then relax or keep the CSP as-is.
6. **Post-incident**: record the blocked directive and `script-sample` in the post-incident review (§7) and consider tightening the policy further.

---

## 10. Contacts
=======

| Role | Contact |
|------|---------|
| On-call engineer | Assign via GitHub `@solarproof/oncall` team |
| Security reporter | GitHub Security Advisories (private) |
| Stellar incident | security@stellar.org |

---

*Last updated: 2026-07-04*
