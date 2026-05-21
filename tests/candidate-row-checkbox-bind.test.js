const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const appJs = fs.readFileSync(
  path.join(__dirname, '../public/app.js'),
  'utf8'
);

const BUG_PATTERN = /onchange="[^"]*JSON\.stringify\(candidate\.id\)[^"]*"/g;

test('per-row checkbox onchange does not embed JSON.stringify(candidate.id) inside a double-quoted HTML attribute', () => {
  // BIGSERIAL ids arrive from pg as strings, so JSON.stringify(candidate.id) produces a
  // literal-double-quoted string like `"12345"`. Embedding that into a double-quoted
  // outer attribute prematurely closes the attribute and silently breaks the handler
  // binding — the user sees the checkbox flip but state never updates, so the bulk
  // action button (导出数据 / 批量下载简历) stays disabled. Either use a single-quoted
  // outer attribute, or build the attribute via CandidateUiHelpers.buildCandidateSelectionOnChangeAttr.
  const matches = appJs.match(BUG_PATTERN) || [];
  assert.deepEqual(
    matches,
    [],
    `Found ${matches.length} onchange attribute(s) embedding JSON.stringify(candidate.id) inside double quotes:\n${matches.join('\n')}`
  );
});

test('BUG_PATTERN actually matches the historical bug shape (sanity check the lint is not a no-op)', () => {
  // The exact snippet that was present in public/app.js before the fix at lines 5590 and 5600.
  const historicalBugSnippet =
    'onchange="toggleCandidateExportSelection(${JSON.stringify(candidate.id)}, this.checked)"';
  assert.match(historicalBugSnippet, BUG_PATTERN);
});
