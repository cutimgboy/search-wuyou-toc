const test = require('node:test');
const assert = require('node:assert/strict');

const {
  SourceLoopService,
  parseCardText,
  normalizeFullResumeText,
  buildJitteredPollDelay
} = require('../src/services/source-loop-service');
const { buildInspectRecommendListExpression } = require('../src/services/boss-browser-commands');

const immediateSleep = async () => {};

function createSourceLoopService(options) {
  return new SourceLoopService({ sleep: immediateSleep, ...options });
}

test('buildJitteredPollDelay randomizes polling without changing zero-delay callers', () => {
  assert.equal(buildJitteredPollDelay({ baseMs: 0, random: () => 0.5 }), 0);
  const low = buildJitteredPollDelay({ baseMs: 200, random: () => 0.01 });
  const high = buildJitteredPollDelay({ baseMs: 200, random: () => 0.99 });
  assert.ok(low >= 140 && low <= 420);
  assert.ok(high >= 140 && high <= 420);
  assert.notEqual(low, high);
});

function createMockBossCliRunner({
  listResult = { ok: true, total: 0, candidates: [] },
  greetResults = [],
  bindResult = { ok: true, session: { targetId: 'tab-1' } }
} = {}) {
  let greetIndex = 0;
  let listIndex = 0;
  const calls = [];
  // popup 状态由 clickAtCoords / closeRecommendPopup 驱动；inspectRecommendDetail
  // 用 lastOpenedCandidate 拼出匹配身份，让 source-loop 的"detail 身份必须匹配 target"
  // 校验在测试里能正常通过。
  let popupOpen = false;
  let lastList = [];
  let lastOpenedCandidate = null;
  const runner = {
    calls,
    async bindTarget(opts) {
      calls.push({ command: 'bindTarget', ...opts });
      return bindResult;
    },
    async bringToFront(opts) {
      calls.push({ command: 'bringToFront', ...opts });
      return { ok: true };
    },
    async dismissBlockingOverlays(opts) {
      calls.push({ command: 'dismissBlockingOverlays', ...opts });
      return { ok: true, dismissedCount: 0, dismissed: [] };
    },
    async inspectTarget(opts) {
      calls.push({ command: 'inspectTarget', ...opts });
      return { ok: true, currentUrl: 'https://www.zhipin.com/web/chat/recommend' };
    },
    async navigateTo(opts) {
      calls.push({ command: 'navigateTo', ...opts });
      // 整页导航会销毁旧详情弹层；mock 必须复刻这个状态转换，才能验证同轮恢复。
      popupOpen = false;
      lastOpenedCandidate = null;
      return { ok: true };
    },
    async selectRecommendJob(opts) {
      calls.push({ command: 'selectRecommendJob', ...opts });
      return { ok: true, alreadySelected: true };
    },
    async inspectRecommendState(opts) {
      calls.push({ command: 'inspectRecommendState', ...opts });
      return { ok: true, detailOpen: popupOpen };
    },
    async inspectRecommendDetail(opts) {
      calls.push({ command: 'inspectRecommendDetail', ...opts });
      if (!popupOpen || !lastOpenedCandidate) {
        return { ok: false, reason: 'boss_recommend_detail_not_open' };
      }
      // 这里给一个"理想 BOSS 行为"的 mock：iframe src 带得出 geekId、c-resume body 也有姓名节点。
      // 真实 BOSS 因 canvas 渲染拿不到这些，但单测里这样模拟可以覆盖"识别得到时身份匹配"的路径。
      const geekId = lastOpenedCandidate.geekId || '';
      const name = lastOpenedCandidate.name || '';
      return {
        ok: true,
        bossEncryptGeekId: geekId,
        identityHints: geekId ? [geekId] : [],
        name,
        currentActionText: '打招呼',
        hasExperienceSection: true,
        hasEducationSection: true,
        detailText: ''
      };
    },
    async switchRecommendToLatest(opts) {
      calls.push({ command: 'switchRecommendToLatest', ...opts });
      return { ok: true, alreadyActive: true };
    },
    async inspectRecommendList(opts) {
      calls.push({ command: 'inspectRecommendList', ...opts });
      let result;
      if (typeof listResult === 'function') {
        result = listResult({ callIndex: listIndex++, opts });
      } else if (Array.isArray(listResult)) {
        result = listResult[Math.min(listIndex, listResult.length - 1)];
        listIndex += 1;
      } else {
        listIndex += 1;
        result = listResult;
      }
      if (result?.ok && Array.isArray(result.candidates)) {
        lastList = result.candidates;
      }
      return result;
    },
    async scrollCardIntoView(opts) {
      calls.push({ command: 'scrollCardIntoView', ...opts });
      const idx = Number(opts?.cardIndex) || 0;
      lastOpenedCandidate = lastList[idx] || null;
      return { ok: true, cardX: 300, cardY: 300 };
    },
    async clickAtCoords(opts) {
      calls.push({ command: 'clickAtCoords', ...opts });
      popupOpen = true;
      return { ok: true };
    },
    async clickRecommendGreet(opts) {
      calls.push({ command: 'clickRecommendGreet', ...opts });
      const result = greetResults[greetIndex++] || { ok: true, greeted: true, alreadyChatting: false };
      if (result instanceof Error) throw result;
      if (typeof result === 'function') return result({ opts, callIndex: greetIndex - 1 });
      return result;
    },
    async closeRecommendPopup(opts) {
      calls.push({ command: 'closeRecommendPopup', ...opts });
      popupOpen = false;
      lastOpenedCandidate = null;
      return { ok: true, closed: true };
    },
    async setupResumeCanvasCapture(opts) {
      calls.push({ command: 'setupResumeCanvasCapture', ...opts });
      return { ok: true, injected: 1, total: 1 };
    },
    async resetResumeCanvasCapture(opts) {
      calls.push({ command: 'resetResumeCanvasCapture', ...opts });
      return { ok: true, reset: 1 };
    },
    async scrollAndReadResumeDetail(opts) {
      calls.push({ command: 'scrollAndReadResumeDetail', ...opts });
      return { ok: true, mode: 'canvas', fullText: '张三 28岁 4年 本科 工作经历 2020-2024 某公司 面点师 教育经历 2016-2020 某大学 食品科学 本科', segments: 3, textLength: 120 };
    },
    async markCandidateUnfit(opts) {
      calls.push({ command: 'markCandidateUnfit', ...opts });
      // 测试默认成功；个别 case 可在创建后用 runner.markCandidateUnfit = ... 覆盖
      return { ok: true, clicked: true, context: opts.context, verified: true };
    },
    async applyRecommendFilters(opts) {
      calls.push({ command: 'applyRecommendFilters', ...opts });
      return { ok: true, applied: false };
    }
  };

  return runner;
}

function createMockAgentService(jobContextOverride = null) {
  const events = [];
  const candidates = [];
  const actions = [];
  const completions = [];
  const failures = [];
  const stops = [];
  const pausedSourceSchedules = [];
  const guardUnsuitableCalls = [];
  const skipped = [];

  return {
    events,
    candidates,
    actions,
    completions,
    failures,
    stops,
    pausedSourceSchedules,
    guardUnsuitableCalls,
    skipped,
    async getJobAutomationContext(jobKey) {
      if (jobContextOverride) return jobContextOverride;
      return {
        jobName: '测试岗位',
        bossEncryptJobId: 'enc-job-1',
        city: '重庆',
        salary: '8-9K',
        jdText: '面点师岗位描述',
        customRequirement: null
      };
    },
    async markGuardUnsuitable(payload) {
      guardUnsuitableCalls.push(payload);
      return { ok: true, jobCandidateId: 1, updated: 1 };
    },
    async markCandidateSkipped(payload) {
      skipped.push(payload);
      return { ok: true, updated: 1 };
    },
    async recordRunEvent(payload) {
      events.push(payload);
      return { ok: true };
    },
    async upsertCandidate(payload) {
      candidates.push(payload);
      return { ok: true, personId: 1, candidateId: candidates.length };
    },
    async findLatestCandidateByGeekId() {
      return null;
    },
    async recordAction(payload) {
      actions.push(payload);
      return { ok: true, actionId: actions.length };
    },
    async completeRun(payload) {
      completions.push(payload);
      return { ok: true, status: 'completed' };
    },
    async failRun(payload) {
      failures.push(payload);
      return { ok: true, status: 'failed' };
    },
    async stopRun(payload) {
      stops.push(payload);
      return { ok: true, status: 'stopped' };
    },
    async _resolveHrAccountIdFromRun() {
      return 6;
    },
    async pauseSourceSchedulesForDay(payload) {
      pausedSourceSchedules.push(payload);
      return { ok: true, updatedCount: 1 };
    }
  };
}

function createMockLlmEvaluator(decisions = []) {
  let index = 0;
  const calls = [];

  return {
    calls,
    async evaluateCandidate(payload) {
      calls.push(payload);
      return decisions[index++] || { action: 'greet', tier: 'A', reason: 'good match', facts: {} };
    }
  };
}

function makeCandidateList(items) {
  return {
    ok: true,
    total: items.length,
    candidates: items.map((item, i) => ({
      index: i,
      geekId: item.geekId || `geek-${i + 1}`,
      name: item.name || `候选人${i + 1}`,
      salary: item.salary || '8-9K',
      gender: item.gender || '男',
      activeText: item.activeText || '刚刚活跃',
      age: item.age || '28岁',
      experience: item.experience || '3年',
      education: item.education || '本科',
      workStatus: item.workStatus || '在职-月内到岗',
      city: item.city || '重庆',
      expectedPosition: item.expectedPosition || '面点师',
      school: 'school' in item ? item.school : '某大学',
      advantages: item.advantages || '',
      tags: item.tags || [],
      workHistory: item.workHistory || [],
      eduHistory: item.eduHistory || [],
      text: item.text || `8-9K ${item.name || `候选人${i + 1}`} 3年经验 重庆 面点师 工作经历 教育经历`,
      alreadyChatting: item.alreadyChatting || false,
      hasGreetBtn: item.hasGreetBtn !== false,
      greetBtnText: item.alreadyChatting ? '继续沟通' : '打招呼',
      greetX: item.greetX || 500 + i * 10,
      greetY: item.greetY || 100 + i * 50,
      cardX: item.cardX || 300 + i * 10,
      cardY: item.cardY || 100 + i * 50
    }))
  };
}

test('SourceLoopService honors targetCount=0 as a no-greet real-browser smoke path', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-1', name: '张三' }])
  });
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    targetCount: 3,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 99, jobKey: '测试岗位_abc', targetCount: 0 });

  assert.equal(result.ok, true);
  assert.equal(result.stats.targetCount, 0);
  assert.equal(result.stats.achievedCount, 0);
  assert.equal(result.stats.greeted, 0);
  assert.equal(agentService.actions.length, 0);
  assert.equal(agentService.candidates.length, 0);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'bindTarget'), true);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'navigateTo'), true);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'inspectRecommendList'), false);
});

test('SourceLoopService stops before candidate clicks when recommend filter cleanup is unverified', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-filter-overlay', name: '被筛选层遮挡候选人' }])
  });
  bossCliRunner.applyRecommendFilters = async (opts) => {
    bossCliRunner.calls.push({ command: 'applyRecommendFilters', ...opts });
    throw new Error('recommend_filter_cleanup_unverified:recommend_filter_panel_not_expanded');
  };
  const agentService = createMockAgentService({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    recommendFilters: { degree: ['本科'] }
  });
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 990, jobKey: '测试岗位_filter_cleanup', targetCount: 1 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'recommend_filter_cleanup_unverified');
  assert.equal(agentService.failures.length, 1);
  assert.equal(agentService.failures[0].message, 'recommend_filter_cleanup_unverified');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'inspectRecommendList'), false);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'clickAtCoords'), false);
});

test('SourceLoopService keeps the current recommend page after completion without a final force reload', async () => {
  const bossCliRunner = createMockBossCliRunner();
  let dismissCount = 0;
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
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
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 991, jobKey: '测试岗位_post_nav_overlay', targetCount: 0 });

  const commands = bossCliRunner.calls.map((call) => call.command);
  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  const navigateIndex = commands.indexOf('navigateTo');
  const dismissIndexes = commands
    .map((command, index) => command === 'dismissBlockingOverlays' ? index : -1)
    .filter((index) => index >= 0);
  assert.equal(navCalls.length, 1, 'completion must not navigate back to the recommend start page');
  assert.notEqual(navCalls[0].force, true);
  assert.equal(dismissIndexes.length, 2);
  assert.ok(dismissIndexes[0] < navigateIndex, 'startup cleanup runs before navigation');
  assert.ok(dismissIndexes[1] > navigateIndex, 'navigation-triggered popup is cleaned after navigation');
  assert.ok(agentService.events.some((event) => (
    event.eventType === 'boss_overlay_dismissed'
    && event.payload.phase === 'after_recommend_navigation'
  )));
});

test('SourceLoopService dismisses an overlay that appears mid-run before clicking a candidate', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-overlay-mid-run', name: '被遮挡候选人' }])
  });
  let overlayVisible = false;
  const originalInspectList = bossCliRunner.inspectRecommendList.bind(bossCliRunner);
  bossCliRunner.inspectRecommendList = async (opts) => {
    const result = await originalInspectList(opts);
    overlayVisible = true;
    return result;
  };
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    if (!overlayVisible) return { ok: true, dismissedCount: 0, dismissed: [] };
    overlayVisible = false;
    return {
      ok: true,
      dismissedCount: 1,
      dismissed: [{ method: 'safe-dialog-close', overlay: { text: '立即下载' } }]
    };
  };
  const originalClick = bossCliRunner.clickAtCoords.bind(bossCliRunner);
  bossCliRunner.clickAtCoords = async (opts) => {
    assert.equal(overlayVisible, false, 'blocking overlay must be gone before the real candidate click');
    return originalClick(opts);
  };
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'greet', tier: 'A', reason: 'good', facts: {} }
    ]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 992, jobKey: '测试岗位_mid_run_overlay' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(agentService.events.filter((event) => event.eventType === 'source_loop_error').length, 0);
  assert.ok(agentService.events.some((event) => (
    event.eventType === 'boss_overlay_dismissed'
    && event.payload.phase === 'before_candidate_detail'
  )));
});

