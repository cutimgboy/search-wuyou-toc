# search-boss TOC/C端 App 改造总体架构与开发规划（SQLite 版）

> 分支 / worktree：`toc-c-app-refactor` / `.worktrees/toc-c-app-refactor`
> 原型依据：`docs/design/toc`
> 当前决策：按本次目标使用 **SQLite** 作为 C 端本地数据库；旧文档中“保留 Postgres”的建议在本 worktree 不再作为实施约束。

## 1. 交付目标

把现有 BOSS 寻源控制台从企业 toB Web 管理后台改造成单用户 C 端桌面 App：

- 单用户、单 BOSS 账号、单本机 Chrome 自动化实例。
- 本地数据落 SQLite，默认路径由桌面 App userData 提供。
- UI 按 `docs/design/toc` 复现：登录 / 首启向导 / 今日战报 / 职位 / 候选人 / 候选人详情 / 寻源计划 / 运行记录 / 设置 / 账号。
- BOSS 相关动作严格复用原有确定性流程：`AgentService` / loop services → `BossCliRunner` → `scripts/boss-cli.js` → Chrome DevTools → 回调 API → 服务层写库。
- 复用“功能和流程”，不直接平移 toB 多租户结构；多 HR、部门、隧道、企业升级、Nanobot 管理面全部从 C 端交互中移除。

## 2. 架构总览

```text
Electron 主进程（后续阶段）
  ├─ 创建 userData/data/search-boss-toc.sqlite
  ├─ 探测/启动系统 Chrome（独立 user-data-dir）
  ├─ fork Express 后端（127.0.0.1 + 随机端口 + AGENT_TOKEN）
  └─ BrowserWindow 加载本地 App UI

Express 后端（保留）
  ├─ TOC API（单用户路由、SQLite pool）
  ├─ BOSS 自动化服务（原流程复用）
  ├─ SQLite 数据访问层（Postgres 风格 query 兼容适配）
  └─ 静态资源：由 public/toc-app 承载原型复现页面

BOSS 自动化（严格复用）
  JobService / PlanDispatcher / SourceLoop / FollowupLoop / ReconcileLoop
    → BossCliRunner
    → scripts/boss-cli.js
    → Chrome DevTools Protocol
    → /api/agent/* 回调
    → SQLite 写入 candidates / messages / actions / attachments / runs
```

## 3. SQLite 数据模型决策

### 3.1 保留的核心业务表

- `jobs`
- `people`
- `job_candidates`
- `candidate_messages`
- `candidate_actions`
- `candidate_attachments`
- `sourcing_runs`
- `sourcing_run_events`
- `daily_job_stats`
- `boss_recruit_snapshots`
- `recruitment_plans`
- `plan_slots`
- `plan_slot_jobs`
- `plan_slot_runs`
- `followup_image_sends`

### 3.2 坍缩 / 删除的 toB 表

- 删除：`departments`、`users`、`hr_accounts`、`tunnels`、`scheduled_jobs`、`scheduled_job_runs`。
- 坍缩为单行：`boss_accounts(id=1)`、`browser_instances(id=1)`、`recruitment_plans(id=1)`。
- 内联状态：`boss_account_auth_state` 与 `boss_account_runtime_state` 合并进 `boss_accounts` 的 `auth_state` / `pause_state` / `view_mode` 字段。
- 配置表：用 `app_settings` 替代 `system_config`，保存 PIN hash、LLM 配置、风控安全模式、数据目录等 App 本地设置。

### 3.3 JSON 字段

Postgres `jsonb` 在 SQLite 中以 TEXT + `json_valid()` 约束保存，查询侧使用 SQLite JSON1：

- `jobs.recommend_filters`
- `jobs.tag_filters`
- `jobs.resume_keyword_filters`
- `jobs.ai_filter_config`
- `jobs.sourcing_customization`
- `jobs.followup_image`
- `people.profile_metadata`
- `job_candidates.workflow_metadata`
- `sourcing_run_events.payload`
- `boss_recruit_snapshots.metrics / quotas`
- `plan_slots.applicable_days`
- `plan_slot_runs.snapshot`

### 3.4 当前已落地基础设施

