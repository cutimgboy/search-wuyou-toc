const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PlanDispatcherService,
  selectTodaySlots,
  selectCurrentSlot,
  isInAgentWorkWindow,
  isTerminalGreetingSlot,
  fluctuateAllocation,
  computeJobOrder,
  pickNextPendingJob,
  markSnapshotJobStatus,
  buildSnapshotJobs
} = require('../src/services/plan-dispatcher-service');

// ── 纯函数 ─────────────────────────────────────────────────────────────

test('selectTodaySlots 过滤 dow + 按 start_minute 升序', () => {
  const slots = [
    { id: 1, start_minute: 600, applicable_days: [false, false, false, false, false, false, true] }, // 周六
    { id: 2, start_minute: 540, applicable_days: [false, true, true, true, true, true, false] }, // 工作日
    { id: 3, start_minute: 720, applicable_days: [false, true, true, true, true, true, false] }
  ];
  // dow=3 (周三)
  assert.deepEqual(selectTodaySlots(slots, 3).map((s) => s.id), [2, 3]);
  // dow=6 (周六)
  assert.deepEqual(selectTodaySlots(slots, 6).map((s) => s.id), [1]);
  // dow=0 (周日)：什么都没有
  assert.deepEqual(selectTodaySlots(slots, 0), []);
});

test('selectTodaySlots 在 work_windows_by_dow 模式仍过滤 applicable_days', () => {
  const slots = [
    {
      id: 147,
      start_minute: 630,
      end_minute: 660,
      applicable_days: [true, false, false, true, true, true, true]
    },
    {
      id: 148,
      start_minute: 660,
      end_minute: 690,
      applicable_days: [true, false, false, true, true, true, true]
    },
    {
      id: 200,
      start_minute: 690,
      end_minute: 720,
      applicable_days: [false, false, true, false, false, false, false]
    }
  ];
  const workWindowsByDow = {
    '2': [{ start: '08:00', end: '23:58' }]
  };

  assert.deepEqual(selectTodaySlots(slots, 2, workWindowsByDow).map((s) => s.id), [200]);
});

test('selectCurrentSlot 半开区间 [start, end) 命中', () => {
  const todaySlots = [
    { id: 1, start_minute: 540, end_minute: 660, slot_type: 'greeting' },
    { id: 2, start_minute: 660, end_minute: 720, slot_type: 'followup' }
  ];
  assert.equal(selectCurrentSlot(todaySlots, 540).id, 1); // start 边界命中
  assert.equal(selectCurrentSlot(todaySlots, 600).id, 1);
  assert.equal(selectCurrentSlot(todaySlots, 660).id, 2); // 区间相邻：归下一个
  assert.equal(selectCurrentSlot(todaySlots, 700).id, 2);
  assert.equal(selectCurrentSlot(todaySlots, 800), null); // 空挡
  assert.equal(selectCurrentSlot(todaySlots, 0), null);   // 上班前
});

test('isInAgentWorkWindow 优先按 work_windows_by_dow 判断 Agent 工作时间', () => {
  const workConfig = {
    enabled: true,
    work_windows: [{ start: '09:00', end: '18:00' }],
    work_windows_by_dow: {
      '3': [{ start: '10:00', end: '21:00' }]
    }
  };
  assert.equal(isInAgentWorkWindow(workConfig, new Date(2026, 0, 7, 9, 30)), false);
  assert.equal(isInAgentWorkWindow(workConfig, new Date(2026, 0, 7, 10, 0)), true);
  assert.equal(isInAgentWorkWindow(workConfig, new Date(2026, 0, 7, 20, 59)), true);
  assert.equal(isInAgentWorkWindow(workConfig, new Date(2026, 0, 7, 21, 0)), false);
  assert.equal(isInAgentWorkWindow({ ...workConfig, enabled: false }, new Date(2026, 0, 7, 12, 0)), false);
});

test('isTerminalGreetingSlot 只对 greeting 类型生效，且选最后一个', () => {
  const todaySlots = [
    { id: 1, start_minute: 540, slot_type: 'greeting' },
    { id: 2, start_minute: 660, slot_type: 'followup' },
    { id: 3, start_minute: 800, slot_type: 'greeting' },
    { id: 4, start_minute: 900, slot_type: 'followup' }
  ];
  assert.equal(isTerminalGreetingSlot({ id: 1, slot_type: 'greeting' }, todaySlots), false);
  assert.equal(isTerminalGreetingSlot({ id: 3, slot_type: 'greeting' }, todaySlots), true);
  // followup 永远 false
  assert.equal(isTerminalGreetingSlot({ id: 2, slot_type: 'followup' }, todaySlots), false);
  // 没有 greeting：false
  assert.equal(isTerminalGreetingSlot({ id: 1, slot_type: 'greeting' }, [{ id: 2, slot_type: 'followup' }]), false);
});

test('fluctuateAllocation: ±15% 浮动 + floor=max(1, allocation-3)', () => {
  // 注入固定 rng：返回 0.5 → jitter=0
  assert.equal(fluctuateAllocation(20, () => 0.5), 20);
  // rng=0 → jitter = -0.15 → 20 * 0.85 = 17
  assert.equal(fluctuateAllocation(20, () => 0), 17);
  // rng=1 → jitter = +0.15 → 20 * 1.15 = 23
  assert.equal(fluctuateAllocation(20, () => 1), 23);
  // 小数：allocation=4，rng=0 → 4*0.85=3.4 → 3，但 floor = max(1, 4-3) = 1，所以是 max(1, 3) = 3
  assert.equal(fluctuateAllocation(4, () => 0), 3);
  // allocation=2，rng=0 → 2*0.85=1.7 → 2，floor = max(1, 2-3) = 1，所以 max(1, 2) = 2
  assert.equal(fluctuateAllocation(2, () => 0), 2);
  // allocation=1，rng=0 → 1*0.85=0.85 → 1，floor = max(1, -2) = 1，所以 1
  assert.equal(fluctuateAllocation(1, () => 0), 1);
  // 0 / 非法
  assert.equal(fluctuateAllocation(0, () => 0.5), 0);
  assert.equal(fluctuateAllocation(NaN, () => 0.5), 0);
});

test('computeJobOrder greeting：allocation 降序，tie-break 按 position 升序', () => {
  const jobs = [
    { job_id: 10, allocation_target: 20, position: 1 },
    { job_id: 11, allocation_target: 30, position: 2 },
    { job_id: 12, allocation_target: 30, position: 0 }, // 同 allocation 中 position 更小
    { job_id: 13, allocation_target: 5,  position: 3 }
  ];
  const order = computeJobOrder(jobs, 'greeting').map((j) => j.job_id);
  assert.deepEqual(order, [12, 11, 10, 13]);
});

test('computeJobOrder followup：纯按 position 升序', () => {
  const jobs = [
    { job_id: 10, position: 2 },
    { job_id: 11, position: 0 },
    { job_id: 12, position: 1 }
  ];
  const order = computeJobOrder(jobs, 'followup').map((j) => j.job_id);
  assert.deepEqual(order, [11, 12, 10]);
});

test('pickNextPendingJob 找第一个 pending', () => {
  const snap = {
    jobs: [
      { job_id: 1, status: 'completed' },
      { job_id: 2, status: 'pending' },
      { job_id: 3, status: 'pending' }
    ]
  };
  assert.equal(pickNextPendingJob(snap).job_id, 2);
  assert.equal(pickNextPendingJob({ jobs: [] }), null);
  assert.equal(pickNextPendingJob({ jobs: [{ status: 'completed' }] }), null);
});

test('markSnapshotJobStatus 不可变更新指定 job', () => {
  const snap = {
    jobs: [
      { job_id: 1, status: 'pending' },
      { job_id: 2, status: 'pending' }
    ]
  };
  const next = markSnapshotJobStatus(snap, 1, 'completed', { run_id: 99 });
  assert.equal(snap.jobs[0].status, 'pending'); // 原对象未被改
  assert.equal(next.jobs[0].status, 'completed');
  assert.equal(next.jobs[0].run_id, 99);
  assert.equal(next.jobs[1].status, 'pending');
});

test('buildSnapshotJobs greeting 带 allocation_target，followup 为 null', () => {
  const slotJobs = [
    { job_id: 1, allocation: 20, position: 0 },
    { job_id: 2, allocation: 5,  position: 1 }
  ];
  const greeting = buildSnapshotJobs({ slotJobs, slotType: 'greeting', rng: () => 0.5 });
  assert.equal(greeting[0].allocation_target, 20);
  assert.equal(greeting[1].allocation_target, 5);
  assert.equal(greeting[0].status, 'pending');

  const followup = buildSnapshotJobs({ slotJobs, slotType: 'followup', rng: () => 0.5 });
  assert.equal(followup[0].allocation_target, null);
  assert.equal(followup[0].allocation_original, null);
});

// ── 服务级：tickForHr 关键路径 ─────────────────────────────────────────

