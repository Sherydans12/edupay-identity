# ADR-0013: Rol `DIRECTIVO`, múltiples audiencias JWT y origen del Panel de Dirección

- **Estado:** Aceptado (2026-12-17)
- **Decisión relacionada:** [ADR-0005](ADR-0005-session-and-token-strategy.md), [ADR-0008](ADR-0008-existing-admin-coexistence.md), [ADR-0009](ADR-0009-browser-session-topology.md), [ADR-0012](ADR-0012-staff-and-exact-personnel-resolution.md), `EduPayAcademico` ADR-0030, `BL-002` ADR-0031
- **Alcance de este corte:** Solo documentación (ADR y contratos). Pendiente de implementación en el siguiente corte; no incluye código, migraciones ejecutadas ni despliegues.

## Contexto

El 17 de diciembre de 2026 se aprobó el diseño y las decisiones definitivas del **Panel de Dirección** (`edupay-direccion`), una aplicación web nueva e independiente (Next.js con BFF del lado servidor), de solo lectura, destinada a director y sostenedor, autenticada con EduPay Identity y sin base de dominio propia. El navegador solo se comunica con el BFF del panel y con EduPay Identity; el acceso a BL-002 se realiza desde el BFF mediante validación del JWT de Identity vía JWKS en un namespace ejecutivo de solo lectura (`/api/integrations/executive/v1/*`, sin abrir CORS de BL-002 ni alterar la autenticación local de la contadora).

En la base verificada (`85db35536a34daed206652fd5235e4951bcb647b`), Identity presenta tres brechas para soportar este flujo:

1. `RoleCode` (`prisma/schema.prisma:33-40`) contiene únicamente `SYSTEM_ADMIN`, `TENANT_ADMIN`, `STAFF`, `TEACHER`, `STUDENT` y `GUARDIAN`. Reutilizar `TENANT_ADMIN` otorgaría escritura académica total y acceso automático a DIE (ADR-0023 de Académico).
2. `JWT_AUDIENCE` está definido como un único `string` (`src/config/environment.ts:68`) y se firma tal cual en `JwtSigningService.signAccessToken` (`src/jwt/jwt-signing.service.ts:54`) y se verifica en `JwtVerificationService.verifyAccessToken` (`src/jwt/jwt-verification.service.ts:54`). Aunque `accessClaimsSchema` ya acepta `aud` como string o arreglo (`src/jwt/jwt-verification.service.ts:12`), la configuración y la firma no soportan múltiples audiencias.
3. El origen web del Panel de Dirección aún no forma parte de `IDENTITY_TRUSTED_WEB_ORIGINS` (`src/config/environment.ts:97`).

## Decisión

### 1. Nuevo rol tenant-scoped `DIRECTIVO`

- Se agrega `DIRECTIVO` al enum `RoleCode` (`prisma/schema.prisma:33-40`) con alcance `RoleScope.TENANT`.
- **Convención de nombre:** aunque los valores actuales de `RoleCode` están en inglés, se adopta `DIRECTIVO` por decisión aprobada el 17 de diciembre de 2026 para reflejar con precisión el dominio escolar chileno (director y sostenedor).
- **Semántica en Identity:** `DIRECTIVO` es un rol de membership de tenant de solo lectura. En Identity **no** concede capacidades administrativas, docentes, financieras, de escritura ni acceso DIE. Cada servicio consumidor (Académico y BL-002) evalúa explícitamente qué lecturas autoriza para `DIRECTIVO`.
- **Un colegio a la vez:** un sostenedor o directivo con múltiples memberships opera un único tenant activo por sesión y JWT. El cambio de colegio reutiliza el endpoint existente `POST /api/v1/auth/sessions/current-context` (`src/auth/auth.controller.ts:106`, `docs/architecture/api-contracts.md:92`), que verifica titularidad y estado activo antes de emitir un nuevo access token.
- **DTOs:** `src/auth/auth.dto.ts:78-79, 97-98` ya valida `roles` con `@IsEnum(RoleCode, { each: true })`; al regenerar Prisma Client aceptará `DIRECTIVO`.

