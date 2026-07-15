const test = require('node:test');
const assert = require('node:assert/strict');

const {
  FollowupLoopService,
  parseChatDecision,
  extractJobNameShort,
  normalizeContactValue,
  interactionTypesToRequiredInfo,
  buildHumanizedInteractionDelay,
  evaluateRecommendFilters
} = require('../src/services/followup-loop-service');
const {
  buildChatPanelSourceProfile,
  buildFollowupCandidateMetadata,
  detectHardRejectedCandidateCondition
} = require('../src/services/followup-loop-pure');


const immediateSleep = async () => {};

function createFollowupLoopService(options) {
  return new FollowupLoopService({ sleep: immediateSleep, ...options });
}

function exposeLoadedChatThreads(bossCliRunner, encryptUids) {
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: encryptUids.map((encryptUid, index) => ({
        index,
        encryptUid,
        unreadCount: 0
      }))
    };
  };
}

test('buildHumanizedInteractionDelay keeps zero-delay tests fast and adds non-uniform pauses in production ranges', () => {
  assert.equal(buildHumanizedInteractionDelay({ min: 0, max: 0, random: () => 0.5 }), 0);

  const short = buildHumanizedInteractionDelay({
    min: 600,
    max: 1800,
    random: () => 0.01
  });
  const long = buildHumanizedInteractionDelay({
    min: 600,
    max: 1800,
    random: () => 0.99
  });

  assert.ok(short >= 600 && short <= 5400, 'delay should stay bounded');
  assert.ok(long >= 600 && long <= 5400, 'delay should stay bounded');
  assert.notEqual(short, long, 'delay should not collapse to a fixed or uniform midpoint');
  assert.ok(long > 1800, 'high random draws should allow occasional longer human pauses');
});
test('detectHardRejectedCandidateCondition distinguishes summer-job intent from negation', () => {
  const jobContext = {
    enterpriseKnowledge: '不招短期。不招暑假工。不招学生工。',
    replyRulePrompt: '如果她说暑假工或者短期工，通通回复：“不好意思，不太合适。”'
  };

  assert.equal(detectHardRejectedCandidateCondition({
    jobContext,
    messages: [{ from: '候选人', text: '我不是暑假工，想长期做' }]
  }), null);

  const result = detectHardRejectedCandidateCondition({
    jobContext,
    messages: [{ from: '候选人', text: '不是说可以要暑假工吗？给个机会吧' }]
  });
  assert.ok(result);
  assert.match(result.replyText, /不太合适/);
});

test('chat panel metadata separates communicated job from expected position fields', () => {
  const resumePanel = {
    name: '朱俊',
    city: '重庆',
    communicatedJobName: '销售专员',
    jobChatting: '销售专员',
    expectedCity: '重庆',
    expectedPosition: '大客户代表',
    expectedSalary: '7-12K',
    expect: '重庆 7-12K'
  };

  const sourceProfile = buildChatPanelSourceProfile(resumePanel);
  assert.equal(sourceProfile.city, '重庆');
  assert.equal(sourceProfile.expectedPosition, '大客户代表');
  assert.equal(sourceProfile.salary, '7-12K');
  assert.equal(sourceProfile.communicatedJobName, '销售专员');

  const metadata = buildFollowupCandidateMetadata({
    existing: null,
    resumePanel,
    resumeProfile: null
  });
  assert.equal(metadata.resumePanel.communicatedJobName, '销售专员');
  assert.equal(metadata.resumePanel.expectedPosition, '大客户代表');
});


function createMockBossCliRunner({
  visibleThreads = [],
  threadStates = {},
  attachmentStates = {},
  resumeRequestStates = {},
  consentStateMap = {},
  contactConsentStateMap = {},
  contactConsentAcceptResults = {},
  messageResults = {},
  resumePanels = {},
  previewMeta = {},
  downloadResults = {},
  contactExchangeStates = {},
  exchangedContactValues = {},
  bindResult = { ok: true, session: { targetId: 'tab-1' } },
  inspectResult = { ok: true, currentUrl: 'https://www.zhipin.com/web/chat/index' }
} = {}) {
  const calls = [];
  let lastClickedDataId = '';
  let visibleThreadsIndex = 0;
  const resumeRequestStateQueues = new Map(
    Object.entries(resumeRequestStates).map(([key, value]) => [key, Array.isArray(value) ? value.slice() : value])
  );

  return {
    calls,
    async bindTarget(opts) {
      calls.push({ command: 'bindTarget', ...opts });
      return bindResult;
    },
    async inspectTarget(opts) {
      calls.push({ command: 'inspectTarget', ...opts });
      return inspectResult;
    },
    async dismissBlockingOverlays(opts) {
      calls.push({ command: 'dismissBlockingOverlays', ...opts });
      return { ok: true, dismissedCount: 0, dismissed: [] };
    },
    async navigateTo(opts) {
      calls.push({ command: 'navigateTo', ...opts });
      return { ok: true, url: opts.url };
    },
    async selectChatJobFilter(opts) {
      calls.push({ command: 'selectChatJobFilter', ...opts });
      return { ok: true, selected: opts.jobName };
    },
    async selectChatUnreadFilter(opts) {
      calls.push({ command: 'selectChatUnreadFilter', ...opts });
      return { ok: true, alreadyActive: false };
    },
    async selectChatAllFilter(opts) {
      calls.push({ command: 'selectChatAllFilter', ...opts });
      return { ok: true, selected: 'all' };
    },
    async scrollChatListToUid(opts) {
      calls.push({ command: 'scrollChatListToUid', ...opts });
      return { ok: true, found: true };
    },
    async inspectVisibleChatList(opts) {
      calls.push({ command: 'inspectVisibleChatList', ...opts });
      if (typeof visibleThreads === 'function') {
        const result = visibleThreads({ callIndex: visibleThreadsIndex++, opts });
        const threads = Array.isArray(result?.threads) ? result.threads : [];
        return { ok: true, total: threads.length, ...result };
      }
      if (Array.isArray(visibleThreads) && visibleThreads.length > 0 && Array.isArray(visibleThreads[0])) {
        const threads = visibleThreads[Math.min(visibleThreadsIndex, visibleThreads.length - 1)] || [];
        visibleThreadsIndex += 1;
        return { ok: true, threads, total: threads.length };
      }
      visibleThreadsIndex += 1;
      return { ok: true, threads: visibleThreads, total: visibleThreads.length };
    },
    async clickChatRow(opts) {
      calls.push({ command: 'clickChatRow', ...opts });
      lastClickedDataId = opts.dataId || `idx-${opts.index}`;
      return { ok: true, clicked: true, name: '', dataId: opts.dataId };
    },
    async openChatThread(opts) {
      calls.push({ command: 'openChatThread', ...opts });
      lastClickedDataId = opts.uid || lastClickedDataId;
      return { ok: true, opened: true, uid: opts.uid };
    },
    async inspectChatThreadState(opts) {
      calls.push({ command: 'inspectChatThreadState', ...opts });
      return threadStates[lastClickedDataId] || {
        ok: true,
        threadOpen: Boolean(lastClickedDataId),
        activeUid: lastClickedDataId
      };
    },
    async inspectAttachmentState(opts) {
      calls.push({ command: 'inspectAttachmentState', ...opts });
      return attachmentStates[lastClickedDataId] || { ok: true, present: false, buttonEnabled: false, buttonDisabled: true };
    },
    async listMessages(opts) {
      calls.push({ command: 'listMessages', ...opts });
      return messageResults[lastClickedDataId] || { ok: true, messages: [] };
    },
    async readOpenThreadMessages(opts) {
      calls.push({ command: 'readOpenThreadMessages', ...opts });
      return messageResults[lastClickedDataId] || { ok: true, messages: [] };
    },
    async getResumePanel(opts) {
      calls.push({ command: 'getResumePanel', ...opts });
      return resumePanels[lastClickedDataId] || {
        ok: true,
        resume: {
          name: '默认候选人',
          gender: '',
          age: '',
          experience: '',
          degree: '',
          activeTime: '',
          workHistory: [],
          education: [],
          jobChatting: '',
          expect: ''
        }
      };
    },
    async sendChatMessage(opts) {
      calls.push({ command: 'sendChatMessage', ...opts });
      return { ok: true, sent: true, verified: true };
    },
    async sendChatImage(opts) {
      calls.push({ command: 'sendChatImage', ...opts });
      return { ok: true, sent: true, clickedSend: true, verified: true };
    },
    async clickRequestResume(opts) {
      calls.push({ command: 'clickRequestResume', ...opts });
      return { ok: true, requested: true, confirmed: true };
    },
    async inspectResumeRequestState(opts) {
      calls.push({ command: 'inspectResumeRequestState', ...opts });
      const state = resumeRequestStateQueues.get(lastClickedDataId);
      if (Array.isArray(state)) {
        const next = state.length > 1 ? state.shift() : state[0];
        return next;
      }
      return state || { ok: true, found: true, enabled: true, disabled: false, hintText: '' };
    },
    async getResumePreviewMeta(opts) {
      calls.push({ command: 'getResumePreviewMeta', ...opts });
      return previewMeta[opts.runId] || { ok: true, encryptResumeId: 'resume-123' };
    },
    async resumeDownload(opts) {
      calls.push({ command: 'resumeDownload', ...opts });
      return downloadResults[opts.runId] || { ok: true, fileName: 'test.pdf', sha256: 'abc123' };
    },
    async closeResumeDetail(opts) {
      calls.push({ command: 'closeResumeDetail', ...opts });
      return { ok: true };
    },
    async bringToFront(opts) {
      calls.push({ command: 'bringToFront', ...opts });
      return { ok: true };
    },
    async inspectResumeConsentState(opts) {
      calls.push({ command: 'inspectResumeConsentState', ...opts });
      const consentStates = consentStateMap || {};
      return consentStates[lastClickedDataId] || { ok: true, consentPending: false, source: null };
    },
    async acceptResumeConsent(opts) {
      calls.push({ command: 'acceptResumeConsent', ...opts });
      return { ok: true, accepted: true, source: 'notice_bar', attachmentAppeared: true };
    },
    async inspectContactRequestConsentState(opts) {
      calls.push({ command: 'inspectContactRequestConsentState', ...opts });
      const states = contactConsentStateMap || {};
      return states[lastClickedDataId] || { ok: true, consentPending: false, source: null };
    },
    async acceptContactRequestConsent(opts) {
      calls.push({ command: 'acceptContactRequestConsent', ...opts });
      const results = contactConsentAcceptResults || {};
      return results[lastClickedDataId] || {
        ok: true,
        accepted: true,
        source: 'notice_bar',
        contactType: 'phone',
        exchangeCollected: true
      };
    },
    async inspectContactExchangeState(opts) {
      calls.push({ command: 'inspectContactExchangeState', ...opts });
      const byDataId = contactExchangeStates || {};
      return byDataId[lastClickedDataId] || {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      };
    },
    async inspectExchangedContactValue(opts) {
      calls.push({ command: 'inspectExchangedContactValue', ...opts });
      const byDataId = exchangedContactValues || {};
      return byDataId[`${lastClickedDataId}:${opts.contactType}`] || { ok: false, value: '', reason: 'not_found' };
    },
    async markCandidateUnfit(opts) {
      calls.push({ command: 'markCandidateUnfit', ...opts });
      return { ok: true, clicked: true, context: opts.context, verified: null };
    }
  };
}

function createMockAgentService() {
  const events = [];
  const messages = [];
  const actions = [];
  const attachments = [];
  const completions = [];
  const failures = [];
  const contactUpdates = [];
  const sightings = [];
  const recoveryAttempts = [];
  const recoveryFinishes = [];
  const recoveryListCalls = [];
  const contactRecoveryAttempts = [];
  const contactRecoveryFinishes = [];

  const guardUnsuitableCalls = [];
  return {
    events, messages, actions, attachments, completions, failures, contactUpdates, sightings,
    recoveryAttempts, recoveryFinishes, recoveryListCalls, contactRecoveryAttempts, contactRecoveryFinishes,
    resumeRecoveryCandidates: [],
    contactRecoveryCandidates: [],
    guardUnsuitableCalls,
    candidateUpserts: [],
    existingCandidatePersistence: null,
    storedContactsByGeekId: {},
    storedCandidateContactsById: {},
    storedCandidateContactsByGeekJob: {},
    async findPersonContactByGeekId({ bossEncryptGeekId }) {
      return this.storedContactsByGeekId[bossEncryptGeekId] || null;
    },
    async findJobCandidateContact({ candidateId, bossEncryptGeekId, jobKey }) {
      return this.storedCandidateContactsById[candidateId]
        || this.storedCandidateContactsByGeekJob[`${jobKey || ''}:${bossEncryptGeekId}`]
        || null;
    },
    async recordPersonContact(payload) {
      contactUpdates.push(payload);
      return { ok: true, personId: 50, phone: payload.phone, wechat: payload.wechat };
    },
    async markGuardUnsuitable(payload) {
      guardUnsuitableCalls.push(payload);
      return { ok: true, jobCandidateId: payload.jobCandidateId || 100, updated: 1 };
    },
    async getJobAutomationContext(jobKey) {
      return {
        jobName: '面点师傅（B0038011）',
        bossEncryptJobId: 'enc-job-1',
        city: '重庆',
        salary: '8-10K',
        jdText: '负责门店面点制作与出品。',
        customRequirement: null,
        recommendFilters: null
      };
    },
    async upsertCandidate(payload) {
      this.candidateUpserts.push(payload);
      return { ok: true, candidateId: 100, personId: 50 };
    },
    async recordCandidateSighting(payload) {
      sightings.push(payload);
      return { ok: true, sightingId: sightings.length };
    },
    async recordRunEvent(payload) {
      events.push(payload);
      return { ok: true };
    },
    async recordMessage(payload) {
      messages.push(payload);
      return { ok: true, messageId: messages.length };
    },
    async recordAction(payload) {
      actions.push(payload);
      return { ok: true, actionId: actions.length };
    },
    async recordAttachment(payload) {
      attachments.push(payload);
      return { ok: true, attachmentId: payload.attachmentId || attachments.length };
    },
    async listResumeRecoveryCandidates(options = {}) {
      recoveryListCalls.push(options);
      const loadedEncryptUids = Array.isArray(options.loadedEncryptUids)
        ? new Set(options.loadedEncryptUids)
        : null;
      const candidates = loadedEncryptUids
        ? this.resumeRecoveryCandidates.filter((candidate) => loadedEncryptUids.has(candidate.encryptUid))
        : this.resumeRecoveryCandidates;
      return options.limit == null ? candidates : candidates.slice(0, options.limit);
    },
    async beginResumeRecoveryAttempt(payload) {
      recoveryAttempts.push(payload);
      return { ok: true, attemptCount: recoveryAttempts.length, nextAttemptAt: '2026-07-14T09:00:00.000Z' };
    },
    async finishResumeRecoveryAttempt(payload) {
      recoveryFinishes.push(payload);
      return { ok: true };
    },
    async listContactRecoveryCandidates() {
      return this.contactRecoveryCandidates;
    },
    async beginContactRecoveryAttempts(payload) {
      contactRecoveryAttempts.push(payload);
      return { ok: true };
    },
    async finishContactRecoveryAttempt(payload) {
      contactRecoveryFinishes.push(payload);
      return { ok: true };
    },
    async hasDownloadedAttachment() {
      return false;
    },
    async getFollowupDecision(candidateId) {
      return { candidateId, allowed: true, reason: 'eligible', cooldownRemainingMinutes: 0, recommendedAction: 'resume_request' };
    },
    async findLatestCandidateByGeekId() {
      return { id: 100 };
    },
    async getCandidatePersistence() {
      return this.existingCandidatePersistence;
    },
    async completeRun(payload) {
      completions.push(payload);
      return { ok: true, status: 'completed' };
    },
    async failRun(payload) {
      failures.push(payload);
      return { ok: true, status: 'failed' };
    }
  };
}

function createMockLlmEvaluator(decisions = []) {
  let index = 0;
  return {
    async chat() {
      const decision = decisions[index++] || { action: 'skip', reason: 'default' };
      return JSON.stringify(decision);
    }
  };
}

test('FollowupLoopService dismisses safe overlays again after chat navigation', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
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
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 290,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    mode: 'inbox_drain'
  });

  assert.equal(result.ok, true);
  const commands = bossCliRunner.calls.map((call) => call.command);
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

test('FollowupLoopService closes a refresh overlay before clicking the next chat thread', async () => {
  let overlayVisible = false;
  const thread = { name: '张三', dataId: '123-0', index: 0, hasUnread: true };
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: ({ callIndex }) => {
      if (callIndex >= 1) overlayVisible = true;
      return { threads: [thread] };
    },
    messageResults: {
      '123-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] }
    }
  });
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
  const originalClick = bossCliRunner.clickChatRow.bind(bossCliRunner);
  bossCliRunner.clickChatRow = async (opts) => {
    assert.equal(overlayVisible, false, 'refresh overlay must be closed before chat row click');
    return originalClick(opts);
  };
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'test' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 291, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.processed, 1);
  assert.ok(agentService.events.some((event) => (
    event.eventType === 'boss_overlay_dismissed'
    && event.payload.phase === 'before_thread_interaction'
  )));
});

test('FollowupLoopService stops before a chat click when overlay removal cannot be verified', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '不应点击', dataId: 'stuck-0', index: 0, hasUnread: true }]
  });
  let dismissCount = 0;
  bossCliRunner.dismissBlockingOverlays = async (opts) => {
    bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
    dismissCount += 1;
    if (dismissCount >= 4) throw new Error('boss_dismiss_blocking_overlay_unverified');
    return { ok: true, dismissedCount: 0, dismissed: [] };
  };
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 292, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'followup_blocking_overlay_close_uncertain');
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'clickChatRow').length, 0);
  assert.equal(agentService.failures.length, 1);
});

test('FollowupLoopService stops and persists the fingerprint when an unknown overlay blocks the page', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '不应点击', dataId: 'unknown-0', index: 0, hasUnread: true }]
  });
  const unknownOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: { tagName: 'div', className: 'campaign-sheet' }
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
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 293, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'followup_blocking_overlay_close_uncertain');
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'clickChatRow').length, 0);
  assert.equal(agentService.failures.length, 1);
  const event = agentService.events.find((item) => item.eventType === 'followup_loop_overlay_close_stopped');
  assert.ok(event, 'unknown overlay must stop the followup run with an event');
  assert.equal(event.payload.overlayError, 'boss_blocking_overlay_unknown');
  assert.deepEqual(event.payload.overlayDiagnostic, unknownOverlay);
});

test('FollowupLoopService executes correct workflow: navigate, filter job, filter unread, click row', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好，我对这个岗位感兴趣', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '您好！欢迎了解岗位', reason: 'interested' }
  ]);
  const sleeps = [];

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0,
    sleep: async (ms) => { sleeps.push(ms); }
  });

  const result = await service.run({ runId: 300, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.processed, 1);
  assert.equal(result.stats.replied, 1);
  assert.equal(result.stats.resumeRequested, 1);

  const commandOrder = bossCliRunner.calls.map((c) => c.command);
  assert.equal(commandOrder[0], 'bindTarget');
  assert.equal(commandOrder[1], 'bringToFront');
  assert.equal(commandOrder[2], 'dismissBlockingOverlays');
  assert.equal(commandOrder[3], 'navigateTo');
  assert.equal(commandOrder[4], 'dismissBlockingOverlays');
  assert.equal(commandOrder[5], 'selectChatJobFilter');
  assert.equal(commandOrder[6], 'dismissBlockingOverlays');
  assert.equal(commandOrder[7], 'selectChatUnreadFilter');
  // Phase 5: tries inspectFullChatDataSources (fails), falls back to inspectVisibleChatList to build queue
  // Phase 6: for each queued thread, inspectVisibleChatList again to find current index, then clickChatRow
  const inspectCalls = commandOrder.filter((c) => c === 'inspectVisibleChatList');
  assert.ok(inspectCalls.length >= 1, 'should call inspectVisibleChatList at least once');
  const clickIdx = commandOrder.indexOf('clickChatRow');
  assert.ok(clickIdx > 0, 'should call clickChatRow');
  const afterClick = commandOrder.slice(clickIdx + 1);
  assert.ok(afterClick.includes('inspectChatThreadState'), 'should inspect thread state after click');
  assert.ok(afterClick.includes('inspectResumeConsentState'), 'should check consent after click');
  assert.ok(afterClick.includes('inspectAttachmentState'), 'should check attachment after click');
  assert.ok(afterClick.includes('readOpenThreadMessages'), 'should read messages after click');

  const jobFilterCall = bossCliRunner.calls.find((c) => c.command === 'selectChatJobFilter');
  assert.equal(jobFilterCall.jobName, '面点师傅');
  assert.equal(jobFilterCall.jobId, 'enc-job-1');

  const clickCall = bossCliRunner.calls.find((c) => c.command === 'clickChatRow');
  assert.equal(clickCall.dataId, '123-0');
  assert.equal(clickCall.index, 0);
  assert.deepStrictEqual(
    sleeps.filter((ms) => ms > 0),
    [],
    `zero-delay tests should not run positive humanized sleeps unless explicitly enabled, got ${sleeps}`
  );
});

test('inbox_drain 跳过 per-job filter,按 encryptJobId 路由到正确 jobContext', async () => {
  // 设计契约:drain 沟通页不切 per-job filter,只切未读 filter。dataSources 上每条
  // thread 的 encryptJobId 在 dispatcher 注入的 inboxDrainContext.jobsByEncryptId
  // 里查 jobKey,jobContextByJobKey 里查 jobContext —— per-thread 用正确的 job 上下文。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan' }
    ],
    messageResults: {
      '123-0': { ok: true, messages: [{ from: '张三', type: 'text', text: 'hi', time: '10:00' }] }
    },
    threadStates: {
      '123-0': { ok: true, threadOpen: true, activeUid: 'uid-zhangsan', encryptUid: 'uid-zhangsan' }
    }
  });
  // 注入 inspectFullChatDataSources 暴露 encryptJobId
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-zhangsan',
        uniqueId: '123-0',
        name: '张三',
        jobName: '面点师傅',
        encryptJobId: 'enc-job-1',
        lastTs: 1700000000000,
        lastMsgId: 'msg-zhangsan-1',
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  const originalRecordCandidateSighting = agentService.recordCandidateSighting.bind(agentService);
  agentService.recordCandidateSighting = async (payload) => {
    if (payload.routeStatus === 'pending' || payload.routeStatus === 'job_matched') {
      assert.equal(
        bossCliRunner.calls.some((c) => c.command === 'clickChatRow'),
        false,
        'thread snapshot sighting must be persisted before any click can clear the red dot'
      );
    }
    return originalRecordCandidateSighting(payload);
  };
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '收到', reason: 'drain' }
  ]);
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const matchedJobContext = {
    jobKey: 'job_face_master',
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-10K',
    jdText: '负责门店面点。',
    customRequirement: null,
    recommendFilters: null
  };
  const inboxDrainContext = {
    jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
    jobContextByJobKey: new Map([['job_face_master', matchedJobContext]])
  };

  const result = await service.run({
    runId: 999,
    jobKey: 'owner_job_key',  // owner only,真实 jobKey 从 cache 取
    mode: 'inbox_drain',
    inboxDrainContext
  });

  assert.equal(result.ok, true);
  // per-job filter 必须**不被调** —— drain 跨 job,不能 pin 单一 filter
  const jobFilterCalls = bossCliRunner.calls.filter((c) => c.command === 'selectChatJobFilter');
  assert.equal(jobFilterCalls.length, 0, 'inbox_drain 不应调用 selectChatJobFilter');
  // unread filter **必须**调 —— BOSS "全部" tab dataSources 只装时间最新 100 条,大量 unread
  // 散在后面读不到。点未读 tab 才能让 dataSources 切到全 unread(实证 run 401:badge=406 但
  // 全部 tab dataSources 里只 1 条 newMsgCount>0)。之前担心的"点击触发异步重载"实测
  // (<32ms 同步切换)并不存在。
  const unreadFilterCalls = bossCliRunner.calls.filter((c) => c.command === 'selectChatUnreadFilter');
  assert.equal(unreadFilterCalls.length, 1, 'drain 必须点未读 tab 才能让 dataSources 切到全 unread');
  // bindTarget jobId 应为 null,避免 CDP session pin 到 owner job
  const bindCall = bossCliRunner.calls.find((c) => c.command === 'bindTarget');
  assert.equal(bindCall.jobId, null, 'drain 模式 bindTarget 不传 jobId');
  // candidate upsert 必须用 cache 解析出的 effectiveJobKey,而非 owner jobKey
  assert.ok(agentService.candidateUpserts.length >= 1);
  assert.equal(agentService.candidateUpserts[0].jobKey, 'job_face_master',
    'candidate 必须落到 encryptJobId 解析出的 jobKey,不是 owner jobKey');
  assert.ok(agentService.sightings.some((s) => s.routeStatus === 'candidate_created' && s.jobCandidateId === 100),
    'successful drain should link the sighting to the created candidate');
  assert.ok(agentService.sightings.some((s) => s.routeStatus === 'message_synced' && s.jobCandidateId === 100),
    'successful message sync should advance the sighting status');
  const candidateCreatedSighting = agentService.sightings.find((s) => s.routeStatus === 'candidate_created');
  assert.equal(candidateCreatedSighting.lastMsgId, 'msg-zhangsan-1',
    'candidate_created must update the original pre-click sighting key, not a visible-list-only row');
  assert.equal(candidateCreatedSighting.lastTs, 1700000000000,
    'candidate_created must retain the original dataSources timestamp');
});

test('inbox_drain thread_not_open 时切回全部并按 uid 重开会话', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan', encryptJobId: 'enc-job-1' }
    ],
    threadStates: {
      '123-0': { ok: true, threadOpen: false, activeUid: '', encryptUid: '' },
      'uid-zhangsan': { ok: true, threadOpen: true, activeUid: 'uid-zhangsan', encryptUid: 'uid-zhangsan' }
    },
    messageResults: {
      'uid-zhangsan': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-zhangsan',
        uniqueId: '123-0',
        name: '张三',
        jobName: '面点师傅',
        encryptJobId: 'enc-job-1',
        lastTs: 1700000000000,
        lastMsgId: 'msg-zhangsan-1',
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });
  const matchedJobContext = {
    jobKey: 'job_face_master',
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-10K',
    jdText: '负责门店面点。',
    customRequirement: null,
    recommendFilters: null
  };
  const result = await service.run({
    runId: 1001,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', matchedJobContext]])
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0);
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'selectChatAllFilter'), 'should leave unread tab before recovery click');
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'openChatThread' && c.uid === 'uid-zhangsan'));
  const unreadFilterCalls = bossCliRunner.calls.filter((c) => c.command === 'selectChatUnreadFilter');
  assert.equal(unreadFilterCalls.length, 2, '恢复后必须切回未读,避免剩余 frozen queue 在全部 tab 上定位');
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_thread_open_recovered'));
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_loop_unread_filter_restored'));
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_thread_state_unavailable'), false);
});

