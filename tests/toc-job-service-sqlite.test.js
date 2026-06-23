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
          metadata: { source: 'boss-cli' }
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
      runNanobotForJobSync: async () => ({ ok: true }),
      getRunStatus: async () => 'failed', // terminal → #executeSyncRun 提前 return → finally 释放锁
      completeRun: async () => {},
      failRun: async () => {}
    }
  });

  try {
    // 复刻 review 指出的窗口:source run 已 tryAcquire(__global__) 但尚未 markBrowserBusy → DB 仍 idle、锁已被占
    assert.equal(taskLock.tryAcquire({ runId: 'source-holding', taskType: 'source', hrAccountId: null }), true);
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