### 2. Gobernanza del rol: `TENANT_ADMIN` gestiona `DIRECTIVO` (`MANAGED_ROLES`)

- **Decisión aprobada:** incluir `RoleCode.DIRECTIVO` en `MANAGED_ROLES` (`src/auth/account-lifecycle.service.ts:59-63`), junto a `STUDENT`, `TEACHER` y `STAFF`, de modo que únicamente `TENANT_ADMIN` del mismo tenant pueda asignarlo, modificarlo o revocarlo mediante el ciclo de cuentas existente.
- **Justificación:**
  1. **Ausencia de escalamiento de privilegios:** `TENANT_ADMIN` ya posee privilegios superiores en Académico (escritura y acceso DIE) y está explícitamente autorizado en el namespace ejecutivo de solo lectura de BL-002 (`roles ∈ {DIRECTIVO, TENANT_ADMIN}`, `BL-002` ADR-0031). Permitirle otorgar `DIRECTIVO` no le concede acceso a datos que no pueda leer ya.
  2. **Consistencia con el precedente `STAFF` (ADR-0012):** el ciclo de vida HTTP existente (`src/auth/account-lifecycle.service.ts:1159, 1175-1178`) exige `TENANT_ADMIN` y no cuenta con un endpoint HTTP de aprovisionamiento de memberships por `SYSTEM_ADMIN`.
  3. **Seguridad operativa y auditoría inmediata:** reutiliza la creación sin contraseñas conocidas por administradores (invitación por correo o reto de activación de un solo uso), la idempotencia transaccional (ADR-0011), la auditoría durable (`identity.membership.created.v1`, `identity.role.changed.v1`, `identity.membership.revoked.v1`) y la revocación automática de sesiones al cambiar o revocar el rol.
  4. **Aislamiento horizontal y no auto-escalamiento:** `assertManagedRoles` (`src/auth/account-lifecycle.service.ts:1175-1178`) y la validación de rol del actor (`src/auth/account-lifecycle.service.ts:1155-1163`) impiden que `DIRECTIVO`, `STAFF`, `TEACHER`, `STUDENT` o `GUARDIAN` gestionen memberships o asignen roles.

### 3. Exclusión explícita de DIE

- En la resolución S2S exacta de personal elegible para DIE (`POST /internal/v1/tenant-memberships/resolve-eligible-personnel`, `src/internal-academic/internal-academic.service.ts:276-278`), `DIRECTIVO` **permanece excluido** de `eligibleRole` (`STAFF`, `TEACHER`, `TENANT_ADMIN`).
- Una membership que solo tenga `DIRECTIVO` recibirá la misma respuesta no enumerativa `IDENTITY_LINK_NOT_VERIFIED` que un usuario desconocido, inactivo o de otro tenant.
- Esta exclusión respeta ADR-0023 de Académico y ADR-0012 de Identity. Si una persona posee `DIRECTIVO` y adicionalmente otro rol elegible en la misma membership, la elegibilidad DIE seguirá gobernada por los roles explícitamente permitidos y por `DieAccessService` en Académico (sin otorgar DIE por `DIRECTIVO`).

### 4. Múltiples audiencias JWT (`JWT_AUDIENCE`)

- **Contrato aprobado:** ampliar el parser de `JWT_AUDIENCE` en `src/config/environment.ts:68` para aceptar una lista separada por comas de audiencias no vacías, recortadas y sin duplicados, donde el primer valor corresponde a la **audiencia primaria**:
  - Configuración productiva acordada: `JWT_AUDIENCE=edupay-academico-api,edupay-bl-executive-api`.
  - Si hay **1** audiencia, se firma como `string` (100 % retrocompatible con el comportamiento actual).
  - Si hay **2 o más** audiencias, se firma como `string[]` (RFC 7519 §4.1.3) mediante `.setAudience(...)` en `src/jwt/jwt-signing.service.ts:54`.
  - Se prohíben valores vacíos, comodines (`*`) y audiencias duplicadas.
