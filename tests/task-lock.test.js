const test = require('node:test');
const assert = require('node:assert/strict');

const { TaskLock } = require('../src/services/task-lock');

test('TaskLock tryAcquire succeeds when idle', () => {
  const lock = new TaskLock();
  const acquired = lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  assert.equal(acquired, true);
  assert.equal(lock.isBusy(), true);

  const holder = lock.getHolder();
  assert.equal(holder.runId, 1);
  assert.equal(holder.jobKey, 'j1');
  assert.equal(holder.taskType, 'source');
  assert.ok(holder.acquiredAt);
});

test('TaskLock tryAcquire fails when already held', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  const acquired = lock.tryAcquire({ runId: 2, jobKey: 'j2', taskType: 'followup' });

  assert.equal(acquired, false);
  assert.equal(lock.getHolder().runId, 1);
});

test('TaskLock release frees lock for the correct holder', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  lock.release(1);

  assert.equal(lock.isBusy(), false);
  assert.equal(lock.getHolder(), null);
});

test('TaskLock release is a no-op for a different runId', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  lock.release(999);

  assert.equal(lock.isBusy(), true);
  assert.equal(lock.getHolder().runId, 1);
});

test('TaskLock release is a no-op when idle', () => {
  const lock = new TaskLock();
  lock.release(1);
  assert.equal(lock.isBusy(), false);
});

test('TaskLock getHolder returns a copy, not the internal reference', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  const holder = lock.getHolder();
  holder.runId = 999;

  assert.equal(lock.getHolder().runId, 1);
});

test('TaskLock acquire-release-acquire cycle works', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });
  lock.release(1);

  const acquired = lock.tryAcquire({ runId: 2, jobKey: 'j2', taskType: 'followup' });
  assert.equal(acquired, true);
  assert.equal(lock.getHolder().runId, 2);
});

test('TaskLock heartbeat refreshes activity timestamp', () => {
  let now = 1_000;
  const lock = new TaskLock({ staleMs: 500, clock: () => now });
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  now = 1_400;
  assert.equal(lock.heartbeat(1), true);

  now = 1_800;
  // 400ms since last heartbeat, below 500ms threshold
  assert.deepEqual(lock.reapStale(), []);
  assert.equal(lock.isBusy(), true);
});

test('TaskLock heartbeat returns false for unknown runId', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });
  assert.equal(lock.heartbeat(999), false);
});

test('TaskLock reapStale removes holders idle beyond TTL', () => {
  let now = 0;
  const lock = new TaskLock({ staleMs: 1_000, clock: () => now });
  lock.tryAcquire({ runId: 7, jobKey: 'j7', taskType: 'source', hrAccountId: 42 });

  now = 1_500;
  const reaped = lock.reapStale();

  assert.equal(reaped.length, 1);
  assert.equal(reaped[0].runId, 7);
  assert.equal(reaped[0].hrAccountId, 42);
  assert.ok(reaped[0].idleMs >= 1_000);
  assert.equal(lock.isBusy(42), false);
});

test('TaskLock reapStale with staleMs=0 is a no-op', () => {
  let now = 0;
  const lock = new TaskLock({ staleMs: 0, clock: () => now });
  lock.tryAcquire({ runId: 1, jobKey: 'j1', taskType: 'source' });

  now = 999_999;
  assert.deepEqual(lock.reapStale(), []);
  assert.equal(lock.isBusy(), true);
});

// --- 多账号:账号级锁键 boss:<id>(同账号串行、跨账号并发) ---

test('TaskLock serializes browser actions within the same boss account', () => {
  const lock = new TaskLock();

  const first = lock.tryAcquire({ runId: 11, jobKey: 'j1', taskType: 'source', bossAccountId: 7 });
  assert.equal(first, true);

  // 同账号第二个 run 必须被同一 boss:7 锁挡住(串行)
  const second = lock.tryAcquire({ runId: 12, jobKey: 'j2', taskType: 'followup', bossAccountId: 7 });
  assert.equal(second, false);

  assert.equal(lock.isBusy({ bossAccountId: 7 }), true);
  assert.equal(lock.getHolder({ bossAccountId: 7 }).runId, 11);
});

test('TaskLock allows different boss accounts to run concurrently', () => {
  const lock = new TaskLock();

  const a = lock.tryAcquire({ runId: 21, jobKey: 'jA', taskType: 'source', bossAccountId: 1 });
  const b = lock.tryAcquire({ runId: 22, jobKey: 'jB', taskType: 'source', bossAccountId: 2 });

  // 跨账号各持各的 boss:<id> 锁,互不阻塞
  assert.equal(a, true);
  assert.equal(b, true);

  assert.equal(lock.isBusy({ bossAccountId: 1 }), true);
  assert.equal(lock.isBusy({ bossAccountId: 2 }), true);
  assert.equal(lock.getHolder({ bossAccountId: 1 }).runId, 21);
  assert.equal(lock.getHolder({ bossAccountId: 2 }).runId, 22);
});

test('TaskLock releasing one boss account does not free another', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 31, jobKey: 'jA', taskType: 'source', bossAccountId: 1 });
  lock.tryAcquire({ runId: 32, jobKey: 'jB', taskType: 'source', bossAccountId: 2 });

  lock.release(31);

  // 账号1 释放后可再获取,账号2 仍被占
  assert.equal(lock.isBusy({ bossAccountId: 1 }), false);
  assert.equal(lock.isBusy({ bossAccountId: 2 }), true);

  const reacquired = lock.tryAcquire({ runId: 33, jobKey: 'jA2', taskType: 'followup', bossAccountId: 1 });
  assert.equal(reacquired, true);
  assert.equal(lock.tryAcquire({ runId: 34, jobKey: 'jB2', taskType: 'followup', bossAccountId: 2 }), false);
});

test('TaskLock isBusy without an account reports any boss-account holder', () => {
  const lock = new TaskLock();
  lock.tryAcquire({ runId: 41, jobKey: 'jA', taskType: 'source', bossAccountId: 5 });

  // 无实参 → 全局是否忙(任意持有者)
  assert.equal(lock.isBusy(), true);
  // 指定不同账号 → 不忙
  assert.equal(lock.isBusy({ bossAccountId: 6 }), false);
});
