# ToC 企业级重构方案

> 分支:`refactor/enterprise-arch`(从 `main` 切出,隔离 worktree)
> 硬约束:**严格保持现有 C 端功能行为一致**;云端事件回传(compute-use / portal-ingest,配置在 SQLite)**保留并规范化**;不引入微服务/重框架,保持 Electron+Express+SQLite 单体;**可分阶段增量推进,每阶段后测试可回归**。

---

## 执行状态与决定(2026-06-18)

**回归基线(动代码前实测)**:`node --test` → **1443 用例 / 1433 通过 / 0 失败 / 10 跳过**,~39s。后续每阶段以"0 失败"为门禁。
- 修正分析的一处判断:`db.test.js` 连硬编码本地 PG DSN,本机恰有 PG 在跑(:5432)故绿;**换机器/CI 会 ECONNREFUSED**。本机无 CI 跑测试,故 db.test 可移植性(无 PG 时 skip)降级为后续项,不在本轮 churn 这个通过的测试。
- 云推送两套服务的现有测试(`compute-use-push` / `portal-ingest-push`,共 41 例)**已做字节级请求断言**(URL/method/Authorization/Host/X-Trace-Id/body 字段/request_id 格式/业务码),且服务已有 `requestImpl` 注入接缝 —— 这是 P3 重构的现成安全网,P3 只要保持注入接缝与方法签名即可守住。

**本轮范围(用户确认)**:增量推进,做 **P0→P1→P2→P3**,每阶段一个 commit + 跑测试,做完停下 review。
- **P4(SQLite 方言/schema 崩溃修复)本轮跳过** —— 用户选择"暂不修,只标注",严格保持现状(见第一节诊断里的潜在崩溃描述)。
- **明文凭证清理本轮跳过** —— 用户选择"暂不动,只标注待确认"(见第七节)。P3 规范化云推送时**不碰** `toc-push-settings-store` 的 token。
- 务实调整:`tests/` 物理分目录(toc/unit/contract/legacy)churn 大且会断 `require('../src')` 相对路径,**改为 npm 脚本逻辑分组**(`test:push` / `test:toc` / `test:loops`),全量 `test` 仍是每阶段硬门禁。

### P1 执行记录(caller 复核后收敛)
逐个 grep 复核后,分析里列的"死代码"**大多仍被引用,非干净删除**。本轮只删了 3 个 require 图确认的 **test-only** 模块 + 其测试(共 6 文件):`boss-workflows/{chat,recommend}-workflow.js`、`nanobot-runner.js`。删后全量测试 0 失败(1435 用例)。

**推迟项(需改生产代码或 dev 脚本,留待复核/后续阶段)**:
- `nanobot-execution-service.js` + `prompt-contract-builder.js`:被 `agent-service.js`(生产)require。已证实 `server.js` 不传 `nanobotRunner` → 恒 null → `agent-service.js:2630/2668/2688` 守卫短路、nanobot 执行路径 inert。**可移除但需编辑 3000 行的 agent-service god-object**,建议并入 P8(拆 agent-service)或单独小步复核。
- `bootstrap-service.js`(被 `scripts/bootstrap-real-data.js` + `db:bootstrap-real` 命令引用)、`execution-export-service.js`(被 `scripts/export-job-execution-data.js` + `db:export-job-execution` 命令引用):是 dev/PG 脚本依赖,删它须连脚本与 package.json 命令一起处理,本轮不动。
- `db/migrations/*.sql`(PG schema):被 PG 模式 `db/init` 与 `db.test.js`(读文件路径)引用,移到 legacy 会断 db.test,推迟。
- `captcha.js` 移出 services/:被 `app.js` 的 `/api/auth/captcha` 引用;P5 拆 auth 路由时一并归位,避免现在孤立改 app.js。

**已知既有 flaky(非本次引入)— 并发测试隔离竞态**:`node --test` 默认并行跑测试文件,多个 SQLite 集成测试共享 DB 文件/端口,导致**全量并发下偶发单个失败,且每次失败的用例都不同**(已观测到 4 个不同用例随机失败:setup-flow boss-login、agent callbacks、sourcing-customization、PIN API)。
- **判定**:逻辑回归会让同一用例稳定失败;随机不同用例只能是共享资源竞争。**`node --test --test-concurrency=1`(串行)确定性全绿 1425/0 失败**,即铁证。本轮纯搬迁零产品回归。
- **每阶段门禁**:以 **串行全量 `node --test --test-concurrency=1` 0 失败** 为准(替代不可靠的并行 0 失败)。
- **建议(测试基建,后续项)**:给 SQLite 集成测试做隔离(每文件独立临时 DB / 随机端口),或对该组测试强制串行。删 3 个死代码测试文件可能扰动了并行调度令该既有竞态更易浮现。

