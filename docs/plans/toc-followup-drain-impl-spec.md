> 由架构 workflow(4 路契约分析 → 架构师规格 → 评审 → 终稿,7 agent)产出(2026-06-04)。评审发现的 BLOCKER(消红点 peek 在无 session 新 run 上必失败)+ 8 issues/5 landingRisks 已在终稿修正。配套 [[toc-rechat-design]] 设计依据。**本文是实现规格,按 §7 实现顺序逐步落地。**
>
> **实现期修正(2026-06-04,后端步骤1-6 已落地 + 单测 9/9 过)**:§3(c) `#maybeDrainInbox` 原写 `createRun({jobKey:null})`,在 SQLite 下会 `job_not_found`(`#createRunSqlite` 按 `job_key` 查 job,评审未抓到、单测暴露)。已改为先 `#buildInboxDrainContext()`、取 `jobsByEncryptId` 首个 job 作 `ownerJob.job_key` 占位(对齐 dispatcher ownerJobKey,仅审计;run() 的 `options.jobKey` 仍为 `null` 表跨 job),无 active job 则跳过 drain。**已落地步骤:1 注入 / 2 #executeLoopRun / 3 context / 4-6 followup·rechat·peek·drain·tick,均 node --test 绿、source 零回归。**

# search-boss toC 复聊/消红点/跟进调度 + 交互配置 + UI port —— 终版可执行实现规格

> 本规格已对照实际源码逐锚点核验。所有 file:line 与契约均为实读结果(见 §0 核验台账)。评审的 1 个 BLOCKER 与 5 个 MAJOR 已全部修正并锁定**唯一方案**;3 处 reuseGap 已抽公共方法/纯函数。

## 0. 核验台账(本规格据此自洽)

| 锚点 | 实读结论 |
|---|---|
| `chat-peek-unread` CLI(`scripts/boss-cli.js:460-466`) | `sessionStore.loadSession(options.runId).targetId` → **未 bindTarget 的新 run 无 session/targetId,peek 必抛错**。BLOCKER 成立。 |
| `bossCliRunner.bindTarget`(`boss-cli-runner.js:14-39`) | 执行 `target bind --run-id <id>` 子命令,**会写 session(含 targetId)**;`mode!=='source'&&!=='sync'` 时加 `--prefer-chat`。 |
| `bossCliRunner.peekChatUnreadCount`(`boss-cli-runner.js:186`) | 仅 `chat-peek-unread --run-id`,轻量 CDP evaluate。 |
| `followupLoopService.run`(`followup-loop-service.js:79-126`) | 入参:`{runId,jobKey,mode='followup',maxThreads,interactionTypes,rechatMaxScanDays,rechatConsecutiveOutboundLimit,rechatActiveMinutesStart/End,bossCliRunner:runnerOverride,inboxDrainContext,signal,heartbeat}`;`runner = runnerOverride || this.bossCliRunner` → **不传 bossCliRunner 即用注入 singleton**。`interactionTypes` 默认 `['request_resume']`;scan/limit override 需 `>0` 才生效。 |
| `#runImpl`(`:128-185`) | **run() 内部第 185 行自调 `runner.bindTarget`** → 传给 run() 的 inbox_drain run 会自行 bind(故 self-built run 跑 run() 没问题;问题只在 run() 之前 peek)。 |
| 实际 rechat/inbox_drain 事件全集 | `rechat_skipped_off_hours`/`rechat_phase_started`/`rechat_warning`/`rechat_empty`/`rechat_queue_built`/`rechat_max_threads_reached`/`rechat_daily_limit_reached`/`rechat_checkpoint`/`rechat_phase_completed`/`rechat_resume_not_downloaded`/`rechat_resume_attachment_not_ready`/`rechat_info_collected_skip`/`rechat_filter_skipped`/`rechat_consecutive_skip`/`rechat_error`/`rechat_interactions_skipped_no_candidate_reply`;`candidate_evaluated`/`candidate_skipped`(rechat 路径也发,**event_type 非 rechat_ 前缀**);inbox_drain 侧 `inbox_drain_unknown_job_skipped` + 复用全部 `followup_loop_*`。**评审 MINOR 部分修正:`candidate_evaluated` 确实存在,但其 key 非 `rechat_`,守卫需显式纳入。** |
| `sanitizeSourcingCustomization`(`job-service.js:806-829`) | 整对象重建,白名单 `interactionTypes`(`SOURCING_INTERACTION_TYPES_ALLOWED`)+`rechatMaxScanDays`[1,30]+`rechatConsecutiveOutboundLimit`[1,10];**漏键被抹**。 |
| `/api/jobs` 列表(`job-service.js:530-559` SQLite) | 返回 **snake_case** `boss_encrypt_job_id`/`job_key`/`job_name`/`status`;**不含 `sourcing_customization`**。 |
| `/api/jobs/:bossEncryptJobId` 详情(`app.js:2225`,`job-service.js:561-601`) | 返回 `{ item }`,`item.sourcing_customization` **存在**(SQLite 下为 JSON 字符串)。 |
| PATCH 路由(`app.js:2373`) | 读 `req.body.sourcingCustomization`,返回 `{ item }`。 |
| `collectPlanSlotPayload`(`toc-api.js:2302-2334`) | `selectedJobs = activeJobs.filter(id && !['closed','offline'].includes(status)).slice(0, limit)`,`limit=#limitSlider`;`slotType:'greeting'`,`metadata:{source,dailyLimit,safetyMode}`。 |
| `formatRunEventForTimeline`(`toc-api.js:2409-2467`) | if-else 链:`resume`(~2430)、`skip`(~2450)、`candidate`(~2426)会**泛化吞掉** rechat 子类型 → rechat 分支须**插在第一个 if 之前 + early return**。 |
| `hydrateCandidateDetail`(`toc-api.js:1123-1144`) | **整体重建 `#timeline.innerHTML`**(messages+actions),无富气泡;takeover/手动接管**已移除**(`:1141` 注释)。 |
| 现 `candidate-detail.html`(`:230-231,525`) | 已有 `.takeover-status`/`.is-manual` + `#takeoverStatus` 单行文案「自动复聊跟进中…」。**port = 升级这行为多态状态条,非注入新接管 UI。** |
| `wireCandidateDetailManualReplyUnavailable`(`toc-api.js:1240-1259`) | 以 `.textContent` 改写 `#takeoverStatus` + 加 `.is-manual`。 |
| `plan_slots` schema(`toc-sqlite-schema.js:256`) | `slot_type in ('greeting','followup')` —— followup slot **合法**;`metadata` 列存在。 |
| `#findOverlappingSlots`(`plan-service.js:542`) | **slot_type 无关**,任意两 slot 重叠即 `slot_overlap`(`:239/379`)。 |
| 现 `plan.html`(`:400`) | 周额度已软化「待接入真实账号系统」——**不照搬 design「本周已用 92」**。 |

---

## 1. 总览与复用原则

**一句话**:六种能力("消红点/复聊/跟进/要简历/换微信/换电话")早已由 `followupLoopService.run({mode, interactionTypes, ...})` 全部实现(`server.js:157-170` 已实例化)。唯一缺口是 **`TocAutomationService` 没拿到该 service、`tick` 无对应分支**。本规格只造三类胶水:① 注入 + tick 分支 + 收尾 peek(调度层);② `sourcing_customization` 的 GET-合并-PATCH 接线(配置层);③ 5 页静态 HTML/CSS port + `toc-api.js` 注入扩展(UI 层)。**零行新 BOSS 操作,零行新 followup 编排。**

