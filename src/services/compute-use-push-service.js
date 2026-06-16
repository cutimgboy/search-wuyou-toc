const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SOURCE_LABEL = 'Boss直聘';
const DEFAULT_SOURCE_CODE = 'boss_zhipin';
const DEFAULT_CHANNEL_CODE = 'boss_app';


function isPlaceholderConfigValue(value) {
  const text = String(value || '').trim().toLowerCase();
  if (!text) return false;
  return text.includes('replace-me')
    || text.includes('replace-with-')
    || text.includes('your-')
    || text.includes('请替换');
}

function hasUsableConfigValue(value) {
  const text = String(value || '').trim();
  return Boolean(text) && !isPlaceholderConfigValue(text);
}

class ComputeUsePushService {
  constructor({
    enabled = false,
    apiBase,
    path = '/api/v1/resume-process/compute-use-push',
    authorization,
    tenantUid,
    memberUid,
    userUid = null,
    memberDataScope = null,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sourceLabel = DEFAULT_SOURCE_LABEL,
    sourceCode = DEFAULT_SOURCE_CODE,
    channelCode = DEFAULT_CHANNEL_CODE,
    requestImpl = fetch,
    logger = console
  } = {}) {
    this.enabled = Boolean(enabled);
    this.apiBase = typeof apiBase === 'string' ? apiBase.replace(/\/+$/, '') : '';
    this.path = path.startsWith('/') ? path : `/${path}`;
    this.authorization = authorization || '';
    this.tenantUid = tenantUid || '';
    this.memberUid = memberUid || '';
    this.userUid = userUid || '';
    this.memberDataScope = memberDataScope || '';
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.sourceLabel = sourceLabel || DEFAULT_SOURCE_LABEL;
    this.sourceCode = sourceCode || DEFAULT_SOURCE_CODE;
    this.channelCode = channelCode || DEFAULT_CHANNEL_CODE;
    this.requestImpl = requestImpl;
    this.logger = logger || { warn: () => {}, info: () => {}, error: () => {} };
  }

  configure(options = {}) {
    if (Object.prototype.hasOwnProperty.call(options, 'enabled')) this.enabled = Boolean(options.enabled);
    if (Object.prototype.hasOwnProperty.call(options, 'apiBase')) this.apiBase = typeof options.apiBase === 'string' ? options.apiBase.replace(/\/+$/, '') : '';
    if (Object.prototype.hasOwnProperty.call(options, 'path')) this.path = String(options.path || '').startsWith('/') ? options.path : `/${options.path || ''}`;
    if (Object.prototype.hasOwnProperty.call(options, 'authorization')) this.authorization = options.authorization || '';
    if (Object.prototype.hasOwnProperty.call(options, 'tenantUid')) this.tenantUid = options.tenantUid || '';
    if (Object.prototype.hasOwnProperty.call(options, 'memberUid')) this.memberUid = options.memberUid || '';
    if (Object.prototype.hasOwnProperty.call(options, 'userUid')) this.userUid = options.userUid || '';
    if (Object.prototype.hasOwnProperty.call(options, 'memberDataScope')) this.memberDataScope = options.memberDataScope || '';
    if (Object.prototype.hasOwnProperty.call(options, 'timeoutMs')) {
      this.timeoutMs = Number.isFinite(Number(options.timeoutMs)) && Number(options.timeoutMs) > 0
        ? Number(options.timeoutMs)
        : DEFAULT_TIMEOUT_MS;
    }
  }

  isEnabled() {
    if (this.getDisabledReason()) return false;
    return true;
  }

  getDisabledReason() {
    if (!this.enabled) return 'compute_use_push_disabled';
    if (!hasUsableConfigValue(this.apiBase)) return 'compute_use_push_api_base_missing';
    if (!hasUsableConfigValue(this.authorization)) return 'compute_use_push_authorization_missing';
    if (!hasUsableConfigValue(this.tenantUid) || !hasUsableConfigValue(this.memberUid)) return 'compute_use_push_identity_missing';
    return '';
  }

  isConfigured() {
    if (!hasUsableConfigValue(this.apiBase)) return false;
    if (!hasUsableConfigValue(this.authorization)) return false;
    if (!hasUsableConfigValue(this.tenantUid) || !hasUsableConfigValue(this.memberUid)) return false;
    return true;
  }

  pushSourceResume(input) {
    return this.#dispatch('source_loop', () => this.#buildSourcePayload(input));
  }

  pushFollowupUpdate(input) {
    return this.#dispatch('followup_loop', () => this.#buildFollowupPayload(input));
  }

