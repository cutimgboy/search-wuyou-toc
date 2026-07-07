const test = require('node:test');
const assert = require('node:assert/strict');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { JobService } = require('../src/services/job-service');

async function withJobService(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const events = [];
  const service = new JobService({
    pool,
    agentService: {
      recordRunEvent: async (event) => {
        events.push(event);
        return { ok: true };
      }
    }
  });

  try {
    await callback({ pool, service, events });
  } finally {
    await pool.end();
  }
}

test('JobService upsertJobsBatch writes BOSS jobs into toC SQLite', async () => {
  await withJobService(async ({ service, events }) => {
    const result = await service.upsertJobsBatch({
      runId: 12,
      eventId: 'jobs:12',
      sequence: 2,
      occurredAt: '2026-06-02T08:00:00.000Z',
      jobs: [
        {
          bossEncryptJobId: 'job-a',
          jobKey: 'boss:job-a',
          jobName: 'Node.js 工程师',
          city: '上海',
          salary: '20-35K',
          jdText: '负责招聘系统开发',
          metadata: { source: 'boss-cli', viewCount: 12, concatCount: 5, interestCount: 2 }
        }
      ]
    });

    assert.equal(result.ok, true);
    assert.equal(result.syncedCount, 1);
    assert.equal(events.length, 1);
    assert.equal(events[0].eventType, 'jobs_batch_synced');

    const jobs = await service.listJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].boss_encrypt_job_id, 'job-a');
    assert.equal(jobs[0].candidate_count, 0);
    assert.equal(jobs[0].responded_count, 0);
    assert.equal(jobs[0].boss_view_count, 12);
    assert.equal(jobs[0].boss_communicated_count, 5);
    assert.equal(jobs[0].boss_interest_count, 2);
  });
});

test('JobService list-only sync preserves cached JD detail and merges metadata', async () => {
  await withJobService(async ({ service }) => {
    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [
        {
          bossEncryptJobId: 'job-a',
          jobKey: 'boss:job-a',
          jobName: '销售专员',
          city: '重庆',
          salary: '8-10K',
          jdText: '旧 JD 缓存',
          metadata: { detailSyncedAt: '2026-06-01T00:00:00.000Z', detailRaw: { company: '百融' } }
        }
      ]
    });

    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [
        {
          bossEncryptJobId: 'job-a',
          jobKey: 'boss:job-a',
          jobName: '销售专员',
          city: '重庆',
          salary: '9-12K',
          jdText: null,
          metadata: { syncMode: 'list_only', viewCount: 99 }
        }
      ]
    });

    const detail = await service.getJobDetail('job-a', { bossAccountId: 1 });
    const metadata = JSON.parse(detail.sync_metadata);
    assert.equal(detail.jd_text, '旧 JD 缓存');
    assert.equal(detail.salary, '9-12K');
    assert.equal(metadata.detailSyncedAt, '2026-06-01T00:00:00.000Z');
    assert.equal(metadata.syncMode, 'list_only');
    assert.equal(metadata.viewCount, 99);
  });
});

test('JobService lazily fetches BOSS job detail only when requested', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const service = new JobService({
    pool,
    agentService: {
      createRun: async (payload) => {
        calls.push({ command: 'createRun', ...payload });
        return { id: 321, runKey: payload.runKey, status: 'pending' };
      },
      recordRunEvent: async (event) => {
        calls.push({ command: 'recordRunEvent', eventType: event.eventType });
        return { ok: true };
      },
      runJobDetailSync: async (payload) => {
        calls.push({ command: 'runJobDetailSync', ...payload });
        return { ok: true, job: { description: '负责大客户销售', city: '重庆', salary: '10-15K', company: '百融' } };
      }
    }
  });

  try {
    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '销售专员', salary: '8-10K' }]
    });

    const localOnly = await service.getJobDetail('job-a', { bossAccountId: 1 });
    assert.equal(localOnly.jd_text, null);
    assert.equal(calls.some((call) => call.command === 'runJobDetailSync'), false);

    const hydrated = await service.getJobDetail('job-a', { bossAccountId: 1, hydrateBossDetail: true });
    assert.equal(hydrated.jd_text, '负责大客户销售');
    assert.equal(hydrated.salary, '10-15K');
    assert.deepEqual(
      calls.find((call) => call.command === 'runJobDetailSync'),
      { command: 'runJobDetailSync', runId: 321, bossEncryptJobId: 'job-a' }
    );
    const metadata = JSON.parse(hydrated.sync_metadata);
    assert.equal(metadata.detailSource, 'boss_cli_job_detail');
    assert.ok(metadata.detailSyncedAt);
  } finally {
    await pool.end();
  }
});