test('SourceLoopService closes a refresh overlay discovered after card clicks fail and retries the same candidate once', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-overlay-click-race', name: '刷新竞态候选人' }])
  });
  let overlayVisible = false;
  let clickCount = 0;
  const originalClick = bossCliRunner.clickAtCoords.bind(bossCliRunner);
  bossCliRunner.clickAtCoords = async (opts) => {
    clickCount += 1;
    if (clickCount <= 2) {
      bossCliRunner.calls.push({ command: 'clickAtCoords', ...opts });
      overlayVisible = true;
      return { ok: true };
    }
    assert.equal(overlayVisible, false, 'failed-click recovery must remove the refresh overlay before retrying');
    return originalClick(opts);
  };
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    if (!overlayVisible) return { ok: true, dismissedCount: 0, dismissed: [] };
    overlayVisible = false;
    return {
      ok: true,
      dismissedCount: 1,
      dismissed: [{ method: 'safe-dialog-close', overlay: { text: '立即下载' } }]
    };
  };
  const agentService = createMockAgentService();
  let fakeNow = 0;
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'greet', tier: 'A', reason: 'good', facts: {} }
    ]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async (ms) => { fakeNow += Number(ms) || 0; },
    now: () => fakeNow
  });

  const result = await service.run({ runId: 994, jobKey: '测试岗位_overlay_click_race' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(clickCount, 3, 'two blocked attempts are followed by one successful retry of the same card');
  assert.equal(agentService.events.filter((event) => event.eventType === 'source_loop_error').length, 0);
  assert.ok(agentService.events.some((event) => (
    event.eventType === 'boss_overlay_dismissed'
    && event.payload.phase === 'after_candidate_click_blocked'
  )));
});

test('SourceLoopService records an unknown overlay DOM fingerprint and soft-stops before browser actions', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-overlay-unknown', name: '不应点击候选人' }])
  });
  const unknownOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: {
      tagName: 'div',
      id: 'boss-dynamic-dialog-new',
      className: 'dialog-wrap active',
      rect: { x: 0, y: 0, width: 1512, height: 784 },
      textLength: 18,
      textMarkers: ['免费', '申请']
    },
    tree: { tagName: 'div', className: 'dialog-wrap active', children: [] },
    closeCandidates: [{ tagName: 'i', className: 'new-close-icon' }],
    images: [{ src: 'https://img.bosszhipin.com/static/new-promo.png' }]
  };
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    return {
      ok: false,
      reason: 'boss_blocking_overlay_unknown',
      dismissedCount: 0,
      dismissed: [],
      unknownOverlay
    };
  };
  const agentService = createMockAgentService();
  const service = new SourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({
    runId: 995,
    jobKey: '测试岗位_unknown_overlay',
    bossAccountId: 6
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_popup_close_uncertain');
  assert.equal(result.stats.suspiciousReason, 'boss_blocking_overlay_unknown');
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'clickAtCoords').length, 0);
  assert.equal(agentService.stops.length, 1);
  const event = agentService.events.find((item) => item.eventType === 'boss_overlay_unrecognized');
  assert.ok(event, 'unknown overlay should be persisted as a run event');
  assert.equal(event.payload.phase, 'after_bind');
  assert.deepEqual(event.payload.unknownOverlay, unknownOverlay);
});

test('SourceLoopService records the DOM fingerprint when a recognized overlay cannot be closed', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-overlay-unclosed', name: '不应点击候选人' }])
  });
  const overlayDiagnostic = {
    reason: 'recognized_dialog_target',
    root: { id: 'boss-dynamic-dialog-stuck', className: 'dialog-wrap active' },
    tree: { tagName: 'div', children: [] },
    closeCandidates: [{ tagName: 'i', className: 'recall-close' }],
    images: []
  };
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    return {
      ok: false,
      reason: 'boss_dismiss_blocking_overlay_unverified',
      dismissedCount: 1,
      dismissed: [{ method: 'safe-dialog-close' }],
      overlayDiagnostic
    };
  };
  const agentService = createMockAgentService();
  const service = new SourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({
    runId: 996,
    jobKey: '测试岗位_unclosed_overlay',
    bossAccountId: 6
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_popup_close_uncertain');
  assert.equal(result.stats.suspiciousReason, 'boss_blocking_overlay_close_unverified');
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'clickAtCoords').length, 0);
  const event = agentService.events.find((item) => (
    item.eventType === 'source_loop_error'
    && item.payload.reason === 'boss_blocking_overlay_close_unverified'
  ));
  assert.ok(event, 'close failure should persist a source-loop event');
  assert.deepEqual(event.payload.overlayDiagnostic, overlayDiagnostic);
});

test('SourceLoopService soft-stops before candidate clicks when a blocking overlay cannot be verified closed', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-overlay-stuck', name: '不应点击候选人' }])
  });
  let dismissCount = 0;
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    dismissCount += 1;
    if (dismissCount >= 3) throw new Error('boss_dismiss_blocking_overlay_unverified');
    return { ok: true, dismissedCount: 0, dismissed: [] };
  };
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'greet', tier: 'A', reason: 'good', facts: {} }
    ]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({
    runId: 993,
    jobKey: '测试岗位_stuck_overlay',
    bossAccountId: 6
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_popup_close_uncertain');
  assert.equal(result.stats.suspiciousReason, 'boss_blocking_overlay_close_unverified');
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'clickAtCoords').length, 0);
  assert.equal(agentService.stops.length, 1);
  assert.equal(agentService.stops[0].message, 'source_popup_close_uncertain');
});

test('SourceLoopService completes successfully with 3 greets', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' },
      { geekId: 'geek-3', name: '王五' }
    ])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 3,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 100, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.achievedCount, 3);
  assert.equal(result.stats.greeted, 3);
  assert.equal(agentService.actions.length, 3);
  assert.equal(agentService.candidates.length, 3);

  const evalEvents = agentService.events.filter((e) => e.eventType === 'candidate_evaluated');
  assert.equal(evalEvents.length, 3);
});

test('SourceLoopService v3.3:候选人边界 probe 红点 >0 → break + reason=inbox_preempted', async () => {
  // v3.3 复活红点抢占:每次准备遍历下一个候选人之前 probe `.menu-chat-badge`,
  // >0 立刻 break,让 dispatcher 起 drain。drain 30 chunk + Phase 4 已经能稳定
  // 清掉,preempt 不再 oscillate。设计:打过第 1 个之后才开始 probe(totalEvaluated>0)。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' },
      { geekId: 'geek-3', name: '王五' }
    ])
  });
  // 第 2 次 probe 返回 >0(打过第 1 个之后),触发抢占
  let peekCalled = 0;
  bossCliRunner.peekChatUnreadCount = async () => {
    peekCalled += 1;
    return { ok: true, count: 42, probe: 'menu-chat-badge', raw: '42' };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 3, candidateDelayMin: 0, candidateDelayMax: 0
  });
  const result = await service.run({ runId: 200, jobKey: '测试岗位_abc', inboxPreemptEnabled: true });

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'inbox_preempted', '红点 > 0 应触发抢占退出');
  assert.equal(result.stats.greeted, 1, '抢占前已打过 1 个,greeted=1');
  assert.equal(result.stats.unreadCount, 42, '抢占时 badge 计数透传给 dispatcher');
  // 抢占收尾直接让位给 drain,不刷新推荐页;flag 透传让 dispatcher 的 peek 走 quick 模式。
  assert.equal(result.stats.finalPageRefreshed, false, '抢占收尾不刷新推荐页');
  assert.equal(
    bossCliRunner.calls.some((c) => c.command === 'navigateTo' && c.force === true),
    false,
    '抢占退出全程不应出现 force reload'
  );
  // probe 至少被调 1 次(第 1 个候选完成后)
  assert.ok(peekCalled >= 1, 'source loop 必须 probe peekChatUnreadCount');
  // 必须 emit source_loop_inbox_preempted 事件供运营定位
  const preemptEvents = agentService.events.filter((e) => e.eventType === 'source_loop_inbox_preempted');
  assert.equal(preemptEvents.length, 1);
  assert.equal(preemptEvents[0].payload.unreadCount, 42);
  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  assert.equal(navCalls.length, 1, 'handoff to inbox drain must not force-reload recommend first');
  assert.notEqual(navCalls[0].force, true);
});

test('SourceLoopService v3.3:probe 返回 0 → 不抢占,正常跑完 allocation', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' }
    ])
  });
  bossCliRunner.peekChatUnreadCount = async () => ({ ok: true, count: 0, probe: 'menu-chat-badge', raw: '' });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 2, candidateDelayMin: 0, candidateDelayMax: 0
  });
  const result = await service.run({ runId: 201, jobKey: '测试岗位_abc', inboxPreemptEnabled: true });

  assert.equal(result.ok, true);
  assert.notEqual(result.reason, 'inbox_preempted');
  assert.equal(result.stats.greeted, 2);
});

test('SourceLoopService:配置 greet interval 后按成功打招呼数随机检查红点', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' },
      { geekId: 'geek-3', name: '王五' }
    ])
  });
  let peekCalled = 0;
  bossCliRunner.peekChatUnreadCount = async () => {
    peekCalled += 1;
    return { ok: true, count: 7, probe: 'menu-chat-badge', raw: '7' };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 3, candidateDelayMin: 0, candidateDelayMax: 0
  });
  const result = await service.run({
    runId: 204,
    jobKey: '测试岗位_abc',
    inboxPreemptEnabled: true,
    inboxPreemptGreetIntervalMin: 2,
    inboxPreemptGreetIntervalMax: 2
  });

  assert.equal(result.ok, true);
  assert.equal(result.reason, 'inbox_preempted');
  assert.equal(result.stats.greeted, 2, '应在成功打 2 个后才检查并让位');
  assert.equal(result.stats.unreadCount, 7);
  assert.equal(peekCalled, 1);
});

test('SourceLoopService v3.3:第 1 个候选人之前不 probe(totalEvaluated=0 时跳过)', async () => {
  // 起步保护:第 1 个候选还没处理时不 probe,避免一上来就被抢占完全跑不动
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-1', name: '张三' }])
  });
  const peekTimestamps = [];
  bossCliRunner.peekChatUnreadCount = async () => {
    peekTimestamps.push(Date.now());
    return { ok: true, count: 999, probe: 'menu-chat-badge', raw: '999' };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });
  const result = await service.run({ runId: 202, jobKey: '测试岗位_abc', inboxPreemptEnabled: true });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1, '第 1 个必须能打成功,不被起步 probe 拦截');
});

test('SourceLoopService:inboxPreemptEnabled=false(默认) → 即使红点 >0 也不抢占', async () => {
  // 老 scheduler-service 路径不能识别 reason=inbox_preempted,不传 inboxPreemptEnabled 时
  // 走默认 false:候选边界完全不 probe,避免老调度被 preempt 后无人接手 drain、整 tick 0
  // greeted 空跑陷阱(wudan 账号 2026-05-13 实证)。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' }
    ])
  });
  let peekCalled = 0;
  bossCliRunner.peekChatUnreadCount = async () => {
    peekCalled += 1;
    return { ok: true, count: 999, probe: 'menu-chat-badge', raw: '999' };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 2, candidateDelayMin: 0, candidateDelayMax: 0
  });
  // 不传 inboxPreemptEnabled:走默认 false
  const result = await service.run({ runId: 203, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.notEqual(result.reason, 'inbox_preempted', '默认关闭时即使 unread=999 也不应该抢占');
  assert.equal(result.stats.greeted, 2, '应该跑完整个 allocation');
  assert.equal(peekCalled, 0, '默认关闭时不应 probe peekChatUnreadCount');
});

test('SourceLoopService skips candidates when LLM says skip', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' },
      { geekId: 'geek-3', name: '王五' }
    ])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', tier: 'C', reason: '无经验', facts: {} },
    { action: 'skip', tier: 'C', reason: '城市不符', facts: {} },
    { action: 'greet', tier: 'A', reason: '匹配', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 101, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.achievedCount, 1);
  assert.equal(result.stats.skipped, 2);
  assert.equal(agentService.actions.length, 1);
  assert.equal(agentService.candidates.length, 3);
  assert.equal(agentService.skipped[0].reason, '无经验');
  const skipEvent = agentService.events.find((event) => event.eventType === 'candidate_skipped');
  assert.equal(skipEvent.payload.reason, '无经验');
});

test('SourceLoopService records a visible fallback reason when LLM skip reason is empty', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-empty-reason', name: '无理由候选人' }])
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', tier: 'C', reason: '', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 102, jobKey: '测试岗位_empty_reason' });

  assert.equal(agentService.skipped[0].reason, 'AI 判断不适合，但未返回具体原因');
  const skipEvent = agentService.events.find((event) => event.eventType === 'candidate_skipped');
  assert.equal(skipEvent.message, 'skipped: AI 判断不适合，但未返回具体原因');
  assert.equal(skipEvent.payload.reason, 'AI 判断不适合，但未返回具体原因');
});

test('SourceLoopService stops current run and pauses same-day source schedules when chat quota is exhausted', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' }
    ]),
    greetResults: [
      {
        ok: true,
        greeted: false,
        alreadyChatting: false,
        quotaExhausted: true,
        reason: 'boss_chat_quota_exhausted',
        resultText: '今日沟通权益数已达上限，需付费购买'
      }
    ]
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 101, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
  assert.equal(agentService.stops.length, 1);
  assert.equal(agentService.completions.length, 0);
  assert.equal(agentService.actions.length, 0);
  assert.equal(agentService.candidates[0].status, 'discovered');
  assert.equal(agentService.pausedSourceSchedules.length, 1);
  assert.equal(agentService.pausedSourceSchedules[0].hrAccountId, 6);
  assert.equal(agentService.pausedSourceSchedules[0].reason, 'boss_chat_quota_exhausted');

  const blockedEvent = agentService.events.find((event) => event.eventType === 'source_loop_blocked');
  assert.ok(blockedEvent);
  assert.match(blockedEvent.message, /权益/);
  // 配额墙在打招呼弹窗内被检出,寻源随即停排到次日:必须就地关弹层,否则挂屏一整天;
  // 但不得导航/整页刷新(后面没人用这份列表)。
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'closeRecommendPopup'), true, 'quota stop must close the greet popup in place');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'navigateTo' && c.force === true), false, 'quota stop must not force-reload the page');
  assert.equal(result.stats.finalPageRefreshed, false);
});

