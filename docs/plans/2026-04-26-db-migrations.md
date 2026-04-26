# Database Migrations Implementation Plan

**Goal:** Add a standard schema_migrations based database migration runner so customer upgrades can track and apply DB changes deterministically.

**Architecture:** Keep existing `schema.sql` and `enterprise-schema.sql` as the baseline migration, then introduce ordered SQL files under `src/db/migrations/` plus `src/db/migrations.js` to apply pending migrations and record checksums. `scripts/setup-db.js` becomes the single customer-facing DB setup/upgrade command and calls the migration runner.

**Tech Stack:** Node CommonJS, PostgreSQL `pg`, `node:test`, shell install script.

---

### Task 1: Migration runner tests

**Files:**
- Create: `tests/db-migrations.test.js`

**Steps:**
1. Write failing tests for listing migrations, checksum generation, and applying only pending migrations using a fake client.
2. Run `node --test tests/db-migrations.test.js`; expect module not found / API missing.

### Task 2: Migration runner implementation

**Files:**
- Create: `src/db/migrations.js`
- Create: `src/db/migrations/001_initial_schema.sql`
- Modify: `src/db/init.js`
- Modify: `scripts/setup-db.js`

**Steps:**
1. Implement migration discovery sorted by filename.
2. Ensure `schema_migrations` table exists.
3. Validate checksum for already-applied versions.
4. Apply pending migrations in transactions and record version/name/checksum/execution_ms.
5. Make `ensureDatabaseSchema` call the migration runner.
6. Keep `scripts/setup-db.js` unchanged at command surface.

### Task 3: Install/docs guardrails

**Files:**
- Modify: `install.sh`
- Modify: `DEPLOY.md`
- Modify: `tests/delivery-upgrade.test.js`

**Steps:**
1. Add install commands `db-migrate` and `db-status` as aliases around setup-db/status behavior.
2. Document migration table and expand/migrate/contract rule.
3. Add tests asserting the install docs/scripts expose migration commands and schema_migrations language.

### Task 4: Verification

Run:
- `node --test tests/db-migrations.test.js tests/delivery-upgrade.test.js tests/install-script.test.js`
- `bash -n install.sh pack.sh deliver.sh`
- targeted customer boundary tests.