### P2 执行记录(收敛为纯搬迁,错误码表推迟)
依赖分析发现 `hasTocLlmConfig` 依赖设置组 helper(`getAppSetting`/`decodeRuntimeConfigValue`),二者是一个内聚簇,故**一起抽**。新增 4 个模块,函数体逐字搬迁、签名不变、调用点经 `require` 同名回注:
- `src/utils/strings.js` ← `normalizeNonEmptyString`(通用纯函数)
- `src/errors/app-error.js` ← `createPublicError`(将来错误码表的归属地)
- `src/services/app-settings-store.js` ← 11 个 app_settings/system_config 编解码读写函数
- `src/services/llm-config.js` ← `hasCompleteLlmConfig`/`hasTocLlmConfig`/`buildOpenAiCompatibleChatCompletionsUrl`/`testOpenAiCompatibleLlmConnection`

`server.js` 改为从 `./services/llm-config` 引入 `hasTocLlmConfig`、`app.js` 导出移除该符号 → **server.js↔app.js 概念环已断**。手术用带行号锚点断言的脚本完成(锚点不符即中止,未误删)。app.js 缩减 ~248 行。全量测试 0 失败(1435 用例)。

**本阶段推迟项**:
- ~~**错误码映射表**~~ **已完成**(见下"P2 余项执行记录")。
- 其余游离 helper(PIN、ToC 数据生命周期 `buildTocSqliteBackupFiles`/`wipeTocBusinessData`、Chrome 就绪薄封装等)**并入 P5**:P5 整体重构 app.js 时一并归位,避免现在抽、P5 再搬的双重劳动。

### P2 余项执行记录 — 错误码映射表(先补快照再抽,零回归)
**先补契约快照**:新增 `tests/error-handler.test.js`(5 组 13 例),对 11 个映射码 + 3 条兜底路径(code+status / statusCode+publicMessage / 500)断言**精确 status + body**,含 3 个动态分支(`task_already_running` 透传 holder、`source_schedule_blocked` 按 reason 切文案、`boss_auth_paused` 按 authState 切文案 + 透传账号字段)。先验证提取版与原中间件字节一致,再动 app.js。
**再抽**:新增 `src/errors/error-code-map.js`(message→{status, body(error)},文案/字段顺序逐字保留)+ `src/middleware/error-handler.js`(`createErrorHandler()`)。app.js 末尾 118 行内联 if 链替换为 `app.use(createErrorHandler())`。app.js 再减 116 行(累计 5502→5386)。串行全量 0 失败(1446 用例)。

### P3 执行记录(云推送规范化,本轮交付去重)
**已做(零行为变更,test:push 41/41 字节级全绿)**:新建 `src/services/cloud-push/push-payload-utils.js`,提取两套服务间**逐字重复**的 10 个无状态纯函数(`normalizeText`/`normalizePhone`/`normalizeTags`/`normalizeIdValue`/`formatDateTime`/`stripEmptyFields`/`buildAttachmentExtra`/`normalizeAuthorization`/`isPlaceholderConfigValue`/`hasUsableConfigValue`)。`compute-use-push-service` 与 `portal-ingest-push-service` 改 `require` 共享、删本地副本,`#normalizeAuthorization` 私有方法→共享函数。两套服务的**构造签名 / 公开方法 / requestImpl 注入接缝 / 返回结构 / 字节级请求形态全部不变**。手术用带行号锚点断言脚本完成。

**保留各自不合并**(语义不同,合并会破坏 parity):`resolveSourcingContext`(账号优先级:compute 先 userEmail,portal 先 externalAccountLogin)、`buildRequestId`(签名不同)、成功码判定(compute 接受 0/OK/SUCCESS,portal 仅 '0')。

### P3 执行记录(二)— config-resolver 已做,base-push-client 评估后不做
**已做(零回归,串行全量 0 失败 + 新增 6 个 resolver 单测)**:新建 `src/services/cloud-push/toc-push-config-resolver.js`,把 server.js 的 `getTocPushSettings`/`reloadTocPushSettings` + `parseStoredSettingValue`(复用已抽的 `decodeSettingValue`)+ `normalizeDbBoolean`/`normalizeDbNumber`(经核实只被 push reload 用)整体收口。导出 `TOC_PUSH_SETTING_KEYS`(17 key 单点列表)+ `loadTocPushSettings` + `reloadTocPushSettings`。server.js 仅留一个瘦包装 `reloadTocPushSettings()` 注入 `{pool,config,settingsCodec,两个 service}`,调用点(startup + onTocSettingsChanged)不变。三段开关语义(总闸 && perService、saved 覆盖 env、saved 缺失回退 config、非 SQLite no-op)由新单测 `tests/toc-push-config-resolver.test.js` 守护。

