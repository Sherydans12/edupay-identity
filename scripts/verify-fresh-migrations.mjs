import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import pg from 'pg';

// Fresh-install check: applies every migration to an empty disposable database, proves the result
// is idempotent (a second `prisma migrate deploy` is a no-op) and that the RoleCode enum and the
// migration ledger match the repository exactly.
const { Client } = pg;
const repo = resolve(import.meta.dirname, '..');
const databaseUrl = process.env.DATABASE_URL;
if (!databaseUrl) throw new Error('Set DATABASE_URL to an empty local disposable PostgreSQL database.');

const url = new URL(databaseUrl);
const databaseName = decodeURIComponent(url.pathname.slice(1));
if (!['localhost', '127.0.0.1', '::1'].includes(url.hostname) || databaseName !== 'identity_fresh_migration_test') {
  throw new Error('Refusing to run: use localhost and database identity_fresh_migration_test only.');
}

const client = new Client({ connectionString: databaseUrl });
await client.connect();
try {
  const existing = await client.query(`
    SELECT to_regclass('public._prisma_migrations') AS ledger, to_regclass('public.identity_users') AS users
  `);
  if (existing.rows[0].ledger || existing.rows[0].users) throw new Error('Refusing to run: target database is not empty.');

  const migrationsPath = resolve(repo, 'prisma', 'migrations');
  const expectedNames = (await readdir(migrationsPath, { withFileTypes: true }))
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const prismaCli = resolve(repo, 'node_modules', 'prisma', 'build', 'index.js');
  const deploy = () =>
    spawnSync(process.execPath, [prismaCli, 'migrate', 'deploy'], {
      cwd: repo,
      env: { ...process.env, DATABASE_URL: databaseUrl },
      encoding: 'utf8',
    });

  const first = deploy();
  if (first.status !== 0) throw new Error(`Fresh prisma migrate deploy failed:\n${first.stdout}\n${first.stderr}`);
  const second = deploy();
  if (second.status !== 0 || !second.stdout.includes('No pending migrations to apply.')) {
    throw new Error(`Second prisma migrate deploy was not a no-op:\n${second.stdout}\n${second.stderr}`);
  }

  const ledger = await client.query(`
    SELECT "migration_name", "checksum", "finished_at" IS NOT NULL AS finished, "rolled_back_at" IS NOT NULL AS rolled_back
    FROM public."_prisma_migrations" ORDER BY "migration_name"
  `);
  if (ledger.rows.map((row) => row.migration_name).join(',') !== expectedNames.join(',')) {
    throw new Error(`Ledger does not match the repository migrations: ${JSON.stringify(ledger.rows.map((row) => row.migration_name))}`);
  }
  for (const row of ledger.rows) {
    const sql = await readFile(resolve(migrationsPath, row.migration_name, 'migration.sql'));
    if (!row.finished || row.rolled_back || row.checksum !== createHash('sha256').update(sql).digest('hex')) {
      throw new Error(`Ledger checksum/finished assertion failed for ${row.migration_name}.`);
    }
  }

  const roles = await client.query(`
    SELECT array_agg(e.enumlabel::text ORDER BY e.enumsortorder) AS labels
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid WHERE t.typname = 'RoleCode'
  `);
  const labels = roles.rows[0].labels;
  for (const required of ['SYSTEM_ADMIN', 'TENANT_ADMIN', 'TEACHER', 'STUDENT', 'GUARDIAN', 'STAFF', 'DIRECTIVO']) {
    if (!labels.includes(required)) throw new Error(`RoleCode is missing ${required}: ${JSON.stringify(labels)}`);
  }
  if (labels.length !== 7) throw new Error(`Unexpected RoleCode labels: ${JSON.stringify(labels)}`);

  // The additive statement itself must be safe to repeat.
  await client.query(`ALTER TYPE "RoleCode" ADD VALUE IF NOT EXISTS 'DIRECTIVO'`);
  console.log(
    `PASS fresh install: ${expectedNames.length} migrations applied, ledger checksums match, ` +
      'second deploy is a no-op, RoleCode contains STAFF and DIRECTIVO.',
  );
} finally {
  await client.end();
}
