# EduPay Identity API contracts

Status: approved REST/JSON integration contract baseline
Date: 2026-08-08
Accepted: 2026-08-08

The contract follows the Académico baseline convention: versioned REST/JSON under `/api/v1`, opaque IDs, boundary validation, explicit errors, correlation IDs, and OpenAPI documentation. JSON names are camelCase.

The `tenantId` carried in an Identity tenant context is the canonical ecosystem tenant identifier. It is the same stable logical identifier used by the corresponding Académico tenant record. Each service persists its own tenant record and database; no cross-service foreign key or direct table access exists. Authenticated JWT, API, and event contracts are the only exchange paths for this identifier.

## Common rules

- `Authorization: Bearer <accessToken>` is required for authenticated endpoints.
- `X-Request-Id` is accepted or generated at the edge and returned in responses.
- A URL or body `tenantId` identifies a target resource only; it never grants tenant authorization. The server compares it with the trusted Identity context and rejects or ignores a conflict according to the endpoint contract.
- Management endpoints require an active membership context or explicit system-admin support context.
- High-risk management and academic-linking operations may require an online current-session or current-membership validation even when the access JWT is otherwise valid.
- Mutation endpoints that create invitations, activation challenges, or sessions are idempotent where a client retry could duplicate state.
- Credentialed browser CORS is available only for exact origins in `IDENTITY_TRUSTED_WEB_ORIGINS`; `Access-Control-Allow-Origin: *` is never combined with credentials.
- Browser cookie-authenticated refresh/logout flows require a trusted `Origin`. CORS does not replace this CSRF/origin boundary. SameSite cookie protection and available Fetch Metadata are defense in depth.
- Error responses use a stable envelope:

```json
{
  "error": {
    "code": "AUTHENTICATION_FAILED",
    "message": "The credentials could not be verified.",
    "details": [],
    "requestId": "req_01J..."
  }
}
```

Messages are safe for users. Secret values, internal SQL details, account-existence clues, and cross-tenant data are excluded.

## Browser client contract

The intended frontend topology is:

| Credential    | Browser custody                 | Identity contract                                                                                                         |
| ------------- | ------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Access token  | Frontend memory only            | Use `Authorization: Bearer` for authenticated API calls; never persist it in browser storage.                             |
| Refresh token | Identity `HttpOnly` cookie only | Use `credentials: 'include'` for Identity login, refresh, logout, and logout-all. JavaScript cannot read or serialize it. |

The production cookie is host-only, `Secure`, `HttpOnly`, `Path=/`, and `SameSite=Lax` by
default, with an expiry bounded by session policy. The secure deployment uses the `__Host-`
prefix. A cross-site deployment must explicitly configure secure `SameSite=None`. Local HTTP
development requires explicit trusted-origin and insecure-cookie configuration; it is never
enabled by an implicit localhost allowlist.

## Authentication endpoints

### `POST /api/v1/auth/login`

Request:

```json
{
  "tenantHandle": "colegio-conquistadores",
  "identifier": "matias.gonzalez",
  "password": "user-entered-secret",
  "device": { "label": "Chrome on Windows" }
}
```

`tenantHandle` is optional when the identifier is globally unambiguous and is only a realm-selection hint. It is not placed into authorization context until Identity verifies the password and membership.

For a trusted browser `Origin`, the response sets the Identity-controlled `HttpOnly` refresh cookie and returns only the access-token/session response. The plaintext refresh token is omitted from browser JSON. A request without a browser `Origin` remains the non-browser JSON-token transport for API clients; it must not send the browser cookie. Browser clients include credentials and keep the access token in memory only.

Success returns an access token, session ID, and selected membership context; the refresh credential is a cookie in browser mode or a JSON field in non-browser mode. If multiple active memberships remain after credential verification, return `MEMBERSHIP_SELECTION_REQUIRED` with a bounded list of safe tenant display values and opaque membership IDs.

### `POST /api/v1/auth/refresh`

