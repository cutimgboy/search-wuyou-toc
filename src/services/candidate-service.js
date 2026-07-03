const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');
const {
  LAST_ACTIVITY_SQLITE_EXPR,
  sqliteDateTimeExpr,
  sqliteShanghaiDateExpr
} = require('./toc-automation/helpers');

const LAST_ACTIVITY_SQL_EXPR = `case
  when jc.last_inbound_at is not null
    and jc.last_outbound_at is not null
    then case
      when jc.last_inbound_at >= jc.last_outbound_at then jc.last_inbound_at
      else jc.last_outbound_at
    end
  when jc.last_inbound_at is not null then jc.last_inbound_at
  when jc.last_outbound_at is not null then jc.last_outbound_at
  else jc.updated_at
end`;

class CandidateService {
  constructor({ pool }) {
    this.pool = pool;
  }

  // ToC 下 hrAccountId 形参承载 bossAccountId;bossAccountId 由路由层解析后透传,缺省回退默认账号 1。
  #resolveBossAccountId(bossAccountId) {
    const n = Number(bossAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  async listCandidates({ jobKey, status, resumeState, phoneState, wechatState, keyword, dateField, dateFrom, dateTo, page = 1, pageSize = 20, hrAccountId, departmentId, includeHrName, bossAccountId } = {}) {
    return this.#listCandidatesSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, page, pageSize,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async getDailyReportStats({ date, hrAccountId, departmentId, bossAccountId } = {}) {
    const reportDate = normalizeDateOnly(date);
    return this.#getDailyReportStatsSqlite({
      date: reportDate,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async #getDailyReportStatsSqlite({ date, bossAccountId }) {
    const result = await this.pool.query(
      `
        select
          -- 「已替你打招呼 X 人」对齐 BOSS 沟通权益口径:
          -- 1) 按行数计:BOSS 按(岗位,牛人)各扣一次权益(客户实测:同一牛人跨两岗位
          --    打招呼扣 2 次),而 job_candidates 对 (job_id, person_id) 唯一、greet_sent
          --    每 (job, 牛人) 至多一行,故 count(*) 正好等于 BOSS 扣费次数,不做人级去重;
          -- 2) 排除 confidence='low' 的弱证据招呼(仅凭"弹窗消失"推断成功的那类),
          --    它们在 BOSS 侧多半没扣权益;存量行无 confidence 字段视为 high 照常统计。
          -- 注意:配额账本 ledgerGreetCountForJob/Plan 仍按全量行数控量(保守,宁停早勿超发)。
          (select count(*)
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
           where ca.action_type = 'greet_sent'
             and coalesce(json_extract(ca.payload, '$.confidence'), 'high') <> 'low'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('ca.created_at')} = date($1)) as greeted,
          (select count(*)
           from candidate_attachments cat
           join job_candidates jc on jc.id = cat.job_candidate_id
           join jobs j on j.id = jc.job_id
           where cat.status = 'downloaded'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('cat.downloaded_at')} = date($1)) as resumes,
          (select count(*)
           from job_candidates jc
           join jobs j on j.id = jc.job_id
           where j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('jc.created_at')} = date($1)) as new_candidates,
          (select count(*)
           from job_candidates jc
           join jobs j on j.id = jc.job_id
           where j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('jc.created_at')} = date($1)
             and jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')) as responded,
          (select count(*)
           from job_candidates jc
           join jobs j on j.id = jc.job_id
           where j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('jc.created_at')} = date($1)
             and jc.lifecycle_status not in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')) as needs_followup
      `,
      [date, bossAccountId]
    );

    return normalizeDailyReportStatsRow(date, result.rows[0] || {});
  }

  async getCandidateDetail(candidateId, { bossAccountId, hrAccountId } = {}) {
    return this.#getCandidateDetailSqlite(candidateId, await this.#resolveBossAccountId(bossAccountId ?? hrAccountId));
  }

  async listCandidateIds({
    jobKey, status, resumeState, phoneState, wechatState, keyword,
    dateField, dateFrom, dateTo, hrAccountId, departmentId, bossAccountId
  } = {}) {
    const result = await this.#listCandidatesSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, page: 1, pageSize: 100,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
    const ids = result.items.map((row) => Number(row.id));
    return { ids, total: result.pagination.total };
  }

  async listCandidatesForExport({
    candidateIds,
    hrAccountId,
    departmentId,
    includeHrName = false,
    bossAccountId
  } = {}) {
    return this.#listCandidatesForExportSqlite({
      candidateIds,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async #listCandidatesForExportSqlite({ candidateIds, bossAccountId } = {}) {
    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    const placeholders = normalizedCandidateIds.map((_, index) => `$${index + 1}`).join(', ');
    const orderCase = normalizedCandidateIds
      .map((_, index) => `when $${index + 1} then ${index}`)
      .join(' ');
    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          p.city,
          p.phone,
          p.wechat,
          p.phone_collected_at,
          p.wechat_collected_at,
          p.education,
          p.experience,
          p.school,
          p.profile_metadata,
          json_extract(p.profile_metadata, '$.age') as age,
          json_extract(p.profile_metadata, '$.sourceProfile.gender') as gender,
          jc.lifecycle_status,
          jc.guard_status,
          jc.resume_state,
          jc.resume_request_count,
          jc.last_resume_requested_at,
          jc.last_inbound_at,
          jc.last_outbound_at,
          jc.resume_path,
          jc.resume_received_at,
          jc.notes,
          jc.workflow_metadata,
          jc.created_at,
          jc.candidate_source_type,
          jc.candidate_source_basis,
          ${LAST_ACTIVITY_SQLITE_EXPR} as last_activity_at,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        where jc.id in (${placeholders})
          and j.boss_account_id = $${normalizedCandidateIds.length + 1}
        order by case jc.id ${orderCase} else ${normalizedCandidateIds.length} end
      `,
      [...normalizedCandidateIds, bossAccountId]
    );

    return result.rows;
  }

  async listResumeBundleCandidates({ candidateIds, hrAccountId, departmentId, bossAccountId } = {}) {
    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    return this.#listResumeBundleCandidatesSqlite({
      candidateIds: normalizedCandidateIds,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async #listResumeBundleCandidatesSqlite({ candidateIds, bossAccountId } = {}) {
    const values = candidateIds.slice();
    const placeholders = candidateIds.map((_, index) => `$${index + 1}`);
    const conditions = [`jc.id in (${placeholders.join(', ')})`];

    values.push(bossAccountId);
    conditions.push(`j.boss_account_id = $${values.length}`);
    // 先存后判会保留不合适候选人的本地简历留档；批量下载这个 PII 出口仍需按 guard_status 排除。
    conditions.push(`jc.guard_status <> 'unsuitable'`);

    const orderCase = candidateIds
      .map((candidateId, index) => `when ${Number(candidateId)} then ${index}`)
      .join(' ');

    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          jc.resume_downloaded_at,
          coalesce(
            jc.resume_path,
            (
              select ca.stored_path
              from candidate_attachments ca
              where ca.job_candidate_id = jc.id
                and ca.status = 'downloaded'
                and ca.stored_path is not null
                and ca.stored_path <> ''
              order by ca.downloaded_at desc, ca.id desc
              limit 1
            )
          ) as resume_path
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        where ${conditions.join(' and ')}
        order by case jc.id ${orderCase} else ${candidateIds.length} end
      `,
      values
    );

    return result.rows;
  }