function makeFakePool({ activePlans = [], bossAccountId = 200, slotRunRow = null, jobsByJobId = new Map(), hrActiveJobs = [], drainPendingCarry = null, workConfig = null, sourcingRunsById = new Map(), activeRunsBySlotRunId = new Map() } = {}) {
  const calls = [];
  // mutable holder so tests can mutate snapshot via update statements (mirroring real pool)
  const state = { slotRunRow };
  return {
    calls,
    state,
    async query(sql, params = []) {
      const trimmed = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: trimmed, params });
      if (/^select distinct p\.hr_account_id/i.test(trimmed)) {
        return { rows: activePlans.map((id) => ({ hr_account_id: id })) };
      }
      if (/^select id from boss_accounts/i.test(trimmed)) {
        return { rows: bossAccountId ? [{ id: bossAccountId }] : [] };
      }
      if (/^select work_windows, work_windows_by_dow, enabled from hr_account_work_config/i.test(trimmed)) {
        return { rows: workConfig ? [workConfig] : [] };
      }
      if (/^select \* from plan_slot_runs/i.test(trimmed)) {
        return { rows: state.slotRunRow ? [state.slotRunRow] : [] };
      }
      if (/^select id, status from sourcing_runs where id = any/i.test(trimmed)) {
        const ids = params[0] || [];
        return {
          rows: ids
            .map((id) => {
              const status = sourcingRunsById.get(Number(id));
              return status ? { id: Number(id), status } : null;
            })
            .filter(Boolean)
        };
      }
      if (/^select id, status, mode, job_id from sourcing_runs where plan_slot_run_id/i.test(trimmed)) {
        return { rows: activeRunsBySlotRunId.get(Number(params[0])) || [] };
      }
      // closeStaleRunningSlotRuns 的探测查询
      if (/^select id from plan_slot_runs/i.test(trimmed)) {
        if (state.slotRunRow && state.slotRunRow.status === 'running') {
          return { rows: [{ id: state.slotRunRow.id }] };
        }
        return { rows: [] };
      }
      if (/^insert into plan_slot_runs/i.test(trimmed)) {
        // 区分 'running' 路径（旧）与 'skipped' 路径（quota_sync 失败）
        // —— SQL 字符串里硬编码了状态，所以从 trimmed 里嗅探。
        const status = /'skipped'/i.test(trimmed) ? 'skipped' : 'running';
        const newRun = {
          id: 99,
          slot_id: params[0],
          plan_id: params[1],
          run_date: new Date().toISOString().slice(0, 10),
          is_terminal: params[2],
          status,
          snapshot: params[3]
        };
        // 让后续 closeStaleRunningSlotRuns/findTodaySlotRun 看到这一行
        state.slotRunRow = newRun;
        return { rows: [newRun] };
      }
      if (/^update plan_slot_runs set snapshot/i.test(trimmed)) {
        // mirror snapshot mutation back into the held row so subsequent ticks see it
        if (state.slotRunRow && Number(state.slotRunRow.id) === Number(params[0])) {
          state.slotRunRow = { ...state.slotRunRow, snapshot: params[1] };
        }
        return { rows: [], rowCount: 1 };
      }
      if (/^update plan_slot_runs/i.test(trimmed)) {
        if (state.slotRunRow && Number(state.slotRunRow.id) === Number(params[0])) {
          state.slotRunRow = { ...state.slotRunRow, status: 'completed' };
        }
        return { rows: [], rowCount: 1 };
      }
      if (/^select job_key from jobs/i.test(trimmed)) {
        const jobId = Number(params[0]);
        const jobKey = jobsByJobId.get(jobId) || null;
        return { rows: jobKey ? [{ job_key: jobKey }] : [] };
      }
      // inbox_drain 用：列出该 HR 名下所有 active job(含 sourcing_customization 一并 SELECT)
      if (/^select id, job_key, boss_encrypt_job_id(, sourcing_customization)? from jobs where hr_account_id/i.test(trimmed)) {
        return { rows: hrActiveJobs };
      }
      // followup slot path 回落到 jobs.sourcing_customization 时单独查一行
      if (/^select sourcing_customization from jobs where id = \$1/i.test(trimmed)) {
        return { rows: [{ sourcing_customization: null }] };
      }
      // 跨 slot 继承 drain_pending(#enterSlot 调用)
      if (/^select snapshot from plan_slot_runs.*inbox_drain_pending/i.test(trimmed)) {
        return { rows: drainPendingCarry ? [{ snapshot: drainPendingCarry }] : [] };
      }
      throw new Error(`Unexpected SQL in test: ${trimmed}`);
    }
  };
}

test('tick：默认按最多 10 个 HR 并发推进，避免不同 HR 长任务全局串行等待', async () => {
  const pool = makeFakePool({ activePlans: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12] });
  const dispatcher = new PlanDispatcherService({ pool, planService: {}, agentService: {} });
  let active = 0;
  let maxActive = 0;

  dispatcher.tickForHr = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return true;
  };

  const processed = await dispatcher.tick(new Date(2026, 0, 7, 10, 30));

  assert.equal(processed, 12);
  assert.equal(maxActive, 10);
});

test('tick：支持配置 HR 并发上限', async () => {
  const pool = makeFakePool({ activePlans: [1, 2, 3, 4, 5] });
  const dispatcher = new PlanDispatcherService({ pool, planService: {}, agentService: {}, hrConcurrency: 2 });
  let active = 0;
  let maxActive = 0;

  dispatcher.tickForHr = async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    await new Promise((resolve) => setTimeout(resolve, 10));
    active -= 1;
    return true;
  };

  const processed = await dispatcher.tick(new Date(2026, 0, 7, 10, 30));

  assert.equal(processed, 5);
  assert.equal(maxActive, 2);
});

test('tickForHr：空挡（当前不在任何 Slot 内）不派单', async () => {
  const planService = {
    async getPlanByBossAccountId() {
      return {
        id: 1,
        status: 'active',
        slots: [
          {
            id: 10,
            slot_type: 'greeting',
            start_minute: 600,
            end_minute: 660,
            applicable_days: [false, true, true, true, true, true, false],
            jobs: [{ job_id: 100, allocation: 20, position: 0 }]
          }
        ]
      };
    }
  };
  const pool = makeFakePool({ bossAccountId: 200 });
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService: {} });
  // 周三 11:30 — slot 是 10:00-11:00，已结束，进入空挡
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 11, 30));
  assert.equal(handled, false);
});

test('tickForHr：进入 Slot → 写入 snapshot → 跑下一个 pending → 标记 skipped 当 job_key 不存在', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() {
      return { id: 1, status: 'active', slots: [todaySlot] };
    }
  };
  // job_id 100 没有对应 jobs 记录 → 应该被标记 skipped
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map() });
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService: {}, rng: () => 0.5 });
  // 周三 10:30
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  // 应该有 insert plan_slot_runs 然后 update snapshot
  const calls = pool.calls.map((c) => c.sql);
  assert.ok(calls.some((s) => /^insert into plan_slot_runs/i.test(s)));
  assert.ok(calls.some((s) => /^update plan_slot_runs set snapshot/i.test(s)));
  assert.ok(calls.some((s) => /^select job_key from jobs/i.test(s)));
});

test('tickForHr：plan 不 active 或没 slot 时不派单', async () => {
  const planService = {
    async getPlanByBossAccountId() { return null; }
  };
  const pool = makeFakePool({ bossAccountId: 200 });
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService: {} });
  assert.equal(await dispatcher.tickForHr(42, new Date()), false);
});

test('tickForHr：taskLock 已被占用时直接 return false', async () => {
  const planService = { async getPlanByBossAccountId() { return null; } };
  const pool = makeFakePool();
  const taskLock = { isBusy: () => true };
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService: {}, taskLock });
  assert.equal(await dispatcher.tickForHr(42, new Date()), false);
});

test('tickForHr：服务重启后恢复 snapshot 中遗留 running job，避免卡住后续任务', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 6, position: 0 }]
  };
  const slotRunRow = {
    id: 5560,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [
        {
          job_id: 100,
          allocation_target: 6,
          allocation_original: 5,
          position: 0,
          status: 'running',
          started_at: '2026-05-25T06:20:10.739Z'
        }
      ]
    }
  };
  const planService = {
    async getPlanByBossAccountId() {
      return { id: 1, status: 'active', slots: [todaySlot] };
    }
  };
  const failedRuns = [];
  const agentService = {
    async failRun(args) { failedRuns.push(args); return { ok: true, status: 'failed' }; }
  };
  const taskLock = {
    isBusy: () => false
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    activeRunsBySlotRunId: new Map([[5560, [
      { id: 556, status: 'running', mode: 'greeting', job_id: 100 }
    ]]])
  });
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService, taskLock });

  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(handled, true, '本 tick 应只做恢复，下一 tick 再继续派单');
  assert.equal(failedRuns.length, 1);
  assert.equal(failedRuns[0].runId, 556);
  assert.match(failedRuns[0].message, /stale_running_recovered/);
  const recoveredJob = pool.state.slotRunRow.snapshot.jobs[0];
  assert.equal(recoveredJob.status, 'pending');
  assert.equal(recoveredJob.run_id, undefined);
  assert.equal(recoveredJob.last_stale_run_id, 556);
  assert.equal(recoveredJob.last_stale_recover_reason, 'server_restarted_or_process_lost');
});

test('tickForHr：传入正在 running 的 slot_run，pending 的 job 会被推进', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 77,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [
        { job_id: 100, allocation_target: 20, position: 0, status: 'completed' },
        { job_id: 101, allocation_target: 10, position: 1, status: 'pending' }
      ]
    }
  };
  const planService = {
    async getPlanByBossAccountId() {
      return { id: 1, status: 'active', slots: [todaySlot] };
    }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[101, 'sales_manager']]) });
  let createdRun = null;
  const recordedEvents = [];
  const sourceCalls = [];
  const startedRunIds = [];
  const agentService = {
    async createRun(payload) {
      createdRun = { id: 4242, ...payload };
      return createdRun;
    },
    async recordRunEvent(ev) { recordedEvents.push(ev); },
    async markRunStarted({ runId }) { startedRunIds.push(runId); return { ok: true, updated: 1 }; }
  };
  const sourceLoopService = {
    async run(args) { sourceCalls.push(args); return { ok: true }; }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService, rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(createdRun.jobKey, 'sales_manager');
  assert.equal(createdRun.mode, 'greeting');
  assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].targetCount, 10);
  assert.equal(recordedEvents[0].eventType, 'plan_slot_job_started');
  // 修复：dispatcher 启动 run 时必须把 sourcing_runs 从 pending → running、
  // 写 started_at；漏掉这一步任务执行记录里"开始时间"会全是空。
  assert.deepEqual(startedRunIds, [4242], 'markRunStarted 应该被调用，且参数是新 run 的 id');
});

