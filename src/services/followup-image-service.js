const crypto = require('node:crypto');
const path = require('node:path');
const { JobFollowupImageStore } = require('./job-followup-image-store');
const { isSqlitePool } = require('../db/sqlite-pool');

class FollowupImageService {
  constructor({ pool, imageStore = null, rootDir = null } = {}) {
    this.pool = pool;
    this.isSqlite = isSqlitePool(pool);
    this.imageStore = imageStore || new JobFollowupImageStore({
      rootDir: rootDir || process.env.FOLLOWUP_IMAGE_ROOT || path.resolve(__dirname, '..', '..', 'tmp', 'followup-images')
    });
  }

  async getImageForJobKey(jobKey) {
    if (!this.pool || !jobKey) return null;
    const result = await this.pool.query(
      'select followup_image from jobs where job_key = $1 limit 1',
      [jobKey]
    );
    return normalizeImageMetadata(result.rows[0]?.followup_image);
  }

  resolveImagePath(metadata) {
    return this.imageStore.resolveStoredPath(metadata?.storedPath);
  }

  async claimSend({ jobKey, bossEncryptGeekId, jobCandidateId = null, imageSha256 = null }) {
    if (!this.pool || !jobKey || !bossEncryptGeekId) {
      return { claimed: false, reason: 'missing_key' };
    }
    const claimToken = crypto.randomUUID();
    // SQLite(C 端)与 Postgres(企业端)各走一份方言 SQL:语义完全一致 —— 新候选人
    // 直插 sending;已 failed 或 sending 超 30 分钟视为悬挂可重抢;sent/unknown 不重发。
    const result = this.isSqlite
      ? await this.pool.query(
        `
          insert into followup_image_sends (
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
          values ($1, $2, $3, 'sending', 1, $4, $5, datetime('now'), '{}')
          on conflict (job_key, boss_encrypt_geek_id) do update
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
        [jobKey, bossEncryptGeekId, jobCandidateId, claimToken, imageSha256]
      )
      : await this.pool.query(
      `
        insert into followup_image_sends (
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
        values ($1, $2, $3, 'sending', 1, $4, $5, now(), '{}'::jsonb)
        on conflict (job_key, boss_encrypt_geek_id) do update
        set status = 'sending',
            job_candidate_id = coalesce(excluded.job_candidate_id, followup_image_sends.job_candidate_id),
            attempt_count = followup_image_sends.attempt_count + 1,
            claim_token = excluded.claim_token,
            image_sha256 = excluded.image_sha256,
            last_error = null,
            last_attempt_at = now(),
            updated_at = now()
        where followup_image_sends.status = 'failed'
           or (followup_image_sends.status = 'sending' and followup_image_sends.last_attempt_at < now() - interval '30 minutes')
        returning *
      `,
      [jobKey, bossEncryptGeekId, jobCandidateId, claimToken, imageSha256]
      );
    if (result.rows[0]) {
      return { claimed: true, claimToken, row: result.rows[0] };
    }

    const existing = await this.pool.query(
      'select status, attempt_count, last_attempt_at from followup_image_sends where job_key = $1 and boss_encrypt_geek_id = $2 limit 1',
      [jobKey, bossEncryptGeekId]
    );
    return {
      claimed: false,
      reason: existing.rows[0]?.status || 'claim_conflict',
      row: existing.rows[0] || null
    };
  }

  async markSent({ jobKey, bossEncryptGeekId, claimToken, resultPayload = {} }) {
    return this.#markTerminal({
      jobKey,
      bossEncryptGeekId,
      claimToken,
      status: 'sent',
      resultPayload,
      lastError: null,
      sentAt: true
    });
  }

  async markUnknownAfterClick({ jobKey, bossEncryptGeekId, claimToken, resultPayload = {}, lastError = null }) {
    return this.#markTerminal({
      jobKey,
      bossEncryptGeekId,
      claimToken,
      status: 'unknown_after_click',
      resultPayload,
      lastError,
      sentAt: false
    });
  }

  async markFailed({ jobKey, bossEncryptGeekId, claimToken, resultPayload = {}, lastError = null }) {
    return this.#markTerminal({
      jobKey,
      bossEncryptGeekId,
      claimToken,
      status: 'failed',
      resultPayload,
      lastError,
      sentAt: false
    });
  }

  async #markTerminal({ jobKey, bossEncryptGeekId, claimToken, status, resultPayload, lastError, sentAt }) {
    if (!this.pool) return { ok: false, reason: 'no_pool' };
    if (this.isSqlite) {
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
            and ($3 is null or claim_token = $3)
          returning *
        `,
        [jobKey, bossEncryptGeekId, claimToken || null, status, JSON.stringify(resultPayload || {}), lastError, sentAt]
      );
      return { ok: result.rows.length > 0, row: result.rows[0] || null };
    }
    const result = await this.pool.query(
      `
        update followup_image_sends
        set status = $4,
            result_payload = coalesce($5::jsonb, '{}'::jsonb),
            last_error = $6,
            sent_at = case when $7 then now() else sent_at end,
            updated_at = now()
        where job_key = $1
          and boss_encrypt_geek_id = $2
          and ($3::text is null or claim_token = $3)
        returning *
      `,
      [jobKey, bossEncryptGeekId, claimToken || null, status, JSON.stringify(resultPayload || {}), lastError, sentAt]
    );
    return { ok: result.rowCount > 0, row: result.rows[0] || null };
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
  normalizeImageMetadata
};