### 能力 → 复用底座(零新写 BOSS 操作的证明)

| 能力 | followup-loop 入口 | 复用的 boss-cli-runner 原子操作 | gate / 关键逻辑 |
|---|---|---|---|
| **消红点 inbox_drain** | `run({mode:'inbox_drain', inboxDrainContext})` → `#runImpl` 按 `thread.encryptJobId` 路由 | `peekChatUnreadCount`(触发判断)+ `inspectFullChatDataSources` + `clickChatRow`(unknown job 也点,纯消红点)+ `inspectChatThreadState` + `readOpenThreadMessages` | unknown job 只 click 消红点(`inbox_drain_unknown_job_skipped`) |
| **复聊 rechat** | `run({mode:'rechat'})` → `#runRechatPhase` | `selectChatAllFilter` + `inspectVisibleChatList` + `clickChatRow` + `getResumePanel` + `sendChatMessage` + 按 interactionTypes 的 `clickRequestResume`/`clickExchangeAction` | `consecutiveOutbound ≥ limit` → skip;沉默者不催简历(`rechat_interactions_skipped_no_candidate_reply`) |
| **跟进 followup** | `run({mode:'followup', interactionTypes})` → 未读队列 + 末尾 `#runRechatPhase` | `selectChatUnreadFilter` + `inspectFullChatDataSources` + `clickChatRow` + `getResumePanel` + `inspectContactExchangeState` + `sendChatMessage` + missing 差集执行 | missing = interactionTypes − collected |
| **要简历 / 换微信 / 换电话** | `interactionTypes` 含对应项 → `#requestResumeWhenReady` / `#executeExchangeAction` | `clickRequestResume` / `clickExchangeAction`(actionText 换微信/换电话)+ 落库;consent 侧 `accept*Consent` | consent 接受由 interactionTypes gate |

`run()` 已封装全流程(toC 直接调,无需重写):`bindTarget`(`:185`)/`bringToFront`/`navigateTo` chat 页 / dataSources hydrate 轮询(inbox_drain 6 次)/ frozen queue 去重 / 自调 `completeRun`/`failRun`。

---

## 2. 模块拆分与依赖拓扑

| 模块 | 职责 | 关键文件 | 依赖 |
|---|---|---|---|
| **A. 调度层** | 注入 `followupLoopService`+`bossCliRunner`;**抽 `#executeLoopRun` 三处共用**;`tick` followup 分支;**source/followup 收尾 in-run peek**(BLOCKER 修复);`#maybeDrainInbox`(用收尾 peek 结果新建 inbox_drain run);`#buildInboxDrainContext`(经 `buildInboxDrainMaps` 纯函数) | `src/server.js`、`src/services/toc-automation-service.js` | `followupLoopService.run`、`agentService._getJobNanobotContext`(SQLite 分支就绪 `agent-service.js:2623`)、`pool`、`bossCliRunner.peekChatUnreadCount`/`bindTarget` |
| **B. 配置写入** | 复聊三参数 + interactionTypes 落 `jobs.sourcing_customization`(GET-合并-PATCH);**写入 job 集与 `collectPlanSlotPayload` 完全一致** | `public/toc-app/assets/toc-api.js` | 已就绪:`PATCH /api/jobs/:id/sourcing-customization`、`sanitizeSourcingCustomization` |
| **C. UI port** | 5 页静态 HTML/CSS 从 `docs/design/toc/pages/` 搬到 live;`toc-api.js` 注入扩展(rechat 事件翻译、candidate-detail 多态状态条) | `public/toc-app/pages/{plan,jobs,logs,candidate-detail,home}.html`、`toc-api.js` | §5 注入契约 |
| **D. 测试** | `node --test`:tick followup/inbox_drain 分支、in-run peek、source 不回归、merge 不抹键 | `test/toc-automation-followup.test.js`(新) | mock service/runner/pool/agentService |

**拓扑**:A 是核心(无 A 则 B/C 是死的)→ B 与 C 并行(只依赖已就绪后端)→ D 跟随 A。

---

## 3. 后端实现规格

> **唯一方案锁定(贯穿 §3/§4/§5/§7)= 方案 B':不建独立 followup slot。** 见 §4 决策与触发链。`tick` **不按 slot_type 分流到 startFollowupOnce**(那会成死代码);主动复聊由 **greeting(source)run 收尾后显式追加 `followupLoopService.run({mode:'rechat'})`** 触发;时段内反复消红点由收尾 `inbox_drain` 承载。`startFollowupOnce` 仍提供(供未来手动/方案 A 复用),但 **tick 不依赖它**。

### (a) 注入 `followupLoopService` + `bossCliRunner`

**`src/server.js`**(`TocAutomationService` 实例化处)新增两个已在 scope 的依赖:

```js
const tocAutomationService = new TocAutomationService({
  pool,
  agentService,
  jobService,
  planService,
  runtimeStateService,
  sourceLoopService,
  followupLoopService,   // 新增:已在 :157-170 实例化
  bossCliRunner          // 新增:in-run peek 后新建 drain run 用
});
```

**`toc-automation-service.js` 构造器**(`:25-44`)加形参/字段:

```js
constructor({
  pool, agentService, jobService,
  planService = null, runtimeStateService = null, sourceLoopService = null,
  followupLoopService = null,   // 新增
  bossCliRunner = null,         // 新增
  nowProvider = () => new Date()
}) {
  // …既有赋值…
  this.sourceLoopService = sourceLoopService;
  this.followupLoopService = followupLoopService;  // 新增
  this.bossCliRunner = bossCliRunner;              // 新增
  this.nowProvider = nowProvider;
  this.isSqlite = isSqlitePool(pool);
  this.abortControllers = new Map();
}
```

### (a-2) `#findJobById` / `#findJobByKey` 扩列

followup/rechat 分支需读 `sourcing_customization`。两处 SELECT 都补该列(`:323-332` 与 `:312-320`):

```js
async #findJobById(jobId) {
  const result = await this.pool.query(
    `select id, job_key, boss_encrypt_job_id, job_name, sourcing_customization
       from jobs where id = $1 limit 1`,
    [jobId]
  );
  return result.rows[0] || null;
}
// #findJobByKey 同样补 sourcing_customization 列
```

> **SQLite 红线**:`sourcing_customization` 读回是 **JSON 字符串**,用前必 `safeJson()`(`toc-automation-service.js:15` 已有)。

### (a-3) 抽 `#executeLoopRun`(reuseGap-1:source/followup/drain 三处共用三段式)

把 `#executeSourceRun`(`:241-273`)的 `markBrowserBusy → run → getRunStatus 守卫 → finally release` 抽成通用私有方法,避免守卫逻辑漂移:

```js
// 通用 loop run 执行器:source / followup / inbox_drain 三处共用
async #executeLoopRun({ runId, loopService, runOpts, eventPrefix }) {
  try {
    await this.#markBrowserBusy(runId);
    const result = await loopService.run({ runId, signal: runOpts.signal, ...runOpts.options });
    const status = await this.agentService.getRunStatus?.(runId);
    if (!this.#isTerminalStatus(status)) {
      await this.agentService.completeRun({
        runId, eventId: `${eventPrefix}-complete:${runId}`,
        payload: result?.stats || result || {}
      });
    }
    return result || { ok: true };
  } catch (error) {
    const status = await this.agentService.getRunStatus?.(runId);
    if (!this.#isTerminalStatus(status)) {
      await this.agentService.failRun({
        runId, eventId: `${eventPrefix}-fail:${runId}`,
        message: error.message || `${eventPrefix} run failed`,
        payload: { reason: error.message || `${eventPrefix}_run_failed` }
      });
    }
    throw error;
  } finally {
    await this.#releaseBrowser(runId);
  }
}

#isTerminalStatus(status) {
  return ['completed', 'failed', 'stopped'].includes(status);
}
```

