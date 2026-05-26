const test = require('node:test');
const assert = require('node:assert/strict');

const {
  formatLifecycleStatus,
  formatResumeState,
  formatGuardStatus,
  buildCandidateTimeline,
  buildCandidateEvaluation,
  buildCandidateSourceProfileRows,
  buildResumeTextSections,
  buildResumePreviewUrl,
  isResumeDownloadable,
  buildCandidateDownloadQuery,
  describeCandidateExportButtonState,
  describeCandidatePageCheckboxState,
  describeExportSelectionBreakdown,
  shouldShowSelectAllFilteredChip,
  getCandidateNameColumnStickyClass,
  computeCandidateDateRange,
  buildCandidateSelectionOnChangeAttr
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

test('getCandidateNameColumnStickyClass shifts the name column right of the select cell when the select column is present', () => {
  // Without this, both the select <th> and the name <th> anchor at left:0 and overlap
  // when the table scrolls horizontally — the name column slides under the checkbox.
  assert.equal(
    getCandidateNameColumnStickyClass({ selectColumnVisible: true }),
    'sticky-col-left-2'
  );
});

test('getCandidateNameColumnStickyClass anchors the name column at the left edge when there is no select column', () => {
  assert.equal(
    getCandidateNameColumnStickyClass({ selectColumnVisible: false }),
    'sticky-col-left'
  );
});

test('computeCandidateDateRange returns Asia/Shanghai-local today regardless of UTC clock', () => {
  // 2026-05-19T20:30:00Z is 2026-05-20 04:30 in Asia/Shanghai. Previously, the picker used
  // new Date().toISOString().slice(0,10) which returned UTC date ('2026-05-19'), so clicking
  // "今日" in the early hours of Shanghai morning filtered yesterday's data.
  const range = computeCandidateDateRange({
    preset: 'today',
    now: new Date('2026-05-19T20:30:00Z'),
    timeZone: 'Asia/Shanghai'
  });
  assert.deepEqual(range, { dateFrom: '2026-05-20', dateTo: '2026-05-20' });
});

test('computeCandidateDateRange "3d" spans Shanghai-local today and the two preceding days', () => {
  const range = computeCandidateDateRange({
    preset: '3d',
    now: new Date('2026-05-19T20:30:00Z'),
    timeZone: 'Asia/Shanghai'
  });
  assert.deepEqual(range, { dateFrom: '2026-05-18', dateTo: '2026-05-20' });
});

test('computeCandidateDateRange "7d" spans Shanghai-local today and the six preceding days', () => {
  const range = computeCandidateDateRange({
    preset: '7d',
    now: new Date('2026-05-20T06:00:00Z'),  // = 2026-05-20 14:00 Shanghai
    timeZone: 'Asia/Shanghai'
  });
  assert.deepEqual(range, { dateFrom: '2026-05-14', dateTo: '2026-05-20' });
});

test('computeCandidateDateRange afternoon-Shanghai is unaffected (control)', () => {
  // Sanity check that the helper does not regress for times where the buggy
  // UTC-based code happened to produce the correct date string.
  const range = computeCandidateDateRange({
    preset: 'today',
    now: new Date('2026-05-20T06:00:00Z'),  // = 2026-05-20 14:00 Shanghai
    timeZone: 'Asia/Shanghai'
  });
  assert.deepEqual(range, { dateFrom: '2026-05-20', dateTo: '2026-05-20' });
});

test('buildCandidateSelectionOnChangeAttr wraps a string candidate id so JSON.stringify quotes do not terminate the HTML attribute', () => {
  // pg returns BIGSERIAL ids as strings. JSON.stringify("12345") yields `"12345"` (with
  // literal double quotes). If the rendered attribute uses double-quoted outer, the HTML
  // parser closes the attribute at the first inner ", and the onchange handler is
  // truncated — the per-row checkbox visually flips on click but state never updates,
  // so the bulk-action button stays disabled.
  const attr = buildCandidateSelectionOnChangeAttr('toggleCandidateExportSelection', '12345');
  assert.equal(attr, `onchange='toggleCandidateExportSelection("12345", this.checked)'`);
});

test('computeCandidateDateRange falls back to today for an unknown preset', () => {
  const range = computeCandidateDateRange({
    preset: '__unknown__',
    now: new Date('2026-05-20T06:00:00Z'),
    timeZone: 'Asia/Shanghai'
  });
  assert.deepEqual(range, { dateFrom: '2026-05-20', dateTo: '2026-05-20' });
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

test('candidate UI helpers expose list-card source profile rows for traceability', () => {
  const rows = buildCandidateSourceProfileRows({
    profile_metadata: {
      sourceProfile: {
        age: '24岁',
        city: '北京',
        expectedPosition: '服务（行业）',
        salary: '1-6K',
        tags: ['211院校'],
        eduHistory: [{ time: '2020 - 2025', content: '北京中医药大学 中医学 本科' }]
      }
    }
  });

  assert.deepEqual(
    rows.map((row) => [row.key, row.label, row.value, row.layout]),
    [
      ['age', '年龄', '24岁', 'compact'],
      ['city', '期望城市', '北京', 'compact'],
      ['expectedPosition', '期望职位', '服务（行业）', 'compact'],
      ['salary', '期望薪资', '1-6K', 'compact'],
      ['tags', '标签', '211院校', 'wide'],
      ['eduHistory', '教育经历', '2020 - 2025  北京中医药大学 中医学 本科', 'wide']
    ]
  );
});

test('candidate UI helpers structure resume text and keep empty resume noise separate', () => {
  const sections = buildResumeTextSections([
    '期望职位 北京 服务（行业） 1-6K',
    '教育经历',
    '北京中医药大学 中医学 本科',
    '其他名校毕业的牛人',
    '卢** 期望职位：医疗健康'
  ].join('\n'));

  assert.equal(sections[0].title, '期望职位');
  assert.match(sections[0].body, /北京/);
  assert.equal(sections.some((section) => /其他名校/.test(section.body)), false);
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
