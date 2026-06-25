function parseJsonCell(value, fallback) {
  if (value == null || value === '') return fallback;
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return fallback;
  }
}

function normalizeWorkConfigRow(row) {
  if (!row) return null;
  return {
    ...row,
    work_windows: parseJsonCell(row.work_windows, []),
    work_windows_by_dow: parseJsonCell(row.work_windows_by_dow, null),
    enabled: row.enabled === 0 ? false : (row.enabled === 1 ? true : row.enabled)
  };
}

function computeNextTickDelayMs({ baseMs, jitterMs = 0, rng = Math.random } = {}) {
  const base = Number(baseMs);
  if (!Number.isFinite(base) || base <= 0) return 0;
  const j = Math.max(0, Number(jitterMs) || 0);
  if (j === 0) return base;
  const delta = Math.round((rng() * 2 - 1) * j);
  return Math.max(1_000, base + delta);
}

class SchedulerService {
  // ToC 单机:SchedulerService 仅保留 work-config 读取(getWorkConfig,供 plans 与 plan ticker 用)。
  // 旧服务器版的手动派单(triggerJobTask)/cron ticker/schedules CRUD/tunnel-gate/多账号轮询已全部切除。
  constructor({ pool }) {
    this.pool = pool;
  }

  async getWorkConfig(hrAccountId) {
    const result = await this.pool.query(
      'select * from hr_account_work_config where hr_account_id = $1 limit 1',
      [hrAccountId]
    );
    return normalizeWorkConfigRow(result.rows[0]);
  }

}

module.exports = {
  SchedulerService,
  computeNextTickDelayMs
};