**`base-push-client` / `push-transport` — 评估后决定不做(避免过度设计)**:逐行对照两套服务,`#dispatch` 仅"上下文字段校验"一行不同,但 `#send` 差异显著:url 属性(path vs eventsPath)、X-Trace-Id(仅 compute)vs Host 头(仅 portal)、传输选择(compute 直用 requestImpl;portal `#resolveRequestImpl` 走 ipHttpsFetch)、成功码阈值(compute 0/OK/SUCCESS;portal 仅 '0')。`getDisabledReason`/`isConfigured`/构造函数也各不相同。强行抽 base class 需把整个 `#send`(私有)参数化,且 portal 传输选择不被字节级测试覆盖——收益小、parity 风险高,属设计文档明确反对的"过度设计"。真正的重复(payload-utils,150 行)已在 P3(一)消除。

**仍推迟(后续)**:`cloud-push/` 目录归并(把两个 service 文件移入,需同步改 2 处测试 import)——纯位置调整,低优先。

---

## 一、当前架构诊断

这是一个由 toB(Postgres/多租户/license/RBAC/容器自升级)演化来的 Electron+Express+SQLite 桌面单体。"ToC 独立项目"目前**没有真正的进程/包/接口边界**,只靠 `bootstrap.js` 写死环境变量 + 全代码 **31+ 处 `isSqlitePool(pool)` 散落分叉** + **22+ 处 `toc_sqlite_only` 404 守卫** 维持。

### 两个最严重的结构债
1. **巨型文件**:`app.js` 5721 行(`createApp` 单函数内联 158 路由 + 中间件 + 裸 SQL + 鉴权 + 错误码映射 + 文件IO + LLM/CDP 调用);`boss-browser-commands.js` 6253 行/60+ 函数神模块;`followup-loop` 4487 行、`source-loop` 2753 行、`agent-service` 3016 行(77 处裸 SQL god-object)。核心方法(`#processCandidate` 600 行、`#processOneThread` 540 行)无法单测。
2. **无分层**:无 routes/controllers/repositories;`server.js` 模块顶层 ~30 次 `new` 手工装配、顺序敏感,兼任配置仓库 + Chrome 编排器 + 定时任务入口;裸 SQL 散落在各 service。

### 实测确认的 C 端潜在崩溃(正确性风险,非纯清理)
- `/api/dashboard/summary`、`/api/quota/state`、`/api/hr-overview` **未被 `toc_sqlite_only` 守卫**,却调用 PG-only SQL(`::int` / `current_date` / `hr_accounts` join)。
- SQLite 的 `boss_recruit_snapshots` 表**无 `hr_account_id` 列**,而 `quota-service` 写入用 `on conflict (snapshot_date, coalesce(hr_account_id,0))`;且 quota 在 `plan-dispatcher` 热 tick 路径上。

### 已核实的生产死代码
- `nanobotRunner` 在 `server.js:68` 恒为 `null` → 整条 nanobot / `prompt-contract-builder` 链生产不可达。
- `boss-workflows/{chat,recommend}-workflow`、`bootstrap-service`(toB→toC 迁移孤儿)生产不可达。
- `execution-export-service` 仅被一个 CLI 脚本引用,对运行时孤立。

### 正面锚点(可作为分层样板)
云推送两个服务 pool-agnostic / 纯 config 注入;`secure-settings-codec`、excel/zip、`electron-main`/`bootstrap`、4 个 filter 子模块、`resume-stage-evaluator`、`deterministic-*-service` 边界干净。

---

## 二、目标架构(同进程内水平分层 + 垂直边界)

```
src/
  toc-app/                 # Electron 外壳(已干净)
  bootstrap.js             # start(): buildServices → createApp → listen → startTocPlanTicker
  container/
    toc-runtime.js         # ToC 装配(SQLite,单实例,PIN)
    enterprise-runtime.js  # toB 装配(隔离,默认不参与 ToC 交付)
  http/create-app.js       # 仅中间件装配 + app.use(router)
  middleware/              # auth / tocAccessGate / login-rate-limit / error-handler
  routes/                  # 按前缀拆 Router;routes/legacy/{admin,tunnel,license}(条件挂载)
  controllers/             # 薄:解析 req → 调 service → 映射响应/错误
  services/
    source-loop/ followup-loop/ reconcile-loop/   # 拆分后
    loop-shared/           # 共享纯函数(切断 loop 间耦合)
    run/                   # RunLifecycle / RunEventStore / CandidatePersistence / RunOrchestrator
    cloud-push/            # base-push-client / push-transport / push-payload-utils
                           #   compute-use-push / portal-ingest-push / toc-push-config-resolver
    boss-commands/         # recommend/chat/resume/navigation/anti-detection/auth-probe + index.js(re-export)
  repositories/            # run/candidate/job/snapshot/app-settings — SQL 的唯一归属,隐藏方言
  db/                      # pool/sqlite-pool/init/toc-sqlite-schema + seeds/
  errors/                  # app-error / error-code-map(替代字符串 if 链)
legacy-enterprise/         # PG migrations、bootstrap-service、toB-only(移出 ToC 主路径)
tests/  toc/ unit/ contract/ legacy/   # 分层 + package.json 分组脚本
```

