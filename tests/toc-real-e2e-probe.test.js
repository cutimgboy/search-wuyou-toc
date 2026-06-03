const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BOSS_LOGIN_URL,
  findBossTargets,
  isBossLoginTarget,
  normalizeEndpoint,
  probeRealBossE2eReadiness
} = require('../scripts/toc-real-e2e-probe');

test('TOC real E2E probe detects BOSS targets from CDP target list', () => {
  assert.equal(normalizeEndpoint('http://127.0.0.1:9223/'), 'http://127.0.0.1:9223');
  const targets = findBossTargets([
    { type: 'page', url: 'http://localhost:3000/toc-app/pages/home.html' },
    { type: 'page', id: 'boss', title: 'BOSS直聘', url: 'https://www.zhipin.com/web/user/' }
  ]);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].id, 'boss');
  assert.equal(isBossLoginTarget(targets[0]), true);
  assert.equal(isBossLoginTarget({ type: 'page', title: '沟通工作台', url: 'https://www.zhipin.com/web/geek/chat' }), false);
});

test('TOC real E2E probe opens BOSS login but still reports not ready until authenticated', async () => {
  const opened = [];
  const result = await probeRealBossE2eReadiness({
    endpoint: 'http://127.0.0.1:9223/',
    openLogin: true,
    fetchJsonImpl: async (url) => {
      if (url.endsWith('/json/version')) return { Browser: 'Chrome/test', 'Protocol-Version': '1.3' };
      if (url.endsWith('/json')) {
        return opened.length
          ? [{ type: 'page', id: 't1', title: 'BOSS 登录', url: BOSS_LOGIN_URL }]
          : [{ type: 'page', id: 'local', url: 'http://localhost:3000' }];
      }
      throw new Error(`unexpected fetchJson ${url}`);
    },
    fetchImpl: async (url, options) => {
      assert.equal(options.method, 'PUT');
      assert.ok(url.includes(encodeURIComponent(BOSS_LOGIN_URL)));
      opened.push(url);
      return { ok: true, json: async () => ({ id: 't1', url: BOSS_LOGIN_URL }) };
    }
  });

  assert.equal(result.ok, false);
  assert.equal(result.openedLogin, true);
  assert.equal(result.bossTargetCount, 1);
  assert.equal(result.loginTargetCount, 1);
  assert.equal(result.automationTargetCount, 0);
  assert.equal(result.loginRequired, true);
  assert.equal(result.readyForAutomation, false);
});

test('TOC real E2E probe reports ready when an authenticated BOSS work page is open', async () => {
  const result = await probeRealBossE2eReadiness({
    endpoint: 'http://127.0.0.1:9223/',
    fetchJsonImpl: async (url) => {
      if (url.endsWith('/json/version')) return { Browser: 'Chrome/test', 'Protocol-Version': '1.3' };
      if (url.endsWith('/json')) {
        return [{ type: 'page', id: 'work', title: '沟通工作台', url: 'https://www.zhipin.com/web/geek/chat' }];
      }
      throw new Error(`unexpected fetchJson ${url}`);
    }
  });

  assert.equal(result.ok, true);
  assert.equal(result.loginRequired, false);
  assert.equal(result.readyForAutomation, true);
  assert.equal(result.automationTargetCount, 1);
});
