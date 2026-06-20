const { ensureTocSqliteSchema } = require('./toc-sqlite-schema');

// ToC 单机:仅 SQLite schema。PG migrations 已随 toB 拆分移除。
async function ensureDatabaseSchema(client) {
  await ensureTocSqliteSchema(client);
}

module.exports = {
  ensureDatabaseSchema
};
