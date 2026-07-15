const path = require('node:path');
const { DeterministicJobSyncService } = require('./deterministic-job-sync-service');
const {
  markCandidateSourceFromRun,
  markCandidateSourceFromAction,
  markCandidateSourceFromMessage,
  markCandidateSourceFromAttachment,
  markCandidateSourceFromRunEvent
} = require('./candidate-source-cache');
const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');
const { sqliteDateTimeExpr, sqliteShanghaiDateExpr } = require('./toc-automation/helpers');

const OUTBOUND_ACTIVITY_ACTION_TYPES = new Set([
  'exchange_phone_sent',
  'exchange_wechat_sent',
  'followup_image_sent'
]);

const INBOUND_ACTIVITY_ACTION_TYPES = new Set([
  'exchange_phone_collected',
  'exchange_wechat_collected'
]);

class AgentService {
  constructor({ pool, bossCliRunner = null, jobService = null, runOrchestrator = null, browserInstanceManager = null }) {
    this.pool = pool;
    this.bossCliRunner = bossCliRunner;
    this.jobService = jobService;
    this.runOrchestrator = runOrchestrator;
    this.browserInstanceManager = browserInstanceManager;
    this.deterministicJobSyncService = new DeterministicJobSyncService({
      bossCliRunner: this.bossCliRunner,
      upsertJobsBatch: (payload) => this.jobService.upsertJobsBatch(payload),
      recordRunEvent: (payload) => this.recordRunEvent(payload)
    });
  }

  async _resolveRunnerForRun(runId) {
    if (!this.browserInstanceManager) {
      return { runner: this.bossCliRunner, instanceId: null };
    }
    // 按本 run 归属账号取对的浏览器实例(account↔instance 隔离);查不到回退默认账号 1。
    // hrAccountId 形参在 ToC 承载 bossAccountId(沿用既有 seam)。
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    return this.browserInstanceManager.acquireRunner({ hrAccountId: bossAccountId, runId });
  }

  async _withBrowserWindowIsolation({ runner, runId, action }) {
    let lease = null;
    let leaseAcquisition = null;
    const onTargetBound = async () => {
      if (!runner?.acquireBrowserWindowIsolation) return;
      // 并发触发时共用同一次 acquire,否则两边都越过 !lease 检查各自拿 lease,先到的
      // 被覆盖后永远不会 release。失败后清空以保留原有的下次重试语义。
      if (!leaseAcquisition) {
        leaseAcquisition = (async () => {
          lease = await runner.acquireBrowserWindowIsolation({ runId });
          return lease;
        })();
        leaseAcquisition.catch(() => { leaseAcquisition = null; });
      }
      await leaseAcquisition;
    };
    try {
      return await action({ onTargetBound });
    } finally {
      await this._releaseBrowserResources({ windowIsolationLease: lease, runId, runner });
    }
  }

  async recoverBrowserWindowInteraction({ runId }) {
    let activeRunner = this.bossCliRunner;
    if (this.browserInstanceManager?.resolveRunnerForAccount) {
      const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
      activeRunner = await this.browserInstanceManager.resolveRunnerForAccount(bossAccountId) || activeRunner;
    }
    if (!activeRunner?.recoverBrowserWindowInteraction) {
      return { ok: true, recovered: false, skipped: 'browser_recovery_not_supported' };
    }
    return activeRunner.recoverBrowserWindowInteraction({ runId });
  }

  async _releaseBrowserResources({ windowIsolationLease, instanceId = null, runId, runner = null }) {
    let isolationReleaseError = null;
    if (windowIsolationLease?.release) {
      try {
        await windowIsolationLease.release();
      } catch (error) {
        isolationReleaseError = error;
        console.warn(`[agent-service] browser window unfreeze failed for run ${runId}: ${error.message}`);
      }
    }
    await this.#recordInputGuardDrops({ runner, runId });
    if (instanceId && this.browserInstanceManager) {
      await this.browserInstanceManager.releaseInstance(instanceId).catch(() => {});
    }
    if (isolationReleaseError) throw isolationReleaseError;
  }

  // 执行期掉守卫本身 fail-open 不阻断 run,但必须落 run 事件,否则真机上只有一条
  // 没人看得到的 console.warn。打点失败同样不能反过来影响 run 结果。
  async #recordInputGuardDrops({ runner, runId }) {
    let drops = [];
    try {
      drops = runner?.drainInputGuardDrops?.() || [];
    } catch {
      return;
    }
    if (drops.length === 0 || !runId) return;
    try {
      await this.recordRunEvent({
        runId,
        eventId: `input-guard-dropped:${runId}:${drops[0].droppedAt}:${drops.length}`,
        occurredAt: new Date().toISOString(),
        eventType: 'input_guard_dropped',
        stage: 'browser_isolation',
        message: 'input guard dropped during run',
        payload: { drops }
      });
    } catch (error) {
      console.warn(`[agent-service] failed to record input guard drops for run ${runId}: ${error.message}`);
    }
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

  async createRun({ runKey, jobKey, mode, hrAccountId, bossAccountId, planSlotRunId = null }) {
    return this.#createRunSqlite({ runKey, jobKey, mode, planSlotRunId, bossAccountId: bossAccountId ?? hrAccountId });
  }

  // bossAccountId 由路由/job-service 解析后透传;缺省回退默认账号 1(不查库)。
  #resolveBossAccountId(bossAccountId) {
    const n = Number(bossAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  // 从 run 反查其归属账号(候选人/消息/动作/附件写入据此隔离)。
  // 显式传了 runId 却反查不到账号时 fail-closed，避免退回无账号过滤后串账号；
  // 只有无 run 上下文的 legacy 调用才回退默认账号。
  async #resolveBossAccountIdFromRun(runId) {
    if (runId == null) return DEFAULT_BOSS_ACCOUNT_ID;
    const id = await this.#tryResolveBossAccountIdFromRun(runId);
    if (id) return id;
    throw new Error('run_account_not_found');
  }