test('JobService full sync marks jobs missing from BOSS job list offline without deleting history', async () => {
  await withJobService(async ({ service }) => {
    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [
        { bossEncryptJobId: 'job-old', jobKey: 'boss:job-old', jobName: '旧账号岗位' },
        { bossEncryptJobId: 'job-keep', jobKey: 'boss:job-keep', jobName: '保留岗位' }
      ]
    });

    const result = await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [{ bossEncryptJobId: 'job-keep', jobKey: 'boss:job-keep', jobName: '保留岗位' }],
      markMissingOffline: true
    });

    assert.equal(result.syncedCount, 1);
    assert.equal(result.missingOfflineCount, 1);

    const jobs = await service.listJobs({ bossAccountId: 1 });
    const byId = Object.fromEntries(jobs.map((job) => [job.boss_encrypt_job_id, job]));
    assert.equal(byId['job-keep'].status, 'open');
    assert.equal(byId['job-old'].status, 'offline');
  });
});

test('JobService updateJobShelfState runs BOSS shelf action and updates local status', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const events = [];
  const service = new JobService({
    pool,
    agentService: {
      createRun: async (payload) => {
        calls.push({ command: 'createRun', ...payload });
        return { id: 123, runKey: payload.runKey, status: 'pending' };
      },
      recordRunEvent: async (event) => {
        events.push(event);
        return { ok: true };
      },
      runJobShelfAction: async (payload) => {
        calls.push({ command: 'runJobShelfAction', ...payload });
        return { ok: true };
      }
    }
  });

  try {
    await service.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '销售专员', status: 'closed' }]
    });

    const result = await service.updateJobShelfState('job-a', 'open');

    assert.equal(result.ok, true);
    assert.equal(result.status, 'open');
    assert.equal(result.item.status, 'open');
    assert.equal(calls[0].command, 'createRun');
    assert.equal(calls[0].mode, 'job_shelf_open');
    assert.deepEqual(calls[1], {
      command: 'runJobShelfAction',
      runId: 123,
      bossEncryptJobId: 'job-a',
      action: 'open'
    });
    assert.ok(events.some((event) => event.eventType === 'job_shelf_requested'));
    assert.ok(events.some((event) => event.eventType === 'job_shelf_completed'));
  } finally {
    await pool.end();
  }
});

test('JobService updateJobShelfState blocks repeated shelf actions within one hour', async () => {
  await withJobService(async ({ pool, service }) => {
    await service.upsertJobsBatch({
      jobs: [{ bossEncryptJobId: 'job-a', jobKey: 'boss:job-a', jobName: '销售专员', status: 'open' }]
    });
    await pool.query(
      `insert into sourcing_runs (run_key, boss_account_id, job_id, mode, status, started_at, completed_at)
       select 'recent-shelf', 1, id, 'job_shelf_close', 'completed', $2, $2
         from jobs
        where boss_encrypt_job_id = $1`,
      ['job-a', new Date().toISOString()]
    );

    await assert.rejects(
      () => service.updateJobShelfState('job-a', 'close'),
      (error) => {
        assert.equal(error.code, 'job_shelf_cooldown');
        assert.ok(error.remainingSeconds > 0);
        return true;
      }
    );
  });
});

test('JobService incremental upsert does not mark unrelated jobs offline', async () => {
  await withJobService(async ({ service }) => {
    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [{ bossEncryptJobId: 'job-old', jobKey: 'boss:job-old', jobName: '旧岗位' }]
    });
    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [{ bossEncryptJobId: 'job-new', jobKey: 'boss:job-new', jobName: '新岗位' }]
    });

    const jobs = await service.listJobs({ bossAccountId: 1 });
    const byId = Object.fromEntries(jobs.map((job) => [job.boss_encrypt_job_id, job]));
    assert.equal(byId['job-old'].status, 'open');
    assert.equal(byId['job-new'].status, 'open');
  });
});