- **Verificación interna en Identity (regla aprobada):** cuando `JWT_AUDIENCE` contenga varios valores, `JwtVerificationService.verifyAccessToken` (`src/jwt/jwt-verification.service.ts:52-58`) **exige que el token incluya la audiencia primaria** (el primer valor configurado, `edupay-academico-api`), pasando `audience: primaryAudience` a `jose` `jwtVerify`, manteniendo `accessClaimsSchema` (`src/jwt/jwt-verification.service.ts:12`, que acepta `string | string[]`) y el tope `JWT_ACCESS_TTL_SECONDS <= 600` (`src/config/environment.ts:69`). Así un token que contenga solo una audiencia secundaria no es aceptado por los endpoints propios de Identity.
- **Audiencias aprobadas:**
  - Académico (primaria): `edupay-academico-api` (sin cambio; `scripts/verify-academico-jwks-contract.mjs:6,12,22` continúa validando `IDENTITY_EXPECTED_AUDIENCE=edupay-academico-api`).
  - BL-002 ejecutivo (solo lectura): `edupay-bl-executive-api`.
- **Límite de emisión y alcance:** un token multi-audiencia mantiene el TTL corto (`<= 600 s`) y no altera los claims de tenant (`tenant_id`, `membership_id`, `roles`). Cada servicio valida estrictamente su propia audiencia y rechaza roles no autorizados (BL-002 acepta exclusivamente `roles ∈ {DIRECTIVO, TENANT_ADMIN}` en `/api/integrations/executive/v1/*`; nunca acepta tokens de Identity en controladores administrativos locales).
- **Nota de privacidad:** Identity no emite ni almacena RUN/IPE en claims del JWT. La revelación de RUN/IPE de alumnos ocurre en Académico con su auditoría existente (ADR-0030); BL-002 no revela RUT de apoderados en el MVP (ADR-0031).

### 5. Origen web del Panel de Dirección

- Se aprueba agregar el origen exacto **`https://direccion.edupay.baselogic.cl`** (y el puerto `http://localhost:<puerto>` correspondiente en desarrollo local) a `IDENTITY_TRUSTED_WEB_ORIGINS` (`src/config/environment.ts:97`).
- Se mantiene intacta la topología de ADR-0009: cookie `HttpOnly`, `Secure`, `Path=/`, prefijo `__Host-` y `SameSite=Lax` (al compartir sitio `*.edupay.baselogic.cl` con `identity.edupay.baselogic.cl`), validación exacta de `Origin` independiente de CORS en refresh/logout, y access token exclusivamente en memoria (nunca en `localStorage`/`sessionStorage`).
- **Alcance operativo (DNS y Coolify):** la configuración de DNS y del recurso Coolify para `https://direccion.edupay.baselogic.cl` queda explícitamente diferida a un **corte de publicación posterior, con autorización aparte**.
- **Sin cambios en la autenticación local de BL-002:** Identity no comparte tablas, cookies ni contraseñas con BL-002 (ADR-0008). BL-002 únicamente consume el JWKS público (`GET /.well-known/jwks.json`, `src/jwt/jwks.controller.ts:9`).

## Migración aditiva propuesta e impacto en scripts

### Migración SQL (no ejecutada en este corte)

Ruta propuesta: `prisma/migrations/<YYYYMMDDHHMMSS>_add_directivo_role/migration.sql` (siguiente migración tras `20260924000000_add_staff_role`, pasando de 4 a 5 migraciones en total).

```sql
ALTER TYPE "RoleCode" ADD VALUE IF NOT EXISTS 'DIRECTIVO';
```