For browser sessions, consumes the refresh token from the Identity `HttpOnly` cookie, rotates it, sets the replacement cookie, and returns a new access token without a refresh token in JSON. Missing, malformed, missing-origin, or untrusted-origin browser-cookie requests are rejected. Reuse of an already-used token returns `REFRESH_REUSE_DETECTED`, revokes the family and session, clears the browser cookie, and requires login. Explicit non-browser clients may continue to send the refresh token in JSON from a request without a browser `Origin` or browser cookie.

### `POST /api/v1/auth/logout`

Revokes the current session and clears the current browser refresh cookie. The endpoint is safe to retry. Browser requests must include an allowlisted `Origin` and the access token in the `Authorization` header.

### `POST /api/v1/auth/logout-all`

Revokes all sessions for the authenticated user and clears the current browser refresh cookie. Requires reauthentication or an approved recent-authentication policy for sensitive clients.

### `GET /api/v1/auth/me`

Returns the minimum authenticated profile and current session context. It does not return credentials or tokens beyond the current access context.

### `GET /api/v1/auth/memberships`

Returns active memberships for the authenticated user, including opaque membership IDs, safe tenant display name/handle, status, and roles. It does not reveal memberships for other users.

### `POST /api/v1/auth/sessions/current-context`

Request:

```json
{ "membershipId": "mem_01J..." }
```

Identity verifies ownership and active status, updates the session’s active context, and issues a new access token. A caller cannot select a membership that is not theirs, even if it supplies another tenant ID.

### `POST /api/v1/auth/password-recovery/request`

Accepts an identifier and optional tenant handle. Always returns a generic accepted response. A reset message is sent only to an eligible verified email.

### `POST /api/v1/auth/password-recovery/confirm`

Consumes a one-time reset token and a new password. Revokes sessions as required by policy.

### `POST /api/v1/auth/invitations/accept`

Consumes an email invitation token and a new password. The token binds the operation to one pending membership; the request cannot choose a different tenant or role.

### `POST /api/v1/auth/activations/complete`

Consumes a no-email activation challenge, institutional username, and new password. The challenge resolves the membership server-side; a client-supplied tenant ID is not accepted as proof.

## Membership management endpoints

These endpoints are intended for EduPay Académico’s backend adapter or an Identity administration client. The caller must be authorized by Identity and the target canonical tenant ID must be derived from the caller’s current membership/support context.

When Académico calls on behalf of a signed-in tenant administrator, the adapter must propagate the end-user actor identity and correlation ID in an authenticated service-to-service envelope. A service credential alone is not sufficient to grant a human tenant-admin action. Identity authorizes the propagated actor, the target membership, and any explicit support context before mutating state.

### `POST /api/v1/tenants/{tenantId}/memberships`

Creates a membership for an existing user or provisions a new user with a selected username/email. The response contains membership state, assigned roles, and an activation action, never a password.

The optional `Idempotency-Key` header is scoped to this operation, the authenticated
actor, and the canonical tenant ID. It accepts 1–128 characters matching
`[A-Za-z0-9._:-]`. For a repeated key, Identity compares a SHA-256 hash of the
canonical normalized payload (`userId`, username, optional email, and sorted roles):

- the same key and hash replay the exact original `201` response, including generated IDs;
- the same key with a different hash returns `409 IDEMPOTENCY_CONFLICT`;
- the operation records and its receipt commit in one PostgreSQL transaction;
- the receipt stores the payload hash and safe response only, never the request body,
  password, invitation, activation, refresh, or service secret.

Without the header, normal uniqueness and membership conflicts remain `409 CONFLICT`.

### `POST /api/v1/tenants/{tenantId}/memberships/{membershipId}/invite`

Creates or resends an email invitation. The response reports durable invitation state, not the invitation token.

### `POST /api/v1/tenants/{tenantId}/memberships/{membershipId}/activation-challenge`

Creates a no-email activation challenge for an authorized administrator. The plaintext code is returned only once in a protected response and is never recoverable later.

