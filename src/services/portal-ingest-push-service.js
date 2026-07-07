const { ipHttpsFetch, isPortalGatewayHttpsUrl } = require('./ip-https-fetch');
const {
  normalizePhone,
  normalizeText,
  normalizeTags,
  normalizeIdValue,
  buildResumePanelCandidateFields,
  formatDateTime,
  stripEmptyFields,
  buildAttachmentExtra,
  normalizeAuthorization,
  isPlaceholderConfigValue,
  hasUsableConfigValue
} = require('./cloud-push/push-payload-utils');

const DEFAULT_TIMEOUT_MS = 10_000;
const DEFAULT_SOURCE_LABEL = 'Boss直聘';
const DEFAULT_SOURCE_CODE = 'boss_zhipin';
const DEFAULT_CHANNEL_CODE = 'boss_app';

// Portal /open/sourcing-events 推送服务。与老智聊 ComputeUsePushService 并行,
// 单 endpoint 承接四类候选人事件,靠 event_type 区分:
//   - list_card_viewed: 浏览推荐列表卡片(节点 1,仅记流水)
//   - resume_detail_viewed: 查看简历详情全文(节点 2,仅记流水)
//   - greet_sent: 打招呼成功(节点 3,无联系方式,仅记流水)
//   - contact_collected: 拿到联系方式(节点 4,portal 自动 fanout 到 intake 建档,
//     创建 candidate + application + 回填 SourcingLead/SourcingEvent ids)
//
// Portal 端 fanout 条件:event_type=contact_collected + candidate.name 非空 +
// 至少含 phone/email/wechat 之一 + payload 不带 candidate_id/application_id。
class PortalIngestPushService {
  constructor({
    enabled = false,
    apiBase,
    eventsPath = '/open/sourcing-events',
    authorization,
    tenantCode,
    host,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    sourceLabel = DEFAULT_SOURCE_LABEL,
    sourceCode = DEFAULT_SOURCE_CODE,
    channelCode = DEFAULT_CHANNEL_CODE,
    requestImpl = null,
    logger = console
  } = {}) {
    this.enabled = Boolean(enabled);
    this.apiBase = typeof apiBase === 'string' ? apiBase.replace(/\/+$/, '') : '';
    this.eventsPath = ensureLeadingSlash(eventsPath);
    this.authorization = authorization || '';
    this.tenantCode = tenantCode || '';
    // IP 直连推送时透传的 HTTP Host 头:网关按 Host 做虚拟主机路由/鉴权,缺它会落到默认 server 回 401。
    this.host = host || '';
    this.timeoutMs = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_TIMEOUT_MS;
    this.sourceLabel = sourceLabel || DEFAULT_SOURCE_LABEL;
    this.sourceCode = sourceCode || DEFAULT_SOURCE_CODE;
    this.channelCode = channelCode || DEFAULT_CHANNEL_CODE;
    this.usesDefaultRequestImpl = !requestImpl;
    this.requestImpl = requestImpl || fetch;
    this.logger = logger || { warn: () => {}, info: () => {}, error: () => {} };
  }

  configure(options = {}) {
    if (Object.prototype.hasOwnProperty.call(options, 'enabled')) this.enabled = Boolean(options.enabled);
    if (Object.prototype.hasOwnProperty.call(options, 'apiBase')) this.apiBase = typeof options.apiBase === 'string' ? options.apiBase.replace(/\/+$/, '') : '';
    if (Object.prototype.hasOwnProperty.call(options, 'eventsPath')) this.eventsPath = ensureLeadingSlash(options.eventsPath || '');
    if (Object.prototype.hasOwnProperty.call(options, 'authorization')) this.authorization = options.authorization || '';
    if (Object.prototype.hasOwnProperty.call(options, 'tenantCode')) this.tenantCode = options.tenantCode || '';
    if (Object.prototype.hasOwnProperty.call(options, 'host')) this.host = options.host || '';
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
    if (!this.enabled) return 'portal_ingest_push_disabled';
    if (!hasUsableConfigValue(this.apiBase)) return 'portal_ingest_push_api_base_missing';
    if (!hasUsableConfigValue(this.authorization)) return 'portal_ingest_push_authorization_missing';
    if (!hasUsableConfigValue(this.tenantCode)) return 'portal_ingest_push_tenant_code_missing';
    return '';
  }

