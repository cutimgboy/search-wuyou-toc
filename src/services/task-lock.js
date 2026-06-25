class TaskLock {
  constructor({ staleMs = 15 * 60 * 1000, clock = () => Date.now() } = {}) {
    this._holders = new Map();
    this._staleMs = staleMs;
    this._clock = clock;
  }

  // 锁键优先级:bossAccountId(账号级:boss:<id>,同账号串行、跨账号并发)
  //  > hrAccountId(遗留 hr:<id>) > __global__(无账号信息时的全局互斥,保留旧语义)。
  // run-launcher 在多账号下传 bossAccountId → 各账号各持各的浏览器锁,互不阻塞;
  // 不传时退化为 __global__(纯单测/单账号零侵入,既有断言不破)。
  #lockKeyFor({ bossAccountId, hrAccountId }) {
    if (bossAccountId != null && Number(bossAccountId) > 0) return `boss:${Number(bossAccountId)}`;
    if (hrAccountId) return `hr:${hrAccountId}`;
    return '__global__';
  }

  tryAcquire({ runId, jobKey, taskType, hrAccountId, bossAccountId } = {}) {
    const lockKey = this.#lockKeyFor({ bossAccountId, hrAccountId });

    if (this._holders.has(lockKey)) {
      return false;
    }

    const nowMs = this._clock();
    this._holders.set(lockKey, {
      runId,
      jobKey,
      taskType,
      hrAccountId: hrAccountId || null,
      bossAccountId: bossAccountId != null && Number(bossAccountId) > 0 ? Number(bossAccountId) : null,
      acquiredAt: new Date(nowMs).toISOString(),
      acquiredAtMs: nowMs,
      heartbeatAtMs: nowMs
    });

    return true;
  }

  release(runId) {
    for (const [key, holder] of this._holders) {
      if (holder.runId === runId) {
        this._holders.delete(key);
        return;
      }
    }
  }

  heartbeat(runId) {
    if (runId === undefined || runId === null) return false;
    const nowMs = this._clock();
    for (const holder of this._holders.values()) {
      if (holder.runId === runId) {
        holder.heartbeatAtMs = nowMs;
        return true;
      }
    }
    return false;
  }

  reapStale({ staleMs, now } = {}) {
    const effectiveStaleMs = Number.isFinite(staleMs) ? staleMs : this._staleMs;
    if (!Number.isFinite(effectiveStaleMs) || effectiveStaleMs <= 0) {
      return [];
    }
    const nowMs = Number.isFinite(now) ? now : this._clock();
    const reaped = [];
    for (const [key, holder] of this._holders) {
      const lastActive = Number.isFinite(holder.heartbeatAtMs)
        ? holder.heartbeatAtMs
        : (Number.isFinite(holder.acquiredAtMs) ? holder.acquiredAtMs : nowMs);
      const idleMs = nowMs - lastActive;
      if (idleMs >= effectiveStaleMs) {
        reaped.push({ ...holder, idleMs });
        this._holders.delete(key);
      }
    }
    return reaped;
  }

  // 兼容:数字实参沿用旧 hr:<id> 语义(既有调用方);{bossAccountId}/{hrAccountId} 对象实参
  // 走账号级 boss:<id> / hr:<id> 键。无实参 → 任意持有者 / 全局是否忙。
  #holderKeyArg(arg) {
    if (arg && typeof arg === 'object') {
      if (arg.bossAccountId != null && Number(arg.bossAccountId) > 0) return `boss:${Number(arg.bossAccountId)}`;
      if (arg.hrAccountId) return `hr:${arg.hrAccountId}`;
      return null;
    }
    if (arg) return `hr:${arg}`;
    return null;
  }

  getHolder(arg) {
    const key = this.#holderKeyArg(arg);
    if (key) {
      const holder = this._holders.get(key);
      return holder ? { ...holder } : null;
    }
    const first = this._holders.values().next().value;
    return first ? { ...first } : null;
  }

  isBusy(arg) {
    const key = this.#holderKeyArg(arg);
    if (key) {
      return this._holders.has(key);
    }
    return this._holders.size > 0;
  }

  getAllHolders() {
    const result = [];
    for (const holder of this._holders.values()) {
      result.push({ ...holder });
    }
    return result;
  }
}

module.exports = { TaskLock };
