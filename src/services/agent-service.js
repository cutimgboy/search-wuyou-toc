const path = require('node:path');
const { buildSchedulePrompt, buildSyncPrompt } = require('./prompt-contract-builder');
const { DeterministicContextService } = require('./deterministic-context-service');
const { DeterministicJobSyncService } = require('./deterministic-job-sync-service');
const { NanobotExecutionService } = require('./nanobot-execution-service');
const { isSqlitePool } = require('../db/sqlite-pool');

class AgentService {
  constructor({ pool, nanobotRunner = null, bossCliRunner = null, bossContextStore = null, jobService = null, runOrchestrator = null, deterministicContextService = null, browserInstanceManager = null }) {
    this.pool = pool;
    this.isSqlite = isSqlitePool(pool);
    this.nanobotRunner = nanobotRunner;
    this.bossCliRunner = bossCliRunner;
    this.bossContextStore = bossContextStore;
    this.jobService = jobService;
    this.runOrchestrator = runOrchestrator;
    this.browserInstanceManager = browserInstanceManager;
    this.deterministicContextService = deterministicContextService || new DeterministicContextService({
      bossCliRunner: this.bossCliRunner,
      bossContextStore: this.bossContextStore,
      getJobContext: (jobKey) => this._getJobNanobotContext(jobKey),
      recordRunEvent: (payload) => this.recordRunEvent(payload)
    });
    this.deterministicJobSyncService = new DeterministicJobSyncService({
      bossCliRunner: this.bossCliRunner,
      upsertJobsBatch: (payload) => this.jobService.upsertJobsBatch(payload),
      recordRunEvent: (payload) => this.recordRunEvent(payload)
    });
    this.nanobotExecutionService = new NanobotExecutionService({
      nanobotRunner: this.nanobotRunner,
      recordRunEvent: (payload) => this.recordRunEvent(payload)
    });
  }

  async _resolveRunnerForRun(runId) {
    if (!this.browserInstanceManager) {
      return { runner: this.bossCliRunner, instanceId: null };
    }
    if (this.isSqlite) {
      return this.browserInstanceManager.acquireRunner({ hrAccountId: null, runId });
    }
    const run = await this.pool.query('select hr_account_id from sourcing_runs where id = $1', [runId]);
    const hrAccountId = run.rows[0]?.hr_account_id;
    // 必须把 runId 透传给 acquireRunner —— 它会写 browser_instances.current_run_id。
    // 这是 dashboard `activeRun` 查询的 join key（bi.current_run_id = sr.id），
    // 漏传会让 plan-dispatcher 起的 run 从 dashboard summary 里彻底消失，
    // 进而前端「查看（只读）」面板永远拿不到 active run、停在 standby。
    return this.browserInstanceManager.acquireRunner({ hrAccountId, runId });
  }

  async peekHrChatUnreadCount({ hrAccountId }) {
    const probeRunId = `inbox-precheck-${hrAccountId || 'default'}-${Date.now()}`;
    let runner = this.bossCliRunner;
    let instanceId = null;

    try {
      if (this.browserInstanceManager) {
        const resolved = await this.browserInstanceManager.acquireRunner({ hrAccountId, runId: null });
        runner = resolved?.runner || runner;
        instanceId = resolved?.instanceId || null;
      }

      if (!runner || typeof runner.peekChatUnreadCount !== 'function') {
        throw new Error('boss_chat_unread_precheck_unavailable');
      }

      if (typeof runner.bindTarget === 'function') {
        await runner.bindTarget({
          runId: probeRunId,
          mode: 'inbox_drain',
          jobKey: null,
          jobId: null
        });
      }

      return await runner.peekChatUnreadCount({ runId: probeRunId });
    } finally {
      if (instanceId && this.browserInstanceManager) {
        await this.browserInstanceManager.releaseInstance(instanceId);
      }
    }
  }

  async createRun({ runKey, jobKey, mode, hrAccountId, planSlotRunId = null }) {
    if (this.isSqlite) {
      return this.#createRunSqlite({ runKey, jobKey, mode, planSlotRunId });
    }

    let jobId = null;

    if (jobKey) {
      const jobResult = await this.pool.query(
        `
          select id
          from jobs
          where job_key = $1
          limit 1
        `,
        [jobKey]
      );

      jobId = jobResult.rows[0]?.id || null;
    }

    if (!jobId && mode !== 'sync_jobs') {
      throw new Error('job_not_found');
    }

    const resolvedHrAccountId = hrAccountId || await this._resolveDefaultHrAccountId();

    const runResult = await this.pool.query(
      `
        insert into sourcing_runs (run_key, job_id, mode, status, hr_account_id, plan_slot_run_id)
        values ($1, $2, $3, 'pending', $4, $5)
        on conflict (run_key) do update
        set mode = excluded.mode,
            hr_account_id = case
              when sourcing_runs.hr_account_id is null then excluded.hr_account_id
              when exists (select 1 from hr_accounts where id = sourcing_runs.hr_account_id and status = 'active') then sourcing_runs.hr_account_id
              else excluded.hr_account_id
            end,
            plan_slot_run_id = coalesce(sourcing_runs.plan_slot_run_id, excluded.plan_slot_run_id),
            updated_at = now()
        returning id, run_key as "runKey", status
      `,
      [runKey, jobId, mode, resolvedHrAccountId, planSlotRunId]
    );

    return runResult.rows[0];
  }

  async #createRunSqlite({ runKey, jobKey, mode, planSlotRunId = null }) {
    let jobId = null;

    if (jobKey) {
      const jobResult = await this.pool.query(
        `
          select id
          from jobs
          where job_key = $1
          limit 1
        `,
        [jobKey]
      );
      jobId = jobResult.rows[0]?.id || null;
    }

    if (!jobId && mode !== 'sync_jobs') {
      throw new Error('job_not_found');
    }

    const runResult = await this.pool.query(
      `
        insert into sourcing_runs (run_key, job_id, mode, status, browser_instance_id, plan_slot_run_id)
        values ($1, $2, $3, 'pending', 1, $4)
        on conflict (run_key) do update
        set mode = excluded.mode,
            plan_slot_run_id = coalesce(sourcing_runs.plan_slot_run_id, excluded.plan_slot_run_id),
            updated_at = current_timestamp
        returning id, run_key as "runKey", status
      `,
      [runKey, jobId, mode, planSlotRunId]
    );

