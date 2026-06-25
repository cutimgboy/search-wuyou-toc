const crypto = require('node:crypto');
const path = require('node:path');
const { JobFollowupImageStore } = require('./job-followup-image-store');
const { resolveFollowupImageForSource } = require('./followup-loop-pure');
const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');

class FollowupImageService {
  constructor({ pool, imageStore = null, rootDir = null } = {}) {
    this.pool = pool;
    this.imageStore = imageStore || new JobFollowupImageStore({
      rootDir: rootDir || process.env.FOLLOWUP_IMAGE_ROOT || path.resolve(__dirname, '..', '..', 'tmp', 'followup-images')
    });
  }

  #resolveBossAccountId(bossAccountId) {
    const n = Number(bossAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  // sourceType('search'/'inbound')按来源取对应图片;新结构 { search, inbound } 按来源取。
  // sourceType 为 null(未配置兜底,如候选人来源 unknown)→ 不发图。不传 sourceType 时
  // 维持旧的整图读取(兼容老调用)。
  async getImageForJobKey(jobKey, { bossAccountId, sourceType } = {}) {
    if (!this.pool || !jobKey) return null;
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    const result = await this.pool.query(
      'select followup_image from jobs where job_key = $1 and boss_account_id = $2 limit 1',
      [jobKey, resolvedBossAccountId]
    );
    const raw = result.rows[0]?.followup_image;
    if (sourceType === undefined) {
      return normalizeImageMetadata(raw);
    }
    const parsed = parseFollowupImageColumn(raw);
    return normalizeImageMetadata(resolveFollowupImageForSource(parsed, sourceType));
  }

  resolveImagePath(metadata) {
    return this.imageStore.resolveStoredPath(metadata?.storedPath);
  }

  async claimSend({ jobKey, bossEncryptGeekId, jobCandidateId = null, imageSha256 = null, bossAccountId = null }) {
    if (!this.pool || !jobKey || !bossEncryptGeekId) {
      return { claimed: false, reason: 'missing_key' };
    }
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    const claimToken = crypto.randomUUID();
    // 新候选人直插 sending;已 failed 或 sending 超 30 分钟视为悬挂可重抢;sent/unknown 不重发。
    const result = await this.pool.query(
      `
        insert into followup_image_sends (
          boss_account_id,
          job_key,
          boss_encrypt_geek_id,
          job_candidate_id,
          status,
          attempt_count,
          claim_token,
          image_sha256,
          last_attempt_at,
          result_payload
        )
        values ($6, $1, $2, $3, 'sending', 1, $4, $5, datetime('now'), '{}')
        on conflict (boss_account_id, job_key, boss_encrypt_geek_id) do update
        set status = 'sending',
            job_candidate_id = coalesce(excluded.job_candidate_id, followup_image_sends.job_candidate_id),
            attempt_count = followup_image_sends.attempt_count + 1,
            claim_token = excluded.claim_token,
            image_sha256 = excluded.image_sha256,
            last_error = null,
            last_attempt_at = datetime('now'),
            updated_at = datetime('now')
        where followup_image_sends.status = 'failed'
           or (followup_image_sends.status = 'sending'
               and followup_image_sends.last_attempt_at < datetime('now', '-30 minutes'))
        returning *
      `,
      [jobKey, bossEncryptGeekId, jobCandidateId, claimToken, imageSha256, resolvedBossAccountId]
    );
    if (result.rows[0]) {
      return { claimed: true, claimToken, row: result.rows[0] };
    }

    const existing = await this.pool.query(
      'select status, attempt_count, last_attempt_at from followup_image_sends where boss_account_id = $3 and job_key = $1 and boss_encrypt_geek_id = $2 limit 1',
      [jobKey, bossEncryptGeekId, resolvedBossAccountId]
    );
    return {
      claimed: false,
      reason: existing.rows[0]?.status || 'claim_conflict',
      row: existing.rows[0] || null
    };
  }

  async markSent({ jobKey, bossEncryptGeekId, claimToken, resultPayload = {}, bossAccountId = null }) {
    return this.#markTerminal({
      jobKey,
      bossEncryptGeekId,
      claimToken,
      status: 'sent',
      resultPayload,
      lastError: null,
      sentAt: true,
      bossAccountId
    });
  }

  async markUnknownAfterClick({ jobKey, bossEncryptGeekId, claimToken, resultPayload = {}, lastError = null, bossAccountId = null }) {
    return this.#markTerminal({
      jobKey,
      bossEncryptGeekId,
      claimToken,
      status: 'unknown_after_click',
      resultPayload,
      lastError,
      sentAt: false,
      bossAccountId
    });
  }

  async markFailed({ jobKey, bossEncryptGeekId, claimToken, resultPayload = {}, lastError = null, bossAccountId = null }) {
    return this.#markTerminal({
      jobKey,
      bossEncryptGeekId,
      claimToken,
      status: 'failed',
      resultPayload,
      lastError,
      sentAt: false,
      bossAccountId
    });
  }

  async #markTerminal({ jobKey, bossEncryptGeekId, claimToken, status, resultPayload, lastError, sentAt, bossAccountId = null }) {
    if (!this.pool) return { ok: false, reason: 'no_pool' };
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    const result = await this.pool.query(
      `
        update followup_image_sends
        set status = $4,
            result_payload = coalesce($5, '{}'),
            last_error = $6,
            sent_at = case when $7 then datetime('now') else sent_at end,
            updated_at = datetime('now')
        where job_key = $1
          and boss_encrypt_geek_id = $2
          and boss_account_id = $8
          and ($3 is null or claim_token = $3)
        returning *
      `,
      [jobKey, bossEncryptGeekId, claimToken || null, status, JSON.stringify(resultPayload || {}), lastError, sentAt, resolvedBossAccountId]
    );
    return { ok: result.rows.length > 0, row: result.rows[0] || null };
  }
}

// 把 followup_image 列(SQLite 读回是 JSON 字符串,PG 是对象)解析成对象,不做单图校验
// —— 新结构可能是 { search, inbound } 分桶,需先整列解析再按来源挑子对象。
function parseFollowupImageColumn(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function normalizeImageMetadata(value) {
  if (!value) return null;
  if (typeof value === 'string') {
    try { return JSON.parse(value); } catch { return null; }
  }
  if (typeof value !== 'object') return null;
  if (!value.storedPath || !value.mimeType) return null;
  return value;
}

module.exports = {
  FollowupImageService,
  normalizeImageMetadata,
  parseFollowupImageColumn
};