test('inbox_drain uid_mismatch 时也按 uid 重开并还原未读筛选', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan', encryptJobId: 'enc-job-1' }
    ],
    threadStates: {
      '123-0': { ok: true, threadOpen: true, activeUid: 'uid-other', encryptUid: 'uid-other' },
      'uid-zhangsan': { ok: true, threadOpen: true, activeUid: 'uid-zhangsan', encryptUid: 'uid-zhangsan' }
    },
    messageResults: {
      'uid-zhangsan': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-zhangsan',
        uniqueId: '123-0',
        name: '张三',
        jobName: '面点师傅',
        encryptJobId: 'enc-job-1',
        lastTs: 1700000000000,
        lastMsgId: 'msg-zhangsan-1',
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });
  const matchedJobContext = {
    jobKey: 'job_face_master',
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-10K',
    jdText: '负责门店面点。',
    customRequirement: null,
    recommendFilters: null
  };
  const result = await service.run({
    runId: 1002,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', matchedJobContext]])
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0);
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'selectChatAllFilter'));
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'openChatThread' && c.uid === 'uid-zhangsan'));
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'selectChatUnreadFilter').length, 2);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_thread_open_recovered'));
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_loop_warning' && /thread switch mismatch/.test(e.message || '')), false);
});

async function runStuckInboxDrainThread({ runId, refreshResult, unknownOverlayAfterRefresh = null }) {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan', encryptJobId: 'enc-job-1' }
    ]
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-zhangsan',
        uniqueId: '123-0',
        name: '张三',
        jobName: '面点师傅',
        encryptJobId: 'enc-job-1',
        lastTs: 1700000000000,
        lastMsgId: 'msg-zhangsan-1',
        unreadCount: 1
      }]
    };
  };

  let activeUid = 'uid-stuck';
  let forceReloaded = false;
  bossCliRunner.navigateTo = async (opts) => {
    bossCliRunner.calls.push({ command: 'navigateTo', ...opts });
    if (!opts.force) return { ok: true, url: opts.url, readyOk: true };
    forceReloaded = true;
    return refreshResult;
  };
  if (unknownOverlayAfterRefresh) {
    bossCliRunner.dismissBlockingOverlays = async (opts) => {
      bossCliRunner.calls.push({ command: 'dismissBlockingOverlays', ...opts });
      if (!forceReloaded) return { ok: true, dismissedCount: 0, dismissed: [] };
      return {
        ok: false,
        reason: 'boss_blocking_overlay_unknown',
        dismissedCount: 0,
        dismissed: [],
        unknownOverlay: unknownOverlayAfterRefresh
      };
    };
  }
  bossCliRunner.clickChatRow = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickChatRow', ...opts });
    activeUid = 'uid-stuck';
    return { ok: true, clicked: true, dataId: opts.dataId };
  };
  bossCliRunner.openChatThread = async (opts) => {
    bossCliRunner.calls.push({ command: 'openChatThread', ...opts });
    if (!forceReloaded) {
      throw new Error('boss_chat_thread_not_open_after_click:uid_mismatch:uid-stuck');
    }
    activeUid = opts.uid;
    return { ok: true, opened: true, uid: opts.uid };
  };
  bossCliRunner.inspectChatThreadState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectChatThreadState', ...opts });
    return { ok: true, threadOpen: true, activeUid, encryptUid: activeUid };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });
  const result = await service.run({
    runId,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', {
        jobKey: 'job_face_master',
        jobName: '面点师傅（B0038011）',
        bossEncryptJobId: 'enc-job-1',
        city: '重庆',
        salary: '8-10K',
        jdText: '负责门店面点。',
        customRequirement: null,
        recommendFilters: null
      }]])
    }
  });
  return { result, bossCliRunner, agentService };
}

test('inbox_drain uid_mismatch 恢复仍卡住时强刷沟通页后按 uid 重开', async () => {
  const { result, bossCliRunner, agentService } = await runStuckInboxDrainThread({
    runId: 1004,
    refreshResult: { ok: true, url: 'https://www.zhipin.com/web/chat/index', readyOk: true }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0);
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'navigateTo' && c.force === true));
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'openChatThread' && c.uid === 'uid-zhangsan').length, 2);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_thread_open_force_refresh'));
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_thread_open_recovered' && e.payload.forcedRefresh === true));
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_loop_warning' && /thread switch mismatch/.test(e.message || '')), false);
});

test('inbox_drain 强刷后 URL 未确认时不继续打开候选人', async () => {
  const { result, bossCliRunner, agentService } = await runStuckInboxDrainThread({
    runId: 1005,
    refreshResult: { ok: true, url: '', readyOk: true }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 1);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'openChatThread' && c.uid === 'uid-zhangsan').length, 1);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_thread_open_force_refresh_unverified'));
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_thread_open_recovered'), false);
});

test('inbox_drain 强刷后出现未知弹层时停排且不再点击任何行', async () => {
  const unknownOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: { tagName: 'div', className: 'campaign-sheet' }
  };
  const { result, bossCliRunner, agentService } = await runStuckInboxDrainThread({
    runId: 1006,
    refreshResult: { ok: true, url: 'https://www.zhipin.com/web/chat/index', readyOk: true },
    unknownOverlayAfterRefresh: unknownOverlay
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'followup_blocking_overlay_close_uncertain');
  assert.equal(agentService.failures.length, 1);
  assert.equal(
    bossCliRunner.calls.filter((c) => c.command === 'openChatThread' && c.uid === 'uid-zhangsan').length,
    1,
    'no second openChatThread may run under an unknown overlay after the force refresh'
  );
  const refreshIndex = bossCliRunner.calls.findIndex((c) => c.command === 'navigateTo' && c.force === true);
  const clicksAfterRefresh = bossCliRunner.calls.slice(refreshIndex + 1)
    .filter((c) => ['selectChatAllFilter', 'selectChatUnreadFilter', 'scrollChatListToUid', 'openChatThread', 'clickChatRow'].includes(c.command));
  assert.deepEqual(clicksAfterRefresh, [], 'the refreshed page must not receive further interactions');
  const event = agentService.events.find((item) => item.eventType === 'followup_loop_overlay_close_stopped');
  assert.ok(event, 'unknown overlay after force refresh must stop the run with an event');
  assert.equal(event.payload.overlayPhase, 'after_thread_open_force_refresh');
  assert.deepEqual(event.payload.overlayDiagnostic, unknownOverlay);
});

test('inbox_drain 瞬态 uid_mismatch 后成功时不触发 recovery', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan', encryptJobId: 'enc-job-1' }
    ],
    messageResults: {
      '123-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-zhangsan',
        uniqueId: '123-0',
        name: '张三',
        jobName: '面点师傅',
        encryptJobId: 'enc-job-1',
        lastTs: 1700000000000,
        lastMsgId: 'msg-zhangsan-1',
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };
  let inspectCount = 0;
  bossCliRunner.inspectChatThreadState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectChatThreadState', ...opts });
    inspectCount += 1;
    if (inspectCount === 1) {
      return { ok: true, threadOpen: true, activeUid: 'uid-other', encryptUid: 'uid-other' };
    }
    return { ok: true, threadOpen: true, activeUid: 'uid-zhangsan', encryptUid: 'uid-zhangsan' };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });
  const result = await service.run({
    runId: 1003,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', {
        jobKey: 'job_face_master',
        jobName: '面点师傅（B0038011）',
        bossEncryptJobId: 'enc-job-1',
        city: '重庆',
        salary: '8-10K',
        jdText: '负责门店面点。'
      }]])
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'selectChatAllFilter'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'openChatThread'), false);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'selectChatUnreadFilter').length, 1);
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_thread_open_recovered'), false);
});

test('inbox_drain 初始未读筛选区域未渲染时强刷页面并重试', async () => {
  const bossCliRunner = createMockBossCliRunner();
  let unreadFilterAttempts = 0;
  bossCliRunner.selectChatUnreadFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatUnreadFilter', ...opts });
    unreadFilterAttempts += 1;
    if (unreadFilterAttempts === 1) {
      throw new Error('boss_chat_filter_area_not_found');
    }
    return { ok: true, alreadyActive: false };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 1003,
    jobKey: 'job_face_master',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map(),
      jobContextByJobKey: new Map()
    }
  });

  assert.equal(result.ok, true);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'selectChatUnreadFilter').length, 2);
  const firstUnreadSelectIndex = bossCliRunner.calls.findIndex((c) => c.command === 'selectChatUnreadFilter');
  const secondUnreadSelectIndex = bossCliRunner.calls.findIndex((c, index) =>
    index > firstUnreadSelectIndex && c.command === 'selectChatUnreadFilter');
  const retryNavigation = bossCliRunner.calls.slice(firstUnreadSelectIndex + 1, secondUnreadSelectIndex)
    .find((c) => c.command === 'navigateTo');
  assert.equal(retryNavigation?.force, true);
  assert.equal(retryNavigation?.url, 'https://www.zhipin.com/web/chat/index');
  assert.ok(agentService.events.some((e) =>
    e.eventType === 'followup_loop_warning' && /refreshing page and retrying/.test(e.message || '')));
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_loop_unread_filtered'));
  assert.equal(agentService.failures.length, 0);
});

test('inbox_drain 初始未读筛选重试后仍失败则停止本轮队列', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan' }
    ]
  });
  bossCliRunner.selectChatUnreadFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatUnreadFilter', ...opts });
    throw new Error('boss_chat_filter_area_not_found');
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 1003,
    jobKey: 'job_face_master',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map(),
      jobContextByJobKey: new Map()
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unread_filter_failed');
  assert.equal(result.stats.errors, 1);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'selectChatUnreadFilter').length, 2);
  const firstUnreadSelectIndex = bossCliRunner.calls.findIndex((c) => c.command === 'selectChatUnreadFilter');
  const secondUnreadSelectIndex = bossCliRunner.calls.findIndex((c, index) =>
    index > firstUnreadSelectIndex && c.command === 'selectChatUnreadFilter');
  const retryNavigation = bossCliRunner.calls.slice(firstUnreadSelectIndex + 1, secondUnreadSelectIndex)
    .find((c) => c.command === 'navigateTo');
  assert.equal(retryNavigation?.force, true);
  assert.equal(retryNavigation?.url, 'https://www.zhipin.com/web/chat/index');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'inspectFullChatDataSources'), false,
    '未读筛选失败后不能继续读取 frozen queue');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickChatRow'), false,
    '未读筛选失败后不能继续点会话');
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_loop_warning' && /unread filter failed/.test(e.message || '')));
  assert.ok(agentService.failures.some((f) => /unread_filter_failed:boss_chat_filter_area_not_found/.test(f.message || '')));
});

test('inbox_drain recovery 后还原未读失败则停止本轮队列', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan', encryptJobId: 'enc-job-1' },
      { name: '李四', dataId: '456-0', index: 1, hasUnread: true, encryptUid: 'uid-lisi', encryptJobId: 'enc-job-1' }
    ],
    threadStates: {
      '123-0': { ok: true, threadOpen: false, activeUid: '', encryptUid: '' },
      'uid-zhangsan': { ok: true, threadOpen: true, activeUid: 'uid-zhangsan', encryptUid: 'uid-zhangsan' },
      '456-0': { ok: true, threadOpen: true, activeUid: 'uid-lisi', encryptUid: 'uid-lisi' }
    },
    messageResults: {
      'uid-zhangsan': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] },
      '456-0': { ok: true, messages: [{ from: '李四', type: 'text', text: '你好', time: '10:01' }] }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [
        {
          index: 0,
          encryptUid: 'uid-zhangsan',
          uniqueId: '123-0',
          name: '张三',
          jobName: '面点师傅',
          encryptJobId: 'enc-job-1',
          lastTs: 1700000000000,
          lastMsgId: 'msg-zhangsan-1',
          unreadCount: 1
        },
        {
          index: 1,
          encryptUid: 'uid-lisi',
          uniqueId: '456-0',
          name: '李四',
          jobName: '面点师傅',
          encryptJobId: 'enc-job-1',
          lastTs: 1700000000001,
          lastMsgId: 'msg-lisi-1',
          unreadCount: 1
        }
      ]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };
  let unreadFilterCalls = 0;
  bossCliRunner.selectChatUnreadFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatUnreadFilter', ...opts });
    unreadFilterCalls += 1;
    if (unreadFilterCalls === 2) {
      throw new Error('unread filter restore failed');
    }
    return { ok: true, alreadyActive: false };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });
  const result = await service.run({
    runId: 1004,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', {
        jobKey: 'job_face_master',
        jobName: '面点师傅（B0038011）',
        bossEncryptJobId: 'enc-job-1',
        city: '重庆',
        salary: '8-10K',
        jdText: '负责门店面点。'
      }]])
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'unread_filter_restore_failed');
  assert.equal(result.stats.errors, 1);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'clickChatRow' && c.dataId === '456-0').length, 0,
    '还原未读失败后不能继续在全部 tab 定位剩余 frozen queue');
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_loop_warning' && /restore unread filter failed/.test(e.message || '')));
  assert.ok(agentService.failures.some((f) => f.message === 'unread_filter_restore_failed'));
});

test('inbox_drain 使用右侧聊天框职位 ID 兜底路由下架岗位', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '下架岗位候选人', dataId: 'offline-0', index: 0, hasUnread: true, encryptUid: 'uid-offline' }
    ],
    threadStates: {
      'offline-0': {
        ok: true,
        threadOpen: true,
        activeUid: 'uid-offline',
        encryptUid: 'uid-offline',
        communicatedEncryptJobId: 'enc-job-offline',
        communicatedJobName: '已下架岗位',
        job: { encryptJobId: 'enc-job-offline', name: '已下架岗位' }
      }
    },
    messageResults: {
      'offline-0': { ok: true, messages: [{ from: '候选人', type: 'text', text: '还招吗', time: '10:00' }] }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-offline',
        uniqueId: 'offline-0',
        name: '下架岗位候选人',
        jobName: '列表里的旧岗位名',
        encryptJobId: 'enc-missing-from-cache',
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({
    runId: 1511,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-offline', { id: 9, job_key: 'job_offline', boss_encrypt_job_id: 'enc-job-offline', status: 'offline' }]]),
      jobContextByJobKey: new Map([['job_offline', { jobKey: 'job_offline', jobName: '已下架岗位', bossEncryptJobId: 'enc-job-offline' }]])
    }
  });

  assert.equal(result.ok, true);
  assert.ok(agentService.candidateUpserts.length >= 1, '右侧职位 ID 命中本地离线岗位后应正常 upsert candidate');
  assert.equal(agentService.candidateUpserts[0].jobKey, 'job_offline');
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'clickChatRow').length, 1, '兜底探测打开后不应重复点击同一行');
  assert.ok(agentService.sightings.some((s) => s.routeStatus === 'job_matched_from_right_pane'));
  assert.equal(agentService.events.filter((e) => e.eventType === 'inbox_drain_unknown_job_skipped').length, 0);
});

test('inbox_drain unknown jobs consume current slot and clear red dot', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '未同步候选人', dataId: 'unknown-0', index: 0, hasUnread: true, encryptUid: 'uid-unknown' },
      { name: '已同步候选人', dataId: 'known-0', index: 1, hasUnread: true, encryptUid: 'uid-known' }
    ]
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [
        {
          index: 0,
          encryptUid: 'uid-unknown',
          uniqueId: 'unknown-0',
          name: '未同步候选人',
          jobName: '未同步岗位',
          encryptJobId: 'enc-unknown',
          unreadCount: 1
        },
        {
          index: 1,
          encryptUid: 'uid-known',
          uniqueId: 'known-0',
          name: '已同步候选人',
          jobName: '面点师傅',
          encryptJobId: 'enc-job-1',
          unreadCount: 1
        }
      ]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unit' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({
    runId: 1510,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    maxThreads: 1,
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', { jobKey: 'job_face_master', jobName: '面点师傅', bossEncryptJobId: 'enc-job-1' }]])
    }
  });

  assert.equal(result.ok, true);
  const clicks = bossCliRunner.calls.filter((c) => c.command === 'clickChatRow');
  assert.equal(clicks.length, 1, 'maxThreads=1 时 unknown job 应沿用旧行为先消红点');
  assert.equal(clicks[0].dataId, 'unknown-0');
  assert.equal(agentService.candidateUpserts.length, 0, 'unknown job 清红点后不应落到错误 job');
  assert.ok(agentService.sightings.some((s) => s.bossEncryptGeekId === 'uid-unknown' && s.routeStatus === 'job_unknown'));
  assert.ok(!agentService.sightings.some((s) => s.bossEncryptGeekId === 'uid-known' && s.routeStatus === 'job_matched'));
});


test('inbox_drain adds humanized action pauses around unread list and thread opening', async () => {
  const sleeps = [];
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true, encryptUid: 'uid-zhangsan' }
    ],
    messageResults: {
      '123-0': { ok: true, messages: [{ from: 'me', type: 'text', text: '您好，方便看看岗位吗', time: '10:00' }] }
    },
    threadStates: {
      '123-0': { ok: true, threadOpen: true, activeUid: 'uid-zhangsan', encryptUid: 'uid-zhangsan' }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-zhangsan',
        uniqueId: '123-0',
        name: '张三',
        encryptJobId: 'enc-job-1',
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 1000,
    threadDelayMax: 2000,
    random: () => 0.5,
    sleep: async (ms) => { sleeps.push(Math.round(ms)); }
  });

  const inboxDrainContext = {
    jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
    jobContextByJobKey: new Map([['job_face_master', {
      jobKey: 'job_face_master',
      jobName: '面点师傅（B0038011）',
      bossEncryptJobId: 'enc-job-1',
      city: '重庆',
      salary: '8-10K',
      jdText: '负责门店面点。',
      recommendFilters: null
    }]])
  };

  const result = await service.run({
    runId: 990,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext
  });

  assert.equal(result.ok, true);
  assert.ok(sleeps.length >= 4, `应有未读列表停顿、滚动后停顿、点击前停顿、点击后阅读停顿，实际 ${sleeps}`);
  assert.ok(sleeps.some((ms) => ms !== 800), '动作停顿不应只有固定 800ms');
  assert.ok(sleeps.every((ms) => ms >= 250 && ms <= 5000), `动作停顿应有边界，实际 ${sleeps}`);
});

test('inbox_drain 把 fullThreadQueue 截断到 maxThreads —— followup 模式同 dataset 不截断', async () => {
  // dataSources 返回 50 条 unread,drain 模式 maxThreads=10 → queue 只装 top 10;
  // followup 模式同 dataset → queue 装全部 50。
  // 设计:大积压由 dispatcher post-peek 续 drain,每轮取新鲜 snapshot,避免冻结后 BOSS
  // 实时清理 + 虚拟列表 lazy load 导致 deep 位置 silent skip(实证 run 409)。
  const fakeThreads = Array.from({ length: 50 }, (_, i) => ({
    index: i,
    encryptUid: `uid-${i}`,
    uniqueId: `${i}-0`,
    name: `候选人${i}`,
    jobName: '面点师傅',
    encryptJobId: 'enc-job-1',
    lastTs: 1700000000000 - i,
    unreadCount: 1
  }));

  function makeRunner() {
    const runner = createMockBossCliRunner({ visibleThreads: [] });
    runner.inspectFullChatDataSources = async () => ({ ok: true, threads: fakeThreads });
    runner.scrollChatListToUid = async () => ({ ok: true });
    return runner;
  }

  // drain 模式:queue 应被截断到 10
  const drainRunner = makeRunner();
  const drainAgent = createMockAgentService();
  const drainService = createFollowupLoopService({
    bossCliRunner: drainRunner, agentService: drainAgent,
    llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });
  const startedAt = Date.now();
  await drainService.run({
    runId: 9991, jobKey: 'owner_job', mode: 'inbox_drain', maxThreads: 10,
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
      jobContextByJobKey: new Map([['job_face_master', { jobKey: 'job_face_master', jobName: '面点师傅', bossEncryptJobId: 'enc-job-1' }]])
    }
  });
  const elapsedMs = Date.now() - startedAt;
  const drainFoundEvt = drainAgent.events.find((e) => e.eventType === 'followup_loop_threads_found');
  assert.ok(drainFoundEvt, 'drain 应记 threads_found');
  assert.equal(drainFoundEvt.payload.threadCount, 10, 'drain 模式 queue 必须截断到 maxThreads');
  assert.ok(elapsedMs < 500, `threadDelay=0 unit test should not wait on virtual-list scroll fallback, took ${elapsedMs}ms`);
});

test('inbox_drain encryptJobId 不在 cache → 先保留 sighting, 仍点开清红点', async () => {
  // 边界:BOSS 那边出现了我们库里没有的 job(同步漏洞),drain 不能用错的
  // jobContext 去 upsert/回复;但用户要求沿用旧行为点开,避免红点长期积压。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '999-0', index: 0, hasUnread: true, encryptUid: 'uid-wangwu' }
    ]
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-wangwu',
        uniqueId: '999-0',
        name: '王五',
        jobName: '未同步的岗位',
        encryptJobId: 'enc-unsynced',
        lastTs: 1700000000000,
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async () => ({ ok: true });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({
    runId: 1500,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map(),  // 空 cache,任何 encryptJobId 都查不到
      jobContextByJobKey: new Map()
    }
  });

  assert.equal(result.ok, true);
  const clicks = bossCliRunner.calls.filter((c) => c.command === 'clickChatRow');
  assert.equal(clicks.length, 1, 'unknown job 应点开 thread 清红点');
  assert.equal(clicks[0].dataId, '999-0');
  assert.equal(agentService.candidateUpserts.length, 0, 'unknown job 不应 upsert candidate');
  assert.ok(agentService.sightings.length >= 1, 'unknown job 也必须先保留 sighting');
  assert.equal(agentService.sightings.at(-1).routeStatus, 'job_unknown');
  const skipEvents = agentService.events.filter((e) => e.eventType === 'inbox_drain_unknown_job_skipped');
  assert.equal(skipEvents.length, 1);
  assert.equal(skipEvents[0].payload.encryptJobId, 'enc-unsynced');
  assert.equal(skipEvents[0].payload.jobName, '未同步的岗位');
  assert.equal(skipEvents[0].payload.clickedToClearRedDot, true);
});

test('inbox_drain 从 dataSources 过滤掉 unreadCount=0 的 thread', async () => {
  // BOSS Vue dataSources 即使 UI 切到未读 tab 也包含已读会话。drain 必须自己
  // 按 unreadCount > 0 过滤,否则会点开 100+ 已读会话,既慢又是行为指纹。
  const bossCliRunner = createMockBossCliRunner({});
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [
        { index: 0, encryptUid: 'uid-1', uniqueId: '1-0', name: '已读 A', jobName: 'j1', encryptJobId: 'enc-1', unreadCount: 0 },
        { index: 1, encryptUid: 'uid-2', uniqueId: '2-0', name: '已读 B', jobName: 'j1', encryptJobId: 'enc-1', unreadCount: 0 }
      ]
    };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0, threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 1600,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map([['enc-1', { job_key: 'j1' }]]),
      jobContextByJobKey: new Map([['j1', { jobName: 'j1', recommendFilters: null }]])
    }
  });

  assert.equal(result.ok, true);
  // 没有点开任何 thread —— 已读全被过滤
  const clicks = bossCliRunner.calls.filter((c) => c.command === 'clickChatRow');
  assert.equal(clicks.length, 0);
});

test('inbox_drain 不跑 rechat 阶段(唯一与 followup 的区别)', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: []  // 空,触发"无未读"分支
  });
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0, threadDelayMax: 0,
    sleep: immediateSleep
  });

  await service.run({
    runId: 1001,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: {
      jobsByEncryptId: new Map(),
      jobContextByJobKey: new Map()
    }
  });

  const rechatEvents = agentService.events.filter((e) => /rechat/i.test(e.eventType || ''));
  assert.equal(rechatEvents.length, 0, 'inbox_drain 模式不应触发任何 rechat 事件');
  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  assert.equal(navCalls.length, 1, '消红点完成后不应强刷沟通首页');
  assert.notEqual(navCalls[0].force, true);
});

test('FollowupLoopService passes job city context to LLM and forbids placeholder replies', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '这个岗位在哪上班？', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-10K',
    jdText: '负责门店面点制作与出品。',
    customRequirement: '需要接受夜班',
    recommendFilters: null
  });
  const prompts = [];
  const llmEvaluator = {
    async chat(payload) {
      prompts.push(payload);
      return JSON.stringify({ action: 'skip', reason: 'captured' });
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 3001, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(prompts.length, 1);
  assert.match(prompts[0].userPrompt, /工作地点：重庆/);
  assert.match(prompts[0].userPrompt, /薪资范围：8-10K/);
  assert.match(prompts[0].userPrompt, /岗位说明：负责门店面点制作与出品。/);
  assert.match(prompts[0].userPrompt, /岗位附加要求（内部参考）\n需要接受夜班/);
  assert.match(prompts[0].userPrompt, /requirementEvidence/);
  assert.match(prompts[0].userPrompt, /requirementEvidence 用 1-3 条短句说明依据/);
  assert.match(prompts[0].userPrompt, /BOSS直聘聊天口吻/);
  // 新流程下 LLM prompt 一定包含"代码即将执行的 BOSS 操作"上下文段
  assert.match(prompts[0].userPrompt, /本轮代码即将执行的 BOSS 操作/);
  assert.match(prompts[0].userPrompt, /已收集到的信息/);
  assert.match(prompts[0].userPrompt, /避免“从您的表达来看”/);
  assert.match(prompts[0].userPrompt, /“匹配度”/);
  assert.match(prompts[0].userPrompt, /“沟通意愿较强”/);
  assert.match(prompts[0].userPrompt, /禁止输出`\[工作地点\]`、`\[薪资\]`这类占位符/);
});

test('FollowupLoopService B-layer recommend_filter mismatch → 点不合适 + markGuardUnsuitable + 不进 LLM', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好，我对这个岗位感兴趣', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '123-0': {
        ok: true,
        resume: {
          name: '张三',
          gender: '男',
          age: '39岁',
          experience: '1-3年',
          degree: '大专',
          activeTime: '本周活跃',
          workHistory: ['2020-2022 某公司 销售'],
          education: ['2014-2017 某学院 大专'],
          jobChatting: '面点师傅',
          expect: '重庆 5-10K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-10K',
    jdText: '负责门店面点制作与出品。',
    customRequirement: '需要接受夜班',
    recommendFilters: {
      gender: '女',
      ageMax: 35,
      experience: ['3-5年']
    }
  });

  const llmCalls = [];
  const llmEvaluator = {
    async chat(payload) {
      llmCalls.push(payload);
      return JSON.stringify({ action: 'reply', replyText: '您好', reason: 'should not happen' });
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 3003, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skipped, 1);
  assert.equal(result.stats.replied, 0);
  assert.equal(result.stats.resumeRequested, 0);
  assert.equal(llmCalls.length, 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), false);
  // 新流程:B 层命中 → 与 C/D 一致地点不合适 + markGuardUnsuitable
  const filterUnfitEvent = agentService.events.find((event) => event.eventType === 'followup_filter_unfit');
  assert.ok(filterUnfitEvent);
  assert.equal(filterUnfitEvent.payload.layer, 'B');
  assert.match(filterUnfitEvent.payload.reason, /gender_mismatch/);
  assert.ok(filterUnfitEvent.message.includes(filterUnfitEvent.payload.reason));
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 1);
  assert.equal(unfitCalls[0].context, 'chat_dialog');
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^recommend_filter:/);
  assert.ok(agentService.candidateUpserts.some((item) =>
    item.metadata?.resumePanel?.degree === '大专'
    && item.metadata?.profile?.gender === '男'
    && item.metadata?.profile?.activeTime === '本周活跃'
    && item.metadata?.followupDecision?.action === 'unfit'
    && item.metadata?.followupDecision?.source === 'recommend_filters'
  ));
});

