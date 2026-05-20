const test = require('node:test');
const assert = require('node:assert/strict');

const {
  formatLifecycleStatus,
  formatResumeState,
  formatGuardStatus,
  buildCandidateTimeline,
  buildCandidateEvaluation,
  buildResumePreviewUrl,
  isResumeDownloadable,
  buildCandidateDownloadQuery,
  describeCandidateExportButtonState,
  describeCandidatePageCheckboxState,
  describeExportSelectionBreakdown,
  shouldShowSelectAllFilteredChip
} = require('../public/candidate-ui-helpers');

test('shouldShowSelectAllFilteredChip: hides when current page is not fully selected', () => {
  assert.equal(shouldShowSelectAllFilteredChip({
    visiblePageIds: [1, 2, 3],
    selectedIds: [1],
    filteredTotal: 1000
  }), false);
});

test('shouldShowSelectAllFilteredChip: shows when current page is fully selected AND selection < filteredTotal', () => {
  assert.equal(shouldShowSelectAllFilteredChip({
    visiblePageIds: [1, 2, 3],
    selectedIds: [1, 2, 3],
    filteredTotal: 1000
  }), true);
});

test('shouldShowSelectAllFilteredChip: hides when user already has selected the full filter set', () => {
  assert.equal(shouldShowSelectAllFilteredChip({
    visiblePageIds: [1, 2, 3],
    selectedIds: [1, 2, 3],
    filteredTotal: 3
  }), false);
});

test('shouldShowSelectAllFilteredChip: hides when no visible rows or unknown filteredTotal', () => {
  assert.equal(shouldShowSelectAllFilteredChip({ visiblePageIds: [], selectedIds: [], filteredTotal: 100 }), false);
  assert.equal(shouldShowSelectAllFilteredChip({ visiblePageIds: [1], selectedIds: [1], filteredTotal: 0 }), false);
});

test('describeExportSelectionBreakdown counts inside / outside current filter set', () => {
  const b = describeExportSelectionBreakdown({
    selectedIds: [1, 2, 3, 99],
    filterIds: [1, 2, 5, 6]
  });
  assert.equal(b.total, 4);
  assert.equal(b.insideFilter, 2);   // 1, 2
  assert.equal(b.outsideFilter, 2);  // 3, 99
});

test('describeExportSelectionBreakdown treats unknown filterIds (not loaded yet) as: outside=0', () => {
  const b = describeExportSelectionBreakdown({
    selectedIds: [1, 2, 3],
    filterIds: null
  });
  assert.equal(b.total, 3);
  assert.equal(b.insideFilter, 0);
  assert.equal(b.outsideFilter, 0);
  assert.equal(b.filterKnown, false);
});

test('describeExportSelectionBreakdown reports filterKnown=true when filterIds is an empty array', () => {
  const b = describeExportSelectionBreakdown({
    selectedIds: [1, 2],
    filterIds: []
  });
  assert.equal(b.filterKnown, true);
  assert.equal(b.outsideFilter, 2);
});

test('describeCandidatePageCheckboxState reports unchecked when nothing on page is selected', () => {
  const s = describeCandidatePageCheckboxState({
    visibleIds: [1, 2, 3],
    selectedIds: [99]
  });
  assert.deepEqual(s, { checked: false, indeterminate: false, disabled: false });
});

test('describeCandidatePageCheckboxState reports indeterminate when some visible rows are selected', () => {
  const s = describeCandidatePageCheckboxState({
    visibleIds: [1, 2, 3],
    selectedIds: [2, 99]
  });
  assert.deepEqual(s, { checked: false, indeterminate: true, disabled: false });
});

test('describeCandidatePageCheckboxState reports checked when every visible row is selected', () => {
  const s = describeCandidatePageCheckboxState({
    visibleIds: [1, 2, 3],
    selectedIds: [1, 2, 3, 99]
  });
  assert.deepEqual(s, { checked: true, indeterminate: false, disabled: false });
});

test('describeCandidatePageCheckboxState disables when the page is empty', () => {
  const s = describeCandidatePageCheckboxState({
    visibleIds: [],
    selectedIds: [1, 2, 3]
  });
  assert.equal(s.disabled, true);
  assert.equal(s.checked, false);
  assert.equal(s.indeterminate, false);
});

test('describeCandidateExportButtonState disables when 0 selected', () => {
  const s = describeCandidateExportButtonState({ selectedCount: 0, limit: 5000 });
  assert.equal(s.disabled, true);
  assert.equal(s.reason, 'empty');
});

test('describeCandidateExportButtonState disables and reports the limit when over cap', () => {
  const s = describeCandidateExportButtonState({ selectedCount: 5001, limit: 5000 });
  assert.equal(s.disabled, true);
  assert.equal(s.reason, 'over_limit');
});