- `src/db/sqlite-pool.js`
  - 支持 `sqlite::memory:`、`sqlite:/path.db`、`sqlite:relative.db`。
  - 提供 Postgres 风格 `pool.query(sql, params)`。
  - 支持 `$1` 参数转换、对象/数组 JSON 序列化、boolean → 0/1。
- `src/db/toc-sqlite-schema.js`
  - 提供 `ensureTocSqliteSchema(pool)`。
  - 创建 C 端精简 schema 和核心索引。
- `src/db/pool.js`
  - 已支持根据 `DATABASE_URL=sqlite:...` 选择 SQLite pool。

## 4. API 与服务改造策略

### 4.1 分层迁移，不一次性重写

1. **数据基础层**：先让 SQLite schema 和 pool 可测试。
2. **只读查询层**：迁 `jobs`、`candidates`、`runs` 列表与详情，优先支撑原型页面渲染。
3. **写入回调层**：迁 `/api/agent/*`，保证 boss-cli 回调能写入 SQLite。
4. **计划与运行态**：迁 `plan`、`runtime-state`、`quota`。
5. **清理 toB 面**：删除 admin、多租户、隧道、旧 schedule、Nanobot 管理路由。

### 4.2 SQL 迁移原则

- 保留服务类名和业务语义，避免 BOSS 自动化调用链大改。
- 每次只迁一个服务/路由族，并加针对性测试。
- 避免把 Postgres 方言硬转成复杂兼容器；对关键服务写 SQLite 原生查询更稳。
- 不再保留 C 端不需要的 `hr_account_id` 过滤；如阶段性过渡需要，可让 scope 恒为单账号，而不是继续暴露多角色。

## 5. BOSS 操作复用边界

必须保留的流程：

1. UI 或计划触发寻源/同步。
2. 后端创建 `sourcing_runs`。
3. 服务选择单一 `browser_instances(id=1)`。
4. `BossCliRunner` 执行仓库内 `scripts/boss-cli.js`。
5. CLI 驱动已登录 Chrome 的 BOSS 页面。
6. CLI 通过 `/api/agent/*` 回调写入：
   - 职位
   - 候选人
   - 消息
   - 动作
   - 附件/简历
   - run events
   - terminal status

禁止事项：

- 不引入 Nanobot 作为 C 端主路径。
- 不把 BOSS 操作改成直接调用 BOSS 私有 HTTP API。
- 不绕过 `boss-cli.js` 和 Chrome DevTools 的确定性流程。
- 不为了 UI 快速演示而造假候选人/运行状态。

## 6. 原型功能映射

| 原型页面 | 后端能力 | 数据源 / API |
|---|---|---|
| `auth.html` | 本地解锁 / 云账号占位 | `app_settings.app_pin_hash`，后续云授权接口 |
| `onboarding.html` | 首启：Chrome → BOSS 登录 → 同步职位 → 创建默认计划 | `/api/setup/*`、`boss_accounts`、`browser_instances`、`jobs`、`plan_*` |
| `home.html` | 今日战报、自动寻源开关、配额、安全提示 | `boss_recruit_snapshots`、`daily_job_stats`、`runtime-state`、`runs` |
| `jobs.html` | 职位列表、同步、四层筛选、岗位开关 | `jobs`、`plan_slot_jobs` |
| `candidates.html` | 候选人列表、生命周期过滤、导出/批量简历 | `job_candidates`、`people`、`candidate_attachments` |
| `candidate-detail.html` | 候选人详情、消息/动作时间线、简历预览 | `candidate_*`、`people.profile_metadata`、`workflow_metadata` |
| `plan.html` | 工作时段、每日上限、安全模式 | `recruitment_plans`、`plan_slots`、`plan_slot_jobs`、`app_settings` |
| `logs.html` | run 列表 + event 详情 | `sourcing_runs`、`sourcing_run_events` |
| `settings.html` | BOSS 账号、Chrome、LLM、数据目录、License | `app_settings`、`boss_accounts`、`browser_instances` |
| `account.html` | 账号/订阅/设备展示 | 云账号接口 + 本地 license 状态 |

## 7. 开发阶段规划

### 阶段 A：SQLite 与架构骨架（当前阶段）

