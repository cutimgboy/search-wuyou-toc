const { Pool } = require('pg');
const { config } = require('../config');
const { createSqlitePool, isSqliteUrl } = require('./sqlite-pool');

const pool = createPool(config.databaseUrl);

function createPool(connectionString) {
  if (isSqliteUrl(connectionString)) {
    return createSqlitePool(connectionString);
  }
  return new Pool({ connectionString });
}

module.exports = {
  pool,
  createPool
};