test('describeCandidateExportButtonState enables when 1<=N<=limit', () => {
  assert.deepEqual(
    describeCandidateExportButtonState({ selectedCount: 1, limit: 5000 }),
    { disabled: false, reason: null }
  );
  assert.deepEqual(
    describeCandidateExportButtonState({ selectedCount: 5000, limit: 5000 }),
    { disabled: false, reason: null }
  );
});

test('candidate UI helpers format lifecycle and resume labels', () => {
  assert.equal(formatLifecycleStatus('responded'), '已回复');
  assert.equal(formatLifecycleStatus('resume_downloaded'), '简历已下载');
  assert.equal(formatResumeState('not_requested'), '未索取');
  assert.equal(formatResumeState('downloaded'), '已下载');
  assert.equal(formatGuardStatus('active'), '正常跟进');
  assert.equal(formatGuardStatus('manual_hold'), '人工接管');
});

test('candidate UI helpers build a reverse chronological timeline', () => {
  const timeline = buildCandidateTimeline({
    actions: [
      {
        action_type: 'resume_request_sent',
        created_at: '2026-03-25T10:00:00.000Z'
      }
    ],
    messages: [
      {
        direction: 'inbound',
        content_text: '我发你简历了',
        sent_at: '2026-03-25T11:00:00.000Z'
      }
    ],
    attachments: [
      {
        file_name: 'resume.pdf',
        status: 'downloaded',
        downloaded_at: '2026-03-25T12:00:00.000Z',
        created_at: '2026-03-25T11:30:00.000Z'
      }
    ],
    last_resume_requested_at: '2026-03-25T10:00:00.000Z',
    resume_downloaded_at: '2026-03-25T12:00:00.000Z'
  });

  assert.equal(timeline[0].type, 'attachment');
  assert.equal(timeline[0].title, '简历已下载');
  assert.equal(timeline[1].type, 'message');
  assert.equal(timeline[2].type, 'action');
});

test('candidate UI helpers normalize followup model evaluation from workflow metadata', () => {
  const evaluation = buildCandidateEvaluation({
    profile_metadata: {
      decision: 'greet',
      priority: 'A',
      reasoning: 'source match',
      facts: { city: '重庆' }
    },
    workflow_metadata: {
      followupDecision: {
        action: 'request_resume',
        reason: '候选人与岗位画像匹配',
        requirementEvidence: [
          '3-5年经验符合岗位要求',
          '今日活跃且明确表达兴趣'
        ],
        source: 'llm'
      },
      filterGate: {
        unsupportedFilters: ['jobIntent']
      }
    }
  });

  assert.equal(evaluation.kind, 'followup');
  assert.equal(evaluation.action, 'request_resume');
  assert.equal(evaluation.label, '索要简历');
  assert.equal(evaluation.reason, '候选人与岗位画像匹配');
  assert.deepEqual(evaluation.requirementEvidence, [
    '3-5年经验符合岗位要求',
    '今日活跃且明确表达兴趣'
  ]);
  assert.deepEqual(evaluation.unsupportedFilters, ['jobIntent']);
});

test('candidate UI helpers build preview urls only for stored resumes paths', () => {
  assert.equal(
    buildResumePreviewUrl('resumes/java_backend/张三.pdf'),
    '/api/resume-preview?path=resumes%2Fjava_backend%2F%E5%BC%A0%E4%B8%89.pdf'
  );
  assert.equal(buildResumePreviewUrl('tmp/outside.pdf'), '');
  assert.equal(buildResumePreviewUrl('../resumes/escape.pdf'), '');
});


test('candidate UI helpers detect downloadable resumes', () => {
  assert.equal(isResumeDownloadable({ resume_path: 'resumes/java_backend/张三.pdf' }), true);
  assert.equal(isResumeDownloadable({ resume_path: 'tmp/outside.pdf' }), false);
  assert.equal(isResumeDownloadable({ attachments: [{ stored_path: 'resumes/java_backend/李四.pdf' }] }), true);
  assert.equal(isResumeDownloadable({ attachments: [{ stored_path: '../escape.pdf' }] }), false);
});

test('candidate UI helpers build download mode query from current filters', () => {
  assert.deepEqual(
    buildCandidateDownloadQuery({
      jobKey: 'java_backend',
      status: 'responded',
      resumeState: '',
      keyword: '张三',
      page: 3,
      pageSize: 50
    }),
    {
      jobKey: 'java_backend',
      status: 'responded',
      resumeState: 'downloaded',
      keyword: '张三',
      page: 1,
      pageSize: 50
    }
  );
});
