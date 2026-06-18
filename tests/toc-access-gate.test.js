const test = require('node:test');
const assert = require('node:assert/strict');

const { createTocAccessGate } = require('../src/middleware/toc-access-gate');

class DatabaseSync {}
const sqlitePool = { db: new DatabaseSync() };   // isSqlitePool -> true
const pgPool = {};                                // isSqlitePool -> false

function invoke(gate, req) {
  let nexted = false;
  let status = null;
  let body = null;
  const res = {
    status(c) { status = c; return this; },
    json(b) { body = b; return this; }
  };
  gate(req, res, () => { nexted = true; });
  return { nexted, status, body };
}

test('豁免 /auth/ 与 /agent/:无论何种 pool / 是否登录都放行', () => {
  for (const pool of [sqlitePool, pgPool]) {
    const gate = createTocAccessGate(pool);
    assert.equal(invoke(gate, { path: '/auth/login', user: null }).nexted, true);
    assert.equal(invoke(gate, { path: '/agent/callback', user: null }).nexted, true);
  }
});

test('SQLite(ToC)模式:未登录也整体放行', () => {
  const gate = createTocAccessGate(sqlitePool);
  const r = invoke(gate, { path: '/toc/status', user: null });
  assert.equal(r.nexted, true);
  assert.equal(r.status, null);
});

test('非 SQLite(toB)模式:未登录返回 401 unauthorized', () => {
  const gate = createTocAccessGate(pgPool);
  const r = invoke(gate, { path: '/jobs', user: null });
  assert.equal(r.nexted, false);
  assert.equal(r.status, 401);
  assert.deepEqual(r.body, { error: 'unauthorized' });
});

test('非 SQLite 模式:已登录放行', () => {
  const gate = createTocAccessGate(pgPool);
  const r = invoke(gate, { path: '/jobs', user: { id: 1 } });
  assert.equal(r.nexted, true);
  assert.equal(r.status, null);
});
