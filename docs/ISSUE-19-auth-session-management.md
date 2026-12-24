# Issue #19: Session Management and TOTP Design Blockers

Status: backend MFA work complete (#905). Session management work remains
deferred pending agreement on the authentication design.

The settings page cannot safely provide the requested session revocation and
two-factor controls on its own. Those controls must be backed by changes to
token issuance, refresh, and authentication enforcement. The TOTP backend
flow is now in place, so the settings-page TOTP toggle can be enabled.

## Current implementation gaps

- The login and refresh routes return access and refresh tokens in JSON. There
  is no settings-facing session API or session-aware client flow.
- The `operator_sessions` table is not used by the login, refresh, or logout
  routes. It stores a refresh token directly and has no device, IP, or
  last-seen metadata.
- Logout revokes only the current access-token JTI. There is no operation for
  listing or revoking another session, and no corresponding authorization
  policy for managing a user's sessions.
- ~~No Supabase MFA enroll, challenge, verify, or unenroll flow is currently
  wired into the application.~~ Resolved in #905: the MFA enroll, verify, and
  unenroll endpoints are implemented and login enforces the required assurance
  level (see "TOTP two-factor authentication" below).

## Work needed before the UI

1. Agree on a server-managed session model, including session identifiers,
   hashed refresh-token storage, expiry and last-seen updates, and how trusted
   proxy headers will be used to derive IP metadata.
2. Integrate session creation and rotation with login and refresh. Add
   authenticated endpoints that list only the caller's sessions and revoke a
   selected session, including invalidating its refresh and access tokens.
3. ~~Define the Supabase TOTP enrollment, challenge, verification, disable, and
   recovery process. Enforce the required assurance level during login and
   sensitive operations before exposing an enable/disable control.~~ Complete
   in #905 (see below).
4. Once those contracts exist, add the session list, per-session revoke
   confirmation, and TOTP setup/disable UI with API and component tests. The
   TOTP setup/disable UI may now be built against the endpoints below; the
   session list and per-session revoke UI remain blocked on item 1.

This draft intentionally does not add a UI that would imply session revocation
that the backend does not yet enforce. Please confirm the session model before
implementing the remaining acceptance criteria.

## TOTP two-factor authentication (implemented in #905)

The backend now enforces TOTP MFA at login time using Supabase Auth's MFA
primitives.

### Endpoints

- `POST /api/auth/mfa/enroll` — starts TOTP enrollment for the authenticated
  user. Returns the TOTP QR code URI (otpauth URI) and the one-time backup
  codes. The factor is not active until it is verified.
- `POST /api/auth/mfa/verify` — validates a TOTP code against the pending
  factor and elevates the session assurance level to `aal2`.
- `POST /api/auth/mfa/unenroll` — removes the user's TOTP factor. Requires an
  `aal2` session and a valid TOTP confirmation code in the request body.

### Login-time enforcement

The login endpoint inspects the session assurance level. If the user has MFA
enabled and the session is still `aal1`, login responds with HTTP `403` and an
`mfa_required` error code instead of issuing a fully privileged session. The
client must then complete `POST /api/auth/mfa/verify` to reach `aal2`.

### Settings page

Because enrollment, verification, unenrollment, and login-time enforcement are
all backed by the API, the settings-page TOTP toggle can now be enabled.
Session listing and per-session revocation remain deferred until the
server-managed session model is agreed.