核心手法:① app.js 拆 Router + 薄 controller;② 裸 SQL 下沉 repository,在 pool 适配层吸收 PG↔SQLite 方言,逐步消除成对 `#xxxSqlite`;③ server.js 拆 container + bootstrap;④ 错误类型体系替代字符串 if 链;⑤ 用 `index.js` re-export 对巨型 service/命令库做**零行为变更物理搬运**。

---

## 三、分阶段计划

| 阶段 | 目标 | 风险 | 验证门禁 |
|---|---|---|---|
| **P0 基线锁定** | 建"ToC 黄金护栏集"为 CI 必过门禁;tests 分目录(toc/unit/contract/legacy)+ package.json 分组脚本;db.test 无 PG 时 skip;补云推送字节级契约快照 | low | `npm run test:toc` 全绿成为后续每阶段门禁 |
| **P1 删死代码 + 收敛 toB** | 删 nanobot 三件套 / boss-workflows / bootstrap-service;db/migrations(PG)与 execution-export 移 legacy-enterprise;captcha 移出 services | low | `npm test` 全绿;启动 + /health + /api/toc/status 正常;boundary 测试通过 |
| **P2 抽 app.js 游离 helper + 错误码表** | 前 740 行 helper 提到对应模块,消 server.js↔app.js 概念环;错误码映射表逐条等价替换字符串 if | low | 逐函数对照;api.test + toc-*-sqlite 全绿 |
| **P3 云推送规范化** | base-push-client / push-transport / push-payload-utils / toc-push-config-resolver,消两份同构复制,统一传输鲁棒性 + 成功判定,保 SQLite 唯一事实源 + 总闸 + 热重载 | medium | 三套现有测试 + 契约快照字节级全绿;手测热重载/总闸/token 加解密往返 |
| **P4 修 SQLite 方言/schema 硬冲突** | 修 dashboard/quota/hr-overview 的 PG-only SQL 与 snapshot 缺列冲突(**会改变当前崩溃/降级行为**) | **high** | 先补 SQLite 集成测试覆盖三路由 + quota 热路径,再改;plan-dispatcher 测试全绿 |
| **P5 拆 app.js 路由** | 158 handler → 按前缀 Router + 薄 controller;内联 if 鉴权收敛为命名中间件,tocAccessGate 显式化 | medium | 逐路由 diff URL/method/状态码/reason;SQLite 鉴权短路 + PIN 组合行为不变 |
| **P6 容器化组合根** | server.js → container.buildServices + bootstrap.start;Chrome 编排/LLM provider 迁出;注入替换 global.__ 回调 | medium | toc-server-sqlite-startup + electron 测试全绿;启动顺序/tick 心跳一致 |
| **P7 仓储层下沉 + 方言吸收** | 从 CandidateRepository(6 对双实现)起,逐聚合下沉;sqlite-pool.normalizeQuery 加白名单方言转换,逐个删 `#xxxSqlite` | medium | 每聚合迁完跑该聚合测试;normalizeQuery 新转换补单测 |
| **P8 拆巨型 service/命令库 + pipeline 化** | 拆 agent-service / boss-browser-commands(按动作域);抽 AbstractBrowserLoop + RunContext;`#processCandidate`/`#processOneThread` pipeline 化 | **high** | 先配齐 golden 测试(4 层筛选顺序 + 命中三步幂等副作用 + reason 字符串 + 配额/风控停摆 + followup-image 状态机)再动 |

P0–P3 = 低风险地基 + 用户优先的云推送规范化;P5–P7 = 结构性零行为变更重构;P4/P8 = 高风险(正确性修复 / 风控敏感大拆分),独立决策。