- [x] 新建独立 worktree：`.worktrees/toc-c-app-refactor`
- [x] 新增 SQLite pool 和 C 端精简 schema
- [x] `src/db/pool.js` 支持 `sqlite:` URL
- [x] 新增 SQLite 定向测试
- [x] 让 `ensureDatabaseSchema()` 根据 SQLite pool 调用 `ensureTocSqliteSchema()`
- [x] 增加 `DATABASE_URL=sqlite::memory:` 的应用级烟测

### 阶段 B：API 最小闭环

- [x] 迁 `JobService.listJobs/getJobDetail/upsertJobsBatch` 到 SQLite 可用。
- [x] 迁 `JobService.updateJobRecommendFilters` 到 SQLite 可用。
- [x] 迁 `CandidateService.listCandidates/getCandidateDetail` 到 SQLite 可用。
- [x] 迁 `/api/agent/jobs/batch`、`/api/agent/runs/*` 核心回调。
- [x] 用定向测试证明 boss-cli 回调 payload 可落 SQLite。
- [x] 迁 `AgentService.listRuns/getRun/listRunEvents` 到 SQLite 可用。
- [x] 迁 `RuntimeStateService` 到 SQLite 单账号内联状态，并开放本机单用户 API。
- [x] 迁 `PlanService.ensurePlan/upsertSlot/hasActivePlan/getPlanByBossAccountId` 到 SQLite 单账号计划，并开放本机单用户 `/api/plans/me` 基础读写。

### 阶段 C：TOC 前端复现

- [x] 新增 `public/toc-app/`，复用 `docs/design/toc/assets` 的视觉系统。
- [x] 增加 `public/toc-app/assets/toc-api.js`，在不重写原型视觉的前提下接入本机 API。
- [x] 把原型静态页接入真实 API，先完成：
  1. 今日战报
  2. 职位
  3. 候选人
  4. 候选人详情
  5. 寻源计划
  6. 运行记录
- [x] 增加 TOC 静态页面 + API 绑定脚本烟测。
- [x] 清理生产页面中可见的原型演示控件：职位页移除“仅设计稿/状态演示”入口，运行记录页移除“恢复演示数据”，设置页移除 `data-proto`/模拟掉线入口；首启向导的真实 API 绑定使用 capture + `stopImmediatePropagation()` 阻断原型内联模拟 handler。
- [x] 候选人页批量导出 / 批量下载简历接入真实本机 API：`toc-api.js` 捕获原型按钮事件，调用 `/api/candidates/export` 下载 xlsx，调用 `/api/candidates/bulk-resume-download` 下载 zip，不再只做前端 loading/toast 演示。
- [x] 寻源计划页保存接入真实本机 API：`toc-api.js` 读取工作时段、适用日、安全模式与每日上限，把已同步职位按日上限分配到 greeting slot，并通过 `/api/plans/me/slots` POST/PUT 写入 SQLite 计划。
- 保留 `docs/design/toc` 作为设计稿，不直接在 docs 目录运行生产逻辑。

### 阶段 D：BOSS 自动化与计划闭环

- [x] 单实例 Chrome 绑定：`/api/setup/boss-login/start` 通过 `BossCliRunner.bindTarget/navigateTo` 打开登录页，运行态固定 `browser_instances(id=1)`；SQLite `BrowserInstanceManager` 与 `TocAutomationService` 会将该实例标记 busy/idle。
- [x] BOSS 登录状态检测与恢复：首启 start/status/finish 写入单账号 `auth_state` 与 browser 状态。
- [x] `/api/toc/status` 汇总单用户 BOSS/Chrome/runtime/计数/本地设置。
- [x] SQLite C端绕过旧企业 license gate，首启无 license 文件时仍能打开 `/toc-app/` 和本机 API。
- [x] `/api/toc/settings` 写入本机 `app_settings`，供设置/账号页面读取。
- [x] `/api/setup/boss-login/start|status|finish` 维护单用户 BOSS auth/browser 状态。
- [x] `/api/setup/activate-sourcing` 基于已同步职位创建默认计划。
- [x] 今日战报开关调用 runtime-state，立即寻源调用真实 `TocAutomationService.startSourceOnce()`，通过 `AgentService.createRun → SourceLoopService → BossCliRunner` 原链路执行。
- [x] 职位/首启同步入口调用 `/api/toc/jobs/sync`，复用 `JobService.triggerSync → AgentService.runNanobotForJobSync → DeterministicJobSyncService/BossCliRunner`。
- [x] SQLite C端计划 ticker 调用 `TocAutomationService.tick()`，按当前 slot 写入 `plan_slot_runs` 并启动真实 source run（一日同 slot 去重）。

