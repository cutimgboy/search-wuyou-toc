const test = require('node:test');
const assert = require('node:assert/strict');
const { buildBrowserStartupTargets } = require('../src/services/browser-startup-plan');

test('buildBrowserStartupTargets prepends global browser when HR instances do not include global endpoint', () => {
  const targets = buildBrowserStartupTargets({
    globalTarget: {
      cdpEndpoint: 'http://127.0.0.1:9222',
      userDataDir: '/app/.chrome-profile/default',
      downloadDir: '/app/.chrome-downloads/default'
    },
    instances: [
      { id: 10, cdp_endpoint: 'http://127.0.0.1:9223', instance_name: 'HR A' },
      { id: 11, cdp_endpoint: 'http://127.0.0.1:9224', instance_name: 'HR B' }
    ]
  });

  assert.deepEqual(targets.map((target) => target.cdp_endpoint), [
    'http://127.0.0.1:9222',
    'http://127.0.0.1:9223',
    'http://127.0.0.1:9224'
  ]);
  assert.equal(targets[0].kind, 'global');
  assert.equal(targets[1].kind, 'instance');
});

test('buildBrowserStartupTargets does not duplicate global browser when an HR instance already uses it', () => {
  const targets = buildBrowserStartupTargets({
    globalTarget: {
      cdpEndpoint: 'http://127.0.0.1:9222/'
    },
    instances: [
      { id: 10, cdp_endpoint: 'http://127.0.0.1:9222', instance_name: 'HR A' },
      { id: 11, cdp_endpoint: 'http://127.0.0.1:9223', instance_name: 'HR B' }
    ]
  });

  assert.deepEqual(targets.map((target) => target.cdp_endpoint), [
    'http://127.0.0.1:9222',
    'http://127.0.0.1:9223'
  ]);
  assert.deepEqual(targets.map((target) => target.kind), ['instance', 'instance']);
});

test('buildBrowserStartupTargets treats debug_port 9222 as configured even if endpoint host differs', () => {
  const targets = buildBrowserStartupTargets({
    globalTarget: {
      cdpEndpoint: 'http://127.0.0.1:9222'
    },
    instances: [
      {
        id: 10,
        debug_port: 9222,
        cdp_endpoint: 'http://host.docker.internal:9222',
        instance_name: 'HR A'
      }
    ]
  });

  assert.deepEqual(targets.map((target) => target.kind), ['instance']);
  assert.deepEqual(targets.map((target) => target.cdp_endpoint), ['http://host.docker.internal:9222']);
});
