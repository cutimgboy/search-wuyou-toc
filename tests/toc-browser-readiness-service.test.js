const test = require('node:test');
const assert = require('node:assert/strict');

const { readBossLoginStatus, bossIdentityExpression } = require('../src/services/toc-browser-readiness-service');

function cdpFetchWithTargets(targets) {
  return async (url) => ({
    async json() {
      assert.match(String(url), /\/json\/list$/);
      return targets;
    }
  });
}

test('readBossLoginStatus extracts BOSS display name from logged-in page DOM', async () => {
  const status = await readBossLoginStatus(
    'http://127.0.0.1:9223',
    cdpFetchWithTargets([
      {
        id: 'boss-workbench',
        title: 'BOSS直聘 - 推荐牛人',
        url: 'https://www.zhipin.com/web/boss/recommend',
        webSocketDebuggerUrl: 'ws://127.0.0.1:9223/devtools/page/boss-workbench'
      }
    ]),
    {
      evaluateCdp: async ({ targetId, expression }) => {
        assert.equal(targetId, 'boss-workbench');
        assert.match(expression, /document/);
        return { type: 'object', value: { displayName: '王超', source: 'selector:.user-name' } };
      }
    }
  );

  assert.equal(status.loggedIn, true);
  assert.equal(status.displayName, '王超');
  assert.deepEqual(status.identity, { displayName: '王超', source: 'selector:.user-name' });
});


test('bossIdentityExpression keeps escaped whitespace regex for browser evaluation', () => {
  const expression = bossIdentityExpression();
  assert.match(expression, /replace\(\/\\s\+\/g/);
  assert.doesNotMatch(expression, /replace\(\/s\+\/g/);
});