test('FollowupLoopService B层 mismatch 但已建立会话(有 outbound)→ 短路跳过、不点不合适(P1 engagement 守卫)', async () => {
  // 复现“非富即贵”事故形态:岗位要女、候选人为男(gender_mismatch,B 层原本会判 unfit),
  // 但双方已来回聊过(messages 含 from='me' 的 outbound)→ 不该反悔式点“不合适”。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '非富即贵', dataId: 'p1-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'p1-0': {
        ok: true,
        messages: [
          { from: '非富即贵', type: 'text', text: '您好，我对这个岗位感兴趣', time: '10:00' },
          { from: 'me', type: 'text', text: '对的哦，25块钱一小时，长白班', time: '10:01' }
        ]
      }
    },
    resumePanels: {
      'p1-0': {
        ok: true,
        resume: {
          name: '非富即贵',
          gender: '男',
          age: '34岁',
          experience: '1年',
          degree: '',
          activeTime: '今日活跃',
          workHistory: ['2025.01-至今 远大集团 · 产品运营'],
          education: ['2003-2006 高中'],
          jobChatting: '武汉吉利长白高薪小时工',
          expect: '武汉 · 普工/操作工 面议'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '武汉吉利长白高薪小时工',
    bossEncryptJobId: 'enc-job-1',
    city: '武汉',
    salary: '面议',
    jdText: '长白班空调车间。',
    customRequirement: null,
    recommendFilters: { gender: '女', ageMax: 35 }
  });

  const service = createFollowupLoopService({
    bossCliRunner, agentService,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 3099, jobKey: '武汉吉利长白高薪小时工_p1' });

  assert.equal(result.ok, true);
  // 已建立会话 → B 层短路:不点不合适、不标 guard、不发 filter_unfit
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 0);
  assert.equal(agentService.guardUnsuitableCalls.length, 0);
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_filter_unfit'), false);
  // 记录短路审计事件,保留可观测性
  const skipEvent = agentService.events.find((e) => e.eventType === 'followup_filter_unfit_skipped_in_conversation');
  assert.ok(skipEvent, 'should record skip-in-conversation event');
  assert.ok(skipEvent.payload.reasons.includes('gender_mismatch'));
  assert.equal(skipEvent.payload.hasRepliedOutbound, true);
});

test('FollowupLoopService experience-only recommend_filter mismatch does not block followup', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '经验不符候选人', dataId: 'exp-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'exp-0': {
        ok: true,
        messages: [
          { from: '经验不符候选人', type: 'text', text: '您好，我想了解岗位', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      'exp-0': {
        ok: true,
        resume: {
          name: '经验不符候选人',
          gender: '女',
          age: '28岁',
          experience: '1年',
          degree: '本科',
          activeTime: '今日活跃',
          workHistory: ['2024-2025 某公司 运营'],
          education: ['2018-2022 某大学 本科'],
          jobChatting: '新媒体运营',
          expect: '北京 8-12K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '新媒体运营',
    bossEncryptJobId: 'enc-job-1',
    city: '北京',
    salary: '8-12K',
    jdText: '负责新媒体内容运营。',
    customRequirement: null,
    recommendFilters: {
      experience: ['5-10年']
    },
    resumeKeywordFilters: null,
    aiFilterConfig: null
  });

  const llmCalls = [];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: {
      async chat(payload) {
        llmCalls.push(payload);
        return JSON.stringify({ action: 'reply', replyText: '您好，可以的，我给您介绍一下岗位。', reason: 'experience_filter_not_hard_blocking' });
      }
    },
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 3005, jobKey: '新媒体运营_exp_only' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skipped, 0);
  assert.equal(result.stats.replied, 1);
  assert.equal(llmCalls.length, 1);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), true);
  assert.equal(agentService.events.some((event) =>
    event.eventType === 'followup_filter_unfit'
    && event.payload?.reasons?.includes('experience_mismatch')
  ), false);
  assert.equal(agentService.guardUnsuitableCalls.length, 0);
});

test('FollowupLoopService recommend filters match grouped degree and graduation-year experience', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '应届运营', dataId: 'grad-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'grad-0': {
        ok: true,
        messages: [
          { from: '应届运营', type: 'text', text: '您好，我想了解一下岗位', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      'grad-0': {
        ok: true,
        resume: {
          name: '应届运营',
          gender: '女',
          age: '22岁',
          experience: '26年应届生',
          degree: '中专',
          activeTime: '今日活跃',
          workHistory: ['2025-2026 某公司 新媒体实习'],
          education: ['2023-2026 某中专 新媒体 中专'],
          jobChatting: '新媒体运营',
          expect: '北京 5-10K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '新媒体运营',
    bossEncryptJobId: 'enc-job-1',
    city: '北京',
    salary: '5-10K',
    jdText: '负责新媒体内容运营。',
    customRequirement: null,
    recommendFilters: {
      gender: '女',
      degree: ['中专/中技'],
      experience: ['26年毕业']
    }
  });

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply', replyText: '您好，可以的，我给您介绍一下岗位。', reason: 'matched_recommend_filters' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 3004, jobKey: '新媒体运营_grad_degree' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skipped, 0);
  assert.equal(result.stats.replied, 1);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), true);
  assert.equal(agentService.events.some((event) =>
    event.eventType === 'followup_filter_unfit'
    && (
      event.payload?.reasons?.includes('degree_mismatch')
      || event.payload?.reasons?.includes('experience_mismatch')
    )
  ), false);
});

test('FollowupLoopService stores resume detail, user portrait, and model decision on reply path', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: '456-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '456-0': {
        ok: true,
        messages: [
          { from: '李四', type: 'text', text: '可以聊聊这个岗位吗？', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '456-0': {
        ok: true,
        resume: {
          name: '李四',
          gender: '女',
          age: '28岁',
          experience: '3-5年',
          degree: '本科',
          city: '重庆',
          activeTime: '今日活跃',
          workHistory: ['2021-至今 某公司 招聘顾问'],
          education: ['2015-2019 重庆大学 人力资源管理 本科'],
          jobChatting: '健康顾问',
          expect: '重庆 10-20K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    {
      action: 'reply',
      replyText: '您好，可以详细聊聊。',
      reason: '候选人与岗位画像匹配',
      requirementEvidence: ['3-5年经验符合岗位要求', '今日活跃且明确表达兴趣', '接受夜班要求可继续沟通']
    }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 3004, jobKey: '面点师傅（B0038011）_8eca6cad', interactionTypes: [] });

  assert.equal(result.ok, true);
  // 新流程:interactionTypes=[] → missing=[] → action 标 'closing_reply'
  const persisted = agentService.candidateUpserts.find((item) =>
    item.metadata?.followupDecision?.action === 'closing_reply'
    || item.metadata?.followupDecision?.action === 'reply_with_actions'
  );
  assert.ok(persisted);
  assert.equal(persisted.education, '本科');
  assert.equal(persisted.experience, '3-5年');
  assert.equal(persisted.school, '重庆大学');
  assert.equal(persisted.city, '重庆');
  assert.equal(persisted.metadata.profile.gender, '女');
  assert.equal(persisted.metadata.profile.age, '28岁');
  assert.equal(persisted.metadata.profile.activeTime, '今日活跃');
  assert.equal(persisted.metadata.resumePanel.expect, '重庆 10-20K');
  assert.equal(persisted.metadata.followupDecision.reason, '候选人与岗位画像匹配');
  assert.deepEqual(persisted.metadata.followupDecision.requirementEvidence, [
    '3-5年经验符合岗位要求',
    '今日活跃且明确表达兴趣',
    '接受夜班要求可继续沟通'
  ]);

  const evalEvent = agentService.events.find((event) => event.eventType === 'candidate_evaluated');
  assert.ok(evalEvent);
  assert.match(evalEvent.message, /LLM (?:closing_reply|reply_with_actions): 李四/);
  assert.match(evalEvent.message, /依据: 3-5年经验符合岗位要求；今日活跃且明确表达兴趣；接受夜班要求可继续沟通/);
  assert.ok(['closing_reply', 'reply_with_actions'].includes(evalEvent.payload.action));
  assert.equal(evalEvent.payload.reason, '候选人与岗位画像匹配');
  assert.deepEqual(evalEvent.payload.requirementEvidence, [
    '3-5年经验符合岗位要求',
    '今日活跃且明确表达兴趣',
    '接受夜班要求可继续沟通'
  ]);
});

test('FollowupLoopService merges existing metadata instead of overwriting it', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: '王五', type: 'text', text: '想了解岗位', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '789-0': {
        ok: true,
        resume: {
          name: '王五',
          gender: '男',
          age: '31岁',
          experience: '5-10年',
          degree: '本科',
          activeTime: '今日活跃',
          workHistory: ['2020-至今 某公司 销售主管'],
          education: ['2012-2016 重庆大学 本科'],
          jobChatting: '健康顾问',
          expect: '重庆 10-20K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.existingCandidatePersistence = {
    profileMetadata: {
      legacyProfile: true,
      sourceTier: 'A',
      sourceProfileSource: 'recommend_list',
      sourceProfile: { expectedPosition: '推荐列表职位', salary: '8-10K' }
    },
    workflowMetadata: { legacyWorkflow: true, previousDecision: 'greet' }
  };
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'not_now' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 3005, jobKey: '面点师傅（B0038011）_8eca6cad', interactionTypes: [] });

  const merged = agentService.candidateUpserts.find((item) => item.metadata?.followupDecision?.source === 'llm');
  assert.ok(merged);
  assert.equal(merged.metadata.legacyProfile, true);
  assert.equal(merged.metadata.legacyWorkflow, true);
  assert.equal(merged.metadata.previousDecision, 'greet');
  assert.equal(merged.metadata.sourceProfileSource, 'recommend_list');
  assert.equal(merged.metadata.sourceProfile.expectedPosition, '推荐列表职位');
});

test('FollowupLoopService does not overwrite stored profile metadata with source-only upserts', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李敬涛', dataId: '901-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '901-0': {
        ok: true,
        messages: [
          { from: '李敬涛', type: 'text', text: '好的', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '901-0': {
        ok: true,
        resume: {
          name: '李敬涛',
          age: '30岁',
          experience: '9年',
          degree: '本科',
          city: '北京',
          workHistory: ['2022.04-至今 博思软件 · Java'],
          education: ['2013-2017 石家庄学院 · 软件工程 · 本科'],
          jobChatting: 'AI全栈工程师',
          expect: '北京 · Java 30-45K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'done' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 3901, jobKey: 'test-job', interactionTypes: [] });

  const sourceOnlyUpsert = agentService.candidateUpserts.find((item) => item.metadata?.source === 'deterministic_followup_loop' && !item.metadata?.profile);
  const profileUpsert = agentService.candidateUpserts.find((item) => item.metadata?.profile?.school === '石家庄学院');
  assert.ok(sourceOnlyUpsert);
  assert.ok(profileUpsert);
  assert.equal(profileUpsert.city, '北京');
  assert.equal(profileUpsert.experience, '9年');
  assert.equal(profileUpsert.education, '本科');
  assert.equal(profileUpsert.metadata.sourceProfileSource, 'chat_panel');
  assert.equal(profileUpsert.metadata.sourceProfile.age, '30岁');
  assert.equal(profileUpsert.metadata.sourceProfile.education, '本科');
  assert.equal(profileUpsert.metadata.sourceProfile.city, '北京');
  assert.equal(profileUpsert.metadata.sourceProfile.expectedPosition, 'Java');
  assert.equal(profileUpsert.metadata.sourceProfile.salary, '30-45K');
  assert.deepEqual(profileUpsert.metadata.sourceProfile.workHistory, [
    { time: '2022.04-至今', content: '博思软件 · Java' }
  ]);
  assert.deepEqual(profileUpsert.metadata.sourceProfile.eduHistory, [
    { time: '2013-2017', content: '石家庄学院 · 软件工程 · 本科' }
  ]);
});

test('FollowupLoopService does not write job city as candidate city when resume panel is unavailable', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '赵六', dataId: '900-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '900-0': {
        ok: true,
        messages: [
          { from: '赵六', type: 'text', text: '你好', time: '10:00' }
        ]
      }
    },
    resumePanels: {}
  });
  bossCliRunner.getResumePanel = async (opts) => {
    bossCliRunner.calls.push({ command: 'getResumePanel', ...opts });
    throw new Error('panel_unavailable');
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'no_panel' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 3006, jobKey: '面点师傅（B0038011）_8eca6cad', interactionTypes: [] });

  const followupPersist = agentService.candidateUpserts.find((item) => item.metadata?.followupDecision?.source === 'llm');
  assert.ok(followupPersist);
  assert.equal(followupPersist.city || null, null);
});

test('FollowupLoopService returns directly to the previous recommend page after processing a chat thread', async () => {
  const originUrl = 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1';
  const bossCliRunner = createMockBossCliRunner({
    bindResult: { ok: true, session: { targetId: 'tab-1', tabUrl: originUrl } },
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好，我对这个岗位感兴趣', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '您好！欢迎了解岗位', reason: 'interested' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 3002, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const navCalls = bossCliRunner.calls.filter((c) => c.command === 'navigateTo');
  assert.deepEqual(navCalls.map((call) => call.url), [
    'https://www.zhipin.com/web/chat/index',
    originUrl
  ]);
  assert.notEqual(navCalls[1].force, true, 'handoff should return directly instead of refreshing chat first');
});

test('FollowupLoopService parks on the generic recommend page when an active thread has no return page', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: 'fallback-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'fallback-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好，我对这个岗位感兴趣', time: '10:00' }
        ]
      }
    }
  });
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'done' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  await service.run({ runId: 3003, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  assert.equal(navCalls.length, 2);
  assert.deepEqual(navCalls[1], {
    command: 'navigateTo',
    runId: 3003,
    url: 'https://www.zhipin.com/web/chat/recommend'
  });
});

test('FollowupLoopService falls back to a forced chat reset when recommend handoff fails', async () => {
  const originUrl = 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1';
  const bossCliRunner = createMockBossCliRunner({
    bindResult: { ok: true, session: { targetId: 'tab-1', tabUrl: originUrl } },
    visibleThreads: [
      { name: '张三', dataId: 'fallback-reset-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'fallback-reset-0': {
        ok: true,
        messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }]
      }
    }
  });
  bossCliRunner.navigateTo = async (opts) => {
    bossCliRunner.calls.push({ command: 'navigateTo', ...opts });
    if (opts.url === originUrl) throw new Error('recommend_handoff_failed');
    return { ok: true, url: opts.url };
  };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'done' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  await service.run({ runId: 3004, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  assert.deepEqual(navCalls.map((call) => [call.url, Boolean(call.force)]), [
    ['https://www.zhipin.com/web/chat/index', false],
    [originUrl, false],
    ['https://www.zhipin.com/web/chat/index', true]
  ]);
});

test('FollowupLoopService refreshes unread thread list each round when new replies reorder the list', async () => {
  // Simulate: the initial queue snapshot has A, B in order.
  // After processing A, DOM reorders so B appears at index 0 and A at index 1.
  // The frozen queue should process both A and B correctly despite reordering.
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: ({ callIndex }) => {
      // First call: build the initial queue (A and B)
      if (callIndex === 0) {
        return {
          threads: [
            { name: '候选人A', dataId: 'a-0', index: 0, hasUnread: true },
            { name: '候选人B', dataId: 'b-0', index: 1, hasUnread: true }
          ]
        };
      }
      // Subsequent re-reads: A processed, B reordered to top; both still visible
      return {
        threads: [
          { name: '候选人B', dataId: 'b-0', index: 0, hasUnread: true },
          { name: '候选人A', dataId: 'a-0', index: 1, hasUnread: false }
        ]
      };
    },
    messageResults: {
      'a-0': { ok: true, messages: [{ from: '候选人A', type: 'text', text: 'A消息', time: '10:00' }] },
      'b-0': { ok: true, messages: [{ from: '候选人B', type: 'text', text: 'B消息', time: '10:01' }] }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'handled-a' },
    { action: 'skip', reason: 'handled-b' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    threadDelayMin: 0,
    threadDelayMax: 0,
    maxThreads: 3
  });

  const result = await service.run({ runId: 309, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });

  assert.equal(result.ok, true);
  // Both A and B should be processed even though B moved position after A was processed
  assert.deepEqual(
    bossCliRunner.calls.filter((c) => c.command === 'clickChatRow').map((item) => item.dataId),
    ['a-0', 'b-0']
  );
});

test('FollowupLoopService navigates to chat page when not already there', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    inspectResult: { ok: true, currentUrl: 'https://www.zhipin.com/web/chat/recommend?jobid=123' }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 301, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const navCall = bossCliRunner.calls.find((c) => c.command === 'navigateTo');
  assert.ok(navCall);
  assert.equal(navCall.url, 'https://www.zhipin.com/web/chat/index');
});

test('FollowupLoopService checks the chat initial url without forcing a reload when already there', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    inspectResult: { ok: true, currentUrl: 'https://www.zhipin.com/web/chat/index' }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 302, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const navCall = bossCliRunner.calls.find((c) => c.command === 'navigateTo');
  assert.ok(navCall);
  assert.equal(navCall.url, 'https://www.zhipin.com/web/chat/index');
  assert.notEqual(navCall.force, true);
});

test('FollowupLoopService downloads resume when attachment present in followup mode', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: '456-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      '456-0': { ok: true, present: true, buttonEnabled: true, fileName: '李四.pdf' }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 303, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 1);

  const dlCalls = bossCliRunner.calls.filter((c) => c.command === 'getResumePreviewMeta' || c.command === 'resumeDownload');
  assert.equal(dlCalls.length, 2);

  assert.equal(agentService.attachments.length, 2);
  assert.equal(agentService.attachments[0].status, 'discovered');
  assert.equal(agentService.attachments[1].status, 'downloaded');

  assert.equal(agentService.actions.length, 1);
  assert.equal(agentService.actions[0].actionType, 'resume_downloaded');

  const closeCalls = bossCliRunner.calls.filter((c) => c.command === 'closeResumeDetail');
  assert.equal(closeCalls.length, 1, 'should close resume detail page after download');
});

test('FollowupLoopService downloads resume before all-collected last-message skip', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王子婵', dataId: 'wzc-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      'wzc-0': { ok: true, present: true, buttonEnabled: true, fileName: '王子婵简历.pdf' }
    },
    messageResults: {
      'wzc-0': {
        ok: true,
        messages: [
          { from: 'candidate', type: 'text', text: '王子婵简历.pdf 点击预览附件简历', time: '10:10' },
          { from: 'me', type: 'text', text: '你好，可以加下微信，我们详细聊', time: '10:10' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 3032, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(result.stats.skipped, 1);

  const dlCalls = bossCliRunner.calls.filter((c) => c.command === 'getResumePreviewMeta' || c.command === 'resumeDownload');
  assert.equal(dlCalls.length, 2, 'attachment should be downloaded before the nothing-to-do skip');
  assert.equal(agentService.actions.some((a) => a.actionType === 'resume_downloaded'), true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), false, 'skip should still avoid extra chat reply');

  const skipEvent = agentService.events.find((e) => e.eventType === 'followup_skipped_nothing_to_do');
  assert.ok(skipEvent, 'should still record the all-collected skip after download');
});

test('FollowupLoopService does not re-download an already downloaded resume during inbox drain', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: '456-0', index: 0, hasUnread: true, encryptUid: 'uid-lisi' }
    ],
    attachmentStates: {
      '456-0': { ok: true, present: true, buttonEnabled: true, fileName: '李四.pdf' }
    },
    threadStates: {
      '456-0': { ok: true, threadOpen: true, activeUid: 'uid-lisi', encryptUid: 'uid-lisi' }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{
        index: 0,
        encryptUid: 'uid-lisi',
        uniqueId: '456-0',
        name: '李四',
        jobName: '面点师傅',
        encryptJobId: 'enc-job-1',
        lastTs: 1700000000000,
        unreadCount: 1
      }]
    };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  const agentService = createMockAgentService();
  agentService.hasDownloadedAttachment = async (bossEncryptGeekId, jobKey) => {
    assert.equal(bossEncryptGeekId, 'uid-lisi');
    assert.equal(jobKey, 'job_face_master');
    return true;
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const inboxDrainContext = {
    jobsByEncryptId: new Map([['enc-job-1', { id: 1, job_key: 'job_face_master', boss_encrypt_job_id: 'enc-job-1' }]]),
    jobContextByJobKey: new Map([['job_face_master', {
      jobKey: 'job_face_master',
      jobName: '面点师傅（B0038011）',
      bossEncryptJobId: 'enc-job-1',
      city: '重庆',
      salary: '8-10K',
      jdText: '负责门店面点。',
      customRequirement: null,
      recommendFilters: null
    }]])
  };

  const result = await service.run({
    runId: 304,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 0);
  assert.equal(agentService.attachments.length, 0);
  assert.equal(agentService.actions.some((a) => a.actionType === 'resume_downloaded'), false);

  const dlCalls = bossCliRunner.calls.filter((c) => c.command === 'getResumePreviewMeta' || c.command === 'resumeDownload');
  assert.equal(dlCalls.length, 0, 'already downloaded resume should skip preview and download');

  const skipEvent = agentService.events.find((e) => e.eventType === 'resume_download_skipped');
  assert.ok(skipEvent, 'should record an explicit skip event');
  assert.equal(skipEvent.payload.reason, 'already_downloaded');
});

test('FollowupLoopService still pursues exchange_wechat after auto-downloading resume in same pass', async () => {
  // 简历到手 ≠ 终止 followup。配置里有 exchange_wechat 但还没换到微信时,
  // 同一轮内仍要点"换微信"。这是 wudan@starcore.com run 489 暴露出的缺陷。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: 'Miya', dataId: 'mia-0', index: 0, hasUnread: true }
    ],
    consentStateMap: {
      'mia-0': { ok: true, consentPending: true, source: 'notice_bar' }
    },
    attachmentStates: {
      'mia-0': { ok: true, present: true, buttonEnabled: true, fileName: 'Miya.pdf' }
    },
    resumePanels: {
      'mia-0': {
        ok: true,
        resume: {
          name: 'Miya', city: '北京', degree: '本科',
          experience: '5年', school: '某大学'
        }
      }
    }
  });
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true, requested: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({
    runId: 489,
    jobKey: 'AI全栈工程师_731184f0',
    mode: 'followup',
    interactionTypes: ['exchange_wechat']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 1, 'resume still downloaded');
  const exchangeCalls = bossCliRunner.calls.filter((c) => c.command === 'clickExchangeAction');
  assert.equal(exchangeCalls.length, 1, 'should also click 换微信 in same pass');
  assert.equal(exchangeCalls[0].actionText, '换微信');
});

test('FollowupLoopService pursues exchange_wechat when phone is collected via popover even without fresh candidate reply', async () => {
  // 候选人只点了"同意电话交换",没在 chat 里发新消息,Step 6 原本会 skip。
  // 但右栏弹窗已显示电话线索 = 候选人已 engaged,配置的 exchange_wechat
  // 仍应在同一轮里点出去。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: 'zs-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'zs-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '你好，有空聊聊吗？', time: '14:00' }
        ]
      }
    },
    contactExchangeStates: {
      'zs-0': {
        ok: true,
        phone: { found: true, collected: true, value: '13800001111' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true, requested: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({
    runId: 491,
    jobKey: 'AI全栈工程师_731184f0',
    mode: 'followup',
    interactionTypes: ['exchange_wechat']
  });

  // 电话照常保存
  const phoneCollected = agentService.actions.find((a) => a.actionType === 'exchange_phone_collected');
  assert.ok(phoneCollected, 'phone should be saved passively');

  // 同一轮里继续点换微信
  const exchangeCalls = bossCliRunner.calls.filter((c) => c.command === 'clickExchangeAction');
  assert.equal(exchangeCalls.length, 1, 'should still click 换微信');
  assert.equal(exchangeCalls[0].actionText, '换微信');
});

test('FollowupLoopService skips when no candidate reply and no contact collected', async () => {
  // 反向用例:右栏没有任何线索 + chat 最后一条仍是 bot 自己 → 保持原 skip 行为,
  // 避免在纯系统通知(如"对方查看了你")场景里乱点 换微信。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: 'ls-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'ls-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '你好', time: '14:00' }
        ]
      }
    }
  });
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true, requested: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({
    runId: 492,
    jobKey: 'AI全栈工程师_731184f0',
    mode: 'followup',
    interactionTypes: ['exchange_wechat']
  });

  const exchangeCalls = bossCliRunner.calls.filter((c) => c.command === 'clickExchangeAction');
  assert.equal(exchangeCalls.length, 0, 'no engagement signal → no 换微信');
  assert.equal(result.stats.skipped, 1);
});

test('FollowupLoopService skips post-resume exchange when contact already collected', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: 'Miya', dataId: 'mia-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      'mia-0': { ok: true, present: true, buttonEnabled: true, fileName: 'Miya.pdf' }
    },
    contactExchangeStates: {
      'mia-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: true, value: 'miya_wx' }
      }
    }
  });
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true, requested: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({
    runId: 490,
    jobKey: 'AI全栈工程师_731184f0',
    mode: 'followup',
    interactionTypes: ['exchange_wechat']
  });

  const exchangeCalls = bossCliRunner.calls.filter((c) => c.command === 'clickExchangeAction');
  assert.equal(exchangeCalls.length, 0, 'wechat already collected → no re-click');
});

test('FollowupLoopService passes plain uid to compute_use push when chat thread state exposes it', async () => {
  const pushes = [];
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: '456-0', index: 0, hasUnread: true, encryptUid: 'enc-uid-1' }
    ],
    threadStates: {
      '456-0': {
        ok: true,
        threadOpen: true,
        activeUid: 'enc-uid-1',
        encryptUid: 'enc-uid-1',
        uid: 546910300
      }
    },
    resumePanels: {
      '456-0': {
        ok: true,
        resume: {
          name: '李四',
          city: '上海',
          degree: '本科',
          experience: '5年',
          school: '清华大学'
        }
      }
    },
    contactExchangeStates: {
      '456-0': {
        ok: true,
        phone: { found: true, collected: true, value: '13800138000' },
        wechat: { found: false, collected: false, value: '' }
      }
    },
    attachmentStates: {
      '456-0': { ok: true, present: true, buttonEnabled: true, fileName: '李四.pdf' }
    }
  });

  const agentService = createMockAgentService();
  agentService.findCandidateSourceTypeById = async () => 'both';
  const computeUsePushService = {
    isEnabled() { return true; },
    async pushFollowupUpdate(payload) {
      pushes.push(payload);
      return { ok: true, status: 200 };
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator(),
    computeUsePushService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 3031, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });
  assert.equal(result.ok, true);

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(pushes.length, 1);
  assert.equal(pushes[0].bossEncryptGeekId, 'enc-uid-1');
  assert.equal(pushes[0].sourceChannelId, '546910300');
  assert.equal(pushes[0].bossConversationId, '546910300');
  assert.equal(pushes[0].phone, '13800138000');
  assert.equal(pushes[0].candidateSourceType, 'both');
  assert.equal(pushes[0].resumePanel?.city, '上海');
  assert.equal(pushes[0].resumePanel?.degree, '本科');
  assert.equal(pushes[0].resumePanel?.experience, '5年');
  assert.equal(pushes[0].resumePanel?.school, '清华大学');
});