- Es aditiva e idempotente, siguiendo exactamente el patrón de `prisma/migrations/20260924000000_add_staff_role/migration.sql:1`.
- La fila en la tabla `roles` (`scope = TENANT`) se crea bajo demanda mediante `ensureTenantRole` (`src/auth/account-lifecycle.service.ts:259, 408, 1045`); no requiere seed productivo manual.

### Impacto en scripts que cuentan migraciones

Al implementar la migración N° 5, fallarán los controles que exigen exactamente 4 migraciones:

1. **`EduPayIdentity/scripts/verify-provisioning-idempotency-upgrade.mjs`** (líneas 30-34 y 123-130):
   - Verifica `result.migration_count !== 4` (L125) y la lista exacta `expectedNames` (las 3 migraciones históricas + `20260924000000_add_staff_role`, L123).
   - **Acción en implementación:** actualizarlo o acompañarlo de un script dedicado de upgrade 4 → 5 que preserve los 4 checksums históricos, el usuario/tenant/receipt sintéticos y confirme la presencia de `STAFF` y `DIRECTIVO` en `pg_enum`.
2. **`EduPayAcademico/scripts/verify-die-migration-runners.ps1`** (líneas 148-159, 200-208 y 211):
   - Compara la lista exacta `$expectedIdentityNames` de 4 migraciones (L148-159) y exige `$freshIdentityCounts -ne '4|1'` (L205: 4 filas en `_prisma_migrations` y 1 fila `STAFF` en `pg_enum`).
   - **Acción en implementación:** conservarlo como evidencia histórica del release DIE o reemplazarlo por un script de verificación del nuevo release que valide las 5 migraciones, sus checksums exactos y ambos valores (`STAFF` y `DIRECTIVO`).

## Actualizaciones documentales relacionadas en este corte

- `docs/decisions/README.md`: registra `ADR-0013` con estado `Accepted (2026-12-17)`.
- `docs/architecture/api-contracts.md`: documenta el contrato aceptado de `ADR-0013` (`DIRECTIVO` en `MANAGED_ROLES`, `aud` multi-audiencia con verificación de audiencia primaria, exclusión de DIE, origen `https://direccion.edupay.baselogic.cl`).
- `docs/security/threat-model.md`: incorpora la frontera de confianza aceptada hacia `edupay-direccion` y el consumo JWKS de BL-002 (namespace ejecutivo), junto con sus amenazas y mitigaciones.

## Pruebas mínimas obligatorias (corte de implementación)

Según la sección 3.1 punto 7 del análisis base (`PANEL_DIRECCION_DISENO.md`):

### En EduPay Identity
- Migración fresca e idempotente (re-ejecución de `prisma migrate deploy`) y upgrade desde las 4 migraciones históricas preservando todos los checksums y datos sintéticos existentes.
- Creación/aprovisionamiento, activación y login de una membership `DIRECTIVO` (solo permitida a `TENANT_ADMIN` del mismo tenant).
- Rechazo de auto-escalamiento (un `DIRECTIVO` no puede asignarse `TENANT_ADMIN` ni otro rol).
- Rechazo (`403`) de asignación o modificación de `DIRECTIVO` por `TEACHER`, `STAFF`, `DIRECTIVO`, `STUDENT` o `GUARDIAN`.
- Revocación de sesión y de membership `DIRECTIVO` (refresh rechazado; cambio de rol revoca sesiones activas).
- Exclusión de `DIRECTIVO` en `POST /internal/v1/tenant-memberships/resolve-eligible-personnel` (respuesta `IDENTITY_LINK_NOT_VERIFIED`, indistinguible de inactivo/desconocido/cross-tenant).
- Aislamiento cross-tenant con 2 tenants sintéticos.
- Emisión y verificación de JWT con 1 audiencia (`string`) y múltiples audiencias (`string[]`), rechazando configuración con comodines, vacíos o duplicados; verificación interna de Identity acepta tokens que incluyan la audiencia primaria (`edupay-academico-api`) y rechaza tokens que contengan únicamente la audiencia secundaria (`edupay-bl-executive-api`).
- Contrato JWKS (`scripts/verify-academico-jwks-contract.mjs`) validando `IDENTITY_EXPECTED_AUDIENCE=edupay-academico-api` sobre tokens multi-audiencia.
- Validación de `Origin` confiable y cookie `__Host-edupay-refresh` para `https://direccion.edupay.baselogic.cl`, rechazando orígenes no listados.