test('tickForHr：所有 job 都 completed 时把 slot_run 标记 completed', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  const slotRunRow = {
    id: 88,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: false,
      jobs: [{ job_id: 100, allocation_target: 5, position: 0, status: 'completed' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService: {} });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  // 应该走 update plan_slot_runs（标记 completed）
  const updateMarkCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 88
  );
  assert.ok(updateMarkCompleted, '应该把 slot_run 标记 completed');
});

test('tickForHr：followup 时段内所有 job completed 后重置为下一轮 pending，不关闭 slot_run', async () => {
  const todaySlot = {
    id: 20,
    slot_type: 'followup',
    start_minute: 600,
    end_minute: 720,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [
      { job_id: 100, allocation: null, position: 0 },
      { job_id: 101, allocation: null, position: 1 }
    ]
  };
  const slotRunRow = {
    id: 188,
    slot_id: 20,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'followup',
      followup_loop_round: 1,
      jobs: [
        { job_id: 100, position: 0, status: 'completed', run_id: 9001 },
        { job_id: 101, position: 1, status: 'completed', run_id: 9002 }
      ]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });
  const dispatcher = new PlanDispatcherService({ pool, planService, agentService: {} });

  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(handled, true);
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 188
  );
  assert.equal(markCompleted, false, 'followup 时段内跑完一轮后不应关闭 slot_run');

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  assert.equal(snapshotUpdates.length, 1);
  const nextSnapshot = snapshotUpdates[0].params[1];
  assert.deepEqual(nextSnapshot.jobs.map((j) => j.status), ['pending', 'pending']);
  assert.equal(nextSnapshot.followup_loop_round, 2);
  assert.ok(nextSnapshot.followup_loop_last_reset_at, '应记录复聊循环重置时间');
});

test('tickForHr:source loop 调用必须透传 taskLock heartbeat,防止 stale_lock_reaped 误杀', async () => {
  // 漏传 heartbeat → source loop 主循环里的 safeHeartbeat() no-op → taskLock
  // heartbeatAtMs 永远停在 acquire 时刻 → 30min 后被 scheduler.reapStale 误杀。
  // 这个 test 锁住 plan-dispatcher 必须把 heartbeat 注进 sourceLoopService.run()。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  const slotRunRow = {
    id: 6543,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 5, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]) });
  const sourceCalls = [];
  const sourceLoopService = {
    async run(args) { sourceCalls.push(args); return { ok: true }; }
  };
  // 一个真实 TaskLock 形态 stub:只关心 dispatcher 是否调过它的 heartbeat
  const heartbeatCalls = [];
  const taskLock = {
    isBusy: () => false,
    tryAcquire: () => true,
    release: () => {},
    heartbeat: (runId) => { heartbeatCalls.push(runId); return true; }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 7777 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; }
    },
    sourceLoopService,
    taskLock,
    rng: () => 0.5
  });

  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(sourceCalls.length, 1);
  assert.equal(typeof sourceCalls[0].heartbeat, 'function', 'sourceLoop.run 必须收到 heartbeat 回调');

  // 验证回调真的会路由到 taskLock.heartbeat(runId)
  sourceCalls[0].heartbeat();
  assert.deepEqual(heartbeatCalls, [7777], 'heartbeat 回调应该带 runId 调到 taskLock');
});

// ── 红点抢占 (PRD §6.4.5) ────────────────────────────────────────────────

test('v3.2 收尾 badge peek:source loop 跑完后 badge >0 → 标 inbox_drain_pending=true', async () => {
  // v3.2 设计:source loop 不再 probe / 不再 preempt。dispatcher 在 #runJobInSlot
  // 收尾时 peek 全局 .menu-chat-badge,>0 就标 inbox_drain_pending,下次 tick drain。
  // 替代了 v3.1 的"source loop 主动 preempt"机制(在大积压场景下打 1 个就退,性能崩溃)。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 7777,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]) });
  // mock _resolveRunnerForRun 让 dispatcher 拿到一个能 peek 的 runner
  const fakeRunner = {
    async peekChatUnreadCount() { return { ok: true, count: 445, probe: 'menu-chat-badge' }; }
  };
  const sourceLoopService = {
    async run() {
      // source loop 正常跑完,greeted=20 全打满 allocation,不再返回 inbox_preempted
      return { ok: true, stats: { greeted: 20, achievedCount: 20 } };
    }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 12345 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _resolveRunnerForRun() { return { runner: fakeRunner, instanceId: null }; }
    },
    sourceLoopService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  const job = lastSnap.jobs.find((j) => j.job_id === 100);
  // job 正常 completed(source loop 跑完了)
  assert.equal(job?.status, 'completed', 'source loop 跑完 allocation → completed');
  // 但 badge 还有未读 → slot 标 inbox_drain_pending,下次 tick drain
  assert.equal(lastSnap.inbox_drain_pending, true);
  assert.equal(lastSnap.inbox_drain_pending_residual, 445);
});

test('v3.2 收尾 badge peek:source loop 跑完后 badge=0 → 不标 inbox_drain_pending', async () => {
  // badge=0 的常态:没新到消息 / 上一轮 drain 已清空。job 直接 completed,不触发 drain。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 7778,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]) });
  const fakeRunner = {
    async peekChatUnreadCount() { return { ok: true, count: 0, probe: 'menu-chat-badge' }; }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 12346 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _resolveRunnerForRun() { return { runner: fakeRunner, instanceId: null }; }
    },
    sourceLoopService: {
      async run() { return { ok: true, stats: { greeted: 20, achievedCount: 20 } }; }
    },
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.inbox_drain_pending, undefined, 'badge=0 时不标 drain');
});

test('Bug #2 修复 — tickForHr 红点抢占 retry:cumulative_greeted 减扣 targetCount', async () => {
  // 已经累计打过 7 个的 job retry 时,sourceLoop 收到的 targetCount = 13 (而不是 20)
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 7782,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending', cumulative_greeted: 7 }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]) });
  const sourceCalls = [];
  const sourceLoopService = {
    async run(args) {
      sourceCalls.push(args);
      return { ok: true, stats: { greeted: 13, achievedCount: 13 } };
    }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 12348 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; }
    },
    sourceLoopService,
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].targetCount, 13, 'retry targetCount = allocation_target - cumulative_greeted');
});

test('tickForHr：当天 slot 从 followup 改为 greeting 时重建旧快照并按 allocation 传 targetCount', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 50, position: 0 }]
  };
  const staleSlotRunRow = {
    id: 1501,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'followup',
      start_minute: 600,
      end_minute: 660,
      jobs: [{ job_id: 100, allocation_target: null, allocation_original: null, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow: staleSlotRunRow,
    jobsByJobId: new Map([[100, 'job_a']])
  });
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 12349 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; }
    },
    sourceLoopService: {
      async run(args) {
        sourceCalls.push(args);
        return { ok: true, stats: { greeted: 50, achievedCount: 50 } };
      }
    },
    rng: () => 0.5
  });

  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(pool.state.slotRunRow.snapshot.slot_type, 'greeting');
  assert.equal(pool.state.slotRunRow.snapshot.jobs[0].allocation_target, 50);
  assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].targetCount, 50);
});

test('tickForHr 工作时间空挡:定时触发 HR 级 inbox_drain', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const hrActiveJobs = [
    { id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' }
  ];
  const pool = makeFakePool({
    bossAccountId: 200,
    jobsByJobId: new Map([[100, 'job_a']]),
    hrActiveJobs,
    workConfig: {
      enabled: true,
      work_windows: [{ start: '09:00', end: '18:00' }],
      work_windows_by_dow: { '3': [{ start: '09:00', end: '21:00' }] }
    }
  });
  const followupCalls = [];
  const createRunPayloads = [];
  const events = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    periodicInboxDrainIntervalMs: 60_000,
    agentService: {
      async createRun(payload) { createRunPayloads.push(payload); return { id: 44444, ...payload }; },
      async recordRunEvent(event) { events.push(event); },
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) {
        return { jobKey, jobName: jobKey, bossEncryptJobId: 'enc-a', recommendFilters: null };
      }
    },
    followupLoopService: {
      async run(args) { followupCalls.push(args); return { ok: true, stats: { processed: 1 } }; }
    },
    rng: () => 0.5
  });

  // 周三 12:00 不在任何 slot 内(10:00-11:00 已结束)，但仍在 Agent 工作时间 09:00-21:00。
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 0));

  assert.equal(handled, true);
  assert.equal(followupCalls.length, 1);
  assert.equal(followupCalls[0].mode, 'inbox_drain');
  assert.equal(followupCalls[0].jobKey, 'job_a');
  assert.equal(createRunPayloads[0].mode, 'inbox_drain');
  assert.equal(createRunPayloads[0].planSlotRunId, null, 'HR 级 periodic drain 不绑定 slot_run');
  assert.match(createRunPayloads[0].runKey, /^plan:inbox_drain:job_a:hr:42:/);
  assert.equal(events.find((e) => e.eventType === 'plan_inbox_drain_started')?.payload.trigger, 'periodic');
});

test('tickForHr periodic inbox_drain 前置预检:无未读则不进入 followup loop,并继续执行打招呼', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    jobsByJobId: new Map([[100, 'job_a']]),
    hrActiveJobs: [{ id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' }],
    workConfig: {
      enabled: true,
      work_windows: [{ start: '09:00', end: '18:00' }],
      work_windows_by_dow: { '3': [{ start: '09:00', end: '21:00' }] }
    }
  });
  let peekCalled = 0;
  const createRunPayloads = [];
  const followupCalls = [];
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    periodicInboxDrainIntervalMs: 60_000,
    agentService: {
      async peekHrChatUnreadCount() {
        peekCalled += 1;
        return { ok: true, count: 0, probe: 'menu-chat-badge', raw: null };
      },
      async createRun(payload) { createRunPayloads.push(payload); return { id: 66666, ...payload }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) { return { jobKey, jobName: jobKey, bossEncryptJobId: 'enc-a' }; }
    },
    sourceLoopService: {
      async run(args) { sourceCalls.push(args); return { ok: true, stats: { greeted: 1 } }; }
    },
    followupLoopService: {
      async run(args) { followupCalls.push(args); return { ok: true, stats: { processed: 0 } }; }
    },
    rng: () => 0.5
  });

  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(handled, true);
  assert.equal(peekCalled, 1, '必须先轻量读取沟通红点');
  assert.equal(followupCalls.length, 0, '无未读时不跳转沟通页跑消红点');
  assert.equal(sourceCalls.length, 1, '无未读预检不能吃掉本 tick,应该继续执行打招呼');
  assert.equal(createRunPayloads.length, 1, '只应创建 source run,不应创建 inbox_drain run');
  assert.equal(createRunPayloads[0].mode, 'greeting');
});

