const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');

// boot helpers(含 checkBrowserInstancesHealth)P6 后从 server.js 迁入 bootstrap.js,
// 本文本指纹护栏随之指向 bootstrap.js。
const serverPath = path.resolve(__dirname, '..', 'src', 'bootstrap.js');

test('server health check does not relaunch external local-arm Chrome from inside the container', async () => {
  const source = await fs.readFile(serverPath, 'utf8');
  const healthStart = source.indexOf('async function checkBrowserInstancesHealth()');
  assert.notEqual(healthStart, -1, 'server should define browser health check');

  const offlineBranch = source.indexOf('if (!config.chromeAutoStart) {', healthStart);
  const offlineEnsure = source.indexOf('await launcher.ensureRunning();', healthStart);
  assert.ok(offlineBranch !== -1 && offlineBranch < offlineEnsure,
    'offline health branch must skip ensureRunning() when CHROME_AUTO_START=false');
  assert.match(source.slice(offlineBranch, offlineEnsure), /external browser mode, skip container restart/);

  const driftLog = source.indexOf('proxy drift detected', healthStart);
  const driftRestart = source.indexOf('await launcher.restart();', driftLog);
  const driftGuard = source.lastIndexOf('if (config.chromeAutoStart)', driftRestart);
  assert.ok(driftLog !== -1 && driftRestart !== -1 && driftGuard > healthStart && driftGuard < driftRestart,
    'proxy-drift restart must be guarded by CHROME_AUTO_START=true');
});