### En EduPay Académico (verificación coordinada)
- JWT con `DIRECTIVO` aceptado en los `GET` autorizados con `ReadAcademicStructure`.
- JWT con `DIRECTIVO` rechazado (`403`) en **todas** las mutaciones (`POST`/`PATCH`/`PUT`/`DELETE`).
- Rechazo (`403`) en `GET /api/v1/die/*`.
- Rechazo (`403`/`404`) en `student-context/*` y `teacher-context/*`.
- Rechazo (`403`) ante selector cross-tenant distinto al del JWT.
- Rechazo cuando la sesión o membership está revocada en endpoints con `@RequireCurrentIdentityStatus()`.

## Orden de despliegue obligatorio y rollback

> **Motivo crítico:** EduPay Académico valida el claim `roles` del JWT con un `z.enum(identityRoles)` estricto (`EduPayAcademico/apps/api/src/identity/jwks-identity-access-token-verifier.ts:23`). Si EduPay Identity emite un token con `DIRECTIVO` antes de desplegar Académico actualizado, Académico rechazará ese JWT con `401 Unauthorized` (`The access token is invalid.`).

### Secuencia obligatoria

1. **EduPay Académico (primero, en paralelo con paso 2):** desplegar la versión de API y Web que acepta `DIRECTIVO` en `identityRoles`, incorpora `ReadAcademicStructure` / `academicReadScope()`, expone los endpoints de lectura acordados, audita la revelación de RUN/IPE mediante `ACADEMIC_AUDIT_PORT`, habilita el alta de cuentas `DIRECTIVO` solo para `TENANT_ADMIN` y muestra el aviso con enlace al Panel de Dirección en `apps/web` para usuarios `DIRECTIVO`. Confirmar que `IDENTITY_AUDIENCE` coincide con la audiencia académica existente (Académico ya acepta `aud` como string o arreglo en `jwks-identity-access-token-verifier.ts:15`).
2. **BL-002 (primero, en paralelo con paso 1):** desplegar `BL BACK` con `IdentityJwksReadGuard`, la exclusión segura `{ tenantId: null, isSuperAdmin: false }` en `TenantMiddleware` y el namespace `/api/integrations/executive/v1/*` configurado con `IDENTITY_ISSUER`, `IDENTITY_JWKS_URI` e `IDENTITY_EXECUTIVE_AUDIENCE=edupay-bl-executive-api`. El MVP de BL-002 **no** incluye cambios de esquema (los índices compuestos quedan diferidos y `RUN_MIGRATIONS` permanece `false`). Verificar que la autenticación local de la contadora no presenta regresiones.
3. **EduPay Identity (después de verificar pasos 1 y 2):** aplicar la migración aditiva idempotente de `RoleCode` (`DIRECTIVO`) tras verificar ledger, backup y ensayo en clon; desplegar Identity con soporte multi-audiencia (`JWT_AUDIENCE=edupay-academico-api,edupay-bl-executive-api`, exigiendo internamente la audiencia primaria) y el origen exacto `https://direccion.edupay.baselogic.cl` en `IDENTITY_TRUSTED_WEB_ORIGINS`. Verificar que los tokens existentes siguen siendo aceptados por Académico y que las rutas DIE excluyen `DIRECTIVO`.
4. **Habilitación final (solo tras verificar paso 3):** en un corte de publicación posterior con autorización específica para DNS y Coolify, desplegar la aplicación independiente `edupay-direccion` (Next.js + BFF) en `https://direccion.edupay.baselogic.cl` y, recién entonces, provisionar/asignar las primeras memberships con rol `DIRECTIVO` y ejecutar las pruebas de humo con datos sintéticos.