test('SourceLoopService stops with boss_view_quota_exhausted reason when the detail-open paywall blocks the popup', async () => {
  // 回归锁:打开候选人详情时撞上 BOSS"今日查看人数已达上限"主动查看权益墙,详情面板
  // 打不开。此前这条 detail 链路无权益探测,会被当成 popup_not_opened transient 空转;
  // 修复后要识别为权益耗尽并停排,且 reason 必须以 boss_view_quota_exhausted 透传到底
  // (run 返回值 / pauseSourceSchedulesForDay),不能被误标回 boss_chat_quota_exhausted。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-view-1', name: '李四' }])
  });
  // 点击卡片后详情始终不打开(被付费墙拦截):覆盖默认 clickAtCoords 的 popupOpen=true。
  bossCliRunner.clickAtCoords = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickAtCoords', ...opts });
    return { ok: true };
  };
  // detail 链路新增的权益探测:探到查看权益墙(主判据 .business-block-wrap)。
  bossCliRunner.inspectRecommendQuotaState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectRecommendQuotaState', ...opts });
    return {
      ok: true,
      blocked: true,
      reason: 'boss_view_quota_exhausted',
      source: 'business_block_class',
      dialogText: '今日查看人数已达上限，需付费购买'
    };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  let fakeNow = 0;
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async (ms) => { fakeNow += Number(ms) || 0; },
    now: () => fakeNow
  });

  const startedAt = Date.now();
  const result = await service.run({ runId: 103, jobKey: '测试岗位_view_quota' });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(result.ok, false);
  // 核心:view reason 一路透传,不被兜底成 chat。
  assert.equal(result.reason, 'boss_view_quota_exhausted');
  assert.equal(agentService.pausedSourceSchedules.length, 1);
  assert.equal(agentService.pausedSourceSchedules[0].reason, 'boss_view_quota_exhausted');
  // 探测确实在 detail 链路被调用过,且没有走到打招呼(详情未开就停排)。
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'inspectRecommendQuotaState'));
  assert.ok(!bossCliRunner.calls.some((c) => c.command === 'clickRecommendGreet'));

  const blockedEvent = agentService.events.find((event) => event.eventType === 'source_loop_blocked');
  assert.ok(blockedEvent);
  // 文案优先用弹层真实 dialogText,体现"查看"语义而非误导性的"沟通"。
  assert.match(blockedEvent.message, /查看/);
  assert.ok(elapsedMs < 500, `quota popup unit test should use injected clock instead of waiting real 8s, took ${elapsedMs}ms`);
});

test('SourceLoopService stops the whole run when greet returns a BOSS risk verification block', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-risk-1', name: '风控候选人' },
      { geekId: 'geek-risk-2', name: '不应继续处理' }
    ]),
    greetResults: [
      {
        ok: false,
        greeted: false,
        alreadyChatting: false,
        quotaExhausted: false,
        riskBlocked: true,
        reason: 'boss_risk_verify_blocked',
        resultText: '请完成安全验证'
      }
    ]
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 104, jobKey: '测试岗位_risk_blocked' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_risk_verify_blocked');
  assert.equal(agentService.stops.length, 1);
  assert.equal(agentService.stops[0].message, 'boss_risk_verify_blocked');
  assert.equal(agentService.completions.length, 0);
  assert.equal(agentService.failures.length, 0);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'clickRecommendGreet').length, 1);
  assert.equal(llmEvaluator.calls.length, 1, 'risk block must not continue to later candidates');
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'closeRecommendPopup'));

  const blockedEvent = agentService.events.find((event) => event.eventType === 'source_loop_auth_blocked');
  assert.ok(blockedEvent);
  assert.equal(blockedEvent.payload.reason, 'boss_risk_verify_blocked');
});

test('SourceLoopService fail-safes on unresolved greet_result_pending and opens account hard gate', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-pending-1', name: '待确认候选人' },
      { geekId: 'geek-pending-2', name: '不应继续处理' }
    ]),
    greetResults: [
      { ok: false, greeted: false, alreadyChatting: false, reason: 'boss_recommend_greet_result_pending', resultText: '' }
    ]
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  const gates = [];
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { openHardGate: async (payload) => { gates.push(payload); return payload; } },
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 105, jobKey: '测试岗位_pending', bossAccountId: 1 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_automation_uncertain');
  assert.equal(result.stats.suspiciousReason, 'boss_recommend_greet_result_pending');
  assert.equal(agentService.stops.length, 1);
  assert.equal(agentService.stops[0].message, 'source_automation_uncertain');
  assert.equal(agentService.completions.length, 0);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'clickRecommendGreet').length, 1);
  assert.equal(llmEvaluator.calls.length, 1, 'uncertain greet state must not continue to later candidates');
  assert.equal(gates.length, 1);
  assert.equal(gates[0].signalClass, 'automation_uncertain');
  assert.equal(gates[0].source, 'source_loop_suspicious');
  assert.equal(gates[0].diagnostics.suspiciousReason, 'boss_recommend_greet_result_pending');
  assert.ok(agentService.events.some((event) => event.eventType === 'source_loop_suspicious_stopped'));
});

test('SourceLoopService recovers the current run when the post-greet close target stays unhittable', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-recover-close-1', name: '恢复候选一' },
      { geekId: 'geek-recover-close-2', name: '恢复候选二' }
    ]),
    greetResults: [
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'button_flip', resultText: '继续沟通' },
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'button_flip', resultText: '继续沟通' }
    ]
  });
  bossCliRunner.closeRecommendPopup = async (opts) => {
    bossCliRunner.calls.push({ command: 'closeRecommendPopup', ...opts });
    return {
      ok: false,
      closed: false,
      reason: 'boss_recommend_popup_close_target_unhittable',
      attempts: 4,
      diagnostics: [{ tactic: 'close-button', clicked: false, closedAfter: false }]
    };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 108, jobKey: '测试岗位_close_recovery', bossAccountId: 1 });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 2);
  assert.equal(agentService.stops.length, 0);
  assert.equal(llmEvaluator.calls.length, 2, 'same-run recovery must continue with the next candidate');
  assert.equal(
    agentService.events.filter((event) => event.eventType === 'source_loop_popup_close_recovered').length,
    2
  );
  assert.ok(
    bossCliRunner.calls.filter((call) => call.command === 'navigateTo').length >= 3,
    'initial navigation plus one recovery navigation per failed close'
  );
});

test('SourceLoopService soft-stops only when navigation recovery for an unhittable close target fails', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-recovery-failed', name: '恢复失败候选人' }]),
    greetResults: [
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'button_flip', resultText: '继续沟通' }
    ]
  });
  bossCliRunner.closeRecommendPopup = async (opts) => {
    bossCliRunner.calls.push({ command: 'closeRecommendPopup', ...opts });
    return { ok: false, closed: false, reason: 'boss_recommend_popup_close_target_unhittable', attempts: 4 };
  };
  const initialNavigate = bossCliRunner.navigateTo.bind(bossCliRunner);
  let navigateCount = 0;
  bossCliRunner.navigateTo = async (opts) => {
    navigateCount += 1;
    if (navigateCount > 1) throw new Error('recovery navigation unavailable');
    return initialNavigate(opts);
  };
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 109, jobKey: '测试岗位_close_recovery_failed', bossAccountId: 1 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_popup_close_uncertain');
  assert.equal(result.stats.softStopped, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(agentService.stops.length, 1);
  assert.ok(agentService.events.some((event) => event.eventType === 'source_loop_popup_close_soft_stopped'));
});

test('SourceLoopService records a successful greet then SOFT-stops (no account gate) on first popup_close_not_found', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-close-1', name: '已打招呼候选人' },
      { geekId: 'geek-close-2', name: '不应继续处理' }
    ]),
    greetResults: [
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'button_flip', resultText: '打招呼成功' }
    ]
  });
  bossCliRunner.closeRecommendPopup = async (opts) => {
    bossCliRunner.calls.push({ command: 'closeRecommendPopup', ...opts });
    return { ok: false, closed: false, reason: 'boss_recommend_popup_close_not_found', attempts: 3 };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  const gates = [];
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { openHardGate: async (payload) => { gates.push(payload); return payload; } },
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 106, jobKey: '测试岗位_close_failed', bossAccountId: 1 });

  // 一次纯 UI 关闭失败不再封停整个账号:软停当前 run(下个 slot 重开自愈),不开硬门。
  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_popup_close_uncertain');
  assert.equal(result.stats.softStopped, true);
  assert.equal(result.stats.greeted, 1, 'the already-confirmed greet remains in the ledger summary');
  assert.equal(result.stats.suspiciousReason, 'boss_recommend_popup_close_not_found');
  assert.equal(agentService.actions.length, 1, 'confirmed greet action is recorded before stopping');
  assert.equal(agentService.stops.length, 1);
  assert.equal(agentService.stops[0].message, 'source_popup_close_uncertain');
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'clickRecommendGreet').length, 1);
  assert.equal(llmEvaluator.calls.length, 1, 'popup close failure must stop before the next candidate');
  assert.equal(gates.length, 0, 'a single UI close failure must NOT lock the whole account');
  assert.ok(agentService.events.some((e) => e.eventType === 'source_loop_popup_close_soft_stopped'));
});

test('SourceLoopService escalates popup_close soft-stop to an account hard gate after consecutive failures', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-esc-1', name: '候选一' },
      { geekId: 'geek-esc-2', name: '候选二' }
    ]),
    greetResults: []
  });
  bossCliRunner.closeRecommendPopup = async (opts) => {
    bossCliRunner.calls.push({ command: 'closeRecommendPopup', ...opts });
    return { ok: false, closed: false, reason: 'boss_recommend_popup_close_not_found', attempts: 3 };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator(
    Array.from({ length: 6 }, () => ({ action: 'greet', tier: 'A', reason: 'good', facts: {} }))
  );
  const gates = [];
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { openHardGate: async (payload) => { gates.push(payload); return payload; } },
    popupCloseSoftStopEscalation: 2,
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const r1 = await service.run({ runId: 210, jobKey: '岗位_esc', bossAccountId: 7 });
  assert.equal(r1.reason, 'source_popup_close_uncertain', 'first failure soft-stops');
  assert.equal(gates.length, 0, 'first consecutive failure does not lock the account');

  const r2 = await service.run({ runId: 211, jobKey: '岗位_esc', bossAccountId: 7 });
  assert.equal(r2.reason, 'source_automation_uncertain', 'second consecutive failure escalates to hard gate');
  assert.equal(gates.length, 1);
  assert.equal(gates[0].signalClass, 'automation_uncertain');
  assert.equal(gates[0].diagnostics.suspiciousReason, 'boss_recommend_popup_close_not_found');
});

test('SourceLoopService resets the popup_close soft-stop streak after a healthy greet+close', async () => {
  let closeShouldFail = true;
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-reset-1', name: '候选一' },
      { geekId: 'geek-reset-2', name: '候选二' }
    ]),
    greetResults: []
  });
  bossCliRunner.closeRecommendPopup = async (opts) => {
    bossCliRunner.calls.push({ command: 'closeRecommendPopup', ...opts });
    if (closeShouldFail) return { ok: false, closed: false, reason: 'boss_recommend_popup_close_not_found', attempts: 3 };
    return { ok: true, closed: true };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator(
    Array.from({ length: 30 }, () => ({ action: 'greet', tier: 'A', reason: 'good', facts: {} }))
  );
  const gates = [];
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { openHardGate: async (payload) => { gates.push(payload); return payload; } },
    popupCloseSoftStopEscalation: 2,
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  // run1: 关闭失败 → 软停,streak=1
  closeShouldFail = true;
  const r1 = await service.run({ runId: 220, jobKey: '岗位_reset', bossAccountId: 9 });
  assert.equal(r1.reason, 'source_popup_close_uncertain');
  assert.equal(gates.length, 0);

  // run2: 关闭成功 → 正常完成,期间 healthy 关闭把 streak 清零
  closeShouldFail = false;
  await service.run({ runId: 221, jobKey: '岗位_reset', bossAccountId: 9 });

  // run3: 再次关闭失败 → 若重置生效则 streak 仅 1(仍软停、不开门);若未重置则 2→升级开门
  closeShouldFail = true;
  const r3 = await service.run({ runId: 222, jobKey: '岗位_reset', bossAccountId: 9 });
  assert.equal(r3.reason, 'source_popup_close_uncertain', 'streak was reset by the healthy run, so this is soft again');
  assert.equal(gates.length, 0, 'reset prevents premature escalation to an account hard gate');
});

