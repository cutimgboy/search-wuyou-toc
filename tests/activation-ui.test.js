const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const repoRoot = path.resolve(__dirname, '..');

function readPublic(file) {
  return fs.readFileSync(path.join(repoRoot, 'public', file), 'utf8');
}

test('setup page exposes hybrid online activation before first-run setup can continue', () => {
  const html = readPublic('setup.html');

  assert.match(html, /id="license-activation-panel"/);
  assert.match(html, /id="license-fingerprint"/);
  assert.match(html, /id="activation-server-url"/);
  assert.match(html, /id="activation-code"/);
  assert.match(html, /SB-ACT-/);
  assert.match(html, /activationServerUrl/);
  assert.match(html, /fetch\(apiUrl\('\/api\/license\/fingerprint'\)/);
  assert.match(html, /fetch\(apiUrl\('\/api\/license\/activate'\)/);
  assert.match(html, /setActivationPanel\(true\)/);
  assert.match(html, /document\.getElementById\('btn-step1-next'\)\.disabled = !allOk/);
});

test('authenticated app exposes activation and renewal controls only for system_admin', () => {
  const app = readPublic('app.js');
  const zhLocale = readPublic('locales/zh.js');

  assert.match(app, /licenseStatus: null/);
  assert.match(app, /activationServerUrl: ''/);
  assert.match(app, /function renderLicenseManagementCard\(\)/);
  assert.ok(app.includes("if (!isSysAdmin()) {\n    return '';\n  }"));
  assert.match(app, /id="license-management-card"/);
  assert.match(app, /id="app-activation-server-url"/);
  // Activation-code placeholder lives in the locale dictionary now; check the zh value still references SB-ACT-.
  assert.match(zhLocale, /SB-ACT-/);
  assert.match(app, /activationServerUrl/);
  assert.ok(app.includes("const fingerprint = isSysAdmin()\n      ? await fetchJson('/api/license/fingerprint')"));
  assert.match(app, /if \(!isSysAdmin\(\)\) return;/);
  assert.match(app, /fetchJson\('\/api\/license\/activate'/);
  assert.match(app, /function activateLicenseFromApp\(\)/);
  assert.match(app, /function reloadLicenseFromApp\(\)/);
});

test('authenticated app exposes page based version update controls on system health page', () => {
  const app = readPublic('app.js');
  const zhLocale = readPublic('locales/zh.js');

  assert.match(app, /updateCenter:/);
  assert.match(app, /function renderUpdateCenterCard\(\)/);
  assert.match(app, /id="version-update-card"/);
  assert.match(app, /\/api\/admin\/system\/upgrade\/status/);
  assert.match(app, /\/api\/admin\/system\/upgrade\/check/);
  assert.match(app, /\/api\/admin\/system\/upgrade\/start/);
  assert.match(app, /X-Search-Boss-Upgrade-Intent/);
  // Card title now lives in the locale dictionary.
  assert.match(zhLocale, /页面在线升级/);
});

test('candidate list exposes phone and wechat acquisition filters', () => {
  const app = readPublic('app.js');
  const zhLocale = readPublic('locales/zh.js');
  const enLocale = readPublic('locales/en.js');

  assert.match(app, /phoneState: ''/);
  assert.match(app, /wechatState: ''/);
  assert.ok(app.includes("updateCandidateFilter('phoneState', this.value)"));
  assert.ok(app.includes("updateCandidateFilter('wechatState', this.value)"));
  assert.ok(app.includes("getContactStateOptions('phone')"));
  assert.ok(app.includes("getContactStateOptions('wechat')"));
  assert.ok(zhLocale.includes("'candidates.filter.phoneLabel': '手机号'"));
  assert.ok(zhLocale.includes("'candidates.filter.wechatLabel': '微信号'"));
  assert.ok(enLocale.includes("'candidates.filter.phoneLabel': 'Phone'"));
  assert.ok(enLocale.includes("'candidates.filter.wechatLabel': 'WeChat'"));
});
