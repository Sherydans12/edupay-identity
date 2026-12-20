# EduPay Identity threat model

Status: approved security baseline
Date: 2026-08-08
Accepted: 2026-08-08

## Assets and trust boundaries

### Assets

- Password verifiers and credential state.
- Active sessions, refresh-token families, and signing keys.
- Identity user IDs, usernames, optional email addresses, and membership/role assignments.
- Invitation, recovery, and no-email activation secrets.
- Authentication and membership audit evidence.
- The trusted tenant/membership context consumed by EduPay Académico.
- The canonical ecosystem tenant identifier exchanged between independent services.

### Trust boundaries

1. Browser/client to Identity API.
2. Identity API to Identity database/cache/queue.
3. Identity notification worker to Resend.
4. Identity to EduPay Académico through JWT, JWKS, APIs, and events.
5. Identity management caller to membership administration.
6. Identity to the existing EduPay administrative login, which remains a separate trust domain.
7. EduPay Académico backend to Identity's restricted internal verification routes.
8. *(Aceptado 2026-12-17 — [ADR-0013](../decisions/ADR-0013-directivo-role-and-multi-audience.md), pendiente de implementación)* Browser/BFF of `edupay-direccion` (`https://direccion.edupay.baselogic.cl`) to Identity API (refresh cookie + exact `Origin`), and BL-002 read-only executive namespace (`/api/integrations/executive/v1/*`, audience `edupay-bl-executive-api`) validating Identity access JWTs via public JWKS. BL-002 local administrative auth remains a separate trust domain (boundary 6).

## Threats and mitigations

