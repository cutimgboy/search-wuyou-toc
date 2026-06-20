const { isSqlitePool } = require('../db/sqlite-pool');
const { sqlNow } = require('../db/sql-dialect');

class JobService {
  constructor({ pool, agentService }) {
    this.pool = pool;
    this.agentService = agentService;
    this.isSqlite = isSqlitePool(pool);
  }

  async listJobs({ hrAccountId, departmentId, includeHrName } = {}) {
    if (this.isSqlite) {
      return this.#listJobsSqlite();
    }

    const values = [];
    let whereClause = '';
    if (hrAccountId) {
      values.push(hrAccountId);
      whereClause = `where j.hr_account_id = $${values.length}`;
    } else if (departmentId) {
      values.push(departmentId);
      whereClause = `where j.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`;
    }

    const hrJoin = includeHrName ? 'left join hr_accounts ha on ha.id = j.hr_account_id' : '';
    const hrSelect = includeHrName ? ', ha.name as hr_name' : '';

    const result = await this.pool.query(`
      select
        j.id,
        j.job_key,
        j.boss_encrypt_job_id,
        j.job_name,
        j.city,
        j.salary,
        j.status,
          coalesce(j.custom_requirement, null) as custom_requirement,
          coalesce(j.enterprise_knowledge, null) as enterprise_knowledge,
          coalesce(j.reply_rule_prompt, null) as reply_rule_prompt,
          j.recommend_filters,
          case when j.followup_image is null then null else j.followup_image - 'storedPath' end as followup_image,
        j.last_synced_at,
        count(jc.id)::int as candidate_count,
        count(*) filter (where jc.lifecycle_status = 'greeted')::int as greeted_count,
        count(*) filter (where jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded'))::int as responded_count,
        count(*) filter (where jc.resume_state = 'downloaded')::int as resume_downloaded_count
        ${hrSelect}
      from jobs j
      left join job_candidates jc on jc.job_id = j.id
      ${hrJoin}
      ${whereClause}
      group by j.id ${includeHrName ? ', ha.name' : ''}
      order by j.updated_at desc, j.id desc
    `, values);

    return result.rows;
  }

  async getJobDetail(bossEncryptJobId) {
    if (this.isSqlite) {
      return this.#getJobDetailSqlite(bossEncryptJobId);
    }

    const result = await this.pool.query(
      `
        select
          j.id,
          j.job_key,
          j.boss_encrypt_job_id,
          j.job_name,
          j.city,
          j.salary,
          j.status,
          j.jd_text,
          j.hr_account_id,
          coalesce(j.custom_requirement, null) as custom_requirement,
          coalesce(j.enterprise_knowledge, null) as enterprise_knowledge,
          coalesce(j.reply_rule_prompt, null) as reply_rule_prompt,
          j.recommend_filters,
          j.tag_filters,
          j.resume_keyword_filters,
          j.ai_filter_config,
          j.sourcing_customization,
          case when j.followup_image is null then null else j.followup_image - 'storedPath' end as followup_image,
          j.sync_metadata,
          j.last_synced_at,
          count(jc.id)::int as candidate_count,
          count(*) filter (where jc.lifecycle_status = 'greeted')::int as greeted_count,
          count(*) filter (where jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded'))::int as responded_count,
          count(*) filter (where jc.resume_state = 'downloaded')::int as resume_downloaded_count
        from jobs j
        left join job_candidates jc on jc.job_id = j.id
        where j.boss_encrypt_job_id = $1
        group by j.id
        limit 1
      `,
      [bossEncryptJobId]
    );

    return result.rows[0] || null;
  }

