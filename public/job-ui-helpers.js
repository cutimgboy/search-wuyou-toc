(function attachJobUiHelpers(globalScope) {
  // zh fallback used when window.i18n isn't available (e.g. node test runner).
  const FALLBACK_ZH = {
    'jobs.status.recruiting': '招聘中',
    'jobs.status.closed': '已关闭',
    'jobs.status.offline': '已下线',
    'jobs.status.paused': '已暂停'
  };
  function t(key) {
    if (globalScope && globalScope.i18n && typeof globalScope.i18n.t === 'function') {
      return globalScope.i18n.t(key);
    }
    return FALLBACK_ZH[key] != null ? FALLBACK_ZH[key] : key;
  }

  function normalizeJobStatus(status) {
    return String(status || '').trim().toLowerCase();
  }

  function formatJobStatus(status) {
    const normalized = normalizeJobStatus(status);
    const keyMap = {
      open: 'jobs.status.recruiting',
      active: 'jobs.status.recruiting',
      recruiting: 'jobs.status.recruiting',
      publishing: 'jobs.status.recruiting',
      online: 'jobs.status.recruiting',
      '开放中': 'jobs.status.recruiting',
      '招聘中': 'jobs.status.recruiting',
      closed: 'jobs.status.closed',
      offline: 'jobs.status.offline',
      paused: 'jobs.status.paused',
      inactive: 'jobs.status.paused',
      '待开放': 'jobs.status.paused',
      '已关闭': 'jobs.status.closed',
      '已下线': 'jobs.status.offline',
      '已暂停': 'jobs.status.paused'
    };

    const key = keyMap[normalized];
    if (key) return t(key);
    return status || '-';
  }

  function getJobStatusBadgeClass(status) {
    const normalized = normalizeJobStatus(status);

    if (['open', 'active', 'recruiting', 'publishing', 'online', '开放中', '招聘中'].includes(normalized)) {
      return 'badge badge-success';
    }

    if (['paused', 'inactive', '待开放', '已暂停'].includes(normalized)) {
      return 'badge badge-warning';
    }

    return 'badge badge-neutral';
  }

  function isJobActionEnabled(status) {
    const normalized = normalizeJobStatus(status);
    return ['open', 'active', 'recruiting', 'publishing', 'online', '开放中', '招聘中'].includes(normalized);
  }

  const api = {
    formatJobStatus,
    getJobStatusBadgeClass,
    isJobActionEnabled
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (globalScope) {
    globalScope.JobUiHelpers = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
