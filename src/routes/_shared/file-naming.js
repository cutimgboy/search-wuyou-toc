const path = require('node:path');
const { sanitizeFileNameSegment } = require('./resume-files');

// 候选人导出 / 简历打包文件命名(单一来源)。
// resume-preview / candidate-list 等组共用——禁止内联复制。

function normalizeCandidateIds(value) {
  return [...new Set(
    (Array.isArray(value) ? value : [])
      .map((item) => Number(item))
      .filter((item) => Number.isInteger(item) && item > 0)
  )];
}

function buildResumeBundleEntryName(candidate, resumePath, usedEntryNames) {
  const extension = path.extname(resumePath) || '.pdf';
  const jobName = sanitizeFileNameSegment(candidate.job_key || candidate.job_name, '岗位');
  const candidateName = sanitizeFileNameSegment(candidate.name, `candidate-${candidate.id}`);
  const geekId = sanitizeFileNameSegment(candidate.boss_encrypt_geek_id, String(candidate.id || 'resume'));
  const baseEntryName = `${jobName}/${candidateName}_${geekId}${extension}`;
  let entryName = baseEntryName;
  let suffix = 2;

  while (usedEntryNames.has(entryName)) {
    entryName = `${jobName}/${candidateName}_${geekId}_${suffix}${extension}`;
    suffix += 1;
  }

  usedEntryNames.add(entryName);
  return entryName;
}

function buildCandidateExportFileName(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  // Use Asia/Shanghai locale-derived parts; in test environments TZ may differ
  // but the filename is informational, not semantically time-stamped.
  const y = now.getFullYear();
  const m = pad(now.getMonth() + 1);
  const d = pad(now.getDate());
  const hh = pad(now.getHours());
  const mm = pad(now.getMinutes());
  return `候选人列表_${y}${m}${d}-${hh}${mm}.xlsx`;
}

function buildResumeBundleArchiveName(now = new Date()) {
  const stamp = now.toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d{3}Z$/, '')
    .replace('T', '-');

  return `candidate-resumes-${stamp}.zip`;
}

module.exports = {
  normalizeCandidateIds,
  buildResumeBundleEntryName,
  buildCandidateExportFileName,
  buildResumeBundleArchiveName
};