### P5 执行记录(增量分组,逐组提交;用户选定此打法)
- **增量 1 — 鉴权门固化(安全敏感,先做)**:把 app.js 内联的 `app.use('/api', ...)` 登录门提取为 `src/middleware/toc-access-gate.js` 的 `createTocAccessGate(pool)`。行为**逐字保留**:豁免 `/auth/`、`/agent/`;SQLite(ToC)模式整体放行(访问控制交本地 PIN);其余要求 `req.user` 否则 401。新增 `tests/toc-access-gate.test.js`(4 例)锁定四条分支。串行全量 0 失败(1450 用例)。
- **增量 2 — 抽取 4 个最低风险组(workflow 测绘指导)**:先用 workflow 并行测绘全部 20 个路由组的依赖面/契约,综合出**统一 Router 工厂签名** `createXxxRouter(deps)`(`deps={services,pool,config,helpers}`,createApp 一处装配传同一引用)+ 共享 helper 上提清单 + 低风险优先迁移顺序。据此抽出首批 4 组到 `src/routes/`:`health.routes.js`、`task-lock.routes.js`、`quota.routes.js`、`dashboard.routes.js`。createApp 内定义一次 `routerDeps`,内联 handler 替换为 `app.use(mount, createXxxRouter(routerDeps))`,**path 剥前缀**、挂载顺序保持(/health 仍在鉴权门前)。handler 逐字搬、reason/状态码不变。
- **测试门禁修正**:实测发现**串行也非 100% 确定**——`tests/api.test.js`(PG 集成)与 `toc-frontend-static` 偶发失败(每次用例不同、串行复跑即消失、**从不命中被改代码**)。务实门禁:串行全量跑,失败仅当满足"非被改代码 + 复跑消失"才判既有 flaky。本增量:串行复跑 2 次均 0 失败,4 组路由稳定通过。
- **增量 3 — work-config + runtime-state(建 `_shared/`)**:`work-config.routes.js`(deps={services,pool},含 by-dow 裸 SQL)、`runtime-state.routes.js`。首次上提共享 helper 到 `src/routes/_shared/`:`resolve-boss-account.js`(`createResolveBossAccountForHr(pool)`,跨 runtime-state/plans/jobs 共用)、`runtime-state-resolve.js`(`createRuntimeStateResolvers`,被 runtime-state + jobs/pip-upsert 共用)。app.js 里 `resolveBossAccountForHr`/`ensureRuntimeStateService`/`resolveRuntimeStateBossAccount` 由函数定义改为**同源工厂绑定**(其余 9 处 plan/jobs 调用方 + pip-upsert 不受影响);router 内部自建同源实例(无状态,无漂移)。串行复跑 2 次 0 失败。**已迁 6 组**。
- **增量 4–10 — 其余 14 组(workflow 起草 + 核验,串行接线)**:用 workflow 并行**起草** 14 个 Router(`p5-draft-routers`)→ 再用 workflow 并行**对抗式核验+修复**(`p5-verify-wire-remaining`,catch 了 candidates `buildAttachmentDisposition` 错位 require、toc 内联重复 helper 等)→ 我用 `wire.js`(缩进感知、支持 `}`/`]` 闭合)**串行接线**逐组提交。已全部接出:plans / resume-preview / runs / schedules / candidates / agent / browser / jobs / auth / license / tunnel / toc / admin / setup,配套 `_shared/`:plan-validation / resume-files / file-naming / access / route-normalizers / browser-control / admin-guards。免鉴权组(auth/license/setup/tunnel)in-place 替换天然保持在鉴权门前;闭包单例(followupImageStore/loginRateLimit/licenseService/settingsCodec/updateService/isSetupComplete 等)在挂载点注入;新增 `setSetupComplete` setter。

