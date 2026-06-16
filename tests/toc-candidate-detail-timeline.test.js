const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

function loadCandidateDetailTimelineRenderer() {
  const src = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const start = src.indexOf('  function html');
  const end = src.indexOf('  function renderCandidateDetailSummary');
  assert.ok(start >= 0 && end > start, 'candidate detail timeline renderer block not found in toc-api.js');
  const code = src.slice(start, end);
  return new Function(`${code}; return { renderCandidateDetailTimeline };`)();
}

test('candidate detail timeline renders followup image unknown action as readable text', () => {
  const { renderCandidateDetailTimeline } = loadCandidateDetailTimelineRenderer();

  const output = renderCandidateDetailTimeline({
    item: { name: '陈志国' },
    messages: [],
    actions: [{
      action_type: 'followup_image_unknown_after_click',
      payload: {
        candidateName: '陈志国',
        result: { clickedSend: true, sent: false, verified: false, reason: 'clicked_but_unverified' }
      },
      created_at: '2026-06-16T03:22:00.000Z'
    }]
  });

  assert.match(output, /跟进图片已点发送，结果待确认/);
  assert.doesNotMatch(output, /followup_image_unknown_after_click/);
  assert.doesNotMatch(output, /\[object Object\]/);
});
