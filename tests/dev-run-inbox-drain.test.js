const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');

const script = fs.readFileSync(path.join(__dirname, '..', 'scripts', 'dev-run-inbox-drain.js'), 'utf8');

test('dev-run-inbox-drain wires Portal ingest into FollowupLoopService', () => {
  assert.match(script, /PortalIngestPushService/);
  assert.match(script, /new PortalIngestPushService/);
  assert.match(script, /portalIngestPushService,\s*\n\s*maxThreads/);
  assert.match(script, /portal_ingest_push_succeeded/);
});
