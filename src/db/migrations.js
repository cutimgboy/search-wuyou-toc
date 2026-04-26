const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_MIGRATIONS_DIR = path.join(__dirname, 'migrations');

function checksumSql(sql) {
  return crypto.createHash('sha256').update(sql).digest('hex');
}

function parseMigrationFilename(filename) {
  const match = /^(\d+)_(.+)\.sql$/.exec(filename);
  if (!match) {
    return null;
  }
  return {
    version: match[1],
    name: match[2].replace(/-/g, '_')
  };
}

async function readSqlWithIncludes(filePath, seen = new Set()) {
  const resolvedPath = path.resolve(filePath);
  if (seen.has(resolvedPath)) {
    throw new Error(`recursive migration include detected: ${resolvedPath}`);
  }
  seen.add(resolvedPath);

  const rawSql = await fs.readFile(resolvedPath, 'utf8');
  const baseDir = path.dirname(resolvedPath);
  const lines = [];

  for (const line of rawSql.split(/\r?\n/)) {
    const includeMatch = /^\s*--\s*@include\s+(.+)\s*$/.exec(line);
    if (!includeMatch) {
      lines.push(line);
      continue;
    }

    const includePath = path.resolve(baseDir, includeMatch[1].trim());
    lines.push(await readSqlWithIncludes(includePath, seen));
  }

  seen.delete(resolvedPath);
  return lines.join('\n');
}

async function listMigrations(options = {}) {
  const migrationsDir = options.migrationsDir || DEFAULT_MIGRATIONS_DIR;
  const entries = await fs.readdir(migrationsDir, { withFileTypes: true });
  const migrations = [];

  for (const entry of entries) {
    if (!entry.isFile()) {
      continue;
    }
    const parsed = parseMigrationFilename(entry.name);
    if (!parsed) {
      continue;
    }

    const filePath = path.join(migrationsDir, entry.name);
    const sql = await readSqlWithIncludes(filePath);
    migrations.push({
      ...parsed,
      filename: entry.name,
      filePath,
      sql,
      checksum: checksumSql(sql)
    });
  }

  migrations.sort((a, b) => a.version.localeCompare(b.version));
  return migrations;
}

async function ensureMigrationTable(client) {
  await client.query(`
    create table if not exists schema_migrations (
      version text primary key,
      name text not null,
      checksum text not null,
      applied_at timestamptz not null default now(),
      execution_ms integer not null default 0
    )
  `);
}

async function loadAppliedMigrations(client) {
  await ensureMigrationTable(client);
  const result = await client.query(
    'select version, name, checksum, applied_at, execution_ms from schema_migrations order by version'
  );
  return result.rows || [];
}

function validateAppliedChecksums(migrations, appliedRows) {
  const known = new Map(migrations.map((migration) => [migration.version, migration]));
  for (const row of appliedRows) {
    const migration = known.get(row.version);
    if (!migration) {
      continue;
    }
    if (row.checksum !== migration.checksum) {
      throw new Error(`schema migration checksum mismatch for ${row.version}; published migrations are immutable`);
    }
  }
}

async function applySingleMigration(client, migration) {
  const startedAt = Date.now();
  await client.query('BEGIN');
  try {
    await client.query(migration.sql);
    await client.query(
      'insert into schema_migrations (version, name, checksum, execution_ms) values ($1, $2, $3, $4)',
      [migration.version, migration.name, migration.checksum, Date.now() - startedAt]
    );
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

async function applyMigrations(client, options = {}) {
  const migrations = await listMigrations(options);
  const appliedRows = await loadAppliedMigrations(client);
  validateAppliedChecksums(migrations, appliedRows);

  const appliedVersions = new Set(appliedRows.map((row) => row.version));
  const applied = [];
  const skipped = [];

  for (const migration of migrations) {
    if (appliedVersions.has(migration.version)) {
      skipped.push(migration);
      continue;
    }
    await applySingleMigration(client, migration);
    applied.push(migration);
  }

  return { migrations, applied, skipped };
}

async function getMigrationStatus(client, options = {}) {
  const migrations = await listMigrations(options);
  const appliedRows = await loadAppliedMigrations(client);
  validateAppliedChecksums(migrations, appliedRows);

  const appliedByVersion = new Map(appliedRows.map((row) => [row.version, row]));
  const applied = [];
  const pending = [];

  for (const migration of migrations) {
    const row = appliedByVersion.get(migration.version);
    if (row) {
      applied.push({ ...migration, appliedAt: row.applied_at, executionMs: row.execution_ms });
    } else {
      pending.push(migration);
    }
  }

  return { migrations, applied, pending };
}

module.exports = {
  DEFAULT_MIGRATIONS_DIR,
  applyMigrations,
  getMigrationStatus,
  listMigrations,
  checksumSql
};