  async #tryResolveBossAccountIdFromRun(runId) {
    if (runId != null) {
      try {
        const result = await this.pool.query(
          'select boss_account_id from sourcing_runs where id = $1 limit 1',
          [runId]
        );
        const id = Number(result.rows[0]?.boss_account_id);
        if (Number.isInteger(id) && id > 0) return id;
      } catch (_) { /* fallthrough */ }
    }
    return null;
  }

  #validateCandidateLookupInput({ candidateId, bossEncryptGeekId, jobKey } = {}) {
    if (candidateId) return;
    if (!bossEncryptGeekId) {
      throw new Error('candidate_identifier_missing');
    }
    if (!jobKey) {
      throw new Error('job_key_required_for_geek_lookup');
    }
  }

  // 该账号绑定的 browser_instance.id(1:1);缺省回退最小 instance id。
  async #resolveBrowserInstanceId(bossAccountId) {
    try {
      const result = await this.pool.query(
        'select id from browser_instances where boss_account_id = $1 limit 1',
        [bossAccountId]
      );
      if (result.rows[0]?.id) return result.rows[0].id;
    } catch (_) { /* fallthrough */ }
    return 1;
  }

  async #createRunSqlite({ runKey, jobKey, mode, planSlotRunId = null, bossAccountId }) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    let jobId = null;

    if (jobKey) {
      const jobResult = await this.pool.query(
        `
          select id
          from jobs
          where job_key = $1
            and boss_account_id = $2
          limit 1
        `,
        [jobKey, resolvedBossAccountId]
      );
      jobId = jobResult.rows[0]?.id || null;
    }

    if (!jobId && mode !== 'sync_jobs') {
      throw new Error('job_not_found');
    }

    const browserInstanceId = await this.#resolveBrowserInstanceId(resolvedBossAccountId);
    const runResult = await this.pool.query(
      `
        insert into sourcing_runs (run_key, job_id, mode, status, boss_account_id, browser_instance_id, plan_slot_run_id)
        values ($1, $2, $3, 'pending', $5, $6, $4)
        on conflict (run_key) do nothing
        returning id, run_key as "runKey", status, boss_account_id as "bossAccountId", job_id as "jobId", mode
      `,
      [runKey, jobId, mode, planSlotRunId, resolvedBossAccountId, browserInstanceId]
    );

    if (runResult.rows[0]) {
      return {
        id: runResult.rows[0].id,
        runKey: runResult.rows[0].runKey,
        status: runResult.rows[0].status
      };
    }

    // run_key 是全库唯一。多账号并发时若复用同一 run_key，绝不能把另一个账号的
    // run_id 当成本账号执行上下文返回；否则候选人/消息会按错误 boss_account_id 落库。
    const existingResult = await this.pool.query(
      `
        select id,
               run_key as "runKey",
               status,
               boss_account_id as "bossAccountId",
               job_id as "jobId",
               mode
          from sourcing_runs
         where run_key = $1
         limit 1
      `,
      [runKey]
    );
    const existing = existingResult.rows[0];
    if (!existing) {
      throw new Error('run_key_conflict_unresolved');
    }
    if (Number(existing.bossAccountId) !== Number(resolvedBossAccountId)) {
      throw new Error('run_key_account_conflict');
    }
    if (String(existing.mode || '') !== String(mode || '')) {
      throw new Error('run_key_mode_conflict');
    }
    if ((jobId || existing.jobId) && Number(existing.jobId || 0) !== Number(jobId || 0)) {
      throw new Error('run_key_job_conflict');
    }

    if (planSlotRunId) {
      await this.pool.query(
        `
          update sourcing_runs
             set plan_slot_run_id = coalesce(plan_slot_run_id, $2),
                 updated_at = current_timestamp
           where id = $1
        `,
        [existing.id, planSlotRunId]
      );
    }

    return {
      id: existing.id,
      runKey: existing.runKey,
      status: existing.status
    };
  }

  // ToC 单租户:run 无 hr 维度,恒返回 null(followup/source-loop 调用方据此走单账号路径)。
  async _resolveHrAccountIdFromRun() {
    return null;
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

    const inserted = result.rows.length > 0;

    if (runId) {
      try {
        await this.pool.query(
          `update sourcing_runs set updated_at = current_timestamp where id = $1 and status in ('pending', 'running')`,
          [runId]
        );
      } catch (_) {}
    }

    if (inserted) {
      await markCandidateSourceFromRunEvent(this.pool, {
        runId,
        eventType,
        payload
      });
    }

    return { ok: true, duplicated: !inserted };
  }

  async recordCandidateSighting({
    runId,
    bossAccountId,
    jobCandidateId,
    bossEncryptGeekId,
    bossEncryptJobId,
    uid,
    friendId,
    friendSource,
    uniqueId,
    candidateName,
    communicatedJobName,
    lastText,
    lastMsgId,
    lastTs,
    formateTime,
    unreadCount,
    unreadMidArr,
    relationLabelList,
    sourceLabel,
    snapshotPayload,
    routeStatus = 'pending'
  } = {}) {
    if (!bossEncryptGeekId) {
      throw new Error('boss_encrypt_geek_id_missing');
    }
    const resolvedBossAccountId = bossAccountId
      ? this.#resolveBossAccountId(bossAccountId)
      : await this.#resolveBossAccountIdFromRun(runId);
    const stableMessageKey = lastMsgId || lastTs || uniqueId || uid || friendId || 'snapshot';
    const sightingKey = [
      resolvedBossAccountId,
      bossEncryptGeekId,
      bossEncryptJobId || '',
      stableMessageKey
    ].join(':');
    const toJson = (value, fallback) => JSON.stringify(value == null ? fallback : value);
    const hasUnreadCount = unreadCount != null;
    const hasUnreadMidArr = Array.isArray(unreadMidArr);
    const hasRelationLabelList = Array.isArray(relationLabelList);
    const hasSnapshotPayload = snapshotPayload != null;
    const result = await this.pool.query(
      `
        insert into candidate_sightings (
          sighting_key,
          run_id,
          boss_account_id,
          job_candidate_id,
          boss_encrypt_geek_id,
          boss_encrypt_job_id,
          uid,
          friend_id,
          friend_source,
          unique_id,
          candidate_name,
          communicated_job_name,
          last_text,
          last_msg_id,
          last_ts,
          formate_time,
          unread_count,
          unread_mid_arr,
          relation_label_list,
          source_label,
          snapshot_payload,
          route_status
        )
        values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22)
        on conflict (sighting_key) do update
        set run_id = coalesce(excluded.run_id, candidate_sightings.run_id),
            job_candidate_id = coalesce(excluded.job_candidate_id, candidate_sightings.job_candidate_id),
            boss_encrypt_job_id = coalesce(excluded.boss_encrypt_job_id, candidate_sightings.boss_encrypt_job_id),
            uid = coalesce(excluded.uid, candidate_sightings.uid),
            friend_id = coalesce(excluded.friend_id, candidate_sightings.friend_id),
            friend_source = coalesce(excluded.friend_source, candidate_sightings.friend_source),
            unique_id = coalesce(excluded.unique_id, candidate_sightings.unique_id),
            candidate_name = coalesce(excluded.candidate_name, candidate_sightings.candidate_name),
            communicated_job_name = coalesce(excluded.communicated_job_name, candidate_sightings.communicated_job_name),
            last_text = coalesce(excluded.last_text, candidate_sightings.last_text),
            last_msg_id = coalesce(excluded.last_msg_id, candidate_sightings.last_msg_id),
            last_ts = coalesce(excluded.last_ts, candidate_sightings.last_ts),
            formate_time = coalesce(excluded.formate_time, candidate_sightings.formate_time),
            unread_count = case when $23 then excluded.unread_count else candidate_sightings.unread_count end,
            unread_mid_arr = case when $24 then excluded.unread_mid_arr else candidate_sightings.unread_mid_arr end,
            relation_label_list = case when $25 then excluded.relation_label_list else candidate_sightings.relation_label_list end,
            source_label = coalesce(excluded.source_label, candidate_sightings.source_label),
            snapshot_payload = case when $26 then excluded.snapshot_payload else candidate_sightings.snapshot_payload end,
            route_status = excluded.route_status,
            updated_at = current_timestamp
        returning id
      `,
      [
        sightingKey,
        runId || null,
        resolvedBossAccountId,
        jobCandidateId || null,
        bossEncryptGeekId,
        bossEncryptJobId || null,
        uid == null ? null : String(uid),
        friendId == null ? null : String(friendId),
        friendSource == null ? null : String(friendSource),
        uniqueId || null,
        candidateName || null,
        communicatedJobName || null,
        lastText || null,
        lastMsgId == null ? null : String(lastMsgId),
        Number.isFinite(Number(lastTs)) ? Number(lastTs) : null,
        formateTime || null,
        Number(unreadCount || 0) || 0,
        toJson(Array.isArray(unreadMidArr) ? unreadMidArr : [], []),
        toJson(Array.isArray(relationLabelList) ? relationLabelList : [], []),
        sourceLabel || null,
        toJson(snapshotPayload || {}, {}),
        routeStatus || 'pending',
        hasUnreadCount ? 1 : 0,
        hasUnreadMidArr ? 1 : 0,
        hasRelationLabelList ? 1 : 0,
        hasSnapshotPayload ? 1 : 0
      ]
    );
    const sightingId = result.rows[0]?.id || null;
    await this.recordRunEvent({
      runId,
      eventType: 'candidate_sighting_recorded',
      stage: 'agent_service',
      message: 'candidate sighting recorded',
      payload: {
        sightingId,
        bossEncryptGeekId,
        bossEncryptJobId: bossEncryptJobId || null,
        routeStatus: routeStatus || 'pending'
      }
    });
    return { ok: true, sightingId, sightingKey };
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

    // 该 run 归属账号:候选人/职位解析与隔离都以它为口径。
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);

    const personResult = await this.pool.query(
      `
        insert into people (
          boss_account_id,
          boss_encrypt_geek_id,
          name,
          city,
          education,
          experience,
          school,
          profile_metadata
        )
        values ($8, $1, $2, $3, $4, $5, $6, $7)
        on conflict (boss_account_id, boss_encrypt_geek_id) do update
        set name = coalesce(excluded.name, people.name),
            city = coalesce(excluded.city, people.city),
            education = coalesce(excluded.education, people.education),
            experience = coalesce(excluded.experience, people.experience),
            school = coalesce(excluded.school, people.school),
            profile_metadata = json_patch(coalesce(people.profile_metadata, '{}'), coalesce(excluded.profile_metadata, '{}')),
            updated_at = current_timestamp
        returning id
      `,
      [bossEncryptGeekId, name || null, city || null, education || null, experience || null, school || null, metadata || {}, bossAccountId]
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
          and boss_account_id = $2
        limit 1
      `,
      [jobKey, bossAccountId]
    );

    let jobId = jobResult.rows[0]?.id;
    if (!jobId && jobKey) {
      // jobKey 是浏览器线程暴露的真实岗位归属。它不属于当前 run 的账号时，
      // 不能回退到 run.job_id；否则会把 A 账号/岗位的会话挂到 B 账号 owner job 上。
      throw new Error('job_not_found');
    }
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

    const candidateId = candidateResult.rows[0]?.id || null;
    await markCandidateSourceFromRun(this.pool, {
      candidateId,
      runId,
      workflowMetadata: metadata || {}
    });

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
      candidateId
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
    const bossAccountId = runId != null ? await this.#resolveBossAccountIdFromRun(runId) : null;

    if (!resolvedId && bossEncryptGeekId && jobKey) {
      const params = [bossEncryptGeekId, jobKey];
      let accountFilter = '';
      if (bossAccountId != null) {
        params.push(bossAccountId);
        accountFilter = `and j.boss_account_id = $${params.length}`;
      }
      const lookup = await this.pool.query(
        `
          select jc.id
          from job_candidates jc
          join people p on p.id = jc.person_id
          join jobs j on j.id = jc.job_id
          where p.boss_encrypt_geek_id = $1
            and j.job_key = $2
            ${accountFilter}
          order by jc.updated_at desc
          limit 1
        `,
        params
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

    const bossAccountId = runId != null ? await this.#resolveBossAccountIdFromRun(runId) : null;
    const params = [bossEncryptGeekId, jobKey];
    let accountFilter = '';
    if (bossAccountId != null) {
      params.push(bossAccountId);
      accountFilter = `and j.boss_account_id = $${params.length}`;
    }
    const lookup = await this.pool.query(
      `
        select jc.id, jc.workflow_metadata
        from job_candidates jc
        join people p on p.id = jc.person_id
        join jobs j on j.id = jc.job_id
        where p.boss_encrypt_geek_id = $1
          and j.job_key = $2
          ${accountFilter}
          and jc.lifecycle_status = 'discovered'
        order by jc.updated_at desc
        limit 1
      `,
      params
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

  // pending → running 转换 + started_at = now。
  // 旧 scheduler-service 的 markRunStarted 会做同样的事；plan-dispatcher 起的 run
  // 之前没人调这个，整段执行期都停在 pending、started_at=NULL，
  // 任务执行记录里的"开始时间"全是空。
  // where status='pending' 防止 race 里把 completed/failed 行往回改。
  async markRunStarted({ runId, occurredAt } = {}) {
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

  async completeRun({ runId, eventId, attemptId, sequence, occurredAt, payload = {} }) {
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

  async failRun({ runId, eventId, attemptId, sequence, occurredAt, message, payload = {} }) {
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

  async stopRun({ runId, eventId, attemptId, sequence, occurredAt, message, payload = {} }) {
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

    const updateResult = await this.pool.query(
      `
        update sourcing_runs
        set status = $2,
            completed_at = $3,
            updated_at = current_timestamp
        where id = $1
          and status not in ('completed', 'failed', 'stopped')
      `,
      [runId, status, resolvedOccurredAt]
    );

    if ((updateResult.rowCount || 0) <= 0) {
      const latest = await this.pool.query('select status from sourcing_runs where id = $1 limit 1', [runId]);
      return { ok: true, status: latest.rows[0]?.status || null, duplicated: true };
    }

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
    return { ok: true, updatedCount: 0, blockedUntil: effectiveBlockedUntil };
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
    this.#validateCandidateLookupInput({ candidateId, bossEncryptGeekId, jobKey });
    const bossAccountId = runId != null ? await this.#resolveBossAccountIdFromRun(runId) : null;
    const jobCandidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey,
      bossAccountId
    });

    if (!jobCandidate) {
      throw new Error('candidate_not_found');
    }

    // created_at 用事件发生时间而非写库时间:补写/导入/跨午夜落库时,写库时间会把
    // 昨天的动作算进今天的自然日统计(首页日报与配额账本都按 created_at 上海日切)。
    // 归一化成与 current_timestamp 相同的 'YYYY-MM-DD HH:MM:SS'(UTC)格式,
    // 避免 ISO 'T' 分隔符与存量行混排时字符串排序错乱。
    const createdAt = (() => {
      const t = Date.parse(resolvedOccurredAt);
      if (!Number.isFinite(t)) return null;
      return new Date(t).toISOString().slice(0, 19).replace('T', ' ');
    })();
    // do nothing 会让「先落了个空 value、后来补到真值」的动作永远修不好:补偿写入撞唯一键
    // 被静默丢弃,payload.value 仍空,补偿队列每轮把它当未完成再捞出来(死循环)。
    // 改为:仅当既有 payload.value 为空、且新 payload.value 非空时,do update 覆盖 payload
    // (created_at 不动,保留原事件日归属)。真正的重复(既有已有值)仍走 do nothing。
    const actionResult = await this.pool.query(
      `
        insert into candidate_actions (job_candidate_id, action_type, dedupe_key, payload, created_at)
        values ($1, $2, $3, $4, coalesce($5, current_timestamp))
        on conflict (job_candidate_id, dedupe_key) do update
          set payload = excluded.payload
          where nullif(trim(coalesce(cast(json_extract(candidate_actions.payload, '$.value') as text), '')), '') is null
            and nullif(trim(coalesce(cast(json_extract(excluded.payload, '$.value') as text), '')), '') is not null
        returning id
      `,
      [jobCandidate.id, actionType, dedupeKey, payload, createdAt]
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

    if (actionResult.rows[0] && OUTBOUND_ACTIVITY_ACTION_TYPES.has(actionType)) {
      await this.pool.query(
        `
          update job_candidates
          set last_outbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [jobCandidate.id, resolvedOccurredAt]
      );
    }

    if (actionResult.rows[0] && INBOUND_ACTIVITY_ACTION_TYPES.has(actionType)) {
      await this.pool.query(
        `
          update job_candidates
          set last_inbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [jobCandidate.id, resolvedOccurredAt]
      );
    }

    if (actionResult.rows[0]) {
      await markCandidateSourceFromAction(this.pool, {
        candidateId: jobCandidate.id,
        runId,
        actionType
      });
    }

    if (runId) {
      const runEventPayload = INBOUND_ACTIVITY_ACTION_TYPES.has(actionType)
        ? (() => {
          const { value, ...safePayload } = payload || {};
          return { ...safePayload, hasValue: Boolean(value), valueRedacted: true };
        })()
        : payload;
      await this.recordRunEvent({
        runId,
        attemptId,
        eventId: resolvedEventId,
        sequence,
        occurredAt: resolvedOccurredAt,
        eventType: actionType,
        stage: 'agent_action',
        message: actionType,
        payload: runEventPayload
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
    this.#validateCandidateLookupInput({ candidateId, bossEncryptGeekId, jobKey });
    const bossAccountId = runId != null ? await this.#resolveBossAccountIdFromRun(runId) : null;
    const candidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey,
      bossAccountId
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

    if (direction === 'outbound' && result.rows[0]?.id && !skipCandidateStateUpdate) {
      await this.pool.query(
        `
          update job_candidates
          set last_outbound_at = $2,
              updated_at = current_timestamp
          where id = $1
        `,
        [candidate.id, resolvedOccurredAt]
      );
    }

    if (result.rows[0]?.id && (!skipCandidateStateUpdate || rawPayload?.source === 'followup_visible_thread_sync')) {
      await markCandidateSourceFromMessage(this.pool, {
        candidateId: candidate.id,
        runId,
        rawPayload
      });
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
    attachmentId,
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
    status,
    preserveLastInboundAt = false
  }) {
    return this.#recordAttachmentSqlite({
      runId,
      candidateId,
      attachmentId,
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
      status,
      preserveLastInboundAt
    });
  }

  async #recordAttachmentSqlite({
    runId,
    candidateId,
    attachmentId: requestedAttachmentId,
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
    status,
    preserveLastInboundAt
  }) {
    this.#validateCandidateLookupInput({ candidateId, bossEncryptGeekId, jobKey });
    const bossAccountId = runId != null ? await this.#resolveBossAccountIdFromRun(runId) : null;
    const candidate = await this.resolveJobCandidateForWrite({
      candidateId,
      bossEncryptGeekId,
      jobKey,
      bossAccountId
    });
    if (!candidate) {
      throw new Error('candidate_not_found');
    }

    const resolvedOccurredAt = occurredAt || new Date().toISOString();
    const resolvedStatus = status || 'discovered';
    let existing = null;
    if (requestedAttachmentId != null) {
      const resolvedAttachmentId = Number(requestedAttachmentId);
      if (!Number.isInteger(resolvedAttachmentId) || resolvedAttachmentId <= 0) {
        throw new Error('candidate_attachment_id_invalid');
      }
      const lookup = await this.pool.query(
        'select id from candidate_attachments where id = $1 and job_candidate_id = $2 limit 1',
        [resolvedAttachmentId, candidate.id]
      );
      existing = lookup.rows[0] || null;
      if (!existing) throw new Error('candidate_attachment_not_found');
    }
    if (!existing && bossAttachmentId) {
      const lookup = await this.pool.query(
        'select id from candidate_attachments where job_candidate_id = $2 and boss_attachment_id = $1 limit 1',
        [bossAttachmentId, candidate.id]
      );
      existing = lookup.rows[0] || null;
    }
    if (!existing && sha256) {
      const lookup = await this.pool.query(
        'select id from candidate_attachments where job_candidate_id = $2 and sha256 = $1 limit 1',
        [sha256, candidate.id]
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
      // lifecycle/resume_state/received/downloaded/path 由 candidate_attachment_downloaded_*
      // trigger 与 attachment 真值原子投影；这里仅维护“本次动作是否算新入站”的展示时间。
      await this.pool.query(
        `update job_candidates
            set last_inbound_at = case when $3 = 1 then last_inbound_at else $2 end,
                updated_at = current_timestamp
          where id = $1`,
        [candidate.id, resolvedOccurredAt, preserveLastInboundAt ? 1 : 0]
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

    await markCandidateSourceFromAttachment(this.pool, {
      candidateId: candidate.id,
      runId
    });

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

  async listResumeRecoveryCandidates({
    runId,
    limit = 2,
    // windowDays 保留形参兼容旧调用;真正限流改由 resume_download_recoveries 退避表承担,
    // 不再按年龄硬砍,避免「历史收到未下载」永久失去补下机会。
    // loadedEncryptUids 在 limit 前按 BOSS「全部会话」已加载 UID 过滤,避免历史队首挡住可定位项。
    windowDays = 3,
    now = new Date(),
    loadedEncryptUids = null
  } = {}) {
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const max = Math.max(1, Math.min(20, Math.floor(Number(limit) || 2)));
    void windowDays;
    const nowDate = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(nowDate.getTime())) throw new Error('resume_recovery_now_invalid');
    const nowIso = nowDate.toISOString();
    const loadedUids = Array.isArray(loadedEncryptUids)
      ? [...new Set(loadedEncryptUids.map((uid) => String(uid || '').trim()).filter(Boolean))]
      : null;
    if (loadedUids && loadedUids.length === 0) return [];
    const loadedUidsJson = loadedUids ? JSON.stringify(loadedUids) : null;
    const result = await this.pool.query(
      `select jc.id as "candidateId",
              p.boss_encrypt_geek_id as "encryptUid",
              p.name as name,
              j.job_key as "jobKey",
              jc.resume_received_at as "resumeReceivedAt",
              coalesce(rr.attempt_count, 0) as "recoveryAttemptCount",
              rr.last_attempt_at as "lastRecoveryAttemptAt",
              rr.next_attempt_at as "nextRecoveryAttemptAt",
              case when exists (
                select 1 from candidate_attachments downloaded_state
                 where downloaded_state.job_candidate_id = jc.id
                   and downloaded_state.status = 'downloaded'
              ) then 1 else 0 end as "downloadedAlready"
         from job_candidates jc
         join jobs j on j.id = jc.job_id
         join people p on p.id = jc.person_id
         left join resume_download_recoveries rr on rr.job_candidate_id = jc.id
        where j.boss_account_id = $1
          and jc.guard_status = 'active'
          and (
            (
              jc.resume_state = 'received'
              and not exists (
                select 1 from candidate_attachments downloaded
                 where downloaded.job_candidate_id = jc.id
                   and downloaded.status = 'downloaded'
              )
              and exists (
                select 1 from candidate_attachments pending
                 where pending.job_candidate_id = jc.id
                   and pending.status <> 'downloaded'
              )
            )
            or (
              rr.status = 'backoff'
              and exists (
                select 1 from candidate_attachments downloaded_after_attempt
                 where downloaded_after_attempt.job_candidate_id = jc.id
                   and downloaded_after_attempt.status = 'downloaded'
              )
            )
          )
          and coalesce(rr.status, 'backoff') <> 'completed'
          and (rr.next_attempt_at is null or datetime(rr.next_attempt_at) <= datetime($2))
          and (
            $4 is null
            or exists (
              select 1
                from json_each($4) loaded_uid
               where cast(loaded_uid.value as text) = p.boss_encrypt_geek_id
            )
          )
        order by coalesce(rr.next_attempt_at, jc.resume_received_at, jc.created_at) asc,
                 jc.id asc
        limit $3`,
      [bossAccountId, nowIso, max, loadedUidsJson]
    );
    const rows = result.rows || [];
    if (rows.length === 0) return [];

    const candidateIds = rows.map((row) => Number(row.candidateId));
    const placeholders = candidateIds.map((_, index) => `$${index + 1}`).join(', ');
    const attachmentResult = await this.pool.query(
      `select id,
              job_candidate_id as "candidateId",
              boss_attachment_id as "bossAttachmentId",
              file_name as "fileName",
              created_at as "createdAt"
         from candidate_attachments
        where job_candidate_id in (${placeholders})
          and status <> 'downloaded'
        order by job_candidate_id asc, created_at asc, id asc`,
      candidateIds
    );
    const attachmentsByCandidate = new Map();
    for (const attachment of attachmentResult.rows || []) {
      const key = Number(attachment.candidateId);
      const bucket = attachmentsByCandidate.get(key) || [];
      bucket.push(attachment);
      attachmentsByCandidate.set(key, bucket);
    }
    return rows.map((row) => {
      const pendingAttachments = attachmentsByCandidate.get(Number(row.candidateId)) || [];
      return {
        ...row,
        pendingAttachments,
        // 兼容旧调用/测试:首个未下载附件的 boss_attachment_id,补下成功时幂等更新同一行。
        knownBossAttachmentId: pendingAttachments[0]?.bossAttachmentId || null
      };
    });
  }

  async beginResumeRecoveryAttempt({ runId, candidateId, occurredAt = new Date().toISOString() } = {}) {
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const candidate = await this.resolveJobCandidateForWrite({ candidateId, bossAccountId });
    if (!candidate) throw new Error('candidate_not_found');
    const attemptDate = new Date(occurredAt);
    if (Number.isNaN(attemptDate.getTime())) throw new Error('resume_recovery_occurred_at_invalid');
    const existing = await this.pool.query(
      'select attempt_count from resume_download_recoveries where job_candidate_id = $1 limit 1',
      [candidate.id]
    );
    const attemptCount = Number(existing.rows[0]?.attempt_count || 0) + 1;
    const backoffMinutes = Math.min(24 * 60, 15 * (2 ** Math.min(attemptCount - 1, 7)));
    const nextAttemptAt = new Date(attemptDate.getTime() + backoffMinutes * 60_000).toISOString();
    await this.pool.query(
      `insert into resume_download_recoveries (
         boss_account_id, job_candidate_id, status, attempt_count,
         last_attempt_at, next_attempt_at, last_error, updated_at
       ) values ($1, $2, 'backoff', $3, $4, $5, 'attempt_in_progress', current_timestamp)
       on conflict (job_candidate_id) do update set
         boss_account_id = excluded.boss_account_id,
         status = 'backoff',
         attempt_count = excluded.attempt_count,
         last_attempt_at = excluded.last_attempt_at,
         next_attempt_at = excluded.next_attempt_at,
         last_error = excluded.last_error,
         updated_at = current_timestamp`,
      [bossAccountId, candidate.id, attemptCount, attemptDate.toISOString(), nextAttemptAt]
    );
    return { ok: true, attemptCount, nextAttemptAt };
  }

  async finishResumeRecoveryAttempt({ runId, candidateId, status, error = null } = {}) {
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const candidate = await this.resolveJobCandidateForWrite({ candidateId, bossAccountId });
    if (!candidate) throw new Error('candidate_not_found');
    const completed = status === 'completed';
    await this.pool.query(
      `update resume_download_recoveries
          set status = $2,
              next_attempt_at = case when $2 = 'completed' then null else next_attempt_at end,
              last_error = $3,
              updated_at = current_timestamp
        where job_candidate_id = $1
          and boss_account_id = $4`,
      [candidate.id, completed ? 'completed' : 'backoff', completed ? null : String(error || 'resume_recovery_failed').slice(0, 1000), bossAccountId]
    );
    return { ok: true, status: completed ? 'completed' : 'backoff' };
  }

  // 电话/微信补采清单:交换动作已确认,但当前 job_candidate 仍缺对应 collected action。
  // people 上的值跨岗位共享,只能作为免开浏览器的本地补写来源,不能作为队列完成条件。
  async listContactRecoveryCandidates({
    runId,
    limit = 2,
    windowDays = 3,
    now = new Date()
  } = {}) {
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const max = Math.max(1, Math.min(20, Math.floor(Number(limit) || 2)));
    void windowDays;
    const nowDate = now instanceof Date ? now : new Date(now);
    if (Number.isNaN(nowDate.getTime())) throw new Error('contact_recovery_now_invalid');
    const result = await this.pool.query(
      `with latest_exchange as (
         select ca.job_candidate_id as candidate_id,
                max(case when ca.action_type = 'exchange_phone_sent' then ca.created_at end) as phone_sent_at,
                max(case when ca.action_type = 'exchange_wechat_sent' then ca.created_at end) as wechat_sent_at
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
          where j.boss_account_id = $1
            and ca.action_type in ('exchange_phone_sent', 'exchange_wechat_sent')
          group by ca.job_candidate_id
       ), missing_contact as (
         select le.candidate_id, 'phone' as contact_type, le.phone_sent_at as sent_at
           from latest_exchange le
          where le.phone_sent_at is not null
            and not exists (
              select 1 from candidate_actions collected
               where collected.job_candidate_id = le.candidate_id
                 and collected.action_type = 'exchange_phone_collected'
                 and nullif(trim(coalesce(cast(json_extract(collected.payload, '$.value') as text), '')), '') is not null
            )
         union all
         select le.candidate_id, 'wechat' as contact_type, le.wechat_sent_at as sent_at
           from latest_exchange le
          where le.wechat_sent_at is not null
            and not exists (
              select 1 from candidate_actions collected
               where collected.job_candidate_id = le.candidate_id
                 and collected.action_type = 'exchange_wechat_collected'
                 and nullif(trim(coalesce(cast(json_extract(collected.payload, '$.value') as text), '')), '') is not null
            )
       ), due_contact as (
         select mc.candidate_id,
                mc.contact_type,
                mc.sent_at,
                cr.next_attempt_at
           from missing_contact mc
           left join contact_recoveries cr
             on cr.job_candidate_id = mc.candidate_id
            and cr.contact_type = mc.contact_type
          -- due = 从未安排过(left join 空 → next_attempt_at 为 null)或退避已到期。
          -- 业务真源是岗位级 collected action(见 missing_contact),不是 cr.status:completed
          -- 但真值仍缺时,candidate 必须留在队列继续补(靠 recordAction 修空 payload 收敛)。
          -- 旧代码额外挂 cr.status='completed' 分支属冗余(completed 时 next_attempt_at 已
          -- 置 null,已被下面 is null 覆盖),删除以免读成「完成即到期反复重试」的错误意图。
          where cr.next_attempt_at is null
             or datetime(cr.next_attempt_at) <= datetime($2)
       )
       select jc.id as "candidateId",
              p.boss_encrypt_geek_id as "encryptUid",
              p.name as name,
              j.job_key as "jobKey",
              max(case when dc.contact_type = 'phone' then 1 else 0 end) as "needPhone",
              max(case when dc.contact_type = 'wechat' then 1 else 0 end) as "needWechat",
              max(case when dc.contact_type = 'phone' then dc.sent_at end) as "phoneSentAt",
              max(case when dc.contact_type = 'wechat' then dc.sent_at end) as "wechatSentAt",
              p.phone as "storedPhone",
              p.wechat as "storedWechat",
              min(coalesce(dc.next_attempt_at, dc.sent_at)) as "recoveryDueAt"
         from due_contact dc
         join job_candidates jc on jc.id = dc.candidate_id
         join jobs j on j.id = jc.job_id
         join people p on p.id = jc.person_id
        where j.boss_account_id = $1
          and jc.guard_status = 'active'
        group by jc.id, p.boss_encrypt_geek_id, p.name, j.job_key, p.phone, p.wechat
        order by "recoveryDueAt" asc, jc.id asc
        limit $3`,
      [bossAccountId, nowDate.toISOString(), max]
    );
    return (result.rows || []).map((row) => ({
      ...row,
      needPhone: Number(row.needPhone) === 1,
      needWechat: Number(row.needWechat) === 1
    }));
  }

  async beginContactRecoveryAttempts({
    runId,
    candidateId,
    contactTypes,
    occurredAt = new Date().toISOString()
  } = {}) {
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const candidate = await this.resolveJobCandidateForWrite({ candidateId, bossAccountId });
    if (!candidate) throw new Error('candidate_not_found');
    const types = [...new Set(Array.isArray(contactTypes) ? contactTypes : [])]
      .filter((type) => type === 'phone' || type === 'wechat');
    if (types.length === 0) throw new Error('contact_recovery_type_required');
    const attemptDate = new Date(occurredAt);
    if (Number.isNaN(attemptDate.getTime())) throw new Error('contact_recovery_occurred_at_invalid');
    const attempts = [];
    for (const contactType of types) {
      const existing = await this.pool.query(
        `select attempt_count
           from contact_recoveries
          where job_candidate_id = $1 and contact_type = $2
          limit 1`,
        [candidate.id, contactType]
      );
      const attemptCount = Number(existing.rows[0]?.attempt_count || 0) + 1;
      const backoffMinutes = Math.min(24 * 60, 15 * (2 ** Math.min(attemptCount - 1, 7)));
      const nextAttemptAt = new Date(attemptDate.getTime() + backoffMinutes * 60_000).toISOString();
      await this.pool.query(
        `insert into contact_recoveries (
           boss_account_id, job_candidate_id, contact_type, status, attempt_count,
           last_attempt_at, next_attempt_at, last_error, updated_at
         ) values ($1, $2, $3, 'backoff', $4, $5, $6, 'attempt_in_progress', current_timestamp)
         on conflict (job_candidate_id, contact_type) do update set
           boss_account_id = excluded.boss_account_id,
           status = 'backoff',
           attempt_count = excluded.attempt_count,
           last_attempt_at = excluded.last_attempt_at,
           next_attempt_at = excluded.next_attempt_at,
           last_error = excluded.last_error,
           updated_at = current_timestamp`,
        [bossAccountId, candidate.id, contactType, attemptCount, attemptDate.toISOString(), nextAttemptAt]
      );
      attempts.push({ contactType, attemptCount, nextAttemptAt });
    }
    return { ok: true, attempts };
  }

  async finishContactRecoveryAttempt({ runId, candidateId, contactType, status, error = null } = {}) {
    if (contactType !== 'phone' && contactType !== 'wechat') {
      throw new Error('contact_recovery_type_invalid');
    }
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const candidate = await this.resolveJobCandidateForWrite({ candidateId, bossAccountId });
    if (!candidate) throw new Error('candidate_not_found');
    const completed = status === 'completed';
    await this.pool.query(
      `update contact_recoveries
          set status = $3,
              next_attempt_at = case when $3 = 'completed' then null else next_attempt_at end,
              last_error = $4,
              updated_at = current_timestamp
        where job_candidate_id = $1
          and contact_type = $2
          and boss_account_id = $5`,
      [
        candidate.id,
        contactType,
        completed ? 'completed' : 'backoff',
        completed ? null : String(error || 'contact_recovery_failed').slice(0, 1000),
        bossAccountId
      ]
    );
    return { ok: true, status: completed ? 'completed' : 'backoff' };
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

  async hasDownloadedAttachment(bossEncryptGeekId, jobKey, { bossAccountId = null, runId = null } = {}) {
    let resolvedBossAccountId = null;
    if (Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0) {
      resolvedBossAccountId = Number(bossAccountId);
    } else if (runId != null) {
      resolvedBossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    }
    const params = [bossEncryptGeekId, jobKey];
    let accountFilter = '';
    if (resolvedBossAccountId != null) {
      params.push(resolvedBossAccountId);
      accountFilter = `and j.boss_account_id = $${params.length}`;
    }
    const result = await this.pool.query(
      `
        select 1
        from candidate_attachments ca
        join job_candidates jc on jc.id = ca.job_candidate_id
        join people p on p.id = jc.person_id
        join jobs j on j.id = jc.job_id
        where p.boss_encrypt_geek_id = $1
          and j.job_key = $2
          ${accountFilter}
          and ca.status = 'downloaded'
        limit 1
      `,
      params
    );
    return result.rows.length > 0;
  }

  // 按 job_candidates 主键直查来源类型 —— candidateId 本身已绑定具体账号的行,天然账号隔离,
  // 是发图/发话术按主搜/主投分流时的首选(避免 geekId+jobKey 在多账号下串账号)。
  async findCandidateSourceTypeById(candidateId) {
    if (!candidateId || !this.pool) return null;
    const result = await this.pool.query(
      'select candidate_source_type as "candidateSourceType" from job_candidates where id = $1 limit 1',
      [candidateId]
    );
    return result.rows[0]?.candidateSourceType || null;
  }

  // bossAccountId 给定时按账号过滤(同 job_key/geek_id 可跨账号存在,不过滤会串账号)。
  async findLatestCandidateByGeekId(bossEncryptGeekId, jobKey, bossAccountId = null) {
    if (jobKey) {
      const params = [bossEncryptGeekId, jobKey];
      let accountFilter = '';
      if (bossAccountId != null) {
        params.push(bossAccountId);
        accountFilter = `and j.boss_account_id = $${params.length}`;
      }
      const result = await this.pool.query(
        `
          select jc.id, jc.lifecycle_status as "lifecycleStatus", jc.candidate_source_type as "candidateSourceType"
          from job_candidates jc
          join people p on p.id = jc.person_id
          join jobs j on j.id = jc.job_id
          where p.boss_encrypt_geek_id = $1
            and j.job_key = $2
            ${accountFilter}
          order by jc.updated_at desc
          limit 1
        `,
        params
      );
      return result.rows[0] || null;
    }

    const params = [bossEncryptGeekId];
    let accountJoin = '';
    let accountFilter = '';
    if (bossAccountId != null) {
      params.push(bossAccountId);
      accountJoin = 'join jobs j on j.id = jc.job_id';
      accountFilter = `and j.boss_account_id = $${params.length}`;
    }
    const result = await this.pool.query(
      `
        select jc.id, jc.lifecycle_status as "lifecycleStatus", jc.candidate_source_type as "candidateSourceType"
        from job_candidates jc
        join people p on p.id = jc.person_id
        ${accountJoin}
        where p.boss_encrypt_geek_id = $1
          ${accountFilter}
        order by jc.updated_at desc
        limit 1
      `,
      params
    );

    return result.rows[0] || null;
  }

  async findPersonContactByGeekId({ bossEncryptGeekId, runId = null, bossAccountId = null } = {}) {
    if (!bossEncryptGeekId) return null;
    const resolvedBossAccountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0
      ? Number(bossAccountId)
      : (runId != null ? await this.#resolveBossAccountIdFromRun(runId) : DEFAULT_BOSS_ACCOUNT_ID);
    const result = await this.pool.query(
      `
        select
          id,
          phone,
          wechat,
          phone_collected_at as "phoneCollectedAt",
          wechat_collected_at as "wechatCollectedAt"
        from people
        where boss_encrypt_geek_id = $1
          and boss_account_id = $2
        limit 1
      `,
      [bossEncryptGeekId, resolvedBossAccountId]
    );
    return result.rows[0] || null;
  }

  async findJobCandidateContact({ candidateId, bossEncryptGeekId, jobKey, runId = null, bossAccountId = null } = {}) {
    const resolvedBossAccountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0
      ? Number(bossAccountId)
      : (runId != null ? await this.#resolveBossAccountIdFromRun(runId) : DEFAULT_BOSS_ACCOUNT_ID);

    let resolvedCandidateId = Number.isInteger(Number(candidateId)) && Number(candidateId) > 0
      ? Number(candidateId)
      : null;

    if (resolvedCandidateId) {
      const params = [resolvedCandidateId];
      let accountFilter = '';
      if (resolvedBossAccountId != null) {
        params.push(resolvedBossAccountId);
        accountFilter = `and j.boss_account_id = $${params.length}`;
      }
      const candidateResult = await this.pool.query(
        `
          select jc.id
          from job_candidates jc
          join jobs j on j.id = jc.job_id
          where jc.id = $1
            ${accountFilter}
          limit 1
        `,
        params
      );
      resolvedCandidateId = candidateResult.rows[0]?.id || null;
    } else if (bossEncryptGeekId && jobKey) {
      const jobCandidate = await this.resolveJobCandidateForWrite({
        bossEncryptGeekId,
        jobKey,
        bossAccountId: resolvedBossAccountId
      });
      resolvedCandidateId = jobCandidate?.id || null;
    }

    if (!resolvedCandidateId) return null;

    const result = await this.pool.query(
      `
        select
          $1 as id,
          (
            select cast(json_extract(ca.payload, '$.value') as text)
            from candidate_actions ca
            where ca.job_candidate_id = $1
              and ca.action_type = 'exchange_phone_collected'
              and nullif(trim(coalesce(cast(json_extract(ca.payload, '$.value') as text), '')), '') is not null
            order by ${sqliteDateTimeExpr('ca.created_at')} desc, ca.id desc
            limit 1
          ) as phone,
          (
            select ca.created_at
            from candidate_actions ca
            where ca.job_candidate_id = $1
              and ca.action_type = 'exchange_phone_collected'
              and nullif(trim(coalesce(cast(json_extract(ca.payload, '$.value') as text), '')), '') is not null
            order by ${sqliteDateTimeExpr('ca.created_at')} desc, ca.id desc
            limit 1
          ) as "phoneCollectedAt",
          (
            select cast(json_extract(ca.payload, '$.value') as text)
            from candidate_actions ca
            where ca.job_candidate_id = $1
              and ca.action_type = 'exchange_wechat_collected'
              and nullif(trim(coalesce(cast(json_extract(ca.payload, '$.value') as text), '')), '') is not null
            order by ${sqliteDateTimeExpr('ca.created_at')} desc, ca.id desc
            limit 1
          ) as wechat,
          (
            select ca.created_at
            from candidate_actions ca
            where ca.job_candidate_id = $1
              and ca.action_type = 'exchange_wechat_collected'
              and nullif(trim(coalesce(cast(json_extract(ca.payload, '$.value') as text), '')), '') is not null
            order by ${sqliteDateTimeExpr('ca.created_at')} desc, ca.id desc
            limit 1
          ) as "wechatCollectedAt"
      `,
      [resolvedCandidateId]
    );
    return result.rows[0] || null;
  }

  async recordPersonContact({ bossEncryptGeekId, phone, wechat, occurredAt, runId = null, bossAccountId = null }) {
    if (!bossEncryptGeekId) {
      throw new Error('boss_encrypt_geek_id_missing');
    }
    const hasPhone = typeof phone === 'string' && phone.trim().length > 0;
    const hasWechat = typeof wechat === 'string' && wechat.trim().length > 0;
    if (!hasPhone && !hasWechat) {
      return { ok: false, reason: 'no_contact_value' };
    }
    const timestamp = occurredAt || new Date().toISOString();
    const resolvedBossAccountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0
      ? Number(bossAccountId)
      : (runId != null ? await this.#resolveBossAccountIdFromRun(runId) : DEFAULT_BOSS_ACCOUNT_ID);
    // SQLite(C 端)不认 ::text/::timestamptz cast 与 now() —— 该方法漏掉 sqlite 分支时,
    // followup-loop 落联系方式会整体进 catch:电话/微信丢失、collected 动作不记、跟进图不发。
    const result = await this.pool.query(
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
          and boss_account_id = $5
        returning id, phone, wechat, phone_collected_at as "phoneCollectedAt", wechat_collected_at as "wechatCollectedAt"
      `,
      [bossEncryptGeekId, hasPhone ? phone.trim() : null, hasWechat ? wechat.trim() : null, timestamp, resolvedBossAccountId]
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

  async resolveJobCandidateForWrite({ candidateId, bossEncryptGeekId, jobKey, bossAccountId = null }) {
    const resolvedBossAccountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0
      ? Number(bossAccountId)
      : null;
    if (candidateId) {
      if (resolvedBossAccountId == null) {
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

      const result = await this.pool.query(
        `
          select
            jc.id,
            jc.resume_state,
            jc.last_resume_requested_at,
            jc.resume_request_count
          from job_candidates jc
          join jobs j on j.id = jc.job_id
          where jc.id = $1
            and j.boss_account_id = $2
          limit 1
        `,
        [candidateId, resolvedBossAccountId]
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
      const params = [bossEncryptGeekId, jobKey];
      let accountFilter = '';
      if (resolvedBossAccountId != null) {
        params.push(resolvedBossAccountId);
        accountFilter = `and j.boss_account_id = $${params.length}`;
      }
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
            ${accountFilter}
          order by jc.updated_at desc
          limit 1
        `,
        params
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
          and event_type = 'automation_stream'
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

  async listRuns({ hrAccountId, departmentId, status, mode, dateFrom, dateTo, page = 1, pageSize = 20, bossAccountId } = {}) {
    return this.#listRunsSqlite({ status, mode, dateFrom, dateTo, page, pageSize, bossAccountId });
  }

  async #listRunsSqlite({ status, mode, dateFrom, dateTo, page = 1, pageSize = 20, bossAccountId } = {}) {
    const normalizedPage = Math.max(1, Number(page) || 1);
    const normalizedPageSize = Math.min(100, Math.max(1, Number(pageSize) || 20));
    const conditions = [];
    const values = [];

    // 运行记录按账号隔离:sourcing_runs.boss_account_id(createRun 已写入正确账号)。
    if (Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0) {
      values.push(Number(bossAccountId));
      conditions.push(`sr.boss_account_id = $${values.length}`);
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
      conditions.push(`${sqliteShanghaiDateExpr('sr.created_at')} >= date($${values.length})`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`${sqliteShanghaiDateExpr('sr.created_at')} <= date($${values.length})`);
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

    // 方言无关:此前 SQLite / PG 两分支的 SQL 与参数逐字相同(空白归一后字节一致),
    // 故合并为单路。occurred_at 缺省用 ISO 串,经 SqlitePool/PG 各自处理。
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
        eventId,
        sequence || null,
        'agent_callback',
        eventType,
        eventType,
        payload || {},
        occurredAt || new Date().toISOString()
      ]
    );

    if (result.rows[0]) {
      await markCandidateSourceFromRunEvent(this.pool, {
        runId,
        eventType,
        payload: payload || {}
      });
    }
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

  async runJobSync({ runId }) {
    if (this.runOrchestrator?.runJobSync) {
      return this.runOrchestrator.runJobSync({ runId });
    }

    const { runner, instanceId } = await this._resolveRunnerForRun(runId);
    const hasRunner = runner || this.bossCliRunner;
    if (!hasRunner || !this.jobService) {
      throw new Error('boss_cli_runner_not_configured');
    }

    try {
      if (instanceId) {
        await this.browserInstanceManager.markInstanceBusy(instanceId, runId);
      }
      const activeRunner = runner || this.bossCliRunner;
      return await this._withBrowserWindowIsolation({
        runner: activeRunner,
        runId,
        action: ({ onTargetBound }) => this._runDeterministicJobSync({
          runId,
          bossCliRunner: activeRunner,
          onTargetBound
        })
      });
    } finally {
      if (instanceId) {
        await this.browserInstanceManager.releaseInstance(instanceId).catch(() => {});
      }
    }
  }

  async _runDeterministicJobSync({ runId, bossCliRunner, onTargetBound }) {
    const runner = bossCliRunner || this.bossCliRunner;
    const syncService = new DeterministicJobSyncService({
      bossCliRunner: runner,
      upsertJobsBatch: (payload) => this.jobService.upsertJobsBatch(payload),
      recordRunEvent: (payload) => this.recordRunEvent(payload)
    });
    return syncService.run({ runId, onTargetBound });
  }

  async runJobShelfAction({ runId, bossEncryptJobId, action }) {
    const { runner, instanceId } = await this._resolveRunnerForRun(runId);
    const activeRunner = runner || this.bossCliRunner;
    if (!activeRunner?.setJobShelfState) {
      throw new Error('boss_cli_runner_not_configured');
    }

    let windowIsolationLease = null;
    try {
      await this.recordRunEvent({
        runId,
        eventId: `job-shelf-bind-started:${runId}:${action}`,
        occurredAt: new Date().toISOString(),
        eventType: 'boss_cli_bind_started',
        stage: 'job_shelf',
        message: 'boss cli bind started',
        payload: { mode: 'job_shelf', action, bossEncryptJobId }
      });
      if (typeof activeRunner.bindTarget === 'function') {
        await activeRunner.bindTarget({
          runId,
          mode: 'job_shelf',
          jobId: bossEncryptJobId
        });
      }
      if (activeRunner.acquireBrowserWindowIsolation) {
        windowIsolationLease = await activeRunner.acquireBrowserWindowIsolation({ runId });
      }
      await this.recordRunEvent({
        runId,
        eventId: `job-shelf-command-started:${runId}:${action}`,
        occurredAt: new Date().toISOString(),
        eventType: 'boss_cli_command_started',
        stage: 'job_shelf',
        message: 'boss cli job shelf action started',
        payload: { mode: 'job_shelf', action, bossEncryptJobId }
      });
      const result = await activeRunner.setJobShelfState({
        runId,
        jobId: bossEncryptJobId,
        action
      });
      await this.recordRunEvent({
        runId,
        eventId: `job-shelf-command-succeeded:${runId}:${action}`,
        occurredAt: new Date().toISOString(),
        eventType: 'boss_cli_command_succeeded',
        stage: 'job_shelf',
        message: 'boss cli job shelf action succeeded',
        payload: { mode: 'job_shelf', action, bossEncryptJobId, result }
      });
      return result;
    } finally {
      await this._releaseBrowserResources({ windowIsolationLease, instanceId, runId, runner: activeRunner });
    }
  }

  async runJobDetailSync({ runId, bossEncryptJobId }) {
    const { runner, instanceId } = await this._resolveRunnerForRun(runId);
    const activeRunner = runner || this.bossCliRunner;
    if (!activeRunner?.getJobDetail) {
      throw new Error('boss_cli_runner_not_configured');
    }

    let windowIsolationLease = null;
    try {
      await this.recordRunEvent({
        runId,
        eventId: `job-detail-bind-started:${runId}:${bossEncryptJobId}`,
        occurredAt: new Date().toISOString(),
        eventType: 'boss_cli_bind_started',
        stage: 'job_detail_sync',
        message: 'boss cli bind started',
        payload: { mode: 'job_detail_sync', bossEncryptJobId }
      });
      if (typeof activeRunner.bindTarget === 'function') {
        await activeRunner.bindTarget({
          runId,
          mode: 'job_detail_sync',
          jobId: bossEncryptJobId
        });
      }
      if (activeRunner.acquireBrowserWindowIsolation) {
        windowIsolationLease = await activeRunner.acquireBrowserWindowIsolation({ runId });
      }
      await this.recordRunEvent({
        runId,
        eventId: `job-detail-command-started:${runId}:${bossEncryptJobId}`,
        occurredAt: new Date().toISOString(),
        eventType: 'boss_cli_command_started',
        stage: 'job_detail_sync',
        message: 'boss cli job detail started',
        payload: { mode: 'job_detail_sync', bossEncryptJobId }
      });
      const result = await activeRunner.getJobDetail({
        runId,
        jobId: bossEncryptJobId
      });
      await this.recordRunEvent({
        runId,
        eventId: `job-detail-command-succeeded:${runId}:${bossEncryptJobId}`,
        occurredAt: new Date().toISOString(),
        eventType: 'boss_cli_command_succeeded',
        stage: 'job_detail_sync',
        message: 'boss cli job detail succeeded',
        payload: { mode: 'job_detail_sync', bossEncryptJobId, result }
      });
      return result;
    } finally {
      await this._releaseBrowserResources({ windowIsolationLease, instanceId, runId, runner: activeRunner });
    }
  }


  async getJobAutomationContext(jobKey, bossAccountId = null) {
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
          j.inbound_filters,
          ba.boss_login_name,
          ba.display_name as boss_display_name
        from jobs j
        left join boss_accounts ba on ba.id = j.boss_account_id
        where j.job_key = $1
          and (j.boss_account_id = $2 or $2 is null)
        limit 1
      `,
      [jobKey, bossAccountId == null ? null : Number(bossAccountId)]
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
      sourcingCustomization: parseSqliteJsonField(row.sourcing_customization),
      inboundFilters: parseSqliteJsonField(row.inbound_filters)
    };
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
