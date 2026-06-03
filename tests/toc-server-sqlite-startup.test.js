const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');

async function waitForJson(url, { timeoutMs = 8000 } = {}) {
  const started = Date.now();
  let lastError = null;
  while (Date.now() - started < timeoutMs) {
    try {
      const response = await fetch(url);
      if (response.ok) return response.json();
      lastError = new Error(`HTTP ${response.status}: ${await response.text()}`);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw lastError || new Error(`timeout waiting for ${url}`);
}

test('src/server boots as a TOC SQLite backend and exposes local status', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-toc-server-'));
  const dbPath = path.join(dir, 'toc.sqlite');
  const port = 45991;
  const child = spawn(process.execPath, ['src/server.js'], {
    cwd: path.resolve(__dirname, '..'),
    env: {
      ...process.env,
      DATABASE_URL: `sqlite:${dbPath}`,
      AGENT_TOKEN: 'toc-server-smoke',
      PORT: String(port),
      BOSS_CLI_ENABLED: 'true',
      SOURCE_LOOP_ENABLED: 'false',
      CHROME_AUTO_START: 'false',
      ENABLE_TUNNEL_SUBSYSTEM: 'false',
      SELF_UPGRADE_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  const output = [];
  child.stdout.on('data', (chunk) => output.push(chunk.toString()));
  child.stderr.on('data', (chunk) => output.push(chunk.toString()));

  try {
    const health = await waitForJson(`http://127.0.0.1:${port}/health`);
    assert.equal(health.status, 'ok');
    const status = await waitForJson(`http://127.0.0.1:${port}/api/toc/status`);
    assert.equal(status.mode, 'toc-sqlite');
    assert.equal(status.bossAccount.id, 1);
    assert.equal(status.browserInstance.id, 1);
  } finally {
    child.kill('SIGTERM');
    await new Promise((resolve) => child.once('exit', resolve));
    await fs.rm(dir, { recursive: true, force: true });
  }

  assert.match(output.join(''), /search-boss listening/);
  assert.match(output.join(''), /TOC SQLite mode: legacy scheduler\/browser health ticker disabled/);
  assert.doesNotMatch(output.join(''), /no such table/i);
});
