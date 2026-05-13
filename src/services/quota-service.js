// QuotaService — Recruitment Plan v3 §6.5 配额同步状态机
//
// 职责：
//  1. 包装 dashboardService.syncRecruitData，提供 retry-then-skip
//     （指数退避 ~5s/15s/45s，由 plan-dispatcher 在 Greeting Slot 进入瞬间
//      与末段补打前调用）。
//  2. 维护"连续失败计数"（chat_sync_failures）和"手动兜底状态"
//     （chat_manual_total / chat_manual_used / chat_manual_started_at），
//     全部内嵌在 boss_recruit_snapshots.quotas JSONB 字段，避免新表。
//  3. 自动 sync 一旦成功，无条件清空手动兜底字段并把 failures 重置 0
//     —— 这是 PRD §6.5.4 的明文契约。
//  4. 手动模式下提供 consumeManualQuota（本地 -1），让 dispatcher 在
//     调 sourceLoop.run 之前提前判断"是否还能再打一个"，避免
//     sourceLoop 内部的 BOSS quota 探测在手动兜底场景下毫无意义地
//     往 BOSS 多发请求。
//
// 不做的事（YAGNI / P2）：
//  - UI 状态展示（手动输入框、banner）
//  - 跨日 reset：snapshot_date 在 _saveSnapshot 时按 current_date upsert，
//    新的一天自动是新行，旧的 chat_manual_* 不会 carry over。无需 clearForNewDay。
//
// 并发说明：
//  - quotas JSONB 是整体替换语义。多次并发 syncWithRetry 或 setManualTotal
//    会出现 last-write-wins。当前 dispatcher tick 串行 + 手动按钮单点触发，
//    冲突窗口极小，不做强一致性。
//
// 测试约定：
//  - 构造器参数 backoffMs 数组可注入（单元测试传 [10,20,30]）。
//  - dashboardService 由调用方注入；本服务只调 syncRecruitData({ hrAccountId })。

const DEFAULT_BACKOFF_MS = [5000, 15000, 45000];
const MANUAL_FALLBACK_THRESHOLD = 3; // failures >= 3 才允许 UI 露出输入框

