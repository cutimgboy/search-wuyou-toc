const { config } = require('../config');
const { createSqlitePool } = require('./sqlite-pool');

// ToC 单机:数据库恒为 SQLite(DATABASE_URL = sqlite:...)。PG 路径已随 toB 拆分移除。
const pool = createPool(config.databaseUrl);

function createPool(connectionString) {
  return createSqlitePool(connectionString);
}

module.exports = {
  pool,
  createPool
};