```json
{
  "membershipId": "mem_01J...",
  "username": "matias.gonzalez",
  "activationCode": "shown-once-to-authorized-admin",
  "expiresAt": "2026-08-09T12:00:00Z"
}
```

The endpoint must require a recent-authentication or step-up policy for revealing the code, and the response must not be logged.

The response must include `Cache-Control: no-store`; gateway, tracing, analytics, and application log pipelines must redact the response field.

### `PATCH /api/v1/tenants/{tenantId}/memberships/{membershipId}`

Changes membership status, username assignment, or role assignments according to the caller’s authority. Role changes and suspension revoke affected sessions.

### `POST /api/v1/tenants/{tenantId}/memberships/{membershipId}/revoke`

Revokes access without deleting the user or academic records.

## Integration endpoints

### `GET /.well-known/jwks.json`

Returns active public signing keys. Consumers cache keys with a bounded TTL and support key rotation overlap.

### `GET /api/v1/identity/health`

Operational health only; must not disclose tenant/user data.

### `POST /internal/v1/identity-users/resolve`

Restricted service-to-service endpoint for deliberate academic linking. It requires the
EduPay Académico service bearer credential; a human access JWT cannot substitute for it.
The service credential authenticates the workload but does not authorize the human action.
Identity revalidates the actor from current Identity state.

Request:

```json
{
  "actor": {
    "identityUserId": "0f6f7d46-78d7-4cd7-851d-18530424eeb1",
    "sessionId": "1bb50d97-13ef-4940-b671-724a69246c7f",
    "membershipId": "2492b370-dd18-465f-a06a-c5a9598cf481",
    "tenantId": "e5108766-f8e9-4778-9833-92d7d9ca3194"
  },
  "targetIdentityUserId": "75fb03af-06d8-424a-98d6-f36b8629638a",
  "expectedRole": "STUDENT"
}
```

Identity requires the actor user, session, selected membership, and tenant realm to be current
and active, and reads the actor's current `TENANT_ADMIN` role from the selected membership.
Caller-supplied role strings and platform `SYSTEM_ADMIN` assignments do not grant this action.

The target must be the exact requested active IdentityUser with a membership in the actor's exact
tenant. The membership must be `PENDING_ACTIVATION` or `ACTIVE` and contain the requested
`STUDENT` or `TEACHER` role. Successful response:

```json
{
  "verified": true,
  "identityUserId": "75fb03af-06d8-424a-98d6-f36b8629638a",
  "membershipId": "87a170d8-c44c-41ae-82a9-d64ff63e147c",
  "tenantId": "e5108766-f8e9-4778-9833-92d7d9ca3194",
  "membershipStatus": "PENDING_ACTIVATION",
  "roles": ["STUDENT"]
}
```

The endpoint accepts no directory listing, fuzzy search, email/username lookup, or mutation and
returns no profile, credential, login identifier, or token data. Target verification failures use
the same non-enumerating `404 IDENTITY_LINK_NOT_VERIFIED` response.

The Academic API owns the link mutation on its `Student`/`Teacher` record. Identity may record the service actor and return a link-verification audit event, but does not create or own the academic link.

A `PENDING_ACTIVATION` result permits the academic link to be saved immediately after provisioning.
It does not activate the membership or grant login/application access.

### `GET /internal/v1/sessions/{sessionId}/status`

Restricted status check for high-risk consumers. It requires the Académico service bearer
credential and derives all state from the path session ID and Identity's database. No caller user,
tenant, or membership value can manufacture context.

```json
{
  "active": true,
  "identityUserId": "0f6f7d46-78d7-4cd7-851d-18530424eeb1",
  "membershipActive": true,
  "membershipId": "2492b370-dd18-465f-a06a-c5a9598cf481",
  "sessionActive": true,
  "sessionId": "1bb50d97-13ef-4940-b671-724a69246c7f",
  "tenantId": "e5108766-f8e9-4778-9833-92d7d9ca3194"
}
```

