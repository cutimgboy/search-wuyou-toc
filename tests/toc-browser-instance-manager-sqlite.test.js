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

// --- 多账号:按账号取实例命中各自 endpoint;缺实例不复用账号1 ---

async function seedSecondAccountInstance(pool, { accountId, endpoint, port }) {
  await pool.query(
    "insert into boss_accounts (id, display_name, status) values ($1, $2, 'active')",
    [accountId, `账号${accountId}`]
  );
  await pool.query(
    `insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, debug_port, user_data_dir, download_dir)
     values ($1, $2, $3, $4, $5, $6)`,
    [accountId, `Chrome ${accountId}`, endpoint, port, `/profiles/${accountId}`, `/downloads/${accountId}`]
  );
}

test('BrowserInstanceManager SQLite: acquireRunner 按账号命中各自 endpoint(跨账号不串)', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  // 账号1 种子端口 9223;新增账号2 端口 9224
  await seedSecondAccountInstance(pool, { accountId: 2, endpoint: 'http://127.0.0.1:9224', port: 9224 });
  const manager = new BrowserInstanceManager({ pool });

  try {
    // hrAccountId 形参承载 bossAccountId
    const a1 = await manager.acquireRunner({ hrAccountId: 1, runId: 100 });
    const a2 = await manager.acquireRunner({ hrAccountId: 2, runId: 200 });

    // 各自命中各自实例行,跨账号可同时拿到(不抛 browser_busy)
    assert.equal(a1.instanceId, 1);
    assert.equal(a2.instanceId, 2);
    assert.notEqual(a1.runner, a2.runner);

    // 两账号各自被标 busy,互不影响
    const rows = await pool.query(
      'select id, boss_account_id, status, current_run_id from browser_instances order by id'
    );
    const byAccount = new Map(rows.rows.map((r) => [Number(r.boss_account_id), r]));
    assert.equal(byAccount.get(1).status, 'busy');
    assert.equal(byAccount.get(1).current_run_id, 100);
    assert.equal(byAccount.get(2).status, 'busy');
    assert.equal(byAccount.get(2).current_run_id, 200);

    // runner 缓存:同账号再 resolve 复用同一 runner;跨账号是不同 runner(各自 endpoint)
    const r1 = await manager.resolveRunnerForAccount(1);
    const r2 = await manager.resolveRunnerForAccount(2);
    assert.equal(r1, a1.runner);
    assert.equal(r2, a2.runner);
  } finally {
    await pool.end();
  }
});

test('BrowserInstanceManager SQLite: 非默认账号缺实例时抛错,绝不复用账号1', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  // 账号2 已建库但尚未分配 browser_instances 行(向导只 insert 账号、未 allocate/拉起)
  await pool.query(
    "insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')"
  );
  const fallbackRunner = { id: 'account1-fallback' };
  const manager = new BrowserInstanceManager({ pool, fallbackRunner });

  try {
    // 账号2 无实例 → 抛 no_idle,不偷连账号1 的 9223/fallbackRunner
    await assert.rejects(
      manager.acquireRunner({ hrAccountId: 2, runId: 1 }),
      (e) => {
        assert.equal(e.message, 'no_idle_browser_instance_available');
        return true;
      }
    );

    // resolveRunnerForAccount 同理:缺实例只回退默认账号 fallback(null 注入时为 null),不复用账号1实例 runner
    const resolved = await manager.resolveRunnerForAccount(2);
    assert.equal(resolved, fallbackRunner);

    // 账号1 仍可正常获取自己的实例(fallback 仅对默认账号冷启动有效,这里有实例行)
    const a1 = await manager.acquireRunner({ hrAccountId: 1, runId: 9 });
    assert.equal(a1.instanceId, 1);
    assert.notEqual(a1.runner, fallbackRunner);
  } finally {
    await pool.end();
  }
});
