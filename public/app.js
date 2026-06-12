function createDeptAdminModalForm() {
  return {
    editId: '',
    title: tt('adminModal.dept.titleNew'),
    name: '',
    status: 'active',
    showStatus: false
  };
}

function createUserAdminModalForm() {
  return {
    editId: '',
    title: tt('adminModal.user.titleNew'),
    name: '',
    email: '',
    phone: '',
    role: 'hr',
    departmentId: '',
    password: '',
    status: 'active',
    showPassword: true,
    showStatus: false
  };
}

function createHrAdminModalForm() {
  return {
    editId: '',
    title: tt('adminModal.hr.titleNew'),
    name: '',
    userId: '',
    departmentId: '',
    notes: '',
    status: 'active',
    showStatus: false
  };
}

function createLimitsAdminModalForm() {
  return {
    userId: '',
    title: tt('adminModal.limits.title'),
    expiresAt: '',
    maxHrAccounts: 0
  };
}

function createBossAccountAdminModalForm() {
  return {
    editId: '',
    title: tt('adminModal.boss.titleNew'),
    hrAccountId: '',
    bossLoginName: '',
    displayName: '',
    status: 'active',
    hrDisabled: false,
    showStatus: false
  };
}

function createBrowserInstanceAdminModalForm(nextPort = 9223, host = '127.0.0.1') {
  return {
    editId: '',
    title: tt('adminModal.bi.titleNew'),
    bossAccountId: '',
    instanceName: '',
    cdpEndpoint: 'http://' + host + ':' + nextPort,
    userDataDir: tt('adminModal.bi.userdataPath'),
    downloadDir: tt('adminModal.bi.downloadPath'),
    debugPort: String(nextPort),
    host,
    status: 'idle',
    tunnelId: '',
    bossDisabled: false,
    showStatus: false
  };
}

const state = {
  currentUser: null,
  view: 'command',
  summary: null,
  jobs: [],
  candidates: [],
  candidateQuery: {
    jobKey: '',
    status: '',
    resumeState: '',
    phoneState: '',
    wechatState: '',
    keyword: '',
    dateField: 'last_activity',
    dateQuick: '',
    dateFrom: '',
    dateTo: '',
    page: 1,
    pageSize: 20
  },
  candidatePagination: {
    page: 1,
    pageSize: 20,
    total: 0,
    totalPages: 0
  },
  candidateSelectionMode: 'none',
  candidateSelectionSnapshot: null,
  selectedCandidateIds: [],
  candidateBulkDownload: {
    loading: false,
    error: '',
    success: ''
  },
  candidateExport: {
    loading: false,
    error: '',
    success: ''
  },
  candidateFilterIds: null,        // null = not loaded yet; array = list of ids matching current filter
  candidateFilterIdsLoading: false,
  candidateListLoading: false,
  candidateListError: '',
  schedules: [],
  workConfig: null,
  workConfigSaving: false,
  workConfigError: '',
  workConfigSaved: false,
  licenseStatus: null,
  licenseFingerprint: '',
  licenseActivation: {
    code: '',
    activationServerUrl: '',
    saving: false,
    error: '',
    success: ''
  },
  updateCenter: {
    status: null,
    latest: null,
    logs: '',
    loading: false,
    checking: false,
    starting: false,
    error: '',
    success: ''
  },
  syncStatus: '',
  triggeringTaskKey: '',
  scheduleModal: {
    open: false,
    mode: 'create',
    scheduleId: null,
    saving: false,
    error: '',
    form: {
      jobKey: '',
      taskType: 'source',
      pace: 'standard',
      targetCount: 5,
      maxThreads: 20,
      recommendTab: 'default',
      interactionTypes: ['request_resume'],
      rechatMaxScanDays: 7,
      rechatConsecutiveOutboundLimit: 3,
      priority: 5,
      cooldownMinutes: 60,
      dailyMaxRuns: 0,
      enabled: true,
      showAdvanced: false,
      advancedTouched: false,
      originalRaw: null,
      originalSimpleSnapshot: ''
    }
  },
  syncModal: {
    open: false,
    runId: null,
    status: 'idle',
    startedAt: null,
    error: '',
    events: [],
    progress: {
      hasRequested: false,
      hasNanobotOutput: false
    },
    isExpanded: true,
    pollTimer: null,
    lastEventId: 0,
    taskType: 'sync_jobs',
    showLiveView: false,
    browserFocus: false,
    consoleTitle: '',
    standbyMessage: '',
    readOnly: false
  },
  adminModalOpenId: '',
  adminModalForms: {
    dept: createDeptAdminModalForm(),
    user: createUserAdminModalForm(),
    hr: createHrAdminModalForm(),
    limits: createLimitsAdminModalForm(),
    ba: createBossAccountAdminModalForm(),
    bi: createBrowserInstanceAdminModalForm()
  },
  diagnostics: {
    loaded: false,
    loading: false,
    error: '',
    items: [],
    aggregate: { total: 0, byErrorType: [], byHr: [] },
    filters: {
      sinceHours: 24,
      hrAccountId: '',
      errorType: ''
    },
    page: 1,
    pageSize: 20,
    filteredTotal: 0,
    expandedEventId: null,
    screenshotViewer: { open: false, path: '', title: '' }
  },
  jobDetailModal: {
    open: false,
    bossEncryptJobId: '',
    loading: false,
    error: '',
    item: null,
    saving: false,
    savingError: '',
    savingSuccess: '',
    savingKnowledge: false,
    savingKnowledgeError: '',
    savingKnowledgeSuccess: '',
    savingFilters: false,
    savingFiltersError: '',
    savingFiltersSuccess: '',
    filtersExpanded: false,
    pendingFilters: null,
    savingSourcing: false,
    savingSourcingError: '',
    savingSourcingSuccess: '',
    pendingSourcing: null,
    cityPickerOpen: false,
    cityPickerQuery: '',
    cityPickerActiveProvince: '',
    followupImageUploading: false,
    followupImageDeleting: false,
    followupImageError: '',
    followupImageSuccess: ''
  },
  candidateDetailDrawer: {
    open: false,
    candidateId: null,
    loading: false,
    error: '',
    item: null
  },
  hrOverview: [],
  adminDepartments: [],
  adminUsers: [],
  adminHrAccounts: [],
  adminBossAccounts: [],
  adminBrowserInstances: [],
  adminBrowserBindingHost: '127.0.0.1',
  adminTunnels: [],
  taskRuns: [],
  taskRunsPagination: { page: 1, pageSize: 20, total: 0, totalPages: 0 },
  taskRunsFilter: { status: '', mode: '' },
  taskRunsLoading: false,
  taskRunsLoaded: false,
  taskRunDetail: { open: false, runId: null, loading: false, error: '', events: [], run: null },
  // ── Agent 排班（灵活化编排寻源 V3，骨架阶段）──────────────────────────
  // 后端 PlanService + work-config-by-dow API 已就绪；UI 仅做最小骨架。
  // dow 索引与 JS Date.getDay() 对齐：0=周日 .. 6=周六，本周展示按周一→周日。
  plan: {
    item: null,           // GET /api/plans/me 的 .item（含 slots）
    bossAccountId: null,  // GET /api/plans/me 的 .bossAccountId
    loading: false,
    error: ''
  },
  // PIP 三态（PRD §6.6.3）：HR 主动控制的运行态。
  // pause_state: 'running' | 'paused' | 'pip_upserting'
  // view_mode:   'normal'  | 'read_only'
  runtimeState: {
    item: null,
    busy: false,
    error: ''
  },
  workConfigByDow: {
    item: null,           // GET /api/work-config/by-dow 的 .item
    saving: false,
    error: ''
  },
  // PRD §6.5：BOSS 配额快照（含手动兜底字段）。chat 是打招呼配额，view 是看简历额度。
  quotaState: { item: null, error: '' },
  // PRD §6.4：当前正在执行的 Slot + Job（plan_slot_runs running 行 + snapshot.jobs[status=running]）
  planCurrentRun: { item: null, error: '' },
  // plan_slot_runs（最近 50 条）：用于推导每个 slot 今日运行态（pending/running/completed/skipped）
  planExecutions: { items: [] },
  planSlotDrawer: createEmptyPlanSlotDrawerState(),
  overviewPollTimer: null
};

// 周显示顺序：周一..周日 对应 dow 索引序列（与 JS Date.getDay() 一致）
const PLAN_DOW_DISPLAY_ORDER = [1, 2, 3, 4, 5, 6, 0];

const PLAN_SLOT_INTERACTION_TYPES_ALLOWED = ['request_resume', 'exchange_phone', 'exchange_wechat'];

function sanitizePlanSlotInteractionTypes(value) {
  const seen = new Set();
  const out = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (PLAN_SLOT_INTERACTION_TYPES_ALLOWED.includes(item) && !seen.has(item)) {
        seen.add(item);
        out.push(item);
      }
    }
  }
  return out.length ? out : ['request_resume'];
}

function createEmptyPlanSlotDrawerForm() {
  return {
    slotType: 'greeting',
    applicableDays: [false, false, false, false, false, false, false],
    startTime: '',  // "HH:MM"
    endTime: '',    // "HH:MM"
    // followup 时每行 job 携带 interactionTypes(['request_resume'|'exchange_phone'|'exchange_wechat']),
    // greeting 时忽略 interactionTypes
    jobs: []        // [{ jobId, allocation, position, interactionTypes? }]
  };
}

function createEmptyPlanSlotDrawerState() {
  return {
    open: false,
    mode: 'create',     // 'create' | 'edit'
    slotId: null,
    saving: false,
    error: '',
    form: createEmptyPlanSlotDrawerForm()
  };
}

const OVERVIEW_POLL_INTERVAL_MS = 5000;

function apiUrl(path) {
  return String(path || '').replace(/^\/+/, '');
}

const {
  formatJobStatus,
  getJobStatusBadgeClass,
  isJobActionEnabled
} = window.JobUiHelpers;

const {
  formatLifecycleStatus,
  formatResumeState,
  formatGuardStatus,
  formatAttachmentStatus,
  formatFollowupActionLabel,
  formatFollowupReason,
  formatStageLabel,
  formatEventType,
  getLifecycleBadgeClass,
  getResumeBadgeClass,
  getGuardBadgeClass,
  buildCandidateTimeline,
  buildCandidateEvaluation,
  buildCandidateSourceProfileRows,
  buildResumeTextSections,
  buildResumePreviewUrl,
  isResumeDownloadable,
  buildCandidateDownloadQuery
} = window.CandidateUiHelpers;

const {
  captureSyncLogScrollSnapshot,
  resolveSyncLogScrollTop
} = window.SyncLogScroll;

const {
  createSyncModalProgress: createSyncModalProgressState,
  updateSyncModalProgress: updateSyncModalProgressState,
  resolveSyncTerminalStatus: resolveSyncTerminalStatusForEvent,
  resolveSyncTerminalStatusFromRun: resolveSyncTerminalStatusFromRunSnapshot,
  buildSyncStages: buildSyncTimelineStages
} = window.SyncModalProgress;

const automationScheduleUx = window.AutomationScheduleUx || {
  PACE_OPTIONS: [
    { value: 'conservative', labelKey: 'pace.conservative', get label() { return tt('pace.conservative'); } },
    { value: 'standard', labelKey: 'pace.standard', get label() { return tt('pace.standard'); } },
    { value: 'aggressive', labelKey: 'pace.aggressive', get label() { return tt('pace.aggressive'); } },
    { value: 'custom', labelKey: 'pace.custom', get label() { return tt('pace.custom'); } }
  ],
  presetToRaw({ taskType }) {
    if (taskType === 'followup') {
      return {
        priority: 5,
        cooldownMinutes: 60,
        dailyMaxRuns: 0,
        payload: {
          maxThreads: 20,
          interactionTypes: ['request_resume'],
          rechatMaxScanDays: 7,
          rechatConsecutiveOutboundLimit: 3
        }
      };
    }

    return {
      priority: 5,
      cooldownMinutes: 60,
      dailyMaxRuns: 0,
      payload: {
        targetCount: 5,
        recommendTab: 'default'
      }
    };
  },
  rawToPace() {
    return 'standard';
  },
  formatPaceLabel(value) {
    const map = { conservative: 'pace.conservative', standard: 'pace.standard', aggressive: 'pace.aggressive', custom: 'pace.custom' };
    return tt(map[value] || 'pace.standard');
  },
  sanitizePayloadByTaskType(taskType, payload = {}) {
    if (taskType === 'followup') {
      return {
        ...payload,
        maxThreads: payload.maxThreads ?? 20,
        interactionTypes: Array.isArray(payload.interactionTypes) && payload.interactionTypes.length ? payload.interactionTypes : ['request_resume'],
        rechatMaxScanDays: payload.rechatMaxScanDays ?? 7,
        rechatConsecutiveOutboundLimit: payload.rechatConsecutiveOutboundLimit ?? 3
      };
    }

    return {
      ...payload,
      targetCount: payload.targetCount ?? 5,
      recommendTab: payload.recommendTab || 'default'
    };
  },
  buildSummaryLabel({ taskType, pace, payload = {} }) {
    const paceMap = { conservative: 'pace.conservative', standard: 'pace.standard', aggressive: 'pace.aggressive', custom: 'pace.custom' };
    const paceLabel = tt(paceMap[pace] || 'pace.standard');
    if (taskType === 'followup') {
      return tt('pace.summary.processing', { pace: paceLabel, count: payload.maxThreads || 20 });
    }
    return tt('pace.summary.greeting', { pace: paceLabel, count: payload.targetCount || 5 });
  },
  formatInteractionTypes(types) {
    const keyMap = { request_resume: 'action.requestResume', exchange_phone: 'action.exchangePhone', exchange_wechat: 'action.exchangeWechat' };
    const list = Array.isArray(types) && types.length ? types : ['request_resume'];
    return list.map((item) => (keyMap[item] ? tt(keyMap[item]) : item)).join(tt('automation.summary.separator'));
  },
  pickNonTaskPayload(payload = {}) {
    const nextPayload = { ...payload };
    delete nextPayload.targetCount;
    delete nextPayload.recommendTab;
    delete nextPayload.maxThreads;
    delete nextPayload.interactionTypes;
    delete nextPayload.rechatMaxScanDays;
    delete nextPayload.rechatConsecutiveOutboundLimit;
    return nextPayload;
  }
};

const {
  PACE_OPTIONS,
  presetToRaw,
  rawToPace,
  formatPaceLabel,
  sanitizePayloadByTaskType,
  buildSummaryLabel,
  formatInteractionTypes: formatAutomationInteractionTypes,
  pickNonTaskPayload
} = automationScheduleUx;

const liveViewCoordinatesApi = window.LiveViewCoordinates || {
  resolveContainedImageClick({
    clientX,
    clientY,
    rectLeft,
    rectTop,
    rectWidth,
    rectHeight,
    sourceWidth,
    sourceHeight
  }) {
    const safeRectWidth = Math.max(1, Number(rectWidth) || 0);
    const safeRectHeight = Math.max(1, Number(rectHeight) || 0);
    const safeSourceWidth = Math.max(1, Number(sourceWidth) || safeRectWidth);
    const safeSourceHeight = Math.max(1, Number(sourceHeight) || safeRectHeight);

    return {
      offsetX: 0,
      offsetY: 0,
      renderedWidth: safeRectWidth,
      renderedHeight: safeRectHeight,
      pageX: ((Number(clientX) || 0) - (Number(rectLeft) || 0)) / safeRectWidth * safeSourceWidth,
      pageY: ((Number(clientY) || 0) - (Number(rectTop) || 0)) / safeRectHeight * safeSourceHeight
    };
  },
  normalizeWheelDelta({ deltaX, deltaY }) {
    return {
      deltaX: Math.round(Number(deltaX) || 0),
      deltaY: Math.round(Number(deltaY) || 0)
    };
  }
};

const {
  resolveContainedImageClick,
  normalizeWheelDelta
} = liveViewCoordinatesApi;

const runtimeLogFeedApi = window.RuntimeLogFeed || {
  classifyRuntimeLogEvent(event = {}) {
    return {
      ...event,
      severity: 'info',
      label: event.eventType || tt('sync.event.fallback'),
      stageLabel: event.stage || tt('sync.stage.fallback'),
      isHighlight: true
    };
  },
  summarizeRuntimeLogs(events = []) {
    return {
      totalCount: events.length,
      warningCount: 0,
      errorCount: 0,
      highlightCount: events.length,
      lastSignal: events[events.length - 1] || null
    };
  },
  splitRuntimeLogFeed(events = []) {
    return {
      highlights: events,
      stream: [...events].reverse()
    };
  }
};

const {
  classifyRuntimeLogEvent,
  summarizeRuntimeLogs,
  splitRuntimeLogFeed
} = runtimeLogFeedApi;

// View → triplet of i18n keys [eyebrow, title, description]. Resolved through t() at render time.
const titleKeys = {
  command: ['page.command.eyebrow', 'page.command.title', 'page.command.desc'],
  'admin-overview': ['page.adminOverview.eyebrow', 'page.adminOverview.titleAll', 'page.adminOverview.descAll'],
  'admin-org': ['page.adminOrg.eyebrow', 'page.adminOrg.title', 'page.adminOrg.desc'],
  'admin-resources': ['page.adminResources.eyebrow', 'page.adminResources.title', 'page.adminResources.desc'],
  'admin-diagnostics': ['page.adminDiagnostics.eyebrow', 'page.adminDiagnostics.title', 'page.adminDiagnostics.desc'],
  jobs: ['page.jobs.eyebrow', 'page.jobs.title', 'page.jobs.desc'],
  candidates: ['page.candidates.eyebrow', 'page.candidates.title', 'page.candidates.desc'],
  'agent-schedule': ['page.agentSchedule.eyebrow', 'page.agentSchedule.title', 'page.agentSchedule.desc'],
  automation: ['page.automation.eyebrow', 'page.automation.title', 'page.automation.desc'],
  'task-runs': ['page.taskRuns.eyebrow', 'page.taskRuns.title', 'page.taskRuns.desc'],
  health: ['page.health.eyebrow', 'page.health.title', 'page.health.desc']
};

const deptTitleKeys = {
  'admin-overview': ['page.adminOverview.eyebrow', 'page.adminOverview.titleDept', 'page.adminOverview.descDept'],
  jobs: ['page.jobs.eyebrow', 'page.jobs.titleDept', 'page.jobs.descDept'],
  candidates: ['page.candidates.eyebrow', 'page.candidates.titleDept', 'page.candidates.descDept'],
  'task-runs': ['page.taskRuns.eyebrow', 'page.taskRuns.titleDept', 'page.taskRuns.descDept']
};

function tt(key, vars) {
  return window.i18n ? window.i18n.t(key, vars) : key;
}

function isAdmin() {
  return state.currentUser && ['system_admin', 'dept_admin'].includes(state.currentUser.role);
}

function isDeptAdmin() {
  return state.currentUser && state.currentUser.role === 'dept_admin';
}

function isSysAdmin() {
  return state.currentUser && state.currentUser.role === 'system_admin';
}

function getViewTitleEntry(view) {
  const keys = (isDeptAdmin() && deptTitleKeys[view]) || titleKeys[view] || titleKeys.command;
  return keys.map((k) => tt(k));
}

function getNavItems() {
  const item = (view, titleKey, descKey) => ({
    view,
    title: tt(titleKey),
    desc: tt(descKey)
  });
  if (isSysAdmin()) {
    return [
      item('admin-org', 'nav.adminOrg.title', 'nav.adminOrg.desc'),
      item('admin-resources', 'nav.adminResources.title', 'nav.adminResources.desc'),
      item('admin-diagnostics', 'nav.adminDiagnostics.title', 'nav.adminDiagnostics.desc'),
      item('health', 'nav.health.title', 'nav.health.desc')
    ];
  }
  if (isAdmin()) {
    return [
      item('admin-overview', 'nav.adminOverview.title', 'nav.adminOverview.desc'),
      item('jobs', 'nav.jobs.title', 'nav.jobs.descDept'),
      item('candidates', 'nav.candidates.title', 'nav.candidates.descDept'),
      item('task-runs', 'nav.taskRuns.title', 'nav.taskRuns.desc'),
      item('admin-org', 'nav.adminOrgDept.title', 'nav.adminOrgDept.desc'),
      item('admin-diagnostics', 'nav.adminDiagnostics.title', 'nav.adminDiagnosticsDept.desc'),
      item('health', 'nav.health.title', 'nav.health.desc')
    ];
  }
  return [
    item('command', 'nav.command.title', 'nav.command.desc'),
    item('jobs', 'nav.jobs.title', 'nav.jobs.desc'),
    item('candidates', 'nav.candidates.title', 'nav.candidates.desc'),
    item('agent-schedule', 'nav.agentSchedule.title', 'nav.agentSchedule.desc'),
    item('automation', 'nav.automation.title', 'nav.automation.desc'),
    item('task-runs', 'nav.taskRuns.title', 'nav.taskRuns.desc'),
    item('health', 'nav.health.title', 'nav.health.desc')
  ];
}

function renderSidebarNav() {
  const nav = document.getElementById('sidebar-nav');
  if (!nav) return;
  const items = getNavItems();
  const defaultView = items[0].view;
  if (!items.some((i) => i.view === state.view)) {
    state.view = defaultView;
  }
  nav.innerHTML = items.map((item) => `
    <button class="nav-item ${state.view === item.view ? 'is-active' : ''}" data-view="${item.view}">
      <span class="nav-item-title">${item.title}</span>
      <span class="nav-item-desc">${item.desc}</span>
    </button>
  `).join('');
  nav.querySelectorAll('.nav-item').forEach((button) => {
    button.addEventListener('click', () => {
      state.view = button.dataset.view;
      renderSidebarNav();
      render();
      if (shouldPollOverviewView(state.view)) {
        loadData().catch(() => {});
      }
      if (state.view === 'command') {
        syncRecruitData();
      }
    });
  });
}

document.addEventListener('DOMContentLoaded', async () => {
  try {
    const res = await fetch(apiUrl('/api/auth/me'));
    if (res.ok) {
      const data = await res.json();
      state.currentUser = data.user;
      if (isAdmin()) {
        state.view = 'admin-overview';
      }
      renderUserInfo();
    } else {
      window.location.href = 'login.html';
      return;
    }
  } catch (_) {
    window.location.href = 'login.html';
    return;
  }
  renderSidebarNav();
  bindEvents();
  await loadData();
  if (state.view === 'command') {
    syncRecruitData();
  }
});

function renderUserInfo() {
  const topbarActions = document.querySelector('.topbar-actions');
  if (!topbarActions || !state.currentUser) return;

  let userEl = document.getElementById('user-info');
  if (!userEl) {
    userEl = document.createElement('div');
    userEl.id = 'user-info';
    userEl.className = 'topbar-user';
    topbarActions.appendChild(userEl);
  }

  const roleKeyMap = {
    system_admin: 'role.systemAdmin',
    dept_admin: 'role.deptAdmin',
    hr: 'role.hr'
  };
  const roleName = roleKeyMap[state.currentUser.role]
    ? tt(roleKeyMap[state.currentUser.role])
    : state.currentUser.role;
  const expiryInfo = state.currentUser.expiresAt
    ? tt('role.expiresAt').replace('{date}', new Date(state.currentUser.expiresAt).toLocaleDateString())
    : '';
  const initials = (state.currentUser.name || '').trim().slice(0, 1) || 'U';
  const currentLocale = (window.i18n && typeof window.i18n.getLocale === 'function') ? window.i18n.getLocale() : 'zh';
  const localeOptions = [
    { code: 'zh', label: '中文' },
    { code: 'en', label: 'English' }
  ];
  const localeRowsHtml = localeOptions.map((opt) => `
        <button type="button" class="topbar-user-menu-item topbar-user-menu-item--option${currentLocale === opt.code ? ' is-current' : ''}" role="menuitemradio" aria-checked="${currentLocale === opt.code}" data-locale="${opt.code}">
          <span class="topbar-user-menu-item-label">${escapeHtml(opt.label)}</span>
          <span class="topbar-user-menu-check" aria-hidden="true">
            <svg viewBox="0 0 14 14" width="12" height="12" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M2.5 7.5l3 3 6-6.5"/></svg>
          </span>
        </button>
  `).join('');

  userEl.innerHTML = `
    <button type="button" class="topbar-user-trigger" id="topbar-user-trigger" aria-haspopup="menu" aria-expanded="false">
      <span class="topbar-user-avatar" aria-hidden="true">${escapeHtml(initials)}</span>
      <span class="topbar-user-meta">
        <span class="topbar-user-name">${escapeHtml(state.currentUser.name || '')}</span>
        <span class="topbar-user-sub">${escapeHtml(roleName)}${expiryInfo ? ' · ' + escapeHtml(expiryInfo) : ''}</span>
      </span>
      <span class="topbar-user-chevron" aria-hidden="true">
        <svg viewBox="0 0 12 12" width="12" height="12" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M3 4.5l3 3 3-3"/></svg>
      </span>
    </button>
    <div class="topbar-user-menu" id="topbar-user-menu" role="menu" hidden>
      <div class="topbar-user-menu-group" role="group" aria-label="${escapeHtml(tt('topbar.menu.language'))}">
        <div class="topbar-user-menu-label">${escapeHtml(tt('topbar.menu.language'))}</div>
        ${localeRowsHtml}
      </div>
      <div class="topbar-user-menu-divider" role="separator"></div>
      <button type="button" class="topbar-user-menu-item topbar-user-menu-item--danger" role="menuitem" data-action="logout">
        <span class="topbar-user-menu-item-icon" aria-hidden="true">
          <svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9.5 11.5L13 8 9.5 4.5"/><path d="M13 8H6"/><path d="M6 2.5H3.5A1.5 1.5 0 0 0 2 4v8a1.5 1.5 0 0 0 1.5 1.5H6"/></svg>
        </span>
        <span class="topbar-user-menu-item-label">${escapeHtml(tt('common.action.logout'))}</span>
      </button>
    </div>
  `;

  userEl.querySelectorAll('[data-locale]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const code = btn.getAttribute('data-locale');
      if (window.i18n && code && window.i18n.getLocale() !== code) {
        window.i18n.setLocale(code, { reload: true });
      }
    });
  });
  const logoutBtn = userEl.querySelector('[data-action="logout"]');
  if (logoutBtn) logoutBtn.addEventListener('click', () => handleLogout());

  bindUserMenu(userEl);
}

function bindUserMenu(userEl) {
  const trigger = userEl.querySelector('#topbar-user-trigger');
  const menu = userEl.querySelector('#topbar-user-menu');
  if (!trigger || !menu) return;

  const close = () => {
    menu.hidden = true;
    trigger.setAttribute('aria-expanded', 'false');
    userEl.classList.remove('is-open');
  };
  const open = () => {
    menu.hidden = false;
    trigger.setAttribute('aria-expanded', 'true');
    userEl.classList.add('is-open');
  };

  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    if (menu.hidden) open();
    else close();
  });

  if (!document.body.dataset.userMenuBound) {
    document.body.dataset.userMenuBound = '1';
    document.addEventListener('click', (e) => {
      const el = document.getElementById('user-info');
      if (!el || el.contains(e.target)) return;
      const m = document.getElementById('topbar-user-menu');
      const t = document.getElementById('topbar-user-trigger');
      if (m) m.hidden = true;
      if (t) t.setAttribute('aria-expanded', 'false');
      el.classList.remove('is-open');
    });
    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      const el = document.getElementById('user-info');
      const m = document.getElementById('topbar-user-menu');
      const t = document.getElementById('topbar-user-trigger');
      if (m && !m.hidden) {
        m.hidden = true;
        if (t) t.setAttribute('aria-expanded', 'false');
        if (el) el.classList.remove('is-open');
      }
    });
  }
}

async function handleLogout() {
  await fetch(apiUrl('/api/auth/logout'), { method: 'POST' });
  window.location.href = 'login.html';
}

function shouldPollOverviewView(view) {
  if (state.syncModal.open && state.syncModal.showLiveView) {
    return false;
  }
  return view === 'command' || view === 'admin-overview';
}

function manageOverviewPolling() {
  if (shouldPollOverviewView(state.view)) {
    if (!state.overviewPollTimer) {
      state.overviewPollTimer = window.setInterval(() => {
        loadData().catch(() => {});
      }, OVERVIEW_POLL_INTERVAL_MS);
    }
    return;
  }

  if (state.overviewPollTimer) {
    window.clearInterval(state.overviewPollTimer);
    state.overviewPollTimer = null;
  }
}

function getSummaryActiveRun() {
  return state.summary?.activeRun || null;
}

function normalizeRunForConsole(run) {
  if (!run) {
    return null;
  }

  return {
    id: run.id,
    mode: run.mode,
    status: run.status,
    jobKey: run.jobKey || run.job_key || null,
    jobName: run.jobName || run.job_name || null,
    startedAt: run.startedAt || run.started_at || null,
    createdAt: run.createdAt || run.created_at || null
  };
}

async function fetchLatestActiveRunForConsole() {
  const summary = await fetchJson('/api/dashboard/summary');
  return normalizeRunForConsole(summary?.activeRun || null);
}

function getTaskMeta(taskType) {
  const taskMeta = {
    sync_jobs: {
      eyebrow: tt('taskMeta.syncJobs.eyebrow'),
      buttonLabel: tt('taskMeta.syncJobs.button'),
      inlineSuccess: tt('taskMeta.syncJobs.success'),
      emptyLogMessage: tt('taskMeta.syncJobs.emptyLog')
    },
    source: {
      eyebrow: tt('taskMeta.source.eyebrow'),
      buttonLabel: tt('taskMeta.source.button'),
      inlineSuccess: tt('taskMeta.source.success'),
      emptyLogMessage: tt('taskMeta.source.emptyLog')
    },
    followup: {
      eyebrow: tt('taskMeta.followup.eyebrow'),
      buttonLabel: tt('taskMeta.followup.button'),
      inlineSuccess: tt('taskMeta.followup.success'),
      emptyLogMessage: tt('taskMeta.followup.emptyLog')
    },
    browser_live: {
      eyebrow: tt('taskMeta.browserLive.eyebrow'),
      buttonLabel: tt('taskMeta.browserLive.button'),
      inlineSuccess: tt('taskMeta.browserLive.success'),
      emptyLogMessage: tt('taskMeta.browserLive.emptyLog')
    }
  };

  return taskMeta[taskType] || {
    eyebrow: tt('taskMeta.fallback.eyebrow'),
    buttonLabel: tt('taskMeta.fallback.button'),
    inlineSuccess: tt('taskMeta.fallback.eyebrow'),
    emptyLogMessage: tt('common.state.loading')
  };
}

function getTaskActionKey(bossEncryptJobId, taskType) {
  return `${bossEncryptJobId}:${taskType}`;
}

function hasSchedule(jobKey, taskType) {
  return state.schedules.some((schedule) => schedule.job_key === jobKey && schedule.task_type === taskType);
}

function bindEvents() {
}

async function loadData() {
  state.candidateListLoading = true;
  state.candidateListError = '';
  render();

  try {
    const [schedules, summary, jobs, candidates, workConfigResult, planResult, workConfigByDowResult, runtimeStateResult, quotaStateResult, planCurrentRunResult, planExecutionsResult] = await Promise.all([
      fetchJson('/api/schedules'),
      fetchJson('/api/dashboard/summary'),
      fetchJson('/api/jobs'),
      fetchCandidates(),
      fetchJson('/api/work-config').catch(() => ({ item: null })),
      // Agent 排班相关：失败时降级为空，避免阻塞主流程
      fetchJson('/api/plans/me').catch(() => ({ item: null, bossAccountId: null })),
      fetchJson('/api/work-config/by-dow').catch(() => ({ item: null })),
      // PIP 三态：失败时降级为 null（旧 deployment / 没绑定 BOSS 账号）
      fetchJson('/api/runtime-state/me').catch(() => ({ item: null })),
      // 配额 + 当前执行 + plan_slot_runs（用于 slot 状态推导）：均失败兜底为空
      fetchJson('/api/quota/state').catch(() => null),
      fetchJson('/api/plans/me/current').catch(() => ({ item: null })),
      fetchJson('/api/plans/me/executions?limit=50').catch(() => ({ items: [] }))
    ]);

    state.schedules = schedules.items;
    state.workConfig = workConfigResult.item;
    state.plan.item = planResult?.item || null;
    state.plan.bossAccountId = planResult?.bossAccountId || null;
    state.plan.error = '';
    state.workConfigByDow.item = workConfigByDowResult?.item || null;
    state.workConfigByDow.error = '';
    state.runtimeState.item = runtimeStateResult?.item || null;
    state.runtimeState.error = '';
    state.quotaState.item = quotaStateResult || null;
    state.quotaState.error = '';
    state.planCurrentRun.item = planCurrentRunResult?.item || null;
    state.planCurrentRun.error = '';
    state.planExecutions.items = planExecutionsResult?.items || [];
    state.summary = summary;
    state.jobs = jobs.items;
    state.candidates = candidates.items;
    state.candidatePagination = candidates.pagination || {
      page: state.candidateQuery.page,
      pageSize: state.candidateQuery.pageSize,
      total: candidates.items.length,
      totalPages: candidates.items.length ? 1 : 0
    };
    resetCandidateBulkDownloadState();
    await loadLicenseInfo();
    await loadUpdateCenter();

    if (isAdmin()) {
      const [hrOverview, departments, users, hrAccounts, bossAccounts, browserInstances, tunnels] = await Promise.all([
        fetchJson('/api/admin/dashboard/hr-overview'),
        fetchJson('/api/admin/departments').catch(() => ({ items: [] })),
        fetchJson('/api/admin/users').catch(() => ({ items: [] })),
        fetchJson('/api/admin/hr-accounts').catch(() => ({ items: [] })),
        fetchJson('/api/admin/boss-accounts').catch(() => ({ items: [] })),
        fetchJson('/api/admin/browser-instances').catch(() => ({ items: [] })),
        fetchJson('/api/admin/tunnels').catch(() => ({ items: [] }))
      ]);
      state.hrOverview = hrOverview?.items || [];
      state.adminDepartments = departments?.items || [];
      state.adminUsers = users?.items || [];
      state.adminHrAccounts = hrAccounts?.items || [];
      state.adminBossAccounts = bossAccounts?.items || [];
      state.adminBrowserInstances = browserInstances?.items || [];
      state.adminBrowserBindingHost = browserInstances?.bindingHost || '127.0.0.1';
      state.adminTunnels = tunnels?.items || [];
    }
  } catch (err) {
    console.error('[loadData] ' + tt('log.dataLoadFail') + ':', err);
  } finally {
    state.candidateListLoading = false;
    render();
  }
}

function buildCandidateFilterParams() {
  const params = new URLSearchParams();
  const entries = {
    jobKey: state.candidateQuery.jobKey,
    status: state.candidateQuery.status,
    resumeState: state.candidateQuery.resumeState,
    phoneState: state.candidateQuery.phoneState,
    wechatState: state.candidateQuery.wechatState,
    keyword: state.candidateQuery.keyword.trim(),
    dateField: state.candidateQuery.dateField,
    dateFrom: state.candidateQuery.dateFrom,
    dateTo: state.candidateQuery.dateTo
  };
  for (const [k, v] of Object.entries(entries)) {
    if (v) params.set(k, v);
  }
  return params;
}

async function loadCandidateFilterIds() {
  state.candidateFilterIdsLoading = true;
  try {
    const params = buildCandidateFilterParams();
    const res = await fetchJson(`/api/candidates/ids?${params.toString()}`);
    state.candidateFilterIds = Array.isArray(res?.ids) ? res.ids : [];
  } catch (_) {
    // Best-effort: leave the previous set in place; UI degrades to "no cross-filter notice"
  } finally {
    state.candidateFilterIdsLoading = false;
    render();
  }
}

async function fetchCandidates() {
  const searchParams = new URLSearchParams();
  const entries = {
    jobKey: state.candidateQuery.jobKey,
    status: state.candidateQuery.status,
    resumeState: state.candidateQuery.resumeState,
    phoneState: state.candidateQuery.phoneState,
    wechatState: state.candidateQuery.wechatState,
    keyword: state.candidateQuery.keyword.trim(),
    dateField: state.candidateQuery.dateField,
    dateFrom: state.candidateQuery.dateFrom,
    dateTo: state.candidateQuery.dateTo,
    page: String(state.candidateQuery.page),
    pageSize: String(state.candidateQuery.pageSize)
  };

  for (const [key, value] of Object.entries(entries)) {
    if (value) {
      searchParams.set(key, value);
    }
  }

  return fetchJson(`/api/candidates?${searchParams.toString()}`);
}

async function loadCandidates() {
  state.candidateListLoading = true;
  state.candidateListError = '';
  render();

  try {
    const result = await fetchCandidates();
    state.candidates = result.items || [];
    state.candidatePagination = result.pagination || {
      page: state.candidateQuery.page,
      pageSize: state.candidateQuery.pageSize,
      total: state.candidates.length,
      totalPages: state.candidates.length ? 1 : 0
    };
    // Reset transient bulk-action status flags only — keep selectedCandidateIds intact so
    // selection survives pagination and filter changes (Issue #2 / #3 contract).
    state.candidateBulkDownload = { loading: false, error: '', success: '' };
    state.candidateExport = { loading: false, error: '', success: '' };
    // Refresh filter id set in export mode so "全选筛选结果 X" + 跨 filter 提示 stay accurate.
    if (isCandidateExportMode()) {
      loadCandidateFilterIds();
    } else {
      state.candidateFilterIds = null;
    }
  } catch (error) {
    state.candidateListError = error.message;
  } finally {
    state.candidateListLoading = false;
    render();
  }
}

async function openJobDetailModal(bossEncryptJobId) {
  state.jobDetailModal = {
    open: true,
    bossEncryptJobId,
    loading: true,
    error: '',
    item: null,
    saving: false,
    savingError: '',
    savingSuccess: '',
    savingKnowledge: false,
    savingKnowledgeError: '',
    savingKnowledgeSuccess: '',
    savingFilters: false,
    savingFiltersError: '',
    savingFiltersSuccess: '',
    filtersExpanded: false,
    pendingFilters: null,
    savingSourcing: false,
    savingSourcingError: '',
    savingSourcingSuccess: '',
    pendingSourcing: null,
    cityPickerOpen: false,
    cityPickerQuery: '',
    cityPickerActiveProvince: '',
    followupImageUploading: false,
    followupImageDeleting: false,
    followupImageError: '',
    followupImageSuccess: ''
  };
  render();

  try {
    const result = await fetchJson(`/api/jobs/${encodeURIComponent(bossEncryptJobId)}`);
    if (state.jobDetailModal.bossEncryptJobId !== bossEncryptJobId) {
      return;
    }

    state.jobDetailModal.loading = false;
    state.jobDetailModal.item = result.item;
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(result.item.recommend_filters || {});
    state.jobDetailModal.pendingSourcing = normalizeSourcingForUI(result.item.sourcing_customization || {});
    render();
  } catch (error) {
    if (state.jobDetailModal.bossEncryptJobId !== bossEncryptJobId) {
      return;
    }

    state.jobDetailModal.loading = false;
    state.jobDetailModal.error = error.message;
    render();
  }
}

async function uploadJobFollowupImage(input) {
  if (!state.jobDetailModal.item || state.jobDetailModal.followupImageUploading) return;
  const file = input?.files?.[0];
  if (!file) return;

  state.jobDetailModal.followupImageUploading = true;
  state.jobDetailModal.followupImageError = '';
  state.jobDetailModal.followupImageSuccess = '';
  renderPreservingModalScroll();

  try {
    const result = await fetchJson(
      `/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/followup-image`,
      {
        method: 'POST',
        headers: {
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name || 'followup-image')
        },
        body: file
      }
    );
    if (state.jobDetailModal.item) {
      state.jobDetailModal.item = {
        ...state.jobDetailModal.item,
        followup_image: result.image || null
      };
    }
    state.jobDetailModal.followupImageSuccess = tt('jobDetail.section.followupImage.uploaded');
  } catch (error) {
    state.jobDetailModal.followupImageError = error.message;
  } finally {
    state.jobDetailModal.followupImageUploading = false;
    renderPreservingModalScroll();
  }
}

async function deleteJobFollowupImage() {
  if (!state.jobDetailModal.item || state.jobDetailModal.followupImageDeleting) return;

  state.jobDetailModal.followupImageDeleting = true;
  state.jobDetailModal.followupImageError = '';
  state.jobDetailModal.followupImageSuccess = '';
  renderPreservingModalScroll();

  try {
    await fetchJson(`/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/followup-image`, { method: 'DELETE' });
    if (state.jobDetailModal.item) {
      state.jobDetailModal.item = {
        ...state.jobDetailModal.item,
        followup_image: null
      };
    }
    state.jobDetailModal.followupImageSuccess = tt('jobDetail.section.followupImage.deleted');
  } catch (error) {
    state.jobDetailModal.followupImageError = error.message;
  } finally {
    state.jobDetailModal.followupImageDeleting = false;
    renderPreservingModalScroll();
  }
}

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${bytes} B`;
}

function closeJobDetailModal() {
  state.jobDetailModal = {
    open: false,
    bossEncryptJobId: '',
    loading: false,
    error: '',
    item: null,
    saving: false,
    savingError: '',
    savingSuccess: '',
    savingKnowledge: false,
    savingKnowledgeError: '',
    savingKnowledgeSuccess: '',
    savingFilters: false,
    savingFiltersError: '',
    savingFiltersSuccess: '',
    filtersExpanded: false,
    pendingFilters: null,
    savingSourcing: false,
    savingSourcingError: '',
    savingSourcingSuccess: '',
    pendingSourcing: null,
    cityPickerOpen: false,
    cityPickerQuery: '',
    cityPickerActiveProvince: '',
    followupImageUploading: false,
    followupImageDeleting: false,
    followupImageError: '',
    followupImageSuccess: ''
  };
  render();
}

async function saveJobCustomRequirement() {
  if (!state.jobDetailModal.item || state.jobDetailModal.saving) {
    return;
  }

  const textarea = document.getElementById('job-custom-requirement-input');
  if (!textarea) {
    return;
  }

  state.jobDetailModal.saving = true;
  state.jobDetailModal.savingError = '';
  state.jobDetailModal.savingSuccess = '';
  renderPreservingModalScroll();

  try {
    const result = await fetchJson(
      `/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/custom-requirement`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          customRequirement: textarea.value
        })
      }
    );

    // 只更新本次保存的字段，避免覆盖兄弟字段（如企业知识库）的未保存输入
    if (state.jobDetailModal.item) {
      state.jobDetailModal.item = {
        ...state.jobDetailModal.item,
        custom_requirement: result.item.custom_requirement
      };
    }
    state.jobs = state.jobs.map((job) => (
      job.job_key === result.item.job_key
        ? { ...job, custom_requirement: result.item.custom_requirement }
        : job
    ));
    state.jobDetailModal.savingSuccess = tt('toast.save.success');
    setTimeout(() => { state.jobDetailModal.savingSuccess = ''; renderPreservingModalScroll(); }, 2000);
  } catch (error) {
    state.jobDetailModal.savingError = error.message;
  } finally {
    state.jobDetailModal.saving = false;
    renderPreservingModalScroll();
  }
}

async function saveJobEnterpriseKnowledge() {
  if (!state.jobDetailModal.item || state.jobDetailModal.savingKnowledge) {
    return;
  }

  const textarea = document.getElementById('job-enterprise-knowledge-input');
  if (!textarea) {
    return;
  }

  state.jobDetailModal.savingKnowledge = true;
  state.jobDetailModal.savingKnowledgeError = '';
  state.jobDetailModal.savingKnowledgeSuccess = '';
  renderPreservingModalScroll();

  try {
    const result = await fetchJson(
      `/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/enterprise-knowledge`,
      {
        method: 'PATCH',
        headers: {
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          enterpriseKnowledge: textarea.value
        })
      }
    );

    if (state.jobDetailModal.item) {
      state.jobDetailModal.item = {
        ...state.jobDetailModal.item,
        enterprise_knowledge: result.item.enterprise_knowledge
      };
    }
    state.jobs = state.jobs.map((job) => (
      job.job_key === result.item.job_key
        ? { ...job, enterprise_knowledge: result.item.enterprise_knowledge }
        : job
    ));
    state.jobDetailModal.savingKnowledgeSuccess = tt('toast.save.success');
    setTimeout(() => { state.jobDetailModal.savingKnowledgeSuccess = ''; renderPreservingModalScroll(); }, 2000);
  } catch (error) {
    state.jobDetailModal.savingKnowledgeError = error.message;
  } finally {
    state.jobDetailModal.savingKnowledge = false;
    renderPreservingModalScroll();
  }
}

function toggleRecommendFilters() {
  state.jobDetailModal.filtersExpanded = !state.jobDetailModal.filtersExpanded;
  if (state.jobDetailModal.filtersExpanded && !state.jobDetailModal.pendingFilters) {
    const saved = state.jobDetailModal.item?.recommend_filters || {};
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(saved);
  }
  renderPreservingModalScroll();
}

function getDefaultRecommendFilters() {
  return {
    ageMin: 16,
    ageMax: 99,
    activity: '',
    gender: '',
    notViewed: '',
    notExchanged: '',
    school: [],
    firstDegreeOnly: false,
    jobHopFrequency: '',
    jobIntent: [],
    degree: [],
    salary: '',
    experience: [],
    expectCityWhitelist: [],
    expectPositionWhitelist: [],
    listPrefilterLlmPrompt: ''
  };
}

const MULTI_SELECT_FILTER_KEYS = ['jobIntent', 'degree', 'experience', 'school'];
const TAG_LIST_FILTER_KEYS = ['expectCityWhitelist', 'expectPositionWhitelist'];
const STRING_FILTER_KEYS = ['listPrefilterLlmPrompt'];
const BOOL_FILTER_KEYS = ['firstDegreeOnly'];
// LOW_DEGREE_VALUES are canonical Chinese IDs that match the dropdown `value`s,
// which are also persisted to recommend_filters JSON and consumed by backend
// services (e.g. ACTIVITY_RANKS / followup-loop matchers). Keep as Chinese — only
// the user-visible label is translated via tt().
const LOW_DEGREE_VALUES = ['初中及以下', '中专/中技', '高中', '大专'];

function getRecommendFilterOptions() {
  return {
    activity: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '刚刚活跃', label: tt('jobs.filter.option.activity.justNow') },
      { value: '今日活跃', label: tt('jobs.filter.option.activity.today') },
      { value: '3日内活跃', label: tt('jobs.filter.option.activity.within3Days') },
      { value: '本周活跃', label: tt('jobs.filter.option.activity.thisWeek') },
      { value: '本月活跃', label: tt('jobs.filter.option.activity.thisMonth') }
    ],
    gender: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '男', label: tt('jobs.filter.option.gender.male') },
      { value: '女', label: tt('jobs.filter.option.gender.female') }
    ],
    notViewed: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '近14天没有', label: tt('jobs.filter.option.notViewed.recent14Days') }
    ],
    notExchanged: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '近一个月没有', label: tt('jobs.filter.option.notExchanged.recentMonth') }
    ],
    school: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '985', label: '985' },
      { value: '211', label: '211' },
      { value: '双一流院校', label: tt('jobs.filter.option.school.doubleFirstClass') },
      { value: '留学', label: tt('jobs.filter.option.school.studyAbroad') },
      { value: '国内外名校', label: tt('jobs.filter.option.school.renowned') },
      { value: '公办本科', label: tt('jobs.filter.option.school.publicBachelor') }
    ],
    jobHopFrequency: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '5年少于3份', label: tt('jobs.filter.option.jobHop.fewerThan3In5Years') },
      { value: '平均每份工作大于1年', label: tt('jobs.filter.option.jobHop.avgOver1Year') }
    ],
    jobIntent: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '离职-随时到岗', label: tt('jobs.filter.option.jobIntent.availableImmediately') },
      { value: '在职-暂不考虑', label: tt('jobs.filter.option.jobIntent.notLooking') },
      { value: '在职-考虑机会', label: tt('jobs.filter.option.jobIntent.openToOpportunities') },
      { value: '在职-月内到岗', label: tt('jobs.filter.option.jobIntent.availableWithinMonth') }
    ],
    degree: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '初中及以下', label: tt('jobs.filter.option.degree.middleSchoolOrBelow') },
      { value: '中专/中技', label: tt('jobs.filter.option.degree.vocational') },
      { value: '高中', label: tt('jobs.filter.option.degree.highSchool') },
      { value: '大专', label: tt('jobs.filter.option.degree.associate') },
      { value: '本科', label: tt('jobs.filter.option.degree.bachelor') },
      { value: '硕士', label: tt('jobs.filter.option.degree.master') },
      { value: '博士', label: tt('jobs.filter.option.degree.doctor') }
    ],
    salary: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '3K以下', label: tt('jobs.filter.option.salary.below3K') },
      { value: '3-5K', label: tt('jobs.filter.option.salary.3to5K') },
      { value: '5-10K', label: tt('jobs.filter.option.salary.5to10K') },
      { value: '10-20K', label: tt('jobs.filter.option.salary.10to20K') },
      { value: '20-50K', label: tt('jobs.filter.option.salary.20to50K') },
      { value: '50K以上', label: tt('jobs.filter.option.salary.above50K') }
    ],
    experience: [
      { value: '', label: tt('jobs.filter.option.any') },
      { value: '在校/应届', label: tt('jobs.filter.option.experience.studentOrFresh') },
      ...getExperienceGradYearOptions(),
      { value: '1年以内', label: tt('jobs.filter.option.experience.within1Year') },
      { value: '1-3年', label: tt('jobs.filter.option.experience.1to3Years') },
      { value: '3-5年', label: tt('jobs.filter.option.experience.3to5Years') },
      { value: '5-10年', label: tt('jobs.filter.option.experience.5to10Years') },
      { value: '10年以上', label: tt('jobs.filter.option.experience.over10Years') }
    ]
  };
}

function getExperienceGradYearOptions() {
  // BOSS renders three dynamic graduation-year buckets between "在校/应届" and "1年以内":
  // last-year grads ("YY年毕业"), this-year grads ("YY年毕业"), and post-this-year ("YY年后毕业").
  // The labels roll forward each calendar year, so we compute them off `now` rather than hardcode.
  const yy = new Date().getFullYear() % 100;
  const last = String((yy + 99) % 100).padStart(2, '0');
  const cur = String(yy).padStart(2, '0');
  return [
    { value: `${last}年毕业`, label: tt('jobs.filter.option.experience.gradYearTpl', { year: last }) },
    { value: `${cur}年毕业`, label: tt('jobs.filter.option.experience.gradYearTpl', { year: cur }) },
    { value: `${cur}年后毕业`, label: tt('jobs.filter.option.experience.gradYearAfterTpl', { year: cur }) }
  ];
}

function isSchoolDisabled(filters) {
  const degrees = Array.isArray(filters.degree) ? filters.degree : (filters.degree ? [filters.degree] : []);
  return degrees.some((d) => LOW_DEGREE_VALUES.includes(d));
}

function renderRecommendFiltersPanel(item) {
  const filters = normalizeFiltersForUI(state.jobDetailModal.pendingFilters || item?.recommend_filters || getDefaultRecommendFilters());
  const opts = getRecommendFilterOptions();
  const schoolDisabled = isSchoolDisabled(filters);

  function renderSingleSelectRow(label, fieldName, options, disabled) {
    const currentValue = filters[fieldName] || '';
    return `
      <div class="recommend-filter-row${disabled ? ' is-disabled' : ''}">
        <span class="recommend-filter-label">${label}</span>
        <div class="recommend-filter-options">
          ${options.map((opt) => `
            <button
              class="recommend-filter-chip ${currentValue === opt.value ? 'is-active' : ''}"
              onclick="updateRecommendFilter('${fieldName}', '${opt.value}')"
              ${disabled ? 'disabled' : ''}
            >${opt.label}</button>
          `).join('')}
        </div>
      </div>
    `;
  }

  function renderMultiSelectRow(label, fieldName, options, disabled) {
    const currentValues = Array.isArray(filters[fieldName]) ? filters[fieldName] : [];
    return `
      <div class="recommend-filter-row${disabled ? ' is-disabled' : ''}">
        <span class="recommend-filter-label">${label}<span class="recommend-filter-multi-tag">${tt('jobs.filter.multiSelect')}</span></span>
        <div class="recommend-filter-options">
          ${options.filter((opt) => opt.value !== '').map((opt) => `
            <button
              class="recommend-filter-chip ${currentValues.includes(opt.value) ? 'is-active' : ''}"
              onclick="updateRecommendFilter('${fieldName}', '${opt.value}')"
              ${disabled ? 'disabled' : ''}
            >${opt.label}</button>
          `).join('')}
        </div>
      </div>
    `;
  }

  function renderFirstDegreeOnlyRow() {
    const schools = Array.isArray(filters.school) ? filters.school : [];
    if (schools.length === 0) return '';
    const checked = filters.firstDegreeOnly === true;
    return `
      <div class="recommend-filter-row recommend-filter-subrow">
        <span class="recommend-filter-label"></span>
        <div class="recommend-filter-options">
          <label class="recommend-filter-inline-check">
            <input type="checkbox" ${checked ? 'checked' : ''} onchange="updateRecommendFilter('firstDegreeOnly', this.checked)" />
            <span>${tt('jobs.filter.option.school.firstDegreeOnly')}</span>
          </label>
        </div>
      </div>
    `;
  }

  const ageMin = filters.ageMin ?? 16;
  const ageMax = filters.ageMax ?? 99;
  const ageLabel = ageMax >= 99 ? tt('jobs.filter.ageRangeUnlimited', { min: ageMin }) : `${ageMin} ~ ${ageMax}`;

  function renderTagListRow(label, fieldName, placeholder, helper) {
    const values = Array.isArray(filters[fieldName]) ? filters[fieldName] : [];
    const inputId = `recommend-filter-token-input-${fieldName}`;
    return `
      <div class="recommend-filter-row">
        <span class="recommend-filter-label">${label}<span class="recommend-filter-multi-tag">${tt('jobs.filter.multiAdd')}</span></span>
        <div class="recommend-filter-options recommend-filter-chip-editor-wrap">
          <div class="recommend-filter-chip-editor recommend-filter-chip-editor-city" onclick="(function(e){var i=e.currentTarget.querySelector('input');if(i)i.focus();})(event)">
            ${values.map((v, i) => `
              <span class="recommend-filter-token">
                ${escapeHtml(v)}
                <button type="button" class="recommend-filter-token-remove" onclick="event.stopPropagation();removeRecommendFilterToken('${fieldName}', ${i})" aria-label="remove">×</button>
              </span>
            `).join('')}
            <input
              id="${inputId}"
              type="text"
              class="recommend-filter-token-input"
              placeholder="${escapeHtml(placeholder)}"
              onkeydown="handleRecommendFilterTokenKeydown('${fieldName}', event)"
            />
          </div>
          ${helper ? `<p class="recommend-filter-tag-helper">${escapeHtml(helper)}</p>` : ''}
        </div>
      </div>
    `;
  }

  function renderCityPickerRow(label, placeholder) {
    const fieldName = 'expectCityWhitelist';
    const values = Array.isArray(filters[fieldName]) ? filters[fieldName] : [];
    const selectedSet = new Set(values);
    const query = state.jobDetailModal.cityPickerQuery || '';
    const hint = getCityPickerInputHint(query, selectedSet);

    return `
      <div class="recommend-filter-row">
        <span class="recommend-filter-label">${label}<span class="recommend-filter-multi-tag">${tt('jobs.filter.multiAdd')}</span></span>
        <div class="recommend-filter-options recommend-filter-chip-editor-wrap">
          <div class="recommend-filter-chip-editor" onclick="(function(e){var i=e.currentTarget.querySelector('input');if(i)i.focus();})(event)">
            ${values.map((v, i) => `
              <span class="recommend-filter-token">
                ${escapeHtml(v)}
                <button type="button" class="recommend-filter-token-remove" onclick="event.stopPropagation();removeRecommendFilterToken('${fieldName}', ${i})" aria-label="remove">×</button>
              </span>
            `).join('')}
            <div class="recommend-filter-city-picker">
              <input
                id="recommend-filter-city-picker-input"
                type="text"
                class="recommend-filter-token-input"
                placeholder="${escapeHtml(placeholder)}"
                value="${escapeHtml(query)}"
                onkeydown="handleCityPickerKeydown(event)"
                oninput="updateCityPickerQuery(this.value)"
              />
              <div id="recommend-filter-city-input-hint" class="recommend-filter-city-input-hint">${escapeHtml(hint)}</div>
            </div>
          </div>
        </div>
      </div>
    `;
  }

  return `
    <div class="recommend-filters-panel">
      <div class="recommend-filter-row">
        <span class="recommend-filter-label">${tt('jobs.filter.label.age')}</span>
        <div class="recommend-filter-options" style="flex-direction:column;gap:6px">
          <div style="display:flex;align-items:center;gap:8px">
            <input type="number" min="16" max="99" value="${ageMin}" style="width:60px;padding:4px 6px;font-size:13px;border:1px solid var(--border,#e0e0e0);border-radius:4px" onchange="updateRecommendFilter('ageMin', this.value)" />
            <span>~</span>
            <input type="number" min="16" max="99" value="${ageMax}" style="width:60px;padding:4px 6px;font-size:13px;border:1px solid var(--border,#e0e0e0);border-radius:4px" onchange="updateRecommendFilter('ageMax', this.value)" />
            <span class="muted" style="font-size:12px">(${ageLabel})</span>
          </div>
        </div>
      </div>
      ${renderSingleSelectRow(tt('jobs.filter.label.activity'), 'activity', opts.activity)}
      ${renderSingleSelectRow(tt('jobs.filter.label.gender'), 'gender', opts.gender)}
      ${renderSingleSelectRow(tt('jobs.filter.label.notViewed'), 'notViewed', opts.notViewed)}
      ${renderSingleSelectRow(tt('jobs.filter.label.notExchanged'), 'notExchanged', opts.notExchanged)}
      ${renderMultiSelectRow(tt('jobs.filter.label.school'), 'school', opts.school, schoolDisabled)}
      ${schoolDisabled ? '' : renderFirstDegreeOnlyRow()}
      ${renderSingleSelectRow(tt('jobs.filter.label.jobHop'), 'jobHopFrequency', opts.jobHopFrequency)}
      ${renderMultiSelectRow(tt('jobs.filter.label.jobIntent'), 'jobIntent', opts.jobIntent)}
      ${renderMultiSelectRow(tt('jobs.filter.label.degree'), 'degree', opts.degree)}
      ${renderSingleSelectRow(tt('jobs.filter.label.salary'), 'salary', opts.salary)}
      ${renderMultiSelectRow(tt('jobs.filter.label.experience'), 'experience', opts.experience)}
      <div class="recommend-filter-tag-group">
        <div class="recommend-filter-tag-head">
          <span class="recommend-filter-tag-marker">▸</span>
          <span class="recommend-filter-tag-title">${escapeHtml(tt('jobs.filter.tag.subtitle'))}</span>
          <span class="recommend-filter-tag-hint">${escapeHtml(tt('jobs.filter.tag.hint'))}</span>
        </div>
        ${renderCityPickerRow(
          tt('jobs.filter.tag.label.expectCity'),
          tt('jobs.filter.tag.placeholder.expectCity')
        )}
        ${renderTagListRow(
          tt('jobs.filter.tag.label.expectPosition'),
          'expectPositionWhitelist',
          tt('jobs.filter.tag.placeholder.expectPosition'),
          tt('jobs.filter.tag.helper.expectPosition')
        )}
        <div class="recommend-filter-tag-head" style="margin-top:8px">
          <span class="recommend-filter-tag-marker">▸</span>
          <span class="recommend-filter-tag-title">${escapeHtml(tt('jobs.filter.listLlm.subtitle'))}</span>
          <span class="recommend-filter-tag-hint">${escapeHtml(tt('jobs.filter.listLlm.hint'))}</span>
        </div>
        <textarea
          id="recommend-filter-list-llm-prompt"
          class="recommend-filter-list-llm-textarea"
          placeholder="${escapeHtml(tt('jobs.filter.listLlm.placeholder'))}"
          oninput="updateListPrefilterPrompt(this.value)"
        >${escapeHtml(filters.listPrefilterLlmPrompt || '')}</textarea>
        <p class="recommend-filter-tag-helper">${escapeHtml(tt('jobs.filter.listLlm.helper'))}</p>
      </div>
      <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:12px;padding-top:12px;border-top:1px solid var(--border,#e0e0e0)">
        <button class="button-secondary button-muted" onclick="resetRecommendFilters()">${tt('jobs.filter.action.clear')}</button>
        <button class="button-secondary" onclick="saveJobRecommendFilters()" ${state.jobDetailModal.savingFilters ? 'disabled' : ''}>${state.jobDetailModal.savingFilters ? tt('jobs.filter.action.saving') : tt('jobs.filter.action.save')}</button>
      </div>
    </div>
  `;
}

function getJobDetailModalScrollTop() {
  const modal = document.querySelector('.job-detail-modal');
  return modal ? modal.scrollTop : 0;
}

function restoreJobDetailModalScrollTop(scrollTop) {
  if (!scrollTop) return;
  const modal = document.querySelector('.job-detail-modal');
  if (modal) modal.scrollTop = scrollTop;
}

function renderPreservingModalScroll() {
  const scrollTop = getJobDetailModalScrollTop();
  const draftInputIds = [
    'job-custom-requirement-input',
    'job-enterprise-knowledge-input',
    'recommend-filter-token-input-expectPositionWhitelist',
    'recommend-filter-city-picker-input',
    'recommend-filter-list-llm-prompt'
  ];
  const drafts = {};
  const focusInfo = (() => {
    const active = document.activeElement;
    if (!active || !active.id || !draftInputIds.includes(active.id)) return null;
    return {
      id: active.id,
      selectionStart: active.selectionStart ?? null,
      selectionEnd: active.selectionEnd ?? null
    };
  })();
  for (const id of draftInputIds) {
    const el = document.getElementById(id);
    if (el) drafts[id] = el.value;
  }
  render();
  for (const [id, value] of Object.entries(drafts)) {
    const el = document.getElementById(id);
    if (el && el.value !== value) el.value = value;
  }
  if (focusInfo) {
    const el = document.getElementById(focusInfo.id);
    if (el) {
      el.focus();
      if (focusInfo.selectionStart !== null && focusInfo.selectionEnd !== null) {
        try { el.setSelectionRange(focusInfo.selectionStart, focusInfo.selectionEnd); } catch (_) {}
      }
    }
  }
  restoreJobDetailModalScrollTop(scrollTop);
}

function normalizeFiltersForUI(raw) {
  const filters = { ...getDefaultRecommendFilters(), ...raw };
  for (const key of MULTI_SELECT_FILTER_KEYS) {
    if (!Array.isArray(filters[key])) {
      filters[key] = filters[key] ? [filters[key]] : [];
    }
  }
  for (const key of TAG_LIST_FILTER_KEYS) {
    if (!Array.isArray(filters[key])) {
      filters[key] = filters[key] && typeof filters[key] === 'string' ? [filters[key]] : [];
    }
    filters[key] = filters[key]
      .map((v) => (typeof v === 'string' ? v.trim() : ''))
      .filter(Boolean);
  }
  for (const key of STRING_FILTER_KEYS) {
    filters[key] = typeof filters[key] === 'string' ? filters[key] : '';
  }
  for (const key of BOOL_FILTER_KEYS) {
    filters[key] = filters[key] === true;
  }
  if (!Array.isArray(filters.school) || filters.school.length === 0) {
    filters.firstDegreeOnly = false;
  }
  return filters;
}

function updateRecommendFilter(field, value) {
  if (!state.jobDetailModal.pendingFilters) {
    const saved = state.jobDetailModal.item?.recommend_filters || {};
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(saved);
  }
  const pending = state.jobDetailModal.pendingFilters;
  if (field === 'ageMin' || field === 'ageMax') {
    pending[field] = Math.max(16, Math.min(99, parseInt(value) || 16));
  } else if (BOOL_FILTER_KEYS.includes(field)) {
    pending[field] = value === true || value === 'true';
  } else if (MULTI_SELECT_FILTER_KEYS.includes(field)) {
    if (!Array.isArray(pending[field])) {
      pending[field] = pending[field] ? [pending[field]] : [];
    }
    const arr = pending[field];
    const idx = arr.indexOf(value);
    if (idx >= 0) {
      arr.splice(idx, 1);
    } else {
      arr.push(value);
    }
    if (field === 'degree' && isSchoolDisabled(pending)) {
      pending.school = [];
      pending.firstDegreeOnly = false;
    }
    if (field === 'school' && (!Array.isArray(pending.school) || pending.school.length === 0)) {
      pending.firstDegreeOnly = false;
    }
  } else {
    pending[field] = value;
  }
  renderPreservingModalScroll();
}

function ensurePendingTagListField(field) {
  if (!state.jobDetailModal.pendingFilters) {
    const saved = state.jobDetailModal.item?.recommend_filters || {};
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(saved);
  }
  if (!Array.isArray(state.jobDetailModal.pendingFilters[field])) {
    state.jobDetailModal.pendingFilters[field] = [];
  }
  return state.jobDetailModal.pendingFilters[field];
}

function addRecommendFilterToken(field, rawValue) {
  if (!TAG_LIST_FILTER_KEYS.includes(field)) return;
  const value = typeof rawValue === 'string' ? rawValue.trim() : '';
  if (!value) return;
  const list = ensurePendingTagListField(field);
  if (list.includes(value)) return;
  list.push(value);
  renderPreservingModalScroll();
}

function removeRecommendFilterToken(field, index) {
  if (!TAG_LIST_FILTER_KEYS.includes(field)) return;
  const list = ensurePendingTagListField(field);
  if (index < 0 || index >= list.length) return;
  list.splice(index, 1);
  renderPreservingModalScroll();
}

function handleRecommendFilterTokenKeydown(field, event) {
  if (!event) return;
  if (event.key !== 'Enter') return;
  event.preventDefault();
  const input = event.target;
  if (!input || typeof input.value !== 'string') return;
  const value = input.value;
  input.value = '';
  addRecommendFilterToken(field, value);
}

function updateListPrefilterPrompt(value) {
  if (!state.jobDetailModal.pendingFilters) {
    const saved = state.jobDetailModal.item?.recommend_filters || {};
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(saved);
  }
  state.jobDetailModal.pendingFilters.listPrefilterLlmPrompt = typeof value === 'string' ? value : '';
}

function getProvinceGroups() {
  // 优先用 3 级数据 (province → city → districts);若 china-cities.js 没加载,
  // 退回扁平 CHINA_CITIES(此时 districts 全空)。结果按 markdown 原始顺序。
  if (typeof window !== 'undefined' && Array.isArray(window.CHINA_PROVINCES)) {
    return window.CHINA_PROVINCES;
  }
  const list = (typeof window !== 'undefined' && Array.isArray(window.CHINA_CITIES))
    ? window.CHINA_CITIES
    : [];
  if (window.__cityProvinceGroupsCache && window.__cityProvinceGroupsCacheSize === list.length) {
    return window.__cityProvinceGroupsCache;
  }
  const groups = [];
  const idx = new Map();
  for (const item of list) {
    if (!idx.has(item.province)) {
      idx.set(item.province, groups.length);
      groups.push({ province: item.province, cities: [] });
    }
    groups[idx.get(item.province)].cities.push({ city: item.city, districts: [] });
  }
  window.__cityProvinceGroupsCache = groups;
  window.__cityProvinceGroupsCacheSize = list.length;
  return groups;
}

function findProvinceGroup(province) {
  return getProvinceGroups().find((g) => g.province === province) || null;
}

function findCityEntry(province, city) {
  const g = findProvinceGroup(province);
  if (!g) return null;
  return g.cities.find((c) => c.city === city) || null;
}

function resolveCityInputMatch(rawValue) {
  const helper = typeof window !== 'undefined' ? window.CityMatchHelper : null;
  if (helper && typeof helper.resolveCanonicalCityInput === 'function') {
    return helper.resolveCanonicalCityInput(rawValue, getProvinceGroups());
  }

  const query = String(rawValue || '').trim().replace(/市$/, '');
  if (!query) return { status: 'empty', city: '', matches: [] };
  const cities = getProvinceGroups().flatMap((g) => (g.cities || []).map((c) => c.city));
  const exact = cities.filter((city) => city === query);
  if (exact.length === 1) return { status: 'unique', city: exact[0], matches: exact };
  return { status: exact.length > 1 ? 'ambiguous' : 'none', city: '', matches: exact };
}

function getCityPickerInputHint(query, selectedSet) {
  const match = resolveCityInputMatch(query);
  if (match.status === 'empty') return '输入城市名，按 Enter 添加（必须匹配城市库）';
  if (match.status === 'unique') {
    return selectedSet && selectedSet.has(match.city)
      ? `已添加：${match.city}`
      : `按 Enter 添加：${match.city}`;
  }
  if (match.status === 'ambiguous') {
    return `匹配到多个城市：${match.matches.slice(0, 6).join(' / ')}，请继续输入`;
  }
  return '未匹配城市库，请输入城市名';
}

function getCurrentCitySelectedSet() {
  const filters = state.jobDetailModal.pendingFilters
    || state.jobDetailModal.item?.recommend_filters
    || {};
  return new Set(Array.isArray(filters.expectCityWhitelist) ? filters.expectCityWhitelist : []);
}

function refreshCityPickerInputHint() {
  const hint = document.getElementById('recommend-filter-city-input-hint');
  if (!hint) return;
  hint.textContent = getCityPickerInputHint(
    state.jobDetailModal.cityPickerQuery || '',
    getCurrentCitySelectedSet()
  );
}

function shouldCommitCityInputKey(event) {
  const helper = typeof window !== 'undefined' ? window.CityMatchHelper : null;
  if (helper && typeof helper.shouldCommitCityInputKey === 'function') {
    return helper.shouldCommitCityInputKey(event);
  }
  return !!event
    && event.key === 'Enter'
    && event.isComposing !== true
    && event.keyCode !== 229;
}

function handleCityPickerKeydown(event) {
  if (!shouldCommitCityInputKey(event)) return;
  event.preventDefault();

  const input = event.target;
  const match = resolveCityInputMatch(input && typeof input.value === 'string' ? input.value : '');
  if (match.status !== 'unique') {
    refreshCityPickerInputHint();
    return;
  }

  if (!state.jobDetailModal.pendingFilters) {
    const saved = state.jobDetailModal.item?.recommend_filters || {};
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(saved);
  }
  if (!Array.isArray(state.jobDetailModal.pendingFilters.expectCityWhitelist)) {
    state.jobDetailModal.pendingFilters.expectCityWhitelist = [];
  }

  const list = state.jobDetailModal.pendingFilters.expectCityWhitelist;
  if (!list.includes(match.city)) {
    list.push(match.city);
  }
  state.jobDetailModal.cityPickerQuery = '';
  if (input) input.value = '';
  renderPreservingModalScroll();
}

function openCityPicker() {
  state.jobDetailModal.cityPickerOpen = true;
  if (!state.jobDetailModal.cityPickerActiveProvince) {
    const groups = getProvinceGroups();
    state.jobDetailModal.cityPickerActiveProvince = groups[0]?.province || '';
  }
  renderPreservingModalScroll();
}

function closeCityPicker() {
  setTimeout(() => {
    if (!state.jobDetailModal.cityPickerOpen) return;
    state.jobDetailModal.cityPickerOpen = false;
    state.jobDetailModal.cityPickerQuery = '';
    renderPreservingModalScroll();
  }, 150);
}

function updateCityPickerQuery(value) {
  state.jobDetailModal.cityPickerQuery = typeof value === 'string' ? value : '';
  refreshCityPickerInputHint();
}

function setCityPickerActiveProvince(province) {
  state.jobDetailModal.cityPickerActiveProvince = province || '';
  state.jobDetailModal.cityPickerOpen = true;
  renderPreservingModalScroll();
  const input = document.getElementById('recommend-filter-city-picker-input');
  if (input) input.focus();
}

function selectCityFromPicker(cityName) {
  if (!cityName) return;
  const trimmed = String(cityName).trim();
  if (!trimmed) return;
  if (!state.jobDetailModal.pendingFilters) {
    const saved = state.jobDetailModal.item?.recommend_filters || {};
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(saved);
  }
  if (!Array.isArray(state.jobDetailModal.pendingFilters.expectCityWhitelist)) {
    state.jobDetailModal.pendingFilters.expectCityWhitelist = [];
  }
  const list = state.jobDetailModal.pendingFilters.expectCityWhitelist;
  if (!list.includes(trimmed)) list.push(trimmed);
  state.jobDetailModal.cityPickerQuery = '';
  state.jobDetailModal.cityPickerOpen = true;
  const input = document.getElementById('recommend-filter-city-picker-input');
  if (input) input.value = '';
  renderPreservingModalScroll();
  const refocused = document.getElementById('recommend-filter-city-picker-input');
  if (refocused) refocused.focus();
}

function searchCityFlat(query, selectedSet) {
  // 搜索模式:扁平展示匹配的市;省份名也能匹配。
  const q = (query || '').trim().toLowerCase();
  if (!q) return [];
  const MAX = 60;
  const out = [];
  const groups = getProvinceGroups();
  for (const g of groups) {
    const provMatched = g.province.toLowerCase().includes(q);
    for (const cityEntry of g.cities) {
      if (selectedSet.has(cityEntry.city)) continue;
      const cityLc = cityEntry.city.toLowerCase();
      if (!provMatched && !cityLc.includes(q)) continue;
      out.push({ name: cityEntry.city, label: cityEntry.city, province: g.province });
      if (out.length >= MAX) return out;
    }
  }
  return out;
}

function resetRecommendFilters() {
  state.jobDetailModal.pendingFilters = getDefaultRecommendFilters();
  renderPreservingModalScroll();
}

async function saveJobRecommendFilters() {
  if (!state.jobDetailModal.item || state.jobDetailModal.savingFilters) {
    return;
  }

  const filters = state.jobDetailModal.pendingFilters || getDefaultRecommendFilters();

  state.jobDetailModal.savingFilters = true;
  state.jobDetailModal.savingFiltersError = '';
  state.jobDetailModal.savingFiltersSuccess = '';
  renderPreservingModalScroll();

  try {
    const result = await fetchJson(
      `/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/recommend-filters`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ recommendFilters: filters })
      }
    );

    state.jobDetailModal.item = result.item;
    state.jobDetailModal.pendingFilters = normalizeFiltersForUI(result.item.recommend_filters || {});
    state.jobs = state.jobs.map((job) => (
      job.job_key === result.item.job_key
        ? { ...job, recommend_filters: result.item.recommend_filters }
        : job
    ));
    state.jobDetailModal.savingFiltersSuccess = tt('toast.save.success');
    setTimeout(() => { state.jobDetailModal.savingFiltersSuccess = ''; renderPreservingModalScroll(); }, 2000);
  } catch (error) {
    state.jobDetailModal.savingFiltersError = error.message;
  } finally {
    state.jobDetailModal.savingFilters = false;
    renderPreservingModalScroll();
  }
}

const JOB_SOURCING_INTERACTION_ALLOWED = ['request_resume', 'exchange_phone', 'exchange_wechat'];

function normalizeSourcingForUI(raw) {
  let src = raw && typeof raw === 'object' ? raw : {};
  if (typeof raw === 'string' && raw.trim()) {
    try {
      const parsed = JSON.parse(raw);
      src = parsed && typeof parsed === 'object' ? parsed : {};
    } catch (_) {
      src = {};
    }
  }
  const types = Array.isArray(src.interactionTypes)
    ? src.interactionTypes.filter((t) => JOB_SOURCING_INTERACTION_ALLOWED.includes(t))
    : [];
  return {
    interactionTypes: types,
    rechatMaxScanDays: Number.isFinite(Number(src.rechatMaxScanDays)) ? Number(src.rechatMaxScanDays) : 7,
    rechatConsecutiveOutboundLimit: Number.isFinite(Number(src.rechatConsecutiveOutboundLimit))
      ? Number(src.rechatConsecutiveOutboundLimit)
      : 3
  };
}

function toggleJobSourcingInteractionType(type, checked) {
  if (!JOB_SOURCING_INTERACTION_ALLOWED.includes(type)) return;
  if (!state.jobDetailModal.pendingSourcing) {
    state.jobDetailModal.pendingSourcing = normalizeSourcingForUI(state.jobDetailModal.item?.sourcing_customization || {});
  }
  const types = new Set(state.jobDetailModal.pendingSourcing.interactionTypes || []);
  if (checked) types.add(type); else types.delete(type);
  state.jobDetailModal.pendingSourcing.interactionTypes = JOB_SOURCING_INTERACTION_ALLOWED.filter((t) => types.has(t));
  renderPreservingModalScroll();
}

function updateJobSourcingNumber(field, value) {
  if (!state.jobDetailModal.pendingSourcing) {
    state.jobDetailModal.pendingSourcing = normalizeSourcingForUI(state.jobDetailModal.item?.sourcing_customization || {});
  }
  const num = Number(value);
  if (!Number.isFinite(num)) return;
  state.jobDetailModal.pendingSourcing[field] = num;
}

async function saveJobSourcingCustomization() {
  if (!state.jobDetailModal.item || state.jobDetailModal.savingSourcing) {
    return;
  }
  const pending = state.jobDetailModal.pendingSourcing || normalizeSourcingForUI({});
  const payload = {
    interactionTypes: Array.isArray(pending.interactionTypes)
      ? pending.interactionTypes.filter((t) => JOB_SOURCING_INTERACTION_ALLOWED.includes(t))
      : [],
    rechatMaxScanDays: Number(pending.rechatMaxScanDays),
    rechatConsecutiveOutboundLimit: Number(pending.rechatConsecutiveOutboundLimit)
  };

  state.jobDetailModal.savingSourcing = true;
  state.jobDetailModal.savingSourcingError = '';
  state.jobDetailModal.savingSourcingSuccess = '';
  renderPreservingModalScroll();

  try {
    const result = await fetchJson(
      `/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/sourcing-customization`,
      {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ sourcingCustomization: payload })
      }
    );

    state.jobDetailModal.item = result.item;
    state.jobDetailModal.pendingSourcing = normalizeSourcingForUI(result.item.sourcing_customization || {});
    state.jobDetailModal.savingSourcingSuccess = tt('toast.save.success');
    setTimeout(() => { state.jobDetailModal.savingSourcingSuccess = ''; renderPreservingModalScroll(); }, 2000);
  } catch (error) {
    state.jobDetailModal.savingSourcingError = error.message;
  } finally {
    state.jobDetailModal.savingSourcing = false;
    renderPreservingModalScroll();
  }
}

async function syncRecruitData() {
  const button = document.getElementById('sync-recruit-btn');
  if (!button) {
    return;
  }

  const label = button.querySelector('.sync-inline-label');
  button.disabled = true;
  if (label) label.textContent = tt('sync.button.syncing');

  try {
    await fetchJson('/api/dashboard/sync-recruit-data', { method: 'POST' });
    await loadData();
  } catch (error) {
    state.syncStatus = tt('sync.error.recruitFailed', { message: error.message });
    render();
  } finally {
    button.disabled = false;
    if (label) label.textContent = tt('sync.button.idle');
  }
}

async function syncJobs() {
  const button = document.querySelector('.jobs-header-actions .button-secondary');
  const previousText = button.textContent;
  const taskMeta = getTaskMeta('sync_jobs');

  button.disabled = true;
  button.textContent = tt('sync.button.syncing');
  state.syncStatus = '';
  openSyncModal('sync_jobs');
  render();

  try {
    const result = await fetchJson('/api/jobs/sync', { method: 'POST' });
    state.syncStatus = result.message || tt('sync.success.successWithRun', { label: taskMeta.inlineSuccess, runId: result.runId });
    state.syncModal.runId = result.runId;
    state.syncModal.status = result.status || 'running';
    state.syncModal.startedAt = new Date().toISOString();
    appendSyncEvent({
      eventType: 'job_sync_requested',
      stage: 'bootstrap',
      message: state.syncStatus,
      occurredAt: state.syncModal.startedAt
    });
    startSyncPolling();
    await loadData();
    // 触发提示常驻会让 UI 显得卡死，5 秒后自动清掉
    setTimeout(() => { state.syncStatus = ''; render(); }, 5000);
  } catch (error) {
    state.syncStatus = tt('sync.error.generic', { message: error.message });
    state.syncModal.status = 'failed';
    state.syncModal.error = error.message;
    appendSyncEvent({
      eventType: 'sync_failed',
      stage: 'complete',
      message: state.syncStatus,
      occurredAt: new Date().toISOString()
    });
    render();
  } finally {
    button.disabled = false;
    button.textContent = previousText;
  }
}

async function triggerJobTask(bossEncryptJobId, taskType) {
  const taskMeta = getTaskMeta(taskType);
  const actionKey = getTaskActionKey(bossEncryptJobId, taskType);

  state.triggeringTaskKey = actionKey;
  state.syncStatus = '';
  openSyncModal(taskType);
  render();

  try {
    const result = await fetchJson(
      `/api/jobs/${encodeURIComponent(bossEncryptJobId)}/tasks/${encodeURIComponent(taskType)}/trigger`,
      { method: 'POST' }
    );

    state.syncStatus = result.message || tt('sync.success.successWithJob', { label: taskMeta.inlineSuccess, jobKey: bossEncryptJobId });
    state.syncModal.runId = result.runId;
    state.syncModal.status = result.status || 'running';
    state.syncModal.startedAt = new Date().toISOString();
    appendSyncEvent({
      eventType: 'schedule_triggered',
      stage: 'bootstrap',
      message: tt('toast.task.trigger.success', { action: taskMeta.buttonLabel, id: bossEncryptJobId }),
      occurredAt: state.syncModal.startedAt
    });
    startSyncPolling();
    await loadData();
  } catch (error) {
    state.syncStatus = tt('toast.task.trigger.fail', { action: taskMeta.buttonLabel, error: error.message });
    state.syncModal.status = 'failed';
    state.syncModal.error = error.message;
    appendSyncEvent({
      eventType: 'run_failed',
      stage: 'complete',
      message: state.syncStatus,
      occurredAt: new Date().toISOString()
    });
    render();
  } finally {
    state.triggeringTaskKey = '';
  }
}

async function triggerScheduleById(scheduleId, jobKey, taskType) {
  const taskMeta = getTaskMeta(taskType);
  const actionKey = `schedule:${scheduleId}`;

  state.triggeringTaskKey = actionKey;
  state.syncStatus = '';
  openSyncModal(taskType);
  render();

  try {
    const result = await fetchJson(
      `/api/schedules/${encodeURIComponent(scheduleId)}/trigger`,
      { method: 'POST' }
    );

    state.syncStatus = result.message || tt('sync.success.successWithJob', { label: taskMeta.inlineSuccess, jobKey });
    state.syncModal.runId = result.runId;
    state.syncModal.status = result.status || 'running';
    state.syncModal.startedAt = new Date().toISOString();
    appendSyncEvent({
      eventType: 'schedule_triggered',
      stage: 'bootstrap',
      message: tt('toast.schedule.trigger.success', { action: taskMeta.buttonLabel, scheduleId, id: jobKey }),
      occurredAt: state.syncModal.startedAt
    });
    startSyncPolling();
    await loadData();
  } catch (error) {
    state.syncStatus = tt('toast.schedule.trigger.fail', { action: taskMeta.buttonLabel, error: error.message });
    state.syncModal.status = 'failed';
    state.syncModal.error = error.message;
    appendSyncEvent({
      eventType: 'run_failed',
      stage: 'complete',
      message: state.syncStatus,
      occurredAt: new Date().toISOString()
    });
    render();
  } finally {
    state.triggeringTaskKey = '';
  }
}

async function fetchJson(url, options) {
  const response = await fetch(apiUrl(url), options);
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    throw new Error(data.message || data.error || `Request failed: ${response.status}`);
  }
  return data;
}

async function loadLicenseInfo() {
  try {
    const status = await fetchJson('/api/license');
    const fingerprint = isSysAdmin()
      ? await fetchJson('/api/license/fingerprint').catch(() => ({ fingerprint: '' }))
      : { fingerprint: '' };
    state.licenseStatus = status;
    state.licenseFingerprint = fingerprint.fingerprint || '';
  } catch (error) {
    state.licenseStatus = {
      valid: false,
      error: 'license_status_unavailable',
      message: error.message || tt('toast.license.statusFail')
    };
  }
}

async function copyLicenseFingerprint() {
  if (!isSysAdmin()) return;
  if (!state.licenseFingerprint) {
    await loadLicenseInfo();
  }
  if (!state.licenseFingerprint) {
    state.licenseActivation.error = tt('toast.license.fingerprintMissing');
    state.licenseActivation.success = '';
    render();
    return;
  }
  try {
    await navigator.clipboard.writeText(state.licenseFingerprint);
    state.licenseActivation.success = tt('toast.license.copy.success');
    state.licenseActivation.error = '';
  } catch {
    state.licenseActivation.error = tt('toast.license.copy.fail');
    state.licenseActivation.success = '';
  }
  render();
}

async function reloadLicenseFromApp() {
  if (!isSysAdmin()) return;
  try {
    state.licenseActivation.error = '';
    state.licenseActivation.success = '';
    await fetchJson('/api/license/reload', { method: 'POST' });
    await loadLicenseInfo();
    state.licenseActivation.success = tt('toast.license.refresh.success');
  } catch (error) {
    state.licenseActivation.error = tt('toast.license.refresh.fail', { error: error.message });
  }
  render();
}

async function activateLicenseFromApp() {
  if (!isSysAdmin()) return;
  const activationCode = state.licenseActivation.code.trim();
  const activationServerUrl = state.licenseActivation.activationServerUrl.trim();
  state.licenseActivation.error = '';
  state.licenseActivation.success = '';
  if (!activationCode) {
    state.licenseActivation.error = tt('validation.activationCode.required');
    render();
    return;
  }

  state.licenseActivation.saving = true;
  render();
  try {
    const result = await fetchJson('/api/license/activate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ activationCode, activationServerUrl })
    });
    state.licenseStatus = result;
    state.licenseActivation.code = '';
    state.licenseActivation.success = result.activationMode === 'online' ? tt('toast.license.activate.online') : tt('toast.license.activate.offline');
    await loadLicenseInfo();
  } catch (error) {
    state.licenseActivation.error = tt('toast.license.activate.fail', { error: error.message });
  } finally {
    state.licenseActivation.saving = false;
    render();
  }
}

async function loadUpdateCenter() {
  if (!isSysAdmin()) {
    return;
  }
  state.updateCenter.loading = true;
  state.updateCenter.error = '';
  try {
    const [status, logResult] = await Promise.all([
      fetchJson('/api/admin/system/upgrade/status'),
      fetchJson('/api/admin/system/upgrade/logs').catch(() => ({ logs: '' }))
    ]);
    state.updateCenter.status = status;
    state.updateCenter.latest = status.latest || state.updateCenter.latest;
    state.updateCenter.logs = logResult.logs || '';
  } catch (error) {
    state.updateCenter.error = tt('toast.update.statusFail', { error: error.message });
  } finally {
    state.updateCenter.loading = false;
  }
}

async function checkForUpdateFromApp() {
  state.updateCenter.checking = true;
  state.updateCenter.error = '';
  state.updateCenter.success = '';
  render();
  try {
    const latest = await fetchJson('/api/admin/system/upgrade/check', { method: 'POST' });
    state.updateCenter.latest = latest;
    state.updateCenter.success = latest.updateAvailable
      ? tt('toast.update.versionAvailable', { version: latest.version })
      : tt('toast.update.upToDate', { version: latest.version });
    await loadUpdateCenter();
  } catch (error) {
    state.updateCenter.error = tt('toast.update.checkFail', { error: error.message });
  } finally {
    state.updateCenter.checking = false;
    render();
  }
}

async function startOnlineUpgradeFromApp() {
  const targetVersion = state.updateCenter.latest?.version || state.updateCenter.status?.latest?.version;
  state.updateCenter.starting = true;
  state.updateCenter.error = '';
  state.updateCenter.success = '';
  render();
  try {
    const job = await fetchJson('/api/admin/system/upgrade/start', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Search-Boss-Upgrade-Intent': 'confirm-online-upgrade'
      },
      body: JSON.stringify({ version: targetVersion })
    });
    state.updateCenter.success = tt('toast.update.startSuccess', { version: job.targetVersion });
    await loadUpdateCenter();
  } catch (error) {
    state.updateCenter.error = tt('toast.update.startFail', { error: error.message });
  } finally {
    state.updateCenter.starting = false;
    render();
  }
}

function render() {
  try {
    renderInner();
    syncIndeterminateCheckboxes();
  } catch (err) {
    console.error('[render] ' + tt('log.renderFail') + ':', err);
    dismissAllOverlays();
  }
}

function syncIndeterminateCheckboxes() {
  if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
  document.querySelectorAll('input[type="checkbox"][data-indeterminate]').forEach((el) => {
    el.indeterminate = el.dataset.indeterminate === '1';
  });
}

function dismissAllOverlays() {
  if (document.fullscreenElement) return;

  const overlay = document.getElementById('sync-live-overlay');
  if (overlay) overlay.remove();

  if (typeof document.querySelectorAll === 'function') {
    document.querySelectorAll('.modal-overlay[style*="flex"], .modal-backdrop, .drawer-backdrop').forEach((el) => {
      if (el.style) {
        el.style.display = 'none';
      } else if (typeof el.remove === 'function') {
        el.remove();
      }
    });
  }

  if (state.syncModal.open) {
    closeSyncModal();
    return;
  }
  if (state.jobDetailModal.open) {
    closeJobDetailModal();
    return;
  }
  if (state.candidateDetailDrawer.open) {
    closeCandidateDetailDrawer();
    return;
  }
  if (state.scheduleModal.open) {
    closeScheduleModal();
    return;
  }
  if (state.planSlotDrawer.open) {
    closePlanSlotDrawer();
    return;
  }
  if (state.taskRunDetail.open) {
    closeTaskRunDetail();
    return;
  }
  if (state.adminModalOpenId) {
    closeModal(state.adminModalOpenId);
    return;
  }
}

function renderInner() {
  manageOverviewPolling();
  const syncLogScrollSnapshot = getSyncLogScrollSnapshot();
  const titleEntry = getViewTitleEntry(state.view);
  const [eyebrow, title, description] = titleEntry;
  document.getElementById('page-eyebrow').textContent = eyebrow;
  document.getElementById('page-title').textContent = title;
  document.getElementById('page-description').textContent = description;

  const app = document.getElementById('app');

  if (!state.summary) {
    mountAppContent(app, `<div class="card">${escapeHtml(tt('common.state.loading'))}</div>`);
    return;
  }

  if (state.view === 'admin-overview') {
    mountAppContent(app, renderAdminOverview());
    return;
  }

  if (state.view === 'admin-org') {
    mountAppContent(app, renderAdminOrg());
    return;
  }

  if (state.view === 'admin-resources') {
    mountAppContent(app, renderAdminResources());
    return;
  }

  if (state.view === 'admin-diagnostics') {
    if (!state.diagnostics.loaded && !state.diagnostics.loading) {
      loadDiagnostics();
    }
    mountAppContent(app, renderAdminDiagnostics());
    return;
  }

  if (state.view === 'command') {
    mountAppContent(app, renderCommandCenter());
    restoreSyncLogScroll(syncLogScrollSnapshot);
    return;
  }

  if (state.view === 'jobs') {
    mountAppContent(app, renderJobs());
    restoreSyncLogScroll(syncLogScrollSnapshot);
    return;
  }

  if (state.view === 'candidates') {
    mountAppContent(app, renderCandidates());
    restoreSyncLogScroll(syncLogScrollSnapshot);
    return;
  }

  if (state.view === 'agent-schedule') {
    mountAppContent(app, renderAgentSchedule());
    restoreSyncLogScroll(syncLogScrollSnapshot);
    return;
  }

  if (state.view === 'automation') {
    mountAppContent(app, renderAutomation());
    restoreSyncLogScroll(syncLogScrollSnapshot);
    return;
  }

  if (state.view === 'task-runs') {
    if (!state.taskRunsLoaded && !state.taskRunsLoading) {
      loadTaskRuns();
    }
    mountAppContent(app, renderTaskRuns());
    return;
  }

  mountAppContent(app, renderHealth());
  restoreSyncLogScroll(syncLogScrollSnapshot);
}

function mountAppContent(app, content) {
  if (!app) {
    return;
  }

  const preserveLiveOverlay = state.syncModal.open && state.syncModal.showLiveView;
  const existingLiveOverlay = preserveLiveOverlay ? document.getElementById('sync-live-overlay') : null;

  if (existingLiveOverlay && document.fullscreenElement) {
    updateSyncLiveOverlayContent();
    return;
  }

  if (existingLiveOverlay && existingLiveOverlay.parentNode === app) {
    app.removeChild(existingLiveOverlay);
  }

  app.innerHTML = `${content}${renderNonLiveOverlays()}${preserveLiveOverlay && !existingLiveOverlay ? renderSyncLiveOverlay() : ''}`;
  if (window.i18n && typeof window.i18n.applyTranslations === 'function') {
    window.i18n.applyTranslations(app);
  }

  if (existingLiveOverlay) {
    app.appendChild(existingLiveOverlay);
    updateSyncLiveOverlayContent();
  } else if (preserveLiveOverlay) {
    hydrateSyncLiveOverlay();
  }
}

function renderNonLiveOverlays() {
  return [
    renderSyncModal(),
    renderJobDetailModal(),
    renderCandidateDetailDrawer(),
    renderScheduleModal(),
    renderPlanSlotDrawer(),
    renderTaskRunDetailModal(),
    renderLegacyAdminModals()
  ].join('');
}

function renderLegacyAdminModals() {
  if (state.view === 'admin-org') {
    return renderAdminOrgModals();
  }

  if (state.view === 'admin-resources') {
    return renderAdminResourceModals();
  }

  return '';
}

function renderRuntimeStageStrip(stages) {
  if (!stages.length) {
    return '';
  }

  return `
    <div class="runtime-stage-strip">
      ${stages.map((item) => `
        <span class="runtime-stage-chip ${item.active ? 'is-active' : ''} ${item.done ? 'is-done' : ''}">
          ${escapeHtml(item.label)}
        </span>
      `).join('')}
    </div>
  `;
}

function openSyncModal(taskType = 'sync_jobs') {
  stopSyncPolling();
  const showLiveView = taskType === 'source' || taskType === 'followup';
  state.syncModal = {
    open: true,
    runId: null,
    status: 'starting',
    startedAt: new Date().toISOString(),
    error: '',
    events: [],
    progress: createSyncModalProgressState(),
    isExpanded: true,
    pollTimer: null,
    lastEventId: 0,
    taskType,
    showLiveView,
    browserFocus: false,
    consoleTitle: showLiveView ? tt('sync.modal.liveTitle') : '',
    standbyMessage: '',
    readOnly: false
  };

  if (showLiveView) {
    liveView.open = true;
    liveView.instanceId = null;
    liveView.error = '';
    liveView.pageUrl = '';
    liveView.pageTitle = '';
    liveView.viewportWidth = 0;
    liveView.viewportHeight = 0;
    liveView.useHrEndpoint = true;
    startLiveViewPolling();
  }
}

function closeSyncModal() {
  stopSyncPolling();
  const hadLiveView = state.syncModal.showLiveView;
  // 如果是从「查看」按钮打开的（read_only PIP），关闭时把服务端 view_mode 也复位
  // 否则下次刷新页面 toggle 状态会跟实际 modal 状态错开
  const wasReadOnlyView = state.syncModal.readOnly;
  state.syncModal.readOnly = false;
  state.syncModal.open = false;
  state.syncModal.browserFocus = false;
  if (wasReadOnlyView) {
    fetchJson('/api/runtime-state/view-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: 'normal' })
    }).then((result) => {
      state.runtimeState.item = result.item || null;
      render();
    }).catch(() => {});
  }

  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {});
  }

  if (hadLiveView) {
    stopLiveViewPolling();
    if (liveView.boostTimer) {
      clearTimeout(liveView.boostTimer);
      liveView.boostTimer = null;
    }
    liveView.open = false;
    liveView.viewportWidth = 0;
    liveView.viewportHeight = 0;
    const overlay = document.getElementById('sync-live-overlay');
    if (overlay) {
      const img = overlay.querySelector('#live-view-img');
      if (img && img.src && img.src.startsWith('blob:')) {
        URL.revokeObjectURL(img.src);
      }
      overlay.remove();
    }
  }

  render();
}

function isStoppableTask() {
  const stoppable = ['source', 'followup', 'chat', 'download'];
  return stoppable.includes(state.syncModal.taskType);
}

async function stopCurrentRun() {
  if (!state.syncModal.runId) return;
  if (state.syncModal._stopping) return;
  if (!confirm(tt('confirm.task.stop'))) return;

  state.syncModal._stopping = true;
  document.querySelectorAll('.sync-stop-btn').forEach(btn => {
    btn.disabled = true;
    btn.style.opacity = '0.5';
    btn.style.cursor = 'not-allowed';
    btn.textContent = tt('toast.task.stopping');
  });

  try {
    const result = await fetchJson(`/api/runs/${state.syncModal.runId}/stop`, { method: 'POST' });
    if (!result.ok) {
      state.syncModal._stopping = false;
      alert(result.message || tt('toast.task.stopFail'));
      render();
      return;
    }
    appendSyncEvent({
      eventType: 'run_manually_stopped',
      stage: 'complete',
      message: tt('toast.task.stopped'),
      occurredAt: new Date().toISOString()
    });
    render();
  } catch (error) {
    state.syncModal._stopping = false;
    alert(tt('toast.task.stopFailWithError', { error: error.message }));
    render();
  }
}

function toggleSyncLogPanel() {
  state.syncModal.isExpanded = !state.syncModal.isExpanded;
  render();
}

function appendSyncEvent(event) {
  state.syncModal.events = [...state.syncModal.events, event].slice(-100);
  state.syncModal.progress = updateSyncModalProgressState(state.syncModal.progress, event);
}

function getSyncLogScrollSnapshot() {
  const logList = document.querySelector('#app .sync-log-list');
  if (!logList) {
    return null;
  }

  return captureSyncLogScrollSnapshot({
    scrollTop: logList.scrollTop,
    clientHeight: logList.clientHeight,
    scrollHeight: logList.scrollHeight
  });
}

function restoreSyncLogScroll(previousSnapshot) {
  const logList = document.querySelector('#app .sync-log-list');
  if (!logList) {
    return;
  }

  logList.scrollTop = resolveSyncLogScrollTop({
    previousSnapshot,
    nextClientHeight: logList.clientHeight,
    nextScrollHeight: logList.scrollHeight
  });
}

function startSyncPolling() {
  stopSyncPolling();
  // 「查看」只读模式：即使当前没绑 runId 也要起 polling —— dispatcher 随时可能起新 run，
  // 我们要追踪到它把日志拉过来。pollSyncEvents 里会处理 null/已完成 → 切到最新 activeRun。
  if (!state.syncModal.runId && !state.syncModal.readOnly) {
    render();
    return;
  }

  pollSyncEvents();
  state.syncModal.pollTimer = window.setInterval(pollSyncEvents, 2500);
}

function stopSyncPolling() {
  if (state.syncModal.pollTimer) {
    window.clearInterval(state.syncModal.pollTimer);
    state.syncModal.pollTimer = null;
  }
}

async function pollSyncEvents() {
  // 「查看」只读模式自动追踪最新 active run：
  //   - 没绑 runId → 先去拿
  //   - 当前 run 已 completed/failed → 切到 dashboard 报告的最新 active run（如果是新的）
  if (state.syncModal.readOnly) {
    const finishedStates = new Set(['completed', 'failed', 'stopped']);
    const needFetchRun = !state.syncModal.runId || finishedStates.has(state.syncModal.status);
    if (needFetchRun) {
      try {
        const latest = await fetchLatestActiveRunForConsole();
        if (latest && latest.id && String(latest.id) !== String(state.syncModal.runId)) {
          state.syncModal.runId = latest.id;
          state.syncModal.status = latest.status || 'running';
          state.syncModal.startedAt = latest.startedAt || latest.createdAt || new Date().toISOString();
          state.syncModal.events = [];
          state.syncModal.lastEventId = 0;
          state.syncModal.error = '';
          state.syncModal.taskType = latest.mode || 'browser_live';
        } else if (!latest && !state.syncModal.runId) {
          // 还没有 active run，下一轮再试
          return;
        }
      } catch (_) { /* 拉不到不要紧，下一轮重试 */ }
    }
  }

  if (!state.syncModal.runId) {
    return;
  }

  try {
    const [eventsResult, runResult] = await Promise.allSettled([
      fetchJson(`/api/runs/${state.syncModal.runId}/events?afterId=${state.syncModal.lastEventId}`),
      fetchJson(`/api/runs/${state.syncModal.runId}`)
    ]);

    if (eventsResult.status === 'fulfilled') {
      for (const event of eventsResult.value.items || []) {
        state.syncModal.lastEventId = Math.max(state.syncModal.lastEventId, event.id || 0);
        appendSyncEvent(event);
        applySyncEventStatus(event);
      }
    }

    if (runResult.status === 'fulfilled') {
      applySyncRunSnapshotStatus(runResult.value.item);
    }

    if (eventsResult.status === 'rejected' && runResult.status === 'rejected') {
      throw eventsResult.reason || runResult.reason || new Error('sync_poll_failed');
    }

    render();
  } catch (error) {
    state.syncModal.error = error.message;
    state.syncModal.status = 'failed';
    stopSyncPolling();
    render();
  }
}

function applySyncEventStatus(event) {
  const terminalStatus = resolveSyncTerminalStatusForEvent(event);

  applySyncTerminalStatus(terminalStatus);
}

function applySyncRunSnapshotStatus(run) {
  const terminalStatus = resolveSyncTerminalStatusFromRunSnapshot(run);
  applySyncTerminalStatus(terminalStatus);
}

function applySyncTerminalStatus(terminalStatus) {
  if (terminalStatus?.status === 'completed') {
    state.syncModal.status = 'completed';
    stopSyncPolling();
    loadData().catch(() => {});
    return;
  }

  if (terminalStatus?.status === 'stopped') {
    state.syncModal.status = 'stopped';
    stopSyncPolling();
    loadData().catch(() => {});
    return;
  }

  if (terminalStatus?.status === 'failed') {
    state.syncModal.status = 'failed';
    state.syncModal.error = terminalStatus.error || state.syncModal.error;
    stopSyncPolling();
    return;
  }

  state.syncModal.status = 'running';
}

function renderBossLoginCard() {
  if (!state.currentUser || !state.currentUser.hrAccountId) return '';
  const activeRun = getSummaryActiveRun();
  const subtitle = activeRun
    ? tt('bossLogin.activeSubtitle', {
        task: formatTaskType(activeRun.mode),
        job: activeRun.jobName || activeRun.jobKey || tt('bossLogin.activeJobFallback', { runId: activeRun.id }),
        runId: activeRun.id
      })
    : tt('bossLogin.idleSubtitle');
  const statusBadge = activeRun
    ? `<span class="badge badge-warning">${escapeHtml(tt('bossLogin.statusRunning', { runId: activeRun.id }))}</span>`
    : `<span class="badge">${escapeHtml(tt('bossLogin.statusIdle'))}</span>`;
  return `
    <section class="boss-login-card">
      <div class="card highlight-panel">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('bossLogin.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('bossLogin.title'))}</h3>
            <p class="card-subtitle">${escapeHtml(subtitle)}</p>
          </div>
          <div style="display:flex;align-items:center;gap:8px">
            ${statusBadge}
            <button class="sync-inline-btn" onclick="openHrLiveView()">
              <span class="sync-inline-icon">&#128065;</span>
              <span class="sync-inline-label">${escapeHtml(activeRun ? tt('bossLogin.viewActive') : tt('bossLogin.openConsole'))}</span>
            </button>
          </div>
        </div>
      </div>
    </section>
  `;
}

function openRuntimeConsole({
  instanceId = null,
  useHrEndpoint = true,
  title = '',
  standbyMessage = '',
  activeRun = null,
  readOnly = false
} = {}) {
  stopSyncPolling();
  const taskType = activeRun?.mode || 'browser_live';
  const status = activeRun?.status || 'idle';
  state.syncModal = {
    open: true,
    runId: activeRun?.id || null,
    status,
    startedAt: activeRun?.startedAt || activeRun?.createdAt || null,
    error: '',
    events: [],
    progress: createSyncModalProgressState(),
    isExpanded: false,
    pollTimer: null,
    lastEventId: 0,
    taskType,
    showLiveView: true,
    browserFocus: false,
    consoleTitle: title,
    standbyMessage,
    readOnly
  };

  liveView.open = true;
  liveView.instanceId = instanceId;
  liveView.error = '';
  liveView.pageUrl = '';
  liveView.pageTitle = '';
  liveView.viewportWidth = 0;
  liveView.viewportHeight = 0;
  liveView.useHrEndpoint = useHrEndpoint;

  render();
  startLiveViewPolling();
  // 「查看」只读模式：必启 sync polling，pollSyncEvents 内部会动态追踪最新 active run
  // —— 哪怕开 modal 时还没 active run，dispatcher 后面起来了也能拉日志。
  if (readOnly || (activeRun && (status === 'running' || status === 'pending'))) {
    startSyncPolling();
  }
}

async function openHrLiveView({ readOnly = false } = {}) {
  let activeRun = normalizeRunForConsole(getSummaryActiveRun());
  if (!activeRun) {
    try {
      activeRun = await fetchLatestActiveRunForConsole();
      if (activeRun && state.summary) {
        state.summary.activeRun = activeRun;
      }
    } catch (_) {}
  }

  openRuntimeConsole({
    instanceId: null,
    useHrEndpoint: true,
    title: tt('runtime.title.myBoss'),
    standbyMessage: tt('runtime.standby.message'),
    activeRun,
    readOnly
  });
}

function renderCommandCenter() {
  const { kpis, queues, health, bossRecruitData } = state.summary;
  const boss = bossRecruitData || {};
  const hasRecruitData = Boolean(bossRecruitData);

  function affordanceText(state, override) {
    if (override) return override;
    if (state === 'interactive') return tt('command.affordance.viewDetails');
    if (state === 'disabled') return tt('command.affordance.notSupported');
    return tt('command.affordance.viewOnly');
  }

  function renderDashboardAffordance(state, label) {
    const text = affordanceText(state, label);

    const stateClass = {
      interactive: 'dashboard-affordance--interactive',
      disabled: 'dashboard-affordance--disabled',
      static: 'dashboard-affordance--static'
    }[state] || 'dashboard-affordance--static';

    return `<span class="dashboard-affordance ${stateClass}">${escapeHtml(text)}</span>`;
  }

  function renderStatusBox(label, value, deltaHtml, options = {}) {
    const interactionState = options.interactionState || 'static';
    const onClick = options.onclick || '';
    const affordance = renderDashboardAffordance(interactionState, options.affordanceLabel || options.hint);

    const stateClass = {
      interactive: 'is-interactive',
      disabled: 'is-disabled',
      static: 'is-static'
    }[interactionState] || 'is-static';

    const attrs = onClick
      ? ` onclick="${onClick}" role="button" tabindex="0" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.click(); }" aria-label="${escapeHtml(tt('command.aria.label', { label, cta: affordanceText(interactionState, options.hint) }))}"`
      : '';
    const deltaPart = deltaHtml ? `<span class="muted">${deltaHtml}</span>` : '';

    return `
      <div class="status-box ${stateClass}"${attrs}>
        <span class="muted">${escapeHtml(label)}</span>
        <strong>${value ?? '-'}</strong>
        ${deltaPart}
        ${affordance}
      </div>
    `;
  }

  function renderFocusItem(title, desc, badge, options = {}) {
    const interactionState = options.interactionState || 'static';
    const onClick = options.onclick || '';
    const affordance = renderDashboardAffordance(interactionState, options.affordanceLabel || options.hint);
    const stateClass = {
      interactive: 'is-interactive',
      disabled: 'is-disabled',
      static: 'is-static'
    }[interactionState] || 'is-static';

    const attrs = onClick
      ? ` onclick="${onClick}" role="button" tabindex="0" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.click(); }" aria-label="${escapeHtml(tt('command.aria.label', { label: title, cta: affordanceText(interactionState, options.hint) }))}"`
      : '';

    return `
      <div class="list-item ${stateClass}"${attrs}>
        <div>
          <p class="list-title">${escapeHtml(title)}</p>
          <p class="list-desc">${desc}</p>
          ${affordance}
        </div>
        ${badge ? `<span class="badge">${badge}</span>` : ''}
      </div>
    `;
  }

  const deltaCaption = (entry) => entry ? tt('command.kpi.deltaVsYesterday', { delta: formatDelta(entry.delta) }) : tt('command.kpi.bossNotSynced');
  const sourceLine = hasRecruitData
    ? tt('command.section.bossSourceLine', { time: formatDateTime(boss.scrapedAt) })
    : tt('command.section.bossNotSynced');

  return `
    ${renderBossLoginCard()}
    <section class="card-grid">
      ${metricCard(tt('command.kpi.viewed'), boss.viewed?.value ?? '-', deltaCaption(boss.viewed))}
      ${metricCard(tt('command.kpi.viewedMe'), boss.viewedMe?.value ?? '-', deltaCaption(boss.viewedMe))}
      ${metricCard(tt('command.kpi.greetedMine'), boss.greeted?.value ?? '-', deltaCaption(boss.greeted), {
        onclick: `navigateToCandidates({status:'greeted'})`,
        state: 'interactive',
        cta: tt('command.affordance.viewDetails')
      })}
      ${metricCard(tt('command.kpi.newGreetings'), boss.newGreetings?.value ?? '-', deltaCaption(boss.newGreetings))}
    </section>
    <section class="overview-grid">
      <div class="data-stack">
        <div class="card highlight-panel">
          <div class="card-header">
            <div>
              <p class="eyebrow">${escapeHtml(tt('command.section.bossEyebrow'))}</p>
              <h3 class="card-title">${escapeHtml(tt('command.section.bossTitle'))}</h3>
              <p class="card-subtitle">${escapeHtml(sourceLine)}</p>
            </div>
            <button class="sync-inline-btn" id="sync-recruit-btn" onclick="syncRecruitData()">
              <span class="sync-inline-icon">&#8635;</span>
              <span class="sync-inline-label">${escapeHtml(tt('sync.button.idle'))}</span>
            </button>
          </div>
          <div class="status-grid">
            ${renderStatusBox(tt('command.status.chatted'), boss.chatted?.value ?? '-', boss.chatted ? formatDelta(boss.chatted.delta) : '', {
              interactionState: 'interactive',
              onclick: `navigateToCandidates({status:'responded'})`
            })}
            ${renderStatusBox(tt('command.status.resumes'), boss.resumesReceived?.value ?? '-', boss.resumesReceived ? formatDelta(boss.resumesReceived.delta) : '', {
              interactionState: 'interactive',
              onclick: `navigateToCandidates({resumeState:'downloaded'})`
            })}
            ${renderStatusBox(tt('command.status.contactExchanged'), boss.contactExchanged?.value ?? '-', boss.contactExchanged ? formatDelta(boss.contactExchanged.delta) : '', {
              interactionState: 'disabled',
              hint: tt('command.affordance.notSupported')
            })}
            ${renderStatusBox(tt('command.status.interview'), boss.interviewAccepted?.value ?? '-', boss.interviewAccepted ? formatDelta(boss.interviewAccepted.delta) : '', {
              interactionState: 'disabled',
              hint: tt('command.affordance.notSupported')
            })}
          </div>
        </div>
        <div class="card highlight-panel">
          <div class="card-header">
            <div>
              <p class="eyebrow">${escapeHtml(tt('command.section.systemEyebrow'))}</p>
              <h3 class="card-title">${escapeHtml(tt('command.section.systemTitle'))}</h3>
            </div>
            <span class="badge">${escapeHtml(tt('command.section.systemBadge'))}</span>
          </div>
          <div class="status-grid">
            ${renderStatusBox(tt('command.status.jobs'), kpis.jobs, '', {
              interactionState: 'interactive',
              onclick: `navigateToView('jobs')`
            })}
            ${renderStatusBox(tt('command.status.candidatePool'), kpis.candidates, '', {
              interactionState: 'interactive',
              onclick: `navigateToCandidates({})`
            })}
            ${renderStatusBox(tt('command.status.pendingQueue'), queues.resumePipeline, '', {
              interactionState: 'interactive',
              onclick: `navigateToCandidates({resumeState:'requested'})`
            })}
            ${renderStatusBox(tt('command.status.quotaRemaining'), boss.quotas?.chat ? `${boss.quotas.chat.used}/${boss.quotas.chat.total}` : '-', '', {
              interactionState: 'static'
            })}
          </div>
        </div>
      </div>
      <div class="data-stack">
        <div class="table-card">
          <div class="card-header">
            <div>
              <p class="eyebrow">${escapeHtml(tt('command.section.adviseEyebrow'))}</p>
              <h3 class="card-title">${escapeHtml(tt('command.section.adviseTitle'))}</h3>
            </div>
            <span class="badge badge-warning">${escapeHtml(tt('command.section.adviseBadge'))}</span>
          </div>
          <div class="list">
            ${renderFocusItem(
              tt('command.focus.resumePipeline.title'),
              escapeHtml(tt('command.focus.resumePipeline.desc', { count: queues.resumePipeline })),
              tt('command.focus.resumePipeline.badge'),
              {
                interactionState: 'interactive',
                onclick: `navigateToCandidates({status:'resume_requested'})`
              }
            )}
            ${renderFocusItem(
              tt('command.focus.greetConv.title'),
              escapeHtml(tt('command.focus.greetConv.desc', {
                greet: boss.greeted?.value ?? '-',
                chat: boss.chatted?.value ?? '-',
                resume: boss.resumesReceived?.value ?? '-'
              })),
              tt('command.focus.greetConv.badge'),
              {
                interactionState: 'interactive',
                onclick: `navigateToCandidates({status:'greeted'})`
              }
            )}
            ${renderFocusItem(
              tt('command.focus.quota.title'),
              escapeHtml(boss.quotas?.view
                ? tt('command.focus.quota.descAvailable', {
                    viewUsed: boss.quotas.view.used,
                    viewTotal: boss.quotas.view.total,
                    chatUsed: boss.quotas.chat.used,
                    chatTotal: boss.quotas.chat.total
                  })
                : tt('command.focus.quota.descMissing')),
              tt('command.focus.quota.badge'),
              { interactionState: 'static' }
            )}
          </div>
        </div>
        <div class="table-card">
          <div class="card-header">
            <div>
              <p class="eyebrow">${escapeHtml(tt('command.section.healthEyebrow'))}</p>
              <h3 class="card-title">${escapeHtml(tt('command.section.healthTitle'))}</h3>
            </div>
            <span class="badge badge-success">${escapeHtml(tt('command.section.healthBadge'))}</span>
          </div>
          <div class="list">
            <div class="list-item">
              <div>
                <p class="list-title">${escapeHtml(tt('command.health.api.title'))}</p>
                <p class="list-desc">${escapeHtml(tt('command.health.api.desc'))}</p>
              </div>
              <span class="badge badge-success">${health.api}</span>
            </div>
            <div class="list-item">
              <div>
                <p class="list-title">${escapeHtml(tt('command.health.db.title'))}</p>
                <p class="list-desc">${escapeHtml(tt('command.health.db.desc'))}</p>
              </div>
              <span class="badge badge-success">${health.database}</span>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function formatDelta(delta) {
  if (delta === undefined || delta === null) {
    return '';
  }

  return delta >= 0 ? `+${delta}` : `${delta}`;
}

function renderAdminOverview() {
  const deptAdmin = isDeptAdmin();
  const hrs = state.hrOverview || [];
  const { kpis, health } = state.summary;

  const totalJobs = hrs.reduce((s, h) => s + (h.job_count || 0), 0);
  const totalCandidates = hrs.reduce((s, h) => s + (h.candidate_count || 0), 0);
  const totalGreeted = hrs.reduce((s, h) => s + (h.greeted_today || 0), 0);
  const totalResumes = hrs.reduce((s, h) => s + (h.resumes_today || 0), 0);

  function adminAffordanceText(state, override) {
    if (override) return override;
    if (state === 'interactive') return tt('command.affordance.viewDetails');
    if (state === 'disabled') return tt('command.affordance.notSupported');
    return tt('command.affordance.viewOnly');
  }

  function renderAdminAffordance(state, label) {
    const text = adminAffordanceText(state, label);

    const stateClass = {
      interactive: 'dashboard-affordance--interactive',
      disabled: 'dashboard-affordance--disabled',
      static: 'dashboard-affordance--static'
    }[state] || 'dashboard-affordance--static';

    return `<span class="dashboard-affordance ${stateClass}">${escapeHtml(text)}</span>`;
  }

  function renderAdminStatusBox(label, value, options = {}) {
    const interactionState = options.interactionState || 'static';
    const onClick = options.onclick || '';
    const affordance = renderAdminAffordance(interactionState, options.affordanceLabel || options.hint);
    const stateClass = {
      interactive: 'is-interactive',
      disabled: 'is-disabled',
      static: 'is-static'
    }[interactionState] || 'is-static';

    const attrs = onClick
      ? ` onclick="${onClick}" role="button" tabindex="0" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.click(); }" aria-label="${escapeHtml(tt('command.aria.label', { label, cta: adminAffordanceText(interactionState, options.hint) }))}"`
      : '';

    return `
      <div class="status-box ${stateClass}"${attrs}>
        <span class="muted">${escapeHtml(label)}</span>
        <strong>${value ?? '-'}</strong>
        ${affordance}
      </div>
    `;
  }

  function renderAdminListItem(title, desc, badge, options = {}) {
    const interactionState = options.interactionState || 'static';
    const onClick = options.onclick || '';
    const affordance = renderAdminAffordance(interactionState, options.affordanceLabel || options.hint);
    const stateClass = {
      interactive: 'is-interactive',
      disabled: 'is-disabled',
      static: 'is-static'
    }[interactionState] || 'is-static';

    const attrs = onClick
      ? ` onclick="${onClick}" role="button" tabindex="0" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.click(); }" aria-label="${escapeHtml(tt('command.aria.label', { label: title, cta: adminAffordanceText(interactionState, options.hint) }))}"`
      : '';

    return `
      <div class="list-item ${stateClass}"${attrs}>
        <div>
          <p class="list-title">${escapeHtml(title)}</p>
          <p class="list-desc">${desc}</p>
          ${affordance}
        </div>
        ${badge ? `<span class="badge badge-success">${badge}</span>` : ''}
      </div>
    `;
  }

  return `
    <section class="card-grid">
      ${metricCard(tt('adminOverview.kpi.hrCount'), hrs.length, tt('adminOverview.kpi.hrCountSub'), { state: 'static' })}
      ${metricCard(tt('adminOverview.kpi.openJobs'), totalJobs, deptAdmin ? tt('adminOverview.kpi.subDeptHr') : tt('adminOverview.kpi.subAllHr'), { state: 'static' })}
      ${metricCard(tt('adminOverview.kpi.greetedToday'), totalGreeted, deptAdmin ? tt('adminOverview.kpi.subDeptTotal') : tt('adminOverview.kpi.subAllTotal'), { state: 'static' })}
      ${metricCard(tt('adminOverview.kpi.resumesToday'), totalResumes, deptAdmin ? tt('adminOverview.kpi.subDeptTotal') : tt('adminOverview.kpi.subAllTotal'), { state: 'static' })}
    </section>
    <section>
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminOverview.section.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminOverview.section.title'))}</h3>
          </div>
          <span class="badge">${escapeHtml(tt('adminOverview.section.badge'))}</span>
        </div>
        <table class="data-table">
          <thead>
            <tr>
              <th>${escapeHtml(tt('adminOverview.col.hr'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.bossAccount'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.browserStatus'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.jobs'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.candidates'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.greetedToday'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.followupToday'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.resumesToday'))}</th>
              <th>${escapeHtml(tt('adminOverview.col.lastRun'))}</th>
            </tr>
          </thead>
          <tbody>
            ${hrs.length === 0 ? `<tr><td colspan="9" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminOverview.empty'))}</td></tr>` : ''}
            ${hrs.map((hr) => `
              <tr>
                <td><strong>${hr.hr_name || '-'}</strong></td>
                <td>${hr.boss_account_name || `<span style="color:var(--text-muted,#999)">${escapeHtml(tt('adminOverview.cell.bossNotBound'))}</span>`}</td>
                <td>${renderBrowserBadge(hr.browser_status)}</td>
                <td>${hr.job_count || 0}</td>
                <td>${hr.candidate_count || 0}</td>
                <td>${hr.greeted_today || 0}</td>
                <td>${hr.followup_today || 0}</td>
                <td>${hr.resumes_today || 0}</td>
                <td>${renderRunStatusBadge(hr.last_run_status, hr.last_run_mode)}</td>
              </tr>
            `).join('')}
          </tbody>
        </table>
      </div>
    </section>
    <section class="overview-grid" style="margin-top:16px">
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(deptAdmin ? tt('adminOverview.deptSection.eyebrowDept') : tt('adminOverview.deptSection.eyebrowAll'))}</p>
            <h3 class="card-title">${escapeHtml(deptAdmin ? tt('adminOverview.deptSection.titleDept') : tt('adminOverview.deptSection.titleAll'))}</h3>
          </div>
        </div>
        <div class="status-grid">
          ${renderAdminStatusBox(deptAdmin ? tt('adminOverview.deptSection.deptJobs') : tt('adminOverview.deptSection.totalJobs'), kpis.jobs, {
            interactionState: 'interactive',
            onclick: `navigateToView('jobs')`
          })}
          ${renderAdminStatusBox(deptAdmin ? tt('adminOverview.deptSection.deptCandidates') : tt('adminOverview.deptSection.totalCandidates'), kpis.candidates, {
            interactionState: 'interactive',
            onclick: `navigateToCandidates({})`
          })}
        </div>
      </div>
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminOverview.health.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminOverview.health.title'))}</h3>
          </div>
          <span class="badge badge-success">${escapeHtml(tt('adminOverview.health.badge'))}</span>
        </div>
        <div class="list">
          ${renderAdminListItem(tt('adminOverview.health.apiTitle'), tt('adminOverview.health.apiDesc'), health.api, { interactionState: 'static' })}
          ${renderAdminListItem(tt('adminOverview.health.dbTitle'), tt('adminOverview.health.dbDesc'), health.database, { interactionState: 'static' })}
        </div>
      </div>
    </section>
  `;
}

function renderBrowserBadge(status) {
  if (!status) return `<span class="badge">${escapeHtml(tt('browserBadge.unset'))}</span>`;
  const map = {
    idle: ['browserBadge.idle', 'badge-success'],
    busy: ['browserBadge.busy', 'badge-warning'],
    disabled: ['browserBadge.disabled', ''],
    error: ['browserBadge.error', 'badge-danger']
  };
  const [labelKey, cls] = map[status] || [null, ''];
  const label = labelKey ? tt(labelKey) : status;
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

function renderRunStatusBadge(status, mode) {
  if (!status) return `<span style="color:var(--text-muted,#999)">${escapeHtml(tt('runStatus.none'))}</span>`;
  const modeKeyMap = { source: 'runMode.source', followup: 'runMode.followup', chat: 'runMode.chat', download: 'runMode.download', sync_jobs: 'runMode.syncJobs', status: 'runMode.status' };
  const statusKeyMap = {
    running: ['runStatus.running', 'badge-warning'],
    completed: ['runStatus.completed', 'badge-success'],
    failed: ['runStatus.failed', 'badge-danger'],
    stopped: ['runStatus.stopped', 'badge-warning'],
    pending: ['runStatus.pending', '']
  };
  const [statusKey, cls] = statusKeyMap[status] || [null, ''];
  const statusLabel = statusKey ? tt(statusKey) : status;
  const modeLabel = modeKeyMap[mode] ? tt(modeKeyMap[mode]) : (mode || '');
  return `<span class="badge ${cls}">${escapeHtml(modeLabel)} ${escapeHtml(statusLabel)}</span>`;
}

function renderAdminOrg() {
  const depts = state.adminDepartments || [];
  const users = state.adminUsers || [];
  const hrAccounts = state.adminHrAccounts || [];
  const roleNames = { system_admin: tt('role.systemAdmin'), dept_admin: tt('role.deptAdmin'), hr: tt('role.hr') };
  const sys = isSysAdmin();

  let html = '';

  if (sys) {
    html += `
    <section>
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminOrg.dept.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminOrg.dept.title'))}</h3>
          </div>
          <button class="button-primary" onclick="showModal('dept-modal')">${escapeHtml(tt('adminOrg.dept.add'))}</button>
        </div>
        <table class="data-table">
          <thead><tr><th>${escapeHtml(tt('adminOrg.dept.colId'))}</th><th>${escapeHtml(tt('adminOrg.dept.colName'))}</th><th>${escapeHtml(tt('adminOrg.dept.colStatus'))}</th><th>${escapeHtml(tt('adminOrg.dept.colActions'))}</th></tr></thead>
          <tbody>
            ${depts.length === 0 ? `<tr><td colspan="4" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminOrg.dept.empty'))}</td></tr>` : ''}
            ${depts.map((d) => `<tr>
              <td>${d.id}</td><td>${d.name || ''}</td>
              <td><span class="badge ${d.status === 'active' ? 'badge-success' : 'badge-danger'}">${escapeHtml(d.status === 'active' ? tt('adminOrg.dept.statusActive') : tt('adminOrg.dept.statusInactive'))}</span></td>
              <td>
                <button class="btn-sm" onclick="editDept(${d.id}, '${(d.name || '').replace(/'/g, "\\'")}', '${d.status || 'active'}')">${escapeHtml(tt('adminOrg.dept.edit'))}</button>
                <button class="btn-sm" onclick="toggleDeptStatus(${d.id}, '${(d.name || '').replace(/'/g, "\\'")}', '${d.status || 'active'}')">${escapeHtml(d.status === 'active' ? tt('adminOrg.dept.disable') : tt('adminOrg.dept.enable'))}</button>
                <button class="btn-sm btn-danger" onclick="deleteDept(${d.id}, '${(d.name || '').replace(/'/g, "\\'")}')">${escapeHtml(tt('adminOrg.dept.delete'))}</button>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>`;
  }

  const canManageUsers = sys || isDeptAdmin();
  const colSpan = 6 + (sys ? 2 : 0) + (canManageUsers ? 1 : 0);
  html += `
    <section style="margin-top:16px">
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminOrg.user.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(sys ? tt('adminOrg.user.titleAll') : tt('adminOrg.user.titleDept'))}</h3>
            ${sys ? `<p class="card-subtitle">${escapeHtml(tt('adminOrg.user.subtitle'))}</p>` : ''}
          </div>
          ${canManageUsers ? `<button class="button-primary" onclick="showModal('user-modal')">${escapeHtml(tt('adminOrg.user.add'))}</button>` : ''}
        </div>
        <table class="data-table">
          <thead><tr><th>${escapeHtml(tt('adminOrg.user.colId'))}</th><th>${escapeHtml(tt('adminOrg.user.colName'))}</th><th>${escapeHtml(tt('adminOrg.user.colEmail'))}</th><th>${escapeHtml(tt('adminOrg.user.colRole'))}</th><th>${escapeHtml(tt('adminOrg.user.colDept'))}</th><th>${escapeHtml(tt('adminOrg.user.colStatus'))}</th>${sys ? `<th>${escapeHtml(tt('adminOrg.user.colExpires'))}</th><th>${escapeHtml(tt('adminOrg.user.colQuota'))}</th>` : ''}${canManageUsers ? `<th>${escapeHtml(tt('adminOrg.user.colActions'))}</th>` : ''}</tr></thead>
          <tbody>
            ${users.length === 0 ? `<tr><td colspan="${colSpan}" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminOrg.user.empty'))}</td></tr>` : ''}
            ${users.map((u) => {
              const isDeptAdmin = u.role === 'dept_admin';
              const hrCount = isDeptAdmin ? hrAccounts.filter((h) => String(h.department_id) === String(u.department_id)).length : 0;
              const expired = isDeptAdmin && u.expires_at && new Date(u.expires_at) < new Date();
              const expiryText = isDeptAdmin ? (u.expires_at ? new Date(u.expires_at).toLocaleDateString() : tt('adminOrg.user.expiryNever')) : '-';
              const expiryClass = isDeptAdmin ? (expired ? 'badge-danger' : 'badge-success') : '';
              const quotaText = isDeptAdmin ? `${hrCount}/${u.max_hr_accounts || tt('adminOrg.user.quotaUnlimited')}` : '-';
              return `<tr>
              <td>${u.id}</td><td>${u.name}</td><td>${u.email || '-'}</td>
              <td>${roleNames[u.role] || u.role}</td><td>${u.department_name || '-'}</td>
              <td><span class="badge ${u.status === 'active' ? 'badge-success' : 'badge-danger'}">${escapeHtml(u.status === 'active' ? tt('adminOrg.user.statusActive') : tt('adminOrg.user.statusInactive'))}</span></td>
              ${sys ? `<td>${expiryClass ? `<span class="badge ${expiryClass}">${escapeHtml(expiryText)}</span>` : escapeHtml(expiryText)}</td>
              <td>${escapeHtml(quotaText)}</td>` : ''}
              ${canManageUsers ? `<td>
                <button class="btn-sm" onclick='editUser(${JSON.stringify(u).replace(/'/g, "&#39;")})'>${escapeHtml(tt('adminOrg.user.edit'))}</button>
                <button class="btn-sm" onclick="toggleUserStatus(${u.id}, '${u.name.replace(/'/g, "\\'")}', '${u.status || 'active'}')">${escapeHtml(u.status === 'active' ? tt('adminOrg.user.disable') : tt('adminOrg.user.enable'))}</button>
                ${sys && isDeptAdmin ? `<button class="btn-sm" onclick='showLimitsModal(${JSON.stringify({ id: u.id, name: u.name, expires_at: u.expires_at, max_hr_accounts: u.max_hr_accounts }).replace(/'/g, "&#39;")})'>${escapeHtml(tt('adminOrg.user.quota'))}</button>` : ''}
                <button class="btn-sm" onclick="resetPassword(${u.id}, '${u.name.replace(/'/g, "\\'")}')">${escapeHtml(tt('adminOrg.user.resetPassword'))}</button>
                <button class="btn-sm btn-danger" onclick="deleteUser(${u.id}, '${u.name.replace(/'/g, "\\'")}')">${escapeHtml(tt('adminOrg.user.delete'))}</button>
              </td>` : ''}
            </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </section>
    <section style="margin-top:16px">
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminOrg.hr.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminOrg.hr.title'))}</h3>
            <p class="card-subtitle">${escapeHtml(tt('adminOrg.hr.subtitle'))}</p>
          </div>
          <button class="button-primary" onclick="showModal('hr-modal')">${escapeHtml(tt('adminOrg.hr.add'))}</button>
        </div>
        <table class="data-table">
          <thead><tr><th>${escapeHtml(tt('adminOrg.hr.colId'))}</th><th>${escapeHtml(tt('adminOrg.hr.colName'))}</th><th>${escapeHtml(tt('adminOrg.hr.colLogin'))}</th><th>${escapeHtml(tt('adminOrg.hr.colDept'))}</th><th>${escapeHtml(tt('adminOrg.hr.colNotes'))}</th><th>${escapeHtml(tt('adminOrg.hr.colStatus'))}</th><th>${escapeHtml(tt('adminOrg.hr.colActions'))}</th></tr></thead>
          <tbody>
            ${hrAccounts.length === 0 ? `<tr><td colspan="7" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminOrg.hr.empty'))}</td></tr>` : ''}
            ${hrAccounts.map((h) => `<tr>
              <td>${h.id}</td><td>${escapeHtml(h.name || '')}</td><td>${escapeHtml(h.user_email || '-')}</td><td>${escapeHtml(h.department_name || '-')}</td>
              <td title="${escapeHtml(h.notes || '')}">${h.notes ? escapeHtml(String(h.notes).slice(0, 30)) + (String(h.notes).length > 30 ? '…' : '') : '-'}</td>
              <td><span class="badge ${h.status === 'active' ? 'badge-success' : 'badge-danger'}">${escapeHtml(h.status === 'active' ? tt('adminOrg.hr.statusActive') : tt('adminOrg.hr.statusInactive'))}</span></td>
              <td>
                <button class="btn-sm" onclick='editHrAccount(${JSON.stringify(h).replace(/'/g, "&#39;")})'>${escapeHtml(tt('adminOrg.hr.edit'))}</button>
                <button class="btn-sm" onclick="toggleHrAccountStatus(${h.id}, '${(h.name || '').replace(/'/g, "\\'")}', '${h.status || 'active'}')">${escapeHtml(h.status === 'active' ? tt('adminOrg.hr.disable') : tt('adminOrg.hr.enable'))}</button>
                ${sys ? `<button class="btn-sm btn-danger" onclick="deleteHrAccount(${h.id}, '${(h.name || '').replace(/'/g, "\\'")}')">${escapeHtml(tt('adminOrg.hr.delete'))}</button>` : ''}
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>

  `;

  return html;
}

function renderSysAdminBossAndBrowser(bossAccounts, browserInstances, hrOptions, baOptions) {
  return `
    <section style="margin-top:16px">
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminRes.boss.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminRes.boss.title'))}</h3>
            <p class="card-subtitle">${escapeHtml(tt('adminRes.boss.subtitle'))}</p>
          </div>
          <button class="button-primary" onclick="showModal('ba-modal')">${escapeHtml(tt('adminRes.boss.add'))}</button>
        </div>
        <table class="data-table">
          <thead><tr><th>${escapeHtml(tt('adminRes.boss.colId'))}</th><th>${escapeHtml(tt('adminRes.boss.colLogin'))}</th><th>${escapeHtml(tt('adminRes.boss.colDisplay'))}</th><th>${escapeHtml(tt('adminRes.boss.colHr'))}</th><th>${escapeHtml(tt('adminRes.boss.colStatus'))}</th><th>${escapeHtml(tt('adminRes.boss.colActions'))}</th></tr></thead>
          <tbody>
            ${bossAccounts.length === 0 ? `<tr><td colspan="6" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminRes.boss.empty'))}</td></tr>` : ''}
            ${bossAccounts.map((b) => `<tr>
              <td>${b.id}</td><td>${b.boss_login_name || '-'}</td><td>${b.display_name || '-'}</td>
              <td>${b.hr_account_name || '-'}</td>
              <td><span class="badge ${b.status === 'active' ? 'badge-success' : 'badge-danger'}">${escapeHtml(b.status === 'active' ? tt('adminOrg.dept.statusActive') : tt('adminOrg.dept.statusInactive'))}</span></td>
              <td>
                <button class="btn-sm" onclick='editBossAccount(${JSON.stringify(b).replace(/'/g, "&#39;")})'>${escapeHtml(tt('adminRes.boss.edit'))}</button>
                <button class="btn-sm btn-danger" onclick="deleteBossAccount(${b.id})">${escapeHtml(tt('adminRes.boss.delete'))}</button>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>
    <section style="margin-top:16px">
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminRes.bi.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminRes.bi.title'))}</h3>
            <p class="card-subtitle">${escapeHtml(tt('adminRes.bi.subtitle'))}</p>
          </div>
          <button class="button-primary" onclick="showModal('bi-modal')">${escapeHtml(tt('adminRes.bi.add'))}</button>
        </div>
        <table class="data-table">
          <thead><tr><th>${escapeHtml(tt('adminRes.bi.colId'))}</th><th>${escapeHtml(tt('adminRes.bi.colName'))}</th><th>${escapeHtml(tt('adminRes.bi.colCdp'))}</th><th>${escapeHtml(tt('adminRes.bi.colBoss'))}</th><th>${escapeHtml(tt('adminRes.bi.colHr'))}</th><th>${escapeHtml(tt('adminRes.bi.colTunnel'))}</th><th>${escapeHtml(tt('adminRes.bi.colStatus'))}</th><th>${escapeHtml(tt('adminRes.bi.colActions'))}</th></tr></thead>
          <tbody>
            ${browserInstances.length === 0 ? `<tr><td colspan="8" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminRes.bi.empty'))}</td></tr>` : ''}
            ${browserInstances.map((bi) => {
              const statusCls = { idle: 'badge-success', busy: 'badge-warning', offline: 'badge-danger', disabled: 'badge-neutral', permanently_offline: 'badge-danger' }[bi.status] || '';
              const statusKeyMap = { idle: 'adminRes.bi.statusIdle', busy: 'adminRes.bi.statusBusy', offline: 'adminRes.bi.statusOffline', disabled: 'adminRes.bi.statusDisabled', permanently_offline: 'adminRes.bi.statusPermanentlyOffline' };
              const statusText = statusKeyMap[bi.status] ? tt(statusKeyMap[bi.status]) : bi.status;
              const tunnelCell = bi.tunnel_id
                ? `${bi.tunnel_name || ('#' + bi.tunnel_id)} <span class="badge ${bi.tunnel_status === 'online' ? 'badge-success' : ''}" style="font-size:11px">${escapeHtml(bi.tunnel_status === 'online' ? tt('adminRes.bi.tunnelOnline') : tt('adminRes.bi.tunnelOffline'))}</span>`
                : `<span style="color:var(--text-muted,#999)">${escapeHtml(tt('adminRes.bi.tunnelNotBound'))}</span>`;
              const authPaused = bi.boss_auth_state && bi.boss_auth_state !== 'active';
              const authKeyMap = { login_required: 'adminRes.bi.authLoginRequired', verifying: 'adminRes.bi.authVerifying', unknown: 'adminRes.bi.authUnknown' };
              const authLabel = authKeyMap[bi.boss_auth_state] ? tt(authKeyMap[bi.boss_auth_state]) : bi.boss_auth_state;
              const authPill = authPaused
                ? `<div style="margin-top:4px"><span class="badge badge-danger" style="font-size:11px">${escapeHtml(authLabel)}</span></div>`
                : '';
              const recoverBtn = authPaused && bi.boss_account_id
                ? `<button class="btn-sm" style="background:#fee2e2;color:#b91c1c;border-color:#fecaca" onclick="clearBossAuthState(${bi.boss_account_id})">${escapeHtml(tt('adminRes.bi.markRecovered'))}</button>`
                : '';
              return `<tr>
                <td>${bi.id}</td><td>${bi.instance_name || '-'}</td>
                <td><code style="font-size:12px">${bi.cdp_endpoint}</code></td>
                <td>${bi.boss_display_name || bi.boss_login_name || '-'}</td>
                <td>${bi.hr_account_name || '-'}</td>
                <td>${tunnelCell}</td>
                <td><span class="badge ${statusCls}">${escapeHtml(statusText)}</span>${authPill}</td>
                <td>
                  ${recoverBtn}
                  <button class="btn-sm" onclick='editBrowserInstance(${JSON.stringify(bi).replace(/'/g, "&#39;")})'>${escapeHtml(tt('adminRes.bi.edit'))}</button>
                  <button class="btn-sm" onclick="checkBrowserInstance(${bi.id})">${escapeHtml(tt('adminRes.bi.check'))}</button>
                  <button class="btn-sm" onclick="openLiveView(${bi.id})">${escapeHtml(tt('adminRes.bi.openConsole'))}</button>
                  <button class="btn-sm btn-danger" onclick="deleteBrowserInstance(${bi.id})">${escapeHtml(tt('adminRes.bi.delete'))}</button>
                </td>
              </tr>`;
            }).join('')}
          </tbody>
        </table>
      </div>
    </section>

    ${renderAdminTunnelsSection()}
  `;
}

function renderAdminTunnelsSection() {
  const tunnels = state.adminTunnels || [];
  return `
    <section style="margin-top:16px">
      <div class="table-card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('adminRes.tunnel.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('adminRes.tunnel.title'))}</h3>
            <p class="card-subtitle">${escapeHtml(tt('adminRes.tunnel.subtitle'))}</p>
          </div>
          <button class="button-primary" onclick="openTunnelCreateDialog()">${escapeHtml(tt('adminRes.tunnel.add'))}</button>
        </div>
        <table class="data-table">
          <thead><tr><th>${escapeHtml(tt('adminRes.tunnel.colId'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colName'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colDept'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colEnabled'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colConn'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colEgress'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colBound'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colHeartbeat'))}</th><th>${escapeHtml(tt('adminRes.tunnel.colActions'))}</th></tr></thead>
          <tbody>
            ${tunnels.length === 0 ? `<tr><td colspan="9" style="text-align:center;color:var(--text-muted,#999)">${escapeHtml(tt('adminRes.tunnel.empty'))}</td></tr>` : ''}
            ${tunnels.map((t) => `<tr>
              <td>${t.id}</td>
              <td>${t.name || '-'}</td>
              <td>${t.departmentName || '-'}</td>
              <td><span class="badge ${t.enabled ? 'badge-success' : ''}">${escapeHtml(t.enabled ? tt('adminRes.tunnel.enabled') : tt('adminRes.tunnel.notEnabled'))}</span></td>
              <td><span class="badge ${t.connected ? 'badge-success' : 'badge-danger'}">${escapeHtml(t.connected ? tt('adminRes.tunnel.online') : tt('adminRes.tunnel.offline'))}</span></td>
              <td><code style="font-size:12px">${t.egressIp || '-'}</code></td>
              <td>${t.boundBrowserCount || 0}</td>
              <td style="font-size:12px;color:#666">${t.lastSeenAt ? new Date(t.lastSeenAt).toLocaleString() : '-'}</td>
              <td>
                <button class="btn-sm" onclick="openTunnelPanel(${t.id})">${escapeHtml(tt('adminRes.tunnel.detail'))}</button>
                ${t.enabled
                  ? `<button class="btn-sm" onclick="toggleTunnel(${t.id}, false)">${escapeHtml(tt('adminRes.tunnel.disable'))}</button>`
                  : `<button class="btn-sm" onclick="toggleTunnel(${t.id}, true)">${escapeHtml(tt('adminRes.tunnel.enable'))}</button>`}
                <button class="btn-sm btn-danger" onclick="deleteTunnel(${t.id})">${escapeHtml(tt('adminRes.tunnel.delete'))}</button>
              </td>
            </tr>`).join('')}
          </tbody>
        </table>
      </div>
    </section>
  `;
}

function renderAdminResources() {
  const hrAccounts = state.adminHrAccounts || [];
  const bossAccounts = state.adminBossAccounts || [];
  const browserInstances = state.adminBrowserInstances || [];
  const hrOptions = hrAccounts.filter((h) => h.status === 'active').map((h) => `<option value="${h.id}">${h.name}</option>`).join('');
  const baOptions = bossAccounts.filter((b) => b.status === 'active').map((b) => `<option value="${b.id}">${b.display_name || b.boss_login_name || 'BOSS#' + b.id}</option>`).join('');

  return renderSysAdminBossAndBrowser(bossAccounts, browserInstances, hrOptions, baOptions);
}

function renderLegacyModalShell(id, content) {
  return `
    <div id="${id}" class="modal-overlay" style="display:${state.adminModalOpenId === id ? 'flex' : 'none'}" onclick="if(event.target===this)closeModal('${id}')">
      <div class="modal-content">
        ${content}
      </div>
    </div>
  `;
}

function renderAdminModalTitle(id, title) {
  return `<h3 id="${id}">${escapeHtml(title)}</h3>`;
}

function renderAdminModalActions(modalId) {
  return `
    <div class="modal-actions">
      <button type="button" class="button-secondary" onclick="closeModal('${modalId}')">${escapeHtml(tt('adminModal.cancel'))}</button>
      <button type="submit" class="button-primary">${escapeHtml(tt('adminModal.confirm'))}</button>
    </div>
  `;
}

function renderAdminTextInput({
  label,
  id,
  value = '',
  modalKey,
  field,
  type = 'text',
  placeholder = '',
  required = false,
  minlength = '',
  disabled = false
} = {}) {
  return `
    <div class="form-group">
      <label>${label}</label>
      <input
        type="${type}"
        id="${id}"
        ${required ? 'required' : ''}
        ${minlength ? `minlength="${minlength}"` : ''}
        ${disabled ? 'disabled' : ''}
        placeholder="${escapeHtml(placeholder)}"
        value="${escapeHtml(value)}"
        oninput="updateAdminModalField('${modalKey}', '${field}', this.value)"
      >
    </div>
  `;
}

function renderAdminSelect({
  label,
  id,
  value = '',
  modalKey,
  field,
  optionsHtml = '',
  required = false,
  disabled = false,
  changeHandler = '',
  extraAttrs = ''
} = {}) {
  const onchange = changeHandler || `updateAdminModalField('${modalKey}', '${field}', this.value)`;
  return `
    <div class="form-group">
      <label>${label}</label>
      <select
        id="${id}"
        ${required ? 'required' : ''}
        ${disabled ? 'disabled' : ''}
        ${extraAttrs}
        onchange="${onchange}"
      >${optionsHtml}</select>
    </div>
  `;
}

function getNextBrowserInstancePort() {
  const usedPorts = (state.adminBrowserInstances || []).map((b) => b.debug_port || 0);
  return Math.max(9222, ...usedPorts) + 1;
}

function updateAdminModalForm(modalKey, updates = {}) {
  state.adminModalForms[modalKey] = {
    ...state.adminModalForms[modalKey],
    ...updates
  };
}

function updateAdminModalField(modalKey, field, value) {
  if (!state.adminModalForms[modalKey]) {
    return;
  }
  state.adminModalForms[modalKey][field] = value;
}

function openExistingAdminModal(id) {
  state.adminModalOpenId = id;
  render();
}

function renderAdminOrgModals() {
  const depts = state.adminDepartments || [];
  const users = state.adminUsers || [];
  const deptOptions = depts.filter((d) => d.status === 'active').map((d) => `<option value="${d.id}">${d.name}</option>`).join('');
  const sys = isSysAdmin();
  const deptForm = state.adminModalForms.dept;
  const userForm = state.adminModalForms.user;
  const hrForm = state.adminModalForms.hr;
  const limitsForm = state.adminModalForms.limits;
  const modalHtml = [];

  if (sys) {
    modalHtml.push(renderLegacyModalShell('dept-modal', `
      ${renderAdminModalTitle('dept-modal-title', deptForm.title)}
      <form onsubmit="return submitDept(event)">
        <input type="hidden" id="dept-edit-id" value="${escapeHtml(deptForm.editId)}">
        ${renderAdminTextInput({ label: tt('adminModal.dept.nameLabel'), id: 'dept-name', required: true, placeholder: tt('adminModal.dept.namePlaceholder'), value: deptForm.name, modalKey: 'dept', field: 'name' })}
        <div class="form-group" id="dept-status-group" style="display:${deptForm.showStatus ? '' : 'none'}">
          <label>${escapeHtml(tt('adminModal.dept.statusLabel'))}</label>
          <select id="dept-status" onchange="updateAdminModalField('dept', 'status', this.value)"><option value="active" ${deptForm.status === 'active' ? 'selected' : ''}>${escapeHtml(tt('adminModal.dept.statusActive'))}</option><option value="inactive" ${deptForm.status === 'inactive' ? 'selected' : ''}>${escapeHtml(tt('adminModal.dept.statusInactive'))}</option></select>
        </div>
        ${renderAdminModalActions('dept-modal')}
      </form>
    `));
  }

  // user-modal 对系统管理员与部门管理员都需要渲染：
  // 部门管理员能在本部门内新增/编辑用户，但角色与部门选项受限。
  if (sys || isDeptAdmin()) {
    const deptAdminOnly = !sys && isDeptAdmin();
    const roleOptionsHtml = deptAdminOnly
      // 部门管理员只能创建/管理普通 HR
      ? `<option value="hr" ${userForm.role === 'hr' ? 'selected' : ''}>${escapeHtml(tt('adminModal.user.roleHr'))}</option>`
      : `<option value="hr" ${userForm.role === 'hr' ? 'selected' : ''}>${escapeHtml(tt('adminModal.user.roleHr'))}</option><option value="dept_admin" ${userForm.role === 'dept_admin' ? 'selected' : ''}>${escapeHtml(tt('adminModal.user.roleDeptAdmin'))}</option>`;
    const myDeptId = state.currentUser?.departmentId;
    const deptOptionsForUser = deptAdminOnly
      // 部门管理员只能在本部门下挂用户
      ? `${depts.filter((d) => String(d.id) === String(myDeptId)).map((d) => `<option value="${d.id}" selected>${d.name}</option>`).join('')}`
      : `<option value="">${escapeHtml(tt('adminModal.user.deptUnassigned'))}</option>${depts.filter((d) => d.status === 'active').map((d) => `<option value="${d.id}" ${String(userForm.departmentId) === String(d.id) ? 'selected' : ''}>${d.name}</option>`).join('')}`;
    modalHtml.push(renderLegacyModalShell('user-modal', `
      ${renderAdminModalTitle('user-modal-title', userForm.title)}
      <form onsubmit="return submitUser(event)">
        <input type="hidden" id="user-edit-id" value="${escapeHtml(userForm.editId)}">
        ${renderAdminTextInput({ label: tt('adminModal.user.nameLabel'), id: 'user-name', required: true, placeholder: tt('adminModal.user.namePlaceholder'), value: userForm.name, modalKey: 'user', field: 'name' })}
        ${renderAdminTextInput({ label: tt('adminModal.user.emailLabel'), id: 'user-email', type: 'email', required: true, placeholder: tt('adminModal.user.emailPlaceholder'), value: userForm.email, modalKey: 'user', field: 'email' })}
        ${renderAdminTextInput({ label: tt('adminModal.user.phoneLabel'), id: 'user-phone', placeholder: tt('adminModal.user.phonePlaceholder'), value: userForm.phone, modalKey: 'user', field: 'phone' })}
        ${renderAdminSelect({
          label: tt('adminModal.user.roleLabel'),
          id: 'user-role',
          value: userForm.role,
          modalKey: 'user',
          field: 'role',
          optionsHtml: roleOptionsHtml
        })}
        ${renderAdminSelect({
          label: tt('adminModal.user.deptLabel'),
          id: 'user-dept',
          value: userForm.departmentId,
          modalKey: 'user',
          field: 'departmentId',
          optionsHtml: deptOptionsForUser,
          disabled: deptAdminOnly
        })}
        <div class="form-group" id="user-password-group" style="display:${userForm.showPassword ? '' : 'none'}"><label>${escapeHtml(tt('adminModal.user.passwordLabel'))}</label><input type="password" id="user-password" placeholder="${escapeHtml(tt('adminModal.user.passwordPlaceholder'))}" minlength="6" value="${escapeHtml(userForm.password)}" oninput="updateAdminModalField('user', 'password', this.value)"></div>
        <div class="form-group" id="user-status-group" style="display:${userForm.showStatus ? '' : 'none'}">
          <label>${escapeHtml(tt('adminModal.user.statusLabel'))}</label>
          <select id="user-status" onchange="updateAdminModalField('user', 'status', this.value)"><option value="active" ${userForm.status === 'active' ? 'selected' : ''}>${escapeHtml(tt('adminModal.user.statusActive'))}</option><option value="inactive" ${userForm.status === 'inactive' ? 'selected' : ''}>${escapeHtml(tt('adminModal.user.statusInactive'))}</option></select>
        </div>
        ${renderAdminModalActions('user-modal')}
      </form>
    `));
  }

  modalHtml.push(renderLegacyModalShell('hr-modal', `
    ${renderAdminModalTitle('hr-modal-title', hrForm.title)}
    <form onsubmit="return submitHrAccount(event)">
      <input type="hidden" id="hr-edit-id" value="${escapeHtml(hrForm.editId)}">
      ${renderAdminTextInput({ label: tt('adminModal.hr.nameLabel'), id: 'hr-name', required: true, placeholder: tt('adminModal.hr.namePlaceholder'), value: hrForm.name, modalKey: 'hr', field: 'name' })}
      ${renderAdminSelect({
        label: tt('adminModal.hr.userLabel'),
        id: 'hr-user-id',
        value: hrForm.userId,
        modalKey: 'hr',
        field: 'userId',
        required: true,
        optionsHtml: `<option value="">${escapeHtml(tt('adminModal.hr.userPlaceholder'))}</option>${users.filter((u) => u.role === 'hr' && u.status === 'active').map((u) => `<option value="${u.id}" ${String(hrForm.userId) === String(u.id) ? 'selected' : ''}>${u.name} (${u.email})</option>`).join('')}`
      })}
      ${renderAdminSelect({
        label: tt('adminModal.hr.deptLabel'),
        id: 'hr-dept',
        value: hrForm.departmentId,
        modalKey: 'hr',
        field: 'departmentId',
        optionsHtml: `<option value="">${escapeHtml(tt('adminModal.hr.deptUnassigned'))}</option>${depts.filter((d) => d.status === 'active').map((d) => `<option value="${d.id}" ${String(hrForm.departmentId) === String(d.id) ? 'selected' : ''}>${d.name}</option>`).join('')}`
      })}
      ${renderAdminTextInput({ label: tt('adminModal.hr.notesLabel'), id: 'hr-notes', placeholder: tt('adminModal.hr.notesPlaceholder'), value: hrForm.notes, modalKey: 'hr', field: 'notes' })}
      <div class="form-group" id="hr-status-group" style="display:${hrForm.showStatus ? '' : 'none'}">
        <label>${escapeHtml(tt('adminModal.hr.statusLabel'))}</label>
        <select id="hr-status" onchange="updateAdminModalField('hr', 'status', this.value)"><option value="active" ${hrForm.status === 'active' ? 'selected' : ''}>${escapeHtml(tt('adminModal.hr.statusActive'))}</option><option value="inactive" ${hrForm.status === 'inactive' ? 'selected' : ''}>${escapeHtml(tt('adminModal.hr.statusInactive'))}</option></select>
      </div>
      ${renderAdminModalActions('hr-modal')}
    </form>
  `));

  modalHtml.push(renderLegacyModalShell('limits-modal', `
    ${renderAdminModalTitle('limits-modal-title', limitsForm.title)}
    <form onsubmit="return submitLimits(event)">
      <input type="hidden" id="limits-user-id" value="${escapeHtml(limitsForm.userId)}">
      ${renderAdminTextInput({ label: tt('adminModal.limits.expiresLabel'), id: 'limits-expires-at', type: 'date', value: limitsForm.expiresAt, modalKey: 'limits', field: 'expiresAt' })}
      <div class="form-group"><label>${escapeHtml(tt('adminModal.limits.maxHrLabel'))}</label><input type="number" id="limits-max-hr" min="0" value="${escapeHtml(limitsForm.maxHrAccounts)}" oninput="updateAdminModalField('limits', 'maxHrAccounts', Number(this.value) || 0)"></div>
      ${renderAdminModalActions('limits-modal')}
    </form>
  `));

  return modalHtml.join('');
}

function renderAdminResourceModals() {
  const hrAccounts = state.adminHrAccounts || [];
  const bossAccounts = state.adminBossAccounts || [];
  const baForm = state.adminModalForms.ba;
  const biForm = state.adminModalForms.bi;

  return [
    renderLegacyModalShell('ba-modal', `
      ${renderAdminModalTitle('ba-modal-title', baForm.title)}
      <form onsubmit="return submitBossAccount(event)">
        <input type="hidden" id="ba-edit-id" value="${escapeHtml(baForm.editId)}">
        ${renderAdminSelect({
          label: tt('adminModal.boss.hrLabel'),
          id: 'ba-hr',
          value: baForm.hrAccountId,
          modalKey: 'ba',
          field: 'hrAccountId',
          required: true,
          disabled: baForm.hrDisabled,
          optionsHtml: `<option value="">${escapeHtml(tt('adminModal.boss.hrPlaceholder'))}</option>${hrAccounts.filter((h) => h.status === 'active').map((h) => `<option value="${h.id}" ${String(baForm.hrAccountId) === String(h.id) ? 'selected' : ''}>${h.name}</option>`).join('')}`
        })}
        ${renderAdminTextInput({ label: tt('adminModal.boss.loginLabel'), id: 'ba-login', placeholder: tt('adminModal.boss.loginPlaceholder'), value: baForm.bossLoginName, modalKey: 'ba', field: 'bossLoginName' })}
        ${renderAdminTextInput({ label: tt('adminModal.boss.displayLabel'), id: 'ba-display', placeholder: tt('adminModal.boss.displayPlaceholder'), value: baForm.displayName, modalKey: 'ba', field: 'displayName' })}
        <div class="form-group" id="ba-status-group" style="display:${baForm.showStatus ? '' : 'none'}">
          <label>${escapeHtml(tt('adminModal.boss.statusLabel'))}</label>
          <select id="ba-status" onchange="updateAdminModalField('ba', 'status', this.value)"><option value="active" ${baForm.status === 'active' ? 'selected' : ''}>${escapeHtml(tt('adminModal.boss.statusActive'))}</option><option value="inactive" ${baForm.status === 'inactive' ? 'selected' : ''}>${escapeHtml(tt('adminModal.boss.statusInactive'))}</option></select>
        </div>
        ${renderAdminModalActions('ba-modal')}
      </form>
    `),
    renderLegacyModalShell('bi-modal', `
      ${renderAdminModalTitle('bi-modal-title', biForm.title)}
      <form onsubmit="return submitBrowserInstance(event)">
        <input type="hidden" id="bi-edit-id" value="${escapeHtml(biForm.editId)}">
        ${renderAdminSelect({
          label: tt('adminModal.bi.bossLabel'),
          id: 'bi-ba',
          value: biForm.bossAccountId,
          modalKey: 'bi',
          field: 'bossAccountId',
          required: true,
          disabled: biForm.bossDisabled,
          changeHandler: `onBiAccountChange(this.value)`,
          optionsHtml: bossAccounts.filter((b) => b.status === 'active').length
            ? `<option value="">${escapeHtml(tt('adminModal.bi.bossPlaceholder'))}</option>` + bossAccounts.filter((b) => b.status === 'active').map((b) => `<option value="${b.id}" ${String(biForm.bossAccountId) === String(b.id) ? 'selected' : ''}>${b.display_name || b.boss_login_name || 'BOSS#' + b.id}</option>`).join('')
            : `<option value="">${escapeHtml(tt('adminModal.bi.bossNoOptions'))}</option>`
        })}
        ${renderAdminTextInput({ label: tt('adminModal.bi.nameLabel'), id: 'bi-name', placeholder: tt('adminModal.bi.namePlaceholder'), value: biForm.instanceName, modalKey: 'bi', field: 'instanceName' })}
        <p class="form-hint" style="margin-top:-4px">${escapeHtml(tt('adminModal.bi.autoHint'))}</p>
        ${renderAdminTextInput({ label: tt('adminModal.bi.cdpLabel'), id: 'bi-cdp', required: true, placeholder: 'http://127.0.0.1:9222', value: biForm.cdpEndpoint, modalKey: 'bi', field: 'cdpEndpoint', disabled: true })}
        ${renderAdminTextInput({ label: tt('adminModal.bi.userdataLabel'), id: 'bi-userdata', required: true, placeholder: '/path/to/chrome-profile', value: biForm.userDataDir, modalKey: 'bi', field: 'userDataDir', disabled: true })}
        ${renderAdminTextInput({ label: tt('adminModal.bi.downloadLabel'), id: 'bi-download', required: true, placeholder: '/path/to/downloads', value: biForm.downloadDir, modalKey: 'bi', field: 'downloadDir', disabled: true })}
        ${renderAdminTextInput({ label: tt('adminModal.bi.portLabel'), id: 'bi-port', type: 'number', placeholder: '9222', value: biForm.debugPort, modalKey: 'bi', field: 'debugPort', disabled: true })}
        ${renderAdminTextInput({ label: tt('adminModal.bi.hostLabel'), id: 'bi-host', placeholder: '127.0.0.1', value: biForm.host, modalKey: 'bi', field: 'host', disabled: true })}
        ${renderAdminSelect({
          label: tt('adminModal.bi.tunnelLabel'),
          id: 'bi-tunnel',
          value: biForm.tunnelId || '',
          modalKey: 'bi',
          field: 'tunnelId',
          optionsHtml: `<option value="">${escapeHtml(tt('adminModal.bi.tunnelNone'))}</option>` + (state.adminTunnels || []).map((t) => `<option value="${t.id}" ${String(biForm.tunnelId) === String(t.id) ? 'selected' : ''}>${t.name}${t.enabled ? '' : escapeHtml(tt('adminModal.bi.tunnelDisabled'))}</option>`).join('')
        })}
        <div class="form-group" id="bi-status-group" style="display:${biForm.showStatus ? '' : 'none'}">
          <label>${escapeHtml(tt('adminModal.bi.statusLabel'))}</label>
          <select id="bi-status" onchange="updateAdminModalField('bi', 'status', this.value)"><option value="idle" ${biForm.status === 'idle' ? 'selected' : ''}>${escapeHtml(tt('adminModal.bi.statusIdle'))}</option><option value="offline" ${biForm.status === 'offline' ? 'selected' : ''}>${escapeHtml(tt('adminModal.bi.statusOffline'))}</option></select>
        </div>
        ${renderAdminModalActions('bi-modal')}
      </form>
    `)
  ].join('');
}

function showLimitsModal(u) {
  updateAdminModalForm('limits', {
    userId: String(u.id),
    title: tt('adminModal.limits.titleEdit', { name: u.name }),
    expiresAt: u.expires_at ? u.expires_at.split('T')[0] : '',
    maxHrAccounts: u.max_hr_accounts || 0
  });
  openExistingAdminModal('limits-modal');
}

async function submitLimits(e) {
  e.preventDefault();
  const { userId, expiresAt, maxHrAccounts } = state.adminModalForms.limits;
  try {
    await fetchJson('/api/admin/users/' + userId + '/limits', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ expiresAt: expiresAt || null, maxHrAccounts: Number(maxHrAccounts) || 0 })
    });
    closeModal('limits-modal');
    await loadData();
  } catch (err) { alert(err.message); }
  return false;
}

function showModal(id) {
  if (id === 'dept-modal') {
    updateAdminModalForm('dept', createDeptAdminModalForm());
  }
  if (id === 'user-modal') {
    const init = createUserAdminModalForm();
    // dept_admin 新建用户时预填自己的部门，配合 select 的禁用状态保证落库的 departmentId 一致
    if (!isSysAdmin() && isDeptAdmin() && state.currentUser?.departmentId) {
      init.departmentId = state.currentUser.departmentId;
    }
    updateAdminModalForm('user', init);
  }
  if (id === 'hr-modal') {
    updateAdminModalForm('hr', createHrAdminModalForm());
  }
  if (id === 'limits-modal') {
    updateAdminModalForm('limits', createLimitsAdminModalForm());
  }
  if (id === 'ba-modal') {
    updateAdminModalForm('ba', createBossAccountAdminModalForm());
  }
  if (id === 'bi-modal') {
    updateAdminModalForm('bi', createBrowserInstanceAdminModalForm(getNextBrowserInstancePort(), state.adminBrowserBindingHost));
  }
  openExistingAdminModal(id);
}

function closeModal(id) {
  if (!id || state.adminModalOpenId === id) {
    state.adminModalOpenId = '';
    render();
  }
}

async function submitDept(e) {
  e.preventDefault();
  const { editId: id, name, status } = state.adminModalForms.dept;
  const safeName = name.trim();
  if (!safeName) return false;
  try {
    if (id) {
      await fetchJson('/api/admin/departments/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: safeName, status })
      });
    } else {
      await fetchJson('/api/admin/departments', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: safeName })
      });
    }
    closeModal('dept-modal');
    await loadData();
  } catch (err) { alert(err.message); }
  return false;
}

function editDept(id, name, status) {
  updateAdminModalForm('dept', {
    editId: String(id),
    title: tt('admin.dept.modalEdit'),
    name,
    status: status || 'active',
    showStatus: true
  });
  openExistingAdminModal('dept-modal');
}

async function deleteDept(id, name) {
  if (!confirm(tt('confirm.dept.delete', { name }))) return;
  try {
    await fetchJson('/api/admin/departments/' + id, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function toggleDeptStatus(id, name, currentStatus) {
  const next = currentStatus === 'active' ? 'inactive' : 'active';
  const verb = next === 'active' ? tt('verb.enable') : tt('verb.disable');
  if (!confirm(tt('confirm.dept.toggle', { verb, name }))) return;
  try {
    await fetchJson('/api/admin/departments/' + id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next })
    });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function toggleUserStatus(id, name, currentStatus) {
  const next = currentStatus === 'active' ? 'inactive' : 'active';
  const verb = next === 'active' ? tt('verb.enable') : tt('verb.disable');
  if (!confirm(tt('confirm.user.toggle', { verb, name }))) return;
  try {
    await fetchJson('/api/admin/users/' + id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next })
    });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function toggleHrAccountStatus(id, name, currentStatus) {
  const next = currentStatus === 'active' ? 'inactive' : 'active';
  const verb = next === 'active' ? tt('verb.enable') : tt('verb.disable');
  const verb_lower = verb.toLowerCase();
  if (!confirm(tt('confirm.hr.toggle', { verb, verb_lower, name }))) return;
  try {
    await fetchJson('/api/admin/hr-accounts/' + id, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: next })
    });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function submitUser(e) {
  e.preventDefault();
  const {
    editId: id,
    name,
    email,
    phone,
    role,
    departmentId,
    password,
    status
  } = state.adminModalForms.user;
  const safeName = name.trim();
  const safeEmail = email.trim();
  const safePhone = phone.trim();
  if (!safeName || !safeEmail) return false;
  try {
    if (id) {
      await fetchJson('/api/admin/users/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: safeName, email: safeEmail, phone: safePhone || null, role, departmentId: departmentId || null, status })
      });
    } else {
      if (!password || password.length < 6) { alert(tt('validation.password.tooShort')); return false; }
      await fetchJson('/api/admin/users', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: safeName, email: safeEmail, phone: safePhone || null, password, role, departmentId: departmentId || null })
      });
    }
    closeModal('user-modal');
    await loadData();
  } catch (err) { alert(err.message); }
  return false;
}

function editUser(u) {
  updateAdminModalForm('user', {
    editId: String(u.id),
    title: tt('admin.user.modalEdit'),
    name: u.name || '',
    email: u.email || '',
    phone: u.phone || '',
    role: u.role || 'hr',
    departmentId: u.department_id || '',
    password: '',
    status: u.status || 'active',
    showPassword: false,
    showStatus: true
  });
  openExistingAdminModal('user-modal');
}

async function resetPassword(userId, name) {
  const pw = prompt(tt('prompt.password.reset', { name }));
  if (!pw) return;
  if (pw.length < 6) { alert(tt('validation.password.tooShort')); return; }
  try {
    await fetchJson('/api/admin/users/' + userId + '/reset-password', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: pw })
    });
    alert(tt('toast.password.reset'));
  } catch (err) { alert(err.message); }
}

async function deleteUser(id, name) {
  if (!confirm(tt('confirm.user.delete', { name }))) return;
  try {
    await fetchJson('/api/admin/users/' + id, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function submitHrAccount(e) {
  e.preventDefault();
  const { editId: id, name, userId, departmentId, notes, status } = state.adminModalForms.hr;
  const safeName = name.trim();
  const safeNotes = notes.trim();
  if (!safeName || !userId) return false;
  try {
    if (id) {
      await fetchJson('/api/admin/hr-accounts/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: safeName,
          status,
          notes: safeNotes || null,
          userId: userId || null,
          departmentId: departmentId || null
        })
      });
    } else {
      await fetchJson('/api/admin/hr-accounts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ userId, departmentId: departmentId || null, name: safeName, notes: safeNotes || null })
      });
    }
    closeModal('hr-modal');
    await loadData();
  } catch (err) { alert(err.message); }
  return false;
}

function editHrAccount(h) {
  updateAdminModalForm('hr', {
    editId: String(h.id),
    title: tt('admin.hr.modalEdit'),
    name: h.name || '',
    userId: h.user_id || '',
    departmentId: h.department_id || '',
    notes: h.notes || '',
    status: h.status || 'active',
    showStatus: true
  });
  openExistingAdminModal('hr-modal');
}

async function deleteHrAccount(id, name) {
  if (!confirm(tt('confirm.hr.delete', { name }))) return;
  try {
    await fetchJson('/api/admin/hr-accounts/' + id, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function submitBossAccount(e) {
  e.preventDefault();
  const { editId: id, hrAccountId, bossLoginName, displayName, status } = state.adminModalForms.ba;
  const safeBossLoginName = bossLoginName.trim();
  const safeDisplayName = displayName.trim();
  try {
    if (id) {
      await fetchJson('/api/admin/boss-accounts/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bossLoginName: safeBossLoginName, displayName: safeDisplayName, status })
      });
    } else {
      await fetchJson('/api/admin/boss-accounts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ hrAccountId, bossLoginName: safeBossLoginName, displayName: safeDisplayName })
      });
    }
    closeModal('ba-modal');
    await loadData();
  } catch (err) { alert(err.message); }
  return false;
}

function editBossAccount(b) {
  updateAdminModalForm('ba', {
    editId: String(b.id),
    title: tt('admin.bossAccount.modalEdit'),
    hrAccountId: b.hr_account_id || '',
    bossLoginName: b.boss_login_name || '',
    displayName: b.display_name || '',
    status: b.status || 'active',
    hrDisabled: true,
    showStatus: true
  });
  openExistingAdminModal('ba-modal');
}

async function deleteBossAccount(id) {
  if (!confirm(tt('confirm.boss.delete'))) return;
  try {
    await fetchJson('/api/admin/boss-accounts/' + id, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}

function onBiAccountChange(baId) {
  if (state.adminModalForms.bi.editId) return;
  const ba = (state.adminBossAccounts || []).find((b) => String(b.id) === String(baId));
  updateAdminModalField('bi', 'bossAccountId', baId || '');
  if (!ba) {
    render();
    return;
  }
  const label = ba.display_name || ba.boss_login_name || '';
  const key = (ba.boss_login_name || '').replace(/^boss_/, '') || 'account' + ba.id;
  const port = state.adminModalForms.bi.debugPort || '9222';
  const host = state.adminBrowserBindingHost || '127.0.0.1';
  updateAdminModalForm('bi', {
    bossAccountId: baId || '',
    instanceName: 'Chrome-' + label.replace(/BOSS$/, '').trim(),
    userDataDir: '~/.chrome-boss-profiles/' + key,
    downloadDir: '~/.chrome-boss-downloads/' + key,
    cdpEndpoint: 'http://' + host + ':' + port,
    host
  });
  render();
}

async function submitBrowserInstance(e) {
  e.preventDefault();
  const {
    editId: id,
    bossAccountId,
    instanceName,
    status,
    tunnelId
  } = state.adminModalForms.bi;
  const safeInstanceName = instanceName.trim();
  const safeTunnelId = tunnelId ? Number(tunnelId) : null;
  try {
    if (id) {
      await fetchJson('/api/admin/browser-instances/' + id, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceName: safeInstanceName, status, tunnelId: safeTunnelId })
      });
    } else {
      await fetchJson('/api/admin/browser-instances', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ bossAccountId, instanceName: safeInstanceName, tunnelId: safeTunnelId })
      });
    }
    closeModal('bi-modal');
    await loadData();
  } catch (err) { alert(err.message); }
  return false;
}

function editBrowserInstance(bi) {
  updateAdminModalForm('bi', {
    editId: String(bi.id),
    title: tt('admin.browserInstance.modalEdit'),
    bossAccountId: bi.boss_account_id || '',
    instanceName: bi.instance_name || '',
    cdpEndpoint: bi.cdp_endpoint || '',
    userDataDir: bi.user_data_dir || '',
    downloadDir: bi.download_dir || '',
    debugPort: bi.debug_port || '',
    host: bi.host || 'localhost',
    status: bi.status || 'idle',
    tunnelId: bi.tunnel_id || '',
    bossDisabled: true,
    showStatus: true
  });
  openExistingAdminModal('bi-modal');
}

async function checkBrowserInstance(id) {
  try {
    const result = await fetchJson('/api/admin/browser-instances/' + id + '/check', { method: 'POST' });
    if (result.ok) {
      alert(tt('toast.bi.online', { name: result.browser }));
    } else {
      alert(tt('toast.bi.offline', { message: result.message }));
    }
    await loadData();
  } catch (err) { alert(err.message); }
}

async function deleteBrowserInstance(id) {
  if (!confirm(tt('confirm.bi.delete'))) return;
  try {
    await fetchJson('/api/admin/browser-instances/' + id, { method: 'DELETE' });
    await loadData();
  } catch (err) { alert(err.message); }
}

// 解除 BOSS 账号自动停摆状态：HR 已经重新登录 / 完成验证后由管理员点击。
// 后端会清除 boss_account_auth_state 行并触发一次 catch-up 派单。
async function clearBossAuthState(bossAccountId) {
  if (!bossAccountId) return;
  if (!confirm(tt('confirm.boss.recoverAuth'))) return;
  try {
    await fetchJson(`/api/admin/boss-accounts/${bossAccountId}/auth-state/clear`, { method: 'POST' });
    await loadData();
  } catch (err) { alert(err.message); }
}

async function openTunnelCreateDialog() {
  const name = prompt(tt('prompt.tunnel.namePlaceholder'));
  if (!name || !name.trim()) return;
  try {
    await fetchJson('/api/admin/tunnels', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim() })
    });
    await loadData();
  } catch (err) { alert(tt('toast.tunnel.createFail', { error: err.message })); }
}

// --- Tunnel panel (self-contained modal with auto-refresh and DOM event binding) ---
const tunnelPanel = { tunnelId: null, pollTimer: null, closing: false };

function closeTunnelPanel() {
  tunnelPanel.closing = true;
  if (tunnelPanel.pollTimer) { clearInterval(tunnelPanel.pollTimer); tunnelPanel.pollTimer = null; }
  tunnelPanel.tunnelId = null;
  document.getElementById('tunnel-panel-modal')?.remove();
  tunnelPanel.closing = false;
}

async function openTunnelPanel(tunnelId) {
  // Ensure single instance — remove any previous modal + stop any previous poll.
  closeTunnelPanel();
  tunnelPanel.tunnelId = Number(tunnelId);

  let t;
  try {
    const resp = await fetchJson('/api/admin/tunnels/' + tunnelId);
    t = resp.item;
  } catch (err) { alert(tt('toast.tunnel.statusLoadFail', { error: err.message })); return; }
  if (!t) { alert(tt('toast.tunnel.notFound')); return; }

  const modal = document.createElement('div');
  modal.id = 'tunnel-panel-modal';
  modal.style.cssText = 'position:fixed;inset:0;background:rgba(17,24,39,0.5);z-index:9999;display:flex;align-items:center;justify-content:center;';
  modal.innerHTML = renderTunnelPanelShell(t);
  document.body.appendChild(modal);

  // Close on backdrop click (but not on inner card click).
  modal.addEventListener('click', (e) => { if (e.target === modal) closeTunnelPanel(); });

  // Safely bind handlers in JS (no string-interpolated onclick — avoids HTML escaping bugs).
  bindTunnelPanelHandlers(modal, t);

  // Auto-refresh top status block every 3s without rebuilding the whole modal.
  tunnelPanel.pollTimer = setInterval(() => refreshTunnelPanelStatus(Number(tunnelId)), 3000);
}

function renderTunnelPanelShell(t) {
  const httpOrigin = window.location.origin;
  const setupUrl = t.token ? `${httpOrigin}/tunnel/setup?token=${encodeURIComponent(t.token)}` : '';
  const bypassHosts = (t.bypassHosts || []).join('\n');

  return `
    <div class="modal-content" style="background:#fff;max-width:640px;width:92%;border-radius:10px;max-height:92vh;overflow:auto;padding:0">
      <!-- Header -->
      <div style="display:flex;justify-content:space-between;align-items:center;padding:18px 24px;border-bottom:1px solid #eef0f3">
        <div>
          <div style="font-size:12px;color:#6b7280">${tt('adminRes.tunnel.eyebrow')}</div>
          <div style="font-size:18px;font-weight:600;margin-top:2px" id="tp-title">${escapeHtml(t.name || '#' + t.id)}</div>
        </div>
        <button class="btn-sm" data-tp-action="close">${tt('common.action.close')}</button>
      </div>

      <!-- Status banner -->
      <div id="tp-status-banner" style="margin:16px 24px;padding:14px 16px;border-radius:8px;background:#f3f4f6;border:1px solid #e5e7eb">
        ${renderTunnelStatusBanner(t)}
      </div>

      <!-- Primary action: distribution link -->
      ${t.token ? `
        <div style="margin:16px 24px">
          <div style="font-size:13px;color:#374151;font-weight:600;margin-bottom:6px">${tt('tunnel.tip.distributeLink')}</div>
          <div style="display:flex;gap:6px">
            <input id="tp-setup-url" readonly value="${escapeHtml(setupUrl)}"
                   style="flex:1;padding:8px 10px;font-family:ui-monospace,Consolas,monospace;font-size:12px;border:1px solid #d1d5db;border-radius:6px;background:#f9fafb" />
            <button class="button-primary" data-tp-action="copy-url">${tt('tunnel.action.copy')}</button>
            <button class="btn-sm" data-tp-action="preview-url">${tt('tunnel.action.preview')}</button>
          </div>
          <div style="font-size:12px;color:#6b7280;margin-top:8px">
            ${tt('tunnel.tip.recipientHost')}
          </div>
        </div>
      ` : ''}

      <!-- Settings -->
      <details style="margin:12px 24px" open>
        <summary style="cursor:pointer;font-size:13px;color:#374151;font-weight:600">${tt('common.section.settings')}</summary>
        <div style="padding-top:10px">
          <label style="display:block;font-size:12px;color:#6b7280;margin-bottom:4px">${tt('tunnel.label.name')}</label>
          <input id="tp-name" value="${escapeHtml(t.name || '')}"
                 style="width:100%;padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-size:14px" />
          <label style="display:block;font-size:12px;color:#6b7280;margin:10px 0 4px">${tt('tunnel.label.bypassHosts')}</label>
          <textarea id="tp-bypass" style="width:100%;min-height:80px;padding:8px 10px;border:1px solid #d1d5db;border-radius:6px;font-family:ui-monospace,Consolas,monospace;font-size:12.5px">${escapeHtml(bypassHosts)}</textarea>
          <button class="btn-sm" data-tp-action="save-settings" style="margin-top:8px">${tt('tunnel.action.saveSettings')}</button>
        </div>
      </details>

      <!-- Advanced (commands) -->
      <details style="margin:12px 24px">
        <summary style="cursor:pointer;font-size:13px;color:#6b7280">${tt('tunnel.section.advancedCommands')}</summary>
        <div id="tp-commands" style="padding-top:10px">${renderTunnelCommands(t)}</div>
      </details>

      <!-- Actions footer -->
      <div style="display:flex;justify-content:space-between;align-items:center;padding:14px 24px;background:#fafafa;border-top:1px solid #eef0f3;border-radius:0 0 10px 10px">
        <div style="display:flex;gap:8px">
          ${t.enabled
            ? `<button class="btn-sm" data-tp-action="disable">${tt('adminRes.tunnel.disable')}</button>`
            : `<button class="button-primary" data-tp-action="enable">${tt('adminRes.tunnel.enable')}</button>`}
          <button class="btn-sm" data-tp-action="rotate">${tt('tunnel.action.rotateToken')}</button>
        </div>
        <button class="btn-sm btn-danger" data-tp-action="delete">${tt('common.action.delete')}</button>
      </div>
    </div>
  `;
}

function renderTunnelStatusBanner(t) {
  const enabledBadge = t.enabled
    ? `<span class="badge badge-success">${tt('adminRes.tunnel.enabled')}</span>`
    : `<span class="badge">${tt('adminRes.tunnel.notEnabled')}</span>`;
  const connBadge = t.connected
    ? `<span class="badge badge-success">${tt('adminRes.tunnel.online')}</span>`
    : `<span class="badge badge-danger">${tt('adminRes.tunnel.offline')}</span>`;
  const ip = t.egressIp || '-';
  const port = t.localPort || '-';
  const lastSeen = t.lastSeenAt ? new Date(t.lastSeenAt).toLocaleString() : '—';
  return `
    <div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:8px 20px;font-size:13px">
      <div style="display:flex;gap:16px;flex-wrap:wrap">
        <div><span style="color:#6b7280">${tt('tunnel.label.status')}</span> ${enabledBadge} ${connBadge}</div>
        <div><span style="color:#6b7280">${tt('adminRes.tunnel.colEgress')}</span> <code style="font-family:ui-monospace,Consolas,monospace">${escapeHtml(ip)}</code></div>
        <div><span style="color:#6b7280">${tt('adminRes.tunnel.colBound')}</span> ${t.boundBrowserCount || 0}</div>
      </div>
      <div style="color:#6b7280;font-size:12px">
        ${escapeHtml(tt('tunnel.detail.connection', { port: String(port), time: lastSeen }))}
      </div>
    </div>
  `;
}

function renderTunnelCommands(t) {
  if (!t.token) return `<div style="color:#999">${tt('tunnel.empty.noToken')}</div>`;
  const httpOrigin = window.location.origin;
  const wsOrigin = httpOrigin.replace(/^http/, 'ws');
  const wsUrl = `${wsOrigin}/tunnel/ws?token=${encodeURIComponent(t.token)}`;
  const mac = `curl -fsSL ${httpOrigin}/tunnel/install.sh | bash -s -- "${wsUrl}"`;
  const win = `$u="${wsUrl}"; $d="$env:USERPROFILE\\.search-boss-tunnel"; ni -ItemType Directory -Force $d | Out-Null; cd $d; iwr -useb ${httpOrigin}/tunnel/client.js -OutFile tunnel-client.js; if(!(Test-Path node_modules\\ws)){"{}"|Out-File package.json -Encoding ascii; npm i ws --silent}; node tunnel-client.js --server $u`;
  return `
    <div style="font-size:12px;color:#6b7280;margin-bottom:4px">macOS / Linux</div>
    <code style="display:block;word-break:break-all;font-size:12px;background:#f9fafb;padding:8px;border-radius:4px;border:1px solid #e5e7eb">${escapeHtml(mac)}</code>
    <div style="font-size:12px;color:#6b7280;margin:10px 0 4px">Windows PowerShell</div>
    <code style="display:block;word-break:break-all;font-size:12px;background:#f9fafb;padding:8px;border-radius:4px;border:1px solid #e5e7eb">${escapeHtml(win)}</code>
  `;
}

function bindTunnelPanelHandlers(modal, initialTunnel) {
  const on = (action, fn) => modal.querySelector(`[data-tp-action="${action}"]`)?.addEventListener('click', fn);
  on('close', () => closeTunnelPanel());
  on('copy-url', async () => {
    const url = modal.querySelector('#tp-setup-url')?.value || '';
    if (!url) return;
    try { await navigator.clipboard.writeText(url); flashButton(modal.querySelector('[data-tp-action="copy-url"]'), tt('tunnel.feedback.copied')); }
    catch { prompt(tt('tunnel.prompt.manualCopy'), url); }
  });
  on('preview-url', () => {
    const url = modal.querySelector('#tp-setup-url')?.value || '';
    if (url) window.open(url, '_blank');
  });
  on('save-settings', () => saveTunnelSettings(initialTunnel.id));
  on('enable', () => toggleTunnel(initialTunnel.id, true));
  on('disable', () => toggleTunnel(initialTunnel.id, false));
  on('rotate', () => rotateTunnelToken(initialTunnel.id));
  on('delete', () => deleteTunnel(initialTunnel.id));
}

function flashButton(btn, label) {
  if (!btn) return;
  const old = btn.textContent;
  btn.textContent = label;
  setTimeout(() => { if (btn) btn.textContent = old; }, 1200);
}

async function refreshTunnelPanelStatus(tunnelId) {
  if (!tunnelPanel.tunnelId || tunnelPanel.tunnelId !== tunnelId) return;
  try {
    const resp = await fetchJson('/api/admin/tunnels/' + tunnelId);
    const t = resp.item;
    if (!t || tunnelPanel.tunnelId !== tunnelId) return;
    const banner = document.getElementById('tp-status-banner');
    if (banner) banner.innerHTML = renderTunnelStatusBanner(t);
    const title = document.getElementById('tp-title');
    if (title) title.textContent = t.name || ('#' + t.id);
  } catch {}
}

async function toggleTunnel(tunnelId, enable) {
  const url = `/api/admin/tunnels/${tunnelId}/${enable ? 'enable' : 'disable'}`;
  try {
    await fetchJson(url, { method: 'POST' });
    await loadData();
    // Re-open with fresh full render (token might be newly generated).
    openTunnelPanel(tunnelId);
  } catch (err) { alert(tt('toast.tunnel.opFail', { error: err.message })); }
}

async function rotateTunnelToken(tunnelId) {
  if (!confirm(tt('confirm.tunnel.rotateToken'))) return;
  try {
    await fetchJson(`/api/admin/tunnels/${tunnelId}/rotate-token`, { method: 'POST' });
    openTunnelPanel(tunnelId);
  } catch (err) { alert(tt('toast.tunnel.opFail', { error: err.message })); }
}

async function saveTunnelSettings(tunnelId) {
  const name = document.getElementById('tp-name')?.value || '';
  const text = document.getElementById('tp-bypass')?.value || '';
  const hosts = text.split(/[\n,]+/).map((s) => s.trim()).filter(Boolean);
  try {
    await fetchJson(`/api/admin/tunnels/${tunnelId}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: name.trim(), bypassHosts: hosts })
    });
    flashButton(document.querySelector('#tunnel-panel-modal [data-tp-action="save-settings"]'), tt('tunnel.feedback.saved'));
    await loadData();
    refreshTunnelPanelStatus(tunnelId);
  } catch (err) { alert(tt('toast.tunnel.saveFail', { error: err.message })); }
}

async function deleteTunnel(tunnelId) {
  if (!confirm(tt('confirm.tunnel.delete'))) return;
  try {
    await fetchJson(`/api/admin/tunnels/${tunnelId}`, { method: 'DELETE' });
    closeTunnelPanel();
    await loadData();
  } catch (err) { alert(tt('toast.tunnel.deleteFail', { error: err.message })); }
}

const liveView = {
  open: false,
  instanceId: null,
  timer: null,
  boostTimer: null,
  pollInterval: 800,
  fetching: false,
  error: '',
  pageUrl: '',
  pageTitle: '',
  viewportWidth: 0,
  viewportHeight: 0,
  useHrEndpoint: false
};

function getLiveViewActionBase() {
  return liveView.useHrEndpoint
    ? '/api/browser'
    : `/api/admin/browser-instances/${liveView.instanceId}`;
}

function openLiveView(instanceId) {
  openRuntimeConsole({
    instanceId,
    useHrEndpoint: false,
    title: tt('runtime.title.instance', { id: instanceId }),
    standbyMessage: tt('runtime.standby.instanceMessage')
  });
}

async function restartLiveViewBrowser() {
  if (state.syncModal.readOnly) return;
  const btn = document.getElementById('live-view-restart-btn');
  if (btn) {
    btn.disabled = true;
    btn.textContent = tt('liveView.actions.restarting');
  }
  stopLiveViewPolling();
  try {
    const url = liveView.useHrEndpoint
      ? '/api/browser/restart'
      : `/api/admin/browser-instances/${liveView.instanceId}/restart`;
    const resp = await fetchJson(url, { method: 'POST' });
    if (resp.error) {
      alert(resp.message || tt('toast.bi.restartFail'));
    } else {
      liveView.error = '';
      liveView.viewportWidth = 0;
      liveView.viewportHeight = 0;
    }
  } catch (err) {
    alert(tt('toast.bi.restartFailWithError', { error: err.message }));
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = tt('liveView.actions.restart');
    }
    if (liveView.open) {
      startLiveViewPolling();
    }
  }
}

function startLiveViewPolling(intervalMs) {
  stopLiveViewPolling();
  liveView.pollInterval = intervalMs || 800;
  refreshLiveView();
  liveView.timer = window.setInterval(refreshLiveView, liveView.pollInterval);
}

function stopLiveViewPolling() {
  if (liveView.timer) {
    window.clearInterval(liveView.timer);
    liveView.timer = null;
  }
}

function boostLiveViewPolling() {
  if (!liveView.open) return;
  startLiveViewPolling(400);
  if (liveView.boostTimer) clearTimeout(liveView.boostTimer);
  liveView.boostTimer = setTimeout(() => {
    if (liveView.open) startLiveViewPolling(800);
    liveView.boostTimer = null;
  }, 3000);
}

async function refreshLiveView() {
  if (!liveView.open || (!liveView.instanceId && !liveView.useHrEndpoint)) return;
  if (liveView.fetching) return;
  const img = document.getElementById('live-view-img');
  if (!img) return;

  liveView.fetching = true;
  try {
    const needViewport = !liveView.viewportWidth;
    const base = `${getLiveViewActionBase()}/screenshot`;
    const screenshotUrl = needViewport ? base + '?viewport=1' : base;
    const response = await fetch(screenshotUrl);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      liveView.error = data.message || tt('toast.bi.screenshotFail');
      updateLiveViewStatus();
      return;
    }
    liveView.error = '';
    liveView.pageUrl = decodeURIComponent(response.headers.get('X-Page-Url') || '');
    liveView.pageTitle = decodeURIComponent(response.headers.get('X-Page-Title') || '');
    const vw = Number(response.headers.get('X-Viewport-Width'));
    const vh = Number(response.headers.get('X-Viewport-Height'));
    if (vw && vh) {
      liveView.viewportWidth = vw;
      liveView.viewportHeight = vh;
    }
    const blob = await response.blob();
    const url = URL.createObjectURL(blob);
    const oldSrc = img.src;
    img.src = url;
    if (oldSrc && oldSrc.startsWith('blob:')) {
      URL.revokeObjectURL(oldSrc);
    }
    updateLiveViewStatus();
  } catch (err) {
    liveView.error = tt('toast.bi.netError', { error: err.message });
    updateLiveViewStatus();
  } finally {
    liveView.fetching = false;
  }
}

function updateLiveViewStatus() {
  const statusEl = document.getElementById('live-view-status');
  const pageUrlEl = document.getElementById('runtime-console-page-url');
  const noteEl = document.getElementById('runtime-console-browser-note');

  if (statusEl) {
    if (liveView.error) {
      statusEl.innerHTML = `<span class="live-view-error">${escapeHtml(liveView.error)}</span>`;
    } else {
      const title = liveView.pageTitle || tt('liveView.syncing');
      statusEl.innerHTML = `<span class="live-view-info">${escapeHtml(title)}</span>`;
    }
  }

  if (pageUrlEl) {
    pageUrlEl.textContent = liveView.pageUrl || tt('liveView.pageUrlWaiting');
  }

  if (noteEl) {
    noteEl.textContent = getRuntimeConsoleRecommendation();
  }
}

async function handleLiveViewClick(event) {
  if (state.syncModal.readOnly) {
    event.preventDefault();
    return;
  }
  const img = event.target;
  const rect = img.getBoundingClientRect();
  const targetWidth = liveView.viewportWidth || img.naturalWidth;
  const targetHeight = liveView.viewportHeight || img.naturalHeight;
  const clickPoint = resolveContainedImageClick({
    clientX: event.clientX,
    clientY: event.clientY,
    rectLeft: rect.left,
    rectTop: rect.top,
    rectWidth: rect.width,
    rectHeight: rect.height,
    sourceWidth: targetWidth,
    sourceHeight: targetHeight
  });
  const ratioX = event.clientX - rect.left;
  const ratioY = event.clientY - rect.top;
  const pageX = clickPoint.pageX;
  const pageY = clickPoint.pageY;

  showClickIndicator(ratioX, ratioY);

  const clickUrl = `${getLiveViewActionBase()}/click`;

  try {
    await fetch(clickUrl, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ x: Math.round(pageX), y: Math.round(pageY) })
    });
    refreshLiveView();
    boostLiveViewPolling();
  } catch (err) {
    console.error('click failed:', err);
  }
}

async function handleLiveViewWheel(event) {
  if (state.syncModal.readOnly) {
    event.preventDefault();
    return;
  }
  const img = event.target;
  const rect = img.getBoundingClientRect();
  const targetWidth = liveView.viewportWidth || img.naturalWidth;
  const targetHeight = liveView.viewportHeight || img.naturalHeight;
  const point = resolveContainedImageClick({
    clientX: event.clientX,
    clientY: event.clientY,
    rectLeft: rect.left,
    rectTop: rect.top,
    rectWidth: rect.width,
    rectHeight: rect.height,
    sourceWidth: targetWidth,
    sourceHeight: targetHeight
  });
  const wheelDelta = normalizeWheelDelta({
    deltaX: event.deltaX,
    deltaY: event.deltaY,
    deltaMode: event.deltaMode
  });

  if (!wheelDelta.deltaX && !wheelDelta.deltaY) {
    return;
  }

  event.preventDefault();

  try {
    await fetchJson(`${getLiveViewActionBase()}/scroll`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        x: Math.round(point.pageX),
        y: Math.round(point.pageY),
        deltaX: wheelDelta.deltaX,
        deltaY: wheelDelta.deltaY
      })
    });
    refreshLiveView();
    boostLiveViewPolling();
  } catch (err) {
    console.error('scroll failed:', err);
  }
}

function getLiveViewTextInput() {
  return document.getElementById('live-view-text-input');
}

function setLiveViewManualControlsDisabled(disabled) {
  const ids = [
    'live-view-text-input',
    'live-view-type-btn',
    'live-view-enter-btn',
    'live-view-backspace-btn',
    'live-view-tab-btn',
    'live-view-escape-btn'
  ];
  ids.forEach((id) => {
    const el = document.getElementById(id);
    if (el) {
      el.disabled = disabled;
    }
  });
}

async function submitLiveViewTextInput() {
  if (state.syncModal.readOnly) return;
  const input = getLiveViewTextInput();
  if (!input) return;
  const text = input.value || '';
  if (!text.length) return;

  setLiveViewManualControlsDisabled(true);
  try {
    await fetchJson(`${getLiveViewActionBase()}/type`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ text })
    });
    input.value = '';
    liveView.error = '';
    refreshLiveView();
    boostLiveViewPolling();
  } catch (err) {
    alert(tt('toast.bi.typeFail', { error: err.message }));
  } finally {
    setLiveViewManualControlsDisabled(false);
    input.focus();
  }
}

function handleLiveViewTextInputKeydown(event) {
  if (event.key !== 'Enter' || event.shiftKey) return;
  event.preventDefault();
  submitLiveViewTextInput();
}

async function sendLiveViewKey(key) {
  if (!key) return;
  if (state.syncModal.readOnly) return;
  setLiveViewManualControlsDisabled(true);
  try {
    await fetchJson(`${getLiveViewActionBase()}/key`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ key })
    });
    liveView.error = '';
    refreshLiveView();
    boostLiveViewPolling();
  } catch (err) {
    alert(tt('toast.bi.keyFail', { error: err.message }));
  } finally {
    setLiveViewManualControlsDisabled(false);
  }
}

function showClickIndicator(x, y) {
  const indicator = document.getElementById('live-view-click-indicator');
  if (!indicator) return;
  indicator.style.left = x + 'px';
  indicator.style.top = y + 'px';
  indicator.classList.remove('is-active');
  void indicator.offsetWidth;
  indicator.classList.add('is-active');
}

function renderJobs() {
  const admin = isAdmin();
  const deptAdmin = isDeptAdmin();
  const subtitle = admin
    ? (deptAdmin ? tt('jobs.section.subtitleAdminDept') : tt('jobs.section.subtitleAdminAll'))
    : tt('jobs.section.subtitleHr');
  return `
    <section class="table-card">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('jobs.section.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('jobs.section.title'))}</h3>
          <p class="card-subtitle">${escapeHtml(subtitle)}</p>
        </div>
        <div class="jobs-header-actions">
          <span class="badge">${escapeHtml(tt('jobs.section.countBadge', { n: state.jobs.length }))}</span>
          ${admin ? '' : `<button class="button-secondary" onclick="syncJobs()">${escapeHtml(tt('jobs.button.syncJobs'))}</button>`}
        </div>
      </div>
      ${state.syncStatus ? `<div class="inline-status">${state.syncStatus}</div>` : ''}
      <table>
        <thead>
          <tr>
            <th>${escapeHtml(tt('jobs.column.name'))}</th>
            ${admin ? `<th>${escapeHtml(tt('jobs.column.hr'))}</th>` : ''}
            <th>${escapeHtml(tt('jobs.column.city'))}</th>
            <th>${escapeHtml(tt('jobs.column.salary'))}</th>
            <th>${escapeHtml(tt('jobs.column.status'))}</th>
            <th>${escapeHtml(tt('jobs.column.candidates'))}</th>
            <th>${escapeHtml(tt('jobs.column.greeted'))}</th>
            <th>${escapeHtml(tt('jobs.column.replied'))}</th>
            <th>${escapeHtml(tt('jobs.column.resumes'))}</th>
            <th>${escapeHtml(tt('jobs.column.actions'))}</th>
          </tr>
        </thead>
        <tbody>
          ${state.jobs.map((job) => `
            <tr>
              <td>${job.job_name}<div class="muted">${job.job_key}</div></td>
              ${admin ? `<td>${job.hr_name || `<span style="color:var(--text-muted,#999)">${escapeHtml(tt('jobs.cell.hrUnassigned'))}</span>`}</td>` : ''}
              <td>${job.city || '-'}</td>
              <td>${job.salary || '-'}</td>
              <td><span class="${getJobStatusBadgeClass(job.status)}">${formatJobStatus(job.status)}</span></td>
              <td>${job.candidate_count}</td>
              <td>${job.greeted_count}</td>
              <td>${job.responded_count}</td>
              <td>${job.resume_downloaded_count}</td>
              <td>${admin
                ? `<button class="button-secondary button-compact" onclick='openJobDetailModal(${JSON.stringify(job.boss_encrypt_job_id)})' title="${escapeHtml(tt('jobs.action.detailHintAdmin'))}">${escapeHtml(tt('jobs.action.detailWithAi'))}</button>`
                : renderJobActions(job)}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>
    </section>
  `;
}

function formatDateTime(value) {
  if (!value) {
    return '-';
  }

  return new Date(value).toLocaleString('zh-CN', {
    hour12: false
  });
}

function renderJobActions(job) {
  const hasAnySchedule = hasSchedule(job.job_key, 'source') || hasSchedule(job.job_key, 'followup');

  return `
    <div class="table-actions">
      <button
        class="button-secondary button-compact"
        onclick='openJobDetailModal(${JSON.stringify(job.boss_encrypt_job_id)})'
        title="${escapeHtml(tt('jobs.action.detailHint'))}"
      >
        ${escapeHtml(tt('jobs.action.detailWithAi'))}
      </button>
      ${hasAnySchedule
        ? `<span class="badge badge-success" title="${escapeHtml(tt('jobs.schedule.configuredHint'))}">${escapeHtml(tt('jobs.schedule.configured'))}</span>`
        : `<span class="badge badge-warning" title="${escapeHtml(tt('jobs.schedule.missingHint'))}">${escapeHtml(tt('jobs.schedule.missing'))}</span>`
      }
    </div>
  `;
}

function renderTaskTriggerButton(bossEncryptJobId, taskType, { enabled = true, compact = false, hint = '' } = {}) {
  const taskMeta = getTaskMeta(taskType);
  const actionKey = getTaskActionKey(bossEncryptJobId, taskType);
  const isLoading = state.triggeringTaskKey === actionKey;
  const classes = ['button-secondary'];

  if (compact) {
    classes.push('button-compact');
  }

  const buttonTitle = enabled
    ? (hint || tt('jobs.task.runManual', { label: taskMeta.buttonLabel }))
    : tt('jobs.task.notScheduled', { label: taskMeta.buttonLabel });

  return `
    <button
      class="${classes.join(' ')}"
      onclick='triggerJobTask(${JSON.stringify(bossEncryptJobId)}, ${JSON.stringify(taskType)})'
      ${!enabled || isLoading ? 'disabled' : ''}
      title="${escapeHtml(buttonTitle)}"
    >
      ${isLoading ? escapeHtml(tt('jobs.task.running')) : escapeHtml(taskMeta.buttonLabel)}
    </button>
  `;
}

function renderCandidates() {
  const page = state.candidatePagination.page || state.candidateQuery.page;
  const totalPages = state.candidatePagination.totalPages || 0;
  const downloadMode = isCandidateDownloadMode();
  const exportMode = isCandidateExportMode();

  const exportButton = exportMode
    ? `<button class="button-secondary button-primary-tint" onclick="exitCandidateExportMode()">${escapeHtml(tt('candidates.button.exitExport'))}</button>`
    : `<button class="button-secondary" onclick="enterCandidateExportMode()" ${downloadMode ? 'disabled title="' + escapeHtml(tt('candidates.button.modeMutex')) + '"' : ''}>${escapeHtml(tt('candidates.button.enterExport'))}</button>`;

  const downloadButton = downloadMode
    ? `<button class="button-secondary" onclick="exitCandidateDownloadMode()">${escapeHtml(tt('candidates.button.exitDownload'))}</button>`
    : `<button class="button-secondary" onclick="enterCandidateDownloadMode()" ${exportMode ? 'disabled title="' + escapeHtml(tt('candidates.button.modeMutex')) + '"' : ''}>${escapeHtml(tt('candidates.button.enterDownload'))}</button>`;

  return `
    <section class="table-card">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('candidates.section.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('candidates.section.title'))}</h3>
          <p class="card-subtitle">${escapeHtml(tt('candidates.section.subtitle'))}</p>
        </div>
        <div class="jobs-header-actions">
          <span class="badge">${escapeHtml(tt('candidates.section.countBadge', { n: state.candidatePagination.total }))}</span>
          <span class="status-chip">${escapeHtml(tt('candidates.section.pageBadge', { page, total: Math.max(totalPages, 1) }))}</span>
          ${exportButton}
          ${downloadButton}
        </div>
      </div>
      <div class="candidate-filter-bar">
        <div class="candidate-filter-grid">
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.jobLabel'))}</span>
            <select onchange="updateCandidateFilter('jobKey', this.value)">
              <option value="">${escapeHtml(tt('candidates.filter.allJobs'))}</option>
              ${state.jobs.map((job) => `
                <option value="${escapeHtml(job.job_key)}" ${state.candidateQuery.jobKey === job.job_key ? 'selected' : ''}>
                  ${escapeHtml(job.job_name)}
                </option>
              `).join('')}
            </select>
          </label>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.statusLabel'))}</span>
            <select onchange="updateCandidateFilter('status', this.value)">
              ${renderCandidateSelectOptions(getLifecycleOptions(), state.candidateQuery.status)}
            </select>
          </label>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.resumeLabel'))}</span>
            <select onchange="updateCandidateFilter('resumeState', this.value)" ${downloadMode ? 'disabled' : ''}>
              ${renderCandidateSelectOptions(getResumeStateOptions(), state.candidateQuery.resumeState)}
            </select>
          </label>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.phoneLabel'))}</span>
            <select onchange="updateCandidateFilter('phoneState', this.value)">
              ${renderCandidateSelectOptions(getContactStateOptions('phone'), state.candidateQuery.phoneState)}
            </select>
          </label>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.wechatLabel'))}</span>
            <select onchange="updateCandidateFilter('wechatState', this.value)">
              ${renderCandidateSelectOptions(getContactStateOptions('wechat'), state.candidateQuery.wechatState)}
            </select>
          </label>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.keywordLabel'))}</span>
            <input
              type="text"
              placeholder="${escapeHtml(tt('candidates.filter.keywordPlaceholder'))}"
              value="${escapeHtml(state.candidateQuery.keyword)}"
              oninput="updateCandidateFilter('keyword', this.value)"
              onkeydown="handleCandidateKeywordKeydown(event)"
            />
          </label>
        </div>
        <div class="candidate-filter-date-row">
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.dateFieldLabel'))}</span>
            <select onchange="updateCandidateFilter('dateField', this.value)">
              <option value="last_activity" ${state.candidateQuery.dateField === 'last_activity' || !state.candidateQuery.dateField ? 'selected' : ''}>${escapeHtml(tt('candidates.filter.dateFieldLastActivity'))}</option>
              <option value="created_at" ${state.candidateQuery.dateField === 'created_at' ? 'selected' : ''}>${escapeHtml(tt('candidates.filter.dateFieldCreatedAt'))}</option>
              <option value="resume_received_at" ${state.candidateQuery.dateField === 'resume_received_at' ? 'selected' : ''}>${escapeHtml(tt('candidates.filter.dateFieldResumeReceived'))}</option>
            </select>
          </label>
          <div class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.dateQuickLabel'))}</span>
            <div class="candidate-date-btn-group">
              <button class="candidate-date-btn ${state.candidateQuery.dateQuick === 'today' ? 'active' : ''}" onclick="pickCandidateDateQuick('today')">${escapeHtml(tt('candidates.filter.dateToday'))}</button>
              <button class="candidate-date-btn ${state.candidateQuery.dateQuick === '3d' ? 'active' : ''}" onclick="pickCandidateDateQuick('3d')">${escapeHtml(tt('candidates.filter.date3d'))}</button>
              <button class="candidate-date-btn ${state.candidateQuery.dateQuick === '7d' ? 'active' : ''}" onclick="pickCandidateDateQuick('7d')">${escapeHtml(tt('candidates.filter.date7d'))}</button>
            </div>
          </div>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.dateFromLabel'))}</span>
            <input type="date" value="${escapeHtml(state.candidateQuery.dateFrom)}" onchange="updateCandidateFilter('dateFrom', this.value)" />
          </label>
          <span class="candidate-date-sep">~</span>
          <label class="form-field">
            <span class="form-label">${escapeHtml(tt('candidates.filter.dateToLabel'))}</span>
            <input type="date" value="${escapeHtml(state.candidateQuery.dateTo)}" onchange="updateCandidateFilter('dateTo', this.value)" />
          </label>
          <button class="button-secondary" style="align-self:flex-end" onclick="applyCandidateFilters()">${escapeHtml(tt('candidates.filter.search'))}</button>
          <button class="button-secondary button-muted" style="align-self:flex-end" onclick="resetCandidateFilters()">${escapeHtml(tt('candidates.filter.reset'))}</button>
        </div>
      </div>
      ${state.candidateListError ? `<div class="inline-status inline-status-error">${escapeHtml(state.candidateListError)}</div>` : ''}
      ${downloadMode ? renderCandidateBulkActions() : ''}
      ${exportMode ? renderCandidateExportActions() : ''}
      ${exportMode ? renderCandidateExportInlineChip() : ''}
      ${state.candidateListLoading ? `<div class="empty-state">${escapeHtml(tt('candidates.list.loading'))}</div>` : renderCandidateTable()}
      ${renderCandidateListSummary()}
      ${renderCandidatePagination()}
    </section>
  `;
}

function renderCandidateSelectOptions(options, currentValue) {
  return options.map((option) => `
    <option value="${escapeHtml(option.value)}" ${currentValue === option.value ? 'selected' : ''}>
      ${escapeHtml(option.label)}
    </option>
  `).join('');
}

function getLifecycleOptions() {
  return [
    { value: '', label: tt('candidates.filter.allStatus') },
    { value: 'discovered', label: formatLifecycleStatus('discovered') },
    { value: 'greeted', label: formatLifecycleStatus('greeted') },
    { value: 'responded', label: formatLifecycleStatus('responded') },
    { value: 'resume_requested', label: formatLifecycleStatus('resume_requested') },
    { value: 'resume_received', label: formatLifecycleStatus('resume_received') },
    { value: 'resume_downloaded', label: formatLifecycleStatus('resume_downloaded') }
  ];
}

function getResumeStateOptions() {
  return [
    { value: '', label: tt('candidates.filter.allResume') },
    { value: 'not_requested', label: formatResumeState('not_requested') },
    { value: 'requested', label: formatResumeState('requested') },
    { value: 'received', label: formatResumeState('received') },
    { value: 'downloaded', label: formatResumeState('downloaded') }
  ];
}

function getContactStateOptions(type) {
  const allKey = type === 'wechat' ? 'candidates.filter.allWechat' : 'candidates.filter.allPhone';
  return [
    { value: '', label: tt(allKey) },
    { value: 'collected', label: tt('candidates.filter.contactCollected') },
    { value: 'not_collected', label: tt('candidates.filter.contactNotCollected') }
  ];
}

function formatContactStateFilter(type, value) {
  const prefix = type === 'wechat' ? tt('candidates.filter.wechatLabel') : tt('candidates.filter.phoneLabel');
  if (value === 'collected') {
    return tt('candidates.filter.contactChip', { label: prefix, state: tt('candidates.filter.contactCollected') });
  }
  if (value === 'not_collected') {
    return tt('candidates.filter.contactChip', { label: prefix, state: tt('candidates.filter.contactNotCollected') });
  }
  return '';
}

function isCandidateDownloadMode() {
  return state.candidateSelectionMode === 'download';
}

function isCandidateExportMode() {
  return state.candidateSelectionMode === 'export';
}

function isCandidateSelectionMode() {
  return isCandidateDownloadMode() || isCandidateExportMode();
}

function resetCandidateBulkDownloadState() {
  state.selectedCandidateIds = [];
  state.candidateBulkDownload = {
    loading: false,
    error: '',
    success: ''
  };
}

function resetCandidateExportState() {
  state.selectedCandidateIds = [];
  state.candidateExport = {
    loading: false,
    error: '',
    success: ''
  };
}

function updateCandidateFilter(field, value) {
  state.candidateQuery[field] = value;
}

function pickCandidateDateQuick(preset) {
  state.candidateQuery.dateQuick = preset;
  const { dateFrom, dateTo } = CandidateUiHelpers.computeCandidateDateRange({
    preset,
    now: new Date()
  });
  state.candidateQuery.dateFrom = dateFrom;
  state.candidateQuery.dateTo = dateTo;
  state.candidateQuery.page = 1;
  loadCandidates();
}

function handleCandidateKeywordKeydown(event) {
  if (event.key === 'Enter') {
    applyCandidateFilters();
  }
}

function applyCandidateFilters() {
  state.candidateQuery.page = 1;
  loadCandidates();
}

function navigateToCandidates(filters) {
  state.candidateQuery = {
    ...state.candidateQuery,
    jobKey: '',
    status: '',
    resumeState: '',
    phoneState: '',
    wechatState: '',
    keyword: '',
    page: 1,
    ...filters
  };
  state.view = 'candidates';
  renderSidebarNav();
  loadCandidates();
}

function navigateToView(view) {
  state.view = view;
  renderSidebarNav();
  render();
  if (shouldPollOverviewView(view)) {
    loadData().catch(() => {});
  }
}

function resetCandidateFilters() {
  state.candidateQuery = {
    ...state.candidateQuery,
    jobKey: '',
    status: '',
    resumeState: isCandidateDownloadMode() ? 'downloaded' : '',
    phoneState: '',
    wechatState: '',
    keyword: '',
    dateField: 'last_activity',
    dateQuick: '',
    dateFrom: '',
    dateTo: '',
    page: 1
  };
  loadCandidates();
}

async function enterCandidateDownloadMode() {
  if (isCandidateDownloadMode()) {
    return;
  }

  state.candidateSelectionMode = 'download';
  state.candidateSelectionSnapshot = { ...state.candidateQuery };
  state.candidateQuery = buildCandidateDownloadQuery(state.candidateQuery);
  resetCandidateBulkDownloadState();
  await loadCandidates();
}

async function exitCandidateDownloadMode() {
  const snapshot = state.candidateSelectionSnapshot;
  state.candidateSelectionMode = 'none';
  state.candidateSelectionSnapshot = null;
  resetCandidateBulkDownloadState();

  if (snapshot) {
    state.candidateQuery = { ...snapshot };
    await loadCandidates();
    return;
  }

  render();
}

async function enterCandidateExportMode() {
  if (isCandidateExportMode()) {
    return;
  }

  state.candidateSelectionMode = 'export';
  resetCandidateExportState();
  // Export mode does NOT lock any filter (unlike download mode which locks resumeState='downloaded')
  // Trigger an ids fetch so the chip + cross-filter notice have data immediately.
  loadCandidateFilterIds();
  render();
}

async function exitCandidateExportMode() {
  state.candidateSelectionMode = 'none';
  resetCandidateExportState();
  state.candidateFilterIds = null;
  render();
}

function toggleCandidateExportSelection(candidateId, checked) {
  if (!isCandidateExportMode()) {
    return;
  }
  const set = new Set(state.selectedCandidateIds);
  if (checked) {
    set.add(candidateId);
  } else {
    set.delete(candidateId);
  }
  state.selectedCandidateIds = Array.from(set);
  state.candidateExport.error = '';
  state.candidateExport.success = '';
  render();
}

async function selectAllFilteredCandidates() {
  if (!isCandidateExportMode()) return;

  const filteredTotal = state.candidatePagination.total || 0;
  if (filteredTotal >= 1000) {
    const proceed = window.confirm(
      tt('candidates.export.confirmSelectAll', { n: filteredTotal })
    );
    if (!proceed) return;
  }

  // Ensure filter ids are up-to-date, then merge union (no replace) into selectedCandidateIds.
  if (state.candidateFilterIds === null) {
    await loadCandidateFilterIds();
  }
  const ids = state.candidateFilterIds || [];
  const set = new Set(state.selectedCandidateIds);
  for (const id of ids) set.add(id);
  state.selectedCandidateIds = Array.from(set);
  state.candidateExport.error = '';
  state.candidateExport.success = '';
  render();
}

async function bulkExportCandidates() {
  if (!isCandidateExportMode() || !state.selectedCandidateIds.length || state.candidateExport.loading) {
    return;
  }

  state.candidateExport.loading = true;
  state.candidateExport.error = '';
  state.candidateExport.success = '';
  render();

  try {
    const response = await fetch(apiUrl('/api/candidates/export'), {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ids: state.selectedCandidateIds })
    });

    if (!response.ok) {
      let payload = {};
      try { payload = await response.json(); } catch (_) {}
      throw new Error(payload.message || tt('candidates.export.failGeneric'));
    }

    const blob = await response.blob();
    const cd = response.headers.get('Content-Disposition') || '';
    const match = cd.match(/filename\*=UTF-8''([^;]+)/);
    const fileName = match
      ? decodeURIComponent(match[1])
      : `candidate-list-${Date.now()}.xlsx`;

    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = fileName;
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);

    state.candidateExport.success = tt('candidates.export.success', { n: state.selectedCandidateIds.length });
  } catch (error) {
    state.candidateExport.error = error.message;
  } finally {
    state.candidateExport.loading = false;
    render();
  }
}

function goToCandidatePage(page) {
  const totalPages = state.candidatePagination.totalPages || 1;
  const nextPage = Math.min(Math.max(page, 1), totalPages);
  if (nextPage === state.candidateQuery.page) {
    return;
  }

  state.candidateQuery.page = nextPage;
  loadCandidates();
}

function changeCandidatePageSize(pageSize) {
  const nextPageSize = Number(pageSize) || 20;
  if (nextPageSize === state.candidateQuery.pageSize) {
    return;
  }

  state.candidateQuery.pageSize = nextPageSize;
  state.candidateQuery.page = 1;
  loadCandidates();
}

function renderCandidateListSummary() {
  const { jobKey, status, resumeState, phoneState, wechatState, keyword } = state.candidateQuery;
  const activeFilters = isCandidateDownloadMode() ? [tt('candidates.bulk.downloadMode')] : [];

  if (jobKey) {
    const job = state.jobs.find((item) => item.job_key === jobKey);
    activeFilters.push(job?.job_name || jobKey);
  }

  if (status) {
    activeFilters.push(formatLifecycleStatus(status));
  }

  if (resumeState && !(isCandidateDownloadMode() && resumeState === 'downloaded')) {
    activeFilters.push(formatResumeState(resumeState));
  }

  if (phoneState) {
    activeFilters.push(formatContactStateFilter('phone', phoneState));
  }

  if (wechatState) {
    activeFilters.push(formatContactStateFilter('wechat', wechatState));
  }

  if (keyword.trim()) {
    activeFilters.push(tt('candidates.bulk.keywordChip', { keyword: keyword.trim() }));
  }

  return `
    <div class="candidate-summary-row">
      <div class="muted">
        ${escapeHtml(tt('candidates.bulk.summary', { visible: state.candidates.length, total: state.candidatePagination.total }))}
      </div>
      <div class="candidate-chip-row">
        ${(activeFilters.length ? activeFilters : [tt('candidates.bulk.allCandidates')]).map((label) => `
          <span class="badge badge-neutral">${escapeHtml(label)}</span>
        `).join('')}
      </div>
    </div>
  `;
}

function renderCandidateBulkActions() {
  const selectedCount = state.selectedCandidateIds.length;
  const visibleCandidateIds = state.candidates
    .filter((candidate) => isResumeDownloadable(candidate))
    .map((candidate) => candidate.id);
  const allVisibleSelected = visibleCandidateIds.length > 0
    && visibleCandidateIds.every((candidateId) => state.selectedCandidateIds.includes(candidateId));
  const { loading, error, success } = state.candidateBulkDownload;

  return `
    <div class="candidate-bulk-toolbar">
      <label class="checkbox-label candidate-bulk-checkbox">
        <input
          type="checkbox"
          ${allVisibleSelected ? 'checked' : ''}
          ${!visibleCandidateIds.length ? 'disabled' : ''}
          onchange="toggleCandidatePageSelection(this.checked)"
        />
        ${escapeHtml(visibleCandidateIds.length ? tt('candidates.bulk.selectAllWithCount', { n: visibleCandidateIds.length }) : tt('candidates.bulk.selectAll'))}
      </label>
      <div class="muted">
        ${escapeHtml(selectedCount
          ? tt('candidates.bulk.hintWithCount', { n: selectedCount })
          : tt('candidates.bulk.hintEmpty'))}
      </div>
      <div class="table-actions">
        <button
          class="button-secondary button-compact"
          onclick="clearCandidateSelection()"
          ${selectedCount || loading ? '' : 'disabled'}
        >
          ${escapeHtml(tt('candidates.bulk.clear'))}
        </button>
        <button
          class="button-secondary button-compact"
          onclick="downloadSelectedCandidateResumes()"
          ${selectedCount && !loading ? '' : 'disabled'}
        >
          ${escapeHtml(loading ? tt('candidates.bulk.packing') : tt('candidates.bulk.bulkDownload'))}
        </button>
      </div>
    </div>
    ${error ? `<div class="inline-status inline-status-error">${escapeHtml(error)}</div>` : ''}
    ${!error && success ? `<div class="inline-status inline-status-success">${escapeHtml(success)}</div>` : ''}
  `;
}

function renderCandidateExportActions() {
  const selectedCount = state.selectedCandidateIds.length;
  const limit = 5000;
  const btnState = describeCandidateExportButtonState({ selectedCount, limit });
  const { loading, error, success } = state.candidateExport;

  const breakdown = CandidateUiHelpers.describeExportSelectionBreakdown({
    selectedIds: state.selectedCandidateIds,
    filterIds: state.candidateFilterIds
  });
  const crossNotice = (breakdown.filterKnown && breakdown.outsideFilter > 0)
    ? `<span class="muted" style="font-size:12px;">· ${escapeHtml(tt('candidates.export.crossFilterNotice', { m: breakdown.outsideFilter }))}</span>`
    : '';

  return `
    <div class="candidate-bulk-toolbar">
      <div class="muted">
        ${escapeHtml(selectedCount
          ? tt('candidates.export.hintWithCount', { n: selectedCount })
          : tt('candidates.export.hintEmpty'))}
        ${crossNotice}
      </div>
      <div class="muted" style="margin-left:auto; font-size:12px;">
        ${escapeHtml(tt('candidates.export.limitNote', { limit }))}
      </div>
      <div class="table-actions">
        <button
          class="button-secondary button-compact"
          onclick="clearCandidateSelection()"
          ${selectedCount && !loading ? '' : 'disabled'}
        >
          ${escapeHtml(tt('candidates.bulk.clear'))}
        </button>
        <button
          class="button-secondary button-compact"
          onclick="bulkExportCandidates()"
          ${btnState.disabled || loading ? 'disabled' : ''}
          ${btnState.reason === 'over_limit' ? 'title="' + escapeHtml(tt('candidates.export.overLimitTooltip', { limit })) + '"' : ''}
        >
          ${escapeHtml(loading ? tt('candidates.export.packing') : tt('candidates.export.bulkExport'))}
        </button>
      </div>
    </div>
    ${error ? `<div class="inline-status inline-status-error">${escapeHtml(error)}</div>` : ''}
    ${!error && success ? `<div class="inline-status inline-status-success">${escapeHtml(success)}</div>` : ''}
  `;
}

function renderCandidateExportInlineChip() {
  if (!isCandidateExportMode()) return '';
  const filteredTotal = state.candidatePagination.total || 0;
  const visiblePageIds = state.candidates.map((c) => c.id);
  const show = CandidateUiHelpers.shouldShowSelectAllFilteredChip({
    visiblePageIds,
    selectedIds: state.selectedCandidateIds,
    filteredTotal
  });
  if (!show) return '';

  const pageSelectedCount = visiblePageIds.filter((id) => state.selectedCandidateIds.includes(id)).length;
  return `
    <div class="candidate-export-chip">
      <span>${escapeHtml(tt('candidates.export.chipCurrentPage', { n: pageSelectedCount }))}</span>
      <span class="candidate-export-chip-sep">·</span>
      <button class="candidate-export-chip-link" onclick="selectAllFilteredCandidates()">
        ${escapeHtml(tt('candidates.export.chipSelectAllFiltered', { n: filteredTotal }))}
      </button>
    </div>
  `;
}

function describeCandidateExportButtonState({ selectedCount, limit }) {
  return CandidateUiHelpers.describeCandidateExportButtonState({ selectedCount, limit });
}

function renderCandidateTable() {
  if (!state.candidates.length) {
    return `<div class="empty-state">${escapeHtml(tt('candidates.table.empty'))}</div>`;
  }

  const admin = isAdmin();
  const downloadMode = isCandidateDownloadMode();
  const exportMode = isCandidateExportMode();
  const selectionMode = downloadMode || exportMode;
  const selectableCandidates = state.candidates.filter((candidate) => isResumeDownloadable(candidate));
  const allVisibleSelected = selectableCandidates.length > 0
    && selectableCandidates.every((candidate) => state.selectedCandidateIds.includes(candidate.id));
  const exportHeaderState = exportMode
    ? CandidateUiHelpers.describeCandidatePageCheckboxState({
        visibleIds: state.candidates.map((c) => c.id),
        selectedIds: state.selectedCandidateIds
      })
    : { checked: false, indeterminate: false, disabled: true };
  const nameStickyClass = CandidateUiHelpers.getCandidateNameColumnStickyClass({
    selectColumnVisible: selectionMode
  });
  return `
    <div class="table-scroll">
      <table>
        <thead>
          <tr>
            ${downloadMode ? `
              <th class="candidate-select-column sticky-col-left">
                <input
                  type="checkbox"
                  ${allVisibleSelected ? 'checked' : ''}
                  ${selectableCandidates.length ? '' : 'disabled'}
                  onchange="toggleCandidatePageSelection(this.checked)"
                />
              </th>
            ` : ''}
            ${exportMode ? `
              <th class="candidate-select-column sticky-col-left">
                <input
                  type="checkbox"
                  class="candidate-export-thead-checkbox"
                  ${exportHeaderState.checked ? 'checked' : ''}
                  ${exportHeaderState.disabled ? 'disabled' : ''}
                  data-indeterminate="${exportHeaderState.indeterminate ? '1' : '0'}"
                  onchange="toggleCandidateExportPageSelection(this.checked)"
                />
              </th>
            ` : ''}
            <th class="${nameStickyClass}">${escapeHtml(tt('candidates.table.colCandidate'))}</th>
            ${admin ? `<th>${escapeHtml(tt('candidates.table.colHr'))}</th>` : ''}
            <th>${escapeHtml(tt('candidates.table.colCurrentJob'))}</th>
            <th>${escapeHtml(tt('candidates.table.colAge'))}</th>
            <th>${escapeHtml(tt('candidates.table.colEducation'))}</th>
            <th>${escapeHtml(tt('candidates.table.colExperience'))}</th>
            <th>${escapeHtml(tt('candidates.table.colExpectedCity'))}</th>
            <th>${escapeHtml(tt('candidates.table.colStage'))}</th>
            <th>${escapeHtml(tt('candidates.table.colPhone'))}</th>
            <th>${escapeHtml(tt('candidates.table.colWechat'))}</th>
            <th>${escapeHtml(tt('candidates.table.colCreatedAt'))}</th>
            <th>${escapeHtml(tt('candidates.table.colLastInteraction'))}</th>
            <th>${escapeHtml(tt('candidates.table.colResumeReceivedAt'))}</th>
            <th>${escapeHtml(tt('candidates.table.colResumeRequests'))}</th>
            <th>${escapeHtml(tt('candidates.table.colGuard'))}</th>
            <th>${escapeHtml(tt('candidates.table.colNextStep'))}</th>
            <th>${escapeHtml(tt('candidates.table.colSourceSlot'))}</th>
            <th class="sticky-col-right">${escapeHtml(tt('candidates.table.colActions'))}</th>
          </tr>
        </thead>
        <tbody>
          ${state.candidates.map((candidate) => {
            // 流程阶段已包含简历相关状态（已索/已收/已下载），列表层面不再重复展示「简历状态」
            // 仅在尚未推进到 resume_* 阶段且简历状态有内容时，作为副信息附在流程阶段下方
            const lifecycle = candidate.lifecycle_status || '';
            const isResumePhase = lifecycle.startsWith('resume_');
            const showResumeSubLabel = !isResumePhase && candidate.resume_state && candidate.resume_state !== 'not_requested';
            return `
            <tr class="table-row-action" onclick='openCandidateDetailDrawer(${JSON.stringify(candidate.id)})'>
              ${downloadMode ? `
                <td class="candidate-select-column sticky-col-left" onclick="event.stopPropagation()">
                  <input
                    type="checkbox"
                    ${state.selectedCandidateIds.includes(candidate.id) ? 'checked' : ''}
                    ${isResumeDownloadable(candidate) ? '' : 'disabled'}
                    onclick="event.stopPropagation()"
                    ${CandidateUiHelpers.buildCandidateSelectionOnChangeAttr('toggleCandidateSelection', candidate.id)}
                  />
                </td>
              ` : ''}
              ${exportMode ? `
                <td class="candidate-select-column sticky-col-left" onclick="event.stopPropagation()">
                  <input
                    type="checkbox"
                    ${state.selectedCandidateIds.includes(candidate.id) ? 'checked' : ''}
                    onclick="event.stopPropagation()"
                    ${CandidateUiHelpers.buildCandidateSelectionOnChangeAttr('toggleCandidateExportSelection', candidate.id)}
                  />
                </td>
              ` : ''}
              <td class="${nameStickyClass}">
                ${escapeHtml(candidate.name || '-')}
                <div class="muted">${escapeHtml(candidate.boss_encrypt_geek_id || '-')}</div>
              </td>
              ${admin ? `<td>${escapeHtml(candidate.hr_name || tt('candidates.table.hrUnassigned'))}</td>` : ''}
              <td>${escapeHtml(candidate.job_name || '-')}</td>
              <td>${escapeHtml(candidate.age || '-')}</td>
              <td>${escapeHtml(candidate.education || '-')}</td>
              <td>${escapeHtml(candidate.experience || '-')}</td>
              <td>${escapeHtml(candidate.city || '-')}</td>
              <td>
                <span class="${getLifecycleBadgeClass(candidate.lifecycle_status)}">
                  ${escapeHtml(formatLifecycleStatus(candidate.lifecycle_status))}
                </span>
                ${showResumeSubLabel ? `<div class="muted" title="${escapeHtml(tt('candidates.column.resume'))}">${escapeHtml(tt('candidates.table.resumeSubLabel', { state: formatResumeState(candidate.resume_state) }))}</div>` : ''}
              </td>
              <td class="candidate-contact-cell">${renderCandidateContactValue(candidate.phone, tt('candidates.table.contactNotCollected'))}</td>
              <td class="candidate-contact-cell">${renderCandidateContactValue(candidate.wechat, tt('candidates.table.contactNotCollected'))}</td>
              <td>${formatDateTime(candidate.created_at)}</td>
              <td>${formatDateTime(candidate.last_activity_at || candidate.last_inbound_at || candidate.last_outbound_at)}</td>
              <td>${formatDateTime(candidate.resume_received_at)}</td>
              <td>${candidate.resume_request_count ?? 0}</td>
              <td>
                <span class="${getGuardBadgeClass(candidate.guard_status)}">
                  ${escapeHtml(formatGuardStatus(candidate.guard_status))}
                </span>
              </td>
              <td>${renderCandidateNextStepCell(candidate)}</td>
              <td>${renderCandidateSourceSlotCell(candidate)}</td>
              <td class="sticky-col-right">
                <button
                  class="button-secondary button-compact"
                  onclick='event.stopPropagation(); openCandidateDetailDrawer(${JSON.stringify(candidate.id)})'
                >
                  ${escapeHtml(tt('candidates.table.viewDetail'))}
                </button>
              </td>
            </tr>
          `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;
}

function renderCandidatePagination() {
  const { page, pageSize, total, totalPages } = state.candidatePagination;
  return renderUnifiedPagination({
    page, pageSize, total, totalPages,
    onPage: 'goToCandidatePage',
    onPageSize: 'changeCandidatePageSize',
    showPageSizeSelector: true
  });
}

// 统一的分页器组件，候选人列表与任务列表共用
function renderUnifiedPagination({ page = 1, pageSize, total = 0, totalPages = 0, onPage, onPageSize, showPageSizeSelector = false } = {}) {
  if (!total) return '';
  const safeTotalPages = Math.max(totalPages || 1, 1);
  const start = Math.max(1, page - 2);
  const end = Math.min(safeTotalPages, page + 2);
  const pageNumbers = [];
  for (let current = start; current <= end; current += 1) pageNumbers.push(current);

  const sizeSelector = showPageSizeSelector && onPageSize
    ? `
      <select class="pagination-select" onchange="${onPageSize}(this.value)">
        ${[20, 50, 100].map((size) => `
          <option value="${size}" ${pageSize === size ? 'selected' : ''}>${size}</option>
        `).join('')}
      </select>
      <span class="muted" style="margin-right:8px">${escapeHtml(tt('pagination.perPageUnit'))}</span>
    `
    : '';

  return `
    <div class="candidate-pagination">
      <div class="muted">${escapeHtml(tt('pagination.totalRecords', { n: total }))}${showPageSizeSelector ? escapeHtml(tt('pagination.perPageLabel')) : ''}</div>
      ${sizeSelector}
      <div class="candidate-page-actions">
        <button class="button-secondary button-compact" onclick="${onPage}(${page - 1})" ${page <= 1 ? 'disabled' : ''}>
          ${escapeHtml(tt('pagination.prev'))}
        </button>
        ${pageNumbers.map((pageNumber) => `
          <button
            class="button-secondary button-compact ${pageNumber === page ? 'is-current-page' : ''}"
            onclick="${onPage}(${pageNumber})"
          >
            ${pageNumber}
          </button>
        `).join('')}
        <button class="button-secondary button-compact" onclick="${onPage}(${page + 1})" ${page >= safeTotalPages ? 'disabled' : ''}>
          ${escapeHtml(tt('pagination.next'))}
        </button>
      </div>
    </div>
  `;
}

function renderCandidateContactValue(value, emptyText = '-') {
  if (!value) {
    return `<span class="muted">${escapeHtml(emptyText)}</span>`;
  }
  return `<span class="candidate-contact-value">${escapeHtml(value)}</span>`;
}

// PRD §6.9：派生"下一步来源"标签 —— 不调新 API，仅用现有 candidate 字段。
//   guard_status='unsuitable' 是终态：根据 workflow_metadata.unfit_layer 区分 B/C/D
//   否则按 lifecycle 推断下一步将由 Plan / 候选人来信 / LLM 处理
function deriveCandidateNextStep(candidate) {
  const meta = candidate.workflow_metadata || {};
  const guard = candidate.guard_status || 'active';

  if (guard === 'unsuitable') {
    const layer = meta.unfit_layer || meta.unfitLayer || null;
    if (layer === 'B') return { key: 'tagFilter', tone: 'warning' };
    if (layer === 'C') return { key: 'resumeKeyword', tone: 'warning' };
    if (layer === 'D') return { key: 'aiFilter', tone: 'warning' };
    return { key: 'unfitGeneric', tone: 'warning' };
  }

  // 候选人来信优先：last_inbound_at 比 last_outbound_at 新
  const inboundAt = candidate.last_inbound_at ? new Date(candidate.last_inbound_at).getTime() : 0;
  const outboundAt = candidate.last_outbound_at ? new Date(candidate.last_outbound_at).getTime() : 0;
  if (inboundAt > 0 && inboundAt > outboundAt) {
    return { key: 'inbound', tone: 'primary' };
  }

  const lifecycle = candidate.lifecycle_status || '';
  if (lifecycle === 'discovered' || lifecycle === '') {
    return { key: 'planSchedule', tone: 'muted' };
  }
  if (lifecycle.startsWith('greeted') || lifecycle.startsWith('contacted')) {
    return { key: 'followup', tone: 'muted' };
  }
  if (lifecycle.startsWith('resume_')) {
    return { key: 'resumeStage', tone: 'muted' };
  }
  return { key: 'planSchedule', tone: 'muted' };
}

function renderCandidateNextStepCell(candidate) {
  const step = deriveCandidateNextStep(candidate);
  const labelKey = `candidates.nextStep.${step.key}`;
  const cls = step.tone === 'warning' ? 'badge badge-warning'
    : step.tone === 'primary' ? 'badge badge-info'
    : 'badge';
  return `<span class="${cls}">${escapeHtml(tt(labelKey))}</span>`;
}

function formatPlanSlotMinute(minute) {
  const m = Number(minute);
  if (!Number.isFinite(m) || m < 0) return null;
  const hh = String(Math.floor(m / 60)).padStart(2, '0');
  const mm = String(m % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatPlanSlotRunDateLabel(runDate) {
  if (!runDate) return null;
  const d = new Date(runDate);
  if (Number.isNaN(d.getTime())) return null;
  const dowKeys = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const today = new Date();
  const sameDay = d.getFullYear() === today.getFullYear()
    && d.getMonth() === today.getMonth()
    && d.getDate() === today.getDate();
  const dowLabel = tt(`agentSchedule.dow.${dowKeys[d.getDay()]}`);
  if (sameDay) return tt('candidates.sourceSlot.todayWithDow', { dow: dowLabel });
  const md = `${String(d.getMonth() + 1).padStart(2, '0')}/${String(d.getDate()).padStart(2, '0')}`;
  return tt('candidates.sourceSlot.dateWithDow', { date: md, dow: dowLabel });
}

function renderCandidateSourceSlotCell(candidate) {
  if (!candidate || !candidate.plan_slot_type) {
    return `<span class="muted">-</span>`;
  }
  const start = formatPlanSlotMinute(candidate.plan_slot_start_minute);
  const end = formatPlanSlotMinute(candidate.plan_slot_end_minute);
  const typeKey = candidate.plan_slot_type === 'greeting'
    ? 'agentSchedule.slot.typeGreeting'
    : 'agentSchedule.slot.typeFollowup';
  const typeLabel = tt(typeKey);
  const dateLabel = formatPlanSlotRunDateLabel(candidate.plan_slot_run_date);
  const timeLine = start && end ? `${start}–${end}` : '';
  const lines = [
    `<strong>${escapeHtml(typeLabel)}</strong>`,
    timeLine ? `<div class="muted" style="font-size:12px;">${escapeHtml(timeLine)}</div>` : '',
    dateLabel ? `<div class="muted" style="font-size:12px;">${escapeHtml(dateLabel)}</div>` : ''
  ].filter(Boolean).join('');
  return lines || `<span class="muted">-</span>`;
}

// PRD §6.9 详情：cooldown 倒计时 —— 静态分钟数 + "将于 HH:MM 解锁"提示
function renderCooldownCountdown(remainingMinutes) {
  const mins = Number(remainingMinutes ?? 0);
  if (!Number.isFinite(mins) || mins <= 0) {
    return `<span class="muted">${escapeHtml(tt('candidateDetail.cooldown.ready'))}</span>`;
  }
  const unlockAt = new Date(Date.now() + mins * 60 * 1000);
  const hh = String(unlockAt.getHours()).padStart(2, '0');
  const mm = String(unlockAt.getMinutes()).padStart(2, '0');
  const display = mins >= 60
    ? `${Math.floor(mins / 60)}h ${mins % 60}m`
    : `${mins} ${tt('candidateDetail.followup.minutes')}`;
  return `${escapeHtml(display)} <span class="muted">(${escapeHtml(tt('candidateDetail.cooldown.unlockAt', { time: `${hh}:${mm}` }))})</span>`;
}

// PRD §6.9 详情：最近一次"规则直接判断 vs LLM 建议"的来源链路。
// 数据源：candidate.workflow_metadata（source-loop 在 upsertCandidate 写入的 decision/priority/reasoning）
function renderDecisionProvenance(candidate) {
  const meta = candidate.workflow_metadata || {};
  const tier = meta.priority || meta.tier || null;        // 'A'/'B'/'C'/'D' 或 null
  const decision = meta.decision || null;                 // 'greet' / 'skip' / ...
  const reasoning = meta.reasoning || meta.reason || null;
  const evaluationMode = meta.evaluationMode || null;
  if (!tier && !decision && !reasoning) {
    return `
      <div class="status-box" style="grid-column:1/-1;">
        <span class="muted">${escapeHtml(tt('candidateDetail.provenance.title'))}</span>
        <span class="muted">${escapeHtml(tt('candidateDetail.provenance.none'))}</span>
      </div>
    `;
  }
  const isRuleHit = Boolean(meta.unfitLayer) && (tier === 'A' || tier === 'B' || tier === 'C');
  const sourceLabelKey = isRuleHit
    ? 'candidateDetail.provenance.rule'
    : (tier === 'D' ? 'candidateDetail.provenance.aiFilter' : 'candidateDetail.provenance.llm');
  const tierLabel = tier ? `Tier ${tier}` : '';
  const decisionLabel = decision || '—';
  return `
    <div class="status-box" style="grid-column:1/-1;">
      <span class="muted">${escapeHtml(tt('candidateDetail.provenance.title'))}</span>
      <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;">
        <span><span class="badge ${isRuleHit ? 'badge-warning' : 'badge-info'}">${escapeHtml(tt(sourceLabelKey))}</span> ${tierLabel ? `<span class="muted">· ${escapeHtml(tierLabel)}</span>` : ''}</span>
        <span class="muted" style="font-size:12px;">${escapeHtml(tt('candidateDetail.provenance.decision'))}: <strong>${escapeHtml(decisionLabel)}</strong>${evaluationMode ? ` · ${escapeHtml(evaluationMode)}` : ''}</span>
        ${reasoning ? `<span class="muted" style="font-size:12px;">${escapeHtml(tt('candidateDetail.provenance.reasoning'))}: ${escapeHtml(String(reasoning).slice(0, 200))}</span>` : ''}
      </div>
    </div>
  `;
}

function toggleCandidateSelection(candidateId, checked) {
  if (!isCandidateDownloadMode()) {
    return;
  }

  const candidate = state.candidates.find((item) => item.id === candidateId);
  if (checked && candidate && !isResumeDownloadable(candidate)) {
    return;
  }

  const selectedCandidateIds = new Set(state.selectedCandidateIds);
  if (checked) {
    selectedCandidateIds.add(candidateId);
  } else {
    selectedCandidateIds.delete(candidateId);
  }

  state.selectedCandidateIds = Array.from(selectedCandidateIds);
  state.candidateBulkDownload.error = '';
  state.candidateBulkDownload.success = '';
  render();
}

function toggleCandidatePageSelection(checked) {
  if (!isCandidateDownloadMode()) {
    return;
  }

  const selectedCandidateIds = new Set(state.selectedCandidateIds);

  for (const candidate of state.candidates) {
    if (!isResumeDownloadable(candidate)) {
      continue;
    }
    if (checked) {
      selectedCandidateIds.add(candidate.id);
    } else {
      selectedCandidateIds.delete(candidate.id);
    }
  }

  state.selectedCandidateIds = Array.from(selectedCandidateIds);
  state.candidateBulkDownload.error = '';
  state.candidateBulkDownload.success = '';
  render();
}

function clearCandidateSelection() {
  state.selectedCandidateIds = [];
  state.candidateBulkDownload.error = '';
  state.candidateBulkDownload.success = '';
  state.candidateExport.error = '';
  state.candidateExport.success = '';
  render();
}

function toggleCandidateExportPageSelection(checked) {
  if (!isCandidateExportMode()) {
    return;
  }

  const set = new Set(state.selectedCandidateIds);
  for (const candidate of state.candidates) {
    if (checked) {
      set.add(candidate.id);
    } else {
      set.delete(candidate.id);
    }
  }

  state.selectedCandidateIds = Array.from(set);
  state.candidateExport.error = '';
  state.candidateExport.success = '';
  render();
}

async function downloadSelectedCandidateResumes() {
  if (!isCandidateDownloadMode() || !state.selectedCandidateIds.length || state.candidateBulkDownload.loading) {
    return;
  }

  state.candidateBulkDownload.loading = true;
  state.candidateBulkDownload.error = '';
  state.candidateBulkDownload.success = '';
  render();

  try {
    const response = await fetch(apiUrl('/api/candidates/bulk-resume-download'), {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        candidateIds: state.selectedCandidateIds
      })
    });

    if (!response.ok) {
      let message = tt('toast.bulk.downloadFail');
      try {
        const payload = await response.json();
        message = payload.message || payload.error || message;
      } catch (_) {}
      throw new Error(message);
    }

    const blob = await response.blob();
    const objectUrl = URL.createObjectURL(blob);
    const link = document.createElement('a');
    const bundleCount = Number(response.headers.get('X-Resume-Bundle-Count') || '0');
    const skippedCount = Number(response.headers.get('X-Resume-Bundle-Skipped') || '0');

    link.href = objectUrl;
    link.download = parseDownloadFileName(response.headers.get('Content-Disposition')) || 'candidate-resumes.zip';
    document.body.appendChild(link);
    link.click();
    document.body.removeChild(link);
    URL.revokeObjectURL(objectUrl);

    state.selectedCandidateIds = [];
    state.candidateBulkDownload.success = skippedCount > 0
      ? tt('toast.bulk.downloadSuccess.partial', { count: bundleCount, count2: skippedCount })
      : tt('toast.bulk.downloadSuccess.all', { count: bundleCount });
  } catch (error) {
    state.candidateBulkDownload.error = error.message;
  } finally {
    state.candidateBulkDownload.loading = false;
    render();
  }
}

function parseDownloadFileName(disposition) {
  if (!disposition) {
    return '';
  }

  const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i);
  if (utf8Match) {
    try {
      return decodeURIComponent(utf8Match[1]);
    } catch (_) {}
  }

  const fallbackMatch = disposition.match(/filename="([^"]+)"/i);
  return fallbackMatch ? fallbackMatch[1] : '';
}

async function updateCandidateGuardStatus(candidateId, guardStatus, selectEl) {
  const previous = state.candidateDetailDrawer.item?.guard_status;
  if (previous === guardStatus) return;
  if (selectEl) selectEl.disabled = true;
  try {
    await fetchJson(`/api/candidates/${encodeURIComponent(candidateId)}/guard-status`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ guardStatus })
    });
    if (state.candidateDetailDrawer.item && state.candidateDetailDrawer.candidateId === candidateId) {
      state.candidateDetailDrawer.item = { ...state.candidateDetailDrawer.item, guard_status: guardStatus };
    }
    const c = state.candidates.find((x) => x.id === candidateId);
    if (c) c.guard_status = guardStatus;
    render();
  } catch (err) {
    alert(tt('toast.update.fail', { error: err.message }));
    if (selectEl && previous) selectEl.value = previous;
  } finally {
    if (selectEl) selectEl.disabled = false;
  }
}

async function openCandidateDetailDrawer(candidateId) {
  state.candidateDetailDrawer = {
    open: true,
    candidateId,
    loading: true,
    error: '',
    item: null
  };
  render();

  try {
    const result = await fetchJson(`/api/candidates/${encodeURIComponent(candidateId)}`);
    if (state.candidateDetailDrawer.candidateId !== candidateId) {
      return;
    }

    state.candidateDetailDrawer.loading = false;
    state.candidateDetailDrawer.item = result.item;
    render();
  } catch (error) {
    if (state.candidateDetailDrawer.candidateId !== candidateId) {
      return;
    }

    state.candidateDetailDrawer.loading = false;
    state.candidateDetailDrawer.error = error.message;
    render();
  }
}

function closeCandidateDetailDrawer() {
  state.candidateDetailDrawer = {
    open: false,
    candidateId: null,
    loading: false,
    error: '',
    item: null
  };
  render();
}

function renderCandidateDetailDrawer() {
  if (!state.candidateDetailDrawer.open) {
    return '';
  }

  const item = state.candidateDetailDrawer.item;
  const timeline = item ? buildCandidateTimeline(item) : [];

  return `
    <div class="drawer-backdrop" onclick="closeCandidateDetailDrawer()">
      <aside class="candidate-drawer" onclick="event.stopPropagation()">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('candidateDetail.drawer.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(item?.name || tt('candidateDetail.drawer.fallbackName'))}</h3>
            <p class="card-subtitle">
              ${item ? `${escapeHtml(item.job_name || '-')} · ${escapeHtml(item.boss_encrypt_geek_id || '-')}` : escapeHtml(tt('candidateDetail.drawer.loading'))}
            </p>
          </div>
          <button class="button-secondary" onclick="closeCandidateDetailDrawer()">${escapeHtml(tt('common.action.close'))}</button>
        </div>
        ${state.candidateDetailDrawer.loading ? `<div class="empty-state">${escapeHtml(tt('candidateDetail.drawer.loadingState'))}</div>` : ''}
        ${state.candidateDetailDrawer.error ? `<div class="inline-status inline-status-error">${escapeHtml(state.candidateDetailDrawer.error)}</div>` : ''}
        ${item ? `
          <div class="candidate-detail-sections">
            <section class="candidate-detail-section">
              <div class="candidate-detail-grid">
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.status.lifecycle'))}</span>
                  <strong>${escapeHtml(formatLifecycleStatus(item.lifecycle_status))}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.status.resume'))}</span>
                  <strong>${escapeHtml(formatResumeState(item.resume_state))}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.status.followup'))}</span>
                  <strong>
                    <select class="inline-select" onchange="updateCandidateGuardStatus(${item.id}, this.value, this)">
                      ${[
                        { value: 'active', label: tt('candidate.guard.active') },
                        { value: 'manual_hold', label: tt('candidate.guard.manualHold') },
                        { value: 'do_not_contact', label: tt('candidate.guard.doNotContact') },
                        { value: 'job_closed', label: tt('candidate.guard.jobClosed') }
                      ].map((opt) => `<option value="${opt.value}" ${item.guard_status === opt.value ? 'selected' : ''}>${escapeHtml(opt.label)}</option>`).join('')}
                    </select>
                  </strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.status.resumeRequestCount'))}</span>
                  <strong>${item.resume_request_count ?? 0}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.status.lastResumeRequestedAt'))}</span>
                  <strong>${formatDateTime(item.last_resume_requested_at)}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.status.lastInboundAt'))}</span>
                  <strong>${formatDateTime(item.last_inbound_at)}</strong>
                </div>
              </div>
            </section>
            ${renderSourceProfileSection(item)}
            <section class="candidate-detail-section">
              <div class="card-header">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('candidateDetail.followup.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('candidateDetail.followup.nextAction'))}</h4>
                </div>
              </div>
              <div class="candidate-followup-box">
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.followup.allowOutreach'))}</span>
                  <strong>${escapeHtml(item.followupDecision?.allowed ? tt('candidateDetail.followup.allow') : tt('candidateDetail.followup.deny'))}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.followup.reason'))}</span>
                  <strong>${escapeHtml(formatFollowupReason(item.followupDecision?.reason) || tt('candidateDetail.followup.reasonNone'))}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.followup.recommendedAction'))}</span>
                  <strong>${escapeHtml(formatFollowupActionLabel(item.followupDecision?.recommendedAction || 'manual_review'))}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidateDetail.followup.cooldownRemaining'))}</span>
                  <strong>${renderCooldownCountdown(item.followupDecision?.cooldownRemainingMinutes)}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidates.table.colNextStep'))}</span>
                  <strong>${renderCandidateNextStepCell(item)}</strong>
                </div>
                <div class="status-box">
                  <span class="muted">${escapeHtml(tt('candidates.table.colSourceSlot'))}</span>
                  <strong>${renderCandidateSourceSlotCell(item)}</strong>
                </div>
                ${renderDecisionProvenance(item)}
              </div>
            </section>
            <section class="candidate-detail-section">
              <div class="card-header">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('candidateDetail.timeline.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('candidateDetail.timeline.recent'))}</h4>
                </div>
              </div>
              ${timeline.length ? `
                <div class="candidate-timeline">
                  ${timeline.map((event) => `
                    <div class="candidate-timeline-item">
                      <div class="candidate-timeline-dot"></div>
                      <div>
                        <div class="list-title">${escapeHtml(event.title)}</div>
                        <div class="list-desc">${escapeHtml(event.description || tt('candidateDetail.timeline.defaultDescription'))}</div>
                      </div>
                      <div class="muted">${formatDateTime(event.occurredAt)}</div>
                    </div>
                  `).join('')}
                </div>
              ` : `<div class="empty-state">${escapeHtml(tt('candidateDetail.timeline.empty'))}</div>`}
            </section>
            ${renderLlmEvaluationSection(item)}
            ${renderFullResumeSection(item)}
            <section class="candidate-detail-section">
              <div class="card-header">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('candidateDetail.attachment.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('candidateDetail.attachment.history'))}</h4>
                </div>
              </div>
              <div class="candidate-detail-stack">
                ${renderAttachmentList(item.attachments)}
                ${renderRelatedJobs(item.relatedJobs)}
              </div>
            </section>
          </div>
        ` : ''}
      </aside>
    </div>
  `;
}

function renderLlmEvaluationSection(item) {
  const evaluation = buildCandidateEvaluation(item);
  if (!evaluation) return '';

  const decisionClass = evaluation.action === 'skip' ? 'badge-danger' : 'badge-success';
  const tierClassMap = { A: 'badge-success', B: 'badge-info', C: 'badge-warning' };
  const tierClass = tierClassMap[evaluation.priority] || 'badge-neutral';
  const facts = evaluation.facts || {};
  const factsHtml = Object.keys(facts).length > 0
    ? Object.entries(facts).map(([k, v]) =>
        `<div class="eval-fact-row">
          <span class="eval-fact-key">${escapeHtml(k)}</span>
          <span class="eval-fact-value">${escapeHtml(String(v))}</span>
        </div>`
      ).join('')
    : `<span class="eval-empty">${escapeHtml(tt('candidateDetail.eval.none'))}</span>`;
  const evidenceHtml = Array.isArray(evaluation.requirementEvidence) && evaluation.requirementEvidence.length
    ? `<ul class="eval-evidence-list">
        ${evaluation.requirementEvidence.map((itemText) => `<li>${escapeHtml(itemText)}</li>`).join('')}
      </ul>`
    : `<span class="eval-empty">${escapeHtml(tt('candidateDetail.eval.none'))}</span>`;
  const unsupportedFiltersSep = (window.i18n && typeof window.i18n.getLocale === 'function' && window.i18n.getLocale() === 'en') ? ', ' : '、';
  const unsupportedFiltersHtml = Array.isArray(evaluation.unsupportedFilters) && evaluation.unsupportedFilters.length
    ? `<p class="eval-unsupported">${escapeHtml(tt('candidateDetail.eval.unsupportedFilters', { filters: evaluation.unsupportedFilters.join(unsupportedFiltersSep) }))}</p>`
    : '';

  return `
    <section class="candidate-detail-section">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('candidateDetail.eval.eyebrow'))}</p>
          <h4 class="card-title job-detail-section-title">${escapeHtml(tt('candidateDetail.eval.title'))}</h4>
        </div>
      </div>
      <div class="eval-badge-row">
        <span class="badge ${decisionClass} badge-solid">${escapeHtml(evaluation.label)}</span>
        ${evaluation.kind === 'source' ? `<span class="badge ${tierClass} badge-solid">${escapeHtml(tt('candidateDetail.eval.priority'))} ${escapeHtml(evaluation.priority)}</span>` : ''}
        ${evaluation.kind === 'followup' ? `<span class="badge badge-neutral">${escapeHtml(tt('candidateDetail.eval.source'))} ${escapeHtml(evaluation.source || 'llm')}</span>` : ''}
      </div>
      <div class="eval-block">
        <p class="eval-block-label">${escapeHtml(tt('candidateDetail.eval.reason'))}</p>
        <p class="eval-block-body">${escapeHtml(evaluation.reason)}</p>
      </div>
      <div class="eval-block">
        <p class="eval-block-label">${escapeHtml(tt('candidateDetail.eval.evidence'))}</p>
        <div class="eval-block-body">
          ${evidenceHtml}
          ${unsupportedFiltersHtml}
        </div>
      </div>
      ${evaluation.kind === 'source' ? `
        <div class="eval-block">
          <p class="eval-block-label">${escapeHtml(tt('candidateDetail.eval.facts'))}</p>
          <div class="eval-block-body">
            ${factsHtml}
          </div>
        </div>
      ` : ''}
    </section>
  `;
}

function renderSourceProfileSection(item) {
  const rows = buildCandidateSourceProfileRows(item);
  if (!rows.length) return '';
  const sourceProfileSource = item.profile_metadata?.sourceProfileSource
    || item.workflow_metadata?.sourceProfileSource
    || '';
  const isChatPanelProfile = sourceProfileSource === 'chat_panel';
  const titleKey = isChatPanelProfile
    ? 'candidateDetail.sourceProfile.chatTitle'
    : 'candidateDetail.sourceProfile.title';
  const subtitleKey = isChatPanelProfile
    ? 'candidateDetail.sourceProfile.chatSubtitle'
    : 'candidateDetail.sourceProfile.subtitle';

  return `
    <section class="candidate-detail-section source-profile-section">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('candidateDetail.sourceProfile.eyebrow'))}</p>
          <h4 class="card-title job-detail-section-title">${escapeHtml(tt(titleKey))}</h4>
          <p class="card-subtitle">${escapeHtml(tt(subtitleKey))}</p>
        </div>
      </div>
      <div class="source-profile-grid">
        ${rows.map((row) => `
          <div class="source-profile-item source-profile-item-${escapeHtml(row.layout || 'compact')}">
            <span class="muted">${escapeHtml(row.label)}</span>
            <strong>${escapeHtml(row.value)}</strong>
          </div>
        `).join('')}
      </div>
    </section>
  `;
}

function renderFullResumeSection(item) {
  const meta = item.profile_metadata || {};
  const text = meta.fullResumeText;
  if (!text) return '';
  const sections = buildResumeTextSections(text);

  const readAt = meta.resumeReadAt ? formatDateTime(meta.resumeReadAt) : '';
  const mode = meta.evaluationMode || '';
  const subtitle = [
    readAt ? tt('candidateDetail.resume.capturedAt', { time: readAt }) : '',
    mode === 'full_resume_detail' ? tt('candidateDetail.resume.sourceFullScroll') : ''
  ].filter(Boolean).join(' · ');

  return `
    <section class="candidate-detail-section">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('candidateDetail.resume.eyebrow'))}</p>
          <h4 class="card-title job-detail-section-title">${escapeHtml(tt('candidateDetail.resume.title'))}</h4>
          ${subtitle ? `<p class="card-subtitle">${escapeHtml(subtitle)}</p>` : ''}
        </div>
      </div>
      ${sections.length ? `
        <div class="candidate-resume-section-list">
          ${sections.map((section) => `
            <div class="candidate-resume-section-block">
              <p class="candidate-resume-section-title">${escapeHtml(section.title)}</p>
              <pre class="candidate-resume-text-pre">${escapeHtml(section.body)}</pre>
            </div>
          `).join('')}
        </div>
      ` : `
        <div class="candidate-resume-text">
          <pre class="candidate-resume-text-pre">${escapeHtml(text)}</pre>
        </div>
      `}
    </section>
  `;
}

function renderAttachmentList(attachments = []) {
  if (!attachments.length) {
    return `<div class="empty-state">${escapeHtml(tt('candidateDetail.attachment.empty'))}</div>`;
  }

  return `
    <div class="candidate-sublist">
      ${attachments.map((attachment) => `
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(attachment.file_name || tt('candidateDetail.attachment.unnamed'))}</p>
            <p class="list-desc">
              ${renderResumePreviewLink(attachment.stored_path)}
              ${attachment.stored_path ? ' · ' : ''}
              ${escapeHtml(formatResumeState(attachment.status === 'downloaded' ? 'downloaded' : 'received'))}
            </p>
          </div>
          <span class="badge ${attachment.status === 'downloaded' ? 'badge-success' : 'badge-warning'}">
            ${escapeHtml(formatAttachmentStatus(attachment.status))}
          </span>
        </div>
      `).join('')}
    </div>
  `;
}

function renderResumePreviewLink(value) {
  const href = apiUrl(buildResumePreviewUrl(value));

  if (!href) {
    return escapeHtml(value || tt('candidateDetail.attachment.notStored'));
  }

  return `<a href="${escapeHtml(href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(value)}</a>`;
}

function renderRelatedJobs(relatedJobs = []) {
  if (!relatedJobs.length) {
    return `<div class="empty-state">${escapeHtml(tt('candidateDetail.relatedJobs.empty'))}</div>`;
  }

  return `
    <div class="candidate-sublist">
      ${relatedJobs.map((job) => `
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(job.job_name || job.job_key)}</p>
            <p class="list-desc">${escapeHtml(job.job_key || '-')}</p>
          </div>
          <div class="candidate-related-badges">
            <span class="${getLifecycleBadgeClass(job.lifecycle_status)}">${escapeHtml(formatLifecycleStatus(job.lifecycle_status))}</span>
            <span class="${getResumeBadgeClass(job.resume_state)}">${escapeHtml(formatResumeState(job.resume_state))}</span>
          </div>
        </div>
      `).join('')}
    </div>
  `;
}

function renderWorkConfigPanel() {
  const wc = state.workConfig;
  const windows = wc?.work_windows || [{ start: '09:00', end: '18:00' }];

  const windowRows = windows.map((w, idx) => `
    <div class="wc-chip">
      <input class="wc-chip-time" type="time" value="${w.start || '09:00'}" onchange="updateWorkWindow(${idx}, 'start', this.value)" />
      <span class="wc-chip-sep">-</span>
      <input class="wc-chip-time" type="time" value="${w.end || '18:00'}" onchange="updateWorkWindow(${idx}, 'end', this.value)" />
      ${windows.length > 1 ? `<button type="button" class="wc-chip-del" onclick="removeWorkWindow(${idx})" title="${escapeHtml(tt('workConfig.deleteHint'))}">✕</button>` : ''}
    </div>
  `).join('');

  return `
    <div class="wc-bar">
      <span class="wc-bar-label">${escapeHtml(tt('workConfig.label'))}</span>
      <span class="wc-bar-sep"></span>
      <div class="wc-windows">${windowRows}</div>
      <button type="button" class="wc-add-btn" onclick="addWorkWindow()">${escapeHtml(tt('workConfig.addWindow'))}</button>
      <button class="wc-save-btn" onclick="saveWorkConfig()" ${state.workConfigSaving ? 'disabled' : ''}>
        ${escapeHtml(state.workConfigSaving ? tt('workConfig.saving') : tt('workConfig.save'))}
      </button>
      ${state.workConfigSaved ? `<span class="wc-saved-tip">${escapeHtml(tt('workConfig.saved'))}</span>` : ''}
      ${state.workConfigError ? `<span class="wc-error-tip">${escapeHtml(state.workConfigError)}</span>` : ''}
    </div>
  `;
}

function buildScheduleRawSnapshot({ taskType, priority, cooldownMinutes, dailyMaxRuns, payload = {} }) {
  return {
    priority: Number(priority) || 5,
    cooldownMinutes: Number(cooldownMinutes) || 60,
    dailyMaxRuns: Number.isFinite(Number(dailyMaxRuns)) ? Number(dailyMaxRuns) : 0,
    payload: sanitizePayloadByTaskType(taskType, payload)
  };
}

function buildScheduleModalSimpleSnapshot(form = {}) {
  return JSON.stringify({
    jobKey: form.jobKey || '',
    taskType: form.taskType || 'source',
    pace: form.pace || 'standard',
    targetCount: form.targetCount ?? 5,
    maxThreads: form.maxThreads ?? 20,
    recommendTab: form.recommendTab || 'default',
    interactionTypes: Array.isArray(form.interactionTypes) ? form.interactionTypes : ['request_resume'],
    rechatMaxScanDays: form.rechatMaxScanDays ?? 7,
    rechatConsecutiveOutboundLimit: form.rechatConsecutiveOutboundLimit ?? 3
  });
}

function createScheduleModalForm(taskType = 'source') {
  const preset = presetToRaw({ taskType, pace: 'standard' });
  const payload = preset.payload || {};
  return {
    jobKey: '',
    taskType,
    pace: 'standard',
    targetCount: payload.targetCount ?? 5,
    maxThreads: payload.maxThreads ?? 20,
    recommendTab: payload.recommendTab || 'default',
    interactionTypes: Array.isArray(payload.interactionTypes) && payload.interactionTypes.length
      ? payload.interactionTypes
      : ['request_resume'],
    rechatMaxScanDays: payload.rechatMaxScanDays ?? 7,
    rechatConsecutiveOutboundLimit: payload.rechatConsecutiveOutboundLimit ?? 3,
    priority: preset.priority ?? 5,
    cooldownMinutes: preset.cooldownMinutes ?? 60,
    dailyMaxRuns: preset.dailyMaxRuns ?? 0,
    enabled: true,
    showAdvanced: false,
    advancedTouched: false,
    originalRaw: null,
    originalSimpleSnapshot: ''
  };
}

function buildScheduleSummary(schedule) {
  const raw = buildScheduleRawSnapshot({
    taskType: schedule.task_type,
    priority: schedule.priority,
    cooldownMinutes: schedule.cooldown_minutes,
    dailyMaxRuns: schedule.daily_max_runs,
    payload: schedule.payload || {}
  });
  const pace = rawToPace({
    taskType: schedule.task_type,
    priority: raw.priority,
    cooldownMinutes: raw.cooldownMinutes,
    dailyMaxRuns: raw.dailyMaxRuns
  });
  return buildSummaryLabel({
    taskType: schedule.task_type,
    pace,
    payload: raw.payload
  });
}

function renderAutomation() {
  return `
    ${renderWorkConfigPanel()}
    <section class="table-card">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('automation.section.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('automation.section.title'))}</h3>
          <p class="card-subtitle">${escapeHtml(tt('automation.section.subtitle'))}</p>
        </div>
        <div class="jobs-header-actions">
          <span class="badge">${escapeHtml(tt('automation.section.countBadge', { n: state.schedules.length }))}</span>
          <button class="button-secondary" onclick="openScheduleModal('create')">${escapeHtml(tt('automation.section.openBtn'))}</button>
        </div>
      </div>
      ${state.schedules.length ? `
        <table>
          <thead>
            <tr>
              <th>${escapeHtml(tt('automation.column.job'))}</th>
              <th>${escapeHtml(tt('automation.column.taskType'))}</th>
              <th>${escapeHtml(tt('automation.column.settings'))}</th>
              <th>${escapeHtml(tt('automation.column.status'))}</th>
              <th>${escapeHtml(tt('automation.column.lastRun'))}</th>
              <th>${escapeHtml(tt('automation.column.actions'))}</th>
            </tr>
          </thead>
          <tbody>
            ${state.schedules.map((schedule) => {
              const jobName = getJobNameByKey(schedule.job_key);
              const summary = buildScheduleSummary(schedule);
              const toggleHint = schedule.enabled ? tt('automation.status.toggleDisable') : tt('automation.status.toggleEnable');
              const statusLabel = schedule.enabled ? tt('automation.status.enabled') : tt('automation.status.disabled');
              const isTriggering = state.triggeringTaskKey === 'schedule:' + schedule.id;

              return `
                <tr>
                  <td>${escapeHtml(jobName)}<div class="muted">${escapeHtml(schedule.job_key)}</div></td>
                  <td>${escapeHtml(formatTaskType(schedule.task_type))}</td>
                  <td>${escapeHtml(summary)}</td>
                  <td>
                    <button
                      class="badge ${schedule.enabled ? 'badge-success' : 'badge-warning'}"
                      style="cursor:pointer;border:none;"
                      onclick='toggleScheduleEnabled(${schedule.id}, ${!schedule.enabled})'
                      title="${escapeHtml(toggleHint)}"
                    >
                      ${escapeHtml(statusLabel)}
                    </button>
                  </td>
                  <td>${formatDateTime(schedule.last_run_at)}</td>
                  <td>
                    <div class="table-actions">
                      <button
                        class="button-secondary button-compact"
                        onclick='triggerScheduleById(${schedule.id}, ${JSON.stringify(schedule.job_key)}, ${JSON.stringify(schedule.task_type)})'
                        ${isTriggering ? 'disabled' : ''}
                        title="${escapeHtml(tt('automation.row.runNowHint'))}"
                      >
                        ${escapeHtml(isTriggering ? tt('automation.row.running') : tt('automation.row.runNow'))}
                      </button>
                      <button
                        class="button-secondary button-compact"
                        onclick='openScheduleModal("view", ${schedule.id})'
                        title="${escapeHtml(tt('automation.row.viewHint'))}"
                      >
                        ${escapeHtml(tt('automation.row.view'))}
                      </button>
                      <button
                        class="button-secondary button-compact"
                        onclick='openScheduleModal("edit", ${schedule.id})'
                        title="${escapeHtml(tt('automation.row.editHint'))}"
                      >
                        ${escapeHtml(tt('automation.row.edit'))}
                      </button>
                      <button
                        class="button-secondary button-compact button-danger"
                        onclick='deleteSchedule(${schedule.id})'
                        title="${escapeHtml(tt('automation.row.deleteHint'))}"
                      >
                        ${escapeHtml(tt('automation.row.delete'))}
                      </button>
                    </div>
                  </td>
                </tr>
              `;
            }).join('')}
          </tbody>
        </table>
      ` : `<div class="empty-state">${escapeHtml(tt('automation.empty'))}</div>`}
    </section>
  `;
}

function renderScheduleModal() {
  if (!state.scheduleModal.open) return '';

  const { mode, form, saving, error } = state.scheduleModal;
  const isView = mode === 'view';
  const isCreate = mode === 'create';
  const openJobs = state.jobs.filter((job) => job.status === 'open');
  const isSource = form.taskType === 'source';
  const titleMap = {
    create: tt('modal.schedule.title.create'),
    edit: tt('modal.schedule.title.edit'),
    view: tt('modal.schedule.title.view')
  };

  const basicSection = `
    <div class="sm-section">
      <div class="sm-section-title">${escapeHtml(tt('schedule.section.basic'))}</div>
      <div class="sm-row">
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.job'))}</span>
          ${isCreate ? `
            <select class="sm-input" onchange="updateScheduleModalForm('jobKey', this.value)">
              <option value="">${escapeHtml(tt('schedule.field.jobPlaceholder'))}</option>
              ${openJobs.map((job) => `
                <option value="${escapeHtml(job.job_key)}" ${form.jobKey === job.job_key ? 'selected' : ''}>
                  ${escapeHtml(job.job_name)} (${escapeHtml(job.city || '-')})
                </option>
              `).join('')}
            </select>
          ` : `<div class="sm-value">${escapeHtml(getJobNameByKey(form.jobKey) || form.jobKey || '-')}</div>`}
        </label>
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.taskType'))}</span>
          ${isCreate ? `
            <select class="sm-input" onchange="handleTaskTypeChange(this.value)">
              <option value="source" ${form.taskType === 'source' ? 'selected' : ''}>${escapeHtml(tt('taskRuns.mode.source'))}</option>
              <option value="followup" ${form.taskType === 'followup' ? 'selected' : ''}>${escapeHtml(tt('taskRuns.mode.followup'))}</option>
            </select>
          ` : `<div class="sm-value">${escapeHtml(formatTaskType(form.taskType))}</div>`}
        </label>
      </div>
    </div>
  `;

  const paceSection = `
    <div class="sm-section">
      <div class="sm-section-title">${escapeHtml(tt('schedule.section.pace'))}</div>
      ${isView ? `
        <div class="sm-value">${escapeHtml(formatPaceLabel(form.pace || 'standard'))}</div>
      ` : `
        <div class="segment-control">
          ${PACE_OPTIONS.filter((option) => option.value !== 'custom').map((option) => `
            <input type="radio" name="schedulePace" id="pace-${option.value}" value="${option.value}"
              ${form.pace === option.value ? 'checked' : ''}
              onchange="applySchedulePacePreset('${option.value}')"
            /><label for="pace-${option.value}">${escapeHtml(option.label)}</label>
          `).join('')}
        </div>
        ${form.pace === 'custom' ? `<span class="sm-hint">${escapeHtml(tt('schedule.hint.paceCustom'))}</span>` : `<span class="sm-hint">${escapeHtml(tt('schedule.hint.paceAuto'))}</span>`}
      `}
    </div>
  `;

  let paramsSection = '';
  if (isSource) {
    paramsSection = `
      <div class="sm-section">
        <div class="sm-section-title">${escapeHtml(tt('schedule.section.execution'))}</div>
        <div class="sm-row">
          <label class="sm-field">
            <span class="sm-label">${escapeHtml(tt('schedule.field.targetCount'))}</span>
            ${isView ? `<div class="sm-value">${form.targetCount || '-'} ${escapeHtml(tt('unit.people'))}</div>` : `
              <div class="sm-input-group">
                <input class="sm-input" type="number" min="1" max="50" value="${form.targetCount}"
                  onchange="updateScheduleModalForm('targetCount', Number(this.value))" />
                <span class="sm-input-suffix">${escapeHtml(tt('unit.people'))}</span>
              </div>
            `}
          </label>
          <div class="sm-field">
            <span class="sm-label">${escapeHtml(tt('schedule.field.recommendTabMode'))}</span>
            ${isView ? `<div class="sm-value">${escapeHtml((form.recommendTab || 'default') === 'default' ? tt('automation.summary.tabDefault') : tt('automation.summary.tabLatest'))}</div>` : `
              <div class="segment-control">
                <input type="radio" name="recommendTab" id="rt-default" value="default"
                  ${(form.recommendTab || 'default') === 'default' ? 'checked' : ''}
                  onchange="updateScheduleModalForm('recommendTab', 'default')"
                /><label for="rt-default">${escapeHtml(tt('automation.summary.tabDefault'))}</label>
                <input type="radio" name="recommendTab" id="rt-latest" value="latest"
                  ${form.recommendTab === 'latest' ? 'checked' : ''}
                  onchange="updateScheduleModalForm('recommendTab', 'latest')"
                /><label for="rt-latest">${escapeHtml(tt('automation.summary.tabLatest'))}</label>
              </div>
            `}
          </div>
        </div>
      </div>
    `;
  } else {
    paramsSection = `
      <div class="sm-section">
        <div class="sm-section-title">${escapeHtml(tt('schedule.section.execution'))}</div>
        <div class="sm-row">
          <label class="sm-field">
            <span class="sm-label">${escapeHtml(tt('schedule.field.maxThreads'))}</span>
            ${isView ? `<div class="sm-value">${form.maxThreads || '-'} ${escapeHtml(tt('unit.items'))}</div>` : `
              <div class="sm-input-group">
                <input class="sm-input" type="number" min="1" max="100" value="${form.maxThreads}"
                  onchange="updateScheduleModalForm('maxThreads', Number(this.value))" />
                <span class="sm-input-suffix">${escapeHtml(tt('unit.items'))}</span>
              </div>
            `}
          </label>
        </div>
        ${form.taskType === 'followup' ? `
        <div class="sm-field" style="margin-top:10px">
          <span class="sm-label">${escapeHtml(tt('schedule.field.interactionTypes'))}</span>
          ${isView ? `<div class="sm-value">${formatAutomationInteractionTypes(form.interactionTypes)}</div>` : `
            <div class="checkbox-group" style="margin-top:6px">
              <label class="checkbox-label"><input type="checkbox" ${(form.interactionTypes || []).includes('request_resume') ? 'checked' : ''} onchange="toggleInteractionType('request_resume', this.checked)" /> ${escapeHtml(tt('action.requestResume'))}</label>
              <label class="checkbox-label"><input type="checkbox" ${(form.interactionTypes || []).includes('exchange_phone') ? 'checked' : ''} onchange="toggleInteractionType('exchange_phone', this.checked)" /> ${escapeHtml(tt('action.exchangePhone'))}</label>
              <label class="checkbox-label"><input type="checkbox" ${(form.interactionTypes || []).includes('exchange_wechat') ? 'checked' : ''} onchange="toggleInteractionType('exchange_wechat', this.checked)" /> ${escapeHtml(tt('action.exchangeWechat'))}</label>
            </div>
          `}
        </div>
        <div class="sm-row" style="margin-top:10px">
          <label class="sm-field">
            <span class="sm-label">${escapeHtml(tt('schedule.field.rechatScanDays'))}</span>
            ${isView ? `<div class="sm-value">${form.rechatMaxScanDays || 7} ${escapeHtml(tt('unit.days'))}</div>` : `
              <div class="sm-input-group">
                <input class="sm-input" type="number" min="1" max="30" value="${form.rechatMaxScanDays ?? 7}"
                  onchange="updateScheduleModalForm('rechatMaxScanDays', Number(this.value))" />
                <span class="sm-input-suffix">${escapeHtml(tt('unit.days'))}</span>
              </div>
            `}
            <span class="sm-hint">${escapeHtml(tt('schedule.hint.rechatScan'))}</span>
          </label>
          <label class="sm-field">
            <span class="sm-label">${escapeHtml(tt('schedule.field.rechatLimit'))}</span>
            ${isView ? `<div class="sm-value">${form.rechatConsecutiveOutboundLimit || 3} ${escapeHtml(tt('unit.times'))}</div>` : `
              <div class="sm-input-group">
                <input class="sm-input" type="number" min="1" max="10" value="${form.rechatConsecutiveOutboundLimit ?? 3}"
                  onchange="updateScheduleModalForm('rechatConsecutiveOutboundLimit', Number(this.value))" />
                <span class="sm-input-suffix">${escapeHtml(tt('unit.times'))}</span>
              </div>
            `}
            <span class="sm-hint">${escapeHtml(tt('schedule.hint.rechatLimit'))}</span>
          </label>
        </div>
        ` : ''}
      </div>
    `;
  }

  const advancedSection = form.showAdvanced ? `
    <div class="sm-section">
      <div class="sm-section-title">${escapeHtml(tt('schedule.section.advanced'))}</div>
      <div class="sm-row sm-row-3">
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.priority'))}</span>
          ${isView ? `<div class="sm-value">P${form.priority ?? 5}</div>` : `
            <input class="sm-input" type="number" min="1" max="99" value="${form.priority ?? 5}"
              onchange="updateScheduleAdvancedField('priority', Number(this.value))" />
          `}
        </label>
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.cooldown'))}</span>
          ${isView ? `<div class="sm-value">${form.cooldownMinutes ?? 60} ${escapeHtml(tt('unit.minutes'))}</div>` : `
            <div class="sm-input-group">
              <input class="sm-input" type="number" min="5" max="1440" value="${form.cooldownMinutes ?? 60}"
                onchange="updateScheduleAdvancedField('cooldownMinutes', Number(this.value))" />
              <span class="sm-input-suffix">${escapeHtml(tt('unit.minutes'))}</span>
            </div>
          `}
        </label>
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.dailyMaxRuns'))}</span>
          ${isView ? `<div class="sm-value">${form.dailyMaxRuns || tt('schedule.field.dailyMaxRuns.unlimited')}</div>` : `
            <input class="sm-input" type="number" min="0" max="100" value="${form.dailyMaxRuns ?? 0}"
              onchange="updateScheduleAdvancedField('dailyMaxRuns', Number(this.value))" />
          `}
        </label>
      </div>
    </div>
  ` : '';

  return `
    <div class="modal-backdrop" onclick="handleScheduleModalBackdropClick(event)">
      <section class="sync-modal schedule-modal" onclick="event.stopPropagation()">
        <div class="sm-header">
          <h3 class="sm-title">${titleMap[mode]}</h3>
          <div class="sm-header-actions">
            ${isView ? `<button class="button-secondary button-compact" onclick="switchScheduleModalToEdit()">${escapeHtml(tt('common.action.edit'))}</button>` : ''}
            <button class="button-secondary button-compact button-muted" onclick="closeScheduleModal()">${escapeHtml(tt('common.action.close'))}</button>
          </div>
        </div>
        ${error ? `<div class="inline-status inline-status-error">${escapeHtml(error)}</div>` : ''}
        <div class="sm-body">
          ${basicSection}
          ${paceSection}
          ${paramsSection}
          ${advancedSection}
          <button class="button-secondary button-compact" onclick="toggleScheduleAdvancedSettings()">
            ${escapeHtml(form.showAdvanced ? tt('schedule.action.toggleAdvanced.hide') : tt('schedule.action.toggleAdvanced.show'))}
          </button>
        </div>
        ${!isView ? `
          <div class="sm-footer">
            <button class="sm-btn-primary" onclick="submitScheduleModal()" ${saving ? 'disabled' : ''}>
              ${escapeHtml(saving ? tt('schedule.action.saving') : tt('common.action.save'))}
            </button>
            <button class="button-secondary button-muted" onclick="closeScheduleModal()">${escapeHtml(tt('common.action.cancel'))}</button>
          </div>
        ` : ''}
      </section>
    </div>
  `;
}

function formatScheduleTime(hour, minute) {
  if (hour === undefined || hour === null) return '-';
  return `${padTime(hour)}:${padTime(minute || 0)}`;
}

function padTime(value) {
  return String(value ?? 0).padStart(2, '0');
}

function formatTaskType(taskType) {
  const keyMap = {
    source: 'taskRuns.mode.source',
    followup: 'taskRuns.mode.followup',
    chat: 'taskRuns.mode.chat',
    download: 'taskRuns.mode.download',
    sync_jobs: 'taskRuns.mode.syncJobs',
    greeting: 'taskRuns.mode.greeting',
    inbox_drain: 'taskRuns.mode.inboxDrain',
    reconcile: 'taskRuns.mode.reconcile'
  };
  return keyMap[taskType] ? tt(keyMap[taskType]) : taskType;
}

function getJobNameByKey(jobKey) {
  const job = state.jobs.find((j) => j.job_key === jobKey);
  return job?.job_name || jobKey;
}

function openScheduleModal(mode, scheduleId) {
  if (mode === 'create') {
    state.scheduleModal = {
      open: true,
      mode: 'create',
      scheduleId: null,
      saving: false,
      error: '',
      form: createScheduleModalForm('source')
    };
  } else {
    const schedule = state.schedules.find((s) => String(s.id) === String(scheduleId));
    if (!schedule) return;
    const raw = buildScheduleRawSnapshot({
      taskType: schedule.task_type,
      priority: schedule.priority,
      cooldownMinutes: schedule.cooldown_minutes,
      dailyMaxRuns: schedule.daily_max_runs,
      payload: schedule.payload || {}
    });
    const pace = rawToPace({
      taskType: schedule.task_type,
      priority: raw.priority,
      cooldownMinutes: raw.cooldownMinutes,
      dailyMaxRuns: raw.dailyMaxRuns
    });
    const payload = raw.payload || {};
    const form = createScheduleModalForm(schedule.task_type);
    form.jobKey = schedule.job_key;
    form.pace = pace;
    form.targetCount = payload.targetCount ?? form.targetCount;
    form.maxThreads = payload.maxThreads ?? form.maxThreads;
    form.recommendTab = payload.recommendTab || form.recommendTab;
    form.interactionTypes = Array.isArray(payload.interactionTypes) && payload.interactionTypes.length
      ? payload.interactionTypes
      : form.interactionTypes;
    form.rechatMaxScanDays = payload.rechatMaxScanDays ?? form.rechatMaxScanDays;
    form.rechatConsecutiveOutboundLimit = payload.rechatConsecutiveOutboundLimit ?? form.rechatConsecutiveOutboundLimit;
    form.priority = raw.priority;
    form.cooldownMinutes = raw.cooldownMinutes;
    form.dailyMaxRuns = raw.dailyMaxRuns;
    form.enabled = schedule.enabled !== false;
    form.originalRaw = {
      priority: raw.priority,
      cooldownMinutes: raw.cooldownMinutes,
      dailyMaxRuns: raw.dailyMaxRuns,
      payload: { ...(schedule.payload || {}) }
    };
    form.originalSimpleSnapshot = buildScheduleModalSimpleSnapshot(form);
    state.scheduleModal = {
      open: true,
      mode,
      scheduleId,
      saving: false,
      error: '',
      form
    };
  }
  render();
}

function closeScheduleModal() {
  state.scheduleModal = {
    open: false,
    mode: 'create',
    scheduleId: null,
    saving: false,
    error: '',
    form: createScheduleModalForm('source')
  };
  render();
}

function handleScheduleModalBackdropClick(event) {
  if (event && event.target === event.currentTarget) {
    return;
  }
}

function switchScheduleModalToEdit() {
  state.scheduleModal.mode = 'edit';
  render();
}

function updateScheduleModalForm(field, value) {
  state.scheduleModal.form[field] = value;
  render();
}

function updateScheduleAdvancedField(field, value) {
  state.scheduleModal.form[field] = value;
  state.scheduleModal.form.advancedTouched = true;
  state.scheduleModal.form.pace = rawToPace({
    taskType: state.scheduleModal.form.taskType,
    priority: state.scheduleModal.form.priority,
    cooldownMinutes: state.scheduleModal.form.cooldownMinutes,
    dailyMaxRuns: state.scheduleModal.form.dailyMaxRuns
  });
  render();
}

function applySchedulePacePreset(pace) {
  const preset = presetToRaw({ taskType: state.scheduleModal.form.taskType, pace });
  const payload = preset.payload || {};
  state.scheduleModal.form.pace = pace;
  state.scheduleModal.form.priority = preset.priority ?? 5;
  state.scheduleModal.form.cooldownMinutes = preset.cooldownMinutes ?? 60;
  state.scheduleModal.form.dailyMaxRuns = preset.dailyMaxRuns ?? 0;
  if (state.scheduleModal.form.taskType === 'source') {
    state.scheduleModal.form.targetCount = payload.targetCount ?? state.scheduleModal.form.targetCount;
    state.scheduleModal.form.recommendTab = payload.recommendTab || state.scheduleModal.form.recommendTab;
  } else {
    state.scheduleModal.form.maxThreads = payload.maxThreads ?? state.scheduleModal.form.maxThreads;
    state.scheduleModal.form.interactionTypes = Array.isArray(payload.interactionTypes) && payload.interactionTypes.length
      ? [...payload.interactionTypes]
      : state.scheduleModal.form.interactionTypes;
    state.scheduleModal.form.rechatMaxScanDays = payload.rechatMaxScanDays ?? state.scheduleModal.form.rechatMaxScanDays;
    state.scheduleModal.form.rechatConsecutiveOutboundLimit = payload.rechatConsecutiveOutboundLimit ?? state.scheduleModal.form.rechatConsecutiveOutboundLimit;
  }
  state.scheduleModal.form.advancedTouched = false;
  render();
}

function toggleScheduleAdvancedSettings() {
  state.scheduleModal.form.showAdvanced = !state.scheduleModal.form.showAdvanced;
  render();
}

function handleTaskTypeChange(value) {
  const nextForm = createScheduleModalForm(value);
  nextForm.jobKey = state.scheduleModal.form.jobKey;
  nextForm.enabled = state.scheduleModal.form.enabled !== false;
  state.scheduleModal.form = {
    ...nextForm,
    showAdvanced: state.scheduleModal.form.showAdvanced
  };
  render();
}

function toggleInteractionType(type, checked) {
  const types = state.scheduleModal.form.interactionTypes || [];
  if (checked && !types.includes(type)) {
    types.push(type);
  } else if (!checked) {
    const idx = types.indexOf(type);
    if (idx !== -1) types.splice(idx, 1);
  }
  state.scheduleModal.form.interactionTypes = types;
  render();
}

function formatInteractionTypes(types) {
  return formatAutomationInteractionTypes(types);
}

function handleTimeRangeChange(idx, type, timeStr) {
  const [hours, minutes] = timeStr.split(':').map(Number);
  const ranges = state.scheduleModal.form.timeRanges;
  if (!ranges[idx]) return;
  if (type === 'start') {
    ranges[idx].startHour = hours || 0;
    ranges[idx].startMinute = minutes || 0;
  } else {
    ranges[idx].endHour = hours || 0;
    ranges[idx].endMinute = minutes || 0;
  }
}

function addTimeRange() {
  state.scheduleModal.form.timeRanges.push({ startHour: 9, startMinute: 0, endHour: 18, endMinute: 0 });
  render();
}

function removeTimeRange(idx) {
  state.scheduleModal.form.timeRanges.splice(idx, 1);
  render();
}

function formatPayloadTimeRanges(payload) {
  const ranges = payload.timeRanges;
  if (ranges && ranges.length) {
    return ranges.map((r) =>
      `${escapeHtml(formatScheduleTime(r.startHour, r.startMinute))}~${escapeHtml(formatScheduleTime(r.endHour, r.endMinute))}`
    ).join('<br>');
  }
  const startTime = formatScheduleTime(payload.startHour, payload.startMinute);
  return escapeHtml(startTime);
}

// --- Work config functions ---

function updateWorkWindow(idx, field, value) {
  if (!state.workConfig) {
    state.workConfig = { work_windows: [{ start: '09:00', end: '18:00' }], enabled: true, queue_mode: 'priority' };
  }
  const windows = state.workConfig.work_windows || [{ start: '09:00', end: '18:00' }];
  if (windows[idx]) {
    windows[idx][field] = value;
  }
  state.workConfig.work_windows = windows;
  render();
}

function addWorkWindow() {
  if (!state.workConfig) {
    state.workConfig = { work_windows: [{ start: '09:00', end: '18:00' }], enabled: true, queue_mode: 'priority' };
  }
  const windows = state.workConfig.work_windows || [];
  windows.push({ start: '14:00', end: '18:00' });
  state.workConfig.work_windows = windows;
  render();
}

function removeWorkWindow(idx) {
  if (!state.workConfig) return;
  const windows = state.workConfig.work_windows || [];
  windows.splice(idx, 1);
  state.workConfig.work_windows = windows;
  render();
}

async function saveWorkConfig() {
  state.workConfigSaving = true;
  state.workConfigError = '';
  state.workConfigSaved = false;
  render();
  try {
    const wc = state.workConfig || {};
    const result = await fetchJson('/api/work-config', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        workWindows: wc.work_windows || [{ start: '09:00', end: '18:00' }],
        queueMode: wc.queue_mode || 'priority',
        enabled: wc.enabled !== false
      })
    });
    state.workConfig = result.item;
    state.workConfigSaved = true;
    setTimeout(() => { state.workConfigSaved = false; render(); }, 2500);
  } catch (error) {
    state.workConfigError = tt('toast.workConfig.saveFail', { error: error.message });
  } finally {
    state.workConfigSaving = false;
    render();
  }
}

async function submitScheduleModal() {
  const { mode, form } = state.scheduleModal;

  if (!form.jobKey) {
    state.scheduleModal.error = tt('validation.job.required');
    render();
    return;
  }

  state.scheduleModal.saving = true;
  state.scheduleModal.error = '';
  render();

  try {
    const preservedPayload = mode === 'create'
      ? {}
      : pickNonTaskPayload(form.originalRaw?.payload || {});
    const raw = buildScheduleRawSnapshot({
      taskType: form.taskType,
      priority: form.priority,
      cooldownMinutes: form.cooldownMinutes,
      dailyMaxRuns: form.dailyMaxRuns,
      payload: {
        ...preservedPayload,
        ...(form.taskType === 'source'
          ? {
              targetCount: form.targetCount,
              recommendTab: form.recommendTab || 'default'
            }
          : {
              maxThreads: form.maxThreads,
              interactionTypes: form.interactionTypes,
              rechatMaxScanDays: form.rechatMaxScanDays,
              rechatConsecutiveOutboundLimit: form.rechatConsecutiveOutboundLimit
            })
      }
    });
    const shouldPreserveOriginal = mode !== 'create'
      && !form.advancedTouched
      && form.originalRaw
      && buildScheduleModalSimpleSnapshot(form) === form.originalSimpleSnapshot;
    const finalRaw = shouldPreserveOriginal
      ? form.originalRaw
      : raw;
    await fetchJson('/api/schedules', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jobKey: form.jobKey,
        taskType: form.taskType,
        cronExpression: '',
        enabled: form.enabled !== false,
        pace: form.pace,
        payload: finalRaw.payload,
        priority: finalRaw.priority,
        cooldownMinutes: finalRaw.cooldownMinutes,
        dailyMaxRuns: finalRaw.dailyMaxRuns
      })
    });

    closeScheduleModal();
    await loadData();
  } catch (error) {
    state.scheduleModal.error = tt('toast.schedule.saveFail', { error: error.message });
  } finally {
    state.scheduleModal.saving = false;
    render();
  }
}

async function toggleScheduleEnabled(id, enabled) {
  try {
    await fetchJson(`/api/schedules/${id}/toggle`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ enabled })
    });
    await loadData();
  } catch (error) {
    alert(tt('toast.schedule.toggleFail', { error: error.message }));
  }
}

async function deleteSchedule(id) {
  if (!confirm(tt('confirm.schedule.delete'))) return;

  try {
    await fetchJson(`/api/schedules/${id}`, { method: 'DELETE' });
    await loadData();
  } catch (error) {
    alert(tt('toast.schedule.deleteFail', { error: error.message }));
  }
}

async function loadTaskRuns(page) {
  state.taskRunsLoading = true;
  render();
  try {
    const p = page || state.taskRunsPagination.page;
    const params = new URLSearchParams({
      page: p,
      pageSize: state.taskRunsPagination.pageSize
    });
    if (state.taskRunsFilter.status) params.set('status', state.taskRunsFilter.status);
    if (state.taskRunsFilter.mode) params.set('mode', state.taskRunsFilter.mode);
    const data = await fetchJson('/api/runs?' + params.toString());
    state.taskRuns = data.items;
    state.taskRunsPagination = data.pagination;
  } catch (err) {
    state.taskRuns = [];
  } finally {
    state.taskRunsLoading = false;
    state.taskRunsLoaded = true;
    render();
  }
}

function changeTaskRunsPage(page) {
  state.taskRunsPagination.page = page;
  loadTaskRuns(page);
}

function changeTaskRunsFilter(field, value) {
  state.taskRunsFilter[field] = value;
  state.taskRunsPagination.page = 1;
  loadTaskRuns(1);
}

async function openTaskRunDetail(runId) {
  state.taskRunDetail = { open: true, runId, loading: true, error: '', events: [], run: null };
  render();
  try {
    const [runData, eventsData] = await Promise.allSettled([
      fetchJson('/api/runs/' + runId),
      fetchJson('/api/runs/' + runId + '/events')
    ]);

    if (runData.status === 'fulfilled') {
      state.taskRunDetail.run = runData.value.item;
    } else {
      state.taskRunDetail.error = runData.reason?.message || tt('taskRunDetail.error.detailLoadFail');
    }

    if (eventsData.status === 'fulfilled') {
      state.taskRunDetail.events = eventsData.value.items || [];
    } else {
      state.taskRunDetail.error = state.taskRunDetail.error || eventsData.reason?.message || tt('taskRunDetail.error.eventsLoadFail');
      state.taskRunDetail.events = [];
    }
  } finally {
    state.taskRunDetail.loading = false;
    render();
  }
}

function closeTaskRunDetail() {
  state.taskRunDetail = { open: false, runId: null, loading: false, error: '', events: [], run: null };
  render();
}

function formatDuration(startedAt, completedAt) {
  if (!startedAt) return '-';
  const start = new Date(startedAt);
  const end = completedAt ? new Date(completedAt) : new Date();
  const diff = Math.floor((end - start) / 1000);
  if (diff < 60) return tt('taskRuns.duration.seconds', { n: diff });
  if (diff < 3600) return tt('taskRuns.duration.minutesSeconds', { m: Math.floor(diff / 60), s: diff % 60 });
  return tt('taskRuns.duration.hoursMinutes', { h: Math.floor(diff / 3600), m: Math.floor((diff % 3600) / 60) });
}

function renderTaskRunStatusBadge(status) {
  const map = {
    running: ['taskRuns.status.running', 'badge-warning'],
    completed: ['taskRuns.status.completed', 'badge-success'],
    failed: ['taskRuns.status.failed', 'badge-danger'],
    stopped: ['taskRuns.status.stopped', 'badge-warning'],
    pending: ['taskRuns.status.pending', ''],
    queued: ['taskRuns.status.queued', '']
  };
  const [labelKey, cls] = map[status] || [null, ''];
  const label = labelKey ? tt(labelKey) : status;
  return `<span class="badge ${cls}">${escapeHtml(label)}</span>`;
}

function renderTaskRunTriggerBadge(scheduledJobId) {
  if (scheduledJobId) {
    return `<span class="badge">${escapeHtml(tt('taskRuns.trigger.scheduled'))}</span>`;
  }
  return `<span class="badge badge-info">${escapeHtml(tt('taskRuns.trigger.manual'))}</span>`;
}

function renderTaskRuns() {
  const deptAdmin = isDeptAdmin();
  const runs = state.taskRuns || [];
  const { page, totalPages, total } = state.taskRunsPagination;

  const statusOptions = [
    { value: '', label: tt('taskRuns.filter.allStatuses') },
    { value: 'running', label: tt('taskRuns.status.running') },
    { value: 'completed', label: tt('taskRuns.status.completed') },
    { value: 'failed', label: tt('taskRuns.status.failed') },
    { value: 'stopped', label: tt('taskRuns.status.stopped') },
    { value: 'pending', label: tt('taskRuns.status.pending') }
  ];

  const modeOptions = [
    { value: '', label: tt('taskRuns.filter.allModes') },
    { value: 'source', label: tt('taskRuns.mode.source') },
    { value: 'followup', label: tt('taskRuns.mode.followup') },
    { value: 'chat', label: tt('taskRuns.mode.chat') },
    { value: 'download', label: tt('taskRuns.mode.download') },
    { value: 'sync_jobs', label: tt('taskRuns.mode.syncJobs') }
  ];

  const paginationHtml = renderUnifiedPagination({
    page,
    pageSize: state.taskRunsPagination.pageSize,
    total,
    totalPages,
    onPage: 'changeTaskRunsPage',
    showPageSizeSelector: false
  });

  return `
    <section class="table-card">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('taskRuns.section.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('taskRuns.section.title'))}</h3>
          <p class="card-subtitle">${escapeHtml(deptAdmin ? tt('taskRuns.section.subtitleDept') : tt('taskRuns.section.subtitleAll'))}</p>
        </div>
        <div class="jobs-header-actions">
          <select onchange="changeTaskRunsFilter('status', this.value)" style="margin-right:8px">
            ${statusOptions.map(o => `<option value="${o.value}" ${state.taskRunsFilter.status === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
          </select>
          <select onchange="changeTaskRunsFilter('mode', this.value)" style="margin-right:8px">
            ${modeOptions.map(o => `<option value="${o.value}" ${state.taskRunsFilter.mode === o.value ? 'selected' : ''}>${escapeHtml(o.label)}</option>`).join('')}
          </select>
          <button class="button-secondary" onclick="loadTaskRuns()">${escapeHtml(tt('taskRuns.button.refresh'))}</button>
        </div>
      </div>
      ${state.taskRunsLoading ? `<div class="empty-state">${escapeHtml(tt('common.state.loading'))}</div>` : ''}
      ${!state.taskRunsLoading && runs.length === 0 ? `<div class="empty-state">${escapeHtml(tt('taskRuns.empty'))}</div>` : ''}
      ${!state.taskRunsLoading && runs.length > 0 ? `
        <table class="data-table">
          <thead>
            <tr>
              <th>${escapeHtml(tt('taskRuns.column.id'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.job'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.taskType'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.trigger'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.status'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.candidateCount'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.eventCount'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.startedAt'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.duration'))}</th>
              <th>${escapeHtml(tt('taskRuns.column.actions'))}</th>
            </tr>
          </thead>
          <tbody>
            ${runs.map(run => `
              <tr>
                <td>${run.id}</td>
                <td>${escapeHtml(run.job_name || run.job_key || '-')}</td>
                <td>${escapeHtml(formatTaskType(run.mode))}</td>
                <td>${renderTaskRunTriggerBadge(run.scheduled_job_id)}</td>
                <td>${renderTaskRunStatusBadge(run.status)}</td>
                <td>${run.candidate_count || 0}</td>
                <td>${run.event_count || 0}</td>
                <td>${formatDateTime(run.started_at || run.created_at)}</td>
                <td>${formatDuration(run.started_at, run.completed_at)}</td>
                <td>
                  <button class="button-secondary button-compact" onclick="openTaskRunDetail(${run.id})">${escapeHtml(tt('taskRuns.action.detail'))}</button>
                </td>
              </tr>
            `).join('')}
          </tbody>
        </table>
        ${paginationHtml}
      ` : ''}
    </section>
  `;
}

function renderTaskRunDetailModal() {
  if (!state.taskRunDetail.open) return '';

  const { run, events, loading, error } = state.taskRunDetail;

  const eventsHtml = loading
    ? `<div class="empty-state">${escapeHtml(tt('common.state.loading'))}</div>`
    : error
      ? `<div class="empty-state">${escapeHtml(error)}</div>`
    : events.length === 0
      ? `<div class="empty-state">${escapeHtml(tt('taskRuns.events.empty'))}</div>`
      : `
        <div class="task-run-events-list">
          <table class="data-table">
            <thead>
              <tr>
                <th class="col-time">${escapeHtml(tt('taskRuns.col.time'))}</th>
                <th class="col-stage">${escapeHtml(tt('taskRuns.col.stage'))}</th>
                <th class="col-type">${escapeHtml(tt('taskRuns.col.type'))}</th>
                <th class="col-message">${escapeHtml(tt('taskRuns.col.message'))}</th>
              </tr>
            </thead>
            <tbody>
              ${events.map(evt => `
                <tr>
                  <td class="col-time">${formatDateTime(evt.occurredAt)}</td>
                  <td class="col-stage">${escapeHtml(formatStageLabel(evt.stage))}</td>
                  <td class="col-type"><span class="badge">${escapeHtml(formatEventType(evt.eventType))}</span></td>
                  <td class="col-message">${escapeHtml(evt.message || '-')}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      `;

  const runInfo = run ? `
    <div class="task-run-detail-grid">
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.taskId'))}</span>
        <div class="schedule-view-value">${run.id || state.taskRunDetail.runId}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.taskType'))}</span>
        <div class="schedule-view-value">${escapeHtml(formatTaskType(run.mode))}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.status'))}</span>
        <div class="schedule-view-value">${renderTaskRunStatusBadge(run.status)}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.attemptCount'))}</span>
        <div class="schedule-view-value">${run.attemptCount || 0}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.startedAt'))}</span>
        <div class="schedule-view-value">${formatDateTime(run.startedAt)}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.completedAt'))}</span>
        <div class="schedule-view-value">${formatDateTime(run.completedAt)}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.duration'))}</span>
        <div class="schedule-view-value">${formatDuration(run.startedAt, run.completedAt)}</div>
      </div>
      <div class="form-field">
        <span class="form-label">${escapeHtml(tt('taskRuns.field.createdAt'))}</span>
        <div class="schedule-view-value">${formatDateTime(run.createdAt)}</div>
      </div>
    </div>
  ` : '';

  return `
    <div class="modal-backdrop" onclick="closeTaskRunDetail()">
      <section class="task-run-detail-modal" onclick="event.stopPropagation()">
        <header class="task-run-detail-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('taskRuns.detail.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('taskRuns.detail.title', { id: state.taskRunDetail.runId }))}</h3>
          </div>
          <button type="button" class="btn btn-secondary" onclick="closeTaskRunDetail()">${escapeHtml(tt('common.action.close'))}</button>
        </header>
        <div class="task-run-detail-body">
          ${runInfo}
          <div class="task-run-detail-events">
            <h4 class="task-run-detail-events-title">${escapeHtml(tt('taskRuns.events.title'))} <span class="task-run-detail-events-count">${escapeHtml(tt('taskRuns.events.count', { count: events.length }))}</span></h4>
            ${eventsHtml}
          </div>
        </div>
      </section>
    </div>
  `;
}


function formatLicenseStatusText(status) {
  if (!status) return tt('license.statusReading');
  if (!status.valid) return status.message || tt('license.statusInvalid');
  const expires = status.expiresAt ? tt('license.statusExpiresAt', { date: status.expiresAt }) : tt('license.statusPermanent');
  const warning = status.warning?.message ? ` · ${status.warning.message}` : '';
  return `${status.customer || tt('license.statusValidDefault')} · ${expires}${warning}`;
}

function renderLicenseManagementCard() {
  if (!isSysAdmin()) {
    return '';
  }

  const status = state.licenseStatus;
  const activation = state.licenseActivation;
  const badgeClass = status?.valid
    ? 'badge-success'
    : 'badge-danger';
  const badgeText = status?.valid
    ? tt('license.badge.activated')
    : tt('license.badge.needActivation');
  const fingerprint = state.licenseFingerprint || tt('license.fingerprintLoading');
  const code = escapeHtml(activation.code || '');
  const activationServerUrl = escapeHtml(activation.activationServerUrl || '');

  return `
    <section class="card" id="license-management-card">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('license.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('license.title'))}</h3>
          <p class="card-subtitle">${escapeHtml(tt('license.subtitle'))}</p>
        </div>
        <span class="badge ${badgeClass}">${escapeHtml(badgeText)}</span>
      </div>
      <div class="list">
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(tt('license.statusLabel'))}</p>
            <p class="list-desc">${escapeHtml(formatLicenseStatusText(status))}</p>
          </div>
        </div>
        <div class="list-item">
          <div style="min-width:0;width:100%">
            <p class="list-title">${escapeHtml(tt('license.fingerprintLabel'))}</p>
            <p class="list-desc" style="font-family:ui-monospace,SFMono-Regular,Menlo,monospace;overflow-wrap:anywhere">${escapeHtml(fingerprint)}</p>
          </div>
          <button class="btn-sm" type="button" onclick="copyLicenseFingerprint()">${escapeHtml(tt('license.copy'))}</button>
        </div>
      </div>
      <div class="form-field" style="margin-top:16px">
        <span class="form-label">${escapeHtml(tt('license.serverUrlLabel'))}</span>
        <input id="app-activation-server-url" type="url" placeholder="https://license.example.com" value="${activationServerUrl}" oninput="state.licenseActivation.activationServerUrl = this.value" />
        <span class="form-hint">${escapeHtml(tt('license.serverUrlHint'))}</span>
      </div>
      <div class="form-field" style="margin-top:16px">
        <span class="form-label">${escapeHtml(tt('license.codeLabel'))}</span>
        <textarea rows="5" id="app-activation-code" placeholder="${escapeHtml(tt('license.codePlaceholder'))}" oninput="state.licenseActivation.code = this.value">${code}</textarea>
        <span class="form-hint">${escapeHtml(tt('license.codeHint'))}</span>
      </div>
      ${activation.error ? `<div class="inline-status inline-status-error">${escapeHtml(activation.error)}</div>` : ''}
      ${activation.success ? `<div class="inline-status inline-status-success">${escapeHtml(activation.success)}</div>` : ''}
      <div class="modal-actions" style="justify-content:flex-end;margin-top:12px">
        <button class="button-secondary" type="button" onclick="reloadLicenseFromApp()">${escapeHtml(tt('license.refresh'))}</button>
        <button class="button-primary" type="button" onclick="activateLicenseFromApp()" ${activation.saving ? 'disabled' : ''}>${escapeHtml(activation.saving ? tt('license.activating') : tt('license.activate'))}</button>
      </div>
    </section>
  `;
}

function renderUpdateCenterCard() {
  if (!isSysAdmin()) {
    return '';
  }

  const update = state.updateCenter;
  const status = update.status || {};
  const latest = update.latest || status.latest || {};
  const job = status.job || {};
  const readiness = status.readiness || {};
  const canStart = latest.version && latest.updateAvailable && readiness.ready && job.status !== 'running';
  const badgeClass = job.status === 'running'
    ? ''
    : job.status === 'failed'
      ? 'badge-danger'
      : latest.updateAvailable
        ? 'badge-warning'
        : 'badge-success';
  const badgeText = job.status === 'running'
    ? tt('update.badge.running')
    : job.status === 'failed'
      ? tt('update.badge.failed')
      : latest.updateAvailable
        ? tt('update.badge.available')
        : tt('update.badge.upToDate');
  const changelog = latest.changelog
    ? `<div class="inline-status">${escapeHtml(latest.changelog)}</div>`
    : '';
  const logs = update.logs
    ? `<pre class="upgrade-log">${escapeHtml(update.logs)}</pre>`
    : `<p class="empty-state">${escapeHtml(tt('update.logsEmpty'))}</p>`;

  return `
    <section class="card" id="version-update-card">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('update.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('update.title'))}</h3>
          <p class="card-subtitle">${escapeHtml(tt('update.subtitle'))}</p>
        </div>
        <span class="badge ${badgeClass}">${escapeHtml(badgeText)}</span>
      </div>
      <div class="list">
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(tt('update.field.current'))}</p>
            <p class="list-desc">${escapeHtml(status.currentVersion || '-')}</p>
          </div>
        </div>
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(tt('update.field.channel'))}</p>
            <p class="list-desc">${escapeHtml(status.channel || 'stable')} · ${escapeHtml(status.updateCheckUrlConfigured ? tt('update.field.channelConfigured') : tt('update.field.channelMissing'))}</p>
          </div>
        </div>
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(tt('update.field.latest'))}</p>
            <p class="list-desc">${escapeHtml(latest.version || tt('update.field.latestNever'))}${latest.checkedAt ? ` · ${escapeHtml(formatDateTime(latest.checkedAt))}` : ''}</p>
          </div>
        </div>
        <div class="list-item">
          <div>
            <p class="list-title">${escapeHtml(tt('update.field.runner'))}</p>
            <p class="list-desc">${escapeHtml(readiness.ready ? tt('update.runner.ready') : tt('update.runner.notReady', { blockers: (readiness.blockers || ['self_upgrade_disabled']).join(', ') }))}${job.status ? ` · ${escapeHtml(job.status)}` : ''}</p>
          </div>
        </div>
      </div>
      ${changelog}
      ${update.error ? `<div class="inline-status inline-status-error">${escapeHtml(update.error)}</div>` : ''}
      ${update.success ? `<div class="inline-status inline-status-success">${escapeHtml(update.success)}</div>` : ''}
      <div class="modal-actions" style="justify-content:flex-end;margin-top:12px">
        <button class="button-secondary" type="button" onclick="loadUpdateCenter().then(render)" ${update.loading ? 'disabled' : ''}>${escapeHtml(tt('update.refresh'))}</button>
        <button class="button-secondary" type="button" onclick="checkForUpdateFromApp()" ${update.checking ? 'disabled' : ''}>${escapeHtml(update.checking ? tt('update.checking') : tt('update.check'))}</button>
        <button class="button-primary" type="button" onclick="startOnlineUpgradeFromApp()" ${canStart && !update.starting ? '' : 'disabled'}>${escapeHtml(update.starting ? tt('update.starting') : tt('update.start'))}</button>
      </div>
      <details class="upgrade-log-panel" ${job.status === 'running' || job.status === 'failed' ? 'open' : ''}>
        <summary>${escapeHtml(tt('update.logsSummary'))}</summary>
        ${logs}
      </details>
      <p class="form-hint">${escapeHtml(tt('update.offlineHint'))}</p>
    </section>
  `;
}

async function loadDiagnostics() {
  state.diagnostics.loading = true;
  state.diagnostics.error = '';
  render();
  try {
    const f = state.diagnostics.filters;
    const sinceHours = Math.max(1, Math.min(720, Number(f.sinceHours) || 24));
    const sinceIso = new Date(Date.now() - sinceHours * 60 * 60 * 1000).toISOString();
    const page = Math.max(1, Number(state.diagnostics.page) || 1);
    const pageSize = Math.max(1, Math.min(200, Number(state.diagnostics.pageSize) || 20));
    const params = new URLSearchParams({
      since: sinceIso,
      page: String(page),
      pageSize: String(pageSize)
    });
    if (f.hrAccountId) params.set('hrAccountId', String(f.hrAccountId));
    if (f.errorType) params.set('errorType', f.errorType);
    const data = await fetchJson(`/api/admin/diagnostics/failed-runs?${params.toString()}`);
    state.diagnostics.items = Array.isArray(data?.items) ? data.items : [];
    state.diagnostics.aggregate = data?.aggregate || { total: 0, byErrorType: [], byHr: [] };
    state.diagnostics.filteredTotal = Number.isFinite(Number(data?.filteredTotal))
      ? Number(data.filteredTotal)
      : (state.diagnostics.aggregate.total || 0);
    state.diagnostics.loaded = true;
  } catch (error) {
    state.diagnostics.error = error.message || tt('diagnostics.error.loadFail');
  } finally {
    state.diagnostics.loading = false;
    render();
  }
}

function updateDiagnosticsFilter(key, value) {
  state.diagnostics.filters[key] = value;
  state.diagnostics.expandedEventId = null;
  // 任何过滤条件变更都回到第一页，避免命中总数变小后停留在不存在的页码
  state.diagnostics.page = 1;
  loadDiagnostics();
}

function setDiagnosticsPage(targetPage) {
  const total = Math.max(0, Number(state.diagnostics.filteredTotal) || 0);
  const pageSize = Math.max(1, Number(state.diagnostics.pageSize) || 20);
  const maxPage = Math.max(1, Math.ceil(total / pageSize));
  const next = Math.max(1, Math.min(maxPage, Number(targetPage) || 1));
  if (next === state.diagnostics.page) return;
  state.diagnostics.page = next;
  state.diagnostics.expandedEventId = null;
  loadDiagnostics();
}

function setDiagnosticsPageSize(size) {
  const next = Math.max(1, Math.min(200, Number(size) || 20));
  if (next === state.diagnostics.pageSize) return;
  state.diagnostics.pageSize = next;
  state.diagnostics.page = 1;
  state.diagnostics.expandedEventId = null;
  loadDiagnostics();
}

function toggleDiagnosticsExpanded(eventId) {
  state.diagnostics.expandedEventId = state.diagnostics.expandedEventId === eventId ? null : eventId;
  render();
}

function openDiagnosticsScreenshot(screenshotPath, title) {
  if (!screenshotPath) return;
  state.diagnostics.screenshotViewer = { open: true, path: screenshotPath, title: title || '' };
  render();
}

function closeDiagnosticsScreenshot() {
  state.diagnostics.screenshotViewer = { open: false, path: '', title: '' };
  render();
}

// ============== 诊断页字典 ==============
const DIAG_ERROR_TYPE_KEYS = {
  run_failed: 'diag.errorType.runFailed',
  followup_loop_failed: 'diag.errorType.followupLoopFailed',
  source_loop_failed: 'diag.errorType.sourceLoopFailed',
  greet_failed: 'diag.errorType.greetFailed',
  job_filter_failed: 'diag.errorType.jobFilterFailed',
  agent_exit_classified: 'diag.errorType.agentExitClassified'
};

const DIAG_SEVERITY = {
  run_failed: 'critical',
  followup_loop_failed: 'high',
  source_loop_failed: 'high',
  greet_failed: 'medium',
  job_filter_failed: 'medium',
  agent_exit_classified: 'high'
};

// Severity style is colour-only here; the label is resolved live via tt() in diagSeverityChip.
const DIAG_SEVERITY_STYLE = {
  critical: { color: '#b91c1c', bg: '#fee2e2', labelKey: 'diag.severity.critical' },
  high:     { color: '#c2410c', bg: '#ffedd5', labelKey: 'diag.severity.high' },
  medium:   { color: '#a16207', bg: '#fef9c3', labelKey: 'diag.severity.medium' },
  low:      { color: '#65a30d', bg: '#ecfccb', labelKey: 'diag.severity.low' }
};

// Each rule maps the raw english-ish error code to an i18n key for label + hint.
const DIAG_MESSAGE_RULES = [
  { match: /^paused_after_login_required:/,             labelKey: 'diag.message.pausedAfterLoginRequired',  hintKey: 'diag.message.pausedAfterLoginRequired.hint' },
  { match: /^paused_after_verifying:/,                  labelKey: 'diag.message.pausedAfterVerifying',      hintKey: 'diag.message.pausedAfterVerifying.hint' },
  { match: /boss_target_not_found/,                     labelKey: 'diag.message.bossTargetNotFound',        hintKey: 'diag.message.bossTargetNotFound.hint' },
  { match: /browser_bind_failed/,                       labelKey: 'diag.message.browserBindFailed',         hintKey: 'diag.message.browserBindFailed.hint' },
  { match: /boss_chat_job_dropdown_not_found/,          labelKey: 'diag.message.bossChatJobDropdownNotFound', hintKey: 'diag.message.bossChatJobDropdownNotFound.hint' },
  { match: /boss_chat_quota_exhausted/,                 labelKey: 'diag.message.bossChatQuotaExhausted',    hintKey: 'diag.message.bossChatQuotaExhausted.hint' },
  { match: /recommend_list_empty/,                      labelKey: 'diag.message.recommendListEmpty',        hintKey: 'diag.message.recommendListEmpty.hint' },
  { match: /recommend_list_failed|recommend_list_unavailable/, labelKey: 'diag.message.recommendListFailed', hintKey: 'diag.message.recommendListFailed.hint' },
  { match: /source_loop_deadline_exceeded/,             labelKey: 'diag.message.sourceLoopDeadlineExceeded', hintKey: 'diag.message.sourceLoopDeadlineExceeded.hint' },
  { match: /job_filter_failed/,                         labelKey: 'diag.message.jobFilterFailed',           hintKey: 'diag.message.jobFilterFailed.hint' },
  { match: /agent_exit_before_bootstrap/,               labelKey: 'diag.message.agentExitBeforeBootstrap',  hintKey: 'diag.message.agentExitBeforeBootstrap.hint' },
  { match: /agent_exit_after_target_bound/,             labelKey: 'diag.message.agentExitAfterTargetBound', hintKey: 'diag.message.agentExitAfterTargetBound.hint' },
  { match: /tunnel_offline/,                            labelKey: 'diag.message.tunnelOffline',             hintKey: 'diag.message.tunnelOffline.hint' },
  { match: /chrome_not_ready|Chrome did not become ready/, labelKey: 'diag.message.chromeNotReady',         hintKey: 'diag.message.chromeNotReady.hint' },
  { match: /run_not_terminal_after_nanobot_exit/,       labelKey: 'diag.message.runNotTerminal',            hintKey: 'diag.message.runNotTerminal.hint' }
];

function diagExplainMessage(msg) {
  if (!msg) return null;
  const m = String(msg);
  for (const r of DIAG_MESSAGE_RULES) {
    if (r.match.test(m)) return { label: tt(r.labelKey), hint: tt(r.hintKey) };
  }
  return null;
}

function diagErrorLabel(eventType) {
  return DIAG_ERROR_TYPE_KEYS[eventType] ? tt(DIAG_ERROR_TYPE_KEYS[eventType]) : eventType;
}

function diagSeverity(eventType) {
  return DIAG_SEVERITY[eventType] || 'medium';
}

function diagFormatRelativeTime(iso) {
  if (!iso) return '-';
  const t = new Date(iso).getTime();
  if (!Number.isFinite(t)) return '-';
  const ms = Date.now() - t;
  if (ms < 60_000) return tt('diag.relative.justNow');
  if (ms < 3_600_000) return tt('diag.relative.minutes', { n: Math.floor(ms / 60_000) });
  if (ms < 86_400_000) return tt('diag.relative.hours', { n: Math.floor(ms / 3_600_000) });
  if (ms < 30 * 86_400_000) return tt('diag.relative.days', { n: Math.floor(ms / 86_400_000) });
  const locale = (window.i18n && window.i18n.getLocale()) === 'en' ? 'en-US' : 'zh-CN';
  return new Date(iso).toLocaleDateString(locale);
}

function diagSeverityChip(severity) {
  const s = DIAG_SEVERITY_STYLE[severity] || DIAG_SEVERITY_STYLE.medium;
  return `<span style="display:inline-flex;align-items:center;gap:4px;padding:2px 8px;border-radius:10px;background:${s.bg};color:${s.color};font-size:12px;font-weight:600;">●${escapeHtml(tt(s.labelKey))}</span>`;
}

function diagBuildSignalTags(item) {
  const tags = [];
  const fd = item.filterDetails;
  if (fd) {
    if (fd.onLogin) tags.push({ label: tt('diag.signal.onLogin'), tone: 'critical' });
    if (fd.onSafe || fd.onSafeModal) tags.push({ label: tt('diag.signal.onSafe'), tone: 'critical' });
    if (fd.chatShell && fd.chatShell.hasFrame === false) tags.push({ label: tt('diag.signal.chatFrameMissing'), tone: 'high' });
    if (fd.readyState && fd.readyState !== 'complete') tags.push({ label: tt('diag.signal.readyState', { state: fd.readyState }), tone: 'medium' });
  }
  // 后端在失败收口处把账号停摆原因写入 payload.pausedReason；这一类失败之后
  // 调度器不会再派任务，标记给 admin 看，避免误以为系统还在重复失败。
  const pausedReason = item.payload && typeof item.payload === 'object' ? item.payload.pausedReason : null;
  if (pausedReason === 'login_required') {
    tags.push({ label: tt('diag.signal.pausedLoginRequired'), tone: 'critical' });
  } else if (pausedReason === 'verifying') {
    tags.push({ label: tt('diag.signal.pausedVerifying'), tone: 'critical' });
  }
  // payload 里可能有 reason 字段
  const reason = item.payload && typeof item.payload === 'object' ? item.payload.reason : null;
  if (reason && typeof reason === 'string' && !tags.length) {
    tags.push({ label: reason, tone: 'medium' });
  }
  return tags;
}

function diagTagHtml(tag) {
  const tone = DIAG_SEVERITY_STYLE[tag.tone] || DIAG_SEVERITY_STYLE.medium;
  return `<span style="display:inline-block;padding:2px 8px;border-radius:4px;background:${tone.bg};color:${tone.color};font-size:12px;margin:1px 2px;">${escapeHtml(tag.label)}</span>`;
}

// ============== 渲染：失败诊断页 ==============
function renderAdminDiagnostics() {
  const diag = state.diagnostics;
  const filters = diag.filters;
  const items = diag.items;
  const agg = diag.aggregate || { total: 0, byErrorType: [], byHr: [] };

  return `
    <section class="card" style="padding:20px;margin-bottom:16px;">
      ${renderDiagnosticsHero(diag, agg, filters)}
    </section>

    ${agg.total > 0 ? `
      <section class="card" style="padding:20px;margin-bottom:16px;">
        ${renderDiagnosticsErrorTypeGrid(agg, filters)}
      </section>

      ${agg.byHr && agg.byHr.length > 0 ? `
        <section class="card" style="padding:20px;margin-bottom:16px;">
          ${renderDiagnosticsHrImpact(diag, agg, filters)}
        </section>
      ` : ''}
    ` : ''}

    <section class="table-card">
      ${renderDiagnosticsToolbar(diag, agg, filters)}
      ${diag.error ? `<div class="inline-status inline-status-error">${escapeHtml(diag.error)}</div>` : ''}
      ${diag.loading && !diag.loaded ? `<div class="empty-state">${escapeHtml(tt('common.state.loading'))}</div>` : ''}
      ${!diag.loading && diag.loaded && items.length === 0 ? renderDiagnosticsEmptyState(filters) : ''}
      ${items.length > 0 ? renderDiagnosticsTable(items) : ''}
      ${diag.loaded && (diag.filteredTotal > 0) ? renderDiagnosticsPagination(diag) : ''}
    </section>

    ${diag.screenshotViewer.open ? renderDiagnosticsScreenshotModal() : ''}
  `;
}

function renderDiagnosticsHero(diag, agg, filters) {
  const totalFailures = agg.total || 0;
  const hrCount = (agg.byHr || []).length;
  const typeCount = (agg.byErrorType || []).length;
  const sinceLabel = diagFormatTimeWindow(filters.sinceHours);
  const allClean = diag.loaded && totalFailures === 0;

  const heroNumberColor = allClean ? '#16a34a' : (totalFailures > 50 ? '#b91c1c' : '#c2410c');
  const heroIcon = allClean ? '✓' : '!';

  return `
    <div style="display:flex;align-items:flex-start;justify-content:space-between;gap:24px;flex-wrap:wrap;">
      <div>
        <p class="eyebrow">${escapeHtml(tt('diag.hero.eyebrow'))}</p>
        <h2 class="card-title" style="margin:4px 0 12px 0;">${escapeHtml(tt('diag.hero.title'))}</h2>
        <div style="display:flex;align-items:baseline;gap:14px;flex-wrap:wrap;">
          <div style="font-size:42px;font-weight:700;line-height:1;color:${heroNumberColor};">
            ${heroIcon}${totalFailures}
          </div>
          <div class="muted" style="font-size:14px;">
            ${allClean
              ? escapeHtml(tt('diag.hero.allClean', { since: sinceLabel }))
              : tt('diag.hero.summary', { total: totalFailures, hrCount, typeCount, since: sinceLabel })}
          </div>
        </div>
      </div>
      <div style="display:flex;flex-direction:column;align-items:flex-end;gap:8px;">
        <div style="display:flex;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
          ${[
            { hours: 1,   label: tt('diag.hero.window.1h') },
            { hours: 6,   label: tt('diag.hero.window.6h') },
            { hours: 24,  label: tt('diag.hero.window.24h') },
            { hours: 72,  label: tt('diag.hero.window.3d') },
            { hours: 168, label: tt('diag.hero.window.7d') },
            { hours: 720, label: tt('diag.hero.window.30d') }
          ].map((opt) => `
            <button
              onclick="updateDiagnosticsFilter('sinceHours', ${opt.hours})"
              style="padding:4px 10px;border-radius:4px;border:1px solid ${Number(filters.sinceHours) === opt.hours ? '#2563eb' : '#d1d5db'};background:${Number(filters.sinceHours) === opt.hours ? '#dbeafe' : '#fff'};color:${Number(filters.sinceHours) === opt.hours ? '#1e40af' : '#374151'};font-size:12px;cursor:pointer;font-weight:${Number(filters.sinceHours) === opt.hours ? '600' : '400'};"
            >${escapeHtml(opt.label)}</button>
          `).join('')}
        </div>
        <button class="button-secondary button-compact" onclick="loadDiagnostics()" ${diag.loading ? 'disabled' : ''}>${escapeHtml(diag.loading ? tt('diag.hero.refreshing') : tt('diag.hero.refresh'))}</button>
      </div>
    </div>
  `;
}

function diagFormatTimeWindow(hours) {
  const h = Number(hours) || 24;
  if (h < 24) return tt('diag.window.hours', { h });
  const days = Math.round(h / 24);
  return tt('diag.window.days', { d: days });
}

function renderDiagnosticsErrorTypeGrid(agg, filters) {
  const types = (agg.byErrorType || []);
  if (types.length === 0) return '';

  return `
    <p class="eyebrow">${escapeHtml(tt('diag.errorGrid.eyebrow'))}</p>
    <h3 class="card-title" style="margin:4px 0 12px 0;font-size:15px;">${escapeHtml(tt('diag.errorGrid.title'))}</h3>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(200px,1fr));gap:12px;">
      ${types.map((row) => {
        const sev = diagSeverity(row.eventType);
        const style = DIAG_SEVERITY_STYLE[sev];
        const isActive = filters.errorType === row.eventType;
        const unit = tt('diag.errorGrid.unit');
        return `
          <button
            onclick="updateDiagnosticsFilter('errorType', '${escapeHtml(isActive ? '' : row.eventType)}')"
            style="text-align:left;padding:14px;border-radius:8px;border:2px solid ${isActive ? style.color : '#e5e7eb'};background:${isActive ? style.bg : '#fff'};cursor:pointer;transition:all .15s;"
          >
            <div style="display:flex;align-items:center;gap:6px;margin-bottom:8px;">
              ${diagSeverityChip(sev)}
              ${isActive ? `<span style="font-size:11px;color:#1e40af;">${escapeHtml(tt('diag.errorGrid.activeChip'))}</span>` : ''}
            </div>
            <div style="font-size:15px;font-weight:600;color:#111;margin-bottom:4px;">
              ${escapeHtml(diagErrorLabel(row.eventType))}
            </div>
            <div style="display:flex;align-items:baseline;gap:6px;">
              <span style="font-size:24px;font-weight:700;color:${style.color};">${row.count}</span>
              ${unit ? `<span class="muted" style="font-size:12px;">${escapeHtml(unit)}</span>` : ''}
            </div>
            <div class="muted" style="font-size:11px;margin-top:4px;font-family:monospace;">${escapeHtml(row.eventType)}</div>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

function renderDiagnosticsHrImpact(diag, agg, filters) {
  const hrs = agg.byHr || [];
  return `
    <p class="eyebrow">${escapeHtml(tt('diag.hr.eyebrow'))}</p>
    <h3 class="card-title" style="margin:4px 0 12px 0;font-size:15px;">${escapeHtml(tt('diag.hr.title'))}</h3>
    <div style="display:grid;grid-template-columns:repeat(auto-fill,minmax(280px,1fr));gap:10px;">
      ${hrs.map((row) => {
        const isActive = String(filters.hrAccountId) === String(row.hrAccountId);
        return `
          <button
            onclick="updateDiagnosticsFilter('hrAccountId', '${isActive ? '' : row.hrAccountId}')"
            style="text-align:left;padding:12px;border-radius:6px;border:1px solid ${isActive ? '#2563eb' : '#e5e7eb'};background:${isActive ? '#dbeafe' : '#fff'};cursor:pointer;display:flex;align-items:center;gap:10px;"
          >
            <div style="width:36px;height:36px;border-radius:50%;background:#3b82f6;color:#fff;display:flex;align-items:center;justify-content:center;font-weight:600;font-size:14px;flex-shrink:0;">
              ${escapeHtml((row.hrName || 'HR').slice(0, 1))}
            </div>
            <div style="flex:1;min-width:0;">
              <div style="font-weight:600;font-size:14px;color:#111;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(row.hrName)}</div>
              <div class="muted" style="font-size:12px;">${escapeHtml(tt('diag.hr.failures', { n: row.count }))}</div>
            </div>
          </button>
        `;
      }).join('')}
    </div>
  `;
}

function renderDiagnosticsToolbar(diag, agg, filters) {
  const hasFilter = filters.errorType || filters.hrAccountId;

  return `
    <div class="card-header">
      <div>
        <p class="eyebrow">${escapeHtml(tt('diag.toolbar.eyebrow'))}</p>
        <h3 class="card-title">${escapeHtml(diag.loaded ? tt('diag.toolbar.titleResults', { n: diag.filteredTotal || 0 }) : tt('diag.toolbar.titleLoading'))}</h3>
        <p class="card-subtitle">${escapeHtml(hasFilter ? tt('diag.toolbar.subtitleFiltered') : tt('diag.toolbar.subtitleDefault'))}</p>
      </div>
      <div class="jobs-header-actions">
        ${hasFilter ? `<button class="button-secondary button-compact" onclick="diagClearFilters()">${escapeHtml(tt('diag.toolbar.clearFilters'))}</button>` : ''}
      </div>
    </div>
  `;
}

function renderDiagnosticsEmptyState(filters) {
  const sinceLabel = diagFormatTimeWindow(filters.sinceHours);
  if (filters.errorType || filters.hrAccountId) {
    return `<div class="empty-state">${escapeHtml(tt('diag.empty.filtered'))}<button class="button-secondary button-compact" style="margin-left:12px;" onclick="diagClearFilters()">${escapeHtml(tt('diag.toolbar.clearFilters'))}</button></div>`;
  }
  return `<div class="empty-state" style="padding:40px 20px;color:#16a34a;font-size:16px;">${escapeHtml(tt('diag.empty.allClean', { since: sinceLabel }))}</div>`;
}

function renderDiagnosticsTable(items) {
  return `
    <table class="data-table">
      <thead>
        <tr>
          <th style="width:140px;">${escapeHtml(tt('diag.table.colTime'))}</th>
          <th>${escapeHtml(tt('diag.table.colHr'))}</th>
          <th>${escapeHtml(tt('diag.table.colJob'))}</th>
          <th style="width:180px;">${escapeHtml(tt('diag.table.colType'))}</th>
          <th>${escapeHtml(tt('diag.table.colSignals'))}</th>
          <th style="width:90px;">${escapeHtml(tt('diag.table.colScene'))}</th>
          <th style="width:70px;"></th>
        </tr>
      </thead>
      <tbody>
        ${items.map((item) => renderDiagnosticsRow(item)).join('')}
      </tbody>
    </table>
  `;
}

function renderDiagnosticsPagination(diag) {
  const total = Math.max(0, Number(diag.filteredTotal) || 0);
  const pageSize = Math.max(1, Number(diag.pageSize) || 20);
  const page = Math.max(1, Number(diag.page) || 1);
  const maxPage = Math.max(1, Math.ceil(total / pageSize));
  const items = diag.items || [];
  const startIdx = items.length === 0 ? 0 : (page - 1) * pageSize + 1;
  const endIdx = items.length === 0 ? 0 : (page - 1) * pageSize + items.length;

  const btnStyle = (disabled) => `padding:4px 10px;border-radius:4px;border:1px solid #d1d5db;background:${disabled ? '#f3f4f6' : '#fff'};color:${disabled ? '#9ca3af' : '#374151'};font-size:12px;cursor:${disabled ? 'not-allowed' : 'pointer'};`;
  const isFirst = page <= 1;
  const isLast = page >= maxPage;

  const pageSizeOptions = [10, 20, 50, 100];

  const unit = tt('diag.pagination.unit');
  return `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:16px;padding:12px 16px;border-top:1px solid #e5e7eb;background:#fafafa;flex-wrap:wrap;">
      <div class="muted" style="font-size:12px;">
        ${escapeHtml(tt('diag.pagination.range', { start: startIdx, end: endIdx, total }))}
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
        <label class="muted" style="font-size:12px;display:flex;align-items:center;gap:6px;">
          ${escapeHtml(tt('diag.pagination.perPage'))}
          <select onchange="setDiagnosticsPageSize(this.value)" style="padding:2px 6px;border:1px solid #d1d5db;border-radius:4px;font-size:12px;">
            ${pageSizeOptions.map((opt) => `<option value="${opt}" ${opt === pageSize ? 'selected' : ''}>${opt}</option>`).join('')}
          </select>
          ${unit ? escapeHtml(unit) : ''}
        </label>
        <button style="${btnStyle(isFirst)}" ${isFirst ? 'disabled' : ''} onclick="setDiagnosticsPage(1)">«</button>
        <button style="${btnStyle(isFirst)}" ${isFirst ? 'disabled' : ''} onclick="setDiagnosticsPage(${page - 1})">‹</button>
        <span class="muted" style="font-size:12px;">${escapeHtml(tt('diag.pagination.pageOf', { page, total: maxPage }))}</span>
        <button style="${btnStyle(isLast)}" ${isLast ? 'disabled' : ''} onclick="setDiagnosticsPage(${page + 1})">›</button>
        <button style="${btnStyle(isLast)}" ${isLast ? 'disabled' : ''} onclick="setDiagnosticsPage(${maxPage})">»</button>
      </div>
    </div>
  `;
}

function renderDiagnosticsRow(item) {
  const expanded = state.diagnostics.expandedEventId === item.eventId;
  const tags = diagBuildSignalTags(item);
  const explained = diagExplainMessage(item.message);
  const sev = diagSeverity(item.eventType);
  const sevStyle = DIAG_SEVERITY_STYLE[sev];

  // 诊断信号列：优先 explained 现象，其次 filterDetails tags
  let signalsHtml;
  if (explained) {
    signalsHtml = `<div style="font-size:13px;color:${sevStyle.color};font-weight:500;">${escapeHtml(explained.label)}</div>`;
    if (tags.length) {
      signalsHtml += `<div style="margin-top:4px;">${tags.map(diagTagHtml).join('')}</div>`;
    }
  } else if (tags.length) {
    signalsHtml = tags.map(diagTagHtml).join('');
  } else {
    signalsHtml = `<span class="muted" style="font-size:12px;">${escapeHtml(tt('diag.row.signals.empty'))}</span>`;
  }

  const screenshotCell = item.screenshotPath
    ? `<button class="button-secondary button-compact" onclick='openDiagnosticsScreenshot(${JSON.stringify(item.screenshotPath)}, ${JSON.stringify((item.hrName || '') + ' · ' + diagErrorLabel(item.eventType))})'>${escapeHtml(tt('diag.row.scene.view'))}</button>`
    : `<span class="muted">${escapeHtml(tt('diag.row.scene.none'))}</span>`;

  const fullTime = formatDateTime(item.occurredAt);
  const relTime = diagFormatRelativeTime(item.occurredAt);

  const summary = `
    <tr style="border-left:3px solid ${sevStyle.color};">
      <td>
        <div style="font-weight:500;" title="${escapeHtml(fullTime)}">${escapeHtml(relTime)}</div>
        <div class="muted" style="font-size:11px;">${escapeHtml(fullTime)}</div>
        <div class="muted" style="font-size:11px;font-family:monospace;">run #${item.runId}</div>
      </td>
      <td>
        <div style="font-weight:500;">${escapeHtml(item.hrName || tt('diag.row.hrUnassigned'))}</div>
        <div class="muted" style="font-size:12px;">${escapeHtml(item.departmentName || '-')}</div>
      </td>
      <td>
        <div style="font-weight:500;">${escapeHtml(item.jobName || '-')}</div>
        <div class="muted" style="font-size:11px;font-family:monospace;">${escapeHtml(item.jobKey || '-')}</div>
      </td>
      <td>
        <div style="display:flex;flex-direction:column;gap:4px;align-items:flex-start;">
          ${diagSeverityChip(sev)}
          <div style="font-size:13px;font-weight:500;">${escapeHtml(diagErrorLabel(item.eventType))}</div>
          <div class="muted" style="font-size:11px;font-family:monospace;">${escapeHtml(item.eventType)}</div>
        </div>
      </td>
      <td>${signalsHtml}</td>
      <td>${screenshotCell}</td>
      <td><button class="button-secondary button-compact" onclick="toggleDiagnosticsExpanded(${item.eventId})">${escapeHtml(expanded ? tt('diag.row.collapse') : tt('diag.row.expand'))}</button></td>
    </tr>
  `;

  if (!expanded) return summary;

  const fd = item.filterDetails || null;
  const payloadJson = escapeHtml(JSON.stringify(item.payload || {}, null, 2));

  // 缩略图（点击放大）
  let thumbHtml = '';
  if (item.screenshotPath) {
    const thumbUrl = `/api/admin/diagnostics/screenshot?path=${encodeURIComponent(item.screenshotPath)}`;
    const thumbTitle = (item.hrName || '') + ' · ' + diagErrorLabel(item.eventType);
    thumbHtml = `
      <div style="margin-bottom:12px;">
        <div class="muted" style="font-size:12px;margin-bottom:4px;">${escapeHtml(tt('diag.expand.thumbHint'))}</div>
        <img src="${thumbUrl}" alt="${escapeHtml(tt('diag.expand.thumbAlt'))}"
             style="max-width:240px;max-height:160px;border:1px solid #e5e7eb;border-radius:4px;cursor:pointer;display:block;background:#fff;"
             onclick='openDiagnosticsScreenshot(${JSON.stringify(item.screenshotPath)}, ${JSON.stringify(thumbTitle)})'
             onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'muted',style:'font-size:12px;',textContent:${JSON.stringify(tt('diag.expand.thumbDead'))}}))" />
      </div>`;
  }

  // 现场字段
  const fieldRows = [];
  if (explained) {
    fieldRows.push(`<div><strong style="color:#374151;">${escapeHtml(tt('diag.expand.fieldExplanation'))}</strong>${escapeHtml(explained.label)}</div>`);
    if (explained.hint) {
      fieldRows.push(`<div><strong style="color:#374151;">${escapeHtml(tt('diag.expand.fieldHint'))}</strong><span class="muted">${escapeHtml(explained.hint)}</span></div>`);
    }
  }
  if (item.message) {
    fieldRows.push(`<div><strong style="color:#374151;">${escapeHtml(tt('diag.expand.fieldRawCode'))}</strong><code style="font-size:12px;background:#f3f4f6;padding:2px 6px;border-radius:3px;">${escapeHtml(item.message)}</code></div>`);
  }
  if (fd) {
    if (fd.href) fieldRows.push(`<div><strong style="color:#374151;">${escapeHtml(tt('diag.expand.fieldUrl'))}</strong><a href="${escapeHtml(fd.href)}" target="_blank" rel="noopener" style="color:#2563eb;word-break:break-all;">${escapeHtml(fd.href)}</a></div>`);
    if (fd.title) fieldRows.push(`<div><strong style="color:#374151;">${escapeHtml(tt('diag.expand.fieldTitle'))}</strong>${escapeHtml(fd.title)}</div>`);
    if (fd.bodySample) fieldRows.push(`<div><strong style="color:#374151;">${escapeHtml(tt('diag.expand.fieldBody'))}</strong><pre style="white-space:pre-wrap;background:#fff;padding:8px;border:1px solid #e5e7eb;border-radius:4px;font-size:12px;margin:4px 0 0 0;">${escapeHtml(fd.bodySample)}</pre></div>`);
  }

  return summary + `
    <tr>
      <td colspan="7" style="background:#f9fafb;padding:16px 20px;">
        ${thumbHtml}
        <div style="display:flex;flex-direction:column;gap:8px;font-size:13px;color:#374151;line-height:1.6;">
          ${fieldRows.length ? fieldRows.join('') : `<div class="muted">${escapeHtml(tt('diag.expand.noFields'))}</div>`}
        </div>
        <details style="margin-top:12px;">
          <summary class="muted" style="cursor:pointer;font-size:12px;">${escapeHtml(tt('diag.expand.payloadSummary'))}</summary>
          <pre style="white-space:pre-wrap;word-break:break-all;font-size:11px;background:#fff;padding:8px;border:1px solid #e5e7eb;border-radius:4px;margin-top:6px;max-height:300px;overflow:auto;">${payloadJson}</pre>
        </details>
      </td>
    </tr>
  `;
}

function diagClearFilters() {
  state.diagnostics.filters.errorType = '';
  state.diagnostics.filters.hrAccountId = '';
  state.diagnostics.expandedEventId = null;
  loadDiagnostics();
}

function renderDiagnosticsScreenshotModal() {
  const v = state.diagnostics.screenshotViewer;
  const url = `/api/admin/diagnostics/screenshot?path=${encodeURIComponent(v.path)}`;
  return `
    <div class="modal-backdrop" onclick="closeDiagnosticsScreenshot()">
      <section class="sync-modal" onclick="event.stopPropagation()" style="max-width:90vw;max-height:90vh;overflow:auto;">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('diag.modal.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(v.title || tt('diag.modal.fallbackTitle'))}</h3>
            <p class="card-subtitle">${escapeHtml(v.path)}</p>
          </div>
          <button class="button-secondary" onclick="closeDiagnosticsScreenshot()">${escapeHtml(tt('diag.modal.close'))}</button>
        </div>
        <img src="${url}" alt="${escapeHtml(tt('diag.modal.imageAlt'))}" style="max-width:100%;height:auto;display:block;border:1px solid #eee;border-radius:4px;" onerror="this.replaceWith(Object.assign(document.createElement('div'),{className:'empty-state',textContent:${JSON.stringify(tt('diag.modal.imageDead'))}}))" />
      </section>
    </div>
  `;
}

function renderHealth() {
  return `
    ${renderLicenseManagementCard()}
    ${renderUpdateCenterCard()}
    <section class="split">
      <div class="card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('health.section.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('health.section.title'))}</h3>
          </div>
          <span class="badge badge-success">${escapeHtml(tt('health.section.badgeOk'))}</span>
        </div>
        <div class="list">
          <div class="list-item">
            <div>
              <p class="list-title">${escapeHtml(tt('health.api.title'))}</p>
              <p class="list-desc">${escapeHtml(tt('health.api.desc'))}</p>
            </div>
            <span class="badge badge-success">${escapeHtml(tt('health.api.badge'))}</span>
          </div>
          <div class="list-item">
            <div>
              <p class="list-title">${escapeHtml(tt('health.db.title'))}</p>
              <p class="list-desc">${escapeHtml(tt('health.db.desc'))}</p>
            </div>
            <span class="badge badge-success">${escapeHtml(tt('health.db.badge'))}</span>
          </div>
        </div>
      </div>
      <div class="card">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('health.roadmap.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(tt('health.roadmap.title'))}</h3>
          </div>
        </div>
        <div class="list">
          <div class="list-item">
            <div>
              <p class="list-title">${escapeHtml(tt('health.roadmap.bot.title'))}</p>
              <p class="list-desc">${escapeHtml(tt('health.roadmap.bot.desc'))}</p>
            </div>
          </div>
          <div class="list-item">
            <div>
              <p class="list-title">${escapeHtml(tt('health.roadmap.live.title'))}</p>
              <p class="list-desc">${escapeHtml(tt('health.roadmap.live.desc'))}</p>
            </div>
          </div>
          <div class="list-item">
            <div>
              <p class="list-title">${escapeHtml(tt('health.roadmap.alert.title'))}</p>
              <p class="list-desc">${escapeHtml(tt('health.roadmap.alert.desc'))}</p>
            </div>
          </div>
        </div>
      </div>
    </section>
  `;
}

function metricCard(label, value, footnote, onclick) {
  const interaction = {};

  if (typeof onclick === 'string') {
    interaction.onclick = onclick;
    interaction.state = onclick ? 'interactive' : 'static';
  } else if (onclick && typeof onclick === 'object') {
    interaction.onclick = onclick.onclick || '';
    interaction.state = onclick.state || (interaction.onclick ? 'interactive' : 'static');
    interaction.cta = onclick.cta || '';
  }

  const stateClass = interaction.state === 'interactive'
    ? ' is-interactive'
    : interaction.state === 'disabled'
      ? ' is-disabled'
      : interaction.state === 'static' || !interaction.state
        ? ' is-static'
        : '';
  const defaultAffordance = {
    interactive: tt('command.affordance.viewDetails'),
    disabled: tt('command.affordance.notSupported'),
    static: tt('command.affordance.viewOnly')
  }[interaction.state] || tt('command.affordance.viewOnly');
  const attrs = interaction.onclick
    ? ` onclick="${interaction.onclick}" role="button" tabindex="0" onkeydown="if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); this.click(); }" aria-label="${escapeHtml(tt('command.aria.label', { label, cta: interaction.state === 'interactive' ? tt('command.affordance.viewDetails') : interaction.state === 'disabled' ? (interaction.cta || defaultAffordance) : tt('command.affordance.viewOnly') }))}"`
    : '';
  const cta = `<div class="dashboard-affordance ${
    interaction.state === 'interactive'
      ? 'dashboard-affordance--interactive'
      : interaction.state === 'disabled'
        ? 'dashboard-affordance--disabled'
        : 'dashboard-affordance--static'
  }">${escapeHtml(interaction.cta || defaultAffordance)}</div>`;

  return `
    <article class="card metric-card${stateClass}"${attrs}>
      <p class="metric-label">${label}</p>
      <div class="metric">${value ?? 0}</div>
      <div class="metric-footnote">${footnote || ''}</div>
      ${cta}
    </article>
  `;
}

function deriveJobStrategySummary(item) {
  if (!item) return null;
  const cr = (item.custom_requirement || '').trim();
  const ek = (item.enterprise_knowledge || '').trim();
  const tagFilters = Array.isArray(item.tag_filters) ? item.tag_filters
    : (item.tag_filters && typeof item.tag_filters === 'object' && Array.isArray(item.tag_filters.rules) ? item.tag_filters.rules : []);
  const resumeKw = Array.isArray(item.resume_keyword_filters) ? item.resume_keyword_filters
    : (item.resume_keyword_filters && typeof item.resume_keyword_filters === 'object' && Array.isArray(item.resume_keyword_filters.rules) ? item.resume_keyword_filters.rules : []);
  const aiCfg = item.ai_filter_config && typeof item.ai_filter_config === 'object' ? item.ai_filter_config : null;
  const aiEnabled = Boolean(aiCfg && (aiCfg.enabled === true || (Array.isArray(aiCfg.rules) && aiCfg.rules.length > 0)));
  return {
    customRequirementChars: cr.length,
    enterpriseKnowledgeChars: ek.length,
    tierBCount: tagFilters.length,
    tierCCount: resumeKw.length,
    tierDEnabled: aiEnabled
  };
}

function deriveJobReadiness(item) {
  const summary = deriveJobStrategySummary(item);
  if (!summary) return { ready: false, missing: [] };
  const missing = [];
  if (summary.customRequirementChars < 20) missing.push('customRequirement');
  if (!summary.tierBCount && !summary.tierCCount && !summary.tierDEnabled) missing.push('filters');
  return { ready: missing.length === 0, missing, summary };
}

function renderJobReadinessBanner(item) {
  const { ready, missing, summary } = deriveJobReadiness(item);
  if (!summary) return '';
  const summaryParts = [
    `${escapeHtml(tt('jobDetail.readiness.summaryCustom'))}: <strong>${summary.customRequirementChars}</strong>`,
    `${escapeHtml(tt('jobDetail.readiness.summaryKnowledge'))}: <strong>${summary.enterpriseKnowledgeChars}</strong>`,
    `${escapeHtml(tt('jobDetail.readiness.summaryTierB'))}: <strong>${summary.tierBCount}</strong>`,
    `${escapeHtml(tt('jobDetail.readiness.summaryTierC'))}: <strong>${summary.tierCCount}</strong>`,
    `${escapeHtml(tt('jobDetail.readiness.summaryTierD'))}: <strong>${summary.tierDEnabled ? tt('jobDetail.readiness.tierDOn') : tt('jobDetail.readiness.tierDOff')}</strong>`
  ].join(' · ');
  if (ready) {
    return `<div class="inline-status inline-status-success" style="margin-bottom:12px;">
      <strong>${escapeHtml(tt('jobDetail.readiness.readyTitle'))}</strong>
      <div style="font-size:12px;margin-top:4px;">${summaryParts}</div>
    </div>`;
  }
  const missingLabels = missing.map((m) => tt(`jobDetail.readiness.missing.${m}`)).join('、');
  return `<div class="inline-status inline-status-warning" style="margin-bottom:12px;">
    <strong>${escapeHtml(tt('jobDetail.readiness.notReadyTitle'))}</strong>
    <div style="font-size:12px;margin-top:4px;">${escapeHtml(tt('jobDetail.readiness.missingPrefix'))}: ${escapeHtml(missingLabels)}</div>
    <div style="font-size:12px;margin-top:4px;">${summaryParts}</div>
  </div>`;
}

function renderJobSourcingCustomizationPanel(item) {
  const pending = state.jobDetailModal.pendingSourcing
    || normalizeSourcingForUI(item?.sourcing_customization || {});
  const types = pending.interactionTypes || [];
  const saving = state.jobDetailModal.savingSourcing;
  return `
    <section class="job-detail-section">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('jobDetail.section.sourcing.eyebrow'))}</p>
          <h4 class="card-title job-detail-section-title">${escapeHtml(tt('jobDetail.section.sourcing.title'))}</h4>
        </div>
        <button class="button-secondary" onclick="saveJobSourcingCustomization()" ${saving ? 'disabled' : ''}>
          ${escapeHtml(saving ? tt('schedule.action.saving') : tt('jobDetail.section.sourcing.save'))}
        </button>
      </div>
      <p class="card-subtitle job-detail-tip">${escapeHtml(tt('jobDetail.section.sourcing.tip'))}</p>
      ${state.jobDetailModal.savingSourcingError ? `<div class="inline-status inline-status-error">${escapeHtml(state.jobDetailModal.savingSourcingError)}</div>` : ''}
      ${state.jobDetailModal.savingSourcingSuccess ? `<div class="inline-status inline-status-success">${escapeHtml(state.jobDetailModal.savingSourcingSuccess)}</div>` : ''}
      <div class="sm-field" style="margin-top:10px">
        <span class="sm-label">${escapeHtml(tt('schedule.field.interactionTypes'))}</span>
        <div class="checkbox-group" style="margin-top:6px">
          <label class="checkbox-label"><input type="checkbox" ${types.includes('request_resume') ? 'checked' : ''} onchange="toggleJobSourcingInteractionType('request_resume', this.checked)" /> ${escapeHtml(tt('action.requestResume'))}</label>
          <label class="checkbox-label"><input type="checkbox" ${types.includes('exchange_phone') ? 'checked' : ''} onchange="toggleJobSourcingInteractionType('exchange_phone', this.checked)" /> ${escapeHtml(tt('action.exchangePhone'))}</label>
          <label class="checkbox-label"><input type="checkbox" ${types.includes('exchange_wechat') ? 'checked' : ''} onchange="toggleJobSourcingInteractionType('exchange_wechat', this.checked)" /> ${escapeHtml(tt('action.exchangeWechat'))}</label>
        </div>
      </div>
      <div class="sm-row" style="margin-top:10px">
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.rechatScanDays'))}</span>
          <div class="sm-input-group">
            <input class="sm-input" type="number" min="1" max="30" value="${pending.rechatMaxScanDays ?? 7}"
              onchange="updateJobSourcingNumber('rechatMaxScanDays', Number(this.value))" />
            <span class="sm-input-suffix">${escapeHtml(tt('unit.days'))}</span>
          </div>
          <span class="sm-hint">${escapeHtml(tt('schedule.hint.rechatScan'))}</span>
        </label>
        <label class="sm-field">
          <span class="sm-label">${escapeHtml(tt('schedule.field.rechatLimit'))}</span>
          <div class="sm-input-group">
            <input class="sm-input" type="number" min="1" max="10" value="${pending.rechatConsecutiveOutboundLimit ?? 3}"
              onchange="updateJobSourcingNumber('rechatConsecutiveOutboundLimit', Number(this.value))" />
            <span class="sm-input-suffix">${escapeHtml(tt('unit.times'))}</span>
          </div>
          <span class="sm-hint">${escapeHtml(tt('schedule.hint.rechatLimit'))}</span>
        </label>
      </div>
    </section>
  `;
}

function renderJobFollowupImagePanel(item) {
  const image = item?.followup_image || null;
  const busy = state.jobDetailModal.followupImageUploading || state.jobDetailModal.followupImageDeleting;
  const version = image?.sha256 || image?.updatedAt || Date.now();
  const previewUrl = image
    ? apiUrl(`/api/jobs/${encodeURIComponent(state.jobDetailModal.bossEncryptJobId)}/followup-image/file?v=${encodeURIComponent(version)}`)
    : '';

  return `
    <section class="job-detail-section job-followup-image-section">
      <div class="card-header">
        <div>
          <p class="eyebrow">${escapeHtml(tt('jobDetail.section.followupImage.eyebrow'))}</p>
          <h4 class="card-title job-detail-section-title">${escapeHtml(tt('jobDetail.section.followupImage.title'))}</h4>
        </div>
        ${image ? `<button class="button-secondary" onclick="deleteJobFollowupImage()" ${busy ? 'disabled' : ''}>${escapeHtml(state.jobDetailModal.followupImageDeleting ? tt('schedule.action.saving') : tt('jobDetail.section.followupImage.delete'))}</button>` : ''}
      </div>
      <p class="card-subtitle job-detail-tip">${escapeHtml(tt('jobDetail.section.followupImage.tip'))}</p>
      ${state.jobDetailModal.followupImageError ? `<div class="inline-status inline-status-error">${escapeHtml(state.jobDetailModal.followupImageError)}</div>` : ''}
      ${state.jobDetailModal.followupImageSuccess ? `<div class="inline-status inline-status-success">${escapeHtml(state.jobDetailModal.followupImageSuccess)}</div>` : ''}
      ${image ? `
        <div class="job-followup-image-preview">
          <img src="${escapeHtml(previewUrl)}" alt="${escapeHtml(tt('jobDetail.section.followupImage.previewAlt'))}" />
          <div class="job-followup-image-meta">
            <strong>${escapeHtml(image.originalName || tt('jobDetail.section.followupImage.defaultName'))}</strong>
            <span>${escapeHtml(image.mimeType || '')} · ${escapeHtml(formatBytes(image.sizeBytes))}</span>
            <span>${escapeHtml(tt('jobDetail.section.followupImage.updatedAt'))}: ${escapeHtml(formatDateTime(image.updatedAt || image.uploadedAt))}</span>
          </div>
        </div>
      ` : `<div class="empty-state">${escapeHtml(tt('jobDetail.section.followupImage.empty'))}</div>`}
      <div class="job-followup-image-actions">
        <label class="button-secondary ${busy ? 'disabled' : ''}">
          ${escapeHtml(image ? tt('jobDetail.section.followupImage.replace') : tt('jobDetail.section.followupImage.upload'))}
          <input type="file" accept="image/png,image/jpeg" onchange="uploadJobFollowupImage(this)" ${busy ? 'disabled' : ''} style="display:none" />
        </label>
        <span class="muted">${escapeHtml(tt('jobDetail.section.followupImage.limit'))}</span>
      </div>
    </section>
  `;
}

function renderJobDetailModal() {
  if (!state.jobDetailModal.open) {
    return '';
  }

  const item = state.jobDetailModal.item;

  return `
    <div class="modal-backdrop" onclick="closeJobDetailModal()">
      <section class="sync-modal job-detail-modal" onclick="event.stopPropagation()">
        <div class="card-header">
          <div>
            <p class="eyebrow">${escapeHtml(tt('jobDetail.eyebrow'))}</p>
            <h3 class="card-title">${escapeHtml(item?.job_name || state.jobDetailModal.bossEncryptJobId)}</h3>
            <p class="card-subtitle">${item ? `${escapeHtml(item.job_key)} · ${escapeHtml(formatJobStatus(item.status))}` : escapeHtml(tt('jobDetail.subtitle.loading'))}</p>
          </div>
          <button class="button-secondary" onclick="closeJobDetailModal()">${escapeHtml(tt('common.action.close'))}</button>
        </div>
        ${state.jobDetailModal.loading ? `<div class="empty-state">${escapeHtml(tt('jobDetail.loading'))}</div>` : ''}
        ${state.jobDetailModal.error ? `<div class="inline-status inline-status-error">${state.jobDetailModal.error}</div>` : ''}
        ${item ? renderJobReadinessBanner(item) : ''}
        ${item ? `
          <div class="job-detail-grid">
            <div class="status-box">
              <span class="muted">${escapeHtml(tt('jobDetail.field.jobKey'))}</span>
              <strong>${escapeHtml(item.job_key)}</strong>
            </div>
            <div class="status-box">
              <span class="muted">${escapeHtml(tt('jobDetail.field.bossJobId'))}</span>
              <strong>${escapeHtml(item.boss_encrypt_job_id || '-')}</strong>
            </div>
            <div class="status-box">
              <span class="muted">${escapeHtml(tt('jobDetail.field.city'))}</span>
              <strong>${escapeHtml(item.city || '-')}</strong>
            </div>
            <div class="status-box">
              <span class="muted">${escapeHtml(tt('jobDetail.field.salary'))}</span>
              <strong>${escapeHtml(item.salary || '-')}</strong>
            </div>
            <div class="status-box">
              <span class="muted">${escapeHtml(tt('jobDetail.field.candidateCount'))}</span>
              <strong>${item.candidate_count ?? 0}</strong>
            </div>
            <div class="status-box">
              <span class="muted">${escapeHtml(tt('jobDetail.field.lastSync'))}</span>
              <strong>${formatDateTime(item.last_synced_at)}</strong>
            </div>
          </div>
          <div class="job-detail-sections">
            <section class="job-detail-section">
              <div class="card-header" style="cursor:pointer" onclick="toggleRecommendFilters()">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('jobDetail.section.filters.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('jobDetail.section.filters.title'))}</h4>
                </div>
                <span style="font-size:12px;color:var(--text-muted,#999)">${escapeHtml(state.jobDetailModal.filtersExpanded ? tt('jobDetail.section.filters.collapse') : tt('jobDetail.section.filters.expand'))}</span>
              </div>
              <p class="card-subtitle job-detail-tip">${escapeHtml(tt('jobDetail.section.filters.tip'))}</p>
              ${state.jobDetailModal.savingFiltersError ? `<div class="inline-status inline-status-error">${escapeHtml(state.jobDetailModal.savingFiltersError)}</div>` : ''}
              ${state.jobDetailModal.savingFiltersSuccess ? `<div class="inline-status inline-status-success">${escapeHtml(state.jobDetailModal.savingFiltersSuccess)}</div>` : ''}
              ${state.jobDetailModal.filtersExpanded ? renderRecommendFiltersPanel(item) : ''}
            </section>
            ${renderJobSourcingCustomizationPanel(item)}
            ${renderJobFollowupImagePanel(item)}
            <section class="job-detail-section">
              <div class="card-header">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('jobDetail.section.customRequirement.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('jobDetail.section.customRequirement.title'))}</h4>
                </div>
                <button
                  class="button-secondary"
                  onclick="saveJobCustomRequirement()"
                  ${state.jobDetailModal.saving ? 'disabled' : ''}
                >
                  ${escapeHtml(state.jobDetailModal.saving ? tt('schedule.action.saving') : tt('jobDetail.section.customRequirement.save'))}
                </button>
              </div>
              <p class="card-subtitle job-detail-tip">${escapeHtml(tt('jobDetail.section.customRequirement.tip'))}</p>
              ${state.jobDetailModal.savingError ? `<div class="inline-status inline-status-error">${escapeHtml(state.jobDetailModal.savingError)}</div>` : ''}
              ${state.jobDetailModal.savingSuccess ? `<div class="inline-status inline-status-success">${escapeHtml(state.jobDetailModal.savingSuccess)}</div>` : ''}
              <textarea
                id="job-custom-requirement-input"
                class="job-detail-textarea"
                placeholder="${escapeHtml(tt('jobDetail.section.customRequirement.placeholder'))}"
              >${escapeHtml(item.custom_requirement || '')}</textarea>
            </section>
            <section class="job-detail-section">
              <div class="card-header">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('jobDetail.section.knowledge.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('jobDetail.section.knowledge.title'))}</h4>
                </div>
                <button
                  class="button-secondary"
                  onclick="saveJobEnterpriseKnowledge()"
                  ${state.jobDetailModal.savingKnowledge ? 'disabled' : ''}
                >
                  ${escapeHtml(state.jobDetailModal.savingKnowledge ? tt('schedule.action.saving') : tt('jobDetail.section.knowledge.save'))}
                </button>
              </div>
              <p class="card-subtitle job-detail-tip">${escapeHtml(tt('jobDetail.section.knowledge.tip'))}</p>
              ${state.jobDetailModal.savingKnowledgeError ? `<div class="inline-status inline-status-error">${escapeHtml(state.jobDetailModal.savingKnowledgeError)}</div>` : ''}
              ${state.jobDetailModal.savingKnowledgeSuccess ? `<div class="inline-status inline-status-success">${escapeHtml(state.jobDetailModal.savingKnowledgeSuccess)}</div>` : ''}
              <textarea
                id="job-enterprise-knowledge-input"
                class="job-detail-textarea"
                placeholder="${escapeHtml(tt('jobDetail.section.knowledge.placeholder'))}"
              >${escapeHtml(item.enterprise_knowledge || '')}</textarea>
            </section>
            <section class="job-detail-section">
              <div class="card-header">
                <div>
                  <p class="eyebrow">${escapeHtml(tt('jobDetail.section.jd.eyebrow'))}</p>
                  <h4 class="card-title job-detail-section-title">${escapeHtml(tt('jobDetail.section.jd.title'))}</h4>
                </div>
              </div>
              <div class="job-detail-jd">${escapeHtml(item.jd_text || tt('jobDetail.section.jd.empty'))}</div>
            </section>
          </div>
        ` : ''}
      </section>
    </div>
  `;
}

function escapeHtml(value) {
  return String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');
}

function renderSyncModal() {
  if (!state.syncModal.open) {
    return '';
  }

  if (state.syncModal.showLiveView) {
    return '';
  }

  const taskMeta = getTaskMeta(state.syncModal.taskType);

  const statusMap = {
    starting: tt('sync.status.preparing'),
    running: tt('sync.status.running'),
    completed: tt('sync.status.completed'),
    failed: tt('sync.status.failed'),
    stopped: tt('sync.status.stopped'),
    idle: tt('sync.status.pending')
  };

  return `
    <div class="modal-backdrop" onclick="closeSyncModal()">
      <section class="sync-modal" onclick="event.stopPropagation()">
        <div class="card-header">
          <div>
            <p class="eyebrow">${taskMeta.eyebrow}</p>
            <h3 class="card-title">${escapeHtml(tt('sync.modal.title'))}</h3>
            <p class="card-subtitle">${escapeHtml(tt('sync.modal.subtitle', { runId: state.syncModal.runId || '-', status: statusMap[state.syncModal.status] || tt('sync.status.processing') }))}</p>
          </div>
          <div style="display:flex;gap:8px;align-items:center">
            ${isStoppableTask() && !state.syncModal._stopping && (state.syncModal.status === 'running' || state.syncModal.status === 'starting') ? `<button class="button-secondary button-danger sync-stop-btn" onclick="stopCurrentRun()">${escapeHtml(tt('sync.modal.stop'))}</button>` : ''}
            ${isStoppableTask() && state.syncModal._stopping && (state.syncModal.status === 'running' || state.syncModal.status === 'starting') ? `<button class="button-secondary button-danger sync-stop-btn" disabled style="opacity:0.5;cursor:not-allowed">${escapeHtml(tt('sync.modal.stopping'))}</button>` : ''}
            <button class="button-secondary" onclick="closeSyncModal()">${escapeHtml(tt('common.action.close'))}</button>
          </div>
        </div>
        <div class="sync-summary-grid">
          <div class="status-box">
            <span class="muted">${escapeHtml(tt('sync.runInfo.startedAt'))}</span>
            <strong>${formatDateTime(state.syncModal.startedAt)}</strong>
          </div>
          <div class="status-box">
            <span class="muted">${escapeHtml(tt('sync.runInfo.currentStatus'))}</span>
            <strong>${escapeHtml(statusMap[state.syncModal.status] || tt('sync.status.processing'))}</strong>
          </div>
        </div>
        ${state.syncModal.error ? `<div class="inline-status inline-status-error">${state.syncModal.error}</div>` : ''}
        <div class="sync-timeline">
          ${buildSyncStages().map((item) => `
            <div class="sync-timeline-item ${item.active ? 'is-active' : ''} ${item.done ? 'is-done' : ''}">
              <div class="sync-timeline-dot"></div>
              <div>
                <div class="list-title">${item.label}</div>
                <div class="list-desc">${item.desc}</div>
              </div>
            </div>
          `).join('')}
        </div>
        <div class="sync-log-panel">
          <button class="sync-log-toggle" onclick="toggleSyncLogPanel()">
            ${escapeHtml(state.syncModal.isExpanded ? tt('sync.modal.collapseLog') : tt('sync.modal.expandLog'))}
          </button>
          ${state.syncModal.isExpanded ? `
            <div class="sync-log-list">
              ${(state.syncModal.events.length ? state.syncModal.events : [{ message: taskMeta.emptyLogMessage, occurredAt: state.syncModal.startedAt }]).map((event) => `
                <div class="sync-log-item">
                  <span class="sync-log-time">${formatDateTime(event.occurredAt)}</span>
                  <span>${event.message || event.eventType}</span>
                </div>
              `).join('')}
            </div>
          ` : ''}
        </div>
      </section>
    </div>
  `;
}

function buildSyncStages() {
  return buildSyncTimelineStages({
    runId: state.syncModal.runId,
    status: state.syncModal.status,
    error: state.syncModal.error,
    progress: state.syncModal.progress
  });
}

function getSyncStatusLabel() {
  const statusMap = {
    starting: tt('sync.status.preparing'),
    running: tt('sync.status.running'),
    completed: tt('sync.status.completed'),
    failed: tt('sync.status.failed'),
    stopped: tt('sync.status.stopped'),
    idle: tt('sync.status.pending')
  };
  return statusMap[state.syncModal.status] || tt('sync.status.processing');
}

function isRuntimeConsoleStandby() {
  return state.syncModal.taskType === 'browser_live' && !state.syncModal.runId;
}

function getRuntimeConsoleTitle() {
  if (state.syncModal.consoleTitle) {
    return state.syncModal.consoleTitle;
  }
  return liveView.useHrEndpoint
    ? tt('runtime.title.myBoss')
    : tt('runtime.title.instance', { id: liveView.instanceId });
}

function renderRuntimeConsoleBossMeta() {
  const accounts = state.summary?.bossAccounts || [];
  if (!Array.isArray(accounts) || accounts.length === 0) {
    return `<span class="muted">${escapeHtml(tt('runtime.empty.noBoss'))}</span>`;
  }
  const chips = accounts.map((acc) => {
    const statusMap = {
      idle: [tt('runtime.bi.status.idle'), 'badge-success'],
      busy: [tt('runtime.bi.status.busy'), 'badge-warning'],
      disabled: [tt('runtime.bi.status.disabled'), ''],
      error: [tt('runtime.bi.status.error'), 'badge-danger'],
      unbound: [tt('runtime.bi.status.unbound'), '']
    };
    const [statusLabel, badgeCls] = statusMap[acc.browserStatus] || [acc.browserStatus, ''];
    const name = acc.displayName || acc.bossLoginName || tt('runtime.empty.account', { id: acc.id });
    const hr = acc.hrName ? ` · ${escapeHtml(acc.hrName)}` : '';
    return `<span class="badge ${badgeCls}" title="${escapeHtml(acc.bossLoginName || '')}">${escapeHtml(name)}${hr}：${escapeHtml(statusLabel)}</span>`;
  }).join(' ');
  return chips;
}

function getRuntimeConsoleTaskLabel() {
  if (isRuntimeConsoleStandby()) {
    return tt('runtime.task.none');
  }

  return getTaskMeta(state.syncModal.taskType).buttonLabel;
}

function getRuntimeConsoleStageLabel() {
  if (isRuntimeConsoleStandby()) {
    return tt('runtime.stage.standby');
  }

  const stages = buildSyncStages();
  const activeStage = stages.find((item) => item.active);
  if (activeStage) {
    return activeStage.label;
  }

  const completedStage = [...stages].reverse().find((item) => item.done);
  return completedStage
    ? tt('runtime.stage.completedSuffix', { label: completedStage.label })
    : tt('sync.status.preparing');
}

function getRuntimeConsoleLatestEvent() {
  if (state.syncModal.events.length) {
    return state.syncModal.events[state.syncModal.events.length - 1];
  }

  if (isRuntimeConsoleStandby()) {
    return {
      occurredAt: null,
      message: state.syncModal.standbyMessage || tt('runtime.empty.standbyContext')
    };
  }

  return {
    occurredAt: state.syncModal.startedAt,
    message: getTaskMeta(state.syncModal.taskType).emptyLogMessage
  };
}

function renderRuntimeTerminalRows(rows) {
  if (!rows.length) {
    return `<div class="runtime-terminal-empty">${escapeHtml(tt('runtime.empty.terminalLog'))}</div>`;
  }

  return rows.map((event) => `<div class="runtime-terminal-line severity-${escapeHtml(event.severity || 'info')}"><span class="runtime-terminal-time">[${escapeHtml(formatDateTime(event.occurredAt))}]</span><span class="runtime-terminal-label">[${escapeHtml(formatTerminalToken(event.eventType || event.label || 'log'))}]</span><span class="runtime-terminal-message">${escapeHtml(event.message || event.eventType || tt('runtime.event.empty'))}</span></div>`).join('');
}

function formatTerminalToken(value) {
  return String(value || 'info')
    .trim()
    .replace(/\s+/g, '_')
    .toUpperCase();
}

function getRuntimeConsoleRecommendation() {
  if (liveView.error) {
    return tt('runtime.help.error');
  }

  if (isRuntimeConsoleStandby()) {
    return state.syncModal.standbyMessage || tt('runtime.help.standby');
  }

  if (state.syncModal.status === 'failed') {
    return tt('runtime.help.failed');
  }

  if (state.syncModal.status === 'stopped') {
    return tt('runtime.help.stopped');
  }

  if (state.syncModal.status === 'completed') {
    return tt('runtime.help.completed');
  }

  if (isStoppableTask()) {
    return tt('runtime.help.stoppable');
  }

  return tt('runtime.help.running');
}

function getRuntimeConsoleStatusClass() {
  const classMap = {
    starting: 'is-pending',
    running: 'is-running',
    completed: 'is-completed',
    failed: 'is-failed',
    stopped: 'is-failed',
    idle: 'is-idle'
  };

  return classMap[state.syncModal.status] || 'is-pending';
}

function toggleRuntimeConsoleBrowserFocus() {
  const browserPanel = document.querySelector('#runtime-console-shell .runtime-console-browser');
  if (!browserPanel) {
    return;
  }

  if (!document.fullscreenElement && typeof browserPanel.requestFullscreen === 'function') {
    browserPanel.requestFullscreen().catch(() => {
      state.syncModal.browserFocus = !state.syncModal.browserFocus;
      updateSyncLiveOverlayContent();
    });
    return;
  }

  if (document.fullscreenElement) {
    document.exitFullscreen().catch(() => {
      state.syncModal.browserFocus = false;
      updateSyncLiveOverlayContent();
    });
    return;
  }

  state.syncModal.browserFocus = !state.syncModal.browserFocus;
  updateSyncLiveOverlayContent();
}

document.addEventListener('fullscreenchange', () => {
  const browserPanel = document.querySelector('#runtime-console-shell .runtime-console-browser');
  state.syncModal.browserFocus = Boolean(browserPanel && document.fullscreenElement === browserPanel);
  if (document.getElementById('sync-live-overlay')) {
    updateSyncLiveOverlayContent();
  }
});

document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (state.syncModal.open) { closeSyncModal(); return; }
  if (state.jobDetailModal.open) { closeJobDetailModal(); return; }
  if (state.candidateDetailDrawer.open) { closeCandidateDetailDrawer(); return; }
  if (state.scheduleModal.open) { closeScheduleModal(); return; }
  if (state.planSlotDrawer.open) { closePlanSlotDrawer(); return; }
  if (state.taskRunDetail.open) { closeTaskRunDetail(); return; }
  if (state.adminModalOpenId) { closeModal(state.adminModalOpenId); return; }
  const visibleOverlay = document.querySelector('.modal-overlay[style*="flex"]');
  if (visibleOverlay) { visibleOverlay.style.display = 'none'; return; }
  const visibleBackdrop = document.querySelector('.modal-backdrop, .drawer-backdrop');
  if (visibleBackdrop) {
    if (visibleBackdrop.style) {
      visibleBackdrop.style.display = 'none';
    } else if (typeof visibleBackdrop.remove === 'function') {
      visibleBackdrop.remove();
    }
    return;
  }
  const stuckOverlay = document.getElementById('sync-live-overlay');
  if (stuckOverlay) { stuckOverlay.remove(); }
});

function renderSyncLiveOverlay() {
  if (!state.syncModal.open || !state.syncModal.showLiveView) {
    return '';
  }

  return `
    <div id="sync-live-overlay" class="modal-overlay" style="display:flex" onclick="if (event.target === this) closeSyncModal()">
    <div class="runtime-console ${state.syncModal.browserFocus ? 'is-browser-focus' : ''}" id="runtime-console-shell" onclick="event.stopPropagation()">
      <div class="runtime-console-browser">
        <div class="runtime-console-browser-header">
          <div class="runtime-console-browser-copy">
            <p class="eyebrow">${escapeHtml(isRuntimeConsoleStandby() ? tt('liveView.standbyTitle') : tt('liveView.consoleTitle'))}</p>
            <h3 class="card-title">${escapeHtml(getRuntimeConsoleTitle())}</h3>
            <div class="runtime-console-boss-meta">${renderRuntimeConsoleBossMeta()}</div>
            <div id="live-view-status" class="live-view-status">
              <span class="live-view-info">${escapeHtml(tt('liveView.connecting'))}</span>
            </div>
          </div>
          <div class="runtime-console-toolbar">
            <span class="runtime-console-status-pill ${getRuntimeConsoleStatusClass()}" id="runtime-console-mode-badge">${escapeHtml(getSyncStatusLabel())}</span>
            ${state.syncModal.readOnly ? `<span class="runtime-console-status-pill" style="background:#fff4e5;color:#b25b00;">${escapeHtml(tt('liveView.readOnly.badge'))}</span>` : ''}
            <button class="button-secondary" id="runtime-console-focus-btn" onclick="toggleRuntimeConsoleBrowserFocus()">${escapeHtml(state.syncModal.browserFocus ? tt('liveView.fullscreen.exit') : tt('liveView.fullscreen.enter'))}</button>
          </div>
        </div>
        ${state.syncModal.readOnly ? `<div class="inline-status inline-status-warning" style="margin:8px 12px 0;">${escapeHtml(tt('liveView.readOnly.banner'))}</div>` : ''}
        <div class="runtime-console-browser-body">
          <div class="live-view-img-wrapper runtime-console-browser-frame">
            <img id="live-view-img" class="live-view-img" alt="${escapeHtml(tt('liveView.imgAlt'))}" style="${state.syncModal.readOnly ? 'cursor:not-allowed' : 'cursor:crosshair'}" />
            <div id="live-view-click-indicator" class="live-view-click-indicator"></div>
          </div>
        </div>
        <div class="runtime-console-browser-footer">
          <div class="runtime-console-browser-meta">
            <span class="live-view-hint" id="runtime-console-browser-note">${escapeHtml(tt('liveView.note'))}</span>
            <span class="runtime-console-page-url" id="runtime-console-page-url">${escapeHtml(tt('liveView.pageUrlWaiting'))}</span>
          </div>
          ${state.syncModal.readOnly ? '' : `<div class="live-view-manual-controls">
            <label class="live-view-manual-label" for="live-view-text-input">${escapeHtml(tt('liveView.manual.label'))}</label>
            <div class="live-view-manual-row">
              <input
                id="live-view-text-input"
                class="live-view-text-input"
                type="text"
                placeholder="${escapeHtml(tt('liveView.manual.placeholder'))}"
                onkeydown="handleLiveViewTextInputKeydown(event)"
              />
              <button class="button-secondary btn-sm" id="live-view-type-btn" onclick="submitLiveViewTextInput()">${escapeHtml(tt('liveView.manual.type'))}</button>
              <button class="button-secondary btn-sm" id="live-view-enter-btn" onclick="sendLiveViewKey('Enter')">${escapeHtml(tt('liveView.manual.enter'))}</button>
              <button class="button-secondary btn-sm" id="live-view-backspace-btn" onclick="sendLiveViewKey('Backspace')">${escapeHtml(tt('liveView.manual.backspace'))}</button>
              <button class="button-secondary btn-sm" id="live-view-tab-btn" onclick="sendLiveViewKey('Tab')">Tab</button>
              <button class="button-secondary btn-sm" id="live-view-escape-btn" onclick="sendLiveViewKey('Escape')">Esc</button>
            </div>
          </div>`}
          <div class="runtime-console-browser-actions">
            ${state.syncModal.readOnly ? '' : `<button class="button-secondary btn-sm" id="live-view-restart-btn" onclick="restartLiveViewBrowser()">${escapeHtml(tt('liveView.actions.restart'))}</button>`}
            <button class="button-secondary btn-sm" onclick="${state.syncModal.readOnly ? 'runtimeStateToggleView()' : 'closeSyncModal()'}">${escapeHtml(tt(state.syncModal.readOnly ? 'liveView.readOnly.exit' : 'common.action.close'))}</button>
          </div>
        </div>
      </div>
      <aside class="runtime-console-sidebar" id="runtime-console-sidebar">
          ${renderSyncLiveLogsContent()}
      </aside>
    </div>
    </div>
  `;
}

function hydrateSyncLiveOverlay() {
  const img = document.getElementById('live-view-img');
  if (img && !img.__liveViewClickBound) {
    img.addEventListener('click', handleLiveViewClick);
    img.addEventListener('wheel', handleLiveViewWheel, { passive: false });
    img.__liveViewClickBound = true;
  }
  updateLiveViewStatus();
}

function updateSyncLiveOverlayContent() {
  const shell = document.getElementById('runtime-console-shell');
  if (shell) {
    shell.className = `runtime-console ${state.syncModal.browserFocus ? 'is-browser-focus' : ''}`;
  }

  const modeBadge = document.getElementById('runtime-console-mode-badge');
  if (modeBadge) {
    modeBadge.className = `runtime-console-status-pill ${getRuntimeConsoleStatusClass()}`;
    modeBadge.textContent = getSyncStatusLabel();
  }

  const focusBtn = document.getElementById('runtime-console-focus-btn');
  if (focusBtn) {
    focusBtn.textContent = state.syncModal.browserFocus ? tt('liveView.fullscreen.exit') : tt('liveView.fullscreen.enter');
  }

  const sidebar = document.getElementById('runtime-console-sidebar');
  if (!sidebar) return;

  sidebar.innerHTML = renderSyncLiveLogsContent();

  const newLogList = sidebar.querySelector('.sync-log-list');
  if (newLogList) {
    newLogList.scrollTop = Math.max(0, newLogList.scrollHeight - newLogList.clientHeight);
  }
}

function renderSyncLiveLogsContent() {
  const taskMeta = getTaskMeta(state.syncModal.taskType);
  const latestEvent = getRuntimeConsoleLatestEvent();
  const isStandby = isRuntimeConsoleStandby();
  const runningState = state.syncModal.status === 'running' || state.syncModal.status === 'starting';
  const logs = state.syncModal.events.length
    ? state.syncModal.events
    : [{
        message: latestEvent.message || taskMeta.emptyLogMessage,
        occurredAt: latestEvent.occurredAt || state.syncModal.startedAt
      }];
  const classifiedLogs = logs.map((event) => classifyRuntimeLogEvent(event));
  const logSummary = summarizeRuntimeLogs(classifiedLogs);
  const logFeed = splitRuntimeLogFeed(classifiedLogs);
  const terminalRows = [...logFeed.stream].reverse();
  const terminalTitle = isStandby
    ? tt('liveView.standby.subtitle')
    : `${getRuntimeConsoleTaskLabel()} · ${tt('sync.modal.subtitle', { runId: state.syncModal.runId || '-', status: getSyncStatusLabel() })}`;

  return `
    <div class="runtime-console-rail-stack">
      ${state.syncModal.error ? `<div class="inline-status inline-status-error">${escapeHtml(state.syncModal.error)}</div>` : ''}
      <section class="runtime-console-panel runtime-console-panel--logs">
        <div class="runtime-console-panel-head runtime-console-panel-head--logs">
          <div>
            <p class="eyebrow">${escapeHtml(isStandby ? tt('liveView.standby.outputEyebrow') : taskMeta.eyebrow)}</p>
            <h4 class="card-title">${escapeHtml(tt('liveView.terminalTitle'))}</h4>
            <p class="card-subtitle runtime-terminal-subtitle">${escapeHtml(terminalTitle)}</p>
          </div>
          <div class="runtime-terminal-actions">
            ${isStoppableTask() && !state.syncModal._stopping && runningState ? `<button class="button-secondary button-danger sync-stop-btn" id="sync-live-stop-btn" onclick="stopCurrentRun()">${escapeHtml(tt('sync.modal.stop'))}</button>` : ''}
            ${isStoppableTask() && state.syncModal._stopping && runningState ? `<button class="button-secondary button-danger sync-stop-btn" id="sync-live-stop-btn" disabled style="opacity:0.5;cursor:not-allowed">${escapeHtml(tt('sync.modal.stopping'))}</button>` : ''}
          </div>
        </div>
        <div class="runtime-terminal-meta">
          <span class="runtime-terminal-meta-item">records=${logSummary.totalCount}</span>
          <span class="runtime-terminal-meta-item">status=${escapeHtml(getSyncStatusLabel())}</span>
          ${latestEvent.occurredAt ? `<span class="runtime-terminal-meta-item">last=${escapeHtml(formatDateTime(latestEvent.occurredAt))}</span>` : ''}
          ${logSummary.warningCount ? `<span class="runtime-terminal-meta-item">warn=${logSummary.warningCount}</span>` : ''}
          ${logSummary.errorCount ? `<span class="runtime-terminal-meta-item">error=${logSummary.errorCount}</span>` : ''}
        </div>
        <div class="sync-log-list runtime-terminal">
          ${renderRuntimeTerminalRows(terminalRows)}
        </div>
      </section>
    </div>
  `;
}

// ─────────────────────────────────────────────────────────────────────────────
// Agent 排班（灵活化编排寻源 V3） — UI 骨架
//
// 关于本块的设计约束（必读）：
//   · 仅做骨架：5 区块 + 编辑抽屉 + 工作时间保存 + slot CRUD
//   · 暂未实现 P1 项：末段补打展示、4 层筛选 UI、PIP 联动、候选人页联动
//   · "+ 应用周模板"按钮仅在空 Plan 时显示，点击后只做 toast 占位（PRD-V3 后续再实现）
//   · 旧"自动化调度"页 (`renderAutomation`) 一行未动，双轨兼容
//   · dow 索引：0=周日 .. 6=周六（与 JS Date.getDay() 一致）；UI 按周一→周日展示
// ─────────────────────────────────────────────────────────────────────────────

const PLAN_SLOT_TYPE_GREETING = 'greeting';
const PLAN_SLOT_TYPE_FOLLOWUP = 'followup';

function planMinuteToHHMM(minute) {
  if (!Number.isFinite(minute)) return '';
  const m = Math.max(0, Math.min(1439, Math.floor(minute)));
  const hh = String(Math.floor(m / 60)).padStart(2, '0');
  const mm = String(m % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function planHHMMToMinute(hhmm) {
  if (typeof hhmm !== 'string') return null;
  const m = /^([0-2]?\d):([0-5]\d)$/.exec(hhmm.trim());
  if (!m) return null;
  const hh = Number(m[1]);
  const mm = Number(m[2]);
  if (hh < 0 || hh > 23) return null;
  return hh * 60 + mm;
}

// 与 PlanService.groupSlotsByApplicableDays() 同语义的纯 JS 实现，避免再发请求。
function groupSlotsByApplicableDays(slots) {
  const groups = new Map();
  for (const slot of slots || []) {
    const days = Array.isArray(slot.applicable_days) ? slot.applicable_days : [];
    const key = days.map((b) => (b ? '1' : '0')).join('');
    if (!groups.has(key)) {
      groups.set(key, { applicable_days: days, slots: [] });
    }
    groups.get(key).slots.push(slot);
  }
  for (const group of groups.values()) {
    group.slots.sort((a, b) => (a.start_minute || 0) - (b.start_minute || 0));
  }
  return Array.from(groups.values());
}

function planDowLabel(dow) {
  // 以"周一..周日"中文习惯映射
  const labels = ['agentSchedule.dow.sun', 'agentSchedule.dow.mon', 'agentSchedule.dow.tue',
    'agentSchedule.dow.wed', 'agentSchedule.dow.thu', 'agentSchedule.dow.fri', 'agentSchedule.dow.sat'];
  return tt(labels[dow] || labels[0]);
}

function planGroupHeaderLabel(applicableDays) {
  if (!Array.isArray(applicableDays)) return '';
  const onDows = PLAN_DOW_DISPLAY_ORDER.filter((d) => applicableDays[d]);
  if (!onDows.length) return tt('agentSchedule.group.noneSelected');
  return onDows.map((d) => planDowLabel(d)).join(tt('agentSchedule.dow.separator'));
}

// ───────────────────────── 主渲染 ─────────────────────────

function renderAgentSchedule() {
  return `
    <div class="agent-schedule-page">
      ${renderAgentScheduleBanners()}
      ${renderAgentScheduleTopbar()}
      ${renderAgentScheduleStats()}
      ${renderAgentScheduleWorkHours()}
      ${renderAgentScheduleSlots()}
    </div>
  `;
}

function renderAgentScheduleTopbar() {
  const plan = state.plan.item;
  const status = plan?.status || 'empty';
  const statusLabelKey = status === 'active' ? 'agentSchedule.status.active'
    : status === 'paused' ? 'agentSchedule.status.paused'
    : 'agentSchedule.status.empty';

  // PIP 三态：runtime-state 是真实的"系统在不在跑"，比 plan.status 更细粒度。
  // 已经 paused / pip_upserting 时优先显示这条 pill；plan.status 只是 plan 的存在态。
  const runtime = state.runtimeState.item || {};
  const pauseState = runtime.pause_state || 'running';
  const viewMode = runtime.view_mode || 'normal';
  const isPaused = pauseState === 'paused';
  const isPipUpserting = pauseState === 'pip_upserting';
  const isReadOnly = viewMode === 'read_only';
  const busy = !!state.runtimeState.busy;

  let runtimePillKey = 'agentSchedule.runtimePill.running';
  if (isPipUpserting) runtimePillKey = 'agentSchedule.runtimePill.pipUpserting';
  else if (isPaused) runtimePillKey = 'agentSchedule.runtimePill.paused';

  const viewBtnLabelKey = isReadOnly ? 'agentSchedule.topbar.viewActive' : 'agentSchedule.topbar.view';
  const pauseBtnLabelKey = isPaused ? 'agentSchedule.topbar.resume' : 'agentSchedule.topbar.pause';
  const pauseBtnHandler = isPaused ? 'runtimeStateResume()' : 'runtimeStateRequestPause()';
  // pip_upserting 期间不让 HR 直接点 pause/resume —— 让它走 finishPipUpserting 流程
  const pauseDisabled = busy || isPipUpserting;
  // read_only 与系统是否运行无关；任何时候都允许切换
  const viewDisabled = busy;

  return `
    <section class="card" style="margin-bottom:12px;display:flex;justify-content:space-between;align-items:center;gap:12px;flex-wrap:wrap;">
      <div>
        <p class="eyebrow">${escapeHtml(tt('agentSchedule.topbar.eyebrow'))}</p>
        <h3 class="card-title">${escapeHtml(tt('agentSchedule.topbar.title'))}</h3>
        <p class="card-subtitle">
          <span class="badge">${escapeHtml(tt(statusLabelKey))}</span>
          <span class="badge" style="margin-left:6px;background:${isPaused || isPipUpserting ? '#fff4e5' : '#e6f4ea'};color:${isPaused || isPipUpserting ? '#b25b00' : '#0f5132'};">${escapeHtml(tt(runtimePillKey))}</span>
          ${state.plan.bossAccountId ? `<span class="muted" style="margin-left:8px">boss_account_id=${escapeHtml(state.plan.bossAccountId)}</span>` : ''}
          ${state.runtimeState.error ? `<span class="muted" style="margin-left:8px;color:#ee3e34;">${escapeHtml(state.runtimeState.error)}</span>` : ''}
        </p>
      </div>
      <div class="jobs-header-actions">
        <button class="button-secondary" ${viewDisabled ? 'disabled' : ''} onclick="runtimeStateToggleView()" title="${escapeHtml(tt('agentSchedule.topbar.viewHint'))}">${escapeHtml(tt(viewBtnLabelKey))}</button>
        <button class="button-secondary" ${pauseDisabled ? 'disabled' : ''} onclick="${pauseBtnHandler}" title="${escapeHtml(tt('agentSchedule.topbar.pauseHint'))}">${escapeHtml(tt(pauseBtnLabelKey))}</button>
      </div>
    </section>
  `;
}

async function runtimeStateRequestPause() {
  if (state.runtimeState.busy) return;
  state.runtimeState.busy = true;
  state.runtimeState.error = '';
  render();
  try {
    const result = await fetchJson('/api/runtime-state/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    state.runtimeState.item = result.item || null;
  } catch (err) {
    state.runtimeState.error = err.message || tt('agentSchedule.runtimePill.error');
  } finally {
    state.runtimeState.busy = false;
    render();
  }
}

async function runtimeStateResume() {
  if (state.runtimeState.busy) return;
  state.runtimeState.busy = true;
  state.runtimeState.error = '';
  render();
  try {
    const result = await fetchJson('/api/runtime-state/resume', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    state.runtimeState.item = result.item || null;
  } catch (err) {
    state.runtimeState.error = err.message || tt('agentSchedule.runtimePill.error');
  } finally {
    state.runtimeState.busy = false;
    render();
  }
}

async function runtimeStateToggleView() {
  if (state.runtimeState.busy) return;
  const current = state.runtimeState.item?.view_mode || 'normal';
  const next = current === 'read_only' ? 'normal' : 'read_only';
  state.runtimeState.busy = true;
  state.runtimeState.error = '';
  render();
  try {
    const result = await fetchJson('/api/runtime-state/view-mode', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ mode: next })
    });
    state.runtimeState.item = result.item || null;
    // PRD §6.6.3：「查看」= 远程画中画只读模式，复用 openHrLiveView。
    // read_only flag 在 syncModal 上做客户端禁用（click/wheel/键盘 / restart 全部 no-op），
    // 服务端的 ensureViewModeWritable 是后备。
    if (next === 'read_only') {
      try {
        await openHrLiveView({ readOnly: true });
      } catch (e) {
        state.runtimeState.error = e.message || tt('agentSchedule.runtimePill.error');
      }
    } else {
      // 退出查看：关闭 live view modal
      if (state.syncModal.open && state.syncModal.readOnly) {
        state.syncModal.readOnly = false;
        closeSyncModal();
      }
    }
  } catch (err) {
    state.runtimeState.error = err.message || tt('agentSchedule.runtimePill.error');
  } finally {
    state.runtimeState.busy = false;
    render();
  }
}

// ── 4 KPI builders（PRD §6.1.3 区块 1）──────────────────────────────────
// 不直接渲染，返回 { label, value, sub }，由 renderAgentScheduleStats 统一渲染。

function buildGreetingsTodayKpi() {
  const label = tt('agentSchedule.stats.greetingsToday');
  const q = state.quotaState.item;
  if (!q || !q.chat) {
    return { label, value: '—', sub: tt('agentSchedule.stats.noQuotaSync') };
  }
  // 手动兜底优先（PRD §6.5.4）：HR 输入"今日总配额"后本地扣减
  if (q.manual_fallback_active && q.chat_manual_total != null) {
    const used = Number(q.chat_manual_used || 0);
    const total = Number(q.chat_manual_total);
    return {
      label,
      value: `${used} / ${total}`,
      sub: tt('agentSchedule.stats.manualFallback')
    };
  }
  const used = Number(q.chat?.used ?? 0);
  const total = Number(q.chat?.total ?? 0);
  const ts = q.scraped_at ? new Date(q.scraped_at) : null;
  let subText = tt('agentSchedule.stats.placeholder');
  if (ts && !Number.isNaN(ts.getTime())) {
    const minutesAgo = Math.max(0, Math.round((Date.now() - ts.getTime()) / 60000));
    subText = tt('agentSchedule.stats.syncedMinutesAgo', { minutes: minutesAgo });
  }
  return { label, value: `${used} / ${total}`, sub: subText };
}

function buildAllocatedKpi() {
  const label = tt('agentSchedule.stats.allocated');
  const slots = state.plan.item?.slots || [];
  if (!slots.length) {
    return { label, value: '—', sub: tt('agentSchedule.stats.placeholder') };
  }
  const now = new Date();
  const dow = now.getDay();
  const minute = now.getHours() * 60 + now.getMinutes();
  // 当天的 Greeting Slot，按 PRD：未结束的（end > now）算"剩余时段"
  const todayGreeting = slots.filter((s) => s.slot_type === 'greeting' && s.applicable_days?.[dow]);
  const remaining = todayGreeting.filter((s) => s.end_minute > minute);
  if (remaining.length === 0) {
    return { label, value: '0', sub: tt('agentSchedule.stats.allocatedAllDone') };
  }
  const totalAlloc = remaining.reduce((sum, s) => {
    return sum + (s.jobs || []).reduce((acc, j) => acc + Number(j.allocation || 0), 0);
  }, 0);
  return {
    label,
    value: String(totalAlloc),
    sub: tt('agentSchedule.stats.allocatedRemaining', { count: remaining.length })
  };
}

function buildCurrentRunKpi() {
  const label = tt('agentSchedule.stats.currentRun');
  const cur = state.planCurrentRun.item;
  if (!cur || !cur.slot_run) {
    return { label, value: '—', sub: tt('agentSchedule.stats.notRunning') };
  }
  const job = cur.current_job || null;
  const slot = cur.slot_run;
  const startH = Math.floor(slot.start_minute / 60);
  const startM = String(slot.start_minute % 60).padStart(2, '0');
  const endH = Math.floor(slot.end_minute / 60);
  const endM = String(slot.end_minute % 60).padStart(2, '0');
  const slotTimeLabel = `${startH}:${startM}–${endH}:${endM}`;
  const slotTypeLabel = slot.slot_type === 'greeting'
    ? tt('agentSchedule.slot.typeGreeting')
    : tt('agentSchedule.slot.typeFollowup');
  if (!job) {
    return {
      label,
      value: tt('agentSchedule.stats.currentRunIdle'),
      sub: `${slotTimeLabel} · ${slotTypeLabel}`
    };
  }
  const jobLabel = job.job_name || job.job_key || `job#${job.job_id}`;
  return {
    label,
    value: `${jobLabel} · ${slotTypeLabel}`,
    sub: `${slotTimeLabel} ${tt('agentSchedule.stats.currentRunSubFix')}`
  };
}

function buildInboundMessagesKpi() {
  const label = tt('agentSchedule.stats.inboundMessages');
  const summary = state.summary || {};
  // 复用 dashboard summary 已有的"待回复"字段；按现有数据形态兜底取 0
  const inbound = Number(
    summary.inboundUnread
    ?? summary.candidatesInbound
    ?? summary.inbound_messages
    ?? 0
  );
  return {
    label,
    value: String(inbound),
    sub: inbound > 0 ? tt('agentSchedule.stats.inboundProcessing') : tt('agentSchedule.stats.inboundNone')
  };
}

function renderAgentScheduleStats() {
  const cells = [
    buildGreetingsTodayKpi(),
    buildAllocatedKpi(),
    buildCurrentRunKpi(),
    buildInboundMessagesKpi()
  ];
  return `
    <section class="card" style="margin-bottom:12px;">
      <div class="card-header"><div>
        <p class="eyebrow">${escapeHtml(tt('agentSchedule.stats.eyebrow'))}</p>
        <h3 class="card-title">${escapeHtml(tt('agentSchedule.stats.title'))}</h3>
      </div></div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:10px;">
        ${cells.map((c) => `
          <div style="background:#f3f3f3;border-radius:6px;padding:10px 12px;">
            <div style="color:#686868;font-size:11px;">${escapeHtml(c.label)}</div>
            <div style="font-size:20px;font-weight:600;margin-top:2px;">${escapeHtml(c.value)}</div>
            <div style="color:#686868;font-size:11px;margin-top:2px;">${escapeHtml(c.sub)}</div>
          </div>
        `).join('')}
      </div>
    </section>
  `;
}

function renderAgentScheduleWorkHours() {
  const byDow = (state.workConfigByDow.item && state.workConfigByDow.item.work_windows_by_dow) || {};
  const cells = PLAN_DOW_DISPLAY_ORDER.map((dow) => {
    const arr = Array.isArray(byDow[String(dow)]) ? byDow[String(dow)] : [];
    const win = arr[0] || null;
    const enabled = !!win;
    const start = win?.start || '';
    const end = win?.end || '';
    const cellBg = enabled
      ? '#f3f3f3'
      : 'repeating-linear-gradient(45deg, #f5f5f5, #f5f5f5 4px, #fff 4px, #fff 8px)';
    const cellColor = enabled ? '#171717' : '#a1a1a1';
    return `
      <div class="wh-day-cell ${enabled ? '' : 'is-off'}" style="display:flex;align-items:center;gap:6px;padding:8px 12px;background:${cellBg};color:${cellColor};border-radius:6px;font-size:12px;">
        <span class="day" style="font-weight:600;min-width:30px;">${escapeHtml(planDowLabel(dow))}</span>
        <input type="time" value="${escapeHtml(start)}" ${enabled ? '' : 'disabled'} style="font-family:ui-monospace,monospace;font-size:12px;width:104px;" onchange="updatePlanWorkHourField(${dow}, 'start', this.value)" />
        <span>–</span>
        <input type="time" value="${escapeHtml(end)}" ${enabled ? '' : 'disabled'} style="font-family:ui-monospace,monospace;font-size:12px;width:104px;" onchange="updatePlanWorkHourField(${dow}, 'end', this.value)" />
        <label style="margin-left:auto;cursor:pointer;">
          <input type="checkbox" ${enabled ? 'checked' : ''} onchange="togglePlanWorkHourEnabled(${dow}, this.checked)" />
        </label>
      </div>
    `;
  }).join('');

  return `
    <section class="card" style="margin-bottom:12px;">
      <div class="card-header"><div>
        <p class="eyebrow">${escapeHtml(tt('agentSchedule.workHours.eyebrow'))}</p>
        <h3 class="card-title">${escapeHtml(tt('agentSchedule.workHours.title'))}</h3>
      </div></div>
      <div style="display:grid;grid-template-columns:repeat(4,1fr);gap:8px;">${cells}</div>
      <div style="margin-top:10px;font-size:11px;color:#686868;">${escapeHtml(tt('agentSchedule.workHours.hint'))}</div>
      ${state.workConfigByDow.error ? `<div class="inline-status inline-status-error" style="margin-top:8px;">${escapeHtml(state.workConfigByDow.error)}</div>` : ''}
      <div style="margin-top:8px;display:flex;justify-content:flex-end;gap:6px;">
        <button class="button-secondary button-compact" onclick="saveWorkHoursByDow()" ${state.workConfigByDow.saving ? 'disabled' : ''}>
          ${escapeHtml(state.workConfigByDow.saving ? tt('agentSchedule.workHours.saving') : tt('agentSchedule.workHours.save'))}
        </button>
      </div>
    </section>
  `;
}

// 末段补打候选：今天 applicable 的 greeting slots 中 start_minute 最大的那个 id（PRD §6.4.3）
function findTerminalAbsorbSlotId(slots, today = new Date()) {
  const dow = today.getDay();
  const greetings = (slots || []).filter((s) =>
    s.slot_type === PLAN_SLOT_TYPE_GREETING && Array.isArray(s.applicable_days) && s.applicable_days[dow]);
  if (greetings.length === 0) return null;
  let maxStart = -1;
  let lastId = null;
  for (const s of greetings) {
    if ((s.start_minute || 0) > maxStart) {
      maxStart = s.start_minute || 0;
      lastId = s.id;
    }
  }
  return lastId;
}

// 把 plan_slot_runs 按 slot_id 索引，方便 O(1) 查 today 的执行情况。
// 只取 today 的 runs；同 slot 多 run（罕见，比如末段补打）取最新一条。
function indexTodaysSlotRuns(executions, today = new Date()) {
  const todayStr = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const map = new Map();
  for (const it of executions || []) {
    const runDateStr = (it.run_date || '').slice(0, 10);
    if (runDateStr !== todayStr) continue;
    const existing = map.get(String(it.slot_id));
    if (!existing || (Number(it.id) || 0) > (Number(existing.id) || 0)) {
      map.set(String(it.slot_id), it);
    }
  }
  return map;
}

// 计算单个 slot 今日运行态。
//   state ∈ 'running' | 'completed' | 'pending' | 'skipped' | 'not_today'
function deriveSlotTodayState(slot, ctx) {
  const dow = ctx.now.getDay();
  const isApplicableToday = Array.isArray(slot.applicable_days) && !!slot.applicable_days[dow];
  if (!isApplicableToday) {
    return { state: 'not_today', progress: 0 };
  }
  const isCurrent = ctx.currentSlotId != null && String(ctx.currentSlotId) === String(slot.id);
  if (isCurrent) {
    const todayRun = ctx.todayRuns.get(String(slot.id));
    const total = todayRun ? sumSlotJobsAllocation(todayRun) : sumPlanSlotJobsAllocation(slot);
    const done = todayRun ? Number(todayRun.greeted_count || todayRun.followed_count || 0) : 0;
    const progress = total > 0 ? Math.min(1, done / total) : 0.05;
    return { state: 'running', progress, done, total };
  }
  const todayRun = ctx.todayRuns.get(String(slot.id));
  if (todayRun) {
    if (todayRun.status === 'completed') {
      const total = sumSlotJobsAllocation(todayRun);
      return { state: 'completed', progress: 1, done: total, total };
    }
    if (todayRun.status === 'skipped' || todayRun.status === 'aborted') {
      return { state: 'skipped', progress: 0 };
    }
  }
  return { state: 'pending', progress: 0 };
}

function sumSlotJobsAllocation(slotRun) {
  return (slotRun?.jobs || []).reduce((acc, j) => acc + Number(j.allocation_target || 0), 0);
}
function sumPlanSlotJobsAllocation(slot) {
  return (slot?.jobs || []).reduce((acc, j) => acc + Number(j.allocation || 0), 0);
}

// 渲染一行 slot 的岗位明细，例如 "销售经理 30 · 客户运营 20 · 总数 50"（greeting）
// 或 "销售经理 → 客户运营 → 数据分析师"（followup）
function renderSlotJobsCell(slot, openJobs) {
  const jobs = (slot.jobs || []).slice().sort((a, b) => {
    if (slot.slot_type === PLAN_SLOT_TYPE_FOLLOWUP) {
      return (a.position || 0) - (b.position || 0);
    }
    return (Number(b.allocation || 0)) - (Number(a.allocation || 0));
  });
  if (jobs.length === 0) return `<span class="muted">${escapeHtml(tt('agentSchedule.slot.noJobs'))}</span>`;
  if (slot.slot_type === PLAN_SLOT_TYPE_FOLLOWUP) {
    return jobs.map((j) => {
      const meta = openJobs.find((o) => String(o.id) === String(j.job_id));
      return escapeHtml(meta?.job_name || `job#${j.job_id}`);
    }).join(' → ');
  }
  const parts = jobs.map((j) => {
    const meta = openJobs.find((o) => String(o.id) === String(j.job_id));
    return `${escapeHtml(meta?.job_name || `job#${j.job_id}`)} ${Number(j.allocation || 0)}`;
  });
  const total = sumPlanSlotJobsAllocation(slot);
  parts.push(`<span class="muted">${escapeHtml(tt('agentSchedule.slot.total', { n: total }))}</span>`);
  return parts.join(' · ');
}

function renderSlotStatePill(stateInfo, isTerminalAbsorb) {
  const labelKey = `agentSchedule.slot.statePill.${stateInfo.state}`;
  const label = tt(labelKey);
  const color = {
    running: { bg: '#ecf0fe', fg: '#423eec', border: '#c0cdfc' },
    completed: { bg: '#effcf3', fg: '#0d6e2c', border: '#b2e7c4' },
    pending: { bg: '#f3f3f3', fg: '#686868', border: '#e5e5e5' },
    skipped: { bg: '#fff8e1', fg: '#92400e', border: '#f5d48a' },
    not_today: { bg: '#f3f3f3', fg: '#a1a1a1', border: '#e5e5e5' }
  }[stateInfo.state] || { bg: '#f3f3f3', fg: '#686868', border: '#e5e5e5' };
  const prefix = stateInfo.state === 'running' ? '⚡ ' : '';
  const tail = isTerminalAbsorb ? ` <span style="margin-left:6px;font-size:10px;color:#92400e;" title="${escapeHtml(tt('agentSchedule.slot.terminalAbsorbHint'))}">⚑</span>` : '';
  return `<span style="display:inline-flex;align-items:center;font-size:11px;padding:3px 8px;border-radius:999px;background:${color.bg};color:${color.fg};border:1px solid ${color.border};">${prefix}${escapeHtml(label)}${tail}</span>`;
}

function renderAgentScheduleSlots() {
  const plan = state.plan.item;
  const slots = plan?.slots || [];

  if (!plan || slots.length === 0) {
    // 空 Plan：露出"应用周模板"按钮（占位）+"+ 添加时段"按钮
    return `
      <section class="card" style="margin-bottom:12px;">
        <div class="card-header"><div>
          <p class="eyebrow">${escapeHtml(tt('agentSchedule.slots.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('agentSchedule.slots.title'))}</h3>
        </div></div>
        <div class="empty-state">
          <p>${escapeHtml(tt('agentSchedule.slots.emptyTitle'))}</p>
          <p class="muted">${escapeHtml(tt('agentSchedule.slots.emptyDesc'))}</p>
          <div style="margin-top:12px;display:flex;gap:8px;justify-content:center;">
            <button class="button-secondary" onclick="openPlanSlotDrawer('create')">${escapeHtml(tt('agentSchedule.slots.addSlot'))}</button>
            <button class="button-secondary" onclick="applyPlanWeeklyTemplate()">${escapeHtml(tt('agentSchedule.template.button'))}</button>
          </div>
        </div>
      </section>
    `;
  }

  const now = new Date();
  const todayDow = now.getDay();
  const ctx = {
    now,
    currentSlotId: state.planCurrentRun.item?.slot_run?.slot_id ?? null,
    todayRuns: indexTodaysSlotRuns(state.planExecutions.items, now),
    terminalAbsorbSlotId: findTerminalAbsorbSlotId(slots, now)
  };
  const openJobs = (state.jobs || []).filter((j) => j.status === 'open');

  const groups = groupSlotsByApplicableDays(slots);
  const groupHtml = groups.map((g) => {
    const headerLabel = planGroupHeaderLabel(g.applicable_days);
    const groupActiveToday = !!g.applicable_days[todayDow];
    const headerSubLabel = groupActiveToday
      ? tt('agentSchedule.group.todayActive', { dow: planDowLabel(todayDow) })
      : tt('agentSchedule.group.notToday');
    const headerBg = groupActiveToday ? '#ecf0fe' : '#fafbff';
    const headerColor = groupActiveToday ? '#423eec' : '#686868';
    const headerActivePill = groupActiveToday
      ? `<span style="font-size:11px;padding:2px 8px;border-radius:999px;background:#ecf0fe;color:#423eec;border:1px solid #c0cdfc;">${escapeHtml(tt('agentSchedule.group.currentActive'))}</span>`
      : '';
    const items = g.slots.map((slot) => {
      const typePillKey = slot.slot_type === PLAN_SLOT_TYPE_FOLLOWUP
        ? 'agentSchedule.slot.typeFollowup' : 'agentSchedule.slot.typeGreeting';
      const typePillColor = slot.slot_type === PLAN_SLOT_TYPE_FOLLOWUP
        ? { bg: '#effcf3', fg: '#0d6e2c', border: '#b2e7c4' }
        : { bg: '#ecf0fe', fg: '#423eec', border: '#c0cdfc' };
      const stateInfo = deriveSlotTodayState(slot, ctx);
      const isCurrent = stateInfo.state === 'running';
      const isNotToday = stateInfo.state === 'not_today';
      const isTerminalAbsorb = ctx.terminalAbsorbSlotId != null && String(ctx.terminalAbsorbSlotId) === String(slot.id);
      const rowBg = isCurrent ? '#ecf0fe' : '#fff';
      const rowBorder = isCurrent ? '#423eec' : '#e5e5e5';
      const rowOpacity = isNotToday ? 0.55 : 1;
      const rowCursor = isCurrent ? 'not-allowed' : 'pointer';
      const rowTitle = isCurrent ? escapeHtml(tt('agentSchedule.slot.runningEditLocked')) : '';
      const deleteTitle = isCurrent
        ? escapeHtml(tt('agentSchedule.slot.runningDeleteLocked'))
        : escapeHtml(tt('agentSchedule.slots.deleteSlotHint'));
      const deleteColor = isCurrent ? '#a1a1a1' : '#ee3e34';
      const progressWidth = Math.round((stateInfo.progress || 0) * 100);
      const progressBar = `<div style="height:5px;border-radius:999px;background:#f3f3f3;overflow:hidden;"><div style="height:100%;background:#423eec;width:${progressWidth}%;"></div></div>`;
      return `
        <div class="slot-item slot-item-hoverable" onclick="handlePlanSlotRowClick(${slot.id}, ${isCurrent ? 'true' : 'false'})" title="${rowTitle}"
             style="display:grid;grid-template-columns:110px 80px 1fr 110px 100px 28px;gap:10px;align-items:center;padding:10px 12px;border:1px solid ${rowBorder};border-radius:6px;background:${rowBg};cursor:${rowCursor};margin-top:6px;opacity:${rowOpacity};position:relative;">
          <div style="font-weight:600;font-family:ui-monospace,monospace;">${escapeHtml(planMinuteToHHMM(slot.start_minute))}–${escapeHtml(planMinuteToHHMM(slot.end_minute))}</div>
          <div><span style="font-size:11px;padding:3px 8px;border-radius:999px;background:${typePillColor.bg};color:${typePillColor.fg};border:1px solid ${typePillColor.border};">${escapeHtml(tt(typePillKey))}</span></div>
          <div class="muted" style="font-size:12px;">${renderSlotJobsCell(slot, openJobs)}${isTerminalAbsorb && slot.slot_type === PLAN_SLOT_TYPE_GREETING ? ` · <span style="color:#92400e;" title="${escapeHtml(tt('agentSchedule.slot.terminalAbsorbHint'))}">⚑ ${escapeHtml(tt('agentSchedule.slot.terminalAbsorbLabel'))}</span>` : ''}</div>
          <div>${progressBar}</div>
          <div style="text-align:right;">${renderSlotStatePill(stateInfo)}</div>
          <span class="slot-row-delete" onclick="handlePlanSlotDeleteClick(event, ${slot.id}, ${isCurrent ? 'true' : 'false'});" title="${deleteTitle}" style="opacity:0;transition:opacity 120ms;color:${deleteColor};font-size:14px;text-align:center;cursor:${rowCursor};line-height:1;padding:4px;border-radius:4px;">🗑</span>
        </div>
      `;
    }).join('');
    return `
      <div style="border:1px solid #e5e5e5;border-radius:6px;margin-top:10px;background:#fff;overflow:hidden;">
        <div style="padding:10px 14px;background:${headerBg};border-bottom:1px solid #e5e5e5;font-weight:600;color:${headerColor};display:flex;justify-content:space-between;align-items:center;gap:8px;">
          <span>📅 ${escapeHtml(headerLabel)} <span style="font-weight:400;font-size:11px;color:${groupActiveToday ? '#423eec' : '#a1a1a1'};">· ${escapeHtml(headerSubLabel)}</span></span>
          ${headerActivePill}
        </div>
        <div style="padding:8px 10px;">${items}</div>
      </div>
    `;
  }).join('');

  return `
    <section class="card" style="margin-bottom:12px;">
      <div class="card-header" style="display:flex;justify-content:space-between;align-items:center;">
        <div>
          <p class="eyebrow">${escapeHtml(tt('agentSchedule.slots.eyebrow'))}</p>
          <h3 class="card-title">${escapeHtml(tt('agentSchedule.slots.title'))}</h3>
        </div>
      </div>
      ${groupHtml}
      <button onclick="openPlanSlotDrawer('create')" style="display:flex;align-items:center;justify-content:center;gap:6px;margin-top:10px;width:100%;padding:12px;background:transparent;border:1px dashed #d4d4d4;border-radius:6px;color:#686868;font:inherit;cursor:pointer;font-weight:500;">+ ${escapeHtml(tt('agentSchedule.slots.addSlot'))}</button>
    </section>
  `;
}

function renderAgentScheduleBanners() {
  const banners = [];
  if (state.plan.error) {
    banners.push(`<div class="inline-status inline-status-error" style="margin-bottom:8px;">${escapeHtml(state.plan.error)}</div>`);
  }
  if (state.plan.loading) {
    banners.push(`<div class="inline-status" style="margin-bottom:8px;">${escapeHtml(tt('common.state.loading'))}</div>`);
  }
  return banners.join('');
}

// ───────────────────────── 抽屉：编辑/新建时段 ─────────────────────────

function renderPlanSlotDrawer() {
  if (!state.planSlotDrawer.open) return '';
  const { mode, form, saving, error, slotId } = state.planSlotDrawer;
  const isGreeting = form.slotType === PLAN_SLOT_TYPE_GREETING;
  // 标题：编辑态带时间区间「编辑时段 · 09:00–11:00」；新建态简称「新建时段」
  const titleText = mode === 'edit'
    ? tt('agentSchedule.drawer.editTitleWithTime', { start: form.startTime || '--:--', end: form.endTime || '--:--' })
    : tt('agentSchedule.drawer.createTitle');

  // 适用日 pills（按原型）：HR 多选 + 没工作时间的日子置灰禁用 + 已选日列出工作时间
  // 时间范围下方提示：可选范围 = 已选日工作时间的交集
  const workByDow = (state.workConfigByDow.item && state.workConfigByDow.item.work_windows_by_dow) || {};
  const isWorkingDay = (dow) => Array.isArray(workByDow[String(dow)]) && workByDow[String(dow)].length > 0;
  const dayPillsHtml = PLAN_DOW_DISPLAY_ORDER.map((dow) => {
    const active = !!form.applicableDays[dow];
    const working = isWorkingDay(dow);
    if (!working) {
      return `<span style="display:inline-flex;align-items:center;padding:6px 10px;margin-right:6px;border:1px dashed #d4d4d4;background:#f3f3f3;color:#a1a1a1;border-radius:6px;font-size:12px;cursor:not-allowed;opacity:0.6;" title="${escapeHtml(tt('agentSchedule.drawer.daysDisabledHint'))}">${escapeHtml(planDowLabel(dow))}<span style="margin-left:4px;font-size:10px;">${escapeHtml(tt('agentSchedule.drawer.daysOffMark'))}</span></span>`;
    }
    return `<span onclick="togglePlanSlotDay(${dow})" style="display:inline-flex;align-items:center;padding:6px 10px;margin-right:6px;border:1px solid ${active ? '#423eec' : '#d4d4d4'};background:${active ? '#423eec' : '#fff'};color:${active ? '#fff' : '#171717'};border-radius:6px;font-size:12px;cursor:pointer;">${escapeHtml(planDowLabel(dow))}</span>`;
  }).join('');

  // 已选日的工作时间清单（按原型 wh-hint）
  const selectedDows = PLAN_DOW_DISPLAY_ORDER.filter((d) => form.applicableDays[d] && isWorkingDay(d));
  const selectedDaysHint = selectedDows.length === 0
    ? tt('agentSchedule.drawer.daysHintEmpty')
    : selectedDows.map((d) => {
        const w = workByDow[String(d)][0];
        return `${planDowLabel(d)} ${w.start}–${w.end}`;
      }).join(' · ');

  // 时间范围可选区间：已选日工作时间的交集（max start, min end）
  let timeRangeHint = tt('agentSchedule.drawer.timeRangeHintEmpty');
  if (selectedDows.length > 0) {
    let intersectStart = 0;
    let intersectEnd = 1440;
    let allHaveWindow = true;
    for (const d of selectedDows) {
      const w = workByDow[String(d)][0];
      const ws = planHHMMToMinute(w.start);
      const we = planHHMMToMinute(w.end);
      if (ws == null || we == null) { allHaveWindow = false; break; }
      if (ws > intersectStart) intersectStart = ws;
      if (we < intersectEnd) intersectEnd = we;
    }
    if (allHaveWindow && intersectStart < intersectEnd) {
      timeRangeHint = tt('agentSchedule.drawer.timeRangeHintRange', {
        start: planMinuteToHHMM(intersectStart),
        end: planMinuteToHHMM(intersectEnd)
      });
    } else {
      timeRangeHint = tt('agentSchedule.drawer.timeRangeHintNoOverlap');
    }
  }

  // 岗位列表 —— 加拖拽手柄 + 区分 greeting/followup 列布局
  const openJobs = (state.jobs || []).filter((j) => j.status === 'open');
  const jobsHtml = (form.jobs || []).map((row, idx) => {
    const job = openJobs.find((j) => String(j.id) === String(row.jobId));
    const jobName = job ? (job.job_name || job.job_key) : `job#${row.jobId}`;
    if (isGreeting) {
      return `
        <div style="display:grid;grid-template-columns:24px 1fr 130px 70px;gap:8px;align-items:center;padding:8px 10px;background:#f3f3f3;border-radius:6px;margin-top:6px;">
          <span style="color:#a1a1a1;text-align:center;cursor:grab;" title="${escapeHtml(tt('agentSchedule.drawer.dragHint'))}">⋮⋮</span>
          <span style="font-weight:500;">${escapeHtml(jobName)}</span>
          <div style="display:flex;align-items:center;gap:4px;"><input type="number" min="1" max="500" value="${row.allocation || 0}" style="width:84px;" onchange="updatePlanSlotJobAllocation(${idx}, this.value)" /><span class="muted" style="font-size:12px;">${escapeHtml(tt('unit.people'))}</span></div>
          <button class="button-secondary button-compact" onclick="removePlanSlotJob(${idx})">${escapeHtml(tt('common.action.remove'))}</button>
        </div>
      `;
    }
    // followup：拖拽手柄 + ①②③ 序号 + 名字 + 移除（无 allocation 输入），并在下一行显示交互方式 chips
    const circled = ['①','②','③','④','⑤','⑥','⑦','⑧','⑨','⑩'][idx] || `(${idx + 1})`;
    const rowInteraction = sanitizePlanSlotInteractionTypes(row.interactionTypes);
    const interactionOptions = [
      { value: 'request_resume', labelKey: 'action.requestResume' },
      { value: 'exchange_phone', labelKey: 'action.exchangePhone' },
      { value: 'exchange_wechat', labelKey: 'action.exchangeWechat' }
    ];
    const chipsHtml = interactionOptions.map((opt) => {
      const on = rowInteraction.includes(opt.value);
      return `<span onclick="togglePlanSlotJobInteractionType(${idx}, '${opt.value}')" style="display:inline-flex;align-items:center;padding:4px 8px;margin-right:6px;border:1px solid ${on ? '#423eec' : '#d4d4d4'};background:${on ? '#423eec' : '#fff'};color:${on ? '#fff' : '#171717'};border-radius:4px;font-size:11px;cursor:pointer;">${escapeHtml(tt(opt.labelKey))}</span>`;
    }).join('');
    return `
      <div style="padding:8px 10px;background:#f3f3f3;border-radius:6px;margin-top:6px;">
        <div style="display:grid;grid-template-columns:24px 28px 1fr 70px;gap:8px;align-items:center;">
          <span style="color:#a1a1a1;text-align:center;cursor:grab;" title="${escapeHtml(tt('agentSchedule.drawer.dragHint'))}">⋮⋮</span>
          <span style="font-weight:600;color:#423eec;text-align:center;">${circled}</span>
          <span style="font-weight:500;">${escapeHtml(jobName)}</span>
          <button class="button-secondary button-compact" onclick="removePlanSlotJob(${idx})">${escapeHtml(tt('common.action.remove'))}</button>
        </div>
        <div style="margin-top:6px;padding-left:60px;display:flex;align-items:center;flex-wrap:wrap;">
          <span class="muted" style="font-size:11px;margin-right:8px;">${escapeHtml(tt('schedule.field.interactionTypes'))}:</span>
          ${chipsHtml}
        </div>
      </div>
    `;
  }).join('');

  // 候选岗位下拉（保留 select，因为需要让 HR 选择哪个 job）
  const addJobSelect = `
    <div style="margin-top:8px;display:flex;gap:6px;align-items:center;">
      <select id="plan-slot-add-job-select" style="flex:1;padding:6px 10px;border:1px solid #d4d4d4;border-radius:4px;">
        <option value="">${escapeHtml(tt('agentSchedule.drawer.jobs.addPlaceholder'))}</option>
        ${openJobs.map((j) => `<option value="${escapeHtml(j.id)}">${escapeHtml(j.job_name || j.job_key)}</option>`).join('')}
      </select>
      <button class="button-secondary button-compact" onclick="addPlanSlotJobFromSelect()">+ ${escapeHtml(tt('common.action.add'))}</button>
    </div>
  `;

  // 岗位 section 底部说明（greeting：总数 + 优先级 + 末段补打；followup：复聊不限次数）
  let jobsFooterHint = '';
  if (isGreeting && form.jobs && form.jobs.length > 0) {
    const sorted = form.jobs.slice().sort((a, b) => Number(b.allocation || 0) - Number(a.allocation || 0));
    const total = sorted.reduce((acc, j) => acc + Number(j.allocation || 0), 0);
    const priority = sorted.map((j) => {
      const meta = openJobs.find((o) => String(o.id) === String(j.jobId));
      return meta?.job_name || `job#${j.jobId}`;
    }).join(' → ');
    jobsFooterHint = `<div style="margin-top:12px;padding:10px;background:#ecf0fe;border-radius:6px;font-size:12px;color:#423eec;line-height:1.6;">
      <strong>${escapeHtml(tt('agentSchedule.drawer.jobs.greetingFooterTotal', { n: total }))}</strong>
      <div style="margin-top:2px;">${escapeHtml(tt('agentSchedule.drawer.jobs.priorityLabel'))}: ${escapeHtml(priority)}</div>
      <div style="margin-top:2px;font-size:11px;color:#686868;">${escapeHtml(tt('agentSchedule.drawer.jobs.terminalAbsorbNote'))}</div>
    </div>`;
  } else if (!isGreeting && form.jobs && form.jobs.length > 0) {
    jobsFooterHint = `<div style="margin-top:12px;padding:10px;background:#effcf3;border-radius:6px;font-size:12px;color:#0d6e2c;line-height:1.6;">
      <strong>${escapeHtml(tt('agentSchedule.drawer.jobs.followupFooterTitle'))}</strong>
      <div style="margin-top:2px;font-size:11px;color:#686868;">${escapeHtml(tt('agentSchedule.drawer.jobs.followupFooterNote'))}</div>
    </div>`;
  }


  // 必填项校验：开始 < 结束 + 至少一个适用日 + 至少一个岗位（greeting 还需要 allocation > 0）
  const startMinValid = planHHMMToMinute(form.startTime);
  const endMinValid = planHHMMToMinute(form.endTime);
  const timeValid = startMinValid != null && endMinValid != null && startMinValid < endMinValid;
  const daysValid = form.applicableDays.some(Boolean);
  const jobsValid = (form.jobs || []).length > 0
    && (!isGreeting || form.jobs.every((j) => Number(j.allocation || 0) > 0));
  const formValid = timeValid && daysValid && jobsValid;

  return `
    <div class="modal-backdrop" style="display:flex;align-items:stretch;justify-content:flex-end;position:fixed;inset:0;padding:0;background:rgba(15,23,42,0.35);z-index:1100;" onclick="closePlanSlotDrawer()">
      <div class="drawer" style="width:480px;max-width:100%;height:100vh;background:#fff;display:flex;flex-direction:column;" onclick="event.stopPropagation()">
        <div style="padding:16px 20px;border-bottom:1px solid #e5e5e5;display:flex;justify-content:space-between;align-items:center;">
          <h3 style="margin:0;font-size:15px;font-weight:600;">${escapeHtml(titleText)}</h3>
          <span onclick="closePlanSlotDrawer()" style="cursor:pointer;color:#686868;font-size:18px;padding:4px 8px;border-radius:4px;line-height:1;">✕</span>
        </div>
        <div style="flex:1;overflow-y:auto;padding:18px 20px;">
          ${mode === 'create' ? `<div style="margin-bottom:14px;padding:8px 12px;background:#fff7ed;border:1px dashed #fdba74;border-radius:6px;color:#9a3412;font-size:12px;">${escapeHtml(tt('agentSchedule.drawer.createIntro'))}</div>` : ''}

          <div style="margin-bottom:18px;">
            <h4 style="margin:0 0 8px;font-size:12px;font-weight:600;color:#686868;text-transform:uppercase;letter-spacing:0.05em;">${escapeHtml(tt('agentSchedule.drawer.section.type'))}</h4>
            <div style="display:inline-flex;border:1px solid #d4d4d4;border-radius:6px;overflow:hidden;">
              <div onclick="updatePlanSlotForm('slotType', '${PLAN_SLOT_TYPE_GREETING}')" style="padding:6px 14px;font-size:12px;cursor:pointer;background:${isGreeting ? '#423eec' : '#fff'};color:${isGreeting ? '#fff' : '#171717'};">${escapeHtml(tt('agentSchedule.slot.typeGreeting'))}</div>
              <div onclick="updatePlanSlotForm('slotType', '${PLAN_SLOT_TYPE_FOLLOWUP}')" style="padding:6px 14px;font-size:12px;cursor:pointer;background:${!isGreeting ? '#423eec' : '#fff'};color:${!isGreeting ? '#fff' : '#171717'};border-left:1px solid #d4d4d4;">${escapeHtml(tt('agentSchedule.slot.typeFollowup'))}</div>
            </div>
          </div>

          <div style="margin-bottom:18px;">
            <h4 style="margin:0 0 8px;font-size:12px;font-weight:600;color:#686868;text-transform:uppercase;letter-spacing:0.05em;">${escapeHtml(tt('agentSchedule.drawer.section.days'))}</h4>
            <div>${dayPillsHtml}</div>
            <div style="margin-top:8px;padding:8px 10px;background:#f3f3f3;border-radius:6px;font-size:11px;color:#686868;line-height:1.6;"><strong>${escapeHtml(tt('agentSchedule.drawer.daysHintTitle'))}</strong>: ${escapeHtml(selectedDaysHint)}<br/><span style="font-size:10px;">${escapeHtml(tt('agentSchedule.drawer.daysHintTail'))}</span></div>
          </div>

          <div style="margin-bottom:18px;">
            <h4 style="margin:0 0 8px;font-size:12px;font-weight:600;color:#686868;text-transform:uppercase;letter-spacing:0.05em;">${escapeHtml(tt('agentSchedule.drawer.section.timeRange'))}</h4>
            <div style="display:flex;gap:12px;align-items:center;">
              <label>${escapeHtml(tt('agentSchedule.drawer.startLabel'))} <input type="time" value="${escapeHtml(form.startTime)}" onchange="updatePlanSlotForm('startTime', this.value)" /></label>
              <label>${escapeHtml(tt('agentSchedule.drawer.endLabel'))} <input type="time" value="${escapeHtml(form.endTime)}" onchange="updatePlanSlotForm('endTime', this.value)" /></label>
            </div>
            <div style="margin-top:8px;padding:8px 10px;background:#f3f3f3;border-radius:6px;font-size:11px;color:#686868;line-height:1.6;">${escapeHtml(timeRangeHint)}</div>
          </div>

          <div style="margin-bottom:18px;">
            <h4 style="margin:0 0 8px;font-size:12px;font-weight:600;color:#686868;text-transform:uppercase;letter-spacing:0.05em;">${escapeHtml(isGreeting ? tt('agentSchedule.drawer.section.jobsGreeting') : tt('agentSchedule.drawer.section.jobsFollowup'))}</h4>
            ${form.jobs && form.jobs.length ? jobsHtml : `<div class="muted" style="padding:12px;background:#f3f3f3;border-radius:6px;text-align:center;">${escapeHtml(tt('agentSchedule.drawer.jobs.empty'))}</div>`}
            ${addJobSelect}
            ${jobsFooterHint}
          </div>

          ${error ? `<div class="inline-status inline-status-error" style="margin-bottom:12px;">${escapeHtml(error)}</div>` : ''}
        </div>
        <div style="padding:12px 20px;border-top:1px solid #e5e5e5;display:flex;justify-content:flex-end;gap:8px;background:#fafafa;">
          <button class="button-secondary button-muted" onclick="closePlanSlotDrawer()">${escapeHtml(tt('common.action.cancel'))}</button>
          <button class="button-secondary" onclick="saveSlot()" ${(saving || !formValid) ? 'disabled' : ''} style="${(!formValid && !saving) ? 'opacity:0.5;cursor:not-allowed;' : ''}">
            ${escapeHtml(saving ? tt('agentSchedule.drawer.saving') : (formValid ? tt('common.action.save') : tt('agentSchedule.drawer.saveDisabled')))}
          </button>
        </div>
      </div>
    </div>
  `;
}

// ───────────────────────── 抽屉 state mutators ─────────────────────────

function openPlanSlotDrawer(mode, slotId) {
  if (mode === 'edit' && slotId) {
    const slot = (state.plan.item?.slots || []).find((s) => Number(s.id) === Number(slotId));
    if (!slot) {
      // 数据丢了，直接刷新一次
      reloadPlanData().catch(() => {});
      return;
    }
    state.planSlotDrawer = {
      open: true,
      mode: 'edit',
      slotId: Number(slotId),
      saving: false,
      error: '',
      form: {
        slotType: slot.slot_type || PLAN_SLOT_TYPE_GREETING,
        applicableDays: Array.isArray(slot.applicable_days) ? slot.applicable_days.slice() : new Array(7).fill(false),
        startTime: planMinuteToHHMM(slot.start_minute),
        endTime: planMinuteToHHMM(slot.end_minute),
        jobs: (slot.jobs || []).map((j, idx) => ({
          jobId: j.job_id,
          allocation: j.allocation || 0,
          position: Number.isFinite(j.position) ? j.position : idx,
          interactionTypes: sanitizePlanSlotInteractionTypes(j.metadata?.interactionTypes)
        }))
      }
    };
  } else {
    // 新建：默认勾选所有"已配 Agent 工作时间"的日子，避免 HR 又得手动逐个勾。
    const workByDow = (state.workConfigByDow.item && state.workConfigByDow.item.work_windows_by_dow) || {};
    const initialDays = [0, 1, 2, 3, 4, 5, 6].map((dow) =>
      Array.isArray(workByDow[String(dow)]) && workByDow[String(dow)].length > 0
    );
    const form = createEmptyPlanSlotDrawerForm();
    form.applicableDays = initialDays;
    state.planSlotDrawer = {
      open: true,
      mode: 'create',
      slotId: null,
      saving: false,
      error: '',
      form
    };
  }
  render();
}

function closePlanSlotDrawer() {
  state.planSlotDrawer = createEmptyPlanSlotDrawerState();
  render();
}

function updatePlanSlotForm(field, value) {
  state.planSlotDrawer.form[field] = value;
  render();
}

function togglePlanSlotDay(dow) {
  const days = state.planSlotDrawer.form.applicableDays.slice();
  days[dow] = !days[dow];
  state.planSlotDrawer.form.applicableDays = days;
  render();
}

function updatePlanSlotJobAllocation(idx, value) {
  const jobs = state.planSlotDrawer.form.jobs.slice();
  if (jobs[idx]) {
    jobs[idx] = { ...jobs[idx], allocation: Number(value) || 0 };
    state.planSlotDrawer.form.jobs = jobs;
  }
  render();
}

function removePlanSlotJob(idx) {
  const jobs = state.planSlotDrawer.form.jobs.slice();
  jobs.splice(idx, 1);
  // 重新整理 position
  state.planSlotDrawer.form.jobs = jobs.map((j, i) => ({ ...j, position: i }));
  render();
}

function addPlanSlotJobFromSelect() {
  const sel = document.getElementById('plan-slot-add-job-select');
  if (!sel || !sel.value) return;
  const jobId = Number(sel.value);
  const existing = state.planSlotDrawer.form.jobs;
  if (existing.some((j) => Number(j.jobId) === jobId)) return; // 去重
  const isGreeting = state.planSlotDrawer.form.slotType === PLAN_SLOT_TYPE_GREETING;
  state.planSlotDrawer.form.jobs = existing.concat([{
    jobId,
    allocation: isGreeting ? 5 : 0,
    position: existing.length,
    interactionTypes: isGreeting ? undefined : ['request_resume']
  }]);
  render();
}

function togglePlanSlotJobInteractionType(idx, value) {
  if (!PLAN_SLOT_INTERACTION_TYPES_ALLOWED.includes(value)) return;
  const jobs = state.planSlotDrawer.form.jobs.slice();
  const row = jobs[idx];
  if (!row) return;
  const current = sanitizePlanSlotInteractionTypes(row.interactionTypes);
  const pos = current.indexOf(value);
  let next;
  if (pos >= 0) {
    next = current.slice();
    next.splice(pos, 1);
    // 至少保留一个,默认回落 request_resume
    if (next.length === 0) next = ['request_resume'];
  } else {
    next = current.concat([value]);
  }
  jobs[idx] = { ...row, interactionTypes: next };
  state.planSlotDrawer.form.jobs = jobs;
  render();
}

// ───────────────────────── 工作时间编辑 ─────────────────────────

function ensureWorkConfigByDowItem() {
  if (!state.workConfigByDow.item) {
    state.workConfigByDow.item = { work_windows: [], work_windows_by_dow: {}, enabled: true };
  }
  if (!state.workConfigByDow.item.work_windows_by_dow) {
    state.workConfigByDow.item.work_windows_by_dow = {};
  }
  return state.workConfigByDow.item;
}

function togglePlanWorkHourEnabled(dow, on) {
  const item = ensureWorkConfigByDowItem();
  const key = String(dow);
  if (on) {
    item.work_windows_by_dow[key] = [{ start: '09:00', end: '21:00' }];
  } else {
    item.work_windows_by_dow[key] = [];
  }
  render();
}

function updatePlanWorkHourField(dow, field, value) {
  const item = ensureWorkConfigByDowItem();
  const key = String(dow);
  const arr = Array.isArray(item.work_windows_by_dow[key]) ? item.work_windows_by_dow[key] : [];
  if (!arr[0]) arr[0] = { start: '09:00', end: '21:00' };
  arr[0][field] = value;
  item.work_windows_by_dow[key] = arr;
  render();
}

async function saveWorkHoursByDow() {
  state.workConfigByDow.saving = true;
  state.workConfigByDow.error = '';
  render();
  try {
    const item = ensureWorkConfigByDowItem();
    // 规整：保证 7 个 key 全部存在（即便是空数组），后端按 [0-6] 校验
    const payload = {};
    for (let dow = 0; dow < 7; dow += 1) {
      const arr = Array.isArray(item.work_windows_by_dow[String(dow)]) ? item.work_windows_by_dow[String(dow)] : [];
      payload[String(dow)] = arr;
    }
    const result = await fetchJson('/api/work-config/by-dow', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ workWindowsByDow: payload })
    });
    state.workConfigByDow.item = result.item || state.workConfigByDow.item;
  } catch (err) {
    state.workConfigByDow.error = err.message || tt('agentSchedule.workHours.saveFail');
  } finally {
    state.workConfigByDow.saving = false;
    render();
  }
}

// ───────────────────────── slot CRUD ─────────────────────────

function handlePlanSlotRowClick(slotId, locked = false) {
  if (locked) {
    alert(tt('agentSchedule.slot.runningEditLocked'));
    return;
  }
  openPlanSlotDrawer('edit', slotId);
}

function handlePlanSlotDeleteClick(event, slotId, locked = false) {
  event.stopPropagation();
  if (locked) {
    alert(tt('agentSchedule.slot.runningDeleteLocked'));
    return;
  }
  deleteSlot(slotId);
}

async function reloadPlanData() {
  try {
    const result = await fetchJson('/api/plans/me');
    state.plan.item = result?.item || null;
    state.plan.bossAccountId = result?.bossAccountId || null;
    state.plan.error = '';
  } catch (err) {
    state.plan.error = err.message || tt('agentSchedule.plan.loadFail');
  }
  render();
}

async function saveSlot() {
  const { mode, slotId, form } = state.planSlotDrawer;
  state.planSlotDrawer.saving = true;
  state.planSlotDrawer.error = '';
  render();

  // 客户端基本校验
  const startMinute = planHHMMToMinute(form.startTime);
  const endMinute = planHHMMToMinute(form.endTime);
  if (startMinute == null || endMinute == null || startMinute >= endMinute) {
    state.planSlotDrawer.saving = false;
    state.planSlotDrawer.error = tt('agentSchedule.drawer.validate.timeRange');
    render();
    return;
  }
  if (!form.applicableDays.some(Boolean)) {
    state.planSlotDrawer.saving = false;
    state.planSlotDrawer.error = tt('agentSchedule.drawer.validate.daysEmpty');
    render();
    return;
  }

  const isFollowup = form.slotType === PLAN_SLOT_TYPE_FOLLOWUP;
  const body = {
    slotType: form.slotType,
    startMinute,
    endMinute,
    applicableDays: form.applicableDays,
    jobs: (form.jobs || []).map((j, idx) => ({
      jobId: Number(j.jobId),
      allocation: isFollowup ? null : Number(j.allocation || 0),
      position: Number.isFinite(j.position) ? j.position : idx,
      metadata: isFollowup
        ? { interactionTypes: sanitizePlanSlotInteractionTypes(j.interactionTypes) }
        : {}
    }))
  };

  try {
    if (mode === 'edit' && slotId) {
      await fetchJson(`/api/plans/me/slots/${slotId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    } else {
      await fetchJson('/api/plans/me/slots', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      });
    }
    closePlanSlotDrawer();
    await reloadPlanData();
  } catch (err) {
    state.planSlotDrawer.saving = false;
    state.planSlotDrawer.error = err.message || tt('agentSchedule.drawer.saveFail');
    render();
  }
}

async function deleteSlot(slotId) {
  if (!slotId) return;
  if (!window.confirm(tt('agentSchedule.drawer.deleteConfirm'))) return;
  state.planSlotDrawer.saving = true;
  render();
  try {
    await fetchJson(`/api/plans/me/slots/${slotId}`, { method: 'DELETE' });
    closePlanSlotDrawer();
    await reloadPlanData();
  } catch (err) {
    state.planSlotDrawer.saving = false;
    state.planSlotDrawer.error = err.message || tt('agentSchedule.drawer.deleteFail');
    render();
  }
}

async function discardPlan() {
  if (!window.confirm(tt('agentSchedule.discard.confirm'))) return;
  try {
    await fetchJson('/api/plans/me/discard', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    await reloadPlanData();
  } catch (err) {
    state.plan.error = err.message || tt('agentSchedule.discard.fail');
    render();
  }
}

async function applyPlanWeeklyTemplate() {
  if (!window.confirm(tt('agentSchedule.template.confirm'))) return;
  try {
    const res = await fetch('/api/plans/me/apply-template', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok) {
      const msg = body.message || tt('agentSchedule.template.failGeneric');
      window.alert(msg);
      return;
    }
    window.alert(tt('agentSchedule.template.success', { count: body.slots_created || 0 }));
    await reloadPlanData();
  } catch (err) {
    window.alert((err && err.message) || tt('agentSchedule.template.failGeneric'));
  }
}
