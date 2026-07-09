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