> **守卫枚举核对(评审 MINOR)**:`getRunStatus` SQLite 分支返回值与 `['completed','failed','stopped']` 一致(source 路径已用同一守卫且在跑,实测对齐)。`#isTerminalStatus` 统一三处口径,T10 显式断言其生效。

`#executeSourceRun` 改为薄封装(保持 source 路径零行为变化):

```js
async #executeSourceRun({ runId, jobKey, targetCount, signal }) {
  return this.#executeLoopRun({
    runId, loopService: this.sourceLoopService, eventPrefix: 'toc-source',
    runOpts: {
      signal,
      options: {
        jobKey,
        ...(Number.isFinite(Number(targetCount)) ? { targetCount: Number(targetCount) } : {})
        // 不传 bossCliRunner —— 用注入 singleton(对齐原 :244)
      }
    }
  });
}
```

### (a-4) `startFollowupOnce` + `#executeFollowupRun`(照搬 source 范式,经 `#executeLoopRun`)

```js
async startFollowupOnce({ jobKey, interactionTypes = null, rechatMaxScanDays = null,
                          rechatConsecutiveOutboundLimit = null, planSlotRunId = null,
                          mode = 'followup', reason = 'manual' } = {}) {
  if (!this.followupLoopService?.run) throw new Error('followup_loop_not_configured');
  const job = await this.#findJobByKey(jobKey);
  if (!job) throw new Error('job_not_found');

  const timestamp = this.nowProvider().toISOString();
  const run = await this.agentService.createRun({
    runKey: `${mode}:${job.job_key}:${timestamp}`,
    jobKey: job.job_key, mode, planSlotRunId
  });
  await this.agentService.markRunStarted({ runId: run.id, occurredAt: timestamp });
  await this.agentService.recordRunEvent({
    runId: run.id, eventId: `toc-followup-start:${run.id}`, occurredAt: timestamp,
    eventType: 'toc_followup_run_started', stage: 'bootstrap',
    message: `TOC ${mode} run started`,
    payload: { reason, mode, jobKey: job.job_key, interactionTypes, planSlotRunId: planSlotRunId || null }
  });

  const controller = new AbortController();
  this.abortControllers.set(Number(run.id), controller);
  const finished = this.#executeFollowupRun({
    runId: run.id, jobKey: job.job_key, mode,
    interactionTypes, rechatMaxScanDays, rechatConsecutiveOutboundLimit,
    signal: controller.signal
  }).catch((error) => {
    console.error(`[toc-automation] ${mode} run ${run.id} failed: ${error.message}`);
    return { ok: false, error: error.message };
  }).finally(() => this.abortControllers.delete(Number(run.id)));

  return { ok: true, runId: run.id, runKey: run.runKey, jobKey: job.job_key, status: 'running', finished };
}

async #executeFollowupRun({ runId, jobKey, mode = 'followup', interactionTypes,
                            rechatMaxScanDays, rechatConsecutiveOutboundLimit, signal }) {
  return this.#executeLoopRun({
    runId, loopService: this.followupLoopService, eventPrefix: 'toc-followup',
    runOpts: {
      signal,
      options: {
        jobKey, mode,
        ...(Array.isArray(interactionTypes) && interactionTypes.length ? { interactionTypes } : {}),
        ...(Number.isFinite(Number(rechatMaxScanDays)) ? { rechatMaxScanDays: Number(rechatMaxScanDays) } : {}),
        ...(Number.isFinite(Number(rechatConsecutiveOutboundLimit)) ? { rechatConsecutiveOutboundLimit: Number(rechatConsecutiveOutboundLimit) } : {})
        // 不传 bossCliRunner(对齐 source);run() 内部第 185 行自调 bindTarget
      }
    }
  });
}
```

> **一致性红线**:`run()` 不传 `bossCliRunner` → 用 `followupLoopService` 注入的 singleton(对齐 `#executeSourceRun`);**不抄** dispatcher 的 `_resolveRunnerForRun`/`perInstanceRunner`/`browserInstanceManager`(toC 无这些依赖)。

### (b) `tick`:greeting run + 收尾 in-run peek + 条件追加 rechat(方案 B' 触发链)

**不改 slot 选取与单 slot 模型**(`tick:163-166` 维持取首个命中 slot)。把 `:185-238` 的 `startSourceOnce + finished 收尾` 改为:source 跑完 → **in-run peek 拿 badge(BLOCKER 修复)→ 收尾 update → 若 `rechatEnabled` 追加 rechat → 据 badge 触发 inbox_drain**。

```js
// :185 起,替换 startSourceOnce + finished 块:
const slotType = slot.slot_type;          // 方案 B' 下恒为 'greeting'
const started = await this.startSourceOnce({
  jobKey: job.job_key,
  targetCount: slotType === 'greeting' ? slotJob.allocation : null,
  planSlotRunId: slotRun.id,
  reason: 'plan_tick'
});

const finished = started.finished
  // 1) in-run peek:复用刚跑完、session 仍存活的 source runId(BLOCKER 修复)
  .then(async (result) => {
    const residualBadge = await this.#peekResidualBadge(started.runId);
    return { result, residualBadge };
  })
  // 2) plan_slot_runs 收尾(沿用原 :199-216,用 started.runId)
  .then(async ({ result, residualBadge }) => {
    const status = result?.ok === false ? 'skipped' : 'completed';
    const latest = await this.#findSlotRunById(slotRun.id);
    const nextSnapshot = {
      ...safeJson(latest?.snapshot, snapshot),
      finishedAt: new Date().toISOString(), runId: started.runId,
      residualBadge, result: result || null
    };
    await this.pool.query(
      `update plan_slot_runs set status = $2, snapshot = $3,
              finished_at = current_timestamp, updated_at = current_timestamp
        where id = $1`,
      [slotRun.id, status, nextSnapshot]
    );
    return { result, residualBadge };
  })
  // 3) 方案 B' 主动复聊触发链:rechatEnabled 时,对 greeting slot 的 job 追加 rechat
  .then(async ({ result, residualBadge }) => {
    try { await this.#maybeRunRechat(slot, job, now); }
    catch (e) { console.warn(`[toc-automation] rechat after greeting failed: ${e.message}`); }
    return { result, residualBadge };
  })
  // 4) 收尾 inbox_drain:badge>0 才新建 drain run(该 run 自行 bindTarget)
  .then(async ({ result, residualBadge }) => {
    try { await this.#maybeDrainInbox({ residualBadge, now }); }
    catch (e) { console.warn(`[toc-automation] inbox_drain after run failed: ${e.message}`); }
    return result;
  })
  .catch(async (error) => {           // 原 :217-229 catch 保留
    const latest = await this.#findSlotRunById(slotRun.id);
    await this.pool.query(
      `update plan_slot_runs set status = 'skipped', snapshot = $2,
              finished_at = current_timestamp, updated_at = current_timestamp
        where id = $1`,
      [slotRun.id, { ...safeJson(latest?.snapshot, snapshot), error: error.message }]
    );
    throw error;
  });

return { ok: true, handled: true, runId: started.runId, slotRunId: slotRun.id, jobKey: job.job_key, finished };
```

**`#peekResidualBadge`(BLOCKER 核心修复 —— 复用 dispatcher post-loop retry-on-zero,reuseGap-2)**:

