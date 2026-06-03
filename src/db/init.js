const { applyMigrations } = require('./migrations');
const { isSqlitePool } = require('./sqlite-pool');
const { ensureTocSqliteSchema } = require('./toc-sqlite-schema');

async function ensureDatabaseSchema(client) {
  if (isSqlitePool(client)) {
    await ensureTocSqliteSchema(client);
    return;
  }
  await applyMigrations(client);
}

module.exports = {
  ensureDatabaseSchema
};