test('FollowupLoopService records compute_use rejection response body for contact push diagnostics', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: '456-0', index: 0, hasUnread: true, encryptUid: 'enc-uid-1' }
    ],
    threadStates: {
      '456-0': {
        ok: true,
        threadOpen: true,
        activeUid: 'enc-uid-1',
        encryptUid: 'enc-uid-1',
        uid: 546910300
      }
    },
    contactExchangeStates: {
      '456-0': {
        ok: true,
        phone: { found: true, collected: true, value: '13800138000' },
        wechat: { found: false, collected: false, value: '' }
      }
    },
    attachmentStates: {
      '456-0': { ok: true, present: true, buttonEnabled: true, fileName: '李四.pdf' }
    }
  });

  const agentService = createMockAgentService();
  const computeUsePushService = {
    isEnabled() { return true; },
    async pushFollowupUpdate() {
      return {
        ok: false,
        status: 403,
        reason: 'non_ok_response',
        responseBody: '{"code":"FORBIDDEN","message":"tenant member forbidden"}'
      };
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator(),
    computeUsePushService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 3032, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });
  assert.equal(result.ok, true);

  await new Promise((resolve) => setImmediate(resolve));

  const warning = agentService.events.find((event) =>
    event.eventType === 'followup_loop_warning'
    && event.message.includes('compute-use push failed')
  );
  assert.ok(warning, 'should record compute-use failure warning');
  assert.equal(warning.payload.status, 403);
  assert.equal(warning.payload.reason, 'non_ok_response');
  assert.equal(warning.payload.responseBody, '{"code":"FORBIDDEN","message":"tenant member forbidden"}');
});

test('FollowupLoopService waits briefly after successful resume download before closing preview', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      '123-0': { ok: true, present: true, buttonEnabled: true, fileName: '张三.pdf' }
    }
  });

  const sequence = [];
  const originalCloseResumeDetail = bossCliRunner.closeResumeDetail;
  bossCliRunner.closeResumeDetail = async (opts) => {
    sequence.push({ type: 'closeResumeDetail' });
    return originalCloseResumeDetail.call(bossCliRunner, opts);
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0,
    threadDelayMax: 0,
    // 本用例专测「下载简历后 → 关预览前的 900ms close delay」,拟人停顿是噪声。
    // 拟人停顿开关现已与 threadDelay 阈值解耦、默认 ON,故显式置 false 隔离掉点行
    // 前后/阅读的随机停顿,只留 close delay 供精确断言。
    humanizeJitterEnabled: false,
    resumePreviewCloseDelayMin: 900,
    resumePreviewCloseDelayMax: 900,
    sleep: async (ms) => {
      sequence.push({ type: 'sleep', ms });
    }
  });

  const result = await service.run({ runId: 4010, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });

  assert.equal(result.ok, true);
  assert.deepEqual(sequence, [
    { type: 'sleep', ms: 900 },
    { type: 'closeResumeDetail' }
  ]);
});

test('FollowupLoopService closes resume detail page when download result is incomplete', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '钱七', dataId: '777-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      '777-0': { ok: true, present: true, buttonEnabled: true, fileName: '钱七.pdf' }
    }
  });
  // Override resumeDownload to return incomplete result (missing fileName)
  bossCliRunner.resumeDownload = async (opts) => {
    bossCliRunner.calls.push({ command: 'resumeDownload', ...opts });
    return { ok: true, fileName: '' };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 350, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 0, 'incomplete download should not count as downloaded');
  assert.equal(result.stats.errors, 1);

  const closeCalls = bossCliRunner.calls.filter((c) => c.command === 'closeResumeDetail');
  assert.equal(closeCalls.length, 1, 'should close resume detail page even on incomplete download');
});

test('FollowupLoopService closes resume detail page when download throws error', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '孙八', dataId: '888-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      '888-0': { ok: true, present: true, buttonEnabled: true, fileName: '孙八.pdf' }
    }
  });
  bossCliRunner.resumeDownload = async (opts) => {
    bossCliRunner.calls.push({ command: 'resumeDownload', ...opts });
    throw new Error('network_timeout');
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 351, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'followup' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 0);
  assert.equal(result.stats.errors, 1);

  const closeCalls = bossCliRunner.calls.filter((c) => c.command === 'closeResumeDetail');
  assert.equal(closeCalls.length, 1, 'should close resume detail page even on download error');
});

test('FollowupLoopService requests resume when LLM decides and followup-decision allows', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '您好，有兴趣的话可以发份简历', time: '09:00' },
          { from: '王五', type: 'text', text: '可以的，怎么发？', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'request_resume', reason: 'candidate willing' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 304, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeRequested, 1);

  const reqCall = bossCliRunner.calls.find((c) => c.command === 'clickRequestResume');
  assert.ok(reqCall);
  assert.equal(reqCall.expectedUid, '789-0');

  assert.equal(agentService.actions[0].actionType, 'resume_request_sent');
});

test('FollowupLoopService does not record reply or request resume when send is unverified', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '您好，有兴趣的话可以发份简历', time: '09:00' },
          { from: '王五', type: 'text', text: '可以的，怎么发？', time: '10:00' }
        ]
      }
    }
  });
  bossCliRunner.sendChatMessage = async (opts) => {
    bossCliRunner.calls.push({ command: 'sendChatMessage', ...opts });
    return { ok: true, sent: true, verified: false, method: 'button_click_unverified' };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'request_resume', replyText: '您好，方便发一份简历吗？', reason: 'candidate willing' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 352, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.replied, 0);
  assert.equal(result.stats.resumeRequested, 0);
  assert.equal(result.stats.errors, 1);
  assert.equal(agentService.messages.filter((item) => item.direction === 'outbound' && !item.bossMessageId?.startsWith('thread:')).length, 0);
  assert.equal(agentService.messages.filter((item) => item.bossMessageId?.startsWith('thread:')).length, 2);
  assert.equal(agentService.actions.length, 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickRequestResume'), false);
});

test('FollowupLoopService stops before the next protocol action when third-party warning appears after sending a message', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '您好', time: '09:00' },
          { from: '王五', type: 'text', text: '可以发简历', time: '10:00' }
        ]
      }
    }
  });
  let messageSent = false;
  bossCliRunner.sendChatMessage = async (opts) => {
    bossCliRunner.calls.push({ command: 'sendChatMessage', ...opts });
    messageSent = true;
    return { ok: true, sent: true, verified: true };
  };
  bossCliRunner.inspectTopPageAuthState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectTopPageAuthState', ...opts });
    return messageSent
      ? {
        ok: true,
        blocked: true,
        reason: 'boss_third_party_tool_warning',
        diagnostic: { href: 'https://www.zhipin.com/web/chat/index', onThirdPartyToolWarning: true }
      }
      : {
        ok: true,
        blocked: false,
        reason: null,
        diagnostic: { href: 'https://www.zhipin.com/web/chat/index', onThirdPartyToolWarning: false }
      };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'request_resume', replyText: '方便发一份简历吗？', reason: 'candidate willing' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  await assert.rejects(
    service.run({ runId: 353, jobKey: '面点师傅（B0038011）_8eca6cad' }),
    (error) => error.reason === 'boss_third_party_tool_warning'
  );

  assert.equal(agentService.failures.length, 1);
  assert.equal(agentService.failures[0].message, 'boss_third_party_tool_warning');
  assert.equal(agentService.messages.filter((message) => message.direction === 'outbound'
    && !message.bossMessageId?.startsWith('thread:')).length, 1, 'confirmed send should be recorded before stopping');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'clickRequestResume'), false);
});

test('FollowupLoopService syncs repeated visible messages with distinct message ids', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: '王五', type: 'text', text: '好的', time: '10:00' },
          { from: '王五', type: 'text', text: '好的', time: '10:00' },
          { from: 'me', type: 'text', text: '收到', time: '10:01' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const seenIds = new Set();
  const persistedMessages = [];
  agentService.recordMessage = async (payload) => {
    if (seenIds.has(payload.bossMessageId)) {
      return { ok: true, duplicated: true, messageId: null };
    }
    seenIds.add(payload.bossMessageId);
    persistedMessages.push(payload);
    return { ok: true, duplicated: false, messageId: persistedMessages.length };
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'sync only' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 355, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.messagesSynced, 3);
  assert.equal(persistedMessages.length, 3);
  assert.equal(new Set(persistedMessages.map((item) => item.bossMessageId)).size, 3);
});

test('FollowupLoopService does not count duplicated synced messages', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: '王五', type: 'text', text: '可以的，怎么发？', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.recordMessage = async () => ({ ok: true, duplicated: true, messageId: null });

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already synced' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 356, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.messagesSynced, 0);
  assert.equal(agentService.events.some((item) => item.eventType === 'messages_synced'), false);
});

test('FollowupLoopService does not record resume request when confirm dialog never appears', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: '789-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: '王五', type: 'text', text: '可以的，怎么发？', time: '10:00' }
        ]
      }
    }
  });
  bossCliRunner.clickRequestResume = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickRequestResume', ...opts });
    return { ok: true, requested: false, confirmed: false };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'request_resume', reason: 'candidate willing' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 353, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeRequested, 0);
  assert.equal(result.stats.errors, 1);
  assert.equal(agentService.actions.length, 0);
});

test('FollowupLoopService sends a warmup reply before requesting resume when button is disabled', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '郭建敏', dataId: '31758964-0', index: 0, hasUnread: true }
    ],
    resumeRequestStates: {
      '31758964-0': [
        { ok: true, found: true, enabled: false, disabled: true, hintText: '双方回复后可用' },
        { ok: true, found: true, enabled: true, disabled: false, hintText: '' }
      ]
    },
    messageResults: {
      '31758964-0': {
        ok: true,
        messages: [
          { from: '郭建敏', type: 'text', text: '您好！希望您可以看一下我的资料，期待能有更深入地沟通！非常感谢！', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'request_resume', reason: 'candidate willing' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 354, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.replied, 1);
  assert.equal(result.stats.resumeRequested, 1);

  const sendCall = bossCliRunner.calls.find((c) => c.command === 'sendChatMessage');
  assert.equal(sendCall.text, '您好，方便的话也可以发我一份简历，我进一步看下。');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickRequestResume'), true);
});

test('FollowupLoopService sweeps after warmup reply even when resume request stays blocked', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '宋一', dataId: 'warmup-blocked-0', index: 0, hasUnread: true, encryptUid: 'uid-warmup-blocked' },
      { name: '周二', dataId: 'warmup-next-0', index: 1, hasUnread: true, encryptUid: 'uid-warmup-next' }
    ],
    threadStates: {
      'warmup-blocked-0': { ok: true, threadOpen: true, activeUid: 'uid-warmup-blocked', encryptUid: 'uid-warmup-blocked' },
      'warmup-next-0': { ok: true, threadOpen: true, activeUid: 'uid-warmup-next', encryptUid: 'uid-warmup-next' }
    },
    resumeRequestStates: {
      'warmup-blocked-0': [
        { ok: true, found: true, enabled: false, disabled: true, hintText: '双方回复后可用' },
        { ok: true, found: true, enabled: false, disabled: true, hintText: '双方回复后可用' }
      ]
    },
    messageResults: {
      'warmup-blocked-0': {
        ok: true,
        messages: [{ from: '宋一', type: 'text', text: '怎么发简历？', time: '10:00' }]
      },
      'warmup-next-0': {
        ok: true,
        messages: [{ from: 'me', type: 'text', text: '您好', time: '10:01' }]
      }
    },
    previewMeta: {
      362: { ok: true, encryptResumeId: 'resume-warmup-blocked' }
    },
    downloadResults: {
      362: { ok: true, fileName: '宋一的简历.pdf', sha256: 'sha-warmup-blocked', storedPath: 'resumes/warmup-blocked.pdf' }
    }
  });

  let warmupSent = false;
  bossCliRunner.sendChatMessage = async (opts) => {
    bossCliRunner.calls.push({ command: 'sendChatMessage', ...opts });
    warmupSent = true;
    return { ok: true, sent: true, verified: true };
  };
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    const lastClick = bossCliRunner.calls.slice().reverse().find((call) => call.command === 'clickChatRow');
    if (lastClick?.dataId === 'warmup-blocked-0' && warmupSent) {
      return { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '宋一的简历.pdf' };
    }
    return { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([
      { action: 'request_resume', reason: 'candidate asks how to send resume' }
    ]),
    maxThreads: 2,
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMax: 0,
    activeThreadLeaveSweepSettleMs: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 362,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    interactionTypes: ['request_resume']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeRequested, 0);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'clickRequestResume'), false);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'resumeDownload'), true);
});

test('FollowupLoopService downloads resume that appears immediately after resume request', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李雨晴', dataId: 'late-resume-0', index: 0, hasUnread: true, encryptUid: 'uid-late-resume' }
    ],
    threadStates: {
      'late-resume-0': { ok: true, threadOpen: true, activeUid: 'uid-late-resume', encryptUid: 'uid-late-resume' }
    },
    messageResults: {
      'late-resume-0': {
        ok: true,
        messages: [
          { from: '李雨晴', type: 'text', text: '您好，期待进一步交流', time: '10:00' }
        ]
      }
    },
    previewMeta: {
      355: { ok: true, encryptResumeId: 'resume-late-1' }
    },
    downloadResults: {
      355: { ok: true, fileName: '李雨晴的简历.pdf', sha256: 'sha-late', storedPath: 'resumes/late.pdf' }
    }
  });

  let requestClicked = false;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    return requestClicked
      ? { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '李雨晴的简历.pdf' }
      : { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };
  bossCliRunner.clickRequestResume = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickRequestResume', ...opts });
    requestClicked = true;
    return { ok: true, requested: true, confirmed: true, verification: { method: 'resume_attachment_visible' } };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply_with_actions', replyText: '我先看看你的简历哈', reason: 'candidate willing' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 355, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeRequested, 1);
  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(agentService.actions.some((action) => action.actionType === 'resume_request_sent'), true);
  assert.equal(agentService.actions.some((action) => action.actionType === 'resume_downloaded'), true);
  assert.equal(agentService.attachments.some((attachment) => attachment.status === 'downloaded'), true);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'resumeDownload'), true);
});

test('FollowupLoopService only does a light post-request attachment probe when no material signal exists', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: 'no-fast-resume-0', index: 0, hasUnread: true, encryptUid: 'uid-no-fast-resume' }
    ],
    threadStates: {
      'no-fast-resume-0': { ok: true, threadOpen: true, activeUid: 'uid-no-fast-resume', encryptUid: 'uid-no-fast-resume' }
    },
    messageResults: {
      'no-fast-resume-0': {
        ok: true,
        messages: [
          { from: '李四', type: 'text', text: '您好，想了解岗位', time: '10:00' }
        ]
      }
    }
  });

  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    return { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };

  const sleeps = [];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply_with_actions', replyText: '我先看看你的简历哈', reason: 'candidate willing' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumeRequestAttachmentPollIntervalMs: 750,
    resumeRequestAttachmentProbeAttempts: 1,
    activeThreadLeaveSweepSettleMs: 0,
    sleep: async (ms) => { sleeps.push(ms); }
  });

  const result = await service.run({ runId: 357, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeRequested, 1);
  assert.equal(result.stats.resumeDownloaded, 0);
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'inspectAttachmentState').length, 3);
  assert.equal(sleeps.includes(750), false, 'post-request no-signal path must not blind-wait through the poll interval');
});

test('FollowupLoopService uses explicit resume attachment poll interval even when thread delay is zero', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: 'signal-resume-0', index: 0, hasUnread: true, encryptUid: 'uid-signal-resume' }
    ],
    threadStates: {
      'signal-resume-0': { ok: true, threadOpen: true, activeUid: 'uid-signal-resume', encryptUid: 'uid-signal-resume' }
    },
    messageResults: {
      'signal-resume-0': {
        ok: true,
        messages: [
          { from: '王五', type: 'text', text: '您好，想了解岗位', time: '10:00' }
        ]
      }
    },
    resumeRequestStates: {
      'signal-resume-0': { ok: true, found: false, enabled: false, disabled: false, attachmentPresent: true }
    },
    previewMeta: {
      358: { ok: true, encryptResumeId: 'resume-signal-1' }
    },
    downloadResults: {
      358: { ok: true, fileName: '王五的简历.pdf', sha256: 'sha-signal', storedPath: 'resumes/signal.pdf' }
    }
  });

  let inspectCount = 0;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    inspectCount += 1;
    return inspectCount >= 3
      ? { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '王五的简历.pdf' }
      : { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };

  const sleeps = [];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply_with_actions', replyText: '我先看看你的简历哈', reason: 'candidate willing' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMax: 0,
    resumeRequestAttachmentPollIntervalMs: 5,
    resumeRequestAttachmentPollAttempts: 3,
    sleep: async (ms) => { sleeps.push(ms); }
  });

  const result = await service.run({ runId: 358, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(sleeps.includes(5), true, 'resume attachment polling should use its own interval, not threadDelay');
});

test('FollowupLoopService sweeps active thread before switching so read-by-open resume is not lost', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '刘一', dataId: 'leave-sweep-0', index: 0, hasUnread: true, encryptUid: 'uid-leave-sweep' },
      { name: '陈二', dataId: 'next-thread-0', index: 1, hasUnread: true, encryptUid: 'uid-next-thread' }
    ],
    threadStates: {
      'leave-sweep-0': { ok: true, threadOpen: true, activeUid: 'uid-leave-sweep', encryptUid: 'uid-leave-sweep' },
      'next-thread-0': { ok: true, threadOpen: true, activeUid: 'uid-next-thread', encryptUid: 'uid-next-thread' }
    },
    messageResults: {
      'leave-sweep-0': {
        ok: true,
        messages: [{ from: '刘一', type: 'text', text: '您好，电话可以交换', time: '10:00' }]
      },
      'next-thread-0': {
        ok: true,
        messages: [{ from: 'me', type: 'text', text: '您好', time: '10:01' }]
      }
    },
    previewMeta: {
      359: { ok: true, encryptResumeId: 'resume-leave-sweep' }
    },
    downloadResults: {
      359: { ok: true, fileName: '刘一的简历.pdf', sha256: 'sha-leave-sweep', storedPath: 'resumes/leave-sweep.pdf' }
    }
  });

  let resumeAppearedWhileThreadStayedOpen = false;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    const lastClick = bossCliRunner.calls.slice().reverse().find((call) => call.command === 'clickChatRow');
    if (lastClick?.dataId === 'leave-sweep-0' && resumeAppearedWhileThreadStayedOpen) {
      return { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '刘一的简历.pdf' };
    }
    return { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true };
  };

  let sleepCount = 0;
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply_with_actions', replyText: '可以，我点一下换电话', reason: 'candidate willing' }
    ]),
    maxThreads: 2,
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMax: 0,
    activeThreadLeaveSweepSettleMs: 0,
    sleep: async () => {
      sleepCount += 1;
      if (sleepCount >= 2) {
        resumeAppearedWhileThreadStayedOpen = true;
      }
    }
  });

  const result = await service.run({
    runId: 359,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    interactionTypes: ['exchange_phone']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'resumeDownload'), true);
  const secondClickIndex = bossCliRunner.calls.findIndex((call) => call.command === 'clickChatRow' && call.dataId === 'next-thread-0');
  const downloadIndex = bossCliRunner.calls.findIndex((call) => call.command === 'resumeDownload');
  assert.ok(downloadIndex > -1 && secondClickIndex > -1 && downloadIndex < secondClickIndex, 'resume should be swept before switching to the next thread');
});

test('FollowupLoopService skips leave sweep when no protocol action or response-seeking reply ran', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '许一', dataId: 'no-action-flush-0', index: 0, hasUnread: true, encryptUid: 'uid-no-action-flush' },
      { name: '赵二', dataId: 'no-action-next-0', index: 1, hasUnread: true, encryptUid: 'uid-no-action-next' }
    ],
    threadStates: {
      'no-action-flush-0': { ok: true, threadOpen: true, activeUid: 'uid-no-action-flush', encryptUid: 'uid-no-action-flush' },
      'no-action-next-0': { ok: true, threadOpen: true, activeUid: 'uid-no-action-next', encryptUid: 'uid-no-action-next' }
    },
    messageResults: {
      'no-action-flush-0': {
        ok: true,
        messages: [{ from: '许一', type: 'text', text: '好的，我稍后发您', time: '10:00' }]
      },
      'no-action-next-0': {
        ok: true,
        messages: [{ from: 'me', type: 'text', text: '您好', time: '10:01' }]
      }
    },
    previewMeta: {
      360: { ok: true, encryptResumeId: 'resume-no-action-flush' }
    },
    downloadResults: {
      360: { ok: true, fileName: '许一的简历.pdf', sha256: 'sha-no-action-flush', storedPath: 'resumes/no-action-flush.pdf' }
    }
  });

  let resumeAppearedWhileOpen = false;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    const lastClick = bossCliRunner.calls.slice().reverse().find((call) => call.command === 'clickChatRow');
    if (lastClick?.dataId === 'no-action-flush-0' && resumeAppearedWhileOpen) {
      return { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '许一的简历.pdf' };
    }
    return { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([
      { noReplyNeeded: true, replyText: '', reason: 'candidate said later' }
    ]),
    maxThreads: 2,
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMax: 0,
    activeThreadLeaveSweepSettleMs: 0,
    sleep: async () => { resumeAppearedWhileOpen = true; }
  });

  const result = await service.run({
    runId: 360,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    interactionTypes: ['request_resume']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 0);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'clickRequestResume'), false);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'resumeDownload'), false);
});

test('FollowupLoopService leave-thread flush accepts contact consent and persists exchanged phone', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '钱一', dataId: 'contact-flush-0', index: 0, hasUnread: true, encryptUid: 'uid-contact-flush' }
    ],
    threadStates: {
      'contact-flush-0': { ok: true, threadOpen: true, activeUid: 'uid-contact-flush', encryptUid: 'uid-contact-flush' }
    },
    messageResults: {
      'contact-flush-0': {
        ok: true,
        messages: [{ from: '钱一', type: 'text', text: '电话我发您', time: '10:00' }]
      }
    }
  });

  let contactConsentAppeared = false;
  bossCliRunner.inspectContactRequestConsentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectContactRequestConsentState', ...opts });
    return contactConsentAppeared
      ? { ok: true, consentPending: true, contactType: 'phone', source: 'notice_bar' }
      : { ok: true, consentPending: false, source: null };
  };
  bossCliRunner.inspectContactExchangeState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectContactExchangeState', ...opts });
    return contactConsentAppeared
      ? {
        ok: true,
        phone: { found: true, collected: true, value: '13800138000', valueSource: 'boss_ui' },
        wechat: { found: true, collected: false, value: '' }
      }
      : {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      };
  };
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    contactConsentAppeared = true;
    return { ok: true, confirmed: true };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply', replyText: '我点一下交换电话，方便后面沟通。', reason: 'candidate offered phone' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    activeThreadLeaveSweepSettleMs: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 361,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    interactionTypes: ['exchange_phone']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.contactConsentAccepted, 1);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'acceptContactRequestConsent'), true);
  assert.equal(agentService.contactUpdates.some((item) => item.phone === '13800138000'), true);
  assert.equal(agentService.actions.some((action) => action.actionType === 'exchange_phone_collected'), true);
});

test('FollowupLoopService stops remaining protocol actions when post-request resume is unfit', async () => {
  const resumePanel = {
    name: '张三', gender: '男', age: '28岁', experience: '4年', degree: '本科', activeTime: '本周活跃',
    workHistory: ['2021-2024 某公司 面点师'], education: ['2018-2021 某职校 烹饪'],
    jobChatting: '面点师傅', expect: '重庆 5-10K'
  };
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: 'late-unfit-0', index: 0, hasUnread: true, encryptUid: 'uid-late-unfit' }
    ],
    threadStates: {
      'late-unfit-0': { ok: true, threadOpen: true, activeUid: 'uid-late-unfit', encryptUid: 'uid-late-unfit' }
    },
    messageResults: {
      'late-unfit-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '您好，想了解岗位', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      'late-unfit-0': { ok: true, resume: resumePanel }
    },
    previewMeta: {
      356: { ok: true, encryptResumeId: 'resume-late-unfit' }
    },
    downloadResults: {
      356: { ok: true, fileName: '张三的简历.pdf', sha256: 'sha-unfit', storedPath: 'resumes/unfit.pdf' }
    }
  });

  let requestClicked = false;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    return requestClicked
      ? { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '张三的简历.pdf' }
      : { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };
  bossCliRunner.clickRequestResume = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickRequestResume', ...opts });
    requestClicked = true;
    resumePanel.workHistory = ['2024 某公司 应届生实习'];
    return { ok: true, requested: true, confirmed: true, verification: { method: 'resume_attachment_visible' } };
  };
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, exchanged: true };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => cHitJobContext();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply_with_actions', replyText: '我先看看你的简历哈', reason: 'candidate willing' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 356,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    interactionTypes: ['request_resume', 'exchange_phone']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(result.stats.skippedByResumeStage, 1);
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'markCandidateUnfit').length, 1);
  assert.equal(bossCliRunner.calls.filter((call) => call.command === 'clickExchangeAction').length, 0);
});

test('FollowupLoopService skips threads where last message is from self', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '赵六', dataId: '101-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '101-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '你好', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 305, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.stats.skipped, 1);
  assert.equal(result.stats.replied, 0);
});

test('FollowupLoopService completes when no unread threads visible', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  const agentService = createMockAgentService();

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 306, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.processed, 0);
  assert.equal(agentService.completions.length, 1);
  assert.equal(agentService.completions[0].payload.reason, 'no_unread_threads');

  const navCalls = bossCliRunner.calls.filter((c) => c.command === 'navigateTo');
  // followup 零候选也选过职位筛选:必须软导航离开清掉筛选残留(否则后续 drain 只见单岗未读),
  // 但不得 force reload。
  assert.equal(navCalls.length, 2, 'empty followup completion must park away to clear the job filter');
  assert.equal(navCalls[0].url, 'https://www.zhipin.com/web/chat/index');
  assert.notEqual(navCalls[0].force, true);
  assert.equal(navCalls[1].url, 'https://www.zhipin.com/web/chat/recommend');
  assert.notEqual(navCalls[1].force, true);
});