test('tickForHr 工作时间内 periodic inbox_drain 按 1 分钟间隔节流', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    jobsByJobId: new Map([[100, 'job_a']]),
    hrActiveJobs: [{ id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' }],
    workConfig: {
      enabled: true,
      work_windows: [{ start: '09:00', end: '18:00' }],
      work_windows_by_dow: { '3': [{ start: '09:00', end: '21:00' }] }
    }
  });
  const followupCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    periodicInboxDrainIntervalMs: 60_000,
    agentService: {
      async createRun(payload) { return { id: 55555, ...payload }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) { return { jobKey, jobName: jobKey, bossEncryptJobId: 'enc-a' }; }
    },
    followupLoopService: {
      async run(args) { followupCalls.push(args); return { ok: true, stats: { processed: 0 } }; }
    },
    rng: () => 0.5
  });

  assert.equal(await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 0, 0)), true);
  assert.equal(await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 0, 30)), false);
  assert.equal(followupCalls.length, 1, '1 分钟间隔内不重复 drain');
  assert.equal(await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 1, 0)), true);
  assert.equal(followupCalls.length, 2, '到达间隔后再次 drain');
});

test('tickForHr periodic inbox_drain 加 jitter 后 nextDue=base+rng*jitter，散开整分钟节奏', async () => {
  // 反 BOSS 风控：jitter=60s + rng=()=>0.5 时，nextDue 应该是 base(60s) + 30s = 90s
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    jobsByJobId: new Map([[100, 'job_a']]),
    hrActiveJobs: [{ id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' }],
    workConfig: {
      enabled: true,
      work_windows: [{ start: '09:00', end: '18:00' }],
      work_windows_by_dow: { '3': [{ start: '09:00', end: '21:00' }] }
    }
  });
  const followupCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    periodicInboxDrainIntervalMs: 60_000,
    periodicInboxDrainIntervalJitterMs: 60_000,
    agentService: {
      async createRun(payload) { return { id: 77777, ...payload }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) { return { jobKey, jobName: jobKey, bossEncryptJobId: 'enc-a' }; }
    },
    followupLoopService: {
      async run(args) { followupCalls.push(args); return { ok: true, stats: { processed: 0 } }; }
    },
    rng: () => 0.5
  });

  // t=12:00:00 首次必触发（nextDue 未设）。触发后 nextDue = 12:00:00 + 60s + floor(0.5*60s) = 12:01:30。
  assert.equal(await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 0, 0)), true);
  assert.equal(followupCalls.length, 1);

  // t=12:01:00，nextDue=12:01:30，未到点（连 1s 容差也不够）→ 不触发。
  assert.equal(await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 1, 0)), false);
  assert.equal(followupCalls.length, 1, 'jitter 把 nextDue 推到 base+30s，整分钟节拍上不再每次都触发');

  // t=12:01:30，正好到点，触发。
  assert.equal(await dispatcher.tickForHr(42, new Date(2026, 0, 7, 12, 1, 30)), true);
  assert.equal(followupCalls.length, 2);
});

test('tickForHr 红点抢占:slot 上有 inbox_drain_pending → 单次调 followup loop drain,注入 inboxDrainContext(跨 HR 全部 active job)', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8888,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed', run_id: 99 }],
      inbox_drain_pending: true,
      inbox_drain_pending_at: '2026-01-07T02:30:00Z'
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  // HR 名下 3 个 active job(注意比 slot 配的多 —— drain 现在跨 HR 全局,不只
  // 看 slot snapshot;snapshot 只有 job 100,但 HR 还有 101 / 102 跑在别的 slot)。
  const hrActiveJobs = [
    { id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' },
    { id: 101, job_key: 'job_b', boss_encrypt_job_id: 'enc-b' },
    { id: 102, job_key: 'job_c', boss_encrypt_job_id: 'enc-c' }
  ];
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'job_a']]),
    hrActiveJobs
  });
  const followupCalls = [];
  const followupLoopService = {
    async run(args) {
      followupCalls.push(args);
      return { ok: true, stats: { processed: 5, replied: 5 } };
    }
  };
  // sourceLoopService 不应被调到 — drain 优先于 pickNextPendingJob
  let sourceCalled = 0;
  const sourceLoopService = { async run() { sourceCalled += 1; return { ok: true }; } };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun(payload) { return { id: 22222, ...payload }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) {
        return { jobKey, jobName: jobKey, bossEncryptJobId: `enc-${jobKey.split('_')[1]}`, recommendFilters: null };
      }
    },
    sourceLoopService,
    followupLoopService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  // followup loop 被调一次,mode=inbox_drain,owner jobKey 是 top job
  assert.equal(followupCalls.length, 1);
  assert.equal(followupCalls[0].mode, 'inbox_drain');
  assert.equal(followupCalls[0].jobKey, 'job_a', 'owner jobKey 仍是 top job(审计用)');
  // 关键契约:inboxDrainContext 注入了 HR 全部 active job(不只 snapshot.jobs)
  const ctx = followupCalls[0].inboxDrainContext;
  assert.ok(ctx, '必须注入 inboxDrainContext');
  assert.equal(ctx.jobsByEncryptId.size, 3, 'jobsByEncryptId 覆盖 HR 全部 3 个 active job');
  assert.equal(ctx.jobsByEncryptId.get('enc-b').job_key, 'job_b', '非 snapshot 的 job 也在 cache 里');
  assert.equal(ctx.jobContextByJobKey.size, 3, 'jobContext pre-cache 也覆盖 3 个');
  assert.ok(ctx.jobContextByJobKey.has('job_c'));
  // source loop 本 tick 不动
  assert.equal(sourceCalled, 0, 'drain 优先,source loop 不在本 tick 跑');

  // snapshot 清掉 inbox_drain_pending 标记
  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.inbox_drain_pending, undefined, '清完应该把 pending 标记删掉');
  assert.ok(lastSnap.inbox_drain_last_at, '记录最近一次 drain 时间戳');
});

test('v3.2 drain 残留续命:drain 跑完 badge 仍 >0 → 保留 inbox_drain_pending,下次 tick 接着 drain', async () => {
  // drain 单次有 maxThreads 上限(默认 100),大积压(>100)一次清不完。
  // 必须保留 pending 让下次 tick 接着 drain,否则 source loop 一开门又被
  // 标 inbox_drain_pending,陷入"打 0 个 → drain → 又标 → drain"oscillation。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 6666,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      inbox_drain_pending: true,
      inbox_drain_pending_at: '2026-01-07T02:30:00Z'
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const hrActiveJobs = [
    { id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' }
  ];
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]), hrActiveJobs });
  // drain 跑完后还剩 345 条未读(没清干净)
  const fakeRunner = {
    async peekChatUnreadCount() { return { ok: true, count: 345, probe: 'menu-chat-badge' }; }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 33333 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) {
        return { jobKey, jobName: jobKey, bossEncryptJobId: 'enc-a', recommendFilters: null };
      },
      async _resolveRunnerForRun() { return { runner: fakeRunner, instanceId: null }; }
    },
    followupLoopService: { async run() { return { ok: true, stats: { processed: 100 } }; } },
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  // pending 必须保留,下次 tick 接着 drain
  assert.equal(lastSnap.inbox_drain_pending, true);
  assert.equal(lastSnap.inbox_drain_last_residual, 345);
  assert.ok(lastSnap.inbox_drain_last_at);
});

test('v3.2 drain 跨 slot 继承:slot 切换时新 slot_run 继承上一 slot 的 inbox_drain_pending', async () => {
  // 实证 run 405→406:slot 8 drain 跑完 residual=270,slot 9 起 greeting 而不是
  // 续 drain —— 因为新 slot_run 22 snapshot 里没有 drain_pending。drain 是 HR 全局
  // 任务,不绑定 slot 生命周期,新 slot 进入时必须把当天还没清干净的 pending 带过来。
  const newSlot = {
    id: 11,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [true, true, true, true, true, true, true],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [newSlot] }; }
  };
  // 当前没 slot_run(新 slot 刚开始),carry 当天上一个 slot_run 的 pending
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow: null,
    jobsByJobId: new Map([[100, 'job_a']]),
    drainPendingCarry: {
      inbox_drain_pending: true,
      inbox_drain_pending_at: '2026-01-07T02:30:00Z',
      inbox_drain_pending_residual: 270
    }
  });
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 1 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; }
    },
    quotaService: { async syncWithRetry() { return { ok: true }; } },
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  // 新 slot_run insert 时 snapshot 必须带上 carry 过来的 drain_pending
  const insertCall = pool.calls.find((c) => /^insert into plan_slot_runs/i.test(c.sql));
  assert.ok(insertCall, 'enterSlot 必须 insert 新 slot_run');
  const newSnap = insertCall.params[3];
  assert.equal(newSnap.inbox_drain_pending, true, '新 slot_run 必须继承 pending');
  assert.equal(newSnap.inbox_drain_pending_residual, 270);
  assert.equal(newSnap.inbox_drain_pending_at, '2026-01-07T02:30:00Z',
    '继承时保留原始 pending_at 时间戳,反映积压实际产生时间');
});