test('JobService SQLite isolates jobs per boss account (same job_key/encrypt id stored twice)', async () => {
  await withJobService(async ({ pool, service }) => {
    // 新增账号2(account↔instance 仍由 schema 默认账号1种子;这里只需账号行)
    await pool.query(
      "insert into boss_accounts (id, display_name, status) values (2, '账号2', 'active')"
    );

    // 账号1 与 账号2 各存同一个 job_key / 同一个 boss_encrypt_job_id 一份
    await service.upsertJobsBatch({
      bossAccountId: 1,
      jobs: [{ bossEncryptJobId: 'job-shared', jobKey: 'boss:job-shared', jobName: '账号1的岗位', city: '上海' }]
    });
    await service.upsertJobsBatch({
      bossAccountId: 2,
      jobs: [{ bossEncryptJobId: 'job-shared', jobKey: 'boss:job-shared', jobName: '账号2的岗位', city: '北京' }]
    });

    // 复合唯一 (boss_account_id, boss_encrypt_job_id):两行各存,不互相覆盖
    const total = await pool.query('select count(*) as c from jobs');
    assert.equal(Number(total.rows[0].c), 2);

    // listJobs 按账号隔离:各自只见自己的
    const jobs1 = await service.listJobs({ bossAccountId: 1 });
    const jobs2 = await service.listJobs({ bossAccountId: 2 });
    assert.equal(jobs1.length, 1);
    assert.equal(jobs2.length, 1);
    assert.equal(jobs1[0].job_name, '账号1的岗位');
    assert.equal(jobs2[0].job_name, '账号2的岗位');

    // getJobDetail 同样按账号寻址同一 encrypt id 返回各自那行
    const d1 = await service.getJobDetail('job-shared', { bossAccountId: 1 });
    const d2 = await service.getJobDetail('job-shared', { bossAccountId: 2 });
    assert.equal(d1.city, '上海');
    assert.equal(d2.city, '北京');

    // 账号1 改自己的岗位不会动到账号2 的行
    await service.updateJobRecommendFilters('job-shared', { city: ['上海'] }, { bossAccountId: 1 });
    const after1 = await service.getJobDetail('job-shared', { bossAccountId: 1 });
    const after2 = await service.getJobDetail('job-shared', { bossAccountId: 2 });
    assert.deepEqual(JSON.parse(after1.recommend_filters), { city: ['上海'] });
    // 账号2 那行未被改动,recommend_filters 仍为默认 null
    assert.equal(after2.recommend_filters, null);
  });
});