    return runResult.rows[0];
  }

  async _resolveDefaultHrAccountId() {
    if (this.isSqlite) {
      return null;
    }
    const result = await this.pool.query(
      'select id from hr_accounts where status = $1 order by id limit 1',
      ['active']
    );
    return result.rows[0]?.id || null;
  }

  async _resolveHrAccountIdFromRun(runId) {
    if (this.isSqlite) {
      return null;
    }
    if (!runId) return null;
    const result = await this.pool.query(
      'select hr_account_id from sourcing_runs where id = $1 limit 1',
      [runId]
    );
    return result.rows[0]?.hr_account_id || await this._resolveDefaultHrAccountId();
  }

  async recordRunEvent({
    runId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    eventType,
    stage,
    message,
    payload = {}
  }) {
    if (this.isSqlite) {
      return this.#recordRunEventSqlite({
        runId,
        attemptId,
        eventId,
        sequence,
        occurredAt,
        eventType,
        stage,
        message,
        payload
      });
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `${eventType}:${runId || 'no-run'}:${resolvedOccurredAt}`;
    const result = await this.pool.query(
      `
        insert into sourcing_run_events (
          run_id,
          attempt_id,
          event_id,
          sequence,
          stage,
          event_type,
          message,
          payload,
          occurred_at
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        on conflict (run_id, event_id) do nothing
      `,
      [
        runId,
        attemptId || null,
        resolvedEventId,
        sequence || null,
        stage || null,
        eventType,
        message || eventType,
        payload,
        resolvedOccurredAt
      ]
    );

    // 触动 sourcing_runs.updated_at，作为 run 仍然活跃的心跳信号，
    // 让基于 updated_at 的 stale-run 回收逻辑不会误杀长时任务。
    if (runId) {
      try {
        await this.pool.query(
          `update sourcing_runs set updated_at = now() where id = $1 and status in ('pending', 'running')`,
          [runId]
        );
      } catch (_) {
        // Non-fatal: heartbeat 失败不应影响事件入库
      }
    }

    return { ok: true, duplicated: result.rowCount === 0 };
  }

  async #recordRunEventSqlite({
    runId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    eventType,
    stage,
    message,
    payload = {}
  }) {
    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `${eventType}:${runId || 'no-run'}:${resolvedOccurredAt}`;
    const result = await this.pool.query(
      `
        insert into sourcing_run_events (
          run_id,
          attempt_id,
          event_id,
          sequence,
          stage,
          event_type,
          message,
          payload,
          occurred_at
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        on conflict (run_id, event_id) do nothing
        returning id
      `,
      [
        runId,
        attemptId || null,
        resolvedEventId,
        sequence || null,
        stage || null,
        eventType,
        message || eventType,
        payload,
        resolvedOccurredAt
      ]
    );

    if (runId) {
      try {
        await this.pool.query(
          `update sourcing_runs set updated_at = current_timestamp where id = $1 and status in ('pending', 'running')`,
          [runId]
        );
      } catch (_) {}
    }

    return { ok: true, duplicated: result.rows.length === 0 };
  }

  async importRunEvents({ runId, attemptId, sourceFile, events = [] }) {
    const importEvents = Array.isArray(events) ? events : [];
    const receivedCount = importEvents.length;
    let importedCount = 0;
    let projectedCount = 0;
    let duplicateCount = 0;
    const items = [];

    for (const rawEvent of importEvents) {
      const event = normalizeImportedEvent(rawEvent, { attemptId, sourceFile });
      const recordResult = await this.recordRunEvent({
        runId,
        attemptId: event.attemptId || attemptId || null,
        eventId: event.eventId,
        sequence: event.sequence || null,
        occurredAt: event.occurredAt || new Date().toISOString(),
        eventType: event.eventType,
        stage: event.stage || 'import',
        message: event.message || event.eventType,
        payload: {
          ...event.payload,
          importSourceFile: sourceFile || null
        }
      });

      if (recordResult.duplicated) {
        duplicateCount += 1;
        items.push({
          eventId: event.eventId,
          duplicated: true,
          projected: false
        });
        continue;
      }

      importedCount += 1;
      const projected = await this.projectImportedEvent({
        runId,
        attemptId: event.attemptId || attemptId || null,
        event
      });

      if (projected) {
        projectedCount += 1;
      }

      items.push({
        eventId: event.eventId,
        duplicated: false,
        projected
      });
    }

    const acknowledgedCount = importedCount + duplicateCount;

    return {
      ok: true,
      sourceFile: sourceFile || null,
      receivedCount,
      importedCount,
      projectedCount,
      duplicateCount,
      acknowledgedCount,
      allEventsAccountedFor: acknowledgedCount === receivedCount,
      items
    };
  }

  async upsertCandidate({
    runId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    jobKey,
    bossEncryptGeekId,
    name,
    city,
    education,
    experience,
    school,
    status,
    metadata = {}
  }) {
    if (this.isSqlite) {
      return this.#upsertCandidateSqlite({
        runId,
        attemptId,
        eventId,
        sequence,
        occurredAt,
        jobKey,
        bossEncryptGeekId,
        name,
        city,
        education,
        experience,
        school,
        status,
        metadata
      });
    }

    if (!bossEncryptGeekId) {
      throw new Error('boss_encrypt_geek_id_missing');
    }

    const personResult = await this.pool.query(
      `
        insert into people (
          boss_encrypt_geek_id,
          name,
          city,
          education,
          experience,
          school,
          profile_metadata
        )
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (boss_encrypt_geek_id) do update
        set name = coalesce(excluded.name, people.name),
            city = coalesce(excluded.city, people.city),
            education = coalesce(excluded.education, people.education),
            experience = coalesce(excluded.experience, people.experience),
            school = coalesce(excluded.school, people.school),
            profile_metadata = case
              when excluded.profile_metadata is null or excluded.profile_metadata = '{}'::jsonb then people.profile_metadata
              when people.profile_metadata is null or people.profile_metadata = '{}'::jsonb then excluded.profile_metadata
              else people.profile_metadata || excluded.profile_metadata
            end,
            updated_at = now()
        returning id
      `,
      [bossEncryptGeekId, name || null, city || null, education || null, experience || null, school || null, metadata]
    );

    const personId = personResult.rows[0]?.id;
    if (!personId) {
      throw new Error('person_upsert_failed');
    }

    const jobResult = await this.pool.query(
      `
        select id
        from jobs
        where job_key = $1
        limit 1
      `,
      [jobKey]
    );

    let jobId = jobResult.rows[0]?.id;
    if (!jobId && runId) {
      const runJobResult = await this.pool.query(
        `
          select job_id
          from sourcing_runs
          where id = $1
          limit 1
        `,
        [runId]
      );
      jobId = runJobResult.rows[0]?.job_id || null;
    }

    if (!jobId) {
      throw new Error('job_not_found');
    }

    const lifecycleStatus = normalizeCandidateStatus(status);
    const runHrAccountId = runId ? await this._resolveHrAccountIdFromRun(runId) : null;
    const candidateResult = await this.pool.query(
      `
        insert into job_candidates (
          job_id,
          person_id,
          lifecycle_status,
          source_run_id,
          last_outbound_at,
          workflow_metadata,
          hr_account_id
        )
        values ($1, $2, $3, $4, case when $3 = 'greeted' then $5::timestamptz else null end, $6, $7)
        on conflict (job_id, person_id) do update
        set lifecycle_status = case
              -- 当前是 skipped 时，遇到主流水线的进展状态（greeted/responded/resume_*）应允许覆盖；
              -- 单纯重新 discovered 不解除 skipped，避免被无关的扫描动作意外重置。
              when job_candidates.lifecycle_status = 'skipped'
                   and excluded.lifecycle_status in ('greeted','responded','resume_requested','resume_received','resume_downloaded')
                then excluded.lifecycle_status
              when array_position(
                array['discovered','greeted','responded','resume_requested','resume_received','resume_downloaded'],
                excluded.lifecycle_status
              ) > array_position(
                array['discovered','greeted','responded','resume_requested','resume_received','resume_downloaded'],
                job_candidates.lifecycle_status
              ) then excluded.lifecycle_status
              else job_candidates.lifecycle_status
            end,
            source_run_id = coalesce(job_candidates.source_run_id, excluded.source_run_id),
            last_outbound_at = case
              when excluded.lifecycle_status = 'greeted' then coalesce(job_candidates.last_outbound_at, $5::timestamptz)
              else job_candidates.last_outbound_at
            end,
            workflow_metadata = excluded.workflow_metadata,
            hr_account_id = case
              when job_candidates.hr_account_id is null then excluded.hr_account_id
              when exists (select 1 from hr_accounts where id = job_candidates.hr_account_id and status = 'active') then job_candidates.hr_account_id
              else excluded.hr_account_id
            end,
            updated_at = now()
        returning id
      `,
      [jobId, personId, lifecycleStatus, runId || null, occurredAt || new Date().toISOString(), metadata, runHrAccountId]
    );

    await this.insertRunEvent({
      runId,
      attemptId,
      eventId,
      sequence,
      eventType: 'candidate_upserted',
      payload: {
        jobKey,
        bossEncryptGeekId,
        status: lifecycleStatus
      },
      occurredAt
    });

    return {
      ok: true,
      personId,
      candidateId: candidateResult.rows[0]?.id || null
    };
  }

  async #upsertCandidateSqlite({
    runId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    jobKey,
    bossEncryptGeekId,
    name,
    city,
    education,
    experience,
    school,
    status,
    metadata = {}
  }) {
    if (!bossEncryptGeekId) {
      throw new Error('boss_encrypt_geek_id_missing');
    }

    const personResult = await this.pool.query(
      `
        insert into people (
          boss_encrypt_geek_id,
          name,
          city,
          education,
          experience,
          school,
          profile_metadata
        )
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (boss_encrypt_geek_id) do update
        set name = coalesce(excluded.name, people.name),
            city = coalesce(excluded.city, people.city),
            education = coalesce(excluded.education, people.education),
            experience = coalesce(excluded.experience, people.experience),
            school = coalesce(excluded.school, people.school),
            profile_metadata = json_patch(coalesce(people.profile_metadata, '{}'), coalesce(excluded.profile_metadata, '{}')),
            updated_at = current_timestamp
        returning id
      `,
      [bossEncryptGeekId, name || null, city || null, education || null, experience || null, school || null, metadata || {}]
    );

    const personId = personResult.rows[0]?.id;
    if (!personId) {
      throw new Error('person_upsert_failed');
    }

    const jobResult = await this.pool.query(
      `
        select id
        from jobs
        where job_key = $1
        limit 1
      `,
      [jobKey]
    );

    let jobId = jobResult.rows[0]?.id;
    if (!jobId && runId) {
      const runJobResult = await this.pool.query(
        `
          select job_id
          from sourcing_runs
          where id = $1
          limit 1
        `,
        [runId]
      );
      jobId = runJobResult.rows[0]?.job_id || null;
    }

    if (!jobId) {
      throw new Error('job_not_found');
    }

    const lifecycleStatus = normalizeCandidateStatus(status);
    const outboundAt = occurredAt || new Date().toISOString();
    const candidateResult = await this.pool.query(
      `
        insert into job_candidates (
          job_id,
          person_id,
          lifecycle_status,
          source_run_id,
          last_outbound_at,
          workflow_metadata
        )
        values ($1, $2, $3, $4, case when $3 = 'greeted' then $5 else null end, $6)
        on conflict (job_id, person_id) do update
        set lifecycle_status = case
              when (
                case excluded.lifecycle_status
                  when 'discovered' then 1
                  when 'skipped' then 1
                  when 'greeted' then 2
                  when 'responded' then 3
                  when 'resume_requested' then 4
                  when 'resume_received' then 5
                  when 'resume_downloaded' then 6
                  else 0
                end
              ) > (
                case job_candidates.lifecycle_status
                  when 'discovered' then 1
                  when 'skipped' then 1
                  when 'greeted' then 2
                  when 'responded' then 3
                  when 'resume_requested' then 4
                  when 'resume_received' then 5
                  when 'resume_downloaded' then 6
                  else 0
                end
              )
                then excluded.lifecycle_status
              else job_candidates.lifecycle_status
            end,
            source_run_id = coalesce(job_candidates.source_run_id, excluded.source_run_id),
            last_outbound_at = case
              when excluded.lifecycle_status = 'greeted' then coalesce(job_candidates.last_outbound_at, $5)
              else job_candidates.last_outbound_at
            end,
            workflow_metadata = excluded.workflow_metadata,
            updated_at = current_timestamp
        returning id
      `,
      [jobId, personId, lifecycleStatus, runId || null, outboundAt, metadata || {}]
    );

    await this.insertRunEvent({
      runId,
      attemptId,
      eventId,
      sequence,
      eventType: 'candidate_upserted',
      payload: {
        jobKey,
        bossEncryptGeekId,
        status: lifecycleStatus
      },
      occurredAt
    });

    return {
      ok: true,
      personId,
      candidateId: candidateResult.rows[0]?.id || null
    };
  }

  // 把候选人 guard_status 标记为 'unsuitable'（4 层筛选 C/D 命中后调用）。
  // - 不限制当前 lifecycle_status：unsuitable 是一道独立护栏，与生命周期无关；
  //   即便候选人已经 greeted 也允许标，下一轮 followup 会因为 guard_status != 'active' 被过滤。
  // - 通过 jobCandidateId 或 (jobKey, bossEncryptGeekId) 寻址。
  // - reason 写入 notes 字段（与现有 candidate notes 共用一列），并记录 sourcing_run_event。
  // - 幂等：再次调用同一 candidate 不报错，只更新 notes/updated_at。
  async markGuardUnsuitable({
    jobCandidateId,
    jobKey,
    bossEncryptGeekId,
    reason,
    runId,
    eventId,
    occurredAt
  } = {}) {
    let resolvedId = jobCandidateId || null;

    if (!resolvedId && bossEncryptGeekId && jobKey) {
      const lookup = await this.pool.query(
        `
          select jc.id
          from job_candidates jc
          join people p on p.id = jc.person_id
          join jobs j on j.id = jc.job_id
          where p.boss_encrypt_geek_id = $1
            and j.job_key = $2
          order by jc.updated_at desc
          limit 1
        `,
        [bossEncryptGeekId, jobKey]
      );
      resolvedId = lookup.rows[0]?.id || null;
    }

    if (!resolvedId) {
      return { ok: false, reason: 'candidate_not_found', updated: 0 };
    }

    const result = await this.pool.query(
      `
        update job_candidates
        set guard_status = 'unsuitable',
            notes = coalesce($2, notes),
            updated_at = current_timestamp
        where id = $1
      `,
      [resolvedId, reason || null]
    );

    await this.recordRunEvent({
      runId,
      eventId,
      occurredAt,
      eventType: 'candidate_marked_unsuitable',
      stage: 'agent_service',
      message: reason || 'candidate marked unsuitable',
      payload: { jobCandidateId: resolvedId, reason: reason || null }
    });

    return { ok: true, jobCandidateId: resolvedId, updated: result.rowCount || 0 };
  }

  // 将候选人标记为已跳过（仅当当前状态仍为 discovered 时才推进，
  // 已打招呼或更高生命周期状态保持不变）。
  async markCandidateSkipped({ jobKey, bossEncryptGeekId, reason, runId }) {
    if (!jobKey || !bossEncryptGeekId) return { ok: false };

    if (this.isSqlite) {
      const lookup = await this.pool.query(
        `
          select jc.id, jc.workflow_metadata
          from job_candidates jc
          join people p on p.id = jc.person_id
          join jobs j on j.id = jc.job_id
          where p.boss_encrypt_geek_id = $1
            and j.job_key = $2
            and jc.lifecycle_status = 'discovered'
          order by jc.updated_at desc
          limit 1
        `,
        [bossEncryptGeekId, jobKey]
      );
      const candidate = lookup.rows[0];
      if (!candidate) return { ok: true, updated: 0 };

      let metadata = {};
      try {
        metadata = candidate.workflow_metadata ? JSON.parse(candidate.workflow_metadata) : {};
      } catch (_error) {
        metadata = {};
      }
      metadata.skipped = {
        at: new Date().toISOString(),
        reason: reason || null,
        runId: runId || null
      };

      const result = await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = 'skipped',
              workflow_metadata = $2,
              updated_at = current_timestamp
          where id = $1
            and lifecycle_status = 'discovered'
        `,
        [candidate.id, JSON.stringify(metadata)]
      );
      return { ok: true, updated: result.rowCount || 0 };
    }

    const result = await this.pool.query(
      `
        update job_candidates jc
        set lifecycle_status = 'skipped',
            workflow_metadata = coalesce(jc.workflow_metadata, '{}'::jsonb) || jsonb_build_object(
              'skipped', jsonb_build_object(
                'at', to_jsonb(now()),
                'reason', to_jsonb($3::text),
                'runId', to_jsonb($4::int)
              )
            ),
            updated_at = now()
        from people p, jobs j
        where jc.person_id = p.id
          and jc.job_id = j.id
          and p.boss_encrypt_geek_id = $1
          and j.job_key = $2
          and jc.lifecycle_status = 'discovered'
        returning jc.id
      `,
      [bossEncryptGeekId, jobKey, reason || null, runId || null]
    );
    return { ok: true, updated: result.rowCount || 0 };
  }

  // pending → running 转换 + started_at = now。
  // 旧 scheduler-service 的 markRunStarted 会做同样的事；plan-dispatcher 起的 run
  // 之前没人调这个，整段执行期都停在 pending、started_at=NULL，
  // 任务执行记录里的"开始时间"全是空。
  // where status='pending' 防止 race 里把 completed/failed 行往回改。
  async markRunStarted({ runId, occurredAt } = {}) {
    if (this.isSqlite) {
      if (!runId) return { ok: false, updated: 0 };
      const startedAt = occurredAt || new Date().toISOString();
      const result = await this.pool.query(
        `
          update sourcing_runs
          set status = 'running',
              started_at = coalesce(started_at, $2),
              updated_at = current_timestamp
          where id = $1
            and status = 'pending'
        `,
        [runId, startedAt]
      );
      return { ok: true, updated: result.rowCount || 0 };
    }

    if (!runId) return { ok: false, updated: 0 };
    const startedAt = occurredAt || new Date().toISOString();
    const result = await this.pool.query(
      `
        update sourcing_runs
        set status = 'running',
            started_at = coalesce(started_at, $2),
            updated_at = now()
        where id = $1
          and status = 'pending'
      `,
      [runId, startedAt]
    );
    return { ok: true, updated: result.rowCount || 0 };
  }

  async completeRun({ runId, eventId, attemptId, sequence, occurredAt, payload = {} }) {
    if (this.isSqlite) {
      return this.#finishRunSqlite({
        runId,
        eventId,
        attemptId,
        sequence,
        occurredAt,
        payload,
        status: 'completed',
        eventType: 'run_completed',
        defaultEventPrefix: 'run-complete',
        message: 'run completed'
      });
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `run-complete:${runId}:${resolvedOccurredAt}`;

    await this.pool.query(
      `
        update sourcing_runs
        set status = 'completed',
            completed_at = $2,
            updated_at = now()
        where id = $1
      `,
      [runId, resolvedOccurredAt]
    );

    await this.recordRunEvent({
      runId,
      attemptId,
      eventId: resolvedEventId,
      sequence,
      occurredAt: resolvedOccurredAt,
      eventType: 'run_completed',
      stage: 'complete',
      message: 'run completed',
      payload
    });

    return {
      ok: true,
      status: 'completed'
    };
  }

  async failRun({ runId, eventId, attemptId, sequence, occurredAt, message, payload = {} }) {
    if (this.isSqlite) {
      return this.#finishRunSqlite({
        runId,
        eventId,
        attemptId,
        sequence,
        occurredAt,
        payload,
        status: 'failed',
        eventType: 'run_failed',
        defaultEventPrefix: 'run-fail',
        message: message || 'run failed'
      });
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `run-fail:${runId}:${resolvedOccurredAt}`;

    await this.pool.query(
      `
        update sourcing_runs
        set status = 'failed',
            completed_at = $2,
            updated_at = now()
        where id = $1
      `,
      [runId, resolvedOccurredAt]
    );

    await this.recordRunEvent({
      runId,
      attemptId,
      eventId: resolvedEventId,
      sequence,
      occurredAt: resolvedOccurredAt,
      eventType: 'run_failed',
      stage: 'complete',
      message: message || 'run failed',
      payload
    });

    return {
      ok: true,
      status: 'failed'
    };
  }

  async stopRun({ runId, eventId, attemptId, sequence, occurredAt, message, payload = {} }) {
    if (this.isSqlite) {
      return this.#finishRunSqlite({
        runId,
        eventId,
        attemptId,
        sequence,
        occurredAt,
        payload,
        status: 'stopped',
        eventType: 'run_stopped',
        defaultEventPrefix: 'run-stop',
        message: message || 'run stopped'
      });
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `run-stop:${runId}:${resolvedOccurredAt}`;

    await this.pool.query(
      `
        update sourcing_runs
        set status = 'stopped',
            completed_at = $2,
            updated_at = now()
        where id = $1
      `,
      [runId, resolvedOccurredAt]
    );

    await this.recordRunEvent({
      runId,
      attemptId,
      eventId: resolvedEventId,
      sequence,
      occurredAt: resolvedOccurredAt,
      eventType: 'run_stopped',
      stage: 'complete',
      message: message || 'run stopped',
      payload
    });

    return {
      ok: true,
      status: 'stopped'
    };
  }

  async #finishRunSqlite({
    runId,
    eventId,
    attemptId,
    sequence,
    occurredAt,
    payload = {},
    status,
    eventType,
    defaultEventPrefix,
    message
  }) {
    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `${defaultEventPrefix}:${runId}:${resolvedOccurredAt}`;

    await this.pool.query(
      `
        update sourcing_runs
        set status = $2,
            completed_at = $3,
            updated_at = current_timestamp
        where id = $1
      `,
      [runId, status, resolvedOccurredAt]
    );

    await this.recordRunEvent({
      runId,
      attemptId,
      eventId: resolvedEventId,
      sequence,
      occurredAt: resolvedOccurredAt,
      eventType,
      stage: 'complete',
      message,
      payload
    });

    return {
      ok: true,
      status
    };
  }

  async pauseSourceSchedulesForDay({ hrAccountId, reason = 'boss_chat_quota_exhausted', blockedUntil, details = {} } = {}) {
    const effectiveBlockedUntil = blockedUntil || nextLocalDayStartIso();
    const updatedAt = new Date().toISOString();

    // C 端 SQLite 没有 scheduled_jobs 表(排班走 recruitment_plans,配额门控在
    // toc-automation 层),这里直接成功返回,避免配额耗尽路径抛 no such table。
    if (this.isSqlite) {
      return { ok: true, updatedCount: 0, blockedUntil: effectiveBlockedUntil };
    }

    const result = await this.pool.query(
      `
        update scheduled_jobs
        set payload = coalesce(payload, '{}'::jsonb) || jsonb_build_object(
              'sourceScheduleBlock',
              jsonb_build_object(
                'reason', $2::text,
                'blockedUntil', $3::text,
                'updatedAt', $4::text,
                'details', $5::jsonb
              )
            ),
            updated_at = now()
        where task_type = 'source'
          and hr_account_id is not distinct from $1
      `,
      [hrAccountId || null, reason, effectiveBlockedUntil, updatedAt, details || {}]
    );

    return {
      ok: true,
      updatedCount: result.rowCount || 0,
      blockedUntil: effectiveBlockedUntil
    };
  }

  async recordAction({
    runId,
    candidateId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    actionType,
    dedupeKey,
    jobKey,
    bossEncryptGeekId,
    payload = {}
  }) {
    if (this.isSqlite) {
      return this.#recordActionSqlite({
        runId,
        candidateId,
        attemptId,
        eventId,
        sequence,
        occurredAt,
        actionType,
        dedupeKey,
        jobKey,
        bossEncryptGeekId,
        payload
      });
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `${actionType}:${runId || 'no-run'}:${resolvedOccurredAt}`;
    const jobCandidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey
    });

    if (!jobCandidate) {
      throw new Error('candidate_not_found');
    }

    const actionResult = await this.pool.query(
      `
        insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload)
        values ($1, $2, $3, $4)
        on conflict (dedupe_key) do nothing
        returning id
      `,
      [jobCandidate.id, actionType, dedupeKey, payload]
    );

    if (actionResult.rows[0] && actionType === 'resume_request_sent') {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = 'resume_requested',
              resume_state = 'requested',
              last_resume_requested_at = $2,
              resume_request_count = resume_request_count + 1,
              last_outbound_at = $2,
              updated_at = now()
          where id = $1
        `,
        [jobCandidate.id, resolvedOccurredAt]
      );
    }

    if (actionResult.rows[0] && actionType === 'greet_sent') {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = case
                when lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded') then lifecycle_status
                else 'greeted'
              end,
              last_outbound_at = $2,
              updated_at = now()
          where id = $1
        `,
        [jobCandidate.id, resolvedOccurredAt]
      );
    }

    if (runId) {
      await this.pool.query(
        `
          insert into sourcing_run_events (
            run_id,
            attempt_id,
            event_id,
            sequence,
            stage,
            event_type,
            message,
            payload,
            occurred_at
          )
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          on conflict (run_id, event_id) do nothing
        `,
        [
          runId,
          attemptId || null,
          resolvedEventId,
          sequence || null,
          'agent_action',
          actionType,
          actionType,
          payload,
          resolvedOccurredAt
        ]
      );
    }

    return {
      ok: true,
      actionId: actionResult.rows[0]?.id || null,
      duplicated: !actionResult.rows[0]
    };
  }

  async #recordActionSqlite({
    runId,
    candidateId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    actionType,
    dedupeKey,
    jobKey,
    bossEncryptGeekId,
    payload = {}
  }) {
    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedEventId = eventId || `${actionType}:${runId || 'no-run'}:${resolvedOccurredAt}`;
    const jobCandidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey
    });

    if (!jobCandidate) {
      throw new Error('candidate_not_found');
    }

    const actionResult = await this.pool.query(
      `
        insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload)
        values ($1, $2, $3, $4)
        on conflict (dedupe_key) do nothing
        returning id
      `,
      [jobCandidate.id, actionType, dedupeKey, payload]
    );

    if (actionResult.rows[0] && actionType === 'resume_request_sent') {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = 'resume_requested',
              resume_state = 'requested',
              last_resume_requested_at = $2,
              resume_request_count = resume_request_count + 1,
              last_outbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [jobCandidate.id, resolvedOccurredAt]
      );
    }

    if (actionResult.rows[0] && actionType === 'greet_sent') {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = case
                when lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded') then lifecycle_status
                else 'greeted'
              end,
              last_outbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [jobCandidate.id, resolvedOccurredAt]
      );
    }

    if (runId) {
      await this.recordRunEvent({
        runId,
        attemptId,
        eventId: resolvedEventId,
        sequence,
        occurredAt: resolvedOccurredAt,
        eventType: actionType,
        stage: 'agent_action',
        message: actionType,
        payload
      });
    }

    return {
      ok: true,
      actionId: actionResult.rows[0]?.id || null,
      duplicated: !actionResult.rows[0]
    };
  }

  async getFollowupDecision(candidateId) {
    const result = await this.pool.query(
      `
        select
          id,
          lifecycle_status,
          guard_status,
          resume_state,
          last_resume_requested_at,
          last_inbound_at,
          last_outbound_at
        from job_candidates
        where id = $1
      `,
      [candidateId]
    );

    const candidate = result.rows[0];
    if (!candidate) {
      throw new Error('candidate_not_found');
    }

    if (candidate.guard_status !== 'active') {
      return {
        candidateId,
        allowed: false,
        reason: candidate.guard_status,
        cooldownRemainingMinutes: null,
        recommendedAction: 'manual_review'
      };
    }

    if (candidate.resume_state === 'downloaded' || candidate.resume_state === 'received') {
      return {
        candidateId,
        allowed: false,
        reason: 'resume_already_received',
        cooldownRemainingMinutes: null,
        recommendedAction: 'stop'
      };
    }

    if (candidate.last_resume_requested_at) {
      const cooldownEndsAt = new Date(candidate.last_resume_requested_at).getTime() + 30 * 60 * 1000;
      const remainingMs = cooldownEndsAt - Date.now();

      if (remainingMs > 0) {
        return {
          candidateId,
          allowed: false,
          reason: 'cooldown_active',
          cooldownRemainingMinutes: Math.ceil(remainingMs / 60000),
          recommendedAction: 'wait'
        };
      }
    }

    return {
      candidateId,
      allowed: true,
      reason: 'eligible',
      cooldownRemainingMinutes: 0,
      recommendedAction: 'resume_request'
    };
  }

  async recordMessage({
    runId,
    candidateId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    jobKey,
    bossEncryptGeekId,
    bossMessageId,
    direction,
    messageType,
    contentText,
    rawPayload = {},
    skipCandidateStateUpdate = false
  }) {
    if (this.isSqlite) {
      return this.#recordMessageSqlite({
        runId,
        candidateId,
        attemptId,
        eventId,
        sequence,
        occurredAt,
        jobKey,
        bossEncryptGeekId,
        bossMessageId,
        direction,
        messageType,
        contentText,
        rawPayload,
        skipCandidateStateUpdate
      });
    }

    const candidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey
    });
    if (!candidate) {
      throw new Error('candidate_not_found');
    }

    const resolvedBossMessageId = bossMessageId
      || `auto:${runId || 'no-run'}:${direction || 'unknown'}:${occurredAt || new Date().toISOString()}:${candidate.id}`;

    const result = await this.pool.query(
      `
        insert into candidate_messages (
          job_candidate_id,
          boss_message_id,
          direction,
          message_type,
          content_text,
          sent_at,
          raw_payload
        )
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (job_candidate_id, boss_message_id) do nothing
        returning id
      `,
      [
        candidate.id,
        resolvedBossMessageId,
        direction,
        messageType || 'text',
        contentText || null,
        occurredAt || new Date().toISOString(),
        rawPayload
      ]
    );

    if (direction === 'inbound' && result.rows[0]?.id && !skipCandidateStateUpdate) {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = case
                when lifecycle_status in ('resume_received', 'resume_downloaded') then lifecycle_status
                else 'responded'
              end,
              last_inbound_at = $2,
              updated_at = now()
          where id = $1
        `,
        [candidate.id, occurredAt || new Date().toISOString()]
      );
    }

    await this.insertRunEvent({
      runId,
      attemptId,
      eventId,
      sequence,
      eventType: 'message_recorded',
      payload: {
        bossMessageId: resolvedBossMessageId,
        direction
      },
      occurredAt
    });

    return {
      ok: true,
      messageId: result.rows[0]?.id || null,
      duplicated: !result.rows[0]
    };
  }

  async #recordMessageSqlite({
    runId,
    candidateId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    jobKey,
    bossEncryptGeekId,
    bossMessageId,
    direction,
    messageType,
    contentText,
    rawPayload = {},
    skipCandidateStateUpdate = false
  }) {
    const candidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey
    });
    if (!candidate) {
      throw new Error('candidate_not_found');
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedBossMessageId = bossMessageId
      || `auto:${runId || 'no-run'}:${direction || 'unknown'}:${resolvedOccurredAt}:${candidate.id}`;

    const result = await this.pool.query(
      `
        insert into candidate_messages (
          job_candidate_id,
          boss_message_id,
          direction,
          message_type,
          content_text,
          sent_at,
          raw_payload
        )
        values ($1, $2, $3, $4, $5, $6, $7)
        on conflict (job_candidate_id, boss_message_id) do nothing
        returning id
      `,
      [
        candidate.id,
        resolvedBossMessageId,
        direction,
        messageType || 'text',
        contentText || null,
        resolvedOccurredAt,
        rawPayload
      ]
    );

    if (direction === 'inbound' && result.rows[0]?.id && !skipCandidateStateUpdate) {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = case
                when lifecycle_status in ('resume_received', 'resume_downloaded') then lifecycle_status
                else 'responded'
              end,
              last_inbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [candidate.id, resolvedOccurredAt]
      );
    }

    await this.insertRunEvent({
      runId,
      attemptId,
      eventId,
      sequence,
      eventType: 'message_recorded',
      payload: {
        bossMessageId: resolvedBossMessageId,
        direction
      },
      occurredAt: resolvedOccurredAt
    });

    return {
      ok: true,
      messageId: result.rows[0]?.id || null,
      duplicated: !result.rows[0]
    };
  }

  async recordAttachment({
    runId,
    candidateId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    jobKey,
    bossEncryptGeekId,
    bossAttachmentId,
    fileName,
    mimeType,
    fileSize,
    sha256,
    storedPath,
    status
  }) {
    if (this.isSqlite) {
      return this.#recordAttachmentSqlite({
        runId,
        candidateId,
        attemptId,
        eventId,
        sequence,
        occurredAt,
        jobKey,
        bossEncryptGeekId,
        bossAttachmentId,
        fileName,
        mimeType,
        fileSize,
        sha256,
        storedPath,
        status
      });
    }

    const candidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey
    });
    if (!candidate) {
      throw new Error('candidate_not_found');
    }

    const attachmentParams = [
      candidate.id,
      bossAttachmentId || null,
      fileName || null,
      mimeType || null,
      fileSize || null,
      sha256 || null,
      storedPath || null,
      status || 'discovered',
      occurredAt || new Date().toISOString()
    ];

    let result;
    if (bossAttachmentId) {
      result = await this.pool.query(
        `
          insert into candidate_attachments (
            job_candidate_id,
            boss_attachment_id,
            file_name,
            mime_type,
            file_size,
            sha256,
            stored_path,
            status,
            downloaded_at
          )
          values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'downloaded' then $9::timestamptz else null end)
          on conflict (boss_attachment_id) where boss_attachment_id is not null
          do update set
            file_name = coalesce(excluded.file_name, candidate_attachments.file_name),
            mime_type = coalesce(excluded.mime_type, candidate_attachments.mime_type),
            file_size = coalesce(excluded.file_size, candidate_attachments.file_size),
            sha256 = coalesce(excluded.sha256, candidate_attachments.sha256),
            stored_path = coalesce(excluded.stored_path, candidate_attachments.stored_path),
            status = case
              when excluded.status = 'downloaded' then 'downloaded'
              else candidate_attachments.status
            end,
            downloaded_at = case
              when excluded.status = 'downloaded' then coalesce(excluded.downloaded_at, candidate_attachments.downloaded_at)
              else candidate_attachments.downloaded_at
            end
          returning id
        `,
        attachmentParams
      );
    } else if (sha256) {
      result = await this.pool.query(
        `
          insert into candidate_attachments (
            job_candidate_id,
            boss_attachment_id,
            file_name,
            mime_type,
            file_size,
            sha256,
            stored_path,
            status,
            downloaded_at
          )
          values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'downloaded' then $9::timestamptz else null end)
          on conflict (sha256) where sha256 is not null
          do update set
            file_name = coalesce(excluded.file_name, candidate_attachments.file_name),
            mime_type = coalesce(excluded.mime_type, candidate_attachments.mime_type),
            file_size = coalesce(excluded.file_size, candidate_attachments.file_size),
            boss_attachment_id = coalesce(excluded.boss_attachment_id, candidate_attachments.boss_attachment_id),
            stored_path = coalesce(excluded.stored_path, candidate_attachments.stored_path),
            status = case
              when excluded.status = 'downloaded' then 'downloaded'
              else candidate_attachments.status
            end,
            downloaded_at = case
              when excluded.status = 'downloaded' then coalesce(excluded.downloaded_at, candidate_attachments.downloaded_at)
              else candidate_attachments.downloaded_at
            end
          returning id
        `,
        attachmentParams
      );
    } else {
      result = await this.pool.query(
        `
          insert into candidate_attachments (
            job_candidate_id,
            boss_attachment_id,
            file_name,
            mime_type,
            file_size,
            sha256,
            stored_path,
            status,
            downloaded_at
          )
          values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'downloaded' then $9::timestamptz else null end)
          on conflict do nothing
          returning id
        `,
        attachmentParams
      );
    }

    if (status === 'downloaded') {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = 'resume_downloaded',
              resume_state = 'downloaded',
              resume_downloaded_at = $2,
              resume_path = coalesce($3, resume_path),
              resume_request_count = greatest(resume_request_count, 1),
              last_inbound_at = $2,
              updated_at = now()
          where id = $1
        `,
        [candidate.id, occurredAt || new Date().toISOString(), storedPath || null]
      );
    } else {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = case
                when lifecycle_status = 'resume_downloaded' then lifecycle_status
                else 'resume_received'
              end,
              resume_state = case
                when resume_state = 'downloaded' then resume_state
                else 'received'
              end,
              resume_received_at = coalesce(resume_received_at, $2),
              resume_request_count = greatest(resume_request_count, 1),
              last_inbound_at = $2,
              updated_at = now()
          where id = $1
        `,
        [candidate.id, occurredAt || new Date().toISOString()]
      );
    }

    await this.insertRunEvent({
      runId,
      attemptId,
      eventId,
      sequence,
      eventType: 'attachment_recorded',
      payload: {
        bossAttachmentId,
        status
      },
      occurredAt
    });

    return {
      ok: true,
      attachmentId: result.rows[0]?.id || null,
      alreadyProcessed: !result.rows[0]
    };
  }

  async #recordAttachmentSqlite({
    runId,
    candidateId,
    attemptId,
    eventId,
    sequence,
    occurredAt,
    jobKey,
    bossEncryptGeekId,
    bossAttachmentId,
    fileName,
    mimeType,
    fileSize,
    sha256,
    storedPath,
    status
  }) {
    const candidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey
    });
    if (!candidate) {
      throw new Error('candidate_not_found');
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedStatus = status || 'discovered';
    let existing = null;
    if (bossAttachmentId) {
      const lookup = await this.pool.query(
        'select id from candidate_attachments where boss_attachment_id = $1 limit 1',
        [bossAttachmentId]
      );
      existing = lookup.rows[0] || null;
    }
    if (!existing && sha256) {
      const lookup = await this.pool.query(
        'select id from candidate_attachments where sha256 = $1 limit 1',
        [sha256]
      );
      existing = lookup.rows[0] || null;
    }

    let attachmentId = null;
    let alreadyProcessed = false;
    if (existing) {
      attachmentId = existing.id;
      alreadyProcessed = true;
      await this.pool.query(
        `
          update candidate_attachments
          set boss_attachment_id = coalesce($2, boss_attachment_id),
              file_name = coalesce($3, file_name),
              mime_type = coalesce($4, mime_type),
              file_size = coalesce($5, file_size),
              sha256 = coalesce($6, sha256),
              stored_path = coalesce($7, stored_path),
              status = case when $8 = 'downloaded' then 'downloaded' else status end,
              downloaded_at = case when $8 = 'downloaded' then coalesce(downloaded_at, $9) else downloaded_at end
          where id = $1
        `,
        [attachmentId, bossAttachmentId || null, fileName || null, mimeType || null, fileSize || null, sha256 || null, storedPath || null, resolvedStatus, resolvedOccurredAt]
      );
    } else {
      const result = await this.pool.query(
        `
          insert into candidate_attachments (
            job_candidate_id,
            boss_attachment_id,
            file_name,
            mime_type,
            file_size,
            sha256,
            stored_path,
            status,
            downloaded_at
          )
          values ($1, $2, $3, $4, $5, $6, $7, $8, case when $8 = 'downloaded' then $9 else null end)
          returning id
        `,
        [candidate.id, bossAttachmentId || null, fileName || null, mimeType || null, fileSize || null, sha256 || null, storedPath || null, resolvedStatus, resolvedOccurredAt]
      );
      attachmentId = result.rows[0]?.id || null;
    }

    if (resolvedStatus === 'downloaded') {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = 'resume_downloaded',
              resume_state = 'downloaded',
              resume_downloaded_at = $2,
              resume_path = coalesce($3, resume_path),
              resume_request_count = max(resume_request_count, 1),
              last_inbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [candidate.id, resolvedOccurredAt, storedPath || null]
      );
    } else {
      await this.pool.query(
        `
          update job_candidates
          set lifecycle_status = case
                when lifecycle_status = 'resume_downloaded' then lifecycle_status
                else 'resume_received'
              end,
              resume_state = case
                when resume_state = 'downloaded' then resume_state
                else 'received'
              end,
              resume_received_at = coalesce(resume_received_at, $2),
              resume_request_count = max(resume_request_count, 1),
              last_inbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [candidate.id, resolvedOccurredAt]
      );
    }

    await this.insertRunEvent({
      runId,
      attemptId,
      eventId,
      sequence,
      eventType: 'attachment_recorded',
      payload: {
        bossAttachmentId,
        status: resolvedStatus
      },
      occurredAt: resolvedOccurredAt
    });

    return {
      ok: true,
      attachmentId,
      alreadyProcessed
    };
  }

  async projectImportedEvent({ runId, attemptId, event }) {
    if (isProjectedCandidateImportEvent(event)) {
      const jobKey = getImportedField(event, 'jobKey');
      const bossEncryptGeekId = getImportedField(event, 'bossEncryptGeekId');
      if (!jobKey || !bossEncryptGeekId) {
        return false;
      }

      await this.upsertCandidate({
        runId,
        attemptId,
        eventId: event.eventId,
        sequence: event.sequence || null,
        occurredAt: event.occurredAt,
        jobKey,
        bossEncryptGeekId,
        name: getImportedField(event, 'name'),
        city: getImportedField(event, 'city'),
        education: getImportedField(event, 'education'),
        experience: getImportedField(event, 'experience'),
        school: getImportedField(event, 'school'),
        status: resolveImportedCandidateStatus(event),
        metadata: collectImportedCandidateMetadata(event)
      });

      if (isGreetImportEvent(event)) {
        await this.recordAction({
          runId,
          attemptId,
          eventId: event.eventId,
          sequence: event.sequence || null,
          occurredAt: event.occurredAt,
          actionType: 'greet_sent',
          dedupeKey: getImportedField(event, 'dedupeKey') || `greet:${jobKey}:${bossEncryptGeekId}`,
          jobKey,
          bossEncryptGeekId,
          payload: event.payload || {}
        });
      }

      return true;
    }

    if (isMessageImportEvent(event)) {
      const jobKey = getImportedField(event, 'jobKey');
      const bossEncryptGeekId = getImportedField(event, 'bossEncryptGeekId');
      const bossMessageId = getImportedField(event, 'bossMessageId');
      if (!bossEncryptGeekId || !bossMessageId) {
        return false;
      }

      await this.recordMessage({
        runId,
        attemptId,
        eventId: event.eventId,
        sequence: event.sequence || null,
        occurredAt: event.occurredAt,
        jobKey,
        bossEncryptGeekId,
        bossMessageId,
        direction: getImportedField(event, 'direction') || 'inbound',
        messageType: getImportedField(event, 'messageType') || 'text',
        contentText: getImportedField(event, 'contentText') || null,
        rawPayload: event.payload || {}
      });
      return true;
    }

    if (isResumeRequestImportEvent(event)) {
      const jobKey = getImportedField(event, 'jobKey');
      const bossEncryptGeekId = getImportedField(event, 'bossEncryptGeekId');
      if (!bossEncryptGeekId) {
        return false;
      }

      await this.recordAction({
        runId,
        attemptId,
        eventId: event.eventId,
        sequence: event.sequence || null,
        occurredAt: event.occurredAt,
        actionType: 'resume_request_sent',
        dedupeKey: getImportedField(event, 'dedupeKey') || `resume-request:${runId}:${bossEncryptGeekId}`,
        jobKey,
        bossEncryptGeekId,
        payload: event.payload || {}
      });
      return true;
    }

    if (isAttachmentImportEvent(event)) {
      const jobKey = getImportedField(event, 'jobKey');
      const bossEncryptGeekId = getImportedField(event, 'bossEncryptGeekId');
      if (!bossEncryptGeekId) {
        return false;
      }

      await this.recordAttachment({
        runId,
        attemptId,
        eventId: event.eventId,
        sequence: event.sequence || null,
        occurredAt: event.occurredAt,
        jobKey,
        bossEncryptGeekId,
        bossAttachmentId: getImportedField(event, 'bossAttachmentId') || null,
        fileName: getImportedField(event, 'fileName') || null,
        mimeType: getImportedField(event, 'mimeType') || null,
        fileSize: getImportedField(event, 'fileSize') || null,
        sha256: getImportedField(event, 'sha256') || null,
        storedPath: getImportedField(event, 'storedPath') || null,
        status: resolveImportedAttachmentStatus(event)
      });
      return true;
    }

    return false;
  }

  async hasDownloadedAttachment(bossEncryptGeekId, jobKey) {
    const result = await this.pool.query(
      `
        select 1
        from candidate_attachments ca
        join job_candidates jc on jc.id = ca.job_candidate_id
        join people p on p.id = jc.person_id
        join jobs j on j.id = jc.job_id
        where p.boss_encrypt_geek_id = $1
          and j.job_key = $2
          and ca.status = 'downloaded'
        limit 1
      `,
      [bossEncryptGeekId, jobKey]
    );
    return result.rows.length > 0;
  }

  async findLatestCandidateByGeekId(bossEncryptGeekId, jobKey) {
    if (jobKey) {
      const result = await this.pool.query(
        `
          select jc.id, jc.lifecycle_status as "lifecycleStatus"
          from job_candidates jc
          join people p on p.id = jc.person_id
          join jobs j on j.id = jc.job_id
          where p.boss_encrypt_geek_id = $1
            and j.job_key = $2
          order by jc.updated_at desc
          limit 1
        `,
        [bossEncryptGeekId, jobKey]
      );
      return result.rows[0] || null;
    }

    const result = await this.pool.query(
      `
        select jc.id, jc.lifecycle_status as "lifecycleStatus"
        from job_candidates jc
        join people p on p.id = jc.person_id
        where p.boss_encrypt_geek_id = $1
        order by jc.updated_at desc
        limit 1
      `,
      [bossEncryptGeekId]
    );

    return result.rows[0] || null;
  }

  async recordPersonContact({ bossEncryptGeekId, phone, wechat, occurredAt }) {
    if (!bossEncryptGeekId) {
      throw new Error('boss_encrypt_geek_id_missing');
    }
    const hasPhone = typeof phone === 'string' && phone.trim().length > 0;
    const hasWechat = typeof wechat === 'string' && wechat.trim().length > 0;
    if (!hasPhone && !hasWechat) {
      return { ok: false, reason: 'no_contact_value' };
    }
    const timestamp = occurredAt || new Date().toISOString();
    // SQLite(C 端)不认 ::text/::timestamptz cast 与 now() —— 该方法漏掉 sqlite 分支时,
    // followup-loop 落联系方式会整体进 catch:电话/微信丢失、collected 动作不记、跟进图不发。
    const result = this.isSqlite
      ? await this.pool.query(
        `
          update people
          set phone = case when $2 is not null and $2 <> '' then $2 else phone end,
              phone_collected_at = case
                when $2 is not null and $2 <> '' and phone_collected_at is null then $4
                else phone_collected_at
              end,
              wechat = case when $3 is not null and $3 <> '' then $3 else wechat end,
              wechat_collected_at = case
                when $3 is not null and $3 <> '' and wechat_collected_at is null then $4
                else wechat_collected_at
              end,
              updated_at = current_timestamp
          where boss_encrypt_geek_id = $1
          returning id, phone, wechat, phone_collected_at as "phoneCollectedAt", wechat_collected_at as "wechatCollectedAt"
        `,
        [bossEncryptGeekId, hasPhone ? phone.trim() : null, hasWechat ? wechat.trim() : null, timestamp]
      )
      : await this.pool.query(
      `
        update people
        set phone = case when $2::text is not null and $2::text <> '' then $2 else phone end,
            phone_collected_at = case
              when $2::text is not null and $2::text <> '' and phone_collected_at is null then $4::timestamptz
              else phone_collected_at
            end,
            wechat = case when $3::text is not null and $3::text <> '' then $3 else wechat end,
            wechat_collected_at = case
              when $3::text is not null and $3::text <> '' and wechat_collected_at is null then $4::timestamptz
              else wechat_collected_at
            end,
            updated_at = now()
        where boss_encrypt_geek_id = $1
        returning id, phone, wechat, phone_collected_at as "phoneCollectedAt", wechat_collected_at as "wechatCollectedAt"
      `,
      [bossEncryptGeekId, hasPhone ? phone.trim() : null, hasWechat ? wechat.trim() : null, timestamp]
      );
    if (!result.rows[0]) {
      return { ok: false, reason: 'person_not_found' };
    }
    return { ok: true, personId: result.rows[0].id, ...result.rows[0] };
  }

  async getCandidatePersistence(candidateId) {
    if (!candidateId) {
      return null;
    }

    const result = await this.pool.query(
      `
        select
          p.profile_metadata as "profileMetadata",
          jc.workflow_metadata as "workflowMetadata"
        from job_candidates jc
        join people p on p.id = jc.person_id
        where jc.id = $1
        limit 1
      `,
      [candidateId]
    );

    return result.rows[0] || null;
  }

  async resolveJobCandidateForWrite({ candidateId, bossEncryptGeekId, jobKey }) {
    if (candidateId) {
      const result = await this.pool.query(
        `
          select
            id,
            resume_state,
            last_resume_requested_at,
            resume_request_count
          from job_candidates
          where id = $1
          limit 1
        `,
        [candidateId]
      );

      return result.rows[0] || null;
    }

    if (!bossEncryptGeekId) {
      throw new Error('candidate_identifier_missing');
    }

    if (!jobKey) {
      throw new Error('job_key_required_for_geek_lookup');
    }

    if (bossEncryptGeekId && jobKey) {
      const result = await this.pool.query(
        `
          select
            jc.id,
            jc.resume_state,
            jc.last_resume_requested_at,
            jc.resume_request_count
          from job_candidates jc
          join people p on p.id = jc.person_id
          join jobs j on j.id = jc.job_id
          where p.boss_encrypt_geek_id = $1
            and j.job_key = $2
          order by jc.updated_at desc
          limit 1
        `,
        [bossEncryptGeekId, jobKey]
      );

      return result.rows[0] || null;
    }
  }

  async runHasSubstantiveEvents(runId) {
    const substantiveTypes = [
      'greet_sent', 'resume_downloaded', 'resume_request_sent',
      'run_message', 'run_action', 'attachment_recorded'
    ];
    const result = await this.pool.query(
      `
        select 1
        from sourcing_run_events
        where run_id = $1
          and event_type = any($2)
        limit 1
      `,
      [runId, substantiveTypes]
    );
    return result.rows.length > 0;
  }

  async runHasResumeIngestHandoff(runId) {
    const result = await this.pool.query(
      `
        select 1
        from sourcing_run_events
        where run_id = $1
          and event_type = 'nanobot_stream'
          and (
            (
              message like '%boss-resume-ingest%'
              and (
                message like '%--run-id%'
                or message like '%RUN_ID=%'
              )
            )
            or (
              message like '%Spawned subagent%'
              and message like '%boss-resume-ingest-%'
            )
          )
        limit 1
      `,
      [runId]
    );
    return result.rows.length > 0;
  }

  async getRunStatus(runId) {
    const result = await this.pool.query(
      `
        select status
        from sourcing_runs
        where id = $1
        limit 1
      `,
      [runId]
    );

    return result.rows[0]?.status || null;
  }

  async listRuns({ hrAccountId, departmentId, status, mode, dateFrom, dateTo, page = 1, pageSize = 20 } = {}) {
    if (this.isSqlite) {
      return this.#listRunsSqlite({ status, mode, dateFrom, dateTo, page, pageSize });
    }

    const conditions = [];
    const values = [];

    if (hrAccountId) {
      values.push(hrAccountId);
      conditions.push(`sr.hr_account_id = $${values.length}`);
    } else if (departmentId) {
      values.push(departmentId);
      conditions.push(`ha.department_id = $${values.length}`);
    }
    if (status) {
      values.push(status);
      conditions.push(`sr.status = $${values.length}`);
    }
    if (mode) {
      values.push(mode);
      conditions.push(`sr.mode = $${values.length}`);
    }
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`sr.created_at >= $${values.length}::date`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`sr.created_at < ($${values.length}::date + interval '1 day')`);
    }

    const whereClause = conditions.length ? 'where ' + conditions.join(' and ') : '';
    const offset = (page - 1) * pageSize;

    const countResult = await this.pool.query(`
      select count(*)::int as total
      from sourcing_runs sr
      left join hr_accounts ha on ha.id = sr.hr_account_id
      ${whereClause}
    `, values);

    const total = countResult.rows[0]?.total || 0;

    const queryValues = [...values, pageSize, offset];
    const result = await this.pool.query(`
      select
        sr.id,
        sr.run_key,
        sr.mode,
        sr.status,
        sr.attempt_count,
        sr.started_at,
        sr.completed_at,
        sr.created_at,
        sr.hr_account_id,
        j.job_key,
        j.job_name,
        ha.name as hr_name,
        sjr.scheduled_job_id,
        sj.cron_expression,
        (select count(*)::int from sourcing_run_events where run_id = sr.id) as event_count,
        (select count(*)::int from job_candidates where source_run_id = sr.id) as candidate_count
      from sourcing_runs sr
      left join jobs j on j.id = sr.job_id
      left join hr_accounts ha on ha.id = sr.hr_account_id
      left join scheduled_job_runs sjr on sjr.run_id = sr.id
      left join scheduled_jobs sj on sj.id = sjr.scheduled_job_id
      ${whereClause}
      order by sr.created_at desc
      limit $${queryValues.length - 1} offset $${queryValues.length}
    `, queryValues);

    return {
      items: result.rows,
      pagination: {
        page,
        pageSize,
        total,
        totalPages: Math.ceil(total / pageSize)
      }
    };
  }

  async #listRunsSqlite({ status, mode, dateFrom, dateTo, page = 1, pageSize = 20 } = {}) {
    const normalizedPage = Math.max(1, Number(page) || 1);
    const normalizedPageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
    const conditions = [];
    const values = [];

    if (status) {
      values.push(status);
      conditions.push(`sr.status = $${values.length}`);
    }
    if (mode) {
      values.push(mode);
      conditions.push(`sr.mode = $${values.length}`);
    }
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`date(sr.created_at) >= date($${values.length})`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`date(sr.created_at) <= date($${values.length})`);
    }

    const whereClause = conditions.length ? 'where ' + conditions.join(' and ') : '';
    const offset = (normalizedPage - 1) * normalizedPageSize;

    const countResult = await this.pool.query(`
      select count(*) as total
      from sourcing_runs sr
      ${whereClause}
    `, values);

    const total = Number(countResult.rows[0]?.total || 0);
    const queryValues = [...values, normalizedPageSize, offset];
    const result = await this.pool.query(`
      select
        sr.id,
        sr.run_key,
        sr.mode,
        sr.status,
        sr.attempt_count,
        sr.started_at,
        sr.completed_at,
        sr.created_at,
        null as hr_account_id,
        j.job_key,
        j.job_name,
        null as hr_name,
        null as scheduled_job_id,
        null as cron_expression,
        (select count(*) from sourcing_run_events where run_id = sr.id) as event_count,
        (select count(*) from job_candidates where source_run_id = sr.id) as candidate_count
      from sourcing_runs sr
      left join jobs j on j.id = sr.job_id
      ${whereClause}
      order by sr.created_at desc, sr.id desc
      limit $${queryValues.length - 1} offset $${queryValues.length}
    `, queryValues);

    return {
      items: result.rows.map((row) => ({
        ...row,
        event_count: Number(row.event_count || 0),
        candidate_count: Number(row.candidate_count || 0)
      })),
      pagination: {
        page: normalizedPage,
        pageSize: normalizedPageSize,
        total,
        totalPages: Math.ceil(total / normalizedPageSize)
      }
    };
  }

  async getRun(runId) {
    const result = await this.pool.query(
      `
        select
          id,
          run_key as "runKey",
          mode,
          status,
          attempt_count as "attemptCount",
          started_at as "startedAt",
          completed_at as "completedAt",
          created_at as "createdAt",
          updated_at as "updatedAt"
        from sourcing_runs
        where id = $1
        limit 1
      `,
      [runId]
    );

    return result.rows[0] || null;
  }

  async failReplacementRunsForRunId({ runId, occurredAt, message = 'replacement_run_created' }) {
    const result = await this.pool.query(
      `
        with origin as (
          select job_id, mode
          from sourcing_runs
          where id = $1
          limit 1
        )
        select sr.id
        from sourcing_runs sr
        join origin o
          on sr.job_id is not distinct from o.job_id
         and sr.mode = o.mode
        where sr.run_key = $2
          and sr.id <> $1
          and sr.status not in ('completed', 'failed')
        order by sr.id asc
      `,
      [runId, String(runId)]
    );

    const failedRunIds = [];
    for (const row of result.rows) {
      await this.failRun({
        runId: row.id,
        eventId: `replacement-run-failed:${runId}:${row.id}`,
        occurredAt,
        message,
        payload: {
          replacementForRunId: runId
        }
      });
      failedRunIds.push(row.id);
    }

    return {
      ok: true,
      failedRunIds
    };
  }

  async getLatestPhaseEvent(runId) {
    const result = await this.pool.query(
      `
        select
          id,
          event_type as "eventType",
          payload,
          occurred_at as "occurredAt"
        from sourcing_run_events
        where run_id = $1
          and event_type in ('phase_changed', 'context_snapshot_captured')
        order by id desc
        limit 1
      `,
      [runId]
    );

    return result.rows[0] || null;
  }

  async insertRunEvent({ runId, attemptId, eventId, sequence, eventType, payload, occurredAt }) {
    if (!runId || !eventId) {
      return;
    }

    if (this.isSqlite) {
      await this.pool.query(
        `
          insert into sourcing_run_events (
            run_id,
            attempt_id,
            event_id,
            sequence,
            stage,
            event_type,
            message,
            payload,
            occurred_at
          )
          values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
          on conflict (run_id, event_id) do nothing
        `,
        [
          runId,
          attemptId || null,
          eventId,
          sequence || null,
          'agent_callback',
          eventType,
          eventType,
          payload || {},
          occurredAt || new Date().toISOString()
        ]
      );
      return;
    }

    await this.pool.query(
      `
        insert into sourcing_run_events (
          run_id,
          attempt_id,
          event_id,
          sequence,
          stage,
          event_type,
          message,
          payload,
          occurred_at
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        on conflict (run_id, event_id) do nothing
      `,
      [
        runId,
        attemptId || null,
        eventId,
        sequence || null,
        'agent_callback',
        eventType,
        eventType,
        payload || {},
        occurredAt || new Date().toISOString()
      ]
    );
  }

  async listRunEvents(runId, { afterId = 0, limit = 100 } = {}) {
    const result = await this.pool.query(
      `
        select
          id,
          run_id as "runId",
          attempt_id as "attemptId",
          event_id as "eventId",
          sequence,
          stage,
          event_type as "eventType",
          message,
          payload,
          occurred_at as "occurredAt"
        from sourcing_run_events
        where run_id = $1
          and id > $2
        order by id asc
        limit $3
      `,
      [runId, afterId, limit]
    );

    return {
      items: result.rows
    };
  }

  async runNanobotForSchedule({ runId, jobKey, mode }) {
    if (this.runOrchestrator?.runSchedule) {
      return this.runOrchestrator.runSchedule({ runId, jobKey, mode });
    }

    if (!this.nanobotRunner) {
      throw new Error('nanobot_runner_not_configured');
    }

    const deterministicContextPrompt = await this._buildDeterministicContextPrompt({
      runId,
      jobKey,
      mode
    });
    const needsJobContext = mode === 'source' || mode === 'followup' || mode === 'chat';
    const jobContext = needsJobContext ? await this._getJobNanobotContext(jobKey) : {};
    const message = buildSchedulePrompt({
      mode,
      runId,
      jobKey,
      jobContext,
      deterministicContextPrompt
    });

    return this._runNanobotWithStreaming({ runId, message });
  }

  async runNanobotForJobSync({ runId }) {
    if (this.runOrchestrator?.runJobSync) {
      return this.runOrchestrator.runJobSync({ runId });
    }

    const { runner, instanceId } = await this._resolveRunnerForRun(runId);
    const hasRunner = runner || this.bossCliRunner;

    if (hasRunner && this.jobService) {
      try {
        if (instanceId) {
          await this.browserInstanceManager.markInstanceBusy(instanceId, runId);
        }
        const result = await this._runDeterministicJobSync({ runId, bossCliRunner: runner || this.bossCliRunner });
        return result;
      } catch (error) {
        if (!this.nanobotRunner) {
          throw error;
        }

        await this.recordRunEvent({
          runId,
          eventId: `boss-cli-sync-fallback:${runId}`,
          occurredAt: new Date().toISOString(),
          eventType: 'boss_cli_fallback_to_nanobot',
          stage: 'deterministic_sync',
          message: 'boss cli sync fallback to nanobot',
          payload: { reason: error.message }
        });
      } finally {
        if (instanceId) {
          await this.browserInstanceManager.releaseInstance(instanceId).catch(() => {});
        }
      }
    }

    if (!this.nanobotRunner) {
      throw new Error('nanobot_runner_not_configured');
    }

    const message = buildSyncPrompt({ runId });
    return this._runNanobotWithStreaming({ runId, message });
  }

  async _runDeterministicJobSync({ runId, bossCliRunner }) {
    const runner = bossCliRunner || this.bossCliRunner;
    const syncService = new DeterministicJobSyncService({
      bossCliRunner: runner,
      upsertJobsBatch: (payload) => this.jobService.upsertJobsBatch(payload),
      recordRunEvent: (payload) => this.recordRunEvent(payload)
    });
    return syncService.run({ runId });
  }


  _runNanobotWithStreaming({ runId, message }) {
    return this.nanobotExecutionService.run({ runId, message });
  }


  async _getJobNanobotContext(jobKey) {
    if (this.isSqlite) {
      const result = await this.pool.query(
        `
          select
            j.job_key,
            j.job_name,
            j.boss_encrypt_job_id,
            j.city,
            j.salary,
            j.jd_text,
            j.custom_requirement,
            j.enterprise_knowledge,
            j.reply_rule_prompt,
            j.recommend_filters,
            j.tag_filters,
            j.resume_keyword_filters,
            j.ai_filter_config,
            j.sourcing_customization,
            ba.boss_login_name,
            ba.display_name as boss_display_name
          from jobs j
          left join boss_accounts ba on ba.id = 1
          where j.job_key = $1
          limit 1
        `,
        [jobKey]
      );

      if (!result.rows[0]) {
        throw new Error('job_not_found');
      }

      const row = result.rows[0];
      return {
        jobKey: row.job_key || jobKey,
        jobName: row.job_name || '',
        bossEncryptJobId: row.boss_encrypt_job_id || '',
        hrAccountId: null,
        hrAccountName: row.boss_display_name || '本机 BOSS 账号',
        bossLoginName: row.boss_login_name || '',
        bossDisplayName: row.boss_display_name || '',
        externalAccountLogin: row.boss_login_name || row.boss_display_name || '',
        userEmail: '',
        city: row.city || '',
        salary: row.salary || '',
        jdText: row.jd_text || '',
        customRequirement: normalizeJobRequirement(row.custom_requirement),
        enterpriseKnowledge: normalizeJobRequirement(row.enterprise_knowledge),
        replyRulePrompt: normalizeJobRequirement(row.reply_rule_prompt),
        recommendFilters: parseSqliteJsonField(row.recommend_filters),
        tagFilters: parseSqliteJsonField(row.tag_filters),
        resumeKeywordFilters: parseSqliteJsonField(row.resume_keyword_filters),
        aiFilterConfig: parseSqliteJsonField(row.ai_filter_config),
        sourcingCustomization: parseSqliteJsonField(row.sourcing_customization)
      };
    }

    const result = await this.pool.query(
      `
        select
          j.job_key,
          j.job_name,
          j.boss_encrypt_job_id,
          j.hr_account_id,
          h.name as hr_account_name,
          ba.boss_login_name,
          ba.display_name as boss_display_name,
          u.email as user_email,
          j.city,
          j.salary,
          j.jd_text,
          j.custom_requirement,
          j.enterprise_knowledge,
          j.reply_rule_prompt,
          j.recommend_filters,
          j.tag_filters,
          j.resume_keyword_filters,
          j.ai_filter_config,
          j.sourcing_customization
        from jobs j
        left join hr_accounts h on h.id = j.hr_account_id
        left join lateral (
          select boss_login_name, display_name
          from boss_accounts
          where hr_account_id = j.hr_account_id
            and status = 'active'
          order by id desc
          limit 1
        ) ba on true
        left join users u on u.id = h.user_id
        where j.job_key = $1
        limit 1
      `,
      [jobKey]
    );

    if (!result.rows[0]) {
      throw new Error('job_not_found');
    }

    const row = result.rows[0];
    return {
      jobKey: row.job_key || jobKey,
      jobName: row.job_name || '',
      bossEncryptJobId: row.boss_encrypt_job_id || '',
      hrAccountId: row.hr_account_id || null,
      hrAccountName: row.hr_account_name || '',
      // portal sourcing-events 需要 boss_login_name 作为 external_account_login,
      // 老智聊推送只用 user_email;两套链路依据自己优先级 resolve(见 portal-ingest 的
      // resolveSourcingContext)。
      bossLoginName: row.boss_login_name || '',
      bossDisplayName: row.boss_display_name || '',
      externalAccountLogin: row.boss_login_name || row.user_email || '',
      userEmail: row.user_email || '',
      city: row.city || '',
      salary: row.salary || '',
      jdText: row.jd_text || '',
      customRequirement: normalizeJobRequirement(row.custom_requirement),
      enterpriseKnowledge: normalizeJobRequirement(row.enterprise_knowledge),
      replyRulePrompt: normalizeJobRequirement(row.reply_rule_prompt),
      recommendFilters: row.recommend_filters || null,
      tagFilters: row.tag_filters || null,
      resumeKeywordFilters: row.resume_keyword_filters || null,
      aiFilterConfig: row.ai_filter_config || null,
      sourcingCustomization: row.sourcing_customization || null
    };
  }

  async _buildDeterministicContextPrompt({ runId, jobKey, mode }) {
    if (this.deterministicContextService?.buildPrompt) {
      return this.deterministicContextService.buildPrompt({ runId, jobKey, mode });
    }

    if (!this.bossCliRunner || !runId) {
      return '';
    }

    return '';
  }


}

function normalizeJobRequirement(value) {
  const normalized = String(value || '').trim();
  return normalized || null;
}

function parseSqliteJsonField(value) {
  if (!value) return null;
  if (typeof value === 'object') return value;
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (_error) {
    return null;
  }
}

const VALID_LIFECYCLE_STATUSES = [
  'discovered',
  'skipped',
  'greeted',
  'responded',
  'resume_requested',
  'resume_received',
  'resume_downloaded'
];

function normalizeCandidateStatus(status) {
  if (VALID_LIFECYCLE_STATUSES.includes(status)) {
    return status;
  }
  return 'discovered';
}

function nextLocalDayStartIso(referenceDate = new Date()) {
  const next = new Date(referenceDate);
  next.setHours(24, 0, 0, 0);
  return next.toISOString();
}

function normalizeImportedEvent(rawEvent, { attemptId, sourceFile }) {
  const event = rawEvent && typeof rawEvent === 'object' ? rawEvent : {};
  const payload = event.payload && typeof event.payload === 'object' ? event.payload : {};
  const eventId = String(event.eventId || '').trim();
  const eventType = String(event.eventType || '').trim();

  if (!eventId) {
    throw new Error('import_event_id_missing');
  }

  if (!eventType) {
    throw new Error('import_event_type_missing');
  }

  return {
    ...event,
    attemptId: event.attemptId || attemptId || null,
    payload: payload,
    sourceFile: sourceFile || null,
    eventId,
    eventType
  };
}

function getImportedField(event, key) {
  if (event[key] !== undefined) {
    return event[key];
  }

  if (event.payload && event.payload[key] !== undefined) {
    return event.payload[key];
  }

  return null;
}

function collectImportedCandidateMetadata(event) {
  const metadata = {
    ...(event.payload?.metadata && typeof event.payload.metadata === 'object' ? event.payload.metadata : {}),
    ...(event.metadata && typeof event.metadata === 'object' ? event.metadata : {})
  };

  for (const key of [
    'expectId',
    'lid',
    'securityId',
    'isFriend',
    'position',
    'expectedSalary',
    'matchTier',
    'matchReasons',
    'redFlags',
    'resumeHighlights',
    'recentCompanies',
    'jobStability'
  ]) {
    const value = getImportedField(event, key);
    if (value !== null && value !== undefined) {
      metadata[key] = value;
    }
  }

  return metadata;
}

function isCandidateImportEvent(event) {
  return [
    'candidate_observed',
    'candidate_scored',
    'candidate_matched',
    'candidate_filtered_out',
    'candidate_greeted',
    'greet_sent'
  ].includes(event.eventType);
}

function isProjectedCandidateImportEvent(event) {
  return isGreetImportEvent(event);
}

function isGreetImportEvent(event) {
  return event.eventType === 'greet_sent' || event.eventType === 'candidate_greeted';
}

function isMessageImportEvent(event) {
  return event.eventType === 'message_recorded' || Boolean(getImportedField(event, 'bossMessageId'));
}

function isResumeRequestImportEvent(event) {
  return event.eventType === 'resume_request_sent';
}

function isAttachmentImportEvent(event) {
  return [
    'attachment_recorded',
    'resume_received',
    'resume_downloaded'
  ].includes(event.eventType) || Boolean(getImportedField(event, 'bossAttachmentId')) || Boolean(getImportedField(event, 'storedPath'));
}

function resolveImportedCandidateStatus(event) {
  const explicitStatus = getImportedField(event, 'status') || getImportedField(event, 'candidateStatus');
  if (explicitStatus) {
    return explicitStatus;
  }

  return isGreetImportEvent(event) ? 'greeted' : 'discovered';
}

function resolveImportedAttachmentStatus(event) {
  const explicitStatus = getImportedField(event, 'status');
  if (explicitStatus) {
    return explicitStatus;
  }

  return event.eventType === 'resume_downloaded' ? 'downloaded' : 'discovered';
}

module.exports = {
  AgentService
};
