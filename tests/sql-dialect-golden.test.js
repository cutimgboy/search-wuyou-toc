const test = require('node:test');
const assert = require('node:assert/strict');

const { sqlNow } = require('../src/db/sql-dialect');

// ── SQL 方言片段 golden ───────────────────────────────────────────────────
// 集中后的方言 helper 必须与此前散落各服务的三元字面量逐字一致,否则某条 UPDATE 的
// updated_at 在某一方言下会写错表达式。本套件固化两方言输出契约。

test('golden: sqlNow 当前时间戳方言片段', () => {
  assert.equal(sqlNow(false), 'now()', 'PG → now()');
  assert.equal(sqlNow(true), 'current_timestamp', 'SQLite → current_timestamp');
});