test('SourceLoopService resets the streak on a non-greet close success (preflight), keeping "consecutive" honest', async () => {
  // 判别性:run2 走 skip(不产生 post-greet 关闭),streak 若被重置只能来自 preflight 关闭成功。
  // 没有「任意 closed:true 都重置」这一修复,run3 会把非连续的失败误当连续→错误升级账号硬门。
  const closeFailure = () => ({ ok: false, closed: false, reason: 'boss_recommend_popup_close_not_found', attempts: 3 });
  const closeSuccess = () => ({ ok: true, closed: true });
  let closeResults = [];
  const closeResultLog = [];
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-pf-1', name: '候选一' }]),
    greetResults: []
  });
  // 恒报 detailOpen=true,使每个候选进入前的 preflight 都真的尝试关闭(而非"无弹层可关")。
  bossCliRunner.inspectRecommendState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectRecommendState', ...opts });
    return { ok: true, detailOpen: true };
  };
  bossCliRunner.closeRecommendPopup = async (opts) => {
    bossCliRunner.calls.push({ command: 'closeRecommendPopup', ...opts });
    const result = closeResults.shift() || closeFailure();
    closeResultLog.push({ runId: opts.runId, result });
    return result;
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([{ action: 'skip', reason: '不合适' }]);
  const gates = [];
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { openHardGate: async (payload) => { gates.push(payload); return payload; } },
    popupCloseSoftStopEscalation: 2,
    consecutiveSkipsLimit: 1,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  // run1: preflight 关闭失败 → 软停,streak=1
  closeResults = [closeFailure()];
  const r1 = await service.run({ runId: 230, jobKey: '岗位_pf', bossAccountId: 11 });
  assert.equal(r1.reason, 'source_popup_close_uncertain');
  assert.equal(gates.length, 0);

  // run2: 第一次关闭(preflight)成功 → 清零;第二次关闭(skip 收尾)故意失败。
  // 这样测试只能靠 preflight 的 closed:true 重置通过,不会被 skip 路径的成功关闭误兜底。
  closeResults = [closeSuccess(), closeFailure()];
  const closeLogStart = closeResultLog.length;
  await service.run({ runId: 231, jobKey: '岗位_pf', bossAccountId: 11 });
  const run2CloseResults = closeResultLog.slice(closeLogStart).map((entry) => entry.result.closed);
  assert.deepEqual(run2CloseResults, [true, false], 'run2 must reset only on preflight close success; skip close is forced to fail');

  // run3: preflight 再次失败 → 若 preflight 成功那次已重置则仅 streak=1(软停不开门)
  closeResults = [closeFailure()];
  const r3 = await service.run({ runId: 232, jobKey: '岗位_pf', bossAccountId: 11 });
  assert.equal(r3.reason, 'source_popup_close_uncertain', 'preflight close success must have reset the streak');
  assert.equal(gates.length, 0, 'a verified non-greet close success resets the streak, so no false escalation');
});

test('SourceLoopService reopens recommend detail when BOSS closes it before greet click', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-reopen-1', name: '详情漂移候选人' }]),
    greetResults: [
      new Error('boss_recommend_detail_not_open'),
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'button_flip', resultText: '继续沟通', preClickText: '打招呼' }
    ]
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 107, jobKey: '测试岗位_reopen_detail', bossAccountId: 1 });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(agentService.actions.length, 1);
  assert.equal(agentService.stops.length, 0);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'clickRecommendGreet').length, 2);
  assert.ok(bossCliRunner.calls.filter((c) => c.command === 'clickAtCoords').length >= 2, 'detail should be reopened before retrying greet');
  assert.ok(agentService.events.some((event) => event.eventType === 'source_loop_warning' && /reopened/.test(event.message)));
});

test('SourceLoopService prechecks BOSS auth/risk state before navigating recommend page', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-pre-risk', name: '不应读取' }])
  });
  bossCliRunner.inspectTopPageAuthState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectTopPageAuthState', ...opts });
    return {
      ok: true,
      blocked: true,
      reason: 'boss_risk_verify_blocked',
      diagnostic: {
        href: 'https://www.zhipin.com/web/passport/zp/verify.html',
        title: '安全验证',
        onSafe: true
      }
    };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 105, jobKey: '测试岗位_pre_risk' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_risk_verify_blocked');
  assert.equal(agentService.stops.length, 1);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'inspectTopPageAuthState'), true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'navigateTo'), false, 'auth precheck should stop before recommend navigation');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickRecommendGreet'), false);
  assert.equal(llmEvaluator.calls.length, 0);
  const precheckEvent = agentService.events.find((event) => event.eventType === 'source_loop_auth_precheck_blocked');
  assert.ok(precheckEvent);
  assert.equal(precheckEvent.payload.reason, 'boss_risk_verify_blocked');
});

test('SourceLoopService opens recoverable hard gate for third-party tool warning', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-third-party-risk', name: '不应读取' }])
  });
  bossCliRunner.inspectTopPageAuthState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectTopPageAuthState', ...opts });
    return {
      ok: true,
      blocked: true,
      reason: 'boss_third_party_tool_warning',
      diagnostic: {
        href: 'https://www.zhipin.com/web/chat/recommend',
        onThirdPartyToolWarning: true
      }
    };
  };
  const gates = [];
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator(),
    accountSafetyService: {
      async openHardGate(payload) { gates.push(payload); return payload; }
    },
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({
    runId: 108,
    jobKey: '测试岗位_third_party_risk',
    bossAccountId: 8
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_third_party_tool_warning');
  assert.equal(gates.length, 1);
  assert.equal(gates[0].bossAccountId, 8);
  assert.equal(gates[0].signalClass, 'third_party_tool_warning');
  assert.match(gates[0].hrMessage, /第三方.*工具/);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'navigateTo'), false);
});

test('SourceLoopService fails when browser bind fails', async () => {
  const bossCliRunner = createMockBossCliRunner();
  bossCliRunner.bindTarget = async () => { throw new Error('cdp_connect_failed'); };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 102, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'browser_bind_failed');
  assert.equal(agentService.failures.length, 1);
});

test('SourceLoopService 选岗失败时返回 selectReason 并记录推荐页可选岗位列表', async () => {
  const bossCliRunner = createMockBossCliRunner();
  const available = [
    { text: 'LV旗下美妆品牌本部直招岗位_7dea7c09', id: 'job-lv' }
  ];
  bossCliRunner.selectRecommendJob = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectRecommendJob', ...opts });
    const details = { available };
    const err = new Error(`boss_recommend_job_not_found|details=${JSON.stringify(details)}`);
    err.details = details;
    throw err;
  };

  const agentService = createMockAgentService({
    jobName: 'AI设计师',
    bossEncryptJobId: 'job-ai',
    city: '北京',
    salary: '35-50K',
    jdText: 'AI设计师岗位描述'
  });
  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 1031, jobKey: 'AI设计师_851a63c2' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'recommend_job_select_failed');
  assert.equal(result.selectReason, 'boss_recommend_job_not_found');
  assert.equal(agentService.failures.length, 1);
  assert.deepEqual(agentService.failures[0].payload.recommendAvailableJobs, available);
  assert.equal(agentService.failures[0].payload.jobNotSelectable, true);
  assert.deepEqual(agentService.failures[0].payload.filterDetails.available, available);
  const failedEvent = agentService.events.find((event) => event.eventType === 'source_loop_failed');
  assert.ok(failedEvent);
  assert.deepEqual(failedEvent.payload.recommendAvailableJobs, available);
  assert.equal(failedEvent.payload.jobNotSelectable, true);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'inspectRecommendList'), false);
});

test('SourceLoopService fails when recommend list is empty', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: { ok: true, total: 0, candidates: [] }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 103, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, false);
  assert.equal(agentService.failures.length, 1);
});

test('SourceLoopService #failRun captures screenshot and writes screenshotPath into both event payload and failRun payload', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: { ok: true, total: 0, candidates: [] }
  });
  const captureCalls = [];
  bossCliRunner.captureScreenshot = async ({ runId, outputPath }) => {
    captureCalls.push({ runId, outputPath });
    return { ok: true, path: outputPath };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 999, jobKey: '测试岗位_abc' });

  assert.equal(captureCalls.length, 1, 'should call captureScreenshot exactly once on terminal failure');
  assert.equal(captureCalls[0].runId, 999);
  assert.match(captureCalls[0].outputPath, /tmp\/diag\/source-fail-999-\d+\.jpg$/);

  const failedEvent = agentService.events.find((e) => e.eventType === 'source_loop_failed');
  assert.ok(failedEvent, 'source_loop_failed event should be recorded');
  assert.match(failedEvent.payload.screenshotPath, /tmp\/diag\/source-fail-999-\d+\.jpg$/);

  assert.equal(agentService.failures.length, 1);
  assert.match(agentService.failures[0].payload.screenshotPath, /tmp\/diag\/source-fail-999-\d+\.jpg$/);
});

test('SourceLoopService #failRun tolerates captureScreenshot throwing — failure still gets reported, just without screenshot', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: { ok: true, total: 0, candidates: [] }
  });
  bossCliRunner.captureScreenshot = async () => {
    throw new Error('cdp_unreachable');
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 1000, jobKey: '测试岗位_abc' });

  assert.equal(agentService.failures.length, 1);
  // 截图失败不应该阻塞失败上报，只是没 screenshotPath 字段
  assert.equal(agentService.failures[0].payload.screenshotPath, undefined);
});

test('SourceLoopService handles already-chatting candidates', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三', alreadyChatting: true },
      { geekId: 'geek-2', name: '李四' },
      { geekId: 'geek-3', name: '王五' }
    ])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 104, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.alreadyChatting, 1);
  assert.equal(result.stats.greeted, 2);
});

test('SourceLoopService always navigates with jobid and selects job', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' }
    ])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  // Both default and latest mode should navigate with jobid and select job
  await service.run({ runId: 109, jobKey: '测试岗位_abc' });

  const navCall = bossCliRunner.calls.find((call) => call.command === 'navigateTo');
  assert.ok(navCall);
  assert.equal(navCall.url, 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1');

  const selectCalls = bossCliRunner.calls.filter((c) => c.command === 'selectRecommendJob');
  assert.equal(selectCalls.length, 1);
});

test('SourceLoopService records checkpoint events', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' }
    ])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 105, jobKey: '测试岗位_abc' });

  const checkpoints = agentService.events.filter((e) => e.eventType === 'source_checkpoint');
  assert.equal(checkpoints.length, 1);
});

test('SourceLoopService continues on LLM failure with skip default', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' },
      { geekId: 'geek-2', name: '李四' }
    ])
  });

  const agentService = createMockAgentService();
  let evalCount = 0;
  const llmEvaluator = {
    async evaluateCandidate() {
      evalCount++;
      if (evalCount === 1) throw new Error('api_timeout');
      return { action: 'greet', tier: 'A', reason: 'good', facts: {} };
    }
  };

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 106, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 1);
  assert.equal(result.stats.greeted, 1);
});

test('SourceLoopService DB dedup skips already-greeted candidates', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-existing', name: '已打招呼' },
      { geekId: 'geek-new', name: '新候选人' }
    ])
  });

  const agentService = createMockAgentService();
  agentService.findLatestCandidateByGeekId = async (geekId) => {
    if (geekId === 'geek-existing') {
      return { lifecycleStatus: 'greeted' };
    }
    return null;
  };

  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 107, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.alreadyChatting, 1);
  assert.equal(result.stats.greeted, 1);

  // dedup 命中的候选人禁止打开 detail popup —— BOSS 点开候选人详情会扣权益。
  // 历史 bug：先 openCandidateDetail 再 closeRecommendPopup，HR 在屏幕上看到的就是
  // 候选人详情被点开后秒关。clickAtCoords 只能因为新候选人 geek-new 被触发一次。
  const clickCalls = bossCliRunner.calls.filter((c) => c.command === 'clickAtCoords');
  assert.equal(clickCalls.length, 1, 'dedup 命中的候选人不应该再被 clickAtCoords 点开详情');
});

test('SourceLoopService dedup early return 仍会兜底关闭上一位残留的 popup', async () => {
  // 场景：上一位候选人 greet 后 closeRecommendPopup 偶发关不上（Linux/Xvfb 已知 transient），
  // 残留 popup 滚到下一位 dedup 命中的候选人。dedup 提前到 #openCandidateDetail 之前后，
  // 不能因为绕开 preflight 而把脏 popup 一直留着 —— 必须显式收一次。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-existing', name: '已打招呼', cardX: 300, cardY: 100 }
    ])
  });
  // 模拟"上一轮 popup 没关上"：inspectRecommendState 一直报 detailOpen=true。
  bossCliRunner.inspectRecommendState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectRecommendState', ...opts });
    return { ok: true, detailOpen: true };
  };

  const agentService = createMockAgentService();
  agentService.findLatestCandidateByGeekId = async () => ({ lifecycleStatus: 'greeted' });

  const llmEvaluator = createMockLlmEvaluator([]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 110, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.alreadyChatting, 1);

  const clickCalls = bossCliRunner.calls.filter((c) => c.command === 'clickAtCoords');
  assert.equal(clickCalls.length, 0, 'dedup 命中时不应该点开候选人详情');

  const closeCalls = bossCliRunner.calls.filter((c) => c.command === 'closeRecommendPopup');
  assert.ok(closeCalls.length >= 1, 'dedup 命中且上一位 popup 残留时必须显式 closeRecommendPopup');
});

test('SourceLoopService opens detail, scrolls full resume, then evaluates with LLM', async () => {
  const cardText = '8-9K 张三 5年Java开发 本科 重庆 工作经历 腾讯2019-2024 后端开发 教育经历 重庆大学 计算机科学';
  const fullResumeText = '张三 28岁 5年 本科 工作经历 2019-2024 腾讯 后端开发 教育经历 2015-2019 重庆大学 计算机科学 本科';
  const bossCliRunner = createMockBossCliRunner({
    listResult: {
      ok: true,
      total: 1,
      candidates: [{
        index: 0,
        geekId: 'geek-1',
        text: cardText,
        alreadyChatting: false,
        hasGreetBtn: true,
        greetBtnText: '打招呼',
        greetX: 500,
        greetY: 100,
        cardX: 300,
        cardY: 100
      }]
    }
  });
  bossCliRunner.scrollAndReadResumeDetail = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollAndReadResumeDetail', ...opts });
    return { ok: true, mode: 'scroll', fullText: fullResumeText, segments: 3, textLength: fullResumeText.length };
  };

  const agentService = createMockAgentService();

  let receivedDetail = null;
  const llmEvaluator = {
    async evaluateCandidate({ candidateDetail }) {
      receivedDetail = candidateDetail;
      return { action: 'greet', tier: 'A', reason: 'good', facts: {} };
    }
  };

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 108, jobKey: '测试岗位_abc' });

  // LLM should receive full resume text, not card text
  assert.equal(receivedDetail.detailText, fullResumeText);

  // Verify call order follows the original stable detail path
  const callOrder = bossCliRunner.calls
    .filter((c) => ['setupResumeCanvasCapture', 'resetResumeCanvasCapture', 'clickAtCoords', 'scrollAndReadResumeDetail', 'clickRecommendGreet'].includes(c.command))
    .map((c) => c.command);
  assert.deepStrictEqual(callOrder, ['setupResumeCanvasCapture', 'resetResumeCanvasCapture', 'clickAtCoords', 'scrollAndReadResumeDetail', 'clickRecommendGreet']);

  const evalEvents = agentService.events.filter((e) => e.eventType === 'candidate_evaluated');
  assert.equal(evalEvents.length, 1);
  assert.equal(evalEvents[0].payload.action, 'greet');
  assert.equal(evalEvents[0].payload.evaluationSource, 'full_resume');

  // Candidate metadata should reflect full_resume_detail mode
  const candidateRecord = agentService.candidates[0];
  assert.equal(candidateRecord.metadata.evaluationMode, 'full_resume_detail');
  assert.ok(candidateRecord.metadata.fullResumeText);
});

