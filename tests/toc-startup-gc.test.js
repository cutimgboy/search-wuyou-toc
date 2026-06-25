const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { gcProvisioningAccounts } = require('../src/bootstrap');

test('启动 GC:删 provisioning 临时号并关其崩溃残留 Chrome,不动正式账号/浏览器', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    // 账号1=正式(seed,默认实例9223);账号2=provisioning(残留 9224);账号3=正式(9225)
    await pool.query("insert into boss_accounts (id, display_name, status) values (2, '临时号', 'provisioning')");
    await pool.query("insert into browser_instances (boss_account_id, cdp_endpoint, debug_port) values (2, 'http://127.0.0.1:9224', 9224)");
    await pool.query("insert into boss_accounts (id, display_name, status) values (3, '账号三', 'active')");
    await pool.query("insert into browser_instances (boss_account_id, cdp_endpoint, debug_port) values (3, 'http://127.0.0.1:9225', 9225)");

    const closed = [];
    const r = await gcProvisioningAccounts(pool, {
      makeCdpClient: ({ endpoint }) => ({ closeBrowser: async () => { closed.push(endpoint); return { ok: true }; } })
    });

    assert.equal(r.removed, 1);
    assert.equal(r.closedBrowsers, 1);
    assert.deepEqual(closed, ['http://127.0.0.1:9224'], '只关临时号的浏览器');
    // provisioning 账号 + 实例已删(cascade)
    assert.equal((await pool.query('select id from boss_accounts where id = 2')).rows.length, 0);
    assert.equal((await pool.query('select id from browser_instances where boss_account_id = 2')).rows.length, 0);
    // 正式账号 1、3 + 其实例完好
    assert.equal(
      (await pool.query("select id from boss_accounts where status = 'active' order by id")).rows.map((x) => x.id).join(','),
      '1,3'
    );
    assert.equal((await pool.query('select id from browser_instances where boss_account_id = 3')).rows.length, 1);
  } finally {
    await pool.end();
  }
});

test('启动 GC:无 provisioning 账号时 no-op,不触达任何浏览器', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  try {
    let called = false;
    const r = await gcProvisioningAccounts(pool, {
      makeCdpClient: () => ({ closeBrowser: async () => { called = true; } })
    });
    assert.equal(r.removed, 0);
    assert.equal(r.closedBrowsers, 0);
    assert.equal(called, false, '无临时号不应触达浏览器');
  } finally {
    await pool.end();
  }
});