test('v3.3 source loop preempt:reason=inbox_preempted → job 退回 pending + 累计 greeted + 标 drain_pending', async () => {
  // v3.3 复活红点抢占。source loop 候选边界 probe >0 → exit reason=inbox_preempted,
  // 携带本 tick 实际打过的 greeted。dispatcher 把 greeted 累计到 cumulative_greeted,
  // job 退回 pending(下一 tick 同 job 继续 greeting),标 drain_pending=true(下一 tick
  // 优先跑 drain 清掉触发的红点)。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [true, true, true, true, true, true, true],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 9000,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending', cumulative_greeted: 5 }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]) });
  const sourceLoopService = {
    async run() {
      return {
        ok: true,
        stats: { greeted: 3, achievedCount: 3, unreadCount: 27 },
        reason: 'inbox_preempted'
      };
    }
  };
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 13579 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _resolveRunnerForRun() { return { runner: null, instanceId: null }; }
    },
    sourceLoopService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  const job = lastSnap.jobs.find((j) => j.job_id === 100);

  assert.equal(job?.status, 'pending', '抢占后 job 退回 pending,下一 tick drain 完接着 greeting');
  assert.equal(job.cumulative_greeted, 8, '累计 greeted: 5(已打) + 3(本 tick) = 8');
  assert.ok(job.last_preempted_at, '记录抢占时间戳');
  assert.equal(lastSnap.inbox_drain_pending, true, '必须标 drain_pending,下一 tick 跑 drain');
  assert.equal(lastSnap.inbox_drain_pending_residual, 27, '透传抢占时 badge 数');
});

test('v3.2 drain 跨 slot 继承:上一 slot 已清干净 → 新 slot_run 不带 drain_pending', async () => {
  const newSlot = {
    id: 11,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [true, true, true, true, true, true, true],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [newSlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow: null,
    jobsByJobId: new Map([[100, 'job_a']]),
    drainPendingCarry: null  // 上一个 slot 已经清干净
  });
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 1 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; }
    },
    quotaService: { async syncWithRetry() { return { ok: true }; } },
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  const insertCall = pool.calls.find((c) => /^insert into plan_slot_runs/i.test(c.sql));
  const newSnap = insertCall.params[3];
  assert.equal(newSnap.inbox_drain_pending, undefined, '没有 carry 时不带 pending 标记');
});

test('v3.2 drain maxThreads 默认 30,可通过 inboxDrainMaxThreads 配置覆盖', async () => {
  // 30 是经验值:BOSS 虚拟列表稳定渲染浅层,深位 frozen-snapshot scrollToUid 大量
  // silent fail(实证 run 409:146 found / 34 processed / 112 silent skipped)。
  // 大积压由 post-peek + drain_pending 续 drain,每轮取新鲜 snapshot,不丢量。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 6667,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      inbox_drain_pending: true
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200, slotRunRow,
    jobsByJobId: new Map([[100, 'job_a']]),
    hrActiveJobs: [{ id: 100, job_key: 'job_a', boss_encrypt_job_id: 'enc-a' }]
  });
  const followupCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {
      async createRun() { return { id: 44444 }; },
      async recordRunEvent() {},
      async markRunStarted() { return { ok: true, updated: 1 }; },
      async _getJobNanobotContext(jobKey) { return { jobKey, jobName: jobKey, recommendFilters: null }; }
    },
    followupLoopService: { async run(args) { followupCalls.push(args); return { ok: true, stats: {} }; } },
    inboxDrainMaxThreads: 250,  // 覆盖默认值
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(followupCalls.length, 1);
  assert.equal(followupCalls[0].maxThreads, 250, 'drain maxThreads 应该用 inboxDrainMaxThreads 覆盖值');
});

test('tickForHr 红点抢占:HR 名下没有 active job → drain 直接清标记退出,不卡死', async () => {
  // 边界:plan 还在但 jobs 全部 archived / 配置异常。drain 必须清掉 pending,
  // 避免下次 tick 又进 drain 又空跑。
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 7777,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      inbox_drain_pending: true
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, hrActiveJobs: [] });
  let followupCalled = 0;
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: {},
    followupLoopService: { async run() { followupCalled += 1; return { ok: true }; } },
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(followupCalled, 0, 'HR 没 active job → 不调 followup loop');
  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.inbox_drain_pending, undefined, '清标记防卡死');
});

test('tickForHr 红点抢占:没注 followupLoopService → drain 标记被清掉,不卡死', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 9999,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      inbox_drain_pending: true
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId: new Map([[100, 'job_a']]) });
  const dispatcher = new PlanDispatcherService({
    pool, planService,
    agentService: { async createRun() { return { id: 1 }; }, async recordRunEvent() {} },
    // 故意不传 followupLoopService
    rng: () => 0.5
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.inbox_drain_pending, undefined, '没 followup service 时也不能让 pending 永远卡着');
});

// ── 末段补打（Terminal Greeting Slot Absorb）──────────────────────────────

test('tickForHr 末段补打：所有 job done + is_terminal + 时段未结束 → 启动末段补打并完成', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [
      { job_id: 100, allocation: 20, position: 0 },
      { job_id: 101, allocation: 5, position: 1 }
    ]
  };
  const slotRunRow = {
    id: 555,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [
        // computeJobOrder('greeting') 已经按 allocation 降序排过：[0]=100 是 top-priority
        { job_id: 100, allocation_target: 20, position: 0, status: 'completed', run_id: 11 },
        { job_id: 101, allocation_target: 5,  position: 1, status: 'completed', run_id: 12 }
      ]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'priority_engineer']])
  });

  const sourceCalls = [];
  const recordedEvents = [];
  const startedRunIds = [];
  let nextRunId = 9000;
  const agentService = {
    async createRun(payload) { return { id: ++nextRunId, ...payload }; },
    async recordRunEvent(ev) { recordedEvents.push(ev); },
    async markRunStarted({ runId }) { startedRunIds.push(runId); return { ok: true, updated: 1 }; }
  };
  const sourceLoopService = {
    async run(args) { sourceCalls.push(args); return { ok: true }; }
  };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService, rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);

  // top-priority job 是 job_id=100（snapshot.jobs[0]）
  assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].jobKey, 'priority_engineer');
  // 这条用例没注 quotaService，dispatcher 算不出剩余配额 → 退回不传 targetCount。
  // 真有 quotaService 的覆盖看下面"传剩余配额作为 targetCount"用例。
  assert.equal(sourceCalls[0].targetCount, undefined, '无 quotaService 时退回不传 targetCount');
  // 末段补打的 sourcing_run 也得 pending → running，否则在任务执行记录里看不到开始时间
  assert.equal(startedRunIds.length, 1, 'terminal absorb 启动时必须 markRunStarted');
  assert.equal(startedRunIds[0], 9001, 'markRunStarted 应该收到 createRun 返回的 runId');

  // 事件覆盖 started/completed
  const types = recordedEvents.map((e) => e.eventType);
  assert.ok(types.includes('plan_terminal_absorb_started'),
    `expected plan_terminal_absorb_started in ${JSON.stringify(types)}`);
  assert.ok(types.includes('plan_terminal_absorb_completed'),
    `expected plan_terminal_absorb_completed in ${JSON.stringify(types)}`);

  // 末段补打完成后，slot_run 才被标记 completed
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 555
  );
  assert.ok(markCompleted, '末段补打跑完后应该把 slot_run 标记 completed');

  // snapshot.terminal_absorb 应该被写入并最终为 completed
  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  assert.ok(snapshotUpdates.length >= 2, '至少有两次 snapshot 更新（running + completed）');
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.terminal_absorb?.status, 'completed');
  assert.ok(lastSnap.terminal_absorb?.run_id, 'terminal_absorb.run_id 应该被记录');
});

test('tickForHr 末段补打：is_terminal=false → 直接 markSlotRunCompleted（不进末段补打）', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 666,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: false,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });

  let createRunCalled = 0;
  const agentService = {
    async createRun() { createRunCalled += 1; return { id: 1 }; },
    async recordRunEvent() {}
  };
  const sourceCalls = [];
  const sourceLoopService = { async run(a) { sourceCalls.push(a); } };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(createRunCalled, 0, '非末段 Slot 不应该创建末段补打 run');
  assert.equal(sourceCalls.length, 0, '非末段 Slot 不应该跑 sourceLoop');
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 666
  );
  assert.ok(markCompleted);
});

test('tickForHr：is_terminal=true 但当前已不在 Slot 内 → closeStaleRunningSlotRuns 兜底关闭，不进入末段补打路径', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 777,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });

  let createRunCalled = 0;
  const agentService = {
    async createRun() { createRunCalled += 1; return { id: 1 }; },
    async recordRunEvent() {}
  };
  const sourceCalls = [];
  const sourceLoopService = { async run(a) { sourceCalls.push(a); } };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService
  });
  // 时段是 10:00–11:00，传入 11:30 → 时段已结束。但 tickForHr 的当前实现里
  // selectCurrentSlot=null 时直接 return false 而不去管那条 slot_run。
  // 我们想测试的是"如果 currentSlot 还在但时段会通过 selectCurrentSlot 的语义判断已结束"
  // → 因此我们换个角度：用刚结束（now=end_minute）触发 selectCurrentSlot=null 的路径，
  //    当 slot_run 已存在但 currentSlot=null 时，按"时段已结束"处理 → 走兜底 completed。
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 11, 0));
  assert.equal(handled, true, '时段已结束但 slot_run 还在 running 时，应该兜底关掉它');
  assert.equal(createRunCalled, 0, '时段已结束不应该启动末段补打');
  assert.equal(sourceCalls.length, 0);
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 777
  );
  assert.ok(markCompleted, '应该把 slot_run 标记 completed');
});

