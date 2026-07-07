const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');

const JOB_SHELF_COOLDOWN_MS = 60 * 60 * 1000;

function runKeyNonce() {
  return Math.random().toString(36).slice(2, 10);
}

class JobService {
  constructor({ pool, agentService, taskLock = null, accountSafetyService = null }) {
    this.pool = pool;
    this.agentService = agentService;
    this.accountSafetyService = accountSafetyService || null;
    // 与 source/drain/rechat 共用的全局浏览器锁(__global__);job sync 不经 launcher,故在 #startSyncRun 显式持有。
    this.taskLock = taskLock || null;
  }

  // bossAccountId 由路由层(read header → min active id)解析后透传;service 仅在缺省时回退默认账号 1,
  // 不再额外查库(避免热路径多一次往返,也保持纯 mock-pool 单测的查询次数契约)。
  #resolveBossAccountId(bossAccountId) {
    const n = Number(bossAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  async listJobs({ hrAccountId, departmentId, includeHrName, bossAccountId } = {}) {
    return this.#listJobsSqlite(await this.#resolveBossAccountId(bossAccountId ?? hrAccountId));
  }

  async getJobDetail(bossEncryptJobId, { bossAccountId, hydrateBossDetail = false } = {}) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    let item = await this.#getJobDetailSqlite(bossEncryptJobId, resolvedBossAccountId);
    if (!item || !hydrateBossDetail || !this.#shouldHydrateBossJobDetail(item)) {
      return item;
    }

    try {
      await this.#hydrateBossJobDetail({ item, bossEncryptJobId, bossAccountId: resolvedBossAccountId });
      item = await this.#getJobDetailSqlite(bossEncryptJobId, resolvedBossAccountId);
    } catch (error) {
      if (!isBrowserBusyError(error)) {
        await this.#markBossJobDetailHydrationFailed({ bossEncryptJobId, bossAccountId: resolvedBossAccountId, error });
      }
      console.warn(`[job-service] lazy boss job detail failed for ${bossEncryptJobId}: ${error.message}`);
    }
    return item;
  }

