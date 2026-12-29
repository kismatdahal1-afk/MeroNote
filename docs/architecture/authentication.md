# Authentication

## Purpose

Authentication is a cookie-backed session system with a clean separation
between HTTP handling, business rules, persistence, and security
primitives. Identity is never stored in browser storage; the server session
is the single source of truth.

Scope of this document: the Phase 1 foundation (password login, session
creation/restoration/rotation, logout, current user, protected routes,
authentication middleware), the Phase 2 OTP-gated manual registration flow,
and the provisional Google code preserved from the previous implementation.
Phase 3 will rebuild Google OAuth.

## Backend structure

```text
server/src/auth/
  controllers/
    auth.controller.ts          login, refresh, logout, CSRF bootstrap
    session.controller.ts       GET/PATCH /me
  services/
    authentication.service.ts   password credential verification
    session.service.ts          session issuance + refresh rotation/reuse
  repositories/
    user.repository.ts          user lookups/creation/updates
    session.repository.ts       refresh-token persistence
  middleware/
    authenticate.ts             requireAuth, requireAdmin
    csrf.ts                     requireCsrf
    rateLimit.ts                endpoint rate limiters
  security/
    password.ts                 bcrypt hash/verify (cost 12)
    tokens.ts                   access JWT + opaque refresh token helpers
    cookies.ts                  HttpOnly cookie set/clear helpers
    csrf.ts                     double-submit CSRF token + proof check
  validators/
    login.validator.ts          login input + email/password rules
    registration.validator.ts   registration field validation
  types/
    auth.types.ts               SafeUser, AuthIdentity, SessionClaims, req.user
  errors/
    auth.errors.ts              typed service errors
  utils/
    auth.helpers.ts             body reading + SafeUser projection
  registration/
    otp.ts                      OTP policy constants and crypto primitives
    otp.service.ts              pending create / consume lifecycle
    registration.repository.ts  atomic pending persistence + hash guards
    registration.service.ts     initiate / resend / verify orchestration
    registration.controller.ts  HTTP validation and response mapping
    registration.types.ts       outcome and snapshot types
  google/
    google.oauth.ts, google.controller.ts   provisional Phase 3 surface
  promote.ts                    dev-only admin promotion helper
```

Routes: `server/src/routes/auth.route.ts` (auth endpoints),
`server/src/routes/me.route.ts` (personal study data), and
`server/src/routes/admin/index.ts` (admin CMS). All three consume the same
authentication middleware.

## Request lifecycle

```text
request
  → routes/*.route.ts
    → rate limiter (auth endpoints)
    → requireAuth          validates JWT + live user + sessionVersion epoch
    → requireCsrf          double-submit proof for state-changing requests
    → requireAdmin         role check for /admin
    → controller           validates input, calls service, shapes response
      → service            business rules (credentials, session lifecycle)
        → repository       MongoDB queries
          → security       bcrypt / JWT / opaque tokens / cookies
```

Responses use the existing envelope: `{ status, data }` for success and
`{ status: "error", message }` for failures. Password hashes, raw tokens,
internal errors, and secrets never appear in responses or logs.

## Login flow (email/password)

1. `POST /api/auth/login` receives `{ email, password, remember? }`.
2. `parseLoginInput`/`isValidLoginInput` normalize and validate the input.
3. `authentication.service.authenticateWithPassword` looks up the user by
   normalized email (including the hidden `passwordHash` only for this
   comparison), rejects Google-only/missing-password accounts, and verifies
   the password with bcrypt.
4. Unknown email, wrong password, and ineligible accounts all return the
   same generic `401 Invalid email or password.` response.
5. Login never creates a user, never links providers, and never converts an
   unknown email into an account.
6. On success, `session.service.issueSession` creates the session and the
   response returns only `SafeUser` (`id`, `name`, `email`, `role`,
   optional `profileImageUrl`).

## Registration flow (email OTP)

Manual registration creates no `User` and issues no session until the email
OTP is verified. A pending registration stores the trimmed name, normalized
(lowercased) email, bcrypt password hash, OTP HMAC, and timing/attempt
counters. Input rules mirror the client: names up to 80 characters, valid
email up to 254 characters, and 8–128 character passwords with uppercase,
lowercase, number, special character, and no whitespace.

1. `POST /api/auth/register/initiate` validates fields, rejects an existing
   account with 409, and atomically creates or rotates a pending record.
   Sending the OTP email is followed by commit; a failed send rolls the
   pending change back (best effort) and returns a generic 500.