// 回归：复聊(followup)slot 结束后,只要 currentSlot 切到下一个时段,上一时段卡在
// 'running' 的 slot_run 必须在每 tick 入口被 closeStaleRunningSlotRuns 关掉。
// 旧实现把这个兜底只放在 currentSlot=null 分支,导致整个工作日里复聊 slot_run 一直
// running → /api/plans/me/current 永远返回它 → 前端把它高亮成"进行中"且排在已完成
// 的后续招呼 slot 上方,出现"上面进行中、下面已完成"的视觉倒挂。
test('tickForHr：复聊时段已过 + 当前在下一个 Slot → 入口 close 兜底关掉已结束 slot 的 running slot_run', async () => {
  // 复聊 12:00-14:00 (id=10),招呼 14:00-16:00 (id=20)
  const followupSlot = {
    id: 10, slot_type: 'followup', start_minute: 720, end_minute: 840,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: []
  };
  const greetingSlot = {
    id: 20, slot_type: 'greeting', start_minute: 840, end_minute: 960,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() {
      return { id: 1, status: 'active', slots: [followupSlot, greetingSlot] };
    }
  };
  const calls = [];
  const pool = {
    calls,
    async query(sql, params = []) {
      const trimmed = sql.replace(/\s+/g, ' ').trim();
      calls.push({ sql: trimmed, params });
      if (/^select id from boss_accounts/i.test(trimmed)) return { rows: [{ id: 200 }] };
      // closeStaleRunningSlotRuns 的 probe:slot 10 还有 running slot_run id=70
      if (/^select id from plan_slot_runs/i.test(trimmed) && /status = 'running'/.test(trimmed)) {
        const ids = params[0] || [];
        return { rows: ids.includes(10) ? [{ id: 70 }] : [] };
      }
      // findTodaySlotRun(slot 20):没找到 → 触发 enterSlot
      if (/^select \* from plan_slot_runs/i.test(trimmed)) return { rows: [] };
      // 跨 slot 继承 drain pending
      if (/^select snapshot from plan_slot_runs/i.test(trimmed)) return { rows: [] };
      // enterSlot insert(我们只关心 close-stale 的副作用,enterSlot 后续 pickNextPendingJob
      // 会走 job 不存在 → 标 skipped 的路径,本测试不去管)
      if (/^insert into plan_slot_runs/i.test(trimmed)) {
        return { rows: [{
          id: 80, slot_id: params[0], plan_id: params[1],
          run_date: '2026-01-07', is_terminal: params[2],
          status: 'running', snapshot: params[3]
        }] };
      }
      if (/^update plan_slot_runs/i.test(trimmed)) return { rows: [], rowCount: 1 };
      if (/^select job_key from jobs/i.test(trimmed)) return { rows: [] };
      throw new Error(`Unexpected SQL: ${trimmed}`);
    }
  };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService: {}, rng: () => 0.5
  });
  // 周三 14:30:在 slot 20 内,slot 10 已结束 30 分钟
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 14, 30));

  // 断言 1:close-stale 探测只针对已结束的 slot 10,不含 currentSlot 20
  const closeStaleQ = calls.find((c) =>
    /^select id from plan_slot_runs/i.test(c.sql) && /status = 'running'/.test(c.sql)
  );
  assert.ok(closeStaleQ, '应该调用 closeStaleRunningSlotRuns 查询');
  assert.deepEqual(closeStaleQ.params[0], [10],
    'endedSlots 只能含 slot 10(end_minute=840 <= 870),不含 currentSlot 20(end_minute=960 > 870)');

  // 断言 2:slot 10 的 stale slot_run 70 被 mark completed
  const markedRun70 = calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && Number(c.params[0]) === 70
  );
  assert.ok(markedRun70, 'slot 10 的 stale slot_run 70 应该被 mark completed');
});

test('tickForHr 末段补打：terminal_absorb 已经 completed → 直接 markSlotRunCompleted', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 888,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'completed', run_id: 5555 }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });

  let createRunCalled = 0;
  const agentService = {
    async createRun() { createRunCalled += 1; return { id: 1 }; },
    async recordRunEvent() {}
  };
  const sourceCalls = [];
  const sourceLoopService = { async run(a) { sourceCalls.push(a); } };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(createRunCalled, 0, '末段补打已完成，不应再次启动');
  assert.equal(sourceCalls.length, 0);
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 888
  );
  assert.ok(markCompleted);
});

test('tickForHr 末段查漏补缺：absorb completed + 注入 reconcileLoopService → 触发 reconcile 并 mark completed', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8881,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'completed', run_id: 5555 }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const jobsByJobId = new Map([[100, 'JOB_KEY_A']]);
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow, jobsByJobId });

  const reconcileRunCalls = [];
  const agentService = {
    async createRun(args) { return { id: 6001, runKey: args.runKey }; },
    async recordRunEvent() {},
    async markRunStarted() {},
    async _resolveRunnerForRun() { return { runner: null, instanceId: null }; }
  };
  const reconcileLoopService = {
    async run(args) {
      reconcileRunCalls.push(args);
      return { ok: true, stats: { labelsVisited: 3, threadsScanned: 5 } };
    }
  };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, reconcileLoopService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(reconcileRunCalls.length, 1, 'reconcile 应被调用一次');
  assert.equal(reconcileRunCalls[0].runId, 6001);
  assert.equal(reconcileRunCalls[0].hrAccountId, 42);

  // snapshot.reconcile.status 应该是 completed
  const lastUpdate = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql)).slice(-1)[0];
  const finalSnap = lastUpdate?.params?.[1];
  assert.equal(finalSnap?.reconcile?.status, 'completed');
  assert.equal(finalSnap?.reconcile?.run_id, 6001);
  // slot_run 收尾
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs set status = 'completed'/i.test(c.sql) && c.params[0] === 8881
  );
  assert.ok(markCompleted);
});

test('tickForHr 末段补打完成后先释放锁再启动末段查漏补缺', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8891,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'JOB_KEY_A']])
  });

  let nextRunId = 7000;
  const reconcileRunCalls = [];
  const lockEvents = [];
  let lockHolder = null;
  const taskLock = {
    isBusy: () => false,
    tryAcquire({ runId, taskType }) {
      lockEvents.push(`acquire:${taskType}:${runId}:holder=${lockHolder || ''}`);
      if (lockHolder) return false;
      lockHolder = runId;
      return true;
    },
    release(runId) {
      lockEvents.push(`release:${runId}`);
      if (lockHolder === runId) lockHolder = null;
    },
    heartbeat: () => true
  };
  const agentService = {
    async createRun(args) { return { id: ++nextRunId, runKey: args.runKey }; },
    async recordRunEvent() {},
    async markRunStarted() {},
    async _resolveRunnerForRun() { return { runner: null, instanceId: null }; }
  };
  const sourceLoopService = {
    async run() { return { ok: true, stats: { greeted: 0 } }; }
  };
  const reconcileLoopService = {
    async run(args) {
      reconcileRunCalls.push(args);
      return { ok: true, stats: { labelsVisited: 1 } };
    }
  };

  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService,
    sourceLoopService,
    reconcileLoopService,
    taskLock
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(handled, true);
  assert.equal(reconcileRunCalls.length, 1, 'terminal_absorb 释放锁后 reconcile 应能立即启动');
  assert.ok(
    lockEvents.indexOf('release:7001') < lockEvents.findIndex((e) => e.startsWith('acquire:reconcile:7002')),
    `expected absorb lock release before reconcile acquire, got ${JSON.stringify(lockEvents)}`
  );
  const lastUpdate = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql)).slice(-1)[0];
  assert.equal(lastUpdate?.params?.[1]?.reconcile?.status, 'completed');
});

test('tickForHr 末段查漏补缺：创建 run 后抢锁失败必须标记 run failed', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8892,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'completed', run_id: 5555 }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'JOB_KEY_A']])
  });

  const failedRuns = [];
  const agentService = {
    async createRun(args) { return { id: 6002, runKey: args.runKey }; },
    async recordRunEvent() {},
    async markRunStarted() {},
    async failRun(args) { failedRuns.push(args); return { ok: true, status: 'failed' }; },
    async _resolveRunnerForRun() { return { runner: null, instanceId: null }; }
  };
  const reconcileLoopService = {
    async run() { throw new Error('should_not_run_without_lock'); }
  };
  const taskLock = {
    isBusy: () => false,
    tryAcquire: () => false,
    release: () => {}
  };

  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService,
    reconcileLoopService,
    taskLock
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  assert.equal(handled, true, 'reconcile 是 best-effort，抢锁失败也应收尾 slot');
  assert.equal(failedRuns.length, 1, '创建出的 reconcile run 不能停留 pending');
  assert.equal(failedRuns[0].runId, 6002);
  assert.equal(failedRuns[0].message, 'task_already_running');
});

test('tickForHr 末段查漏补缺：reconcile.status=running → 本 tick 不重入', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8882,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'completed', run_id: 5555 },
      reconcile: { status: 'running', started_at: '2026-01-07T10:25:00Z' }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });
  const reconcileRunCalls = [];
  const reconcileLoopService = { async run(args) { reconcileRunCalls.push(args); return { ok: true }; } };
  const agentService = { async createRun() { return { id: 1 }; }, async recordRunEvent() {} };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, reconcileLoopService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  // running → 本 tick 不处理,返回 false
  assert.equal(handled, false);
  assert.equal(reconcileRunCalls.length, 0);
  // 不应 mark slot_run completed
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs set status = 'completed'/i.test(c.sql) && c.params[0] === 8882
  );
  assert.equal(markCompleted, false);
});

test('tickForHr 末段查漏补缺：reconcile.status=completed → 直接 markSlotRunCompleted', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8883,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'completed', run_id: 5555 },
      reconcile: { status: 'completed', run_id: 6001, finished_at: '2026-01-07T10:30:00Z' }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });
  const reconcileRunCalls = [];
  const reconcileLoopService = { async run(args) { reconcileRunCalls.push(args); return { ok: true }; } };
  const agentService = { async createRun() { return { id: 1 }; }, async recordRunEvent() {} };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, reconcileLoopService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(reconcileRunCalls.length, 0, 'reconcile 已经 completed,不应重跑');
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs set status = 'completed'/i.test(c.sql) && c.params[0] === 8883
  );
  assert.ok(markCompleted);
});

