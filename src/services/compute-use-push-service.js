const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SOURCE_LABEL = 'Boss直聘';
const DEFAULT_SOURCE_CODE = 'boss_zhipin';
const DEFAULT_CHANNEL_CODE = 'boss_app';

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

  isEnabled() {
    if (!this.enabled) return false;
    if (!this.apiBase) return false;
    if (!this.authorization) return false;
    if (!this.tenantUid || !this.memberUid) return false;
    return true;
  }

  pushSourceResume(input) {
    return this.#dispatch('source_loop', () => this.#buildSourcePayload(input));
  }

  pushFollowupUpdate(input) {
    return this.#dispatch('followup_loop', () => this.#buildFollowupPayload(input));
  }

  async #dispatch(scene, buildPayload) {
    if (!this.isEnabled()) {
      return { ok: false, skipped: true, reason: 'compute_use_push_disabled' };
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
    if (!payload.displayId) {
      return { ok: false, skipped: true, reason: 'display_id_missing' };
    }
    return this.#send(payload, scene);
  }

  async #send(payload, scene) {
    const url = `${this.apiBase}${this.path}`;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': this.#normalizeAuthorization(this.authorization),
      'X-Tenant-Uid': this.tenantUid,
      'X-Member-Uid': this.memberUid
    };
    if (this.userUid) headers['X-User-Uid'] = this.userUid;
    if (this.memberDataScope) headers['X-Member-Data-Scope'] = this.memberDataScope;

    const fetchOptions = {
      method: 'POST',
      headers,
      body: JSON.stringify({
        displayId: payload.displayId,
        tenantId: this.tenantUid,
        resumeData: typeof payload.resumeData === 'string'
          ? payload.resumeData
          : JSON.stringify(payload.resumeData)
      })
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
      if (body && body.code !== undefined && body.code !== null && String(body.code) !== '0') {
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
    const displayId = resolveDisplayId(jobContext);
    if (!displayId) return null;

    const resumeData = {
      resume_upload_source: 'boss_direct',
      extra_data: safeStringify({
        scene: 'source_loop_no_source',
        bossEncryptGeekId: bossEncryptGeekId || null,
        decision: decision ? {
          action: decision.action,
          tier: decision.tier,
          reason: decision.reason
        } : null
      }),
      personal_info: {
        name: candidateName || parsedCard?.name || '',
        current_city_org: parsedCard?.city || '',
        ...extractEducationFields(parsedCard?.education),
        ...extractExperienceFields(parsedCard?.experience)
      },
      source: {
        resume_source: this.sourceCode,
        resume_source_org: this.sourceLabel,
        resume_source_channel: this.channelCode
      },
      education_background: parsedCard?.school ? [{
        school_name_org: parsedCard.school
      }] : [],
      self_description: fullResumeText ? {
        description: String(fullResumeText).slice(0, 4000)
      } : undefined
    };

    return { displayId, resumeData };
  }

  #buildFollowupPayload({ jobContext, bossEncryptGeekId, sourceChannelId, candidateName, phone, wechat, resumePanel, attachment, occurredAt } = {}) {
    const displayId = resolveDisplayId(jobContext);
    if (!displayId) return null;
    if (!bossEncryptGeekId) return null;

    const resumeData = {
      resume_upload_source: 'boss_direct',
      extra_data: safeStringify({
        scene: 'followup_loop_update',
        bossEncryptGeekId,
        occurredAt: occurredAt || new Date().toISOString()
      }),
      personal_info: {
        name: candidateName || resumePanel?.name || '',
        phone: phone || '',
        wechat: wechat || '',
        current_city_org: resumePanel?.city || ''
      },
      source: {
        resume_source: this.sourceCode,
        resume_source_org: this.sourceLabel,
        resume_source_channel: this.channelCode,
        resume_source_channel_id: normalizeIdValue(sourceChannelId),
        resume_source_channel_encode_id: bossEncryptGeekId
      }
    };

    if (resumePanel?.degree) {
      Object.assign(resumeData.personal_info, extractEducationFields(resumePanel.degree));
    }
    if (resumePanel?.experience) {
      Object.assign(resumeData.personal_info, extractExperienceFields(resumePanel.experience));
    }
    if (resumePanel?.school) {
      resumeData.education_background = [{ school_name_org: resumePanel.school }];
    }

    if (attachment && attachment.fileName) {
      resumeData.attachment = [{
        file_name: attachment.fileName,
        url: attachment.url || '',
        upload_time: formatDateTime(attachment.uploadTime || occurredAt || new Date()),
        upload_type: 'primary',
        source: 'candidate_upload',
        file_type: attachment.fileType || 'application/pdf'
      }];
    }

    // Strip empty personal_info fields to keep payload tidy
    resumeData.personal_info = stripEmptyFields(resumeData.personal_info);

    return { displayId, resumeData };
  }
}

function resolveDisplayId(jobContext) {
  if (!jobContext) return '';
  return (
    normalizeText(jobContext.jobName)
    || jobContext.displayId
    || jobContext.bossDisplayJobId
    || jobContext.bossEncryptJobId
    || ''
  );
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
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

function extractEducationFields(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return {};
  return { education_org: text };
}

function extractExperienceFields(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  if (!text) return {};
  return { work_experience_org: text };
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

function safeStringify(value) {
  try {
    return JSON.stringify(value);
  } catch (_) {
    return '';
  }
}

module.exports = {
  ComputeUsePushService
};