  async upsertJobsBatch({ runId, eventId, sequence, occurredAt, jobs = [], hrAccountId }) {
    if (this.isSqlite) {
      return this.#upsertJobsBatchSqlite({ runId, eventId, sequence, occurredAt, jobs });
    }

    const syncedAt = occurredAt || new Date().toISOString();

    let resolvedHrAccountId = hrAccountId || null;
    if (!resolvedHrAccountId && runId) {
      resolvedHrAccountId = await this._resolveHrAccountIdFromRun(runId);
    }

    for (const job of jobs) {
      const metadata = job.metadata || {};
      const resolvedJobKey = resolveJobKey(job);
      await this.pool.query(
        `
          insert into jobs (
            job_key,
            boss_encrypt_job_id,
            job_name,
            city,
            salary,
            status,
            source,
            jd_text,
            sync_metadata,
            last_synced_at,
            hr_account_id
          )
          values ($1, $2, $3, $4, $5, $6, 'boss', $7, coalesce($8, '{}'::jsonb), $9, $10)
          on conflict (boss_encrypt_job_id) do update
          set boss_encrypt_job_id = excluded.boss_encrypt_job_id,
              job_key = excluded.job_key,
              job_name = excluded.job_name,
              city = excluded.city,
              salary = excluded.salary,
              status = excluded.status,
              source = excluded.source,
              jd_text = excluded.jd_text,
              sync_metadata = excluded.sync_metadata,
              last_synced_at = excluded.last_synced_at,
              hr_account_id = case
                when jobs.hr_account_id is null then excluded.hr_account_id
                when exists (select 1 from hr_accounts where id = jobs.hr_account_id and status = 'active') then jobs.hr_account_id
                else excluded.hr_account_id
              end,
              updated_at = now()
          returning id
        `,
        [
          resolvedJobKey,
          job.encryptJobId || job.bossEncryptJobId || null,
          job.jobName,
          job.city || null,
          job.salary || null,
          job.status || 'open',
          job.jdText || job.jd_text || null,
          metadata,
          syncedAt,
          resolvedHrAccountId || null
        ]
      );
    }

    if (runId && this.agentService) {
      await this.agentService.recordRunEvent({
        runId,
        eventId: eventId || `jobs-batch:${runId}:${syncedAt}`,
        sequence,
        occurredAt: syncedAt,
        eventType: 'jobs_batch_synced',
        stage: 'sync',
        message: `synced ${jobs.length} jobs to local database`,
        payload: { syncedCount: jobs.length }
      });
    }

    return {
      ok: true,
      syncedCount: jobs.length,
      syncedAt
    };
  }

  async updateJobCustomRequirement(bossEncryptJobId, customRequirement) {
    if (this.isSqlite) {
      return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'custom_requirement', normalizeCustomRequirement(customRequirement));
    }

