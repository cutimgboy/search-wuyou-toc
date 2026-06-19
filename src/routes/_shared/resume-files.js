const fs = require('node:fs/promises');
const path = require('node:path');

// 简历文件路径解析与目录穿越防护(单一来源)。
// resume-preview / candidate-list / backup 等组共用——禁止内联复制。
// REPO_ROOT 等价于 app.js 内 path.resolve(__dirname='src', '..');此文件位于
// src/routes/_shared/,故需上溯三级。
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
// 打包后 REPO_ROOT 落在 app.asar 内只读,Electron 侧通过 RESUMES_ROOT 注入 userData 下的可写目录。
const DEFAULT_RESUMES_ROOT = process.env.RESUMES_ROOT
  ? path.resolve(process.env.RESUMES_ROOT)
  : path.join(REPO_ROOT, 'resumes');
const LEGACY_REPO_RESUMES_ROOT = path.join(REPO_ROOT, 'resumes');

function getResumesRoot() {
  return process.env.RESUMES_ROOT
    ? path.resolve(process.env.RESUMES_ROOT)
    : DEFAULT_RESUMES_ROOT;
}

function resolveResumePreviewPaths(value) {
  if (typeof value !== 'string') {
    return [];
  }

  const normalizedValue = value.trim().replace(/\\/g, '/');
  if (!normalizedValue || !normalizedValue.startsWith('resumes/')) {
    return [];
  }

  const relativeResumePath = normalizedValue.slice('resumes/'.length);
  const roots = [...new Set([getResumesRoot(), LEGACY_REPO_RESUMES_ROOT].filter(Boolean))];
  const resolvedPaths = [];
  for (const root of roots) {
    const resolvedPath = path.resolve(root, relativeResumePath);
    const relativeToRoot = path.relative(root, resolvedPath);
    if (!relativeToRoot || relativeToRoot.startsWith('..') || path.isAbsolute(relativeToRoot)) {
      return [];
    }
    resolvedPaths.push(resolvedPath);
  }

  return resolvedPaths;
}

function resolveResumePreviewPath(value) {
  return resolveResumePreviewPaths(value)[0] || '';
}

async function resolveExistingResumePreviewPath(value) {
  const candidates = resolveResumePreviewPaths(value);
  for (const candidate of candidates) {
    try {
      await fs.access(candidate);
      return candidate;
    } catch (error) {
      if (error.code === 'ENOENT') {
        continue;
      }
      throw error;
    }
  }

  return candidates[0] || '';
}

function sanitizeFileNameSegment(value, fallback) {
  const normalizedValue = String(value || '')
    .trim()
    .replace(/[\\/:*?"<>|]+/g, '_')
    .replace(/\s+/g, ' ');

  return normalizedValue || fallback;
}

function buildAttachmentDisposition(fileName, fallbackName) {
  const asciiFallback = sanitizeFileNameSegment(fallbackName || 'download.zip', 'download.zip');
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

module.exports = {
  getResumesRoot,
  resolveResumePreviewPaths,
  resolveResumePreviewPath,
  resolveExistingResumePreviewPath,
  sanitizeFileNameSegment,
  buildAttachmentDisposition
};
