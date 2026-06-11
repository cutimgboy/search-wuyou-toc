const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const {
  detectPackagedLayout,
  parseCliArgs
} = require('../scripts/toc-packaged-smoke');

test('packaged smoke resolves macOS app.asar layout', () => {
  const appPath = '/tmp/release/toc/mac-arm64/寻源助手.app';
  const layout = detectPackagedLayout(appPath);

  assert.equal(layout.platform, 'darwin');
  assert.equal(layout.appPath, appPath);
  assert.equal(layout.archive, path.join(appPath, 'Contents', 'Resources', 'app.asar'));
  assert.equal(layout.executable, path.join(appPath, 'Contents', 'MacOS', '寻源助手'));
});

test('packaged smoke resolves Windows unpacked app.asar layout', () => {
  const appPath = path.join('/tmp/release/toc/win-unpacked', '寻源助手.exe');
  const layout = detectPackagedLayout(appPath);

  assert.equal(layout.platform, 'win32');
  assert.equal(layout.appPath, appPath);
  assert.equal(layout.archive, path.join('/tmp/release/toc/win-unpacked', 'resources', 'app.asar'));
  assert.equal(layout.executable, appPath);
});

test('packaged smoke CLI supports marker-only cross-platform checks', () => {
  assert.deepEqual(
    parseCliArgs(['--app', 'release/toc/win-unpacked/寻源助手.exe', '--markers-only']),
    { appPath: 'release/toc/win-unpacked/寻源助手.exe', markersOnly: true }
  );
});
