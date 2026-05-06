const test = require('node:test');
const assert = require('node:assert/strict');

const { DiagnosticsService } = require('../src/services/diagnostics-service');

function createPool(handler) {
  return { query: handler };
}

test('DiagnosticsService listFailedRuns filters by event_type pattern, since, errorType, hrAccountId, departmentId', async () => {
  const calls = [];
  const pool = createPool(async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [] };
  });
  const svc = new DiagnosticsService({ pool });
  await svc.listFailedRuns({
    since: '2026-05-06T00:00:00.000Z',
    hrAccountId: 7,
    errorType: 'followup_loop_failed',
    departmentId: 3,
    limit: 25,
    offset: 50
  });

  const call = calls[0];
  assert.match(call.sql, /e\.event_type like '%\\_failed' escape '\\'/);
  assert.match(call.sql, /e\.occurred_at >= \$1/);
  assert.match(call.sql, /e\.event_type = \$2/);
  assert.match(call.sql, /r\.hr_account_id = \$3/);
  assert.match(call.sql, /ha\.department_id = \$4/);
  assert.match(call.sql, /limit \$5 offset \$6/);
  assert.equal(call.params[0] instanceof Date, true);
  assert.equal(call.params[1], 'followup_loop_failed');
  assert.equal(call.params[2], 7);
  assert.equal(call.params[3], 3);
  assert.equal(call.params[4], 25);
  assert.equal(call.params[5], 50);
});

test('DiagnosticsService listFailedRuns defaults to last 24h when since omitted, clamps limit, normalizes offset', async () => {
  const calls = [];
  const pool = createPool(async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [] };
  });
  const svc = new DiagnosticsService({ pool });
  await svc.listFailedRuns({ limit: 9999, offset: -1 });

  const call = calls[0];
  const sinceParam = call.params[0];
  const ageMs = Date.now() - sinceParam.getTime();
  // Should be very close to 24h
  assert.ok(ageMs >= 24 * 60 * 60 * 1000 - 1000 && ageMs <= 24 * 60 * 60 * 1000 + 1000,
    `since should be ~24h ago, got age ${ageMs}ms`);
  // limit clamped to 200, offset >= 0
  assert.equal(call.params[1], 200);
  assert.equal(call.params[2], 0);
});

test('DiagnosticsService listFailedRuns extracts screenshotPath and filterDetails from payload', async () => {
  const pool = createPool(async () => ({
    rows: [{
      event_id: 42,
      event_type: 'followup_loop_failed',
      message: 'job_filter_failed:boss_chat_job_dropdown_not_found',
      payload: {
        screenshotPath: 'tmp/diag/filter-fail-99-1746515820000.jpg',
        filterDetails: { onLogin: false, onSafe: true, href: 'https://www.zhipin.com/safe' },
        somethingElse: 'keep me'
      },
      occurred_at: '2026-05-06T08:00:00.000Z',
      run_id: 99,
      run_key: 'followup:健康顾问_B0047007:1746515800000',
      mode: 'followup',
      run_status: 'failed',
      hr_account_id: 7,
      hr_name: '李四',
      department_id: 3,
      department_name: '销售一部',
      job_id: 11,
      job_key: '健康顾问_B0047007',
      boss_encrypt_job_id: 'B0047007abcd',
      job_name: '健康顾问'
    }]
  }));
  const svc = new DiagnosticsService({ pool });
  const items = await svc.listFailedRuns({});
  assert.equal(items.length, 1);
  const item = items[0];
  assert.equal(item.screenshotPath, 'tmp/diag/filter-fail-99-1746515820000.jpg');
  assert.equal(item.filterDetails.onSafe, true);
  assert.equal(item.hrName, '李四');
  assert.equal(item.departmentName, '销售一部');
  assert.equal(item.jobKey, '健康顾问_B0047007');
  assert.equal(item.bossEncryptJobId, 'B0047007abcd');
  // Payload preserved with the rest
  assert.equal(item.payload.somethingElse, 'keep me');
});

test('DiagnosticsService listFailedRuns parses string payload defensively', async () => {
  const pool = createPool(async () => ({
    rows: [{
      event_id: 1,
      event_type: 'source_loop_failed',
      message: 'oops',
      payload: '{"screenshotPath":"tmp/diag/x.jpg"}',
      occurred_at: '2026-05-06T08:00:00.000Z',
      run_id: 2,
      run_key: 'r-2',
      mode: 'source',
      run_status: 'failed',
      hr_account_id: null,
      hr_name: null,
      department_id: null,
      department_name: null,
      job_id: null,
      job_key: null,
      boss_encrypt_job_id: null,
      job_name: null
    }]
  }));
  const svc = new DiagnosticsService({ pool });
  const [item] = await svc.listFailedRuns({});
  assert.equal(item.screenshotPath, 'tmp/diag/x.jpg');
});

test('DiagnosticsService countFailedRuns mirrors listFailedRuns filters and returns total int', async () => {
  const calls = [];
  const pool = createPool(async (sql, params) => {
    calls.push({ sql, params });
    return { rows: [{ total: 47 }] };
  });
  const svc = new DiagnosticsService({ pool });
  const total = await svc.countFailedRuns({
    since: '2026-05-06T00:00:00.000Z',
    hrAccountId: 7,
    errorType: 'followup_loop_failed',
    departmentId: 3
  });
  assert.equal(total, 47);
  const call = calls[0];
  assert.match(call.sql, /count\(\*\)::int as total/);
  assert.match(call.sql, /e\.event_type like '%\\_failed' escape '\\'/);
  assert.match(call.sql, /e\.event_type = \$2/);
  assert.match(call.sql, /r\.hr_account_id = \$3/);
  assert.match(call.sql, /ha\.department_id = \$4/);
  assert.equal(call.params[1], 'followup_loop_failed');
  assert.equal(call.params[2], 7);
  assert.equal(call.params[3], 3);
});

test('DiagnosticsService aggregateFailures returns total + byErrorType + byHr', async () => {
  const sqls = [];
  const pool = createPool(async (sql) => {
    sqls.push(sql);
    if (sql.includes('group by e.event_type')) {
      return { rows: [
        { event_type: 'followup_loop_failed', count: 12 },
        { event_type: 'source_loop_failed', count: 4 }
      ] };
    }
    if (sql.includes('group by r.hr_account_id, ha.name')) {
      return { rows: [
        { hr_account_id: 7, hr_name: '李四', count: 9 },
        { hr_account_id: null, hr_name: null, count: 3 }
      ] };
    }
    if (sql.includes('count(*)::int as total')) {
      return { rows: [{ total: 16 }] };
    }
    return { rows: [] };
  });
  const svc = new DiagnosticsService({ pool });
  const agg = await svc.aggregateFailures({ since: '2026-05-06T00:00:00.000Z', departmentId: 3 });
  assert.equal(agg.total, 16);
  assert.deepEqual(agg.byErrorType, [
    { eventType: 'followup_loop_failed', count: 12 },
    { eventType: 'source_loop_failed', count: 4 }
  ]);
  // hr_account_id=null 被过滤
  assert.deepEqual(agg.byHr, [{ hrAccountId: 7, hrName: '李四', count: 9 }]);
  // 部门范围参数已注入到三条 SQL
  for (const sql of sqls) {
    assert.match(sql, /ha\.department_id = \$2/);
  }
});