| Threat | Consequence | Mitigations | Evidence |
| --- | --- | --- | --- |
| Password guessing/credential stuffing | Account takeover | Argon2id, rate limits by IP/identifier/tenant, progressive backoff, lockout, generic errors, monitoring | Abuse tests and alert rehearsal |
| Password/hash disclosure | Broad account compromise | Argon2id, secret redaction, restricted DB access, no plaintext secrets, rehash upgrades | Secret scan and database review |
| Refresh-token theft | Persistent session takeover | Opaque hashed tokens, rotation, family reuse detection, secure host-only `HttpOnly` cookies, browser-origin validation, session revocation, short access TTL | Concurrent rotation/reuse and browser-cookie tests |
| JWT theft | Temporary unauthorized access | TLS, frontend-memory-only browser storage, 10-minute expiry, audience/issuer validation, high-risk online checks | Token validation and browser-response tests |
| Signing-key compromise | Forged tokens | Asymmetric keys, JWKS, KID rotation, secret-manager custody, overlap/revocation runbook | Key rotation exercise |
| Tenant-ID tampering | Cross-tenant access | Membership-derived context, token-issued active membership, scoped repositories, explicit support context | Two-tenant negative suite |
| Canonical tenant-ID confusion or cross-service coupling | Wrong tenant mapping or loss of service independence | Same stable logical tenant identifier in each service, authenticated contract exchange, no cross-service foreign keys or direct database access | Contract and boundary review |
| Role claim abuse/staleness | Privilege escalation | Validate signature/audience/expiry, session revocation, bounded staleness, fresh checks for high-risk actions, resource policies in Académico | Role-change and stale-token tests |
| Invitation link theft/replay | Unauthorized account activation | Random one-time hash-only tokens, expiry, single use, tenant confirmation, revocation, audit | Expiry/replay tests |
| No-email activation-code observation | Student account takeover | One-time code, short expiry, attempt limits, protected one-time admin display, no logs, regeneration, no permanent admin password | Handoff and guessing tests |
| User/tenant enumeration | Privacy leakage and targeted abuse | Generic login/recovery/invite responses, bounded membership results, consistent timing/error behavior | Enumeration test matrix |
| Ambiguous username/email matching | Wrong-account login or privacy leak | Explicit identifier kinds, normalization, tenant realm scoping, ambiguity rejection, verified-email policy | Collision fixture tests |
| Unauthorized academic linking | Wrong person gains academic access | Académico owns link, explicit service contract, exact matching/verification, deliberate admin action, audit, no name-only matching | Link conflict/authorization tests |
| Stolen or misused Académico service credential | Unauthorized internal verification or identity enumeration | 256-bit-or-greater server-only secret, constant-time comparison, HTTPS/private network, bounded overlap rotation, no browser use, no mutation authority, throttling and safe audit | Current/previous/wrong/JWT/browser service-auth tests and rotation exercise |
| Forged or stale propagated link actor | Cross-tenant or unauthorized academic link | Re-read actor user/session/active membership/tenant/current `TENANT_ADMIN` role from Identity DB; no caller roles, implicit `SYSTEM_ADMIN`, or impersonation | Actor revocation, inactive membership, non-admin, system-admin, and cross-tenant tests |
| Over-privileged system-admin support | Broad data exposure | No implicit tenant context, explicit elevation/reason, step-up auth, scoped support session, audit, no silent impersonation | Support-path review |
| CSRF/XSS/open redirect | Token theft or unwanted mutations | SameSite cookies, exact trusted-origin checks independent of CORS, Fetch Metadata defense in depth, output encoding, allowlisted redirects, secure headers, input validation | Browser origin/CORS and cookie tests |
| Resend/provider outage | Activation cannot complete or state is lost | Durable invitation/outbox state, retries, idempotency, visible delivery status, manual resend | Provider-failure integration tests |
| Audit tampering or secret leakage | Weak incident response/privacy harm | Append-only behavior, restricted reads, safe metadata allowlist, correlation IDs, retention policy | Redaction and access tests |
| Replay of internal event/callback | Duplicate or cross-tenant mutation | Signed/authenticated callbacks, event IDs, timestamps, replay window, idempotent consumers, context recheck | Replay tests |
| Denial of service | Authentication unavailable | Request/body limits, bounded queries, rate limits, queue backpressure, circuit breakers, health endpoints | Load/limit tests |
| Clock/key configuration error | Invalid or overlong sessions | UTC storage, bounded clock skew, key overlap, operational alerts, time-boundary tests | Time-skew and rotation tests |
| Data retention/privacy failure | Regulatory or trust impact | Minimize profile data, retention/deletion policy, coarse device/IP metadata, no academic data in Identity | Privacy review |
| *(ADR-0013, aceptado 2026-12-17)* Multi-audience token replay into BL-002 or Identity | Unauthorized reads or unintended writes in BL-002 | Distinct executive audience (`edupay-bl-executive-api`), primary-audience check in Identity (`edupay-academico-api`), dedicated read-only namespace (`/api/integrations/executive/v1/*`), strict role check (`DIRECTIVO`/`TENANT_ADMIN`), `TenantCanonicalMapping` + `Tenant.isActive` fail-closed, local admin auth untouched | BL-002 ADR-0031 & Identity ADR-0013 negative tests |
| *(ADR-0013, aceptado 2026-12-17)* `DIRECTIVO` privilege escalation or DIE access | Unauthorized writes or sensitive DIE exposure | No implicit capabilities in Identity, `DIRECTIVO` excluded from `resolve-eligible-personnel`, `TENANT_ADMIN`-only management in `MANAGED_ROLES`, session revocation on role change, read-only capability in Académico | Identity & Académico negative authorization tests |
| *(ADR-0013, aceptado 2026-12-17)* Untrusted origin / CSRF from executive panel | Session hijack or unauthorized refresh | Exact origin allowlist (`https://direccion.edupay.baselogic.cl`) in `IDENTITY_TRUSTED_WEB_ORIGINS`, `Origin` check independent of CORS, `__Host-` `HttpOnly` `Secure` `SameSite=Lax` cookie, BL-002 CORS kept closed | Browser origin/cookie tests |

## Required operational controls

- Secrets and signing keys are managed outside source control and rotated by an owned runbook.
- Authentication failures, refresh reuse, activation guessing, role changes, session revocations, and support elevations are observable without logging secrets.
- Browser JSON responses, errors, audit metadata, and application logs must not contain refresh-cookie values; `Set-Cookie` headers are treated as secret-bearing output and are not logged.
- Identity and Académico correlate events through request/correlation IDs and `sid`, but each service owns its audit stream.
- Internal service credentials remain only in server-side managed secret custody. Rotation uses an explicitly expiring previous-token overlap no longer than 24 hours; token values never enter logs, errors, audit metadata, documentation, or browsers.
- Production internal traffic uses HTTPS and/or a private trusted network. Gateways retain the internal routes as backend-only, preserve correlation IDs, enforce bounded bodies, and do not publish them through browser routing.
- Restore testing proves that revocation, invitation, and audit state are backed up consistently enough for the agreed RTO/RPO.
- Security review occurs before exposing the no-email activation handoff to a pilot school.
