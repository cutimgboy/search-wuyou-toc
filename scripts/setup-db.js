const { pool } = require('../src/db/pool');
const { ensureDatabaseSchema } = require('../src/db/init');

// ToC 单机:只建 SQLite schema。PG migrations(及 --status 迁移状态)已随 PG 移除。
async function main() {
  await ensureDatabaseSchema(pool);
  console.log('database schema is ready');
}

main()
  .catch((error) => {
    console.error(error);
    process.exitCode = 1;
  })
  .finally(async () => {
    await pool.end();
  });