test('SourceLoopService closes after a short humanized post-greet dwell without pausing before greet', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-1', name: '张三' }])
  });
  const agentService = createMockAgentService();
  const sleepCalls = [];

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 1500,
    candidateDelayMax: 4000,
    random: () => 0,
    sleep: async (ms) => {
      sleepCalls.push(ms);
    }
  });

  await service.run({ runId: 109, jobKey: '测试岗位_abc' });

  const greetIndex = bossCliRunner.calls.findIndex((c) => c.command === 'clickRecommendGreet');
  const closeIndex = bossCliRunner.calls.findIndex((c) => c.command === 'closeRecommendPopup');
  assert.ok(greetIndex >= 0, 'must click greet');
  assert.ok(closeIndex > greetIndex, 'must close popup after greet');
  // 200 = greet 后拟人短驻留；完成后不再 force reload，也不再为该 reload 等待 2 秒。
  // 200 = 打完招呼后的短停顿;2000 = 批次打满收尾刷新后等推广层弹出再清(仅 refresh 路径有)。
  assert.deepStrictEqual(sleepCalls, [200, 2000]);
});

test('SourceLoopService stores list-card profile and removes recommendation garbage from captured resume', async () => {
  const garbageResumeText = [
    '收藏',
    '转发',
    '举报',
    '不合适',
    '打招呼',
    '期望职位 北京 服务（行业） 1-6K',
    '教育经历 北京中医药大学 中医学 本科 2020 - 2025',
    '其他名校毕业的牛人',
    '卢** 期望职位：医疗健康',
    '夏** 期望职位：保健理疗'
  ].join('\n');

  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{
      geekId: 'geek-profile-1',
      name: '求职者',
      age: '24岁',
      experience: '25年应届生',
      education: '本科',
      workStatus: '在校-月内到岗',
      city: '北京',
      expectedPosition: '服务（行业）',
      salary: '1-6K',
      activeText: '本月活跃',
      school: '北京中医药大学',
      advantages: '沟通能力强',
      tags: ['211院校'],
      eduHistory: [{ time: '2020 - 2025', content: '北京中医药大学 中医学 本科' }],
      cardX: 300,
      cardY: 100
    }])
  });
  bossCliRunner.scrollAndReadResumeDetail = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollAndReadResumeDetail', ...opts });
    return { ok: true, mode: 'scroll', fullText: garbageResumeText, segments: 2, textLength: garbageResumeText.length };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = {
    async evaluateCandidate({ candidateDetail }) {
      assert.equal(candidateDetail.profile.expectedPosition, '服务（行业）');
      assert.equal(candidateDetail.detailText.includes('其他名校毕业的牛人'), false);
      return { action: 'skip', tier: 'C', reason: '岗位方向不匹配', facts: {} };
    }
  };

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 5,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 509, jobKey: '测试岗位_abc' });

  const candidateRecord = agentService.candidates[0];
  assert.equal(candidateRecord.metadata.sourceProfile.expectedPosition, '服务（行业）');
  assert.equal(candidateRecord.metadata.sourceProfile.salary, '1-6K');
  assert.deepEqual(candidateRecord.metadata.sourceProfile.tags, ['211院校']);
  assert.equal(candidateRecord.metadata.fullResumeText.includes('其他名校毕业的牛人'), false);
});

test('normalizeFullResumeText cuts BOSS similar-candidate recommendation blocks', () => {
  const text = normalizeFullResumeText([
    '期望职位 北京 服务（行业） 1-6K',
    '教育经历 北京中医药大学 中医学 本科',
    '其他名校毕业的牛人',
    '卢** 期望职位：医疗健康'
  ].join('\n'));

  assert.match(text, /期望职位 北京 服务/);
  assert.doesNotMatch(text, /其他名校毕业的牛人/);
  assert.doesNotMatch(text, /卢\*\*/);
});

test('SourceLoopService refreshes visible list each round instead of consuming one stale snapshot', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: [
      makeCandidateList([
        { geekId: 'geek-1', name: '张三', cardX: 100, cardY: 100 },
        { geekId: 'geek-2', name: '李四', cardX: 120, cardY: 120 }
      ]),
      makeCandidateList([
        { geekId: 'geek-2', name: '李四', cardX: 140, cardY: 140 }
      ]),
      { ok: true, total: 0, candidates: [] }
    ]
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'first', facts: {} },
    { action: 'greet', tier: 'A', reason: 'second', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 2,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 112, jobKey: '测试岗位_abc' });

  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'inspectRecommendList').length, 2);
  assert.deepEqual(agentService.candidates.map((c) => c.bossEncryptGeekId), ['geek-1', 'geek-2']);
  assert.deepEqual(agentService.actions.map((a) => a.bossEncryptGeekId), ['geek-1', 'geek-2']);
});

test('SourceLoopService skips switchRecommendToLatest in default recommend mode', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-1', name: '张三' }])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  // default mode (no recommendTab or recommendTab='default') should NOT call switchRecommendToLatest
  await service.run({ runId: 110, jobKey: '测试岗位_abc' });
  const latestCalls = bossCliRunner.calls.filter((c) => c.command === 'switchRecommendToLatest');
  assert.equal(latestCalls.length, 0, 'default mode should not switch to latest');
});

test('SourceLoopService switches to latest tab when recommendTab is latest', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-1', name: '张三' }])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 111, jobKey: '测试岗位_abc', recommendTab: 'latest' });
  const latestCalls = bossCliRunner.calls.filter((c) => c.command === 'switchRecommendToLatest');
  assert.equal(latestCalls.length, 1, 'latest mode should switch to latest tab');
});

test('SourceLoopService switches to latest tab from job recommend filter list source', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-1', name: '张三' }])
  });

  const agentService = createMockAgentService({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    recommendFilters: {
      candidateListSource: 'latest'
    }
  });
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 113, jobKey: '测试岗位_abc' });
  const latestCalls = bossCliRunner.calls.filter((c) => c.command === 'switchRecommendToLatest');
  assert.equal(latestCalls.length, 1, 'latest configured in recommendFilters should switch to latest tab');
});

// --- parseCardText tests ---

test('parseCardText: extracts all fields from typical card text', () => {
  const text = '5-7K 那明强 今日活跃 28岁 4年 本科 离职-随时到岗 期望 重庆 营养师/健康管理师 优势 学习能力强 2022 2024 贵州中医药大学时珍学院 健康服务与管理 本科';
  const result = parseCardText(text);
  assert.equal(result.name, '那明强');
  assert.equal(result.city, '重庆');
  assert.equal(result.education, '本科');
  assert.equal(result.experience, '4年');
  assert.equal(result.school, '贵州中医药大学时珍学院');
});

test('parseCardText: handles 10年以上 experience', () => {
  const text = '5-8K 周旋 刚刚活跃 37岁 10年以上 大专 离职-随时到岗 期望 重庆 健康顾问 2007 2010 南昌职业大学 商务日语 大专';
  const result = parseCardText(text);
  assert.equal(result.name, '周旋');
  assert.equal(result.experience, '10年以上');
  assert.equal(result.education, '大专');
  assert.equal(result.city, '重庆');
  assert.equal(result.school, '南昌职业大学');
});

test('parseCardText: handles 硕士 education', () => {
  const text = '6-8K 柳苗苗 3日内活跃 34岁 10年以上 硕士 离职-随时到岗 期望 重庆 营养师 2024 2026 某大学 工商管理 硕士';
  const result = parseCardText(text);
  assert.equal(result.name, '柳苗苗');
  assert.equal(result.education, '硕士');
  assert.equal(result.school, '某大学');
});

test('parseCardText: picks last school when multiple education entries', () => {
  const text = '3-5K 李颖 32岁 10年以上 本科 期望 重庆 护士 2018 2021 中南大学 护理 本科 2013 2016 重庆三峡医药高等专科学校 护理 本科';
  const result = parseCardText(text);
  assert.equal(result.school, '重庆三峡医药高等专科学校');
});

test('parseCardText: returns empty strings for empty input', () => {
  const result = parseCardText('');
  assert.equal(result.name, '');
  assert.equal(result.city, '');
  assert.equal(result.education, '');
  assert.equal(result.experience, '');
  assert.equal(result.school, '');
});

test('parseCardText: returns empty strings for null/undefined', () => {
  assert.deepStrictEqual(parseCardText(null), { name: '', city: '', education: '', experience: '', school: '' });
  assert.deepStrictEqual(parseCardText(undefined), { name: '', city: '', education: '', experience: '', school: '' });
});

test('SourceLoopService writes structured profile fields (incl. school) from scraper into upsertCandidate', async () => {
  // 这是这次重构的核心契约：in-page scraper 用结构化 DOM 选择器把 school/experience 直接拿出来，
  // source-loop 不再依赖 LLM 或正则二次解析。任何回归都会让 school 丢失或 experience 错位。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      {
        geekId: 'geek-dom-1',
        name: '段翔',
        city: '北京',
        education: '本科',
        experience: '10年以上',
        school: '绵阳师范学院'
      }
    ])
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'ok', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });

  await service.run({ runId: 300, jobKey: '测试岗位_abc' });

  assert.equal(agentService.candidates.length, 1);
  const written = agentService.candidates[0];
  assert.equal(written.city, '北京');
  assert.equal(written.education, '本科');
  assert.equal(written.experience, '10年以上');
  assert.equal(written.school, '绵阳师范学院');
});

test('SourceLoopService silently retries on first boss_recommend_no_cards transient (no warning event)', async () => {
  // 推荐页 iframe 已挂但卡片还没 hydrate 的瞬时空状态：第 1 次 inspect 失败、第 2 次成功。
  // 这种"自愈 transient"在过去会刷一条 source_loop_warning，运营每次寻源都看到一条假警报。
  // 修复后：attempt 1 静默重试；attempt 2+ 仍失败才记 warning。
  let listAttempt = 0;
  const bossCliRunner = createMockBossCliRunner({
    listResult: () => {
      listAttempt += 1;
      if (listAttempt === 1) throw new Error('boss_recommend_no_cards');
      return makeCandidateList([{ geekId: 'g-noc-1', name: '安东' }]);
    }
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'ok', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0,
    recommendNoCardsBackoffBaseMs: 0,
    recommendNoCardsBackoffStepMs: 0
  });

  await service.run({ runId: 400, jobKey: '测试岗位_abc' });

  // 关键断言：attempt 1 失败 → 不应该出现 source-loop-list-retry 这类 transient warning
  const transientWarnings = agentService.events.filter(
    (e) => e.eventType === 'source_loop_warning' && /recommend list transient error/.test(e.message || '')
  );
  assert.equal(transientWarnings.length, 0, `attempt 1 transient should be silent, got: ${JSON.stringify(transientWarnings)}`);
  // 但寻源主流程必须照常推进
  assert.equal(agentService.candidates.length, 1);
});

test('SourceLoopService logs warning when boss_recommend_no_cards persists across multiple attempts', async () => {
  // 真持续不可恢复时（attempt 2 仍 no_cards）必须把 warning 暴露出来，否则诊断就丢了。
  let listAttempt = 0;
  const bossCliRunner = createMockBossCliRunner({
    listResult: () => {
      listAttempt += 1;
      if (listAttempt <= 2) throw new Error('boss_recommend_no_cards');
      return makeCandidateList([{ geekId: 'g-noc-2', name: '林霖强' }]);
    }
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'ok', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0,
    recommendNoCardsBackoffBaseMs: 0,
    recommendNoCardsBackoffStepMs: 0
  });

  await service.run({ runId: 401, jobKey: '测试岗位_abc' });

  const transientWarnings = agentService.events.filter(
    (e) => e.eventType === 'source_loop_warning' && /recommend list transient error/.test(e.message || '')
  );
  // attempt 2 失败时记一条 warning（attempt 1 仍静默）
  assert.equal(transientWarnings.length, 1);
  assert.match(transientWarnings[0].message, /attempt 2/);
});

test('SourceLoopService does NOT warn identity mismatch when canvas hides identity (no signal)', async () => {
  // 真实 BOSS 情况：detail 弹窗用 canvas 渲染，inspectRecommendDetail 拿不到 name/geekId
  // （iframe.src 不带 geekId，c-resume body 是空 canvas）。这种"不可判定"必须静默，
  // 否则每次 greet 之后下一个候选都会被误报。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'g-canvas', name: '王晓伟' }])
  });
  const origInspect = bossCliRunner.inspectRecommendDetail.bind(bossCliRunner);
  bossCliRunner.inspectRecommendDetail = async (opts) => {
    await origInspect(opts);
    // canvas 模式：没有任何身份信号
    return {
      ok: true,
      bossEncryptGeekId: null,
      identityHints: [],
      name: null,
      currentActionText: '打招呼',
      hasExperienceSection: true,
      hasEducationSection: true,
      detailText: ''
    };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', tier: 'C', reason: 'no match', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });

  await service.run({ runId: 402, jobKey: '测试岗位_abc' });

  const mismatchWarnings = agentService.events.filter(
    (e) => e.eventType === 'source_loop_warning' && /detail identity differs/.test(e.message || '')
  );
  assert.equal(mismatchWarnings.length, 0, 'canvas 隐藏身份时不应误报 mismatch');
});

