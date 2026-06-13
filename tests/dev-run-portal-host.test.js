const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

function readScript(name) {
  return fs.readFileSync(path.join(__dirname, '..', 'scripts', name), 'utf8');
}

test('manual source/followup scripts pass Portal ingest Host config', () => {
  for (const scriptName of ['dev-run-source-loop.js', 'dev-run-inbox-drain.js']) {
    const script = readScript(scriptName);
    assert.match(script, /new PortalIngestPushService\(\{[\s\S]*host:\s*config\.portalIngestPushHost[\s\S]*\}\)/, scriptName);
  }
});

test('env examples document Portal ingest Host for IP HTTPS routing', () => {
  for (const fileName of ['.env.example', '.env.template', 'deploy.env.example']) {
    const content = fs.readFileSync(path.join(__dirname, '..', fileName), 'utf8');
    assert.match(content, /PORTAL_INGEST_PUSH_HOST/, fileName);
  }
});
