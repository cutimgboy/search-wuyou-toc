const { pool } = require('../src/db/pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { getMigrationStatus } = require('../src/db/migrations');

async function main() {
  if (process.argv.includes('--status')) {
    const status = await getMigrationStatus(pool);
    console.log(JSON.stringify({
      applied: status.applied.map((migration) => migration.version),
      pending: status.pending.map((migration) => migration.version)
    }, null, 2));
    return;
  }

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