test('SourceLoopService warns when detail identity is non-empty AND clearly disagrees with target', async () => {
  // 当 BOSS 真的能给出身份信号、且与目标候选不一致时（残留状态），告警必须保留以便回溯。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'g-mismatch-bad', name: '王晓伟' }])
  });
  const origInspect = bossCliRunner.inspectRecommendDetail.bind(bossCliRunner);
  bossCliRunner.inspectRecommendDetail = async (opts) => {
    await origInspect(opts);
    return {
      ok: true,
      bossEncryptGeekId: 'g-stale-stuck',
      identityHints: ['g-stale-stuck'],
      name: '不是目标',
      currentActionText: '立即沟通',
      hasExperienceSection: true,
      hasEducationSection: true,
      detailText: ''
    };
  };
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', tier: 'C', reason: 'no match', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });

  await service.run({ runId: 403, jobKey: '测试岗位_abc' });

  const mismatchWarnings = agentService.events.filter(
    (e) => e.eventType === 'source_loop_warning' && /detail identity differs/.test(e.message || '')
  );
  assert.equal(mismatchWarnings.length, 1);
  assert.match(mismatchWarnings[0].message, /王晓伟/);
});

test('SourceLoopService does NOT warn when popup opens on first click attempt', async () => {
  // 默认 mock 第一次 clickAtCoords 就让 popupOpen=true。这种正常路径不应该有 popup-retry warning。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'g-popup-ok', name: '某甲' }])
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', tier: 'C', reason: 'ok', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });

  await service.run({ runId: 410, jobKey: '测试岗位_abc' });

  const popupRetries = agentService.events.filter(
    (e) => e.eventType === 'source_loop_warning' && /popup did not open/.test(e.message || '')
  );
  assert.equal(popupRetries.length, 0);
});

test('SourceLoopService passes structured DOM profile to LlmEvaluator', async () => {
  // 锁住 DOM-first 数据流的另一条边：scraper 拿到的结构化字段必须透传给 LLM，
  // 让 LLM 把它们当作权威画像，而不是再从 canvas 还原文本里重新抽取。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      {
        geekId: 'geek-prof-1',
        name: '段翔',
        age: '33岁',
        experience: '10年以上',
        education: '本科',
        workStatus: '离职-随时到岗',
        city: '北京',
        expectedPosition: '全栈工程师',
        salary: '30-55K',
        school: '绵阳师范学院',
        tags: ['名企大厂经历', '分布式技术'],
        workHistory: [{ time: '2025.02 2026.04', content: '马上消费 Java' }],
        eduHistory: [{ time: '2011 2015', content: '绵阳师范学院 计算机科学与技术 本科' }],
        advantages: '11年开发，善于在复杂业务场景中厘清需求'
      }
    ])
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'ok', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });

  await service.run({ runId: 302, jobKey: '测试岗位_abc' });

  assert.equal(llmEvaluator.calls.length, 1);
  const profile = llmEvaluator.calls[0].candidateDetail.profile;
  assert.ok(profile, 'evaluator must receive structured profile');
  assert.equal(profile.age, '33岁');
  assert.equal(profile.experience, '10年以上');
  assert.equal(profile.education, '本科');
  assert.equal(profile.workStatus, '离职-随时到岗');
  assert.equal(profile.city, '北京');
  assert.equal(profile.expectedPosition, '全栈工程师');
  assert.equal(profile.salary, '30-55K');
  assert.equal(profile.school, '绵阳师范学院');
  assert.deepEqual(profile.tags, ['名企大厂经历', '分布式技术']);
  assert.deepEqual(profile.workHistory, [{ time: '2025.02 2026.04', content: '马上消费 Java' }]);
  assert.deepEqual(profile.eduHistory, [{ time: '2011 2015', content: '绵阳师范学院 计算机科学与技术 本科' }]);
});

test('SourceLoopService persists experience="应届生" verbatim when scraper normalized it', async () => {
  // 这一条用来锁住"22岁本科26届应届生在校" → experience='应届生' 这条规范化路径：
  // scraper 不再把届别"26年"当工作年限，source-loop 也不能再覆盖回去。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      {
        geekId: 'geek-dom-2',
        name: '朱沛',
        city: '大连',
        education: '本科',
        experience: '应届生',
        workStatus: '应届生',
        school: '某大学'
      }
    ])
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'ok', facts: {} }
  ]);
  const service = createSourceLoopService({
    bossCliRunner, agentService, llmEvaluator,
    targetCount: 1, candidateDelayMin: 0, candidateDelayMax: 0
  });

  await service.run({ runId: 301, jobKey: '测试岗位_abc' });

  assert.equal(agentService.candidates[0].experience, '应届生');
  assert.equal(agentService.candidates[0].school, '某大学');
});

test('buildInspectRecommendListExpression uses structured selectors, not innerText regex', () => {
  // 字符串级 contract test：不开浏览器跑 JSDOM，但锁定关键选择器/字段在表达式里出现，
  // 防止有人把字段提取改回 "wrap.innerText + 通用正则"——那样会复活 "22岁本科26届应届生"
  // 被读成 "experience=26年" 的 bug，且 school 永远抓不到。
  const expr = buildInspectRecommendListExpression({ limit: 5 });

  // 基础信息行必须按 span 取，而不是 .base-info.textContent + 全行 regex
  assert.match(expr, /\.join-text-wrap\.base-info/);
  // 期望行同样要走结构化 span
  assert.match(expr, /\.expect-wrap \.content \.join-text-wrap/);
  // 教育经历必须独立读，school 才能拿到
  assert.match(expr, /\.timeline-wrap\.edu-exps/);
  assert.match(expr, /\.timeline-wrap\.work-exps/);
  // 应届生归一化分支必须存在
  assert.match(expr, /应届生/);
  // 每条候选人输出必须包含 school / age / workStatus / expectedPosition
  assert.match(expr, /school/);
  assert.match(expr, /workStatus/);
  assert.match(expr, /expectedPosition/);
  // 「同事沟通进度」不是 .tag-item 文本，而是 .tooltip-wrap.chat-history 图标。
  // 采集逻辑必须把它归一成 tags，候选人详情页才能展示。
  assert.match(expr, /tooltip-wrap\.chat-history/);
  assert.match(expr, /同事沟通进度/);
});

test('parseCardText: 应届生在校时不把毕业届别（"26年"）当成工作年限', () => {
  // 真实推荐卡片文案，过去会把"26年应届生"误识别为 experience="26年"。
  const text = '6-7K 朱沛 22岁本科26年应届生在校 期望 大连 销售（行业）';
  const result = parseCardText(text);
  assert.equal(result.experience, '应届生');
  assert.equal(result.education, '本科');
  assert.equal(result.city, '大连');
});


test('SourceLoopService stops early when signal is aborted', async () => {
  const candidates = [
    { geekId: 'g1', text: '3-5K 候选人1 3日内活跃 28岁 4年 本科 期望 重庆 面点师', index: 0, cardX: 100, cardY: 100 },
    { geekId: 'g2', text: '3-5K 候选人2 3日内活跃 30岁 5年 本科 期望 重庆 面点师', index: 1, cardX: 100, cardY: 200 },
    { geekId: 'g3', text: '3-5K 候选人3 3日内活跃 32岁 6年 本科 期望 重庆 面点师', index: 2, cardX: 100, cardY: 300 }
  ];
  const runner = createMockBossCliRunner({
    listResult: makeCandidateList(candidates),
    greetResults: [
      { ok: true, greeted: true, alreadyChatting: false },
      { ok: true, greeted: true, alreadyChatting: false },
      { ok: true, greeted: true, alreadyChatting: false }
    ]
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'match', facts: {} },
    { action: 'greet', tier: 'A', reason: 'match', facts: {} },
    { action: 'greet', tier: 'A', reason: 'match', facts: {} }
  ]);

  const ac = new AbortController();
  // Abort after first candidate is processed
  const origRecordRunEvent = agentService.recordRunEvent.bind(agentService);
  let checkpointCount = 0;
  agentService.recordRunEvent = async (payload) => {
    const result = await origRecordRunEvent(payload);
    if (payload.eventType === 'source_checkpoint') {
      checkpointCount += 1;
      if (checkpointCount >= 1) ac.abort();
    }
    return result;
  };

  // Track stopRun calls
  const stopCalls = [];
  agentService.stopRun = async (payload) => {
    stopCalls.push(payload);
    return { ok: true, status: 'stopped' };
  };

  const service = createSourceLoopService({
    bossCliRunner: runner,
    agentService,
    llmEvaluator,
    targetCount: 3,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 200, jobKey: 'test-job', signal: ac.signal });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'manually_stopped');
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0].message, 'manually_stopped');
  assert.equal(agentService.failures.length, 0, 'should not call failRun');

  const stoppedEvent = agentService.events.find((e) => e.eventType === 'source_loop_stopped');
  assert.ok(stoppedEvent, 'should record source_loop_stopped event');
});

test('SourceLoopService B 层 tag filter 命中时跳过候选，不开 popup 不消耗配额', async () => {
  // 三个候选：第 1 个 50 岁应被 B 层跳过；第 2 个期望职位含"实习"应被 B 层跳过；
  // 第 3 个干净通过，正常打招呼。验证：B 层命中不会触发 clickAtCoords / scrollAndReadResumeDetail，
  // 且 stats.skippedByTagFilter 为 2。
  const list = makeCandidateList([
    { geekId: 'geek-1', name: '老张', age: 50, expectPosition: '面点师' },
    { geekId: 'geek-2', name: '小李', age: 22, expectPosition: 'Java 实习生' },
    { geekId: 'geek-3', name: '王五', age: 28, expectPosition: '面点师' }
  ]);
  // makeCandidateList 不会传入 age / expectPosition，需要手动注入
  list.candidates[0].age = 50;
  list.candidates[0].expectPosition = '面点师';
  list.candidates[1].age = 22;
  list.candidates[1].expectPosition = 'Java 实习生';
  list.candidates[2].age = 28;
  list.candidates[2].expectPosition = '面点师';

  const bossCliRunner = createMockBossCliRunner({ listResult: list });
  const agentService = createMockAgentService();
  // 注入 tagFilters：年龄 >= 40 跳过；期望职位含"实习"跳过
  agentService.getJobAutomationContext = async () => ({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    tagFilters: {
      exclude_age_above: 40,
      exclude_expect_position_keywords: ['实习']
    }
  });

  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 300, jobKey: '测试岗位_tag' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(result.stats.skippedByTagFilter, 2, 'B 层应跳过 2 个候选');

  // 仅第 3 个候选应该走 LLM 评估 + clickAtCoords 开 popup
  const evalEvents = agentService.events.filter((e) => e.eventType === 'candidate_evaluated');
  assert.equal(evalEvents.length, 1, '只有未被 B 层拦截的候选才进入 LLM 评估');

  const tagSkipEvents = agentService.events.filter((e) => e.eventType === 'tag_filter_skipped');
  assert.equal(tagSkipEvents.length, 2);
  assert.deepEqual(tagSkipEvents[0].payload.hits, ['exclude_age_above']);
  assert.deepEqual(tagSkipEvents[1].payload.hits, ['exclude_expect_position_keywords']);

  // B 层不点不合适按钮，不开 detail popup —— clickAtCoords 只对未被拦的候选触发
  const clickCalls = bossCliRunner.calls.filter((c) => c.command === 'clickAtCoords');
  assert.equal(clickCalls.length, 1, 'B 层命中时不应触发 clickAtCoords');
});


test('SourceLoopService records diagnostic event when list candidates cannot be actioned because identity is missing', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: { ok: true, total: 1, candidates: [{ index: 0, name: '缺ID候选人', text: '缺ID候选人 本科 北京 产品经理', cardX: 100, cardY: 100 }] }
  });
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 301, jobKey: '测试岗位_missing_identity' });

  const event = agentService.events.find((e) => e.eventType === 'candidate_missing_identity');
  assert.ok(event, '候选人卡片缺少 geekId 时应写入运行事件说明原因');
  assert.equal(event.payload.candidateName, '缺ID候选人');
  assert.equal(event.payload.reason, 'missing_geek_id');
  assert.equal(event.payload.cardIndex, 0);
});

test('SourceLoopService records soft-failure diagnostics when candidate persistence fails', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'persist-fail-1', name: '落库失败候选人' }])
  });
  const agentService = createMockAgentService();
  agentService.upsertCandidate = async () => {
    throw new Error('sqlite busy');
  };
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', tier: 'C', reason: '经验不匹配', facts: { experience: '不足' } }
  ]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 302, jobKey: '测试岗位_persist_failure' });

  const persistEvent = agentService.events.find((e) => e.eventType === 'candidate_persist_failed');
  assert.ok(persistEvent, '候选人落库失败应写运行事件，避免只有跳过结果没有落库失败原因');
  assert.equal(persistEvent.payload.bossEncryptGeekId, 'persist-fail-1');
  assert.equal(persistEvent.payload.candidateName, '落库失败候选人');
  assert.equal(persistEvent.payload.reason, 'sqlite busy');
});

test('SourceLoopService 当前已加载候选都处理过时先下拉加载更多再判定候选池耗尽', async () => {
  let expanded = false;
  let loadMoreCalls = 0;
  const firstPage = [
    { geekId: 'old-1', name: '已沟通1', alreadyChatting: true },
    { geekId: 'old-2', name: '已沟通2', alreadyChatting: true }
  ];
  const secondPage = [
    ...firstPage,
    { geekId: 'new-1', name: '新候选' }
  ];
  const bossCliRunner = createMockBossCliRunner({
    listResult: () => makeCandidateList(expanded ? secondPage : firstPage)
  });
  bossCliRunner.loadMoreRecommendCandidates = async (opts) => {
    bossCliRunner.calls.push({ command: 'loadMoreRecommendCandidates', ...opts });
    loadMoreCalls += 1;
    expanded = true;
    return {
      ok: true,
      beforeTotal: 2,
      afterTotal: 3,
      beforeScrollHeight: 1000,
      afterScrollHeight: 1200,
      grew: true
    };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'loaded more candidate', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 303, jobKey: '测试岗位_load_more' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1, '下拉加载出的新候选应继续被处理并打招呼');
  assert.equal(loadMoreCalls, 1, '当前列表无新候选时应触发一次 load more');

  const loadMoreEvents = agentService.events.filter((e) => e.eventType === 'source_loop_load_more');
  assert.equal(loadMoreEvents.length, 1, '应记录 load-more 诊断事件');
  assert.equal(loadMoreEvents[0].payload.grew, true);
});

