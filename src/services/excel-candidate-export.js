const ExcelJS = require('exceljs');

const DEFAULT_TIMEZONE = 'Asia/Shanghai';

const LIFECYCLE_LABEL = {
  discovered: '已发现',
  greeted: '已打招呼',
  contacted: '已沟通',
  responded: '已回复',
  resume_requested: '已索简历',
  skipped: '已跳过',
  resume_received: '已收简历',
  resume_downloaded: '已下载简历'
};

const GUARD_LABEL = {
  active: '正常',
  unsuitable: '不合适'
};

const CANDIDATE_SOURCE_LABEL = {
  search: '主搜',
  inbound: '主投',
  both: '双向',
  unknown: '未识别'
};

const NEXT_STEP_LABEL = {
  tagFilter: 'B 层推荐筛选',
  resumeKeyword: 'C 层简历规则',
  aiFilter: 'D 层 AI 精筛',
  unfitGeneric: '已标不合适',
  skipped: '不合适，已跳过',
  inbound: '候选人来信',
  followup: 'Plan 复聊',
  resumeStage: '简历到手 → C/D',
  planSchedule: 'Plan 调度'
};

const UNFIT_REASON_LABEL = {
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
  inbound_filter_mismatch: '主投筛选不匹配'
};

const SLOT_TYPE_LABEL = {
  greeting: '打招呼',
  followup: '复聊'
};

function buildColumns(includeHrName) {
  const cols = [
    { header: '候选人', key: 'name' },
    { header: 'Geek ID', key: 'geek_id' },
    { header: '当前岗位', key: 'job_name' },
    { header: '性别', key: 'gender' },
    { header: '年龄', key: 'age' },
    { header: '最高学历', key: 'education' },
    { header: '工作经验', key: 'experience' },
    { header: '期望城市', key: 'city' },
    { header: '流程阶段', key: 'lifecycle_status' },
    { header: '电话', key: 'phone' },
    { header: '微信', key: 'wechat' },
    { header: '获得手机号时间', key: 'phone_collected_at' },
    { header: '获得微信时间', key: 'wechat_collected_at' },
    { header: '入库时间', key: 'created_at' },
    { header: '最近互动时间', key: 'last_activity_at' },
    { header: '获得简历时间', key: 'resume_received_at' },
    { header: '索简历次数', key: 'resume_request_count' },
    { header: '风险标记', key: 'guard_status' },
    { header: '主搜/主投', key: 'candidate_source_type' },
    { header: '下一步来源', key: 'next_step' },
    { header: '来源时段', key: 'source_slot' }
  ];
  if (includeHrName) {
    cols.unshift({ header: '负责 HR', key: 'hr_name' });
  }
  return cols;
}

function normalizeDateInput(value) {
  if (typeof value !== 'string') return value;
  const input = value.trim();
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(input)) {
    return input.replace(' ', 'T') + 'Z';
  }
  return value;
}

function formatDateTime(value, timezone) {
  if (value === null || value === undefined || value === '') return '';
  const d = new Date(normalizeDateInput(value));
  if (Number.isNaN(d.getTime())) return '';
  return d.toLocaleString('zh-CN', { hour12: false, timeZone: timezone });
}

function formatLifecycle(value) {
  if (!value) return '';
  return LIFECYCLE_LABEL[value] || value;
}

function formatGuard(value) {
  if (!value) return '';
  return GUARD_LABEL[value] || value;
}

function formatCandidateSource(value) {
  if (!value) return CANDIDATE_SOURCE_LABEL.unknown;
  return CANDIDATE_SOURCE_LABEL[value] || value;
}

function metadataObject(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value;
  if (typeof value !== 'string' || !value.trim()) return {};
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (_error) {
    return {};
  }
}

function reasonList(value) {
  if (Array.isArray(value)) return value.map((item) => String(item || '').trim()).filter(Boolean);
  const normalized = String(value || '')
    .replace(/^recommend_filter\s*:\s*/i, '')
    .replace(/^inbound_filter\s*:\s*/i, '')
    .replace(/^resume_stage_[bcd]\s*:\s*/i, '');
  return normalized.split(/[、,，]\s*/).map((item) => item.trim()).filter(Boolean);
}

function humanizeReasonList(value) {
  return reasonList(value).map((item) => UNFIT_REASON_LABEL[item] || item).join('、');
}

function formatPrefixedUnfitReason(prefix, value) {
  const reason = humanizeReasonList(value);
  return reason ? `${prefix}：${reason}` : prefix;
}

function formatUnfitReason(value) {
  const text = String(value || '').trim();
  if (!text) return '';
  const recommend = text.match(/^recommend_filter\s*:\s*(.+)$/i);
  if (recommend) return formatPrefixedUnfitReason('B 层推荐筛选', recommend[1]);
  const inbound = text.match(/^inbound_filter\s*:\s*(.+)$/i);
  if (inbound) return formatPrefixedUnfitReason('主投筛选', inbound[1]);
  const resumeStage = text.match(/^resume_stage_([bcd])\s*:\s*(.+)$/i);
  if (resumeStage) return formatPrefixedUnfitReason(`${resumeStage[1].toUpperCase()} 层简历规则`, resumeStage[2]);
  return humanizeReasonList(text);
}

function formatSkippedReason(meta) {
  const skippedReason = meta?.skipped?.reason
    || meta?.skipReason
    || meta?.decisionReason
    || meta?.reasoning
    || meta?.reason
    || '';
  const reason = String(skippedReason || '').trim();
  if (reason) {
    const isMachineReason = /[a-z]+_[a-z_]+/i.test(reason);
    return `不合适，已跳过：${isMachineReason ? (humanizeReasonList(reason) || reason) : reason}`;
  }
  const redFlags = Array.isArray(meta?.facts?.redFlags) ? meta.facts.redFlags : [];
  const flagText = redFlags.map((item) => String(item || '').trim()).filter(Boolean).join('、');
  return flagText ? `不合适，已跳过：${flagText}` : '';
}