### 阶段 E：桌面 App 壳与交付

- [x] Electron main：从 `app.getPath('userData')` 派生 SQLite / Chrome profile / download / followup-image 路径。
- [x] Electron main：先用 `ChromeLauncher.ensureRunning()` 探测/启动独立 user-data-dir 的本机 Chrome，再 fork 现有 `src/server.js`；后端通过环境变量切到 SQLite + BOSS CLI 原流程，且保持 `CHROME_AUTO_START=false` 由桌面壳统一管理 Chrome。
- [x] Electron packaged runtime：backend 子进程在 `app.asar` 场景使用真实 `Contents/Resources` 作为 `cwd`，静态资源从 `REPO_ROOT/public` 绝对路径提供，避免打包后 `process.cwd()` 漂移导致 TOC 页面 404。
- [x] Electron main：创建安全 `BrowserWindow`，并根据 `/api/toc/status` 在首启时进入 onboarding，配置完成后进入 home。
- [x] 托盘 / 通知 / 开机自启。
- [x] 打包配置、签名公证预留（`electron-builder.toc.yml` + `toc:package*` scripts）；backend 子进程用 `ELECTRON_RUN_AS_NODE=1` 规避 packaged Electron 不能直接当 Node 跑 `src/server.js` 的问题。
- 端到端验收：首次启动 → 扫码登录 BOSS → 同步职位 → 开跑 → 候选人入库 → 页面展示。

## 8. 验证策略

- 单元测试：SQLite pool/schema、服务 SQL 迁移。
- API 测试：TOC 单用户路由、agent 回调。
- 浏览器烟测：用原型页面 + 本地 API 验证页面可打开、可导航、可展示真实数据。2026-06-02 已用本机 SQLite server 打开 onboarding/home，确认无旧 license 阻断，首页主导航/KPI/进度使用真实 0 值而非原型假数。
- BOSS 流程测试：不 mock CLI 核心流程，只 mock Chrome/CDP 边界或使用现有 boss-cli 测试夹具。2026-06-02 已验证真实 Chrome CDP（127.0.0.1:9222）可打开 BOSS 登录页，`boss-cli target bind/inspect/joblist` 可绑定真实 BOSS tab；`/api/toc/jobs/sync` 通过 TOC API → AgentService → BossCliRunner → boss-cli → CDP → SQLite 写入 run/events，当前账号/页面返回 0 个职位。
- 回归要求：每个阶段保留可运行子集；不以全量旧 toB 测试作为唯一完成标准，因为后续会删除 admin/tunnel/scheduler 旧面。

## 9. 当前已知基线

在改造前，新 worktree 基线 `npm test`：

- 1075 tests
- 1057 pass
- 8 fail

失败集中在既有 `boss-cli`、`scheduler-service`、`scheduler-tunnel-gate` 测试。后续报告中会区分“基线既有失败”和“本分支新增失败”。

## 10. 当前交付缺口（2026-06-02）

- 已完成 SQLite 服务层、TOC API、原型页面真实 API 绑定、生产页可见演示控件清理、候选人导出/简历批量下载真实 API 接入、寻源计划页真实保存、真实 BOSS CLI 寻源/同步触发入口、Electron 主进程（含启动前确保本机 Chrome/CDP 可用）、托盘/通知/开机自启、electron-builder 配置与 macOS arm64 unpacked artifact：`release/toc/mac-arm64/寻源助手.app`。
- 本机未完成完整外部 BOSS 登录 E2E：真实 Chrome CDP 已验证可用，BOSS tab 已可绑定，职位同步链路已真实跑通但返回 0 个职位；仍需要一个已登录且有在招职位的 BOSS 账号验证“同步职位 → 开跑 → 候选人回调入库 → 页面展示”。
- `npm run toc:package:dir -- --mac dir` 已通过；`electron-builder.toc.yml` 使用 `electronDist: node_modules/electron/dist` 复用已安装 Electron，避免打包阶段重复下载 113MB Electron ZIP 卡住。已新增 `npm run toc:preflight` 校验 packaged-app 合约、首启 license 绕过、资源/入口/SQLite env/ELECTRON_RUN_AS_NODE。