test('FollowupLoopService mode=rechat enters rechat phase when unread list is empty', async () => {
  const originUrl = 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1';
  const rechatThread = {
    name: '王复聊',
    dataId: 'rechat-only-0',
    index: 0,
    encryptUid: 'enc-rechat-only',
    lastTime: '昨天'
  };
  const bossCliRunner = createMockBossCliRunner({
    bindResult: { ok: true, session: { targetId: 'tab-1', tabUrl: originUrl } },
    visibleThreads: [],
    threadStates: {
      'rechat-only-0': { ok: true, threadOpen: true, activeUid: 'enc-rechat-only', encryptUid: 'enc-rechat-only' }
    },
    messageResults: {
      'rechat-only-0': {
        ok: true,
        messages: [
          { from: '王复聊', type: 'text', text: '您好，可以了解一下吗？', time: '昨天' }
        ]
      }
    }
  });
  bossCliRunner.selectChatAllFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatAllFilter', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatList', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };
  };

  let listCall = 0;
  bossCliRunner.inspectVisibleChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectVisibleChatList', ...opts });
    listCall += 1;
    if (listCall === 1) return { ok: true, threads: [rechatThread], total: 1 };
    if (listCall === 2) {
      return {
        ok: true,
        threads: [{ name: '老候选人', dataId: 'old-0', index: 1, encryptUid: 'enc-old', lastTime: '01月01日' }],
        total: 1
      };
    }
    return { ok: true, threads: [rechatThread], total: 1 };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply', replyText: '您好，可以的，我给您介绍一下岗位情况。', reason: 'candidate_replied' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    rechatActiveMinutesStart: 0,
    rechatActiveMinutesEnd: 1440,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3061,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    mode: 'rechat',
    interactionTypes: ['request_resume']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.rechatSent, 1);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'selectChatAllFilter'), true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'selectChatUnreadFilter'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), true);
  assert.ok(agentService.events.some((event) => event.eventType === 'rechat_queue_built'));
  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  assert.deepEqual(navCalls.map((call) => call.url), [
    'https://www.zhipin.com/web/chat/index',
    originUrl
  ]);
  assert.notEqual(navCalls[1].force, true);
});

test('FollowupLoopService rechat leave-thread flush downloads resume after a sent rechat message', async () => {
  const rechatThread = {
    name: '周复聊',
    dataId: 'rechat-flush-0',
    index: 0,
    encryptUid: 'enc-rechat-flush',
    lastTime: '昨天'
  };
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    threadStates: {
      'rechat-flush-0': { ok: true, threadOpen: true, activeUid: 'enc-rechat-flush', encryptUid: 'enc-rechat-flush' }
    },
    messageResults: {
      'rechat-flush-0': {
        ok: true,
        messages: [
          { from: '周复聊', type: 'text', text: '我晚点发简历', time: '昨天' }
        ]
      }
    },
    previewMeta: {
      3062: { ok: true, encryptResumeId: 'resume-rechat-flush' }
    },
    downloadResults: {
      3062: { ok: true, fileName: '周复聊的简历.pdf', sha256: 'sha-rechat-flush', storedPath: 'resumes/rechat-flush.pdf' }
    }
  });
  bossCliRunner.selectChatAllFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatAllFilter', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatList', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };

  let listCall = 0;
  bossCliRunner.inspectVisibleChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectVisibleChatList', ...opts });
    listCall += 1;
    if (listCall === 1) return { ok: true, threads: [rechatThread], total: 1 };
    if (listCall === 2) {
      return {
        ok: true,
        threads: [{ name: '很久前', dataId: 'old-rechat-0', index: 1, encryptUid: 'enc-old-rechat', lastTime: '01月01日' }],
        total: 1
      };
    }
    return { ok: true, threads: [rechatThread], total: 1 };
  };

  let resumeAppearedAfterRechatReturn = false;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    return resumeAppearedAfterRechatReturn
      ? { ok: true, present: true, buttonEnabled: true, buttonDisabled: false, fileName: '周复聊的简历.pdf' }
      : { ok: true, present: false, buttonEnabled: false, buttonDisabled: false, fileName: '' };
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply', replyText: '好的，方便的话您晚点发我看下。', reason: 'wait for candidate resume' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    rechatActiveMinutesStart: 0,
    rechatActiveMinutesEnd: 1440,
    activeThreadLeaveSweepSettleMs: 10,
    resumePreviewCloseDelayMax: 0,
    sleep: async (ms) => {
      if (ms === 10 && bossCliRunner.calls.some((call) => call.command === 'clickChatRow' && call.dataId === 'rechat-flush-0')) {
        resumeAppearedAfterRechatReturn = true;
      }
    }
  });

  const result = await service.run({
    runId: 3062,
    jobKey: '面点师傅（B0038011）_8eca6cad',
    mode: 'rechat',
    interactionTypes: ['request_resume']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeDownloaded, 1);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'resumeDownload'), true);
});

test('FollowupLoopService fails when browser bind fails', async () => {
  const bossCliRunner = createMockBossCliRunner();
  bossCliRunner.bindTarget = async () => { throw new Error('boss_target_not_found'); };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 307, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, false);
  assert.equal(agentService.failures.length, 1);
});

test('FollowupLoopService fails when job filter fails', async () => {
  const bossCliRunner = createMockBossCliRunner();
  bossCliRunner.selectChatJobFilter = async () => { throw new Error('boss_chat_job_not_in_filter'); };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 308, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'job_filter_failed');
});

test('FollowupLoopService records message read failures and trips breaker', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '候选人A', dataId: 'a-0', index: 0, hasUnread: true },
      { name: '候选人B', dataId: 'b-0', index: 1, hasUnread: true },
      { name: '候选人C', dataId: 'c-0', index: 2, hasUnread: true }
    ]
  });
  bossCliRunner.readOpenThreadMessages = async (opts) => {
    bossCliRunner.calls.push({ command: 'readOpenThreadMessages', ...opts });
    throw new Error('boss_chat_message_list_not_found');
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 3090, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'message_read_failed_breaker');
  assert.equal(result.stats.errors, 3);
  assert.equal(agentService.failures.length, 1);
  assert.equal(agentService.failures[0].message, 'message_read_failed_breaker');
  assert.equal(agentService.events.filter((e) => e.eventType === 'followup_message_read_failed').length, 3);
});

test('FollowupLoopService trips breaker when clicked threads never expose thread state', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '候选人A', dataId: 'a-0', index: 0, hasUnread: true },
      { name: '候选人B', dataId: 'b-0', index: 1, hasUnread: true },
      { name: '候选人C', dataId: 'c-0', index: 2, hasUnread: true }
    ],
    threadStates: {
      'a-0': { ok: true, threadOpen: false },
      'b-0': { ok: true, threadOpen: false },
      'c-0': { ok: true, threadOpen: false }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 3091, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'thread_state_unavailable_breaker');
  assert.equal(result.stats.errors, 3);
  assert.equal(agentService.failures.length, 1);
  assert.equal(agentService.failures[0].message, 'thread_state_unavailable_breaker');
  assert.equal(agentService.events.filter((e) => e.eventType === 'followup_thread_state_unavailable').length, 3);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'readOpenThreadMessages').length, 0);
});

test('FollowupLoopService continues on LLM failure with error count', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '候选人A', dataId: 'a-0', index: 0, hasUnread: true },
      { name: '候选人B', dataId: 'b-0', index: 1, hasUnread: true }
    ],
    messageResults: {
      'a-0': { ok: true, messages: [{ from: '候选人A', type: 'text', text: '有兴趣', time: '10:00' }] },
      'b-0': { ok: true, messages: [{ from: '候选人B', type: 'text', text: '想了解', time: '09:00' }] }
    }
  });

  const agentService = createMockAgentService();
  let callCount = 0;
  const llmEvaluator = {
    async chat() {
      callCount += 1;
      if (callCount === 1) throw new Error('llm_timeout');
      return JSON.stringify({ action: 'reply', replyText: '您好', reason: 'respond' });
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 309, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.processed, 2);
  assert.equal(result.stats.errors, 1);
  assert.equal(result.stats.replied, 1);
});

test('FollowupLoopService records checkpoint events per thread', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: 'A', dataId: 'd1', index: 0, hasUnread: true },
      { name: 'B', dataId: 'd2', index: 1, hasUnread: true }
    ],
    messageResults: {
      'd1': { ok: true, messages: [{ from: 'A', type: 'text', text: '好', time: '1' }] },
      'd2': { ok: true, messages: [{ from: 'B', type: 'text', text: '好', time: '2' }] }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'ack' },
    { action: 'skip', reason: 'ack' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 310, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const checkpoints = agentService.events.filter((e) => e.eventType === 'followup_checkpoint');
  assert.equal(checkpoints.length, 2);
});

test('FollowupLoopService in chat mode notes attachments but does not download', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '候选人C', dataId: 'c-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      'c-0': { ok: true, present: true, buttonEnabled: true }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 311, jobKey: '面点师傅（B0038011）_8eca6cad', mode: 'chat' });

  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 0);

  const dlCalls = bossCliRunner.calls.filter((c) => c.command === 'resumeDownload');
  assert.equal(dlCalls.length, 0);
});

test('FollowupLoopService calls upsertCandidate for each processed thread', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '候选人X', dataId: 'x-0', index: 0, hasUnread: true },
      { name: '候选人Y', dataId: 'y-0', index: 1, hasUnread: true }
    ],
    messageResults: {
      'x-0': { ok: true, messages: [{ from: '候选人X', type: 'text', text: '你好', time: '1' }] },
      'y-0': { ok: true, messages: [{ from: '候选人Y', type: 'text', text: '有兴趣', time: '2' }] }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'ack' },
    { action: 'skip', reason: 'ack' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 312, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.ok(agentService.candidateUpserts.length >= 2);
  assert.ok(agentService.candidateUpserts.some((item) =>
    item.name === '候选人X'
    && item.bossEncryptGeekId === 'x-0'
    && item.status === 'greeted'
  ));
  assert.ok(agentService.candidateUpserts.some((item) =>
    item.name === '候选人Y'
    && item.bossEncryptGeekId === 'y-0'
    && item.status === 'greeted'
  ));
});

test('FollowupLoopService falls back to findLatestCandidateByGeekId when upsert fails', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '候选人Z', dataId: 'z-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'z-0': { ok: true, messages: [{ from: '候选人Z', type: 'text', text: '好的', time: '1' }] }
    }
  });

  const agentService = createMockAgentService();
  agentService.upsertCandidate = async () => { throw new Error('job_not_found'); };

  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '您好', reason: 'respond' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 313, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.replied, 1);
});

test('FollowupLoopService accepts resume consent before checking attachment state', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '陶洪', dataId: '541-0', index: 0, hasUnread: true }
    ],
    consentStateMap: {
      '541-0': { ok: true, consentPending: true, source: 'notice_bar' }
    },
    attachmentStates: {
      '541-0': { ok: true, present: true, buttonEnabled: true, fileName: '陶洪简历.pdf' }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 314, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.consentAccepted, 1);
  assert.equal(result.stats.attachmentFound, 1);
  assert.equal(result.stats.resumeDownloaded, 1);

  const consentCalls = bossCliRunner.calls.filter((c) => c.command === 'acceptResumeConsent');
  assert.equal(consentCalls.length, 1, 'should call acceptResumeConsent');

  const attachmentCalls = bossCliRunner.calls.filter((c) => c.command === 'inspectAttachmentState');
  assert.equal(attachmentCalls.length, 1, 'should check attachment state after consent');

  const consentEvents = agentService.events.filter((e) => e.eventType === 'resume_consent_accepted');
  assert.equal(consentEvents.length, 1);
  assert.equal(consentEvents[0].payload.source, 'notice_bar');
});

test('FollowupLoopService skips consent when not pending', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '在的', time: '1' }] }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'ack' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 315, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.consentAccepted, 0);

  const consentCheckCalls = bossCliRunner.calls.filter((c) => c.command === 'inspectResumeConsentState');
  assert.ok(consentCheckCalls.length >= 1, 'should still check consent state');

  const acceptCalls = bossCliRunner.calls.filter((c) => c.command === 'acceptResumeConsent');
  assert.equal(acceptCalls.length, 0, 'should not call acceptResumeConsent when not pending');
});

test('interactionTypesToRequiredInfo maps each configured action to its lead key, dedup + drop unknowns', () => {
  assert.deepEqual(interactionTypesToRequiredInfo(['request_resume']), ['resume']);
  assert.deepEqual(interactionTypesToRequiredInfo(['exchange_wechat']), ['wechat']);
  assert.deepEqual(interactionTypesToRequiredInfo(['exchange_phone']), ['phone']);
  assert.deepEqual(
    interactionTypesToRequiredInfo(['request_resume', 'exchange_wechat', 'exchange_phone']),
    ['resume', 'wechat', 'phone']
  );
  assert.deepEqual(interactionTypesToRequiredInfo(['exchange_wechat', 'exchange_wechat']), ['wechat']);
  assert.deepEqual(interactionTypesToRequiredInfo(['unknown_action']), []);
  assert.deepEqual(interactionTypesToRequiredInfo([]), []);
  assert.deepEqual(interactionTypesToRequiredInfo(null), []);
});

test('parseChatDecision parses valid reply', () => {
  const result = parseChatDecision('{"action":"reply","replyText":"您好！","reason":"interested"}');
  assert.equal(result.action, 'reply');
  assert.equal(result.replyText, '您好！');
});

test('parseChatDecision parses request_resume', () => {
  const result = parseChatDecision('{"action":"request_resume","reason":"ready"}');
  assert.equal(result.action, 'request_resume');
});

test('parseChatDecision defaults to reply with empty text on bad JSON', () => {
  // 新流程下 action 字段已被 #processOneThread 忽略 —— 但 parseChatDecision 仍要
  // 给一个合理默认,避免下游 if 分支 crash。replyText 留空 + reason 标 parse_failed,
  // 调用方会把空 replyText 视为"不发消息"。
  const result = parseChatDecision('not json');
  assert.equal(result.action, 'reply');
  assert.equal(result.replyText, '');
  assert.match(result.reason, /parse_failed/);
});

test('parseChatDecision strips markdown code fences', () => {
  const result = parseChatDecision('```json\n{"action":"reply","replyText":"hi","reason":"ok"}\n```');
  assert.equal(result.action, 'reply');
});

test('extractJobNameShort extracts name before parentheses', () => {
  assert.equal(extractJobNameShort('面点师傅（B0038011）'), '面点师傅');
  assert.equal(extractJobNameShort('健康顾问（B0047007）'), '健康顾问');
  assert.equal(extractJobNameShort('销售专员'), '销售专员');
  assert.equal(extractJobNameShort(''), '');
});

test('FollowupLoopService stops early when signal is aborted', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true },
      { name: '李四', dataId: '123-1', index: 1, hasUnread: true },
      { name: '王五', dataId: '123-2', index: 2, hasUnread: true }
    ],
    messageResults: {
      '123-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] },
      '123-1': { ok: true, messages: [{ from: '李四', type: 'text', text: '你好', time: '10:01' }] },
      '123-2': { ok: true, messages: [{ from: '王五', type: 'text', text: '你好', time: '10:02' }] }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '您好', reason: 'greeting' },
    { action: 'reply', replyText: '您好', reason: 'greeting' },
    { action: 'reply', replyText: '您好', reason: 'greeting' }
  ]);

  const ac = new AbortController();
  const origRecordRunEvent = agentService.recordRunEvent.bind(agentService);
  let checkpointCount = 0;
  agentService.recordRunEvent = async (payload) => {
    const result = await origRecordRunEvent(payload);
    if (payload.eventType === 'followup_checkpoint') {
      checkpointCount += 1;
      if (checkpointCount >= 1) ac.abort();
    }
    return result;
  };

  const stopCalls = [];
  agentService.stopRun = async (payload) => {
    stopCalls.push(payload);
    return { ok: true, status: 'stopped' };
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    maxThreads: 10,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 300, jobKey: 'test-job', signal: ac.signal });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'manually_stopped');
  assert.equal(stopCalls.length, 1);
  assert.equal(stopCalls[0].message, 'manually_stopped');
  assert.equal(agentService.failures.length, 0, 'should not call failRun');

  const stoppedEvent = agentService.events.find((e) => e.eventType === 'followup_loop_stopped');
  assert.ok(stoppedEvent, 'should record followup_loop_stopped event');
});

test('normalizeContactValue extracts phone digits and preserves wechat id', () => {
  assert.equal(normalizeContactValue('15339228914', 'phone'), '15339228914');
  assert.equal(normalizeContactValue('  139-1234-5678 ', 'phone'), '13912345678');
  assert.equal(normalizeContactValue('abc', 'phone'), '');
  assert.equal(normalizeContactValue('15339228914复制微信号', 'wechat'), '15339228914');
  assert.equal(normalizeContactValue('wx_abc-123', 'wechat'), 'wx_abc-123');
  assert.equal(normalizeContactValue(undefined, 'phone'), '');
  // 候选人直发被 BOSS 打码的微信号(**** / ＊＊＊＊ / 部分掩码)不是真实值,一律判空。
  assert.equal(normalizeContactValue('**********', 'wechat'), '');
  assert.equal(normalizeContactValue('＊＊＊＊＊＊', 'wechat'), '');
  assert.equal(normalizeContactValue('wx****123', 'wechat'), '');
});

test('FollowupLoopService treats job-candidate DB phone as collected and does not click exchange_phone', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '蒙东婷', dataId: 'db-phone-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'db-phone-0': {
        ok: true,
        messages: [
          { from: '蒙东婷', type: 'text', text: '您好，可以和您了解一下这个职位吗？', time: '10:20' }
        ]
      }
    },
    contactExchangeStates: {
      'db-phone-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.storedCandidateContactsById[100] = { phone: '15086102961', wechat: '' };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { replyText: '收到，我这边后续联系您', reason: 'phone already collected', requirementEvidence: [] }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 605, jobKey: 'test-job', interactionTypes: ['exchange_phone'] });
  assert.equal(result.ok, true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickExchangeAction'), false);
  assert.equal(agentService.contactUpdates.length, 0, 'DB-only contact should not trigger contact persistence side effects');

  const evaluated = agentService.events.find((e) => e.eventType === 'candidate_evaluated');
  assert.equal(evaluated.payload.collected.phone, true);
  assert.deepEqual(evaluated.payload.missing, []);
});

test('FollowupLoopService ignores person-level DB phone when current job has no contact action', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '蒙东婷', dataId: 'db-phone-other-job-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'db-phone-other-job-0': {
        ok: true,
        messages: [
          { from: '蒙东婷', type: 'text', text: '您好，可以和您了解一下这个职位吗？', time: '10:20' }
        ]
      }
    },
    contactExchangeStates: {
      'db-phone-other-job-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true, requested: true };
  };

  const agentService = createMockAgentService();
  agentService.storedContactsByGeekId['db-phone-other-job-0'] = { phone: '15086102961', wechat: '' };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { replyText: '我先给您发起换电话，方便后续联系', reason: 'phone missing for this job', requirementEvidence: [] }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 607, jobKey: 'test-job', interactionTypes: ['exchange_phone'] });
  assert.equal(result.ok, true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickExchangeAction'), true);

  const evaluated = agentService.events.find((e) => e.eventType === 'candidate_evaluated');
  assert.equal(evaluated.payload.collected.phone, false);
  assert.deepEqual(evaluated.payload.missing, ['exchange_phone']);
});

test('FollowupLoopService collects auto-exposed phone and skips exchange_phone click', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '蒙东婷', dataId: 'auto-phone-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'auto-phone-0': {
        ok: true,
        messages: [
          { from: '蒙东婷', type: 'text', text: '您好，可以和您了解一下这个职位吗？', time: '10:20' }
        ]
      }
    },
    contactExchangeStates: {
      'auto-phone-0': {
        ok: true,
        phone: { found: true, collected: true, value: '15086102961', valueSource: 'conversation_text' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { replyText: '收到，我这边后续联系您', reason: 'auto exposed phone collected', requirementEvidence: [] }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 606, jobKey: 'test-job', interactionTypes: ['exchange_phone'] });
  assert.equal(result.ok, true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickExchangeAction'), false);
  assert.equal(agentService.contactUpdates.length, 1);
  assert.equal(agentService.contactUpdates[0].phone, '15086102961');

  const collectedAction = agentService.actions.find((a) => a.actionType === 'exchange_phone_collected');
  assert.ok(collectedAction);
  assert.equal(collectedAction.payload.value, '15086102961');
  assert.equal(collectedAction.payload.source, 'conversation_text');

  const evaluated = agentService.events.find((e) => e.eventType === 'candidate_evaluated');
  assert.deepEqual(evaluated.payload.missing, []);
});

test('FollowupLoopService re-probes late auto-exposed phone before age-filter unfit return', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '崔富贵', dataId: 'late-auto-phone-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'late-auto-phone-0': {
        ok: true,
        messages: [
          { from: '崔富贵', type: 'text', text: '您好，可以和您了解一下这个职位吗？', time: '10:20' }
        ]
      }
    },
    resumePanels: {
      'late-auto-phone-0': {
        ok: true,
        resume: {
          name: '崔富贵',
          gender: '男',
          age: '19岁',
          experience: '24年毕业',
          degree: '中专/中技',
          activeTime: '',
          workHistory: [],
          education: [],
          jobChatting: '普工',
          expect: '宿州 · 普工 4-6K'
        }
      }
    }
  });
  let contactProbeCount = 0;
  bossCliRunner.inspectContactExchangeState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectContactExchangeState', ...opts });
    contactProbeCount += 1;
    if (contactProbeCount === 1) {
      return {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      };
    }
    return {
      ok: true,
      phone: { found: true, collected: true, value: '15086102961', valueSource: 'conversation_text' },
      wechat: { found: true, collected: false, value: '' }
    };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '长白班坐岗/质检/可日结/包吃包住/免体检',
    bossEncryptJobId: 'enc-job-1',
    city: '宿州',
    salary: '6-8K',
    jdText: '长白班坐岗质检。',
    customRequirement: null,
    recommendFilters: { ageMin: 23 }
  });

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { noReplyNeeded: true, replyText: '', reason: 'phone collected; no reply needed' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 607, jobKey: 'test-job', interactionTypes: ['exchange_phone'] });
  assert.equal(result.ok, true);
  assert.equal(contactProbeCount, 2, 'should re-probe after messages have settled');
  assert.equal(agentService.contactUpdates.length, 1);
  assert.equal(agentService.contactUpdates[0].phone, '15086102961');
  assert.equal(agentService.actions.find((a) => a.actionType === 'exchange_phone_collected')?.payload.source, 'conversation_text');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'markCandidateUnfit'), false);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_filter_unfit_skipped_in_conversation'));
});

test('FollowupLoopService persists exchanged phone/wechat when visible in unread phase', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李佳', dataId: '432-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '432-0': {
        ok: true,
        messages: [
          { from: '李佳', type: 'text', text: '好的，这是我的微信：15339228914', time: '10:20' }
        ]
      }
    },
    contactExchangeStates: {
      '432-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: true, value: '15339228914' }
      }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'already exchanged wechat' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 600, jobKey: 'test-job' });
  assert.equal(result.ok, true);

  assert.equal(agentService.contactUpdates.length, 1, 'should call recordPersonContact once');
  assert.equal(agentService.contactUpdates[0].bossEncryptGeekId, '432-0');
  assert.equal(agentService.contactUpdates[0].wechat, '15339228914');
  assert.equal(agentService.contactUpdates[0].phone, undefined);

  const collectedAction = agentService.actions.find((a) => a.actionType === 'exchange_wechat_collected');
  assert.ok(collectedAction, 'should record exchange_wechat_collected action');
  assert.equal(collectedAction.payload.value, '15339228914');
  assert.equal(collectedAction.bossEncryptGeekId, '432-0');
  assert.equal(collectedAction.dedupeKey, 'exchange_wechat_collected:100:432-0');
});

test('FollowupLoopService does not push Portal when collected contact action is duplicate', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王五', dataId: 'dup-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'dup-0': {
        ok: true,
        messages: [
          { from: '王五', type: 'text', text: '微信 15163828257', time: '10:20' }
        ]
      }
    },
    contactExchangeStates: {
      'dup-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: true, value: '15163828257' }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.recordAction = async (payload) => {
    agentService.actions.push(payload);
    if (payload.actionType === 'exchange_wechat_collected') {
      return { ok: true, actionId: null, duplicated: true };
    }
    return { ok: true, actionId: agentService.actions.length, duplicated: false };
  };

  const portalPushes = [];
  const portalIngestPushService = {
    isEnabled() { return true; },
    async pushContactCollected(payload) {
      portalPushes.push(payload);
      return { ok: true, status: 200 };
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'skip', reason: 'already exchanged wechat' }
    ]),
    portalIngestPushService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 602, jobKey: 'test-job' });
  assert.equal(result.ok, true);

  await new Promise((resolve) => setImmediate(resolve));

  assert.equal(portalPushes.length, 0, 'duplicate contact action must not trigger another Portal push');
});

test('FollowupLoopService falls back to popover value read when message card scan misses', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张宗晓', dataId: '500-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '500-0': {
        ok: true,
        messages: [
          { from: '张宗晓', type: 'text', text: '好的👌', time: '14:13' }
        ]
      }
    },
    contactExchangeStates: {
      '500-0': {
        ok: true,
        phone: { found: true, collected: true, value: '' },
        wechat: { found: true, collected: false, value: '' }
      }
    },
    exchangedContactValues: {
      '500-0:phone': { ok: true, value: '15910405317', source: 'popover' }
    }
  });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'skip', reason: 'already exchanged phone' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 601, jobKey: 'test-job' });
  assert.equal(result.ok, true);

  const popoverCall = bossCliRunner.calls.find(
    (c) => c.command === 'inspectExchangedContactValue' && c.contactType === 'phone'
  );
  assert.ok(popoverCall, 'should invoke popover fallback when message card is missing');

  assert.equal(agentService.contactUpdates.length, 1);
  assert.equal(agentService.contactUpdates[0].phone, '15910405317');

  const collectedAction = agentService.actions.find((a) => a.actionType === 'exchange_phone_collected');
  assert.ok(collectedAction, 'should record exchange_phone_collected action');
  assert.equal(collectedAction.payload.value, '15910405317');
});

test('FollowupLoopService persists phone after accepting contact consent when state lags', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '韩孟桀', dataId: 'consent-phone-0', index: 0, hasUnread: true }
    ],
    contactConsentStateMap: {
      'consent-phone-0': { ok: true, consentPending: true, contactType: 'phone', source: 'notice_bar' }
    },
    contactConsentAcceptResults: {
      'consent-phone-0': { ok: true, accepted: true, source: 'notice_bar', contactType: 'phone', exchangeCollected: true }
    },
    contactExchangeStates: {
      'consent-phone-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      }
    },
    exchangedContactValues: {
      'consent-phone-0:phone': { ok: true, value: '15910405317', source: 'popover' }
    },
    messageResults: {
      'consent-phone-0': {
        ok: true,
        messages: [{ from: '韩孟桀', type: 'text', text: '可以交换联系方式', time: '14:13' }]
      }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'contact accepted' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({
    runId: 604,
    jobKey: 'test-job',
    interactionTypes: ['exchange_phone']
  });
  assert.equal(result.ok, true);

  assert.ok(bossCliRunner.calls.some((c) => c.command === 'acceptContactRequestConsent'));
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'inspectExchangedContactValue' && c.contactType === 'phone'));
  assert.equal(agentService.contactUpdates.length, 1);
  assert.equal(agentService.contactUpdates[0].phone, '15910405317');

  const collectedAction = agentService.actions.find((a) => a.actionType === 'exchange_phone_collected');
  assert.ok(collectedAction, 'should record exchange_phone_collected action after consent accept');
});