function formatMetadataUnfitReason(meta) {
  const filterReasons = meta?.filterGate?.reasons;
  if (Array.isArray(filterReasons) && filterReasons.length) {
    return formatPrefixedUnfitReason('B 层推荐筛选', filterReasons);
  }
  if (meta?.followupDecision?.source === 'recommend_filters' && meta.followupDecision.reason) {
    return formatPrefixedUnfitReason('B 层推荐筛选', meta.followupDecision.reason);
  }
  if (meta?.followupDecision?.source === 'inbound_filters' && meta.followupDecision.reason) {
    return formatPrefixedUnfitReason('主投筛选', meta.followupDecision.reason);
  }
  const layer = meta?.unfit_layer || meta?.unfitLayer || '';
  const reason = meta?.unfit_reason || meta?.unfitReason || meta?.reasoning || meta?.reason || '';
  if (layer && reason) {
    const prefix = layer === 'B' ? 'B 层推荐筛选' : `${String(layer).toUpperCase()} 层简历规则`;
    return formatPrefixedUnfitReason(prefix, reason);
  }
  return '';
}

function deriveNextStepKey(record, workflowMetadata = metadataObject(record.workflow_metadata)) {
  const meta = workflowMetadata || {};
  const guard = record.guard_status || 'active';

  if (guard === 'unsuitable') {
    const layer = meta.unfit_layer || meta.unfitLayer || null;
    if (layer === 'B') return 'tagFilter';
    if (layer === 'C') return 'resumeKeyword';
    if (layer === 'D') return 'aiFilter';
    return 'unfitGeneric';
  }

  const inboundAt = record.last_inbound_at ? new Date(record.last_inbound_at).getTime() : 0;
  const outboundAt = record.last_outbound_at ? new Date(record.last_outbound_at).getTime() : 0;
  if (inboundAt > 0 && inboundAt > outboundAt) return 'inbound';

  const lifecycle = record.lifecycle_status || '';
  if (lifecycle === 'discovered' || lifecycle === '') return 'planSchedule';
  if (lifecycle.startsWith('greeted') || lifecycle.startsWith('contacted')) return 'followup';
  if (lifecycle.startsWith('resume_')) return 'resumeStage';
  return 'planSchedule';
}

function formatNextStep(record) {
  const meta = metadataObject(record.workflow_metadata);
  if ((record.guard_status || 'active') === 'unsuitable') {
    const reason = formatUnfitReason(record.notes) || formatMetadataUnfitReason(meta);
    if (reason) return reason;
  }
  if (String(record.lifecycle_status || '') === 'skipped') {
    return formatSkippedReason(meta) || NEXT_STEP_LABEL.skipped;
  }
  const key = deriveNextStepKey(record, meta);
  return NEXT_STEP_LABEL[key] || '';
}

function formatPlanSlotMinute(minute) {
  const m = Number(minute);
  if (!Number.isFinite(m) || m < 0) return null;
  const hh = String(Math.floor(m / 60)).padStart(2, '0');
  const mm = String(m % 60).padStart(2, '0');
  return `${hh}:${mm}`;
}

function formatSourceSlot(record) {
  if (!record || !record.plan_slot_type) return '';
  const typeLabel = SLOT_TYPE_LABEL[record.plan_slot_type] || record.plan_slot_type;
  const start = formatPlanSlotMinute(record.plan_slot_start_minute);
  const end = formatPlanSlotMinute(record.plan_slot_end_minute);
  if (start && end) return `${typeLabel} ${start}-${end}`;
  return typeLabel;
}

function plain(value) {
  if (value === null || value === undefined) return '';
  return value;
}

function recordToRow(record, includeHrName, timezone) {
  const row = {
    name: plain(record.name),
    geek_id: plain(record.boss_encrypt_geek_id),
    job_name: plain(record.job_name),
    gender: plain(record.gender),
    age: plain(record.age),
    education: plain(record.education),
    experience: plain(record.experience),
    city: plain(record.city),
    lifecycle_status: formatLifecycle(record.lifecycle_status),
    phone: plain(record.phone),
    wechat: plain(record.wechat),
    phone_collected_at: formatDateTime(record.phone_collected_at, timezone),
    wechat_collected_at: formatDateTime(record.wechat_collected_at, timezone),
    created_at: formatDateTime(record.created_at, timezone),
    last_activity_at: formatDateTime(record.last_activity_at, timezone),
    resume_received_at: formatDateTime(record.resume_received_at, timezone),
    resume_request_count: record.resume_request_count ?? 0,
    guard_status: formatGuard(record.guard_status),
    candidate_source_type: formatCandidateSource(record.candidate_source_type),
    next_step: formatNextStep(record),
    source_slot: formatSourceSlot(record)
  };
  if (includeHrName) {
    row.hr_name = plain(record.hr_name);
  }
  return row;
}

async function buildCandidateExportWorkbook({
  records = [],
  includeHrName = false,
  timezone = DEFAULT_TIMEZONE
} = {}) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('候选人');
  sheet.columns = buildColumns(includeHrName).map(({ header, key }) => ({ header, key }));

  for (const record of records) {
    sheet.addRow(recordToRow(record, includeHrName, timezone));
  }

  const arrayBuffer = await workbook.xlsx.writeBuffer();
  return Buffer.from(arrayBuffer);
}

module.exports = {
  buildCandidateExportWorkbook,
  _internals: { deriveNextStepKey, formatSourceSlot, formatUnfitReason, humanizeReasonList }
};
