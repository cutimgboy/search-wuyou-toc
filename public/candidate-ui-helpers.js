(function initCandidateUiHelpers(globalScope) {
  // zh fallback used when window.i18n isn't available (e.g. node test runner).
  const FALLBACK_ZH = {
    'candidate.lifecycle.discovered': '待处理',
    'candidate.lifecycle.skipped': '已跳过',
    'candidate.lifecycle.greeted': '已打招呼',
    'candidate.lifecycle.responded': '已回复',
    'candidate.lifecycle.resumeRequested': '已索简历',
    'candidate.lifecycle.resumeReceived': '已收到简历',
    'candidate.lifecycle.resumeDownloaded': '简历已下载',
    'candidate.resume.notRequested': '未索取',
    'candidate.resume.requested': '已索取',
    'candidate.resume.received': '已收到',
    'candidate.resume.downloaded': '已下载',
    'candidate.guard.active': '正常跟进',
    'candidate.guard.manualHold': '人工接管',
    'candidate.guard.doNotContact': '停止联系',
    'candidate.guard.jobClosed': '岗位关闭',
    'candidate.attachment.discovered': '已发现',
    'candidate.attachment.received': '已收到',
    'candidate.attachment.downloaded': '已下载',
    'candidate.timelineTitle.attachmentReceived': '收到简历附件',
    'candidate.timelineTitle.candidateReply': '候选人回复',
    'candidate.timelineTitle.outboundMessage': '发送消息',
    'candidate.timelineTitle.textMessage': '文本消息',
    'candidate.timelineTitle.nonTextMessage': '非文本消息',
    'candidate.action.resumeRequestSent': '已发送索简历消息',
    'candidate.action.greetSent': '已发送招呼',
    'candidate.action.manualTakeover': '转人工处理',
    'candidate.action.followupSent': '已发送跟进消息',
    'candidate.action.exchangeWechatSent': '已点击换微信',
    'candidate.action.exchangeWechatCollected': '已收集微信号',
    'candidate.action.exchangePhoneSent': '已点击换电话',
    'candidate.action.exchangePhoneCollected': '已收集手机号',
    'candidate.action.fallback': '操作记录',
    'candidate.followupAction.reply': '继续回复',
    'candidate.followupAction.requestResume': '索要简历',
    'candidate.followupAction.skip': '跳过',
    'candidate.followupAction.manualReview': '转人工接管',
    'candidate.followupAction.stop': '停止跟进',
    'candidate.followupAction.wait': '等待冷却',
    'candidate.followupAction.greet': '打招呼',
    'candidate.followupAction.unknown': '未知动作',
    'candidate.followupReason.eligible': '满足条件',
    'candidate.followupReason.cooldownActive': '冷却中',
    'candidate.followupReason.resumeAlreadyReceived': '简历已收到',
    'candidate.followupReason.manualHold': '人工接管中',
    'candidate.followupReason.doNotContact': '已停止联系',
    'candidate.followupReason.jobClosed': '岗位已关闭',
    'candidate.followupReason.bossChatQuotaExhausted': 'BOSS 沟通额度已用尽',
    'candidate.followupReason.llmError': 'LLM 评估异常：{rest}',
    'candidate.action.systemLogged': '系统已记录该动作。',
    'candidate.action.templateType': '模板类型：{type}',
    'candidate.action.decisionGreet': '打招呼',
    'candidate.action.decisionSkip': '跳过',
    'candidate.attachment.unnamed': '未命名附件',
    'candidate.stage.source_loop': '寻源阶段',
    'candidate.stage.followup_loop': '跟进阶段',
    'candidate.stage.chat': '沟通阶段',
    'candidate.stage.download': '下载阶段',
    'candidate.stage.sync': '同步阶段',
    'candidate.stage.bootstrap': '初始化',
    'candidate.stage.complete': '已完成',
    'candidate.stage.attachment': '附件',
    'candidate.stage.message': '消息',
    'candidate.stage.action': '动作',
    'candidate.eventType.source_loop_started': '寻源任务开始',
    'candidate.eventType.source_loop_stopped': '寻源任务停止',
    'candidate.eventType.source_loop_error': '寻源任务出错',
    'candidate.eventType.followup_loop_started': '跟进任务开始',
    'candidate.eventType.followup_loop_stopped': '跟进任务停止',
    'candidate.eventType.followup_loop_warning': '跟进任务告警',
    'candidate.eventType.followup_loop_empty': '跟进无候选人',
    'candidate.eventType.followup_loop_threads_found': '发现待跟进会话',
    'candidate.eventType.followup_loop_unread_filtered': '过滤已读会话',
    'candidate.eventType.followup_loop_job_filtered': '岗位过滤完成',
    'candidate.eventType.followup_loop_job_filter_retry': '岗位过滤重试',
    'candidate.eventType.followup_checkpoint': '阶段性进度',
    'candidate.eventType.candidate_evaluated': '候选人已评估',
    'candidate.eventType.candidate_skipped': '候选人已跳过',
    'candidate.eventType.candidate_upserted': '候选人已写入',
    'candidate.eventType.greet_failed': '招呼失败',
    'candidate.eventType.resume_request_sent': '已发送索简历',
    'candidate.eventType.resume_downloaded': '已下载简历',
    'candidate.eventType.resume_received': '已收到简历',
    'candidate.eventType.attachment_recorded': '附件已记录',
    'candidate.eventType.message_recorded': '消息已记录',
    'candidate.eventType.recommend_filters_applied': '推荐筛选已应用',
    'candidate.sourceProfile.age': '年龄',
    'candidate.sourceProfile.experience': '工作经验',
    'candidate.sourceProfile.education': '学历',
    'candidate.sourceProfile.workStatus': '在职状态',
    'candidate.sourceProfile.gender': '性别',
    'candidate.sourceProfile.city': '期望城市',
    'candidate.sourceProfile.expectedPosition': '期望职位',
    'candidate.sourceProfile.salary': '期望薪资',
    'candidate.sourceProfile.activeText': '活跃度',
    'candidate.sourceProfile.school': '最高学历就读院校',
    'candidate.sourceProfile.tags': '标签',
    'candidate.sourceProfile.advantages': '个人优势',
    'candidate.sourceProfile.workHistory': '工作经历',
    'candidate.sourceProfile.eduHistory': '教育经历',
    'candidate.resumeSection.full': '完整内容'
  };
  function interpolate(str, vars) {
    if (!vars || typeof str !== 'string') return str;
    return str.replace(/\{(\w+)\}/g, (_, k) => (vars[k] !== undefined ? String(vars[k]) : ''));
  }
  function t(key, vars) {
    if (globalScope && globalScope.i18n && typeof globalScope.i18n.t === 'function') {
      return globalScope.i18n.t(key, vars);
    }
    const raw = FALLBACK_ZH[key] != null ? FALLBACK_ZH[key] : key;
    return interpolate(raw, vars);
  }

  const lifecycleKeys = {
    discovered: 'candidate.lifecycle.discovered',
    skipped: 'candidate.lifecycle.skipped',
    greeted: 'candidate.lifecycle.greeted',
    responded: 'candidate.lifecycle.responded',
    resume_requested: 'candidate.lifecycle.resumeRequested',
    resume_received: 'candidate.lifecycle.resumeReceived',
    resume_downloaded: 'candidate.lifecycle.resumeDownloaded'
  };
  const resumeStateKeys = {
    not_requested: 'candidate.resume.notRequested',
    requested: 'candidate.resume.requested',
    received: 'candidate.resume.received',
    downloaded: 'candidate.resume.downloaded'
  };
  const guardStatusKeys = {
    active: 'candidate.guard.active',
    manual_hold: 'candidate.guard.manualHold',
    do_not_contact: 'candidate.guard.doNotContact',
    job_closed: 'candidate.guard.jobClosed'
  };
  const attachmentStatusKeys = {
    discovered: 'candidate.attachment.discovered',
    received: 'candidate.attachment.received',
    downloaded: 'candidate.attachment.downloaded'
  };

  function formatLifecycleStatus(value) {
    return lifecycleKeys[value] ? t(lifecycleKeys[value]) : (value || '-');
  }
  function formatResumeState(value) {
    return resumeStateKeys[value] ? t(resumeStateKeys[value]) : (value || '-');
  }
  function formatGuardStatus(value) {
    return guardStatusKeys[value] ? t(guardStatusKeys[value]) : (value || '-');
  }
  function formatAttachmentStatus(value) {
    return attachmentStatusKeys[value] ? t(attachmentStatusKeys[value]) : (value || '-');
  }

  function getLifecycleBadgeClass(value) {
    const map = {
      responded: 'badge badge-success',
      resume_received: 'badge badge-success',
      resume_downloaded: 'badge badge-success',
      greeted: 'badge',
      resume_requested: 'badge badge-warning'
    };

    return map[value] || 'badge badge-neutral';
  }

  function getResumeBadgeClass(value) {
    const map = {
      downloaded: 'badge badge-success',
      received: 'badge badge-success',
      requested: 'badge badge-warning'
    };

    return map[value] || 'badge badge-neutral';
  }

  function getGuardBadgeClass(value) {
    const map = {
      active: 'badge badge-success',
      manual_hold: 'badge badge-warning',
      do_not_contact: 'badge badge-neutral',
      job_closed: 'badge badge-neutral'
    };

    return map[value] || 'badge badge-neutral';
  }

  function buildCandidateTimeline(detail = {}) {
    const events = [];

    for (const attachment of detail.attachments || []) {
      events.push({
        type: 'attachment',
        title: attachment.status === 'downloaded'
          ? t('candidate.lifecycle.resumeDownloaded')
          : t('candidate.timelineTitle.attachmentReceived'),
        description: attachment.file_name || attachment.stored_path || t('candidate.attachment.unnamed'),
        occurredAt: attachment.downloaded_at || attachment.created_at || null
      });
    }

    for (const message of detail.messages || []) {
      events.push({
        type: 'message',
        title: message.direction === 'inbound'
          ? t('candidate.timelineTitle.candidateReply')
          : t('candidate.timelineTitle.outboundMessage'),
        description: message.content_text || (message.message_type === 'text'
          ? t('candidate.timelineTitle.textMessage')
          : t('candidate.timelineTitle.nonTextMessage')),
        occurredAt: message.sent_at || null
      });
    }

    for (const action of detail.actions || []) {
      events.push({
        type: 'action',
        title: formatActionTitle(action.action_type),
        description: formatActionDescription(action.payload),
        occurredAt: action.created_at || null
      });
    }

    return events
      .filter((item) => item.occurredAt)
      .sort((left, right) => new Date(right.occurredAt).getTime() - new Date(left.occurredAt).getTime());
  }

  function buildResumePreviewUrl(value) {
    if (typeof value !== 'string') {
      return '';
    }

    const normalizedValue = value.trim().replace(/\\/g, '/');
    if (!normalizedValue || !normalizedValue.startsWith('resumes/')) {
      return '';
    }

    if (normalizedValue.includes('..')) {
      return '';
    }

    return `/api/resume-preview?path=${encodeURIComponent(normalizedValue)}`;
  }

  function isResumeDownloadable(candidate = {}) {
    const candidates = [
      candidate.resume_path,
      ...(Array.isArray(candidate.attachments)
        ? candidate.attachments.map((attachment) => attachment?.stored_path)
        : [])
    ];

    return candidates.some((value) => Boolean(buildResumePreviewUrl(value)));
  }

  function buildCandidateDownloadQuery(query = {}) {
    return {
      ...query,
      resumeState: 'downloaded',
      page: 1
    };
  }

  function describeCandidateExportButtonState({ selectedCount, limit }) {
    const n = Number(selectedCount) || 0;
    const cap = Number(limit) || 0;
    if (n <= 0) return { disabled: true, reason: 'empty' };
    if (cap > 0 && n > cap) return { disabled: true, reason: 'over_limit' };
    return { disabled: false, reason: null };
  }

  function shouldShowSelectAllFilteredChip({ visiblePageIds = [], selectedIds = [], filteredTotal = 0 } = {}) {
    if (!visiblePageIds.length) return false;
    if (!filteredTotal || filteredTotal <= 0) return false;
    const selectedSet = new Set(selectedIds);
    const allPageSelected = visiblePageIds.every((id) => selectedSet.has(id));
    if (!allPageSelected) return false;
    return selectedIds.length < filteredTotal;
  }

  function describeExportSelectionBreakdown({ selectedIds = [], filterIds = null } = {}) {
    const total = selectedIds.length;
    if (filterIds === null || filterIds === undefined) {
      return { total, insideFilter: 0, outsideFilter: 0, filterKnown: false };
    }
    const filterSet = new Set(filterIds);
    let inside = 0;
    for (const id of selectedIds) {
      if (filterSet.has(id)) inside += 1;
    }
    return {
      total,
      insideFilter: inside,
      outsideFilter: total - inside,
      filterKnown: true
    };
  }

  function getCandidateNameColumnStickyClass({ selectColumnVisible } = {}) {
    return selectColumnVisible ? 'sticky-col-left-2' : 'sticky-col-left';
  }

  const DATE_QUICK_OFFSETS = { today: 0, '3d': 2, '7d': 6 };

  function formatDateInTimeZone(date, timeZone) {
    const fmt = new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    });
    const parts = fmt.formatToParts(date).reduce((acc, p) => {
      if (p.type !== 'literal') acc[p.type] = p.value;
      return acc;
    }, {});
    return `${parts.year}-${parts.month}-${parts.day}`;
  }

  function buildCandidateSelectionOnChangeAttr(handlerName, candidateId) {
    // Single-quoted outer attribute: JSON.stringify of a string id yields literal double
    // quotes (BIGSERIAL ids arrive as strings from pg). A double-quoted outer would be
    // terminated by those inner quotes, silently breaking the handler binding.
    return `onchange='${handlerName}(${JSON.stringify(candidateId)}, this.checked)'`;
  }

  function computeCandidateDateRange({ preset, now, timeZone = 'Asia/Shanghai' } = {}) {
    const ref = now instanceof Date ? now : new Date();
    const todayStr = formatDateInTimeZone(ref, timeZone);
    const offset = DATE_QUICK_OFFSETS[preset] ?? 0;
    // Anchor todayStr in UTC purely as a date arithmetic vehicle — the YYYY-MM-DD value
    // is calendar-local; subtracting whole days via UTC math never crosses a DST boundary
    // (and Asia/Shanghai has no DST since 1991 anyway).
    const anchor = new Date(`${todayStr}T00:00:00Z`);
    anchor.setUTCDate(anchor.getUTCDate() - offset);
    const fromStr = anchor.toISOString().slice(0, 10);
    return { dateFrom: fromStr, dateTo: todayStr };
  }

  function describeCandidatePageCheckboxState({ visibleIds = [], selectedIds = [] } = {}) {
    if (!visibleIds.length) {
      return { checked: false, indeterminate: false, disabled: true };
    }
    const selectedSet = new Set(selectedIds);
    let hits = 0;
    for (const id of visibleIds) {
      if (selectedSet.has(id)) hits += 1;
    }
    if (hits === 0) return { checked: false, indeterminate: false, disabled: false };
    if (hits === visibleIds.length) return { checked: true, indeterminate: false, disabled: false };
    return { checked: false, indeterminate: true, disabled: false };
  }

  function formatActionTitle(actionType) {
    const labels = {
      resume_request_sent: 'candidate.action.resumeRequestSent',
      resume_downloaded: 'candidate.lifecycle.resumeDownloaded',
      greet_sent: 'candidate.action.greetSent',
      manual_takeover: 'candidate.action.manualTakeover',
      followup_sent: 'candidate.action.followupSent',
      exchange_wechat_sent: 'candidate.action.exchangeWechatSent',
      exchange_wechat_collected: 'candidate.action.exchangeWechatCollected',
      exchange_phone_sent: 'candidate.action.exchangePhoneSent',
      exchange_phone_collected: 'candidate.action.exchangePhoneCollected'
    };

    return labels[actionType] ? t(labels[actionType]) : (actionType || t('candidate.action.fallback'));
  }

  function formatActionDescription(payload = {}) {
    if (!payload || typeof payload !== 'object') {
      return t('candidate.action.systemLogged');
    }

    if (payload.templateType) {
      return t('candidate.action.templateType', { type: payload.templateType });
    }

    const firstEntry = Object.entries(payload).find(([, value]) => value !== null && value !== undefined && value !== '');
    if (!firstEntry) {
      return t('candidate.action.systemLogged');
    }

    return `${firstEntry[0]}：${String(firstEntry[1])}`;
  }

  function buildCandidateEvaluation(detail = {}) {
    const profileMeta = detail.profile_metadata || {};
    const workflowMeta = detail.workflow_metadata || {};
    const followupDecision = workflowMeta.followupDecision || null;

    if (followupDecision && followupDecision.action) {
      return {
        kind: 'followup',
        action: followupDecision.action,
        label: formatFollowupActionLabel(followupDecision.action),
        reason: followupDecision.reason || '-',
        requirementEvidence: Array.isArray(followupDecision.requirementEvidence)
          ? followupDecision.requirementEvidence.filter(Boolean)
          : [],
        source: followupDecision.source || '',
        unsupportedFilters: Array.isArray(workflowMeta.filterGate?.unsupportedFilters)
          ? workflowMeta.filterGate.unsupportedFilters.filter(Boolean)
          : []
      };
    }

    if (!profileMeta.decision) {
      return null;
    }

    return {
      kind: 'source',
      action: profileMeta.decision,
      label: profileMeta.decision === 'greet' ? t('candidate.action.decisionGreet') : t('candidate.action.decisionSkip'),
      reason: profileMeta.reasoning || '-',
      priority: profileMeta.priority || '-',
      facts: profileMeta.facts || {}
    };
  }

  function buildCandidateSourceProfileRows(detail = {}) {
    const profile = detail.profile_metadata?.sourceProfile || detail.workflow_metadata?.sourceProfile || {};
    if (!profile || typeof profile !== 'object') return [];

    const rows = [];
    const wideKeys = new Set(['tags', 'advantages', 'workHistory', 'eduHistory']);
    const push = (key, label, value) => {
      const formatted = formatProfileValue(value);
      if (formatted) {
        rows.push({ key, label, value: formatted, layout: wideKeys.has(key) ? 'wide' : 'compact' });
      }
    };

    push('age', t('candidate.sourceProfile.age'), profile.age);
    push('experience', t('candidate.sourceProfile.experience'), profile.experience);
    push('education', t('candidate.sourceProfile.education'), profile.education);
    push('workStatus', t('candidate.sourceProfile.workStatus'), profile.workStatus);
    push('gender', t('candidate.sourceProfile.gender'), profile.gender);
    push('city', t('candidate.sourceProfile.city'), profile.city);
    push('expectedPosition', t('candidate.sourceProfile.expectedPosition'), profile.expectedPosition || profile.expectPosition);
    push('salary', t('candidate.sourceProfile.salary'), profile.salary);
    push('activeText', t('candidate.sourceProfile.activeText'), profile.activeText);
    push('school', t('candidate.sourceProfile.school'), profile.school);
    push('tags', t('candidate.sourceProfile.tags'), profile.tags);
    push('advantages', t('candidate.sourceProfile.advantages'), profile.advantages);
    push('workHistory', t('candidate.sourceProfile.workHistory'), profile.workHistory);
    push('eduHistory', t('candidate.sourceProfile.eduHistory'), profile.eduHistory);

    return rows;
  }

  function formatProfileValue(value) {
    if (Array.isArray(value)) {
      if (!value.length) return '';
      if (value.every((item) => item && typeof item === 'object')) {
        return value
          .map((item) => [item.time, item.content].filter(Boolean).join('  '))
          .filter(Boolean)
          .join('\n');
      }
      return value.filter(Boolean).join('、');
    }
    const text = value === null || value === undefined ? '' : String(value).trim();
    return text;
  }

  function buildResumeTextSections(text) {
    const cleaned = cleanResumeTextForDisplay(text);
    if (!cleaned) return [];

    const sections = [];
    let current = null;
    for (const line of cleaned.split('\n').map((item) => item.trim()).filter(Boolean)) {
      const parsed = parseResumeSectionHeader(line);
      if (parsed) {
        current = { title: parsed.title, body: parsed.body || '' };
        sections.push(current);
      } else if (current) {
        current.body = [current.body, line].filter(Boolean).join('\n');
      } else {
        current = { title: t('candidate.resumeSection.full'), body: line };
        sections.push(current);
      }
    }

    return sections.filter((section) => section.body && section.body.trim());
  }

  function cleanResumeTextForDisplay(text) {
    const raw = String(text || '').replace(/\r\n?/g, '\n');
    let cutAt = raw.length;
    for (const marker of [/\n\s*其他[^\n]*毕业的牛人\s*(?:\n|$)/, /\n\s*相似候选人\s*(?:\n|$)/, /\n\s*推荐候选人\s*(?:\n|$)/]) {
      const match = marker.exec(raw);
      if (match) cutAt = Math.min(cutAt, match.index);
    }
    return raw
      .slice(0, cutAt)
      .split('\n')
      .map((line) => line.replace(/\s+/g, ' ').trim())
      .filter((line) => line && !/^(收藏|转发|举报|不合适|打招呼)$/.test(line))
      .join('\n')
      .trim();
  }

  function parseResumeSectionHeader(line) {
    const inline = line.match(/^(期望职位|教育经历|工作经历|项目经历|个人优势|求职期望|资格证书|培训经历|社交主页|作品集)\s*[:：]?\s*(.*)$/);
    if (inline) return { title: inline[1], body: inline[2] || '' };
    return null;
  }

  function formatFollowupActionLabel(action) {
    const labels = {
      reply: 'candidate.followupAction.reply',
      request_resume: 'candidate.followupAction.requestResume',
      skip: 'candidate.followupAction.skip',
      manual_review: 'candidate.followupAction.manualReview',
      stop: 'candidate.followupAction.stop',
      wait: 'candidate.followupAction.wait',
      resume_request: 'candidate.followupAction.requestResume',
      greet: 'candidate.followupAction.greet'
    };

    return labels[action] ? t(labels[action]) : (action || t('candidate.followupAction.unknown'));
  }

  const followupReasonLabelKeys = {
    eligible: 'candidate.followupReason.eligible',
    cooldown_active: 'candidate.followupReason.cooldownActive',
    resume_already_received: 'candidate.followupReason.resumeAlreadyReceived',
    manual_hold: 'candidate.followupReason.manualHold',
    do_not_contact: 'candidate.followupReason.doNotContact',
    job_closed: 'candidate.followupReason.jobClosed',
    boss_chat_quota_exhausted: 'candidate.followupReason.bossChatQuotaExhausted'
  };

  function formatFollowupReason(reason) {
    if (!reason) return '-';
    if (followupReasonLabelKeys[reason]) return t(followupReasonLabelKeys[reason]);
    if (typeof reason === 'string' && reason.startsWith('llm_error:')) {
      return t('candidate.followupReason.llmError', { rest: reason.slice('llm_error:'.length) });
    }
    return reason;
  }

  const stageLabelKeys = {
    source_loop: 'candidate.stage.source_loop',
    followup_loop: 'candidate.stage.followup_loop',
    chat: 'candidate.stage.chat',
    download: 'candidate.stage.download',
    sync: 'candidate.stage.sync',
    bootstrap: 'candidate.stage.bootstrap',
    complete: 'candidate.stage.complete',
    attachment: 'candidate.stage.attachment',
    message: 'candidate.stage.message',
    action: 'candidate.stage.action'
  };

  function formatStageLabel(stage) {
    return stageLabelKeys[stage] ? t(stageLabelKeys[stage]) : (stage || '-');
  }

  const eventTypeLabelKeys = {
    source_loop_started: 'candidate.eventType.source_loop_started',
    source_loop_stopped: 'candidate.eventType.source_loop_stopped',
    source_loop_error: 'candidate.eventType.source_loop_error',
    followup_loop_started: 'candidate.eventType.followup_loop_started',
    followup_loop_stopped: 'candidate.eventType.followup_loop_stopped',
    followup_loop_warning: 'candidate.eventType.followup_loop_warning',
    followup_loop_empty: 'candidate.eventType.followup_loop_empty',
    followup_loop_threads_found: 'candidate.eventType.followup_loop_threads_found',
    followup_loop_unread_filtered: 'candidate.eventType.followup_loop_unread_filtered',
    followup_loop_job_filtered: 'candidate.eventType.followup_loop_job_filtered',
    followup_loop_job_filter_retry: 'candidate.eventType.followup_loop_job_filter_retry',
    followup_checkpoint: 'candidate.eventType.followup_checkpoint',
    candidate_evaluated: 'candidate.eventType.candidate_evaluated',
    candidate_skipped: 'candidate.eventType.candidate_skipped',
    candidate_upserted: 'candidate.eventType.candidate_upserted',
    greet_sent: 'candidate.action.greetSent',
    greet_failed: 'candidate.eventType.greet_failed',
    resume_request_sent: 'candidate.eventType.resume_request_sent',
    resume_downloaded: 'candidate.eventType.resume_downloaded',
    resume_received: 'candidate.eventType.resume_received',
    attachment_recorded: 'candidate.eventType.attachment_recorded',
    message_recorded: 'candidate.eventType.message_recorded',
    recommend_filters_applied: 'candidate.eventType.recommend_filters_applied'
  };

  function formatEventType(eventType) {
    return eventTypeLabelKeys[eventType] ? t(eventTypeLabelKeys[eventType]) : (eventType || '-');
  }

  const api = {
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
    buildCandidateDownloadQuery,
    describeCandidateExportButtonState,
    describeCandidatePageCheckboxState,
    describeExportSelectionBreakdown,
    shouldShowSelectAllFilteredChip,
    getCandidateNameColumnStickyClass,
    computeCandidateDateRange,
    buildCandidateSelectionOnChangeAttr
  };

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = api;
  }

  globalScope.CandidateUiHelpers = api;
}(typeof window !== 'undefined' ? window : globalThis));
