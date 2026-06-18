// 云端事件回传(compute-use / portal-ingest)共享的无状态纯函数。
// P3 从两套服务里逐字提取(此前两份字节级重复),行为零变化。
// 注意:resolveSourcingContext / buildRequestId / 成功码判定两套服务语义不同,不在此共享。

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

function normalizeAuthorization(value) {
  const trimmed = String(value || '').trim();
  if (!trimmed) return '';
  if (/^bearer\s+/i.test(trimmed)) return trimmed;
  return `Bearer ${trimmed}`;
}

function normalizeText(value) {
  if (typeof value !== 'string') return '';
  return value.trim();
}

function normalizePhone(value) {
  return normalizeText(value).replace(/\D/g, '');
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

function stripEmptyFields(obj) {
  const result = {};
  for (const [key, value] of Object.entries(obj || {})) {
    if (value === undefined || value === null) continue;
    if (typeof value === 'string' && value.trim() === '') continue;
    result[key] = value;
  }
  return result;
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

module.exports = {
  isPlaceholderConfigValue,
  hasUsableConfigValue,
  normalizeAuthorization,
  normalizeText,
  normalizePhone,
  normalizeTags,
  normalizeIdValue,
  formatDateTime,
  stripEmptyFields,
  buildAttachmentExtra
};