Session activity includes revocation, idle expiry, absolute expiry, and active user status.
Membership activity includes session ownership, `ACTIVE` membership status, and an `ACTIVE`
tenant realm. Unknown or structurally unusable session IDs return the safe `404 NOT_FOUND`
envelope. The response contains no access/refresh token, credential, login identifier, or PII.
This online check complements and does not replace normal JWT validation by Académico.

### `POST /internal/v1/tenant-memberships/verify`

Restricted exact verification for an Académico-owned sensitive module. It uses
the same service credential and current actor tuple as the other internal
operations. Identity revalidates the actor's active session, selected active
membership and tenant; a `TENANT_ADMIN` role is deliberately not required
because Académico owns the module-specific authorization.

The request contains only `actor` and one exact `targetIdentityUserId`. Identity
looks for that target in the actor's exact tenant and returns minimal opaque
membership proof only when user, membership and tenant are all `ACTIVE`:

```json
{
  "verified": true,
  "identityUserId": "75fb03af-06d8-424a-98d6-f36b8629638a",
  "membershipId": "87a170d8-c44c-41ae-82a9-d64ff63e147c",
  "tenantId": "e5108766-f8e9-4778-9833-92d7d9ca3194",
  "membershipStatus": "ACTIVE",
  "roles": ["TEACHER"]
}
```

This verification endpoint does not list/search users, return PII, accept a
requested role, or mutate membership. Cross-tenant and inactive failures use the
same non-enumerating 404 response.

### `POST /internal/v1/tenant-memberships/resolve-eligible-personnel`

Endpoint S2S no enumerativo para altas DIE. Usa el mismo bearer de servicio
restringido y rotatable. Recibe el contexto exacto del actor y un
`institutionalUsername` exacto; Identity revalida el actor y deriva el tenant de
su membership activa. No acepta tenant ni IDs del objetivo desde el navegador.

Sólo responde 200 para usuario, tenant y membership ACTIVE con al menos uno de
`STAFF`, `TEACHER` o `TENANT_ADMIN`, y sin `STUDENT` ni `GUARDIAN` en
esa misma membership. Desconocido, inactivo, excluido y cross-tenant devuelven el
mismo `IDENTITY_LINK_NOT_VERIFIED`. No existe variante de listado o búsqueda
parcial. La respuesta contiene IDs opacos, membership exacta, username normalizado
y roles actuales. El username puede ser información personal y no se incluye en
logs, auditoría ni errores.

Académico must enforce its local DIE capability before calling this resolution
and again for later access.

All internal routes require `X-Request-Id` correlation (generated when absent), reject browser
`Origin` requests, enforce bounded bodies/queries and dedicated throttling, and are excluded from
the browser-oriented public OpenAPI surface.

## Events and outbox contract

Identity may publish versioned events after durable state changes:

- `identity.user.created.v1`
- `identity.membership.created.v1`
- `identity.membership.activated.v1`
- `identity.membership.suspended.v1`
- `identity.membership.revoked.v1`
- `identity.role.changed.v1`
- `identity.session.revoked.v1`
- `identity.invitation.created.v1`

Identity email delivery uses the same durable `OutboxEvent` foundation with the internal event types
`identity.email.invitation.v1` and `identity.email.password-recovery.v1`. Email rows carry a unique
delivery key, bounded attempt count, provider response ID, sanitized last error, and pending/published/
failed state. The message body is protected in the outbox payload. The API's in-process sweeper and
the standalone Identity email runner may both process pending rows; both pass the stable delivery key
to Resend, and concurrent idempotency responses are retried rather than treated as permanent failure.
Invitation and reset domain records retain only one-time secret hashes.

Events are integration signals, not authorization proof. Consumers validate the issuer, event ID, schema version, timestamp, and replay/idempotency key, and recheck current membership before sensitive action.

## Contract examples and status codes