  async #dispatch(scene, buildPayload) {
    const disabledReason = this.getDisabledReason();
    if (disabledReason) {
      return { ok: false, skipped: true, reason: disabledReason };
    }
    let payload;
    try {
      payload = buildPayload();
    } catch (error) {
      this.#logWarn(`${scene}_payload_build_failed: ${error.message}`);
      return { ok: false, reason: `payload_build_failed:${error.message}` };
    }
    if (!payload) {
      return { ok: false, skipped: true, reason: 'empty_payload' };
    }
    if (!payload.sourcing_account || !payload.sourcing_job_code) {
      return { ok: false, skipped: true, reason: 'sourcing_context_missing' };
    }
    return this.#send(payload, scene);
  }

  async #send(payload, scene) {
    const url = `${this.apiBase}${this.path}`;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': this.#normalizeAuthorization(this.authorization)
    };
    if (payload.request_id) {
      // request_id 拼了寻源账号名/职位名等中文,而 HTTP header 仅允许 ByteString(Latin-1),
      // 非 ASCII 字符直接塞会抛 "Cannot convert argument to a ByteString"。仅对非可见 ASCII
      // 字符做百分号编码,纯 ASCII 的 trace 保持原样可读;body 里的 request_id 仍是完整原值。
      headers['X-Trace-Id'] = String(payload.request_id).replace(/[^\x20-\x7E]/g, (ch) => encodeURIComponent(ch));
    }

    const fetchOptions = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    };

    if (this.timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOptions.signal = AbortSignal.timeout(this.timeoutMs);
    }

    try {
      const response = await this.requestImpl(url, fetchOptions);
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        this.#logWarn(`${scene}_push_non_ok: status=${response.status} body=${text.slice(0, 200)}`);
        return { ok: false, status: response.status, reason: 'non_ok_response' };
      }
      let body = null;
      try { body = await response.json(); } catch (_) { body = null; }
      if (body && body.code !== undefined && body.code !== null && !isSuccessfulBusinessCode(body.code)) {
        this.#logWarn(`${scene}_push_business_error: code=${body.code} message=${body.message || ''}`);
        return { ok: false, status: response.status, code: body.code, message: body.message };
      }
      if (body && body.success === false) {
        this.#logWarn(`${scene}_push_business_error: success=false message=${body.message || body.msg || ''}`);
        return { ok: false, status: response.status, message: body.message || body.msg || 'success_false' };
      }
      return { ok: true, status: response.status, body };
    } catch (error) {
      this.#logWarn(`${scene}_push_request_failed: ${error.message}`);
      return { ok: false, reason: `request_failed:${error.message}` };
    }
  }

  #normalizeAuthorization(value) {
    const trimmed = String(value || '').trim();
    if (!trimmed) return '';
    if (/^bearer\s+/i.test(trimmed)) return trimmed;
    return `Bearer ${trimmed}`;
  }

  #logWarn(message) {
    try {
      (this.logger.warn || this.logger.info || (() => {})).call(this.logger, `[compute-use-push] ${message}`);
    } catch (_) { /* ignore */ }
  }

  #buildSourcePayload({ jobContext, bossEncryptGeekId, candidateName, parsedCard, fullResumeText, decision } = {}) {
    const sourcingContext = resolveSourcingContext(jobContext);
    if (!sourcingContext) return {};

    const name = normalizeText(candidateName) || normalizeText(parsedCard?.name);
    const phone = normalizePhone(parsedCard?.phone);
    if (!phone) return null;
    const requestId = buildRequestId({
      scene: 'source_loop_no_source',
      sourcingAccount: sourcingContext.sourcingAccount,
      sourcingJobCode: sourcingContext.sourcingJobCode,
      bossEncryptGeekId,
      phone
    });

    return stripEmptyFields({
      request_id: requestId,
      source_candidate_id: normalizeText(bossEncryptGeekId),
      name,
      phone,
      city: normalizeText(parsedCard?.city),
      education: normalizeText(parsedCard?.education),
      experience: normalizeText(parsedCard?.experience),
      sourcing_account: sourcingContext.sourcingAccount,
      sourcing_job_code: sourcingContext.sourcingJobCode,
      resume_text: fullResumeText ? String(fullResumeText).slice(0, 4000) : '',
      extra: stripEmptyFields({
        source: this.sourceLabel,
        source_code: this.sourceCode,
        channel_code: this.channelCode,
        scene: 'source_loop_no_source',
        job_key: normalizeText(jobContext?.jobKey),
        job_name: normalizeText(jobContext?.jobName),
        boss_job_id: sourcingContext.sourcingJobCode,
        hr_account_id: jobContext?.hrAccountId || null,
        school: normalizeText(parsedCard?.school),
        education: normalizeText(parsedCard?.education),
        experience: normalizeText(parsedCard?.experience),
        gender: normalizeText(parsedCard?.gender),
        age: normalizeText(parsedCard?.age),
        activity: normalizeText(parsedCard?.activeText),
        tags: normalizeTags(parsedCard?.tags),
        decision: decision ? stripEmptyFields({
          action: decision.action,
          tier: decision.tier,
          reason: decision.reason
        }) : null
      })
    });
  }

  #buildFollowupPayload({ jobContext, bossEncryptGeekId, sourceChannelId, candidateName, phone, wechat, resumePanel, attachment, occurredAt } = {}) {
    const sourcingContext = resolveSourcingContext(jobContext);
    if (!sourcingContext) return {};
    if (!bossEncryptGeekId) return null;

    const normalizedPhone = normalizePhone(phone);
    const normalizedWechat = normalizeText(wechat);
    if (!normalizedPhone && !normalizedWechat) return null;
    const requestId = buildRequestId({
      scene: 'followup_loop_update',
      sourcingAccount: sourcingContext.sourcingAccount,
      sourcingJobCode: sourcingContext.sourcingJobCode,
      bossEncryptGeekId,
      phone: normalizedPhone,
      wechat: normalizedWechat
    });

    return stripEmptyFields({
      request_id: requestId,
      source_candidate_id: normalizeText(bossEncryptGeekId),
      source_channel_id: normalizeIdValue(sourceChannelId),
      name: normalizeText(candidateName) || normalizeText(resumePanel?.name),
      phone: normalizedPhone,
      wechat: normalizedWechat,
      city: normalizeText(resumePanel?.city),
      education: normalizeText(resumePanel?.degree),
      experience: normalizeText(resumePanel?.experience),
      sourcing_account: sourcingContext.sourcingAccount,
      sourcing_job_code: sourcingContext.sourcingJobCode,
      extra: stripEmptyFields({
        source: this.sourceLabel,
        source_code: this.sourceCode,
        channel_code: this.channelCode,
        scene: 'followup_loop_update',
        occurred_at: occurredAt || new Date().toISOString(),
        job_key: normalizeText(jobContext?.jobKey),
        job_name: normalizeText(jobContext?.jobName),
        boss_job_id: sourcingContext.sourcingJobCode,
        hr_account_id: jobContext?.hrAccountId || null,
        school: normalizeText(resumePanel?.school),
        attachment: buildAttachmentExtra(attachment, occurredAt)
      })
    });
  }
}