```js
// 复用刚跑完的 source/followup runId(session 仍在);retry 5×800ms 等 recommend 页 hydrate。
// 对照 plan-dispatcher:1923-1945:source loop 收尾 navigateTo recommend 后 .menu-chat-badge
// 可能尚未渲染,首次 peek 易得 0 → retry。
async #peekResidualBadge(runId) {
  if (!this.bossCliRunner?.peekChatUnreadCount || !runId) return 0;
  const maxAttempts = 5;
  let badge = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) await new Promise((r) => setTimeout(r, 800));
    try {
      const peek = await this.bossCliRunner.peekChatUnreadCount({ runId });
      badge = Number(peek?.count || 0);
      if (badge > 0) break;
    } catch (err) {
      console.warn(`[toc-automation] peek attempt ${attempt + 1} failed for run ${runId}: ${err.message}`);
    }
  }
  return badge;
}
```

> **BLOCKER 修复说明**:peek 用的是**刚跑完的 source runId**——此 run 在 `#executeLoopRun` 的 `finally #releaseBrowser` 释放的是 `browser_instances` 串行锁,**不删 session**(session 由 CLI 子进程的 `sessionStore` 持久化);其 `targetId` 在 `chat-peek-unread` `loadSession(runId)` 时仍可读。故 in-run peek 成功,**不再在无 session 的新 run 上 peek**。这与 dispatcher post-loop peek(`plan-dispatcher:1934`,复用同 runId)同构。

