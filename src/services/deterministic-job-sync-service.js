class DeterministicJobSyncService {
  constructor({ bossCliRunner = null, upsertJobsBatch = null, recordRunEvent = null }) {
    this.bossCliRunner = bossCliRunner;
    this.upsertJobsBatch = upsertJobsBatch;
    this.recordRunEvent = recordRunEvent;
  }

  async run({ runId, onTargetBound }) {
    await this.#record({
      runId,
      eventId: `boss-cli-bind-started:${runId}:sync`,
      occurredAt: new Date().toISOString(),
      eventType: 'boss_cli_bind_started',
      stage: 'deterministic_sync',
      message: 'boss cli bind started',
      payload: { mode: 'sync_jobs' }
    });

    const bindResult = await this.bossCliRunner.bindTarget({ runId });
    if (typeof onTargetBound === 'function') await onTargetBound();

    await this.#record({
      runId,
      eventId: `boss-cli-bind-succeeded:${runId}:sync`,
      occurredAt: new Date().toISOString(),
      eventType: 'boss_cli_command_succeeded',
      stage: 'deterministic_sync',
      message: 'boss cli bind succeeded',
      payload: {
        mode: 'sync_jobs',
        command: 'target bind',
        targetId: bindResult?.session?.targetId || null
      }
    });

    await this.#record({
      runId,
      eventId: `boss-cli-command-started:${runId}:sync:joblist`,
      occurredAt: new Date().toISOString(),
      eventType: 'boss_cli_command_started',
      stage: 'deterministic_sync',
      message: 'boss cli joblist started',
      payload: { mode: 'sync_jobs', command: 'joblist' }
    });

    const jobListResult = await this.bossCliRunner.listJobs({ runId });
    const rawJobs = Array.isArray(jobListResult?.jobs) ? jobListResult.jobs : [];
    const jobs = rawJobs.map((job) => ({
      encryptJobId: job.encryptJobId || '',
      // 同步只读职位列表,不再批量请求 job/edit 详情接口;JD 按需懒加载。
      // 列表接口(job/data/list)的现成文案仍是展示字段权威来源。
      jobName: job.jobName || '',
      city: job.city || '',
      salary: job.salary || '',
      status: normalizeSyncJobStatus(job.status),
      jdText: null,
      metadata: {
        syncSource: 'boss_cli_list',
        syncMode: 'list_only',
        bossJobStatus: job.jobStatus, // BOSS 原始 jobStatus 码仅作诊断;展示状态以 job.status/statusLabel 为准
        bossJobListType: job.jobListType ?? null,
        bossStatusLabel: job.statusLabel || '',
        positionName: job.positionName || '',
        experience: job.experienceName || '',
        degree: job.degreeName || '',
        brandName: job.brandName || '',
        salaryMonth: job.salaryMonth || null,
        viewCount: Number(job.viewCount || 0),
        concatCount: Number(job.concatCount || 0),
        interestCount: Number(job.interestCount || 0)
      }
    }));

    await this.#record({
      runId,
      eventId: `boss-cli-command-succeeded:${runId}:sync:joblist`,
      occurredAt: new Date().toISOString(),
      eventType: 'boss_cli_command_succeeded',
      stage: 'deterministic_sync',
      message: 'boss cli joblist succeeded',
      payload: {
        mode: 'sync_jobs',
        command: 'joblist',
        itemCount: jobs.length
      }
    });

    const syncedAt = new Date().toISOString();
    const result = await this.upsertJobsBatch({
      runId,
      eventId: `boss-cli-jobs-batch:${runId}:${syncedAt}`,
      occurredAt: syncedAt,
      jobs,
      markMissingOffline: true
    });

    return {
      ok: true,
      deterministic: true,
      stdout: JSON.stringify({
        eventType: 'jobs_batch_synced',
        syncedCount: result.syncedCount
      }),
      ...result
    };
  }

  async #record(payload) {
    if (!this.recordRunEvent) {
      return;
    }

    await this.recordRunEvent(payload);
  }
}

function normalizeSyncJobStatus(status) {
  if (!status) {
    return 'open';
  }

  const normalized = String(status).trim().toLowerCase();
  return normalized === 'online' ? 'open' : normalized;
}

module.exports = {
  DeterministicJobSyncService
};
