const test = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeQuery,
  normalizeParam,
  returnsRows,
  toPlainRow
} = require('../src/db/sqlite-pool');

// ── PG→SQLite 纯方言翻译 golden 快照 ──────────────────────────────────────────
// SqlitePool 让面向 PG 写的服务 SQL(占位符 $1/$2、Date/boolean/JSON 参数、RETURNING)
// 透明跑在 node:sqlite 上。这些纯函数是该兼容层的核心契约,任何漂移都会让某条服务
// SQL 在 SQLite 下与 PG 下行为不一致(参数错位、类型错绑、读写判定错)。本套件用确定
// 输入逐值固化当前行为,作为 P7「方言吸收」改动的安全网:重构必须保持这些值逐字不变。

test('golden: normalizeQuery 把 $N 占位符按出现顺序重绑定为 ?', () => {
  // 顺序占位符:$1/$2 → ?/?,参数顺序不变
  assert.deepEqual(
    normalizeQuery('SELECT * FROM t WHERE a = $1 AND b = $2', [10, 20]),
    { sql: 'SELECT * FROM t WHERE a = ? AND b = ?', params: [10, 20] }
  );
});

test('golden: normalizeQuery 按占位符在文本中的出现顺序(而非 $N 数值)重排参数', () => {
  // $2 先出现 → 先绑 params[1];SQLite 的 ? 是位置绑定,故按文本顺序重排
  assert.deepEqual(
    normalizeQuery('UPDATE t SET b = $2 WHERE a = $1', ['A', 'B']),
    { sql: 'UPDATE t SET b = ? WHERE a = ?', params: ['B', 'A'] }
  );
});

test('golden: normalizeQuery 复用的 $1 会被展开为多个 ? 并重复绑值', () => {
  // PG 中 $1 可复用一次绑定;翻译后每个 ? 各绑一次,值重复(既有行为,需固化)
  assert.deepEqual(
    normalizeQuery('SELECT $1::text, coalesce($1, $2)', ['X', 'Y']),
    { sql: 'SELECT ?::text, coalesce(?, ?)', params: ['X', 'X', 'Y'] }
  );
});

test('golden: normalizeQuery 无占位符时回退为 params.map(normalizeParam)', () => {
  assert.deepEqual(
    normalizeQuery('INSERT INTO t (flag) VALUES (?)', [true]),
    { sql: 'INSERT INTO t (flag) VALUES (?)', params: [1] }
  );
  // 完全无参数
  assert.deepEqual(normalizeQuery('SELECT 1', []), { sql: 'SELECT 1', params: [] });
});

test('golden: normalizeQuery 在翻译占位符的同时对每个参数做 normalizeParam', () => {
  const d = new Date('2026-01-02T03:04:05.000Z');
  assert.deepEqual(
    normalizeQuery('INSERT INTO t (a, b, c) VALUES ($1, $2, $3)', [d, false, { k: 1 }]),
    { sql: 'INSERT INTO t (a, b, c) VALUES (?, ?, ?)', params: ['2026-01-02T03:04:05.000Z', 0, '{"k":1}'] }
  );
});

test('golden: normalizeParam 类型映射(PG 类型 → SQLite 可绑值)', () => {
  assert.equal(normalizeParam(undefined), null, 'undefined → null');
  assert.equal(normalizeParam(null), null, 'null → null(不进对象分支)');
  assert.equal(normalizeParam(true), 1, 'boolean true → 1');
  assert.equal(normalizeParam(false), 0, 'boolean false → 0');
  assert.equal(normalizeParam(new Date('2026-06-18T00:00:00.000Z')), '2026-06-18T00:00:00.000Z', 'Date → ISO 串');
  assert.equal(normalizeParam([1, 'a', true]), '[1,"a",true]', '数组 → JSON 串');
  assert.equal(normalizeParam({ a: 1, b: 'x' }), '{"a":1,"b":"x"}', '对象 → JSON 串');
  assert.equal(normalizeParam(42), 42, '数字原样');
  assert.equal(normalizeParam('hello'), 'hello', '字符串原样');
  assert.equal(normalizeParam(0), 0, '0 原样(非 undefined)');
  assert.equal(normalizeParam(''), '', '空串原样');
});

test('golden: returnsRows 判定哪些语句走 statement.all(读)', () => {
  assert.equal(returnsRows('SELECT * FROM t'), true);
  assert.equal(returnsRows('select 1'), true, '小写关键字');
  // 契约:正则锚定位置 0,依赖调用方先 trim;未 trim 的前导空白会被判为「写」
  assert.equal(returnsRows('  select 1'), false, '前导空白 → 不匹配(SqlitePool.query 在调用前已 trim)');
  assert.equal(returnsRows('WITH cte AS (SELECT 1) SELECT * FROM cte'), true);
  assert.equal(returnsRows('PRAGMA foreign_keys'), true);
  assert.equal(returnsRows('INSERT INTO t (a) VALUES (1) RETURNING id'), true, 'RETURNING → 读');
  assert.equal(returnsRows('insert into t (a) values (1)'), false, '无 RETURNING 的 INSERT → 写');
  assert.equal(returnsRows('UPDATE t SET a = 1'), false);
  assert.equal(returnsRows('DELETE FROM t'), false);
});

test('golden: toPlainRow 做浅拷贝(脱离 sqlite 行原型)', () => {
  const raw = { id: 1, name: 'x' };
  const plain = toPlainRow(raw);
  assert.deepEqual(plain, { id: 1, name: 'x' });
  assert.notEqual(plain, raw, '是新对象');
});