2. `POST /api/auth/register/resend` requires an active pending record. A
   missing record returns 400; an expired record is deleted and returns 400
   without sending (expired OTPs are never revived). Within the 60s cooldown
   or 5-sends-per-10-minutes budget it returns 429 with `retryAfterSeconds`.
3. `POST /api/auth/register/verify` atomically consumes the pending record,
   creates the `User` from trusted pending data, and issues the normal
   session (201 + `SafeUser`). A wrong code increments attempts; the fifth
   wrong attempt exhausts the OTP (429 with remaining lifetime). Expired,
   consumed, or missing records cannot be verified. Duplicate creation
   returns 409. Unexpected failures after OTP consumption restore the pending
   snapshot for retry.

OTP policy: 6 digits (`crypto.randomInt`), 120s expiry, max 5 wrong
attempts, 60s resend cooldown, 5 sends per 10 minutes. Only HMAC-SHA256 with
a per-record salt and server-side pepper is stored; plaintext OTPs and
passwords are never logged or returned. TTL indexes are cleanup only;
expiry and attempts are checked server-side. Rotation, attempt increments,
consumption, and rollback writes are guarded by the expected `otpHash` (and
rotation additionally pins cooldown/send-window fields), preventing stale
concurrent requests from overwriting a newer OTP.

## Session lifecycle

### Session creation

`issueSession(res, userId, role, sessionVersion, lifetimeDays)`:

- Sets the short-lived access JWT cookie (`meronote_session`, 15 minutes)
  carrying `{ sub, role, v }`.
- Issues a fresh CSRF cookie (`meronote_csrf`, readable, double-submit).
- Creates a refresh-token family and sets the HttpOnly `meronote_refresh`
  cookie. Only the SHA-256 hash is stored in `refresh_tokens`.

Cookie flags: `HttpOnly` (session/refresh), `Secure` + `SameSite=None` in
production (cross-site Vercel → Render), `SameSite=Lax` otherwise, `path=/`.

Refresh lifetime: default `JWT_EXPIRES_DAYS` days (7), or 30 days when
`remember` is true at login.

### Session restoration

On browser refresh the client provider calls `GET /api/auth/me`:

- Valid access JWT → authenticated state is restored.
- `401` (expired/missing access token) → one shared single-flight
  `POST /api/auth/refresh` rotates the refresh token; on success the user is
  re-adopted. A failed refresh resolves to unauthenticated.
- Initial loading is a distinct `loading` state and is never rendered as
  unauthenticated; protected routes show a skeleton while resolving.
- A failed session check (network/5xx/CSRF failure, not a 401) resolves to
  a distinct `error` state with a retry action rather than `guest`.

### Refresh-token rotation

`POST /api/auth/refresh` (rate-limited, CSRF-guarded):

1. Reads the opaque refresh cookie (generic 401 when absent).
2. Atomically claims the matching active/unexpired/unrevoked hash
   (`usedAt` stamped), so concurrent refreshes have exactly one winner.
3. If the record was spent/revoked/expired/unknown: a known hash means reuse
   → the entire family is revoked and a generic 401 is returned.
4. If the token's pinned `sessionVersion` no longer matches the user (or the
   user is gone), the family is revoked and 401 returned.
5. Winner mints a same-family child with a sliding lifetime, records
   `replacedBy`, sets a new access cookie + refresh cookie, and returns the
   `SafeUser`.

### Logout

`POST /api/auth/logout` (CSRF-guarded when a credential is present):

- Resolves the user from the access JWT, falling back to the refresh record
  owner so expired-access sessions still revoke server state.
- Bumps `users.sessionVersion` (invalidating every access JWT for the user).
- Revokes every refresh-token family for the user.
- Clears session, refresh, and CSRF cookies.
- Database failures return 500 without clearing cookies (fail-closed).

Anonymous logout simply clears cookies and returns success.

### Current user

- `GET /api/auth/me` requires `requireAuth` and returns `SafeUser` from the
  database. `passwordHash`, `googleId`, and private token fields are never
  returned.
- `PATCH /api/auth/me` requires auth + CSRF and updates only the display
  name; email is immutable and ignored if sent.
- `GET /api/auth/csrf` is public and issues a fresh CSRF token.

## Protected routes and authorization

- Server: `requireAuth` verifies the JWT signature/expiry, reloads the user
  from MongoDB, and requires `claims.v === users.sessionVersion`; it
  attaches only `{ id, role }` to `req.user`. `requireAdmin` returns 403 for
  non-admin authenticated users and 401 when unauthenticated. Roles are
  always re-read from the database.