| Condition                                           |    HTTP | Stable code                     |
| --------------------------------------------------- | ------: | ------------------------------- |
| Successful login/activation                         | 200/201 | —                               |
| Invalid credentials, unknown user, disabled account |     401 | `AUTHENTICATION_FAILED`         |
| Missing or expired access token                     |     401 | `TOKEN_INVALID`                 |
| Valid identity but insufficient role/context        |     403 | `FORBIDDEN`                     |
| Resource/membership not visible in current context  |     404 | `NOT_FOUND`                     |
| Membership selection needed                         |     409 | `MEMBERSHIP_SELECTION_REQUIRED` |
| Expired/consumed invitation or activation challenge |     410 | `ACTIVATION_EXPIRED`            |
| Brute-force or abuse throttle                       |     429 | `RATE_LIMITED`                  |
| Duplicate idempotency key with conflicting payload  |     409 | `IDEMPOTENCY_CONFLICT`          |

## Contract extension — Panel de Dirección (ADR-0013, Accepted 2026-12-17)

> **Status:** Accepted (2026-12-17). Implemented in code on branch `codex/panel-direccion-identity` (migration `20261218000000_add_directivo_role`); not merged, published or deployed. See [ADR-0013](../decisions/ADR-0013-directivo-role-and-multi-audience.md).

- **Tenant role `DIRECTIVO`:** new tenant-scoped, read-only role in `RoleCode` for director and sostenedor. It carries no implicit capabilities in Identity. Included in `MANAGED_ROLES`, managed solely by `TENANT_ADMIN` of the same tenant via the existing membership lifecycle endpoints (`POST/PATCH /api/v1/tenants/{tenantId}/memberships…`, `revoke`, `invite`, `activation-challenge`). Any other actor (`TEACHER`, `STAFF`, `DIRECTIVO`, `STUDENT`, `GUARDIAN`) receives `403`; no actor, `TENANT_ADMIN` included, can grant `TENANT_ADMIN` or `SYSTEM_ADMIN` through this lifecycle (`ROLE_ASSIGNMENT_NOT_ALLOWED`). The role row (`scope = TENANT`) is created on demand by the first assignment; changing or revoking the role revokes the membership's active sessions. The migration is additive and idempotent: `ALTER TYPE "RoleCode" ADD VALUE IF NOT EXISTS 'DIRECTIVO';`.
- **DIE exclusion:** `POST /internal/v1/tenant-memberships/resolve-eligible-personnel` continues to accept only `STAFF`, `TEACHER`, or `TENANT_ADMIN` (without `STUDENT` or `GUARDIAN`). A `DIRECTIVO`-only membership receives the same non-enumerating `IDENTITY_LINK_NOT_VERIFIED` response.
- **Multi-audience access JWT (`aud`):** `JWT_AUDIENCE` accepts a comma-separated list of distinct, non-empty audiences without wildcards, with the first entry as the primary audience (production value: `edupay-academico-api,edupay-bl-executive-api`). A single value is emitted as a JSON string; two or more values are emitted as a JSON string array (RFC 7519 §4.1.3). Identity's internal token verification (`JwtVerificationService`) requires the token's `aud` claim to include the primary audience (`edupay-academico-api`). Consumers validate their own expected audience via `GET /.well-known/jwks.json`. Startup validation rejects an empty list, empty entries (including a trailing comma), any `*`, whitespace inside a value and duplicates (after trimming). Claims other than `aud` (`tenant_id`, `membership_id`, `roles`, `scope`, `amr`) and the `JWT_ACCESS_TTL_SECONDS <= 600` ceiling do not change. `scripts/verify-academico-jwks-contract.mjs` continues to validate `IDENTITY_EXPECTED_AUDIENCE=edupay-academico-api` and also validates `edupay-bl-executive-api` against the same multi-audience token.
- **Trusted browser origin:** the exact origin `https://direccion.edupay.baselogic.cl` is added to `IDENTITY_TRUSTED_WEB_ORIGINS`, reusing the ADR-0009 browser-client contract (access token in memory, `__Host-` `HttpOnly` refresh cookie with `SameSite=Lax`, exact `Origin` validation). DNS and Coolify provisioning for the panel belong to a separate, explicitly authorized publication cut.
- **Active school switching:** users with multiple memberships switch one active school at a time via the existing `POST /api/v1/auth/sessions/current-context` endpoint.