  isConfigured() {
    if (!hasUsableConfigValue(this.apiBase)) return false;
    if (!hasUsableConfigValue(this.authorization)) return false;
    if (!hasUsableConfigValue(this.tenantCode)) return false;
    return true;
  }

  pushGreetEvent(input) {
    return this.#dispatch('portal_greet', () => this.#buildGreetEventPayload(input));
  }

  pushContactCollected(input) {
    return this.#dispatch('portal_contact_collected', () => this.#buildContactPayload(input));
  }

  // 推荐牛人列表页卡片推送(AllInOne 节点 1):event_type=list_card_viewed, 姓名/性别/年龄等卡片字段 +
  // 活跃度(activity) + tags(含「同事聊过」,值后期可扩充)。
  pushListCard(input) {
    return this.#dispatch('portal_list_card', () => this.#buildListCardPayload(input));
  }

  // 查看详情推送(AllInOne 节点 2):event_type=resume_detail_viewed, 候选人简历详情全文 + 卡片字段 + tags 详情。
  pushResumeDetail(input) {
    return this.#dispatch('portal_resume_detail', () => this.#buildResumeDetailPayload(input));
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
    if (!payload.external_account_login || !payload.external_position_code) {
      return { ok: false, skipped: true, reason: 'sourcing_context_missing' };
    }
    return this.#send(payload, scene);
  }

  async #send(payload, scene) {
    const url = `${this.apiBase}${this.eventsPath}`;
    const headers = {
      'Content-Type': 'application/json',
      'Authorization': normalizeAuthorization(this.authorization)
    };
    // 网关按 HTTP Host 头路由到对应租户后端;IP 直连缺它会落到默认 server 并回 401。
    // 走全局 fetch(域名 apiBase)时 Host 是 forbidden header 会被忽略,无副作用。
    if (this.host) headers['Host'] = this.host;
    const fetchOptions = {
      method: 'POST',
      headers,
      body: JSON.stringify(payload)
    };

    if (this.timeoutMs > 0 && typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') {
      fetchOptions.signal = AbortSignal.timeout(this.timeoutMs);
    }

    const requestImpl = this.#resolveRequestImpl(url);
    try {
      const response = await requestImpl(url, fetchOptions);
      if (!response.ok) {
        const text = await response.text().catch(() => '');
        this.#logWarn(`${scene}_push_non_ok: status=${response.status} body=${text.slice(0, 2000)}`);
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

  // 选择实际请求实现:默认走全局 fetch;当目标是 Portal 网关 HTTPS(IP 直连或
  // resultscloud.com 域名)时,统一切到 undici.request 的 ipHttpsFetch。注入了自定义
  // requestImpl(测试 mock 等)则一律原样使用,不做切换。
  #resolveRequestImpl(url) {
    if (this.usesDefaultRequestImpl && isPortalGatewayHttpsUrl(url)) {
      if (!this._gatewayFetchWarned) {
        this._gatewayFetchWarned = true;
        this.#logWarn(`portal_https_gateway_fetch: 已使用 Portal 网关专用传输发送 HTTPS url=${url}`);
      }
      return ipHttpsFetch;
    }
    return this.requestImpl;
  }

  #logWarn(message) {
    try {
      (this.logger.warn || this.logger.info || (() => {})).call(this.logger, `[portal-ingest-push] ${message}`);
    } catch (_) { /* ignore */ }
  }

