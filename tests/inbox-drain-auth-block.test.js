const test = require('node:test');
const assert = require('node:assert/strict');

const { TocInboxDrainCoordinator } = require('../src/services/toc-automation/inbox-drain');

test('TocInboxDrainCoordinator opens hard gate when watcher sees BOSS verify page', async () => {
  const gates = [];
  const runner = {
    async bindTarget() { return { ok: true }; },
    async inspectTopPageAuthState() {
      return {
        ok: true,
        blocked: true,
        reason: 'boss_risk_verify_blocked',
        diagnostic: {
          href: 'https://www.zhipin.com/web/passport/zp/verify.html?code=36',
          title: '安全验证 - BOSS直聘',
          onSafe: true,
          onSafeModal: true
        }
      };
    },
    async peekChatUnreadCount() { throw new Error('should_not_peek_after_auth_block'); }
  };
  const coordinator = new TocInboxDrainCoordinator({
    repository: {},
    agentService: {},
    followupLoopService: null,
    bossCliRunner: runner,
    launcher: null,
    nowProvider: () => new Date('2026-07-09T02:42:07.000Z'),
    periodicInboxDrainIntervalMs: 60_000,
    accountSafetyService: {
      async openHardGate(payload) { gates.push(payload); return payload; }
    }
  });

  const result = await coordinator.peekAccountBadge({ bossAccountId: 1, watcherRunId: 'inbox-watcher-1' });

  assert.equal(result.authBlocked, true);
  assert.equal(result.reason, 'boss_risk_verify_blocked');
  assert.equal(gates.length, 1);
  assert.equal(gates[0].bossAccountId, 1);
  assert.equal(gates[0].signalClass, 'verification_required');
  assert.equal(gates[0].source, 'inbox_watcher');
  assert.equal(gates[0].command, 'peek_account_badge');
});

test('TocInboxDrainCoordinator opens recoverable hard gate for third-party tool warning', async () => {
  const gates = [];
  const runner = {
    async bindTarget() { return { ok: true }; },
    async inspectTopPageAuthState() {
      return {
        ok: true,
        blocked: true,
        reason: 'boss_third_party_tool_warning',
        diagnostic: {
          href: 'https://www.zhipin.com/web/chat/index',
          title: '有新消息啦！',
          onThirdPartyToolWarning: true
        }
      };
    },
    async peekChatUnreadCount() { throw new Error('should_not_peek_after_risk_warning'); }
  };
  const coordinator = new TocInboxDrainCoordinator({
    repository: {},
    agentService: {},
    followupLoopService: null,
    bossCliRunner: runner,
    launcher: null,
    nowProvider: () => new Date('2026-07-13T05:55:00.000Z'),
    periodicInboxDrainIntervalMs: 60_000,
    accountSafetyService: {
      async openHardGate(payload) { gates.push(payload); return payload; }
    }
  });

  const result = await coordinator.peekAccountBadge({ bossAccountId: 8, watcherRunId: 'inbox-watcher-8' });

  assert.equal(result.authBlocked, true);
  assert.equal(result.reason, 'boss_third_party_tool_warning');
  assert.equal(gates.length, 1);
  assert.equal(gates[0].bossAccountId, 8);
  assert.equal(gates[0].signalClass, 'third_party_tool_warning');
  assert.match(gates[0].hrMessage, /第三方.*工具/);
  assert.doesNotMatch(gates[0].recoveryHint, /完成安全验证/);
});
