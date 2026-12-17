# EduPay Identity architecture decision records

Status: accepted decisions; authoritative within the documented scope
Accepted: 2026-08-08

These ADRs turn the Identity architecture into explicit contracts. Records 0001–0012 have explicit owner approval and are authoritative for implementation; any record marked `Propuesto` is pending review and approval. Operational tunables and unrelated follow-up decisions remain in the architecture document’s remaining-unresolved section.

| ADR | Decision | Status |
| --- | --- | --- |
| [0001](ADR-0001-identity-ownership-boundary.md) | Independent Identity ownership boundary | Accepted (2026-08-08) |
| [0002](ADR-0002-membership-context-and-tenant-claims.md) | Membership-derived active tenant context | Accepted (2026-08-08) |
| [0003](ADR-0003-login-identifiers-and-uniqueness.md) | Separate username/email identifiers | Accepted (2026-08-08) |
| [0004](ADR-0004-no-email-activation.md) | One-time no-email activation challenge | Accepted (2026-08-08) |
| [0005](ADR-0005-session-and-token-strategy.md) | Short JWT plus rotated opaque refresh token | Accepted (2026-08-08) |
| [0006](ADR-0006-academic-linking-boundary.md) | Optional academic links owned by Académico | Accepted (2026-08-08) |
| [0007](ADR-0007-identity-api-and-events.md) | Versioned API, JWKS, and durable events | Accepted (2026-08-08) |
| [0008](ADR-0008-existing-admin-coexistence.md) | Leave existing EduPay admin auth untouched | Accepted (2026-08-08) |
| [0009](ADR-0009-browser-session-topology.md) | Browser-safe refresh-cookie and origin topology | Accepted (2026-08-09) |
| [0010](ADR-0010-academico-restricted-service-auth.md) | Restricted Académico service authentication and verification | Accepted (2026-08-09) |
| [0011](ADR-0011-provisioning-idempotency.md) | Transactional membership-provisioning idempotency | Accepted (2026-08-31) |
| [0012](ADR-0012-staff-and-exact-personnel-resolution.md) | STAFF and exact personnel resolution for DIE | Accepted (2026-09-23) |
| [0013](ADR-0013-directivo-role-and-multi-audience.md) | DIRECTIVO role, multi-audience JWT, and executive panel origin | Propuesto (2026-12-17) |
