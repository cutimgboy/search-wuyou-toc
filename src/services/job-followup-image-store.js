const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');

const DEFAULT_MAX_IMAGE_BYTES = 8 * 1024 * 1024;
const SUPPORTED_MIME_TYPES = new Set(['image/png', 'image/jpeg']);

class JobFollowupImageStore {
  constructor({ rootDir = path.resolve(__dirname, '..', '..', 'tmp', 'followup-images'), maxBytes = DEFAULT_MAX_IMAGE_BYTES } = {}) {
    this.rootDir = path.resolve(rootDir);
    this.maxBytes = maxBytes;
  }

  validateImageBuffer(buffer, contentType) {
    if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
      throw publicError('followup_image_empty', 400, '图片内容为空。');
    }
    if (buffer.length > this.maxBytes) {
      throw publicError('followup_image_too_large', 413, `图片不能超过 ${Math.round(this.maxBytes / 1024 / 1024)}MB。`);
    }

    const mimeType = normalizeMimeType(contentType);
    if (!SUPPORTED_MIME_TYPES.has(mimeType)) {
      throw publicError('followup_image_unsupported_type', 400, '仅支持 PNG 或 JPEG 图片。');
    }

    const detectedMimeType = detectImageMimeType(buffer);
    if (detectedMimeType !== mimeType) {
      throw publicError('followup_image_invalid_magic', 400, '图片类型与文件内容不一致。');
    }

    return {
      mimeType,
      extension: mimeType === 'image/png' ? '.png' : '.jpg',
      sizeBytes: buffer.length,
      sha256: crypto.createHash('sha256').update(buffer).digest('hex')
    };
  }

  async writeImage({ bossEncryptJobId, buffer, contentType, originalName }) {
    const info = this.validateImageBuffer(buffer, contentType);
    const now = new Date();
    const jobSegment = sanitizePathSegment(bossEncryptJobId || 'job');
    const filename = `${now.toISOString().replace(/[-:.TZ]/g, '')}-${crypto.randomUUID()}${info.extension}`;
    const storedPath = path.posix.join(jobSegment, filename);
    const absolutePath = this.resolveStoredPath(storedPath);

    await fs.mkdir(path.dirname(absolutePath), { recursive: true });
    await fs.writeFile(absolutePath, buffer, { flag: 'wx' });

    return {
      storedPath,
      mimeType: info.mimeType,
      originalName: sanitizeOriginalName(originalName),
      sizeBytes: info.sizeBytes,
      sha256: info.sha256,
      uploadedAt: now.toISOString(),
      updatedAt: now.toISOString()
    };
  }

  resolveStoredPath(storedPath) {
    const normalized = String(storedPath || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!normalized || normalized.includes('\0')) {
      throw publicError('followup_image_path_invalid', 400, '图片路径无效。');
    }
    const absolutePath = path.resolve(this.rootDir, normalized);
    const relative = path.relative(this.rootDir, absolutePath);
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) {
      throw publicError('followup_image_path_invalid', 400, '图片路径无效。');
    }
    return absolutePath;
  }

  async statImage(metadata) {
    if (!metadata?.storedPath) return null;
    const absolutePath = this.resolveStoredPath(metadata.storedPath);
    const stat = await fs.stat(absolutePath);
    return { absolutePath, stat };
  }

  async deleteImage(metadata) {
    if (!metadata?.storedPath) return false;
    try {
      await fs.unlink(this.resolveStoredPath(metadata.storedPath));
      return true;
    } catch (error) {
      if (error.code === 'ENOENT') return false;
      throw error;
    }
  }
}

function normalizeMimeType(value) {
  return String(value || '').split(';')[0].trim().toLowerCase();
}

function detectImageMimeType(buffer) {
  if (buffer.length >= 8
    && buffer[0] === 0x89
    && buffer[1] === 0x50
    && buffer[2] === 0x4e
    && buffer[3] === 0x47
    && buffer[4] === 0x0d
    && buffer[5] === 0x0a
    && buffer[6] === 0x1a
    && buffer[7] === 0x0a) {
    return 'image/png';
  }
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return 'image/jpeg';
  }
  return '';
}

function sanitizePathSegment(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 120) || 'job';
}

function sanitizeOriginalName(value) {
  return String(value || '')
    .normalize('NFKC')
    .replace(/[\\/:*?"<>|\0]+/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180) || 'followup-image';
}

function publicError(code, status, message) {
  const error = new Error(message);
  error.code = code;
  error.status = status;
  return error;
}

module.exports = {
  JobFollowupImageStore,
  DEFAULT_MAX_IMAGE_BYTES,
  detectImageMimeType,
  normalizeMimeType
};