  async #listCandidatesSqlite({
    jobKey, status, resumeState, phoneState, wechatState, keyword,
    dateField, dateFrom, dateTo, page = 1, pageSize = 20, bossAccountId
  } = {}) {
    const normalizedPage = Math.max(Number(page) || 1, 1);
    const normalizedPageSize = Math.min(Math.max(Number(pageSize) || 20, 1), 100);
    const offset = (normalizedPage - 1) * normalizedPageSize;
    const { values, whereClause } = buildCandidateListWhereSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, bossAccountId
    });

    const countResult = await this.pool.query(
      `
        select count(*) as total
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        ${whereClause}
      `,
      values
    );

    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          p.city,
          p.phone,
          p.wechat,
          p.education,
          p.experience,
          p.school,
          p.profile_metadata,
          json_extract(p.profile_metadata, '$.age') as age,
          jc.lifecycle_status,
          jc.guard_status,
          jc.resume_state,
          jc.resume_request_count,
          jc.id as candidate_id,
          jc.last_resume_requested_at,
          jc.last_inbound_at,
          jc.last_outbound_at,
          jc.resume_path,
          jc.resume_received_at,
          jc.notes,
          jc.workflow_metadata,
          jc.created_at,
          jc.candidate_source_type,
          jc.candidate_source_basis,
          ${LAST_ACTIVITY_SQLITE_EXPR} as last_activity_at,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        ${whereClause}
        order by ${sqliteDateTimeExpr(LAST_ACTIVITY_SQLITE_EXPR)} desc, jc.id desc
        limit $${values.length + 1}
        offset $${values.length + 2}
      `,
      [...values, normalizedPageSize, offset]
    );

    const total = Number(countResult.rows[0]?.total || 0);
    return {
      items: result.rows,
      pagination: {
        page: normalizedPage,
        pageSize: normalizedPageSize,
        total,
        totalPages: total ? Math.ceil(total / normalizedPageSize) : 0
      }
    };
  }

  async #getCandidateDetailSqlite(candidateId, bossAccountId) {
    const candidateResult = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          p.city,
          p.phone,
          p.wechat,
          p.education,
          p.experience,
          p.school,
          p.profile_metadata,
          jc.lifecycle_status,
          jc.guard_status,
          jc.resume_state,
          jc.resume_request_count,
          jc.last_resume_requested_at,
          jc.last_inbound_at,
          jc.last_outbound_at,
          jc.resume_received_at,
          jc.resume_downloaded_at,
          jc.resume_path,
          jc.next_followup_after,
          jc.notes,
          jc.workflow_metadata,
          j.boss_account_id as hr_account_id,
          jc.candidate_source_type,
          jc.candidate_source_basis,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        where jc.id = $1
          and j.boss_account_id = $2
        limit 1
      `,
      [candidateId, bossAccountId]
    );

    const item = candidateResult.rows[0];
    if (!item) {
      return null;
    }

    const [messagesResult, actionsResult, attachmentsResult, relatedJobsResult] = await Promise.all([
      this.pool.query(
        `
          select
            id,
            direction,
            message_type,
            content_text,
            sent_at
          from candidate_messages
          where job_candidate_id = $1
          order by sent_at is null, sent_at desc, id desc
        `,
        [candidateId]
      ),
      this.pool.query(
        `
          select
            id,
            action_type,
            payload,
            created_at
          from candidate_actions
          where job_candidate_id = $1
          order by created_at desc, id desc
        `,
        [candidateId]
      ),
      this.pool.query(
        `
          select
            id,
            file_name,
            mime_type,
            file_size,
            sha256,
            stored_path,
            status,
            downloaded_at,
            created_at
          from candidate_attachments
          where job_candidate_id = $1
          order by created_at desc, id desc
        `,
        [candidateId]
      ),
      this.pool.query(
        `
          select
            other.id,
            jobs.job_key,
            jobs.job_name,
            other.lifecycle_status,
            other.resume_state,
            other.updated_at
          from job_candidates current_candidate
          join job_candidates other on other.person_id = current_candidate.person_id and other.id <> current_candidate.id
          join jobs on jobs.id = other.job_id
          where current_candidate.id = $1
          order by other.updated_at desc, other.id desc
        `,
        [candidateId]
      )
    ]);

    return {
      ...item,
      messages: messagesResult.rows,
      actions: actionsResult.rows,
      attachments: attachmentsResult.rows,
      relatedJobs: relatedJobsResult.rows
    };
  }
}