### ✅ P5 完成(20/20 路由组)
- **app.js 5721 → 461 行**(−92%):`createApp` 退化为中间件装配 + 20 个 `app.use(mountPath, createXxxRouter(deps))`。158 个内联 handler 全部迁出为 `src/routes/*.routes.js`(20 文件)+ `src/routes/_shared/`(9 共享模块)。
- **收尾清理**:迁移后遗留的 22 个死 helper(出现次数==1)迭代删除。
- **门禁**:每组接线后串行全量 0 失败;`reason`/状态码/响应头/挂载顺序/`toc_sqlite_only` 守卫逐字保留;零行为变更。既有 flaky(api.test PG / frontend-static / auth captcha / login state)在并发与偶发串行下出现,均**复跑消失、从不命中被改/被迁代码**,单独跑对应文件全绿。
### P6 执行记录(进行中)
- **增量 1 — 消除 `global.__` 回调(完成)**:`server.js` 不再挂 `global.__buildProxyConfig`/`__clearHealthBackoff`;`services` 提取为具名 const,createApp 后挂 `services.clearHealthBackoff`(请求期才读)。admin 路由改用 `services.tunnel.getProxyConfigForBrowserInstance`(与旧 buildProxyConfig 等价)+ `services.clearHealthBackoff`;`browser-control.reconnectExternallyManagedBrowser` 的 clearHealthBackoff 由"布尔 flag + global"改为接收函数。api.test 对应用例改为经 `createAuthedApp` 注入 `services.clearHealthBackoff`(行为断言不变)。全仓无 `global.__` 代码残留。
- **增量 2 — 清理 app.js 死 import(完成)**:删 16 组路由迁移后不再引用的 require(node 内置 createReadStream/spawn/os/crypto、auth 中间件、resume-files/file-naming/app-settings-store/llm-config/plan-validation 等 `_shared`、excel/zip/auth-service/automation-schedule-ux),license-service 仅留 LicenseService/licenseMiddleware。app.js 5721 → **425 行**。
- 两增量均串行全量 0 失败。
- **增量 3 — 抽出 LLM evaluator provider(完成)**:`services/llm-evaluator-provider.js`(`createLlmEvaluatorProvider({pool,config,settingsCodec})` → `{getLlmEvaluator,resetLlmEvaluator,llmEvaluatorProxy}`)。server.js 不再直接 require LlmEvaluator,560 行。串行 0 失败。
- **增量 4 — 抽取 buildServices 组合根容器(完成)**:`src/container/build-services.js` 的 `buildServices({config,pool})` 实例化全部服务(loadTunnelService + ~17 服务 + LLM provider + push + loop + scheduler/dispatcher + tocAutomation + services 对象),返回 `{services, tunnelService, tocAutomationService, sourceLoopService, schedulerService, settingsCodec, reloadTocPushSettings}`。server.js 退化为 WS polyfill + 精简 require + `buildServices()` + createApp + boot helpers + `start()`,**610 → 299 行**。串行全量 0 失败(startup/electron 启动通过)。
- **同期修复**:补提交 P5 tunnel 增量遗漏的 `routes/tunnel.routes.js`(app.js 已提交对它的 require,文件漏 git add → 干净检出会缺;已修)。
- **P6 余项(待续)**:`bootstrap.js`(把 server.js 的 boot helpers + `start()` 抽出,server.js 仅"建容器→createApp→start")——中等风险,boot 路径。
- **剩余大块(P7/P8)**:见下方"剩余工作测绘"。P4 SQLite 崩溃修复、明文凭证、base-push-client 按既定决定不做。

## 剩余工作测绘 + 风险分级(workflow `remaining-work-map` 产出)
**Tier A(零行为变更物理搬运,已执行)**:
- ✅ P6 bootstrap 抽取(server.js → 28 行组合根 + bootstrap.js)。
- ✅ plan-dispatcher 纯函数外提(`plan-dispatcher-pure.js`,19 符号,66/66)。
- ✅ source-loop 纯函数外提(`source-loop-pure.js`,23 符号,102/102)。
- ✅ followup-loop 纯函数外提(`followup-loop-pure.js`,63 符号,86/86)。
- ✅ **反风控 golden 套件已建**(`tests/boss-anti-detection-golden.test.js`,4/4):确定性 RNG 固化 humanMouseMove 17 点贝塞尔轨迹 + `_lastMouseX/_lastMouseY` 连续性 + jitterPointInsideRect + buildResumeDetailScrollPlan + boundedRandomInt。这是拆 boss-commands 的安全网。
- ✅ **boss-commands-anti-detection 内核已抽**(golden 守护下,实证零指纹漂移):`_lastMouseX/_lastMouseY`(内化为单实例)+ humanMouseMove + jitterPointInsideRect + boundedRandomInt + buildResumeDetailScrollPlan + DETAIL_SCROLL 常量。**最高风险的 `_lastMouseX` 单实例难题被 golden 实证守住**(首点 669,494 不变)。
- ✅ **boss-commands-auth-probe 内核已抽**:`TOP_PAGE_AUTH_PROBE_SNIPPET`(4 个 `${...}` 插值点用 require 常量,生成串逐字不变;line 1362 既有 _JSON bug 原样保留)。
- ✅ **boss-commands-core 内核已抽(三内核完成)**:14 个底层 CDP 胶水(evaluateJson/bossFetch/buildBossFetchExpression/error 链/randomDelay/randomDelayBetween/realClick/realClickByText/bringToFront/getUrl/dismissBlockingOverlays)迁入 `boss-commands-core.js`(350 行)。dismissBlockingOverlays 连同其自包含 builder 一并迁入(builder 仅被它调用,且被测试直接导入→core 导出 + boss-browser-commands re-export)。core require anti-detection 的 humanMouseMove/boundedRandomInt。**踩坑修复**:dismissBlockingOverlays 初次只搬函数没搬 builder→测试即时报红,补搬 builder 修复——印证"散落 core 必须连其 builder 一起搬"。至此 **core/anti-detection/auth-probe 三内核全部外提**,boss-browser-commands 6253→5835 行,boss+golden 71/71、串行 1444/0 fail。
- ✅ **域拆分完成(boss-browser-commands 6253→475 行)**:先用脚本建全文件调用图找真实跨域边——发现 recommend/chat/resume 间仅 2 条真边(`closeRecommendPopup→checkResumeDetailOpen/waitResumeDetailClosed`),据此确立分层 **core/kernels ← page ← {chat,resume} ← recommend ← 聚合器** 的干净 DAG。叶子优先逐个提取(各自全套回归 + 提交):
  - `boss-commands-page.js`(327,8 个页面态助手)只依赖 core+anti;
  - `boss-commands-chat.js`(1580,30 函数)纯叶子,依赖 core+anti+fs;
  - `boss-commands-resume.js`(1598,28 函数)纯叶子,零外部域引用,依赖 core+anti;
  - `boss-commands-recommend.js`(2241,37 函数)依赖 core+anti+page+resume+auth-probe;
  - 聚合器仅剩 `markCandidateUnfit`(orchestrator,跨三域 builder)+ 69 项 re-export 全表。
  - 工具:`/tmp/extract-domain.js`(按函数名自动定位区间、降序 splice、require 回插)。**踩坑**:analyzer 只看函数声明会漏「已被抽走变成 require-back 常量」的运行时依赖(recommend→resume 的面板态助手、recommend→auth-probe 的 SNIPPET);补**静态漏-require 校验脚本**(比对全体导出名 vs 各域 require)根治。消费方(boss-cli 命名空间 + followup-loop/测试解构)零改动。