    const normalizedRequirement = normalizeCustomRequirement(customRequirement);
    const result = await this.pool.query(
      `
        update jobs
        set custom_requirement = $2,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          status,
          jd_text,
          custom_requirement,
          enterprise_knowledge,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, normalizedRequirement]
    );

    return result.rows[0] || null;
  }

  async updateJobRecommendFilters(bossEncryptJobId, recommendFilters) {
    if (this.isSqlite) {
      const normalized = recommendFilters && typeof recommendFilters === 'object'
        ? JSON.stringify(recommendFilters)
        : null;
      return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'recommend_filters', normalized);
    }

    const normalized = recommendFilters && typeof recommendFilters === 'object'
      ? recommendFilters
      : null;
    const result = await this.pool.query(
      `
        update jobs
        set recommend_filters = $2,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          status,
          jd_text,
          custom_requirement,
          enterprise_knowledge,
          recommend_filters,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, normalized ? JSON.stringify(normalized) : null]
    );

    return result.rows[0] || null;
  }

  async updateJobSourcingCustomization(bossEncryptJobId, customization) {
    if (this.isSqlite) {
      const normalized = sanitizeSourcingCustomization(customization);
      return this.#updateJobTextFieldSqlite(
        bossEncryptJobId,
        'sourcing_customization',
        normalized ? JSON.stringify(normalized) : null
      );
    }

    const normalized = sanitizeSourcingCustomization(customization);
    const result = await this.pool.query(
      `
        update jobs
        set sourcing_customization = $2,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          status,
          jd_text,
          custom_requirement,
          enterprise_knowledge,
          reply_rule_prompt,
          recommend_filters,
          tag_filters,
          resume_keyword_filters,
          ai_filter_config,
          sourcing_customization,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, normalized ? JSON.stringify(normalized) : null]
    );

    return result.rows[0] || null;
  }

  async updateJobReplyRulePrompt(bossEncryptJobId, replyRulePrompt) {
    if (this.isSqlite) {
      return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'reply_rule_prompt', normalizeCustomRequirement(replyRulePrompt));
    }

    const normalized = normalizeCustomRequirement(replyRulePrompt);
    const result = await this.pool.query(
      `
        update jobs
        set reply_rule_prompt = $2,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          status,
          jd_text,
          custom_requirement,
          enterprise_knowledge,
          reply_rule_prompt,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, normalized]
    );

    return result.rows[0] || null;
  }

  async updateJobEnterpriseKnowledge(bossEncryptJobId, enterpriseKnowledge) {
    if (this.isSqlite) {
      return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'enterprise_knowledge', normalizeCustomRequirement(enterpriseKnowledge));
    }

    const normalized = normalizeCustomRequirement(enterpriseKnowledge);
    const result = await this.pool.query(
      `
        update jobs
        set enterprise_knowledge = $2,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          status,
          jd_text,
          custom_requirement,
          enterprise_knowledge,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, normalized]
    );

    return result.rows[0] || null;
  }

  async getFollowupImage(bossEncryptJobId) {
    if (this.isSqlite) {
      const result = await this.pool.query(
        `
          select
            j.id,
            j.job_key,
            j.boss_encrypt_job_id,
            null as hr_account_id,
            null as department_id,
            j.followup_image
          from jobs j
          where j.boss_encrypt_job_id = $1
          limit 1
        `,
        [bossEncryptJobId]
      );
      const row = result.rows[0] || null;
      if (row) row.followup_image = parseSqliteFollowupImage(row.followup_image);
      return row;
    }

    const result = await this.pool.query(
      `
        select
          j.id,
          j.job_key,
          j.boss_encrypt_job_id,
          j.hr_account_id,
          ha.department_id,
          j.followup_image
        from jobs j
        left join hr_accounts ha on ha.id = j.hr_account_id
        where j.boss_encrypt_job_id = $1
        limit 1
      `,
      [bossEncryptJobId]
    );
    return result.rows[0] || null;
  }

  async setFollowupImage(bossEncryptJobId, metadata) {
    if (this.isSqlite) {
      const row = await this.#updateJobTextFieldSqlite(
        bossEncryptJobId,
        'followup_image',
        metadata ? JSON.stringify(metadata) : null
      );
      if (row) row.followup_image = parseSqliteFollowupImage(row.followup_image);
      return row;
    }

    const result = await this.pool.query(
      `
        update jobs
        set followup_image = $2::jsonb,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          hr_account_id,
          followup_image
      `,
      [bossEncryptJobId, JSON.stringify(metadata || null)]
    );
    return result.rows[0] || null;
  }

  async clearFollowupImage(bossEncryptJobId) {
    if (this.isSqlite) {
      const row = await this.#updateJobTextFieldSqlite(bossEncryptJobId, 'followup_image', null);
      if (row) row.followup_image = parseSqliteFollowupImage(row.followup_image);
      return row;
    }

    const result = await this.pool.query(
      `
        update jobs
        set followup_image = null,
            updated_at = now()
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          hr_account_id,
          followup_image
      `,
      [bossEncryptJobId]
    );
    return result.rows[0] || null;
  }

  async triggerSync({ hrAccountId } = {}) {
    if (!this.agentService) {
      throw new Error('agent_service_not_configured');
    }

    return {
      ok: true,
      ...(await this.#startSyncRun({ hrAccountId }))
    };
  }

  async #startSyncRun({ hrAccountId } = {}) {
    const timestamp = new Date().toISOString();
    const runKey = `sync_jobs:__all__:${timestamp}`;
    const run = await this.agentService.createRun({
      runKey,
      jobKey: null,
      mode: 'sync_jobs',
      hrAccountId
    });

    await this.agentService.recordRunEvent({
      runId: run.id,
      eventId: `job-sync:start:${run.id}`,
      occurredAt: timestamp,
      eventType: 'job_sync_requested',
      stage: 'bootstrap',
      message: 'job sync requested',
      payload: { scope: 'all_jobs' }
    });

    await this.pool.query(
      `
        update sourcing_runs
        set status = 'running',
            started_at = $2,
            updated_at = ${sqlNow(this.isSqlite)}
        where id = $1
      `,
      [run.id, timestamp]
    );

    this.#executeSyncRun({ runId: run.id }).catch((err) => {
      console.error(`[job-service] executeSyncRun failed for run ${run.id}:`, err);
    });

    return {
      runId: run.id,
      runKey: run.runKey,
      status: 'running',
      message: '职位同步任务已触发'
    };
  }

  async #executeSyncRun({ runId }) {
    try {
      const syncResult = await this.agentService.runNanobotForJobSync({ runId });
      const runStatus = await this.agentService.getRunStatus?.(runId);
      if (isTerminalRunStatus(runStatus)) {
        return;
      }
      const hasPersistedJobs = await this.#hasJobsBatchSynced(runId);
      if (!hasPersistedJobs) {
        const fromOutput = detectJobsBatchSyncedFromOutput(syncResult);
        if (fromOutput) {
          console.warn(`[job-service] run ${runId}: no persisted jobs_batch_synced event found, but stdout suggests sync occurred — treating as success (unreliable)`);
        } else {
          throw new Error('job_sync_not_persisted');
        }
      }
      await this.agentService.completeRun({
        runId,
        eventId: `job-sync:complete:${runId}`,
        occurredAt: new Date().toISOString(),
        payload: { scope: 'all_jobs' }
      });
    } catch (error) {
      try {
        const runStatus = await this.agentService.getRunStatus?.(runId);
        if (isTerminalRunStatus(runStatus)) {
          return;
        }
        await this.agentService.failRun({
          runId,
          eventId: `job-sync:failed:${runId}`,
          occurredAt: new Date().toISOString(),
          message: error.message,
          payload: { scope: 'all_jobs' }
        });
      } catch (failError) {
        console.error('job sync failure recording failed', failError);
      }
    }
  }

  async #hasJobsBatchSynced(runId) {
    const result = await this.pool.query(
      `
        select id
        from sourcing_run_events
        where run_id = $1
          and event_type = 'jobs_batch_synced'
        order by id desc
        limit 1
      `,
      [runId]
    );

    return Boolean(result.rows[0]);
  }

  async #listJobsSqlite() {
    const result = await this.pool.query(`
      select
        j.id,
        j.job_key,
        j.boss_encrypt_job_id,
        j.job_name,
        j.city,
        j.salary,
        j.status,
        j.custom_requirement,
        j.enterprise_knowledge,
        j.reply_rule_prompt,
        j.recommend_filters,
        case
          when j.followup_image is null then null
          else json_remove(j.followup_image, '$.storedPath')
        end as followup_image,
        j.last_synced_at,
        count(jc.id) as candidate_count,
        sum(case when jc.lifecycle_status = 'greeted' then 1 else 0 end) as greeted_count,
        sum(case when jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded') then 1 else 0 end) as responded_count,
        sum(case when jc.resume_state = 'downloaded' then 1 else 0 end) as resume_downloaded_count
      from jobs j
      left join job_candidates jc on jc.job_id = j.id
      group by j.id
      order by j.updated_at desc, j.id desc
    `);

    return result.rows.map(normalizeSqliteJobCounts);
  }

  async #getJobDetailSqlite(bossEncryptJobId) {
    const result = await this.pool.query(
      `
        select
          j.id,
          j.job_key,
          j.boss_encrypt_job_id,
          j.job_name,
          j.city,
          j.salary,
          j.status,
          j.jd_text,
          null as hr_account_id,
          j.custom_requirement,
          j.enterprise_knowledge,
          j.reply_rule_prompt,
          j.recommend_filters,
          j.tag_filters,
          j.resume_keyword_filters,
          j.ai_filter_config,
          j.sourcing_customization,
          case
            when j.followup_image is null then null
            else json_remove(j.followup_image, '$.storedPath')
          end as followup_image,
          j.sync_metadata,
          j.last_synced_at,
          count(jc.id) as candidate_count,
          sum(case when jc.lifecycle_status = 'greeted' then 1 else 0 end) as greeted_count,
          sum(case when jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded') then 1 else 0 end) as responded_count,
          sum(case when jc.resume_state = 'downloaded' then 1 else 0 end) as resume_downloaded_count
        from jobs j
        left join job_candidates jc on jc.job_id = j.id
        where j.boss_encrypt_job_id = $1
        group by j.id
        limit 1
      `,
      [bossEncryptJobId]
    );

    const row = result.rows[0];
    return row ? normalizeSqliteJobCounts(row) : null;
  }

  async #upsertJobsBatchSqlite({ runId, eventId, sequence, occurredAt, jobs = [] }) {
    const syncedAt = occurredAt || new Date().toISOString();

    for (const job of jobs) {
      const resolvedJobKey = resolveJobKey(job);
      await this.pool.query(
        `
          insert into jobs (
            job_key,
            boss_encrypt_job_id,
            job_name,
            city,
            salary,
            status,
            source,
            jd_text,
            sync_metadata,
            last_synced_at,
            updated_at
          )
          values ($1, $2, $3, $4, $5, $6, 'boss', $7, $8, $9, current_timestamp)
          on conflict (boss_encrypt_job_id) do update
          set job_key = excluded.job_key,
              job_name = excluded.job_name,
              city = excluded.city,
              salary = excluded.salary,
              status = excluded.status,
              source = excluded.source,
              jd_text = excluded.jd_text,
              sync_metadata = excluded.sync_metadata,
              last_synced_at = excluded.last_synced_at,
              updated_at = current_timestamp
        `,
        [
          resolvedJobKey,
          job.encryptJobId || job.bossEncryptJobId || null,
          job.jobName,
          job.city || null,
          job.salary || null,
          job.status || 'open',
          job.jdText || job.jd_text || null,
          job.metadata || {},
          syncedAt
        ]
      );
    }

    if (runId && this.agentService) {
      await this.agentService.recordRunEvent({
        runId,
        eventId: eventId || `jobs-batch:${runId}:${syncedAt}`,
        sequence,
        occurredAt: syncedAt,
        eventType: 'jobs_batch_synced',
        stage: 'sync',
        message: `synced ${jobs.length} jobs to local database`,
        payload: { syncedCount: jobs.length }
      });
    }

    return {
      ok: true,
      syncedCount: jobs.length,
      syncedAt
    };
  }

  async #updateJobTextFieldSqlite(bossEncryptJobId, fieldName, value) {
    if (!SQLITE_JOB_UPDATE_FIELDS.has(fieldName)) {
      throw new Error(`unsupported_sqlite_job_field:${fieldName}`);
    }
    const result = await this.pool.query(
      `
        update jobs
        set ${fieldName} = $2,
            updated_at = current_timestamp
        where boss_encrypt_job_id = $1
        returning
          id,
          job_key,
          boss_encrypt_job_id,
          job_name,
          city,
          salary,
          status,
          jd_text,
          custom_requirement,
          enterprise_knowledge,
          reply_rule_prompt,
          recommend_filters,
          tag_filters,
          resume_keyword_filters,
          ai_filter_config,
          sourcing_customization,
          followup_image,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, value]
    );

    return result.rows[0] || null;
  }

  async _resolveHrAccountIdFromRun(runId) {
    if (!runId) return null;
    try {
      const result = await this.pool.query(
        'select hr_account_id from sourcing_runs where id = $1 limit 1',
        [runId]
      );
      if (result.rows[0]?.hr_account_id) return result.rows[0].hr_account_id;
      const fallback = await this.pool.query(
        'select id from hr_accounts where status = $1 order by id limit 1',
        ['active']
      );
      return fallback.rows[0]?.id || null;
    } catch (_) {
      return null;
    }
  }
}