function resolveSourcingContext(jobContext) {
  const sourcingAccount = normalizeText(jobContext?.userEmail)
    || normalizeText(jobContext?.externalAccountLogin)
    || normalizeText(jobContext?.bossLoginName)
    || normalizeText(jobContext?.bossAccountLogin)
    || normalizeText(jobContext?.bossDisplayName)
    || normalizeText(jobContext?.hrAccountName);
  const sourcingJobCode = normalizeText(jobContext?.bossEncryptJobId);
  if (!sourcingAccount || !sourcingJobCode) return null;
  return { sourcingAccount, sourcingJobCode };
}

function buildRequestId({ scene, sourcingAccount, sourcingJobCode, bossEncryptGeekId, phone, wechat }) {
  const contactSegment = normalizePhone(phone) || normalizeText(wechat);
  return [
    normalizeText(scene),
    normalizeText(sourcingAccount),
    normalizeText(sourcingJobCode),
    normalizeText(bossEncryptGeekId),
    contactSegment
  ].filter(Boolean).join(':');
}

function normalizePhone(value) {
  return normalizeText(value).replace(/\D/g, '');
}

function buildAttachmentExtra(attachment, occurredAt) {
  if (!attachment || !attachment.fileName) return null;
  return stripEmptyFields({
    file_name: attachment.fileName,
    url: attachment.url || '',
    upload_time: formatDateTime(attachment.uploadTime || occurredAt || new Date()),
    file_type: attachment.fileType || 'application/pdf'
  });
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

// BOSS 卡片标签(「同事聊过」等)原样透传;空数组返回 undefined 让 stripEmptyFields 丢弃。
function normalizeTags(value) {
  if (!Array.isArray(value)) return undefined;
  const tags = value.map((t) => normalizeText(String(t || ''))).filter(Boolean);
  return tags.length ? tags : undefined;
}

function normalizeIdValue(value) {
  if (value === undefined || value === null) return '';
  if (typeof value === 'number') {
    return Number.isFinite(value) ? String(value) : '';
  }
  if (typeof value === 'string') {
    return value.trim();
  }
  return '';
}

function formatDateTime(value) {
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) {
    return typeof value === 'string' ? value.trim() : '';
  }

  const formatter = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false
  });

  return formatter.format(date).replace(',', '');
}

function isSuccessfulBusinessCode(code) {
  const normalized = String(code ?? '').trim().toUpperCase();
  return normalized === '0' || normalized === 'OK' || normalized === 'SUCCESS';
}

function stripEmptyFields(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    result[key] = value;
  }
  return result;
}

module.exports = {
  ComputeUsePushService
};