**Tier B(中等,需测试守护)** — 进展:
- ✅ **boss-commands 动作域物理拆分**(recommend/chat/resume/navigation)——见上 P8 段,已完成。
- ✅ **plan-dispatcher repository 外提**:11 个纯数据访问私有方法下沉 `plan-dispatcher-repository.js`;内部构造注入 + 保留 service 私有 `#` 包装委托(~50 调用点零改动),SQL 逐字不变。交错型(#enterSlot/#closeStaleRunningSlotRuns)按分析保留。66/66 + 串行 0 fail。
- ✅ **P7 方言层起步(workflow `tier-b-analyze` 已分类 9 safe-pure / 39 risky)**:
  - 建 `tests/sqlite-dialect-golden.test.js` 固化 sqlite-pool 纯方言原语(normalizeQuery/normalizeParam/returnsRows/toPlainRow);
  - 消除 `insertRunEvent` 冗余方言分支(SQLite/PG 两路字节一致,证伪后合并);
  - 建 `src/db/sql-dialect.js` 方言适配层 + `sqlNow(isSqlite)` helper + golden,收口 3 处 `now()`/`current_timestamp` 三元(browser-instance-manager ×2、job-service)。
- ⏸️ **P7 剩余 safe-pure 方言对**(各 1–3 站点,同 `sql-dialect.js` 范式增量做):`jsonExtractText`(candidate-service profile_metadata 取值)、`jsonRemoveKey`(job-service followup_image 去键)、`orderByIdList`(array_position vs case)、`nullsLastDesc`、`countFilter`(count filter::int vs sum(case))、`castText/Timestamptz`。注意 coverage 分析指出 agent-service 多个 PG 分支「裸奔」,改前需先补该分支断言或谨慎。

**Tier C(高风险,必须先有 golden,建议缓做)**:一切反风控指纹(贝塞尔轨迹/抖动节奏/概率常量/ticker jitter)、4 层筛选命中后副作用顺序、reason/event 机器码、class 方法级拆分(#processOneThread/#processCandidate/launchManagedRun 去重)、P7 全部 riskyItems(runtime-state 不同表、upsertCandidate lifecycle、recordAttachment 判重、listRuns/listCandidates 租户+日期边界、recordAction 心跳副作用、ilike 大小写)——上游按字符串路由、guard 顺序错会静默失活,且本地 PG 测试不可靠。

- **待续(P6 后)**:P7 仓储层+方言吸收(消成对 `#xxxSqlite`);P8 拆巨型 service(agent-service/boss-browser-commands/source-loop/followup-loop)。P4 SQLite 崩溃修复、明文凭证、base-push-client 按既定决定标注未做。

---

## 四、云端事件回传规范化设计(保留能力)

### 不变量(全程恒真,由测试守护)
- SQLite `app_settings` 是配置**唯一事实源**;env 只作回退默认。
- 三段开关:`enabled = data_upload_enabled(总闸) && perServiceEnabled`。
- 17 个 `*_push_*` key 名集合不变;仅 `compute_use_push_authorization` / `portal_ingest_push_authorization` 经 `secure-settings-codec` 加解密(key 集合两端对齐,否则 token 解不出 → 401)。
- 热重载链:启动 `upsertTocPushSettingsFromConfig → reloadTocPushSettings`;变更 `onTocSettingsChanged → reloadTocPushSettings → service.configure()`。
- fire-and-forget:`isEnabled` 守卫 → `setImmediate` → 失败只记 run 事件、不阻塞主流程;按 geekId run 内去重;portal 串行节流。
- portal 自动建档硬约束:`pushContactCollected` payload 必须 name 非空 + phone/email/wechat 至少一项 + 不带 candidate_id。

### 目标抽象 `src/services/cloud-push/`
- `push-payload-utils.js` — 纯函数,消除两份逐字复制(normalizeText/Phone、stripEmptyFields、formatDateTime、normalizeTags/IdValue、buildAttachmentExtra、normalizeAuthorization、isPlaceholderConfigValue、hasUsableConfigValue)。
- `push-transport.js` — **唯一 HTTP 出口**,内部按 `isPortalGatewayHttpsUrl` 选 undici(insecureDispatcher)/curl(Electron)/fetch;统一 `AbortSignal.timeout` + 退避重试(500/1500/3000ms)+ 成功判定。compute-use 因此也获得重试鲁棒性。
- `base-push-client.js` — `#dispatch` 骨架 + `getDisabledReason`/`isConfigured`;子类只声明 payload 构建 + sourcing_context 字段名 + 成功码阈值。
- `toc-push-config-resolver.js` — 收口 server.js 的 `getTocPushSettings`/`reloadTocPushSettings`("env → SQLite → saved||config 合并 + 总闸")逻辑,显式表达一次 + 单测。
- **配置真值源收敛**:path 默认现在 config.js / compute-use-push-service.js / toc-push-settings-store.js **三处不一致**;确立 `DEFAULT_TOC_PUSH_CONFIG` 为唯一默认源(改动前先 dump 一次生效配置确认生产端点真值)。

---

## 五、测试回归策略

- **黄金护栏集**(每阶段必过):compute-use-push、portal-ingest-push、toc-push-settings-store、source-loop-*、followup-loop、plan-dispatcher、scheduler、toc-automation-*-sqlite、toc-agent-service-sqlite、toc-sqlite-db、toc-server-sqlite-startup、boss-browser-commands/cdp-client/cli-runner/chrome-launcher、license-activation、electron-main/bootstrap、customer-{license,vendor}-boundary。
- **分组脚本**:`test:toc` / `test:unit` / `test:contract` / `test:legacy` / `test`(全量)。
- **隔离环境**:db.test 无 PG 时 skip;pool.js 去模块顶层建连接副作用(惰性工厂);归档 skill-runtime-contract(8 例恒 skip)。
- **手法配对**:物理搬运类 → 现有测试零修改全绿即证零行为变更;云推送/方言/正确性类 → 先补契约快照 + SQLite 集成测试再改;高风险 pipeline 化 → 先配 golden 测试。

---

## 六、主要风险(执行时逐条盯)

1. **P4 quota** 在 plan-dispatcher 热 tick 路径,改配额闸门可能影响 C 端打招呼节奏/停排 — 先 e2e 确认当前真实行为再动。
2. **SQLite 模式 `/api` 登录 gate 整段短路**(app.js:1586),访问控制仅靠可选 PIN — P5 拆中间件极易误改这个隐式安全开关。
3. **reason 字符串是 C 端 UI 契约**(boss_login_required 409 / run_already_active 409 / source_loop_not_configured 503 / llm_config_required 400)— P5/P8 必须逐字保留。
4. **4 层筛选命中后三步幂等副作用**(upsert→markGuardUnsuitable→点 .btn-quxiao)顺序是行为契约 — P8 pipeline 化前先补 golden。
5. **反检测行为指纹**散落三处(chrome-launcher 启动参数 / cdp-client dwell+微抖 / boss-browser-commands 贝塞尔+抖动常量)— P8 抽策略层须等价保持节奏/落点,难自动验证。
6. **global.__buildProxyConfig / __clearHealthBackoff** 跨模块隐式调用 — P6 改注入若断链,admin restart 静默失效。
7. **secure-settings-codec 密钥缺失静默明文落盘** — P3 若改硬失败须保留降级 + 显著告警中间态,避免 ToC 无法启动。

---

## 七、安全卫生(需与交付方确认默认租户策略,独立决策)
- `toc-push-settings-store.js` 硬编码明文 Bearer token、`toc-sqlite-schema.js` 硬编码 LLM apiKey 明文 → 改占位/env 注入(**会改变开箱即用行为**)。

---

## 待补:orchestration 子系统(plan-service / plan-dispatcher / scheduler / run-contracts / toc-automation)
测绘阶段该 agent 断连未完成,P6/P8 触及前需补一次专门深读(plan/dispatcher/scheduler 职责边界、run-contracts 与 toc-automation 分层、重复编排逻辑)。