function detectJobsBatchSyncedFromOutput(syncResult) {
  const combinedOutput = [syncResult?.stdout, syncResult?.stderr]
    .filter(Boolean)
    .join('\n');

  if (!combinedOutput) {
    return false;
  }

  return /jobs_batch_synced/.test(combinedOutput);
}

function isTerminalRunStatus(status) {
  return status === 'completed' || status === 'failed';
}

const SQLITE_JOB_UPDATE_FIELDS = new Set([
  'custom_requirement',
  'enterprise_knowledge',
  'reply_rule_prompt',
  'recommend_filters',
  'sourcing_customization',
  'followup_image'
]);

function normalizeSqliteJobCounts(row) {
  return {
    ...row,
    candidate_count: Number(row.candidate_count || 0),
    greeted_count: Number(row.greeted_count || 0),
    responded_count: Number(row.responded_count || 0),
    resume_downloaded_count: Number(row.resume_downloaded_count || 0)
  };
}

function resolveJobKey(job) {
  const jobName = String(job.jobName || '').trim();
  const rawJobKey = String(job.jobKey || '').trim();
  const encryptJobId = String(job.encryptJobId || job.bossEncryptJobId || '').trim();

  if (!encryptJobId) {
    throw new Error('boss_encrypt_job_id_missing');
  }

  if (rawJobKey) {
    return rawJobKey;
  }

  if (!jobName) {
    throw new Error('job_identity_incomplete');
  }

  return `${jobName}_${encryptJobId.slice(0, 8)}`;
}

