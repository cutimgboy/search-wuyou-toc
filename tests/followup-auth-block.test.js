const test = require('node:test');
const assert = require('node:assert/strict');

const { FollowupLoopService } = require('../src/services/followup-loop-service');

test('FollowupLoopService turns inbox virtual-list failure on verify page into auth block result', async () => {
  const events = [];
  const failedRuns = [];
  const runner = {
    async bindTarget() { return { ok: true }; },
    async bringToFront() { return { ok: true }; },
    async dismissBlockingOverlays() { return { dismissedCount: 0 }; },
    async navigateTo() { return { ok: true }; },
    async selectChatUnreadFilter() { return { ok: true }; },
    async inspectFullChatDataSources() { throw new Error('boss_chat_datasources_empty'); },
    async inspectVisibleChatList() { throw new Error('boss_chat_virtual_list_not_found'); },
    async inspectTopPageAuthState() {
      return {
        ok: true,
        href: 'https://www.zhipin.com/web/passport/zp/verify.html?code=36',
        title: '安全验证 - BOSS直聘',
        onSafe: true,
        onSafeModal: true
      };
    },
    async captureScreenshot() { return { path: '/tmp/followup-risk.jpg' }; }
  };
  const agentService = {
    async recordRunEvent(event) { events.push(event); },
    async failRun(payload) { failedRuns.push(payload); },
    async completeRun() { throw new Error('should_not_complete'); }
  };
  const service = new FollowupLoopService({
    bossCliRunner: runner,
    agentService,
    llmEvaluator: null,
    sleep: async () => {}
  });

  const result = await service.run({
    runId: 1,
    mode: 'inbox_drain',
    maxThreads: 3,
    bossAccountId: 1,
    inboxDrainContext: {
      jobsByEncryptId: new Map(),
      jobContextByJobKey: new Map(),
      sourcingByJobKey: new Map()
    }
  });

  assert.equal(result.reason, 'boss_risk_verify_blocked');
  assert.equal(failedRuns.length, 1);
  assert.equal(failedRuns[0].message, 'boss_risk_verify_blocked');
  assert.equal(failedRuns[0].payload.authDiagnostic.href.includes('/verify.html'), true);
  assert.equal(events.some((event) => event.eventType === 'followup_loop_auth_blocked'), true);
});

test('FollowupLoopService stops before reading a thread when third-party tool warning appears after row click', async () => {
  const events = [];
  const failedRuns = [];
  let rowClicked = false;
  let threadStateInspected = false;
  const thread = {
    index: 0,
    dataId: 'thread-1',
    encryptUid: 'geek-1',
    encryptJobId: 'job-1',
    name: '候选人',
    unreadCount: 1
  };
  const runner = {
    async bindTarget() { return { ok: true, session: { tabUrl: 'https://www.zhipin.com/web/chat/index' } }; },
    async bringToFront() { return { ok: true }; },
    async dismissBlockingOverlays() { return { ok: true, dismissedCount: 0 }; },
    async navigateTo() { return { ok: true }; },
    async selectChatUnreadFilter() { return { ok: true }; },
    async inspectFullChatDataSources() { return { ok: true, threads: [thread] }; },
    async inspectVisibleChatList() { return { ok: true, threads: [thread] }; },
    async clickChatRow() { rowClicked = true; return { ok: true }; },
    async inspectChatThreadState() {
      threadStateInspected = true;
      throw new Error('should_not_read_thread_after_risk_warning');
    },
    async inspectTopPageAuthState() {
      return rowClicked
        ? {
          ok: true,
          blocked: true,
          reason: 'boss_third_party_tool_warning',
          diagnostic: {
            href: 'https://www.zhipin.com/web/chat/index',
            title: '有新消息啦！',
            onThirdPartyToolWarning: true
          }
        }
        : {
          ok: true,
          blocked: false,
          reason: null,
          diagnostic: {
            href: 'https://www.zhipin.com/web/chat/index',
            title: '有新消息啦！',
            onThirdPartyToolWarning: false
          }
        };
    }
  };
  const agentService = {
    async recordRunEvent(event) { events.push(event); },
    async recordCandidateSighting() { return {}; },
    async failRun(payload) { failedRuns.push(payload); },
    async completeRun() { throw new Error('should_not_complete'); }
  };
  const service = new FollowupLoopService({
    bossCliRunner: runner,
    agentService,
    llmEvaluator: null,
    threadDelayMin: 0,
    threadDelayMax: 0,
    sleep: async () => {}
  });

  const result = await service.run({
    runId: 2,
    mode: 'inbox_drain',
    maxThreads: 1,
    bossAccountId: 8,
    inboxDrainContext: {
      jobsByEncryptId: new Map([['job-1', { job_key: 'job-a' }]]),
      jobContextByJobKey: new Map([['job-a', {}]]),
      sourcingByJobKey: new Map()
    }
  });

  assert.equal(rowClicked, true);
  assert.equal(threadStateInspected, false);
  assert.equal(result.reason, 'boss_third_party_tool_warning');
  assert.equal(failedRuns.length, 1);
  assert.equal(failedRuns[0].message, 'boss_third_party_tool_warning');
  assert.equal(events.some((event) => event.eventType === 'followup_loop_auth_blocked'
    && event.payload.authPhase === 'after_row_click'
    && event.payload.authDiagnostic.onThirdPartyToolWarning === true), true);
});