  async upsertJobsBatch({ runId, eventId, sequence, occurredAt, jobs = [], hrAccountId, bossAccountId, markMissingOffline = false }) {
    // 显式 bossAccountId/hrAccountId 优先;否则从 run 反查归属账号(deterministic job sync 经此路径);再兜底默认 1。
    let resolved = bossAccountId ?? hrAccountId;
    if ((resolved == null || !(Number(resolved) > 0)) && runId != null) {
      resolved = await this.#resolveBossAccountIdFromRun(runId);
    }
    return this.#upsertJobsBatchSqlite({
      runId, eventId, sequence, occurredAt, jobs, markMissingOffline,
      bossAccountId: this.#resolveBossAccountId(resolved)
    });
  }

  // 从 sync run 反查其归属账号;查不到返回 null(交给默认兜底)。
  async #resolveBossAccountIdFromRun(runId) {
    try {
      const result = await this.pool.query(
        'select boss_account_id from sourcing_runs where id = $1 limit 1',
        [runId]
      );
      const id = Number(result.rows[0]?.boss_account_id);
      if (Number.isInteger(id) && id > 0) return id;
    } catch (_) { /* fallthrough */ }
    return null;
  }

  async updateJobCustomRequirement(bossEncryptJobId, customRequirement, { bossAccountId } = {}) {
    return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'custom_requirement', normalizeCustomRequirement(customRequirement), await this.#resolveBossAccountId(bossAccountId));
  }

  async updateJobRecommendFilters(bossEncryptJobId, recommendFilters, { bossAccountId } = {}) {
    const normalized = recommendFilters && typeof recommendFilters === 'object'
      ? JSON.stringify(recommendFilters)
      : null;
    return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'recommend_filters', normalized, await this.#resolveBossAccountId(bossAccountId));
  }

  async updateJobInboundFilters(bossEncryptJobId, inboundFilters, { bossAccountId } = {}) {
    const normalized = sanitizeInboundFilters(inboundFilters);
    return this.#updateJobTextFieldSqlite(
      bossEncryptJobId,
      'inbound_filters',
      normalized ? JSON.stringify(normalized) : null,
      await this.#resolveBossAccountId(bossAccountId)
    );
  }

  async updateJobSourcingCustomization(bossEncryptJobId, customization, { bossAccountId } = {}) {
    const normalized = sanitizeSourcingCustomization(customization);
    return this.#updateJobTextFieldSqlite(
      bossEncryptJobId,
      'sourcing_customization',
      normalized ? JSON.stringify(normalized) : null,
      await this.#resolveBossAccountId(bossAccountId)
    );
  }

  async updateJobReplyRulePrompt(bossEncryptJobId, replyRulePrompt, { bossAccountId } = {}) {
    return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'reply_rule_prompt', normalizeCustomRequirement(replyRulePrompt), await this.#resolveBossAccountId(bossAccountId));
  }

  async updateJobEnterpriseKnowledge(bossEncryptJobId, enterpriseKnowledge, { bossAccountId } = {}) {
    return this.#updateJobTextFieldSqlite(bossEncryptJobId, 'enterprise_knowledge', normalizeCustomRequirement(enterpriseKnowledge), await this.#resolveBossAccountId(bossAccountId));
  }

  async getFollowupImage(bossEncryptJobId, { bossAccountId } = {}) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    const result = await this.pool.query(
      `
        select
          j.id,
          j.job_key,
          j.boss_encrypt_job_id,
          j.boss_account_id,
          null as hr_account_id,
          null as department_id,
          j.followup_image
        from jobs j
        where j.boss_encrypt_job_id = $1
          and j.boss_account_id = $2
        limit 1
      `,
      [bossEncryptJobId, resolvedBossAccountId]
    );
    const row = result.rows[0] || null;
    if (row) row.followup_image = parseSqliteFollowupImage(row.followup_image);
    return row;
  }

  // source 为 'search'/'inbound' 时,只写入 followup_image[source] 子键,保留另一来源;
  // 始终只保留 search/inbound 两个子键(不残留历史顶层单图字段)。不传 source 时整列覆盖。
  async setFollowupImage(bossEncryptJobId, metadata, { bossAccountId, source = null } = {}) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    let payloadJson;
    if (source === 'search' || source === 'inbound') {
      const current = await this.#loadFollowupImageSourceMap(bossEncryptJobId, resolvedBossAccountId);
      if (metadata) current[source] = metadata; else delete current[source];
      payloadJson = Object.keys(current).length ? JSON.stringify(current) : null;
    } else {
      payloadJson = metadata ? JSON.stringify(metadata) : null;
    }
    const row = await this.#updateJobTextFieldSqlite(bossEncryptJobId, 'followup_image', payloadJson, resolvedBossAccountId);
    if (row) row.followup_image = parseSqliteFollowupImage(row.followup_image);
    return row;
  }

  // source 给定时只清掉对应来源子键(另一来源保留);不传 source 时整列清空。
  async clearFollowupImage(bossEncryptJobId, { bossAccountId, source = null } = {}) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId);
    let payloadJson = null;
    if (source === 'search' || source === 'inbound') {
      const current = await this.#loadFollowupImageSourceMap(bossEncryptJobId, resolvedBossAccountId);
      delete current[source];
      payloadJson = Object.keys(current).length ? JSON.stringify(current) : null;
    }
    const row = await this.#updateJobTextFieldSqlite(bossEncryptJobId, 'followup_image', payloadJson, resolvedBossAccountId);
    if (row) row.followup_image = parseSqliteFollowupImage(row.followup_image);
    return row;
  }

  // 读出 followup_image 现状,只取 search/inbound 子键(丢弃历史顶层单图残留),
  // 作为按来源读改写的基底,保证落库结构永远是干净的 { search?, inbound? }。
  async #loadFollowupImageSourceMap(bossEncryptJobId, resolvedBossAccountId) {
    const existing = await this.getFollowupImage(bossEncryptJobId, { bossAccountId: resolvedBossAccountId });
    const raw = existing?.followup_image;
    const map = {};
    if (raw && typeof raw === 'object') {
      for (const src of ['search', 'inbound']) {
        if (raw[src] && typeof raw[src] === 'object') map[src] = raw[src];
      }
    }
    return map;
  }

  async triggerSync({ hrAccountId, bossAccountId, allowPaused = false } = {}) {
    if (!this.agentService) {
      throw new Error('agent_service_not_configured');
    }

    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId ?? hrAccountId);
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId: resolvedBossAccountId, allowPaused });
    }
    return {
      ok: true,
      ...(await this.#startSyncRun({ hrAccountId, bossAccountId: resolvedBossAccountId }))
    };
  }

  async updateJobShelfState(bossEncryptJobId, action, { hrAccountId, bossAccountId } = {}) {
    const resolvedBossAccountId = await this.#resolveBossAccountId(bossAccountId ?? hrAccountId);
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId: resolvedBossAccountId });
    }
    const normalizedAction = normalizeJobShelfAction(action);
    const job = await this.#getJobDetailSqlite(bossEncryptJobId, resolvedBossAccountId);
    if (!job) return null;
    await this.#assertJobShelfCooldown(job, resolvedBossAccountId);
    if (!this.agentService?.createRun || !this.agentService?.runJobShelfAction) {
      throw new Error('agent_service_not_configured');
    }

    const lockRunId = this.taskLock
      ? `job-shelf:${normalizedAction}:${new Date().toISOString()}:${Math.random().toString(36).slice(2)}`
      : null;
    if (this.taskLock) {
      if (!this.taskLock.tryAcquire({ runId: lockRunId, jobKey: job.job_key, taskType: 'job_shelf', hrAccountId: null, bossAccountId: resolvedBossAccountId })) {
        const error = new Error('browser_busy_try_later');
        error.code = 'browser_busy';
        throw error;
      }
      if (await this.#isBrowserBusy(resolvedBossAccountId)) {
        this.taskLock.release(lockRunId);
        const error = new Error('browser_busy_try_later');
        error.code = 'browser_busy';
        throw error;
      }
    } else if (await this.#isBrowserBusy(resolvedBossAccountId)) {
      const error = new Error('browser_busy_try_later');
      error.code = 'browser_busy';
      throw error;
    }

    let run = null;
    const timestamp = new Date().toISOString();
    try {
      const mode = `job_shelf_${normalizedAction}`;
      run = await this.agentService.createRun({
        runKey: `${mode}:boss:${resolvedBossAccountId}:${job.job_key}:${timestamp}:${runKeyNonce()}`,
        jobKey: job.job_key,
        mode,
        hrAccountId,
        bossAccountId: resolvedBossAccountId
      });
      await this.agentService.recordRunEvent({
        runId: run.id,
        eventId: `job-shelf:start:${run.id}`,
        occurredAt: timestamp,
        eventType: 'job_shelf_requested',
        stage: 'bootstrap',
        message: 'job shelf action requested',
        payload: { action: normalizedAction, bossEncryptJobId }
      });
      await this.pool.query(
        `update sourcing_runs
            set status = 'running',
                started_at = $2,
                updated_at = current_timestamp
          where id = $1`,
        [run.id, timestamp]
      );

      const bossResult = await this.agentService.runJobShelfAction({
        runId: run.id,
        bossEncryptJobId,
        action: normalizedAction
      });
      const nextStatus = normalizedAction === 'open' ? 'open' : 'closed';
      const item = await this.#updateJobStatusSqlite(bossEncryptJobId, nextStatus, resolvedBossAccountId);
      const completedAt = new Date().toISOString();
      await this.agentService.recordRunEvent({
        runId: run.id,
        eventId: `job-shelf:complete:${run.id}`,
        occurredAt: completedAt,
        eventType: 'job_shelf_completed',
        stage: 'complete',
        message: 'job shelf action completed',
        payload: { action: normalizedAction, bossEncryptJobId, status: nextStatus }
      });
      await this.pool.query(
        `update sourcing_runs
            set status = 'completed',
                completed_at = $2,
                updated_at = current_timestamp
          where id = $1`,
        [run.id, completedAt]
      );
      return {
        ok: true,
        runId: run.id,
        runKey: run.runKey,
        action: normalizedAction,
        status: nextStatus,
        item,
        boss: bossResult
      };
    } catch (error) {
      await this.#recordApiAuthHardGateIfNeeded({ error, bossAccountId: resolvedBossAccountId, runId: run?.id || null, source: 'job_shelf', command: normalizedAction });
      if (run?.id) {
        const failedAt = new Date().toISOString();
        await this.agentService.recordRunEvent({
          runId: run.id,
          eventId: `job-shelf:failed:${run.id}`,
          occurredAt: failedAt,
          eventType: 'job_shelf_failed',
          stage: 'error',
          message: error?.message || 'job shelf action failed',
          payload: { action: normalizedAction, bossEncryptJobId }
        }).catch(() => {});
        await this.pool.query(
          `update sourcing_runs
              set status = 'failed',
                  completed_at = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [run.id, failedAt]
        ).catch(() => {});
      }
      throw error;
    } finally {
      if (lockRunId && this.taskLock) this.taskLock.release(lockRunId);
    }
  }

  #shouldHydrateBossJobDetail(item) {
    if (String(item?.jd_text || '').trim()) return false;
    const metadata = parseJsonObject(item?.sync_metadata);
    const failedAtMs = parseDbTimestampMs(metadata.detailFetchFailedAt);
    if (Number.isFinite(failedAtMs) && Date.now() - failedAtMs < 15 * 60 * 1000) {
      return false;
    }
    return true;
  }

  async #hydrateBossJobDetail({ item, bossEncryptJobId, bossAccountId }) {
    if (!this.agentService?.createRun || !this.agentService?.runJobDetailSync) {
      throw new Error('agent_service_not_configured');
    }
    if (this.accountSafetyService?.assertEligible) {
      await this.accountSafetyService.assertEligible({ bossAccountId, allowPaused: true });
    }

    const lockRunId = this.taskLock
      ? `job-detail-sync:${new Date().toISOString()}:${Math.random().toString(36).slice(2)}`
      : null;
    if (this.taskLock) {
      if (!this.taskLock.tryAcquire({ runId: lockRunId, jobKey: item.job_key || null, taskType: 'job_detail_sync', hrAccountId: null, bossAccountId })) {
        throw new Error('browser_busy_try_later');
      }
      if (await this.#isBrowserBusy(bossAccountId)) {
        this.taskLock.release(lockRunId);
        throw new Error('browser_busy_try_later');
      }
    } else if (await this.#isBrowserBusy(bossAccountId)) {
      throw new Error('browser_busy_try_later');
    }

    let run = null;
    const timestamp = new Date().toISOString();
    try {
      run = await this.agentService.createRun({
        runKey: `job_detail_sync:boss:${bossAccountId}:${item.job_key}:${timestamp}:${runKeyNonce()}`,
        jobKey: item.job_key,
        mode: 'job_detail_sync',
        hrAccountId: null,
        bossAccountId
      });
      await this.agentService.recordRunEvent({
        runId: run.id,
        eventId: `job-detail-sync:start:${run.id}`,
        occurredAt: timestamp,
        eventType: 'job_detail_sync_requested',
        stage: 'bootstrap',
        message: 'job detail sync requested',
        payload: { bossEncryptJobId }
      });
      await this.pool.query(
        `update sourcing_runs
            set status = 'running',
                started_at = $2,
                updated_at = current_timestamp
          where id = $1`,
        [run.id, timestamp]
      );

      const bossResult = await this.agentService.runJobDetailSync({ runId: run.id, bossEncryptJobId });
      const detail = bossResult?.job || null;
      if (!detail) {
        throw new Error('boss_job_detail_empty');
      }
      const fetchedAt = new Date().toISOString();
      await this.#updateBossJobDetailCacheSqlite({
        bossEncryptJobId,
        bossAccountId,
        detail,
        fetchedAt
      });
      await this.agentService.recordRunEvent({
        runId: run.id,
        eventId: `job-detail-sync:complete:${run.id}`,
        occurredAt: fetchedAt,
        eventType: 'job_detail_sync_completed',
        stage: 'complete',
        message: 'job detail sync completed',
        payload: { bossEncryptJobId }
      });
      await this.pool.query(
        `update sourcing_runs
            set status = 'completed',
                completed_at = $2,
                updated_at = current_timestamp
          where id = $1`,
        [run.id, fetchedAt]
      );
    } catch (error) {
      await this.#recordApiAuthHardGateIfNeeded({ error, bossAccountId, runId: run?.id || null, source: 'job_detail_sync' });
      if (run?.id) {
        const failedAt = new Date().toISOString();
        await this.agentService.recordRunEvent({
          runId: run.id,
          eventId: `job-detail-sync:failed:${run.id}`,
          occurredAt: failedAt,
          eventType: 'job_detail_sync_failed',
          stage: 'error',
          message: error?.message || 'job detail sync failed',
          payload: { bossEncryptJobId }
        }).catch(() => {});
        await this.pool.query(
          `update sourcing_runs
              set status = 'failed',
                  completed_at = $2,
                  updated_at = current_timestamp
            where id = $1`,
          [run.id, failedAt]
        ).catch(() => {});
      }
      throw error;
    } finally {
      if (lockRunId && this.taskLock) this.taskLock.release(lockRunId);
    }
  }

  async #updateBossJobDetailCacheSqlite({ bossEncryptJobId, bossAccountId, detail, fetchedAt }) {
    const metadata = {
      detailSource: 'boss_cli_job_detail',
      detailSyncedAt: fetchedAt,
      detailFetchFailedAt: null,
      detailFetchError: null,
      detailRaw: detail || null
    };
    await this.pool.query(
      `update jobs
          set jd_text = coalesce(nullif($3, ''), jd_text),
              city = coalesce(nullif($4, ''), city),
              salary = coalesce(nullif($5, ''), salary),
              sync_metadata = json_patch(coalesce(sync_metadata, '{}'), $6),
              updated_at = current_timestamp
        where boss_encrypt_job_id = $1
          and boss_account_id = $2`,
      [
        bossEncryptJobId,
        bossAccountId,
        detail?.description || '',
        detail?.city || '',
        detail?.salary || '',
        metadata
      ]
    );
  }

  async #markBossJobDetailHydrationFailed({ bossEncryptJobId, bossAccountId, error }) {
    const metadata = {
      detailFetchFailedAt: new Date().toISOString(),
      detailFetchError: String(error?.message || error || 'job_detail_sync_failed').slice(0, 300)
    };
    await this.pool.query(
      `update jobs
          set sync_metadata = json_patch(coalesce(sync_metadata, '{}'), $3),
              updated_at = current_timestamp
        where boss_encrypt_job_id = $1
          and boss_account_id = $2`,
      [bossEncryptJobId, bossAccountId, metadata]
    ).catch(() => {});
  }

  async #recordApiAuthHardGateIfNeeded({ error, bossAccountId, runId = null, source = 'boss_api', command = null } = {}) {
    const message = String(error?.message || '');
    if (!/boss_api_auth_expired|boss_login_required|boss_auth_blocked/.test(message)) return;
    if (!this.accountSafetyService?.openHardGate) return;
    await this.accountSafetyService.openHardGate({
      bossAccountId,
      signalClass: message.includes('boss_auth_blocked') ? 'verification_required' : 'auth_required',
      source,
      runId,
      command,
      diagnostics: { error: message, reason: error?.reason || null }
    }).catch((gateError) => {
      console.warn(`[job-service] account safety hard gate failed: ${gateError.message}`);
    });
  }

  async #assertJobShelfCooldown(job, bossAccountId) {
    const result = await this.pool.query(
      `select id, mode, status, started_at, completed_at, created_at
         from sourcing_runs
        where boss_account_id = $1
          and job_id = $2
          and mode in ('job_shelf_open', 'job_shelf_close')
          and status in ('running', 'completed')
        order by id desc
        limit 1`,
      [bossAccountId, job.id]
    );
    const recent = result.rows[0];
    if (!recent) return;
    const timestampMs = parseDbTimestampMs(recent.completed_at || recent.started_at || recent.created_at);
    if (!Number.isFinite(timestampMs)) return;
    const elapsedMs = Date.now() - timestampMs;
    if (elapsedMs < 0 || elapsedMs >= JOB_SHELF_COOLDOWN_MS) return;
    const error = new Error('job_shelf_cooldown');
    error.code = 'job_shelf_cooldown';
    error.cooldownUntil = new Date(timestampMs + JOB_SHELF_COOLDOWN_MS).toISOString();
    error.remainingSeconds = Math.ceil((JOB_SHELF_COOLDOWN_MS - elapsedMs) / 1000);
    throw error;
  }

  async #startSyncRun({ hrAccountId, bossAccountId } = {}) {
    // job sync 不经 launcher,在此显式获取与 source/drain/rechat 共用的 __global__ 浏览器锁,持锁至 sync run 结束。
    // 用原子 tryAcquire 而非查 browser_instances:launcher 在 tryAcquire 后、markBrowserBusy 前的间隙里 DB 仍
    // idle 但锁已被占,只查 DB 会漏判而创建注定 failed 的 sync run(争用同一 9223)。无 taskLock 注入时降级到 DB status。
    const busyResponse = { ok: false, busy: true, status: 'busy', message: '浏览器正忙(寻源/消红点进行中),请稍后再同步职位' };
    const lockRunId = this.taskLock
      ? `job-sync:${new Date().toISOString()}:${Math.random().toString(36).slice(2)}`
      : null;
    if (this.taskLock) {
      // ① 内存锁:堵住 source/drain/rechat 持锁(含 launcher tryAcquire→markBusy 窗口)。
      // 必须按 boss:<id> 键(与 launcher 的 source/drain/rechat 同键),否则同账号内 sync 与 source
      // 各持 __global__/boss:<id> 不同键 → 不互斥 → 同时驱动同一浏览器抢焦串职位。跨账号仍并发。
      if (!this.taskLock.tryAcquire({ runId: lockRunId, jobKey: null, taskType: 'sync_jobs', hrAccountId: null, bossAccountId: bossAccountId || null })) {
        return busyResponse;
      }
      // ② 持久 busy:内存锁随进程重启丢失,但 browser_instances 行可能仍 busy(崩溃时未 release)或有外部持有者,
      // 此时 acquireRunner 仍会抛 browser_busy_try_later。两套真值都要查 —— DB busy 则让出刚拿到的锁、返回 busy,不建注定 failed 的 run。
      if (await this.#isBrowserBusy(bossAccountId)) {
        this.taskLock.release(lockRunId);
        return busyResponse;
      }
    } else if (await this.#isBrowserBusy(bossAccountId)) {
      return busyResponse;
    }

    try {
      const timestamp = new Date().toISOString();
      const runKey = `sync_jobs:boss:${bossAccountId}:__all__:${timestamp}:${runKeyNonce()}`;
      const run = await this.agentService.createRun({
        runKey,
        jobKey: null,
        mode: 'sync_jobs',
        hrAccountId,
        bossAccountId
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
            updated_at = current_timestamp
        where id = $1
      `,
        [run.id, timestamp]
      );

      // 锁在 #executeSyncRun 的 finally 释放(detached,故 lockRunId 透传进去,绝不在此 await 后释放)。
      this.#executeSyncRun({ runId: run.id, lockRunId, bossAccountId }).catch((err) => {
        console.error(`[job-service] executeSyncRun failed for run ${run.id}:`, err);
      });

      return {
        runId: run.id,
        runKey: run.runKey,
        status: 'running',
        message: '职位同步任务已触发'
      };
    } catch (error) {
      // createRun/记账阶段失败(尚未进入 #executeSyncRun 的 finally)→ 立即释放锁,不泄漏。
      if (lockRunId && this.taskLock) this.taskLock.release(lockRunId);
      throw error;
    }
  }

  async #executeSyncRun({ runId, lockRunId = null, bossAccountId = null }) {
    try {
      const syncResult = await this.agentService.runJobSync({ runId });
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
      await this.#recordApiAuthHardGateIfNeeded({ error, bossAccountId, runId, source: 'job_sync' });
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
    } finally {
      // 释放 #startSyncRun 持有的 __global__ 浏览器锁(无论成功/失败/提前 return),让后续 source/sync 能 acquire。
      if (lockRunId && this.taskLock) this.taskLock.release(lockRunId);
    }
  }

  async #isBrowserBusy(bossAccountId) {
    try {
      const resolved = await this.#resolveBossAccountId(bossAccountId);
      const result = await this.pool.query(
        "select status from browser_instances where boss_account_id = $1 limit 1",
        [resolved]
      );
      return result.rows[0]?.status === 'busy';
    } catch (_) {
      return false; // 查询失败不阻断同步(降级为旧行为)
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

  async #listJobsSqlite(bossAccountId) {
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
        j.inbound_filters,
        case
          when j.followup_image is null then null
          else json_remove(j.followup_image, '$.storedPath', '$.search.storedPath', '$.inbound.storedPath')
        end as followup_image,
        j.sync_metadata,
        j.last_synced_at,
        count(jc.id) as candidate_count,
        sum(case when jc.lifecycle_status = 'greeted' then 1 else 0 end) as greeted_count,
        sum(case when jc.lifecycle_status in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded') then 1 else 0 end) as responded_count,
        sum(case when jc.resume_state = 'downloaded' then 1 else 0 end) as resume_downloaded_count
      from jobs j
      left join job_candidates jc on jc.job_id = j.id
      where j.boss_account_id = $1
      group by j.id
      order by j.updated_at desc, j.id desc
    `, [bossAccountId]);

    return result.rows.map(normalizeSqliteJobCounts);
  }

  async #getJobDetailSqlite(bossEncryptJobId, bossAccountId) {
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
          j.boss_account_id as hr_account_id,
          j.custom_requirement,
          j.enterprise_knowledge,
          j.reply_rule_prompt,
          j.recommend_filters,
          j.tag_filters,
          j.resume_keyword_filters,
          j.ai_filter_config,
          j.sourcing_customization,
          j.inbound_filters,
          case
            when j.followup_image is null then null
            else json_remove(j.followup_image, '$.storedPath', '$.search.storedPath', '$.inbound.storedPath')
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
          and j.boss_account_id = $2
        group by j.id
        limit 1
      `,
      [bossEncryptJobId, bossAccountId]
    );

    const row = result.rows[0];
    return row ? normalizeSqliteJobCounts(row) : null;
  }

  async #upsertJobsBatchSqlite({ runId, eventId, sequence, occurredAt, jobs = [], bossAccountId, markMissingOffline = false }) {
    const syncedAt = occurredAt || new Date().toISOString();
    const incomingJobIds = jobs
      .map((job) => job.encryptJobId || job.bossEncryptJobId || null)
      .filter(Boolean);

    for (const job of jobs) {
      const resolvedJobKey = resolveJobKey(job);
      await this.pool.query(
        `
          insert into jobs (
            boss_account_id,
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
          values ($10, $1, $2, $3, $4, $5, $6, 'boss', $7, $8, $9, current_timestamp)
          on conflict (boss_account_id, boss_encrypt_job_id) do update
          set job_key = excluded.job_key,
              job_name = excluded.job_name,
              city = excluded.city,
              salary = excluded.salary,
              status = excluded.status,
              source = excluded.source,
              jd_text = coalesce(excluded.jd_text, jobs.jd_text),
              sync_metadata = json_patch(coalesce(jobs.sync_metadata, '{}'), excluded.sync_metadata),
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
          syncedAt,
          bossAccountId
        ]
      );
    }

    const missingOfflineCount = markMissingOffline
      ? await this.#markMissingJobsOffline({ bossAccountId, incomingJobIds, syncedAt })
      : 0;

    if (runId && this.agentService) {
      await this.agentService.recordRunEvent({
        runId,
        eventId: eventId || `jobs-batch:${runId}:${syncedAt}`,
        sequence,
        occurredAt: syncedAt,
        eventType: 'jobs_batch_synced',
        stage: 'sync',
        message: `synced ${jobs.length} jobs to local database`,
        payload: { syncedCount: jobs.length, missingOfflineCount }
      });
    }

    return {
      ok: true,
      syncedCount: jobs.length,
      missingOfflineCount,
      syncedAt
    };
  }

  async #markMissingJobsOffline({ bossAccountId, incomingJobIds, syncedAt }) {
    const uniqueIds = [...new Set(incomingJobIds)];
    if (uniqueIds.length > 0) {
      const placeholders = uniqueIds.map((_, index) => `$${index + 3}`).join(', ');
      const result = await this.pool.query(
        `
          update jobs
          set status = 'offline',
              last_synced_at = $2,
              updated_at = current_timestamp
          where boss_account_id = $1
            and boss_encrypt_job_id not in (${placeholders})
            and status not in ('closed', 'offline')
        `,
        [bossAccountId, syncedAt, ...uniqueIds]
      );
      return Number(result.rowCount || 0);
    }

    const result = await this.pool.query(
      `
        update jobs
        set status = 'offline',
            last_synced_at = $2,
            updated_at = current_timestamp
        where boss_account_id = $1
          and status not in ('closed', 'offline')
      `,
      [bossAccountId, syncedAt]
    );
    return Number(result.rowCount || 0);
  }

  async #updateJobStatusSqlite(bossEncryptJobId, status, bossAccountId) {
    await this.pool.query(
      `update jobs
          set status = $2,
              last_synced_at = current_timestamp,
              updated_at = current_timestamp
        where boss_encrypt_job_id = $1
          and boss_account_id = $3`,
      [bossEncryptJobId, status, bossAccountId]
    );
    return this.#getJobDetailSqlite(bossEncryptJobId, bossAccountId);
  }

  async #updateJobTextFieldSqlite(bossEncryptJobId, fieldName, value, bossAccountId) {
    if (!SQLITE_JOB_UPDATE_FIELDS.has(fieldName)) {
      throw new Error(`unsupported_sqlite_job_field:${fieldName}`);
    }
    const result = await this.pool.query(
      `
        update jobs
        set ${fieldName} = $2,
            updated_at = current_timestamp
        where boss_encrypt_job_id = $1
          and boss_account_id = $3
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
          inbound_filters,
          followup_image,
          sync_metadata,
          last_synced_at
      `,
      [bossEncryptJobId, value, bossAccountId]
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

function parseDbTimestampMs(value) {
  if (!value) return NaN;
  const raw = String(value).trim();
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(raw)
    ? raw.replace(' ', 'T') + 'Z'
    : raw;
  return new Date(normalized).getTime();
}

function normalizeJobShelfAction(action) {
  const normalized = String(action || '').trim().toLowerCase();
  if (normalized === 'open' || normalized === 'online') return 'open';
  if (normalized === 'close' || normalized === 'closed' || normalized === 'offline') return 'close';
  throw new Error('invalid_job_shelf_action');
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

function isBrowserBusyError(error) {
  return error?.code === 'browser_busy' || /browser_busy_try_later/.test(String(error?.message || ''));
}

const SQLITE_JOB_UPDATE_FIELDS = new Set([
  'custom_requirement',
  'enterprise_knowledge',
  'reply_rule_prompt',
  'recommend_filters',
  'inbound_filters',
  'sourcing_customization',
  'followup_image'
]);

function normalizeSqliteJobCounts(row) {
  const metadata = parseJsonObject(row.sync_metadata);
  return {
    ...row,
    candidate_count: Number(row.candidate_count || 0),
    greeted_count: Number(row.greeted_count || 0),
    responded_count: Number(row.responded_count || 0),
    resume_downloaded_count: Number(row.resume_downloaded_count || 0),
    boss_view_count: toCount(metadata.viewCount),
    boss_communicated_count: toCount(metadata.concatCount),
    boss_interest_count: toCount(metadata.interestCount)
  };
}

function toCount(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) ? n : 0;
}

function parseJsonObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    const parsed = JSON.parse(value);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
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
  JobService,
  sanitizeInboundFilters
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

// 按来源(主搜/主投)分别配置的固定话术来源键 + 单段话术长度上限(BOSS 聊天消息)。
const FOLLOWUP_ACTION_SOURCES = ['search', 'inbound'];
const FOLLOWUP_CAPTION_MAX_LEN = 1000;

// 边界值与前端 schedule modal 对齐：min/max 校验在那边做了，service 层只保留
// 数值合理性兜底，避免脏数据穿到 followup-loop 里把 BOSS 端弄崩。
const SOURCING_RECHAT_SCAN_DAYS_MIN = 1;
const SOURCING_RECHAT_SCAN_DAYS_MAX = 30;
const SOURCING_RECHAT_LIMIT_MIN = 1;
const SOURCING_RECHAT_LIMIT_MAX = 10;

// 主投筛选(inbound_filters)白名单:与配置弹窗第 2 步的枚举严格对齐。
// 语义:只保留「非默认」条件;全默认 → 存 null(职位详情摘要显示「未配置」,执行侧全放行)。
const INBOUND_AGE_MIN = 16;
const INBOUND_AGE_MAX = 99;
const INBOUND_GENDERS_ALLOWED = new Set(['男', '女']);
const INBOUND_DEGREES_ALLOWED = new Set(['初中及以下', '中专/中技', '高中', '大专', '本科', '硕士', '博士']);
const INBOUND_SALARY_ALLOWED = new Set(['3K以下', '3-5K', '5-10K', '10-20K', '20-50K', '50K以上']);
const INBOUND_EXPERIENCE_ALLOWED = new Set(['在校/应届', '1年以内', '1-3年', '3-5年', '5-10年', '10年以上']);
const INBOUND_KEYWORD_MAX_COUNT = 20;
const INBOUND_KEYWORD_MAX_LEN = 40;

function sanitizeInboundKeywordList(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const text = item.trim().slice(0, INBOUND_KEYWORD_MAX_LEN);
    if (!text || seen.has(text)) continue;
    seen.add(text);
    out.push(text);
    if (out.length >= INBOUND_KEYWORD_MAX_COUNT) break;
  }
  return out;
}

function sanitizeInboundEnumList(value, allowed) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  const out = [];
  for (const item of value) {
    if (allowed.has(item) && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

// 年龄边界:出界值(如前端 Number('')===0 漏出来的 0、或 >99)一律按「不限」处理,
// 不做 clamp —— clamp 会把「清空了上限」静默变成 ageMax:16 的荒谬硬条件,批量误杀主投。
function sanitizeInboundAge(raw, fallback) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  const rounded = Math.round(n);
  if (rounded < INBOUND_AGE_MIN || rounded > INBOUND_AGE_MAX) return fallback;
  return rounded;
}

function sanitizeInboundFilters(value) {
  if (!value || typeof value !== 'object') return null;
  const out = {};
  const ageMin = sanitizeInboundAge(value.ageMin, INBOUND_AGE_MIN);
  const ageMax = sanitizeInboundAge(value.ageMax, INBOUND_AGE_MAX);
  // min>max 视为无效输入,整个年龄条件按不限处理(fail-safe 不误杀)。
  if (ageMin <= ageMax) {
    if (ageMin > INBOUND_AGE_MIN) out.ageMin = ageMin;
    if (ageMax < INBOUND_AGE_MAX) out.ageMax = ageMax;
  }
  if (INBOUND_GENDERS_ALLOWED.has(value.gender)) out.gender = value.gender;
  const degree = sanitizeInboundEnumList(value.degree, INBOUND_DEGREES_ALLOWED);
  if (degree.length) out.degree = degree;
  const cities = sanitizeInboundKeywordList(value.expectCityWhitelist);
  if (cities.length) out.expectCityWhitelist = cities;
  const positions = sanitizeInboundKeywordList(value.expectPositionWhitelist);
  if (positions.length) out.expectPositionWhitelist = positions;
  if (INBOUND_SALARY_ALLOWED.has(value.salary)) out.salary = value.salary;
  const experience = sanitizeInboundEnumList(value.experience, INBOUND_EXPERIENCE_ALLOWED);
  if (experience.length) out.experience = experience;
  return Object.keys(out).length ? out : null;
}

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
  // 主搜/主投各自的固定话术(拿到联系方式后随引导图片一起发送的固定文本)。
  if (value.followupActions && typeof value.followupActions === 'object') {
    const actions = {};
    for (const src of FOLLOWUP_ACTION_SOURCES) {
      const entry = value.followupActions[src];
      if (entry && typeof entry === 'object' && typeof entry.caption === 'string') {
        const caption = entry.caption.trim().slice(0, FOLLOWUP_CAPTION_MAX_LEN);
        if (caption) actions[src] = { caption };
      }
    }
    if (Object.keys(actions).length) out.followupActions = actions;
  }
  return Object.keys(out).length ? out : null;
}
