const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { BrowserInstanceManager } = require('../src/services/browser-instance-manager');

test('BrowserInstanceManager SQLite acquires and releases the single local browser instance', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const manager = new BrowserInstanceManager({ pool });

  try {
    const acquired = await manager.acquireRunner({ hrAccountId: null, runId: 123 });
    assert.equal(acquired.instanceId, 1);
    assert.ok(acquired.runner);

    const busy = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(busy.rows[0].status, 'busy');
    assert.equal(busy.rows[0].current_run_id, 123);

    await manager.releaseInstance(acquired.instanceId);
    const idle = await pool.query('select status, current_run_id from browser_instances where id = 1');
    assert.equal(idle.rows[0].status, 'idle');
    assert.equal(idle.rows[0].current_run_id, null);
  } finally {
    await pool.end();
  }
});