test('tickForHr 末段查漏补缺：未注入 reconcileLoopService → 直接 markSlotRunCompleted (向后兼容)', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 8884,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'completed', run_id: 5555 }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });
  const agentService = { async createRun() { return { id: 1 }; }, async recordRunEvent() {} };

  const dispatcher = new PlanDispatcherService({ pool, planService, agentService });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs set status = 'completed'/i.test(c.sql) && c.params[0] === 8884
  );
  assert.ok(markCompleted);
});

test('tickForHr 末段补打：terminal_absorb 已经 running → 本次 tick 不重复启动', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 999,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed' }],
      terminal_absorb: { status: 'running', run_id: 7777 }
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, slotRunRow });

  let createRunCalled = 0;
  const agentService = {
    async createRun() { createRunCalled += 1; return { id: 1 }; },
    async recordRunEvent() {}
  };
  const sourceCalls = [];
  const sourceLoopService = { async run(a) { sourceCalls.push(a); } };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  // 本次 tick 看到 terminal_absorb 已经 running：直接退出（false 或不再启动）
  assert.equal(createRunCalled, 0, 'absorb 已 running，不应重复创建 run');
  assert.equal(sourceCalls.length, 0, 'absorb 已 running，不应再次跑 sourceLoop');
  // 既不标记 completed（因为 absorb 还没完成），也不再启动新 absorb
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 999
  );
  assert.equal(markCompleted, false, 'absorb 还在跑，slot_run 不应被关闭');
  // 按 #maybeRunTerminalAbsorb 的契约：absorb 已 running 时本次 tick 不能推进，返回 false。
  assert.equal(handled, false);
});

test('tickForHr 末段补打：tryAcquire 失败（task_already_running）→ 不标 skipped，下一次 tick 可重试', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 1234,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [
        { job_id: 100, allocation_target: 20, position: 0, status: 'completed', run_id: 11 }
      ]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'priority_engineer']])
  });

  let createRunCalled = 0;
  const recordedEvents = [];
  const agentService = {
    async createRun() { createRunCalled += 1; return { id: 4242 }; },
    async recordRunEvent(ev) { recordedEvents.push(ev); }
  };
  const sourceCalls = [];
  const sourceLoopService = { async run(args) { sourceCalls.push(args); } };
  // taskLock 永远抢不到锁
  const released = [];
  const taskLock = {
    isBusy: () => false,
    tryAcquire: () => false,
    release: (id) => released.push(id)
  };

  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService, sourceLoopService, taskLock, rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));

  // tryAcquire 失败→沿可重试分支退出，本次 tick 没真正推进
  assert.equal(handled, false);
  assert.equal(createRunCalled, 1, 'createRun 已经发生（在 tryAcquire 之前）');
  assert.equal(sourceCalls.length, 0, '没拿到锁就不应该调 sourceLoop');

  // 关键不变量 1：slot_run 不能被关掉（否则今天最后一个 greeting slot 就永久失去 absorb 机会）
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 1234
  );
  assert.equal(markCompleted, false, 'task_already_running 时不应关闭 slot_run');

  // 关键不变量 2：snapshot.terminal_absorb 必须被清掉（不能停留在 'running' / 'skipped'，
  // 否则下一次 tick 进 #maybeRunTerminalAbsorb 时会走错分支）
  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.terminal_absorb, undefined, '可重试退出时 terminal_absorb 应被清空');

  // 不应记录 completed 事件
  const types = recordedEvents.map((e) => e.eventType);
  assert.equal(types.includes('plan_terminal_absorb_completed'), false);
});

// ── P1-3: 配额同步状态机集成 ────────────────────────────────────────────

// 一个简化的 quotaService stub，按需配置 syncWithRetry 行为
function makeQuotaStub({
  syncResults = [{ ok: true, attempts: 1 }],
  manualActive = false,
  manualState = null
} = {}) {
  let i = 0;
  const calls = { sync: [], consume: [], state: [], active: [] };
  return {
    calls,
    async syncWithRetry(args) {
      calls.sync.push(args);
      const r = syncResults[i] ?? syncResults[syncResults.length - 1];
      i += 1;
      return r;
    },
    async isManualFallbackActive(args) { calls.active.push(args); return manualActive; },
    async getQuotaState(args) {
      calls.state.push(args);
      return manualState || {
        chat_manual_total: null,
        chat_manual_used: 0,
        chat_sync_failures: 0,
        manual_fallback_active: manualActive
      };
    },
    async consumeManualQuota(args) {
      calls.consume.push(args);
      return { remaining: 0 };
    }
  };
}

test('P1-3 enterSlot greeting：sync 成功 → 正常进入并跑下一个 pending', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map([[100, 'job_a']]) });
  const quotaService = makeQuotaStub({ syncResults: [{ ok: true, attempts: 1 }] });
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 1 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run(a) { sourceCalls.push(a); } },
    quotaService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  // sync 被调过一次
  assert.equal(quotaService.calls.sync.length, 1);
  assert.equal(quotaService.calls.sync[0].hrAccountId, 42);
  // sourceLoop 正常被调
  assert.equal(sourceCalls.length, 1);
  // plan_slot_runs 是 running 行
  const insertCall = pool.calls.find((c) => /^insert into plan_slot_runs/i.test(c.sql));
  assert.ok(insertCall);
  assert.ok(/'running'/i.test(insertCall.sql), 'sync 成功时插入 running 行');
});

test('P1-3 enterSlot greeting：sync 全失败 → 写 status=skipped + skip_reason=quota_sync_failed，tickForHr 返回 false', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map([[100, 'job_a']]) });
  const quotaService = makeQuotaStub({
    syncResults: [{ ok: false, attempts: 3, error: 'boss_session_expired' }]
  });
  let sourceCalled = 0;
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 1 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run() { sourceCalled += 1; } },
    quotaService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  // tickForHr 返回 false（slot_run.status !== 'running'）
  assert.equal(handled, false);
  // sourceLoop 一次都不被调
  assert.equal(sourceCalled, 0);
  // 插入 plan_slot_runs 行带 'skipped' status
  const insertCall = pool.calls.find((c) => /^insert into plan_slot_runs/i.test(c.sql));
  assert.ok(insertCall);
  assert.ok(/'skipped'/i.test(insertCall.sql), 'sync 失败时插入 skipped 行');
  // snapshot.skip_reason='quota_sync_failed'
  const snap = insertCall.params[3];
  assert.equal(snap.skip_reason, 'quota_sync_failed');
  assert.equal(snap.quota_sync.attempts, 3);
  assert.match(snap.quota_sync.error, /boss_session_expired/);
});

test('P1-3 enterSlot followup：不调 sync（followup 不消耗 chat 配额）', async () => {
  const todaySlot = {
    id: 11,
    slot_type: 'followup',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map([[100, 'job_a']]) });
  const quotaService = makeQuotaStub();
  const followupCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 1 }; },
      async recordRunEvent() {}
    },
    followupLoopService: { async run(a) { followupCalls.push(a); } },
    quotaService
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(quotaService.calls.sync.length, 0, 'followup slot 不应触发 quota sync');
  assert.equal(followupCalls.length, 1);
  assert.equal(followupCalls[0].rechatActiveMinutesStart, 600, '排班复聊应使用 slot 起始分钟覆盖默认 rechat gate');
  assert.equal(followupCalls[0].rechatActiveMinutesEnd, 660, '排班复聊应使用 slot 结束分钟覆盖默认 rechat gate');
});

test('P1-3 末段补打前 sync 失败 → terminal_absorb.status=skipped, skip_reason=quota_sync_failed, slot_run completed', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 4321,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed', run_id: 11 }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'priority_engineer']])
  });
  const quotaService = makeQuotaStub({
    syncResults: [{ ok: false, attempts: 3, error: 'net_timeout' }]
  });
  let createRunCalled = 0;
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { createRunCalled += 1; return { id: 9999 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run(a) { sourceCalls.push(a); } },
    quotaService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true, 'sync 失败仍应推进（标 skipped + close slot_run）');
  assert.equal(quotaService.calls.sync.length, 1);
  assert.equal(createRunCalled, 0, 'sync 失败不应再创建 run');
  assert.equal(sourceCalls.length, 0);

  // snapshot.terminal_absorb.status='skipped' + skip_reason
  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.terminal_absorb?.status, 'skipped');
  assert.equal(lastSnap.terminal_absorb?.skip_reason, 'quota_sync_failed');
  assert.equal(lastSnap.terminal_absorb?.quota_sync?.attempts, 3);

  // slot_run 被关闭
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 4321
  );
  assert.ok(markCompleted, 'sync 失败后 slot_run 必须 close 避免永远卡住');
});

test('末段补打 sync 成功后：把"BOSS chat 剩余配额"作为 targetCount 派给 sourceLoop', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 4322,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed', run_id: 11 }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'priority_engineer']])
  });
  // BOSS 配额：50 - 16 = 34 剩余 → targetCount 应该 = 34
  const quotaService = makeQuotaStub({
    syncResults: [{ ok: true, attempts: 1 }],
    manualState: { chat: { used: 16, total: 50 }, view: null, manual_fallback_active: false }
  });
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 9001 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run(a) { sourceCalls.push(a); return { ok: true }; } },
    quotaService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  // sourceLoop 被调一次，targetCount=34（不是 SOURCE_LOOP_TARGET_COUNT 默认值）
  assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].targetCount, 34);
  // sync + getQuotaState 都被调过
  assert.equal(quotaService.calls.sync.length, 1);
  assert.equal(quotaService.calls.state.length, 1);
});

