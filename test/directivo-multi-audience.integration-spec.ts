import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaPg } from '@prisma/adapter-pg';
import { argon2id, hash } from 'argon2';
import { createLocalJWKSet, exportJWK, importPKCS8, jwtVerify, SignJWT } from 'jose';
import request from 'supertest';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { configureApplication } from '../src/bootstrap.js';
import { PrismaClient } from '../src/generated/prisma/client.js';
import {
  LoginIdentifierKind,
  MembershipStatus,
  RoleCode,
  RoleScope,
} from '../src/generated/prisma/enums.js';

const execFileAsync = promisify(execFile);
const databaseUrl = process.env.TEST_DATABASE_URL;
const describeWithDatabase = databaseUrl ? describe : describe.skip;

const issuer = 'https://identity.directivo.test';
const primaryAudience = 'edupay-academico-api';
const secondaryAudience = 'edupay-bl-executive-api';
const panelOrigin = 'https://direccion.edupay.baselogic.cl';
const localPanelOrigin = 'http://localhost:3120';
const refreshCookieName = '__Host-edupay-refresh';
const password = 'directivo-synthetic-password';

describeWithDatabase('DIRECTIVO, multiple audiences and Panel de Dirección origin (PostgreSQL integration)', () => {
  let app: INestApplication;
  let prisma: PrismaClient;
  let directory: string;
  let privateKeyPem: string;
  let tenant: { id: string; handle: string };
  let otherTenant: { id: string; handle: string };
  let directivo: { userId: string; membershipId: string };

  beforeAll(async () => {
    directory = await mkdtemp(join(tmpdir(), 'edupay-identity-directivo-'));
    const privateKeyPath = join(directory, 'private.pem');
    const jwksPath = join(directory, 'public.jwks.json');
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    privateKeyPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
    await writeFile(privateKeyPath, privateKeyPem);
    await writeFile(
      jwksPath,
      JSON.stringify({ keys: [{ ...(await exportJWK(publicKey)), kid: 'directivo-key', alg: 'RS256', use: 'sig' }] }),
    );

    Object.assign(process.env, {
      NODE_ENV: 'test',
      PORT: '3000',
      DATABASE_URL: databaseUrl,
      JWT_ISSUER: issuer,
      JWT_AUDIENCE: `${primaryAudience},${secondaryAudience}`,
      JWT_ACCESS_TTL_SECONDS: '600',
      JWT_ALGORITHM: 'RS256',
      JWT_KEY_ID: 'directivo-key',
      JWT_PRIVATE_KEY_PATH: privateKeyPath,
      JWT_PUBLIC_JWKS_PATH: jwksPath,
      JWKS_CACHE_MAX_AGE_SECONDS: '300',
      IDENTITY_TRUSTED_WEB_ORIGINS: `https://academico.test,${panelOrigin},${localPanelOrigin}`,
      IDENTITY_COOKIE_SECURE: 'true',
      IDENTITY_REFRESH_COOKIE_SAMESITE: 'lax',
      ARGON2_MEMORY_COST: '8192',
      ARGON2_TIME_COST: '2',
      ARGON2_PARALLELISM: '1',
      ARGON2_HASH_LENGTH: '32',
      ARGON2_SALT_LENGTH: '16',
      OPAQUE_TOKEN_BYTES: '32',
      REFRESH_IDLE_TTL_SECONDS: '2592000',
      SESSION_ABSOLUTE_TTL_SECONDS: '7776000',
      LOGOUT_ALL_REAUTH_MAX_AGE_SECONDS: '600',
      PASSWORD_LOCK_THRESHOLD: '100',
      PASSWORD_LOCK_SECONDS: '900',
      RATE_LIMIT_WINDOW_SECONDS: '900',
      RATE_LIMIT_LOGIN_MAX: '1000',
      RATE_LIMIT_REFRESH_MAX: '1000',
    });

    const { AppModule } = await import('../src/app.module.js');
    const moduleFixture = await Test.createTestingModule({ imports: [AppModule] }).compile();
    app = moduleFixture.createNestApplication();
    configureApplication(app);
    await app.listen(0, '127.0.0.1');
    prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: databaseUrl! }) });
  });

  beforeEach(async () => {
    await clearDatabase(prisma);
    tenant = { id: randomUUID(), handle: `directivo-a-${randomUUID().slice(0, 8)}` };
    otherTenant = { id: randomUUID(), handle: `directivo-b-${randomUUID().slice(0, 8)}` };
    await prisma.tenantRealm.createMany({ data: [tenant, otherTenant] });
    await createMember(tenant, 'panel.admin', [RoleCode.TENANT_ADMIN]);
    directivo = await createMember(tenant, 'panel.director', [RoleCode.DIRECTIVO]);
  });

  afterAll(async () => {
    if (prisma) await clearDatabase(prisma);
    if (app) await app.close();
    if (prisma) await prisma.$disconnect();
    if (directory) await rm(directory, { recursive: true, force: true });
  });

  it('signs a DIRECTIVO access token with an ordered aud array and tenant claims, and Identity accepts it', async () => {
    const login = await loginDirectivo().expect(200);
    const { payload } = await verifyWithPublishedJwks(login.body.accessToken, { audience: primaryAudience });

    expect(payload.aud).toEqual([primaryAudience, secondaryAudience]);
    expect(payload).toMatchObject({
      iss: issuer,
      sub: directivo.userId,
      tenant_id: tenant.id,
      membership_id: directivo.membershipId,
      roles: [RoleCode.DIRECTIVO],
    });
    expect(payload.exp! - payload.iat!).toBeLessThanOrEqual(600);
    expect(payload).not.toHaveProperty('email');
    expect(payload).not.toHaveProperty('username');
    await verifyWithPublishedJwks(login.body.accessToken, { audience: secondaryAudience });
    await expect(verifyWithPublishedJwks(login.body.accessToken, { audience: 'edupay-other-api' })).rejects.toBeDefined();

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .expect(200);
  });

  it('rejects at Identity a token that carries only the secondary audience, even with a live session', async () => {
    const login = await loginDirectivo().expect(200);
    const common = {
      sid: login.body.sessionId,
      scope: ['academic:use'],
      amr: ['password'],
      auth_time: Math.floor(Date.now() / 1_000),
      tenant_id: tenant.id,
      membership_id: directivo.membershipId,
      roles: [RoleCode.DIRECTIVO],
    };

    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${await signToken(common, secondaryAudience)}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${await signToken(common, [secondaryAudience, 'edupay-other-api'])}`)
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${await signToken(common, [secondaryAudience, primaryAudience])}`)
      .expect(200);
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${await signToken(common, primaryAudience)}`)
      .expect(200);
  });

  it('keeps the approved JWKS consumer contract valid for multi-audience tokens (verify-academico-jwks-contract.mjs)', async () => {
    const login = await loginDirectivo().expect(200);
    const baseUrl = await app.getUrl();
    const run = (expectedAudience: string) =>
      execFileAsync(process.execPath, [resolve(import.meta.dirname, '..', 'scripts', 'verify-academico-jwks-contract.mjs')], {
        env: {
          PATH: process.env.PATH,
          IDENTITY_BASE_URL: baseUrl.replace('[::1]', 'localhost'),
          IDENTITY_ACCESS_TOKEN: login.body.accessToken,
          IDENTITY_EXPECTED_ISSUER: issuer,
          IDENTITY_EXPECTED_AUDIENCE: expectedAudience,
        },
      });

    const academico = await run(primaryAudience);
    expect(JSON.parse(academico.stdout)).toMatchObject({ valid: true, subject: directivo.userId, tenantContext: true });
    expect(JSON.parse((await run(secondaryAudience)).stdout)).toMatchObject({ valid: true, tenantContext: true });
    await expect(run('edupay-other-api')).rejects.toMatchObject({ code: 1 });
  });

  it('serves the Panel de Dirección origin with the host-only HttpOnly refresh cookie and rejects unlisted origins', async () => {
    const login = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', panelOrigin)
      .send({ tenantHandle: tenant.handle, identifier: 'panel.director', password })
      .expect(200);
    expect(login.headers['access-control-allow-origin']).toBe(panelOrigin);
    expect(login.headers['access-control-allow-credentials']).toBe('true');
    expect(login.body).not.toHaveProperty('refreshToken');
    expect(login.body.activeMembership.roles).toEqual([RoleCode.DIRECTIVO]);
    const cookie = login.headers['set-cookie']![0]!;
    expect(cookie).toMatch(
      new RegExp(`^${refreshCookieName}=[^;]+; Max-Age=\\d+; Path=/; Expires=[^;]+; HttpOnly; Secure; SameSite=Lax$`),
    );
    expect(cookie).not.toContain('Domain=');
    const cookiePair = cookie.split(';', 1)[0]!;

    const preflight = await request(app.getHttpServer())
      .options('/api/v1/auth/refresh')
      .set('Origin', panelOrigin)
      .set('Access-Control-Request-Method', 'POST')
      .expect(204);
    expect(preflight.headers['access-control-allow-origin']).toBe(panelOrigin);
    const localLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', localPanelOrigin)
      .send({ tenantHandle: tenant.handle, identifier: 'panel.director', password })
      .expect(200);
    expect(localLogin.headers['access-control-allow-origin']).toBe(localPanelOrigin);

    const refreshed = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', panelOrigin)
      .set('Cookie', cookiePair)
      .send({})
      .expect(200);
    expect(refreshed.headers['set-cookie']![0]).toContain(`${refreshCookieName}=`);
    expect(refreshed.body).not.toHaveProperty('refreshToken');

    const hostileOrigins = [
      'https://direccion.edupay.baselogic.cl.evil.test',
      'http://direccion.edupay.baselogic.cl',
      'https://direccion.edupay.baselogic.cl:8443',
      'https://evil-direccion.edupay.baselogic.cl',
      'https://edupay.baselogic.cl',
      'http://localhost:3999',
    ];
    for (const origin of hostileOrigins) {
      const login = await request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', origin)
        .send({ tenantHandle: tenant.handle, identifier: 'panel.director', password })
        .expect(403);
      expect(login.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
      expect(login.headers['set-cookie']).toBeUndefined();
      expect(login.headers['access-control-allow-origin']).toBeUndefined();
      expect(login.body).not.toHaveProperty('accessToken');

      const refresh = await request(app.getHttpServer())
        .post('/api/v1/auth/refresh')
        .set('Origin', origin)
        .set('Sec-Fetch-Site', 'cross-site')
        .set('Cookie', refreshed.headers['set-cookie']![0]!.split(';', 1)[0]!)
        .send({})
        .expect(403);
      expect(refresh.body.error.code).toBe('ORIGIN_NOT_ALLOWED');
      const hostilePreflight = await request(app.getHttpServer())
        .options('/api/v1/auth/refresh')
        .set('Origin', origin)
        .set('Access-Control-Request-Method', 'POST');
      expect(hostilePreflight.headers['access-control-allow-origin']).toBeUndefined();
    }
  });

  it('refuses browser refresh for a revoked DIRECTIVO membership and for a changed role set', async () => {
    const browserLogin = () =>
      request(app.getHttpServer())
        .post('/api/v1/auth/login')
        .set('Origin', panelOrigin)
        .send({ tenantHandle: tenant.handle, identifier: 'panel.director', password })
        .expect(200);
    const cookieOf = (response: request.Response) => response.headers['set-cookie']![0]!.split(';', 1)[0]!;
    const adminLogin = await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ tenantHandle: tenant.handle, identifier: 'panel.admin', password })
      .expect(200);
    const adminAuth = `Bearer ${adminLogin.body.accessToken}`;

    const first = await browserLogin();
    await request(app.getHttpServer())
      .patch(`/api/v1/tenants/${tenant.id}/memberships/${directivo.membershipId}`)
      .set('Authorization', adminAuth)
      .send({ roles: [RoleCode.TEACHER] })
      .expect(200);
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', panelOrigin)
      .set('Cookie', cookieOf(first))
      .send({})
      .expect(401);
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${first.body.accessToken}`)
      .expect(401);

    await request(app.getHttpServer())
      .patch(`/api/v1/tenants/${tenant.id}/memberships/${directivo.membershipId}`)
      .set('Authorization', adminAuth)
      .send({ roles: [RoleCode.DIRECTIVO] })
      .expect(200);
    const second = await browserLogin();
    await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', panelOrigin)
      .set('Cookie', cookieOf(second))
      .send({})
      .expect(200);
    const third = await browserLogin();
    await request(app.getHttpServer())
      .post(`/api/v1/tenants/${tenant.id}/memberships/${directivo.membershipId}/revoke`)
      .set('Authorization', adminAuth)
      .expect(201);
    const revokedRefresh = await request(app.getHttpServer())
      .post('/api/v1/auth/refresh')
      .set('Origin', panelOrigin)
      .set('Cookie', cookieOf(third))
      .send({})
      .expect(401);
    expect(revokedRefresh.body).not.toHaveProperty('accessToken');
    await request(app.getHttpServer())
      .get('/api/v1/auth/me')
      .set('Authorization', `Bearer ${third.body.accessToken}`)
      .expect(401);
    await request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .set('Origin', panelOrigin)
      .send({ tenantHandle: tenant.handle, identifier: 'panel.director', password })
      .expect(401);
  });

  it('does not let a DIRECTIVO token of one tenant act on another tenant', async () => {
    await createMember(otherTenant, 'panel.director', [RoleCode.DIRECTIVO]);
    const login = await loginDirectivo().expect(200);
    const { payload } = await verifyWithPublishedJwks(login.body.accessToken, { audience: primaryAudience });
    expect(payload.tenant_id).toBe(tenant.id);

    await request(app.getHttpServer())
      .post(`/api/v1/tenants/${otherTenant.id}/memberships`)
      .set('Authorization', `Bearer ${login.body.accessToken}`)
      .send({ institutionalUsername: 'intruso', roles: [RoleCode.DIRECTIVO] })
      .expect(404);
    expect(await prisma.tenantMembership.count({ where: { tenantRealmId: otherTenant.id } })).toBe(1);
  });

  function loginDirectivo() {
    return request(app.getHttpServer())
      .post('/api/v1/auth/login')
      .send({ tenantHandle: tenant.handle, identifier: 'panel.director', password });
  }

  async function verifyWithPublishedJwks(token: string, options: { audience: string }) {
    const jwks = await request(app.getHttpServer()).get('/.well-known/jwks.json').expect(200);
    return jwtVerify(token, createLocalJWKSet(jwks.body), { issuer, audience: options.audience });
  }

  async function signToken(claims: Record<string, unknown>, audience: string | string[]): Promise<string> {
    const now = Math.floor(Date.now() / 1_000);
    return new SignJWT(claims)
      .setProtectedHeader({ alg: 'RS256', kid: 'directivo-key', typ: 'JWT' })
      .setIssuer(issuer)
      .setAudience(audience)
      .setSubject(directivo.userId)
      .setJti(randomUUID())
      .setIssuedAt(now)
      .setNotBefore(now)
      .setExpirationTime(now + 600)
      .sign(await importPKCS8(privateKeyPem, 'RS256'));
  }

  async function createMember(
    realm: { id: string },
    username: string,
    roles: RoleCode[],
  ): Promise<{ userId: string; membershipId: string }> {
    const user = await prisma.identityUser.create({ data: {} });
    await prisma.passwordCredential.create({
      data: {
        userId: user.id,
        passwordHash: await hash(password, { type: argon2id, memoryCost: 8192, timeCost: 2, parallelism: 1, hashLength: 32 }),
        passwordSetAt: new Date(),
      },
    });
    await prisma.loginIdentifier.create({
      data: { userId: user.id, tenantRealmId: realm.id, kind: LoginIdentifierKind.USERNAME, normalizedValue: username },
    });
    const membership = await prisma.tenantMembership.create({
      data: { userId: user.id, tenantRealmId: realm.id, status: MembershipStatus.ACTIVE, activatedAt: new Date() },
    });
    for (const code of roles) {
      const role =
        (await prisma.role.findUnique({ where: { code } })) ??
        (await prisma.role.create({ data: { id: randomUUID(), code, scope: RoleScope.TENANT } }));
      await prisma.membershipRole.create({ data: { membershipId: membership.id, roleId: role.id } });
    }
    return { userId: user.id, membershipId: membership.id };
  }
});

async function clearDatabase(prisma: PrismaClient): Promise<void> {
  await prisma.provisioningIdempotencyReceipt.deleteMany();
  await prisma.outboxEvent.deleteMany();
  await prisma.authAuditEvent.deleteMany();
  await prisma.invitation.deleteMany();
  await prisma.activationChallenge.deleteMany();
  await prisma.passwordResetToken.deleteMany();
  await prisma.refreshToken.deleteMany();
  await prisma.session.deleteMany();
  await prisma.membershipRole.deleteMany();
  await prisma.userRole.deleteMany();
  await prisma.loginIdentifier.deleteMany();
  await prisma.tenantMembership.deleteMany();
  await prisma.role.deleteMany();
  await prisma.tenantRealm.deleteMany();
  await prisma.passwordCredential.deleteMany();
  await prisma.identityUser.deleteMany();
}