### Rollback por servicio

- **Panel de Dirección (`edupay-direccion`):** detener o revertir el servicio/imagen en Coolify. No almacena datos de dominio propios; Académico, Identity y BL-002 siguen operando sin cambios.
- **Memberships `DIRECTIVO`:** revocar o suspender las memberships `DIRECTIVO` desde Identity (corta las sesiones activas y el refresh; los access tokens vigentes expiran como máximo en `JWT_ACCESS_TTL_SECONDS`, ≤ 600 s).
- **EduPay Identity:** revertir la configuración (`JWT_AUDIENCE` de vuelta al valor único `edupay-academico-api` y retirar `https://direccion.edupay.baselogic.cl` de `IDENTITY_TRUSTED_WEB_ORIGINS`) y la imagen al digest anterior pinneado. **No** eliminar el valor `'DIRECTIVO'` del enum PostgreSQL `RoleCode` (PostgreSQL no soporta `DROP VALUE` de forma segura; el valor inactivo en el enum es inocuo si ninguna membership lo usa).
- **BL-002:** revertir la imagen de `BL BACK` al digest anterior pinneado y retirar las variables `IDENTITY_*` nuevas. Los endpoints ejecutivos dejan de responder, no hay cambios de esquema que revertir en el MVP y la autenticación local de la contadora permanece intacta.
- **EduPay Académico:** revertir las imágenes de API/Web al digest anterior pinneado **únicamente después** de confirmar que Identity no está emitiendo tokens con `DIRECTIVO` ni con audiencias incompatibles (paso de rollback de Identity y revocación de memberships completados).

## Estado de decisiones

Todas las decisiones de alcance de `ADR-0013` quedaron cerradas y aceptadas el **2026-12-17**:

- `DIRECTIVO` entra en `MANAGED_ROLES` (gestionado exclusivamente por `TENANT_ADMIN` del mismo tenant).
- Audiencias definitivas: `edupay-academico-api` (primaria) y `edupay-bl-executive-api`; verificación interna en Identity exige la audiencia primaria.
- Origen productivo del panel: `https://direccion.edupay.baselogic.cl` (DNS y Coolify en un corte de publicación posterior, con autorización aparte).

## Registro de implementación (2026-12-18)

Implementado en la rama `codex/panel-direccion-identity` (sin merge, publicación ni despliegue). Precisiones respecto del texto del ADR:

- La migración se llama `20261218000000_add_directivo_role` y contiene solo `ALTER TYPE "RoleCode" ADD VALUE IF NOT EXISTS 'DIRECTIVO';`.
- La exclusión DIE queda como allowlist explícita (`DIE_ELIGIBLE_ROLES`: `STAFF`, `TEACHER`, `TENANT_ADMIN`); el comportamiento no cambia, solo deja de depender de una comparación implícita.
- Además de vacíos, comodines y duplicados, el parser de `JWT_AUDIENCE` rechaza espacios dentro de un valor. El valor validado se expone internamente como `string[]`; el `aud` firmado con una sola audiencia sigue siendo `string`.
- `scripts/verify-provisioning-idempotency-upgrade.mjs` se actualizó en lugar de crear un script 4 → 5 aparte: por defecto parte del ledger productivo de 4 migraciones (`UPGRADE_BASELINE_MIGRATIONS=3` conserva la ruta antigua) y comprueba que un segundo `migrate deploy` no cambia nada. Se agregó `scripts/verify-fresh-migrations.mjs` para la instalación fresca.
- `EduPayAcademico/scripts/verify-die-migration-runners.ps1` pertenece a otro repositorio y no se modificó: sigue siendo evidencia histórica del release DIE (4 migraciones, `4|1`).
