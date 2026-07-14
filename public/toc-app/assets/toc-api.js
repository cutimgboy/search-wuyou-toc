/* TOC app API binding: keeps the high-fidelity prototype layout, but hydrates it with real local API data. */
(function () {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const $$ = (sel, root = document) => Array.from(root.querySelectorAll(sel));
  const page = document.body?.dataset?.page || location.pathname.split('/').pop().replace('.html', '');
  const LOCAL_RUN_REFRESH_INTERVAL_MS = 5000;
  const PLAN_EDIT_LOCK_TEXT = '请先在今日战报暂停自动寻源，再修改计划';
  let currentRunExport = null;
  let logsRunRefreshTimer = null;
  let logsRunRefreshInFlight = false;
  const CANDIDATE_FILTER_STORAGE_KEY = 'tocCandidateListFilters';
  const CANDIDATE_STAGE_VALUES = ['all', 'today', 'replied', 'resume', 'phone', 'wechat', 'unfit'];
  const CANDIDATE_MODE_VALUES = ['lookup', 'data'];
  const CANDIDATE_DATA_STATUS_VALUES = ['all', 'greeted', 'responded', 'resume_requested', 'resume_received', 'resume_downloaded'];
  const CANDIDATE_DATA_RESUME_VALUES = ['all', 'not_requested', 'requested', 'received', 'downloaded'];
  const CANDIDATE_DATA_COLLECT_VALUES = ['all', 'collected', 'not_collected'];
  const CANDIDATE_DATA_DATE_FIELD_VALUES = ['last_activity', 'created_at', 'resume_received_at'];
  const CANDIDATE_PAGE_SIZE_VALUES = [20, 50, 100];
  const CANDIDATE_FILTER_PARAM_MAP = [
    ['jobKey', 'jobKey'],
    ['keyword', 'keyword'],
    ['stage', 'stage'],
    ['mode', 'mode'],
    ['dataStatus', 'dataStatus'],
    ['dataResume', 'dataResume'],
    ['dataPhone', 'dataPhone'],
    ['dataWechat', 'dataWechat'],
    ['dataDateField', 'dataDateField'],
    ['dataDateFrom', 'dataDateFrom'],
    ['dataDateTo', 'dataDateTo'],
    ['page', 'currentPage'],
    ['pageSize', 'pageSize']
  ];

  function html(value) {
    return String(value ?? '').replace(/[&<>"]/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[ch]));
  }

  // 当前选中的 BOSS 招聘号 id(localStorage 持久化)。缺省/非法时不发头,后端回退默认账号。
  const BOSS_ACCOUNT_STORAGE_KEY = 'tocCurrentBossAccountId';
  function getCurrentBossAccountId() {
    try {
      const raw = window.localStorage?.getItem(BOSS_ACCOUNT_STORAGE_KEY);
      const n = Number(raw);
      return Number.isInteger(n) && n > 0 ? n : null;
    } catch {
      return null;
    }
  }
  function setCurrentBossAccountId(id) {
    try {
      const n = Number(id);
      if (Number.isInteger(n) && n > 0) {
        window.localStorage?.setItem(BOSS_ACCOUNT_STORAGE_KEY, String(n));
      }
    } catch { /* ignore */ }
  }
  function bossAccountHeader() {
    const id = getCurrentBossAccountId();
    return id != null ? { 'X-Boss-Account-Id': String(id) } : {};
  }
  // 图片等直链 URL(<img src> 不经 api(),无法带头)→ 带 ?bossAccountId= 让后端按账号取。
  function withBossAccountParam(url) {
    const id = getCurrentBossAccountId();
    if (id == null) return url;
    return `${url}${url.includes('?') ? '&' : '?'}bossAccountId=${encodeURIComponent(id)}`;
  }

  async function api(path, options = {}) {
    const { headers = {}, ...rest } = options;
    const res = await fetch(path, {
      ...rest,
      headers: { 'Content-Type': 'application/json', ...bossAccountHeader(), ...headers }
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      let payload = null;
      try { payload = text ? JSON.parse(text) : null; } catch {}
      const publicMessage = payload?.message || '';
      const error = new Error(`${path} ${res.status} ${publicMessage || text}`.trim());
      error.status = res.status;
      error.payload = payload;
      error.publicMessage = publicMessage;
      throw error;
    }
    return res.json();
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function waitForTocRun(runId, { timeoutMs = 60000, intervalMs = 1000 } = {}) {
    if (!runId) return null;
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      const payload = await api(`/api/runs/${encodeURIComponent(runId)}`);
      const item = payload.item || payload;
      if (['completed', 'failed', 'stopped'].includes(item.status)) {
        return item;
      }
      await sleep(intervalMs);
    }
    return { id: runId, status: 'running', timedOut: true };
  }

  async function saveLocalCandidateExport(ids) {
    const payload = Array.isArray(ids) ? { ids } : {};
    return api('/api/toc/candidates/export-xlsx/save', {
      method: 'POST',
      body: JSON.stringify(payload)
    });
  }

  async function downloadBlob(path, { body, fallbackName }) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...bossAccountHeader() },
      body: JSON.stringify(body || {})
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new Error(`${path} ${res.status} ${text}`.trim());
    }
    const blob = await res.blob();
    const disposition = res.headers.get('Content-Disposition') || '';
    const fileName = parseAttachmentFileName(disposition) || fallbackName || 'download';
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { fileName, size: blob.size };
  }

  function downloadJson(fileName, payload) {
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = fileName;
    link.style.display = 'none';
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    return { fileName, size: blob.size };
  }

  function parseAttachmentFileName(disposition) {
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
    if (encoded) {
      try { return decodeURIComponent(encoded[1]); } catch {}
    }
    const plain = /filename="?([^";]+)"?/i.exec(disposition);
    return plain ? plain[1] : '';
  }

  function installLiveBadge() {
    const head = $('.page-head .page-actions') || $('.page-head');
    if (!head || $('#tocApiBadge')) return;
    const badge = document.createElement('span');
    badge.id = 'tocApiBadge';
    badge.className = 'badge badge-neutral';
    badge.innerHTML = '<span class="dot"></span>已接入本机数据';
    head.appendChild(badge);
  }

  function setText(sel, value) {
    const el = $(sel);
    if (el) el.textContent = String(value ?? '');
  }

  function setStatValues(values) {
    $$('.kpi-card .stat-value').forEach((el, i) => {
      if (values[i] == null) return;
      const unit = el.querySelector('.unit')?.textContent || '';
      el.innerHTML = `${Number(values[i] || 0).toLocaleString()}${unit ? `<span class="unit">${html(unit)}</span>` : ''}`;
    });
  }

  function updateNavCounts({ jobs = null, candidates = null } = {}) {
    const jobsCount = $('[data-nav="jobs"] .nav-count');
    if (jobsCount && jobs !== null) jobsCount.textContent = String(Number(jobs || 0));
    const candidatesCount = $('[data-nav="candidates"] .nav-count');
    if (candidatesCount && candidates !== null) candidatesCount.textContent = String(Number(candidates || 0));
  }

  function renderRuntimeHeadStatus(state = {}) {
    const headStatus = $('#headStatus');
    if (!headStatus) return;
    const pauseState = String(state.pause_state || '').toLowerCase();
    const viewMode = String(state.view_mode || '').toLowerCase();
    const running = pauseState !== 'paused' && pauseState !== 'pip_upserting';
    headStatus.className = `status-dot ${running ? 'running' : 'paused'}`;
    if (pauseState === 'paused') headStatus.textContent = '已暂停';
    else if (pauseState === 'pip_upserting') headStatus.textContent = '岗位维护中';
    else if (viewMode === 'read_only') headStatus.textContent = '只读模式';
    else headStatus.textContent = '运行中';
  }

  async function hydratePageRuntimeStatus() {
    if (!$('#headStatus')) return;
    const runtime = await api('/api/runtime-state/me');
    renderRuntimeHeadStatus(runtime.item || runtime.state || runtime);
  }

  let tocStatusPromise = null;

  function getTocStatus() {
    if (!tocStatusPromise) {
      tocStatusPromise = api('/api/toc/status').catch((error) => {
        tocStatusPromise = null;
        throw error;
      });
    }
    return tocStatusPromise;
  }


  function isPlaceholderDisplayName(value) {
    const name = String(value || '').trim();
    return !name || ['我的 BOSS 账号', '未绑定 BOSS 账号', 'BOSS 账号', '本机用户'].includes(name);
  }

  function pickDisplayName({ settings = {}, boss = {}, fallback = '本机用户' } = {}) {
    const candidates = [settings.nickname, boss.display_name, boss.boss_login_name, fallback];
    const picked = candidates.find((value) => !isPlaceholderDisplayName(value));
    return picked || fallback || '本机用户';
  }

  function renderBrowserTitleStatus(browser = {}) {
    const titleDot = $('.titlebar .status-dot');
    if (!titleDot) return;
    const offline = browser.running === false || browser.status === 'offline' || browser.status === 'permanently_offline';
    titleDot.classList.toggle('running', !offline);
    titleDot.classList.toggle('paused', offline);
    const endpoint = browser.endpoint || browser.cdp_endpoint || '未配置 CDP';
    const title = offline ? `Chrome 未连接 · ${endpoint}` : `Chrome 已连接 · ${endpoint}`;
    titleDot.setAttribute('title', title);
    titleDot.setAttribute('aria-label', title);
  }

  async function hydrateShellStatus() {
    if (!$('.sidebar')) return;
    const status = await getTocStatus();
    const counts = status.counts || {};
    updateNavCounts({ jobs: counts.jobs, candidates: counts.candidates });
    const boss = status.bossAccount || {};
    renderBrowserTitleStatus(status.browserInstance || {});
    api('/api/setup/check-chrome')
      .then((live) => {
        renderBrowserTitleStatus(live || {});
        if (live?.loginStatus?.displayName) {
          applySettingsNickname(pickDisplayName({
            settings: status.settings || {},
            boss: { ...boss, display_name: live.loginStatus.displayName }
          }));
        }
      })
      .catch(() => {});
    const name = pickDisplayName({ settings: status.settings || {}, boss });
    applySettingsNickname(name);
    $$('.account-meta').forEach((el) => {
      el.textContent = '本机版 · 本地数据';
    });
  }

  function normalizeLlmModelName(value) {
    const model = String(value || '').trim();
    const aliases = {
      'deepseek-v3': 'deepseek-chat',
      'deepseek-r1': 'deepseek-reasoner',
      'moonshot-128k': 'moonshot-v1-128k'
    };
    return aliases[model] || model;
  }

  function normalizeJobStatus(status) {
    return String(status || 'open').trim().toLowerCase();
  }

  function isJobOpenStatus(status) {
    return ['open', 'active', 'online'].includes(normalizeJobStatus(status));
  }

  function jobRowFilterStatus(status) {
    const normalized = normalizeJobStatus(status);
    if (isJobOpenStatus(normalized)) return 'open';
    if (normalized === 'pending_open') return 'pending_open';
    if (normalized === 'audit_failed') return 'audit_failed';
    if (normalized === 'paused') return 'paused';
    return 'closed';
  }

  function statusLabel(status) {
    const normalized = String(status || '').trim().toLowerCase();
    const map = {
      open: '开放中', active: '开放中', online: '开放中', pending_open: '待开放', audit_failed: '审核未通过', verifying: '待确认', login_required: '需登录', paused: '已暂停', closed: '已关闭', offline: '已关闭',
      running: '运行中', completed: '已完成', failed: '失败', stopped: '已停止', pending: '等待中',
      discovered: '待处理', skipped: '已跳过', unsuitable: '不合适',
      greeted: '已打招呼', responded: '已回复', resume_requested: '已要简历', resume_received: '已收简历', resume_downloaded: '简历已下载', new: '新候选人',
      resume_request_sent: '已发送索简历消息',
      greet_sent: '已发送招呼',
      manual_takeover: '转人工处理',
      followup_sent: '已发送跟进消息',
      exchange_phone_sent: '已点击换电话',
      exchange_wechat_sent: '已点击换微信',
      exchange_phone_collected: '已收集手机号',
      exchange_wechat_collected: '已收集微信号',
      contact_request_consent_accepted: '已同意交换联系方式',
      followup_image_sent: '已发送跟进图片',
      followup_image_unknown_after_click: '跟进图片已点发送，结果待确认',
      followup_image_failed: '跟进图片发送失败',
      followup_image_skipped_no_image: '未配置跟进图片，跳过',
      followup_image_skipped_duplicate: '跟进图片此前已发过，跳过',
      followup_image_skipped_in_progress: '跟进图片正在发送中，跳过',
      followup_caption_sent: '已发送固定话术',
      followup_caption_failed: '固定话术发送失败'
    };
    return map[normalized] || status || '未知';
  }

  function resumeStateLabel(state) {
    const map = {
      not_requested: '未索取',
      requested: '已索取',
      received: '已收到',
      downloaded: '已下载'
    };
    return map[state] || state || '简历未知';
  }

  function badgeClass(status) {
    const normalized = String(status || '').trim().toLowerCase();
    if (['open', 'active', 'online', 'running', 'completed', 'resume_received', 'resume_downloaded'].includes(normalized)) return 'badge-success';
    if (['paused', 'pending', 'pending_open', 'greeted', 'resume_requested'].includes(normalized)) return 'badge-warning';
    if (['failed', 'stopped', 'closed', 'offline', 'audit_failed'].includes(normalized)) return 'badge-danger';
    return 'badge-neutral';
  }

  function isTerminalRunStatus(status) {
    return ['completed', 'failed', 'stopped'].includes(status);
  }

  function normalizeDisplayDateInput(value) {
    if (typeof value !== 'string') return value;
    const input = value.trim();
    // SQLite current_timestamp is UTC but has no offset (YYYY-MM-DD HH:mm:ss).
    // Browsers parse that shape as local time, so add Z before rendering.
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(input)) {
      return input.replace(' ', 'T') + 'Z';
    }
    return value;
  }

  function formatDate(value) {
    if (!value) return '—';
    const d = new Date(normalizeDisplayDateInput(value));
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function formatLocalDate(date) {
    const d = date instanceof Date ? date : new Date(date);
    if (Number.isNaN(d.getTime())) return '';
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function candidateTier(row) {
    const profile = metadataObject(row.profile_metadata);
    const workflow = metadataObject(row.workflow_metadata);
    const ai = metadataObject(workflow.ai || profile.ai);
    const raw = profile.priority || profile.tier || profile.ai_tier || profile.scoreTier
      || workflow.priority || workflow.tier || workflow.ai_tier || workflow.scoreTier
      || ai.priority || ai.tier || ai.ai_tier || ai.scoreTier || '';
    const val = String(raw).toLowerCase();
    if (['a', 'high', 'strong'].includes(val)) return 'A';
    if (['b', 'medium', 'mid'].includes(val)) return 'B';
    if (['c', 'low', 'weak'].includes(val)) return 'C';
    return '';
  }

  function candidateTierRank(row) {
    const tier = candidateTier(row);
    const rank = { A: 0, B: 1, C: 2 };
    return rank[tier] ?? 3;
  }

  function candidateTierLabel(tier) {
    if (tier === 'A') return '优先';
    if (tier === 'B') return '可跟进';
    if (tier === 'C') return '观察';
    return '待评级';
  }

  function candidateTierClass(tier) {
    return tier === 'A' ? 'high' : tier === 'B' ? 'mid' : tier === 'C' ? 'low' : 'unknown';
  }

  function renderCandidateTierBadge(tier) {
    return tier
      ? `<span class="tier ${tier.toLowerCase()}">${tier}</span>`
      : '<span class="tier unknown">—</span>';
  }

  function attrs(row) {
    const age = row.age ? (String(row.age).includes('岁') ? String(row.age) : `${row.age} 岁`) : '';
    return [age, row.education, row.school, row.experience].filter(Boolean).join(' · ') || (row.city || '资料待同步');
  }

  function defaultCandidateFilterState() {
    return {
      stage: 'all',
      jobKey: 'all',
      keyword: '',
      mode: 'lookup',
      dataStatus: 'all',
      dataResume: 'all',
      dataPhone: 'all',
      dataWechat: 'all',
      dataDateField: 'last_activity',
      dataDateFrom: '',
      dataDateTo: '',
      currentPage: 1,
      pageSize: 20
    };
  }

  function pickCandidateFilterValue(value, allowed, fallback) {
    const normalized = String(value || '').trim();
    return allowed.includes(normalized) ? normalized : fallback;
  }

  function normalizeCandidateDateInput(value) {
    const normalized = String(value || '').trim();
    return /^\d{4}-\d{2}-\d{2}$/.test(normalized) ? normalized : '';
  }

  function sanitizeCandidateFilterState(source = {}) {
    const defaults = defaultCandidateFilterState();
    const pageSize = Number(source.pageSize);
    const currentPage = Number(source.currentPage);
    return {
      stage: pickCandidateFilterValue(source.stage, CANDIDATE_STAGE_VALUES, defaults.stage),
      jobKey: String(source.jobKey || defaults.jobKey).trim() || defaults.jobKey,
      keyword: String(source.keyword || '').trim(),
      mode: pickCandidateFilterValue(source.mode, CANDIDATE_MODE_VALUES, defaults.mode),
      dataStatus: pickCandidateFilterValue(source.dataStatus, CANDIDATE_DATA_STATUS_VALUES, defaults.dataStatus),
      dataResume: pickCandidateFilterValue(source.dataResume, CANDIDATE_DATA_RESUME_VALUES, defaults.dataResume),
      dataPhone: pickCandidateFilterValue(source.dataPhone, CANDIDATE_DATA_COLLECT_VALUES, defaults.dataPhone),
      dataWechat: pickCandidateFilterValue(source.dataWechat, CANDIDATE_DATA_COLLECT_VALUES, defaults.dataWechat),
      dataDateField: pickCandidateFilterValue(source.dataDateField, CANDIDATE_DATA_DATE_FIELD_VALUES, defaults.dataDateField),
      dataDateFrom: normalizeCandidateDateInput(source.dataDateFrom),
      dataDateTo: normalizeCandidateDateInput(source.dataDateTo),
      currentPage: Number.isFinite(currentPage) && currentPage > 0 ? Math.floor(currentPage) : defaults.currentPage,
      pageSize: CANDIDATE_PAGE_SIZE_VALUES.includes(pageSize) ? pageSize : defaults.pageSize
    };
  }

  function serializeCandidateFilterState(state = candidateState()) {
    return sanitizeCandidateFilterState(state);
  }

  function candidateFilterStateFromParams(params) {
    const source = {};
    CANDIDATE_FILTER_PARAM_MAP.forEach(([paramKey, stateKey]) => {
      if (params.has(paramKey)) source[stateKey] = params.get(paramKey);
    });
    return sanitizeCandidateFilterState(source);
  }

  function hasCandidateFilterParams(search = location.search) {
    const params = new URLSearchParams(search || '');
    return CANDIDATE_FILTER_PARAM_MAP.some(([paramKey]) => params.has(paramKey));
  }

  function readCandidateFilterCache() {
    try {
      const raw = window.sessionStorage?.getItem(CANDIDATE_FILTER_STORAGE_KEY);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      return parsed && typeof parsed === 'object' ? sanitizeCandidateFilterState(parsed) : null;
    } catch {
      return null;
    }
  }

  function writeCandidateFilterCache(state = candidateState()) {
    try {
      window.sessionStorage?.setItem(CANDIDATE_FILTER_STORAGE_KEY, JSON.stringify(serializeCandidateFilterState(state)));
    } catch { /* ignore storage failures */ }
  }

  function restoreCandidateFilterState() {
    if (hasCandidateFilterParams(location.search)) {
      return candidateFilterStateFromParams(new URLSearchParams(location.search));
    }
    return readCandidateFilterCache() || defaultCandidateFilterState();
  }

  function candidateFilterQuery(state = candidateState()) {
    const current = serializeCandidateFilterState(state);
    const defaults = defaultCandidateFilterState();
    const params = new URLSearchParams();
    CANDIDATE_FILTER_PARAM_MAP.forEach(([paramKey, stateKey]) => {
      const value = current[stateKey];
      const defaultValue = defaults[stateKey];
      if (String(value ?? '') !== String(defaultValue ?? '')) params.set(paramKey, String(value));
    });
    return params.toString();
  }

  function candidateListReturnUrl(state = candidateState()) {
    const query = candidateFilterQuery(state);
    return `candidates.html${query ? `?${query}` : ''}`;
  }

  function syncCandidateFilterState({ replaceUrl = page === 'candidates' } = {}) {
    const state = candidateState();
    writeCandidateFilterCache(state);
    if (!replaceUrl || page !== 'candidates') return;
    const query = candidateFilterQuery(state);
    const nextUrl = `${location.pathname}${query ? `?${query}` : ''}`;
    const currentUrl = `${location.pathname}${location.search}`;
    if (nextUrl !== currentUrl && window.history?.replaceState) {
      window.history.replaceState(null, '', nextUrl);
    }
  }

  function sanitizeCandidateReturnUrl(raw) {
    const fallback = 'candidates.html';
    const value = String(raw || '').trim();
    if (!value) return fallback;
    try {
      const url = new URL(value, location.href);
      if (url.origin !== location.origin || !url.pathname.endsWith('/candidates.html')) return fallback;
      return `candidates.html${url.search || ''}`;
    } catch {
      return fallback;
    }
  }

  function currentCandidateReturnUrl() {
    return sanitizeCandidateReturnUrl(new URLSearchParams(location.search).get('return'));
  }

  function candidateDetailReturnSuffix() {
    const returnUrl = currentCandidateReturnUrl();
    return returnUrl === 'candidates.html' ? '' : `&return=${encodeURIComponent(returnUrl)}`;
  }

  function hydrateCandidateReturnLink() {
    if (!location.pathname.endsWith('candidate-detail.html')) return;
    const href = currentCandidateReturnUrl();
    $$('.back-link[href="candidates.html"]').forEach((link) => {
      link.setAttribute('href', href);
    });
  }

  function candidateHref(row) {
    return `candidate-detail.html?id=${encodeURIComponent(row.id || row.candidate_id)}&return=${encodeURIComponent(candidateListReturnUrl())}`;
  }

  // 显示/隐藏当前招聘号的浏览器窗口(多开时分辨哪个浏览器是哪个号)。
  // 对齐网招精灵:隐藏走 Windows 透明度,不再通过最小化隐藏自动化 Chrome，避免外接屏/
  // 远程桌面下触发 Windows 原生遮挡节流后寻源卡在 popup_not_opened。
  function wireBrowserWindowToggle() {
    const btn = $('#browserWindowToggle');
    if (!btn || btn.dataset.tocWired) return;
    btn.dataset.tocWired = '1';
    const labelEl = $('#browserWindowToggleLabel');
    const msgEl = $('#browserWindowMsg');
    const setMsg = (text) => { if (msgEl) msgEl.textContent = text || ''; };
    btn.addEventListener('click', async () => {
      const action = btn.dataset.windowShown === '1' ? 'hide' : 'show';
      btn.disabled = true;
      setMsg('');
      try {
        const result = await api('/api/toc/browser/window', { method: 'POST', body: JSON.stringify({ action }) });
        const hidden = action === 'hide' && !result?.skipped;
        btn.dataset.windowShown = action === 'show' || !hidden ? '1' : '0';
        if (labelEl) labelEl.textContent = btn.dataset.windowShown === '1' ? '隐藏浏览器' : '显示浏览器';
        setMsg(result?.message || (action === 'show' ? '已最大化并置前当前招聘号的浏览器' : '已透明隐藏浏览器（未最小化）'));
        setTimeout(() => setMsg(''), 2600);
      } catch (error) {
        setMsg(error?.publicMessage || '浏览器未打开或暂不可控');
        setTimeout(() => setMsg(''), 3200);
      } finally {
        btn.disabled = false;
      }
    });
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 首页工作台(report)hydration —— 契约 docs/plans/home-workbench-impl-contract.md §C-F2
  // 单写手纪律(契约 B3,review 逐条打勾):
  //   renderQuota    → 打招呼数字唯一写手:内环 #ringGreetVal / #quotaBlock aria /
  //                    liveModal foot(#liveQuotaUsed/#liveQuotaCap/#liveQuotaMood)/ 安全行 #safetyText。
  //                    分子=report-stats.usedLedger(账本口径,含低置信,D1),分母=report-stats.target。
  //                    禁止从 greeted 回填任何展示位(greeted 仅统计场景,新首页无消费位)。
  //   renderRun      → 五态唯一写手:#runState/#headStatus/#agentState(+#autoHint/#agentStateAction)/标题栏点。
  //                    done 判定在服务端(agent-status,D9),前端只做展示映射。
  //   renderWorkline → 外环工作时长 + waiting 行;与 renderWorkplan 同读同一份 HOME.plan(B3-4 互锁)。
  //   renderDistAll  → 三分布环心从 STATS/QUOTA 只读派生,禁读 byjob.totals(D7)。
  //   「约」纪律(D10)→ cardsRead/detailRead/redDot 系/rechatSent/waiting 必经 approx();0 不带约;
  //                    精确字段(usedLedger/target/三桶/dedupPeople)禁止带约。
  // 竞态纪律(D4):homeToken 自增,所有异步回调/轮询 tick 校验 token 不符即弃;
  //              hydrateHome 重入先 clearHomeTimers();切号仍走 location.reload(天然清场)。
  // ═══════════════════════════════════════════════════════════════════════

  let homeToken = 0;
  let homeRunEventsInFlight = false; // runs/:id/events 单飞守卫:同游标绝不并发拉取
  // ── 查看日期(对抗评审裁决「日期选择+历史回放」)────────────────────────
  // homeViewDate 哨兵:null=今天(各取数函数每拍现算,跨午夜自动滚入新一天,防粘旧日期);
  // 仅显式选历史日才存 'YYYY-MM-DD'。三层轮询:L1 控制面(agentStatus/runEvents/rail)照跑;
  // L2 今天 stats 永不下线(QUOTA/liveModal/安全行/今日柱专用,历史态经 homeStatsLastFetchMs 跳拍降频);
  // L3 VIEW 随 viewDate(历史=切日单拍后停,fetchedFor 键让轮询 tick 短路;今天=轮询照旧)。
  let homeViewDate = null;
  let homeStatsLastFetchMs = 0;
  let homeViewStatsFetchedFor = '';
  let homeTimelineFetchedFor = '';
  let homeByJobFetchedFor = '';
  let homeNickname = '';             // applySettingsNickname 记录;回到今天恢复问候行用
  const homeTimers = new Map();  // 轮询注册表:name → setInterval 句柄(重入 clearAll,B3-8)
  const homeTicks = new Map();   // name → tick 函数(document 可见恢复时统一补拍)
  let homeVisibilityWired = false;
  let homeResizeWired = false;
  let homeResizeTimer = null;
  let homeToastTimer = null;

  // 每次 hydrateHome 重建;渲染函数只读这一份内存对象。plans/me 单次取回后
  // workline/workplan/时间线行共用(互锁纪律),不存在第二份计划数据。
  let HOME = null;
  function resetHomeState() {
    HOME = {
      stats: null,     // report-stats.stats;null=加载中渲染骨架,取数失败保持 null 不上假数据(D10)
      quota: null,     // { used: stats.usedLedger, cap: stats.target } —— renderQuota 专属真源
      plan: null,      // plans/me item(job_name 已随 A6 下发,不再前端 join /api/jobs)
      agent: null,     // agent-status 全量(服务端已缓存探活,可安全 5s 轮询)
      timeline: null,  // report-timeline
      byjob: null,     // report-byjob
      accounts: null,  // accounts?probe=0(rail 共用)
      bossRights: null, // boss-rights/sync 权益快照;首页只展示低频缓存,不轮询 BOSS
      ring: { time: 0, detail: null, greet: 0 }, // detail=null 表示官方查看权益未同步,中环不画
      events: { runId: null, afterId: 0, items: [] }, // runs/:id/events 增量游标(状态行与 liveModal 共用,不开双份)
      viewStats: null, // 历史回放日的 report-stats(今天态恒 null;渲染层经 homeViewStats() 取数)
      trend: null,     // report-trend(近14天条带+周对周;进页取一次不进轮询)
      stallDismissed: false, // 停摆警示条会话内关闭
      bannerKey: '',
      bannerComposeKey: '',
      bannerDismissed: ''
    };
  }

  function clearHomeTimers() {
    for (const handle of homeTimers.values()) clearInterval(handle);
    homeTimers.clear();
    homeTicks.clear();
  }

  function registerHomePoll(name, fn, intervalMs) {
    const tick = () => { if (!document.hidden) fn(); };
    homeTicks.set(name, tick);
    homeTimers.set(name, setInterval(tick, intervalMs));
  }

  function wireHomeVisibilityResume() {
    if (homeVisibilityWired) return;
    homeVisibilityWired = true;
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) return;
      // 页面回到前台:立即补一拍所有注册中的轮询(B2)
      for (const tick of homeTicks.values()) tick();
    });
  }

  function homeToast(msg, kind) {
    let el = $('#pageToast');
    if (!el) {
      el = document.createElement('div');
      el.id = 'pageToast';
      el.className = 'toast';
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      document.body.appendChild(el);
    }
    el.classList.remove('is-on', 'is-off');
    if (kind) el.classList.add(kind === 'on' ? 'is-on' : 'is-off');
    const ic = kind === 'on'
      ? '<polyline points="20 6 9 17 4 12"/>'
      : '<circle cx="12" cy="12" r="10"/><line x1="15" y1="9" x2="9" y2="15"/><line x1="9" y1="9" x2="15" y2="15"/>';
    el.innerHTML = `<svg class="icon toast-ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${ic}</svg><span>${html(msg)}</span>`;
    requestAnimationFrame(() => el.classList.add('is-show'));
    clearTimeout(homeToastTimer);
    homeToastTimer = setTimeout(() => el.classList.remove('is-show'), 3200);
  }

  async function syncBossRightsIfStale(maxAgeHours = 24, opts = {}) {
    try {
      return await api('/api/toc/boss-rights/sync', {
        method: 'POST',
        body: JSON.stringify({ maxAgeHours, force: opts.force === true })
      });
    } catch (error) {
      if (opts.throwOnError) throw error;
      console.warn('[toc-api] boss rights sync skipped', error);
      return null;
    }
  }

  function wireBossRightsSyncButton() {
    const btn = $('#syncBossRightsBtn');
    if (!btn || btn.dataset.wired === '1') return;
    btn.dataset.wired = '1';
    btn.addEventListener('click', async () => {
      if (btn.dataset.syncing === '1') return;
      const oldText = btn.textContent;
      btn.dataset.syncing = '1';
      btn.disabled = true;
      btn.textContent = '同步中…';
      setPlanSaveState('saving', '正在同步 BOSS 账号权益…');
      try {
        const result = await syncBossRightsIfStale(0, { force: true, throwOnError: true });
        const total = Number(result?.rights?.quotas?.chat?.total);
        const suffix = Number.isFinite(total) && total > 0 ? `,每日沟通总量 ${Math.floor(total)}` : '';
        setPlanSaveState('saved', `账号权益已同步${suffix}`);
        homeToast(`账号权益已同步${suffix}`, 'on');
        try {
          await hydratePlan({ syncRights: false });
        } catch (refreshError) {
          console.warn('[toc-api] plan refresh after boss rights sync failed', refreshError);
        }
      } catch (error) {
        const message = error.publicMessage || '同步失败,请确认 BOSS 浏览器已打开且已登录';
        setPlanSaveState('error', message);
        homeToast(message, 'off');
      } finally {
        btn.dataset.syncing = '0';
        btn.disabled = false;
        btn.textContent = oldText || '同步账号权益';
      }
    });
  }

  async function hydrateHome() {
    if (page !== 'report' || !$('#activityRings')) return;
    const token = ++homeToken;    // 竞态 token:过期响应一律丢弃(D4)
    clearHomeTimers();            // 重入先清场(boot 重试/run-once 不串旧轮询)
    resetHomeState();
    // 历史回放态还原:viewDate 序列化在 location.hash(#date=);切号走 location.reload(D4),
    // reload 后按新账号全量重拉,earliestDate 边界在 trend 返回后再钳(homeFetchTrend)。
    const hashDate = (location.hash.match(/date=(\d{4}-\d{2}-\d{2})/) || [])[1] || null;
    homeViewDate = hashDate && hashDate < formatLocalDate(new Date()) ? hashDate : null;
    homeStatsLastFetchMs = 0;
    homeViewStatsFetchedFor = '';
    homeTimelineFetchedFor = '';
    homeByJobFetchedFor = '';
    document.body.classList.toggle('is-history', Boolean(homeViewDate));
    wireHomeVisibilityResume();
    wireBrowserWindowToggle();
    wireHomeMoreMenu();
    wireHomeAutoRunToggle();
    wireRunOnce();
    wireInboxDrainOnce();
    wireHomeAgentStateAction();
    wireHomeLiveModal();
    wireHomeBannerSlot();
    wireHomeTimelineResize();
    wireHomeDateControls();

    // 首帧:骨架/空态(无 mock 数字;renderQuota 在 QUOTA 未就绪时保持「—」)
    paintRings();
    renderStats();
    renderDistAll();
    renderAgentTimeline();
    renderWorkplan();
    renderWorkline();
    renderRun();
    renderHomeDateControls();

    // BOSS 官方权益低频同步后台跑:不阻塞首屏;完成后刷新依赖额度的计划/统计/状态。
    syncHomeBossRightsInBackground(token);

    // 首拍并发(runtime-state 单独拉取已废,自动寻源开关态用 agent-status.autoRun;
    // 各取数函数自算 reportDate = formatLocalDate(new Date()),跨午夜轮询不粘住旧日期;
    // timeline/byjob 取 homeViewDate||今天;trend 进页一拍;viewStats 仅历史态自守卫)
    await Promise.allSettled([
      homeFetchPlan(token),
      homeFetchStats(token),
      homeFetchAgentStatus(token),
      homeFetchAccounts(token),
      homeFetchByJob(token),
      homeFetchTimeline(token),
      homeFetchTrend(token),
      homeFetchViewStats(token)
    ]);
    if (token !== homeToken) return;

    // 轮询注册表(契约 B2 频率;document.hidden 时暂停,恢复时补拍)
    registerHomePoll('agentStatus', () => homeFetchAgentStatus(token), 5000);
    registerHomePoll('runEvents', () => homeFetchRunEvents(token), 5000);
    registerHomePoll('stats', () => homeFetchStats(token), 30000);
    registerHomePoll('rail', () => homeFetchAccounts(token), 30000);
    registerHomePoll('timeline', () => homeFetchTimeline(token), 60000);
    registerHomePoll('byjob', () => homeFetchByJob(token), 60000);
    // 外环 60s 本地重算,不发请求(plans/me 驻留内存)
    registerHomePoll('workline', () => { if (token === homeToken) renderWorkline(); }, 60000);
  }

  // ── 取数层(全部经 api() 自动带 X-Boss-Account-Id;token 不符即弃)─────────

  function syncHomeBossRightsInBackground(token) {
    syncBossRightsIfStale(24).then((rightsSync) => {
      if (token !== homeToken || !rightsSync) return;
      HOME.bossRights = rightsSync.rights || null;
      renderStats();
      // 权益同步会同步计划 dailyLimit;完成后补拍额度相关读模型,避免等下一轮轮询。
      homeFetchPlan(token);
      homeFetchStats(token);
      homeFetchAgentStatus(token);
    }).catch((error) => {
      if (token === homeToken) console.warn('[toc-api] home boss rights background sync failed', error);
    });
  }

  async function homeFetchPlan(token) {
    try {
      const payload = await api('/api/plans/me');
      if (token !== homeToken) return;
      HOME.plan = payload.item || null;
      renderWorkline();
      renderWorkplan();
      renderAgentTimeline();
    } catch (error) {
      if (token === homeToken) console.warn('[toc-api] home plan fetch failed', error);
    }
  }

  async function homeFetchStats(token) {
    const reportDate = formatLocalDate(new Date());
    // L2 钉今天:QUOTA/liveModal/安全行/今日柱永远吃「今天」的 stats,历史回放态也不下线;
    // 历史态在 30s 轮询里跳拍降频到 ~60s(切回今天/hydrate 重入时 homeStatsLastFetchMs 已清零)
    if (homeViewDate && Date.now() - homeStatsLastFetchMs < 55000) return;
    try {
      const payload = await api(`/api/toc/report-stats?date=${encodeURIComponent(reportDate)}`);
      if (token !== homeToken) return;
      homeStatsLastFetchMs = Date.now();
      HOME.stats = payload.stats || {};
      // QUOTA 单一真源:分子=账本口径 usedLedger(含低置信,与控停同源,D1),分母=target
      HOME.quota = {
        used: Math.max(0, Number(HOME.stats.usedLedger) || 0),
        cap: Math.max(0, Number(HOME.stats.target) || 0)
      };
      renderQuota();      // 历史态内部只写今天钉死位(liveModal/安全行)+今日柱,报表位走 viewStats
      renderWorkplan();   // #wpQuotaCap 只读 QUOTA.cap(同真源,历史态标注「当前计划」)
      if (!homeViewDate) {
        renderStats();
        renderWorkline();   // waiting 行读 stats.waiting
        renderDistAll();    // 环心派生自 STATS/QUOTA
        renderFreshness();
      }
      // 跨午夜(今天态):日界变更 → 重拉趋势整体左移;历史回放态钉住所选日不漂移
      if (!homeViewDate && HOME.trend && HOME.trend.endDate && HOME.trend.endDate !== reportDate) {
        homeFetchTrend(token);
      }
      renderHomeDateControls(); // 今天态跨午夜改写 h1 日期(哨兵纪律:不存今天字符串)
    } catch (error) {
      // 断网/失败:#fresh 保持 hidden/旧值,页面不炸,不上假数据(D10)
      if (token === homeToken) console.warn('[toc-api] home stats fetch failed', error);
    }
  }

  // 历史回放:该日 report-stats 单拍(历史日仅消费流水与 plan_slot_runs.snapshot 冻结目标,
  // waiting/redDot 仍强制宁缺毋假)。同一 viewDate 只拉一次;失败清缓存键允许下次重试;切日在 setHomeViewDate 重置。
  async function homeFetchViewStats(token) {
    const vd = homeViewDate;
    if (!vd || homeViewStatsFetchedFor === vd) return;
    homeViewStatsFetchedFor = vd; // 先占坑:轮询 tick/并发拍短路(单飞)
    try {
      const payload = await api(`/api/toc/report-stats?date=${encodeURIComponent(vd)}`);
      if (token !== homeToken || homeViewDate !== vd) return; // token+viewDate 双校验(D4 延伸,防快速连点串日)
      HOME.viewStats = payload.stats || {};
      renderQuota();      // 内环历史位(该日分子)在 renderQuota 单写手内
      renderStats();
      renderWorkline();
      renderDistAll();
      renderFreshness();
      renderEmptyDayNote();
    } catch (error) {
      if (token === homeToken) {
        if (homeViewDate === vd) homeViewStatsFetchedFor = '';
        console.warn('[toc-api] home view stats fetch failed', error);
      }
    }
  }

  // A7 report-trend:近14天条带+周对周(进页取一次不进轮询;跨午夜由 stats 拍检测重拉;
  // 历史回放态条带不重拉不切换——它回答跨日问题,保留全周形状作对照锚)。
  async function homeFetchTrend(token) {
    try {
      const payload = await api('/api/toc/report-trend?days=14');
      if (token !== homeToken) return;
      HOME.trend = payload || null;
      // 切号还原的历史日早于新账号最早流水日 → 钳到下界并提示(边界一律钳回,装机前空白不可达)
      const earliest = HOME.trend?.earliestDate || null;
      if (homeViewDate && earliest && homeViewDate < earliest) {
        homeToast(`该账号最早记录从 ${earliest} 开始,已跳到最早一天`, 'on');
        setHomeViewDate(earliest);
        return;
      }
      renderHomeDateControls(); // earliestDate 决定 ‹ 到底禁用与日历 min(条带已迁分析页,首页只消费边界与停摆)
      renderExpiredBanner();    // 停摆警示条在 trend 到位后组合注入
    } catch (error) {
      if (token === homeToken) console.warn('[toc-api] home trend fetch failed', error);
    }
  }

  /* setHomeViewDate:查看日期唯一写入口(对抗评审裁决 datePicker spec)。
     哨兵纪律:值=今天字符串 → 归 null(严禁存今天,防跨午夜粘旧日期);未来 → null;
     早于 earliestDate → 钳到下界。切日=viewStats/timeline/byjob 三路 ?date= 单拍
     (fetchedFor 键重置触发,轮询 tick 短路),历史 13 柱不重拉;回到今天恢复轮询消费。 */
  function setHomeViewDate(value) {
    const token = homeToken;
    const today = formatLocalDate(new Date());
    let v = value || null;
    if (v === today || (v && v > today)) v = null;
    const earliest = HOME?.trend?.earliestDate || null;
    if (v && earliest && v < earliest) v = earliest;
    if (v === homeViewDate) { renderHomeDateControls(); return; }
    homeViewDate = v;
    homeViewStatsFetchedFor = '';
    homeTimelineFetchedFor = '';
    homeByJobFetchedFor = '';
    HOME.viewStats = null;
    HOME.timeline = null; // 骨架化:防「新日期标题配旧日期数据」窗口期
    HOME.byjob = null;
    document.body.classList.toggle('is-history', Boolean(v));
    if (history.replaceState) {
      history.replaceState(null, '', v ? `#date=${v}` : location.pathname.split('/').pop() + location.search);
    }
    renderHomeDateControls();
    renderExpiredBanner();
    renderEmptyDayNote();
    renderQuota();
    renderStats();
    renderWorkline();
    renderAgentTimeline();
    renderWorkplan();
    renderDistAll();
    renderFreshness();
    if (v) homeFetchViewStats(token);
    else homeFetchStats(token); // 回到今天立即补一拍(历史态跳拍阈值对 null 不生效)
    homeFetchTimeline(token);
    homeFetchByJob(token);
  }

  async function homeFetchAgentStatus(token) {
    try {
      const payload = await api('/api/toc/agent-status');
      if (token !== homeToken) return;
      HOME.agent = payload || null;
      const autoRun = $('#autoRun');
      // 开关态通常以服务端 autoRun 为准；账号 hard gate 时复用同一个开关作为“恢复自动化”入口，
      // 因此显示为关，用户拨到开时先走 account-safety recover，再 resume。
      if (autoRun && !autoRun.disabled) autoRun.checked = desiredHomeAutoRunChecked();
      renderRun();
      renderExpiredBanner();
      // working 且出现新 runId:立刻拉一拍事件增量,状态行文案不用等下个 5s
      const runId = HOME.agent?.runId || null;
      if (runId && HOME.events.runId !== runId) homeFetchRunEvents(token);
    } catch (error) {
      if (token === homeToken) console.warn('[toc-api] home agent-status fetch failed', error);
    }
  }

  async function homeFetchAccounts(token) {
    try {
      // 轻量变体:?probe=0 跳过逐账号串行 CDP 探活,可安全 30s 轮询(契约 A4)
      const payload = await api('/api/toc/accounts?probe=0');
      if (token !== homeToken) return;
      HOME.accounts = Array.isArray(payload?.accounts) ? payload.accounts : [];
      const rail = $('.boss-account-rail');
      if (rail && HOME.accounts.length) {
        const current = resolveCurrentBossAccount(HOME.accounts);
        renderBossAccountRail(rail, HOME.accounts, current?.id ?? null);
      }
    } catch (error) {
      if (token === homeToken) console.warn('[toc-api] home accounts fetch failed', error);
    }
  }

  // L3 VIEW 随 viewDate:今天=轮询照旧(每拍现算 reportDate);历史=切日单拍后停
  // (fetchedFor 先占坑单飞,轮询 tick 短路;失败清键允许重试)。
  async function homeFetchTimeline(token) {
    const vd = homeViewDate;
    if (vd && homeTimelineFetchedFor === vd) return;
    if (vd) homeTimelineFetchedFor = vd;
    const reportDate = vd || formatLocalDate(new Date());
    try {
      const payload = await api(`/api/toc/report-timeline?date=${encodeURIComponent(reportDate)}`);
      if (token !== homeToken || homeViewDate !== vd) return; // token+viewDate 双校验(D4 延伸)
      HOME.timeline = payload || null;
      renderAgentTimeline();
      if (vd) renderEmptyDayNote();
    } catch (error) {
      if (token === homeToken) {
        if (vd && homeViewDate === vd) homeTimelineFetchedFor = '';
        console.warn('[toc-api] home timeline fetch failed', error);
      }
    }
  }

  async function homeFetchByJob(token) {
    const vd = homeViewDate;
    if (vd && homeByJobFetchedFor === vd) return;
    if (vd) homeByJobFetchedFor = vd;
    const reportDate = vd || formatLocalDate(new Date());
    try {
      const payload = await api(`/api/toc/report-byjob?date=${encodeURIComponent(reportDate)}`);
      if (token !== homeToken || homeViewDate !== vd) return;
      HOME.byjob = payload || null;
      renderDistAll();
    } catch (error) {
      if (token === homeToken) {
        if (vd && homeViewDate === vd) homeByJobFetchedFor = '';
        console.warn('[toc-api] home byjob fetch failed', error);
      }
    }
  }

  // runs/:id/events afterId 增量(照 logs 页事件流口径,不全量重拉);
  // 状态行「正在向谁」与 liveModal 时间线共用同一游标缓存,不开第二条轮询(B2)。
  async function homeFetchRunEvents(token) {
    const runId = HOME?.agent?.runId || null;
    if (!runId) return;
    if (HOME.events.runId !== runId) HOME.events = { runId, afterId: 0, items: [] };
    // 同一游标不允许并发在飞:agent-status 触发拍与 5s 轮询拍同拍、或响应慢于轮询间隔时,
    // 并发请求会用同一 afterId 重复拉取;run 切换瞬间迟到的旧 run 响应还会串进新 run 的缓存。
    if (homeRunEventsInFlight) return;
    homeRunEventsInFlight = true;
    try {
      const payload = await api(`/api/runs/${encodeURIComponent(runId)}/events?afterId=${encodeURIComponent(HOME.events.afterId)}`);
      if (token !== homeToken) return;
      if (HOME.events.runId !== runId) return; // run 已切换,丢弃过期响应
      const items = payload.items || [];
      if (!items.length) return;
      HOME.events.items.push(...items);
      const last = items[items.length - 1];
      HOME.events.afterId = Number(last.id) || HOME.events.afterId;
      if (HOME.events.items.length > 80) HOME.events.items = HOME.events.items.slice(-80);
      renderRun();
      renderLiveTimeline();
    } catch (error) {
      if (token === homeToken) console.warn('[toc-api] home run events fetch failed', error);
    } finally {
      homeRunEventsInFlight = false;
    }
  }

  // ── 展示 helper ──────────────────────────────────────────────────────────

  /* 「约」helper:⚠️ 近似口径指标统一经此输出,约字弱于数字(D10;0 不带约) */
  function approx(n) {
    const v = Number(n) || 0;
    return v > 0 ? `<span class="approx">约</span>${v}` : String(v);
  }
  function pctOf(a, b) { return b > 0 ? `${Math.round((a / b) * 100)}%` : '—'; }
  function fmtMin(m) { return `${Math.floor(m / 60)}:${String(m % 60).padStart(2, '0')}`; }

  // plans/me 的 greeting slots(与后端 computeGreetTargetForDow/nextRunAt 同口径:
  // applicable_days 按 JS getDay() 下标,todayOnly 取今日命中)
  function homePlanGreetingSlots({ todayOnly = false } = {}) {
    const slots = (HOME?.plan?.slots || []).filter((s) => s.slot_type === 'greeting');
    if (!todayOnly) return slots;
    const dow = new Date().getDay();
    return slots.filter((s) => Boolean(s.applicable_days?.[dow]));
  }

  function homeTodayWorkWindows() {
    return homePlanGreetingSlots({ todayOnly: true })
      .map((s) => ({ start: Number(s.start_minute) || 0, end: Number(s.end_minute) || 0 }))
      .filter((w) => w.end > w.start)
      .sort((a, b) => a.start - b.start);
  }

  /* view 层取数入口:报表区渲染函数(renderStats/renderDistAll 等)一律经此取数,禁止旁路——
     今天=HOME.stats(L2 轮询);历史=HOME.viewStats(?date= 单拍,后端已收敛假分母/快照字段)。
     控制面(renderRun/安全行/liveModal)不经此层,永远直读今天 HOME.stats/quota(控制与观察分离)。 */
  function homeViewStats() {
    return homeViewDate ? HOME?.viewStats : HOME?.stats;
  }

  /* 活动环(参考稿三环几何 viewBox 220,r84/60/36 不改):纯展示派生只画弧。
     中环(r60,查看详情权益)只在 BOSS 官方权益快照存在时展示;未同步时不上假分母。
     历史回放态:外环=100%(已收官);中环读取该日 boss_recruit_snapshots.view.total;
     内环使用该日 plan_slot_runs.snapshot/权益快照冻结 target 画打招呼进度,没有冻结目标则只显示数字不画假弧。 */
  function paintRings() {
    const host = $('#activityRings');
    if (!host || !HOME) return;
    const rings = homeViewDate
      ? [
        { r: 84, ratio: HOME.ring.time, c0: '#423eec', c1: '#6f6cf2' },
        ...(HOME.ring.detail == null
          ? [{ r: 60, ratio: 0, c0: '#c9ced8', c1: '#dfe3ea' }]
          : [{ r: 60, ratio: HOME.ring.detail, c0: '#e8a900', c1: '#f5c542' }]),
        { r: 36, ratio: HOME.ring.greet, c0: '#29bb54', c1: '#5dd07f' }
      ]
      : [
        { r: 84, ratio: HOME.ring.time, c0: '#423eec', c1: '#6f6cf2' },
        ...(HOME.ring.detail == null ? [] : [{ r: 60, ratio: HOME.ring.detail, c0: '#e8a900', c1: '#f5c542' }]),
        { r: 36, ratio: HOME.ring.greet, c0: '#29bb54', c1: '#5dd07f' }
      ];
    let defs = '';
    let svg = '';
    rings.forEach((g, i) => {
      const c = 2 * Math.PI * g.r;
      const off = c * (1 - Math.min(1, Math.max(0, g.ratio)));
      defs += `<linearGradient id="arGrad${i}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${g.c0}"/><stop offset="100%" stop-color="${g.c1}"/></linearGradient>`;
      svg += `<circle cx="110" cy="110" r="${g.r}" fill="none" stroke="${g.c0}" stroke-opacity="0.18" stroke-width="18"/>`
        + `<circle cx="110" cy="110" r="${g.r}" fill="none" stroke="url(#arGrad${i})" stroke-width="18" stroke-linecap="round" stroke-dasharray="${c} ${c}" stroke-dashoffset="${off}" transform="rotate(-90 110 110)" style="transition: stroke-dashoffset .6s ease"/>`;
    });
    host.innerHTML = `<svg viewBox="0 0 220 220" xmlns="http://www.w3.org/2000/svg"><defs>${defs}</defs>${svg}</svg>`;
  }

  /* donutSvg(参考稿原几何:viewBox 200,rOut 80/rIn 50):单段整圆、零段灰底环特判。
     centerBig 以「约」开头时,约字渲染为弱化 tspan(近似口径的环心也要守「约」纪律)。 */
  function donutSvg(data, centerBig, centerSmallLines) {
    const cx = 100, cy = 100, rOut = 80, rIn = 50;
    const total = data.reduce((s, d) => s + d.n, 0);
    let defs = '';
    let inner = '';
    if (!total) {
      inner = `<circle cx="${cx}" cy="${cy}" r="${(rOut + rIn) / 2}" fill="none" stroke="var(--border-soft)" stroke-width="${rOut - rIn}"/>`;
    } else if (data.length === 1) {
      inner = `<circle cx="${cx}" cy="${cy}" r="${(rOut + rIn) / 2}" fill="none" stroke="${data[0].c0}" stroke-width="${rOut - rIn}"/>`;
    } else {
      let acc = 0;
      inner = data.map((d, i) => {
        const a0 = (acc / total) * Math.PI * 2 - Math.PI / 2;
        acc += d.n;
        const a1 = (acc / total) * Math.PI * 2 - Math.PI / 2;
        const large = a1 - a0 > Math.PI ? 1 : 0;
        const x0 = cx + rOut * Math.cos(a0), y0 = cy + rOut * Math.sin(a0);
        const x1 = cx + rOut * Math.cos(a1), y1 = cy + rOut * Math.sin(a1);
        const x2 = cx + rIn * Math.cos(a1), y2 = cy + rIn * Math.sin(a1);
        const x3 = cx + rIn * Math.cos(a0), y3 = cy + rIn * Math.sin(a0);
        defs += `<linearGradient id="ecdGrad${i}" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${d.c0}"/><stop offset="100%" stop-color="${d.c1}"/></linearGradient>`;
        return `<path d="M${x0},${y0} A${rOut},${rOut} 0 ${large} 1 ${x1},${y1} L${x2},${y2} A${rIn},${rIn} 0 ${large} 0 ${x3},${y3} Z" fill="url(#ecdGrad${i})"/>`;
      }).join('');
    }
    const bigStr = String(centerBig ?? '');
    const bigMarkup = bigStr.startsWith('约')
      ? `<tspan font-size="11" font-weight="400" fill="var(--meta)">约</tspan><tspan dx="1">${html(bigStr.slice(1))}</tspan>`
      : html(bigStr);
    const smallY = centerSmallLines.length > 1 ? cy + 10 : cy + 14;
    const small = centerSmallLines.map((s, i) => `<tspan x="${cx}" dy="${i === 0 ? 0 : 13}">${html(s)}</tspan>`).join('');
    return `<svg viewBox="0 0 200 200" xmlns="http://www.w3.org/2000/svg"><defs>${defs}</defs>${inner}`
      + `<text x="${cx}" y="${cy - 8}" text-anchor="middle" font-size="20" font-weight="700" fill="var(--fg)">${bigMarkup}</text>`
      + `<text x="${cx}" y="${smallY}" text-anchor="middle" font-size="11" fill="var(--meta)">${small}</text></svg>`;
  }

  // ── 单写手渲染层 ─────────────────────────────────────────────────────────

  /* renderQuota:QUOTA 的唯一写手(契约 B3-1)。写入 ①内环弧+ar-value ②#quotaBlock aria
     ③liveModal foot 数字+定性词 ④安全行阈值联动。阈值 full=used>=cap、warn=pct>80,
     全部基于账本口径 usedLedger —— 与控停同源,低置信日也能真实打满(D1/D9)。 */
  function renderQuota() {
    const quota = HOME?.quota;
    const hist = Boolean(homeViewDate);
    const viewStats = hist ? HOME?.viewStats : HOME?.stats;
    if (!quota && !viewStats) return; // 未取到/取数失败:保持「—」与默认安抚文案,不上假数据(D10)
    const used = Math.max(0, Number(quota?.used) || 0);
    const cap = Math.max(0, Number(quota?.cap) || 0);
    const pct = cap > 0 ? Math.min(100, Math.round((used / cap) * 100)) : 0;
    const viewUsed = hist ? Math.max(0, Number(viewStats?.usedLedger) || 0) : used;
    const viewCap = hist ? (viewStats?.target != null ? Math.max(0, Number(viewStats.target) || 0) : 0) : cap;
    const viewPct = viewCap > 0 ? Math.min(100, Math.round((viewUsed / viewCap) * 100)) : 0;
    const officialTarget = HOME?.stats?.targetSource === 'boss';
    setText('#quotaLabelText', hist ? '该日打招呼' : '自动打招呼');
    setText('#wpQuotaSourceTag', officialTarget ? 'BOSS 官方总量 · 低频同步' : '计划目标 · 待同步');
    setText('#liveQuotaCapLabel', officialTarget ? 'BOSS 官方总量' : '计划目标');
    const ringGreetVal = $('#ringGreetVal');
    if (ringGreetVal) {
      if (hist) {
        // 历史态:分子读该日 viewStats.usedLedger;分母只读该日 slot_run 冻结 target,
        // 没有冻结目标时只显绝对数,不画假完成度;liveModal foot/安全行继续吃今天 quota(L2 钉今天)。
        ringGreetVal.innerHTML = viewStats
          ? (viewCap > 0 ? `${viewPct}%<span class="denom">${viewUsed}/${viewCap}</span>` : String(viewUsed))
          : '—';
      } else {
        ringGreetVal.innerHTML = cap > 0
          ? `${pct}%<span class="denom">${used}/${cap}</span>`
          : `${used}<span class="denom">今日无打招呼目标</span>`;
      }
    }
    if (quota && $('#liveQuotaUsed')) $('#liveQuotaUsed').textContent = String(used);
    if (quota && $('#liveQuotaCap')) $('#liveQuotaCap').textContent = cap > 0 ? String(cap) : '—';
    const block = $('#quotaBlock');
    if (block) {
      if (hist) {
        block.setAttribute('aria-valuenow', String(viewStats ? viewUsed : 0));
        if (viewStats && viewCap > 0) block.setAttribute('aria-valuemax', String(viewCap));
        else block.removeAttribute('aria-valuemax');
      } else {
        block.setAttribute('aria-valuenow', String(used));
        block.setAttribute('aria-valuemax', String(cap));
      }
    }
    if (HOME) HOME.ring.greet = viewCap > 0 ? Math.min(1, viewUsed / viewCap) : 0;
    paintRings();
    if (!quota) return;
    const full = cap > 0 && used >= cap;
    const warn = cap > 0 && !full && pct > 80;
    const mood = $('#liveQuotaMood');
    if (mood) mood.textContent = full ? '今天已用满' : warn ? '接近上限' : '节奏正常';
    // 安全行:定性语气随阈值切换(不复述数字);warn/full 给「查看计划」出路
    const safetyBar = $('#safetyBar');
    const safetyText = $('#safetyText');
    if (safetyBar && safetyText) {
      safetyBar.classList.toggle('is-warn', warn || full);
      if (full) safetyText.innerHTML = '<b>今天先到这</b><span class="sb-sep">·</span>已达今日上限,助手明天继续帮你跑';
      else if (warn) safetyText.innerHTML = '<b>接近今日上限</b><span class="sb-sep">·</span>助手会自动放缓,明天继续';
      else safetyText.innerHTML = '<b>节奏正常</b><span class="sb-sep">·</span>账号很安全,助手像真人一样慢慢来';
      let link = safetyBar.querySelector('.sb-link');
      if (warn || full) {
        if (!link) {
          link = document.createElement('a');
          link.className = 'btn btn-soft btn-sm sb-link';
          link.href = 'plan.html';
          link.textContent = '查看计划';
          safetyBar.appendChild(link);
        }
      } else if (link) {
        link.remove();
      }
    }
  }

  /* renderStats:有效结果环(服务端互斥分桶,前端不去重不重算)+ 4 指标卡。
     stats 未就绪 → 骨架;近似字段必经 approx(),0 不带约走空态 sub(D10)。 */
  const HOME_DONUT_CATS = [
    { key: 'resumeBucket', label: '简历', c0: '#423eec', c1: '#6f6cf2', href: 'candidates.html?stage=resume' },
    { key: 'phoneBucket', label: '手机', c0: '#29bb54', c1: '#5dd07f', href: 'candidates.html?stage=phone' },
    { key: 'wechatBucket', label: '微信', c0: '#e8a900', c1: '#f5c542', href: 'candidates.html?stage=wechat' }
  ];

  /* 官方查看权益:只消费分母 total(日级常量,旧快照安全)。
     快照里的 used 是抓取时点值——同步 24h 低频,真抓几乎总在当天首次开 App(清晨),
     used≈0 被冻结全天,与打招呼环的本地实时分子同屏必然撞脸(真机实证 0/100 vs 50/50)。
     故 used 不再作任何展示消费,分子一律用本地今日 detailRead 流水(30s 刷新)。 */
  function homeOfficialViewQuota() {
    if (homeViewDate) {
      const stats = homeViewStats();
      const total = Number(stats?.viewTarget);
      if (!Number.isFinite(total) || total <= 0) return null;
      return { total: Math.floor(total), source: stats?.viewTargetSource || 'snapshot' };
    }
    const view = HOME?.bossRights?.quotas?.view || {};
    const total = Number(view.total);
    if (!Number.isFinite(total) || total <= 0) return null;
    return { total: Math.floor(total), source: 'boss' };
  }

  function renderOfficialViewQuota() {
    const quota = homeOfficialViewQuota();
    const block = $('#detailQuotaBlock');
    const val = $('#ringDetailVal');
    if (!quota) {
      if (block) block.hidden = true;
      HOME.ring.detail = null;
      paintRings();
      return;
    }
    // 与打招呼环同构:分子=本地流水(约,仅主搜滚读成功计入 → 低估安全,不会误报用满),
    // 分母=官方每日总量;今天读最新权益,历史读该日 boss_recruit_snapshots 快照(D10)
    const stats = homeViewStats();
    const detailRead = stats ? Math.max(0, Number(stats.detailRead) || 0) : null;
    const pct = detailRead == null ? 0 : Math.min(100, Math.round((detailRead / quota.total) * 100));
    if (block) {
      block.hidden = false;
      block.setAttribute('aria-valuenow', String(detailRead ?? 0));
      block.setAttribute('aria-valuemax', String(quota.total));
    }
    if (val) {
      val.innerHTML = detailRead == null
        ? '—'
        : `${pct}%<span class="denom">${approx(detailRead)}/${quota.total}</span>`;
    }
    HOME.ring.detail = detailRead == null ? null : Math.min(1, detailRead / quota.total);
    paintRings();
  }

  function renderStats() {
    renderOfficialViewQuota();
    const hist = Boolean(homeViewDate);
    const stats = homeViewStats(); // 今天=HOME.stats;历史=HOME.viewStats(?date= 单拍)
    const loading = stats == null;
    const donutHost = $('#effectiveDonut');
    const legendHost = $('#effectiveLegend');
    if (donutHost) {
      if (loading) {
        donutHost.innerHTML = '<span class="skeleton" style="display:block;width:100%;height:100%;border-radius:50%"></span>';
      } else {
        // 不变量已服务端保证:resumeBucket+phoneBucket+wechatBucket === dedupPeople(历史日同口径零改造)
        const segs = HOME_DONUT_CATS
          .map((c) => ({ c0: c.c0, c1: c.c1, n: Number(stats[c.key] || 0) }))
          .filter((s) => s.n > 0);
        const dedup = Number(stats.dedupPeople || 0);
        donutHost.innerHTML = donutSvg(segs, String(dedup), dedup > 0 ? ['有效结果', '(去重)'] : [hist ? '当日无' : '今天暂无', '']);
      }
    }
    if (legendHost) {
      legendHost.innerHTML = HOME_DONUT_CATS.map((c) => {
        const n = loading ? null : Number(stats[c.key] || 0);
        const zero = n === 0;
        return `<a class="ecl-stat${zero ? ' is-zero' : ''}" href="${c.href}">`
          + `<span class="ecl-label"><span class="ecl-dot" style="background:${c.c0}"></span>${c.label}</span>`
          + `<span class="ecl-value">${n == null ? '—' : n}</span></a>`;
      }).join('');
    }

    // 4 指标卡。mmDetail 分子=本地 detailRead,分母=官方查看权益 total(今天读最新权益、历史读当日快照),无快照回退本地 detailRead;
    // mmRechat 已读/未读 sub ❌ 不渲染(P2 readStatus 落库后再开)。
    // 历史(对抗评审裁决 historyMode):mmRedDot 整卡换「候选人消息·当日回复我」(红点源是可变快照,重观测即漂移,历史值单调衰减不可信,
    // 后端历史日 redDot 已=null;responded 是 A1 流水口径,2×2 网格不塌且对账真有用)。
    const quotaUsed = hist
      ? (stats ? Number(stats.usedLedger || 0) : null)   // 历史:该日账本分子(发送/详情同日口径)
      : (HOME?.quota ? Number(HOME.quota.used) : null);  // 今天:跨源只读 QUOTA(mmDetail 发送/详情)
    const cardsRead = Number(stats?.cardsRead || 0);
    const detailRead = Number(stats?.detailRead || 0);
    const viewQuota = homeOfficialViewQuota();
    const redDot = Number(stats?.redDot || 0);
    const responded = Number(stats?.responded || 0);
    const rechatSent = Number(stats?.rechatSent || 0);
    const mm = hist ? [
      { card: '#mmSeen', val: '#mmSeenVal', sub: '#mmSeenSub', label: '列表浏览', zero: !cardsRead,
        build: () => approx(cardsRead), zeroVal: '0',
        subOk: () => `进详情 ${approx(detailRead)} · 详情率 ${pctOf(detailRead, cardsRead)}`,
        subZero: '当天没有浏览记录' },
      { card: '#mmDetail', val: '#mmDetailVal', sub: '#mmDetailSub', label: '详情权益', zero: !detailRead,
        build: () => viewQuota ? `${approx(detailRead)}<span class="denom">/${viewQuota.total}</span>` : approx(detailRead),
        zeroVal: viewQuota ? `0<span class="denom">/${viewQuota.total}</span>` : '0',
        subOk: () => `本地流水口径 · 发送/详情 ${quotaUsed == null ? '—' : pctOf(quotaUsed, detailRead)}`,
        subZero: '当天没有详情查看' },
      { card: '#mmRedDot', val: '#mmRedDotVal', sub: '#mmRedDotSub', label: '候选人消息', zero: !responded,
        build: () => approx(responded), zeroVal: '0',
        subOk: () => '当日回复我的人 · 按消息到达日',
        subZero: '当天没有候选人回复' },
      { card: '#mmRechat', val: '#mmRechatVal', sub: '#mmRechatSub', label: '复聊', zero: !rechatSent,
        build: () => approx(rechatSent), zeroVal: '0',
        subOk: () => '', // readStatus 未持久化,历史日同样不渲染拆解(禁止上假数据)
        subZero: '当天没有复聊跟进' }
    ] : [
      { card: '#mmSeen', val: '#mmSeenVal', sub: '#mmSeenSub', label: '列表浏览', zero: !cardsRead,
        build: () => approx(cardsRead), zeroVal: '0',
        subOk: () => `进详情 ${approx(detailRead)} · 详情率 ${pctOf(detailRead, cardsRead)}`,
        subZero: '开工后这里会动起来' },
      // 分子=本地今日 detailRead 流水(约,实时);官方快照只供分母 total(used 是抓取时点值,已停用)
      { card: '#mmDetail', val: '#mmDetailVal', sub: '#mmDetailSub', label: '详情权益', zero: !detailRead,
        build: () => viewQuota ? `${approx(detailRead)}<span class="denom">/${viewQuota.total}</span>` : approx(detailRead),
        zeroVal: viewQuota ? `0<span class="denom">/${viewQuota.total}</span>` : '0',
        subOk: () => `发送/详情 ${quotaUsed == null ? '—' : pctOf(quotaUsed, detailRead)}`,
        subZero: '今天还没看过详情' },
      { card: '#mmRedDot', val: '#mmRedDotVal', sub: '#mmRedDotSub', label: '消红点', zero: !redDot,
        build: () => approx(redDot), zeroVal: '0',
        // 拆解容忍两侧之和 < 总数(both/unknown 归不进两侧,契约 A1)
        subOk: () => `我主动 ${approx(Number(stats.redDotMine || 0))} / 候选人 ${approx(Number(stats.redDotCand || 0))}`,
        subZero: '今天没有新消息要回' },
      { card: '#mmRechat', val: '#mmRechatVal', sub: '#mmRechatSub', label: '复聊', zero: !rechatSent,
        build: () => approx(rechatSent), zeroVal: '0',
        subOk: () => '', // 已读/未读拆解 ❌(readStatus 未持久化,P2)—— 整块不渲染,禁止上假数据
        subZero: '今天没有需要跟进的老朋友' }
    ];
    mm.forEach((c) => {
      const card = $(c.card), val = $(c.val), sub = $(c.sub);
      if (!card || !val || !sub) return;
      const labelEl = card.querySelector('.mm-label');
      if (labelEl) labelEl.textContent = c.label;
      // 历史态摘 href:日志页暂不支持按日回看,点卡跳进「今天」的日志=下钻断层(logs ?date= 另立待办)
      if (hist) {
        if (card.hasAttribute('href')) card.dataset.href = card.getAttribute('href');
        card.removeAttribute('href');
        card.setAttribute('aria-disabled', 'true');
        card.title = '日志页暂不支持按日回看';
      } else if (card.dataset.href) {
        card.setAttribute('href', card.dataset.href);
        card.removeAttribute('aria-disabled');
        card.removeAttribute('title');
      }
      if (loading) {
        card.classList.remove('is-zero');
        val.innerHTML = '<span class="skeleton skeleton-line w-40" style="height:18px"></span>';
        sub.textContent = '';
        return;
      }
      card.classList.toggle('is-zero', c.zero);
      val.innerHTML = c.zero ? c.zeroVal : c.build();
      sub.innerHTML = c.zero ? c.subZero : c.subOk();
    });
  }

  /* renderWorkline:外环(工作时长)数字唯一写手 + waiting 排队行;60s 本地重算。
     与 renderWorkplan 同读同一份 HOME.plan(单次 fetch 共享,B3-4)。 */
  function renderWorkline() {
    if (!HOME) return;
    const val = $('#ringTimeVal');
    // 历史态:外环口径=本地时钟对「今日」窗口,历史日无意义 → 「已收官」+灰整环(paintRings 分支);
    // waiting=「此刻」快照语义(历史日后端已 null)→ 隐藏;60s workline 轮询 tick 到这里也即刻返回
    if (homeViewDate) {
      if (val) val.innerHTML = '100%<span class="denom">已收官</span>';
      HOME.ring.time = 1;
      paintRings();
      const wlHist = $('#waitingLine');
      if (wlHist) wlHist.hidden = true;
      return;
    }
    const wins = homeTodayWorkWindows();
    let pct = 0;
    if (!wins.length) {
      if (val) val.textContent = '—'; // 今日无命中 slot;「此刻在不在干活」归状态行表达
    } else {
      const now = new Date();
      const nowMin = now.getHours() * 60 + now.getMinutes();
      const total = wins.reduce((s, w) => s + (w.end - w.start), 0);
      const gone = wins.reduce((s, w) => s + Math.min(Math.max(nowMin - w.start, 0), w.end - w.start), 0);
      pct = total > 0 ? Math.round((gone / total) * 100) : 0;
      if (val) val.textContent = `${pct}%`;
    }
    HOME.ring.time = pct / 100;
    paintRings();
    // waiting:unread_count 最新快照近似 → 必带「约」;0 整行隐藏(D10)
    const wl = $('#waitingLine');
    if (wl) {
      const waiting = Number(HOME.stats?.waiting || 0);
      if (waiting > 0) {
        wl.hidden = false;
        wl.innerHTML = `${approx(waiting)} 人的新消息在排队,助手会自动回`;
      } else {
        wl.hidden = true;
      }
    }
  }

  /* renderAgentTimeline:事件流版(重写,替代原型种子随机 mock)。
     7 色 = 后端 6 事件类 + 前端派生 idle(契约 D3;自动回复 reply 与主动复聊 rechat 分流,
     rpSelf/rpCand 合并 inbound)。行 = 今日工作窗口小时 ∪ 有事件小时。
     诚实注记:聊天消息时间为同步时刻推算,停摆后补 drain 会整批落在同步那一小时;
     真实事件流稀疏、断续、成簇,与参考稿连续甘特观感不同(feasibility §5)。
     tick 数弹性:CAP = floor((容器宽-40-8)/7),resize 200ms 防抖重渲(原型 CAP=118 定宽已废)。 */
  const HOME_EV_TYPES = [
    { key: 'card_read', label: '列表浏览', color: '#1f7a3d' },
    { key: 'detail_read', label: '看详情', color: '#62c37e' },
    { key: 'greet', label: '打招呼', color: '#3e63dd' },
    { key: 'inbound', label: '候选人来信', color: '#e5484d' },
    { key: 'reply', label: '自动回复', color: '#8b5cf6' },
    { key: 'rechat', label: '复聊', color: '#7fb8e8' },
    { key: 'idle', label: '空闲', color: '#e4e7ee' }
  ];
  const HOME_ACTIVE_EV_TYPES = HOME_EV_TYPES.filter((t) => t.key !== 'idle');
  function renderAgentTimeline() {
    const legend = $('#agentLegend');
    const rows = $('#agentRows');
    if (!legend || !rows || !HOME) return;
    legend.innerHTML = HOME_EV_TYPES.map((t) => `<span class="li"><span class="dot" style="background:${t.color}"></span>${t.label}</span>`).join('');
    if (HOME.timeline == null) {
      rows.innerHTML = [0, 1, 2].map(() => '<div class="tlg-row"><span class="tlg-hour">—</span><span class="tlg-ticks"><span class="skeleton skeleton-line" style="height:14px;flex:1"></span></span></div>').join('');
      return;
    }
    const hourCounts = new Map();
    const hoursSet = new Set();
    // 历史态:行集只取「有事件的小时」——把今天的排班空行画进历史日=张冠李戴(对抗评审裁决);
    // 今天:计划窗口 ∪ 事件小时(未开工的排班行也画出来,表达「接下来还要干」)
    if (!homeViewDate) {
      homeTodayWorkWindows().forEach((w) => {
        for (let h = Math.floor(w.start / 60); h < Math.ceil(w.end / 60); h += 1) hoursSet.add(h);
      });
    }
    (HOME.timeline.hours || []).forEach((row) => {
      const hour = Number(row.hour);
      if (!Number.isInteger(hour)) return;
      hourCounts.set(hour, row.counts || {});
      const total = Object.values(row.counts || {}).reduce((s, n) => s + Number(n || 0), 0);
      if (total > 0) hoursSet.add(hour);
    });
    const hours = [...hoursSet].sort((a, b) => a - b);
    if (!hours.length) {
      rows.innerHTML = homeViewDate
        ? '<p class="meta-line" style="margin:0">这一天没有任何活动记录。</p>'
        : '<p class="meta-line" style="margin:0">今天还没有可展示的动作;开工后这里会按小时点亮。</p>';
      return;
    }
    const width = rows.clientWidth || rows.getBoundingClientRect().width || 0;
    const CAP = Math.max(24, Math.floor(((width || 880) - 40 - 8) / 7));
    const totalOf = (counts) => HOME_ACTIVE_EV_TYPES.reduce((s, t) => s + Number(counts?.[t.key] || 0), 0);
    const maxTotal = Math.max(1, ...hours.map((h) => totalOf(hourCounts.get(h))));
    rows.innerHTML = hours.map((h) => {
      const counts = hourCounts.get(h) || {};
      const total = totalOf(counts);
      let ticks = '';
      let filled = 0;
      if (total > 0) {
        // 该小时事件量相对全天峰值小时按比例填充;类型内按最大余数法分格(连续色段)
        filled = Math.min(CAP, Math.max(1, Math.round((total / maxTotal) * CAP)));
        const types = HOME_ACTIVE_EV_TYPES;
        const exact = types.map((t) => (Number(counts[t.key] || 0) / total) * filled);
        const cells = exact.map(Math.floor);
        let rest = filled - cells.reduce((s, n) => s + n, 0);
        exact
          .map((v, i) => ({ i, frac: v - Math.floor(v), has: Number(counts[types[i].key] || 0) > 0 }))
          .filter((x) => x.has)
          .sort((a, b) => b.frac - a.frac)
          .forEach((x) => { if (rest > 0) { cells[x.i] += 1; rest -= 1; } });
        types.forEach((t, i) => {
          for (let k = 0; k < cells[i]; k += 1) ticks += `<i style="background:${t.color}"></i>`;
        });
      }
      const idleColor = HOME_EV_TYPES.find((t) => t.key === 'idle')?.color || '#e4e7ee';
      for (let k = filled; k < CAP; k += 1) ticks += `<i style="background:${idleColor}"></i>`;
      return `<div class="tlg-row"><span class="tlg-hour">${h}:00</span><span class="tlg-ticks">${ticks}</span></div>`;
    }).join('');
  }

  function wireHomeTimelineResize() {
    if (homeResizeWired) return;
    homeResizeWired = true;
    window.addEventListener('resize', () => {
      if (page !== 'report') return;
      clearTimeout(homeResizeTimer);
      homeResizeTimer = setTimeout(() => renderAgentTimeline(), 200);
    });
  }

  /* renderWorkplan:执行计划侧栏(只读)。全部读 HOME.plan(plans/me 单份共享);
     job_name 由后端 A6 直接下发;#wpQuotaCap 只读 QUOTA.cap(同真源,不重算)。 */
  function renderWorkplan() {
    if (!HOME) return;
    const slots = homePlanGreetingSlots();
    const wd = $('#wpWeekdays');
    if (wd) {
      const days = new Array(7).fill(false); // getDay() 下标:0=周日
      slots.forEach((s) => (Array.isArray(s.applicable_days) ? s.applicable_days : []).forEach((on, idx) => { if (on) days[idx] = true; }));
      wd.innerHTML = ['一', '二', '三', '四', '五', '六', '日'].map((d, i) => {
        const dow = (i + 1) % 7;
        return `<span class="wp-weekday${days[dow] ? ' is-on' : ''}">${d}</span>`;
      }).join('');
    }
    const segsEl = $('#wpSegs');
    if (segsEl) {
      if (HOME.plan == null) {
        segsEl.textContent = '—';
      } else {
        const seen = new Set();
        const wins = [];
        slots.forEach((s) => {
          const start = Number(s.start_minute) || 0;
          const end = Number(s.end_minute) || 0;
          const key = `${start}-${end}`;
          if (end <= start || seen.has(key)) return;
          seen.add(key);
          wins.push({ start, end });
        });
        wins.sort((a, b) => a.start - b.start);
        segsEl.textContent = wins.map((w) => `${fmtMin(w.start)}–${fmtMin(w.end)}`).join(' · ') || '未配置';
      }
    }
    const capEl = $('#wpQuotaCap');
    if (capEl) capEl.textContent = HOME.quota ? String(HOME.quota.cap) : '—';
    const list = $('#priList');
    if (list) {
      // 今日命中 slot 的岗位分配优先;今天不上班时回退展示计划全量配置
      const todaySlots = homePlanGreetingSlots({ todayOnly: true });
      const source = todaySlots.length ? todaySlots : slots;
      const byJob = new Map();
      source.forEach((slot) => (slot.jobs || []).forEach((j) => {
        const jobId = Number(j.job_id ?? j.jobId);
        const key = Number.isFinite(jobId) && jobId > 0 ? jobId : `row-${j.id}`;
        if (!byJob.has(key)) {
          byJob.set(key, {
            name: String(j.job_name || j.jobName || '').trim() || '未命名岗位',
            goal: 0,
            position: Number(j.position) || 0
          });
        }
        byJob.get(key).goal += Math.max(0, Number(j.allocation) || 0);
      }));
      const items = [...byJob.values()].sort((a, b) => a.position - b.position);
      list.innerHTML = items.length
        ? items.map((j, i) => `<div class="pri-row"><span class="pri-grip" aria-hidden="true">⋮⋮</span><span class="pri-idx">${i + 1}</span><span class="pri-name">${html(j.name)}</span><span class="pri-goal">目标 <b>${j.goal}</b>/日</span></div>`).join('')
        : (HOME.plan == null ? '' : '<p class="meta-line" style="margin:0">还没配置岗位分配,去「寻源计划」里设置。</p>');
    }
    // 历史态冻结标注:计划无历史版本留痕(plan_slots 仅当前值),隐藏会塌 380px 右栏破坏网格
    // → 冻结(body.is-history CSS 降透明)+标注既保布局又不撒谎;「修改」链接保持可点
    const wpTitle = $('.workplan-card .wp-title');
    if (wpTitle) {
      let frozenTag = wpTitle.querySelector('.wp-frozen-tag');
      if (homeViewDate) {
        if (!frozenTag) {
          frozenTag = document.createElement('span');
          frozenTag.className = 'wp-frozen-tag';
          frozenTag.textContent = '当前计划 · 非当日计划';
          wpTitle.appendChild(frozenTag);
        }
      } else if (frozenTag) {
        frozenTag.remove();
      }
    }
  }

  /* renderDistAll:三视角分布(report-byjob 账本口径 group-by)。
     环心防双数(B3-3):distView=STATS.detailRead(约)/distGreet=QUOTA.used/distLead=STATS.dedupPeople,
     全部从已有真源只读派生,不读 byJob.totals、不自行求和当环心(D7)。
     jobId:null 行渲染为「其他」(详情/线索归属不到岗位的部分)。 */
  const HOME_JOB_COLORS = [
    ['#3e63dd', '#6d8df2'], ['#29bb54', '#5dd07f'], ['#e8a900', '#f5c542'],
    ['#7c66dc', '#a394ec'], ['#12a594', '#53c7ba'], ['#d6409f', '#e38ec3']
  ];
  const HOME_OTHER_COLOR = ['#8b8d98', '#b0b4ba'];
  function renderDist(hostId, legendId, field, centerBig, centerLabel) {
    const host = $(`#${hostId}`);
    const legend = $(`#${legendId}`);
    if (!host || !legend) return;
    if (HOME.byjob == null) {
      host.innerHTML = '<span class="skeleton" style="display:block;width:100%;height:100%;border-radius:50%"></span>';
      legend.innerHTML = '';
      return;
    }
    const rows = (HOME.byjob.jobs || [])
      .map((j) => ({ jobId: j.jobId, name: j.jobId == null ? '其他' : (j.jobName || `岗位 ${j.jobId}`), n: Number(j[field] || 0) }))
      .filter((j) => j.n > 0);
    let colorIdx = 0;
    const colored = rows.map((j) => {
      const pair = j.jobId == null ? HOME_OTHER_COLOR : HOME_JOB_COLORS[colorIdx++ % HOME_JOB_COLORS.length];
      return { ...j, c0: pair[0], c1: pair[1] };
    });
    host.innerHTML = donutSvg(colored.map((j) => ({ c0: j.c0, c1: j.c1, n: j.n })), centerBig, [centerLabel]);
    const segTotal = colored.reduce((s, j) => s + j.n, 0); // 图例占比按分段和(不变量下 = 对应真源总数)
    legend.innerHTML = colored.length
      ? colored.map((j) => `<div class="dl-row"><span class="dl-dot" style="background:${j.c0}"></span><span class="dl-name">${html(j.name)}</span><span class="dl-stat">${segTotal > 0 ? Math.round((j.n / segTotal) * 100) : 0}% · ${j.n}</span></div>`).join('')
      : '<div class="dl-row"><span class="dl-name">今天暂无</span></div>';
  }
  function renderDistAll() {
    if (!HOME) return;
    const stats = homeViewStats(); // 今天=HOME.stats;历史=viewStats(该日)
    const detailRead = stats ? Number(stats.detailRead || 0) : null;
    const dedupPeople = stats ? Number(stats.dedupPeople || 0) : null;
    // 环心防双数(B3-3):今天=HOME.quota.used;历史=该日 viewStats.usedLedger(显式改道——
    // QUOTA 钉今天,不改道会出现「今天的环心配历史的分布环」)
    const quotaUsed = homeViewDate
      ? (stats ? Number(stats.usedLedger || 0) : null)
      : (HOME.quota ? Number(HOME.quota.used) : null);
    // detailRead 为近似口径 → 环心也带「约」;usedLedger/dedupPeople 精确不带约(D10)
    renderDist('distView', 'distViewLegend', 'details', detailRead == null ? '—' : (detailRead > 0 ? `约${detailRead}` : '0'), '总查看详情');
    renderDist('distGreet', 'distGreetLegend', 'greets', quotaUsed == null ? '—' : String(quotaUsed), '总打招呼');
    renderDist('distLead', 'distLeadLegend', 'leads', dedupPeople == null ? '—' : String(dedupPeople), '总收集线索');
  }

  /* renderFreshness:#fresh 只认后端 report-stats.generatedAt;
     取数失败/字段缺失 → 保持 hidden,绝不显示假时间(D10)。 */
  function renderFreshness() {
    const el = $('#fresh');
    if (!el) return;
    // 历史态:数据不再更新,「更新时间」是谎言 → 静态「已收官」;措辞禁用「当日终态」
    // (红点漂移/回复回填/删岗级联三事实使终态承诺为假,对抗评审裁决)
    if (homeViewDate) {
      el.hidden = false;
      el.textContent = '已收官 · 按当前库内数据重算';
      return;
    }
    const generatedAt = HOME?.stats?.generatedAt;
    if (!generatedAt) return;
    const d = new Date(generatedAt);
    if (Number.isNaN(d.getTime())) return;
    const p = (n) => String(n).padStart(2, '0');
    el.hidden = false;
    el.textContent = `更新时间:${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
  }

  // ── 日期 scope + 近14天条带(对抗评审裁决「日期选择+趋势」)────────────────

  /* renderHomeDateControls:h1/#homeSub/#dayLabel/箭头禁用态/回到今天 chip 的单一写手。
     左侧导航与 titlebar 的「今日战报」不动(入口名≠状态名)。 */
  const HOME_WEEK_CN = ['日', '一', '二', '三', '四', '五', '六'];
  function renderHomeDateControls() {
    const h1 = $('#pageTitle');
    const label = $('#dayLabel');
    if (!h1 && !label) return; // 非本页
    const hist = Boolean(homeViewDate);
    const now = new Date();
    const d = hist ? new Date(`${homeViewDate}T00:00:00`) : now;
    if (h1) h1.textContent = hist ? `${d.getMonth() + 1}月${d.getDate()}日战报` : '今日战报';
    const sub = $('#homeSub');
    if (sub) {
      if (hist) {
        const daysAgo = Math.round((now - d) / 86400000);
        sub.textContent = `周${HOME_WEEK_CN[d.getDay()]} · ${daysAgo}天前 · 已收官`; // 完成时态,问候语只今天显示
      } else {
        const nowText = now.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
        sub.textContent = `${nowText} · 早上好，${homeNickname || '本机用户'}`;
      }
    }
    if (label) label.textContent = hist ? `${d.getMonth() + 1}月${d.getDate()}日` : '今天';
    const prev = $('#dayPrev');
    const next = $('#dayNext');
    const back = $('#backToday');
    const earliest = HOME?.trend?.earliestDate || null;
    // 下界=最早流水日(trend 未返回/该账号无任何流水 → ‹ 禁用;装机前空白≠停摆,不可达)
    if (prev) prev.disabled = !earliest || formatLocalDate(d) <= earliest;
    if (next) next.disabled = !hist; // 上界=今天,未来日不可达
    if (back) back.hidden = !hist;
    // 日历 input 同步(本函数已挂在跨午夜钩子上,max 自动滚入新一天;预选=当前查看日不陈旧)
    const pick = $('#datePick');
    if (pick) {
      pick.max = formatLocalDate(now);
      pick.min = earliest || '';
      pick.value = homeViewDate || formatLocalDate(now);
    }
    const pickBtn = $('#datePickBtn');
    if (pickBtn) pickBtn.disabled = !earliest; // 与 ‹ 同判定:无流水/trend 未返回禁用;到下界仍可跳其他日
  }

  /* renderEmptyDayNote:空历史日显式空态——该日全零且时间线无事件(全零卡片阵含糊:没干活还是数据丢了?
     earliestDate 下界保证可达零日=真无活动日=停摆证据);卡片仍渲染零值不塌布局。 */
  function renderEmptyDayNote() {
    const host = $('#emptyDayNote');
    if (!host) return;
    if (!homeViewDate || !HOME?.viewStats || HOME.timeline == null) {
      host.innerHTML = '';
      return;
    }
    const s = HOME.viewStats;
    const allZero = ['usedLedger', 'dedupPeople', 'cardsRead', 'detailRead', 'responded', 'rechatSent', 'resumes']
      .every((k) => !Number(s[k] || 0));
    const noEvents = !(HOME.timeline.hours || []).length;
    if (!allZero || !noEvents) {
      host.innerHTML = '';
      return;
    }
    const d = new Date(`${homeViewDate}T00:00:00`);
    host.innerHTML = '<div class="empty-day-note" role="status">'
      + '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" style="width:16px;height:16px;flex-shrink:0"><circle cx="12" cy="12" r="10"/><line x1="12" y1="8" x2="12" y2="12"/><line x1="12" y1="16" x2="12.01" y2="16"/></svg>'
      + `${d.getMonth() + 1}月${d.getDate()}日(周${HOME_WEEK_CN[d.getDay()]})没有任何活动记录 · 可能原因:当天未开机 / 已暂停 / 非计划工作日</div>`;
  }

  /* wireHomeDateControls:箭头/回到今天/点柱/Esc 一次性接线(idempotent)。 */
  function wireHomeDateControls() {
    const prev = $('#dayPrev');
    if (!prev || prev.dataset.tocWired) return;
    prev.dataset.tocWired = '1';
    prev.addEventListener('click', () => {
      const cur = homeViewDate || formatLocalDate(new Date());
      const d = new Date(`${cur}T00:00:00`);
      d.setDate(d.getDate() - 1);
      setHomeViewDate(formatLocalDate(d));
    });
    const next = $('#dayNext');
    if (next) next.addEventListener('click', () => {
      if (!homeViewDate) return;
      const d = new Date(`${homeViewDate}T00:00:00`);
      d.setDate(d.getDate() + 1);
      setHomeViewDate(formatLocalDate(d)); // =今天时 setHomeViewDate 自动归 null(哨兵纪律)
    });
    const back = $('#backToday');
    if (back) back.addEventListener('click', () => setHomeViewDate(null));
    // 日历入口(条带迁分析页后的远日期主入口):原生 input[type=date] + showPicker,不自绘。
    // input 与按钮重叠(opacity:0)——showPicker 对未渲染元素抛 NotSupportedError 且弹层锚定 input 盒子。
    const pickBtn = $('#datePickBtn');
    const pick = $('#datePick');
    if (pickBtn && pick) {
      pickBtn.addEventListener('click', () => {
        try {
          pick.showPicker();
        } catch (_) {
          pick.focus();
          pick.click(); // showPicker 未激活/权限态兜底
        }
      });
      // 清空=回今天;=今天/未来/早于 earliestDate 由 setHomeViewDate 既有钳制兜住(min/max 只是第一道防线)
      pick.addEventListener('change', () => setHomeViewDate(pick.value || null));
    }
    // Esc=回到今天:仅历史态生效;有 modal 打开先让 modal 吃掉;焦点在输入框不拦截
    document.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || page !== 'report' || !homeViewDate) return;
      if (document.querySelector('.modal-overlay:not([hidden])')) return;
      const t = event.target;
      if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.isContentEditable)) return;
      setHomeViewDate(null);
    });
  }

  // ── Agent 五态(单笔推导 + 单笔写入)────────────────────────────────────

  /* deriveAgentState:消费服务端 agent-status.state(五态权威在服务端,前端不判 done,D9)。
     attention 永远最高优先级(A3),本地开关不得遮蔽——否则「已暂停+登录过期」并存时
     用户永远看不到「需要处理」。其余态下 #autoRun 开关做乐观反馈:用户拨到关即视为 paused;
     刚拨到开、服务端还没回拍时,按 withinWindow 做展示映射(不是第二套判定)。 */
  function deriveAgentState() {
    const agent = HOME?.agent;
    if (!agent) return null; // 加载中
    if (agent.state === 'attention') return 'attention';
    const autoRun = $('#autoRun');
    if (autoRun && !autoRun.checked) return 'paused';
    if (agent.state === 'paused' && autoRun && autoRun.checked) {
      return agent.withinWindow ? 'working' : 'resting';
    }
    return agent.state;
  }

  const HOME_ATTENTION_TEXT = {
    boss_login_required: 'BOSS 登录过期了,重新扫码后再继续',
    boss_identity_changed: '当前浏览器登录了其它 BOSS 账号,已暂停自动化',
    boss_identity_unverified: '暂时无法确认当前 BOSS 身份,请刷新页面后重试',
    boss_identity_binding_required: '请先确认并绑定当前 BOSS 身份',
    boss_auth_blocked: 'BOSS 弹了安全验证,处理后再继续',
    boss_verification_required: 'BOSS 弹了安全验证,处理后再恢复自动化',
    boss_hard_risk_gate: '自动化已安全停止,确认 BOSS 页面正常后打开开关恢复',
    source_quota_blocked: 'BOSS 今日寻源配额受限,明天自动继续',
    browser_offline: '浏览器没在运行,打开后自动继续'
  };

  function getCurrentHomeBossAccount() {
    const id = getCurrentBossAccountId();
    const accounts = HOME?.accounts || [];
    if (id != null) {
      const match = accounts.find((a) => Number(a.id) === Number(id));
      if (match) return match;
    }
    return accounts[0] || null;
  }

  function getCurrentHomeAccountSafety() {
    return getCurrentHomeBossAccount()?.accountSafety || null;
  }

  function isHardGateRecoveryAttention(reason = HOME?.agent?.reason) {
    const safety = getCurrentHomeAccountSafety();
    return reason === 'boss_hard_risk_gate'
      || safety?.status === 'hard_risk_gate'
      || safety?.nextAction === 'recover_hard_gate';
  }

  function shouldShowAutoRunSwitchOffForRecovery() {
    return HOME?.agent?.state === 'attention' && isHardGateRecoveryAttention(HOME?.agent?.reason);
  }

  function desiredHomeAutoRunChecked() {
    if (shouldShowAutoRunSwitchOffForRecovery()) return false;
    return Boolean(HOME?.agent?.autoRun);
  }

  function homeLatestRunCandidateAction() {
    const items = HOME?.events?.items || [];
    for (let i = items.length - 1; i >= 0; i -= 1) {
      const ev = items[i];
      const payload = parseRunEventPayload(ev.payload);
      const name = String(payload?.candidateName || payload?.candidate_name || '').trim();
      if (!name) continue;
      return { name, type: String(ev.eventType || ev.event_type || '').toLowerCase() };
    }
    return null;
  }

  function homeDescribeRunAction(act) {
    const name = `<b>${html(act.name)}</b>`;
    if (act.type.includes('greet')) return `正在向 ${name} 打招呼`;
    if (act.type.includes('resume')) return `正在处理 ${name} 的简历`;
    if (act.type.includes('detail') || act.type.includes('card')) return `正在查看 ${name} 的资料`;
    return `正在跟进 ${name}`;
  }

  // 「下一轮/继续时间」唯一来源 agent-status.nextRunAt(D6);
  // 原型 nextTick() 的 8-18min jitter 假精确推算已废弃,前端不再算第二份时间。
  function formatNextRunAt(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '';
    const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
    const now = new Date();
    const dayKey = formatLocalDate(d);
    if (dayKey === formatLocalDate(now)) return `<b>${hm}</b>`;
    if (dayKey === formatLocalDate(new Date(now.getTime() + 86400000))) return `明天 <b>${hm}</b>`;
    return `<b>${dayKey.slice(5)} ${hm}</b>`;
  }

  /* renderRun:五态一笔写四处 —— #runState / #headStatus / #agentState(+#autoHint/#agentStateAction)/
     标题栏点(用 agent-status 服务端探活缓存的 browserOnline,不镜像 pause 态)。别处不写这些节点。 */
  function renderRun() {
    const runState = $('#runState');
    const headStatus = $('#headStatus');
    const st = $('#agentState');
    const hint = $('#autoHint');
    const action = $('#agentStateAction');
    if (!runState || !headStatus || !st || !hint) return;
    const state = deriveAgentState();
    if (!state) {
      hint.textContent = '加载中…';
      if (action) action.hidden = true;
      return;
    }
    const agent = HOME?.agent || {};
    const reason = agent.reason || '';
    const nextText = formatNextRunAt(agent.nextRunAt);

    // ① #runState:时间的唯一表达位
    if (state === 'paused') runState.textContent = '不会发起新的打招呼';
    else if (state === 'attention' && reason === 'boss_hard_risk_gate') runState.textContent = '确认正常后打开开关恢复';
    else if (state === 'attention') runState.textContent = '处理后自动继续';
    else if (state === 'done') runState.innerHTML = nextText ? `${nextText} 继续` : '明天继续';
    else if (state === 'resting') {
      if (reason === 'no_active_plan') runState.textContent = '先在「寻源计划」里配置工作时段';
      else runState.innerHTML = nextText ? `下一轮 ${nextText}` : '下个工作日继续';
    } else runState.textContent = ''; // working:状态行已表达此刻在干嘛,不再造第二个时间

    // ② 头部状态点
    const HEAD = {
      working: ['running', '运行中'], resting: ['running', '运行中'],
      paused: ['paused', '已暂停'], done: ['running', '今日已完成'], attention: ['error', '需要处理']
    };
    headStatus.className = `status-dot ${HEAD[state][0]}`;
    headStatus.textContent = HEAD[state][1];

    // ③ 状态行(working 文案用 runs/:id/events 增量的 candidateName)
    let cls = 'running';
    let text = '';
    if (state === 'working') {
      const act = reason === 'run_active' ? homeLatestRunCandidateAction() : null;
      if (act) text = `<b>工作中</b> ${homeDescribeRunAction(act)}`;
      else if (reason === 'run_active') text = '<b>工作中</b> 正在按计划寻源';
      else text = '<b>工作中</b> 在工作时段内,等待下一轮';
    } else if (state === 'resting') {
      cls = 'stopped';
      text = reason === 'no_active_plan' ? '<b>休息中</b> 还没配置寻源计划' : '<b>休息中</b> 到点自动接着干';
    } else if (state === 'paused') {
      cls = 'paused';
      text = '<b>已暂停</b> 打开开关才会继续找人';
    } else if (state === 'done') {
      cls = 'running';
      text = '<b>今日已完成</b> 你设的招呼上限已打满';
    } else {
      cls = 'error';
      text = `<b>需要处理</b> ${HOME_ATTENTION_TEXT[reason] || 'BOSS 那边有情况,需要你看一眼'}`;
    }
    st.className = `status-dot agent-state ${cls}${state === 'done' ? ' is-done' : ''}`;
    hint.innerHTML = text;
    if (action) {
      action.textContent = reason === 'boss_hard_risk_gate'
        ? '打开开关恢复'
        : reason === 'boss_identity_changed'
          ? '登录正确账号'
          : reason === 'boss_identity_binding_required'
            ? '去确认身份'
            : '去处理';
      action.hidden = !(state === 'attention' && reason !== 'source_quota_blocked');
    }

    // ④ 标题栏点:Chrome 在线态来自 agent-status 的服务端探活缓存(45s TTL),
    //    与 hydrateShellStatus 的 check-chrome 同语义;绝不镜像自动寻源的暂停态。
    const titleDot = $('.titlebar .status-dot');
    if (titleDot && typeof agent.browserOnline === 'boolean') {
      titleDot.classList.toggle('running', agent.browserOnline);
      titleDot.classList.toggle('paused', !agent.browserOnline);
      const label = agent.browserOnline ? 'Chrome 已连接' : 'Chrome 未连接';
      titleDot.setAttribute('title', label);
      titleDot.setAttribute('aria-label', label);
    }
  }

  /* #bannerSlot 统一组合写手(优先级从上到下:过期/验证 > 历史提示 > 停摆警示):
     ① 过期条:agent-status(attention 且 reason∈{boss_login_required,boss_auth_blocked}),
        「重新登录」接扫码/账号向导;手动关闭后本次会话不再弹(bannerDismissed)。
     ② 历史提示条:历史回放态常驻;措辞「按当前库内数据重算」而非「当日终态」
        (红点漂移/回复回填/删岗级联三事实使终态承诺为假)。
     ③ 停摆警示条:近14天「计划工作日但 0 招呼」→ 把肉眼扫描升级为主动提示(仅今天态,可关;
        这是「下次打开必然发现」的事后审计,不冒领「当天停摆告警」——那是独立待办)。
     组合键防抖:同一组合不重写 slot(agent-status 5s 轮询进来不闪)。 */
  function renderExpiredBanner() {
    const slot = $('#bannerSlot');
    if (!slot || !HOME) return;
    const agent = HOME.agent;
    const bannerReasons = ['boss_login_required', 'boss_identity_changed', 'boss_identity_unverified', 'boss_identity_binding_required', 'boss_auth_blocked', 'boss_verification_required'];
    const expiredShow = Boolean(agent && agent.state === 'attention'
      && bannerReasons.includes(agent.reason)
      && HOME.bannerDismissed !== agent.reason);
    HOME.bannerKey = expiredShow ? agent.reason : '';
    const trend = HOME.trend;
    const stalls = (!homeViewDate && !HOME.stallDismissed && trend)
      ? (trend.rows || []).filter((r) => r.date !== trend.endDate
        && Number((trend.targetByDow || [])[r.dow] || 0) > 0
        && !Number(r.usedLedger || 0)
        && (!trend.earliestDate || r.date >= trend.earliestDate))
      : [];
    const composeKey = `${HOME.bannerKey}|${homeViewDate || ''}|${stalls.map((r) => r.date).join(',')}`;
    if (HOME.bannerComposeKey === composeKey) return;
    HOME.bannerComposeKey = composeKey;
    const closeBtn = '<button class="btn btn-sm btn-ghost btn-icon" type="button" aria-label="关闭提示" data-dismiss-banner><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg></button>';
    const warnIcon = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg>';
    let out = '';
    if (expiredShow) {
      const currentAccount = getCurrentHomeBossAccount() || {};
      const expectedName = currentAccount.boundIdentity || currentAccount.displayName || '当前招聘号';
      const bannerCopy = {
        boss_login_required: {
          title: 'BOSS 登录过期了',
          body: '自动打招呼先暂停了。重新扫码登录后，回到这里确认状态再继续。',
          action: '<button class="btn btn-sm btn-secondary" type="button" data-banner-relogin>重新登录</button>'
        },
        boss_identity_changed: {
          title: 'BOSS 账号不匹配',
          body: `这个招聘号绑定的是「${html(expectedName)}」，但当前 Chrome 登录了其它 BOSS 账号。自动寻源已暂停，请切回正确账号。`,
          action: '<button class="btn btn-sm btn-secondary" type="button" data-banner-relogin>登录正确账号</button>'
        },
        boss_identity_unverified: {
          title: 'BOSS 身份暂时无法确认',
          body: '自动打招呼先暂停了。请刷新 BOSS 页面，确认登录状态正常后再检测。',
          action: '<button class="btn btn-sm btn-secondary" type="button" data-banner-show-browser>带我去处理</button>'
        },
        boss_identity_binding_required: {
          title: '需要确认 BOSS 身份',
          body: '当前招聘号还没有绑定稳定的 BOSS userId。确认身份前不会自动寻源，避免不同招聘号串用。',
          action: '<button class="btn btn-sm btn-secondary" type="button" data-banner-open-settings>去确认身份</button>'
        },
        boss_auth_blocked: {
          title: 'BOSS 需要安全验证',
          body: '自动打招呼先暂停了。到 BOSS 页面完成验证后，回到这里确认状态再继续。',
          action: '<button class="btn btn-sm btn-secondary" type="button" data-banner-show-browser>带我去处理</button>'
        },
        boss_verification_required: {
          title: 'BOSS 需要安全验证',
          body: '自动打招呼先暂停了。到 BOSS 页面完成验证后，回到这里确认状态再继续。',
          action: '<button class="btn btn-sm btn-secondary" type="button" data-banner-show-browser>带我去处理</button>'
        }
      };
      const copy = bannerCopy[agent.reason] || bannerCopy.boss_login_required;
      const title = copy.title;
      const body = copy.body;
      const actionBtn = copy.action;
      out += '<div class="banner banner-warn" role="status" data-kind="expired" style="margin:0 0 var(--space-4)">'
        + warnIcon
        + `<div class="banner-body"><div class="banner-title">${title}</div><span class="text-sm text-2">${body}</span></div>`
        + `<div class="banner-actions">${actionBtn}${closeBtn}</div></div>`;
    }
    if (homeViewDate) {
      const d = new Date(`${homeViewDate}T00:00:00`);
      const daysAgo = Math.round((new Date() - d) / 86400000);
      out += '<div class="banner banner-info" role="status" data-kind="history" style="margin:0 0 var(--space-4)">'
        + '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>'
        + `<div class="banner-body"><span class="text-sm">正在查看 <b>${d.getMonth() + 1}月${d.getDate()}日(${daysAgo}天前)</b>的战报 · 按当前库内数据重算</span></div>`
        + '<div class="banner-actions"><button class="btn btn-sm btn-secondary" type="button" data-back-today>回到今天</button></div></div>';
    } else if (stalls.length) {
      const names = stalls.map((r) => {
        const sd = new Date(`${r.date}T00:00:00`);
        return `${sd.getMonth() + 1}月${sd.getDate()}日`;
      }).join('、');
      // 逐日回看按钮(最近 3 天封顶防按钮墙;更早的靠标题罗列+日历可达);条带已迁分析页,不再指向条带
      const stallBtns = stalls.slice(-3).reverse().map((r) => {
        const sd = new Date(`${r.date}T00:00:00`);
        return `<button class="btn btn-sm btn-secondary" type="button" data-stall-date="${r.date}">回看${sd.getMonth() + 1}月${sd.getDate()}日</button>`;
      }).join('');
      out += '<div class="banner banner-warn" role="status" data-kind="stall" style="margin:0 0 var(--space-4)">'
        + warnIcon
        + `<div class="banner-body"><div class="banner-title">${html(names)} 是计划工作日,但一个招呼都没打</div>`
        + '<span class="text-sm text-2">点日期回看当天到底发生了什么。</span></div>'
        + `<div class="banner-actions">${stallBtns}${closeBtn}</div></div>`;
    }
    slot.innerHTML = out;
  }

  function wireHomeBannerSlot() {
    const slot = $('#bannerSlot');
    if (!slot || slot.dataset.tocBannerBound) return;
    slot.dataset.tocBannerBound = '1';
    slot.addEventListener('click', (event) => {
      if (event.target.closest('[data-banner-relogin]')) {
        event.preventDefault();
        startCurrentBossAccountLoginFromBanner();
        return;
      }
      if (event.target.closest('[data-banner-show-browser]')) {
        event.preventDefault();
        api('/api/toc/browser/window', { method: 'POST', body: JSON.stringify({ action: 'show' }) })
          .then(() => homeToast('已把 BOSS 浏览器带到最前,完成验证后助手会自动继续', 'on'))
          .catch((error) => homeToast(error?.publicMessage || '浏览器未打开或暂不可控', 'off'));
        return;
      }
      if (event.target.closest('[data-banner-open-settings]')) {
        event.preventDefault();
        location.href = 'settings.html#boss';
        return;
      }
      if (event.target.closest('[data-back-today]')) {
        event.preventDefault();
        setHomeViewDate(null);
        return;
      }
      const stallBtn = event.target.closest('[data-stall-date]');
      if (stallBtn) {
        event.preventDefault();
        // stalls 只在今天态渲染,点击进历史态后 banner 自然让位于历史提示条
        setHomeViewDate(stallBtn.dataset.stallDate);
        return;
      }
      if (event.target.closest('[data-dismiss-banner]')) {
        // 按条关闭(过期条/停摆条各自记忆,历史提示条无关闭钮只有「回到今天」)
        const bannerEl = event.target.closest('.banner');
        if (HOME) {
          if (bannerEl?.dataset.kind === 'stall') {
            HOME.stallDismissed = true;
          } else {
            HOME.bannerDismissed = HOME.bannerKey;
            HOME.bannerKey = '';
          }
          HOME.bannerComposeKey = '';
        }
        if (bannerEl) bannerEl.remove();
        else slot.innerHTML = '';
      }
    });
  }

  // ── 交互接线(页内零业务 script,全部落在这里,D5)──────────────────────

  function promptHardGateRecoveryConfirmation({ hint } = {}) {
    return new Promise((resolve) => {
      const old = $('#hardGateRecoveryModal');
      if (old) old.remove();
      const overlay = document.createElement('div');
      overlay.className = 'modal-overlay';
      overlay.id = 'hardGateRecoveryModal';
      overlay.setAttribute('aria-hidden', 'false');
      overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="hardGateRecoveryTitle" aria-describedby="hardGateRecoveryDesc">
        <div class="modal-head">
          <div class="modal-title"><h3 id="hardGateRecoveryTitle">恢复自动寻源</h3><p class="modal-desc" id="hardGateRecoveryDesc">恢复前请确认 BOSS 页面已经正常。恢复后不会补跑错过的任务。</p></div>
          <button class="btn btn-ghost btn-icon" type="button" aria-label="关闭" data-recovery-cancel>✕</button>
        </div>
        <div class="modal-body">
          <div class="banner banner-warn" role="status" style="margin-bottom:var(--space-4)"><div class="banner-body"><div class="banner-title">需要人工确认</div><span class="text-sm text-2">${html(hint || '请先在 Chrome 中确认 BOSS 页面没有登录、安全验证或遮罩异常。')}</span></div></div>
          <p class="text-sm text-2">点击「确认恢复」表示你已确认 BOSS 页面可以继续自动化。</p>
        </div>
        <div class="modal-foot">
          <button class="btn btn-ghost" type="button" data-recovery-cancel>取消</button>
          <button class="btn btn-primary" type="button" data-recovery-confirm>确认恢复</button>
        </div>
      </div>`;
      const lastFocused = document.activeElement;
      document.body.appendChild(overlay);

      const confirmBtn = overlay.querySelector('[data-recovery-confirm]');

      function close(value) {
        document.removeEventListener('keydown', onKey, true);
        overlay.remove();
        if (lastFocused && typeof lastFocused.focus === 'function') lastFocused.focus();
        resolve(value);
      }

      function confirm() {
        close(true);
      }

      function onKey(event) {
        if (!document.body.contains(overlay)) return;
        if (event.key === 'Escape') {
          event.preventDefault();
          close(false);
        }
      }

      overlay.addEventListener('click', (event) => {
        event.stopPropagation();
        if (event.target === overlay || event.target.closest('[data-recovery-cancel]')) {
          close(false);
          return;
        }
        if (event.target.closest('[data-recovery-confirm]')) confirm();
      });
      document.addEventListener('keydown', onKey, true);
      setTimeout(() => confirmBtn?.focus(), 0);
    });
  }

  async function recoverAccountSafetyFromHomeToggle() {
    const safety = getCurrentHomeAccountSafety();
    const hint = safety?.recentEvidence?.recoveryHint || safety?.message || '请先在 Chrome 中确认 BOSS 页面没有登录、安全验证或遮罩异常。';
    const confirmed = await promptHardGateRecoveryConfirmation({ hint });
    if (!confirmed) {
      homeToast('已取消恢复自动化', 'off');
      return null;
    }
    await api('/api/toc/account-safety/recover', {
      method: 'POST',
      body: JSON.stringify({
        acknowledged: true,
        diagnostics: {
          source: 'home_auto_run_toggle',
          reason: HOME?.agent?.reason || null
        }
      })
    });
    const result = await api('/api/runtime-state/resume', {
      method: 'POST',
      body: JSON.stringify({ reason: null })
    });
    homeToast('已恢复自动化，助手会按计划继续执行', 'on');
    homeFetchAccounts(homeToken);
    return result;
  }

  /* 自动寻源开关:直接绑定(新页无内联脚本可覆盖,不再需要旧覆盖模式)。
     乐观切换 + 失败回滚;成功后立即拉一拍 agent-status 取服务端权威五态。
     账号 hard gate 时复用同一个开关作为“恢复自动化”入口:确认后调用 account-safety/recover。 */
  function wireHomeAutoRunToggle() {
    const autoRun = $('#autoRun');
    if (!autoRun || autoRun.dataset.tocRuntimeBound) return;
    autoRun.dataset.tocRuntimeBound = '1';
    autoRun.addEventListener('change', async () => {
      const desiredRunning = autoRun.checked;
      const recoveringHardGate = desiredRunning && isHardGateRecoveryAttention(HOME?.agent?.reason);
      autoRun.disabled = true;
      renderRun(); // 乐观反馈:deriveAgentState 读开关本地态,拨到关立即显示已暂停
      if (!recoveringHardGate) {
        homeToast(desiredRunning ? '自动寻源已开启,助手会按你的节奏继续帮你找人' : '自动寻源已暂停,不会再发起新的打招呼', desiredRunning ? 'on' : 'off');
      }
      try {
        const result = recoveringHardGate
          ? await recoverAccountSafetyFromHomeToggle()
          : await api(desiredRunning ? '/api/runtime-state/resume' : '/api/runtime-state/pause', {
            method: 'POST',
            body: JSON.stringify({ reason: desiredRunning ? null : 'home-toggle' })
          });
        if (!result) {
          autoRun.checked = false;
          return;
        }
        const updated = result.item || result.state || result;
        autoRun.checked = updated.pause_state !== 'paused';
      } catch (error) {
        console.warn('[toc-api] runtime toggle failed', error);
        autoRun.checked = !desiredRunning; // 失败回滚
        homeToast('切换失败,请稍后重试', 'off');
      } finally {
        autoRun.disabled = false;
        renderRun();
        homeFetchAgentStatus(homeToken);
      }
    });
  }

  function wireHomeMoreMenu() {
    const btn = $('#moreBtn');
    const menu = $('#moreMenu');
    if (!btn || !menu || btn.dataset.tocMenuBound) return;
    btn.dataset.tocMenuBound = '1';
    function onDoc(event) {
      if (!menu.contains(event.target) && !btn.contains(event.target)) close();
    }
    function onKey(event) {
      if (event.key === 'Escape') { close(); btn.focus(); }
    }
    function close() {
      menu.hidden = true;
      btn.setAttribute('aria-expanded', 'false');
      document.removeEventListener('click', onDoc, true);
      document.removeEventListener('keydown', onKey, true);
    }
    function open() {
      menu.hidden = false;
      btn.setAttribute('aria-expanded', 'true');
      document.addEventListener('click', onDoc, true);
      document.addEventListener('keydown', onKey, true);
    }
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      if (menu.hidden) open();
      else close();
    });
    menu.addEventListener('click', (event) => {
      if (event.target.closest('.menu-item')) close();
    });
  }

  function wireHomeAgentStateAction() {
    const link = $('#agentStateAction');
    if (!link || link.dataset.tocWired) return;
    link.dataset.tocWired = '1';
    link.addEventListener('click', (event) => {
      event.preventDefault();
      const reason = HOME?.agent?.reason || '';
      if (reason === 'boss_hard_risk_gate') {
        const autoRun = $('#autoRun');
        if (autoRun) autoRun.focus();
        homeToast('确认 BOSS 页面正常后，打开“自动寻源”开关并点击确认恢复即可恢复', 'on');
        return;
      }
      if (reason === 'boss_login_required' || reason === 'boss_identity_changed') {
        startCurrentBossAccountLoginFromBanner();
        return;
      }
      if (reason === 'boss_identity_binding_required') {
        location.href = 'settings.html#boss';
        return;
      }
      if (reason === 'browser_offline' || reason === 'boss_auth_blocked' || reason === 'boss_verification_required' || reason === 'boss_identity_unverified') {
        api('/api/toc/browser/window', { method: 'POST', body: JSON.stringify({ action: 'show' }) })
          .then(() => homeToast('已把 BOSS 浏览器带到最前,处理完后助手会自动继续', 'on'))
          .catch((error) => homeToast(error?.publicMessage || '浏览器未打开或暂不可控', 'off'));
        return;
      }
      openBossAccountManageModal(HOME?.accounts || [], getCurrentBossAccountId());
    });
  }

  /* liveModal:打开时从 events 增量缓存渲染 .tl(与状态行共用同一 afterId 游标,
     不开第二条轮询,B2);foot 三个数字位只由 renderQuota 写。 */
  function renderLiveTimeline() {
    const modal = $('#liveModal');
    if (!modal) return;
    const items = HOME?.events?.items || [];
    const desc = modal.querySelector('.modal-desc');
    if (desc) {
      desc.textContent = items.length
        ? `本机运行记录 · Run #${HOME.events.runId} · 最近 ${Math.min(items.length, 20)} 条动作`
        : '本机运行记录 · 暂无运行记录，发起寻源后会显示最近动作';
    }
    const tl = modal.querySelector('.tl');
    if (!tl) return;
    if (!items.length) {
      tl.innerHTML = '<div class="empty"><h3>暂无运行记录</h3><p>发起真实寻源或同步职位后，本机运行事件会显示在这里。</p></div>';
      return;
    }
    const working = deriveAgentState() === 'working';
    const recent = items.slice(-20);
    tl.innerHTML = recent.map((ev, idx) => {
      const view = formatRunEventForTimeline(ev);
      const isNow = working && idx === recent.length - 1;
      return `<div class="tl-item${isNow ? ' is-now' : ''}"><span class="tl-dot"></span>`
        + `<div class="tl-time">${html(formatDate(ev.occurredAt || ev.occurred_at))}</div>`
        + `<div class="tl-text"><b>${html(view.title)}</b> · ${html(view.subtitle)}</div></div>`;
    }).join('');
  }

  function wireHomeLiveModal() {
    if (document.body.dataset.tocLiveModalBound) return;
    document.body.dataset.tocLiveModalBound = '1';
    // app.js 负责开合;这里只在打开时把增量缓存渲染进去(关闭无需清理,无独立轮询可泄漏)
    document.addEventListener('click', (event) => {
      if (event.target.closest('[data-open-modal="liveModal"]')) renderLiveTimeline();
    });
  }

  function wireRunOnce() {
    $$('#runOnce, #emptyRunOnce, [data-run-once]').forEach((button) => {
      if (!button || button.dataset.tocRunBound) return;
      button.dataset.tocRunBound = '1';
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const label = button.textContent;
        button.disabled = true;
        button.textContent = '正在发起真实寻源…';
        try {
          // 招呼数读寻源计划里配的 manual_once_greet_count(默认 3),不再硬编码
          let targetCount = 3;
          try {
            const status = await getTocStatus();
            const once = Number(status?.settings?.manual_once_greet_count);
            if (Number.isFinite(once) && once > 0) targetCount = Math.min(20, Math.max(1, once));
          } catch (_) {}
          const result = await api('/api/toc/source/run-once', {
            method: 'POST',
            body: JSON.stringify({ targetCount })
          });
          button.textContent = `已发起 Run #${result.runId}`;
          setTimeout(() => { location.href = `logs.html?runId=${encodeURIComponent(result.runId)}`; }, 600);
        } catch (error) {
          console.warn('[toc-api] run once failed', error);
          // LLM 未配置:后端权威返回 llm_config_required(API Key 不回传前端,无法在前端预检,
          // 故以后端判定为准)→ 弹 C 端引导弹层「去配置 AI 评分」,而非只闪一下按钮文案。
          // 先复位按钮,用户关闭弹层后状态正常。
          if (error.payload?.error === 'llm_config_required') {
            button.textContent = label;
            button.disabled = false;
            if (window.AppShell?.openModal && document.getElementById('llmRequiredModal')) {
              window.AppShell.openModal('llmRequiredModal');
            } else {
              const tip = error.publicMessage || '请先在设置中配置 AI 评分后再发起寻源';
              button.textContent = tip;
              button.title = tip;
              setTimeout(() => { button.textContent = label; button.removeAttribute('title'); }, 2400);
            }
            return;
          }
          const message = error.publicMessage || '请先同步职位 / 登录 BOSS';
          button.textContent = message;
          button.title = message;
          setTimeout(() => { button.textContent = label; button.disabled = false; button.removeAttribute('title'); }, 2400);
        }
      }, { capture: true });
    });
  }

  function wireInboxDrainOnce() {
    $$('[data-inbox-drain-once]').forEach((button) => {
      if (!button || button.dataset.tocInboxDrainBound) return;
      button.dataset.tocInboxDrainBound = '1';
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const label = button.textContent;
        button.disabled = true;
        button.textContent = '正在处理新回复…';
        try {
          // 处理新回复数读寻源计划里的 manual_inbox_drain_limit,默认 3 条。
          let maxThreads = 3;
          try {
            const status = await getTocStatus();
            const configured = Number(status?.settings?.manual_inbox_drain_limit);
            if (Number.isFinite(configured) && configured > 0) maxThreads = Math.min(30, Math.max(1, configured));
          } catch (_) {}
          const result = await api('/api/toc/inbox-drain/run-once', {
            method: 'POST',
            body: JSON.stringify({ maxThreads })
          });
          button.textContent = `已发起 Run #${result.runId}`;
          setTimeout(() => { location.href = `logs.html?runId=${encodeURIComponent(result.runId)}`; }, 600);
        } catch (error) {
          console.warn('[toc-api] inbox drain once failed', error);
          const message = error.publicMessage || '当前无法处理新回复';
          button.textContent = message;
          button.title = message;
          setTimeout(() => { button.textContent = label; button.disabled = false; button.removeAttribute('title'); }, 2400);
        }
      }, { capture: true });
    });
  }

  function bossJobStatsLine(job) {
    const asCount = (value) => {
      const n = Number(value ?? 0);
      return Number.isFinite(n) ? n : 0;
    };
    const seen = asCount(job.boss_view_count ?? job.bossViewCount);
    const chatted = asCount(job.boss_communicated_count ?? job.bossCommunicatedCount);
    const interested = asCount(job.boss_interest_count ?? job.bossInterestCount);
    return `看过我 <span class="num-strong">${seen}</span> <span class="dot-sep">·</span> 沟通过 <span class="num-strong">${chatted}</span> <span class="dot-sep">·</span> 感兴趣 <span class="num-strong">${interested}</span>`;
  }

  // ═══════════════════════════════════════════════════════════════════════
  // 数据分析页(analytics)hydration —— 对抗评审裁决「首页瘦身 + 独立深层分析页」
  // 纪律:
  //   · 进页一拍零轮询零写库:不注册 registerHomePoll、两端点均纯 SELECT(a16b86b 只读契约红线);
  //   · 与首页解耦:本块禁读 HOME / homeViewDate,今日柱=进页快照(本页无配额环,无同屏撕裂);
  //   · 单口径红线:率只出现在 cohort 一处(结论卡/岗位表同款归因),周表只放可加日事实不设转化率列;
  //   · 单日深看归宿唯一=首页 #date= 回放(点柱跳转),本页不做第二套单日视图/历史态。
  // ═══════════════════════════════════════════════════════════════════════

  const ANALYTICS = { trend: null, byjob: null };
  let anaInFlight = false;

  async function hydrateAnalytics() {
    if (page !== 'analytics' || !$('#anaStrip')) return;
    wireAnaControls();
    renderAnaAll(); // 首帧骨架
    await anaFetchAll();
  }

  async function anaFetchAll() {
    if (anaInFlight) return; // 手动刷新连点/与 visibilitychange 补拍并发时单飞
    anaInFlight = true;
    const btn = $('#anaRefresh');
    if (btn) btn.disabled = true;
    try {
      // 并行两拍,单请求失败只降对应模块不拖垮整页
      const [trendRes, byjobRes] = await Promise.allSettled([
        api('/api/toc/report-trend?days=28'),
        api('/api/toc/report-byjob-range?days=28')
      ]);
      if (trendRes.status === 'fulfilled') ANALYTICS.trend = trendRes.value || null;
      else console.warn('[toc-api] analytics trend fetch failed', trendRes.reason);
      if (byjobRes.status === 'fulfilled') ANALYTICS.byjob = byjobRes.value || null;
      else console.warn('[toc-api] analytics byjob fetch failed', byjobRes.reason);
      renderAnaAll();
    } finally {
      anaInFlight = false;
      if (btn) btn.disabled = false;
    }
  }

  function renderAnaAll() {
    renderAnaHead();
    renderAnaStrip();
    renderAnaStallNote();
    renderAnaSummary();
    renderAnaWeekTable();
    renderAnaJobTable();
  }

  function renderAnaHead() {
    const sub = $('#anaSub');
    if (!sub) return;
    const trend = ANALYTICS.trend;
    if (!trend) {
      sub.textContent = '近28天 · 加载中…';
      return;
    }
    const d = new Date(trend.generatedAt);
    const p = (x) => String(x).padStart(2, '0');
    sub.textContent = `近${trend.days}天 · 数据截至 ${p(d.getHours())}:${p(d.getMinutes())}`;
  }

  /* renderAnaStrip:近28天工作节奏日柱(自首页条带迁入,剥三处首页耦合:今日柱=行快照无 QUOTA 特判、
     无选中态、点柱=跳首页 #date= 回放)。柱=usedLedger 账本口径,greeted 只进 tooltip 对账;
     0 柱分级:历史工作日 0=红警(停摆证据)/休息日 0=灰短柱(targetByDow 按当前设置近似);
     earliestDate 之前留白不画假 0 柱;列数由 payload 驱动防前后端窗口不同步。 */
  function renderAnaStrip() {
    const host = $('#anaStrip');
    if (!host) return;
    const trend = ANALYTICS.trend;
    if (!trend || !Array.isArray(trend.rows)) {
      host.innerHTML = '<span class="skeleton skeleton-line" style="height:44px;grid-column:1/-1"></span>';
      return;
    }
    const rows = trend.rows;
    host.style.gridTemplateColumns = `repeat(${rows.length}, minmax(0, 1fr))`;
    const earliest = trend.earliestDate || null;
    if (!earliest) {
      host.innerHTML = '<p class="meta-line" style="margin:0;grid-column:1/-1">开始工作后,这里会按天记录完成情况</p>';
      return;
    }
    const endDate = trend.endDate;
    const gen = new Date(trend.generatedAt);
    const genHm = `${String(gen.getHours()).padStart(2, '0')}:${String(gen.getMinutes()).padStart(2, '0')}`;
    const maxUsed = rows.reduce((m, r) => Math.max(m, Number(r.usedLedger) || 0), 1);
    host.innerHTML = rows.map((r) => {
      const d = new Date(`${r.date}T00:00:00`);
      const md = `${d.getMonth() + 1}/${d.getDate()}`;
      if (r.date < earliest) {
        return `<div class="dsb-col is-void" aria-hidden="true"><span class="dsb-track"></span><span class="dsb-tick">${md}</span></div>`;
      }
      const isToday = r.date === endDate;
      const used = Math.max(0, Number(r.usedLedger) || 0);
      const plannedCap = Number((trend.targetByDow || [])[r.dow] || 0);
      const warn = !isToday && plannedCap > 0 && used === 0; // 今天一天没过完不警
      const rest = plannedCap === 0 && used === 0;
      const barH = Math.max(2, Math.round((used / maxUsed) * 44));
      const greeted = Math.max(0, Number(r.greeted) || 0);
      const leads = Math.max(0, Number(r.leads) || 0);
      const replies = Math.max(0, Number(r.replies) || 0);
      const tip = `${d.getMonth() + 1}月${d.getDate()}日 周${HOME_WEEK_CN[d.getDay()]}\n`
        + `打招呼 ${used}(账本口径)· BOSS 扣费口径 ${greeted > 0 ? `约${greeted}` : greeted}\n`
        + `有效线索 ${leads} · 当日收到回复 ${replies > 0 ? `约${replies}` : replies}\n`
        + (plannedCap > 0 ? `计划 ${plannedCap}(按当前设置)` : '休息日(按当前计划近似)')
        + (warn ? '\n⚠ 计划工作日,但一个招呼都没打' : '')
        + (isToday ? `\n进行中 · 截至 ${genHm} · 点击回战报看今天` : '\n点击回战报回放这天');
      const cls = `dsb-col${isToday ? ' is-today' : ''}${warn ? ' is-zero-warn' : ''}${rest ? ' is-rest' : ''}`;
      return `<div class="${cls}" role="link" tabindex="0" data-date="${r.date}" data-tip="${html(tip)}" aria-label="${d.getMonth() + 1}月${d.getDate()}日,打招呼 ${used}">`
        + `<span class="dsb-track"><span class="dsb-bar" style="height:${barH}px"></span></span>`
        + `<span class="dsb-tick">${isToday ? '今天' : md}</span></div>`;
    }).join('');
  }

  /* 停摆脚注:与首页 stall banner 完全同谓词同源 trend 数据(push/pull 分工——banner=下次打开必然发现,
     脚注=留痕归因);健康时整行隐藏保持安静;逐日可点跳首页回放。 */
  function renderAnaStallNote() {
    const host = $('#anaStallNote');
    if (!host) return;
    const trend = ANALYTICS.trend;
    if (!trend || !Array.isArray(trend.rows) || !trend.earliestDate) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    const stalls = trend.rows.filter((r) => r.date !== trend.endDate
      && Number((trend.targetByDow || [])[r.dow] || 0) > 0
      && !Number(r.usedLedger || 0)
      && r.date >= trend.earliestDate);
    if (!stalls.length) {
      host.hidden = true;
      host.innerHTML = '';
      return;
    }
    const links = stalls.map((r) => {
      const d = new Date(`${r.date}T00:00:00`);
      return `<a href="home.html#date=${r.date}">${d.getMonth() + 1}月${d.getDate()}日</a>`;
    }).join('、');
    host.hidden = false;
    host.innerHTML = `⚠ 近${trend.days}天有 <b>${stalls.length}</b> 个计划工作日一个招呼都没打:${links}(点击回看)`;
  }

  /* 周对周结论卡:与首页原结论句同句式同阈值,数据=trend.summary(恒为窗口尾部 14 天,后端 slice 数学保证);
     全页唯一出「率」的地方(cohort 单口径)。 */
  function renderAnaSummary() {
    const el = $('#anaSummary');
    if (!el) return;
    const trend = ANALYTICS.trend;
    if (!trend || !trend.summary) {
      el.innerHTML = '<span class="skeleton skeleton-line w-80" style="height:16px"></span>';
      return;
    }
    if (!trend.earliestDate) {
      el.innerHTML = '<p class="meta-line" style="margin:0">开始工作后,这里会给出周对周对比。</p>';
      return;
    }
    const s = trend.summary;
    if (!s.sufficient) {
      // N=min(days, 实际使用天数):对装机 5 天的用户「近28天」名不副实
      const endD = new Date(`${trend.endDate}T00:00:00`);
      const firstD = new Date(`${trend.earliestDate}T00:00:00`);
      const usedDays = Math.min(trend.days, Math.round((endD - firstD) / 86400000) + 1);
      const total = (trend.rows || []).reduce((n, r) => n + (Number(r.leads) || 0), 0);
      el.innerHTML = `近 ${usedDays} 天共收 <b>${total}</b> 份线索(数据不足两周,暂无对比)`;
      return;
    }
    const last7 = s.last7 || {};
    const prev7 = s.prev7 || {};
    const leadDiff = (Number(last7.leads) || 0) - (Number(prev7.leads) || 0);
    let text = `近7天收 <b>${Number(last7.leads) || 0}</b> 份线索,`
      + (leadDiff === 0 ? '与前7天持平' : leadDiff > 0 ? `比前7天多 <b>${leadDiff}</b> 份` : `比前7天少 <b>${-leadDiff}</b> 份`);
    if (last7.convRate != null && prev7.convRate != null) {
      const dp = last7.convRate - prev7.convRate;
      text += `;招呼→回复转化 <b>${last7.convRate}%</b>,`
        + (Math.abs(dp) < 2 ? '与前7天持平' : dp > 0 ? `比前7天高 ${dp} 个百分点` : `比前7天低 ${-dp} 个百分点`);
    }
    el.innerHTML = `${text}。<span class="ana-note">转化按打招呼那天归因,会随后续回复回填上涨</span>`;
  }

  /* 近四周纯事实表:同一份 trend.rows 前端从尾部每 7 天切桶加总(桶 1/桶 2 与结论卡 last7/prev7 同形,
     数字构造性相等,不存在第二口径);三列全是可加日事实,不设转化率列(防「表算到达日比值 vs
     结论卡 cohort 归因」两数打架,v2 要周转化率必须后端按周下发 cohort)。 */
  function renderAnaWeekTable() {
    const host = $('#anaWeekTable');
    if (!host) return;
    const trend = ANALYTICS.trend;
    if (!trend || !Array.isArray(trend.rows)) {
      host.innerHTML = '<span class="skeleton skeleton-line" style="height:80px"></span>';
      return;
    }
    if (!trend.earliestDate) {
      host.innerHTML = '<p class="meta-line" style="margin:0">开始工作后,这里会按周汇总。</p>';
      return;
    }
    const rows = trend.rows;
    const buckets = [];
    for (let i = 0; i < Math.floor(rows.length / 7); i += 1) {
      const end = rows.length - i * 7;
      buckets.push(rows.slice(end - 7, end)); // buckets[0]=最近一周,展示顺序最近在上
    }
    if (!buckets.length) {
      host.innerHTML = '';
      return;
    }
    const earliest = trend.earliestDate;
    const fmtMd = (s) => {
      const d = new Date(`${s}T00:00:00`);
      return `${d.getMonth() + 1}/${d.getDate()}`;
    };
    const sum = (a, k) => a.reduce((s2, r) => s2 + (Number(r[k]) || 0), 0);
    const bodyRows = buckets.map((b, i) => {
      const from = b[0].date;
      const to = b[b.length - 1].date;
      const label = `${fmtMd(from)}–${fmtMd(to)}${i === 0 ? '<span class="ana-note"> 进行中</span>' : ''}`;
      if (to < earliest) {
        return `<tr><td>${label}</td><td>—</td><td>—</td><td>—</td></tr>`; // 整桶早于最早流水日
      }
      const partialNote = from < earliest ? `<span class="ana-note"> 数据自 ${fmtMd(earliest)} 起</span>` : '';
      return `<tr><td>${label}${partialNote}</td><td>${sum(b, 'usedLedger')}</td><td>${sum(b, 'leads')}</td><td>${sum(b, 'replies')}</td></tr>`;
    }).join('');
    host.innerHTML = '<table class="ana-table"><thead><tr>'
      + '<th>周段</th><th>打招呼<span class="ana-note">(账本)</span></th>'
      + '<th title="按日累计,同一人跨日再出信号会重复计,非去重人数">有效线索</th>'
      + '<th title="按消息到达日统计;与转化率不是同一口径,不能互相核对">当日收到回复</th>'
      + `</tr></thead><tbody>${bodyRows}</tbody></table>`;
  }

  /* 岗位效率对比(近28天):账本打招呼量 + cohort 转化(与结论卡同款归因仅按岗分组);
     contacted<50 显示「样本不足」防小样本误读;v1 不设「有效线索」列(人→岗归属无纯 SELECT 路径)。 */
  function renderAnaJobTable() {
    const host = $('#anaJobTable');
    if (!host) return;
    const byjob = ANALYTICS.byjob;
    if (!byjob) {
      host.innerHTML = '<span class="skeleton skeleton-line" style="height:80px"></span>';
      return;
    }
    const jobs = byjob.jobs || [];
    if (!jobs.length) {
      host.innerHTML = '<p class="meta-line" style="margin:0">近28天还没有打招呼记录。</p>';
      return;
    }
    const bodyRows = jobs.map((j) => {
      const conv = Number(j.contacted) >= 50
        ? `${j.convRate}%`
        : `<span class="ana-note" title="被打招呼 ${Number(j.contacted) || 0} 人,样本不足 50 不出比率">样本不足</span>`;
      return `<tr><td>${html(j.jobName || `岗位 ${j.jobId}`)}</td><td>${Number(j.greets) || 0}</td><td>${conv}</td></tr>`;
    }).join('');
    host.innerHTML = '<table class="ana-table"><thead><tr>'
      + '<th>岗位</th><th>打招呼<span class="ana-note">(账本)</span></th>'
      + '<th title="按打招呼那天归因,会随后续回复回填上涨">招呼→回复转化</th>'
      + `</tr></thead><tbody>${bodyRows}</tbody></table>`;
  }

  function wireAnaControls() {
    const btn = $('#anaRefresh');
    if (btn && !btn.dataset.tocWired) {
      btn.dataset.tocWired = '1';
      btn.addEventListener('click', () => anaFetchAll());
    }
    const strip = $('#anaStrip');
    if (strip && !strip.dataset.tocWired) {
      strip.dataset.tocWired = '1';
      const go = (event) => {
        const col = event.target.closest('.dsb-col');
        if (!col || col.classList.contains('is-void') || !col.dataset.date) return;
        // 单日深看归宿唯一=首页回放(整套历史态语义零新代码复用);今天不带 hash
        const end = ANALYTICS.trend?.endDate;
        location.href = col.dataset.date === end ? 'home.html' : `home.html#date=${col.dataset.date}`;
      };
      strip.addEventListener('click', go);
      strip.addEventListener('keydown', (event) => {
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault();
          go(event);
        }
      });
    }
    if (!document.body.dataset.tocAnaVisBound) {
      document.body.dataset.tocAnaVisBound = '1';
      // 唯一自动钩子:挂机隔夜回来窗口已过期 → 补一拍(防显示昨天的 28 天窗);其余零轮询
      document.addEventListener('visibilitychange', () => {
        if (document.hidden || page !== 'analytics') return;
        const end = ANALYTICS.trend?.endDate;
        if (end && end !== formatLocalDate(new Date())) anaFetchAll();
      });
    }
  }

  async function hydrateJobs() {
    if (!$('#jobsBody')) return;
    const data = await api('/api/jobs');
    const items = Array.isArray(data) ? data : (data.items || []);
    const body = $('#jobsBody');
    body.innerHTML = items.map((job) => {
      const status = normalizeJobStatus(job.status || 'open');
      const open = isJobOpenStatus(status);
      const paused = status === 'paused';
      const sourceDisabled = !open || paused;
      const rowClass = !open ? 'is-offline' : paused ? 'is-paused' : '';
      const bossJobId = job.boss_encrypt_job_id || job.bossEncryptJobId || '';
      const shelfAction = open ? 'close' : 'open';
      const shelfLabel = open ? '关闭' : '打开';
      const sourceHint = !open ? statusLabel(status) : paused ? '寻源已暂停' : '未开启';
      return `<tr data-status="${html(jobRowFilterStatus(status))}" data-name="${html(`${job.job_name || ''} ${job.city || ''}`)}" class="${rowClass}">
        <td class="col-check"><label class="checkbox"><input type="checkbox" class="row-check" aria-label="选择 ${html(job.job_name)}" /><span class="box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><path d="M20 6 9 17l-5-5"/></svg></span></label></td>
        <td class="col-title"><div class="job-title-cell"><span class="jt-name">${html(job.job_name || job.job_key)}</span><span class="jt-meta">${html([job.city, job.salary].filter(Boolean).join(' · ') || 'BOSS 职位')}</span><span class="jt-meta jt-progress">BOSS ${bossJobStatsLine(job)}</span><span class="jt-meta jt-progress">累计 <span class="num-strong">${Number(job.greeted_count || 0)}</span> 打招呼 <span class="dot-sep">·</span> <span class="num-strong">${Number(job.resume_downloaded_count || 0)}</span> 简历</span></div></td>
        <td><span class="badge ${badgeClass(job.status || 'open')}"><span class="dot"></span>${html(statusLabel(job.status || 'open'))}</span></td>
        <td class="col-switch"><span class="switch-cell"><label class="switch"><input type="checkbox" class="job-toggle" ${!sourceDisabled ? 'checked' : ''} ${!open ? 'disabled' : ''} aria-label="${html(job.job_name)} 参与自动寻源" /><span class="track"><span class="thumb"></span></span></label><span class="sleep-hint">${html(sourceHint)}</span></span></td>
        <td class="cell-actions"><div class="row-tools"><button class="btn btn-sm btn-secondary" type="button" title="查看职位 JD、同步信息和寻源进展" data-toc-job-detail="${html(bossJobId)}" data-job-key="${html(job.job_key || '')}">查看详情</button><button class="btn btn-sm btn-secondary" type="button" title="设置该职位的候选人筛选规则" data-toc-config-job="${html(bossJobId)}" data-job-name="${html(job.job_name || job.job_key || '职位')}">配置寻源</button><button class="btn btn-sm btn-secondary" type="button" data-toc-job-shelf="${html(bossJobId)}" data-shelf-action="${html(shelfAction)}" data-job-name="${html(job.job_name || job.job_key || '职位')}">${shelfLabel}</button><a class="btn btn-sm btn-secondary" href="candidates.html?jobKey=${encodeURIComponent(job.job_key || '')}">查看候选人</a></div></td>
      </tr>`;
    }).join('') || '<tr><td colspan="5"><div class="empty"><h3>还没有职位</h3><p>从 BOSS 同步后会在这里展示。</p></div></td></tr>';
    const openCount = items.filter((j) => isJobOpenStatus(j.status)).length;
    const pendingOpenCount = items.filter((j) => jobRowFilterStatus(j.status) === 'pending_open').length;
    const auditFailedCount = items.filter((j) => jobRowFilterStatus(j.status) === 'audit_failed').length;
    const closedCount = items.filter((j) => jobRowFilterStatus(j.status) === 'closed').length;
    setText('#activeBadge', `${openCount} 个开放中`);
    setText('[data-job-count="all"]', items.length);
    setText('[data-job-count="open"]', openCount);
    setText('[data-job-count="pending_open"]', pendingOpenCount);
    setText('[data-job-count="audit_failed"]', auditFailedCount);
    setText('[data-job-count="closed"]', closedCount);
    updateNavCounts({ jobs: items.length });
    setText('#jobsSub', `累计 ${items.reduce((n, j) => n + Number(j.greeted_count || 0), 0)} 次打招呼，${items.reduce((n, j) => n + Number(j.resume_downloaded_count || 0), 0)} 份简历`);
    const syncNote = $('#syncNote');
    if (syncNote) syncNote.innerHTML = '<span class="dot"></span>本机 SQLite 数据';
    wireJobFilterConfig(items);
    wireJobDetail(items);
    wireJobShelfActions();
    wireJobsReconnect();
    wireJobSync();
    document.dispatchEvent(new CustomEvent('toc:jobs-hydrated', { detail: { count: items.length } }));
    if (window.TocJobsPage && typeof window.TocJobsPage.applyFilter === 'function') {
      window.TocJobsPage.applyFilter();
    }
  }

  // 职位详情(只读):点「查看详情」拉 /api/jobs/:id,把 BOSS 真实信息填进原型版富布局 Modal。
  // 布局对齐设计稿(hero/4 指标/JD/本地补充要求/配置摘要/标签/同步来源);所有字段来自 BOSS 同步
  // 落库的真实数据并容错解析,不编造原型里的占位文案。
  const DETAIL_ACTION_LABEL = { request_resume: '求简历', exchange_phone: '换电话', exchange_wechat: '换微信' };

  function detailJdList(el, text, emptyHint) {
    if (!el) return;
    const items = String(text || '').split(/\r?\n+/).map((s) => s.trim()).filter(Boolean);
    if (items.length) {
      el.classList.remove('is-empty');
      el.innerHTML = `<ul>${items.map((line) => `<li>${html(line)}</li>`).join('')}</ul>`;
    } else {
      el.classList.add('is-empty');
      el.textContent = emptyHint;
    }
  }

  function detailCountFilters(obj) {
    let n = 0;
    Object.values(obj || {}).forEach((v) => {
      if (Array.isArray(v)) { if (v.length) n++; }
      else if (v && typeof v === 'object') { if (Object.keys(v).length) n++; }
      else if (v !== '' && v != null && v !== false) n++;
    });
    return n;
  }

  // 主投筛选摘要:后端 sanitize 只存非默认键(全默认=null),故非空对象按键数即「配置了 N 项」。
  // 列表行与详情接口两段渲染都走这里(GET /api/jobs 列表行已带 inbound_filters 列)。
  function detailSummarizeInbound(raw) {
    const count = Object.keys(parseTocJsonObject(raw)).length;
    return count > 0 ? `${count} 项` : '未配置';
  }

  function detailSummarizeAi(job) {
    const cfg = parseTocJsonObject(job.ai_filter_config);
    const enabled = cfg.enabled ?? cfg.enable ?? cfg.on;
    const tier = String(cfg.tier || cfg.grade || cfg.threshold || cfg.level || '').trim();
    if (enabled === false) return '关闭';
    if (tier) return `开启 · ${tier.replace(/\s+/g, '').toUpperCase().split('').join('/')} 级`;
    return '开启'; // toC 默认参与 AI 评估;无显式等级时只标开启
  }

  function detailCollectTags(job) {
    const out = [];
    const push = (arr) => { (Array.isArray(arr) ? arr : []).forEach((x) => { const s = String(x || '').trim(); if (s && !out.includes(s)) out.push(s); }); };
    const kw = parseTocJsonObject(job.resume_keyword_filters);
    if (Array.isArray(kw)) push(kw);
    push(kw.include); push(kw.keywords); push(kw.must); push(kw.any);
    const tagf = parseTocJsonObject(job.tag_filters);
    if (Array.isArray(tagf)) push(tagf);
    push(tagf.include); push(tagf.prefer);
    return out.slice(0, 6);
  }

  function wireJobDetail(jobs) {
    const modal = $('#jobDetailModal');
    if (!modal) return;
    const jobsById = new Map((jobs || []).map((job) => [job.boss_encrypt_job_id || job.bossEncryptJobId || '', job]));

    function fillDetail(job) {
      const status = job.status || 'open';
      const bossJobId = job.boss_encrypt_job_id || job.bossEncryptJobId || '';

      // hero
      setText('#jobDetailTitle', job.job_name || job.job_key || '职位详情');
      const statusEl = $('#jobDetailStatus');
      if (statusEl) { statusEl.className = `badge ${badgeClass(status)}`; statusEl.innerHTML = `<span class="dot"></span>${html(statusLabel(status))}`; }
      const meta = parseTocJsonObject(job.sync_metadata);
      const raw = meta.detailRaw || {};
      // 学历/经验/公司优先取同步落库的现成文案(sync_metadata 顶层,源自 BOSS 列表接口),
      // 编辑接口码表反推的 detailRaw 值只作兜底(其学历可能不准,如本科被误判成高中)。
      const exp = meta.experience || raw.experienceName || raw.experience || '';
      const edu = meta.degree || raw.degreeName || raw.degree || '';
      const company = meta.brandName || raw.company || '';
      const position = meta.positionName || '';
      const metaParts = [job.city, job.salary, exp, edu].filter(Boolean);
      const metaEl = $('#jobDetailMeta');
      if (metaEl) metaEl.innerHTML = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M21 10c0 6-9 12-9 12s-9-6-9-12a9 9 0 0 1 18 0z"/><circle cx="12" cy="10" r="3"/></svg>' + (metaParts.length ? metaParts.map(html).join(' · ') : 'BOSS 职位');
      setText('#jobDetailSync', job.last_synced_at ? `${formatDate(job.last_synced_at)} 已同步` : '尚未同步');
      setText('#jobDetailBossId', bossJobId ? `BOSS ID: ${bossJobId}` : '');

      // 指标(真实累计) + 真实派生 note
      const greeted = Number(job.greeted_count || 0);
      const responded = Number(job.responded_count || 0);
      setText('#jobDetailGreeted', greeted);
      setText('#jobDetailResumes', Number(job.resume_downloaded_count || 0));
      setText('#jobDetailCandidates', Number(job.candidate_count || 0));
      setText('#jobDetailTodo', responded);
      const respNote = $('#jobDetailTodo') && $('#jobDetailTodo').parentElement.querySelector('.jds-note');
      if (respNote) respNote.textContent = greeted > 0 ? `回应率 ${Math.round(responded / greeted * 100)}%` : '';

      // 主栏:JD + 本地补充要求
      detailJdList($('#jobDetailJd'), job.jd_text, '该职位暂无描述,可到 BOSS 查看完整 JD。');
      let req = (job.custom_requirement || '').trim();
      if (req && typeof defaultJobPrompt === 'function' && req === defaultJobPrompt(job)) req = '';
      detailJdList($('#jobDetailRequirement'), req, '尚未填写本地补充要求;可在「配置寻源」里补充,用来帮 AI 判断。');

      // 侧栏:配置摘要
      const filterCount = detailCountFilters(parseTocJsonObject(job.recommend_filters));
      setText('#jobDetailBossFilters', filterCount > 0 ? `${filterCount} 项` : '未配置');
      setText('#jobDetailInbound', detailSummarizeInbound(job.inbound_filters));
      setText('#jobDetailAi', detailSummarizeAi(job));
      const acts = normalizeTocSourcingCustomization(job.sourcing_customization).interactionTypes.map((t) => DETAIL_ACTION_LABEL[t] || t);
      setText('#jobDetailActions', acts.length ? acts.join('、') : '求简历');
      setText('#jobDetailRechat', (job.reply_rule_prompt || '').trim() ? '已自定义' : '默认策略');

      // 侧栏:BOSS 职位信息(同步落库的真实字段,学历/薪资以列表接口现成文案为准)
      setText('#jobDetailCompany', company || '—');
      setText('#jobDetailPosition', position || '—');
      setText('#jobDetailExperience', exp || '—');
      setText('#jobDetailDegree', edu || '—');
      setText('#jobDetailSalary', job.salary || '—');

      // 侧栏:关键标签
      const tags = detailCollectTags(job);
      const tagEl = $('#jobDetailTags');
      if (tagEl) tagEl.innerHTML = tags.length
        ? tags.map((t, i) => `<span class="job-detail-chip ${i < 2 ? 'accent' : i === 2 ? 'success' : ''}">${html(t)}</span>`).join('')
        : '<span class="job-detail-note">未设置关键词标签</span>';

      // 侧栏:同步来源
      const src = { '来源': 'BOSS 职位详情', '发布状态': statusLabel(status), '看过我': job.boss_view_count ?? 0, '沟通过': job.boss_communicated_count ?? 0, '感兴趣': job.boss_interest_count ?? 0, '更新时间': job.last_synced_at ? formatDate(job.last_synced_at) : '—' };
      const srcEl = $('#jobDetailSource');
      if (srcEl) srcEl.innerHTML = Object.keys(src).map((k) => `<div class="src-item"><dt>${html(k)}</dt><dd>${html(src[k])}</dd></div>`).join('');

      // footer
      const candLink = $('#jobDetailCandidatesLink');
      if (candLink) candLink.href = `candidates.html?jobKey=${encodeURIComponent(job.job_key || '')}`;
      const bossBtn = $('#jobDetailBossBtn');
      if (bossBtn) bossBtn.dataset.bossJobId = bossJobId;
      const cfg = $('#jobDetailConfigure');
      if (cfg) cfg.dataset.tocBossJobId = bossJobId;
    }

    $$('[data-toc-job-detail]').forEach((trigger) => {
      if (!trigger || trigger.dataset.tocDetailBound) return;
      trigger.dataset.tocDetailBound = '1';
      trigger.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const bossJobId = trigger.dataset.tocJobDetail || '';
        let job = jobsById.get(bossJobId) || { job_key: trigger.dataset.jobKey || '' };
        // 先用列表里已有数据秒开,再按需懒加载 BOSS 详情补 jd_text。
        fillDetail(job);
        if (window.AppShell?.openModal) window.AppShell.openModal('jobDetailModal');
        else modal.hidden = false;
        if (bossJobId) {
          try {
            const detail = await api(`/api/jobs/${encodeURIComponent(bossJobId)}?hydrateBossDetail=1`);
            const detailedJob = detail.item || detail;
            if (detailedJob && typeof detailedJob === 'object') {
              job = { ...job, ...detailedJob };
              jobsById.set(bossJobId, job);
              if (!modal.hidden) fillDetail(job);
            }
          } catch (detailErr) {
            console.warn('[toc-api] load job detail failed', detailErr);
          }
        }
      }, { capture: true });
    });

    // 「在 BOSS 打开」:在外部浏览器打开该职位的 BOSS 直聘详情页
    const bossBtn = $('#jobDetailBossBtn');
    if (bossBtn && !bossBtn.dataset.tocBound) {
      bossBtn.dataset.tocBound = '1';
      bossBtn.addEventListener('click', () => {
        const id = bossBtn.dataset.bossJobId || '';
        if (id) window.open(`https://www.zhipin.com/job_detail/${encodeURIComponent(id)}.html`, '_blank', 'noopener');
      });
    }

    // 「配置寻源」:关闭详情,复用现有配置流程(触发对应行的配置按钮,它负责拉 detail + 开筛选 Modal)。
    const cfgBtn = $('#jobDetailConfigure');
    if (cfgBtn && !cfgBtn.dataset.tocDetailConfigBound) {
      cfgBtn.dataset.tocDetailConfigBound = '1';
      cfgBtn.addEventListener('click', (event) => {
        event.preventDefault();
        const bossJobId = cfgBtn.dataset.tocBossJobId || '';
        if (window.AppShell?.closeModal) window.AppShell.closeModal(modal);
        else modal.hidden = true;
        const source = document.querySelector(`[data-toc-config-job="${(window.CSS && CSS.escape) ? CSS.escape(bossJobId) : bossJobId}"]`);
        if (source) source.click();
      });
    }
  }

  function wireJobsReconnect() {
    const button = $('#reconnectBtn');
    if (!button || button.dataset.tocReconnectBound) return;
    button.dataset.tocReconnectBound = '1';
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '正在打开 BOSS…';
      try {
        const result = await api('/api/setup/boss-login/start', { method: 'POST', body: '{}' });
        const syncNote = $('#syncNote');
        if (syncNote) syncNote.innerHTML = `<span class="dot"></span>已连接 ${html(result.browserInstance?.cdp_endpoint || '本机 Chrome')}，请完成 BOSS 登录后重新同步职位`;
        button.textContent = '已打开登录页';
      } catch (error) {
        console.warn('[toc-api] jobs reconnect failed', error);
        button.textContent = '打开失败，重试';
        setTimeout(() => { button.textContent = oldText; button.disabled = false; }, 1600);
        return;
      }
      setTimeout(() => { button.textContent = oldText; button.disabled = false; }, 1800);
    }, { capture: true });
  }

  function parseTocJsonObject(raw) {
    if (raw && typeof raw === 'object') return raw;
    if (typeof raw === 'string' && raw.trim()) {
      try {
        const parsed = JSON.parse(raw);
        return parsed && typeof parsed === 'object' ? parsed : {};
      } catch (_) {
        return {};
      }
    }
    return {};
  }

  function normalizeTocSourcingCustomization(raw) {
    const src = parseTocJsonObject(raw);
    const allowed = ['request_resume', 'exchange_phone', 'exchange_wechat'];
    const types = Array.isArray(src.interactionTypes)
      ? allowed.filter((t) => src.interactionTypes.includes(t))
      : [];
    return { ...src, interactionTypes: types.length ? types : ['request_resume'] };
  }

  // followup_image 在 SQLite 里是 text JSON(API 已剥掉 storedPath);mimeType 缺失视为未配置。
  function normalizeFollowupImageMetadata(raw) {
    const meta = parseTocJsonObject(raw);
    return meta && meta.mimeType ? meta : null;
  }

  // 跟进图片已按来源分桶为 { search:{...}, inbound:{...} }(旧库可能仍是顶层单图)。
  // 取某来源「已配置」的那张;mimeType 缺失视为未配置。配置 UI 不做旧单图跨来源兜底。
  function followupImageForSource(raw, source) {
    const meta = parseTocJsonObject(raw);
    const sub = meta && meta[source];
    return sub && sub.mimeType ? sub : null;
  }

  // 本地缓存的 job.followup_image 在按来源上传/删除后同步更新对应子键。
  function mergeFollowupImageSource(raw, source, image) {
    const obj = { ...parseTocJsonObject(raw) };
    if (image) obj[source] = image; else delete obj[source];
    return Object.keys(obj).length ? obj : null;
  }

  function formatTocImageBytes(value) {
    const bytes = Number(value) || 0;
    if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
    if (bytes >= 1024) return `${Math.round(bytes / 1024)} KB`;
    return `${bytes} B`;
  }

  // 跟进图片预览区渲染:有图显示缩略图 + 元数据 + 删除按钮,无图显示空态。
  // source('search'/'inbound')决定操作哪一组 DOM 与取图 url 的 ?source 维度。
  function renderFollowupImage(bossJobId, image, source) {
    const sfx = source ? `_${source}` : '';
    const empty = $(`#followupImageEmpty${sfx}`);
    const preview = $(`#followupImagePreview${sfx}`);
    const thumb = $(`#followupImageThumb${sfx}`);
    const meta = $(`#followupImageMeta${sfx}`);
    const stateBadge = $(`#followupImageState${sfx}`);
    const deleteBtn = $(`#followupImageDeleteBtn${sfx}`);
    const uploadBtn = $(`#followupImageUploadBtn${sfx}`);
    const error = $(`#followupImageError${sfx}`);
    if (!empty || !preview) return;
    if (error) error.hidden = true;
    const hasImage = Boolean(image && bossJobId);
    empty.hidden = hasImage;
    preview.hidden = !hasImage;
    if (deleteBtn) deleteBtn.hidden = !hasImage;
    if (uploadBtn) uploadBtn.textContent = hasImage ? '替换图片' : '上传图片';
    if (stateBadge) stateBadge.textContent = hasImage ? '已配置' : '未配置';
    if (hasImage && thumb) {
      const sourceParam = source ? `&source=${encodeURIComponent(source)}` : '';
      thumb.src = withBossAccountParam(`/api/jobs/${encodeURIComponent(bossJobId)}/followup-image/file?v=${encodeURIComponent(image.updatedAt || image.uploadedAt || '')}${sourceParam}`);
    }
    if (hasImage && meta) {
      const parts = [image.originalName || '跟进图片', formatTocImageBytes(image.sizeBytes)];
      const updatedAt = image.updatedAt || image.uploadedAt || '';
      if (updatedAt) parts.push(`更新于 ${String(updatedAt).slice(0, 16).replace('T', ' ')}`);
      meta.textContent = parts.join(' · ');
    }
  }

  function showFollowupImageError(message, source) {
    const error = $(`#followupImageError${source ? `_${source}` : ''}`);
    if (!error) return;
    error.textContent = message;
    error.hidden = false;
  }

  const FOLLOWUP_IMAGE_MAX_BYTES = 8 * 1024 * 1024;

  // 上传/删除即时生效(与原有端一致,后端 POST/DELETE 即落库),不依赖「保存设置」按钮。
  // 主搜/主投各一组,按来源 ?source= 写对应子键。
  function wireFollowupImageControls(modal) {
    ['search', 'inbound'].forEach((source) => wireFollowupImageControlsForSource(modal, source));
  }

  function wireFollowupImageControlsForSource(modal, source) {
    const sfx = `_${source}`;
    const uploadBtn = $(`#followupImageUploadBtn${sfx}`);
    const deleteBtn = $(`#followupImageDeleteBtn${sfx}`);
    const input = $(`#followupImageInput${sfx}`);
    if (!uploadBtn || !input || uploadBtn.dataset.tocImageBound) return;
    uploadBtn.dataset.tocImageBound = '1';
    const sourceQuery = `?source=${encodeURIComponent(source)}`;

    uploadBtn.addEventListener('click', (event) => {
      event.preventDefault();
      input.click();
    });

    input.addEventListener('change', async () => {
      const file = input.files && input.files[0];
      input.value = '';
      const bossJobId = modal.dataset.tocBossJobId || '';
      if (!file || !bossJobId) return;
      if (!['image/png', 'image/jpeg'].includes(file.type)) {
        showFollowupImageError('仅支持 PNG/JPEG 图片。', source);
        return;
      }
      if (file.size > FOLLOWUP_IMAGE_MAX_BYTES) {
        showFollowupImageError('图片过大，最大支持 8MB。', source);
        return;
      }
      uploadBtn.disabled = true;
      try {
        const result = await api(`/api/jobs/${encodeURIComponent(bossJobId)}/followup-image${sourceQuery}`, {
          method: 'POST',
          headers: {
            'Content-Type': file.type,
            'X-File-Name': encodeURIComponent(file.name || 'followup-image')
          },
          body: file
        });
        const job = modal._tocJobsById?.get(bossJobId);
        if (job) job.followup_image = mergeFollowupImageSource(job.followup_image, source, result.image || null);
        renderFollowupImage(bossJobId, result.image || null, source);
      } catch (err) {
        console.warn('[toc-api] upload followup image failed', err);
        showFollowupImageError(err.publicMessage || '上传失败，请稍后重试。', source);
      } finally {
        uploadBtn.disabled = false;
      }
    });

    if (deleteBtn) {
      deleteBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        const bossJobId = modal.dataset.tocBossJobId || '';
        if (!bossJobId) return;
        deleteBtn.disabled = true;
        try {
          await api(`/api/jobs/${encodeURIComponent(bossJobId)}/followup-image${sourceQuery}`, { method: 'DELETE' });
          const job = modal._tocJobsById?.get(bossJobId);
          if (job) job.followup_image = mergeFollowupImageSource(job.followup_image, source, null);
          renderFollowupImage(bossJobId, null, source);
        } catch (err) {
          console.warn('[toc-api] delete followup image failed', err);
          showFollowupImageError(err.publicMessage || '删除失败，请稍后重试。', source);
        } finally {
          deleteBtn.disabled = false;
        }
      });
    }
  }

  function collectSourcingActionTypes() {
    const allowed = ['request_resume', 'exchange_phone', 'exchange_wechat'];
    const labelToType = { '求简历': 'request_resume', '换电话': 'exchange_phone', '换微信': 'exchange_wechat' };
    const picked = $$('#filterModal [data-chip-group="actions"] .chip.is-active')
      .map((c) => c.dataset.value || labelToType[(c.textContent || '').trim()])
      .filter((type) => allowed.includes(type));
    return picked.length ? picked : ['request_resume'];
  }

  function hydrateSourcingActionChips(sourcingCustomization) {
    const group = $('#filterModal [data-chip-group="actions"]');
    if (!group) return;
    const types = new Set(normalizeTocSourcingCustomization(sourcingCustomization).interactionTypes);
    const labelToType = { '求简历': 'request_resume', '换电话': 'exchange_phone', '换微信': 'exchange_wechat' };
    group.querySelectorAll('.chip').forEach((chip) => {
      const type = chip.dataset.value || labelToType[(chip.textContent || '').trim()];
      chip.classList.toggle('is-active', Boolean(type && types.has(type)));
    });
    const counter = $('#filterModal [data-count-for="actions"]');
    if (counter) counter.textContent = `已选 ${Math.max(1, types.size)}`;
  }

  // 自动发图触发条件(简历/手机号/微信 多选):走 sourcing_customization.followupImageSendTriggers。
  // 与 interactionTypes 不同,允许空选(= 关闭自动发图);未配置时后端默认 phone/wechat。
  function collectFollowupImageTriggers() {
    const allowed = ['resume', 'phone', 'wechat'];
    return $$('#filterModal [data-chip-group="imageTriggers"] .chip.is-active')
      .map((c) => c.dataset.value)
      .filter((type) => allowed.includes(type));
  }

  function hydrateFollowupImageTriggerChips(sourcingCustomization) {
    const group = $('#filterModal [data-chip-group="imageTriggers"]');
    if (!group) return;
    let customization = sourcingCustomization;
    if (typeof customization === 'string') {
      try { customization = JSON.parse(customization); } catch (_) { customization = null; }
    }
    const saved = customization?.followupImageSendTriggers;
    const types = new Set(Array.isArray(saved) ? saved : ['phone', 'wechat']);
    group.querySelectorAll('.chip').forEach((chip) => {
      chip.classList.toggle('is-active', types.has(chip.dataset.value));
    });
  }

  // 主搜/主投固定话术(拿到联系方式后随引导图片发送的固定文本)→ sourcing_customization.followupActions。
  // 留空的来源不带上(后端 sanitize 会丢弃),实现「清空话术 = 移除该来源」。
  function collectFollowupCaptions() {
    const out = {};
    ['search', 'inbound'].forEach((source) => {
      const el = $(`#followupCaption_${source}`);
      const caption = (el?.value || '').trim();
      if (caption) out[source] = { caption };
    });
    return out;
  }

  function hydrateFollowupCaptions(sourcingCustomization) {
    let customization = sourcingCustomization;
    if (typeof customization === 'string') {
      try { customization = JSON.parse(customization); } catch (_) { customization = null; }
    }
    const actions = customization?.followupActions || {};
    ['search', 'inbound'].forEach((source) => {
      const el = $(`#followupCaption_${source}`);
      if (el) el.value = actions?.[source]?.caption || '';
    });
  }

  function wireJobFilterConfig(jobs) {
    const modal = $('#filterModal');
    const save = $('#saveFilters');
    if (!modal || !save) return;
    const jobsById = new Map((jobs || []).map((job) => [job.boss_encrypt_job_id || job.bossEncryptJobId || '', job]));
    modal._tocJobsById = jobsById;
    wireFollowupImageControls(modal);

    $$('[data-toc-config-job]').forEach((button) => {
      if (!button || button.dataset.tocConfigBound) return;
      button.dataset.tocConfigBound = '1';
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const bossJobId = button.dataset.tocConfigJob || '';
        let job = jobsById.get(bossJobId) || {};
        if (bossJobId) {
          try {
            const detail = await api(`/api/jobs/${encodeURIComponent(bossJobId)}`);
            const detailedJob = detail.item || detail;
            if (detailedJob && typeof detailedJob === 'object') {
              job = { ...job, ...detailedJob };
              jobsById.set(bossJobId, job);
            }
          } catch (detailErr) {
            console.warn('[toc-api] load job detail for filter modal failed', detailErr);
          }
        }
        modal.dataset.tocBossJobId = bossJobId;
        setText('#filterJobName', job.job_name || button.dataset.jobName || '职位');
        const requirementInput = $('#jobCustomRequirement');
        if (requirementInput) {
          // 历史版本曾把自动生成的评估 prompt 存进 custom_requirement;那段文本不是用户
          // 写的附加条件,回填时识别为默认值显示为空,避免它继续混进沟通 prompt。
          const savedRequirement = job.custom_requirement || '';
          requirementInput.value = savedRequirement === defaultJobPrompt(job) ? '' : savedRequirement;
        }
        const knowledgeInput = $('#jobEnterpriseKnowledge');
        if (knowledgeInput) knowledgeInput.value = job.enterprise_knowledge || '';
        const replyRuleInput = $('#jobReplyRulePrompt');
        if (replyRuleInput) replyRuleInput.value = job.reply_rule_prompt || '';
        renderFollowupImage(bossJobId, followupImageForSource(job.followup_image, 'search'), 'search');
        renderFollowupImage(bossJobId, followupImageForSource(job.followup_image, 'inbound'), 'inbound');
        // 回填 BOSS 推荐筛选 + 本地初筛字段。recommend_filters 是 SQLite text 列(JSON 字符串/
        // null/已是对象),hydrate 前容错 JSON.parse;未配置或解析失败 → 中性默认,保证切换职位干净。
        if (window.TocJobFilters) {
          const parsed = parseTocJsonObject(job.recommend_filters);
          window.TocJobFilters.hydrate(Object.keys(parsed).length ? parsed : window.TocJobFilters.defaults());
          // 主投筛选(第 2 步)回填:必须在 hydrate 之后调用 —— hydrateRecommendFilters 的复位
          // 选择器会顺带清掉 zt chips,后调才能把 inbound_filters 的值重新落上去。
          if (typeof window.TocJobFilters.hydrateInbound === 'function') {
            const parsedInbound = parseTocJsonObject(job.inbound_filters);
            window.TocJobFilters.hydrateInbound(Object.keys(parsedInbound).length ? parsedInbound : window.TocJobFilters.inboundDefaults());
          }
        }
        hydrateSourcingActionChips(job.sourcing_customization);
        hydrateFollowupImageTriggerChips(job.sourcing_customization);
        hydrateFollowupCaptions(job.sourcing_customization);
        const error = $('#saveError');
        if (error) error.hidden = true;
        if (window.AppShell?.openModal) window.AppShell.openModal('filterModal');
        else modal.hidden = false;
      }, { capture: true });
    });

    if (save.dataset.tocFilterSaveBound) return;
    save.dataset.tocFilterSaveBound = '1';
    save.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const bossJobId = modal.dataset.tocBossJobId || '';
      const requirementInput = $('#jobCustomRequirement');
      const knowledgeInput = $('#jobEnterpriseKnowledge');
      const saveLabel = $('#saveLabel');
      const error = $('#saveError');
      const errorMsg = $('#saveErrorMsg');
      if (!bossJobId) {
        if (errorMsg) errorMsg.textContent = '请先选择一个已同步到本机的 BOSS 职位';
        if (error) error.hidden = false;
        return;
      }
      if (error) error.hidden = true;
      const oldLabel = saveLabel?.textContent || '保存设置';
      save.disabled = true;
      if (saveLabel) saveLabel.textContent = '保存中…';
      try {
        const customRequirement = (requirementInput?.value || '').trim();
        const result = await api(`/api/jobs/${encodeURIComponent(bossJobId)}/custom-requirement`, {
          method: 'PATCH',
          body: JSON.stringify({ customRequirement })
        });
        const updated = result.item || result;
        // 企业知识库与附加条件并列保存(各自独立 PATCH,后端同为 jobs 行文本列)。
        const enterpriseKnowledge = (knowledgeInput?.value || '').trim();
        const knowledgeResult = await api(`/api/jobs/${encodeURIComponent(bossJobId)}/enterprise-knowledge`, {
          method: 'PATCH',
          body: JSON.stringify({ enterpriseKnowledge })
        });
        const updatedKnowledge = knowledgeResult.item || knowledgeResult;
        // 回复规则 prompt:同为 jobs 行文本列,followup/复聊生成回复时注入,可判定无需回复。
        const replyRuleInput = $('#jobReplyRulePrompt');
        const replyRulePrompt = (replyRuleInput?.value || '').trim();
        const replyRuleResult = await api(`/api/jobs/${encodeURIComponent(bossJobId)}/reply-rule-prompt`, {
          method: 'PATCH',
          body: JSON.stringify({ replyRulePrompt })
        });
        const updatedReplyRule = replyRuleResult.item || replyRuleResult;
        // 主保存:整组 recommend_filters 落库(对齐原有端 saveJobRecommendFilters)。失败走下方 catch
        // 报「保存失败」。仅当内联集成口已就绪时执行(防御 toc-api 先于内联脚本加载的极端时序)。
        let collectedFilters = null;
        if (window.TocJobFilters) {
          collectedFilters = window.TocJobFilters.collect();
          await api(`/api/jobs/${encodeURIComponent(bossJobId)}/recommend-filters`, {
            method: 'PATCH',
            body: JSON.stringify({ recommendFilters: collectedFilters })
          });
        }
        // 主投筛选(inbound_filters,第 2 步)整组落库:服务端白名单清洗只存非默认键,
        // 全默认存 null —— 回写以返回 item 为准(null 也是有效值,表示未配置)。
        let savedInboundFilters = null;
        let hasSavedInboundFilters = false;
        if (window.TocJobFilters && typeof window.TocJobFilters.collectInbound === 'function') {
          const inboundResult = await api(`/api/jobs/${encodeURIComponent(bossJobId)}/inbound-filters`, {
            method: 'PATCH',
            body: JSON.stringify({ inboundFilters: window.TocJobFilters.collectInbound() })
          });
          savedInboundFilters = (inboundResult.item || inboundResult)?.inbound_filters ?? null;
          hasSavedInboundFilters = true;
        }
        // jobs 第5步「拿到人之后」交互方式 → sourcing_customization.interactionTypes(与 custom-requirement
        // 不同 store;失败只 warn,不回滚已存的 custom-requirement 成功态)。followup-loop 默认 ['request_resume']。
        let savedSourcing = null;
        try {
          // 仅当第5步「拿到人之后」UI 已 port(actions chip 区存在)时才写 —— 避免 port 前
          // 无条件写 ['request_resume'] 覆盖掉用户已有的 interactionTypes。
          const actionsGroup = $('#filterModal [data-chip-group="actions"]');
          if (actionsGroup) {
            const picked = collectSourcingActionTypes();
            const partial = { interactionTypes: picked };
            // 自动发图触发条件(简历/手机号/微信)与 interactionTypes 同 store,一次 PATCH 带上。
            if ($('#filterModal [data-chip-group="imageTriggers"]')) {
              partial.followupImageSendTriggers = collectFollowupImageTriggers();
            }
            // 主搜/主投固定话术(followupActions)同 store 一并 PATCH;留空来源不带,等价移除。
            if ($('#followupCaption_search') || $('#followupCaption_inbound')) {
              partial.followupActions = collectFollowupCaptions();
            }
            const sourcingResult = await patchSourcingCustomization(bossJobId, partial);
            savedSourcing = (sourcingResult.item || sourcingResult)?.sourcing_customization || partial;
          }
        } catch (interactionErr) {
          console.warn('[toc-api] save interactionTypes failed', interactionErr);
          throw interactionErr;
        }
        const job = modal._tocJobsById?.get(bossJobId);
        if (job) {
          job.custom_requirement = updated.custom_requirement ?? customRequirement;
          job.enterprise_knowledge = updatedKnowledge.enterprise_knowledge ?? enterpriseKnowledge;
          job.reply_rule_prompt = updatedReplyRule.reply_rule_prompt ?? replyRulePrompt;
          // 写回本地缓存,重开 Modal 时 hydrate 能拿到刚保存的筛选项。
          if (collectedFilters) job.recommend_filters = collectedFilters;
          if (hasSavedInboundFilters) job.inbound_filters = savedInboundFilters;
          if (savedSourcing) job.sourcing_customization = savedSourcing;
        }
        if (saveLabel) saveLabel.textContent = '已保存到本机';
        setTimeout(() => {
          if (window.AppShell?.closeModal) window.AppShell.closeModal(modal);
          else modal.hidden = true;
          save.disabled = false;
          if (saveLabel) saveLabel.textContent = oldLabel;
        }, 500);
      } catch (err) {
        console.warn('[toc-api] save job filter failed', err);
        if (errorMsg) errorMsg.textContent = '保存失败，请稍后重试';
        if (error) error.hidden = false;
        save.disabled = false;
        if (saveLabel) saveLabel.textContent = oldLabel;
      }
    }, { capture: true });
  }

  function defaultJobPrompt(job) {
    const name = job.job_name || job.job_key || '当前职位';
    const meta = [job.city, job.salary, job.experience].filter(Boolean).join('，');
    return `请作为资深招聘顾问，为「${name}${meta ? `（${meta}）` : ''}」筛选候选人。重点判断硬性匹配、项目质量、稳定性与沟通意愿；输出 A/B/C 评级、一句话理由、命中点与红旗。C 级直接跳过，不执行打招呼。`;
  }

  function wireJobShelfActions() {
    $$('[data-toc-job-shelf]').forEach((button) => {
      if (!button || button.dataset.tocShelfBound) return;
      button.dataset.tocShelfBound = '1';
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const bossJobId = button.dataset.tocJobShelf || '';
        const action = button.dataset.shelfAction || '';
        if (!bossJobId || !['open', 'close'].includes(action)) return;
        const jobName = button.dataset.jobName || '该职位';
        if (action === 'close' && !window.confirm(`确定要在 BOSS 关闭「${jobName}」吗？`)) return;
        const oldText = button.textContent;
        const nextText = action === 'open' ? '打开中…' : '关闭中…';
        button.disabled = true;
        button.textContent = nextText;
        try {
          const result = await api(`/api/jobs/${encodeURIComponent(bossJobId)}/shelf`, {
            method: 'POST',
            body: JSON.stringify({ action })
          });
          const syncNote = $('#syncNote');
          if (syncNote) syncNote.innerHTML = `<span class="dot"></span>${action === 'open' ? '已打开' : '已关闭'} · Run #${html(result.runId || '')}`;
          await hydrateJobs();
        } catch (error) {
          console.warn('[toc-api] job shelf action failed', error);
          button.textContent = error.publicMessage || '操作失败，重试';
          setTimeout(() => { button.textContent = oldText; button.disabled = false; }, 1800);
        }
      }, { capture: true });
    });
  }

  function wireJobSync() {
    $$('#syncBtn, #syncJobsBtn, #resyncBtn, #zeroResyncBtn, #errRetryBtn, [data-toc-sync-jobs]').forEach((button) => {
      if (!button || button.dataset.tocSyncBound) return;
      button.dataset.tocSyncBound = '1';
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const oldText = button.textContent;
        button.disabled = true;
        const syncLabel = $('#syncLabel');
        if (syncLabel) syncLabel.textContent = '同步中…';
        button.textContent = button.id === 'syncBtn' ? oldText : '同步中…';
        try {
          const result = await api('/api/toc/jobs/sync', { method: 'POST', body: '{}' });
          const syncNote = $('#syncNote');
          if (syncNote) syncNote.innerHTML = `<span class="dot"></span>真实同步已发起 · Run #${html(result.runId || '')}`;
          const run = await waitForTocRun(result.runId);
          if (run?.status === 'failed' || run?.status === 'stopped') {
            throw new Error(`job sync ${run.status}`);
          }
          if (run?.timedOut) {
            throw new Error('job sync still running');
          }
          if ($('#jobsBody')) {
            await hydrateJobs();
          }
          if (syncLabel) syncLabel.textContent = '从 BOSS 同步';
          button.textContent = oldText;
          button.disabled = false;
        } catch (error) {
          console.warn('[toc-api] job sync failed', error);
          const message = error?.publicMessage || error?.payload?.message || '同步失败，请重试';
          const syncNote = $('#syncNote');
          if (syncNote) syncNote.innerHTML = `<span class="dot danger"></span>${html(message)}`;
          if (syncLabel) syncLabel.textContent = '从 BOSS 同步';
          button.textContent = message.length <= 8 ? message : '同步失败，重试';
          setTimeout(() => { button.textContent = oldText; button.disabled = false; }, 1600);
        }
      }, { capture: true });
    });
  }

  async function loadAllCandidatePages() {
    const first = await api('/api/candidates?page=1&pageSize=100');
    const firstItems = first.items || [];
    const pagination = first.pagination || {};
    const totalPages = Math.max(1, Number(pagination.totalPages) || 1);
    if (totalPages <= 1) {
      return { items: firstItems, total: pagination.total ?? firstItems.length };
    }

    const items = firstItems.slice();
    for (let page = 2; page <= totalPages; page += 1) {
      const result = await api(`/api/candidates?page=${page}&pageSize=100`);
      items.push(...(result.items || []));
    }
    return { items, total: pagination.total ?? items.length };
  }

  async function hydrateCandidates() {
    if (!$('#cand-list')) return;
    wireCandidateRefresh('#btn-reload');
    const [candidates, jobs] = await Promise.all([loadAllCandidatePages(), api('/api/jobs')]);
    const items = candidates.items || [];
    const jobItems = Array.isArray(jobs) ? jobs : (jobs.items || []);
    const state = candidateState();
    state.items = items;
    state.jobs = jobItems;
    state.total = candidates.total ?? items.length;
    Object.assign(state, restoreCandidateFilterState());

    const select = $('#job-filter');
    if (select) {
      select.innerHTML = '<option value="all">全部岗位</option>' + jobItems.map((j) => `<option value="${html(j.job_key)}">${html(j.job_name || j.job_key)}</option>`).join('');
      select.value = jobItems.some((job) => job.job_key === state.jobKey) ? state.jobKey : 'all';
      state.jobKey = select.value;
    }
    applyCandidateFilterControls();

    updateNavCounts({ jobs: jobItems.length, candidates: state.total });
    try {
      await hydratePageRuntimeStatus();
    } catch (error) {
      console.warn('[toc-api] candidate runtime status hydrate failed', error);
    }
    renderCandidateViews();
    wireCandidateFilters();
    wireCandidateDownloads();
  }

  function candidateState() {
    if (!window.__tocCandidateState) {
      window.__tocCandidateState = { items: [], jobs: [], total: 0, stage: 'all', jobKey: 'all', keyword: '', mode: 'lookup', dataStatus: 'all', dataResume: 'all', dataPhone: 'all', dataWechat: 'all', dataDateField: 'last_activity', dataDateFrom: '', dataDateTo: '', selected: new Set(), openAi: new Set(), currentPage: 1, pageSize: 20, downloadLastFocus: null };
    }
    window.__tocCandidateState.currentPage = Math.max(1, Number(window.__tocCandidateState.currentPage) || 1);
    window.__tocCandidateState.pageSize = CANDIDATE_PAGE_SIZE_VALUES.includes(Number(window.__tocCandidateState.pageSize)) ? Number(window.__tocCandidateState.pageSize) : 20;
    if (!(window.__tocCandidateState.selected instanceof Set)) window.__tocCandidateState.selected = new Set(window.__tocCandidateState.selected || []);
    if (!(window.__tocCandidateState.openAi instanceof Set)) window.__tocCandidateState.openAi = new Set(window.__tocCandidateState.openAi || []);
    return window.__tocCandidateState;
  }

  function applyCandidateFilterControls() {
    const state = candidateState();
    const search = $('#candidate-search');
    if (search && search.value !== state.keyword) search.value = state.keyword || '';
    const select = $('#job-filter');
    if (select && select.value !== state.jobKey) select.value = state.jobKey || 'all';
    [
      ['#data-status-filter', 'dataStatus'],
      ['#data-resume-filter', 'dataResume'],
      ['#data-phone-filter', 'dataPhone'],
      ['#data-wechat-filter', 'dataWechat'],
      ['#data-date-field', 'dataDateField'],
      ['#data-date-from', 'dataDateFrom'],
      ['#data-date-to', 'dataDateTo']
    ].forEach(([selector, key]) => {
      const el = $(selector);
      if (el && el.value !== String(state[key] || '')) el.value = state[key] || '';
    });
  }

  function candidateHasResume(candidate) {
    const lifecycle = String(candidate.lifecycle_status || '').toLowerCase();
    const resume = String(candidate.resume_state || '').toLowerCase();
    return ['resume_received', 'resume_downloaded'].includes(lifecycle)
      || ['received', 'downloaded'].includes(resume)
      || Boolean(candidate.resume_path || candidate.resume_received_at);
  }

  function candidateHasPhone(candidate) {
    return Boolean(String(candidate.phone || '').trim());
  }

  function candidateHasWechat(candidate) {
    return Boolean(String(candidate.wechat || '').trim());
  }

  function shanghaiDateKey(value) {
    if (!value) return '';
    const normalized = value instanceof Date ? value : normalizeDisplayDateInput(value);
    const date = normalized instanceof Date ? normalized : new Date(normalized);
    if (Number.isNaN(date.getTime())) return '';
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'Asia/Shanghai',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).formatToParts(date).reduce((acc, part) => {
      if (part.type !== 'literal') acc[part.type] = part.value;
      return acc;
    }, {});
    return parts.year && parts.month && parts.day ? `${parts.year}-${parts.month}-${parts.day}` : '';
  }

  function candidateTouchedToday(candidate) {
    const today = shanghaiDateKey(new Date());
    if (!today) return false;
    if ([candidate.last_outbound_at, candidate.last_inbound_at].some((value) => shanghaiDateKey(value) === today)) return true;
    return String(candidate.lifecycle_status || '').toLowerCase() === 'greeted' && shanghaiDateKey(candidate.created_at) === today;
  }

  function candidateHasReply(candidate) {
    const lifecycle = String(candidate.lifecycle_status || '').toLowerCase();
    return ['responded', 'replied', 'resume_requested', 'resume_received', 'resume_downloaded'].includes(lifecycle) || Boolean(candidate.last_inbound_at);
  }

  function candidateStage(candidate) {
    if (candidateHasResume(candidate)) return 'resume_received';
    if (candidateHasReply(candidate)) return 'responded';
    return 'greeted';
  }

  function candidateIsUnfit(candidate) {
    return String(candidate.guard_status || '').toLowerCase() === 'unsuitable'
      || String(candidate.lifecycle_status || '').toLowerCase() === 'skipped';
  }

  function candidateMatchesStage(candidate, stage) {
    if (stage === 'all') return true;
    if (stage === 'today') return candidateTouchedToday(candidate);
    if (stage === 'replied') return candidateHasReply(candidate);
    if (stage === 'resume') return candidateHasResume(candidate);
    if (stage === 'phone') return candidateHasPhone(candidate);
    if (stage === 'wechat') return candidateHasWechat(candidate);
    if (stage === 'unfit') return candidateIsUnfit(candidate);
    return true;
  }

  function candidateSearchText(candidate) {
    // 默认候选人页是一等搜索定位入口:姓名 / Geek ID / 岗位 / 手机号 / 微信。
    // 学校、学历、经验、城市等画像字段留给数据 / 导出模式筛选与宽表阅读,避免默认搜索召回过宽。
    return [
      candidate.name, candidate.boss_encrypt_geek_id, candidate.job_name, candidate.phone, candidate.wechat
    ].map((value) => String(value || '').trim()).filter(Boolean).join(' ').toLowerCase();
  }

  function candidateMatchesKeyword(candidate, keyword) {
    const q = String(keyword || '').trim().toLowerCase();
    return !q || candidateSearchText(candidate).includes(q);
  }

  function candidateResumeState(candidate) {
    const resume = String(candidate.resume_state || '').toLowerCase();
    const lifecycle = String(candidate.lifecycle_status || '').toLowerCase();
    if (resume) return resume;
    if (lifecycle === 'resume_downloaded') return 'downloaded';
    if (lifecycle === 'resume_received') return 'received';
    if (lifecycle === 'resume_requested') return 'requested';
    return 'not_requested';
  }

  function candidateDateValue(candidate, field) {
    if (field === 'created_at') return candidate.created_at;
    if (field === 'resume_received_at') return candidate.resume_received_at;
    return candidate.last_activity_at || candidate.last_inbound_at || candidate.last_outbound_at || candidate.created_at;
  }

  function candidateMatchesDateRange(candidate, field, from, to) {
    if (!from && !to) return true;
    const key = shanghaiDateKey(candidateDateValue(candidate, field));
    if (!key) return false;
    if (from && key < from) return false;
    if (to && key > to) return false;
    return true;
  }

  function candidateMatchesDataFilters(candidate, state) {
    if (state.mode !== 'data') return true;
    const status = String(state.dataStatus || 'all');
    if (status !== 'all' && String(candidate.lifecycle_status || '').toLowerCase() !== status) return false;
    const resume = String(state.dataResume || 'all');
    if (resume !== 'all' && candidateResumeState(candidate) !== resume) return false;
    if (state.dataPhone === 'collected' && !candidateHasPhone(candidate)) return false;
    if (state.dataPhone === 'not_collected' && candidateHasPhone(candidate)) return false;
    if (state.dataWechat === 'collected' && !candidateHasWechat(candidate)) return false;
    if (state.dataWechat === 'not_collected' && candidateHasWechat(candidate)) return false;
    return candidateMatchesDateRange(candidate, state.dataDateField, state.dataDateFrom, state.dataDateTo);
  }

  function candidateAvatarClass(candidate) {
    const seed = String(candidate.name || candidate.boss_encrypt_geek_id || candidate.id || 'candidate');
    let hash = 0;
    for (let index = 0; index < seed.length; index += 1) {
      hash = ((hash << 5) - hash + seed.charCodeAt(index)) | 0;
    }
    return `c${Math.abs(hash) % 6 + 1}`;
  }

  function candidateAvatarText(candidate) {
    const value = String(candidate.name || candidate.boss_encrypt_geek_id || '候').trim();
    return value.slice(0, 1) || '候';
  }

  function candidateFactList(value) {
    if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
    return String(value || '').split(/[·,，、;；]/).map((item) => item.trim()).filter(Boolean);
  }

  function candidateAiProfile(candidate) {
    const profile = metadataObject(candidate.profile_metadata);
    const workflow = metadataObject(candidate.workflow_metadata);
    const ai = metadataObject(workflow.ai || profile.ai);
    const facts = metadataObject(ai.facts || workflow.facts || profile.facts);
    const hits = candidateFactList(ai.matchPoints || ai.match_points || facts.matchPoints || facts.match_points || workflow.matchPoints || workflow.match_points || profile.matchPoints || profile.match_points);
    const flags = candidateFactList(ai.redFlags || ai.red_flags || facts.redFlags || facts.red_flags || workflow.redFlags || workflow.red_flags || profile.redFlags || profile.red_flags);
    const comment = ai.reason || ai.comment || ai.summary || ai.reasoning || workflow.ai_reason || workflow.reasoning || workflow.reason || profile.ai_reason || profile.reasoning || profile.reason || 'AI 评语待同步';
    return { hits, flags, comment };
  }

  function renderCandidateAiChips(candidate) {
    const ai = candidateAiProfile(candidate);
    if (!ai.hits.length && !ai.flags.length) return '<span class="chip-muted">AI 证据待同步</span>';
    const hitHtml = ai.hits.map((hit) => `<span class="chip-hit">${html(hit)}</span>`);
    const flagHtml = ai.flags.map((flag) => `<span class="chip-flag">${html(flag)}</span>`);
    return hitHtml.concat(flagHtml).join('');
  }

  function renderCandidateCooldown() {
    return '<span class="cooldown ready"><span>现在可发消息</span></span>';
  }

  function humanizeCandidateNote(value = '') {
    const text = String(value || '').trim();
    if (!text) return '';
    const recommend = text.match(/^recommend_filter\s*:\s*(.+)$/i);
    if (recommend) return `B 层推荐筛选：${humanizeRunReason(recommend[1])}`;
    const inbound = text.match(/^inbound_filter\s*:\s*(.+)$/i);
    if (inbound) return `主投筛选：${humanizeRunReason(inbound[1])}`;
    const resumeStage = text.match(/^resume_stage_([bcd])\s*:\s*(.+)$/i);
    if (resumeStage) return `${resumeStage[1].toUpperCase()} 层简历规则：${humanizeRunReason(resumeStage[2])}`;
    return humanizeRunReason(text);
  }

  function candidateMetadataUnfitReason(candidate) {
    const workflow = metadataObject(candidate.workflow_metadata);
    const filterReasons = workflow?.filterGate?.reasons;
    if (Array.isArray(filterReasons) && filterReasons.length) {
      return `B 层推荐筛选：${humanizeRunReason(filterReasons.join(', '))}`;
    }
    const followupDecision = metadataObject(workflow.followupDecision);
    if (followupDecision.source === 'inbound_filters' && followupDecision.reason) {
      return `主投筛选：${humanizeRunReason(followupDecision.reason)}`;
    }
    if (followupDecision.source === 'recommend_filters' && followupDecision.reason) {
      return `B 层推荐筛选：${humanizeRunReason(followupDecision.reason)}`;
    }
    const layer = workflow?.unfit_layer || workflow?.unfitLayer || '';
    const reason = workflow?.unfit_reason || workflow?.unfitReason || workflow?.reasoning || workflow?.reason || '';
    if (layer && reason) {
      const normalizedLayer = String(layer).toUpperCase();
      const prefix = normalizedLayer === 'B' ? 'B 层推荐筛选' : `${normalizedLayer} 层简历规则`;
      return `${prefix}：${humanizeRunReason(reason)}`;
    }
    return '';
  }

  function candidateSkippedReason(candidate) {
    const workflow = metadataObject(candidate.workflow_metadata);
    const skippedReason = workflow?.skipped?.reason
      || workflow?.skipReason
      || workflow?.decisionReason
      || workflow?.reasoning
      || workflow?.reason
      || '';
    const reason = String(skippedReason || '').trim();
    if (reason) {
      return /[a-z]+_[a-z_]+/i.test(reason) ? humanizeRunReason(reason) : reason;
    }
    const facts = metadataObject(workflow.facts);
    const redFlags = candidateFactList(facts.redFlags || facts.red_flags || workflow.redFlags || workflow.red_flags);
    return redFlags.join('、');
  }

  function candidateRecentStatus(candidate) {
    const note = humanizeCandidateNote(candidate.notes);
    if (note) return note;
    if (String(candidate.guard_status || '').toLowerCase() === 'unsuitable') {
      const reason = candidateMetadataUnfitReason(candidate);
      if (reason) return reason;
    }
    if (String(candidate.lifecycle_status || '').toLowerCase() === 'skipped') {
      const reason = candidateSkippedReason(candidate);
      return reason ? `不合适，已跳过：${reason}` : '不合适，已跳过';
    }
    return statusLabel(candidate.lifecycle_status || candidateStage(candidate));
  }

  function candidateInlineStatusReason(candidate) {
    const lifecycle = String(candidate.lifecycle_status || '').toLowerCase();
    const guard = String(candidate.guard_status || '').toLowerCase();
    const note = humanizeCandidateNote(candidate.notes);
    if (guard === 'unsuitable') return note || candidateMetadataUnfitReason(candidate);
    if (lifecycle === 'skipped') return note || candidateSkippedReason(candidate);
    return '';
  }

  function candidateRowStatusMeta(candidate, lifecycle) {
    const normalizedLifecycle = String(lifecycle || candidate.lifecycle_status || '').toLowerCase();
    const guard = String(candidate.guard_status || '').toLowerCase();
    if (guard === 'unsuitable') {
      return { label: '不合适', badgeClass: 'badge-warning', reasonLabel: '不合适原因', isAttention: true };
    }
    if (normalizedLifecycle === 'skipped') {
      return { label: '已跳过', badgeClass: 'badge-warning', reasonLabel: '跳过原因', isAttention: true };
    }
    const stage = lifecycle || candidate.lifecycle_status || candidateStage(candidate);
    return { label: statusLabel(stage), badgeClass: badgeClass(stage), reasonLabel: '', isAttention: false };
  }

  function candidateSourceLabel(candidate) {
    const type = String(candidate.candidate_source_type || '').toLowerCase();
    if (type === 'search') return '主搜';
    if (type === 'inbound' || type === 'both') return '主投';
    return '未识别';
  }

  function candidateGroupLabelHtml(text, count, priority, total) {
    const countText = total != null && total > count ? `本页 ${count} · 共 ${total}` : String(count);
    return `<div class="group-label${priority ? ' is-priority' : ''}" role="row" aria-hidden="true">${priority ? '<span class="gl-dot"></span>' : ''}<span>${text}</span><span class="gl-count">${countText}</span></div>`;
  }

  function renderCandidateRowsWithGroups(pageItems, allRows) {
    const state = candidateState();
    if (state.stage !== 'all') return pageItems.map(renderCandidateRow).join('');
    const aTotal = allRows.filter((candidate) => candidateTier(candidate) === 'A').length;
    const restTotal = allRows.length - aTotal;
    if (aTotal === 0 || restTotal === 0) return pageItems.map(renderCandidateRow).join('');
    const aRows = pageItems.filter((candidate) => candidateTier(candidate) === 'A');
    const restRows = pageItems.filter((candidate) => candidateTier(candidate) !== 'A');
    let output = '';
    if (aRows.length) output += candidateGroupLabelHtml('可优先跟进', aRows.length, true, aTotal);
    output += aRows.map(renderCandidateRow).join('');
    if (restRows.length) output += candidateGroupLabelHtml('其余候选人', restRows.length, false, restTotal);
    output += restRows.map(renderCandidateRow).join('');
    return output;
  }

  function toggleCandidateAi(candidateId) {
    const state = candidateState();
    const id = String(candidateId || '');
    if (!id) return;
    if (state.openAi.has(id)) state.openAi.delete(id);
    else state.openAi.add(id);
    renderCandidateViews();
  }

  function filteredRealCandidates() {
    const state = candidateState();
    return state.items
      .filter((c) => candidateMatchesStage(c, state.stage))
      .filter((c) => state.jobKey === 'all' || c.job_key === state.jobKey)
      .filter((c) => candidateMatchesKeyword(c, state.keyword))
      .filter((c) => candidateMatchesDataFilters(c, state))
      .sort((a, b) => candidateTierRank(a) - candidateTierRank(b));
  }

  function pruneCandidateSelectionToRows(rows) {
    const state = candidateState();
    if (!state.selected.size) return;
    const allowedIds = new Set((rows || []).map((candidate) => String(candidate.id)));
    Array.from(state.selected).forEach((id) => {
      if (!allowedIds.has(String(id))) state.selected.delete(String(id));
    });
  }

  function candidatePageItems(rows = filteredRealCandidates()) {
    const state = candidateState();
    const totalPages = Math.max(1, Math.ceil(rows.length / state.pageSize));
    state.currentPage = Math.min(Math.max(1, state.currentPage), totalPages);
    const offset = (state.currentPage - 1) * state.pageSize;
    return rows.slice(offset, offset + state.pageSize);
  }

  function candidatePageList(currentPage, totalPages) {
    const set = new Set([1, totalPages, currentPage, currentPage - 1, currentPage + 1]);
    const pages = Array.from(set).filter((page) => page >= 1 && page <= totalPages).sort((a, b) => a - b);
    const result = [];
    let previous = 0;
    pages.forEach((page) => {
      if (page - previous > 1) result.push('…');
      result.push(page);
      previous = page;
    });
    return result;
  }

  function announceCandidatePage(message) {
    const live = $('#pager-live');
    if (live) live.textContent = message;
  }

  function renderCandidatePager(rows, shownCount) {
    const state = candidateState();
    const pager = $('#cand-pager');
    if (!pager) return;
    const count = $('#pager-count');
    const nav = $('#pager-nav');
    const size = $('#pager-size');
    const jump = $('#pager-jump-input');
    const total = rows.length;
    if (total === 0) {
      pager.hidden = true;
      if (nav) nav.innerHTML = '';
      if (count) count.textContent = '';
      return;
    }

    const totalPages = Math.max(1, Math.ceil(total / state.pageSize));
    state.currentPage = Math.min(Math.max(1, state.currentPage), totalPages);
    const offset = (state.currentPage - 1) * state.pageSize;
    pager.hidden = false;
    if (count) count.textContent = `第 ${offset + 1}–${offset + shownCount} 位 · 共 ${total} 位`;
    if (size && size.value !== String(state.pageSize)) size.value = String(state.pageSize);
    if (jump) {
      jump.max = String(totalPages);
      jump.value = '';
      jump.placeholder = String(state.currentPage);
    }
    if (!nav) return;
    if (totalPages <= 1) {
      nav.innerHTML = '';
      return;
    }
    const buttons = [`<button type="button" class="pager-edge" data-go="${state.currentPage - 1}" ${state.currentPage === 1 ? 'disabled' : ''} aria-label="上一页">‹</button>`];
    candidatePageList(state.currentPage, totalPages).forEach((page) => {
      if (page === '…') buttons.push('<span class="pager-gap" aria-hidden="true">…</span>');
      else buttons.push(`<button type="button" class="pager-num" data-go="${page}" ${page === state.currentPage ? 'aria-current="page"' : ''} aria-label="第 ${page} 页">${page}</button>`);
    });
    buttons.push(`<button type="button" class="pager-edge" data-go="${state.currentPage + 1}" ${state.currentPage === totalPages ? 'disabled' : ''} aria-label="下一页">›</button>`);
    nav.innerHTML = buttons.join('');
  }

  function goCandidatePage(value) {
    const state = candidateState();
    const rows = filteredRealCandidates();
    const totalPages = Math.max(1, Math.ceil(rows.length / state.pageSize));
    const requested = parseInt(value, 10) || 1;
    const next = Math.min(Math.max(1, requested), totalPages);
    const clamped = requested !== next;
    if (next === state.currentPage) {
      if (clamped) announceCandidatePage(`已停留在第 ${state.currentPage} 页`);
      return;
    }
    state.currentPage = next;
    state.openAi.clear();
    renderCandidateViews();
    const start = (state.currentPage - 1) * state.pageSize + 1;
    const end = Math.min(state.currentPage * state.pageSize, rows.length);
    announceCandidatePage(`第 ${state.currentPage} 页，共 ${totalPages} 页，显示第 ${start}–${end} 位${clamped ? '（已到边界）' : ''}`);
  }

  function renderCandidateRow(c) {
    const tier = candidateTier(c);
    const stage = c.lifecycle_status || 'new';
    const state = candidateState();
    const id = String(c.id);
    const selected = state.selected.has(id);
    const open = state.openAi.has(id);
    const ai = candidateAiProfile(c);
    const hitCount = ai.hits.length || (tier ? 1 : 0);
    const flagCount = ai.flags.length || (!tier ? 1 : 0);
    const statusMeta = candidateRowStatusMeta(c, stage);
    const inlineReason = candidateInlineStatusReason(c);
    const reasonHtml = inlineReason
      ? `<span class="cand-unfit-reason"><span class="cand-unfit-reason-label">${html(statusMeta.reasonLabel)} · </span>${html(inlineReason)}</span>`
      : '';
    return `<div class="cand-row${tier === 'A' ? ' is-tier-a' : ''}${selected ? ' is-selected' : ''}${open ? ' is-open' : ''}${statusMeta.isAttention ? ' is-unsuitable' : ''}" role="row" data-id="${c.id}" data-stage="${html(candidateStage(c))}" data-job-key="${html(c.job_key || '')}">
      <label class="checkbox" role="cell"><input type="checkbox" class="row-check" data-id="${c.id}" ${selected ? 'checked' : ''} aria-label="选择 ${html(c.name || '候选人')}" /><span class="box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg></span></label>
      <span role="cell"><span class="avatar avatar-round ${candidateAvatarClass(c)}">${html(candidateAvatarText(c))}</span></span>
      <span class="cand-id" role="cell"><span class="cand-name-line"><span class="cand-name">${html(c.name || c.boss_encrypt_geek_id || '候选人')}</span><span class="cand-job-inline">${html(c.job_name || '未关联职位')}<span class="sep">·</span>${html(c.city || '')}</span></span><span class="cand-attrs">${html(attrs(c))}</span>${reasonHtml}</span>
      <span class="ai-cell" role="cell" tabindex="0" data-ai-toggle="${c.id}" aria-expanded="${open ? 'true' : 'false'}" aria-label="AI 评级 ${html(tier || '待评级')} · ${html(candidateTierLabel(tier))},点击展开评语">${renderCandidateTierBadge(tier)}<span class="ai-meta"><span class="ai-tier t-${candidateTierClass(tier)}">${html(candidateTierLabel(tier))}</span><span class="ai-comment-trigger">${hitCount} 命中 · ${flagCount} 提示<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="6 9 12 15 18 9"/></svg></span></span></span>
      <span role="cell"><span class="badge ${statusMeta.badgeClass}">${html(statusMeta.label)}</span></span>
      <span class="cand-actions" role="cell"><a class="btn btn-soft btn-sm" href="${candidateHref(c)}">查看<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7"><path d="M9 18l6-6-6-6"/></svg></a></span>
    </div>
    <div class="ai-expand${open ? ' is-open' : ''}" data-expand="${c.id}" role="region" tabindex="-1" aria-label="${html(c.name || '候选人')} 的 AI 评语"${open ? '' : ' inert'}>
      <div class="ai-expand-inner">
        <div class="ai-expand-comment"><span class="ai-expand-label">AI 评语 · </span>${html(ai.comment)}</div>
        <div class="ai-chips">${renderCandidateAiChips(c)}</div>
        <div class="row" style="gap: var(--space-4); align-items:center; flex-wrap:wrap">${renderCandidateCooldown()}<span class="cand-msg" style="min-width:0"><span class="msg-text">最近状态:${html(candidateRecentStatus(c))}</span></span></div>
      </div>
    </div>`;
  }

  function renderContactCell(value) {
    return value ? html(value) : '<span class="muted">未收集</span>';
  }

  function renderCandidateDataTable(pageItems) {
    if (!pageItems.length) return '<div class="data-empty">没有符合当前数据筛选条件的候选人</div>';
    const rows = pageItems.map((c) => {
      const id = String(c.id);
      const selected = candidateState().selected.has(id);
      const lifecycle = c.lifecycle_status || 'new';
      const guard = c.guard_status || 'active';
      const normalizedGuard = String(guard || '').toLowerCase();
      const guardLabel = normalizedGuard === 'active' ? '正常跟进' : statusLabel(guard);
      const guardBadge = normalizedGuard === 'active' ? 'badge-success' : 'badge-warning';
      const slot = c.plan_slot_type ? `${c.plan_slot_type === 'followup' ? '复聊' : '打招呼'} ${formatPlanMinute(c.plan_slot_start_minute)}-${formatPlanMinute(c.plan_slot_end_minute)}` : '—';
      return `<tr data-id="${html(id)}">
        <td><label class="checkbox"><input type="checkbox" class="row-check" data-id="${html(id)}" ${selected ? 'checked' : ''} aria-label="选择 ${html(c.name || '候选人')}" /><span class="box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg></span></label></td>
        <td><div class="candidate-main">${html(c.name || '候选人')}</div><div class="candidate-sub">${html(c.boss_encrypt_geek_id || '—')}</div></td>
        <td>${html(c.job_name || '未关联职位')}</td>
        <td>${html(c.age || '—')}</td>
        <td>${html(c.education || '—')}</td>
        <td>${html(c.experience || '—')}</td>
        <td>${html(c.city || '—')}</td>
        <td><span class="badge ${badgeClass(lifecycle)}">${html(statusLabel(lifecycle))}</span></td>
        <td>${renderContactCell(c.phone)}</td>
        <td>${renderContactCell(c.wechat)}</td>
        <td>${formatDate(c.created_at)}</td>
        <td>${formatDate(c.last_activity_at || c.last_inbound_at || c.last_outbound_at)}</td>
        <td>${formatDate(c.resume_received_at)}</td>
        <td>${Number(c.resume_request_count || 0)}</td>
        <td><span class="badge ${guardBadge}">${html(guardLabel)}</span></td>
        <td>${html(candidateSourceLabel(c))}</td>
        <td>${html(candidateRecentStatus(c))}</td>
        <td>${html(slot)}</td>
        <td><a class="btn btn-soft btn-sm" href="${candidateHref(c)}">查看</a></td>
      </tr>`;
    }).join('');
    return `<table><thead><tr>
      <th><label class="checkbox" title="全选本页"><input type="checkbox" id="head-master" /><span class="box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><polyline points="20 6 9 17 4 12"/></svg></span></label></th>
      <th>候选人 / Geek ID</th><th>当前岗位</th><th>年龄</th><th>最高学历</th><th>工作经验</th><th>期望城市</th><th>流程阶段</th><th>电话</th><th>微信</th><th>入库时间</th><th>最近互动时间</th><th>获得简历时间</th><th>索简历次数</th><th>风险标记</th><th>主搜/主投</th><th>下一步来源</th><th>来源时段</th><th>操作</th>
    </tr></thead><tbody>${rows}</tbody></table>`;
  }

  function formatPlanMinute(minute) {
    const value = Number(minute);
    if (!Number.isFinite(value) || value < 0) return '—';
    return `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}`;
  }

  function renderCandidateViews() {
    const state = candidateState();
    const rows = filteredRealCandidates();
    pruneCandidateSelectionToRows(rows);
    const pageItems = candidatePageItems(rows);
    const listView = $('#list-view');
    const dataView = $('#data-view');
    const emptyView = $('#empty-view');
    const list = $('#cand-list');
    const dataTable = $('#cand-data-table');
    const dataPanel = $('#data-filter-panel');
    const dataToggle = $('#data-mode-toggle');
    const loading = $('#loading-view');
    if (loading) loading.hidden = true;

    const allForJob = state.items
      .filter((c) => state.jobKey === 'all' || c.job_key === state.jobKey)
      .filter((c) => candidateMatchesKeyword(c, state.keyword));
    const counts = { all: allForJob.length, today: 0, replied: 0, resume: 0, phone: 0, wechat: 0, unfit: 0 };
    allForJob.forEach((c) => {
      if (candidateTouchedToday(c)) counts.today += 1;
      if (candidateHasReply(c)) counts.replied += 1;
      if (candidateHasResume(c)) counts.resume += 1;
      if (candidateHasPhone(c)) counts.phone += 1;
      if (candidateHasWechat(c)) counts.wechat += 1;
      if (candidateIsUnfit(c)) counts.unfit += 1;
    });
    $$('.lifecycle button[data-stage]').forEach((button) => {
      const stage = button.getAttribute('data-stage') || 'all';
      button.classList.toggle('is-active', stage === state.stage);
      button.setAttribute('aria-selected', String(stage === state.stage));
      const count = button.querySelector('.seg-count');
      if (count) count.textContent = String(counts[stage] || 0);
      button.disabled = stage !== 'all' && (counts[stage] || 0) === 0 && stage !== state.stage;
    });

    const aCount = rows.filter((c) => candidateTier(c) === 'A').length;
    setText('#page-sub', aCount ? `共 ${rows.length} 位候选人 · A 级 ${aCount} 位可优先跟进` : `共 ${rows.length} 位候选人`);
    if (emptyView) emptyView.hidden = rows.length > 0;
    if (listView) listView.hidden = rows.length === 0 || state.mode === 'data';
    if (dataView) dataView.hidden = rows.length === 0 || state.mode !== 'data';
    if (dataPanel) dataPanel.hidden = state.mode !== 'data';

    if (list) {
      const head = $('.cand-list-head', list)?.outerHTML || '';
      list.innerHTML = head + renderCandidateRowsWithGroups(pageItems, rows);
    }
    if (dataTable) dataTable.innerHTML = renderCandidateDataTable(pageItems);

    if (dataToggle) {
      dataToggle.classList.toggle('is-active', state.mode === 'data');
      dataToggle.setAttribute('aria-pressed', String(state.mode === 'data'));
      dataToggle.lastChild.textContent = state.mode === 'data' ? ' 返回默认' : ' 数据 / 导出';
    }
    renderCandidatePager(rows, pageItems.length);
    updateCandidateBulk();
    syncCandidateFilterState();
  }

  function updateCandidateBulk() {
    const state = candidateState();
    const count = state.selected.size;
    const bulkbar = $('#bulkbar');
    if (bulkbar) bulkbar.hidden = count === 0;
    setText('#bulk-count', count);
    const exportBtn = $('#btn-export');
    const downloadBtn = $('#btn-download');
    if (exportBtn) exportBtn.disabled = count === 0;
    if (downloadBtn) downloadBtn.disabled = count === 0;
    const allVisible = filteredRealCandidates();
    const pageItems = candidatePageItems(allVisible);
    const checkedVisible = pageItems.filter((candidate) => state.selected.has(String(candidate.id))).length;
    const allOnPage = pageItems.length > 0 && checkedVisible === pageItems.length;
    ['#head-master', '#bulk-master'].forEach((selector) => {
      const master = $(selector);
      if (!master) return;
      master.checked = allOnPage;
      master.indeterminate = checkedVisible > 0 && !allOnPage;
    });
    const hint = $('#bulk-allhint');
    if (hint) {
      const crossPage = allVisible.length > state.pageSize;
      const allFilteredSelected = allVisible.length > 0 && allVisible.every((candidate) => state.selected.has(String(candidate.id)));
      let message = '';
      if (allFilteredSelected && crossPage) {
        message = `已选全部 ${allVisible.length} 位 · <button type="button" class="linkbtn" data-bulk="page-only">仅保留本页</button>`;
      } else if (allOnPage && crossPage) {
        message = `本页已全选 · <button type="button" class="linkbtn" data-bulk="all-filtered">选择全部 ${allVisible.length} 位候选人</button>`;
      } else if (count > 0 && crossPage) {
        const selectedPages = new Set();
        allVisible.forEach((candidate, index) => {
          if (state.selected.has(String(candidate.id))) selectedPages.add(Math.floor(index / state.pageSize));
        });
        if (selectedPages.size > 1) message = `· 跨 ${selectedPages.size} 页`;
      }
      hint.innerHTML = message;
      hint.hidden = !message;
    }
  }

  function toggleCandidateMasterSelection(checked) {
    const state = candidateState();
    const allVisible = filteredRealCandidates();
    const pageItems = candidatePageItems(allVisible);
    const allFilteredSelected = allVisible.length > 0 && allVisible.every((candidate) => state.selected.has(String(candidate.id)));

    if (checked) {
      pageItems.forEach((candidate) => state.selected.add(String(candidate.id)));
      return;
    }

    if (allFilteredSelected) {
      state.selected.clear();
      return;
    }

    pageItems.forEach((candidate) => state.selected.delete(String(candidate.id)));
  }


  function wireCandidateFilters() {
    const state = candidateState();
    if (!document.body.dataset.tocCandidateFiltersBound) {
      document.body.dataset.tocCandidateFiltersBound = '1';
      $$('.lifecycle button[data-stage]').forEach((button) => {
        button.addEventListener('click', (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          if (button.disabled) return;
          state.stage = button.getAttribute('data-stage') || 'all';
          state.currentPage = 1;
          state.openAi.clear();
          renderCandidateViews();
        }, { capture: true });
      });
      $('#candidate-search')?.addEventListener('input', (event) => {
        state.keyword = event.target.value || '';
        state.currentPage = 1;
        state.openAi.clear();
        renderCandidateViews();
      });
      $('#job-filter')?.addEventListener('change', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        state.jobKey = event.target.value || 'all';
        state.currentPage = 1;
        state.openAi.clear();
        renderCandidateViews();
      }, { capture: true });
      $('#empty-reset')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        state.jobKey = 'all';
        state.stage = 'all';
        state.keyword = '';
        state.mode = 'lookup';
        state.dataStatus = 'all';
        state.dataResume = 'all';
        state.dataPhone = 'all';
        state.dataWechat = 'all';
        state.dataDateField = 'last_activity';
        state.dataDateFrom = '';
        state.dataDateTo = '';
        state.currentPage = 1;
        state.openAi.clear();
        applyCandidateFilterControls();
        renderCandidateViews();
      }, { capture: true });
      document.addEventListener('change', (event) => {
        const checkbox = event.target.closest('.row-check');
        if (!checkbox) return;
        event.stopImmediatePropagation();
        const id = String(checkbox.dataset.id || '');
        if (!id) return;
        if (checkbox.checked) state.selected.add(id);
        else state.selected.delete(id);
        $(`.cand-row[data-id="${CSS.escape(id)}"]`)?.classList.toggle('is-selected', checkbox.checked);
        updateCandidateBulk();
      }, { capture: true });
      document.addEventListener('change', (event) => {
        const master = event.target.closest('#head-master, #bulk-master');
        if (!master) return;
        event.stopImmediatePropagation();
        toggleCandidateMasterSelection(master.checked);
        renderCandidateViews();
      }, { capture: true });
      document.addEventListener('click', (event) => {
        const cell = event.target.closest('.ai-cell[data-ai-toggle]');
        if (!cell) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        toggleCandidateAi(cell.getAttribute('data-ai-toggle'));
      }, { capture: true });
      document.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter' && event.key !== ' ') return;
        const cell = event.target.closest('.ai-cell[data-ai-toggle]');
        if (!cell) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        toggleCandidateAi(cell.getAttribute('data-ai-toggle'));
      }, { capture: true });
      $('#bulkbar')?.addEventListener('click', (event) => {
        const action = event.target.closest('[data-bulk]')?.getAttribute('data-bulk');
        if (!action) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        const rows = filteredRealCandidates();
        if (action === 'all-filtered') {
          rows.forEach((candidate) => state.selected.add(String(candidate.id)));
          announceCandidatePage(`已选择全部 ${rows.length} 位候选人`);
        } else if (action === 'page-only') {
          const pageIds = new Set(candidatePageItems(rows).map((candidate) => String(candidate.id)));
          Array.from(state.selected).forEach((id) => {
            if (!pageIds.has(String(id))) state.selected.delete(id);
          });
          announceCandidatePage(`已收窄为仅本页 ${pageIds.size} 位`);
        }
        renderCandidateViews();
      }, { capture: true });
      $('#bulk-clear')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        state.selected.clear();
        renderCandidateViews();
      }, { capture: true });
      $('#pager-nav')?.addEventListener('click', (event) => {
        const button = event.target.closest('button[data-go]');
        if (!button || button.disabled) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        goCandidatePage(button.getAttribute('data-go'));
      }, { capture: true });
      $('#pager-size')?.addEventListener('change', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        state.pageSize = [20, 50, 100].includes(Number(event.target.value)) ? Number(event.target.value) : 20;
        state.currentPage = 1;
        state.openAi.clear();
        renderCandidateViews();
        announceCandidatePage(`每页 ${state.pageSize} 条，共 ${Math.max(1, Math.ceil(filteredRealCandidates().length / state.pageSize))} 页`);
      }, { capture: true });
      $('#pager-jump-go')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        goCandidatePage($('#pager-jump-input')?.value);
      }, { capture: true });
      $('#pager-jump-input')?.addEventListener('keydown', (event) => {
        if (event.key !== 'Enter') return;
        event.preventDefault();
        event.stopImmediatePropagation();
        goCandidatePage(event.target.value);
      }, { capture: true });
      $('#data-mode-toggle')?.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const returningToLookup = state.mode === 'data';
        state.mode = returningToLookup ? 'lookup' : 'data';
        if (returningToLookup) state.selected.clear();
        state.currentPage = 1;
        state.openAi.clear();
        renderCandidateViews();
      }, { capture: true });
      [
        ['#data-status-filter', 'dataStatus'],
        ['#data-resume-filter', 'dataResume'],
        ['#data-phone-filter', 'dataPhone'],
        ['#data-wechat-filter', 'dataWechat'],
        ['#data-date-field', 'dataDateField'],
        ['#data-date-from', 'dataDateFrom'],
        ['#data-date-to', 'dataDateTo']
      ].forEach(([selector, key]) => {
        $(selector)?.addEventListener('change', (event) => {
          event.preventDefault();
          event.stopImmediatePropagation();
          state[key] = event.target.value || (key === 'dataDateField' ? 'last_activity' : (key.startsWith('dataDate') ? '' : 'all'));
          state.currentPage = 1;
          renderCandidateViews();
        }, { capture: true });
      });
    }
  }

  function wireCandidateRefresh(selector = '#btn-reload') {
    const reload = $(selector);
    if (!reload || reload.dataset.tocRefreshBound) return;
    reload.dataset.tocRefreshBound = '1';
    reload.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldHtml = reload.innerHTML;
      reload.disabled = true;
      reload.innerHTML = '<span class="spinner" aria-hidden="true"></span> 刷新中';
      try {
        await hydrateCandidates();
        showCandidateDownloadToast('已刷新本机真实候选人数据');
      } catch (error) {
        console.warn('[toc-api] candidate refresh failed', error);
        showCandidateDownloadToast('刷新失败，请稍后重试');
      } finally {
        reload.disabled = false;
        reload.innerHTML = oldHtml;
      }
    }, { capture: true });
  }

  function selectedCandidateIds() {
    const ids = new Set();
    $$('#cand-list .row-check:checked, #bulkbar .row-check:checked').forEach((input) => {
      const id = input.dataset.id || input.getAttribute('data-id');
      if (id) ids.add(id);
    });
    $$('.cand-row.is-selected[data-id], .cand-card.is-selected[data-id]').forEach((row) => {
      if (row.dataset.id) ids.add(row.dataset.id);
    });
    const state = window.__tocCandidateState;
    if (state?.selected) state.selected.forEach((id) => ids.add(id));
    return Array.from(ids);
  }

  function closeDownloadModal() {
    const modal = $('#download-modal');
    if (modal) modal.hidden = true;
    document.removeEventListener('keydown', trapCandidateDownloadModal, true);
    const state = candidateState();
    if (state.downloadLastFocus?.focus) state.downloadLastFocus.focus();
    state.downloadLastFocus = null;
  }

  function trapCandidateDownloadModal(event) {
    const modal = $('#download-modal');
    if (!modal || modal.hidden) return;
    const cancel = $('#dl-cancel');
    const confirm = $('#dl-confirm');
    if (event.key === 'Escape') {
      event.preventDefault();
      closeDownloadModal();
      return;
    }
    if (event.key !== 'Tab' || !cancel || !confirm) return;
    const focusables = [cancel, confirm];
    const index = focusables.indexOf(document.activeElement);
    if (event.shiftKey && index <= 0) {
      event.preventDefault();
      confirm.focus();
    } else if (!event.shiftKey && index === focusables.length - 1) {
      event.preventDefault();
      cancel.focus();
    }
  }

  function openCandidateDownloadModal() {
    const ids = selectedCandidateIds();
    if (!ids.length) return;
    const modal = $('#download-modal');
    if (!modal) return;
    setText('#dl-count', ids.length);
    const state = candidateState();
    state.downloadLastFocus = document.activeElement;
    modal.hidden = false;
    document.addEventListener('keydown', trapCandidateDownloadModal, true);
    requestAnimationFrame(() => $('#dl-confirm')?.focus());
  }

  function setButtonBusy(button, busy, label) {
    if (!button) return;
    if (busy) {
      button.dataset.tocOldText = button.textContent;
      button.disabled = true;
      button.textContent = label;
      return;
    }
    button.disabled = false;
    if (button.dataset.tocOldText) {
      button.textContent = button.dataset.tocOldText;
      delete button.dataset.tocOldText;
    }
  }

  function showCandidateDownloadToast(message) {
    const toast = $('#toast');
    const text = $('#toast-msg');
    if (!toast || !text) return;
    text.textContent = message;
    toast.classList.add('is-on', 'is-show');
    setTimeout(() => toast.classList.remove('is-show'), 2600);
  }

  function wireCandidateDownloads() {
    const exportBtn = $('#btn-export');
    if (exportBtn && !exportBtn.dataset.tocDownloadBound) {
      exportBtn.dataset.tocDownloadBound = '1';
      exportBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const ids = selectedCandidateIds();
        if (!ids.length) return;
        setButtonBusy(exportBtn, true, `导出 ${ids.length} 位中…`);
        try {
          let result;
          try {
            result = await saveLocalCandidateExport(ids);
          } catch (localError) {
            console.warn('[toc-api] local candidate export save failed, falling back to browser download', localError);
            result = await downloadBlob('/api/candidates/export', {
              body: { ids },
              fallbackName: 'candidate-list.xlsx'
            });
          }
          showCandidateDownloadToast(`已导出 ${ids.length} 位候选人：${result.fileName || result.path}`);
        } catch (error) {
          console.warn('[toc-api] candidate export failed', error);
          showCandidateDownloadToast('导出失败，请稍后重试');
        } finally {
          setButtonBusy(exportBtn, false);
        }
      }, { capture: true });
    }

    const downloadOpenBtn = $('#btn-download');
    if (downloadOpenBtn && !downloadOpenBtn.dataset.tocDownloadBound) {
      downloadOpenBtn.dataset.tocDownloadBound = '1';
      downloadOpenBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        openCandidateDownloadModal();
      }, { capture: true });
    }

    const cancelBtn = $('#dl-cancel');
    if (cancelBtn && !cancelBtn.dataset.tocDownloadBound) {
      cancelBtn.dataset.tocDownloadBound = '1';
      cancelBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        closeDownloadModal();
      }, { capture: true });
    }
    const modal = $('#download-modal');
    if (modal && !modal.dataset.tocDownloadBound) {
      modal.dataset.tocDownloadBound = '1';
      modal.addEventListener('click', (event) => {
        if (event.target !== event.currentTarget) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        closeDownloadModal();
      }, { capture: true });
    }

    const confirmBtn = $('#dl-confirm');
    if (confirmBtn && !confirmBtn.dataset.tocDownloadBound) {
      confirmBtn.dataset.tocDownloadBound = '1';
      confirmBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const ids = selectedCandidateIds();
        if (!ids.length) return;
        closeDownloadModal();
        const downloadBtn = $('#btn-download') || confirmBtn;
        setButtonBusy(downloadBtn, true, `下载 ${ids.length} 份中…`);
        try {
          const result = await downloadBlob('/api/candidates/bulk-resume-download', {
            body: { candidateIds: ids },
            fallbackName: 'candidate-resumes.zip'
          });
          showCandidateDownloadToast(`已下载 ${ids.length} 份简历：${result.fileName}`);
        } catch (error) {
          console.warn('[toc-api] resume download failed', error);
          showCandidateDownloadToast('所选候选人暂无可下载简历');
        } finally {
          setButtonBusy(downloadBtn, false);
        }
      }, { capture: true });
    }
  }

  async function hydrateCandidateDetail() {
    if (!location.pathname.endsWith('candidate-detail.html')) return;
    hydrateCandidateReturnLink();
    const id = new URLSearchParams(location.search).get('id');
    if (!id) return;
    const detail = await api(`/api/candidates/${encodeURIComponent(id)}`);
    const item = detail.item || detail;
    if (!item || !item.id) return;
    $$('.page-head h1, .cand-name-row h2').forEach((el) => { el.textContent = item.name || item.boss_encrypt_geek_id || '候选人'; });
    const sub = $('.page-sub');
    if (sub) sub.textContent = item.job_name || '候选人详情';
    const avatar = $('.avatar-xl');
    if (avatar) avatar.textContent = String(item.name || '候选人').slice(0, 2);
    renderCandidateDetailSummary(item);
    renderCandidateDetailIdentity(item);
    renderCandidateDetailPortrait(item);
    applyCandClamp($('#aiNote'), 6);
    $$('#portraitSlot .rs-longtext').forEach((el) => applyCandClamp(el, 5));
    const timeline = $('#timeline');
    if (timeline) {
      const messages = item.messages || [];
      const actions = item.actions || [];
      timeline.innerHTML = renderCandidateDetailTimeline({ item, messages, actions });
      // 空时间线压缩 takeoverStatus 长降级文案,把右列焦点让给最丰富的候选人画像
      const takeover = $('#takeoverStatus');
      if (takeover && !messages.length && !actions.length) {
        takeover.textContent = '还没有沟通记录。助手会按寻源计划自动打招呼、跟进、复聊;有回复后会显示在这里。';
      }
    }
    wireCandidateDetailResumeActions(item, item.attachments || detail.attachments || []);
    /* 打招呼/要简历/手动接管已从详情页移除(归 source/followup 自动循环);标记不合适的桩提示由页面内联 JS 处理,真接线待 guard-status 后端就绪 */
    await wireCandidateDetailPager(id);
  }


  function metadataObject(value) {
    if (!value) return {};
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch { return {}; }
  }

  function timelineDateKey(value) {
    if (!value) return '';
    const d = new Date(normalizeDisplayDateInput(value));
    if (Number.isNaN(d.getTime())) return String(value).slice(0, 10);
    return d.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' });
  }

  function formatTimelineDay(value) {
    if (!value) return '未知时间';
    const d = new Date(normalizeDisplayDateInput(value));
    if (Number.isNaN(d.getTime())) return String(value).slice(0, 10) || '未知时间';
    return d.toLocaleDateString('zh-CN', { timeZone: 'Asia/Shanghai', month: '2-digit', day: '2-digit', weekday: 'short' });
  }

  function formatTimelineTime(value) {
    if (!value) return '—';
    const d = new Date(normalizeDisplayDateInput(value));
    if (Number.isNaN(d.getTime())) return String(value);
    return d.toLocaleTimeString('zh-CN', { timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false });
  }

  function candidateInitials(item) {
    return String(item?.name || item?.boss_encrypt_geek_id || '候选人').slice(0, 2);
  }

  function renderTimelineFlag(message) {
    const payload = metadataObject(message.raw_payload);
    const source = String(payload.source || message.source || '').toLowerCase();
    const isManual = source.includes('manual') || source.includes('user');
    const className = isManual ? 'manual-flag' : 'auto-flag';
    const label = isManual ? '手动' : '自动';
    return `<span class="${className}"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v3"/><path d="M12 18v3"/><path d="M3 12h3"/><path d="M18 12h3"/><circle cx="12" cy="12" r="4"/></svg>${label}</span>`;
  }

  function renderTimelineMessage({ item, message }) {
    const direction = message.direction === 'outbound' ? 'outbound' : 'inbound';
    const directionClass = direction === 'outbound' ? 'is-self' : 'is-them';
    const who = direction === 'outbound' ? '助手' : (item.name || '候选人');
    const avatar = direction === 'outbound' ? '助' : candidateInitials(item);
    const avatarClass = direction === 'outbound' ? 'c6' : 'c1';
    const m = message;
    const text = m.content_text || m.content || m.message_text || '';
    return `<div class="msg ${directionClass}">
      <span class="avatar avatar-sm ${avatarClass} msg-av" aria-hidden="true">${html(avatar)}</span>
      <div class="msg-col">
        <div class="msg-head">
          <span class="msg-who">${html(who)}</span>
          ${direction === 'outbound' ? renderTimelineFlag(message) : ''}
          <span class="msg-time">${html(formatTimelineTime(message.sent_at || message.created_at))}</span>
        </div>
        <div class="bubble">${html(text || '（空消息）')}</div>
      </div>
    </div>`;
  }

  function formatTimelineActionDetail(action = {}, payload = {}) {
    const actionType = String(action.action_type || '').toLowerCase();
    if (actionType === 'followup_image_unknown_after_click') {
      return '已点击发送，等待 BOSS 同步确认';
    }
    if (actionType === 'followup_image_sent') {
      return '已确认发送';
    }

    const candidates = [
      action.result,
      payload.result,
      payload.reason,
      payload.fileName,
      payload.file_name
    ];
    for (const value of candidates) {
      const detail = formatTimelineActionDetailValue(value);
      if (detail) return detail;
    }
    return '';
  }

  function formatTimelineActionDetailValue(value) {
    if (value === null || value === undefined || value === '') return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      return humanizeRunReason(String(value));
    }
    if (typeof value !== 'object') return '';
    const reason = firstText(value, ['reason', 'error', 'errorMessage', 'error_message', 'message', 'status']);
    if (reason) return humanizeRunReason(reason);
    if (value.verified === true) return '已确认发送';
    if (value.sent === true || value.clickedSend === true) return '已点击发送，等待确认';
    return '';
  }

  function renderTimelineAction(action) {
    const payload = metadataObject(action.payload);
    const detail = formatTimelineActionDetail(action, payload);
    const time = action.occurred_at || action.created_at;
    return `<div class="tl-system">
      <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
      <span class="msg-time">${html(formatTimelineTime(time))}</span>
      <span>${html(statusLabel(action.action_type))}${detail ? ` · ${html(detail)}` : ''}</span>
    </div>`;
  }

  function renderCandidateDetailTimeline({ item, messages, actions }) {
    const entries = [
      ...messages.map((message) => ({
        type: 'message',
        t: message.sent_at || message.created_at,
        message
      })),
      ...actions.map((action) => ({
        type: 'action',
        t: action.occurred_at || action.created_at,
        action
      }))
    ].sort((a, b) => new Date(normalizeDisplayDateInput(a.t || 0)) - new Date(normalizeDisplayDateInput(b.t || 0)));

    if (!entries.length) {
      return '<div class="tl-system">暂无沟通记录</div>';
    }

    let lastDay = '';
    return entries.map((entry) => {
      const day = timelineDateKey(entry.t);
      const separator = day && day !== lastDay
        ? `<div class="tl-day"><span>${html(formatTimelineDay(entry.t))}</span></div>`
        : '';
      if (day) lastDay = day;
      const body = entry.type === 'message'
        ? renderTimelineMessage({ item, message: entry.message })
        : renderTimelineAction(entry.action);
      return `${separator}${body}`;
    }).join('');
  }

  function renderCandidateDetailSummary(item) {
    const profile = metadataObject(item.profile_metadata);
    const workflow = metadataObject(item.workflow_metadata);
    const sourceProfile = metadataObject(workflow.sourceProfile || profile.sourceProfile);
    const currentCompany = profile.current_company || profile.currentCompany || profile.company || sourceProfile.company || item.company || '未获取';
    const sourceText = item.plan_slot_type
      ? `${item.job_name || 'BOSS 职位'} · ${item.plan_slot_type}`
      : (item.job_name ? `寻源职位「${item.job_name}」` : '本机 BOSS 自动化同步');
    const contactText = item.phone || item.wechat || '未获取';

    $$('.info-row').forEach((row) => {
      const k = $('.info-k', row)?.textContent || '';
      const v = $('.info-v', row);
      if (!v) return;
      if (k.includes('应聘岗位')) v.textContent = item.job_name || '—';
      if (k.includes('当前公司')) v.textContent = currentCompany;
      if (k.includes('所在地')) v.textContent = item.city || sourceProfile.city || '—';
      if (k.includes('来源')) v.textContent = sourceText;
      if (k.includes('联系方式')) v.textContent = contactText;
    });
  }

  // ── 候选人详情:补全身份卡 attr / AI 评级结论 / 命中证据 / AI 点评 / 候选人画像 ──
  // 数据全部来自接口(profile_metadata + 招呼卡 sourceProfile);任一字段缺失则保留页面诚实占位,绝不造假。
  const CAND_TIER_LABELS = { A: '强匹配 · 优先沟通', B: '较匹配 · 可沟通', C: '匹配一般', D: '匹配度低' };
  const CAND_ATTR_ICONS = {
    age: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>',
    education: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M22 10L12 5 2 10l10 5 10-5z"/><path d="M6 12v5c0 1 2.5 2.5 6 2.5s6-1.5 6-2.5v-5"/></svg>',
    experience: '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="7" width="18" height="13" rx="2"/><path d="M8 7V5a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2"/></svg>'
  };
  const CAND_HIT_ICON = '<span class="fic"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>';
  const CAND_FLAG_ICON = '<span class="fic"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>';
  // facts 值归一化:数组取非空项;LLM 偶发把数组漂成字符串时收敛为单元素;否则空数组
  function candFactList(value) {
    if (Array.isArray(value)) return value.map((x) => String(x).trim()).filter(Boolean);
    const text = String(value === null || value === undefined ? '' : value).trim();
    return text ? [text] : [];
  }
  // 画像短标量按阅读任务分组:避免宽右栏中 label/value 被拉得太散、纵向过密。
  const CAND_PORTRAIT_GROUPS = [
    { title: '基本信息', fields: [['age', '年龄'], ['gender', '性别'], ['city', '所在地'], ['activeText', '活跃度']] },
    { title: '求职意向', fields: [['expectedPosition', '期望岗位'], ['salary', '期望薪资'], ['workStatus', '求职状态']] },
    { title: '背景资历', fields: [['education', '学历'], ['experience', '工作经验'], ['school', '学校']] }
  ];

  function candidateSourceProfile(item) {
    const profile = metadataObject(item.profile_metadata);
    const workflow = metadataObject(item.workflow_metadata);
    return metadataObject(workflow.sourceProfile || profile.sourceProfile);
  }

  // 与旧管理台 candidate-ui-helpers.formatProfileValue 等价:数组→顿号拼接;{time,content}[]→逐行
  function formatSourceProfileValue(value) {
    if (Array.isArray(value)) {
      if (!value.length) return '';
      if (value.every((it) => it && typeof it === 'object')) {
        return value.map((it) => [it.time, it.content].filter(Boolean).join('  ')).filter(Boolean).join('\n');
      }
      return value.filter(Boolean).join('、');
    }
    return value === null || value === undefined ? '' : String(value).trim();
  }

  function renderCandidateDetailIdentity(item) {
    const profile = metadataObject(item.profile_metadata);
    const sp = candidateSourceProfile(item);

    // 顶部 attr:年龄/学历/经验 —— 招呼卡(sourceProfile)优先,简历解析列(p.education/experience)回落
    const attrs = $('#candAttrs');
    if (attrs) {
      const age = sp.age || profile.age;
      const education = item.education || sp.education;
      const experience = item.experience || sp.experience;
      attrs.innerHTML = [
        `<span class="attr">${CAND_ATTR_ICONS.age}${html(age ? `${age} 岁` : '年龄待同步')}</span>`,
        '<span class="vsep"></span>',
        `<span class="attr">${CAND_ATTR_ICONS.education}${html(education || '学历待同步')}</span>`,
        '<span class="vsep"></span>',
        `<span class="attr">${CAND_ATTR_ICONS.experience}${html(experience || '经验待同步')}</span>`
      ].join('');
    }

    // facts 形状由 LLM prompt 钉死:{city,experience,education,matchPoints:[],redFlags:[]}。
    // 按已知 schema 二分,只取「判断」(命中/风险),客观字段 city/experience/education 不在此复述
    // (它们已在顶部 attr 与右列画像有权威位置);redFlags 必须走风险样式,绝不画成命中。
    const facts = profile.facts && typeof profile.facts === 'object' ? profile.facts : {};
    const matchPoints = candFactList(facts.matchPoints);
    const redFlags = candFactList(facts.redFlags);

    // AI 评级:tier → 大徽标 + 姓名旁小徽标 + 结论文案 + 命中/风险计数 + 建议动作
    const tier = String(profile.priority || profile.tier || '').trim().toUpperCase();
    const decision = profile.decision || '';
    const reasoning = String(profile.reasoning || '').trim();
    if (tier) {
      const lower = tier.toLowerCase();
      const big = $('#tierBadge');
      if (big) { big.textContent = tier; big.className = `tier ${lower} tier-lg`; big.setAttribute('aria-label', `AI 评级 ${tier}`); }
      const small = $('#nameTier');
      if (small) { small.textContent = tier; small.className = `tier ${lower}`; }
      const label = $('#tierLabel');
      if (label) label.textContent = CAND_TIER_LABELS[tier] || `Tier ${tier}`;
      const sub = $('#tierSub');
      if (sub) {
        const parts = [];
        if (matchPoints.length) parts.push(`<b>${matchPoints.length}</b> 项命中`);
        if (redFlags.length) parts.push(`<b style="color:var(--warn)">${redFlags.length}</b> 项风险`);
        if (decision) parts.push(`AI 建议${decision === 'greet' ? '打招呼' : '跳过'}`);
        sub.innerHTML = parts.length ? parts.join(' · ') : 'AI 已评级';
      }
    }

    // 命中点(✓ 绿)/ 风险点(⚠ 橙)逐条成行;两者皆空则保留页面诚实占位,不编造
    const factGroup = $('#factGroup');
    if (factGroup && (matchPoints.length || redFlags.length)) {
      const row = (cls, icon, text) => `<div class="fact-row ${cls}">${icon}<span>${html(text)}</span></div>`;
      factGroup.innerHTML = [
        ...matchPoints.map((t) => row('hit', CAND_HIT_ICON, t)),
        ...redFlags.map((t) => row('flag', CAND_FLAG_ICON, t))
      ].join('');
    }

    // AI 点评:profile_metadata.reasoning;无则保留占位
    const aiNote = $('#aiNote');
    if (aiNote && reasoning) aiNote.textContent = reasoning;
  }

  function portraitFieldValue(sp, key) {
    const raw = key === 'expectedPosition' ? (sp.expectedPosition || sp.expectPosition) : sp[key];
    return formatSourceProfileValue(raw);
  }

  function renderPortraitInfoGroups(sp) {
    const cards = CAND_PORTRAIT_GROUPS.map((group) => {
      const rows = group.fields.map(([key, label]) => {
        const value = portraitFieldValue(sp, key);
        return value ? `<div class="rs-info-item"><span class="rs-info-k">${html(label)}</span><strong class="rs-info-v">${html(value)}</strong></div>` : '';
      }).filter(Boolean);
      if (!rows.length) return '';
      return `<div class="rs-info-card"><div class="rs-info-card-h">${html(group.title)}</div><div class="rs-info-list">${rows.join('')}</div></div>`;
    }).filter(Boolean);
    return cards.length ? `<div class="rs-info-groups">${cards.join('')}</div>` : '';
  }

  function parsePortraitTimelineEntry(value) {
    const raw = value && typeof value === 'object' ? value : { content: value };
    const content = String(raw.content || raw.text || raw.name || '').trim();
    const time = String(raw.time || raw.period || raw.date || raw.duration || '').trim();
    const explicitTitle = String(raw.title || raw.role || raw.position || raw.major || '').trim();
    const explicitOrg = String(raw.company || raw.org || raw.organization || raw.school || '').trim();
    const desc = formatSourceProfileValue(raw.description || raw.desc || raw.detail || '').trim();
    let title = explicitTitle || content;
    let org = explicitOrg;

    if (!explicitTitle && !explicitOrg && content.includes(' · ')) {
      const parts = content.split(' · ').map((part) => part.trim()).filter(Boolean);
      title = parts.pop() || content;
      org = parts.join(' · ');
    }

    return (time || title || org || desc) ? { time, title, org, desc } : null;
  }

  // 工作/教育经历:{time,content}[] → rs-entry 时间线;非结构化字符串则回退长文块
  function candPortraitTimeline(title, value) {
    const entries = (Array.isArray(value) ? value : []).map(parsePortraitTimelineEntry).filter(Boolean);
    if (!entries.length) {
      const text = formatSourceProfileValue(value);
      return text ? `<div class="rs-block"><div class="rs-block-h">${html(title)}</div><div class="rs-longtext">${html(text).replace(/\n/g, '<br>')}</div></div>` : '';
    }
    const rows = entries.map((e) => `<div class="rs-entry"><span class="rs-rail"></span><div class="rs-entry-main"><div class="rs-entry-top"><span class="rs-entry-title">${html(e.title || e.org)}</span>${e.time ? `<span class="rs-entry-date">${html(e.time)}</span>` : ''}</div>${e.org ? `<div class="rs-entry-org">${html(e.org)}</div>` : ''}${e.desc ? `<div class="rs-entry-desc">${html(e.desc).replace(/\n/g, '<br>')}</div>` : ''}</div></div>`).join('');
    return `<div class="rs-block"><div class="rs-block-h">${html(title)}</div><div class="rs-timeline">${rows}</div></div>`;
  }

  function renderCandidateDetailPortrait(item) {
    const slot = $('#portraitSlot');
    if (!slot) return;
    const sp = candidateSourceProfile(item);
    const blocks = [];

    // 1) 短标量:按基本信息 / 求职意向 / 背景资历分组展示,避免截图中宽栏 KV 过密
    blocks.push(renderPortraitInfoGroups(sp));

    // 2) 技能标签:chip 流式
    const tags = Array.isArray(sp.tags) ? sp.tags.map((x) => String(x).trim()).filter(Boolean) : candFactList(sp.tags);
    if (tags.length) blocks.push(`<div class="rs-block"><div class="rs-block-h">技能标签</div><div class="rs-chips">${tags.map((t) => `<span class="rs-chip">${html(t)}</span>`).join('')}</div></div>`);

    // 3) 个人优势:小标题在上、整幅在下
    const advantages = formatSourceProfileValue(sp.advantages);
    if (advantages) blocks.push(`<div class="rs-block"><div class="rs-block-h">个人优势</div><div class="rs-longtext">${html(advantages).replace(/\n/g, '<br>')}</div></div>`);

    // 4) 工作经历 / 教育经历:时间线条目
    blocks.push(candPortraitTimeline('工作经历', sp.workHistory));
    blocks.push(candPortraitTimeline('教育经历', sp.eduHistory));

    // 5) 完整简历详情:寻源时点开过候选人详情(workflow_metadata.fullResumeText)就在这里
    //    展示在线简历全文 + 查看时间,与「仅列表卡片摘要」状态明确区分。长文走 rs-longtext,
    //    由 hydrateCandidateDetail 的 applyCandClamp 统一夹紧(展开全文/收起)。
    const workflow = metadataObject(item.workflow_metadata);
    const fullResumeText = typeof workflow.fullResumeText === 'string' ? workflow.fullResumeText.trim() : '';
    if (fullResumeText) {
      const readAt = workflow.resumeReadAt ? formatDate(workflow.resumeReadAt) : '';
      const badge = `<span class="rs-chip">已查看详情${readAt ? ` · ${html(readAt)}` : ''}</span>`;
      blocks.push(`<div class="rs-block"><div class="rs-block-h">完整简历详情 ${badge}</div><div class="rs-longtext">${html(fullResumeText).replace(/\n/g, '<br>')}</div></div>`);
    }

    const filled = blocks.filter(Boolean);
    if (!filled.length) return;   // 无招呼卡画像数据 → 保留诚实「暂无画像资料」占位
    slot.classList.remove('empty');
    slot.innerHTML = filled.join('');
  }

  // 长文夹紧:超过 maxLines 行才夹紧并追加「展开全文/收起」;不长则不动、不加按钮
  function applyCandClamp(el, maxLines) {
    if (!el || el.dataset.clampDone || !el.textContent.trim()) return;
    el.dataset.clampDone = '1';
    el.style.setProperty('--cand-clamp-lines', String(maxLines));
    el.classList.add('cand-clamp');
    if (el.scrollHeight - el.clientHeight <= 2) { el.classList.remove('cand-clamp'); return; }
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'cand-clamp-toggle';
    btn.textContent = '展开全文';
    btn.setAttribute('aria-expanded', 'false');
    btn.addEventListener('click', () => {
      const clamped = el.classList.toggle('cand-clamp');
      btn.textContent = clamped ? '展开全文' : '收起';
      btn.setAttribute('aria-expanded', String(!clamped));
    });
    el.insertAdjacentElement('afterend', btn);
  }

  async function wireCandidateDetailPager(currentId) {
    const prev = $('#prevCandBtn');
    const next = $('#nextCandBtn');
    const pos = $('#candPos');
    if (!prev && !next && !pos) return;

    let items = [];
    try {
      const data = await api('/api/candidates?pageSize=500');
      items = Array.isArray(data) ? data : (data.items || []);
    } catch (error) {
      console.warn('[toc-api] candidate pager load failed', error);
    }

    const index = items.findIndex((candidate) => String(candidate.id || candidate.candidate_id) === String(currentId));
    const total = items.length;
    if (pos) {
      pos.innerHTML = index >= 0 ? `<b>${index + 1}</b> / ${total}` : '本机详情';
      pos.setAttribute('aria-label', index >= 0 ? `当前第 ${index + 1} 位，共 ${total} 位候选人` : '当前候选人详情');
    }

    function go(delta) {
      const target = index >= 0 ? items[index + delta] : null;
      if (!target?.id) return;
      location.href = `candidate-detail.html?id=${encodeURIComponent(target.id)}${candidateDetailReturnSuffix()}`;
    }

    if (prev && !prev.dataset.tocPagerBound) {
      prev.dataset.tocPagerBound = '1';
      prev.disabled = index <= 0;
      prev.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        go(-1);
      }, { capture: true });
    } else if (prev) prev.disabled = index <= 0;

    if (next && !next.dataset.tocPagerBound) {
      next.dataset.tocPagerBound = '1';
      next.disabled = index < 0 || index >= total - 1;
      next.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        go(1);
      }, { capture: true });
    } else if (next) next.disabled = index < 0 || index >= total - 1;

    if (!document.body.dataset.tocPagerKeyBound) {
      document.body.dataset.tocPagerKeyBound = '1';
      document.addEventListener('keydown', (event) => {
        if (event.key !== 'ArrowLeft' && event.key !== 'ArrowRight') return;
        const target = event.target;
        if (target && ['TEXTAREA', 'INPUT', 'SELECT'].includes(target.tagName)) return;
        if (target?.isContentEditable || event.metaKey || event.ctrlKey || event.altKey) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        go(event.key === 'ArrowLeft' ? -1 : 1);
      }, { capture: true });
    }
  }


  function wireCandidateDetailManualReplyUnavailable(selector = '#manualReply, #manualSend', blockedMessage = '当前详情页不支持手动发送 BOSS 消息；请通过自动跟进流程或 BOSS 工作台完成真实回复。') {
    $$(selector).forEach((button) => {
      if (!button || button.dataset.tocManualReplyBound) return;
      button.dataset.tocManualReplyBound = '1';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const composer = $('#manualComposer');
        if (composer) composer.classList.remove('is-open');
        const input = $('#manualInput');
        if (input) input.value = '';
        const status = $('#takeoverStatus');
        if (status) {
          status.textContent = blockedMessage;
          status.classList.add('is-manual');
        }
        showCandidateDetailActionNotice(blockedMessage);
      }, { capture: true });
    });
  }

  function wireCandidateDetailManualActions() {
    $$('#confirmGreet, #confirmAsk, #confirmReject').forEach((button) => {
      if (!button || button.dataset.tocManualActionBound) return;
      button.dataset.tocManualActionBound = '1';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        if (window.AppShell?.closeModal) {
          const modal = button.closest('.modal-overlay');
          if (modal) window.AppShell.closeModal(modal);
        }
        showCandidateDetailActionNotice('请通过自动寻源/跟进流程执行 BOSS 动作；当前详情页不会伪造打招呼、要简历或标记结果。');
      }, { capture: true });
    });
  }

  function showCandidateDetailActionNotice(message) {
    const body = $('.page-body') || document.body;
    if (!body) return;
    const existing = $('#toc-action-notice');
    if (existing) existing.remove();
    const banner = document.createElement('div');
    banner.id = 'toc-action-notice';
    banner.className = 'banner banner-warn';
    banner.style.marginBottom = 'var(--space-4)';
    banner.innerHTML = `<div class="banner-body"><div class="banner-title">${html(message)}</div></div>`;
    body.insertBefore(banner, body.firstChild);
  }

  function wireCandidateDetailResumeActions(candidate, attachments) {
    const attachment = (attachments || []).find((row) => row.status === 'downloaded' && row.stored_path) || (attachments || [])[0] || null;
    const resumePath = attachment?.stored_path || candidate.resume_path || '';
    const realName = attachment?.file_name || (resumePath ? resumePath.split('/').pop() : '');
    const hasResume = Boolean(attachment || resumePath);
    // 只有真有附件/简历路径才显示文件名;否则保留诚实占位「等待 BOSS 同步简历附件」,绝不编造文件名
    if (realName) {
      $$('.file-name').forEach((el) => { if (el.textContent.includes('.pdf') || el.textContent.includes('简历')) el.textContent = realName; });
    }
    const fileSub = $('.file-sub');
    if (fileSub && attachment) fileSub.textContent = `${attachment.mime_type || 'PDF'} · ${formatFileSize(attachment.file_size)} · ${statusLabel(attachment.status)}`;

    const dlBtn = $('#dlBtn');
    if (dlBtn) dlBtn.disabled = !hasResume;   // 无真实简历则禁用下载,不给「点了才说没有」的假按钮
    if (dlBtn && !dlBtn.dataset.tocDetailDownloadBound) {
      dlBtn.dataset.tocDetailDownloadBound = '1';
      dlBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const slot = $('#dlSlot');
        if (slot) slot.innerHTML = '<span class="dl-row" style="color:var(--muted);font-size:var(--text-sm);font-weight:var(--weight-emphasis)"><span class="spinner"></span>下载中…</span>';
        try {
          const result = await downloadBlob('/api/candidates/bulk-resume-download', {
            body: { candidateIds: [candidate.id] },
            fallbackName: `${candidate.name || 'candidate'}-resume.zip`
          });
          if (slot) slot.innerHTML = `<span class="dl-row" style="color:var(--success);font-size:var(--text-sm);font-weight:var(--weight-emphasis)">已下载 ${html(result.fileName)}</span>`;
        } catch (error) {
          console.warn('[toc-api] candidate detail resume download failed', error);
          if (slot) slot.innerHTML = '<span class="dl-row" style="color:var(--danger);font-size:var(--text-sm);font-weight:var(--weight-emphasis)">暂无可下载简历</span>';
        }
      }, { capture: true });
    }

    const openBtn = $('#openPdfBtn');
    if (openBtn && !openBtn.dataset.tocDetailOpenBound) {
      openBtn.dataset.tocDetailOpenBound = '1';
      openBtn.disabled = !(attachment?.stored_path || candidate.resume_path);
      openBtn.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const resumePath = attachment?.stored_path || candidate.resume_path;
        if (!resumePath) return;
        window.open(`/api/resume-preview?path=${encodeURIComponent(resumePath)}`, '_blank', 'noopener');
      }, { capture: true });
    }
  }

  function formatFileSize(value) {
    const n = Number(value || 0);
    if (!n) return '未知大小';
    if (n < 1024 * 1024) return `${Math.round(n / 1024)} KB`;
    return `${(n / 1024 / 1024).toFixed(1)} MB`;
  }

  async function hydrateSettings() {
    if (page !== 'settings') return;
    const status = await getTocStatus();
    const boss = status.bossAccount || {};
    const browser = status.browserInstance || {};
    const settings = status.settings || {};
    const chromeDesc = $('#chrome-endpoint-desc');
    if (chromeDesc) chromeDesc.textContent = `本机 Chrome ${browser.status || 'unknown'} · ${browser.cdp_endpoint || '未配置 CDP'}`;
    setText('#chrome-state-dot', browser.status === 'offline' ? '未连接' : '已连接');
    const chromeDot = $('#chrome-state-dot');
    if (chromeDot) {
      chromeDot.classList.toggle('running', browser.status !== 'offline');
      chromeDot.classList.toggle('paused', browser.status === 'offline');
    }
    applySettingsBossState(boss, browser);
    const nick = $('#nickname');
    const displayName = pickDisplayName({ settings, boss, fallback: '' });
    if (nick && displayName) nick.value = displayName;
    applySettingsNickname(nick?.value || displayName || '');
    const llmModel = $('#llm-model');
    if (llmModel && settings.llm_model) llmModel.value = normalizeLlmModelName(settings.llm_model);
    const llmBase = $('#llm-base');
    if (llmBase && (settings.llm_base_url || settings.llm_api_base)) llmBase.value = settings.llm_base_url || settings.llm_api_base;
    updateSettingsLlmSummary(settings);
    const upload = $('#data-upload-enabled');
    if (upload) upload.checked = settings.data_upload_enabled === true;
    const dataPanel = $('#settings-data-summary');
    if (dataPanel) dataPanel.textContent = `本机 SQLite：${status.counts.jobs} 个职位、${status.counts.candidates} 位候选人、${status.counts.runs} 条运行记录。`;
    setText('#data-candidate-count', status.counts.candidates || 0);
    wireSettingsSave();
    wireSettingsBossConnection();
    wireSettingsBrowserDownload();
    wireSettingsBossUnbind();
    wireSettingsUpdates();
    renderChangelog();
    wireSettingsLlmTest();
    wireSettingsDataUpload();
    wireSettingsCandidateExport();
    wireSettingsDataDirectory();
    wireSettingsDataBackup();
    wireSettingsDataWipe();
  }

  function wireSettingsSave() {
    const nick = $('#nickname');
    if (nick && !nick.dataset.tocBound) {
      nick.dataset.tocBound = '1';
      wireSettingsNicknameSave(nick);
    }
  }

  function updateSettingsLlmSummary(settings = {}) {
    const summary = $('#llm-config-summary');
    if (!summary) return;
    const apiBase = settings.llm_base_url || settings.llm_api_base || '';
    const model = settings.llm_model || '';
    if (!apiBase && !model) {
      summary.textContent = '未配置 · 填写接口、模型和密钥后测试保存。';
      return;
    }
    const parts = [];
    if (model) parts.push(`模型 ${normalizeLlmModelName(model)}`);
    if (apiBase) parts.push('接口已配置');
    summary.textContent = parts.join(' · ');
  }

  function applySettingsNickname(value) {
    const name = String(value || '').trim() || '本机用户';
    const avatar = $('#avatar-preview');
    if (avatar) avatar.textContent = name.charAt(0) || '本';
    $$('.account-name').forEach((el) => { el.textContent = name; });
    const homeSub = $('#homeSub');
    if (homeSub) {
      homeNickname = name; // 历史回放态 #homeSub 归 renderHomeDateControls 单笔写,这里只记名字待回今天恢复
      if (!document.body.classList.contains('is-history')) {
        const nowText = new Date().toLocaleDateString('zh-CN', { year: 'numeric', month: 'long', day: 'numeric', weekday: 'long' });
        homeSub.textContent = `${nowText} · 早上好，${name}`;
      }
    }
  }

  function setNicknameSaveStatus(className, text) {
    const saved = $('#nick-saved');
    if (!saved) return;
    saved.className = `save-inline is-show ${className}`;
    saved.textContent = text;
  }

  function wireSettingsNicknameSave(nick) {
    let timer = null;
    let seq = 0;
    let lastSaved = String(nick.value || '').trim();
    async function persistNow(event) {
      if (event) {
        event.preventDefault();
        event.stopImmediatePropagation();
      }
      const value = String(nick.value || '').trim();
      applySettingsNickname(value);
      if (!value) {
        setNicknameSaveStatus('retry', '昵称不能为空');
        return;
      }
      if (value === lastSaved) return;
      const currentSeq = ++seq;
      setNicknameSaveStatus('busy', '保存中…');
      try {
        await saveSettings({ nickname: value }, { statusSelector: '#nick-saved', silent: true });
        if (currentSeq !== seq) return;
        lastSaved = value;
        setNicknameSaveStatus('ok', '已保存到本机');
        setTimeout(() => {
          if (currentSeq === seq) $('#nick-saved')?.classList.remove('is-show');
        }, 1800);
      } catch (error) {
        console.warn('[toc-api] nickname save failed', error);
        if (currentSeq === seq) setNicknameSaveStatus('retry', '保存失败，失焦后重试');
      }
    }
    nick.addEventListener('input', (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      applySettingsNickname(nick.value);
      clearTimeout(timer);
      timer = setTimeout(() => persistNow(), 800);
    }, { capture: true });
    nick.addEventListener('blur', (event) => {
      clearTimeout(timer);
      persistNow(event);
    }, { capture: true });
    nick.addEventListener('change', (event) => {
      clearTimeout(timer);
      persistNow(event);
    }, { capture: true });
  }

  async function saveSettings(values, { statusSelector = '', silent = false } = {}) {
    await api('/api/toc/settings', { method: 'PATCH', body: JSON.stringify(values) });
    tocStatusPromise = null;
    if (silent) return;
    const saved = statusSelector ? $(statusSelector) : ($('#llm-test-result') || $('#nick-saved'));
    if (saved) saved.textContent = '已保存到本机';
  }

  function setInlineStatus(selector, className, text) {
    const el = $(selector);
    if (!el) return;
    el.className = `inline-status ${className}`;
    el.textContent = text;
  }

  function renderSettingsUpdateFound(update = {}) {
    const row = $('#update-found-row');
    const download = $('#download-update');
    const version = update.version || update.latestVersion || update.targetVersion || '';
    if (!row || !download) return version;

    const available = update.updateAvailable === true && version;
    row.hidden = !available;
    if (!available) {
      delete download.dataset.tocTargetVersion;
      return '';
    }

    download.dataset.tocTargetVersion = version;
    const badge = row.querySelector('.badge');
    if (badge) badge.textContent = version.startsWith('v') ? version : `v${version}`;
    const desc = row.querySelector('.set-desc');
    if (desc) desc.textContent = update.changelog || update.releaseNotes || update.notes || '发现可用更新，点击后将启动本机更新任务。';
    const progress = $('#update-progress-wrap');
    if (progress) progress.hidden = true;
    const bar = $('#update-bar');
    if (bar) bar.style.width = '0%';
    setText('#update-progress-value', '0%');
    setText('#update-progress-label', '等待开始…');
    return version;
  }


  function renderCurrentVersion(version) {
    const el = $('#current-version');
    if (!el) return;
    const normalized = String(version || '').trim();
    // 后端无版本时回落 '0.0.0',此时不展示误导性版本号
    if (!normalized || normalized === '0.0.0') {
      el.hidden = true;
      return;
    }
    el.textContent = normalized.startsWith('v') ? normalized : `v${normalized}`;
    el.hidden = false;
  }

  async function renderChangelog() {
    const list = $('#changelog-list');
    if (!list) return;
    try {
      // 静态文件,随发布包一起打包(public/toc-app/changelog.json),无需鉴权
      const res = await fetch('/toc-app/changelog.json', { cache: 'no-store' });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      const releases = Array.isArray(data.releases) ? data.releases : [];
      if (!releases.length) {
        list.innerHTML = '<li class="set-desc">暂无更新记录</li>';
        return;
      }
      list.innerHTML = releases.map((rel) => {
        const ver = String(rel.version || '').trim();
        const verLabel = ver ? (ver.startsWith('v') ? ver : `v${ver}`) : '';
        const date = String(rel.date || '').trim();
        const items = Array.isArray(rel.items) ? rel.items : [];
        const itemsHtml = items.map((it) => `<li>${html(it)}</li>`).join('');
        return `<li>
          <div class="cl-ver">${html(verLabel)}${date ? ` <span class="cl-date">${html(date)}</span>` : ''}</div>
          ${itemsHtml ? `<ul class="cl-items">${itemsHtml}</ul>` : ''}
        </li>`;
      }).join('');
    } catch (error) {
      console.warn('[toc-api] changelog load failed', error);
      list.innerHTML = '<li class="set-desc">更新记录暂不可用</li>';
    }
  }

  let settingsUpdatePollTimer = null;
  let settingsUpdateIntentToken = '';

  function renderSettingsUpdateJob(job = null) {
    const progress = $('#update-progress-wrap');
    const bar = $('#update-bar');
    const download = $('#download-update');
    if (!job || !job.status) return false;

    if (progress) progress.hidden = false;
    const status = String(job.status || '');
    const percent = Math.max(0, Math.min(100, Number(job.progress?.percent) || (status === 'running' ? 10 : 0)));
    if (bar) bar.style.width = `${percent}%`;
    setText('#update-progress-value', `${Math.round(percent)}%`);

    if (['running', 'checking', 'downloading'].includes(status)) {
      if (download) {
        download.disabled = true;
        download.textContent = '更新中…';
      }
      setInlineStatus('#update-status', 'busy', job.id ? `更新任务运行中 · ${job.id}` : '更新任务运行中');
      setText('#update-progress-label', status === 'downloading' ? '正在下载更新…' : '正在准备更新…');
      return true;
    }
    if (['downloaded', 'installing', 'succeeded'].includes(status)) {
      if (bar) bar.style.width = '100%';
      setText('#update-progress-value', '100%');
      setText('#update-progress-label', status === 'installing' ? '正在安装，应用将自动重启…' : '更新已下载，准备安装…');
      setInlineStatus('#update-status', 'ok', '更新已就绪');
      if (download) {
        download.disabled = true;
        download.textContent = '等待重启…';
      }
      return status === 'installing';
    }
    if (status === 'failed') {
      setInlineStatus('#update-status', 'warn', job.error || '更新失败，请稍后重试');
      setText('#update-progress-label', job.error || '更新失败');
      if (download) {
        download.disabled = false;
        download.textContent = '重试更新';
      }
    }
    return false;
  }

  async function pollSettingsUpdateStatus() {
    clearTimeout(settingsUpdatePollTimer);
    try {
      const status = await api('/api/toc/update/status');
      settingsUpdateIntentToken = status.upgradeIntentToken || settingsUpdateIntentToken;
      renderCurrentVersion(status.currentVersion);
      if (status.latest?.updateAvailable) renderSettingsUpdateFound(status.latest);
      const keepPolling = renderSettingsUpdateJob(status.job);
      if (keepPolling) {
        settingsUpdatePollTimer = setTimeout(pollSettingsUpdateStatus, 1500);
      }
    } catch (error) {
      console.warn('[toc-api] update polling failed', error);
      setInlineStatus('#update-status', 'warn', '更新状态暂不可用');
    }
  }

  function wireSettingsUpdates() {
    const check = $('#check-update');
    const download = $('#download-update');
    if (!check || !download || check.dataset.tocUpdateBound) return;
    check.dataset.tocUpdateBound = '1';
    download.dataset.tocUpdateBound = '1';

    api('/api/toc/update/status')
      .then((status) => {
        settingsUpdateIntentToken = status.upgradeIntentToken || settingsUpdateIntentToken;
        renderCurrentVersion(status.currentVersion);
        const latest = status.latest || {};
        if (latest.updateAvailable) {
          renderSettingsUpdateFound(latest);
          setInlineStatus('#update-status', 'ok', '发现可用更新');
        } else if (status.updateCheckUrlConfigured === false || status.selfUpgradeEnabled === false) {
          setInlineStatus('#update-status', 'warn', '更新通道未启用');
        } else {
          setInlineStatus('#update-status', 'ok', '可检查更新');
        }
        if (status.job && renderSettingsUpdateJob(status.job)) {
          settingsUpdatePollTimer = setTimeout(pollSettingsUpdateStatus, 1500);
        }
      })
      .catch((error) => {
        console.warn('[toc-api] update status failed', error);
        setInlineStatus('#update-status', 'warn', '更新状态暂不可用');
      });

    check.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = check.textContent;
      check.disabled = true;
      check.textContent = '检查中…';
      setInlineStatus('#update-status', 'busy', '正在检查更新…');
      try {
        const update = await api('/api/toc/update/check', { method: 'POST', body: '{}' });
        const version = renderSettingsUpdateFound(update);
        setInlineStatus('#update-status', update.updateAvailable ? 'ok' : 'ok', update.updateAvailable ? `发现 ${version}` : '已是最新版本');
      } catch (error) {
        console.warn('[toc-api] update check failed', error);
        setInlineStatus('#update-status', 'warn', '检查失败，请稍后重试');
      } finally {
        check.disabled = false;
        check.textContent = oldText;
      }
    }, { capture: true });

    download.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const targetVersion = download.dataset.tocTargetVersion;
      if (!targetVersion) {
        setInlineStatus('#update-status', 'warn', '请先检查更新');
        return;
      }

      const oldText = download.textContent;
      download.disabled = true;
      download.textContent = '正在启动…';
      setInlineStatus('#update-status', 'busy', '正在启动更新任务…');
      const progress = $('#update-progress-wrap');
      if (progress) progress.hidden = false;
      setText('#update-progress-label', '已启动本机更新任务…');
      setText('#update-progress-value', '10%');
      const bar = $('#update-bar');
      if (bar) bar.style.width = '10%';
      try {
        const job = await api('/api/toc/update/start', {
          method: 'POST',
          headers: {
            'x-search-boss-upgrade-intent': 'confirm-online-upgrade',
            'x-search-boss-upgrade-token': settingsUpdateIntentToken
          },
          body: JSON.stringify({ version: targetVersion })
        });
        renderSettingsUpdateJob(job);
        pollSettingsUpdateStatus();
      } catch (error) {
        console.warn('[toc-api] update start failed', error);
        setInlineStatus('#update-status', 'warn', '启动失败，请稍后重试');
        setText('#update-progress-label', '启动失败');
        setText('#update-progress-value', '0%');
        if (bar) bar.style.width = '0%';
        download.disabled = false;
        download.textContent = oldText;
      }
    }, { capture: true });
  }

  function wireSettingsLlmTest() {
    const button = $('#llm-test');
    if (!button || button.dataset.tocLlmTestBound) return;
    button.dataset.tocLlmTestBound = '1';
    const apiKey = $('#api-key');
    const llmBase = $('#llm-base');
    const llmModel = $('#llm-model');

    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '测试并保存中…';
      setInlineStatus('#llm-test-result', 'busy', '正在发送真实连通性测试，成功后保存到本机…');
      const payload = {
        apiBase: llmBase?.value?.trim() || undefined,
        apiKey: apiKey?.value?.trim() || undefined,
        model: normalizeLlmModelName(llmModel?.value) || undefined
      };
      try {
        const result = await api('/api/toc/llm/test', {
          method: 'POST',
          body: JSON.stringify(payload)
        });
        const settingsToSave = {
          llm_base_url: payload.apiBase,
          llm_model: payload.model
        };
        if (payload.apiKey) settingsToSave.llm_api_key = payload.apiKey;
        await api('/api/toc/settings', {
          method: 'PATCH',
          body: JSON.stringify(settingsToSave)
        });
        updateSettingsLlmSummary({
          llm_base_url: payload.apiBase,
          llm_model: payload.model
        });
        setInlineStatus('#llm-test-result', 'ok', `连通正常 · ${result.model || payload.model}${result.latencyMs ? ` · ${result.latencyMs}ms` : ''} · 保存后会用于自动寻源评分`);
      } catch (error) {
        console.warn('[toc-api] llm test failed', error);
        setInlineStatus('#llm-test-result', 'warn', '测试失败，请检查接口地址、模型和密钥');
      } finally {
        button.disabled = false;
        button.textContent = oldText;
      }
    }, { capture: true });
  }

  function wireSettingsDataUpload() {
    const upload = $('#data-upload-enabled');
    if (!upload || upload.dataset.tocUploadBound) return;
    upload.dataset.tocUploadBound = '1';
    upload.addEventListener('change', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      setInlineStatus('#data-upload-status', 'busy', '保存中…');
      try {
        await saveSettings({ data_upload_enabled: upload.checked }, { silent: true });
        setInlineStatus('#data-upload-status', 'ok', upload.checked ? '已开启' : '已关闭');
      } catch (error) {
        console.warn('[toc-api] data upload save failed', error);
        upload.checked = !upload.checked;
        setInlineStatus('#data-upload-status', 'warn', '保存失败');
      }
    }, { capture: true });
  }

  function applySettingsBossState(boss = {}, browser = {}) {
    const authState = boss.auth_state || boss.authState || boss.status || 'unknown';
    const authReason = boss.auth_reason || boss.authReason || '';
    const authEvidence = metadataObject(boss.auth_evidence || boss.authEvidence);
    const boundBossUserId = boss.bound_boss_user_id || boss.boundBossUserId || '';
    const identityChanged = authReason === 'boss_identity_changed';
    const identityUnverified = authReason === 'boss_identity_unverified';
    const identityBindingMissing = authState === 'active' && !boundBossUserId;
    const isBound = authState === 'active' && !identityBindingMissing;
    const needsLogin = authState === 'login_required';
    const isVerifying = authState === 'verifying' || identityBindingMissing;
    const bossOk = $('#boss-ok');
    const bossErr = $('#boss-err');
    if (bossOk) bossOk.classList.toggle('hidden', needsLogin);
    if (bossErr) bossErr.classList.toggle('hidden', !needsLogin);

    const identity = $('#boss-ok .sub-hero .w-strong');
    if (identity) identity.textContent = boss.display_name || boss.boss_login_name || 'BOSS 账号';
    const stateText = isBound ? '在线' : identityBindingMissing ? '待确认身份' : isVerifying ? '待确认' : needsLogin ? '需登录' : '待检测';
    const stateClass = isBound ? 'running' : isVerifying ? 'paused' : needsLogin ? 'error' : 'stopped';
    const stateDot = $('#boss-ok .sub-hero .status-dot');
    if (stateDot) {
      stateDot.textContent = stateText;
      stateDot.className = `status-dot ${stateClass}`;
    }
    const authLabel = isBound ? '已绑定' : identityBindingMissing ? '待确认身份' : statusLabel(authState);
    const meta = $('#boss-ok .sub-hero .text-muted');
    if (meta) meta.textContent = `状态：${authLabel} · Chrome ${browser.status || 'unknown'}`;
    const bindBadge = $('#boss-ok .sub-hero .badge');
    if (bindBadge) {
      const badgeClass = isBound ? 'badge-accent' : isVerifying ? 'badge-warning' : needsLogin ? 'badge-danger' : 'badge-neutral';
      const badgeText = isBound ? '已绑定' : identityBindingMissing ? '待确认身份' : isVerifying ? '待确认' : needsLogin ? '需登录' : '待检测';
      bindBadge.className = `badge ${badgeClass}`;
      bindBadge.innerHTML = `<span class="dot"></span>${badgeText}`;
    }

    const bindRow = $('#boss-identity-bind-row');
    if (bindRow) bindRow.hidden = !identityBindingMissing;
    const bindDesc = $('#boss-identity-bind-desc');
    if (bindDesc && identityBindingMissing) {
      const name = boss.display_name || boss.boss_login_name || '当前招聘号';
      bindDesc.textContent = `招聘号「${name}」还没有绑定 BOSS userId。请确认 Chrome 里登录的是它对应的 BOSS 账号后再点击确认；确认后会固定此身份，后续换登其它 BOSS 会自动拦截。`;
    }

    const okDesc = $('#boss-ok .set-desc');
    if (okDesc) okDesc.textContent = isBound
      ? `BOSS 账号状态：${authLabel} · 风险等级 ${boss.risk_level || 'normal'}`
      : identityBindingMissing
        ? '已登录 BOSS，但还需要确认身份绑定；确认前不会自动寻源。'
        : '已打开 BOSS 登录页，请先在页面完成登录；完成前不会标记为已绑定。';

    const errLabel = $('#boss-err .set-label');
    if (errLabel) {
      errLabel.textContent = identityChanged
        ? 'BOSS 账号不匹配'
        : identityUnverified
          ? 'BOSS 身份暂时无法确认'
          : 'BOSS 登录已失效';
    }
    const errDesc = $('#boss-err .set-desc');
    if (errDesc) {
      if (identityChanged) {
        const expected = authEvidence.expected || boss.bound_identity || boss.boundIdentity || boss.display_name || '此招聘号绑定账号';
        const actual = authEvidence.actual || authEvidence.identity?.displayName || '其它 BOSS 账号';
        errDesc.textContent = `当前 Chrome 登录的是「${actual}」，不是此招聘号绑定的「${expected}」。自动寻源已暂停，请切回正确账号；如需使用其它 BOSS，请新增招聘号。`;
      } else if (identityUnverified) {
        errDesc.textContent = '暂时无法读取当前 BOSS 的稳定身份，请刷新 BOSS 页面后重试。';
      } else {
        errDesc.textContent = needsLogin
          ? '当前未检测到可用 BOSS 登录态，请重新登录后继续自动寻源。'
          : 'BOSS 账号状态正常。';
      }
    }

    const chromeDesc = $('#chrome-endpoint-desc');
    if (chromeDesc && browser.cdp_endpoint) {
      chromeDesc.textContent = `本机 Chrome ${browser.status || 'unknown'} · ${browser.cdp_endpoint}`;
    }
  }

  function wireSettingsBossConnection() {
    $$('#boss-relogin, #boss-fix').forEach((button) => {
      if (!button || button.dataset.tocBossBound) return;
      button.dataset.tocBossBound = '1';
      button.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const oldText = button.textContent;
        button.disabled = true;
        button.textContent = '正在打开 BOSS 登录…';
        try {
          const result = await api('/api/setup/boss-login/start', { method: 'POST', body: '{}' });
          const finalUrl = String(result.loginNavigation?.url || '');
          if (result.loginNavigation?.ok !== true || !/\/web\/user\/?/i.test(finalUrl)) {
            throw new Error('boss_login_page_open_failed');
          }
          applySettingsBossState(result.item || {}, result.browserInstance || {});
          const desc = $('#boss-ok .set-desc') || $('#boss-err .set-desc');
          if (desc) desc.textContent = `已打开 ${result.browserInstance?.cdp_endpoint || '本机 Chrome'}，请在 BOSS 页面完成登录。`;
          button.textContent = '已打开登录页';
        } catch (error) {
          console.warn('[toc-api] settings relogin failed', error);
          button.textContent = '打开失败，重试';
        } finally {
          setTimeout(() => { button.disabled = false; button.textContent = oldText; }, 1800);
        }
      }, { capture: true });
    });

    const bindIdentityBtn = $('#boss-bind-identity');
    if (bindIdentityBtn && !bindIdentityBtn.dataset.tocBindIdentityBound) {
      bindIdentityBtn.dataset.tocBindIdentityBound = '1';
      bindIdentityBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const oldText = bindIdentityBtn.textContent;
        bindIdentityBtn.disabled = true;
        bindIdentityBtn.textContent = '确认中…';
        const row = $('#chrome-detect-result-row');
        if (row) row.hidden = false;
        setInlineStatus('#chrome-detect-result', 'busy', '正在确认当前 BOSS 身份…');
        try {
          const result = await api('/api/setup/boss-login/confirm-identity', { method: 'POST', body: '{}' });
          applySettingsBossState(result.item || {}, result.browserInstance || {});
          await refreshBossAccountRail();
          const name = result.identityBinding?.displayName || result.item?.display_name || '当前 BOSS';
          setInlineStatus('#chrome-detect-result', 'ok', `已绑定 ${name} · userId ${result.identityBinding?.bossUserId || result.item?.bound_boss_user_id || ''}`);
        } catch (error) {
          console.warn('[toc-api] boss identity confirm failed', error);
          setInlineStatus('#chrome-detect-result', 'warn', error.publicMessage || '确认失败，请先登录正确的 BOSS 账号后重试');
        } finally {
          bindIdentityBtn.disabled = false;
          bindIdentityBtn.textContent = oldText;
        }
      }, { capture: true });
    }

    const detectBtn = $('#chrome-detect');
    if (detectBtn && !detectBtn.dataset.tocDetectBound) {
      detectBtn.dataset.tocDetectBound = '1';
      detectBtn.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const oldText = detectBtn.textContent;
        const row = $('#chrome-detect-result-row');
        if (row) row.hidden = false;
        detectBtn.disabled = true;
        detectBtn.textContent = '检测中…';
        setInlineStatus('#chrome-detect-result', 'busy', '正在读取本机 Chrome/CDP 状态…');
        try {
          const result = await api('/api/setup/check-chrome?ensure=1');
          const connected = result.running === true || result.ok === true;
          const loginStatus = result.loginStatus || {};
          const loggedIn = loginStatus.loggedIn === true;
          const identityChanged = result.identityChanged === true;
          const identityUnverified = result.item?.auth_reason === 'boss_identity_unverified' || result.item?.authReason === 'boss_identity_unverified';
          const identityBindingMissing = result.item?.auth_state === 'active' && !result.item?.bound_boss_user_id;
          const ok = connected && loggedIn && !identityChanged && !identityBindingMissing;
          const message = !connected
            ? `未连接 · ${result.endpoint || '未配置 CDP'}`
            : identityChanged
              ? `${identityUnverified ? '暂时无法确认当前 BOSS 登录身份，请刷新后重试' : '当前 Chrome 登录的是其它 BOSS 账号'} · ${result.endpoint || '未配置 CDP'}`
              : identityBindingMissing
                ? `BOSS 已登录，但还需点击「确认当前 BOSS 身份」完成 userId 绑定 · ${result.endpoint || '未配置 CDP'}`
                : loggedIn
                  ? `连接正常 · BOSS 已登录，状态已刷新 · ${result.endpoint || '未配置 CDP'}`
                  : `需要先登录 BOSS · ${result.endpoint || '未配置 CDP'}`;
          setInlineStatus('#chrome-detect-result', ok ? 'ok' : 'warn', message);
          if (result.item) applySettingsBossState(result.item || {}, result.browserInstance || {});
          if (loggedIn || result.item) await refreshBossAccountRail();
          const chromeDesc = $('#chrome-endpoint-desc');
          if (chromeDesc) chromeDesc.textContent = `本机 Chrome ${connected ? 'idle' : 'offline'} · BOSS ${loggedIn ? '已登录' : '未登录'} · ${result.endpoint || '未配置 CDP'}`;
        } catch (error) {
          console.warn('[toc-api] settings detect failed', error);
          setInlineStatus('#chrome-detect-result', 'warn', '检测失败，请稍后重试');
        } finally {
          detectBtn.disabled = false;
          detectBtn.textContent = oldText;
        }
      }, { capture: true });
    }
  }

  function wireSettingsBrowserDownload() {
    const button = $('#dl-chromium');
    if (!button || button.dataset.tocBrowserDownloadBound) return;
    button.dataset.tocBrowserDownloadBound = '1';
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '检测中…';
      const row = $('#chrome-detect-result-row');
      if (row) row.hidden = false;
      setInlineStatus('#chrome-detect-result', 'busy', '正在读取本机 Chrome 状态…');
      try {
        const status = await api('/api/toc/status');
        const browser = status.browserInstance || {};
        const connected = browser.status !== 'offline';
        if (connected) {
          setInlineStatus('#chrome-detect-result', 'ok', `本机 Chrome 已可用 · ${browser.cdp_endpoint || '默认调试端口'}`);
        } else {
          setInlineStatus('#chrome-detect-result', 'warn', '当前版本不提供内置浏览器下载，请先安装 Chrome 再点击“检测连接”。');
        }
      } catch (error) {
        console.warn('[toc-api] browser download status failed', error);
        setInlineStatus('#chrome-detect-result', 'warn', '无法读取 Chrome 状态，请稍后重试。');
      } finally {
        button.disabled = false;
        button.textContent = oldText;
      }
    }, { capture: true });
  }

  function wireSettingsBossUnbind() {
    const button = $('#unbind-confirm');
    if (!button || button.dataset.tocUnbindBound) return;
    button.dataset.tocUnbindBound = '1';
    const input = $('#unbind-confirm-text');
    const expected = '重置绑定';
    const sync = () => {
      button.disabled = (input?.value || '').trim() !== expected;
    };
    if (input && !input.dataset.tocUnbindInputBound) {
      input.dataset.tocUnbindInputBound = '1';
      input.addEventListener('input', sync);
      sync();
    }
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const confirmText = (input?.value || '').trim();
      if (confirmText !== expected) {
        sync();
        return;
      }
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '正在重置…';
      try {
        const result = await api('/api/setup/boss-login/unbind', {
          method: 'POST',
          body: JSON.stringify({ confirmText })
        });
        applySettingsBossState(result.item || {}, result.browserInstance || {});
        if (window.AppShell?.closeModal) window.AppShell.closeModal($('#unbind-modal'));
        if (input) input.value = '';
        const row = $('#chrome-detect-result-row');
        if (row) row.hidden = false;
        setInlineStatus('#chrome-detect-result', 'warn', 'BOSS 身份绑定已重置。请只在空招聘号上重新确认正确 BOSS 身份。');
        button.textContent = '已重置';
      } catch (error) {
        console.warn('[toc-api] boss unbind failed', error);
        const row = $('#chrome-detect-result-row');
        if (row) row.hidden = false;
        setInlineStatus('#chrome-detect-result', 'warn', error.publicMessage || '重置失败：已有业务数据的招聘号不能解绑重绑，请新增招聘号。');
        button.textContent = '重置失败，重试';
      } finally {
        setTimeout(() => {
          button.textContent = oldText;
          sync();
        }, 1600);
      }
    }, { capture: true });
  }

  function wireSettingsDataBackup() {
    const backup = $('#backup');
    if (!backup || backup.dataset.tocBackupBound) return;
    backup.dataset.tocBackupBound = '1';
    backup.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = backup.textContent;
      backup.disabled = true;
      backup.textContent = '正在导出备份…';
      try {
        const result = await downloadBlob('/api/toc/data/backup', {
          fallbackName: 'search-boss-toc-backup.zip'
        });
        backup.textContent = `已导出 ${result.fileName}`;
      } catch (error) {
        console.warn('[toc-api] data backup failed', error);
        backup.textContent = '导出失败，重试';
      } finally {
        setTimeout(() => {
          backup.disabled = false;
          backup.textContent = oldText;
        }, 1800);
      }
    }, { capture: true });
  }

  function wireSettingsCandidateExport() {
    const button = $('#export-xlsx');
    if (!button || button.dataset.tocExportBound) return;
    button.dataset.tocExportBound = '1';
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '正在导出 Excel…';
      try {
        let result;
        try {
          result = await saveLocalCandidateExport();
        } catch (localError) {
          console.warn('[toc-api] local candidate export save failed, falling back to browser download', localError);
          result = await downloadBlob('/api/toc/data/export-xlsx', {
            method: 'POST',
            fallbackName: 'candidate-list.xlsx'
          });
        }
        button.textContent = `已导出 ${result.fileName || result.path}`;
      } catch (error) {
        console.warn('[toc-api] candidate export failed', error);
        button.textContent = '导出失败，重试';
      } finally {
        setTimeout(() => {
          button.disabled = false;
          button.textContent = oldText;
        }, 1800);
      }
    }, { capture: true });
  }

  function wireSettingsDataDirectory() {
    const button = $('#open-dir');
    if (!button || button.dataset.tocOpenDirBound) return;
    button.dataset.tocOpenDirBound = '1';
    button.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      const oldText = button.textContent;
      button.disabled = true;
      button.textContent = '正在打开目录…';
      try {
        const result = await api('/api/toc/data/reveal', { method: 'POST', body: '{}' });
        button.textContent = result.path ? `已打开 ${result.path}` : '已打开目录';
      } catch (error) {
        console.warn('[toc-api] open data directory failed', error);
        button.textContent = '打开失败，重试';
      } finally {
        setTimeout(() => {
          button.disabled = false;
          button.textContent = oldText;
        }, 1800);
      }
    }, { capture: true });
  }

  function wireSettingsDataWipe() {
    const confirm = $('#wipe-confirm');
    if (!confirm || confirm.dataset.tocWipeBound) return;
    confirm.dataset.tocWipeBound = '1';
    const input = $('#wipe-confirm-input');
    const ack = $('#wipe-ack');

    confirm.addEventListener('click', async (event) => {
      event.preventDefault();
      event.stopImmediatePropagation();
      if ((input?.value || '').trim() !== '清空数据' || ack?.checked !== true) {
        confirm.disabled = true;
        return;
      }

      const oldText = confirm.textContent;
      confirm.disabled = true;
      confirm.textContent = '正在清空…';
      try {
        const result = await api('/api/toc/data/wipe', {
          method: 'POST',
          body: JSON.stringify({
            confirmation: '清空数据',
            acknowledged: true
          })
        });
        if (window.AppShell?.closeModal) window.AppShell.closeModal($('#wipe-modal'));
        if (input) input.value = '';
        if (ack) ack.checked = false;
        confirm.textContent = `已清空 ${Number(result.counts?.candidates || 0)} 位候选人`;
        setTimeout(() => location.reload(), 900);
      } catch (error) {
        console.warn('[toc-api] data wipe failed', error);
        confirm.disabled = false;
        confirm.textContent = '删除失败，重试';
        setTimeout(() => { confirm.textContent = oldText; }, 1600);
      }
    }, { capture: true });
  }

  async function hydratePlan(options = {}) {
    if (page !== 'plan' && page !== 'plans') return;
    wireBossRightsSyncButton();
    const shouldSyncRights = options.syncRights !== false;
    const rightsSyncPromise = shouldSyncRights ? syncBossRightsIfStale(24) : Promise.resolve(null);
    const reportDate = formatLocalDate(new Date());
    // BOSS 官方权益后台同步,不阻塞计划页首屏;完成后用最新计划再补一拍 hydrate。
    const [runtime, plan, jobsData, candidates, reportStats] = await Promise.all([
      api('/api/runtime-state/me'),
      api('/api/plans/me'),
      api('/api/jobs'),
      api('/api/candidates?pageSize=50'),
      api(`/api/toc/report-stats?date=${encodeURIComponent(reportDate)}`)
    ]);
    const pauseState = runtime.item?.pause_state || 'running';
    const running = pauseState !== 'paused';
    const pill = $('#runPill');
    if (pill) pill.dataset.state = running ? 'running' : 'paused';
    setText('#runPillText', running ? '运行中' : '已暂停');
    setText('#asideStatus', running ? '找人中' : '已暂停');
    const slots = plan.item?.slots || [];
    const planEditLocked = running && slots.length > 0;
    const first = slots[0];
    const bossDailyGreetLimit = reportStats?.stats?.targetSource === 'boss'
      ? Math.max(0, Number(reportStats?.stats?.target) || 0)
      : 0;
    let savedAllocs = {};
    let savedOrder = [];
    let savedGreetPlans = {};
    let planConfig = null;
    if (first) {
      const start = minuteText(first.start_minute);
      const end = minuteText(first.end_minute);
      const st = $('#startTime'); if (st) st.value = start;
      const et = $('#endTime'); if (et) et.value = end;
      // 每日上限以 metadata.dailyLimit(写入时的真实上限)为准;旧数据无此字段时回退到各岗位分配求和。
      const meta = metadataObject(first.metadata);
      const allocSum = first.jobs?.reduce((n, j) => n + Number(j.allocation || 0), 0) || 0;
      const localLimit = Number(meta.dailyLimit) > 0 ? Number(meta.dailyLimit) : (allocSum || 30);
      const limit = bossDailyGreetLimit > 0 ? bossDailyGreetLimit : localLimit;
      const slider = $('#limitSlider');
      if (slider) {
        slider.value = String(limit);
        const min = Number(slider.min) || 0;
        const max = Number(slider.max) || 100;
        const pct = max > min ? ((limit - min) / (max - min)) * 100 : 0;
        slider.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
        slider.setAttribute('aria-valuetext', `${limit} 次每天`);
      }
      setText('#limitNum', limit);
      setText('#ringDen', limit);
      setText('#saveStateText', `已加载 ${slots.length} 个计划时段`);

      // 生效星期 / 安全模式 / 复聊开关:与写入(collectPlanSlotPayload)字段集对齐,经桥接函数走联动回填。
      planConfig = {
        dailyLimit: limit,
        bossQuotaLocked: bossDailyGreetLimit > 0,
        safetyMode: meta.safetyMode === true,
        rechatEnabled: meta.rechatEnabled !== false,
        applicableDays: Array.isArray(first.applicable_days) ? first.applicable_days : null
      };

      // 岗位分配:将已保存的 per-job allocation + position 顺序收集。
      // 岗位级打招呼计划存在 slot job 的 metadata.greetPlan(system 不落键),一并读回。
      savedAllocs = {};
      savedOrder = [];
      savedGreetPlans = {};
      if (first?.jobs?.length) {
        first.jobs
          .slice()
          .sort((a, b) => Number(a.position || 0) - Number(b.position || 0) || Number(a.id || 0) - Number(b.id || 0))
          .forEach((j) => {
            const jobId = j.job_id || j.jobId;
            if (!jobId) return;
            const greetPlan = metadataObject(j.metadata).greetPlan;
            if (greetPlan && typeof greetPlan === 'object') savedGreetPlans[Number(jobId)] = greetPlan;
            if (Number(j.allocation) > 0) {
              savedAllocs[jobId] = Number(j.allocation);
              savedOrder.push(Number(jobId));
            }
          });
      }
    } else {
      setText('#saveStateText', '还没有计划，保存后写入本机 SQLite');
      if (bossDailyGreetLimit > 0) {
        planConfig = {
          dailyLimit: bossDailyGreetLimit,
          bossQuotaLocked: true
        };
      }
    }
    const jobItems = Array.isArray(jobsData) ? jobsData : (jobsData.items || []);

    // 复聊次数/天数:存在每个进 plan 的 job 的 sourcing_customization(列表接口不含此字段)。
    // 写入端(scheduleRechatSave)给所有进 plan 的 job 写同一对值,语义上是计划级单值。
    // 不取「首个 job」单点(其详情可能 GET 失败 / 缺 boss_encrypt_job_id / 上次部分保存失败 →
    // 回退默认或读到旧值),而是按计划优先级顺序试前若干个,命中第一个有有效复聊配置的 job 即停。
    if (planConfig && savedOrder.length) {
      const RECHAT_PROBE_LIMIT = 3;
      for (const jobId of savedOrder.slice(0, RECHAT_PROBE_LIMIT)) {
        const planJob = jobItems.find((j) => Number(j.id) === Number(jobId));
        const bossJobId = planJob?.boss_encrypt_job_id || planJob?.bossEncryptJobId;
        if (!bossJobId) continue;
        try {
          const detail = await api(`/api/jobs/${encodeURIComponent(bossJobId)}`);
          const job = detail.item || detail;
          const sc = metadataObject(job?.sourcing_customization);
          const rounds = Number(sc.rechatConsecutiveOutboundLimit);
          const days = Number(sc.rechatMaxScanDays);
          if (rounds > 0 || days > 0) {
            if (rounds > 0) planConfig.rechatRounds = rounds;
            if (days > 0) planConfig.rechatDays = days;
            break; // 命中第一个有复聊配置的 job;其余 job 同值,无需再查
          }
        } catch (_) { /* 该 job 详情读取失败,试下一个,不阻断其余配置 */ }
      }
    }

    // 先回填计划配置(上限/安全模式/星期/复聊),再渲染岗位分配 —— 让岗位分配读到正确的每日上限。
    if (planConfig && window.__tocHydratePlanConfig) {
      window.__tocHydratePlanConfig(planConfig);
    }

    // 岗位分配:渲染列表(有已保存的 allocation 则用,否则默认均分)
    // 岗位级打招呼计划以 greet_plan 字段附到对应 job 项,plan.html renderJobAllocList 从 j.greet_plan 读入。
    jobItems.forEach((job) => {
      const greetPlan = savedGreetPlans[Number(job.id)];
      if (greetPlan) job.greet_plan = greetPlan;
    });
    if (window.__tocSetJobAllocations) {
      window.__tocSetJobAllocations(jobItems, jobItems.length > 0 ? savedAllocs : {}, savedOrder);
    }
    renderPlanEditLock({ locked: planEditLocked, pauseState });

    // 今日进度环:必须用 /api/toc/report-stats 的当天真实动作口径。
    // /api/jobs 的 greeted_count 是岗位累计值,不能当作今日已打,否则历史累计会误触发“今天已打满”。
    const candItems = candidates?.items || [];
    const stats = reportStats?.stats || {};
    const greeted = Number(stats.greeted ?? 0);
    // stats.responded 口径已修正(home-workbench P1):今日收到候选人回复的人数,不再限定当天建档;「已回复」文案不变。
    const responded = Number(stats.responded ?? candItems.filter((c) => ['responded', 'resume_requested', 'resume_received', 'resume_downloaded'].includes(c.lifecycle_status)).length);
    const resumes = Number(stats.resumes ?? candItems.filter((c) => ['received', 'downloaded'].includes(c.resume_state)).length);
    // 环中心数字 + 三指标(paintQuota 不管这几个,直接 setText 真实值)
    setText('#ringNum', greeted);
    setText('#greetDone', greeted);
    setText('#respondedDone', responded);
    setText('#resumeDone', resumes);
    // 环弧/进度条/还能打文案/接近上限 banner 由 plan.html paintQuota 统一用真实 greeted 重绘
    // (替代页面内原 GREETED_TODAY=27 演示值,单一真相源;slider 联动也用真实值)
    if (window.__tocSetGreetedToday) window.__tocSetGreetedToday(greeted);

    // 立即寻源一次招呼数:全局偏好存 app_settings.manual_once_greet_count(run-once 读它,默认 3)
    try {
      const status = await getTocStatus();
      const once = Number(status?.settings?.manual_once_greet_count);
      const onceSel = $('#onceCount');
      if (onceSel && Number.isFinite(once) && once > 0) onceSel.value = String(once);
      const manualDrain = Number(status?.settings?.manual_inbox_drain_limit);
      const manualDrainInput = $('#manualInboxDrainLimit');
      if (manualDrainInput && Number.isFinite(manualDrain) && manualDrain > 0) manualDrainInput.value = String(Math.min(30, Math.max(1, manualDrain)));
      const autoDrain = Number(status?.settings?.auto_inbox_drain_limit);
      const autoDrainInput = $('#autoInboxDrainLimit');
      if (autoDrainInput && Number.isFinite(autoDrain) && autoDrain > 0) autoDrainInput.value = String(Math.min(30, Math.max(1, autoDrain)));
    } catch (_) {}

    wirePlanSave({
      existingSlotId: first?.id || null,
      jobs: jobItems,
      planEditLocked
    });

    if (shouldSyncRights) {
      rightsSyncPromise.then((rightsSync) => {
        if (rightsSync?.rights) hydratePlan({ syncRights: false });
      }).catch((error) => console.warn('[toc-api] plan boss rights background sync failed', error));
    }
  }

  // 选出进 plan 的 job 集：有 per-job allocation UI 时只返回 allocation > 0 的岗位。
  // 复聊参数写入(scheduleRechatSave)也复用它，避免给未分配招呼数的岗位写自动复聊配置。
  function selectPlanJobs(jobs) {
    const activeJobs = (jobs || []).filter((job) => job.id && isJobOpenStatus(job.status));
    if (!activeJobs.length) {
      throw new Error('plan_jobs_required');
    }
    const uiAllocs = (typeof window.__tocGetJobAllocations === 'function')
      ? window.__tocGetJobAllocations()
      : null;
    const uiOrder = (typeof window.__tocGetJobAllocationOrder === 'function')
      ? window.__tocGetJobAllocationOrder()
      : [];
    const rank = new Map((uiOrder || []).map((id, index) => [Number(id), index]));
    const byPriority = (list) => list
      .slice()
      .sort((a, b) => {
        const ra = rank.has(Number(a.id)) ? rank.get(Number(a.id)) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(Number(b.id)) ? rank.get(Number(b.id)) : Number.MAX_SAFE_INTEGER;
        return ra - rb;
      });
    if (uiAllocs && Object.keys(uiAllocs).length) {
      const selected = byPriority(activeJobs).filter((job) => Number(uiAllocs[job.id] || 0) > 0);
      if (!selected.length) throw new Error('plan_jobs_required');
      return selected;
    }
    return byPriority(activeJobs);
  }

  // 列表 job 行恒为 snake_case boss_encrypt_job_id;camel 仅防御性兜底。
  function resolveBossJobId(job) {
    return job?.boss_encrypt_job_id || job?.bossEncryptJobId || '';
  }

  // sourcing_customization 写入:sanitizeSourcingCustomization 是整对象重建(漏键被抹),故必须
  // GET 详情(列表不含该字段)→ 解析(SQLite 下是 JSON 字符串)→ 合并 partial → 整对象 PATCH。
  // 复聊参数(rechat 两键)与交互方式(interactionTypes)键集不相交,各自走本函数 GET-合并不互抹。
  async function patchSourcingCustomization(bossJobId, partial) {
    const detail = await api(`/api/jobs/${encodeURIComponent(bossJobId)}`);
    const job = detail.item || detail;
    let current = {};
    const raw = job?.sourcing_customization;
    if (raw && typeof raw === 'object') current = raw;
    else if (typeof raw === 'string') { try { current = JSON.parse(raw) || {}; } catch (_) { current = {}; } }
    const merged = { ...current, ...partial };
    return api(`/api/jobs/${encodeURIComponent(bossJobId)}/sourcing-customization`, {
      method: 'PATCH',
      body: JSON.stringify({ sourcingCustomization: merged })
    });
  }

  function collectApplicableDaysFromChips() {
    const days = [false, false, false, false, false, false, false];
    $$('.day-chip').forEach((chip) => {
      const dow = Number(chip.dataset.day);
      if (!Number.isInteger(dow) || dow < 0 || dow > 6) return;
      days[dow] = chip.getAttribute('aria-pressed') === 'true';
    });
    return days;
  }

  function collectPlanSlotPayload({ jobs }) {
    const startMinute = parsePlanTime($('#startTime')?.value);
    const endMinute = parsePlanTime($('#endTime')?.value);
    const limit = Math.max(1, Number($('#limitSlider')?.value || $('#limitNum')?.textContent || 30));
    const activeJobs = (jobs || []).filter((job) => job.id && isJobOpenStatus(job.status));
    if (!activeJobs.length) {
      throw new Error('plan_jobs_required');
    }
    // 从岗位分配 UI 读取 per-job allocation（用户手动调整的值）
    const uiAllocs = (typeof window.__tocGetJobAllocations === 'function')
      ? window.__tocGetJobAllocations()
      : {};
    // 岗位级打招呼计划:custom 岗位 allocation = Σcount(镜像值,服务端也会以 Σcount 权威覆盖),
    // metadata.greetPlan 随 slot job 落库;system 岗位不带 metadata(后端归一为不落键)。
    const uiGreetPlans = (typeof window.__tocGetJobGreetPlans === 'function')
      ? (window.__tocGetJobGreetPlans() || {})
      : {};
    const uiOrder = (typeof window.__tocGetJobAllocationOrder === 'function')
      ? window.__tocGetJobAllocationOrder()
      : [];
    const rank = new Map((uiOrder || []).map((id, index) => [Number(id), index]));
    const orderedActiveJobs = activeJobs
      .map((job, index) => ({ job, index }))
      .sort((a, b) => {
        const ra = rank.has(Number(a.job.id)) ? rank.get(Number(a.job.id)) : Number.MAX_SAFE_INTEGER;
        const rb = rank.has(Number(b.job.id)) ? rank.get(Number(b.job.id)) : Number.MAX_SAFE_INTEGER;
        return ra - rb || a.index - b.index;
      })
      .map((item) => item.job);
    const slotJobs = orderedActiveJobs
      .map((job) => {
        const greetPlan = uiGreetPlans[job.id];
        if (greetPlan && greetPlan.mode === 'custom') {
          // 客户端校验:时段为空 / end<=start / count<1 / 两两重叠 → 不发请求。
          // 校验通过则 Σcount 必 >=1,custom 岗位不会走进下方 allocation<=0 的丢弃分支。
          const slots = Array.isArray(greetPlan.slots) ? greetPlan.slots : [];
          if (!slots.length) throw new Error('plan_greet_plan_invalid');
          const ranges = slots.map((slot) => {
            const start = parsePlanTime(slot.start);
            const end = parsePlanTime(slot.end);
            const count = Math.floor(Number(slot.count));
            if (!Number.isInteger(start) || !Number.isInteger(end) || end <= start || !Number.isFinite(count) || count < 1) {
              throw new Error('plan_greet_plan_invalid');
            }
            return [start, end];
          });
          for (let i = 0; i < ranges.length; i += 1) {
            for (let j = i + 1; j < ranges.length; j += 1) {
              if (ranges[i][0] < ranges[j][1] && ranges[j][0] < ranges[i][1]) {
                throw new Error('plan_greet_plan_invalid');
              }
            }
          }
          return {
            jobId: Number(job.id),
            allocation: slots.reduce((sum, slot) => sum + Math.floor(Number(slot.count)), 0),
            metadata: {
              greetPlan: {
                mode: 'custom',
                slots: slots.map((slot) => ({ start: slot.start, end: slot.end, count: Math.floor(Number(slot.count)) }))
              }
            }
          };
        }
        const alloc = Number(uiAllocs[job.id] || 0);
        // 只包含 allocation > 0 的岗位
        if (alloc <= 0) return null;
        return {
          jobId: Number(job.id),
          allocation: alloc
        };
      })
      .filter(Boolean)
      .map((job, index) => ({ ...job, position: index }));
    if (!slotJobs.length) {
      throw new Error('plan_jobs_required');
    }
    const totalAllocation = slotJobs.reduce((sum, job) => sum + Number(job.allocation || 0), 0);
    // 每日总量是上限而非必须分满的目标；保存用户实际岗位分配，仅在超过上限时拒绝。
    if (totalAllocation > limit) {
      throw new Error('plan_allocation_exceeds_limit');
    }
    return {
      slotType: 'greeting',
      startMinute,
      endMinute,
      applicableDays: collectApplicableDaysFromChips(),
      jobs: slotJobs,
      metadata: {
        source: 'toc-plan-page',
        dailyLimit: limit,
        dailyLimitSource: $('#limitSlider')?.dataset.quotaSource === 'boss' ? 'boss' : 'plan',
        safetyMode: Boolean($('#safeSwitch')?.checked),
        // 方案 B':复聊开关落 greeting slot.metadata.rechatEnabled(TocAutomationService.#maybeRunRechat 读它)
        rechatEnabled: Boolean($('#rechatSwitch')?.checked)
      }
    };
  }

  function parsePlanTime(value) {
    const [hour, minute] = String(value || '').split(':').map(Number);
    if (!Number.isFinite(hour) || !Number.isFinite(minute)) return NaN;
    return hour * 60 + minute;
  }

  function setPlanSaveState(state, text) {
    const saveState = $('#saveState');
    const saveStateText = $('#saveStateText');
    if (saveState) saveState.dataset.state = state;
    if (saveStateText) saveStateText.textContent = text;
  }

  function ensurePlanEditLockBanner() {
    let banner = $('#planEditLockBanner');
    if (banner) return banner;
    banner = document.createElement('div');
    banner.id = 'planEditLockBanner';
    banner.className = 'banner banner-warn';
    banner.style.marginBottom = 'var(--space-5)';
    banner.hidden = true;
    banner.innerHTML = '<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10z"/><path d="M9 12l2 2 4-4"/></svg><div class="banner-body"><div class="banner-title">寻源开启中，计划已锁定</div><div class="text-sm">为了避免当天额度和正在执行的任务快照不一致，修改工作时段、每日招呼量和岗位分配前，请先暂停自动寻源。</div></div><div class="banner-actions"><a class="btn btn-sm btn-secondary" href="home.html">去今日战报暂停</a></div>';
    const quotaBanner = $('#quotaBanner');
    if (quotaBanner?.parentNode) quotaBanner.parentNode.insertBefore(banner, quotaBanner.nextSibling);
    else ($('.page-body') || document.body).prepend(banner);
    return banner;
  }

  function renderPlanEditLock({ locked, pauseState } = {}) {
    const isLocked = Boolean(locked);
    const banner = ensurePlanEditLockBanner();
    banner.hidden = !isLocked;
    const controls = [
      '#startTime', '#endTime', '#limitSlider', '#safeSwitch', '#rechatSwitch', '#rechatRounds', '#rechatDays',
      '#weekdaysBtn', '#daysAllBtn', '#daysNoneBtn', '#openSafeFromBanner'
    ];
    controls.forEach((selector) => {
      const el = $(selector);
      if (!el) return;
      // 每日目标只在 BOSS 官方总量在管(quotaSource=boss,__tocHydratePlanConfig 写入)时锁死;
      // 权益从未同步成功的账号必须能手动调节兜底值,否则被永久钉在旧值/默认 30。
      if (selector === '#limitSlider') {
        el.disabled = isLocked || el.dataset.quotaSource === 'boss';
        return;
      }
      el.disabled = isLocked;
    });
    $$('.day-chip, #jobAllocList input[data-job-id], #jobAllocList .ja-drag').forEach((el) => {
      // 自定义时段岗位的分配输入框是只读镜像(招呼数 = 各时段合计),解锁时也保持禁用。
      const gpMirror = !isLocked
        && el.matches?.('input[data-job-id]')
        && el.closest('.ja-item')?.querySelector('.ja-greet-plan input[type="radio"][value="custom"]')?.checked;
      el.disabled = isLocked || Boolean(gpMirror);
      if (el.classList?.contains('ja-drag')) el.draggable = !isLocked;
    });
    // 岗位级打招呼计划控件随计划锁一起禁用/恢复
    $$('#jobAllocList .ja-greet-plan input[type="radio"], #jobAllocList .slot-start, #jobAllocList .slot-end, #jobAllocList .slot-count, #jobAllocList .gp-add, #jobAllocList .slot-del').forEach((el) => {
      // slot-del 只剩 1 行时保持禁用(plan.html refreshGreetPlan 的防误删规则),解锁不越权恢复。
      const keepDelDisabled = !isLocked
        && el.classList?.contains('slot-del')
        && (el.closest('.gp-slots')?.querySelectorAll('.slot-row').length || 0) <= 1;
      el.disabled = isLocked || keepDelDisabled;
    });
    document.body?.classList.toggle('is-plan-edit-locked', isLocked);
    if (isLocked) {
      const text = pauseState === 'pip_upserting'
        ? '岗位维护中，暂不能修改计划'
        : PLAN_EDIT_LOCK_TEXT;
      setPlanSaveState('error', text);
    }
  }

  function wirePlanSave({ existingSlotId, jobs, planEditLocked = false }) {
    if ($('#saveState')?.dataset.tocPlanBound) return;
    const state = $('#saveState');
    if (state) state.dataset.tocPlanBound = '1';
    let slotId = existingSlotId || null;
    let timer = null;
    let locked = Boolean(planEditLocked);

    async function persistPlanSlot() {
      if (locked) {
        setPlanSaveState('error', PLAN_EDIT_LOCK_TEXT);
        return;
      }
      try {
        const payload = collectPlanSlotPayload({ jobs });
        if (!Number.isInteger(payload.startMinute) || !Number.isInteger(payload.endMinute) || payload.startMinute >= payload.endMinute) {
          setPlanSaveState('error', '设置有误，未保存');
          return;
        }
        if (!payload.applicableDays.some(Boolean)) {
          setPlanSaveState('error', '请至少选择一天');
          return;
        }
        setPlanSaveState('saving', '保存中…');
        const existingSlotId = slotId;
        const method = existingSlotId ? 'PUT' : 'POST';
        const result = await api(existingSlotId ? `/api/plans/me/slots/${encodeURIComponent(existingSlotId)}` : '/api/plans/me/slots', {
          method: existingSlotId ? 'PUT' : 'POST',
          body: JSON.stringify(payload)
        });
        slotId = result.item?.id || slotId;
        setPlanSaveState('saved', `已保存 ${formatClock(new Date())}`);
      } catch (error) {
        console.warn('[toc-api] plan save failed', error);
        const code = error.payload?.error;
        if (code === 'plan_edit_locked_while_sourcing_enabled' || code === 'plan_edit_locked_while_running') {
          locked = true;
          renderPlanEditLock({ locked: true, pauseState: error.payload?.pauseState || 'running' });
          setPlanSaveState('error', error.publicMessage || PLAN_EDIT_LOCK_TEXT);
          return;
        }
        // 打招呼时段:客户端校验 throw plan_greet_plan_invalid;服务端校验返回 greet_plan_* 家族 code
        // (greet_plan_slots_empty / too_many_slots / invalid_time / invalid_time_range / invalid_count / overlap)。
        const greetPlanInvalid = error.message === 'plan_greet_plan_invalid'
          || (typeof code === 'string' && code.startsWith('greet_plan_'));
        setPlanSaveState('error', error.message === 'plan_jobs_required'
          ? '请先同步职位，再保存计划'
          : (error.message === 'plan_allocation_exceeds_limit'
            ? '岗位分配不能超过每日上限'
            : (greetPlanInvalid ? '打招呼时段设置有误,未保存' : '保存失败，请稍后重试')));
      }
    }

    function scheduleSave() {
      clearTimeout(timer);
      if (locked) {
        setPlanSaveState('error', PLAN_EDIT_LOCK_TEXT);
        return;
      }
      setPlanSaveState('saving', '保存中…');
      timer = setTimeout(persistPlanSlot, 500);
    }

    // #rechatSwitch 随 slot 走:rechatEnabled 在 collectPlanSlotPayload.metadata,scheduleSave 即 PUT slot。
    ['#startTime', '#endTime', '#limitSlider', '#safeSwitch', '#rechatSwitch'].forEach((selector) => {
      const el = $(selector);
      if (el) el.addEventListener('change', () => setTimeout(scheduleSave, 0));
    });
    $$('#jobAllocList input[data-job-id]').forEach((el) => {
      el.addEventListener('input', () => setTimeout(scheduleSave, 0));
      el.addEventListener('change', () => setTimeout(scheduleSave, 0));
    });
    document.addEventListener('toc:plan-allocation-change', () => setTimeout(scheduleSave, 0));
    $$('.day-chip, #weekdaysBtn, #daysAllBtn, #daysNoneBtn').forEach((el) => {
      el.addEventListener('click', () => setTimeout(scheduleSave, 0));
    });

    // 复聊次数/天数 → 每个进 plan 的 job 的 sourcing_customization(GET-合并-PATCH,并发,防抖 400ms)。
    // 写入 job 集复用 selectPlanJobs,与 greeting slot 完全一致。失败可见(不静默)。
    let rechatSaveTimer = null;
    async function scheduleRechatSave() {
      const rounds = Math.min(10, Math.max(1, Number($('#rechatRounds')?.value || 3)));
      const days = Math.min(30, Math.max(1, Number($('#rechatDays')?.value || 7)));
      let selectedJobs;
      try { selectedJobs = selectPlanJobs(jobs); } catch (_) { return; }
      const results = await Promise.allSettled(selectedJobs.map((job) => {
        const bossJobId = resolveBossJobId(job);
        if (!bossJobId) return Promise.resolve({ skipped: true });
        return patchSourcingCustomization(bossJobId, {
          rechatConsecutiveOutboundLimit: rounds,
          rechatMaxScanDays: days
        }).then(() => ({ ok: true })).catch(() => ({ ok: false }));
      }));
      const failed = results.filter((r) => r.value && (r.value.ok === false || r.value.skipped)).length;
      if (failed > 0) setPlanSaveState('error', `${failed} 个职位未保存复聊设置`);
    }
    ['#rechatRounds', '#rechatDays'].forEach((selector) => {
      const el = $(selector);
      if (el) el.addEventListener('change', () => {
        clearTimeout(rechatSaveTimer);
        rechatSaveTimer = setTimeout(scheduleRechatSave, 400);
      });
    });

    // 立即寻源一次招呼数 → app_settings.manual_once_greet_count(全局偏好,home 的 run-once 读它)
    const onceSel = $('#onceCount');
    if (onceSel) onceSel.addEventListener('change', async () => {
      const n = Math.min(20, Math.max(1, Number(onceSel.value) || 3));
      setPlanSaveState('saving', '保存中…');
      try {
        await saveSettings({ manual_once_greet_count: n }, { silent: true });
        setPlanSaveState('saved', `已保存 ${formatClock(new Date())}`);
      } catch (error) {
        console.warn('[toc-api] manual once save failed', error);
        setPlanSaveState('error', '保存失败，请稍后重试');
      }
    });

    function normalizeDrainLimitInput(el, fallback) {
      const n = Math.min(30, Math.max(1, Number(el?.value) || fallback));
      if (el) el.value = String(n);
      return n;
    }

    async function saveInboxDrainLimits() {
      const manual = normalizeDrainLimitInput($('#manualInboxDrainLimit'), 3);
      const auto = normalizeDrainLimitInput($('#autoInboxDrainLimit'), 8);
      setPlanSaveState('saving', '保存中…');
      try {
        await saveSettings({
          manual_inbox_drain_limit: manual,
          auto_inbox_drain_limit: auto
        }, { silent: true });
        setPlanSaveState('saved', `已保存 ${formatClock(new Date())}`);
      } catch (error) {
        console.warn('[toc-api] inbox drain settings save failed', error);
        setPlanSaveState('error', '保存失败，请稍后重试');
      }
    }
    ['#manualInboxDrainLimit', '#autoInboxDrainLimit'].forEach((selector) => {
      const el = $(selector);
      if (el) el.addEventListener('change', saveInboxDrainLimits);
    });
  }

  function formatClock(date) {
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
  }

  function minuteText(value) {
    const n = Number(value || 0);
    const h = String(Math.floor(n / 60)).padStart(2, '0');
    const m = String(n % 60).padStart(2, '0');
    return `${h}:${m}`;
  }

  // 运行事件类型 → [阶段, 标题, 状态] 的权威中文映射。与后端 recordEvent/recordAction
  // 的 eventType 全集对齐(含 recordAction 的 `${actionType}_sent` 动态拼接集),新类型
  // 未入表时落到下方启发式分支,最终兜底 readableEventType 也不再输出英文 Title Case。
  const RUN_EVENT_TYPE_LABELS = {
    // 寻源主流程
    source_loop_started: ['寻源', '开始自动寻源', 'active'],
    source_loop_completed: ['寻源', '寻源完成', 'ok'],
    source_loop_stopped: ['寻源', '寻源已停止', 'skip'],
    source_loop_popup_close_soft_stopped: ['寻源', '关闭弹层受阻，已暂停本轮（稍后自动重试）', 'skip'],
    source_loop_page_hijacked: ['寻源', '检测到页面被手动切走，正在恢复推荐页', 'info'],
    source_loop_page_recovered: ['寻源', '推荐页已恢复，继续寻源', 'info'],
    source_loop_page_hijack_soft_stopped: ['寻源', '检测到浏览器被手动操作，已暂停本轮（稍后自动重试）', 'skip'],
    source_loop_popup_open_soft_stopped: ['寻源', '候选人详情连续打不开，已暂停本轮（稍后自动重试）', 'skip'],
    source_loop_suspicious_stopped: ['寻源', '页面状态异常，已停止本账号自动化', 'error'],
    source_loop_failed: ['寻源', '寻源失败', 'error'],
    source_loop_error: ['寻源', '寻源出现异常', 'error'],
    source_loop_warning: ['寻源', '寻源提醒', 'info'],
    source_loop_blocked: ['寻源', '寻源被限制，已暂停', 'error'],
    source_loop_load_more: ['寻源', '加载更多推荐候选人', 'info'],
    source_loop_inbox_preempted: ['寻源', '有新回复，先去处理', 'info'],
    source_checkpoint: ['寻源', '寻源进行中', 'info'],
    source_unfit_click_failed: ['寻源', '标记不合适失败', 'error'],
    recommend_filters_applied: ['寻源', '已应用推荐筛选条件', 'ok'],
    tag_filter_skipped: ['候选人', '标签不匹配，跳过', 'skip'],
    // 候选人
    candidate_card_read: ['候选人', '已读取候选人卡片', 'info'],
    candidate_evaluated: ['AI', 'AI 已完成评估', 'ok'],
    candidate_upserted: ['候选人', '候选人已记录', 'ok'],
    candidate_skipped: ['候选人', '不合适，已跳过', 'skip'],
    candidate_marked_unsuitable: ['候选人', '已标记不合适', 'skip'],
    candidate_missing_identity: ['候选人', '候选人缺少身份，跳过', 'skip'],
    candidate_db_dedup_skipped: ['候选人', '本地已处理，跳过', 'skip'],
    candidate_already_chatting: ['候选人', '已沟通过，跳过', 'skip'],
    candidate_dedup_check_failed: ['候选人', '候选人查重失败', 'error'],
    candidate_list_prefilter_batch: ['候选人', '列表初筛完成', 'info'],
    candidate_list_prefilter_skipped: ['候选人', '列表初筛不合适，跳过', 'skip'],
    candidate_resume_stage_skipped: ['候选人', '简历规则不合适，跳过', 'skip'],
    candidate_persist_failed: ['候选人', '候选人记录写入失败', 'error'],
    candidate_skip_persist_failed: ['候选人', '跳过记录写入失败', 'error'],
    candidate_guard_mark_failed: ['候选人', '候选人状态标记失败', 'error'],
    // BOSS 动作(含 recordAction 的 actionType 直写)
    greet_sent: ['动作', '已打招呼', 'ok'],
    greet_confirmed_by_state: ['动作', '打招呼已确认', 'ok'],
    greet_failed: ['动作', '打招呼失败', 'error'],
    exchange_phone_sent: ['动作', '已发起换电话', 'ok'],
    exchange_wechat_sent: ['动作', '已发起换微信', 'ok'],
    exchange_phone_collected: ['动作', '已拿到候选人电话', 'ok'],
    exchange_wechat_collected: ['动作', '已拿到候选人微信', 'ok'],
    resume_request_sent: ['动作', '已发送简历请求', 'ok'],
    resume_consent_accepted: ['动作', '简历授权已确认', 'ok'],
    resume_downloaded: ['动作', '简历已下载', 'ok'],
    resume_download_skipped: ['动作', '简历下载已跳过', 'skip'],
    resume_detail_read: ['候选人', '已查看简历详情', 'ok'],
    contact_request_consent_accepted: ['动作', '联系方式请求已通过', 'ok'],
    contact_request_consent_skipped: ['动作', '联系方式请求未处理', 'skip'],
    message_recorded: ['动作', '消息已记录', 'info'],
    messages_synced: ['动作', '聊天记录已同步', 'info'],
    attachment_discovered: ['动作', '发现简历附件', 'info'],
    attachment_recorded: ['动作', '附件已记录', 'info'],
    // 跟进图片
    followup_image_sent: ['动作', '已发送跟进图片', 'ok'],
    followup_image_failed: ['动作', '跟进图片发送失败', 'error'],
    followup_image_skipped_no_image: ['动作', '未配置跟进图片，跳过', 'skip'],
    followup_image_skipped_duplicate: ['动作', '跟进图片此前已发过，跳过', 'skip'],
    followup_image_skipped_in_progress: ['动作', '跟进图片正在发送中，跳过', 'skip'],
    followup_image_unknown_after_click: ['动作', '跟进图片已点发送，结果待确认', 'info'],
    followup_caption_sent: ['动作', '已发送固定话术', 'ok'],
    followup_caption_failed: ['动作', '固定话术发送失败', 'error'],
    // 处理新回复(followup loop)
    followup_loop_started: ['处理新回复', '开始处理新回复', 'active'],
    followup_loop_completed: ['处理新回复', '新回复处理完成', 'ok'],
    followup_loop_stopped: ['处理新回复', '已手动停止', 'skip'],
    followup_loop_failed: ['处理新回复', '处理失败', 'error'],
    followup_loop_error: ['处理新回复', '处理出现异常', 'error'],
    followup_loop_warning: ['处理新回复', '处理提醒', 'info'],
    followup_loop_empty: ['处理新回复', '没有需要处理的会话', 'info'],
    followup_loop_threads_found: ['处理新回复', '发现待处理会话', 'info'],
    followup_loop_job_filtered: ['处理新回复', '已按职位过滤会话', 'info'],
    followup_loop_unread_filtered: ['处理新回复', '已按未读过滤会话', 'info'],
    followup_thread_open_force_refresh: ['浏览器', '刷新沟通页并重试打开会话', 'active'],
    followup_thread_open_force_refresh_unverified: ['浏览器', '沟通页刷新状态未确认', 'info'],
    followup_checkpoint: ['处理新回复', '处理进行中', 'info'],
    followup_filter_unfit: ['处理新回复', '筛选不合适，已标记', 'skip'],
    followup_filter_unfit_skipped_in_conversation: ['处理新回复', '已建立会话，跳过初筛不合适', 'info'],
    followup_inbound_filter_skipped: ['处理新回复', '主投筛选不合适，已跳过', 'skip'],
    followup_inbound_filter_exempted: ['处理新回复', '主投筛选豁免（已在沟通中）', 'info'],
    followup_inbound_filter_hard_after_engagement: ['处理新回复', '主投筛选命中，已继续拦截', 'skip'],
    followup_hard_condition_rejected: ['处理新回复', '硬性条件不符，已回绝', 'skip'],
    followup_bfilter_deferred_to_inbound: ['处理新回复', 'B 层让位主投筛选', 'info'],
    followup_request_resume_blocked: ['处理新回复', '要简历被额度限制', 'skip'],
    followup_skipped_no_engagement: ['处理新回复', '对方还没互动，先不打扰', 'skip'],
    followup_skipped_nothing_to_do: ['处理新回复', '没有需要做的动作', 'skip'],
    followup_unfit_click_failed: ['处理新回复', '标记不合适失败', 'error'],
    inbox_drain_unknown_job_skipped: ['处理新回复', '未知职位会话，仅消红点', 'skip'],
    // 复聊(与既有启发式文案一致)
    rechat_phase_started: ['复聊', '开始复聊', 'active'],
    rechat_queue_built: ['复聊', '复聊名单已生成', 'active'],
    rechat_phase_completed: ['复聊', '复聊完成', 'ok'],
    rechat_checkpoint: ['复聊', '复聊进行中', 'info'],
    rechat_consecutive_skip: ['复聊', '已连续顶到上限，先停', 'skip'],
    rechat_interactions_skipped_no_candidate_reply: ['复聊', '还没回的人只先顶一下，不催简历', 'skip'],
    rechat_info_collected_skip: ['复聊', '已拿到信息，跳过', 'skip'],
    rechat_filter_skipped: ['复聊', '筛选不匹配，跳过', 'skip'],
    rechat_skipped_off_hours: ['复聊', '非活跃时段，暂不复聊', 'skip'],
    rechat_daily_limit_reached: ['复聊', '今日复聊已到上限', 'skip'],
    rechat_max_threads_reached: ['复聊', '本轮处理量已满，下次继续', 'skip'],
    rechat_resume_not_downloaded: ['复聊', '简历还没到，稍后再看', 'skip'],
    rechat_resume_attachment_not_ready: ['复聊', '简历还没到，稍后再看', 'skip'],
    rechat_empty: ['复聊', '本轮没有需要复聊的人', 'info'],
    rechat_error: ['复聊', '复聊执行异常', 'error'],
    rechat_warning: ['复聊', '复聊提醒', 'info'],
    // 对账
    reconcile_loop_started: ['对账', '开始数据对账', 'active'],
    reconcile_loop_completed: ['对账', '数据对账完成', 'ok'],
    reconcile_loop_failed: ['对账', '数据对账失败', 'error'],
    reconcile_loop_aborted: ['对账', '数据对账中止', 'skip'],
    reconcile_loop_warning: ['对账', '对账提醒', 'info'],
    reconcile_loop_label_loaded: ['对账', '对账标签页已加载', 'info'],
    // 运行 / 排班
    run_completed: ['完成', '运行完成', 'ok'],
    run_failed: ['异常', '运行失败', 'error'],
    run_stopped: ['停止', '已手动停止', 'skip'],
    run_reaped: ['停止', '运行超时已回收', 'skip'],
    phase_changed: ['进度', '进入下一阶段', 'info'],
    schedule_triggered: ['排班', '排班已触发', 'active'],
    jobs_batch_synced: ['职位', '职位已同步', 'ok'],
    job_sync_requested: ['职位', '发起职位同步', 'active'],
    plan_slot_job_started: ['排班', '开始执行排班职位', 'active'],
    plan_inbox_drain_started: ['排班', '开始处理新回复', 'active'],
    plan_inbox_drain_completed: ['排班', '新回复处理完成', 'ok'],
    plan_reconcile_started: ['排班', '开始末段对账', 'active'],
    plan_reconcile_completed: ['排班', '末段对账完成', 'ok'],
    plan_terminal_absorb_started: ['排班', '开始收尾处理', 'active'],
    plan_terminal_absorb_completed: ['排班', '收尾处理完成', 'ok'],
    plan_postloop_badge_peek: ['排班', '检查未读红点', 'info'],
    plan_quota_consume_skipped: ['排班', '今日额度已用，跳过', 'skip'],
    // 数据上传
    compute_use_push_succeeded: ['数据上传', '数据上传成功', 'ok'],
    compute_use_push_skipped: ['数据上传', '数据上传未执行', 'info'],
    portal_ingest_push_succeeded: ['数据上传', '数据上传成功', 'ok'],
    portal_ingest_push_skipped: ['数据上传', '数据上传未执行', 'info'],
    // 浏览器 / 执行通道 / 诊断
    boss_overlay_dismissed: ['浏览器', '已关闭 BOSS 弹层', 'info'],
    boss_cli_bind_started: ['浏览器', '连接 BOSS 页面', 'active'],
    boss_cli_command_started: ['浏览器', '执行 BOSS 操作', 'active'],
    boss_cli_command_succeeded: ['浏览器', 'BOSS 操作完成', 'ok'],
    boss_cli_command_failed: ['浏览器', 'BOSS 操作失败', 'error'],
    boss_cli_fallback_to_browser_automation: ['浏览器', '切换备用执行通道', 'info'],
    automation_stream: ['浏览器', '执行通道输出', 'info'],
    context_snapshot_captured: ['诊断', '已保存现场快照', 'info'],
    agent_exit_classified: ['诊断', '运行结束已归类', 'info']
  };

  function runEventIcon(kind) {
    return kind === 'error' ? '!' : kind === 'skip' ? '–' : kind === 'active' ? '•' : '✓';
  }

  // run_stopped 的自动软停 reason → 标题。软停由后端 stopRun 落一条 run_stopped,
  // message/payload.reason 携带具体软停原因;不区分会全部渲染成「已手动停止」误导 HR。
  const RUN_SOFT_STOP_REASON_TITLES = {
    source_popup_close_uncertain: '关闭弹层受阻，已暂停本轮（稍后自动重试）',
    source_page_hijacked: '检测到浏览器被手动操作，已暂停本轮（稍后自动重试）',
    source_popup_open_uncertain: '候选人详情连续打不开，已暂停本轮（稍后自动重试）'
  };

  function formatRunEventForTimeline(event = {}) {
    const type = String(event.event_type || event.eventType || event.type || 'event');
    const key = type.toLowerCase();
    const payload = parseRunEventPayload(event.payload);
    const summary = summarizeRunEventPayload(payload, { eventMessage: event.message, eventType: type });
    // run_stopped 既承载人工停止也承载自动软停:已知软停 reason 或 payload.softStopped
    // 标记时改渲染为「已自动暂停」,只有真正的人工停止落到映射表的「已手动停止」。
    if (key === 'run_stopped') {
      const stopReason = String(payload.reason || event.message || '').trim();
      const softStopTitle = RUN_SOFT_STOP_REASON_TITLES[stopReason]
        || (payload.softStopped === true ? '已自动暂停（稍后自动重试）' : null);
      if (softStopTitle) {
        return {
          className: 'is-skip',
          icon: runEventIcon('skip'),
          stage: '停止',
          title: softStopTitle,
          subtitle: summary.text || '暂无更多说明，可打开原始记录查看本机事件明细。',
          reason: summary.reason
        };
      }
    }
    const exact = RUN_EVENT_TYPE_LABELS[key];
    if (exact) {
      const [exactStage, exactTitle, exactKind] = exact;
      return {
        className: `is-${exactKind}`,
        icon: runEventIcon(exactKind),
        stage: exactStage,
        title: exactTitle,
        subtitle: summary.text || '暂无更多说明，可打开原始记录查看本机事件明细。',
        reason: summary.reason
      };
    }
    let stage = '事件';
    let title = readableEventType(type);
    let kind = 'info';

    // 复聊/消红点事件:rechat_* 与 inbox_drain 翻成人话。必须 early return —— 否则下方
    // key.includes('resume')/'skip'/'candidate' 泛化分支会吞掉它们。(candidate_evaluated/
    // candidate_skipped 非 rechat_ 前缀,仍由 candidate 泛化分支处理为「发现候选人」,符合预期。)
    if (key === 'followup_filter_unfit') {
      stage = '处理新回复';
      title = '筛选不合适，已标记';
      kind = 'skip';
    } else if (key.startsWith('rechat_') || key.includes('inbox_drain')) {
      let rcStage = '复聊';
      let rcTitle = '复聊处理';
      let rcKind = 'active';
      if (key.includes('phase_started') || key.includes('queue_built')) { rcTitle = '开始复聊'; rcKind = 'active'; }
      else if (key.includes('phase_completed')) { rcTitle = '复聊完成'; rcKind = 'ok'; }
      else if (key.includes('consecutive_skip')) { rcTitle = '已连续顶到上限，先停'; rcKind = 'skip'; }
      else if (key.includes('interactions_skipped_no_candidate_reply')) { rcTitle = '还没回的人只先顶一下，不催简历'; rcKind = 'skip'; }
      else if (key.includes('info_collected_skip') || key.includes('filter_skipped')) { rcTitle = '已拿到信息，跳过'; rcKind = 'skip'; }
      else if (key.includes('skipped_off_hours')) { rcTitle = '非活跃时段，暂不复聊'; rcKind = 'skip'; }
      else if (key.includes('daily_limit_reached')) { rcTitle = '今日复聊已到上限'; rcKind = 'skip'; }
      else if (key.includes('max_threads_reached')) { rcTitle = '本轮处理量已满，下次继续'; rcKind = 'skip'; }
      else if (key.includes('resume_not_downloaded') || key.includes('resume_attachment_not_ready')) { rcTitle = '简历还没到，稍后再看'; rcKind = 'skip'; }
      else if (key.includes('unknown_job_skipped')) { rcStage = '处理新回复'; rcTitle = '未知职位会话，仅消红点'; rcKind = 'skip'; }
      else if (key.includes('empty')) { rcTitle = '本轮没有需要复聊的人'; rcKind = 'info'; }
      else if (key.includes('error')) { rcTitle = '复聊执行异常'; rcKind = 'error'; }
      else if (key.includes('checkpoint') || key.includes('warning')) { rcTitle = '复聊进行中'; rcKind = 'info'; }
      return {
        className: `is-${rcKind}`,
        icon: runEventIcon(rcKind),
        stage: rcStage,
        title: rcTitle,
        subtitle: summary.text || '暂无更多说明，可打开原始记录查看本机事件明细。',
        reason: summary.reason
      };
    }

    if (key.includes('llm_error') || (key.includes('llm') && (key.includes('error') || key.includes('fail')))) {
      stage = 'AI';
      title = 'AI 判断失败';
      kind = 'error';
    } else if (key.includes('error') || key.includes('failed') || key.includes('fail')) {
      stage = '异常';
      title = summary.reason ? '执行失败' : title;
      kind = 'error';
    } else if (key.includes('candidate_missing_identity')) {
      stage = '候选人';
      title = '候选人缺少身份，跳过';
      kind = 'skip';
    } else if (key.includes('candidate_db_dedup_skipped')) {
      stage = '候选人';
      title = '本地已处理，跳过';
      kind = 'skip';
    } else if (key.includes('candidate_already_chatting')) {
      stage = '候选人';
      title = '已沟通，跳过';
      kind = 'skip';
    } else if (key.includes('tag_filter_skipped')) {
      stage = '候选人';
      title = '标签不匹配，跳过';
      kind = 'skip';
    } else if (key.includes('candidate_list_prefilter_skipped')) {
      stage = '候选人';
      title = '列表初筛不合适，跳过';
      kind = 'skip';
    } else if (key.includes('candidate_resume_stage_skipped')) {
      stage = '候选人';
      title = '简历规则不合适，跳过';
      kind = 'skip';
    } else if (key.includes('candidate_skip_persist_failed') || key.includes('candidate_persist_failed') || key.includes('candidate_guard_mark_failed')) {
      stage = '候选人';
      title = '候选人记录写入失败';
      kind = 'error';
    } else if (key.includes('compute_use_push_skipped') || key.includes('portal_ingest_push_skipped')) {
      stage = '数据上传';
      title = '数据上传未执行';
      kind = 'info';
    } else if (key.includes('candidate_skipped') || key.includes('skip')) {
      stage = '跳过';
      title = '不合适，已跳过';
      kind = 'skip';
    } else if (key.includes('candidate_upserted') || key.includes('candidate')) {
      stage = '候选人';
      title = key.includes('upsert') ? '候选人已更新' : '发现候选人';
      kind = 'ok';
    } else if (key.includes('resume_detail_read')) {
      stage = '候选人';
      title = '已查看简历详情';
      kind = 'ok';
    } else if (key.includes('boss_action') || key.includes('greet') || key.includes('message') || key.includes('resume')) {
      stage = '动作';
      title = readableActionTitle(payload.action_type || payload.actionType || payload.action || type);
      kind = key.includes('skip') || String(payload.result || payload.status || '').toLowerCase().includes('skip') ? 'skip' : 'ok';
    } else if (key.includes('job') || key.includes('sync')) {
      stage = '职位';
      title = key.includes('sync') ? '同步职位' : '职位处理';
      kind = 'info';
    } else if (key.includes('started') || key.includes('start')) {
      stage = '开始';
      title = '开始执行';
      kind = 'active';
    } else if (key.includes('completed') || key.includes('complete') || key.includes('done')) {
      stage = '完成';
      title = '运行完成';
      kind = 'ok';
    } else if (key.includes('stopped') || key.includes('stop')) {
      stage = '停止';
      // 兜底分支覆盖的是未知 *stop* 事件,无法断定是人工还是自动停,用中性文案。
      title = '已停止';
      kind = 'skip';
    } else if (key.includes('skip')) {
      stage = '跳过';
      title = '已跳过';
      kind = 'skip';
    }

    const subtitle = summary.text || '暂无更多说明，可打开原始记录查看本机事件明细。';
    return {
      className: `is-${kind}`,
      icon: runEventIcon(kind),
      stage,
      title,
      subtitle,
      reason: summary.reason
    };
  }

  function parseRunEventPayload(payload) {
    if (!payload) return {};
    if (typeof payload === 'object') return payload;
    if (typeof payload !== 'string') return {};
    const text = payload.trim();
    if (!text || (text[0] !== '{' && text[0] !== '[')) return { message: text };
    try {
      const parsed = JSON.parse(text);
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch (error) {
      return { message: text };
    }
  }

  function summarizeRunEventPayload(payload = {}, context = {}) {
    const candidate = firstText(payload, [
      'candidateName', 'candidate_name', 'geekName', 'geek_name', 'name',
      'bossEncryptGeekId', 'boss_encrypt_geek_id', 'candidateId', 'candidate_id'
    ]);
    const job = firstText(payload, [
      'jobName', 'job_name', 'positionName', 'position_name', 'bossJobName',
      'boss_job_name', 'jobKey', 'job_key', 'bossEncryptJobId', 'boss_encrypt_job_id'
    ]);
    const action = firstText(payload, ['actionLabel', 'action_label', 'action_type', 'actionType', 'action']);
    const status = firstText(payload, ['statusLabel', 'status_label', 'status', 'result']);
    const count = firstText(payload, ['count', 'total', 'eventCount', 'event_count', 'candidateCount', 'candidate_count', 'missingCount']);
    const message = firstText(payload, ['message', 'msg', 'summary', 'note', 'content', 'text']);
    const eventMessage = firstText(context, ['eventMessage']);
    const layer = firstText(payload, ['skipLayer', 'skip_layer', 'layer', 'tier']);
    const source = firstText(payload, ['source', 'evaluationSource', 'evaluation_source', 'verdict']);
    const explicitReason = firstText(payload, [
      'reason', 'reasonText', 'reason_text', 'skipReason', 'skip_reason',
      'decisionReason', 'decision_reason', 'unfitReason', 'unfit_reason', 'reasoning',
      'error', 'errorMessage', 'error_message', 'details', 'code'
    ]);
    const reasonsText = Array.isArray(payload.reasons) ? payload.reasons.filter(Boolean).slice(0, 4).join('、') : '';
    const reasonFromMessage = extractReasonFromRunEventMessage(eventMessage);
    const reason = explicitReason || reasonsText || reasonFromMessage;
    const hits = Array.isArray(payload.hits) ? payload.hits.filter(Boolean).slice(0, 4).join('、') : '';
    const facts = payload.facts && typeof payload.facts === 'object'
      ? Object.entries(payload.facts).filter(([, value]) => value !== null && value !== undefined && value !== '').slice(0, 3).map(([key, value]) => `${key}:${value}`).join('；')
      : '';
    const eventType = firstText(context, ['eventType']);
    const parts = [];
    if (candidate) parts.push(`候选人：${candidate}`);
    if (job) parts.push(`职位：${job}`);
    if (action) parts.push(`动作：${readableActionTitle(action)}`);
    if (status) parts.push(`结果：${humanizeRunFieldValue(status)}`);
    if (layer) parts.push(`层级：${humanizeRunFieldValue(layer)}`);
    if (source) parts.push(`来源：${humanizeRunFieldValue(source)}`);
    if (count) parts.push(`数量：${count}`);
    if (hits) parts.push(`命中：${hits}`);
    if (facts) parts.push(`证据：${facts}`);
    const readableReason = humanizeRunReason(reason);
    const readableMessage = humanizeRunEventMessage(message, eventType);
    const readableEventMessage = humanizeRunEventMessage(eventMessage, eventType);
    if (readableMessage) parts.push(readableMessage);
    if (!readableMessage && readableEventMessage && !reasonFromMessage) parts.push(readableEventMessage);
    if (readableReason && !parts.includes(readableReason)) parts.push(`原因：${readableReason}`);
    return {
      text: parts.slice(0, 4).join(' · '),
      reason: readableReason
    };
  }

  // 「来源 / 结果 / 层级」这类 payload 短字段的取值映射:后端写的是机器标识,
  // 时间线上翻成人话;未收录的值原样保留(宁可露出技术词,不丢信息)。
  function humanizeRunFieldValue(value = '') {
    const labels = {
      deterministic_loop: '自动流程',
      llm: 'AI 判断',
      ai: 'AI 判断',
      rules: '规则判断',
      manual: '手动操作',
      fallback: '兜底策略',
      cache: '历史结果',
      cached: '历史结果',
      fit: '合适',
      unfit: '不合适',
      uncertain: '待定',
      inbound: '主投',
      success: '成功',
      succeeded: '成功',
      ok: '成功',
      sent: '已发送',
      confirmed: '已确认',
      done: '完成',
      completed: '完成',
      failed: '失败',
      error: '失败',
      skipped: '已跳过',
      skip: '已跳过',
      pending: '待处理',
      duplicated: '重复，已去重',
      duplicate: '重复，已去重'
    };
    const key = String(value || '').trim().toLowerCase();
    return labels[key] || String(value || '');
  }

  // 后端事件 message 是英文技术文案;高频模式翻成中文,与 eventType 同名的纯标识符
  // message(recordAction 的 message=actionType)直接吞掉避免「中文标题 · 英文重复」。
  // 未命中模式的 message 原样保留 —— 它通常携带错误细节,不能丢。
  function humanizeRunEventMessage(value = '', eventType = '') {
    const text = String(value || '').trim();
    if (!text) return '';
    if (/^[a-z0-9_]+$/i.test(text)) {
      if (text.toLowerCase() === String(eventType || '').toLowerCase()) return '';
      return humanizeRunReason(text);
    }
    const patterns = [
      // 专属模式在前,泛化的 sent to / failed for 殿后,避免英文前缀被泛化模式截走。
      [/^followup image sent to (.+)$/i, (m) => `已向「${m[1]}」发送跟进图片`],
      [/^followup image send skipped \((.+?)\) for (.+)$/i, (m) => `「${m[2]}」的跟进图片未重复发送（${humanizeRunFieldValue(m[1])}）`],
      [/^followup image send failed for (.+?): (.+)$/i, (m) => `向「${m[1]}」发送跟进图片失败：${m[2]}`],
      [/^resume request failed for (.+?): (.+)$/i, (m) => `向「${m[1]}」要简历失败：${m[2]}`],
      [/^reply send failed for (.+?): (.+)$/i, (m) => `回复「${m[1]}」失败：${m[2]}`],
      [/^checkpoint after thread (\d+)$/i, (m) => `已处理 ${m[1]} 个会话`],
      [/^re-chat checkpoint after thread (\d+)\/(\d+)$/i, (m) => `复聊进度 ${m[1]}/${m[2]} 个会话`],
      [/^resume downloaded for (.+)$/i, (m) => `已下载「${m[1]}」的简历`],
      [/^resume already downloaded for (.+)$/i, (m) => `「${m[1]}」的简历此前已下载`],
      [/^resume requested from (.+?)(?: \(confirmed=.+\))?$/i, (m) => `已向「${m[1]}」发送简历请求`],
      [/^synced (\d+)\/(\d+) messages for (.+)$/i, (m) => `已同步「${m[3]}」的聊天记录 ${m[1]}/${m[2]} 条`],
      [/^read card[:：]\s*(.+)$/i, (m) => `已读取候选人卡片：${m[1]}`],
      [/^dismissed (\d+) blocking BOSS overlay\(s\)$/i, (m) => `已关闭 ${m[1]} 个 BOSS 弹层`],
      [/^source loop preempted by (\d+) unread chat\(s\)$/i, (m) => `有 ${m[1]} 条未读回复，先去处理`],
      [/^skipped (.+?): candidate has not replied yet$/i, (m) => `「${m[1]}」还没回复，先不发起请求`],
      [/^skipped BOSS protocol buttons for (.+?): candidate has not replied yet$/i, (m) => `「${m[1]}」还没回复，先不发起请求`],
      [/^skipped (.+?): last message from me and no engagement signal$/i, (m) => `「${m[1]}」还没互动，先不打扰`],
      [/^skipped (.+?): filter mismatch: (.+)$/i, (m) => `「${m[1]}」筛选不匹配：${humanizeRunReason(m[2])}`],
      [/^no followup image configured for (.+)$/i, (m) => `「${m[1]}」所在职位未配置跟进图片`],
      [/^request_resume blocked by quota gate$/i, () => '要简历被今日额度限制'],
      [/^resume download incomplete for (.+)$/i, (m) => `「${m[1]}」的简历下载未完成`],
      [/^resume download incomplete$/i, () => '简历下载未完成'],
      [/^run_no_progress_timeout:(\d+)ms$/i, (m) => `长时间没有进展，已停止（${Math.max(1, Math.round(Number(m[1]) / 60000))} 分钟）`],
      [/^(.+?) sent to (.+)$/i, (m) => `已向「${m[2]}」发起${m[1]}`],
      [/^(.+?) failed for (.+?): (.+)$/i, (m) => `对「${m[2]}」执行${m[1]}失败：${m[3]}`]
    ];
    for (const [pattern, render] of patterns) {
      const match = text.match(pattern);
      if (match) return render(match);
    }
    return text;
  }

  function extractReasonFromRunEventMessage(value = '') {
    const text = String(value || '').trim();
    if (!text) return '';
    const patterns = [
      /^skipped[:：]\s*(.+)$/i,
      /^rechat skipped[:：]\s*(.+)$/i,
      /^candidate skipped[:：]\s*(.+)$/i,
      /^不合适[，,、\s]*已跳过[:：]\s*(.+)$/i
    ];
    for (const pattern of patterns) {
      const match = text.match(pattern);
      if (match && String(match[1] || '').trim()) return String(match[1]).trim();
    }
    return '';
  }

  function humanizeRunReason(value = '') {
    const text = String(value || '').trim();
    if (!text) return '';
    const recommend = text.match(/^recommend_filter\s*:\s*(.+)$/i);
    if (recommend) return `推荐筛选不匹配：${humanizeRunReason(recommend[1])}`;
    const inbound = text.match(/^inbound_filter\s*:\s*(.+)$/i);
    if (inbound) return `主投筛选：${humanizeRunReason(inbound[1])}`;
    const resumeStage = text.match(/^resume_stage_([bcd])\s*:\s*(.+)$/i);
    if (resumeStage) return `${resumeStage[1].toUpperCase()} 层简历规则：${humanizeRunReason(resumeStage[2])}`;
    const labels = {
      gender_mismatch: '性别不匹配',
      age_min_mismatch: '年龄低于筛选下限',
      age_max_mismatch: '年龄高于筛选上限',
      degree_mismatch: '学历不匹配',
      activity_mismatch: '活跃度不匹配',
      salary_mismatch: '期望薪资不匹配',
      city_mismatch: '期望城市不匹配',
      position_mismatch: '期望岗位不匹配',
      experience_mismatch: '工作经验不匹配',
      recommend_filter_mismatch: '推荐筛选不匹配',
      inbound_filter_mismatch: '主投筛选不匹配',
      run_no_progress_timeout: '长时间没有进展，已停止',
      empty_reply: '模型没有生成可发送内容',
      unknown: '未返回具体原因'
    };
    return text.split(/[、,，]\s*/).filter(Boolean).map((part) => labels[part] || part).join('、');
  }

  function firstText(source, keys) {
    for (const key of keys) {
      const value = source?.[key];
      if (value === null || value === undefined || value === '') continue;
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    }
    return '';
  }

  function readableActionTitle(value = '') {
    const key = String(value || '').toLowerCase();
    if (key.includes('greet') || key.includes('hello')) return '已打招呼';
    if (key.includes('exchange_phone')) return key.includes('collected') ? '已拿到电话' : '换电话';
    if (key.includes('exchange_wechat')) return key.includes('collected') ? '已拿到微信' : '换微信';
    if (key.includes('followup_image')) return '发送跟进图片';
    if (key.includes('resume_detail_read') || (key.includes('resume') && key.includes('detail'))) return '已查看简历详情';
    if (key.includes('resume_download')) return '简历已下载';
    if (key.includes('resume_consent')) return '简历授权已确认';
    if (key.includes('resume_request') || key.includes('request_resume')) return '已要简历';
    if (key.includes('message') || key.includes('chat') || key.includes('reply')) return '已发送消息';
    if (key.includes('skip')) return '已跳过';
    if (key.includes('open')) return '打开候选人';
    if (key.includes('resume')) return '简历相关动作';
    return readableEventType(String(value || 'BOSS 动作'));
  }

  function readableEventType(type = '') {
    const text = String(type || 'event').replace(/[_-]+/g, ' ').trim();
    if (!text || text === 'event') return '运行事件';
    return text.replace(/\b\w/g, (char) => char.toUpperCase());
  }

  function updateLogTypeCounts(items = []) {
    setText('#runTypeAllCount', String(items.length));
  }

  // run-card 标题:followup/inbox_drain → 处理新回复;rechat → 复聊;reconcile → 对账;
  // source 等显示岗位名。live run-card 无 type-pill,故把 mode 语义并进标题(规格 §5 mode 映射红线);
  // inbox_drain 的 job_name 是占位 ownerJob,故对这些 mode 让标签优先于 job_name。
  function runCardLabel(r) {
    const m = String(r?.mode || '').toLowerCase();
    if (m === 'followup' || m === 'inbox_drain') return '处理新回复';
    if (m === 'rechat') return '复聊 · 替你盯没回的人';
    if (m === 'reconcile') return '对账';
    return r?.job_name || r?.run_key || '寻源';
  }

  // mode → 类型药丸(对齐原型 type-pill):寻源/跟进/复聊/对账
  function runCardType(mode) {
    const m = String(mode || '').toLowerCase();
    if (m === 'followup' || m === 'inbox_drain') {
      return { cls: 'type-follow', label: '跟进', dataType: 'follow', icon: '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8z"/>' };
    }
    if (m === 'rechat') {
      return { cls: 'type-rechat', label: '复聊', dataType: 'rechat', icon: '<path d="M17 2l4 4-4 4"/><path d="M3 11v-1a4 4 0 0 1 4-4h14"/><path d="M7 22l-4-4 4-4"/><path d="M21 13v1a4 4 0 0 1-4 4H3"/>' };
    }
    if (m === 'reconcile') {
      return { cls: 'type-recon', label: '对账', dataType: 'recon', icon: '<path d="M3 3v18h18"/><path d="M7 14l4-4 3 3 5-5"/>' };
    }
    return { cls: 'type-source', label: '寻源', dataType: 'source', icon: '<circle cx="11" cy="11" r="7"/><line x1="21" y1="21" x2="16.65" y2="16.65"/>' };
  }

  // run 状态 → 摘要尾部状态短语(对齐原型 text-accent/text-success 收尾)
  function runStatusTag(status) {
    const s = String(status || '').toLowerCase();
    if (s === 'running') return { text: '进行中', cls: 'text-accent' };
    if (s === 'completed') return { text: '完成', cls: 'text-success' };
    if (s === 'pending') return { text: '等待中', cls: 'text-meta' };
    return { text: statusLabel(status), cls: 'text-meta' };
  }

  async function hydrateLogs() {
    if (page !== 'logs') return;
    wireLogsStaticPreviewControlsUnavailable('#loadMoreBtn', '当前页面只展示本机真实运行记录，不能加载静态预览内容。');
    wireLogsRawActions();
    const runs = await api('/api/runs?pageSize=50');
    const items = runs.items || [];
    const selectedRun = selectInitialLogRun(items);
    setText('#runCount', `${items.length} 条`);
    updateLogTypeCounts(items);
    renderLogsRunList(items, selectedRun);
    if (selectedRun) await renderRunDetail(selectedRun.id);
    wireLogsStopRun();
    wireLogsTypeFilter();
    startLogsRunAutoRefresh();
  }

  function renderLogsRunList(items = [], selectedRun = null) {
    setText('#runCount', `${items.length} 条`);
    updateLogTypeCounts(items);
    const scroll = $('#runScroll');
    if (scroll) {
      scroll.innerHTML = '<div class="run-day-label">本机运行记录</div>' + (items.map((r) => {
        const active = String(r.id) === String(selectedRun?.id);
        const type = runCardType(r.mode);
        const st = runStatusTag(r.status);
        const dot = String(r.status || '').toLowerCase() === 'running' ? '<span class="status-dot running" style="font-size:11px"></span>' : '';
        return `<button class="run-card ${active ? 'is-active' : ''}" type="button" data-run-id="${r.id}" data-type="${type.dataType}" aria-selected="${active}"><div class="run-top"><span class="type-pill ${type.cls}"><svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${type.icon}</svg>${type.label}</span>${dot}<span class="run-time">${html(formatDate(r.created_at))}</span></div><div class="run-job">${html(runCardLabel(r))}</div><div class="run-summary"><span><span class="num-strong">${Number(r.event_count || 0)}</span> 事件</span><span class="dot-sep">·</span><span><span class="num-strong">${Number(r.candidate_count || 0)}</span> 候选人</span><span class="dot-sep">·</span><span class="${st.cls} w-medium">${html(st.text)}</span></div></button>`;
      }).join('') || '<div class="empty"><h3>暂无运行记录</h3><p>BOSS 自动化回调后会显示在这里。</p></div>');
      if (!scroll.dataset.tocRunClickBound) {
        scroll.dataset.tocRunClickBound = '1';
        scroll.addEventListener('click', async (event) => {
          const card = event.target.closest('[data-run-id]');
          if (!card) return;
          $$('.run-card', scroll).forEach((el) => el.classList.toggle('is-active', el === card));
          $$('.run-card', scroll).forEach((el) => el.setAttribute('aria-selected', String(el === card)));
          await renderRunDetail(card.dataset.runId);
        });
      }
      applyLogsTypeFilter();
    }
  }

  async function refreshLogsRunRecords() {
    if (logsRunRefreshInFlight) return;
    logsRunRefreshInFlight = true;
    try {
      const runs = await api('/api/runs?pageSize=50');
      const items = runs.items || [];
      const activeRunId = $('.run-card.is-active')?.dataset.runId || '';
      const selectedRun = items.find((item) => String(item.id) === String(activeRunId)) || selectInitialLogRun(items);
      renderLogsRunList(items, selectedRun);
      if (selectedRun) await renderRunDetail(selectedRun.id);
    } catch (error) {
      console.warn('[toc-api] logs run records refresh failed', error);
    } finally {
      logsRunRefreshInFlight = false;
    }
  }

  // 左栏类型 chips:按 data-type 过滤 run-card(接通原本未联动的死按钮)
  function applyLogsTypeFilter() {
    const group = $('.runlist-types');
    const active = group ? $('.chip.is-active', group) : null;
    const type = active?.dataset.type || 'all';
    $$('#runScroll .run-card').forEach((card) => {
      card.hidden = !(type === 'all' || card.dataset.type === type);
    });
  }

  function wireLogsTypeFilter() {
    const group = $('.runlist-types');
    if (!group || group.dataset.tocTypeBound) return;
    group.dataset.tocTypeBound = '1';
    group.addEventListener('click', (event) => {
      const chip = event.target.closest('.chip');
      if (!chip || !group.contains(chip)) return;
      $$('.chip', group).forEach((c) => c.classList.toggle('is-active', c === chip));
      applyLogsTypeFilter();
    });
  }

  function startLogsRunAutoRefresh() {
    if (page !== 'logs' || logsRunRefreshTimer) return;
    logsRunRefreshTimer = setInterval(refreshLogsRunRecords, LOCAL_RUN_REFRESH_INTERVAL_MS);
  }

  function selectInitialLogRun(items = []) {
    const params = new URLSearchParams(location.search || '');
    const requestedRunId = params.get('runId');
    if (requestedRunId) {
      const requested = items.find((item) => String(item.id) === String(requestedRunId));
      if (requested) return requested;
    }
    return items.find((item) => !isTerminalRunStatus(item.status)) || items[0] || null;
  }

  function wireLogsStaticPreviewControlsUnavailable(selector = '#emptyDemoBtn, #loadMoreBtn', blockedMessage = '当前页面只展示本机真实运行记录，不能加载静态预览内容。') {
    $$(selector).forEach((button) => {
      if (!button || button.dataset.tocStaticPreviewBound) return;
      button.dataset.tocStaticPreviewBound = '1';
      button.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const message = blockedMessage;
        const toast = $('#logsToast');
        const msg = toast?.querySelector('.toast-msg');
        const undo = toast?.querySelector('.toast-undo');
        if (undo) undo.hidden = true;
        if (msg) msg.textContent = message;
        if (toast) toast.classList.add('is-show', 'is-warn');
        button.disabled = true;
        button.textContent = '仅显示真实记录';
        setTimeout(() => {
          button.disabled = false;
          button.textContent = button.id === 'loadMoreBtn' ? '已显示全部真实记录' : '仅真实记录';
        }, 1600);
      }, { capture: true });
    });
  }

  async function renderRunDetail(runId) {
    const [run, events] = await Promise.all([api(`/api/runs/${runId}`), api(`/api/runs/${runId}/events`)]);
    const item = run.item || run;
    const normalizedRunId = item.id || runId;
    const terminal = isTerminalRunStatus(item.status);
    setText('#detailTitle', item.jobName || item.job_name || item.mode || item.runKey || '运行详情');
    setText('#detailMeta', `${statusLabel(item.status)} · ${formatDate(item.createdAt || item.created_at)}`);
    const stop = $('#stopRunBtn');
    if (stop) {
      stop.dataset.runId = String(normalizedRunId);
      stop.disabled = terminal;
      stop.textContent = item.status === 'stopped' ? '已停止' : '停止';
    }
    const confirm = $('#stopConfirmBtn');
    if (confirm) confirm.dataset.runId = String(normalizedRunId);
    const timeline = $('#timeline');
    const rows = events.items || events.events || [];
    // 详情头类型药丸随 mode 切换(对齐原型)
    const detailType = runCardType(item.mode);
    const detailPill = $('#detailHead .type-pill');
    if (detailPill) {
      detailPill.className = `type-pill ${detailType.cls}`;
      detailPill.innerHTML = `<svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${detailType.icon}</svg>${detailType.label}`;
    }
    // 核心指标:寻源类用「已打招呼/已要简历」(从事件聚合),其余保持「事件/候选人」
    const eventTypeOf = (e) => String(e.event_type || e.eventType || e.type || '').toLowerCase();
    const greetCount = rows.filter((e) => eventTypeOf(e) === 'greet_sent' || eventTypeOf(e) === 'greet_confirmed_by_state').length;
    const resumeAskCount = rows.filter((e) => eventTypeOf(e) === 'resume_request_sent').length;
    const sourceLike = !['followup', 'inbox_drain', 'rechat', 'reconcile'].includes(String(item.mode || '').toLowerCase());
    const metricValues = $$('#detailMetrics .m-value');
    const metricLabels = $$('#detailMetrics .m-label');
    if (sourceLike) {
      if (metricValues[0]) metricValues[0].textContent = String(greetCount);
      if (metricLabels[0]) metricLabels[0].textContent = '已打招呼';
      if (metricValues[1]) metricValues[1].textContent = String(resumeAskCount);
      if (metricLabels[1]) metricLabels[1].textContent = '已要简历';
    } else {
      if (metricValues[0]) metricValues[0].textContent = String(rows.length);
      if (metricLabels[0]) metricLabels[0].textContent = '事件';
      if (metricValues[1]) metricValues[1].textContent = String(Number(item.candidate_count || item.candidateCount || 0));
      if (metricLabels[1]) metricLabels[1].textContent = '候选人';
    }
    if (timeline) {
      timeline.innerHTML = rows.map((e) => {
        const view = formatRunEventForTimeline(e);
        const reason = (view.className.includes('is-error') || view.className.includes('is-skip')) && view.reason
          ? `<div class="ev-fail"><div class="ev-fail-body"><div class="ev-fail-reason"><span class="reason-text">${html(view.reason)}</span></div></div></div>`
          : '';
        return `<div class="ev ${html(view.className)}"><span class="ev-node" aria-hidden="true">${html(view.icon)}</span><div class="ev-head"><span class="ev-stage">${html(view.stage)}</span><span class="ev-title">${html(view.title)}</span><span class="ev-time">${html(formatDate(e.occurred_at || e.occurredAt || e.created_at || e.createdAt))}</span></div><div class="ev-sub">${html(view.subtitle)}</div>${reason}</div>`;
      }).join('') || '<div class="empty"><p>暂无事件。</p></div>';
    }
    renderRawRunRecords(item, rows);
  }

  // 时间线视图的 is-* 状态色映射到逐行 log 的 ok/info/warn/error 配色
  function rawLogKind(view) {
    const cls = view.className || '';
    if (cls.includes('is-error')) return 'error';
    if (cls.includes('is-warn') || cls.includes('is-skip')) return 'warn';
    if (cls.includes('is-ok')) return 'ok';
    return 'info';
  }

  function renderRawRunRecords(run, rows) {
    currentRunExport = {
      exportedAt: new Date().toISOString(),
      run,
      events: rows
    };
    const body = $('#rawRecordsBody');
    if (!body) return;
    // 标题带上岗位,对齐原型图「原始记录 · 岗位」
    const jobName = run.jobName || run.job_name || '';
    setText('#rawModalTitle', jobName ? `原始记录 · ${jobName}` : '原始记录');
    const footer = '<p class="text-meta text-xs" style="margin-top:var(--space-3)">这些记录只存在你的电脑里,不会上传任何服务器。可在设置中开启自动清理(默认保留 30 天)。</p>';
    if (!rows.length) {
      body.innerHTML = '<div class="empty"><h3>暂无原始记录</h3><p>这次运行还没有写入事件明细。</p></div>' + footer;
      return;
    }
    // 与原型图一致:bg-sunken 卡片内一行行紧凑 log-line(时间 | 彩色标签 | 人话消息)
    const lines = rows.map((event) => {
      const view = formatRunEventForTimeline(event);
      const kind = rawLogKind(view);
      let msg = view.subtitle && !/^暂无更多说明/.test(view.subtitle) ? view.subtitle : view.title;
      if (view.reason) msg += ` · ${view.reason}`;
      const time = formatDate(event.occurred_at || event.occurredAt || event.created_at || event.createdAt);
      return `<div class="log-line ${kind}"><span class="log-time">${html(time)}</span><span class="log-tag">${html(view.stage)}</span><span class="log-msg">${html(msg)}</span></div>`;
    }).join('');
    body.innerHTML = `<div class="card" style="box-shadow:none;background:var(--bg-sunken)">${lines}</div>${footer}`;
  }

  function wireLogsRawActions() {
    const open = $('#openRunDirBtn');
    if (open && !open.dataset.tocOpenDirBound) {
      open.dataset.tocOpenDirBound = '1';
      open.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const oldText = open.textContent;
        open.disabled = true;
        open.textContent = '正在打开目录…';
        try {
          const result = await api('/api/toc/data/reveal', { method: 'POST', body: '{}' });
          open.textContent = result.path ? `已打开 ${result.path}` : '已打开目录';
        } catch (error) {
          console.warn('[toc-api] open run directory failed', error);
          open.textContent = '打开失败，重试';
        } finally {
          setTimeout(() => {
            open.disabled = false;
            open.textContent = oldText;
          }, 1800);
        }
      }, { capture: true });
    }

    const exportButton = $('#exportRunBtn');
    if (exportButton && !exportButton.dataset.tocExportRunBound) {
      exportButton.dataset.tocExportRunBound = '1';
      exportButton.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const oldText = exportButton.textContent;
        if (!currentRunExport?.run) {
          exportButton.textContent = '暂无可导出的运行记录';
          setTimeout(() => { exportButton.textContent = oldText; }, 1600);
          return;
        }
        const runId = currentRunExport.run.id || currentRunExport.run.run_key || 'run';
        const result = downloadJson(`toc-run-${runId}.json`, currentRunExport);
        exportButton.textContent = `已导出 ${result.fileName}`;
        setTimeout(() => { exportButton.textContent = oldText; }, 1800);
      }, { capture: true });
    }
  }

  function wireLogsStopRun() {
    const stop = $('#stopRunBtn');
    const confirm = $('#stopConfirmBtn');
    if (stop && !stop.dataset.tocStopBound) {
      stop.dataset.tocStopBound = '1';
      stop.addEventListener('click', (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const runId = stop.dataset.runId || $('.run-card.is-active')?.dataset.runId || '';
        if (!runId || stop.disabled) return;
        if (confirm) confirm.dataset.runId = runId;
        if (window.AppShell?.openModal) window.AppShell.openModal('stopModal');
        else {
          const modal = $('#stopModal');
          if (modal) modal.hidden = false;
        }
      }, { capture: true });
    }
    if (confirm && !confirm.dataset.tocStopBound) {
      confirm.dataset.tocStopBound = '1';
      confirm.addEventListener('click', async (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
        const runId = confirm.dataset.runId || stop?.dataset.runId || $('.run-card.is-active')?.dataset.runId || '';
        if (!runId) return;
        const oldText = confirm.textContent;
        confirm.disabled = true;
        confirm.textContent = '停止中…';
        try {
          await api(`/api/runs/${encodeURIComponent(runId)}/stop`, { method: 'POST', body: '{}' });
          const modal = $('#stopModal');
          if (window.AppShell?.closeModal && modal) window.AppShell.closeModal(modal);
          if (stop) {
            stop.disabled = true;
            stop.textContent = '已停止';
          }
          await renderRunDetail(runId);
        } catch (error) {
          console.warn('[toc-api] stop run failed', error);
          confirm.textContent = '停止失败，重试';
          setTimeout(() => { confirm.textContent = oldText; }, 1600);
        } finally {
          confirm.disabled = false;
        }
      }, { capture: true });
    }
  }

  // ── BOSS 招聘号切换栏 ─────────────────────────────────────────────────
  // 数据来自 GET /api/toc/accounts;点选 = setCurrentBossAccountId(id) 后整页重载
  // (天然清掉 tocStatus 单例缓存)。添加/移除复用 C 阶段 accounts + setup boss-login。

  // 招聘号状态点:在跑 / 风控验证 / 需登录 / 空闲。running=current_run_id 非空且 pause_state='running'。
  function bossAccountHasRiskBlock(acc) {
    if (!acc) return false;
    const reason = String(acc.authBlock?.reason || acc.authReason || '').toLowerCase();
    return acc.authBlocked === true
      || String(acc.authState || '').toLowerCase() === 'verifying'
      || reason.includes('risk')
      || reason.includes('safety')
      || reason.includes('captcha')
      || reason.includes('safe');
  }
  function bossAccountStateClass(acc) {
    if (!acc) return '';
    if (bossAccountHasRiskBlock(acc)) return 'is-risk';
    if (acc.identityBindingMissing || acc.accountSafety?.status === 'identity_unbound') return 'is-error';
    if (acc.running) return 'is-running';
    if (acc.authState && acc.authState !== 'active') return 'is-error';
    return '';
  }
  function bossAccountStateLabel(acc) {
    if (!acc) return '';
    if (bossAccountHasRiskBlock(acc)) return '风控验证';
    if (acc.identityBindingMissing || acc.accountSafety?.status === 'identity_unbound') return '待确认身份';
    if (acc.running) return '在跑';
    // 身份漂移:该浏览器里登录了与绑定时不同的 BOSS 账号,自动化已暂停,需重登正确账号。
    if (acc.authReason === 'boss_identity_changed') return '登录了其它账号';
    if (acc.authReason === 'boss_identity_unverified') return '身份待确认';
    if (acc.authState && acc.authState !== 'active') return '需登录';
    return '空闲';
  }
  function bossAccountName(acc) {
    return acc?.displayName || acc?.bossLoginName || `招聘号 ${acc?.id ?? ''}`;
  }
  function bossAccountAvatarClass(acc) {
    const id = Number(acc?.id) || 0;
    return `c${(id % 6) + 1}`;
  }
  function bossAccountAvatarText(acc) {
    return String(bossAccountName(acc)).slice(0, 1) || '号';
  }

  async function fetchBossAccounts() {
    const payload = await api('/api/toc/accounts');
    return Array.isArray(payload?.accounts) ? payload.accounts : [];
  }

  function resolveCurrentBossAccount(accounts) {
    const stored = getCurrentBossAccountId();
    if (stored != null) {
      const match = accounts.find((a) => Number(a.id) === stored);
      if (match) return match;
    }
    return accounts[0] || null;
  }

  function renderBossAccountRail(rail, accounts, currentId) {
    const buttons = accounts.map((acc) => {
      const isActive = Number(acc.id) === Number(currentId);
      const stateClass = bossAccountStateClass(acc);
      const stateLabel = bossAccountStateLabel(acc);
      const name = bossAccountName(acc);
      const org = String(acc.bossLoginName && acc.bossLoginName !== name ? acc.bossLoginName : '').trim();
      const jobs = Number(acc.jobCount || 0);
      const titleParts = [name];
      if (org) titleParts.push(org);
      titleParts.push(stateLabel);
      titleParts.push(`${jobs} 个职位`);
      const title = titleParts.join(' · ');
      const cls = ['boss-rail-btn', stateClass, isActive ? 'is-active' : ''].filter(Boolean).join(' ');
      return `<button class="${cls}" type="button" data-boss-account-id="${html(acc.id)}"${isActive ? ' aria-current="true"' : ''} title="${html(title)}" aria-label="${html(title)}${isActive ? ',当前选中' : ''}">
        <span class="boss-rail-avatar avatar ${bossAccountAvatarClass(acc)}" aria-hidden="true">${html(bossAccountAvatarText(acc))}</span>
        <span class="boss-rail-copy">
          <span class="boss-rail-row">
            <span class="boss-rail-name">${html(name)}</span>
            <span class="boss-rail-state"><i class="boss-dot" aria-hidden="true"></i>${html(stateLabel)}</span>
          </span>
          <span class="boss-rail-row">
            <span class="boss-rail-org">${html(org)}</span>
            <span class="boss-rail-jobs">${jobs} 职位</span>
          </span>
        </span>
        <span class="boss-rail-eye" data-boss-show="${html(acc.id)}" role="button" tabindex="0" title="显示该招聘号的浏览器到最前" aria-label="显示 ${html(name)} 的浏览器到最前">
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M1 12s4-7 11-7 11 7 11 7-4 7-11 7-11-7-11-7z"/><circle cx="12" cy="12" r="3"/></svg>
        </span>
      </button>`;
    }).join('');

    rail.innerHTML = `<div class="boss-rail-heading">招聘号 <span class="boss-rail-num">${accounts.length}</span></div>
      ${buttons}
      <div class="boss-rail-sep" aria-hidden="true"></div>
      <button class="boss-rail-btn boss-rail-add" type="button" id="bossRailAdd" title="管理 BOSS 招聘号" aria-label="添加 / 移除 BOSS 招聘号">
        <span class="boss-rail-addicon" aria-hidden="true">+</span>
        <span class="boss-rail-name">添加招聘号</span>
      </button>`;

    rail.querySelectorAll('.boss-rail-btn[data-boss-account-id]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const id = Number(btn.dataset.bossAccountId);
        if (!Number.isInteger(id) || id <= 0) return;
        if (id === Number(currentId)) return;
        setCurrentBossAccountId(id);
        location.reload();
      });
    });

    // 每个招聘号上的「显示浏览器」眼睛:直接把该号的浏览器置前(不切账号),便于多开分辨。
    rail.querySelectorAll('.boss-rail-eye[data-boss-show]').forEach((eye) => {
      const trigger = async (event) => {
        event.preventDefault();
        event.stopPropagation(); // 不触发外层 item 的切号
        const id = Number(eye.dataset.bossShow);
        if (!Number.isInteger(id) || id <= 0 || eye.classList.contains('is-busy')) return;
        eye.classList.add('is-busy');
        eye.classList.remove('is-error');
        try {
          await api('/api/toc/browser/window', { method: 'POST', body: JSON.stringify({ action: 'show', accountId: id }) });
        } catch (_) {
          // 浏览器未打开/不可控:闪一下错误态提示(战报按钮有完整文案)。
          eye.classList.add('is-error');
          setTimeout(() => eye.classList.remove('is-error'), 1600);
        } finally {
          eye.classList.remove('is-busy');
        }
      };
      eye.addEventListener('click', trigger);
      eye.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') trigger(e); });
    });

    const addBtn = rail.querySelector('#bossRailAdd');
    if (addBtn) addBtn.addEventListener('click', () => openBossAccountManageModal(accounts, currentId));
  }

  async function hydrateBossAccountRail() {
    const appShell = $('.app');
    const sidebar = $('.sidebar');
    if (!appShell || !sidebar) return; // 仅在带侧边栏的菜单页注入(onboarding/auth/unlock 无壳)
    if ($('.boss-account-rail')) return;
    let accounts = [];
    try {
      accounts = await fetchBossAccounts();
    } catch (error) {
      console.warn('[toc-api] boss accounts fetch failed', error);
      return; // 取不到账号时不破版,沿用后端默认账号
    }
    if (!accounts.length) return;
    const current = resolveCurrentBossAccount(accounts);
    const currentId = current?.id ?? null;
    // 兜底高亮的账号(localStorage 为空时取 accounts[0])要立即持久化,使后续所有页面 hydrate 的
    // X-Boss-Account-Id 头与 rail 高亮同口径;否则首启/清缓存后走"无头→后端默认账号",可能不一致。
    if (getCurrentBossAccountId() == null && currentId != null) setCurrentBossAccountId(currentId);
    const rail = document.createElement('aside');
    rail.className = 'boss-account-rail';
    rail.setAttribute('aria-label', 'BOSS 招聘账号切换');
    appShell.insertBefore(rail, sidebar);
    appShell.classList.add('with-boss-rail');
    renderBossAccountRail(rail, accounts, currentId);
  }

  async function refreshBossAccountRail() {
    const rail = $('.boss-account-rail');
    if (!rail) return hydrateBossAccountRail();
    let accounts = [];
    try {
      accounts = await fetchBossAccounts();
    } catch (error) {
      console.warn('[toc-api] boss accounts refresh failed', error);
      return;
    }
    if (!accounts.length) return;
    const current = resolveCurrentBossAccount(accounts);
    renderBossAccountRail(rail, accounts, current?.id ?? null);
  }

  function ensureBossAccountManageModal() {
    let overlay = $('#bossAccountManageModal');
    if (overlay) return overlay;
    overlay = document.createElement('div');
    overlay.className = 'modal-overlay';
    overlay.id = 'bossAccountManageModal';
    overlay.hidden = true;
    overlay.setAttribute('aria-hidden', 'true');
    overlay.innerHTML = `<div class="modal" role="dialog" aria-modal="true" aria-labelledby="bossAccountManageTitle">
      <div class="modal-head">
        <div class="modal-title">
          <h3 id="bossAccountManageTitle">BOSS 招聘号</h3>
          <p class="modal-desc">每个招聘号有独立的登录态与浏览器;数据按招聘号隔离。</p>
        </div>
        <button class="btn btn-ghost btn-icon" type="button" aria-label="关闭" data-close-modal>
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
        </button>
      </div>
      <div class="modal-body">
        <div class="boss-account-manage-list" id="bossAccountManageList"></div>
        <div id="bossAccountAddStatus" class="text-sm text-muted" style="margin-top:var(--space-3)" aria-live="polite" hidden></div>
        <label class="checkbox consent-box" id="bossAddConsentBox" style="margin-top:var(--space-4)">
          <input type="checkbox" id="bossAddConsent" />
          <span class="box"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><polyline points="20 6 9 17 4 12"/></svg></span>
          <span class="text-sm text-fg">我已阅读并理解，愿意自行承担账号风险。</span>
        </label>
        <p class="text-xs text-meta" style="margin:var(--space-1) 0 0; line-height:var(--leading-body);">使用前请遵守 BOSS 直聘平台规则;勾选并打开登录页后，扫码确认即完成新增。</p>
      </div>
      <div class="modal-foot">
        <button class="btn btn-ghost" type="button" data-close-modal style="margin-right:auto">关闭</button>
        <button class="btn btn-primary" type="button" id="bossAccountAddConfirm" disabled>
          <svg class="icon" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>
          添加并扫码登录
        </button>
      </div>
    </div>`;
    document.body.appendChild(overlay);
    const consent = overlay.querySelector('#bossAddConsent');
    const confirm = overlay.querySelector('#bossAccountAddConfirm');
    if (consent && confirm) {
      consent.addEventListener('change', () => { confirm.disabled = !consent.checked; });
    }
    // 关闭(X / 关闭按钮)即放弃尚未完成扫码的临时招聘号,释放其浏览器实例。
    overlay.querySelectorAll('[data-close-modal]').forEach((btn) => {
      btn.addEventListener('click', () => discardProvisionalAccount());
    });
    return overlay;
  }

  function renderBossAccountManageList(accounts, currentId) {
    const list = $('#bossAccountManageList');
    if (!list) return;
    list.innerHTML = accounts.map((acc) => {
      const isCurrent = Number(acc.id) === Number(currentId);
      const name = bossAccountName(acc);
      const stateClass = bossAccountStateClass(acc).replace('is-active', '');
      const stateLabel = bossAccountStateLabel(acc);
      const jobs = Number(acc.jobCount || 0);
      const dotCls = stateClass === 'is-running' ? 'is-running' : (stateClass === 'is-error' || stateClass === 'is-risk' ? 'is-error' : '');
      return `<div class="boss-account-manage-row${isCurrent ? ' is-current' : ''}">
        <span class="avatar avatar-round ${bossAccountAvatarClass(acc)}" aria-hidden="true">${html(bossAccountAvatarText(acc))}</span>
        <span class="bam-main">
          <span class="bam-name"><i class="bam-state-dot ${dotCls}" aria-hidden="true"></i>${html(name)}${isCurrent ? ' <span class="badge badge-accent">当前</span>' : ''}</span>
          <span class="bam-meta">${html(stateLabel)} · ${jobs} 个职位</span>
        </span>
        ${String(acc.authState || '') !== 'active' ? `<button class="btn btn-sm btn-soft" type="button" data-boss-account-login="${html(acc.id)}">登录</button>` : ''}
        <button class="btn btn-sm btn-ghost" type="button" data-boss-account-remove="${html(acc.id)}">移除</button>
      </div>`;
    }).join('');

    list.querySelectorAll('[data-boss-account-login]').forEach((btn) => {
      btn.addEventListener('click', () => resumeBossAccountLogin(Number(btn.dataset.bossAccountLogin)));
    });
    list.querySelectorAll('[data-boss-account-remove]').forEach((btn) => {
      btn.addEventListener('click', () => removeBossAccount(Number(btn.dataset.bossAccountRemove), accounts, currentId));
    });
  }

  async function startCurrentBossAccountLoginFromBanner() {
    const accountId = getCurrentBossAccountId();
    if (!Number.isInteger(accountId) || accountId <= 0) {
      openBossAccountManageModal(HOME?.accounts || [], accountId);
      return;
    }
    try {
      await api('/api/setup/boss-login/start', {
        method: 'POST',
        body: JSON.stringify({ accountId, createAccount: false })
      });
      homeToast('已打开当前招聘号的 BOSS 登录页，请扫码完成登录', 'on');
    } catch (error) {
      console.warn('[toc-api] banner relogin failed', error);
      homeToast(error?.publicMessage || '打开 BOSS 登录页失败，请到招聘号管理里重试', 'off');
      openBossAccountManageModal(HOME?.accounts || [], accountId);
    }
  }

  // 正在新增/续登的招聘号 id:为空=本次"添加"将新建账号;非空=对该待登录账号重开登录页
  // (重试/续登不再重复建号)。只有本轮 createAccount=true 建出的 provisioning 临时号,
  // 关闭弹窗才会删除;续登已有正式账号绝不能走放弃新增删除。
  let bossAddPendingAccountId = null;
  let bossAddPendingProvisional = false;

  function openBossAccountManageModal(accounts, currentId) {
    const overlay = ensureBossAccountManageModal();
    bossAddPendingAccountId = null;
    bossAddPendingProvisional = false;
    renderBossAccountManageList(accounts, currentId);
    const status = overlay.querySelector('#bossAccountAddStatus');
    if (status) { status.hidden = true; status.textContent = ''; }
    const consent = overlay.querySelector('#bossAddConsent');
    const confirm = overlay.querySelector('#bossAccountAddConfirm');
    if (consent) consent.checked = false;
    if (confirm) {
      confirm.disabled = true;
      confirm.textContent = '添加并扫码登录';
      if (!confirm.dataset.tocBound) {
        confirm.dataset.tocBound = '1';
        confirm.addEventListener('click', () => runBossAccountAddFlow(overlay));
      }
    }
    if (window.AppShell?.openModal) window.AppShell.openModal('bossAccountManageModal');
    else overlay.hidden = false;
  }

  function setBossAddStatus(text) {
    const status = $('#bossAccountAddStatus');
    if (!status) return;
    status.hidden = !text;
    status.textContent = text || '';
  }

  // 关闭弹窗/放弃新增时,只删除本轮 createAccount=true 生成的临时招聘号(provisioning)。
  // 续登已有正式账号也会进入同一弹窗流程,但 bossAddPendingProvisional=false,绝不能误删。
  function discardProvisionalAccount() {
    const id = bossAddPendingAccountId;
    const provisional = bossAddPendingProvisional;
    bossAddPendingAccountId = null;
    bossAddPendingProvisional = false;
    if (!provisional || !Number.isInteger(id) || id <= 0) return;
    api(`/api/toc/accounts/${encodeURIComponent(id)}?provisionalOnly=1`, { method: 'DELETE' })
      .catch((error) => console.warn('[toc-api] discard provisional boss account failed', error));
  }

  // 续登已存在的(待登录)招聘号:设 pending 后走同一流程,start 会带 accountId 而非新建。
  async function resumeBossAccountLogin(accountId) {
    if (!Number.isInteger(accountId) || accountId <= 0) return;
    const overlay = $('#bossAccountManageModal');
    if (!overlay) return;
    bossAddPendingAccountId = accountId;
    bossAddPendingProvisional = false;
    const consent = overlay.querySelector('#bossAddConsent');
    if (consent && !consent.checked) {
      setBossAddStatus(`请先勾选同意,再继续登录招聘号 ${accountId}。`);
      return;
    }
    await runBossAccountAddFlow(overlay);
  }

  // 新增/续登招聘号:
  //  - 无 pending → start(createAccount=true:后端建账号+分配独立端口/profile 并打开 BOSS 登录页),
  //    记住新 id 并即时刷新列表(待登录账号立即可见);
  //  - 有 pending(重试/续登) → start(accountId,createAccount=false:对同一账号重开登录页,绝不重复建号)。
  //  随后轮询 status 等扫码 → finish(含协议同意,落 consent)→ 切到该 id + 刷新。
  async function runBossAccountAddFlow(overlay) {
    const confirm = overlay.querySelector('#bossAccountAddConfirm');
    const consent = overlay.querySelector('#bossAddConsent');
    if (consent && !consent.checked) { setBossAddStatus('请先勾选同意后再添加。'); return; }
    if (confirm) { confirm.disabled = true; confirm.textContent = '正在打开登录页…'; }
    try {
      let accountId = bossAddPendingAccountId;
      if (accountId) {
        // 重试/续登:对已建好的待登录账号重开登录页,不再新建账号
        await api('/api/setup/boss-login/start', {
          method: 'POST',
          body: JSON.stringify({ accountId, createAccount: false })
        });
      } else {
        const started = await api('/api/setup/boss-login/start', {
          method: 'POST',
          body: JSON.stringify({ createAccount: true })
        });
        accountId = Number(started?.accountId);
        if (!Number.isInteger(accountId) || accountId <= 0) {
          throw new Error('boss_login_start_no_account');
        }
        bossAddPendingAccountId = accountId;
        bossAddPendingProvisional = true;
        // 临时招聘号(provisioning)不进切换栏/列表,扫码成功 finish 提升为正式账号后才显示。
      }
      setBossAddStatus(`已用本机 Chrome 打开 BOSS 登录页（招聘号 ${accountId}），请扫码完成登录…`);
      const ok = await pollBossLoginStatus(accountId);
      // 弹窗已关闭/放弃:临时账号已被 discardProvisionalAccount 删除,中止以免 finish 落到默认账号。
      if (bossAddPendingAccountId !== accountId) return;
      if (!ok) {
        setBossAddStatus('等待登录超时,请点"重新打开登录页"重试(不会重复新建招聘号)。');
        if (confirm) { confirm.disabled = false; confirm.textContent = '重新打开登录页'; }
        return;
      }
      setBossAddStatus('已检测到登录，正在确认招聘身份…');
      await api('/api/setup/boss-login/finish', {
        method: 'POST',
        body: JSON.stringify({ accountId })
      });
      setBossAddStatus('已添加成功，正在切换到新招聘号…');
      bossAddPendingAccountId = null;
      bossAddPendingProvisional = false;
      setCurrentBossAccountId(accountId);
      location.reload();
    } catch (error) {
      console.warn('[toc-api] add boss account failed', error);
      const code = error?.payload?.error;
      setBossAddStatus(code === 'boss_login_not_verified'
        ? '尚未检测到 BOSS 登录,请在打开的页面完成扫码后重试。'
        : (error.publicMessage || '添加失败,请稍后重试。'));
      // pending 已建则按"重开登录页"(不重复建号);未建则回到"添加并扫码登录"。
      if (confirm) {
        confirm.disabled = false;
        confirm.textContent = bossAddPendingAccountId ? '重新打开登录页' : '添加并扫码登录';
      }
    }
  }

  async function pollBossLoginStatus(accountId, { timeoutMs = 180000, intervalMs = 2500 } = {}) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < timeoutMs) {
      try {
        const live = await api(`/api/setup/boss-login/status?accountId=${encodeURIComponent(accountId)}`);
        if (live?.loginStatus?.loggedIn) return true;
      } catch (error) {
        console.warn('[toc-api] boss login status poll failed', error);
      }
      await sleep(intervalMs);
    }
    return false;
  }

  async function removeBossAccount(accountId, accounts, currentId) {
    if (!Number.isInteger(accountId) || accountId <= 0) return;
    if (accounts.length <= 1) {
      setBossAddStatus('至少需要保留一个 BOSS 招聘号。');
      return;
    }
    setBossAddStatus('正在移除招聘号…');
    try {
      await api(`/api/toc/accounts/${encodeURIComponent(accountId)}`, { method: 'DELETE' });
      // 移除当前账号:切到其余首个再刷新;否则原地刷新即可。
      if (Number(accountId) === Number(currentId)) {
        const next = accounts.find((a) => Number(a.id) !== Number(accountId));
        if (next) setCurrentBossAccountId(next.id);
      }
      location.reload();
    } catch (error) {
      console.warn('[toc-api] remove boss account failed', error);
      setBossAddStatus(error.publicMessage || '移除失败,请稍后重试。');
    }
  }

  async function boot() {
    installLiveBadge();
    try {
      await hydrateBossAccountRail();
      try {
        await hydrateShellStatus();
      } catch (error) {
        console.warn('[toc-api] shell status hydrate failed', error);
      }
      if (page === 'report') await hydrateHome();
      if (page === 'analytics') await hydrateAnalytics();
      if (page === 'jobs') await hydrateJobs();
      if (page === 'candidates') await hydrateCandidates();
      await hydrateCandidateDetail();
      await hydratePlan();
      await hydrateLogs();
      await hydrateSettings();
    } catch (error) {
      console.warn('[toc-api] hydrate failed', error);
      const head = $('.page-head .page-actions') || $('.page-head');
      if (head && !$('#tocApiError')) {
        const badge = document.createElement('span');
        badge.id = 'tocApiError';
        badge.className = 'badge badge-warning';
        badge.innerHTML = '<span class="dot"></span>本机数据暂不可用';
        head.appendChild(badge);
      }
    }
  }

  // 暴露给「BOSS 招聘号切换栏」(后续阶段):切号时调用 setCurrentBossAccountId 后刷新页面即可。
  window.TocBossAccount = {
    get: getCurrentBossAccountId,
    set: setCurrentBossAccountId,
    storageKey: BOSS_ACCOUNT_STORAGE_KEY
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', boot);
  else boot();
})();
