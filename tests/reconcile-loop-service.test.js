const test = require('node:test');
const assert = require('node:assert/strict');

const { ReconcileLoopService, RECONCILE_LABELS } = require('../src/services/reconcile-loop-service');

function createFakePool({ jobsByEncryptJobId = {}, peopleByGeekId = {}, candidatesByGeekJob = {} } = {}) {
  const calls = [];
  return {
    calls,
    async query(sql, params = []) {
      const trimmed = String(sql).trim();
      calls.push({ sql: trimmed, params });
      if (/^select id, phone, wechat from people/i.test(trimmed)) {
        const geek = params[0];
        const row = peopleByGeekId[geek];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/^select job_key from jobs where boss_encrypt_job_id/i.test(trimmed)) {
        const j = jobsByEncryptJobId[params[0]];
        return { rows: j ? [{ job_key: j }] : [], rowCount: j ? 1 : 0 };
      }
      if (/^select job_key from jobs where job_name/i.test(trimmed)) {
        return { rows: [], rowCount: 0 };
      }
      if (/^select id, resume_state as "resumeState"/i.test(trimmed)) {
        const cid = params[0];
        const row = candidatesByGeekJob[`__id_${cid}`];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      if (/^select jc\.id, jc\.resume_state/i.test(trimmed)) {
        const key = `${params[0]}::${params[1]}`;
        const row = candidatesByGeekJob[key];
        return { rows: row ? [row] : [], rowCount: row ? 1 : 0 };
      }
      return { rows: [], rowCount: 0 };
    }
  };
}

function createFakeAgentService(overrides = {}) {
  const events = [];
  const upserts = [];
  const contacts = [];
  const attachments = [];
  const actions = [];
  const completes = [];
  const failures = [];
  return {
    events,
    upserts,
    contacts,
    attachments,
    actions,
    completes,
    failures,
    async recordRunEvent(payload) { events.push(payload); return { ok: true }; },
    async upsertCandidate(payload) {
      upserts.push(payload);
      return { ok: true, candidateId: payload.bossEncryptGeekId === 'GEEK_NEW' ? 9001 : 9002 };
    },
    async recordPersonContact(payload) { contacts.push(payload); return { ok: true, personId: 1 }; },
    async recordAttachment(payload) { attachments.push(payload); return { ok: true, attachmentId: 1 }; },
    async recordAction(payload) { actions.push(payload); return { ok: true }; },
    async findLatestCandidateByGeekId(geek, jobKey) {
      if (geek === 'GEEK_EXISTING') return { id: 9002, lifecycleStatus: 'greeted' };
      return null;
    },
    async completeRun(payload) { completes.push(payload); return { ok: true, status: 'completed' }; },
    async failRun(payload) { failures.push(payload); return { ok: true, status: 'failed' }; },
    ...overrides
  };
}

function createFakeRunner({ labelOk = true, dataSources = [], contactStates = {}, attachmentState = null, previewMeta = null, downloadResult = null } = {}) {
  const calls = [];
  return {
    calls,
    async bindTarget(opts) { calls.push({ command: 'bindTarget', ...opts }); return { ok: true, session: { targetId: 'tab-1' } }; },
    async bringToFront(opts) { calls.push({ command: 'bringToFront', ...opts }); return { ok: true }; },
    async dismissBlockingOverlays(opts) {
      calls.push({ command: 'dismissBlockingOverlays', ...opts });
      return { ok: true, dismissedCount: 0, dismissed: [] };
    },
    async navigateTo(opts) { calls.push({ command: 'navigateTo', ...opts }); return { ok: true }; },
    async selectChatLabelFilter(opts) {
      calls.push({ command: 'selectChatLabelFilter', ...opts });
      if (!labelOk) throw new Error('boss_chat_label_not_found');
      return { ok: true, alreadyActive: false, label: opts.labelText };
    },
    async inspectFullChatDataSources(opts) {
      calls.push({ command: 'inspectFullChatDataSources', ...opts });
      const threads = typeof dataSources === 'function' ? dataSources(opts) : dataSources;
      return { ok: true, total: threads.length, threads };
    },
    async openChatThread(opts) { calls.push({ command: 'openChatThread', ...opts }); return { ok: true }; },
    async inspectContactExchangeState(opts) {
      calls.push({ command: 'inspectContactExchangeState', ...opts });
      return contactStates;
    },
    async inspectExchangedContactValue(opts) {
      calls.push({ command: 'inspectExchangedContactValue', ...opts });
      return { ok: true, value: contactStates[opts.contactType]?.value || '' };
    },
    async inspectAttachmentState(opts) {
      calls.push({ command: 'inspectAttachmentState', ...opts });
      // inspectAttachmentState 真实返回:{ ok, present, buttonEnabled, buttonDisabled, fileName }
      return attachmentState || { ok: true, present: false, buttonEnabled: false, fileName: '' };
    },
    async getResumePreviewMeta(opts) {
      calls.push({ command: 'getResumePreviewMeta', ...opts });
      return previewMeta || { ok: true, encryptResumeId: '', encryptGeekId: '' };
    },
    async resumeDownload(opts) {
      calls.push({ command: 'resumeDownload', ...opts });
      return downloadResult || { ok: true, fileName: 'r.pdf', sha256: 'abc' };
    },
    async closeResumeDetail(opts) {
      calls.push({ command: 'closeResumeDetail', ...opts });
      return { ok: true };
    }
  };
}

const NOOP_SLEEP = () => Promise.resolve();

function makeService({ bossCliRunner, agentService, pool }) {
  return new ReconcileLoopService({ bossCliRunner, agentService, pool, sleep: NOOP_SLEEP });
}

test('ReconcileLoopService 拒绝缺失 agentService / pool', () => {
  assert.throws(() => new ReconcileLoopService({ pool: {} }), /agent_service_required/);
  assert.throws(() => new ReconcileLoopService({ agentService: {} }), /pool_required/);
});

test('run 拒绝缺失 runner 或 runId', async () => {
  const svc = new ReconcileLoopService({ agentService: createFakeAgentService(), pool: createFakePool(), bossCliRunner: null });
  await assert.rejects(() => svc.run({ runId: 1 }), /runner_missing/);
  const svc2 = makeService({ agentService: createFakeAgentService(), pool: createFakePool(), bossCliRunner: createFakeRunner() });
  await assert.rejects(() => svc2.run({}), /run_id_required/);
});

test('RECONCILE_LABELS 三标签顺序与文案稳定', () => {
  assert.equal(RECONCILE_LABELS.length, 3);
  assert.deepEqual(RECONCILE_LABELS.map(l => l.text), ['已获取简历', '已交换电话', '已交换微信']);
  assert.deepEqual(RECONCILE_LABELS.map(l => l.kind), ['resume', 'phone', 'wechat']);
});

test('ReconcileLoopService navigates first and then dismisses newly rendered safe overlays', async () => {
  const runner = createFakeRunner({ dataSources: [] });
  let dismissCount = 0;
  runner.dismissBlockingOverlays = async (opts) => {
    runner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    dismissCount += 1;
    if (dismissCount === 2) {
      return {
        ok: true,
        dismissedCount: 1,
        dismissed: [{ method: 'safe-dialog-close', overlay: { text: '立即下载' } }]
      };
    }
    return { ok: true, dismissedCount: 0, dismissed: [] };
  };
  const agentService = createFakeAgentService();
  const svc = makeService({ bossCliRunner: runner, agentService, pool: createFakePool() });

  const result = await svc.run({ runId: 760, hrAccountId: 42 });

  assert.equal(result.ok, true);
  const commands = runner.calls.map((call) => call.command);
  const navigateIndex = commands.indexOf('navigateTo');
  const dismissIndexes = commands
    .map((command, index) => command === 'dismissBlockingOverlays' ? index : -1)
    .filter((index) => index >= 0);
  assert.ok(dismissIndexes.some((index) => index < navigateIndex));
  assert.ok(dismissIndexes.some((index) => index > navigateIndex));
  assert.ok(agentService.events.some((event) => (
    event.eventType === 'boss_overlay_dismissed'
    && event.payload.phase === 'after_chat_navigation'
  )));
});

test('ReconcileLoopService closes a refresh overlay before selecting the next label', async () => {
  let overlayVisible = false;
  let dataSourceReads = 0;
  const runner = createFakeRunner({
    dataSources: () => {
      dataSourceReads += 1;
      if (dataSourceReads === 1) overlayVisible = true;
      return [];
    }
  });
  runner.dismissBlockingOverlays = async (opts) => {
    runner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    if (!overlayVisible) return { ok: true, dismissedCount: 0, dismissed: [] };
    overlayVisible = false;
    return {
      ok: true,
      dismissedCount: 1,
      dismissed: [{ method: 'safe-dialog-close', overlay: { text: '立即下载' } }]
    };
  };
  const originalSelect = runner.selectChatLabelFilter.bind(runner);
  runner.selectChatLabelFilter = async (opts) => {
    assert.equal(overlayVisible, false, 'refresh overlay must be closed before label click');
    return originalSelect(opts);
  };
  const agentService = createFakeAgentService();
  const svc = makeService({ bossCliRunner: runner, agentService, pool: createFakePool() });

  const result = await svc.run({ runId: 761, hrAccountId: 42 });

  assert.equal(result.ok, true);
  assert.ok(agentService.events.some((event) => (
    event.eventType === 'boss_overlay_dismissed'
    && event.payload.phase === 'before_label_phone'
  )));
});

test('ReconcileLoopService stops before opening a thread when overlay removal cannot be verified', async () => {
  const todayMs = (() => { const d = new Date(); d.setHours(10, 0, 0, 0); return d.getTime(); })();
  const runner = createFakeRunner({
    dataSources: [{
      encryptUid: 'GEEK_STUCK_OVERLAY',
      name: '不应打开',
      encryptJobId: 'ENC_JOB_1',
      lastTs: todayMs
    }]
  });
  let dismissCount = 0;
  runner.dismissBlockingOverlays = async (opts) => {
    runner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    dismissCount += 1;
    if (dismissCount >= 4) throw new Error('boss_dismiss_blocking_overlay_unverified');
    return { ok: true, dismissedCount: 0, dismissed: [] };
  };
  const agentService = createFakeAgentService();
  const svc = makeService({
    bossCliRunner: runner,
    agentService,
    pool: createFakePool({ jobsByEncryptJobId: { ENC_JOB_1: 'JOB_KEY_A' } })
  });

  const result = await svc.run({ runId: 762, hrAccountId: 42 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'reconcile_blocking_overlay_close_uncertain');
  assert.equal(runner.calls.filter((call) => call.command === 'openChatThread').length, 0);
  assert.equal(agentService.failures.length, 1);
});

test('ReconcileLoopService stops and persists the fingerprint when an unknown overlay blocks the page', async () => {
  const todayMs = (() => { const d = new Date(); d.setHours(10, 0, 0, 0); return d.getTime(); })();
  const runner = createFakeRunner({
    dataSources: [{
      encryptUid: 'GEEK_UNKNOWN_OVERLAY',
      name: '不应打开',
      encryptJobId: 'ENC_JOB_1',
      lastTs: todayMs
    }]
  });
  const unknownOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: { tagName: 'div', className: 'campaign-sheet' }
  };
  runner.dismissBlockingOverlays = async (opts) => {
    runner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    return {
      ok: false,
      reason: 'boss_blocking_overlay_unknown',
      dismissedCount: 0,
      dismissed: [],
      unknownOverlay
    };
  };
  const agentService = createFakeAgentService();
  const svc = makeService({
    bossCliRunner: runner,
    agentService,
    pool: createFakePool({ jobsByEncryptJobId: { ENC_JOB_1: 'JOB_KEY_A' } })
  });

  const result = await svc.run({ runId: 763, hrAccountId: 42 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'reconcile_blocking_overlay_close_uncertain');
  assert.equal(runner.calls.filter((call) => call.command === 'openChatThread').length, 0);
  assert.equal(agentService.failures.length, 1);
  const event = agentService.events.find((item) => item.eventType === 'reconcile_loop_overlay_close_stopped');
  assert.ok(event, 'unknown overlay must stop the reconcile run with an event');
  assert.equal(event.payload.overlayError, 'boss_blocking_overlay_unknown');
  assert.deepEqual(event.payload.overlayDiagnostic, unknownOverlay);
});

test('run 完整跑通三标签:今日 thread 全部缺失 → upsert + recordContact + recordAction', async () => {
  // 今日 10:00 一条 thread,encryptJobId=ENC_JOB_1 映射到 JOB_KEY_A
  const todayMs = (() => { const d = new Date(); d.setHours(10, 0, 0, 0); return d.getTime(); })();
  const sharedThread = {
    encryptUid: 'GEEK_NEW',
    name: '张三',
    jobName: 'AI 工程师',
    encryptJobId: 'ENC_JOB_1',
    lastTs: todayMs
  };
  const runner = createFakeRunner({
    dataSources: [sharedThread],
    // 接连 3 个标签都会调用 inspectContactExchangeState; phone/wechat 都给出 value
    contactStates: {
      phone: { found: true, collected: true, value: '13800001234' },
      wechat: { found: true, collected: true, value: 'zhangsan_wx' }
    },
    attachmentState: { ok: true, present: true, buttonEnabled: true, fileName: 'r.pdf' },
    previewMeta: { ok: true, encryptResumeId: 'ATT_1', encryptGeekId: 'GEEK_NEW' },
    downloadResult: { ok: true, fileName: 'r.pdf', sha256: 'sha-zhangsan' }
  });
  const agentService = createFakeAgentService();
  const pool = createFakePool({
    jobsByEncryptJobId: { ENC_JOB_1: 'JOB_KEY_A' }
  });

  const svc = makeService({ bossCliRunner: runner, agentService, pool });
  const result = await svc.run({ runId: 777, hrAccountId: 42 });

  assert.equal(result.ok, true);
  assert.equal(result.stats.labelsVisited, 3);
  // 同一候选人在三个标签里只处理一次,threadsScanned 计数,但 upsert / openChatThread
  // 只走第一次。
  assert.equal(result.stats.threadsScanned, 3);
  assert.equal(result.stats.candidatesUpserted, 1);
  // 后两轮 (phone/wechat) 因 seenGeekIds 已记录,直接 skip,不会真正走 reconcile,
  // 因此 phoneRecorded / wechatRecorded 实际 = 0 (第一轮处理的是 resume 标签)。
  assert.equal(agentService.upserts.length, 1);
  assert.equal(agentService.upserts[0].bossEncryptGeekId, 'GEEK_NEW');
  assert.equal(agentService.upserts[0].metadata.label, 'resume');
  assert.equal(result.stats.attachmentRecorded, 1);
  assert.equal(result.stats.resumeDownloaded, 1);
  // openChatThread 只在 resume 标签那一轮开过一次
  const opens = runner.calls.filter(c => c.command === 'openChatThread');
  assert.equal(opens.length, 1);
  assert.equal(opens[0].uid, 'GEEK_NEW');
  // resumeDownload 后必须关 preview, 否则切下个标签 / 下个 thread DOM 状态错乱
  const closes = runner.calls.filter(c => c.command === 'closeResumeDetail');
  assert.equal(closes.length, 1, '下载完简历后必须 closeResumeDetail');
  // 调用顺序:resumeDownload 必须在 getResumePreviewMeta 之前 ——
  // download 打开 preview 后,encryptResumeId 才被 BOSS 填到 window 全局态。
  const orderedCmds = runner.calls.map(c => c.command);
  const downloadIdx = orderedCmds.indexOf('resumeDownload');
  const previewMetaIdx = orderedCmds.indexOf('getResumePreviewMeta');
  assert.ok(downloadIdx >= 0 && previewMetaIdx >= 0);
  assert.ok(downloadIdx < previewMetaIdx, 'resumeDownload 必须先于 getResumePreviewMeta');
  // closeResumeDetail 在 previewMeta 之后,确保关闭前已经拿到 encryptResumeId
  const closeIdx = orderedCmds.indexOf('closeResumeDetail');
  assert.ok(previewMetaIdx < closeIdx, 'closeResumeDetail 必须在 getResumePreviewMeta 之后');
  // completeRun 一定要调
  assert.equal(agentService.completes.length, 1);
});

test('run 过滤掉昨天的 thread (lastTs < todayStart)', async () => {
  const yesterdayMs = (() => { const d = new Date(); d.setDate(d.getDate() - 1); d.setHours(15, 0, 0, 0); return d.getTime(); })();
  const runner = createFakeRunner({
    dataSources: [{
      encryptUid: 'GEEK_OLD',
      name: '李四',
      encryptJobId: 'ENC_JOB_1',
      lastTs: yesterdayMs
    }]
  });
  const agentService = createFakeAgentService();
  const pool = createFakePool({ jobsByEncryptJobId: { ENC_JOB_1: 'JOB_KEY_A' } });
  const svc = makeService({ bossCliRunner: runner, agentService, pool });
  const result = await svc.run({ runId: 800, hrAccountId: 42 });
  assert.equal(result.ok, true);
  assert.equal(result.stats.threadsScanned, 0);
  assert.equal(agentService.upserts.length, 0);
  // 不开 thread 不下载
  assert.equal(runner.calls.filter(c => c.command === 'openChatThread').length, 0);
});

test('run 没找到 jobKey 时跳过该候选并 recordEvent(warning)', async () => {
  const todayMs = (() => { const d = new Date(); d.setHours(11, 0, 0, 0); return d.getTime(); })();
  const runner = createFakeRunner({
    dataSources: [{
      encryptUid: 'GEEK_X',
      name: '王五',
      encryptJobId: 'ENC_UNKNOWN',
      jobName: '未知岗位',
      lastTs: todayMs
    }]
  });
  const agentService = createFakeAgentService();
  const pool = createFakePool({ jobsByEncryptJobId: {} });  // 没匹配
  const svc = makeService({ bossCliRunner: runner, agentService, pool });
  const result = await svc.run({ runId: 900, hrAccountId: 42 });

  assert.equal(result.ok, true);
  assert.equal(agentService.upserts.length, 0);
  const warns = agentService.events.filter(e => e.eventType === 'reconcile_loop_warning');
  assert.ok(warns.some(e => /cannot resolve internal jobKey/.test(e.message || '')));
});

test('selectChatLabelFilter 抛错时跳到下个标签,不中止整轮', async () => {
  const todayMs = (() => { const d = new Date(); d.setHours(12, 0, 0, 0); return d.getTime(); })();
  let labelCallCount = 0;
  const runner = {
    calls: [],
    async bindTarget() { return { ok: true }; },
    async bringToFront() { return { ok: true }; },
    async navigateTo() { return { ok: true }; },
    async selectChatLabelFilter(opts) {
      labelCallCount += 1;
      if (opts.labelText === '已交换电话') throw new Error('boss_chat_label_not_found');
      return { ok: true, label: opts.labelText };
    },
    async inspectFullChatDataSources() { return { ok: true, total: 0, threads: [] }; }
  };
  const agentService = createFakeAgentService();
  const pool = createFakePool();
  const svc = makeService({ bossCliRunner: runner, agentService, pool });
  const result = await svc.run({ runId: 1001, hrAccountId: 42 });
  assert.equal(result.ok, true);
  // 已获取简历 ok + 已交换电话 fail + 已交换微信 ok = labelsVisited 2
  assert.equal(result.stats.labelsVisited, 2);
  assert.equal(labelCallCount, 3);
  const warns = agentService.events.filter(e => e.eventType === 'reconcile_loop_warning');
  assert.ok(warns.some(e => /select label/.test(e.message || '')));
});

test('已有 phone 的候选,phone 标签下不重写', async () => {
  const todayMs = (() => { const d = new Date(); d.setHours(13, 0, 0, 0); return d.getTime(); })();
  // 注意: resume 标签会先扫到候选并 mark seen, phone 标签就跳过该 candidate
  // 所以这里只测试 phone 标签先于 resume 的场景(假设只挂在 phone 标签下)
  const runner = {
    calls: [],
    async bindTarget() { return { ok: true }; },
    async bringToFront() { return { ok: true }; },
    async navigateTo() { return { ok: true }; },
    async selectChatLabelFilter(opts) { return { ok: true, label: opts.labelText }; },
    async inspectFullChatDataSources(opts) {
      // 只 phone 标签下出现该候选
      const lastLabel = (this.calls || []).filter(c => c.command === 'selectChatLabelFilter').slice(-1)[0];
      if (lastLabel?.labelText === '已交换电话') {
        return { ok: true, total: 1, threads: [{ encryptUid: 'GEEK_EXISTING', name: '老王', encryptJobId: 'ENC_JOB_1', lastTs: todayMs }] };
      }
      return { ok: true, total: 0, threads: [] };
    },
    async openChatThread() { return { ok: true }; },
    async inspectContactExchangeState() {
      return { phone: { collected: true, value: '13800009999' } };
    }
  };
  runner.selectChatLabelFilter = (opts) => {
    runner.calls.push({ command: 'selectChatLabelFilter', labelText: opts.labelText });
    return Promise.resolve({ ok: true, label: opts.labelText });
  };
  const agentService = createFakeAgentService();
  const pool = createFakePool({
    jobsByEncryptJobId: { ENC_JOB_1: 'JOB_KEY_A' },
    peopleByGeekId: { GEEK_EXISTING: { id: 5, phone: '13800001111', wechat: null } }  // phone 已有值
  });
  const svc = makeService({ bossCliRunner: runner, agentService, pool });
  const result = await svc.run({ runId: 1100, hrAccountId: 42 });
  assert.equal(result.ok, true);
  // recordPersonContact 不应被调用
  assert.equal(agentService.contacts.length, 0);
  assert.equal(result.stats.phoneRecorded, 0);
});
