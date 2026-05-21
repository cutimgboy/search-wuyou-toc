const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  listMigrations,
  applyMigrations,
  getMigrationStatus
} = require('../src/db/migrations');

async function makeTempMigrations(files) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-migrations-'));
  for (const [name, content] of Object.entries(files)) {
    await fs.writeFile(path.join(dir, name), content);
  }
  return dir;
}

function makeClient(appliedRows = []) {
  const queries = [];
  const applied = new Map(appliedRows.map((row) => [row.version, row]));

  return {
    queries,
    async query(sql, params = []) {
      queries.push({ sql, params });
      if (/select version, name, checksum/.test(sql)) {
        return { rows: Array.from(applied.values()) };
      }
      if (/insert into schema_migrations/.test(sql)) {
        const [version, name, checksum, executionMs] = params;
        applied.set(version, { version, name, checksum, execution_ms: executionMs });
        return { rows: [] };
      }
      return { rows: [] };
    }
  };
}

test('listMigrations loads ordered sql files with include expansion and checksums', async () => {
  const dir = await makeTempMigrations({
    '002_add_jobs.sql': 'create table jobs(id bigint);',
    '001_initial.sql': '-- @include ./included.sql\nselect 1;',
    'included.sql': 'create table included(id bigint);'
  });

  const migrations = await listMigrations({ migrationsDir: dir });

  assert.deepEqual(migrations.map((m) => m.version), ['001', '002']);
  assert.equal(migrations[0].name, 'initial');
  assert.match(migrations[0].sql, /create table included/);
  assert.match(migrations[0].checksum, /^[a-f0-9]{64}$/);
});

test('default initial migration is a materialized immutable baseline', async () => {
  const migrations = await listMigrations();

  assert.equal(migrations[0].version, '001');
  assert.match(migrations[0].sql, /create table if not exists jobs/);
  assert.doesNotMatch(migrations[0].sql, /@include/);
});

test('followup image migration adds job metadata and send tracking idempotency table', async () => {
  const migrations = await listMigrations();
  const migration = migrations.find((item) => item.filename === '006_followup_image.sql');

  assert.ok(migration, '006_followup_image.sql should be present');
  assert.match(migration.sql, /add column if not exists followup_image jsonb/);
  assert.match(migration.sql, /create table if not exists followup_image_sends/);
  assert.match(migration.sql, /unique \(job_key, boss_encrypt_geek_id\)/);
  assert.match(migration.sql, /unknown_after_click/);
});

test('applyMigrations creates metadata table and applies only pending migrations in transactions', async () => {
  const dir = await makeTempMigrations({
    '001_initial.sql': 'create table one(id bigint);',
    '002_second.sql': 'alter table one add column name text;'
  });
  const all = await listMigrations({ migrationsDir: dir });
  const client = makeClient([{ version: '001', name: 'initial', checksum: all[0].checksum }]);

  const result = await applyMigrations(client, { migrationsDir: dir });

  assert.deepEqual(result.applied.map((m) => m.version), ['002']);
  assert.equal(result.skipped.length, 1);
  assert.ok(client.queries.some((q) => /create table if not exists schema_migrations/.test(q.sql)));
  assert.ok(client.queries.some((q) => q.sql === 'BEGIN'));
  assert.ok(client.queries.some((q) => q.sql === 'COMMIT'));
  assert.ok(client.queries.some((q) => /alter table one add column name text/.test(q.sql)));
});

test('applyMigrations rejects modified already-applied migrations by checksum', async () => {
  const dir = await makeTempMigrations({
    '001_initial.sql': 'select 1;'
  });
  const client = makeClient([{ version: '001', name: 'initial', checksum: 'bad-checksum' }]);

  await assert.rejects(
    () => applyMigrations(client, { migrationsDir: dir }),
    /checksum mismatch.*001/
  );
});

test('getMigrationStatus reports pending and applied migrations without applying sql', async () => {
  const dir = await makeTempMigrations({
    '001_initial.sql': 'select 1;',
    '002_next.sql': 'select 2;'
  });
  const all = await listMigrations({ migrationsDir: dir });
  const client = makeClient([{ version: '001', name: 'initial', checksum: all[0].checksum }]);

  const status = await getMigrationStatus(client, { migrationsDir: dir });

  assert.deepEqual(status.applied.map((m) => m.version), ['001']);
  assert.deepEqual(status.pending.map((m) => m.version), ['002']);
  assert.equal(client.queries.some((q) => /select 2/.test(q.sql)), false);
});