function delay(ms) {
  if (!ms || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isManualActive(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const failures = Number(quotas.chat_sync_failures || 0);
  const manualTotal = quotas.chat_manual_total;
  return failures >= MANUAL_FALLBACK_THRESHOLD
    && manualTotal != null
    && Number.isFinite(Number(manualTotal))
    && Number(manualTotal) > 0;
}

class QuotaService {
  constructor({ pool, dashboardService, backoffMs = DEFAULT_BACKOFF_MS }) {
    if (!pool) throw new Error('pool required');
    if (!dashboardService) throw new Error('dashboardService required');
    this.pool = pool;
    this.dashboardService = dashboardService;
    this.backoffMs = Array.isArray(backoffMs) && backoffMs.length > 0
      ? backoffMs
      : DEFAULT_BACKOFF_MS;
  }

  // ── public ──────────────────────────────────────────────────────────────

  // 返回 { view, chat, chat_sync_failures, chat_manual_total, chat_manual_used,
  //         chat_manual_started_at, scraped_at, manual_fallback_active }
  async getQuotaState({ hrAccountId } = {}) {
    const row = await this.#readRow(hrAccountId);
    const quotas = row?.quotas || {};
    return {
      view: quotas.view || null,
      chat: quotas.chat || null,
      chat_sync_failures: Number(quotas.chat_sync_failures || 0),
      chat_manual_total: quotas.chat_manual_total ?? null,
      chat_manual_used: Number(quotas.chat_manual_used || 0),
      chat_manual_started_at: quotas.chat_manual_started_at ?? null,
      scraped_at: row?.scraped_at || null,
      manual_fallback_active: isManualActive(quotas)
    };
  }

  // PRD §6.5.3：retry 3 次（指数退避 ~5s/15s/45s）→ 失败累加 chat_sync_failures。
  // 成功时无条件清空 chat_manual_*、把 chat_sync_failures 重置 0（PRD §6.5.4）。
  // 返回 { ok, attempts, snapshot?, error? }
  async syncWithRetry({ hrAccountId, maxAttempts = 3 } = {}) {
    let attempts = 0;
    let lastError = null;
    let snapshot = null;
    while (attempts < maxAttempts) {
      attempts += 1;
      try {
        const result = await this.dashboardService.syncRecruitData({ hrAccountId });
        // C1: dashboardService._fetchAndSync 在 BOSS scrape 失败但今天已存在
        // snapshot 时会返回 { ok: true, kept: true } 复用旧数据。这种"假成功"
        // 不能算作真正的 sync —— 否则 chat_sync_failures 会被错误重置 0、手动
        // 兜底字段被清空，导致 PRD §6.5.5 "连续 3 次 sync 失败 → 激活手动兜底"
        // 永远进不去。把 kept=true 当成失败、走 retry。
        if (result && result.kept === true) {
          throw new Error('boss_recruit_scrape_kept_stale');
        }
        snapshot = result;
        // 成功路径：清手动模式 + failures=0
        await this.#patchQuotas(hrAccountId, {
          chat_sync_failures: 0,
          chat_manual_total: null,
          chat_manual_used: 0,
          chat_manual_started_at: null
        });
        return { ok: true, attempts, snapshot };
      } catch (err) {
        lastError = err;
        if (attempts < maxAttempts) {
          const idx = Math.min(attempts - 1, this.backoffMs.length - 1);
          await delay(this.backoffMs[idx]);
        }
      }
    }
    // I2: 失败路径只累加 1（一次完整 syncWithRetry call = 一次 sync 失败），
    // 而非 maxAttempts。PRD §6.5.5 措辞是"连续 3 次 auto sync 失败"，
    // 单次 retry 内的 3 次重试不应被算作 3 次独立 sync。
    const current = await this.#readRow(hrAccountId);
    const prev = Number(current?.quotas?.chat_sync_failures || 0);
    await this.#patchQuotas(hrAccountId, {
      chat_sync_failures: prev + 1
    });
    return {
      ok: false,
      attempts,
      error: lastError?.message || String(lastError) || 'unknown_error'
    };
  }

  // HR 在 UI 输入"今日总配额"，激活本地扣减模式。
  // 注意：这里不强制 failures>=3，由前端判断何时露出输入框，
  // service 层只负责数据写入（PRD 没规定 service 层必须 gate）。
  async setManualTotal({ hrAccountId, total } = {}) {
    const n = Number(total);
    if (!Number.isFinite(n) || !Number.isInteger(n) || n <= 0) {
      throw new Error('invalid_total');
    }
    await this.#patchQuotas(hrAccountId, {
      chat_manual_total: n,
      chat_manual_used: 0,
      chat_manual_started_at: new Date().toISOString()
    });
    return { ok: true };
  }

  // 在手动模式下本地 -count，返回剩余值；如未在手动模式或剩余=0 抛错。
  async consumeManualQuota({ hrAccountId, count = 1 } = {}) {
    const row = await this.#readRow(hrAccountId);
    const quotas = row?.quotas || {};
    if (!isManualActive(quotas)) {
      throw new Error('not_in_manual_mode');
    }
    const total = Number(quotas.chat_manual_total);
    const used = Number(quotas.chat_manual_used || 0);
    const remainingBefore = total - used;
    if (remainingBefore <= 0) {
      throw new Error('quota_exhausted');
    }
    const dec = Math.max(1, Number(count) || 1);
    const nextUsed = Math.min(total, used + dec);
    await this.#patchQuotas(hrAccountId, { chat_manual_used: nextUsed });
    return { remaining: total - nextUsed };
  }

  async isManualFallbackActive({ hrAccountId } = {}) {
    const row = await this.#readRow(hrAccountId);
    return isManualActive(row?.quotas || {});
  }

  // ── internals ──────────────────────────────────────────────────────────

  async #readRow(hrAccountId) {
    const sql = hrAccountId
      ? `select quotas, scraped_at from boss_recruit_snapshots
         where snapshot_date = current_date and hr_account_id = $1 limit 1`
      : `select quotas, scraped_at from boss_recruit_snapshots
         where snapshot_date = current_date and hr_account_id is null limit 1`;
    const params = hrAccountId ? [hrAccountId] : [];
    const result = await this.pool.query(sql, params);
    return result.rows[0] || null;
  }

  // 把 patch 字段合并到 quotas JSONB 上后整体替换。dashboard syncRecruitData 已
  // 通过 _saveSnapshot upsert 创建当日 row；这里若 row 不存在则 fallback
  // 上来一行（仅为了让 UI manual 输入在没有任何 sync 数据时也能用）。
  async #patchQuotas(hrAccountId, patch) {
    const current = await this.#readRow(hrAccountId);
    const merged = { ...(current?.quotas || {}), ...patch };
    if (current) {
      await this.pool.query(
        `update boss_recruit_snapshots
            set quotas = $1
          where snapshot_date = current_date
            and coalesce(hr_account_id, 0) = coalesce($2, 0)`,
        [merged, hrAccountId || null]
      );
    } else {
      // M2: scraped_at 用 epoch 0 作为 sentinel —— 这条 quota-only 占位行不代表
      // "今天 dashboard scrape 已成功"。dashboard.getSummary 取的是最新 snapshot，
      // 用 epoch 时间戳避免它把这条空 metrics 行误当成今日数据。
      // schema 里 scraped_at NOT NULL，所以不能塞 null。
      await this.pool.query(
        `insert into boss_recruit_snapshots (snapshot_date, metrics, quotas, scraped_at, hr_account_id)
         values (current_date, $3, $1, $4, $2)
         on conflict (snapshot_date, coalesce(hr_account_id, 0)) do update
           set quotas = excluded.quotas`,
        [merged, hrAccountId || null, {}, new Date(0).toISOString()]
      );
    }
  }
}

module.exports = {
  QuotaService,
  // exported for tests
  isManualActive,
  MANUAL_FALLBACK_THRESHOLD
};