function addContactStateCondition(conditions, valueColumn, collectedAtColumn, state) {
  if (state === 'collected') {
    conditions.push(`(nullif(btrim(${valueColumn}), '') is not null or ${collectedAtColumn} is not null)`);
  } else if (state === 'not_collected') {
    conditions.push(`(nullif(btrim(${valueColumn}), '') is null and ${collectedAtColumn} is null)`);
  }
}

function buildCandidateListWhere({
  jobKey, status, resumeState, phoneState, wechatState, keyword,
  dateField, dateFrom, dateTo, hrAccountId, departmentId
} = {}) {
  const values = [];
  const conditions = [];

  if (jobKey) {
    values.push(jobKey);
    conditions.push(`j.job_key = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`jc.lifecycle_status = $${values.length}`);
  }
  if (resumeState) {
    values.push(resumeState);
    conditions.push(`jc.resume_state = $${values.length}`);
  }
  addContactStateCondition(conditions, 'p.phone', 'p.phone_collected_at', phoneState);
  addContactStateCondition(conditions, 'p.wechat', 'p.wechat_collected_at', wechatState);
  if (keyword) {
    values.push(`%${keyword.trim()}%`);
    conditions.push(`(
      coalesce(p.name, '') ilike $${values.length}
      or p.boss_encrypt_geek_id ilike $${values.length}
      or coalesce(j.job_name, '') ilike $${values.length}
    )`);
  }
  if (hrAccountId) {
    values.push(hrAccountId);
    conditions.push(`jc.hr_account_id = $${values.length}`);
  } else if (departmentId) {
    values.push(departmentId);
    conditions.push(`jc.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`);
  }
  if (dateFrom || dateTo) {
    const dateExpressions = {
      created_at: 'jc.created_at',
      resume_received_at: 'jc.resume_received_at'
    };
    const dateExpr = dateExpressions[dateField] || LAST_ACTIVITY_SQL_EXPR;
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`${dateExpr} >= $${values.length}::date`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`${dateExpr} < ($${values.length}::date + interval '1 day')`);
    }
  }

  const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
  return { values, conditions, whereClause };
}

function buildCandidateListWhereSqlite({
  jobKey, status, resumeState, phoneState, wechatState, keyword,
  dateField, dateFrom, dateTo, bossAccountId
} = {}) {
  const values = [];
  const conditions = [];

  if (bossAccountId != null) {
    values.push(bossAccountId);
    conditions.push(`j.boss_account_id = $${values.length}`);
  }
  if (jobKey) {
    values.push(jobKey);
    conditions.push(`j.job_key = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`jc.lifecycle_status = $${values.length}`);
  }
  if (resumeState) {
    values.push(resumeState);
    conditions.push(`jc.resume_state = $${values.length}`);
  }
  addContactStateConditionSqlite(conditions, 'p.phone', 'p.phone_collected_at', phoneState);
  addContactStateConditionSqlite(conditions, 'p.wechat', 'p.wechat_collected_at', wechatState);
  if (keyword) {
    values.push(`%${String(keyword).trim().toLowerCase()}%`);
    conditions.push(`(
      lower(coalesce(p.name, '')) like $${values.length}
      or lower(p.boss_encrypt_geek_id) like $${values.length}
      or lower(coalesce(j.job_name, '')) like $${values.length}
    )`);
  }
  if (dateFrom || dateTo) {
    const dateExpressions = {
      created_at: 'jc.created_at',
      resume_received_at: 'jc.resume_received_at'
    };
    const dateExpr = dateExpressions[dateField] || LAST_ACTIVITY_SQLITE_EXPR;
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`${sqliteShanghaiDateExpr(dateExpr)} >= date($${values.length})`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`${sqliteShanghaiDateExpr(dateExpr)} <= date($${values.length})`);
    }
  }

  const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
  return { values, conditions, whereClause };
}

function addContactStateConditionSqlite(conditions, valueColumn, collectedAtColumn, state) {
  if (state === 'collected') {
    conditions.push(`(nullif(trim(${valueColumn}), '') is not null or ${collectedAtColumn} is not null)`);
  } else if (state === 'not_collected') {
    conditions.push(`(nullif(trim(${valueColumn}), '') is null and ${collectedAtColumn} is null)`);
  }
}

function normalizeDateOnly(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return formatLocalDate(new Date());
  return formatLocalDate(d);
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function normalizeDailyReportStatsRow(date, row) {
  return {
    date,
    greeted: Number(row.greeted || 0),
    resumes: Number(row.resumes || 0),
    newCandidates: Number(row.new_candidates || row.newCandidates || 0),
    responded: Number(row.responded || 0),
    needsFollowup: Number(row.needs_followup || row.needsFollowup || 0)
  };
}

module.exports = {
  CandidateService
};
