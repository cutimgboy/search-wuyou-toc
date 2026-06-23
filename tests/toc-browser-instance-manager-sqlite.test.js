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

test('BrowserInstanceManager SQLite: busy 实例拒绝并发偷连(抛 browser_busy_try_later),释放后可再获取', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const manager = new BrowserInstanceManager({ pool, fallbackRunner: { id: 'fallback' } });

  try {
    const first = await manager.acquireRunner({ hrAccountId: null, runId: 123 });
    assert.equal(first.instanceId, 1);

    // busy 期间再 acquire:不再 fallback 到同一个 9223,而是拒绝(纵深兜底,呼应全局浏览器锁)
    await assert.rejects(
      manager.acquireRunner({ hrAccountId: null, runId: 456 }),
      (e) => {
        assert.equal(e.message, 'browser_busy_try_later');
        assert.equal(e.code, 'browser_busy');
        return true;
      }
    );

    // 释放后恢复可获取
    await manager.releaseInstance(first.instanceId);
    const again = await manager.acquireRunner({ hrAccountId: null, runId: 789 });
    assert.equal(again.instanceId, 1);
  } finally {
    await pool.end();
  }
});

test('BrowserInstanceManager SQLite: id=1 行缺失(冷启动)回退 fallbackRunner', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const fallbackRunner = { id: 'cold-start-fallback' };
  const manager = new BrowserInstanceManager({ pool, fallbackRunner });

  try {
    // 模拟 bootstrap 尚未 upsert browser_instances 的冷启动:无 id=1 行 → fallbackRunner 兜底(不抛 no_idle)
    await pool.query('delete from browser_instances where id = 1');
    const acquired = await manager.acquireRunner({ hrAccountId: null, runId: 1 });
    assert.equal(acquired.instanceId, null);
    assert.equal(acquired.runner, fallbackRunner);
  } finally {
    await pool.end();
  }
});