**`#maybeRunRechat`(方案 B' 主动复聊触发链 —— 修复 MAJOR「复聊在方案 B 下无触发路径」)**:

```js
async #maybeRunRechat(slot, job, now = this.nowProvider()) {
  if (!this.followupLoopService?.run) return { ok: true, skipped: 'not_configured' };
  // 开关:greeting slot.metadata.rechatEnabled(方案 B' 落点,无 DDL)
  const slotMeta = safeJson(slot.metadata, {});
  if (!slotMeta.rechatEnabled) return { ok: true, skipped: 'rechat_disabled' };

  const sc = safeJson(job.sourcing_customization, {});
  // mode='rechat':只跑主动复聊阶段(沉默者顶一下/到上限停),不扫未读队列
  const started = await this.startFollowupOnce({
    jobKey: job.job_key,
    mode: 'rechat',
    interactionTypes: Array.isArray(sc.interactionTypes) ? sc.interactionTypes : null,
    rechatMaxScanDays: sc.rechatMaxScanDays ?? null,
    rechatConsecutiveOutboundLimit: sc.rechatConsecutiveOutboundLimit ?? null,
    planSlotRunId: null,
    reason: 'plan_tick_rechat'
  });
  return await started.finished;     // 串行:在 source run 已 release 之后才起,不抢浏览器
}
```

> **single-instance 锁交互**:`#maybeRunRechat`/`#maybeDrainInbox` 均在 source `finished` 链尾(source run 已进终态、已 `#releaseBrowser`)才新建 run,故不双占浏览器。它们写入 `sourcing_runs` 会被后续 tick 的 `#findActiveRun`(`:157`)视为活跃 → tick 退出 `run_already_active`,这正是期望的全局单飞。**必须保证其任何路径都把 run 推到终态**(`#executeLoopRun` 守卫 + no_unread 直 complete),否则卡死后续 tick。

### (c) `#maybeDrainInbox`(用收尾 peek 结果,新建 drain run 自行 bindTarget)

```js
async #maybeDrainInbox({ residualBadge, now = this.nowProvider() } = {}) {
  if (!this.isSqlite || !this.followupLoopService?.run) return { ok: true, skipped: 'not_configured' };
  if (Number(residualBadge || 0) <= 0) return { ok: true, drained: false, count: 0 };

  const timestamp = now.toISOString();
  const run = await this.agentService.createRun({
    runKey: `inbox_drain:auto:${timestamp}`, jobKey: ownerJob.job_key, mode: 'inbox_drain', planSlotRunId: null  // 实现期修正:不能 null(见顶部)
  });
  await this.agentService.markRunStarted({ runId: run.id, occurredAt: timestamp });
  await this.agentService.recordRunEvent({
    runId: run.id, eventId: `toc-inbox-drain-start:${run.id}`, occurredAt: timestamp,
    eventType: 'toc_inbox_drain_run_started', stage: 'bootstrap',
    message: 'TOC inbox drain started',
    payload: { reason: 'post_run_peek', badge: Number(residualBadge) }
  });

  const inboxDrainContext = await this.#buildInboxDrainContext();
  const controller = new AbortController();
  this.abortControllers.set(Number(run.id), controller);
  try {
    // run() 内部第 185 行对此新 run 自行 bindTarget(mode=inbox_drain → 加 --prefer-chat),
    // 故无需在此预先 bindTarget。
    return await this.#executeLoopRun({
      runId: run.id, loopService: this.followupLoopService, eventPrefix: 'toc-inbox-drain',
      runOpts: {
        signal: controller.signal,
        options: { jobKey: null, mode: 'inbox_drain', maxThreads: 30, inboxDrainContext }
      }
    }).then((result) => ({ ok: true, drained: true, count: Number(residualBadge), result }));
  } finally {
    this.abortControllers.delete(Number(run.id));
  }
}
```

> **收敛/死循环防护**:不复刻 dispatcher 的 `inbox_drain_pending`/carry/snapshot 标记。`maxThreads:30` 截断单次 drain;若 drain 完仍有 badge,**下一 tick 的 greeting run 收尾 peek 会再次发现并再起 drain**——单调收敛,无需 pending 位。

### (d) `#buildInboxDrainContext` + `buildInboxDrainMaps`(reuseGap-3:抽纯函数)

把「逐 job 填三 Map」抽成共享纯函数(传入 jobRows + ctxResolver + jsonParse),dispatcher 与 toC 各自只提供 jobRows 来源:

```js
// 模块级纯函数:逐 job 填三 Map。dispatcher 与 toC 共用,避免两份逻辑各自演化。
async function buildInboxDrainMaps(jobRows, { resolveJobContext, parseJson }) {
  const jobsByEncryptId = new Map();
  const jobContextByJobKey = new Map();
  const sourcingByJobKey = new Map();
  for (const j of jobRows || []) {
    if (j.boss_encrypt_job_id) jobsByEncryptId.set(j.boss_encrypt_job_id, j);
    try {
      const ctx = await resolveJobContext(j.job_key);
      if (ctx) jobContextByJobKey.set(j.job_key, ctx);
    } catch (_) { /* 单 job 失败不阻塞;该 thread 走 unknown 兜底 */ }
    const sc = parseJson(j.sourcing_customization, null);
    if (sc && typeof sc === 'object') sourcingByJobKey.set(j.job_key, sc);
  }
  return { jobsByEncryptId, jobContextByJobKey, sourcingByJobKey };
}
```

toC 侧(SQLite,去 PG/去 hr_account):

```js
async #buildInboxDrainContext() {
  const result = await this.pool.query(
    `select id, job_key, boss_encrypt_job_id, sourcing_customization
       from jobs where status not in ('closed', 'offline')`
  );
  return buildInboxDrainMaps(result.rows || [], {
    resolveJobContext: (jobKey) => this.agentService._getJobNanobotContext(jobKey),  // SQLite 分支 agent-service:2623
    parseJson: (v, fb) => safeJson(v, fb)   // SQLite: sourcing_customization 是 JSON 字符串
  });
}
```

> **SQLite 红线**:严禁照搬 `#runInboxDrain`(`plan-dispatcher:1466-1496`)的 PG SQL(`now()`/`@>`/`any($1::bigint[])`/hr_account 维度);`sqlite-pool` 只译 `$N→?`,其余会炸。上面用 `status not in (...)` + `safeJson` 是 toC 已验证写法。dispatcher 改造为同样调用 `buildInboxDrainMaps`(传 PG jobRows + `(v)=>typeof v==='object'?v:JSON.parse(v)` parser),消除两份 Map 逻辑。

---

## 4. 配置写入规格

### followup slot 决策 —— **锁定方案 B'(唯一方案,贯穿全文)**

**采用方案 B'**(理由均有 file:line):

1. `#findOverlappingSlots`(`plan-service.js:542`)**slot_type 无关**,任意重叠抛 `slot_overlap`(`:239/379`)。方案 A「followup 与 greeting 同时段」必抛错——违背"同时段复聊"初衷。
2. toC 单账号无多 slot 优先级问题:`run()` 直接吃 run 选项(`:79-126`),无需 dispatcher 的「slot metadata 优先、回落 sourcing_customization」。
3. 方案 B' 让 `collectPlanSlotPayload`/`wirePlanSave` 仍单 greeting slot,**零结构性改造**,规避双 slotId 联动 bug。

**与评审「方案 B 自相矛盾 / 无触发路径」的修正(关键)**:方案 B' **不靠不存在的 followup slot 触发**,也**不靠 source run 自行进 rechat 阶段**(source 走 `sourceLoopService.run`,根本不进 followup-loop)。主动复聊由 **§3b 的 `#maybeRunRechat` 在 greeting run 收尾后显式调 `followupLoopService.run({mode:'rechat'})`** 触发——这是 toC 中唯一、明确的复聊触发链。`startFollowupOnce`/`#executeFollowupRun` **不是死代码**:`#maybeRunRechat` 直接调用它(`mode:'rechat'`)。

**落点**:
- 复聊开/关 → greeting slot 的 `metadata.rechatEnabled` 布尔(无 DDL,`metadata` 列已存在)。
- 复聊三参数 + interactionTypes → `jobs.sourcing_customization` 单一真相。
- 复聊时段 = greeting slot 时段(语义即用户要的"同时段")。

> 若团队坚持"开关=slot 存在性"(方案 A):需给 followup slot 排不与 greeting 重叠的时窗 + `collectPlanSlotPayload` 扩双 slotId 生命周期,且 `tick` 改为按 slot_type 分流到 `startFollowupOnce`。本规格**不采用**;§3b/§7 全按方案 B'。

### `patchSourcingCustomization` —— GET-合并-PATCH(字段名归一化 + 失败可见)

契约(`sanitizeSourcingCustomization:806-829` 实测):整对象重建,白名单三键,**漏键被抹** → 必须 GET→parse→合并→整对象 PATCH。`/api/jobs` 列表**不含** `sourcing_customization`,故 merge 必须取**详情**(`/api/jobs/:id` 返回 `item.sourcing_customization`)。

```js
// 归一化:列表恒为 snake_case boss_encrypt_job_id;camel 仅防御性兜底
function resolveBossJobId(job) {
  return job?.boss_encrypt_job_id || job?.bossEncryptJobId || '';
}

async function patchSourcingCustomization(bossJobId, partial) {
  const detail = await api(`/api/jobs/${encodeURIComponent(bossJobId)}`);
  const job = detail.item || detail;
  let current = {};
  const raw = job?.sourcing_customization;
  if (raw && typeof raw === 'object') current = raw;            // PG 兜底
  else if (typeof raw === 'string') { try { current = JSON.parse(raw) || {}; } catch (_) { current = {}; } }
  const merged = { ...current, ...partial };                    // 合并,不丢未改键
  return api(`/api/jobs/${encodeURIComponent(bossJobId)}/sourcing-customization`, {
    method: 'PATCH',
    body: JSON.stringify({ sourcingCustomization: merged })
  });
}
```

> **字段名 MAJOR 修正**:列表实读为 snake_case(`job-service.js:530`),统一用 `resolveBossJobId()`。取不到 `bossJobId` 的 job **不静默吞**——`console.warn` + 累计计数,UI 反馈「N 个职位未保存复聊设置」(见下)。

### jobs 第 5 步 chip → interactionTypes(扩 `wireJobFilterConfig` save,`:584-625` 现 PATCH 之后追加)

```js
// 在 custom-requirement PATCH 成功之后:
const actionChips = $$('[data-chip-group="actions"] .chip.is-active', modal);
const labelToType = { '求简历': 'request_resume', '换电话': 'exchange_phone', '换微信': 'exchange_wechat' };
const interactionTypes = actionChips.map((c) => labelToType[(c.textContent || '').trim()]).filter(Boolean);
const finalTypes = interactionTypes.length ? interactionTypes : ['request_resume'];  // 兜底,对齐 run() 默认
try {
  await patchSourcingCustomization(bossJobId, { interactionTypes: finalTypes });
} catch (e) {
  console.warn('[toc-api] save interactionTypes failed', e);
  // 不阻塞 custom-requirement 已存的成功态
}
```

### plan 复聊卡三参数 —— 写入 job 集**与 `collectPlanSlotPayload` 完全一致**(MAJOR 修复)+ 防抖 + 并发 + 失败可见

```js
// wirePlanSave 内新增监听(防抖):
let rechatSaveTimer = null;
['#rechatSwitch', '#rechatRounds', '#rechatDays'].forEach((sel) => {
  const el = $(sel);
  if (el) el.addEventListener('change', () => {
    clearTimeout(rechatSaveTimer);
    rechatSaveTimer = setTimeout(scheduleRechatSave, 400);   // 防抖,避免频繁往返卡 UI
  });
});

async function scheduleRechatSave() {
  const rounds = Math.min(10, Math.max(1, Number($('#rechatRounds')?.value || 3)));  // [1,10]
  const days   = Math.min(30, Math.max(1, Number($('#rechatDays')?.value || 7)));    // [1,30]

  // 关键:job 集复用 collectPlanSlotPayload 的同一选择逻辑(activeJobs.slice(0, limit)),
  // 保证"写复聊参数的 job"== "进 plan 的 job"(MAJOR 修复)。
  let selectedJobs;
  try { selectedJobs = selectPlanJobs(jobs); }   // 抽自 collectPlanSlotPayload 的纯函数
  catch (_) { return; }

  const tasks = selectedJobs.map((j) => {
    const bossJobId = resolveBossJobId(j);
    if (!bossJobId) return Promise.resolve({ skipped: true, name: j.job_name });
    return patchSourcingCustomization(bossJobId, {
      rechatConsecutiveOutboundLimit: rounds,
      rechatMaxScanDays: days
      // interactionTypes 不在此写 —— 由 jobs 第5步负责;两处键集不相交,GET-合并不互抹
    }).then(() => ({ ok: true })).catch((e) => ({ ok: false, name: j.job_name, error: e }));
  });
  const results = await Promise.allSettled(tasks);                 // 并发,不串行卡 UI
  const failed = results.filter((r) => r.value && r.value.ok === false).length
               + results.filter((r) => r.value && r.value.skipped).length;
  if (failed > 0) setPlanSaveState('error', `${failed} 个职位未保存复聊设置`);  // 失败可见,不静默

  // rechatEnabled 写 greeting slot.metadata(复用 collectPlanSlotPayload PUT 路径,metadata 加 rechatEnabled)
}
```

**`collectPlanSlotPayload` 重构(抽 `selectPlanJobs` 纯函数 + metadata 加 rechatEnabled)**:

```js
function selectPlanJobs(jobs) {
  const limit = Math.max(1, Number($('#limitSlider')?.value || $('#limitNum')?.textContent || 30));
  const activeJobs = (jobs || []).filter((job) => job.id && !['closed', 'offline'].includes(job.status));
  if (!activeJobs.length) throw new Error('plan_jobs_required');
  return activeJobs.slice(0, limit);
}
// collectPlanSlotPayload 改用 selectPlanJobs(jobs) 取 selectedJobs;
// metadata 加: rechatEnabled: Boolean($('#rechatSwitch')?.checked)
```

> **互覆盖防护**:jobs 第 5 步只写 `interactionTypes`,plan 复聊卡只写 `rechatMaxScanDays`/`rechatConsecutiveOutboundLimit`——两处都走 `patchSourcingCustomization` 的 GET-合并,**键集不相交**,不互抹。

---

## 5. UI port 清单(逐页 + 高危注入点)

源:`docs/design/toc/pages/`;目标:`public/toc-app/pages/`。**搬 HTML 连页面内联 `<style>` 一起搬,零 `app.css` 改动。**

| 页 | 从 design 搬 | live 改 | toc-api 注入 | 高危 |
|---|---|---|---|---|
| **plan.html** | 复聊卡(`#rechatSwitch checked`/`#rechatDesc`/`#rechatRounds` 默认3/`#rechatDays` 默认7/ⓘ常量文案)+ 内联 CSS | 插在现有 `.safe-card`(live `:404`)之后;**周额度以 live `:400`「待接入真实账号系统」为准,删 design「本周已用 92」假数字** | `wirePlanSave` 加 `#rechatSwitch/#rechatRounds/#rechatDays` 防抖监听 + `scheduleRechatSave`(§4) | `#rechatSwitch/#rechatRounds/#rechatDays` 是新锚点,id 须与 toc-api 监听一致 |
| **jobs.html** | tab E(`data-tab="E"` step 5「拿到人之后」)+ panel E(`data-panel="E"` + `.chip-row[data-chip-group="actions"]` 三 chip:求简历 is-active/换电话/换微信 + banner-info「只对回过你消息的候选人执行」)+ 内联 CSS | modal-desc「4 步」→「5 步」;tabs/panels 加 E;**接现有 chip/tab 切换 JS** | `wireJobFilterConfig` save 加 actions chip 采集 + `patchSourcingCustomization`(§4) | `data-chip-group="actions"` 新锚点;tab/panel E 须接同套切换逻辑 |
| **logs.html** | `.type-rechat` CSS + 复聊 filter chip(`data-type="rechat"`);**不搬静态 r1-r8 HTML**(live 数据驱动) | 加 `.type-rechat` 样式 + chip | **`hydrateLogs`(`:2551`)** run-card mode→pill:`source`→「寻源/打招呼」、`followup`+`inbox_drain`→统一「处理新回复」、`rechat`→「复聊」;**`formatRunEventForTimeline`** 加 rechat 分支(见下) | **致命**:不能把 design 静态 run-card 塞进 `#runScroll`(与 `hydrateLogs` 双写冲突);复聊呈现必须做进渲染函数 |
| **candidate-detail.html** | 多态状态条 CSS(复用现有 `.takeover-status`/`.is-manual`,新增 `.is-rechat`)+ 复聊气泡样式 | **现 `#takeoverStatus` 已是单行自动复聊文案(`:525`)→ 升级为多态状态条**;class 沿用 `takeover-status`,id 保持 `takeoverStatus` | **`hydrateCandidateDetail`(`:1136-1143`)** 整体重建 `#timeline.innerHTML` → port 复聊气泡须做进渲染(否则被抹);**`wireCandidateDetailManualReplyUnavailable`(`:1251`)** 用 `.textContent` 改写 `#takeoverStatus` → 若升级为富 HTML 状态条须改 `.innerHTML`(否则被摧毁) | **致命×2**:这两点不改,复聊 UI 被运行时覆盖;`renderCandidateDetailSummary`(`:1156-1174`)靠 `.info-row` 中文子串匹配('应聘岗位/当前公司/所在地/来源/联系方式'),**动 label 文案会静默断注入** |
| **home.html** | `.rechat-recap` CSS + HTML(`.rr-title`/`.rr-line`/`.rr-sub`) | 插入 `.rechat-recap` 卡(live `:351-444` quotaBar 附近) | **数据未就绪前上静态/降级文案**(见下风险),`.prog-stat .ps-num`/`#quotaBar` 既有锚点勿删 | `.rechat-recap` 数据口径未就绪,不逐 run 拉 detail 聚合 |

**`formatRunEventForTimeline` rechat/inbox_drain 分支(MINOR 修复:按实际事件全集,插在第一个 `if` 之前,early return)**:

```js
// 插在 toc-api.js:2418 第一个 if 之前(优先于 resume/skip/candidate 泛化分支):
if (key.startsWith('rechat_') || key.includes('inbox_drain')) {
  let stage = '复聊', title = '复聊处理', kind = 'active';
  if (key.includes('phase_started') || key.includes('queue_built')) { title = '开始复聊'; kind = 'active'; }
  else if (key.includes('phase_completed')) { title = '复聊完成'; kind = 'ok'; }
  else if (key.includes('consecutive_skip')) { title = '已连续顶到上限，先停'; kind = 'skip'; }
  else if (key.includes('interactions_skipped_no_candidate_reply')) { title = '还没回的人只先顶一下，不催简历'; kind = 'skip'; }
  else if (key.includes('info_collected_skip') || key.includes('filter_skipped')) { title = '已拿到信息，跳过'; kind = 'skip'; }
  else if (key.includes('skipped_off_hours')) { title = '非活跃时段，暂不复聊'; kind = 'skip'; }
  else if (key.includes('daily_limit_reached')) { title = '今日复聊已到上限'; kind = 'skip'; }
  else if (key.includes('max_threads_reached')) { title = '本轮处理量已满，下次继续'; kind = 'skip'; }
  else if (key.includes('resume_not_downloaded') || key.includes('resume_attachment_not_ready')) { title = '简历还没到，稍后再看'; kind = 'skip'; }
  else if (key.includes('empty')) { title = '本轮没有需要复聊的人'; kind = 'info'; }
  else if (key.includes('error')) { title = '复聊执行异常'; kind = 'error'; }
  else if (key.includes('checkpoint') || key.includes('warning')) { title = '复聊进行中'; kind = 'info'; }
  else if (key.includes('unknown_job_skipped')) { stage = '处理新回复'; title = '未知职位会话，仅消红点'; kind = 'skip'; }
  const subtitle = summary.text || '暂无更多说明，可打开原始记录查看本机事件明细。';
  return {
    className: `is-${kind}`,
    icon: kind === 'error' ? '!' : kind === 'skip' ? '–' : kind === 'active' ? '•' : '✓',
    stage, title, subtitle, reason: summary.reason
  };
}
// 注:rechat 路径的 candidate_evaluated / candidate_skipped 其 event_type 非 rechat_ 前缀,
// 由现有 candidate 泛化分支(:2426)正常处理为「发现候选人」,无需特判。
```

> **mode 映射红线**(`hydrateLogs:2551`):`inbox_drain` 与 `followup` 都映射「处理新回复」,`rechat` 单列「复聊」,`source` 映射「寻源/打招呼」;否则用户看见英文 mode 或把 inbox_drain 误显为独立类型。

---

## 6. 测试规格(`node --test`,`test/toc-automation-followup.test.js`)

mock:`pool`(固定行)、`agentService`(stub `createRun`/`markRunStarted`/`recordRunEvent`/`getRunStatus`/`completeRun`/`failRun`/`_getJobNanobotContext`)、`followupLoopService`(spy `run`)、`sourceLoopService`(spy `run`)、`bossCliRunner`(stub `peekChatUnreadCount`)、`planService`/`runtimeStateService`。**全 mock,不碰真实浏览器。**

| # | 用例 | 断言 |
|---|---|---|
| T1 | tick:greeting slot 跑完,`slot.metadata.rechatEnabled=true` | source `finished` 后调 `followupLoopService.run({mode:'rechat'})`(`#maybeRunRechat`),非 `sourceLoopService.run` |
| T2 | T1 的 job 有 `sourcing_customization`(JSON 字符串) | rechat run 收到正确解析的 `interactionTypes`/`rechatMaxScanDays`/`rechatConsecutiveOutboundLimit` |
| T3 | `rechatEnabled` 缺省/false | source 跑完**不调** `followupLoopService.run` 的 rechat(`#maybeRunRechat` 早退);source 路径零回归 |
| T4 | `#peekResidualBadge`:peek 返回 count=0 五次 | retry 5 次后返回 0;`#maybeDrainInbox` 不调 `run`,无新建 drain run |
| T5 | `#peekResidualBadge`:第 1 次抛错、第 2 次 count=5 | 返回 5(retry-on-error/zero 生效) |
| T6 | `#maybeDrainInbox`:residualBadge>0 | 新建 `mode:'inbox_drain'` run → 调 `run({mode:'inbox_drain',maxThreads:30,inboxDrainContext})`;context 三 Map 非空 |
| T7 | `#buildInboxDrainContext` / `buildInboxDrainMaps` | `jobsByEncryptId` key=boss_encrypt_job_id;`sourcingByJobKey` 对 JSON 字符串列正确 `safeJson`;单 job `_getJobNanobotContext` 抛错不阻塞整体 |
| T8 | runtime `pause_state!=='running'` | tick 不启动任何 run(`:153` 闸门) |
| T9 | `#findActiveRun` 命中(inbox_drain/rechat run 仍活跃) | tick 退出 `run_already_active`,不并发 |
| T10 | followup/rechat run 透传 signal | `abortControllers` 有该 run;`stopRun` 能 abort |
| T11 | `#executeLoopRun`:`run` 内部已 complete(getRunStatus 返终态) | 不重复 completeRun(`#isTerminalStatus` 守卫生效) |
| T12 | `#executeLoopRun`:`run` 抛错且非终态 | 调 failRun 一次 |
| T13(配置) | merge:只 PATCH `interactionTypes` 但已有 rechat 两键 | merge 后整对象含三键,rechat 不被抹(单测 `sanitizeSourcingCustomization` + 模拟前端 GET-合并) |
| T14(配置) | `selectPlanJobs` 与 `collectPlanSlotPayload` 选出的 job 集一致 | 两者对同一 jobs/limit 返回同一 id 序列(MAJOR 回归锁) |

---

## 7. 实现顺序与验证矩阵

| 步 | 改哪些文件 | 怎么验证 | 本地可跑? |
|---|---|---|---|
| **1. 注入** | `src/server.js`(传 `followupLoopService`+`bossCliRunner`)、`toc-automation-service.js`(构造器形参/字段) | 启动不报错;`tocAutomationService.followupLoopService`/`.bossCliRunner` 非空 | ✅ 启动 + 断言 |
| **2. 抽 `#executeLoopRun` + `#isTerminalStatus`;`#executeSourceRun` 改薄封装** | `toc-automation-service.js` | T11/T12;**source 路径回归**(既有 source 单测 + T3 不变) | ✅ `node --test` |
| **3. `#findJobById/ByKey` 扩列 + `buildInboxDrainMaps` 纯函数 + `#buildInboxDrainContext`** | `toc-automation-service.js`、`plan-dispatcher-service.js`(改调 `buildInboxDrainMaps`) | T7 | ✅ `node --test` |
| **4. `startFollowupOnce`/`#executeFollowupRun`** | `toc-automation-service.js` | T2/T10 | ✅ `node --test` |
| **5. `#peekResidualBadge`(BLOCKER 修复)** | `toc-automation-service.js` | T4/T5(stub peek 抛错/0/正值) | ✅ `node --test` |
| **6. `#maybeRunRechat`(方案 B' 触发链)+ `#maybeDrainInbox` + tick finished 链改造** | `toc-automation-service.js` | T1/T2/T3/T6/T8/T9 | ✅ `node --test` |
| **7. 配置写入** | `toc-api.js`(`patchSourcingCustomization`/`resolveBossJobId`/`selectPlanJobs`/`scheduleRechatSave`/jobs 第5步/`collectPlanSlotPayload` metadata) | T13/T14 + 手测 PATCH 往返(GET 看 merge 结果含三键) | ✅ 单测;往返需起服务 |
| **8. UI port:plan → jobs → home(静态低危,可并行)** | `public/toc-app/pages/{plan,jobs,home}.html` | live 页打开不崩;`#rechatSwitch`/`data-chip-group="actions"` 锚点生效;`#rechatSwitch` change 触发 PATCH(看 network) | ✅ 起服务浏览器验证 |
| **9. UI port:logs(改 `hydrateLogs`/`formatRunEventForTimeline`)** | `logs.html`、`toc-api.js` | 造 rechat/inbox_drain 事件 fixture,断言 timeline 命中复聊分支(非被 resume/skip 泛化吞);run-card pill 文案正确 | ✅ 单测 `formatRunEventForTimeline` + 浏览器 |
| **10. UI port:candidate-detail(改 `hydrateCandidateDetail`/`wireCandidateDetailManualReplyUnavailable`,最高危,最后做)** | `candidate-detail.html`、`toc-api.js` | 富 HTML 状态条不被 `.textContent` 摧毁(改 `.innerHTML`);复聊气泡不被 `#timeline` 重建抹掉;`.info-row` label 文案未改(`renderCandidateDetailSummary` 子串匹配仍命中) | ✅ 浏览器 + 注入断言 |
| **11. e2e 真机** | —— | 连真实 BOSS:跑 greeting slot → rechat 追加 → in-run peek → inbox_drain;看 logs 呈现「处理新回复」/「复聊」、candidate-detail 状态条 | ❌ **需真机**,无法本地自动化 |

---

## 8. 一致性 checklist + 风险边界

**与现有 source 流程一致性**:
- [ ] followup/rechat/inbox_drain run **不传 `bossCliRunner`** 给 `run()`,用注入 singleton(`#executeLoopRun` 统一,对齐原 `:244`);不抄 dispatcher 的 `_resolveRunnerForRun`/`perInstanceRunner`/`browserInstanceManager`。
- [ ] 三处共用 `#executeLoopRun`(markBrowserBusy→run→`#isTerminalStatus` 守卫→finally release),守卫逻辑不漂移。
- [ ] `#maybeRunRechat`/`#maybeDrainInbox` 在前一 run `finally #releaseBrowser` **之后**才 `#markBrowserBusy`(均在 finished 链尾,非链内),不双占浏览器。
- [ ] 新分支走同一 `runtimeStateService` pause 闸门(`:153`)、同一 `#findActiveRun` 单实例锁(`:157`)。
- [ ] AbortController set/delete + signal 透传,`stopRun` 无需改即可中断新分支。
- [ ] inbox_drain/rechat run 任何路径都进终态(no_unread/badge=0→不建 run;成功→complete;异常→fail),否则卡死后续 tick。

**BLOCKER 修复验证**:
- [ ] **peek 复用刚跑完的 source/followup runId(session 仍在),retry 5×800ms**;**绝不**在无 session 的新 run 上 peek。`#maybeDrainInbox` 新建的 drain run 由 `run()` 内部 `:185` 自行 bindTarget。

**SQLite 兼容**:
- [ ] 新 SQL 用 `$N` 占位 / `current_timestamp`(非 `now()`)/ JSON 列直传;**严禁** `now()`/`@>`/`any($1::bigint[])`/hr_account 维度。
- [ ] `sourcing_customization` 读回是 JSON 字符串,用前必 `safeJson`(`:15`)/`JSON.parse`(前端)。
- [ ] `_getJobNanobotContext` SQLite 分支(`agent-service.js:2623`)已就绪,直接复用。

**配置写入**:
- [ ] 复聊参数写入 job 集 = `collectPlanSlotPayload` 的 `selectPlanJobs`(`activeJobs.slice(0,limit)`)**完全一致**(T14 锁)。
- [ ] `patchSourcingCustomization` 字段名经 `resolveBossJobId` 归一化(列表恒 snake_case);取不到 bossJobId 的 job **不静默吞**,UI 提示「N 个职位未保存」。
- [ ] 并发 `Promise.allSettled` + 防抖 400ms,不串行卡 UI。
- [ ] jobs 第5步写 `interactionTypes`、plan 卡写 rechat 两键,键集不相交,GET-合并不互抹。

**UI 1:1**:
- [ ] 复聊 CSS 在各页 `<style>` 内联,搬 HTML 连样式块一起搬,零 `app.css` 改动。
- [ ] plan 周额度以 live `:400` 软化版为准,不照搬 design「本周已用 92」。
- [ ] candidate-detail 沿用 `takeover-status`/id `takeoverStatus`;升级富 HTML 须把 `wireCandidateDetailManualReplyUnavailable` 改 `.innerHTML`;复聊气泡做进 `hydrateCandidateDetail` 渲染(否则 `#timeline` 重建抹掉)。
- [ ] **不动** `.info-row` 中文 label 文案(`renderCandidateDetailSummary` 子串匹配依赖)。
- [ ] `formatRunEventForTimeline` rechat 分支插在第一个 `if` 之前 + early return(否则 `_resume`/`skip`/`candidate` 泛化吞掉)。

**边界声明(无法本地验证,只能单测 + 真机手测)**:
- **e2e 真实 BOSS 全链路无法本地自动化**:`peekChatUnreadCount`/`bindTarget`/`clickChatRow`/`clickRequestResume`/`clickExchangeAction` 等 CDP 操作依赖真实 BOSS 登录态与 DOM——单测只覆盖**调度逻辑/分支/参数/SQL 形状/retry**;BOSS 端实际点击、badge 归零、复聊真发、简历真到只能**真机手测**(步 11)。
- **candidate-detail 精确态(「已连续顶 2/3」)依赖 by-candidate(encryptUid)rechat 事件检索接口(brief D3),该接口缺失**;接口就绪前状态条只能上**降级态**(导流 logs),不可硬编码精确数字。
- **home `.rechat-recap` 数据未就绪**:`/api/runs` 只给 `event_count`/`candidate_count`,无分类型 rechat 小计;逐 run 拉 detail 聚合会放大首屏请求并与后端 stats 漂移。**数据就绪前上静态/降级文案**;就绪路径=新增轻量端点返回当天 rechat 小计(`rechat_phase_completed.payload` + `consecutive_skip` 计数)。
- **「沉默者不催简历」是后端硬行为**(`hasCandidateEngagement` gate);UI 文案如实(「还没回的人只先顶一下,不催简历」),**不可在前端承诺沉默者会被自动要简历**。

**关键 file:line 速查**:注入 `server.js`(`TocAutomationService` 实例化处)+ `toc-automation-service.js:25-44`;tick `:146-239`;source 范式 `:53-108,241-273`;browser 锁 `:275-299`;`#findJobById` `:323-332`;`run()` 契约 `followup-loop-service.js:79-126`;`#runImpl` bindTarget `:185`;peek 原子 `boss-cli-runner.js:186`;bindTarget `boss-cli-runner.js:14`;chat-peek-unread CLI `scripts/boss-cli.js:460`;dispatcher post-loop peek(retry 范式)`plan-dispatcher:1923-1945`;dispatcher inbox_drain maps `plan-dispatcher:1466-1496`;sanitize `job-service.js:806-829`(bounds 常量 `:801-804`);列表 `job-service.js:530`;详情 `:561`;detail 路由 `app.js:2225`(`{item}`);PATCH 路由 `app.js:2373`(`sourcingCustomization`);`_getJobNanobotContext` SQLite `agent-service.js:2623`;`slot_type` schema `toc-sqlite-schema.js:256`;`#findOverlappingSlots` `plan-service.js:542`;配置接线 `toc-api.js:557-626,2302-2334`;logs 注入 `toc-api.js:2409-2467,2551`;candidate-detail 注入 `toc-api.js:1123-1144,1156-1174,1240-1259`(live 页 `candidate-detail.html:230-231,525`)。
---

## 9. 实现落地状态(2026-06-04)

按 §7 顺序落地,4 笔提交:
- **后端调度(步骤1-6)** `367eb1e`:注入/`#executeLoopRun` 三段式复用/followup/rechat/peek/drain/tick。`tests/toc-automation-followup.test.js` 9/9 + source 回归 3/3;单测暴露并修正规格 §3(c) 的 `jobKey:null` 漏洞。
- **配置层(步骤7)** `3ba67f4`:`selectPlanJobs`/`resolveBossJobId`/`patchSourcingCustomization`(GET-合并-PATCH)/`metadata.rechatEnabled`/复聊参数防抖并发/interactionTypes(守卫防 port 前覆盖)。
- **UI port plan/jobs/home/logs(步骤8-9)** `f75409d`:plan 复聊卡(无头截图验证 1:1)、jobs 第5步、home 降级复聊条、toc-api logs 渲染(`formatRunEventForTimeline` rechat 分支 early-return + `runCardLabel` mode 映射)。
- **candidate-detail(步骤10)** 同批:`#takeoverStatus` 复聊降级文案 + 导流 logs + 诚实标注。**未触碰 toc-api 致命点**(`#timeline` 重建/`.textContent` 改写/`.info-row` 子串匹配均未动)。

### 待后端 D3 接口(per-candidate 复聊状态检索)的降级项
完整版需后端新增「按 candidate(encryptUid)查最近 rechat 事件」检索(toc-rechat-design §9 D3);当前降级:
- candidate-detail 富状态条(已连续顶 X/Y 次三态)+ 时间线复聊气泡 🔁 → 降级为单行文案导流 logs。
- home 复聊小结(今天顶 N 人/M 人到上限停)→ 降级文案,留 `#rechatRecapLine` 待注入。

### e2e 真机验证清单(本地无法自动化,需真机)
1. plan 开复聊开关 → greeting slot.metadata.rechatEnabled=true 落库;调旋钮 → 每个 active job 的 sourcing_customization 写入 rechat 两键(GET-合并不抹 interactionTypes)。
2. jobs 第5步勾换微信 → 保存 → 该 job sourcing_customization.interactionTypes 含 exchange_wechat。
3. 真实 BOSS:greeting slot 收尾 in-run peek → rechatEnabled 追加 rechat run → badge>0 起 inbox_drain;logs 显示「复聊」/「处理新回复」、事件翻译正确。
4. candidate-detail 时间线显示复聊消息;takeoverStatus 降级文案与 logs 链路通。
