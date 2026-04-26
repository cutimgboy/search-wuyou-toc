const { applyMigrations } = require('./migrations');

async function ensureDatabaseSchema(client) {
  await applyMigrations(client);
}

module.exports = {
  ensureDatabaseSchema
};
