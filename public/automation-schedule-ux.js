(function initAutomationScheduleUx(globalScope) {
  const TASK_SPECIFIC_KEYS = ['targetCount', 'recommendTab', 'maxThreads', 'interactionTypes', 'rechatMaxScanDays', 'rechatConsecutiveOutboundLimit'];

  const DEFAULT_RECHAT_MAX_SCAN_DAYS = 7;
  const DEFAULT_RECHAT_CONSECUTIVE_OUTBOUND_LIMIT = 3;

  // Fallback dictionary (zh) used when window.i18n is unavailable (e.g. node test runner).
  const FALLBACK_ZH = {
    'pace.conservative': '保守',
    'pace.standard': '标准',
    'pace.aggressive': '激进',
    'pace.custom': '已自定义',
    'action.requestResume': '求简历',
    'action.exchangePhone': '换电话',
    'action.exchangeWechat': '换微信',
    'automation.summary.separator': '、',
    'automation.summary.tabLatest': '最新推荐',
    'automation.summary.tabDefault': '默认推荐',
    'automation.summary.source': '{pace} · 打招呼 {count} 人 · {tab}',
    'automation.summary.followup': '{pace} · 处理 {count} 人 · {types}'
  };
  function interpolate(str, vars) {
    if (!vars || typeof str !== 'string') return str;
    return str.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  }
  function t(key, vars) {
    if (globalScope && globalScope.i18n && typeof globalScope.i18n.t === 'function') {
      return globalScope.i18n.t(key, vars);
    }
    return interpolate(FALLBACK_ZH[key] != null ? FALLBACK_ZH[key] : key, vars);
  }

  // Pace options expose i18n keys via labelKey; consumers should resolve through t() at render time
  // so label switches when the user changes locale.
  const PACE_OPTIONS = [
    { value: 'conservative', labelKey: 'pace.conservative', get label() { return t('pace.conservative'); } },
    { value: 'standard', labelKey: 'pace.standard', get label() { return t('pace.standard'); } },
    { value: 'aggressive', labelKey: 'pace.aggressive', get label() { return t('pace.aggressive'); } },
    { value: 'custom', labelKey: 'pace.custom', get label() { return t('pace.custom'); } }
  ];

  const PRESET_CONFIG = {
    source: {
      conservative: {
        priority: 7,
        cooldownMinutes: 180,
        dailyMaxRuns: 3,
        payload: {
          targetCount: 3,
          recommendTab: 'default'
        }
      },
      standard: {
        priority: 5,
        cooldownMinutes: 60,
        dailyMaxRuns: 0,
        payload: {
          targetCount: 5,
          recommendTab: 'default'
        }
      },
      aggressive: {
        priority: 3,
        cooldownMinutes: 20,
        dailyMaxRuns: 0,
        payload: {
          targetCount: 10,
          recommendTab: 'latest'
        }
      }
    },
    followup: {
      conservative: {
        priority: 7,
        cooldownMinutes: 180,
        dailyMaxRuns: 3,
        payload: {
          maxThreads: 10,
          interactionTypes: ['request_resume'],
          rechatMaxScanDays: DEFAULT_RECHAT_MAX_SCAN_DAYS,
          rechatConsecutiveOutboundLimit: DEFAULT_RECHAT_CONSECUTIVE_OUTBOUND_LIMIT
        }
      },
      standard: {
        priority: 5,
        cooldownMinutes: 60,
        dailyMaxRuns: 0,
        payload: {
          maxThreads: 20,
          interactionTypes: ['request_resume'],
          rechatMaxScanDays: DEFAULT_RECHAT_MAX_SCAN_DAYS,
          rechatConsecutiveOutboundLimit: DEFAULT_RECHAT_CONSECUTIVE_OUTBOUND_LIMIT
        }
      },
      aggressive: {
        priority: 3,
        cooldownMinutes: 20,
        dailyMaxRuns: 0,
        payload: {
          maxThreads: 30,
          interactionTypes: ['request_resume', 'exchange_phone', 'exchange_wechat'],
          rechatMaxScanDays: DEFAULT_RECHAT_MAX_SCAN_DAYS,
          rechatConsecutiveOutboundLimit: DEFAULT_RECHAT_CONSECUTIVE_OUTBOUND_LIMIT
        }
      }
    }
  };

  function cloneValue(value) {
    return JSON.parse(JSON.stringify(value));
  }

  function normalizePositiveInt(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? Math.round(number) : fallback;
  }

  function normalizeNonNegativeInt(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) && number >= 0 ? Math.round(number) : fallback;
  }

  function sanitizeInteractionTypes(value) {
    const allowed = ['request_resume', 'exchange_phone', 'exchange_wechat'];
    const list = Array.isArray(value)
      ? value.filter((item, index) => allowed.includes(item) && value.indexOf(item) === index)
      : [];
    return list.length ? list : ['request_resume'];
  }

  function getPresetConfig(taskType, pace = 'standard') {
    const taskPresets = PRESET_CONFIG[taskType] || PRESET_CONFIG.source;
    return taskPresets[pace] || taskPresets.standard;
  }

  function sanitizePayloadByTaskType(taskType, payload = {}) {
    const sourcePayload = payload && typeof payload === 'object' ? { ...payload } : {};

    if (taskType === 'source') {
      delete sourcePayload.maxThreads;
      delete sourcePayload.interactionTypes;
      sourcePayload.targetCount = normalizePositiveInt(sourcePayload.targetCount, 5);
      sourcePayload.recommendTab = sourcePayload.recommendTab === 'latest' ? 'latest' : 'default';
      return sourcePayload;
    }

    delete sourcePayload.targetCount;
    delete sourcePayload.recommendTab;
    sourcePayload.maxThreads = normalizePositiveInt(sourcePayload.maxThreads, 20);
    sourcePayload.interactionTypes = sanitizeInteractionTypes(sourcePayload.interactionTypes);
    sourcePayload.rechatMaxScanDays = normalizePositiveInt(sourcePayload.rechatMaxScanDays, DEFAULT_RECHAT_MAX_SCAN_DAYS);
    sourcePayload.rechatConsecutiveOutboundLimit = normalizePositiveInt(
      sourcePayload.rechatConsecutiveOutboundLimit,
      DEFAULT_RECHAT_CONSECUTIVE_OUTBOUND_LIMIT
    );
    return sourcePayload;
  }

  function presetToRaw({ taskType, pace = 'standard' }) {
    return cloneValue(getPresetConfig(taskType, pace));
  }

  function rawToPace({ taskType, priority, cooldownMinutes, dailyMaxRuns }) {
    const taskPresets = PRESET_CONFIG[taskType] || PRESET_CONFIG.source;
    const normalized = {
      priority: normalizePositiveInt(priority, 5),
      cooldownMinutes: normalizePositiveInt(cooldownMinutes, 60),
      dailyMaxRuns: normalizeNonNegativeInt(dailyMaxRuns, 0)
    };

    for (const pace of ['conservative', 'standard', 'aggressive']) {
      const preset = taskPresets[pace];
      if (
        normalized.priority === preset.priority
        && normalized.cooldownMinutes === preset.cooldownMinutes
        && normalized.dailyMaxRuns === preset.dailyMaxRuns
      ) {
        return pace;
      }
    }

    return 'custom';
  }

  function formatPaceLabel(pace) {
    const opt = PACE_OPTIONS.find((item) => item.value === pace);
    return opt ? t(opt.labelKey) : t('pace.standard');
  }

  function formatInteractionTypes(types) {
    const keyMap = {
      request_resume: 'action.requestResume',
      exchange_phone: 'action.exchangePhone',
      exchange_wechat: 'action.exchangeWechat'
    };
    const sep = t('automation.summary.separator');
    return sanitizeInteractionTypes(types).map((item) => (keyMap[item] ? t(keyMap[item]) : item)).join(sep === 'automation.summary.separator' ? '、' : sep);
  }

  function buildSummaryLabel({ taskType, pace, payload = {} }) {
    const label = formatPaceLabel(pace);
    const normalizedPayload = sanitizePayloadByTaskType(taskType, payload);

    if (taskType === 'source') {
      const tabKey = normalizedPayload.recommendTab === 'latest' ? 'automation.summary.tabLatest' : 'automation.summary.tabDefault';
      return t('automation.summary.source', { pace: label, count: normalizedPayload.targetCount, tab: t(tabKey) });
    }

    return t('automation.summary.followup', { pace: label, count: normalizedPayload.maxThreads, types: formatInteractionTypes(normalizedPayload.interactionTypes) });
  }

  function pickNonTaskPayload(payload = {}) {
    const cleanPayload = payload && typeof payload === 'object' ? { ...payload } : {};
    for (const key of TASK_SPECIFIC_KEYS) {
      delete cleanPayload[key];
    }
    return cleanPayload;
  }

  const api = {
    PACE_OPTIONS,
    presetToRaw,
    rawToPace,
    formatPaceLabel,
    sanitizePayloadByTaskType,
    buildSummaryLabel,
    formatInteractionTypes,
    pickNonTaskPayload
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  if (globalScope) {
    globalScope.AutomationScheduleUx = api;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