  // 列表卡片 candidate 块:与 greet/contact 同结构,补 gender/age/activity/tags。
  // tags 原样透传 BOSS 卡片标签(如「同事聊过」),后期 BOSS 扩充标签时无需改这里。
  #buildCardCandidate(parsedCard, name) {
    return stripEmptyFields({
      name,
      gender: normalizeText(parsedCard?.gender),
      age: normalizeText(parsedCard?.age),
      city: normalizeText(parsedCard?.city),
      education: normalizeText(parsedCard?.education),
      experience: normalizeText(parsedCard?.experience),
      expected_position: normalizeText(parsedCard?.expectedPosition || parsedCard?.expectPosition),
      salary: normalizeText(parsedCard?.salary),
      school: normalizeText(parsedCard?.school),
      work_status: normalizeText(parsedCard?.workStatus),
      activity: normalizeText(parsedCard?.activeText),
      tags: normalizeTags(parsedCard?.tags)
    });
  }

  #buildListCardPayload({ jobContext, bossEncryptGeekId, candidateName, parsedCard, occurredAt, candidateSourceType } = {}) {
    const sourcingContext = resolveSourcingContext(jobContext);
    if (!sourcingContext) return {};

    const name = normalizeText(candidateName) || normalizeText(parsedCard?.name);
    if (!name && !bossEncryptGeekId) return null;
    const candidateKey = normalizeText(bossEncryptGeekId) || `name:${name}`;
    const eventTime = occurredAt || new Date().toISOString();
    const requestId = buildRequestId({
      scene: 'source_loop_list_card',
      externalPositionCode: sourcingContext.externalPositionCode,
      bossEncryptGeekId: candidateKey,
      contactKey: ''
    });

    return stripEmptyFields({
      request_id: requestId,
      tenant_code: this.tenantCode,
      platform: 'boss',
      external_account_login: sourcingContext.externalAccountLogin,
      external_position_code: sourcingContext.externalPositionCode,
      external_position_title: normalizeText(jobContext?.jobName),
      external_position_city: normalizeText(jobContext?.city),
      external_position_salary: normalizeText(jobContext?.salary),
      source_external_candidate_id: normalizeText(bossEncryptGeekId),
      event_type: 'list_card_viewed',
      event_time: eventTime,
      candidate: stripEmptyFields({
        ...this.#buildCardCandidate(parsedCard, name),
        candidate_source_type: normalizeText(candidateSourceType)
      }),
      extra: stripEmptyFields({
        source: this.sourceLabel,
        source_code: this.sourceCode,
        channel_code: this.channelCode,
        scene: 'source_loop_list_card',
        occurred_at: eventTime,
        job_key: normalizeText(jobContext?.jobKey),
        job_name: normalizeText(jobContext?.jobName),
        boss_job_id: sourcingContext.externalPositionCode,
        hr_account_id: jobContext?.hrAccountId || null,
        advantages: normalizeText(parsedCard?.advantages),
        // 牛人分析预留位:后续接入 BOSS 牛人分析数据时填充
        geek_analysis: null
      })
    });
  }

  #buildResumeDetailPayload({ jobContext, bossEncryptGeekId, candidateName, parsedCard, fullResumeText, occurredAt, candidateSourceType } = {}) {
    const sourcingContext = resolveSourcingContext(jobContext);
    if (!sourcingContext) return {};
    if (!bossEncryptGeekId && !normalizeText(candidateName)) return null;
    if (!fullResumeText) return null;

    const name = normalizeText(candidateName) || normalizeText(parsedCard?.name);
    const candidateKey = normalizeText(bossEncryptGeekId) || `name:${name}`;
    const eventTime = occurredAt || new Date().toISOString();
    const requestId = buildRequestId({
      scene: 'source_loop_resume_detail',
      externalPositionCode: sourcingContext.externalPositionCode,
      bossEncryptGeekId: candidateKey,
      contactKey: ''
    });

    return stripEmptyFields({
      request_id: requestId,
      tenant_code: this.tenantCode,
      platform: 'boss',
      external_account_login: sourcingContext.externalAccountLogin,
      external_position_code: sourcingContext.externalPositionCode,
      external_position_title: normalizeText(jobContext?.jobName),
      external_position_city: normalizeText(jobContext?.city),
      external_position_salary: normalizeText(jobContext?.salary),
      source_external_candidate_id: normalizeText(bossEncryptGeekId),
      event_type: 'resume_detail_viewed',
      event_time: eventTime,
      candidate: stripEmptyFields({
        ...this.#buildCardCandidate(parsedCard, name),
        candidate_source_type: normalizeText(candidateSourceType)
      }),
      extra: stripEmptyFields({
        source: this.sourceLabel,
        source_code: this.sourceCode,
        channel_code: this.channelCode,
        scene: 'source_loop_resume_detail',
        occurred_at: eventTime,
        job_key: normalizeText(jobContext?.jobKey),
        job_name: normalizeText(jobContext?.jobName),
        boss_job_id: sourcingContext.externalPositionCode,
        hr_account_id: jobContext?.hrAccountId || null,
        advantages: normalizeText(parsedCard?.advantages),
        resume_text: String(fullResumeText).slice(0, 4000)
      })
    });
  }

  #buildGreetEventPayload({ jobContext, bossEncryptGeekId, candidateName, parsedCard, fullResumeText, decision, greetResult, occurredAt, candidateSourceType } = {}) {
    const sourcingContext = resolveSourcingContext(jobContext);
    if (!sourcingContext) return {};

    const name = normalizeText(candidateName) || normalizeText(parsedCard?.name);
    if (!name && !bossEncryptGeekId) return null;
    // greet 事件没有联系方式作为去重 key,用 bossEncryptGeekId 兜底;只有名字时退化为 name 前缀
    const candidateKey = normalizeText(bossEncryptGeekId) || `name:${name}`;
    const eventTime = occurredAt || greetResult?.occurredAt || new Date().toISOString();
    const requestId = buildRequestId({
      scene: 'source_loop_greet_sent',
      externalPositionCode: sourcingContext.externalPositionCode,
      bossEncryptGeekId: candidateKey,
      contactKey: ''
    });

    return stripEmptyFields({
      request_id: requestId,
      tenant_code: this.tenantCode,
      platform: 'boss',
      external_account_login: sourcingContext.externalAccountLogin,
      external_position_code: sourcingContext.externalPositionCode,
      external_position_title: normalizeText(jobContext?.jobName),
      external_position_city: normalizeText(jobContext?.city),
      external_position_salary: normalizeText(jobContext?.salary),
      source_external_candidate_id: normalizeText(bossEncryptGeekId),
      event_type: 'greet_sent',
      event_time: eventTime,
      candidate: stripEmptyFields({
        name,
        candidate_source_type: normalizeText(candidateSourceType),
        gender: normalizeText(parsedCard?.gender),
        age: normalizeText(parsedCard?.age),
        city: normalizeText(parsedCard?.city),
        education: normalizeText(parsedCard?.education),
        current_company: normalizeText(parsedCard?.company),
        current_position: normalizeText(parsedCard?.position),
        experience: normalizeText(parsedCard?.experience),
        activity: normalizeText(parsedCard?.activeText),
        tags: normalizeTags(parsedCard?.tags)
      }),
      extra: stripEmptyFields({
        source: this.sourceLabel,
        source_code: this.sourceCode,
        channel_code: this.channelCode,
        scene: 'source_loop_greet_sent',
        occurred_at: eventTime,
        job_key: normalizeText(jobContext?.jobKey),
        job_name: normalizeText(jobContext?.jobName),
        boss_job_id: sourcingContext.externalPositionCode,
        hr_account_id: jobContext?.hrAccountId || null,
        hr_account_name: normalizeText(jobContext?.hrAccountName),
        boss_login_name: normalizeText(jobContext?.bossLoginName),
        school: normalizeText(parsedCard?.school),
        education: normalizeText(parsedCard?.education),
        experience: normalizeText(parsedCard?.experience),
        resume_text: fullResumeText ? String(fullResumeText).slice(0, 4000) : '',
        greet_result: greetResult ? stripEmptyFields({
          greeted: greetResult.greeted === true,
          already_chatting: greetResult.alreadyChatting === true,
          result_text: normalizeText(greetResult.resultText),
          reason: normalizeText(greetResult.reason),
          // 与本地首页同一套证据分级(additive,旧网关忽略未知字段):
          // confidence=low 表示仅凭弹窗消失推断的弱证据招呼,Portal 对账时可剔除。
          confidence: normalizeText(greetResult.confidence),
          evidence: normalizeText(greetResult.evidence)
        }) : null,
        decision: decision ? stripEmptyFields({
          action: decision.action,
          tier: decision.tier,
          reason: decision.reason
        }) : null
      })
    });
  }

  #buildContactPayload({ jobContext, bossEncryptGeekId, sourceChannelId, bossConversationId, candidateName, phone, wechat, resumePanel, attachment, occurredAt, candidateSourceType } = {}) {
    const sourcingContext = resolveSourcingContext(jobContext);
    if (!sourcingContext) return {};
    if (!bossEncryptGeekId) return null;

    const normalizedPhone = normalizePhone(phone);
    const normalizedEmail = normalizeText(resumePanel?.email);
    const normalizedWechat = normalizeText(wechat) || normalizeText(resumePanel?.wechat);
    const name = normalizeText(candidateName) || normalizeText(resumePanel?.name);
    if (!name) return null;
    // portal fanout 需要 candidate 含 phone/email/wechat 至少一项;否则推过去也不会建档
    const hasContact = Boolean(normalizedPhone || normalizedEmail || normalizedWechat);
    if (!hasContact) return null;

    const contactKey = normalizedPhone
      ? `phone:${normalizedPhone}`
      : normalizedEmail
        ? `email:${normalizedEmail}`
        : `wechat:${normalizedWechat}`;
    const candidateFields = buildResumePanelCandidateFields(resumePanel);
    const eventTime = occurredAt || new Date().toISOString();
    const requestId = buildRequestId({
      scene: 'contact_collected',
      externalPositionCode: sourcingContext.externalPositionCode,
      bossEncryptGeekId,
      contactKey
    });

    return stripEmptyFields({
      request_id: requestId,
      tenant_code: this.tenantCode,
      platform: 'boss',
      external_account_login: sourcingContext.externalAccountLogin,
      external_position_code: sourcingContext.externalPositionCode,
      external_position_title: normalizeText(jobContext?.jobName),
      external_position_city: normalizeText(jobContext?.city),
      external_position_salary: normalizeText(jobContext?.salary),
      source_external_candidate_id: normalizeText(bossEncryptGeekId),
      boss_conversation_id: normalizeIdValue(bossConversationId || sourceChannelId),
      event_type: 'contact_collected',
      event_time: eventTime,
      candidate: stripEmptyFields({
        name,
        candidate_source_type: normalizeText(candidateSourceType),
        phone: normalizedPhone,
        email: normalizedEmail,
        wechat: normalizedWechat,
        ...candidateFields,
        city: candidateFields.city || normalizeText(resumePanel?.city),
        education: candidateFields.education || normalizeText(resumePanel?.degree),
        current_company: candidateFields.current_company || normalizeText(resumePanel?.company),
        current_position: candidateFields.current_position || normalizeText(resumePanel?.position),
        experience: candidateFields.experience || normalizeText(resumePanel?.experience)
      }),
      extra: stripEmptyFields({
        source: this.sourceLabel,
        source_code: this.sourceCode,
        channel_code: this.channelCode,
        scene: 'followup_loop_contact_collected',
        occurred_at: eventTime,
        job_key: normalizeText(jobContext?.jobKey),
        job_name: normalizeText(jobContext?.jobName),
        boss_job_id: sourcingContext.externalPositionCode,
        hr_account_id: jobContext?.hrAccountId || null,
        hr_account_name: normalizeText(jobContext?.hrAccountName),
        boss_login_name: normalizeText(jobContext?.bossLoginName),
        source_channel_id: normalizeIdValue(sourceChannelId),
        school: normalizeText(resumePanel?.school),
        attachment: buildAttachmentExtra(attachment, occurredAt)
      })
    });
  }
}

function ensureLeadingSlash(p) {
  return typeof p === 'string' && p.startsWith('/') ? p : `/${p || ''}`;
}

function resolveSourcingContext(jobContext) {
  const externalAccountLogin = normalizeText(jobContext?.externalAccountLogin)
    || normalizeText(jobContext?.bossLoginName)
    || normalizeText(jobContext?.bossAccountLogin)
    || normalizeText(jobContext?.bossDisplayName)
    || normalizeText(jobContext?.hrAccountName)
    || normalizeText(jobContext?.userEmail);
  const externalPositionCode = normalizeText(jobContext?.bossEncryptJobId);
  if (!externalAccountLogin || !externalPositionCode) return null;
  return { externalAccountLogin, externalPositionCode };
}

function buildRequestId({ scene, externalPositionCode, bossEncryptGeekId, contactKey }) {
  return [
    normalizeText(scene),
    normalizeText(externalPositionCode),
    normalizeText(bossEncryptGeekId),
    normalizeText(contactKey)
  ].filter(Boolean).join(':');
}

module.exports = {
  PortalIngestPushService
};