- Client: `components/auth/RequireAuth.tsx` renders a skeleton while
  loading, shows a retryable session-check error on verification failure,
  redirects unauthenticated users to `/login?next=...`, and sends
  non-admin users away from admin routes. Client guards are UX only;
  server-side authorization remains authoritative.

## Security responsibilities

- Passwords: bcryptjs cost 12; registration strength rules live in
  `validators/registration.validator.ts`; hashes are selected only for
  login comparison.
- Tokens: JWT HMAC secret from `JWT_SECRET`; opaque 256-bit refresh tokens;
  SHA-256-at-rest; no token in localStorage or JSON bodies.
- CSRF: 256-bit double-submit cookie + `x-csrf-token` header with
  `timingSafeEqual`; Origin must match `CLIENT_URL` when present; failures
  are 403 and never invalidate the session; both session and refresh
  cookies count as credentials.
- Rate limiting: isolated in-memory buckets per credential endpoint
  (login, registration initiate/resend/verify, Google, refresh), plus
  per-email OTP cooldown and send budgets enforced atomically in MongoDB.
- Client race hardening: `lib/authGate.ts` generation guard drops stale
  async completions; `lib/authRefresh.ts` shares one refresh request
  across concurrent 401s; `hooks/useApiQuery.ts` refreshes once then
  retries once.

## API endpoints

| Endpoint | Auth | CSRF | Purpose |
|---|---|---|---|
| `GET /api/auth/csrf` | public | no | issue CSRF cookie/token |
| `POST /api/auth/login` | public | exempt | email/password login |
| `POST /api/auth/refresh` | refresh cookie | yes | rotate refresh + access |
| `POST /api/auth/logout` | credential (optional) | when credentialed | revoke sessions + clear cookies |
| `GET /api/auth/me` | requireAuth | no | current SafeUser |
| `PATCH /api/auth/me` | requireAuth | yes | update display name |
| `GET /api/auth/admin/ping` | requireAuth + requireAdmin | no | authorization probe |
| `POST /api/auth/register/initiate` | public | exempt | start/resend OTP registration; sends code, creates no User |
| `POST /api/auth/register/resend` | public | exempt | rotate active pending OTP and send a new code |
| `POST /api/auth/register/verify` | public | exempt | consume OTP, create User, issue session |
| `GET /api/auth/google` | public | n/a | provisional Google OAuth start |
| `GET /api/auth/google/callback` | public (state cookie) | n/a | provisional Google OAuth callback |

## Frontend structure

- `state/UserProvider.tsx` — single source of truth: `user`, `status`
  (`loading`/`authed`/`guest`/`error`), role/name/email, login/logout/
  refresh/registration actions, race-guarded transitions. `error` is used
  only when the session cannot be verified (network/5xx/CSRF failure), so
  a failed check is never rendered as a logged-out user.
- `lib/authApi.ts` — credentialed fetch wrapper + `AuthError`.
- `lib/authRefresh.ts` — single-flight refresh call.
- `lib/authGate.ts` — transition generation guard + 401 classification.
- `lib/csrf.ts` — reads CSRF cookie, bootstraps when absent, sends header.
- `components/auth/RequireAuth.tsx` — protected/admin route guards.
- `pages/Login.tsx` — login form wired to the new API, disables repeat
  submissions, shows validation/auth errors, preserves safe `next`
  destination, role-aware redirects.
- `pages/Register.tsx` / `pages/VerifyOtp.tsx` — OTP registration forms;
  `lib/registrationRules.ts` mirrors server normalization/validation,
  `lib/otpFlow.ts` manages pending-email/timer helpers and expired-flow
  restart detection. Duplicate accounts are guided to login; expired,
  consumed, or missing pending OTPs guide users to start registration again.

## Compatibility

- Database collections/models unchanged: `users`, `refresh_tokens`,
  `pending_registrations`. Existing bcrypt hashes, Google fields, roles,
  timestamps, and `sessionVersion` defaulting (`0`) remain compatible.
- Environment variable names unchanged (`JWT_SECRET`, `JWT_EXPIRES_DAYS`,
  `MONGODB_URI`, `CLIENT_URL`, Google OAuth vars, Gmail/OTP vars, B2 vars).

## Phase 3–4 extension points

- **Phase 3 (Google OAuth):** split login/signup intents bound to the OAuth
  state; Google Login accepts existing Google accounts only; Google Signup
  requires OTP before account creation and never links to password
  accounts; reuse `session.service`.
- **Phase 4:** end-to-end tests, security audit, removal of remaining
  legacy code, documentation refresh.

## Known limitations

- In-memory rate limiters assume a single server instance.
- Current Google OAuth endpoints remain provisional and will be replaced
  by Phase 3.