test('SourceLoopService B 层 tagFilters=null 时所有候选都正常进入主流程', async () => {
  const list = makeCandidateList([
    { geekId: 'geek-1', name: '张三' }
  ]);
  list.candidates[0].age = 50;
  list.candidates[0].expectPosition = 'Java 实习生';

  const bossCliRunner = createMockBossCliRunner({ listResult: list });
  const agentService = createMockAgentService();
  // 默认 getJobAutomationContext 不返回 tagFilters，等价于 null
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 301, jobKey: '测试岗位_no_tag' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(result.stats.skippedByTagFilter, 0);

  const tagSkipEvents = agentService.events.filter((e) => e.eventType === 'tag_filter_skipped');
  assert.equal(tagSkipEvents.length, 0);
});

test('SourceLoopService B 层连续命中不会触发 consecutiveSkipsLimit 早停（B 层算前进信号）', async () => {
  // 场景：consecutiveSkipsLimit=3。前 5 个候选全都被 B 层 tag_filter 拦掉（年龄 50 岁），
  // 第 6 个干净通过。如果 B 层被算成 skip，3 个连续 B 层命中就会触发 stoppedByConsecutiveSkips
  // 早停 → 第 6 个永远拿不到。修复后 B 层应重置 consecutiveSkips → run 能跑到第 6 个并 greet。
  const candidateItems = [
    { geekId: 'geek-1', name: '老张1' },
    { geekId: 'geek-2', name: '老张2' },
    { geekId: 'geek-3', name: '老张3' },
    { geekId: 'geek-4', name: '老张4' },
    { geekId: 'geek-5', name: '老张5' },
    { geekId: 'geek-6', name: '小王' }
  ];
  const list = makeCandidateList(candidateItems);
  // 前 5 个 50 岁 → 触发 exclude_age_above:40；第 6 个 28 岁 → 通过
  for (let i = 0; i < 5; i++) {
    list.candidates[i].age = 50;
  }
  list.candidates[5].age = 28;

  const bossCliRunner = createMockBossCliRunner({ listResult: list });
  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    tagFilters: { exclude_age_above: 40 }
  });
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    consecutiveSkipsLimit: 3 // 紧到如果 B 层算 skip，第 4 个就会早停
  });

  const result = await service.run({ runId: 302, jobKey: '测试岗位_consec' });

  assert.equal(result.ok, true, 'B 层连续命中后仍应跑通到第 6 个候选');
  assert.equal(result.stats.greeted, 1, '第 6 个候选应被打招呼');
  assert.equal(result.stats.skippedByTagFilter, 5, '前 5 个被 B 层拦掉');
  assert.notEqual(result.stats.reason, 'consecutive_skips_limit_reached',
    'B 层命中是廉价过滤，不应触发 consecutiveSkipsLimit 早停');
});

// ============================================================================
// 4 层筛选 C/D 层 hook 集成（简历到手后）
// ============================================================================

test('SourceLoopService C 层命中（resumeKeywordFilters）→ 不点 markCandidateUnfit、本地软跳过+guard 标记、不走 greet', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' }
    ])
  });
  // 让 scrollAndReadResumeDetail 返回含 "应届生" 的简历文本，命中 C 层
  bossCliRunner.scrollAndReadResumeDetail = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollAndReadResumeDetail', ...opts });
    return { ok: true, mode: 'canvas', fullText: '本人是 2026 届应届生，本科', segments: 1, textLength: 30 };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });

  const llmEvaluator = createMockLlmEvaluator([
    // 这不应被消费——C 命中应在原 LLM evaluator 之前 short-circuit
    { action: 'greet', tier: 'A', reason: 'never reached', facts: {} }
  ]);
  llmEvaluator.evaluateCandidateCalled = 0;
  const orig = llmEvaluator.evaluateCandidate;
  llmEvaluator.evaluateCandidate = async function (...args) {
    llmEvaluator.evaluateCandidateCalled += 1;
    return orig.apply(this, args);
  };

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 401, jobKey: '测试岗位_cd_c' });

  // C 命中 → 不走 greet
  assert.equal(result.stats.greeted, 0);
  assert.equal(result.stats.skippedByResumeStage, 1);
  assert.equal(llmEvaluator.evaluateCandidateCalled, 0,
    'C 命中后不应再调用原 LLM evaluator');

  // 不再点 BOSS 详情页「不合适」按钮
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 0);

  // 改为本地软跳过（markCandidateSkipped）把 lifecycle 推进到 skipped，堵住跨 run 反复读简历的 dedup 洞
  assert.equal(agentService.skipped.length, 1);
  assert.equal(agentService.skipped[0].bossEncryptGeekId, 'geek-1');
  assert.match(agentService.skipped[0].reason, /^resume_stage_C:/);

  // guard_status 标记
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.equal(agentService.guardUnsuitableCalls[0].bossEncryptGeekId, 'geek-1');
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^resume_stage_C:/);

  // 跳过事件
  const skipEvents = agentService.events.filter((e) => e.eventType === 'candidate_resume_stage_skipped');
  assert.equal(skipEvents.length, 1);
  assert.equal(skipEvents[0].payload.layer, 'C');
});

test('SourceLoopService C/D 都未命中 → 现有 LLM evaluator 仍走兜底', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' }
    ])
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    // C 配置但 resumeText 不含 "应届生"，不会命中
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] },
    // D 未配置
    aiFilterConfig: null
  });

  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good match', facts: {} }
  ]);
  llmEvaluator.evaluateCandidateCalled = 0;
  const orig = llmEvaluator.evaluateCandidate;
  llmEvaluator.evaluateCandidate = async function (...args) {
    llmEvaluator.evaluateCandidateCalled += 1;
    return orig.apply(this, args);
  };

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 402, jobKey: '测试岗位_cd_pass' });

  assert.equal(result.stats.greeted, 1);
  assert.equal(result.stats.skippedByResumeStage, 0);
  assert.equal(llmEvaluator.evaluateCandidateCalled, 1, 'C/D 未命中应走原兜底');

  // markCandidateUnfit 不应被调用
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 0);

  assert.equal(agentService.guardUnsuitableCalls.length, 0);
});

test('SourceLoopService C 命中本地软跳过(markCandidateSkipped)失败时不让 run 失败、仍标 guard_status', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三' }
    ])
  });
  bossCliRunner.scrollAndReadResumeDetail = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollAndReadResumeDetail', ...opts });
    return { ok: true, mode: 'canvas', fullText: '本人是 2026 届应届生', segments: 1, textLength: 20 };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });
  // 让本地软跳过抛错（模拟 DB 写失败），验证不阻塞 run、guard 仍生效
  agentService.markCandidateSkipped = async (payload) => {
    agentService.skipped.push(payload);
    throw new Error('db_write_failed');
  };

  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 403, jobKey: '测试岗位_cd_skip_fail' });

  // run 不应失败
  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByResumeStage, 1);

  // 不再点 BOSS 详情页「不合适」按钮
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 0);

  // guard_status 仍被标记（DB 护栏不依赖软跳过成功）
  assert.equal(agentService.guardUnsuitableCalls.length, 1);

  // 软跳过失败事件被记录
  const failEvents = agentService.events.filter((e) => e.eventType === 'candidate_skip_persist_failed');
  assert.equal(failEvents.length, 1);
});

test('SourceLoopService 首次发现的 C 命中候选人：upsertCandidate 必须先于 markGuardUnsuitable（防止 guard 静默失活）', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-fresh-1', name: '李新人' }
    ])
  });
  // C 命中：简历含"应届生"
  bossCliRunner.scrollAndReadResumeDetail = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollAndReadResumeDetail', ...opts });
    return { ok: true, mode: 'canvas', fullText: '本人是 2026 届应届生，本科', segments: 1, textLength: 30 };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '测试岗位',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-9K',
    jdText: '面点师岗位描述',
    customRequirement: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });

  // 关键：模拟"row 还不存在" —— markGuardUnsuitable 必须在 upsertCandidate 之后调用，
  // 否则 lookup 找不到 job_candidates 行，DB 护栏会静默失活。
  // 这里用 candidate row 是否已 upsert 来推断调用顺序。
  let candidateRowExists = false;
  const callOrder = [];
  agentService.upsertCandidate = async (payload) => {
    callOrder.push('upsertCandidate');
    candidateRowExists = true;
    agentService.candidates.push(payload);
    return { ok: true, personId: 1, candidateId: 99 };
  };
  agentService.markGuardUnsuitable = async (payload) => {
    callOrder.push('markGuardUnsuitable');
    agentService.guardUnsuitableCalls.push(payload);
    if (!candidateRowExists) {
      // 真实 SQL 行为：找不到行返回 { ok:false, updated:0 }，DB 护栏没生效
      return { ok: false, reason: 'candidate_not_found', updated: 0 };
    }
    return { ok: true, jobCandidateId: 99, updated: 1 };
  };

  const llmEvaluator = createMockLlmEvaluator();

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 404, jobKey: '测试岗位_cd_order' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByResumeStage, 1);

  // 顺序断言：upsertCandidate 必须先调用
  assert.deepEqual(callOrder, ['upsertCandidate', 'markGuardUnsuitable'],
    'upsertCandidate 必须先于 markGuardUnsuitable，否则首次发现的 C/D 命中候选人 DB 护栏会静默失活');

  // 既然按正确顺序调用，markGuardUnsuitable 应当成功 update（updated=1）
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
});

test('SourceLoopService upsertCandidate metadata includes age from candidate card', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-1', name: '张三', age: '32岁' }
    ])
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);

  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  await service.run({ runId: 200, jobKey: '测试岗位_abc' });

  assert.ok(agentService.candidates.length >= 1, 'should have upserted at least one candidate');
  const upserted = agentService.candidates[0];
  assert.equal(upserted.metadata.age, '32岁', 'metadata should contain age from candidate card');
});

test('SourceLoopService records portal push skipped when upload channel is not configured', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-skip', name: '跳过推送候选人' }])
  });
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    portalIngestPushService: {
      isEnabled: () => false,
      getDisabledReason: () => 'portal_ingest_push_config_missing',
      async pushGreetEvent() {
        throw new Error('should not push when disabled');
      }
    },
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 501, jobKey: '测试岗位_abc' });

  assert.equal(result.ok, true);
  const skipped = agentService.events.filter((event) => event.eventType === 'portal_ingest_push_skipped');
  assert.equal(skipped.length, 1);
  assert.match(skipped[0].message, /portal greet push skipped/);
  assert.equal(skipped[0].payload.reason, 'portal_ingest_push_config_missing');
  assert.equal(skipped[0].payload.bossEncryptGeekId, 'geek-skip');
});

test('SourceLoopService serializes Portal list-card pushes to avoid TLS burst failures', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-p1', name: '候选人1' },
      { geekId: 'geek-p2', name: '候选人2' },
      { geekId: 'geek-p3', name: '候选人3' },
      { geekId: 'geek-p4', name: '候选人4' }
    ])
  });
  const agentService = createMockAgentService();
  let active = 0;
  let maxActive = 0;
  const pushed = [];
  const portalIngestPushService = {
    isEnabled: () => true,
    async pushListCard(payload) {
      active += 1;
      maxActive = Math.max(maxActive, active);
      pushed.push({ id: payload.bossEncryptGeekId, sourceType: payload.candidateSourceType });
      await new Promise((resolve) => setTimeout(resolve, 5));
      active -= 1;
      return { ok: true, status: 200 };
    }
  };
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'greet', tier: 'A', reason: 'good', facts: {} }
    ]),
    portalIngestPushService,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    portalListCardPushIntervalMs: 1
  });

  const result = await service.run({ runId: 1901, jobKey: '测试岗位_abc' });
  assert.equal(result.ok, true);

  const deadline = Date.now() + 500;
  while (pushed.length < 4 && Date.now() < deadline) {
    await new Promise((resolve) => setTimeout(resolve, 10));
  }

  assert.deepEqual(pushed.map((item) => item.id), ['geek-p1', 'geek-p2', 'geek-p3', 'geek-p4']);
  assert.deepEqual(pushed.map((item) => item.sourceType), ['search', 'search', 'search', 'search']);
  assert.equal(maxActive, 1);
});

test('SourceLoopService records greet_sent with evidence and high confidence from button flip', async () => {
  // 证据分级:强证据(按钮翻转)→ confidence=high,payload 落 evidence/preClickText/
  // resultText 供事后与 BOSS 沟通权益对账。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-ev-high', name: '王五' }]),
    greetResults: [
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'button_flip', preClickText: '打招呼', resultText: '继续沟通' }
    ]
  });
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 301, jobKey: '测试岗位_evidence_high' });

  assert.equal(result.ok, true);
  const greetAction = agentService.actions.find((a) => a.actionType === 'greet_sent');
  assert.ok(greetAction);
  assert.equal(greetAction.payload.confidence, 'high');
  assert.equal(greetAction.payload.evidence, 'button_flip');
  assert.equal(greetAction.payload.preClickText, '打招呼');
  assert.equal(greetAction.payload.resultText, '继续沟通');
  const greetEvent = agentService.events.find((e) => e.eventType === 'greet_sent');
  assert.equal(greetEvent.payload.confidence, 'high');
});