test('FollowupLoopService accepts candidate-initiated phone consent even when only request_resume is configured', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '韩孟桀', dataId: 'consent-phone-request-resume-0', index: 0, hasUnread: true }
    ],
    contactConsentStateMap: {
      'consent-phone-request-resume-0': { ok: true, consentPending: true, contactType: 'phone', source: 'notice_bar' }
    },
    contactConsentAcceptResults: {
      'consent-phone-request-resume-0': { ok: true, accepted: true, source: 'notice_bar', contactType: 'phone', exchangeCollected: true }
    },
    contactExchangeStates: {
      'consent-phone-request-resume-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      }
    },
    exchangedContactValues: {
      'consent-phone-request-resume-0:phone': { ok: true, value: '15910405317', source: 'popover' }
    },
    messageResults: {
      'consent-phone-request-resume-0': {
        ok: true,
        messages: [{ from: '韩孟桀', type: 'text', text: '可以交换联系方式', time: '14:13' }]
      }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'phone accepted' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({
    runId: 608,
    jobKey: 'test-job',
    interactionTypes: ['request_resume']
  });
  assert.equal(result.ok, true);

  assert.ok(bossCliRunner.calls.some((c) => c.command === 'acceptContactRequestConsent'));
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'inspectExchangedContactValue' && c.contactType === 'phone'));
  assert.equal(agentService.contactUpdates.length, 1);
  assert.equal(agentService.contactUpdates[0].phone, '15910405317');

  const collectedAction = agentService.actions.find((a) => a.actionType === 'exchange_phone_collected');
  assert.ok(collectedAction, 'should record exchange_phone_collected action for passive phone consent');
});

test('FollowupLoopService skips candidate-initiated wechat consent when only request_resume is configured', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '先生', dataId: 'consent-wechat-0', index: 0, hasUnread: true }
    ],
    contactConsentStateMap: {
      'consent-wechat-0': { ok: true, consentPending: true, contactType: 'wechat', source: 'notice_bar' }
    },
    contactConsentAcceptResults: {
      'consent-wechat-0': { ok: true, accepted: true, source: 'notice_bar', contactType: 'wechat', exchangeCollected: true }
    },
    contactExchangeStates: {
      'consent-wechat-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: false, value: '' }
      }
    },
    exchangedContactValues: {
      'consent-wechat-0:wechat': { ok: true, value: 'wx_abc123', source: 'popover' }
    },
    messageResults: {
      'consent-wechat-0': {
        ok: true,
        messages: [
          { from: '先生', type: 'text', text: '方便加个微信吗', time: '15:54' },
          { from: '先生', type: 'card', text: '我想要和您交换微信，您是否同意 拒绝同意', time: '15:54' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'wechat not configured' }]),
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({
    runId: 609,
    jobKey: 'test-job',
    interactionTypes: ['request_resume']
  });
  assert.equal(result.ok, true);

  assert.equal(bossCliRunner.calls.some((c) => c.command === 'acceptContactRequestConsent'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'inspectExchangedContactValue' && c.contactType === 'wechat'), false);
  assert.equal(agentService.contactUpdates.length, 0);

  const skippedEvent = agentService.events.find((e) => e.eventType === 'contact_request_consent_skipped');
  assert.ok(skippedEvent, 'should record skipped passive wechat consent');
  assert.equal(skippedEvent.payload.contactType, 'wechat');
});

test('FollowupLoopService records no-image skip after actual contact value collection', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '王明', dataId: 'img-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'img-0': { ok: true, messages: [{ from: '王明', type: 'text', text: '微信 wx_abc123', time: '10:20' }] }
    },
    contactExchangeStates: {
      'img-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: true, value: 'wx_abc123' }
      }
    }
  });
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already collected' }]),
    followupImageService: {
      async getImageForJobKey(jobKey) {
        assert.equal(jobKey, 'test-job');
        return null;
      }
    },
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 603, jobKey: 'test-job' });
  assert.equal(result.ok, true);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_image_skipped_no_image'));
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatImage'), false);
});

test('FollowupLoopService sends configured followup image once after contact collection', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '赵敏', dataId: 'img-1', index: 0, hasUnread: true }
    ],
    messageResults: {
      'img-1': { ok: true, messages: [{ from: '赵敏', type: 'text', text: '电话 13912345678', time: '10:20' }] }
    },
    contactExchangeStates: {
      'img-1': {
        ok: true,
        phone: { found: true, collected: true, value: '13912345678' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  const marks = [];
  const followupImageService = {
    async getImageForJobKey() {
      return { storedPath: 'job/a.png', mimeType: 'image/png', sha256: 'sha' };
    },
    async claimSend(payload) {
      assert.equal(payload.jobKey, 'test-job');
      assert.equal(payload.bossEncryptGeekId, 'img-1');
      assert.equal(payload.jobCandidateId, 100);
      return { claimed: true, claimToken: 'claim-1' };
    },
    resolveImagePath(metadata) {
      assert.equal(metadata.sha256, 'sha');
      return '/tmp/followup.png';
    },
    async markSent(payload) {
      marks.push({ type: 'sent', payload });
      return { ok: true };
    }
  };
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already collected' }]),
    followupImageService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 604, jobKey: 'test-job' });
  assert.equal(result.ok, true);
  const imageCall = bossCliRunner.calls.find((c) => c.command === 'sendChatImage');
  assert.ok(imageCall);
  assert.equal(imageCall.imagePath, '/tmp/followup.png');
  assert.equal(marks.length, 1);
  assert.equal(marks[0].payload.claimToken, 'claim-1');
  assert.ok(agentService.actions.some((a) => a.actionType === 'followup_image_sent'));
});

test('FollowupLoopService 配了固定话术:拿到联系方式当轮发图+固定话术并跳过模型回复', async () => {
  // 故意用含精确禁语「私加」的话术:固定话术是拿到联系方式后的既定引导流程,
  // 刻意不受 #executeSendMessage 站外引流禁语闸约束(禁语闸只管模型不可预测输出)。
  // 本断言把"豁免"钉死:若人告把 caption 也接进禁语闸,会在此处回归,迫使作出自觉决策。
  const captionText = '【固定话术】方便私加我发您岗位详情～';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '周芷若', dataId: 'cap-1', index: 0, hasUnread: true }
    ],
    messageResults: {
      'cap-1': { ok: true, messages: [{ from: '周芷若', type: 'text', text: '我的电话 13900000000', time: '10:20' }] }
    },
    contactExchangeStates: {
      'cap-1': {
        ok: true,
        phone: { found: true, collected: true, value: '13900000000' },
        wechat: { found: true, collected: false, value: '' }
      }
    },
    // 默认 interactionTypes 会继续索简历;按钮初始 disabled 时也不能再补发 warmup 模板。
    resumeRequestStates: {
      'cap-1': [
        { ok: true, found: true, enabled: false, disabled: true, hintText: '双方回复后可用' },
        { ok: true, found: true, enabled: true, disabled: false, hintText: '' }
      ]
    }
  });
  const followupImageService = {
    async getImageForJobKey() {
      return { storedPath: 'job/search.png', mimeType: 'image/png', sha256: 'sha-s' };
    },
    async claimSend() { return { claimed: true, claimToken: 'claim-cap' }; },
    resolveImagePath() { return '/tmp/search.png'; },
    async markSent() { return { ok: true }; }
  };
  const agentService = createMockAgentService();
  // 主搜来源 + 主搜配了固定话术
  agentService.findCandidateSourceTypeById = async () => 'search';
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅', bossEncryptJobId: 'enc-job-1', city: '重庆', salary: '8-10K',
    sourcingCustomization: { followupActions: { search: { caption: captionText } } }
  });
  let llmCalls = 0;
  const llmEvaluator = {
    async chat() { llmCalls += 1; return JSON.stringify({ replyText: 'AI 动态回复', reason: 'x', noReplyNeeded: false }); }
  };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator,
    followupImageService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 620, jobKey: 'test-job' });
  assert.equal(result.ok, true);

  // 引导图片照发
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'sendChatImage'));
  const msgCalls = bossCliRunner.calls.filter((c) => c.command === 'sendChatMessage');
  // 固定话术作为一条消息发出(即使含精确禁语「私加」也照发——固定话术有意豁免于禁语闸)
  assert.ok(msgCalls.some((c) => c.text === captionText), '固定话术应被发送(含禁语也不拦)');
  // 该轮跳过模型对话回复:没有除固定话术以外的文本消息,且未调用 LLM 生成回复
  assert.ok(msgCalls.every((c) => c.text === captionText), '不应再额外发一条 AI 回复');
  assert.equal(llmCalls, 0, '发了固定话术的那轮不应调用模型生成回复');
});

test('FollowupLoopService 图片失败但固定话术已发送时将 claim 置为终态避免重复话术', async () => {
  const captionText = '【固定话术】稍后我把岗位详情发您～';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '赵敏', dataId: 'cap-img-fail', index: 0, hasUnread: true }
    ],
    messageResults: {
      'cap-img-fail': { ok: true, messages: [{ from: '赵敏', type: 'text', text: '电话 13911112222', time: '10:22' }] }
    },
    contactExchangeStates: {
      'cap-img-fail': {
        ok: true,
        phone: { found: true, collected: true, value: '13911112222' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  bossCliRunner.sendChatImage = async (opts) => {
    bossCliRunner.calls.push({ command: 'sendChatImage', ...opts });
    return { ok: true, sent: false, clickedSend: false, verified: false, reason: 'upload_failed' };
  };
  const marks = [];
  const followupImageService = {
    async getImageForJobKey() {
      return { storedPath: 'job/search.png', mimeType: 'image/png', sha256: 'sha-s' };
    },
    async claimSend() { return { claimed: true, claimToken: 'claim-cap-img-fail' }; },
    resolveImagePath() { return '/tmp/search.png'; },
    async markFailed(payload) { marks.push({ type: 'failed', payload }); return { ok: true }; },
    async markSent(payload) { marks.push({ type: 'sent', payload }); return { ok: true }; }
  };
  const agentService = createMockAgentService();
  agentService.findCandidateSourceTypeById = async () => 'search';
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅', bossEncryptJobId: 'enc-job-1', city: '重庆', salary: '8-10K',
    sourcingCustomization: { followupActions: { search: { caption: captionText } } }
  });
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'unused' }]),
    followupImageService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 621, jobKey: 'test-job', interactionTypes: ['exchange_phone'] });
  assert.equal(result.ok, true);
  assert.ok(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage' && c.text === captionText));
  assert.equal(marks[0]?.type, 'failed', '图片失败先按原逻辑记录 failed');
  assert.equal(marks[1]?.type, 'sent', '固定话术成功后应把 claim 改成终态 sent,避免下轮重复话术');
  assert.equal(marks[1].payload.resultPayload.captionSent, true);
  assert.equal(marks[1].payload.resultPayload.imageStatus, 'failed');
  assert.equal(marks[1].payload.resultPayload.imageError, 'upload_failed');
});

test('FollowupLoopService 发图触发条件:配置只勾「简历」时拿到电话不发图', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '宋青书', dataId: 'img-trigger', index: 0, hasUnread: true }
    ],
    messageResults: {
      'img-trigger': { ok: true, messages: [{ from: '宋青书', type: 'text', text: '电话 13988887777', time: '10:30' }] }
    },
    contactExchangeStates: {
      'img-trigger': {
        ok: true,
        phone: { found: true, collected: true, value: '13988887777' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  const agentService = createMockAgentService();
  const baseContext = agentService.getJobAutomationContext;
  agentService.getJobAutomationContext = async (jobKey) => ({
    ...(await baseContext.call(agentService, jobKey)),
    sourcingCustomization: { followupImageSendTriggers: ['resume'] }
  });
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already collected' }]),
    followupImageService: {
      async getImageForJobKey() {
        throw new Error('should_not_lookup_image_when_trigger_not_hit');
      }
    },
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 605, jobKey: 'test-job' });
  assert.equal(result.ok, true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatImage'), false);
});

test('FollowupLoopService records unknown_after_click when image click is unverified', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '周芷若', dataId: 'img-unknown', index: 0, hasUnread: true }
    ],
    messageResults: {
      'img-unknown': { ok: true, messages: [{ from: '周芷若', type: 'text', text: '电话 13800001111', time: '10:25' }] }
    },
    contactExchangeStates: {
      'img-unknown': {
        ok: true,
        phone: { found: true, collected: true, value: '13800001111' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  bossCliRunner.sendChatImage = async (opts) => {
    bossCliRunner.calls.push({ command: 'sendChatImage', ...opts });
    return {
      ok: true,
      sent: true,
      clickedSend: true,
      verified: false,
      reason: 'message_read_failed'
    };
  };

  const marks = [];
  const followupImageService = {
    async getImageForJobKey() {
      return { storedPath: 'job/a.png', mimeType: 'image/png', sha256: 'sha-unknown' };
    },
    async claimSend() {
      return { claimed: true, claimToken: 'claim-unknown' };
    },
    resolveImagePath() {
      return '/tmp/followup-unknown.png';
    },
    async markUnknownAfterClick(payload) {
      marks.push({ type: 'unknown', payload });
      return { ok: true };
    },
    async markSent() {
      throw new Error('markSent should not be called for unverified image sends');
    },
    async markFailed() {
      throw new Error('markFailed should not be called after a clicked image send');
    }
  };
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already collected' }]),
    followupImageService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 606, jobKey: 'test-job' });
  assert.equal(result.ok, true);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].type, 'unknown');
  assert.equal(marks[0].payload.claimToken, 'claim-unknown');
  assert.equal(marks[0].payload.lastError, 'message_read_failed');
  assert.ok(agentService.actions.some((a) => a.actionType === 'followup_image_unknown_after_click'));
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_image_unknown_after_click'));
});

test('FollowupLoopService retries (markFailed) a provably-unsent image instead of parking it as terminal unknown', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '孙悟空', dataId: 'img-stuck', index: 0, hasUnread: true }
    ],
    messageResults: {
      'img-stuck': { ok: true, messages: [{ from: '孙悟空', type: 'text', text: '电话 13800002222', time: '10:25' }] }
    },
    contactExchangeStates: {
      'img-stuck': {
        ok: true,
        phone: { found: true, collected: true, value: '13800002222' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  // 图片仍卡在输入框:sendChatImage 明确报 editorStillHasImage,证明这一发确实没成功。
  bossCliRunner.sendChatImage = async (opts) => {
    bossCliRunner.calls.push({ command: 'sendChatImage', ...opts });
    return {
      ok: true,
      sent: true,
      clickedSend: true,
      verified: false,
      editorStillHasImage: true,
      reason: 'image_still_in_editor'
    };
  };

  const marks = [];
  const followupImageService = {
    async getImageForJobKey() {
      return { storedPath: 'job/a.png', mimeType: 'image/png', sha256: 'sha-stuck' };
    },
    async claimSend() {
      return { claimed: true, claimToken: 'claim-stuck' };
    },
    resolveImagePath() {
      return '/tmp/followup-stuck.png';
    },
    async markUnknownAfterClick() {
      throw new Error('markUnknownAfterClick must not park a provably-unsent image');
    },
    async markSent() {
      throw new Error('markSent should not be called for an unsent image');
    },
    async markFailed(payload) {
      marks.push({ type: 'failed', payload });
      return { ok: true };
    }
  };
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already collected' }]),
    followupImageService,
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 607, jobKey: 'test-job' });
  assert.equal(result.ok, true);
  assert.equal(marks.length, 1);
  assert.equal(marks[0].type, 'failed');
  assert.equal(marks[0].payload.claimToken, 'claim-stuck');
  assert.equal(marks[0].payload.lastError, 'image_still_in_editor');
});

test('FollowupLoopService skips configured image when terminal send row already exists', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李雷', dataId: 'img-2', index: 0, hasUnread: true }
    ],
    messageResults: {
      'img-2': { ok: true, messages: [{ from: '李雷', type: 'text', text: '微信 abc', time: '10:20' }] }
    },
    contactExchangeStates: {
      'img-2': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: true, value: 'abc' }
      }
    }
  });
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'skip', reason: 'already collected' }]),
    followupImageService: {
      async getImageForJobKey() {
        return { storedPath: 'job/a.png', mimeType: 'image/png', sha256: 'sha' };
      },
      async claimSend() {
        return { claimed: false, reason: 'sent' };
      }
    },
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 605, jobKey: 'test-job' });
  assert.equal(result.ok, true);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_image_skipped_duplicate'));
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatImage'), false);
});

test('FollowupLoopService skips re-sending exchange when contact already collected', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李佳', dataId: '432-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '432-0': {
        ok: true,
        messages: [
          { from: '李佳', type: 'text', text: '你好', time: '14:20' }
        ]
      }
    },
    contactExchangeStates: {
      '432-0': {
        ok: true,
        phone: { found: true, collected: false, value: '' },
        wechat: { found: true, collected: true, value: '15339228914' }
      }
    }
  });

  bossCliRunner.clickExchangeAction = async (opts) => {
    bossCliRunner.calls.push({ command: 'clickExchangeAction', ...opts });
    return { ok: true, confirmed: true, requested: true };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '稍后联系', reason: 'stay in touch' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({
    runId: 602,
    jobKey: 'test-job',
    interactionTypes: ['exchange_wechat', 'exchange_phone']
  });
  assert.equal(result.ok, true);

  const exchangeCalls = bossCliRunner.calls.filter((c) => c.command === 'clickExchangeAction');
  assert.equal(exchangeCalls.length, 1, 'should only attempt the non-collected action');
  assert.equal(exchangeCalls[0].actionText, '换电话');
});

test('FollowupLoopService #failRun captures screenshot on browser_bind_failed and writes screenshotPath', async () => {
  const bossCliRunner = createMockBossCliRunner({});
  bossCliRunner.bindTarget = async () => {
    throw new Error('boss_target_not_found');
  };
  const captureCalls = [];
  bossCliRunner.captureScreenshot = async ({ runId, outputPath }) => {
    captureCalls.push({ runId, outputPath });
    return { ok: true, path: outputPath };
  };

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  await service.run({ runId: 7777, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(captureCalls.length, 1, 'browser_bind_failed should trigger captureScreenshot exactly once');
  assert.match(captureCalls[0].outputPath, /tmp\/diag\/followup-fail-7777-\d+\.jpg$/);

  const failedEvent = agentService.events.find((e) => e.eventType === 'followup_loop_failed');
  assert.ok(failedEvent);
  assert.match(failedEvent.payload.screenshotPath, /tmp\/diag\/followup-fail-7777-\d+\.jpg$/);
  assert.equal(agentService.failures.length, 1);
  assert.match(agentService.failures[0].payload.screenshotPath, /tmp\/diag\/followup-fail-7777-\d+\.jpg$/);
});

test('FollowupLoopService #failRun preserves filterDetails alongside auto-captured screenshotPath', async () => {
  const bossCliRunner = createMockBossCliRunner({});
  // 触发 selectChatJobFilter 失败路径
  bossCliRunner.selectChatJobFilter = async () => {
    const err = new Error('boss_chat_job_dropdown_not_found|details=' + JSON.stringify({
      diagnostic: { onLogin: false, onSafe: true, href: 'https://www.zhipin.com/safe' }
    }));
    throw err;
  };
  bossCliRunner.captureScreenshot = async ({ outputPath }) => ({ ok: true, path: outputPath });

  const agentService = createMockAgentService();
  const llmEvaluator = createMockLlmEvaluator();

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0,
    sleep: immediateSleep
  });

  await service.run({ runId: 7778, jobKey: '面点师傅（B0038011）_8eca6cad' });

  const failedEvent = agentService.events.find((e) => e.eventType === 'followup_loop_failed');
  assert.ok(failedEvent);
  // filterDetails 仍然带上（来自 extraPayload），且 screenshotPath 也注入
  assert.ok(failedEvent.payload.filterDetails, 'filterDetails should be preserved');
  assert.match(failedEvent.payload.screenshotPath, /tmp\/diag\/followup-fail-7778-\d+\.jpg$/);
});

// ============================================================================
// 4 层筛选 C/D 层 hook 集成（chat 对话框：候选人来信 / 未读列表 / 复聊中 / 简历到手后）
// ============================================================================

test('FollowupLoopService C 层命中（resumeKeywordFilters） → markCandidateUnfit chat_dialog + guard 标记 + 不进 decideChatReply', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '123-0': {
        ok: true,
        resume: {
          name: '张三', gender: '男', age: '30岁',
          experience: '5年', degree: '本科', activeTime: '本周活跃',
          // 工作经历里出现 "应届生" 关键词命中 C 层
          workHistory: ['2024-2025 某公司 应届生实习'],
          education: ['2020-2024 某大学 计算机 本科'],
          jobChatting: '面点师傅', expect: '重庆 5-10K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。',
    customRequirement: null,
    recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });

  // LLM stub: 如果被调到说明 C 命中后没有正确 short-circuit
  let llmCallCount = 0;
  const llmEvaluator = {
    async chat() {
      llmCallCount += 1;
      return JSON.stringify({ action: 'reply', replyText: 'should not reach', reason: 'never' });
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5001, jobKey: '面点师傅（B0038011）_cd_c' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByResumeStage, 1);
  assert.equal(result.stats.replied, 0);
  assert.equal(llmCallCount, 0, 'C 命中后不应进入 decideChatReply');

  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 1);
  assert.equal(unfitCalls[0].context, 'chat_dialog');

  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.equal(agentService.guardUnsuitableCalls[0].bossEncryptGeekId, '123-0');
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^resume_stage_C:/);

  const skipEvents = agentService.events.filter((e) => e.eventType === 'followup_resume_stage_skipped');
  assert.equal(skipEvents.length, 1);
  assert.equal(skipEvents[0].payload.layer, 'C');
});

test('FollowupLoopService C/D 都未命中 → 现有 decideChatReply 仍走兜底', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好，我对岗位感兴趣', time: '10:00' }
        ]
      }
    }
    // resumePanels 默认值不含敏感字段，C/D 不会命中
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。',
    customRequirement: null,
    recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] },
    aiFilterConfig: null
  });

  const llmEvaluator = createMockLlmEvaluator([
    { action: 'reply', replyText: '欢迎了解岗位', reason: 'good fit' }
  ]);

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5002, jobKey: '面点师傅（B0038011）_cd_pass' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByResumeStage, 0);

  // markCandidateUnfit 不应被调用
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 0);

  assert.equal(agentService.guardUnsuitableCalls.length, 0);
});

test('FollowupLoopService markCandidateUnfit 失败时不让 run 失败、仍标 guard_status、不进 LLM 回复', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '123-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      '123-0': {
        ok: true,
        messages: [
          { from: '张三', type: 'text', text: '你好', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '123-0': {
        ok: true,
        resume: {
          name: '张三', gender: '男', age: '30岁',
          experience: '5年', degree: '本科', activeTime: '本周活跃',
          workHistory: ['2024-2025 某公司 应届生实习'],
          education: ['2020-2024 某大学 本科'],
          jobChatting: '面点师傅', expect: '重庆 5-10K'
        }
      }
    }
  });
  // 让 markCandidateUnfit 返回 ok:false
  bossCliRunner.markCandidateUnfit = async (opts) => {
    bossCliRunner.calls.push({ command: 'markCandidateUnfit', ...opts });
    return { ok: false, reason: 'no_unfit_button_found' };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。',
    customRequirement: null,
    recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });

  let llmCallCount = 0;
  const llmEvaluator = {
    async chat() {
      llmCallCount += 1;
      return JSON.stringify({ action: 'reply', replyText: 'should not reach', reason: 'never' });
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5003, jobKey: '面点师傅（B0038011）_cd_fail' });

  // run 不应失败
  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByResumeStage, 1);

  // guard_status 仍标记
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.equal(llmCallCount, 0, 'C 命中后即便点击失败也不应进 LLM 回复');

  // 失败 event 被记录
  const failEvents = agentService.events.filter((e) => e.eventType === 'followup_unfit_click_failed');
  assert.equal(failEvents.length, 1);
  assert.equal(failEvents[0].payload.reason, 'no_unfit_button_found');
});

test('FollowupLoopService rechat skips BOSS resume/contact buttons when candidate never replied', async () => {
  const rechatThread = {
    name: '赵静宇', dataId: 'silent-0', index: 0, encryptUid: 'enc-silent', lastTime: '昨天'
  };
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    threadStates: {
      'silent-0': { ok: true, threadOpen: true, activeUid: 'enc-silent', encryptUid: 'enc-silent' }
    },
    messageResults: {
      'silent-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '您好，看到您对岗位感兴趣，方便聊聊吗？', time: '昨天', readStatus: '未读' }
        ]
      }
    }
  });
  bossCliRunner.selectChatAllFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatAllFilter', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatList', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };
  };

  let listCall = 0;
  bossCliRunner.inspectVisibleChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectVisibleChatList', ...opts });
    listCall += 1;
    if (listCall === 1) return { ok: true, threads: [], total: 0 };
    if (listCall === 2) return { ok: true, threads: [rechatThread], total: 1 };
    if (listCall === 3) {
      return { ok: true, threads: [{ name: '老候选人', dataId: 'old-0', index: 1, encryptUid: 'enc-old', lastTime: '01月01日' }], total: 1 };
    }
    return { ok: true, threads: [rechatThread], total: 1 };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply', replyText: '您好，方便的话可以简单回复一下，我再给您介绍岗位情况。', reason: 'silent_candidate_nudge_only' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    rechatActiveMinutesStart: 0,
    rechatActiveMinutesEnd: 1440,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 5005,
    jobKey: '面点师傅（B0038011）_silent_rechat',
    interactionTypes: ['request_resume', 'exchange_wechat', 'exchange_phone']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.rechatSent, 1);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), true);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickRequestResume'), false, '单方面打招呼未获回复时不应点索要简历');
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickExchangeAction'), false, '单方面打招呼未获回复时不应点换电话/换微信');
  assert.ok(agentService.events.some((e) => e.eventType === 'rechat_interactions_skipped_no_candidate_reply'));
});

test('FollowupLoopService rechat does not hard-block experience-only recommend_filter mismatch', async () => {
  const rechatThread = {
    name: '李运营', dataId: 'range-0', index: 0, encryptUid: 'enc-range', lastTime: '昨天'
  };
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    threadStates: {
      'range-0': { ok: true, threadOpen: true, activeUid: 'enc-range', encryptUid: 'enc-range' }
    },
    messageResults: {
      'range-0': {
        ok: true,
        messages: [
          { from: '李运营', type: 'text', text: '你好，可以了解一下', time: '昨天' }
        ]
      }
    },
    resumePanels: {
      'range-0': {
        ok: true,
        resume: {
          name: '李运营',
          gender: '女',
          age: '25岁',
          experience: '4年',
          degree: '本科',
          activeTime: '本周活跃',
          workHistory: ['2021-2025 某传媒公司 新媒体运营'],
          education: ['2017-2021 某大学 本科'],
          jobChatting: '新媒体运营',
          expect: '北京 8-12K'
        }
      }
    }
  });
  bossCliRunner.selectChatAllFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatAllFilter', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatList', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };
  };

  let listCall = 0;
  bossCliRunner.inspectVisibleChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectVisibleChatList', ...opts });
    listCall += 1;
    if (listCall === 1) return { ok: true, threads: [], total: 0 };
    if (listCall === 2) return { ok: true, threads: [rechatThread], total: 1 };
    if (listCall === 3) {
      return { ok: true, threads: [{ name: '老候选人', dataId: 'old-0', index: 1, encryptUid: 'enc-old', lastTime: '01月01日' }], total: 1 };
    }
    return { ok: true, threads: [rechatThread], total: 1 };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '新媒体运营',
    bossEncryptJobId: 'enc-job-1',
    city: '北京',
    salary: '8-12K',
    jdText: '负责新媒体内容运营。',
    customRequirement: null,
    recommendFilters: {
      gender: '女',
      ageMin: 24,
      ageMax: 27,
      experience: ['5-10年']
    }
  });

  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([
      { action: 'reply', replyText: '您好，可以的，我给您简单介绍下岗位情况。', reason: 'matched_rechat' }
    ]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    rechatActiveMinutesStart: 0,
    rechatActiveMinutesEnd: 1440,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 5010,
    jobKey: '新媒体运营_101191',
    interactionTypes: ['request_resume']
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.rechatSent, 1);
  assert.equal(result.stats.skipped, 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), true);
  assert.equal(agentService.events.some((event) =>
    event.eventType === 'rechat_filter_skipped'
    && event.payload?.reasons?.includes('experience_mismatch')
  ), false);
});