module.exports = {
  JobService
};

function normalizeCustomRequirement(value) {
  if (value === null || value === undefined) {
    return null;
  }

  const normalized = String(value).trim();
  return normalized || null;
}

// SQLite 的 followup_image 列是 text JSON;路由层(publicImageMetadata / storedPath /
// 旧图清理)都按对象消费,所以 sqlite 分支返回前统一 parse,与 Postgres jsonb 行为对齐。
function parseSqliteFollowupImage(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

const SOURCING_INTERACTION_TYPES_ALLOWED = new Set([
  'request_resume',
  'exchange_phone',
  'exchange_wechat'
]);

// 自动发图触发条件:与候选人交换到哪类信息后发送跟进图片(多选)。
// 缺省(未配置)时 followup-loop 沿用历史行为 phone/wechat。
const FOLLOWUP_IMAGE_SEND_TRIGGERS_ALLOWED = new Set(['resume', 'phone', 'wechat']);

// 边界值与前端 schedule modal 对齐：min/max 校验在那边做了，service 层只保留
// 数值合理性兜底，避免脏数据穿到 followup-loop 里把 BOSS 端弄崩。
const SOURCING_RECHAT_SCAN_DAYS_MIN = 1;
const SOURCING_RECHAT_SCAN_DAYS_MAX = 30;
const SOURCING_RECHAT_LIMIT_MIN = 1;
const SOURCING_RECHAT_LIMIT_MAX = 10;

function sanitizeSourcingCustomization(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  if (Array.isArray(value.interactionTypes)) {
    const seen = new Set();
    const types = [];
    for (const t of value.interactionTypes) {
      if (SOURCING_INTERACTION_TYPES_ALLOWED.has(t) && !seen.has(t)) {
        seen.add(t);
        types.push(t);
      }
    }
    if (types.length) out.interactionTypes = types;
  }
  const scan = Number(value.rechatMaxScanDays);
  if (Number.isFinite(scan) && scan >= SOURCING_RECHAT_SCAN_DAYS_MIN && scan <= SOURCING_RECHAT_SCAN_DAYS_MAX) {
    out.rechatMaxScanDays = Math.round(scan);
  }
  const limit = Number(value.rechatConsecutiveOutboundLimit);
  if (Number.isFinite(limit) && limit >= SOURCING_RECHAT_LIMIT_MIN && limit <= SOURCING_RECHAT_LIMIT_MAX) {
    out.rechatConsecutiveOutboundLimit = Math.round(limit);
  }
  if (Array.isArray(value.followupImageSendTriggers)) {
    const seenTriggers = new Set();
    const triggers = [];
    for (const t of value.followupImageSendTriggers) {
      if (FOLLOWUP_IMAGE_SEND_TRIGGERS_ALLOWED.has(t) && !seenTriggers.has(t)) {
        seenTriggers.add(t);
        triggers.push(t);
      }
    }
    // 空数组也保留:表示用户显式取消所有触发条件(关闭自动发图)。
    out.followupImageSendTriggers = triggers;
  }
  return Object.keys(out).length ? out : null;
}
