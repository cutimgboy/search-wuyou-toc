const { isSqlitePool } = require('../db/sqlite-pool');

class CandidateService {
  constructor({ pool }) {
    this.pool = pool;
    this.isSqlite = isSqlitePool(pool);
  }

  async listCandidates({ jobKey, status, resumeState, phoneState, wechatState, keyword, dateField, dateFrom, dateTo, page = 1, pageSize = 20, hrAccountId, departmentId, includeHrName } = {}) {
    if (this.isSqlite) {
      return this.#listCandidatesSqlite({
        jobKey, status, resumeState, phoneState, wechatState, keyword,
        dateField, dateFrom, dateTo, page, pageSize
      });
    }

    const normalizedPage = Math.max(Number(page) || 1, 1);
    const normalizedPageSize = Math.min(Math.max(Number(pageSize) || 20, 1), 100);
    const offset = (normalizedPage - 1) * normalizedPageSize;

    const { values, whereClause } = buildCandidateListWhere({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, hrAccountId, departmentId
    });

    const countResult = await this.pool.query(
      `
        select count(*)::int as total
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        ${whereClause}
      `,
      values
    );

    const hrJoin = includeHrName ? 'left join hr_accounts ha on ha.id = jc.hr_account_id' : '';
    const hrSelect = includeHrName ? ', ha.name as hr_name' : '';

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
          p.profile_metadata->>'age' as age,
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
          coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) as last_activity_at,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
          ${hrSelect}
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        ${hrJoin}
        ${whereClause}
        order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
        limit $${values.length + 1}
        offset $${values.length + 2}
      `,
      [...values, normalizedPageSize, offset]
    );

    const total = countResult.rows[0]?.total || 0;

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

  async getDailyReportStats({ date, hrAccountId, departmentId } = {}) {
    const reportDate = normalizeDateOnly(date);
    if (this.isSqlite) {
      return this.#getDailyReportStatsSqlite({ date: reportDate });
    }

    const values = [reportDate];
    const scopeConditions = [];
    if (hrAccountId) {
      values.push(hrAccountId);
      scopeConditions.push(`jc.hr_account_id = $${values.length}`);
    } else if (departmentId) {
      values.push(departmentId);
      scopeConditions.push(`jc.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`);
    }
    const scopeClause = scopeConditions.length ? `and ${scopeConditions.join(' and ')}` : '';

    const result = await this.pool.query(
      `
        select
          (select count(*)::int
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           where ca.action_type = 'greet_sent'
             and ca.created_at >= $1::date
             and ca.created_at < ($1::date + interval '1 day')
             ${scopeClause}) as greeted,
          (select count(*)::int
           from candidate_attachments cat
           join job_candidates jc on jc.id = cat.job_candidate_id
           where cat.status = 'downloaded'
             and cat.downloaded_at >= $1::date
             and cat.downloaded_at < ($1::date + interval '1 day')
             ${scopeClause}) as resumes,
          (select count(*)::int
           from job_candidates jc
           where jc.created_at >= $1::date
             and jc.created_at < ($1::date + interval '1 day')
             ${scopeClause}) as new_candidates,
          (select count(*)::int
           from job_candidates jc
           where jc.created_at >= $1::date
             and jc.created_at < ($1::date + interval '1 day')
             and jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')
             ${scopeClause}) as responded,
          (select count(*)::int
           from job_candidates jc
           where jc.created_at >= $1::date
             and jc.created_at < ($1::date + interval '1 day')
             and jc.lifecycle_status not in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')
             ${scopeClause}) as needs_followup
      `,
      values
    );

    return normalizeDailyReportStatsRow(reportDate, result.rows[0] || {});
  }

  async #getDailyReportStatsSqlite({ date }) {
    const result = await this.pool.query(
      `
        select
          (select count(*)
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           where ca.action_type = 'greet_sent'
             and date(ca.created_at) = date($1)) as greeted,
          (select count(*)
           from candidate_attachments cat
           join job_candidates jc on jc.id = cat.job_candidate_id
           where cat.status = 'downloaded'
             and date(cat.downloaded_at) = date($1)) as resumes,
          (select count(*)
           from job_candidates jc
           where date(jc.created_at) = date($1)) as new_candidates,
          (select count(*)
           from job_candidates jc
           where date(jc.created_at) = date($1)
             and jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')) as responded,
          (select count(*)
           from job_candidates jc
           where date(jc.created_at) = date($1)
             and jc.lifecycle_status not in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')) as needs_followup
      `,
      [date]
    );

    return normalizeDailyReportStatsRow(date, result.rows[0] || {});
  }

  async getCandidateDetail(candidateId) {
    if (this.isSqlite) {
      return this.#getCandidateDetailSqlite(candidateId);
    }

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
          jc.hr_account_id,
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
        limit 1
      `,
      [candidateId]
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
          order by sent_at desc nulls last, id desc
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

  async listCandidateIds({
    jobKey, status, resumeState, phoneState, wechatState, keyword,
    dateField, dateFrom, dateTo, hrAccountId, departmentId
  } = {}) {
    if (this.isSqlite) {
      const result = await this.#listCandidatesSqlite({
        jobKey, status, resumeState, phoneState, wechatState, keyword,
        dateField, dateFrom, dateTo, page: 1, pageSize: 100
      });
      const ids = result.items.map((row) => Number(row.id));
      return { ids, total: result.pagination.total };
    }

    const { values, whereClause } = buildCandidateListWhere({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, hrAccountId, departmentId
    });

    const result = await this.pool.query(
      `
        select jc.id
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        ${whereClause}
        order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
      `,
      values
    );

    const ids = result.rows.map((row) => Number(row.id));
    return { ids, total: ids.length };
  }

  async listCandidatesForExport({
    candidateIds,
    hrAccountId,
    departmentId,
    includeHrName = false
  } = {}) {
    if (this.isSqlite) {
      return this.#listCandidatesForExportSqlite({ candidateIds });
    }

    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    const values = [normalizedCandidateIds];
    const conditions = ['jc.id = any($1::int[])'];

    if (hrAccountId) {
      values.push(hrAccountId);
      conditions.push(`jc.hr_account_id = $${values.length}`);
    } else if (departmentId) {
      values.push(departmentId);
      conditions.push(`jc.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`);
    }

    const hrJoin = includeHrName ? 'left join hr_accounts ha on ha.id = jc.hr_account_id' : '';
    const hrSelect = includeHrName ? ', ha.name as hr_name' : '';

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
          p.profile_metadata->>'age' as age,
          p.profile_metadata->'sourceProfile'->>'gender' as gender,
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
          coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) as last_activity_at,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
          ${hrSelect}
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        ${hrJoin}
        where ${conditions.join(' and ')}
        order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
      `,
      values
    );

    return result.rows;
  }

  async #listCandidatesForExportSqlite({ candidateIds } = {}) {
    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    const placeholders = normalizedCandidateIds.map((_, index) => `$${index + 1}`).join(', ');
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
          coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) as last_activity_at,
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
        order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
      `,
      normalizedCandidateIds
    );

    return result.rows;
  }

  async listResumeBundleCandidates({ candidateIds, hrAccountId, departmentId } = {}) {
    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    if (this.isSqlite) {
      return this.#listResumeBundleCandidatesSqlite({
        candidateIds: normalizedCandidateIds,
        hrAccountId,
        departmentId
      });
    }

    const values = [normalizedCandidateIds];
    const conditions = ['jc.id = any($1::int[])'];

    if (hrAccountId) {
      values.push(hrAccountId);
      conditions.push(`jc.hr_account_id = $${values.length}`);
    } else if (departmentId) {
      values.push(departmentId);
      conditions.push(`jc.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`);
    }

    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          jc.resume_downloaded_at,
          coalesce(jc.resume_path, latest_downloaded_attachment.stored_path) as resume_path
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join lateral (
          select stored_path
          from candidate_attachments
          where job_candidate_id = jc.id
            and status = 'downloaded'
            and stored_path is not null
            and stored_path <> ''
          order by downloaded_at desc nulls last, id desc
          limit 1
        ) latest_downloaded_attachment on true
        where ${conditions.join(' and ')}
        order by array_position($1::int[], jc.id)
      `,
      values
    );

    return result.rows;
  }

  async #listResumeBundleCandidatesSqlite({ candidateIds, hrAccountId, departmentId } = {}) {
    const values = candidateIds.slice();
    const placeholders = candidateIds.map((_, index) => `$${index + 1}`);
    const conditions = [`jc.id in (${placeholders.join(', ')})`];

    if (hrAccountId) {
      values.push(hrAccountId);
      conditions.push(`jc.hr_account_id = $${values.length}`);
    } else if (departmentId) {
      values.push(departmentId);
      conditions.push(`jc.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`);
    }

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
    dateField, dateFrom, dateTo, page = 1, pageSize = 20
  } = {}) {
    const normalizedPage = Math.max(Number(page) || 1, 1);
    const normalizedPageSize = Math.min(Math.max(Number(pageSize) || 20, 1), 100);
    const offset = (normalizedPage - 1) * normalizedPageSize;
    const { values, whereClause } = buildCandidateListWhereSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo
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
          coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) as last_activity_at,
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
        order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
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

  async #getCandidateDetailSqlite(candidateId) {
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
          null as hr_account_id,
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
        limit 1
      `,
      [candidateId]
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
    const dateExpr = dateExpressions[dateField] || 'coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at)';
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
  dateField, dateFrom, dateTo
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
    const dateExpr = dateExpressions[dateField] || 'coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at)';
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`date(${dateExpr}) >= date($${values.length})`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`date(${dateExpr}) <= date($${values.length})`);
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