test('JobService SQLite detail aggregates candidate lifecycle counts', async () => {
  await withJobService(async ({ pool, service }) => {
    await service.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-a', jobName: 'Node.js 工程师' }
      ]
    });
    await pool.query(
      'insert into people (boss_encrypt_geek_id, name, profile_metadata) values ($1, $2, $3)',
      ['geek-1', '张三', {}]
    );
    await pool.query(
      'insert into people (boss_encrypt_geek_id, name, profile_metadata) values ($1, $2, $3)',
      ['geek-2', '李四', {}]
    );
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, resume_state)
        select j.id, p.id, $3, $4 from jobs j, people p
        where j.boss_encrypt_job_id = $1 and p.boss_encrypt_geek_id = $2
      `,
      ['job-a', 'geek-1', 'greeted', 'not_requested']
    );
    await pool.query(
      `
        insert into job_candidates (job_id, person_id, lifecycle_status, resume_state)
        select j.id, p.id, $3, $4 from jobs j, people p
        where j.boss_encrypt_job_id = $1 and p.boss_encrypt_geek_id = $2
      `,
      ['job-a', 'geek-2', 'resume_received', 'downloaded']
    );

    const detail = await service.getJobDetail('job-a');
    assert.equal(detail.job_name, 'Node.js 工程师');
    assert.equal(detail.candidate_count, 2);
    assert.equal(detail.greeted_count, 1);
    assert.equal(detail.responded_count, 1);
    assert.equal(detail.resume_downloaded_count, 1);
  });
});

test('JobService SQLite updates toC filter configuration fields', async () => {
  await withJobService(async ({ service }) => {
    await service.upsertJobsBatch({
      jobs: [
        { bossEncryptJobId: 'job-a', jobName: 'Node.js 工程师' }
      ]
    });

    const updated = await service.updateJobRecommendFilters('job-a', {
      city: ['上海'],
      experience: '3-5年'
    });

    assert.equal(updated.boss_encrypt_job_id, 'job-a');
    assert.deepEqual(JSON.parse(updated.recommend_filters), {
      city: ['上海'],
      experience: '3-5年'
    });

    const sourcing = await service.updateJobSourcingCustomization('job-a', {
      interactionTypes: ['request_resume', 'exchange_phone']
    });
    assert.deepEqual(JSON.parse(sourcing.sourcing_customization), {
      interactionTypes: ['request_resume', 'exchange_phone']
    });

    const detail = await service.getJobDetail('job-a');
    assert.deepEqual(JSON.parse(detail.sourcing_customization), {
      interactionTypes: ['request_resume', 'exchange_phone']
    });
  });
});

test('JobService SQLite sanitizes followupActions captions and stores per-source follow-up images', async () => {
  await withJobService(async ({ service }) => {
    await service.upsertJobsBatch({ jobs: [{ bossEncryptJobId: 'job-a', jobName: 'Node.js 工程师' }] });

    // followupActions:只保留 search/inbound 的非空 caption(trim;空串与未知来源丢弃)
    const sourcing = await service.updateJobSourcingCustomization('job-a', {
      interactionTypes: ['request_resume'],
      followupActions: {
        search: { caption: '  主搜话术  ' },
        inbound: { caption: '' },
        other: { caption: '非法来源' }
      }
    });
    assert.deepEqual(JSON.parse(sourcing.sourcing_customization).followupActions, {
      search: { caption: '主搜话术' }
    });

    // setFollowupImage 按来源写入对应子键
    await service.setFollowupImage('job-a', { storedPath: 'job-a/s.png', mimeType: 'image/png', sha256: 's1' }, { source: 'search' });
    await service.setFollowupImage('job-a', { storedPath: 'job-a/i.png', mimeType: 'image/png', sha256: 'i1' }, { source: 'inbound' });
    const stored = await service.getFollowupImage('job-a');
    assert.equal(stored.followup_image.search.storedPath, 'job-a/s.png');
    assert.equal(stored.followup_image.inbound.storedPath, 'job-a/i.png');

    // getJobDetail 脱敏:每个来源的 storedPath 都不能泄露给前端
    const detail = await service.getJobDetail('job-a');
    const fi = JSON.parse(detail.followup_image);
    assert.equal(fi.search.storedPath, undefined);
    assert.equal(fi.inbound.storedPath, undefined);
    assert.equal(fi.search.mimeType, 'image/png');
    assert.equal(fi.inbound.sha256, 'i1');

    // clearFollowupImage 按来源只清对应子键,保留另一来源
    await service.clearFollowupImage('job-a', { source: 'search' });
    const afterClear = await service.getFollowupImage('job-a');
    assert.equal(afterClear.followup_image.search, undefined);
    assert.equal(afterClear.followup_image.inbound.storedPath, 'job-a/i.png');
  });
});

test('JobService triggerSync: 浏览器 busy 时不创建 sync run、返回 busy(避免争用留下 failed 同步记录)', async () => {
  await withJobService(async ({ pool, service }) => {
    // 模拟寻源/消红点 run 正占用单浏览器(browser_instances id=1 busy)
    await pool.query("update browser_instances set status = 'busy' where id = 1");

    const result = await service.triggerSync({ hrAccountId: null });
    assert.equal(result.ok, false);
    assert.equal(result.busy, true);

    // 关键:busy 时根本不创建 sync_jobs run —— 否则它会因 acquireRunner 抛 browser_busy_try_later 而被标 failed
    const runs = await pool.query("select count(*) as c from sourcing_runs where mode = 'sync_jobs'");
    assert.equal(Number(runs.rows[0].c), 0, 'busy 时不应创建任何 sync_jobs run');
  });
});

test('JobService triggerSync: 用共享 taskLock 判忙——锁已占但 DB 仍 idle 的窗口也不建 run,释放后放行并归还锁', async () => {
  const { TaskLock } = require('../src/services/task-lock');
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const taskLock = new TaskLock();
  let createRunCalls = 0;
  const service = new JobService({
    pool,
    taskLock,
    agentService: {
      createRun: async ({ runKey }) => { createRunCalls += 1; return { id: 999, runKey }; },
      recordRunEvent: async () => ({ ok: true }),
      runJobSync: async () => ({ ok: true }),
      getRunStatus: async () => 'failed', // terminal → #executeSyncRun 提前 return → finally 释放锁
      completeRun: async () => {},
      failRun: async () => {}
    }
  });

  try {
    // 复刻 review 指出的窗口:账号1的 source run 已 tryAcquire(boss:1)但尚未 markBrowserBusy → DB 仍 idle、锁已被占。
    // 多账号下 sync 与 source/drain/rechat 同账号共用 boss:<id> 锁(默认账号解析为 1),故同键互斥;跨账号则各持各锁不阻塞。
    assert.equal(taskLock.tryAcquire({ runId: 'source-holding', taskType: 'source', hrAccountId: null, bossAccountId: 1 }), true);
    assert.equal((await pool.query("select status from browser_instances where id = 1")).rows[0].status, 'idle');

    const busy = await service.triggerSync({ hrAccountId: null });
    assert.equal(busy.busy, true, '锁被占即视为忙,不被 DB idle 误导');
    assert.equal(createRunCalls, 0, '窗口期绝不创建 sync run');

    // 释放后放行,且 sync 跑完归还锁(不泄漏)
    taskLock.release('source-holding');
    const ok = await service.triggerSync({ hrAccountId: null });
    assert.equal(ok.status, 'running');
    assert.equal(createRunCalls, 1);
    await new Promise((r) => setTimeout(r, 0)); // flush detached #executeSyncRun
    assert.equal(taskLock.isBusy(), false, 'sync 完成后 job-sync 锁应释放');
  } finally {
    await pool.end();
  }
});

test('JobService triggerSync 账号化锁:账号2的 source 占锁不阻塞账号1的 sync(账号级并发,同账号串行)', async () => {
  const { TaskLock } = require('../src/services/task-lock');
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
  await pool.query("insert into browser_instances (boss_account_id, cdp_endpoint, debug_port) values (2, 'http://127.0.0.1:9224', 9224)");
  const taskLock = new TaskLock();
  let createRunCalls = 0;
  const service = new JobService({
    pool,
    taskLock,
    agentService: {
      createRun: async ({ runKey }) => { createRunCalls += 1; return { id: 999, runKey }; },
      recordRunEvent: async () => ({ ok: true }),
      getRunStatus: async () => 'failed', // terminal → 立即收尾释放锁
      completeRun: async () => {},
      failRun: async () => {}
    }
  });

  try {
    // 账号2的 source run 持 boss:2 浏览器锁
    assert.equal(taskLock.tryAcquire({ runId: 'acc2-source', taskType: 'source', bossAccountId: 2 }), true);

    // 账号1的 sync 用 boss:1 键,不被账号2的锁阻塞 → 账号级并发
    const ok = await service.triggerSync({ bossAccountId: 1 });
    assert.equal(ok.status, 'running', '账号1 sync 不应被账号2的浏览器锁阻塞');
    assert.equal(createRunCalls, 1);
    await new Promise((r) => setTimeout(r, 0)); // flush detached #executeSyncRun(释放 boss:1)

    // 账号2自己的 sync 被账号2 source 持锁挡住 → 同账号串行
    const busy2 = await service.triggerSync({ bossAccountId: 2 });
    assert.equal(busy2.busy, true, '账号2 sync 应被账号2 source 的 boss:2 锁挡住');
    assert.equal(createRunCalls, 1, '账号2 sync 在窗口期绝不创建 run');
  } finally {
    await pool.end();
  }
});

test('JobService triggerSync: 内存锁空但持久行仍 busy(进程重启)——acquire 后查 DB,让出锁返回 busy', async () => {
  const { TaskLock } = require('../src/services/task-lock');
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const taskLock = new TaskLock(); // 空锁:模拟进程重启后内存锁丢失
  let createRunCalls = 0;
  const service = new JobService({
    pool,
    taskLock,
    agentService: {
      createRun: async () => { createRunCalls += 1; return { id: 1 }; },
      recordRunEvent: async () => ({ ok: true })
    }
  });

  try {
    // 崩溃前的 run 未 release,browser_instances 持久行仍 busy(而内存 taskLock 是空的)
    await pool.query("update browser_instances set status = 'busy' where id = 1");

    const result = await service.triggerSync({ hrAccountId: null });
    assert.equal(result.busy, true, '持久 busy 也应判忙(即使内存锁空)');
    assert.equal(createRunCalls, 0, '不建注定 failed 的 sync run');
    assert.equal(taskLock.isBusy(), false, 'acquire 后发现 DB busy 必须让出锁,不泄漏');
  } finally {
    await pool.end();
  }
});
