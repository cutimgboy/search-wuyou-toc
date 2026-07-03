class DeterministicJobSyncService {
  constructor({ bossCliRunner = null, upsertJobsBatch = null, recordRunEvent = null }) {
    this.bossCliRunner = bossCliRunner;
    this.upsertJobsBatch = upsertJobsBatch;
    this.recordRunEvent = recordRunEvent;
  }

  async run({ runId }) {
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
    const jobs = [];

    for (let i = 0; i < rawJobs.length; i++) {
      const job = rawJobs[i];
      let detailJob = null;

      if (job.encryptJobId) {
        if (i > 0) {
          await new Promise((r) => setTimeout(r, 1000 + Math.random() * 2000));
        }
        try {
          detailJob = (await this.bossCliRunner.getJobDetail({
            runId,
            jobId: job.encryptJobId
          }))?.job || null;
        } catch (error) {
          detailJob = null;
        }
      }

      jobs.push({
        encryptJobId: job.encryptJobId || '',
        // 展示字段以 BOSS 列表接口(job/data/list)返回的现成文案为权威来源:
        // 编辑接口(job/edit)只给编码、需码表反推,而码表与 BOSS 实际编码对不上
        // (degree=203 实为「本科」,旧码表却映射成「高中」),故不再让其覆盖列表文案。
        jobName: job.jobName || detailJob?.name || '',
        city: job.city || detailJob?.city || '',
        salary: job.salary || detailJob?.salary || '',
        status: normalizeSyncJobStatus(job.status),
        // JD 全文列表接口不返回,仍取编辑接口的 postDescription(此字段编辑接口准确)。
        jdText: detailJob?.description || '',
        metadata: {
          syncSource: 'boss_cli',
          bossJobStatus: job.jobStatus, // BOSS 原始 jobStatus 码(0/1=开放,3=下线),便于状态误判诊断
          positionName: job.positionName || '',
          experience: job.experienceName || '',
          degree: job.degreeName || '',
          brandName: job.brandName || '',
          salaryMonth: job.salaryMonth || null,
          viewCount: Number(job.viewCount || 0),
          concatCount: Number(job.concatCount || 0),
          interestCount: Number(job.interestCount || 0),
          detailRaw: detailJob
        }
      });
    }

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