test('FollowupLoopService 复聊阶段 C 层命中 → markCandidateUnfit chat_dialog + guard 标记 + 不进 decideRechatReply (PRD §6.4.4)', async () => {
  // 复聊阶段：unread 列表为空 → 走 #runRechatPhase → 候选人含 "应届生" → C 层命中
  const rechatThread = {
    name: '王复聊', dataId: '789-0', index: 0, encryptUid: 'enc-789', lastTime: '昨天'
  };
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],  // unread 列表空，触发 rechat 分支
    threadStates: {
      '789-0': { ok: true, threadOpen: true, activeUid: 'enc-789' }
    },
    messageResults: {
      '789-0': {
        ok: true,
        messages: [
          { from: '王复聊', type: 'text', text: '你好', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      '789-0': {
        ok: true,
        resume: {
          name: '王复聊', gender: '男', age: '30岁',
          experience: '5年', degree: '本科', activeTime: '本周活跃',
          // 工作经历命中 "应届生" -> C 层
          workHistory: ['2024-2025 某公司 应届生实习'],
          education: ['2020-2024 某大学 计算机 本科'],
          jobChatting: '面点师傅', expect: '重庆 5-10K'
        }
      }
    }
  });
  // 补全 rechat 流程需要的 runner 方法
  bossCliRunner.selectChatAllFilter = async (opts) => {
    bossCliRunner.calls.push({ command: 'selectChatAllFilter', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatList', ...opts });
    return { ok: true };
  };
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    return { ok: true };
  };
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };  // 空 → 触发 rechat 分支
  };
  // 让 unread phase 5b 拿到空列表（fullThreadQueue.length===0）从而进入 rechat phase；
  // rechat queue build 阶段返回 rechat 候选；之后返回过期候选让 queue 终止；
  // rechat 处理阶段 R3 也会调用 inspectVisibleChatList 拿当前 visible 列表，需要返回包含
  // 该 candidate 的列表。
  let rechatScanCall = 0;
  bossCliRunner.inspectVisibleChatList = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectVisibleChatList', ...opts });
    rechatScanCall += 1;
    if (rechatScanCall === 1) {
      // Phase 5b unread 列表回退 —— 空列表
      return { ok: true, threads: [], total: 0 };
    }
    if (rechatScanCall === 2) {
      // Rechat phase R2 第一轮扫描：返回 rechat 候选
      return { ok: true, threads: [rechatThread], total: 1 };
    }
    if (rechatScanCall === 3) {
      // Rechat phase R2 第二轮扫描：模拟扫到 8 天前的，超出 maxScanDays=7 窗口 → 终止扫描
      return { ok: true, threads: [{ name: '老王', dataId: 'old-0', index: 0, encryptUid: 'enc-old', lastTime: '01月01日' }], total: 1 };
    }
    // Rechat phase R3 处理候选时，再次调用 inspectVisibleChatList 定位 thread
    return { ok: true, threads: [rechatThread], total: 1 };
  };

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。',
    customRequirement: null,
    recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });

  // LLM stub: 如果被调说明 rechat C 命中后没短路
  let llmCallCount = 0;
  const llmEvaluator = {
    async chat() {
      llmCallCount += 1;
      return JSON.stringify({ action: 'reply', replyText: 'should not reach', reason: 'never' });
    }
  };

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0,
    rechatActiveMinutesStart: 0, rechatActiveMinutesEnd: 1440,  // bypass active-hours gate
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 5004, jobKey: '面点师傅（B0038011）_rechat_c' });

  assert.equal(result.ok, true);
  // rechat 命中 C → guard 标记 + markCandidateUnfit
  assert.equal(result.stats.skippedByResumeStage, 1);
  assert.equal(llmCallCount, 0, 'rechat C 命中后不应进 decideRechatReply');

  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 1);
  assert.equal(unfitCalls[0].context, 'chat_dialog');

  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.equal(agentService.guardUnsuitableCalls[0].bossEncryptGeekId, 'enc-789');
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^resume_stage_C:/);

  const skipEvents = agentService.events.filter((e) => e.eventType === 'rechat_resume_stage_skipped');
  assert.equal(skipEvents.length, 1);
  assert.equal(skipEvents[0].payload.layer, 'C');
});

test('FollowupLoopService #executeResumeDownload C 层命中 → 先下载落库再 markCandidateUnfit(先存后判,不丢已到手简历)', async () => {
  // 先存后判:attachmentState.present=true → 已到手的简历必须先下载落库,C 层("应届生")
  // 淘汰推迟到下载之后(Step 7b)执行。旧实现在下载前短路 return、把已同意接收的简历丢了
  // (胡庆峰案例),现已修复为「先存后判」。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '张三', dataId: '999-0', index: 0, hasUnread: true }
    ],
    attachmentStates: {
      '999-0': { ok: true, present: true, buttonEnabled: true, buttonDisabled: false }
    },
    resumePanels: {
      '999-0': {
        ok: true,
        resume: {
          name: '张三', gender: '男', age: '28岁',
          experience: '4年', degree: '本科', activeTime: '本周活跃',
          // 命中 C 层
          workHistory: ['2024 某公司 应届生实习'],
          education: ['2020-2024 某大学 计算机 本科'],
          jobChatting: '面点师傅', expect: '重庆 5-10K'
        }
      }
    },
    messageResults: {
      '999-0': {
        ok: true,
        messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }]
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。',
    customRequirement: null,
    recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });

  const llmEvaluator = createMockLlmEvaluator();

  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5005, jobKey: '面点师傅（B0038011）_rd_c' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByResumeStage, 1);

  // 关键断言（先存后判）：已到手的简历必须先下载落库，再执行 C 层淘汰
  const downloadCalls = bossCliRunner.calls.filter((c) => c.command === 'resumeDownload');
  assert.equal(downloadCalls.length, 1, '已同意接收的简历必须先下载落库(先存后判)');
  // 附件应有 downloaded 记录（落库确实发生，而非在下载前被短路丢弃）
  assert.ok(
    agentService.attachments.some((a) => a.status === 'downloaded'),
    '简历下载后应记录 downloaded attachment'
  );

  // markCandidateUnfit 应被调用一次（chat_dialog context）
  const unfitCalls = bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit');
  assert.equal(unfitCalls.length, 1);
  assert.equal(unfitCalls[0].context, 'chat_dialog');

  // guard 标记
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.equal(agentService.guardUnsuitableCalls[0].bossEncryptGeekId, '999-0');
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^resume_stage_C:/);

  // skip event 来自 followup_loop（executeResumeDownload 用 followup_resume_stage_skipped 事件类型）
  const skipEvents = agentService.events.filter((e) => e.eventType === 'followup_resume_stage_skipped');
  assert.equal(skipEvents.length, 1);
  assert.equal(skipEvents[0].payload.layer, 'C');
});

test('先存后判:C 层命中 unfit 后主流程立即 return,不再给刚点不合适的候选人发跟进消息(回归防护)', async () => {
  // 评审 probe 实证的最重回归:C/D 判定移进 #executeResumeDownload 后,若不把 unfit 信号回传给
  // #processOneThread,主流程会在「点了不合适」之后继续 Step 10 LLM 回复 / Step 11 发送。这里把
  // LLM 配成想回复,断言 sendChatMessage 绝不被调用。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '张三', dataId: '999-0', index: 0, hasUnread: true }],
    attachmentStates: { '999-0': { ok: true, present: true, buttonEnabled: true, buttonDisabled: false } },
    resumePanels: {
      '999-0': {
        ok: true,
        resume: {
          name: '张三', gender: '男', age: '28岁', experience: '4年', degree: '本科', activeTime: '本周活跃',
          workHistory: ['2024 某公司 应届生实习'], education: ['2020-2024 某大学 计算机 本科'],
          jobChatting: '面点师傅', expect: '重庆 5-10K'
        }
      }
    },
    messageResults: { '999-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] } }
  });
  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）', bossEncryptJobId: 'enc-job-1', city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。', customRequirement: null, recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });
  // LLM 想回复 —— 若主流程没在 unfit 后 return,就会真的把消息发出去
  const llmEvaluator = createMockLlmEvaluator([{ action: 'reply', replyText: '在吗,聊一下岗位?', reason: 'x' }]);
  const service = createFollowupLoopService({ bossCliRunner, agentService, llmEvaluator, threadDelayMin: 0, threadDelayMax: 0 });

  const result = await service.run({ runId: 5006, jobKey: '面点师傅（B0038011）_rd_c' });

  assert.equal(result.ok, true);
  // 先存:简历已下载落库
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'resumeDownload').length, 1, '已同意接收的简历必先下载');
  // 判:已点不合适
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit').length, 1);
  // 关键回归断言:不合适之后绝不再发任何消息
  assert.equal(
    bossCliRunner.calls.filter((c) => c.command === 'sendChatMessage').length,
    0,
    '被判不合适的候选人不得再收到跟进消息'
  );
});

test('先存后判:附件 present 但下载按钮不可用(buttonEnabled=false)→ C/D 仍在 Step 5b 内联判并点不合适(回归防护)', async () => {
  // Step 5b 豁免条件收紧为「present && buttonEnabled && 下载模式」后:present 但按钮 disabled 的
  // 候选人不再在 Step 5b(豁免)与 Step 7b(不下载到不了)两头落空 —— 当场判 C/D、当场淘汰。
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '张三', dataId: '999-0', index: 0, hasUnread: true }],
    attachmentStates: { '999-0': { ok: true, present: true, buttonEnabled: false, buttonDisabled: true } },
    resumePanels: {
      '999-0': {
        ok: true,
        resume: {
          name: '张三', gender: '男', age: '28岁', experience: '4年', degree: '本科', activeTime: '本周活跃',
          workHistory: ['2024 某公司 应届生实习'], education: ['2020-2024 某大学 计算机 本科'],
          jobChatting: '面点师傅', expect: '重庆 5-10K'
        }
      }
    },
    messageResults: { '999-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] } }
  });
  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）', bossEncryptJobId: 'enc-job-1', city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。', customRequirement: null, recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  });
  const service = createFollowupLoopService({ bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator(), threadDelayMin: 0, threadDelayMax: 0 });

  const result = await service.run({ runId: 5007, jobKey: '面点师傅（B0038011）_rd_c' });

  assert.equal(result.ok, true);
  // 按钮不可用 → 不下载
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'resumeDownload').length, 0, '按钮不可用不应下载');
  // 但 C/D 仍在 Step 5b 内联判并点不合适(不因 present 被整体豁免)
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit').length, 1, 'present 但不可下载仍要判 C/D');
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
});

test('inbox_drain unknown-job:collected 但号码藏在「查看电话」按钮后(value 空)→ 用 inspectExchangedContactValue 补取并落 people', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '词蒽', dataId: '999-0', index: 0, hasUnread: true, encryptUid: 'uid-cien2' }]
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{ index: 0, encryptUid: 'uid-cien2', uniqueId: '999-0', name: '词蒽', jobName: '未同步的岗位', encryptJobId: 'enc-unsynced', lastTs: 1700000000000, unreadCount: 1 }]
    };
  };
  bossCliRunner.scrollChatListToUid = async () => ({ ok: true });
  // collected=true 但 value 为空(号码在「查看电话」按钮后未渲染进卡片)
  bossCliRunner.inspectContactExchangeState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectContactExchangeState', ...opts });
    return { ok: true, phone: { found: true, collected: true, value: '' }, wechat: { found: false, collected: false, value: '' } };
  };
  // 补取接口给出真实号码
  bossCliRunner.inspectExchangedContactValue = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectExchangedContactValue', ...opts });
    return { ok: true, value: '13700000000' };
  };

  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({
    runId: 1502, jobKey: 'owner_job_key', mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  // 补取接口被调用(collected 但 value 空时的兜底)
  assert.ok(
    bossCliRunner.calls.some((c) => c.command === 'inspectExchangedContactValue'),
    'collected 但 value 空时应调 inspectExchangedContactValue 补取'
  );
  // 号码经补取后落 people
  assert.equal(agentService.contactUpdates.length, 1);
  assert.equal(agentService.contactUpdates[0].phone, '13700000000');
});

// 命中 C 层的简历面板(含「应届生」关键词)—— 供先存后判各路径复用
function cHitResumePanel() {
  return {
    ok: true,
    resume: {
      name: '张三', gender: '男', age: '28岁', experience: '4年', degree: '本科', activeTime: '本周活跃',
      workHistory: ['2024 某公司 应届生实习'], education: ['2020-2024 某大学 计算机 本科'],
      jobChatting: '面点师傅', expect: '重庆 5-10K'
    }
  };
}
function cHitJobContext() {
  return {
    jobName: '面点师傅（B0038011）', bossEncryptJobId: 'enc-job-1', city: '重庆', salary: '8-10K',
    jdText: '负责门店面点制作。', customRequirement: null, recommendFilters: null,
    resumeKeywordFilters: { exclude_resume_text_keywords: ['应届生'] }
  };
}

test('先存后判:下载失败(不完整)时 C/D 仍照判 —— 硬伤候选人不因下载失败而漏淘汰(回归防护)', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '张三', dataId: '999-0', index: 0, hasUnread: true }],
    attachmentStates: { '999-0': { ok: true, present: true, buttonEnabled: true, buttonDisabled: false } },
    resumePanels: { '999-0': cHitResumePanel() },
    messageResults: { '999-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] } },
    downloadResults: { 5008: { ok: false } } // 下载不完整
  });
  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => cHitJobContext();
  const service = createFollowupLoopService({
    bossCliRunner, agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'reply', replyText: '在吗?', reason: 'x' }]),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5008, jobKey: '面点师傅（B0038011）_rd_c' });

  assert.equal(result.ok, true);
  // present + buttonEnabled → 下载被尝试
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'resumeDownload').length, 1);
  // 下载失败,但 C/D 仍判并点不合适(不因下载失败漏淘汰)
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit').length, 1, '下载失败也要判 C/D');
  // 失败 → 无 downloaded action;unfit → 不发跟进消息
  assert.equal(agentService.actions.filter((a) => a.actionType === 'resume_downloaded').length, 0);
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'sendChatMessage').length, 0);
});

test('先存后判:附件已下载过(幂等命中)时 C/D 仍照判 —— 不因跳过下载而漏淘汰(回归防护)', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '张三', dataId: '999-0', index: 0, hasUnread: true }],
    attachmentStates: { '999-0': { ok: true, present: true, buttonEnabled: true, buttonDisabled: false } },
    resumePanels: { '999-0': cHitResumePanel() },
    messageResults: { '999-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] } }
  });
  const agentService = createMockAgentService();
  agentService.hasDownloadedAttachment = async () => true; // 幂等命中
  agentService.getJobAutomationContext = async () => cHitJobContext();
  const service = createFollowupLoopService({
    bossCliRunner, agentService,
    llmEvaluator: createMockLlmEvaluator([{ action: 'reply', replyText: '在吗?', reason: 'x' }]),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5009, jobKey: '面点师傅（B0038011）_rd_c' });

  assert.equal(result.ok, true);
  // 幂等命中 → 不重复抓 PDF
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'resumeDownload').length, 0, '已下载不重复抓');
  // 但 C/D 仍判并点不合适
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'markCandidateUnfit').length, 1, '幂等命中仍要判 C/D');
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'sendChatMessage').length, 0);
});

test('先存后判:inspectAttachmentState 探测失败但已同意接收(attachmentAppeared)→ 兜底当 present、仍下载(缺口①)', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '张三', dataId: '999-0', index: 0, hasUnread: true }],
    // consent pending → acceptResumeConsent 返回 attachmentAppeared:true
    consentStateMap: { '999-0': { ok: true, consentPending: true, source: 'notice_bar' } },
    resumePanels: { '999-0': { ok: true, resume: { name: '张三', gender: '男', age: '28岁', experience: '4年', degree: '本科', activeTime: '本周活跃', workHistory: ['2021-2024 某公司 面点师'], education: ['2018-2021 某职校 烹饪'], jobChatting: '面点师傅', expect: '重庆 5-10K' } } },
    messageResults: { '999-0': { ok: true, messages: [{ from: '张三', type: 'text', text: '你好', time: '10:00' }] } }
  });
  // inspectAttachmentState 探测失败:present:false —— 若无兜底,已同意接收的简历会漏下载
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    return { ok: true, present: false, buttonEnabled: false, fileName: '' };
  };
  const agentService = createMockAgentService();
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5010, jobKey: '面点师傅（B0038011）_rd' });

  assert.equal(result.ok, true);
  // consent accepted → attachmentAppeared=true → 兜底当 present → 仍触发下载(不因一次探测失败漏简历)
  assert.equal(bossCliRunner.calls.filter((c) => c.command === 'resumeDownload').length, 1, 'consent appeared 应兜底触发下载');
});

test('inbox_drain unknown-job:recordPersonContact 返回 person_not_found → 记 not_landed 事件、不谎报 persisted', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [{ name: '词蒽', dataId: '999-0', index: 0, hasUnread: true, encryptUid: 'uid-cien3' }]
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return {
      ok: true,
      threads: [{ index: 0, encryptUid: 'uid-cien3', uniqueId: '999-0', name: '词蒽', jobName: '未同步的岗位', encryptJobId: 'enc-unsynced', lastTs: 1700000000000, unreadCount: 1 }]
    };
  };
  bossCliRunner.scrollChatListToUid = async () => ({ ok: true });
  bossCliRunner.inspectContactExchangeState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectContactExchangeState', ...opts });
    return { ok: true, phone: { found: true, collected: true, value: '13700000000' }, wechat: { found: false, collected: false, value: '' } };
  };
  const agentService = createMockAgentService();
  // people 里没有这个 geek → 纯 UPDATE 影响 0 行 → person_not_found
  agentService.recordPersonContact = async () => ({ ok: false, reason: 'person_not_found' });
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({
    runId: 1503, jobKey: 'owner_job_key', mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  // 号码读到但没真正落库(people 无行)→ 记 not_landed,不谎报 persisted
  assert.equal(agentService.events.filter((e) => e.eventType === 'inbox_drain_unknown_job_contact_not_landed').length, 1, '未落库应记 not_landed');
  assert.equal(agentService.events.filter((e) => e.eventType === 'inbox_drain_unknown_job_contact_persisted').length, 0, '未落库不得谎报 persisted');
});

test('FollowupLoopService 回复规则注入 prompt,LLM 返回 noReplyNeeded 时直接跳过候选人', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '只回表情候选人', dataId: 'norep-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'norep-0': {
        ok: true,
        messages: [
          { from: '只回表情候选人', type: 'text', text: '[微笑]', time: '10:00' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '新媒体运营',
    bossEncryptJobId: 'enc-job-1',
    city: '北京',
    salary: '8-12K',
    jdText: '负责新媒体内容运营。',
    customRequirement: null,
    replyRulePrompt: '候选人只发表情或语气词时无需回复。',
    recommendFilters: null,
    resumeKeywordFilters: null,
    aiFilterConfig: null
  });

  const llmCalls = [];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: {
      async chat(payload) {
        llmCalls.push(payload);
        return JSON.stringify({ noReplyNeeded: true, replyText: '', reason: '候选人只发了表情,按回复规则无需回复' });
      }
    },
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 3006, jobKey: '新媒体运营_reply_rule' });

  assert.equal(result.ok, true);
  // 回复规则文本必须进 prompt
  assert.ok(llmCalls.some((c) => String(c.userPrompt || '').includes('候选人只发表情或语气词时无需回复')));
  assert.ok(llmCalls.some((c) => String(c.userPrompt || '').includes('回复规则')));
  // 不发消息、不点 BOSS 交互
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), false);
  assert.equal(result.stats.replied, 0);
  // 留下可追溯的跳过事件
  assert.ok(agentService.events.some((event) =>
    event.eventType === 'candidate_no_reply_needed'
    && event.payload?.source === 'reply_rule_prompt'
  ));
});

test('FollowupLoopService 回复规则本地兜底:信息齐全 + 候选人纯回应词「好的」→ 不调 LLM 直接跳过', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '连旭健', dataId: 'ack-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'ack-0': {
        ok: true,
        messages: [
          { from: 'me', type: 'text', text: '简历我收到啦,后续有进展第一时间通知你哈~', time: '17:50' },
          { from: '连旭健', type: 'text', text: '好的', time: '18:02' }
        ]
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '前端开发工程师',
    bossEncryptJobId: 'enc-job-ack',
    city: '北京',
    salary: '18-28K',
    jdText: '负责前端开发。',
    customRequirement: null,
    replyRulePrompt: '已收集到所需信息且候选人已回应(好的/嗯嗯/谢谢等)时,无需回复。',
    recommendFilters: null,
    resumeKeywordFilters: null,
    aiFilterConfig: null
  });
  // 配额 gate 拦掉 request_resume → missing 为空(信息齐全),复现实际场景
  agentService.getFollowupDecision = async (candidateId) => ({
    candidateId, allowed: false, reason: 'quota', cooldownRemainingMinutes: 0, recommendedAction: 'wait'
  });

  // LLM 一旦被调用即视为兜底失效 —— 本地短路必须发生在 Step 10 之前
  const llmCalls = [];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: {
      async chat(payload) {
        llmCalls.push(payload);
        return JSON.stringify({ replyText: '后续我这边评估完会第一时间联系你的~', reason: 'closing' });
      }
    },
    threadDelayMin: 0,
    threadDelayMax: 0
  });

  const result = await service.run({ runId: 3007, jobKey: '前端开发工程师_ack', interactionTypes: [] });

  assert.equal(result.ok, true);
  // 本地兜底:根本不进 LLM
  assert.equal(llmCalls.length, 0, '纯回应词 + 信息齐全应本地短路,不调 LLM');
  // 不发消息、不点 BOSS 交互
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), false);
  assert.equal(result.stats.replied, 0);
  // 留下可追溯的跳过事件,来源标记区别于 LLM 判定
  assert.ok(agentService.events.some((event) =>
    event.eventType === 'candidate_no_reply_needed'
    && event.payload?.source === 'reply_rule_local_ack'
    && event.payload?.reason === 'info_collected_pure_ack'
  ));
});

// ── 期望工作地硬排除(复聊 / 消红点 B 层)：与寻源列表初筛城市语义对齐 ──
// 命中后 #applyRecommendFilterUnfit / rechat_filter_skipped 会把 reasons(含
// city_mismatch)写进运行事件 + markGuardUnsuitable，故只需验 reasons 即可。

test('evaluateRecommendFilters: 期望城市命中白名单 → 无 city_mismatch', () => {
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['北京'] },
    { name: '甲', expect: '北京 · AI产品经理 30-50K' }
  );
  assert.equal(gate.definitiveMismatch, false);
  assert.ok(!gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 期望城市不命中白名单 → city_mismatch + definitiveMismatch', () => {
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['北京'] },
    { name: '乙', expect: '上海 · Java 20-30K' }
  );
  assert.equal(gate.definitiveMismatch, true);
  assert.ok(gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 期望城市为空 → fail-open(不 city_mismatch,不因卡片缺字段误杀)', () => {
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['北京'] },
    { name: '丙' } // 无 expect / city
  );
  assert.ok(!gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 白名单只配市 → 下辖区命中(buildCityMatchSet 展开,与寻源一致)', () => {
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['北京'] },
    { name: '丁', city: '西城区', expect: '西城区 · Java' }
  );
  assert.ok(!gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: resumePanel.city 优先于 expect 串切城市', () => {
  // city 字段已是 panel 端用 · 切好的期望城市;expect 串故意写脏,验证判定取的是 city
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['北京'] },
    { name: '戊', city: '北京', expect: '其它乱写 没有分隔' }
  );
  assert.ok(!gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 未配城市白名单 → 城市不参与判定', () => {
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: [] },
    { name: '己', expect: '上海 · Java' }
  );
  assert.equal(gate.definitiveMismatch, false);
  assert.ok(!gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 多城期望(杭州 & 北京)任一命中白名单 → 不 city_mismatch(王树星实测形态)', () => {
  // 沟通页简历面板真实 city 字段 = expect 串按 · 切第一段 = "杭州 & 北京"(整串)
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['北京'] },
    { name: '王树星', city: '杭州 & 北京', expect: '杭州 & 北京 · AI产品经理 20-30K' }
  );
  assert.equal(gate.definitiveMismatch, false);
  assert.ok(!gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 多城期望全不命中白名单 → city_mismatch', () => {
  const gate = evaluateRecommendFilters(
    { expectCityWhitelist: ['深圳'] },
    { name: '庚', city: '杭州 & 北京', expect: '杭州 & 北京 · AI产品经理' }
  );
  assert.equal(gate.definitiveMismatch, true);
  assert.ok(gate.reasons.includes('city_mismatch'));
});

test('evaluateRecommendFilters: 多城分隔符 、 / , ， 均支持', () => {
  for (const raw of ['杭州、北京', '杭州/北京', '杭州,北京', '杭州，北京']) {
    const gate = evaluateRecommendFilters({ expectCityWhitelist: ['北京'] }, { name: 'x', city: raw });
    assert.ok(!gate.reasons.includes('city_mismatch'), `should pass: ${raw}`);
  }
});

// 活跃度衰减误杀防回归 —— 复现「非富即贵」事故形态:候选人首次打招呼时“刚刚活跃”
// 通过,隔天回消息掉到“今日活跃”,岗位 recommend_filters.activity=“刚刚活跃”。
test('evaluateRecommendFilters: 默认把活跃度当确定性淘汰(rechat 原行为不变)', () => {
  const gate = evaluateRecommendFilters(
    { activity: '刚刚活跃' },
    { name: '非富即贵', activeTime: '今日活跃' }
  );
  assert.equal(gate.definitiveMismatch, true);
  assert.ok(gate.reasons.includes('activity_mismatch'));
});

test('evaluateRecommendFilters: treatActivityAsDefinitive=false → 活跃度衰减不再淘汰(复聊回复路径根治)', () => {
  const gate = evaluateRecommendFilters(
    { activity: '刚刚活跃' },
    { name: '非富即贵', activeTime: '今日活跃' },
    { treatActivityAsDefinitive: false }
  );
  assert.equal(gate.definitiveMismatch, false);
  assert.ok(!gate.reasons.includes('activity_mismatch'));
});