test('SourceLoopService downgrades detail_closed greet evidence to low confidence', async () => {
  // 弱证据(只看到弹窗消失)→ confidence=low:照常记账(控量保守、防重复打扰),
  // 但首页"已替你打招呼"会剔除,避免本地计数虚高于 BOSS 沟通权益消耗。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-ev-low', name: '赵六' }]),
    greetResults: [
      { ok: true, greeted: true, alreadyChatting: false, evidence: 'detail_closed', preClickText: '打招呼', resultText: 'detail_closed_after_greet' }
    ]
  });
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 302, jobKey: '测试岗位_evidence_low' });

  assert.equal(result.ok, true);
  const greetAction = agentService.actions.find((a) => a.actionType === 'greet_sent');
  assert.ok(greetAction);
  assert.equal(greetAction.payload.confidence, 'low');
  assert.equal(greetAction.payload.evidence, 'detail_closed');
});

test('SourceLoopService marks state-recheck detail-closed confirmation as low confidence', async () => {
  // 二次确认兜底:点击后按钮态没翻,重新巡检只发现"弹窗不在了"——同样是弱证据,
  // greet_confirmed_by_state 事件与 greet_sent 流水都要带上 low 置信标记。
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-ev-recheck', name: '孙七' }]),
    greetResults: [
      { ok: false, greeted: false, alreadyChatting: false, reason: 'boss_recommend_greet_result_pending', resultText: '' }
    ]
  });
  // 点完 greet 后详情弹窗消失:二次确认只看得到 detailOpen=false。
  let greetClicked = false;
  const originalGreet = bossCliRunner.clickRecommendGreet;
  bossCliRunner.clickRecommendGreet = async (opts) => {
    greetClicked = true;
    return originalGreet(opts);
  };
  bossCliRunner.inspectRecommendState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectRecommendState', ...opts });
    return { ok: true, detailOpen: !greetClicked };
  };

  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 303, jobKey: '测试岗位_evidence_recheck' });

  assert.equal(result.ok, true);
  const confirmEvent = agentService.events.find((e) => e.eventType === 'greet_confirmed_by_state');
  assert.ok(confirmEvent);
  assert.equal(confirmEvent.payload.evidence, 'state_recheck_detail_closed');
  assert.equal(confirmEvent.payload.confidence, 'low');
  const greetAction = agentService.actions.find((a) => a.actionType === 'greet_sent');
  assert.ok(greetAction);
  assert.equal(greetAction.payload.confidence, 'low');
  assert.equal(greetAction.payload.evidence, 'state_recheck_detail_closed');
});

test('SourceLoopService refreshes the recommend page only when the batch is filled', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-batch-filled', name: '批次打满' }])
  });
  const agentService = createMockAgentService();
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'greet', tier: 'A', reason: 'good', facts: {} }
    ]),
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0
  });

  const result = await service.run({ runId: 994, jobKey: '测试岗位_batch_filled' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  // 批次打满 → 下一 tick 同岗续跑,起手 skipIfMatches 短路不会重新加载 —— 收尾刷新是
  // 下一段拿到新鲜推荐池的唯一机会;flag 同步透传给 dispatcher。
  assert.equal(result.stats.finalPageRefreshed, true, 'filled batch must refresh the recommend page at completion');
  const forceNavIndexes = bossCliRunner.calls
    .map((call, index) => (call.command === 'navigateTo' && call.force === true ? index : -1))
    .filter((index) => index >= 0);
  assert.ok(forceNavIndexes.length >= 1, 'filled batch completion must force-reload the recommend page');
  const dismissIndexes = bossCliRunner.calls
    .map((call, index) => (call.command === 'dismissBlockingOverlays' ? index : -1))
    .filter((index) => index >= 0);
  // 收尾 force 复位(hard reload,下载弹层高发触发点)后必须补一次清理,
  // 否则弹窗糊在屏幕上直到下个 run 的 after_bind。
  assert.ok(dismissIndexes.at(-1) > forceNavIndexes.at(-1), 'reset reload must be followed by an overlay sweep');
});

// ---- 推荐页归属守卫(页面被外部导航/人工占用)与 popup 连败熔断 ----
// 真实事故:客户手动使用自动化 Chrome 窗口(切去聊天/数据/职位发布页),BOSS SPA 下
// recommendFrame 仍挂在 DOM 且有布局,列表读取照常成功,只有坐标点击全部落空 ——
// 旧逻辑盲跑 popup_not_opened 直到 consecutiveSkipsLimit(单 run 连烧 18 名候选人)。

// 探针 + 页面状态机 mock:navigateTo 会把顶层 href 恢复到目标 URL(传 navigateLandsOn
// 可模拟 BOSS 把我们的导航重定向到别的落点,如备用推荐路由);
// hijackOnListRead 控制每次读列表后把页面"切走"(模拟人在持续操作窗口)。
function installTopPageStateMachine(bossCliRunner, { initialHref, hijackHref, hijackOnListReads = 0, navigateLandsOn = null }) {
  const state = { href: initialHref, listReads: 0 };
  bossCliRunner.inspectTopPageAuthState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectTopPageAuthState', ...opts });
    return {
      ok: true,
      blocked: false,
      reason: null,
      diagnostic: { href: state.href, title: 'BOSS直聘', onLogin: false, onSafe: false, readyState: 'complete' }
    };
  };
  const originalNavigateTo = bossCliRunner.navigateTo.bind(bossCliRunner);
  bossCliRunner.navigateTo = async (opts) => {
    state.href = navigateLandsOn || opts?.url || state.href;
    return originalNavigateTo(opts);
  };
  const originalInspectList = bossCliRunner.inspectRecommendList.bind(bossCliRunner);
  bossCliRunner.inspectRecommendList = async (opts) => {
    const result = await originalInspectList(opts);
    state.listReads += 1;
    if (state.listReads <= hijackOnListReads) {
      state.href = hijackHref;
    }
    return result;
  };
  return state;
}

test('SourceLoopService 顶层页面被外部导航切走时原地恢复推荐页并继续寻源', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-hijack-1', name: '被切走候选人' }])
  });
  // 只在第 1 次读完列表后被切走(模拟人短暂点了一下沟通页),恢复导航后不再被占用。
  installTopPageStateMachine(bossCliRunner, {
    initialHref: 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1',
    hijackHref: 'https://www.zhipin.com/web/chat/index',
    hijackOnListReads: 1
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 401, jobKey: '测试岗位_hijack_recover', bossAccountId: 7 });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1, 'candidate must still be greeted after in-place recovery');
  assert.equal(agentService.stops.length, 0);
  assert.ok(agentService.events.some((e) => e.eventType === 'source_loop_page_hijacked'));
  assert.ok(agentService.events.some((e) => e.eventType === 'source_loop_page_recovered'));
  // 恢复动作 = 导航回推荐页 + 重新选岗(初始 Phase 1d/2b 一次 + 恢复一次)。
  const navCalls = bossCliRunner.calls.filter((c) => c.command === 'navigateTo' && /\/web\/chat\/recommend/.test(c.url || ''));
  assert.ok(navCalls.length >= 2, 'recovery must re-navigate to the recommend page');
  assert.ok(bossCliRunner.calls.filter((c) => c.command === 'selectRecommendJob').length >= 2, 'recovery must re-select the target job');
  // canvas fillText hook 绑在旧 document 上,恢复重导航后必须重装(初始一次+恢复一次),
  // 否则恢复后简历读取退化为 DOM fallback,LLM 只剩卡片文本可判。
  assert.ok(
    bossCliRunner.calls.filter((c) => c.command === 'setupResumeCanvasCapture').length >= 2,
    'recovery must reinstall the resume canvas capture hook'
  );
});

test('SourceLoopService 认可 /web/boss/recommend 备用推荐路由,不误判为页面被切走', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-alt-route-1', name: '备用路由候选人' }])
  });
  // 模拟 BOSS 把我们对 /web/chat/recommend 的导航重定向到合法备用路由:
  // 整个 run 顶层 href 都停在 /web/boss/recommend,守卫必须视为归属完好。
  installTopPageStateMachine(bossCliRunner, {
    initialHref: 'https://www.zhipin.com/web/boss/recommend?jobid=enc-job-1',
    hijackHref: 'unused',
    hijackOnListReads: 0,
    navigateLandsOn: 'https://www.zhipin.com/web/boss/recommend?jobid=enc-job-1'
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 404, jobKey: '测试岗位_alt_route', bossAccountId: 7 });

  assert.equal(result.ok, true);
  assert.equal(result.stats.greeted, 1);
  assert.equal(agentService.stops.length, 0);
  assert.equal(
    agentService.events.some((e) => e.eventType === 'source_loop_page_hijacked'),
    false,
    'the alternate recommend route must not be treated as a hijack'
  );
});

test('isRecommendPageUrl 认全两个推荐路由且不被 query 内容误杀', () => {
  const { isRecommendPageUrl } = require('../src/services/source-loop-pure');
  assert.equal(isRecommendPageUrl('https://www.zhipin.com/web/chat/recommend?jobid=abc'), true);
  assert.equal(isRecommendPageUrl('https://www.zhipin.com/web/boss/recommend?jobid=abc'), true);
  // jobid 是随机 encrypt 串,可能偶发包含 "safe"/"verify" 子串 —— 不得因 query 内容误判。
  assert.equal(isRecommendPageUrl('https://www.zhipin.com/web/chat/recommend?jobid=0aSaFe9x'), true);
  // 非推荐页 / 安全验证页 / 非 BOSS 域名 / 垃圾输入一律拒绝。
  assert.equal(isRecommendPageUrl('https://www.zhipin.com/web/chat/index'), false);
  assert.equal(isRecommendPageUrl('https://www.zhipin.com/web/common/security_check'), false);
  assert.equal(isRecommendPageUrl('https://evil.com/web/chat/recommend'), false);
  assert.equal(isRecommendPageUrl(''), false);
  assert.equal(isRecommendPageUrl('about:blank'), false);
});

test('SourceLoopService 页面被持续人工占用时第二次即软停且不锁账号不烧候选人', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([{ geekId: 'geek-hijack-2', name: '不应被处理' }])
  });
  // 每次读完列表都被切走:恢复一次后再次发现被占用 → 软停。
  installTopPageStateMachine(bossCliRunner, {
    initialHref: 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1',
    hijackHref: 'https://www.zhipin.com/web/chat/data-recruit',
    hijackOnListReads: Number.MAX_SAFE_INTEGER
  });

  const gates = [];
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([{ action: 'greet', tier: 'A', reason: 'good', facts: {} }]);
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { async openHardGate(payload) { gates.push(payload); return { ok: true }; } },
    targetCount: 1,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({ runId: 402, jobKey: '测试岗位_hijack_softstop', bossAccountId: 7 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_page_hijacked');
  assert.equal(result.stats.softStopped, true);
  assert.equal(agentService.stops.length, 1, 'must soft-stop via stopRun');
  assert.equal(agentService.stops[0].message, 'source_page_hijacked');
  assert.equal(gates.length, 0, 'human page takeover must never open the account hard gate');
  const softStopEvent = agentService.events.find((e) => e.eventType === 'source_loop_page_hijack_soft_stopped');
  assert.ok(softStopEvent);
  assert.equal(softStopEvent.payload.hijackCount, 2);
  // 页面被占用期间不得点击任何候选人卡片(盲跑就是旧事故的根源)。
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'scrollCardIntoView'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickAtCoords'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickRecommendGreet'), false);
});

test('SourceLoopService 页面归属正常但 detail 连续打不开达到阈值时软停而非烧满 consecutiveSkipsLimit', async () => {
  const bossCliRunner = createMockBossCliRunner({
    listResult: makeCandidateList([
      { geekId: 'geek-po-1', name: '打不开一' },
      { geekId: 'geek-po-2', name: '打不开二' },
      { geekId: 'geek-po-3', name: '打不开三' },
      { geekId: 'geek-po-4', name: '打不开四' },
      { geekId: 'geek-po-5', name: '不应处理五' },
      { geekId: 'geek-po-6', name: '不应处理六' }
    ])
  });
  // 页面始终在推荐页(归属完好),但点击后详情永远不出现。
  installTopPageStateMachine(bossCliRunner, {
    initialHref: 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1',
    hijackHref: 'unused',
    hijackOnListReads: 0
  });
  bossCliRunner.clickAtCoords = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickAtCoords', ...opts });
    return { ok: true };
  };

  const gates = [];
  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} },
    { action: 'greet', tier: 'A', reason: 'good', facts: {} }
  ]);
  let fakeNow = 0;
  const service = createSourceLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    accountSafetyService: { async openHardGate(payload) { gates.push(payload); return { ok: true }; } },
    targetCount: 6,
    candidateDelayMin: 0,
    candidateDelayMax: 0,
    sleep: async (ms) => { fakeNow += Number(ms) || 0; },
    now: () => fakeNow
  });

  const result = await service.run({ runId: 403, jobKey: '测试岗位_popup_streak', bossAccountId: 7 });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'source_popup_open_uncertain');
  assert.equal(result.stats.softStopped, true);
  // 连败熔断必须在第 4 个候选人后触发,而不是烧满 consecutiveSkipsLimit(25)。
  assert.equal(result.stats.totalEvaluated, 4);
  assert.equal(agentService.stops.length, 1);
  assert.equal(agentService.stops[0].message, 'source_popup_open_uncertain');
  assert.equal(gates.length, 0, 'popup open streak must never open the account hard gate');
  const softStopEvent = agentService.events.find((e) => e.eventType === 'source_loop_popup_open_soft_stopped');
  assert.ok(softStopEvent);
  assert.equal(softStopEvent.payload.popupNotOpenedStreak, 4);
  // popup_not_opened 事件携带顶层 href 诊断:页面归属完好时应看到推荐页 URL。
  const popupError = agentService.events.find((e) => e.eventType === 'source_loop_error' && /popup did not open/.test(e.message));
  assert.ok(popupError);
  assert.match(String(popupError.payload.topHref), /\/web\/chat\/recommend/);
  assert.ok(Number.isFinite(popupError.payload.lastClickX), 'popup_not_opened must record the last click point');
});