test('末段补打 sync 成功后：BOSS 剩余配额=0 → 直接收尾，不调 sourceLoop', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 4323,
    slot_id: 10,
    plan_id: 1,
    is_terminal: true,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: true,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'completed', run_id: 11 }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'priority_engineer']])
  });
  // BOSS 配额：50 - 50 = 0 剩余 → 直接走"已耗尽"分支
  const quotaService = makeQuotaStub({
    syncResults: [{ ok: true, attempts: 1 }],
    manualState: { chat: { used: 50, total: 50 }, view: null, manual_fallback_active: false }
  });
  let createRunCalled = 0;
  let sourceCalled = 0;
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { createRunCalled += 1; return { id: 9999 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run() { sourceCalled += 1; } },
    quotaService,
    rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true, '配额耗尽仍要推进（标 completed + close slot_run）');
  assert.equal(createRunCalled, 0, '配额耗尽不应再创建 run');
  assert.equal(sourceCalled, 0, '配额耗尽不应调 sourceLoop');

  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  assert.equal(lastSnap.terminal_absorb?.status, 'completed');
  assert.equal(lastSnap.terminal_absorb?.skip_reason, 'quota_already_exhausted');
  // slot_run 被关闭
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 4323
  );
  assert.ok(markCompleted, '配额耗尽后 slot_run 必须 close');
});

test('P1-3 手动模式下：consumeManualQuota 用尽前正常派单，剩余=0 时本 Slot 终止', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 5500,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: false,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'job_a']])
  });
  // 手动模式 active，剩余=0 → 应 skip 这个 job 并关闭 slot_run
  const quotaService = makeQuotaStub({
    manualActive: true,
    manualState: { chat_manual_total: 5, chat_manual_used: 5, chat_sync_failures: 3 }
  });
  let sourceCalled = 0;
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 9 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run() { sourceCalled += 1; } },
    quotaService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(sourceCalled, 0, '手动配额耗尽不应调 sourceLoop');
  // job 标 skipped + manual_quota_exhausted
  const snapshotUpdates = pool.calls.filter((c) => /^update plan_slot_runs set snapshot/i.test(c.sql));
  const lastSnap = snapshotUpdates[snapshotUpdates.length - 1].params[1];
  const job = lastSnap.jobs.find((j) => j.job_id === 100);
  assert.equal(job?.status, 'skipped');
  assert.equal(job?.skip_reason, 'manual_quota_exhausted');
  // slot_run 被关闭
  const markCompleted = pool.calls.some((c) =>
    /^update plan_slot_runs/i.test(c.sql) && /completed/i.test(c.sql) && c.params[0] === 5500
  );
  assert.ok(markCompleted, '手动配额耗尽后 slot_run 必须 close');
});

test('P1-3 手动模式下：剩余>0 时调 sourceLoop 并 consume', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 5600,
    slot_id: 10,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: false,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'job_a']])
  });
  const quotaService = makeQuotaStub({
    manualActive: true,
    manualState: { chat_manual_total: 10, chat_manual_used: 3, chat_sync_failures: 3 }
  });
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 9 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run(a) { sourceCalls.push(a); } },
    quotaService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(sourceCalls.length, 1);
  // targetCount = min(allocation_target=20, remaining=7) = 7
  assert.equal(sourceCalls[0].targetCount, 7);
  // consumeManualQuota 被调一次，count=7
  assert.equal(quotaService.calls.consume.length, 1);
  assert.equal(quotaService.calls.consume[0].count, 7);
});

test('手动模式下：source loop 被红点抢占只打了 2 个 → consumeManualQuota 按实际 greeted 扣，不是 targetCount', async () => {
  // 真实事故还原:HR 手动模式有剩余 10 配额,plan 派 sourceLoop target=10。
  // sourceLoop 中途收到红点 8 条未读,inbox_preempt 返回 stats.greeted=2。
  // 老代码按 overrides.targetCount=10 全量扣,本地配额瞬间清零,后续 slot 全部跳过。
  // 修复后:按 loopResult.stats.greeted=2 扣,后续仍有 8 配额可用。
  const todaySlot = {
    id: 11,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 5700,
    slot_id: 11,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: false,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'job_a']])
  });
  const quotaService = makeQuotaStub({
    manualActive: true,
    manualState: { chat_manual_total: 20, chat_manual_used: 10, chat_sync_failures: 3 }
  });
  const sourceCalls = [];
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 9 }; },
      async recordRunEvent() {}
    },
    // sourceLoop 真实返回:inbox_preempted 后只 greeted 2 个
    sourceLoopService: {
      async run(a) {
        sourceCalls.push(a);
        return { ok: true, reason: 'inbox_preempted', stats: { greeted: 2, unreadCount: 8 } };
      }
    },
    quotaService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
  assert.equal(sourceCalls.length, 1);
  assert.equal(sourceCalls[0].targetCount, 10, 'sourceLoop 被派 10 个 target');
  // 关键断言:消费 = greeted 2,不是 targetCount 10
  assert.equal(quotaService.calls.consume.length, 1);
  assert.equal(quotaService.calls.consume[0].count, 2, '手动配额按实际 greeted 数扣,不是 targetCount');
});

test('手动模式下：source loop 返回 undefined(老 stub 兼容) → 退回按 targetCount 扣', async () => {
  // sourceLoopService.run 不显式返回时,dispatcher 应该兜底按 targetCount 扣,
  // 保持和 P1-3 旧用例同样的"过早耗尽"保守行为。
  const todaySlot = {
    id: 12,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 20, position: 0 }]
  };
  const slotRunRow = {
    id: 5800,
    slot_id: 12,
    plan_id: 1,
    is_terminal: false,
    status: 'running',
    snapshot: {
      slot_type: 'greeting',
      is_terminal: false,
      jobs: [{ job_id: 100, allocation_target: 20, position: 0, status: 'pending' }]
    }
  };
  const planService = {
    async getPlanByBossAccountId() { return { id: 1, status: 'active', slots: [todaySlot] }; }
  };
  const pool = makeFakePool({
    bossAccountId: 200,
    slotRunRow,
    jobsByJobId: new Map([[100, 'job_a']])
  });
  const quotaService = makeQuotaStub({
    manualActive: true,
    manualState: { chat_manual_total: 20, chat_manual_used: 10, chat_sync_failures: 3 }
  });
  const dispatcher = new PlanDispatcherService({
    pool,
    planService,
    agentService: {
      async createRun() { return { id: 9 }; },
      async recordRunEvent() {}
    },
    sourceLoopService: { async run() { /* return undefined */ } },
    quotaService
  });
  await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(quotaService.calls.consume.length, 1);
  assert.equal(quotaService.calls.consume[0].count, 10, '拿不到 stats 时退回 targetCount=10');
});

// ── PIP 三态（PRD §6.6.3）──────────────────────────────────────────────
//
// runtimeStateService 注入后，tickForHr 在 pause_state != 'running' 时直接 return false，
// 不再触达 planService.getPlan / 任何写动作。view_mode 与 dispatcher 无关（在 live-view
// endpoints 拦截）。

function makeRuntimeStateStub(state) {
  const calls = [];
  return {
    calls,
    async getState({ bossAccountId }) {
      calls.push({ bossAccountId });
      return state;
    }
  };
}

test('tickForHr：runtime.pause_state="paused" → 直接 return false，不调 planService', async () => {
  const pool = makeFakePool({ bossAccountId: 200 });
  let planCalls = 0;
  const planService = {
    async getPlanByBossAccountId() {
      planCalls += 1;
      return { id: 1, status: 'active', slots: [] };
    }
  };
  const runtimeStateService = makeRuntimeStateStub({ pause_state: 'paused', view_mode: 'normal' });
  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService: {}, runtimeStateService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, false);
  assert.equal(planCalls, 0, '不应该再调 planService');
  assert.equal(runtimeStateService.calls.length, 1);
});

test('tickForHr：runtime.pause_state="pip_upserting" → 直接 return false', async () => {
  const pool = makeFakePool({ bossAccountId: 200 });
  let planCalls = 0;
  const planService = {
    async getPlanByBossAccountId() { planCalls += 1; return null; }
  };
  const runtimeStateService = makeRuntimeStateStub({ pause_state: 'pip_upserting', view_mode: 'normal' });
  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService: {}, runtimeStateService
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, false);
  assert.equal(planCalls, 0);
});

test('tickForHr：runtime.pause_state="running" → 正常进入 planService', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  let planCalls = 0;
  const planService = {
    async getPlanByBossAccountId() {
      planCalls += 1;
      return { id: 1, status: 'active', slots: [todaySlot] };
    }
  };
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map() });
  const runtimeStateService = makeRuntimeStateStub({ pause_state: 'running', view_mode: 'read_only' });
  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService: {}, runtimeStateService, rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  // running + read_only 仍然进入正常路径（read_only 不影响 dispatcher）
  assert.equal(handled, true);
  assert.equal(planCalls, 1);
});

test('tickForHr：未注入 runtimeStateService 时 fail-open（不影响既有行为）', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() {
      return { id: 1, status: 'active', slots: [todaySlot] };
    }
  };
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map() });
  // 注意：完全不传 runtimeStateService → 走 fail-open 分支
  const dispatcher = new PlanDispatcherService({
    pool, planService, agentService: {}, rng: () => 0.5
  });
  const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
  assert.equal(handled, true);
});

test('tickForHr：runtimeStateService.getState 抛错时 fail-open 继续调度', async () => {
  const todaySlot = {
    id: 10,
    slot_type: 'greeting',
    start_minute: 600,
    end_minute: 660,
    applicable_days: [false, false, false, true, false, false, false],
    jobs: [{ job_id: 100, allocation: 5, position: 0 }]
  };
  const planService = {
    async getPlanByBossAccountId() {
      return { id: 1, status: 'active', slots: [todaySlot] };
    }
  };
  const pool = makeFakePool({ bossAccountId: 200, jobsByJobId: new Map() });
  const runtimeStateService = {
    async getState() { throw new Error('db down'); }
  };
  // 静默 console.warn 以保证测试输出干净
  const originalWarn = console.warn;
  console.warn = () => {};
  try {
    const dispatcher = new PlanDispatcherService({
      pool, planService, agentService: {}, runtimeStateService, rng: () => 0.5
    });
    const handled = await dispatcher.tickForHr(42, new Date(2026, 0, 7, 10, 30));
    assert.equal(handled, true, 'runtimeState 失败不应阻塞调度');
  } finally {
    console.warn = originalWarn;
  }
});