test('evaluateRecommendFilters: 关活跃度淘汰后,稳定硬信号仍生效(防误关过头)', () => {
  // 年龄超上限属稳定信号,即便关掉活跃度淘汰也应照常判 unfit。
  const gate = evaluateRecommendFilters(
    { activity: '刚刚活跃', ageMax: 30 },
    { name: '非富即贵', activeTime: '今日活跃', age: '34岁' },
    { treatActivityAsDefinitive: false }
  );
  assert.equal(gate.definitiveMismatch, true);
  assert.ok(gate.reasons.includes('age_max_mismatch'));
  assert.ok(!gate.reasons.includes('activity_mismatch'));
});

// ── 主投筛选(inbound_filters,配置寻源第 2 步)────────────────────────────────

function inboundFilterFixture({ messages, inboundFilters, recommendFilters = null, sourceType = 'inbound' }) {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '李四', dataId: 'inb-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'inb-0': {
        ok: true,
        messages: messages || [
          { from: '李四', type: 'text', text: '您好，我想应聘这个岗位', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      'inb-0': {
        ok: true,
        resume: {
          name: '李四',
          gender: '男',
          age: '39岁',
          experience: '8年',
          degree: '大专',
          activeTime: '今日活跃',
          workHistory: ['2016-2024 某公司 销售'],
          education: ['2010-2013 某学院 大专'],
          jobChatting: '面点师傅',
          expectedCity: '重庆',
          expectedPosition: '销售经理',
          expectedSalary: '10-20K',
          expect: '重庆 · 销售经理 10-20K'
        }
      }
    }
  });

  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '面点师傅（B0038011）',
    bossEncryptJobId: 'enc-job-1',
    city: '重庆',
    salary: '8-10K',
    jdText: '负责门店面点制作与出品。',
    customRequirement: null,
    recommendFilters,
    inboundFilters
  });
  agentService.findCandidateSourceTypeById = async () => sourceType;

  const llmCalls = [];
  const llmEvaluator = {
    async chat(payload) {
      llmCalls.push(payload);
      return JSON.stringify({ action: 'reply', replyText: '您好', reason: 'ok' });
    }
  };
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });
  return { bossCliRunner, agentService, llmCalls, service };
}

test('FollowupLoopService 主投筛选命中 → 仅本地打标跳过:不点不合适、不进 AI、不回复', async () => {
  const { bossCliRunner, agentService, llmCalls, service } = inboundFilterFixture({
    inboundFilters: { ageMax: 35, expectPositionWhitelist: ['面点'] }
  });

  const result = await service.run({ runId: 5001, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByInboundFilter, 1);
  assert.equal(result.stats.replied, 0);
  assert.equal(llmCalls.length, 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), false);
  // 与 B/C/D 的关键差异:不点 BOSS「不合适」按钮(纯本地打标)
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'markCandidateUnfit'), false);
  const skipEvent = agentService.events.find((e) => e.eventType === 'followup_inbound_filter_skipped');
  assert.ok(skipEvent);
  assert.deepEqual(skipEvent.payload.reasons, ['age_max_mismatch', 'position_mismatch']);
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^inbound_filter:/);
  // 淘汰决策落 workflow_metadata,展示层按 source==='inbound_filters' 渲染原因
  assert.ok(agentService.candidateUpserts.some((item) =>
    item.metadata?.followupDecision?.action === 'unfit'
    && item.metadata?.followupDecision?.source === 'inbound_filters'
  ));
});

test('FollowupLoopService 主投筛选只作用于 inbound:search 来源候选人照常放行进 AI 回复', async () => {
  const { bossCliRunner, llmCalls, service } = inboundFilterFixture({
    inboundFilters: { ageMax: 35 },
    sourceType: 'search'
  });

  const result = await service.run({ runId: 5002, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByInboundFilter, 0);
  assert.equal(result.stats.replied, 1);
  assert.ok(llmCalls.length > 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage'), true);
});

test('FollowupLoopService 已配置主投筛选时 B 层对 inbound 让位:不点不合适,由主投筛选层判定', async () => {
  // B 层 gender_mismatch(岗位要女)+ 主投筛选 ageMax 命中 → 最终由主投筛选拦截,
  // 原因归属是 inbound_filter 而非 recommend_filter,且全程不点 BOSS 按钮。
  const { bossCliRunner, agentService, service } = inboundFilterFixture({
    recommendFilters: { gender: '女' },
    inboundFilters: { ageMax: 35 }
  });

  const result = await service.run({ runId: 5003, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_bfilter_deferred_to_inbound'));
  assert.equal(agentService.events.some((e) => e.eventType === 'followup_filter_unfit'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'markCandidateUnfit'), false);
  assert.equal(result.stats.skippedByInboundFilter, 1);
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^inbound_filter:/);
});

test('FollowupLoopService 主投筛选命中后不因已回复过而豁免', async () => {
  const { bossCliRunner, agentService, llmCalls, service } = inboundFilterFixture({
    inboundFilters: { ageMax: 35 },
    messages: [
      { from: '李四', type: 'text', text: '您好，我想应聘这个岗位', time: '10:00' },
      { from: 'me', type: 'text', text: '好的，方便发个简历吗', time: '10:01' },
      { from: '李四', type: 'text', text: '可以的', time: '10:02' }
    ]
  });

  const result = await service.run({ runId: 5004, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  assert.equal(result.stats.skippedByInboundFilter, 1);
  assert.equal(llmCalls.length, 0);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_inbound_filter_hard_after_engagement'));
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.match(agentService.guardUnsuitableCalls[0].reason, /^inbound_filter:/);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'markCandidateUnfit'), false);
});

test('FollowupLoopService 暑假工硬规则本地回绝:不进 AI、不索简历、不换联系方式', async () => {
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [
      { name: '陈晓科', dataId: 'summer-0', index: 0, hasUnread: true }
    ],
    messageResults: {
      'summer-0': {
        ok: true,
        messages: [
          { from: '陈晓科', type: 'text', text: '你们暑假工要不要啊？', time: '10:00' }
        ]
      }
    },
    resumePanels: {
      'summer-0': {
        ok: true,
        resume: {
          name: '陈晓科',
          gender: '女',
          age: '19岁',
          experience: '29年应届生',
          degree: '本科',
          activeTime: '',
          workHistory: [],
          education: ['2025-2029 民政职业大学 · 社会工作 · 本科'],
          jobChatting: '包吃包住/服务员/无责5000＋提成',
          expectedCity: '北京',
          expectedPosition: '银行',
          expectedSalary: '5-6K',
          expect: '北京 · 银行 5-6K'
        }
      }
    }
  });
  const agentService = createMockAgentService();
  agentService.getJobAutomationContext = async () => ({
    jobName: '包吃包住/服务员/无责5000＋提成',
    bossEncryptJobId: 'enc-job-1',
    city: '北京',
    salary: '5-6K',
    jdText: '',
    customRequirement: null,
    enterpriseKnowledge: '这个岗位是招聘服务员\n不招短期。不招暑假工。不招学生工。',
    replyRulePrompt: '这个岗只要长期工，如果她说暑假工或者短期工，通通回复：“不好意思，不太合适。”',
    recommendFilters: null,
    inboundFilters: null
  });
  const llmCalls = [];
  const llmEvaluator = {
    async chat(payload) {
      llmCalls.push(payload);
      return JSON.stringify({ replyText: '咱们这个岗位暑假工也招的哈', reason: 'bad' });
    }
  };
  const service = createFollowupLoopService({
    bossCliRunner, agentService, llmEvaluator,
    threadDelayMin: 0, threadDelayMax: 0
  });

  const result = await service.run({ runId: 5005, jobKey: '包吃包住/服务员/无责5000＋提成_6e626bc1', interactionTypes: ['request_resume', 'exchange_phone', 'exchange_wechat'] });

  assert.equal(result.ok, true);
  assert.equal(result.stats.replied, 1);
  assert.equal(result.stats.resumeRequested, 0);
  assert.equal(llmCalls.length, 0);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'clickRequestResume'), false);
  assert.equal(bossCliRunner.calls.some((c) => c.command === 'sendChatMessage' && /不太合适/.test(c.text)), true);
  assert.equal(agentService.guardUnsuitableCalls.length, 1);
  assert.ok(agentService.events.some((e) => e.eventType === 'followup_hard_condition_rejected'));
  assert.ok(agentService.candidateUpserts.some((item) =>
    item.metadata?.followupDecision?.source === 'reply_rule_local_hard_condition'
    && item.metadata?.followupDecision?.action === 'unfit'
  ));
});

test('FollowupLoopService parks away even with zero threads when a job filter was applied (followup/rechat)', async () => {
  // followup/rechat 在 Phase 3 选了职位筛选;若零候选直接收尾不离开,残留筛选会让后续
  // drain(不设 job filter、起手 skipIfMatches 不刷新)只看到单岗未读,漏其他岗位红点。
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };
  };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({ runId: 3005, jobKey: '面点师傅（B0038011）_8eca6cad' });

  assert.equal(result.ok, true);
  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  assert.equal(navCalls.length, 2, 'zero-candidate followup must still navigate away to clear the job filter');
  assert.equal(navCalls[1].url, 'https://www.zhipin.com/web/chat/recommend');
  assert.notEqual(navCalls[1].force, true);
});

test('inbox_drain 空跑(无未读)收尾原地免刷:既不导航也不 force reload', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };
  };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService: createMockAgentService(),
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3006,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  const navCalls = bossCliRunner.calls.filter((call) => call.command === 'navigateTo');
  // drain 不选职位筛选、空跑没点开会话 → 无残留,收尾零导航(与 followup 零候选必须离开相反)。
  assert.equal(navCalls.length, 1, 'empty drain must park in place with zero extra navigation');
  assert.notEqual(navCalls[0].force, true);
});

test('inbox_drain contact recovery is read-only, syncs messages, and completes durable attempts', async () => {
  const uid = 'contact-recovery-geek';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    contactExchangeStates: {
      [uid]: {
        ok: true,
        phone: { found: true, collected: true, value: '13800138000', valueSource: 'boss_ui' },
        wechat: { found: true, collected: false, value: '' }
      }
    },
    messageResults: {
      [uid]: { ok: true, messages: [{ from: '候选人', text: '这是补偿期间的新消息', type: 'text' }] }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    return { ok: true, threads: [] };
  };
  const agentService = createMockAgentService();
  agentService.contactRecoveryCandidates = [{
    candidateId: 601,
    encryptUid: uid,
    name: '联系方式恢复候选人',
    jobKey: 'boss:sales',
    needPhone: true,
    needWechat: false,
    storedPhone: '',
    storedWechat: ''
  }];
  agentService.findCandidateSourceTypeById = async () => 'search';
  const followupImageService = {
    async getImageForJobKey() { return { sha256: 'image-sha', storedPath: 'images/followup.png' }; },
    async claimSend() { return { claimed: true, claimToken: 'claim-1' }; },
    resolveImagePath() { return '/tmp/followup.png'; },
    async markSent() {},
    async markFailed() {},
    async markUnknownAfterClick() {}
  };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    followupImageService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3200,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    bossAccountId: 1,
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.contactRecovered, 1);
  assert.equal(agentService.messages.length, 1, '打开恢复会话后必须在离场前同步新消息');
  assert.equal(agentService.messages[0].contentText, '这是补偿期间的新消息');
  assert.equal(agentService.contactRecoveryAttempts.length, 1);
  assert.equal(agentService.contactRecoveryFinishes.length, 1);
  assert.equal(agentService.contactRecoveryFinishes[0].status, 'completed');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'sendChatImage'), false,
    '只读补偿不得触发跟进图片');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'sendChatMessage'), false,
    '只读补偿不得触发固定话术');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'clickExchangeAction'), false);
});

test('inbox_drain contact recovery refuses values when the active candidate thread changed', async () => {
  const uid = 'contact-recovery-thread-a';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    threadStates: {
      [uid]: { ok: true, threadOpen: true, encryptUid: 'contact-recovery-thread-b', activeUid: 'contact-recovery-thread-b' }
    },
    contactExchangeStates: {
      [uid]: {
        ok: true,
        phone: { found: true, collected: true, value: '13800138000' },
        wechat: { found: true, collected: false, value: '' }
      }
    }
  });
  bossCliRunner.inspectFullChatDataSources = async () => ({ ok: true, threads: [] });
  const agentService = createMockAgentService();
  agentService.contactRecoveryCandidates = [{
    candidateId: 604,
    encryptUid: uid,
    name: '会话切换候选人',
    jobKey: 'boss:sales',
    needPhone: true,
    needWechat: false,
    storedPhone: '',
    storedWechat: ''
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3203,
    mode: 'inbox_drain',
    bossAccountId: 1,
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.stats.contactRecovered, 0);
  assert.equal(agentService.messages.length, 0, '会话已切换时不能把另一候选人的消息写到当前候选人');
  assert.equal(agentService.actions.some((action) => action.actionType === 'exchange_phone_collected'), false);
  assert.equal(agentService.contactRecoveryFinishes[0].status, 'backoff');
  assert.match(agentService.contactRecoveryFinishes[0].error, /boss_chat_thread_changed:contact_recovery_leave_sync/);
});

test('inbox_drain contact recovery repairs a missing job action from stored person contact without opening chat', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  bossCliRunner.inspectFullChatDataSources = async () => ({ ok: true, threads: [] });
  const agentService = createMockAgentService();
  agentService.contactRecoveryCandidates = [{
    candidateId: 602,
    encryptUid: 'stored-contact-geek',
    name: '跨岗位候选人',
    jobKey: 'boss:job-b',
    needPhone: true,
    needWechat: false,
    storedPhone: '13800009999',
    storedWechat: ''
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3201,
    mode: 'inbox_drain',
    bossAccountId: 1,
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.stats.contactRecovered, 1);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'openChatThread'), false);
  assert.equal(agentService.actions.find((action) => action.actionType === 'exchange_phone_collected')?.payload.value, '13800009999');
  assert.equal(agentService.contactRecoveryFinishes[0].status, 'completed');
});

test('inbox_drain contact recovery stays in backoff when the job-scoped contact action fails to persist', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  bossCliRunner.inspectFullChatDataSources = async () => ({ ok: true, threads: [] });
  const agentService = createMockAgentService();
  agentService.contactRecoveryCandidates = [{
    candidateId: 603,
    encryptUid: 'contact-action-failure-geek',
    name: '动作落库失败候选人',
    jobKey: 'boss:job-b',
    needPhone: true,
    needWechat: false,
    storedPhone: '13800008888',
    storedWechat: ''
  }];
  agentService.recordAction = async (payload) => {
    if (payload.actionType === 'exchange_phone_collected') throw new Error('sqlite_busy');
    return { ok: true, actionId: 1 };
  };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3202,
    mode: 'inbox_drain',
    bossAccountId: 1,
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.contactRecovered, 0);
  assert.equal(agentService.contactRecoveryFinishes[0].status, 'backoff');
  assert.match(agentService.contactRecoveryFinishes[0].error, /contact_phone_action_persist_failed/);
});

test('resume recovery treats the production empty-dataSources signal as no loaded candidate', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  bossCliRunner.inspectFullChatDataSources = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectFullChatDataSources', ...opts });
    throw new Error('boss_chat_datasources_empty');
  };
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 497,
    encryptUid: 'historical-empty-list-geek',
    name: '历史空列表候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 896, fileName: '历史简历.pdf', bossAttachmentId: null }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3096,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0, 'BOSS 全部会话稳定为空时不应把历史待补记成运行错误');
  assert.equal(agentService.recoveryAttempts.length, 0);
  assert.equal(agentService.events.some((event) => /could not inspect loaded chats/.test(event.message || '')), false);
});

test('resume recovery skips a candidate that leaves dataSources before its attempt starts', async () => {
  const uid = 'resume-stale-loaded-geek';
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  bossCliRunner.scrollChatListToUid = async (opts) => {
    bossCliRunner.calls.push({ command: 'scrollChatListToUid', ...opts });
    throw new Error('boss_chat_uid_not_in_datasources');
  };
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 498,
    encryptUid: uid,
    name: '快照失效候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 897, fileName: '简历.pdf', bossAttachmentId: null }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3097,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0);
  assert.equal(agentService.recoveryAttempts.length, 0, 'UID 已移出 dataSources 时不能消耗退避次数');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'openChatThread'), false);
});

test('resume recovery only attempts candidates loaded in the BOSS all-chat data source', async () => {
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  exposeLoadedChatThreads(bossCliRunner, ['loaded-other-geek']);
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 500,
    encryptUid: 'historical-unloaded-geek',
    name: '历史不可定位候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 899, fileName: '历史简历.pdf', bossAttachmentId: null }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3098,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 0, '未加载的历史会话应静默保留待办,不能污染运行错误数');
  assert.equal(agentService.recoveryAttempts.length, 0, '不可定位会话不能消耗一次持久化重试');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'openChatThread'), false);
  assert.ok(agentService.recoveryListCalls.some((call) => (
    Array.isArray(call.loadedEncryptUids)
      && call.loadedEncryptUids.includes('loaded-other-geek')
  )), '切到全部会话后必须用实际已加载 UID 过滤补采队列');
});

test('resume recovery opening failure records one warning and skips leave sync for a thread that never opened', async () => {
  const uid = 'resume-open-missing-geek';
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  bossCliRunner.openChatThread = async (opts) => {
    bossCliRunner.calls.push({ command: 'openChatThread', ...opts });
    throw new Error('boss_chat_thread_not_found');
  };
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 499,
    encryptUid: uid,
    name: '打开失败候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 898, fileName: '简历.pdf', bossAttachmentId: null }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3099,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 1, '一次打开失败只能产生一个错误');
  assert.equal(agentService.recoveryAttempts.length, 1);
  assert.equal(agentService.recoveryFinishes.length, 1);
  assert.equal(agentService.recoveryFinishes[0].status, 'backoff');
  assert.equal(agentService.recoveryFinishes[0].error, 'boss_chat_thread_not_found', '必须保留首个真实错误');
  assert.equal(
    agentService.events.filter((event) => /resume recovery .*failed/.test(event.message || '')).length,
    1,
    '未打开会话不能再产生离场同步告警'
  );
  assert.equal(
    bossCliRunner.calls.some((call) => call.command === 'readOpenThreadMessages'),
    false,
    '未打开会话不能读取或误同步当前右侧其它候选人的消息'
  );
});

test('resume recovery syncs an exact active thread when open reports not_found after a click', async () => {
  const uid = 'resume-not-found-after-click-geek';
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  bossCliRunner.openChatThread = async (opts) => {
    bossCliRunner.calls.push({ command: 'openChatThread', ...opts });
    throw new Error('boss_chat_thread_not_found');
  };
  bossCliRunner.inspectChatThreadState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectChatThreadState', ...opts });
    return { ok: true, threadOpen: true, activeUid: uid, encryptUid: uid };
  };
  bossCliRunner.readOpenThreadMessages = async (opts) => {
    bossCliRunner.calls.push({ command: 'readOpenThreadMessages', ...opts });
    return { ok: true, messages: [{ from: '候选人', text: '点击后自动已读的新消息', type: 'text' }] };
  };
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 496,
    encryptUid: uid,
    name: '点击后报错候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 895, fileName: '简历.pdf', bossAttachmentId: null }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3095,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(agentService.messages.length, 1, '精确 UID 已打开时必须同步可能被自动已读的消息');
  assert.equal(agentService.messages[0].contentText, '点击后自动已读的新消息');
  assert.equal(agentService.recoveryFinishes[0].error, 'boss_chat_thread_not_found', '下载未完成时仍保留打开错误退避');
});

test('contact recovery preserves not_found when the candidate thread never opened', async () => {
  const uid = 'contact-open-missing-geek';
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  bossCliRunner.inspectFullChatDataSources = async () => ({ ok: true, threads: [] });
  bossCliRunner.openChatThread = async (opts) => {
    bossCliRunner.calls.push({ command: 'openChatThread', ...opts });
    throw new Error('boss_chat_thread_not_found');
  };
  const agentService = createMockAgentService();
  agentService.contactRecoveryCandidates = [{
    candidateId: 605,
    encryptUid: uid,
    name: '联系方式打开失败候选人',
    jobKey: 'boss:sales',
    needPhone: true,
    needWechat: false,
    storedPhone: '',
    storedWechat: ''
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3204,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.errors, 1);
  assert.equal(agentService.contactRecoveryFinishes.length, 1);
  assert.equal(agentService.contactRecoveryFinishes[0].error, 'boss_chat_thread_not_found');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'readOpenThreadMessages'), false);
});

test('inbox_drain safely recovers a received resume and syncs messages before leaving the chat', async () => {
  const uid = 'resume-recovery-geek';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    attachmentStates: {
      [uid]: { ok: true, present: true, buttonEnabled: true, fileName: '张小军简历.pdf' }
    },
    messageResults: {
      [uid]: { ok: true, messages: [{ from: '候选人', text: '刚补充了一条消息', type: 'text' }] }
    },
    downloadResults: {
      3100: { ok: true, fileName: '张小军简历.pdf', sha256: 'sha-recovered', storedPath: '/tmp/张小军简历.pdf' }
    }
  });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 501,
    encryptUid: uid,
    name: '张小军',
    jobKey: 'boss:sales',
    pendingAttachments: [
      { id: 900, fileName: '旧版简历.pdf', bossAttachmentId: null },
      { id: 901, fileName: '张小军简历.pdf', bossAttachmentId: null }
    ]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    resumesRoot: '/tmp',
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3100,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(result.stats.resumeRecovered, 1);
  assert.equal(agentService.attachments.length, 1);
  assert.equal(agentService.attachments[0].attachmentId, 901, '多附件场景必须更新文件名匹配的精确附件行');
  assert.equal(agentService.attachments[0].status, 'downloaded');
  assert.equal(agentService.messages.length, 1, '离开 recovery 会话前必须同步停留窗口的新消息');
  assert.equal(agentService.messages[0].contentText, '刚补充了一条消息');
  assert.equal(agentService.recoveryAttempts.length, 1);
  assert.equal(agentService.recoveryFinishes[0].status, 'completed');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'sendChatMessage'), false);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'clickRequestResume'), false);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'acceptContactRequestConsent'), false);
});

test('resume recovery resumes as sync-only when the process crashed after marking the attachment downloaded', async () => {
  const uid = 'resume-sync-only-geek';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    messageResults: {
      [uid]: { ok: true, messages: [{ from: '候选人', text: '下载后到达的消息', type: 'text' }] }
    }
  });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 503,
    encryptUid: uid,
    name: '同步恢复候选人',
    jobKey: 'boss:sales',
    downloadedAlready: 1,
    pendingAttachments: []
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3102,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'resumeDownload'), false, 'sync-only 恢复不能重复下载');
  assert.equal(agentService.attachments.length, 0);
  assert.equal(agentService.messages.length, 1);
  assert.equal(agentService.recoveryFinishes[0].status, 'completed');
});

test('resume recovery stores conflicting attachment identities by content hash without updating the wrong row', async () => {
  const uid = 'resume-conflict-geek';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    attachmentStates: {
      [uid]: { ok: true, present: true, buttonEnabled: true, fileName: '同名简历.pdf' }
    },
    previewMeta: {
      3103: { ok: true, encryptResumeId: 'new-resume-id' }
    },
    downloadResults: {
      3103: { ok: true, fileName: '同名简历.pdf', sha256: 'sha-conflict' }
    }
  });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 504,
    encryptUid: uid,
    name: '身份冲突候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 904, fileName: '同名简历.pdf', bossAttachmentId: 'old-resume-id' }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    resumePreviewCloseDelayMin: 0,
    resumePreviewCloseDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3103,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(agentService.attachments.length, 1);
  assert.equal(agentService.attachments[0].attachmentId, undefined, '显式 ID 冲突时不得更新任一旧 discovered 行');
  assert.equal(agentService.attachments[0].bossAttachmentId, null);
  assert.equal(agentService.attachments[0].sha256, 'sha-conflict', '冲突场景用内容哈希建立真实 downloaded 行');
  assert.equal(agentService.recoveryFinishes[0].status, 'completed');
});

test('resume recovery keeps durable backoff when final message persistence fails', async () => {
  const uid = 'resume-sync-db-error';
  const bossCliRunner = createMockBossCliRunner({
    visibleThreads: [],
    messageResults: {
      [uid]: { ok: true, messages: [{ from: '候选人', text: '必须落库的消息', type: 'text' }] }
    }
  });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 506,
    encryptUid: uid,
    name: '消息落库失败候选人',
    jobKey: 'boss:sales',
    downloadedAlready: 1,
    pendingAttachments: []
  }];
  agentService.recordMessage = async () => { throw new Error('sqlite_busy'); };
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3105,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, true);
  assert.equal(agentService.recoveryFinishes[0].status, 'backoff', '消息没有落库就不能终结补偿状态');
  assert.ok(agentService.events.some((event) => /leave sync failed/.test(event.message || '')));
});

test('resume recovery hard-stops when auth fails during the final message sweep', async () => {
  const uid = 'resume-sync-auth-geek';
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  let authBlocked = false;
  bossCliRunner.readOpenThreadMessages = async (opts) => {
    bossCliRunner.calls.push({ command: 'readOpenThreadMessages', ...opts });
    authBlocked = true;
    throw new Error('boss_login_required');
  };
  bossCliRunner.inspectTopPageAuthState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectTopPageAuthState', ...opts });
    return authBlocked
      ? { ok: false, reason: 'boss_login_required', authMessage: '登录已失效' }
      : { ok: true, blocked: false };
  };
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 505,
    encryptUid: uid,
    name: '离场登录失效候选人',
    jobKey: 'boss:sales',
    downloadedAlready: 1,
    pendingAttachments: []
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3104,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_login_required');
  assert.equal(agentService.completions.length, 0);
  assert.equal(agentService.recoveryFinishes[0].status, 'backoff');
});

test('resume recovery treats auth and risk blocks as terminal instead of completing the drain', async () => {
  const uid = 'resume-auth-geek';
  const bossCliRunner = createMockBossCliRunner({ visibleThreads: [] });
  exposeLoadedChatThreads(bossCliRunner, [uid]);
  let authBlocked = false;
  bossCliRunner.inspectAttachmentState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectAttachmentState', ...opts });
    authBlocked = true;
    throw new Error('boss_login_required');
  };
  bossCliRunner.inspectTopPageAuthState = async (opts) => {
    bossCliRunner.calls.push({ command: 'inspectTopPageAuthState', ...opts });
    return authBlocked
      ? { ok: false, reason: 'boss_login_required', authMessage: '登录已失效' }
      : { ok: true, blocked: false };
  };
  const agentService = createMockAgentService();
  agentService.resumeRecoveryCandidates = [{
    candidateId: 502,
    encryptUid: uid,
    name: '登录失效候选人',
    jobKey: 'boss:sales',
    pendingAttachments: [{ id: 902, fileName: '简历.pdf', bossAttachmentId: null }]
  }];
  const service = createFollowupLoopService({
    bossCliRunner,
    agentService,
    llmEvaluator: createMockLlmEvaluator([]),
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: immediateSleep
  });

  const result = await service.run({
    runId: 3101,
    jobKey: 'owner_job_key',
    mode: 'inbox_drain',
    inboxDrainContext: { jobsByEncryptId: new Map(), jobContextByJobKey: new Map() }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_login_required');
  assert.equal(bossCliRunner.calls.some((call) => call.command === 'inspectAttachmentState'), true,
    '测试必须命中 recovery 内部动作后的 auth gate');
  assert.equal(agentService.failures.length, 1);
  assert.equal(agentService.completions.length, 0, 'auth blocked run must never be marked completed');
});
