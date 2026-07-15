# home 工作台实现契约(P0+P1 一批交付)

> 本文是实现与 review 的唯一权威契约。上游:`docs/plans/home-workbench-feasibility-2026-07-04.md`(需求与可行性)、`docs/design/toc/pages/home.html`(原型,含降级纪律注释)。冲突时以本文为准;本文没写的,回上游文档找,再没有就停下来问。
>
> 工作目录:git worktree `/Users/coldxiangyu/work/百融云创/search-boss-toc/.worktrees/home-workbench`(分支 `feature/home-workbench`)。所有读写/测试在此目录内。**禁止 git commit / git push**(主会话统一提交)。

---

## 0. 范围与关键决策(已锁定,实现 agent 不得重开)

范围:feasibility 的 **P0+P1 一次性交付**。后端 P1 端点与前端同批;前端**直接按 P1 数据源接线,不实现 P0 降级轮询路径**(三端点拼五态、accounts 直连探活版等全部不做,减少死代码)。P2(readStatus 落库、一等埋点)、P3、中环 hover 权益采集一律不做——附录修正虽证明「查看权益 x/100 可采集」,但采集不在本次范围,中环仍按降级纪律隐藏。

| # | 决策 | 内容 |
|---|---|---|
| D1 | QUOTA.used = usedLedger | 全页打招呼分子统一切**账本口径**(全量 greet_sent 行数,含低置信),覆盖原型 L619 注释里的「排除 low」分子口径。理由:内环/安全行/liveModal foot/done 全是配额停跑语义位,必须与控停账本同源(feasibility §4.6)。`greeted`(排除低置信,对齐 BOSS 扣费)字段保留供旧页与统计场景,**新首页无消费位**。 |
| D2 | 中环整体隐藏 | 「详情权益 x/200」ar-stat 行(原型 L396-399)加 `hidden` 保留结构+注释;`paintRings` 不画中环(arc 与 track 都不画),外环 r84/内环 r36 几何不改,视觉为双环带间隙,待权益采集落地后一行恢复。`#mmDetail` 的 `/200` 分母 span 同步 hidden。 |
| D3 | 时间线 6 色版 | 后端 5 事件类 `card_read / detail_read / greet / rechat / inbound` + 前端派生 `idle`。原型 8 类中:replied/unreplied 合并为 rechat(readStatus 未持久化);rpSelf/rpCand 合并为 inbound(时间线维度拆不开)。 |
| D4 | 账号切换沿用 reload | rail 点击维持 `setCurrentBossAccountId + location.reload()`(全库既有语义,天然清场)。但 hydrateHome 内部仍必须实现 **hydration token + 轮询句柄注册表**(防 boot 重试/run-once 重入串数据,并为未来页内切号打底)。 |
| D5 | 渲染函数全落 toc-api.js | 新 home.html **不带任何内联业务 <script>**(旧页「内联 mock + capture 覆盖」双绑定模式废弃)。原型内联脚本只作移植参考。 |
| D6 | nextRunAt 服务端推算 | agent-status 从 plan_slots 推算窗口级 `nextRunAt`;前端**废弃**原型 `nextTick()` 的 8-18min jitter 假精确推算,别处不许再算第二份时间。 |
| D7 | byJob 单归属不变量 | 三视角每一视角:Σ各岗位段 = 对应真源总数(greets↔usedLedger、details↔detailRead、leads↔dedupPeople)。无法归属的计入 `jobId:null` 行,前端渲染为「其他」段。环心永远从 STATS/QUOTA 派生,不读 byJob totals。 |
| D8 | 窗口 1440×860 | electron 默认 1440×860,minWidth 1180(放弃 980),minHeight 640 不动;首启 workArea 宽 <1500 时 maximize;不引入 zoomFactor。断点四档 980/1180/1440/1680(见 C-F1)。 |
| D9 | done 判定 | 唯一判据 `target>0 && usedLedger>=target`,服务端在 agent-status 里判;原型 `deriveAgentState` 的 `QUOTA.used>=QUOTA.cap` 前端判据只作为服务端结果的展示映射,前端不得自行用 greeted 判 done。 |
| D10 | 「约」与隐藏纪律 | 近似值(cardsRead/detailRead/redDot 系/rechatSent/waiting)一律经 `approx()` 带「约」;值为 0 时不带约走空态;❌/缺数据项整块隐藏,**禁止上假数据**;`#fresh` 取数失败保持 hidden 不显示假时间;`waiting=0` 整行隐藏。 |

---

## A. API 契约(P1 全部端点)

### A0. 通用约定

- 全部端点 **只读 GET**;不做任何 schema 迁移(本任务不需要建表/索引)。
- 除 A4(accounts 列全账号,维持既有例外)外,一律经 `createResolveBossAccountForHr(pool)` 解析 `X-Boss-Account-Id` 头做**单账号 scope**,下推 SQL `j.boss_account_id=$n` / `p.boss_account_id=$n` 过滤(先例:`toc.routes.js:533`、`runs.routes.js:16`)。
- 日期口径统一 `helpers.sqliteShanghaiDateExpr(expr)` = `date(expr,'+8 hours')`;`?date=YYYY-MM-DD` 缺省为服务端上海时区今日。
- `generatedAt` = 服务端聚合完成时刻 ISO 字符串,所有新/扩端点都带。
- 错误形状沿用现有路由约定(api() 抛带 status/payload 的 Error,前端已适配)。

### A1. GET /api/toc/report-stats(扩字段,路由已存在 `toc.routes.js:527-544`)

Query:`?date=YYYY-MM-DD`(可选)。响应示例:

```json
{
  "stats": {
    "date": "2026-07-04",
    "greeted": 19,
    "usedLedger": 21,
    "target": 30,
    "resumes": 2,
    "resumesDownloaded": 2,
    "newCandidates": 34,
    "responded": 6,
    "needsFollowup": 15,
    "phones": 4,
    "wechats": 3,
    "resumeBucket": 2,
    "phoneBucket": 3,
    "wechatBucket": 2,
    "dedupPeople": 7,
    "cardsRead": 180,
    "detailRead": 98,
    "redDot": 12,
    "redDotMine": 5,
    "redDotCand": 4,
    "rechatSent": 9,
    "waiting": 3,
    "generatedAt": "2026-07-04T10:32:11.482Z"
  }
}
```

字段口径(全部按 boss_account scope + 上海日):

| 字段 | 口径 | 来源/SQL 思路 |
|---|---|---|
| `greeted` | 既有,不改:greet_sent 排除 `payload.$.confidence='low'`(BOSS 扣费口径) | `candidate-service.js:59-66` 原样 |
| `usedLedger` | **账本口径分子**:greet_sent 全量行数,含低置信。**凡涉及 cap 逼近/打满/安全行阈值/done 判定一律用 usedLedger;统计场景用 greeted。** | repository 新增只读 `ledgerGreetCountForAccount(bossAccountId, runDate)`:`count(*) from candidate_actions ca join job_candidates jc on jc.id=ca.job_candidate_id join jobs j on j.id=jc.job_id where ca.action_type='greet_sent' and j.boss_account_id=$1 and date(ca.created_at,'+8 hours')=date($2)`(与 `ledgerGreetCountForJob` repository.js:315-327 同口径,不排除低置信) |
| `target` | 今日 applicable_days 命中的 **greeting** slot 下 `plan_slot_jobs.allocation` 之和;无 active plan 或无命中 slot → 0 | 不写新 SQL:复用 planService.getPlanByBossAccountId + helpers 的 applicable_days/自定义时段判日逻辑在 JS 求和(与 plan 页分母、控停口径同源) |
| `resumes` / `resumesDownloaded` | `resumes`=今日 BOSS 侧「收到简历」候选人数:按 `resume_received_at` 的上海自然日统计;历史缺失时优先回退首条 attachment 建档时间,最后回退 `resume_downloaded_at`。`resumesDownloaded`=今日成功下载到本地的候选人数(按下载日,仅表示当日落地吞吐;跨日场景禁止与 `resumes` 直接相减)。两者分离,不得为对账伪装 attachment 状态 | `candidate-service.js` 收到事实与下载事实两套人级聚合 |
| `newCandidates` | 既有,不改 | `candidate-service.js:74-78` 原样 |
| `responded` | **口径修正**:今日收到候选人侧回复的人数(不再限定 jc.created_at 当天) | `count(distinct cm.job_candidate_id) from candidate_messages cm join jc join jobs where cm.direction='inbound' and date(coalesce(cm.sent_at,cm.created_at),'+8 hours')=date($1) and j.boss_account_id=$2`(sent_at 为同步时刻推算,容忍漂移) |
| `needsFollowup` | **口径修正**:今日被打招呼(greet_sent 全量)且 lifecycle_status 尚未进回复态集合 `('responded','resume_requested','resume_received','resume_downloaded')` 的候选人数 | `count(distinct jc.id) from candidate_actions ca join jc join jobs where ca.action_type='greet_sent' and 日期今日 and 账号过滤 and jc.lifecycle_status not in (…)` |
| `phones` / `wechats` | 今日收集到手机号/微信的人数(人级) | `count(*) from people p where p.boss_account_id=$2 and p.phone is not null and date(p.phone_collected_at,'+8 hours')=date($1)`;wechat 同型 |
| `resumeBucket`/`phoneBucket`/`wechatBucket`/`dedupPeople` | 有效结果环:**服务端互斥分桶**,优先级 简历>电话>微信,人级去重。简历桶表示本地文件已经到手(`downloaded`),与收到口径 `resumes` 有意分离。不变量:`resumeBucket+phoneBucket+wechatBucket === dedupPeople`(前端不去重、不重算) | 单条 CTE:`with lead_people as (select p.id, max(简历今日 downloaded)=has_resume, max(phone_collected_at 今日)=has_phone, max(wechat_collected_at 今日)=has_wechat from people p left join job_candidates jc on jc.person_id=p.id left join candidate_attachments att on att.job_candidate_id=jc.id and att.status='downloaded' and downloaded_at 今日 where p.boss_account_id=$2 group by p.id) select ... from lead_people where has_resume=1 or has_phone=1 or has_wechat=1`;消费方保留 `having/where 任一=1` 语义 |
| `cardsRead` | ⚠️约:列表卡片细读数(非真曝光,list_card_viewed 仅推 Portal) | `count(*) from sourcing_run_events e join sourcing_runs r on r.id=e.run_id where e.event_type='candidate_card_read' and date(e.occurred_at,'+8 hours')=date($1) and r.boss_account_id=$2` |
| `detailRead` | ⚠️约:今日进详情数(仅主搜+滚读成功,`source-loop-service.js:1269` 唯一写入点) | 同上,`event_type='resume_detail_read'` |
| `redDot` | ⚠️约:今日已处理线程数(无一等流水,近似):今日 updated 且 route_status 达同步终态的 geek 去重 | `count(distinct s.boss_encrypt_geek_id) from candidate_sightings s where s.boss_account_id=$2 and date(s.updated_at,'+8 hours')=date($1) and s.route_status in ('message_synced','contact_synced')` |
| `redDotMine` / `redDotCand` | ⚠️约:上行按 `job_candidates.candidate_source_type` 拆解,'search'→Mine,'inbound'→Cand;'both'/'unknown'/无 jc/同人多岗口径冲突 → 只计入总数。**契约容忍 `redDotMine+redDotCand <= redDot`** | sightings join people(boss_account_id, boss_encrypt_geek_id) join job_candidates(person_id);同 person 多个 jc 且 source_type 不一致时不拆 |
| `rechatSent` | ⚠️约:今日自动复聊触达人数(字符串标记解析,脆):outbound 且 `boss_message_id like 'auto:%:outbound:%'`(caption 消息不计),按 person 去重 | `count(distinct jc.person_id) from candidate_messages cm join jc join jobs where cm.direction='outbound' and cm.boss_message_id like 'auto:%:outbound:%' and 日期今日(coalesce(sent_at,created_at)) and 账号过滤` |
| `waiting` | ⚠️约:每 geek **最新快照** unread_count>0 的 geek 数 | 窗口函数:`row_number() over (partition by boss_encrypt_geek_id order by updated_at desc, id desc)=1 and unread_count>0`,scope `boss_account_id`(索引 toc-sqlite-schema.js:443-444 现成) |
| `generatedAt` | 聚合完成时刻 | `new Date().toISOString()` |

实现位置:`candidate-service.js` 的 `getDailyReportStats`/`#getDailyReportStatsSqlite` 扩展(纯读),`normalizeDailyReportStatsRow` 同步扩;usedLedger 经 repository 新增只读函数取。既有 5 字段的返回形状不破坏(旧页兼容)。

### A2. GET /api/toc/report-timeline(新端点)

Query:`?date=YYYY-MM-DD`(可选)。响应示例:

```json
{
  "date": "2026-07-04",
  "hours": [
    { "hour": 9,  "counts": { "card_read": 34, "detail_read": 6, "greet": 5, "rechat": 0, "inbound": 1 } },
    { "hour": 10, "counts": { "card_read": 12, "detail_read": 3, "greet": 4, "rechat": 2, "inbound": 2 } }
  ],
  "generatedAt": "2026-07-04T10:32:11.482Z"
}
```

- `hours` 稀疏:只含有事件的小时(0-23),升序;`counts` 五键固定(无事件的键为 0)。
- 三源 union(全部账号 scope + 上海日,小时桶 = `cast(strftime('%H', datetime(ts,'+8 hours')) as int)`):
  1. `sourcing_run_events`(join sourcing_runs 取 boss_account_id,`occurred_at`):`candidate_card_read`→`card_read`;`resume_detail_read`→`detail_read`;
  2. `candidate_actions`(join jc join jobs,`created_at`):`greet_sent`→`greet`(**全量行数,含低置信**,与 usedLedger 同口径——时间线是动作流不是扣费统计);
  3. `candidate_messages`(join jc join jobs,`coalesce(sent_at,created_at)`):`direction='outbound' and boss_message_id like 'auto:%:outbound:%'`→`rechat`;`direction='inbound'`→`inbound`。
- 诚实注记(响应不带,写在前端渲染注释里):聊天消息时间为同步时刻+序号推算,停摆后补 drain 会整批落在同步小时;`inbound` 不拆「我主动/候选人」两侧;`rechat` 不拆已读/未读(P2)。

### A3. GET /api/toc/agent-status(新端点)

响应示例:

```json
{
  "state": "working",
  "reason": "run_active",
  "runId": 812,
  "nextRunAt": null,
  "withinWindow": true,
  "currentSlotId": 41,
  "autoRun": true,
  "quota": { "usedLedger": 21, "target": 30 },
  "authBlock": null,
  "sourceQuotaBlock": null,
  "browserOnline": true,
  "browserProbedAt": "2026-07-04T10:31:58.000Z",
  "generatedAt": "2026-07-04T10:32:11.482Z"
}
```

五态推导(服务端权威,优先级照搬原型 L699-701:attention > paused > done > working/resting;全部从库只读重推,**不碰 tick**):

| state | 判据(按序短路) | reason 枚举 |
|---|---|---|
| `attention` | ① `boss_accounts.auth_state!='active'` → `boss_login_required`;② plan.metadata.authBlock 未过期(`repository.getAuthBlock`)→ `boss_auth_blocked`;③ sourceQuotaBlock 未过期(`repository.getSourceQuotaBlock`)→ `source_quota_blocked`;④ 探活缓存 browserOnline=false 且 autoRun=true → `browser_offline` | 上列 4 个 |
| `paused` | runtime_state `pause_state='paused'`(`runtimeState.getState`) | `user_paused` |
| `done` | `target>0 && usedLedger>=target`(**必须账本口径**,D9) | `quota_reached` |
| `working` | `repository.findActiveRun(bossAccountId)` 非空(带 `runId`);否则 `resolveCurrentSlot(plan, now).withinWindow && plan.status='active'` | `run_active` / `within_window` |
| `resting` | 其余:窗口外 / 无 active plan | `outside_window` / `no_active_plan` |

- `nextRunAt` 口径(D6):从 plan_slots(greeting slots,含岗位自定义时段扩展,复用 `helpers.resolveCurrentSlot` 的 todaysSlots)推算**下一个窗口起点**:窗口内(working)→ `null`;resting → 今日下个窗口 start;今日窗口全过或 done → 未来最近命中 applicable_days 的日子的首窗 start。ISO 字符串。不承诺分钟级(真实 ticker 60s±jitter)。
- `autoRun` = `pause_state==='running'`。
- 探活缓存:模块级 `Map<bossAccountId,{online,probedAt}>`,**TTL 45s**(30-60s 区间);TTL 内用缓存,过期才 `probeBrowserOnline`(1.5s 超时,复用 toc.routes.js:252-264 逻辑,cdpFetch 可注入)。除探活外所有字段每拍现算(ms 级 SQL)。端点因此可安全进 5s 轮询。
- `llm_not_configured` **不参与五态**(前端经 run-once 错误码走 llmRequiredModal 引导,现有机制)。

### A4. GET /api/toc/accounts?probe=0(轻量变体)

- `probe=0`(或 `false`):跳过 CDP 探活,每项 `browserOnline: null`,其余字段与现状逐字段一致(`running` 判定 toc.routes.js:323 本就不依赖探活)。缺省(不带 probe)保持现行为,向后兼容。
- 实现:`listTocAccounts` 参数化 `{ skipProbe }`,跳过 :303-304 的串行 `await probeBrowserOnline`。
- 本端点维持既有例外:列全账号,不受 X-Boss-Account-Id scope。
- 用途:rail/account-scope chip 的 30s 轮询;完整探活版仅留给低频管理场景。

### A5. GET /api/toc/report-byjob(新端点)

Query:`?date=YYYY-MM-DD`(可选)。响应示例:

```json
{
  "date": "2026-07-04",
  "jobs": [
    { "jobId": 12, "jobName": "销售总监",   "greets": 11, "details": 46, "leads": 4 },
    { "jobId": 15, "jobName": "大客户经理", "greets": 7,  "details": 30, "leads": 2 },
    { "jobId": null, "jobName": null,       "greets": 0,  "details": 22, "leads": 1 }
  ],
  "totals": { "greets": 18, "details": 98, "leads": 7 },
  "generatedAt": "2026-07-04T10:32:11.482Z"
}
```

- `greets`:**账本口径 group-by**。repository 新增只读 `ledgerGreetCountsByJob(bossAccountId, runDate)`:`select jc.job_id, count(*) n from candidate_actions ca join jc on jc.id=ca.job_candidate_id join jobs j on j.id=jc.job_id where ca.action_type='greet_sent' and date(ca.created_at,'+8 hours')=date($2) and j.boss_account_id=$1 group by jc.job_id`(勿用死表 daily_job_stats)。**不变量:Σgreets = A1.usedLedger**。
- `details`:`resume_detail_read` 按岗位归属。归属链:事件 `payload.$.bossEncryptGeekId` → people(boss_account_id, geek) → job_candidates.job_id;同 geek 多岗时取「该 geek 今日最近一次 greet_sent 的岗位」,无则 jc.id 最小;归属失败(payload 缺 geek / 无 jc)→ `jobId:null` 行。口径注释:**仅主搜口径**,主投路径的详情浏览不计入。**不变量:Σdetails = A1.detailRead**。
- `leads`:与 A1 `lead_people` 同一 CTE 的人级结果,按 person 归属单一岗位(规则同 details:今日最近 greet_sent 岗 > jc.id 最小 > null)。**不变量:Σleads = A1.dedupPeople**。
- 排序 greets desc;`jobName` join jobs 取;`totals` 仅供测试断言与调试,**前端环心禁止读 totals**(D7)。

### A6. GET /api/plans/me(补 job_name)

`slot.jobs[]` 每项新增 `job_name`(join jobs,`plan-service.js` `#loadSlotsForPlan` 的 select 加 `j.job_name`,纯读改动;`parsePlanJobJson` 透传)。其余字段与响应形状不动:

```json
{ "item": { "...": "既有字段不动", "slots": [ { "...": "…", "jobs": [
  { "id": 9, "slot_id": 4, "job_id": 12, "job_name": "销售总监", "allocation": 15, "position": 0, "metadata": {} }
] } ] }, "bossAccountId": 1 }
```

---

## B. 前端映射表

### B1. DOM id ↔ 端点字段 ↔ 渲染函数

| 原型 DOM | 数据源(端点.字段) | 渲染函数(唯一写手) | 备注 |
|---|---|---|---|
| `#ringTimeVal` + 外环 | plans/me slots + 本地时钟 | `renderWorkline`(60s 本地重算) | 无 slot →「—」 |
| 中环 + `#ringDetailVal` 行 | ——(❌ 隐藏,D2) | paintRings 不画中环 | 结构+注释保留,hidden |
| `#ringGreetVal` `#quotaBlock` `#liveQuotaUsed/Cap/Mood` `#safetyBar/#safetyText` | report-stats.`usedLedger` / `target` | **`renderQuota` 唯一写手** | 阈值 full=used>=cap、warn=pct>80;warn/full 注入「调整上限」链接 |
| `#effectiveDonut` `#effectiveLegend` | report-stats.`resumeBucket/phoneBucket/wechatBucket/dedupPeople` | `renderStats` | 环心=dedupPeople;0 值 legend 加 is-zero;全 0 →「今天暂无」 |
| `#mmSeen`(Val/Sub) | report-stats.`cardsRead`(约)、`detailRead`(约)、详情率=两者相除 | `renderStats` | pctOf b<=0 →「—」 |
| `#mmDetail`(Val/Sub) | report-stats.`detailRead`(约);`/200` 分母 hidden(D2);subOk 发送/详情 = pctOf(QUOTA.used, detailRead) | `renderStats`(跨源只读 QUOTA) | |
| `#mmRedDot`(Val/Sub) | report-stats.`redDot/redDotMine/redDotCand`(约) | `renderStats` | 文案容忍两侧和<总数 |
| `#mmRechat`(Val/Sub) | report-stats.`rechatSent`(约);已读/未读 sub ❌ 不渲染(P2) | `renderStats` | |
| `#waitingLine` | report-stats.`waiting`(约) | `renderWorkline`(原型归属) | 0 → 整行 hidden |
| `#runState` `#headStatus` `#agentState` `#autoHint` `#agentStateAction` 标题栏点 | agent-status.`state/reason/nextRunAt/runId` + `#autoRun` 本地即时反馈 | `deriveAgentState`(消费服务端 state)→ **`renderRun` 一笔写全部** | HEAD/LINE 映射照原型 L722-736 |
| working「正在向 X 打招呼」 | `/api/runs/:runId/events?afterId=` payload.`candidateName` | `renderRun` 文案位 | runId 来自 agent-status |
| `#agentLegend` `#agentRows` | report-timeline.`hours` | `renderAgentTimeline`(重写:事件流版,6 色,弹性 tick) | idle=无事件格;色:card_read `#1f7a3d`、detail_read `#62c37e`、greet `#3e63dd`、rechat `#7fb8e8`、inbound `#e5484d`、idle `#e4e7ee` |
| `#distView` `#distGreet` `#distLead` + legends | report-byjob.`jobs[]`;环心分别 = STATS.detailRead / QUOTA.used / STATS.dedupPeople(**派生,不读 byJob totals**) | `renderDistAll` | jobId:null 段渲染为「其他」 |
| `#wpWeekdays` `#wpSegs` `#wpQuotaCap` `#priList` | plans/me(applicable_days / slots / target 同真源 / jobs.job_name+allocation+position) | `renderWorkplan` | 只读;#wpQuotaCap 与 QUOTA.cap 同真源;⋮⋮ 纯装饰无 DnD;`#wpModeBtn` 保持 toast 占位 |
| `#fresh` | report-stats.`generatedAt` | `renderFreshness` | 失败/缺字段 → 整段 hidden |
| account-scope chip / boss rail / 侧栏计数 | accounts?probe=0(chip+rail)、/api/toc/status(计数,既有 hydrateShellStatus) | 既有 rail 函数 + 新 chip hydration | chip 与 rail 当前账号同源 localStorage id |
| `#bannerSlot` 过期 banner | agent-status.`authBlock`(reason/blockedUntil) | `renderExpiredBanner` | 「重新登录」接扫码流程(现有新增账号向导入口) |
| `#browserWindowToggle` 三件套 | `/api/toc/browser/window`(POST,既有) | `wireBrowserWindowToggle` 迁移 | prod 增量,原型没有,必须保留 |
| `#autoRun` | `/api/runtime-state/pause|resume` | 直接绑定(无内联可覆盖,D5) | 乐观切换+失败回滚,照旧逻辑 |
| `#runOnce` | `/api/toc/source/run-once` | `wireRunOnce` | llm_config_required → llmRequiredModal |
| moreMenu「处理新回复」 | 既有 `data-inbox-drain-once` | `wireInboxDrainOnce` 迁移 | |

### B2. 轮询频率表

| 数据 | 频率 | 条件 |
|---|---|---|
| `/api/runs/:id/events?afterId=` | 5s **增量**(afterId 游标,不全量重拉) | state=working 常驻;liveModal 打开时同源共用,不开双份 |
| `/api/toc/agent-status` | 5s | 常驻(服务端已缓存探活,安全) |
| `/api/toc/report-stats` | 30s | 常驻 |
| `/api/toc/accounts?probe=0` | 30s | rail + account-scope chip |
| `/api/toc/report-timeline` | 60s | 常驻 |
| `/api/toc/report-byjob` | 60s | 常驻 |
| `renderWorkline` 外环 | 60s **本地重算**(不发请求) | plans/me 数据驻留内存 |
| `/api/plans/me` | 载入一拍;不轮询 | 计划变更走页面跳转回流(plan.html 改完回来是 reload) |
| 所有轮询 | `document.hidden` 时暂停,可见恢复并立即补一拍 | 统一由轮询注册表管理 |

### B3. 纪律验收项(review agent 逐条打勾)

1. **renderQuota 唯一写手**:打招呼数字(usedLedger/target)只在 `renderQuota` 内写 DOM(内环 ar-value、#quotaBlock aria、liveModal foot、安全行)。grep 验收:`toc-api.js` 中 `#ringGreetVal|#liveQuotaUsed|#liveQuotaCap|#safetyText` 的写入点全部位于 renderQuota 函数体内;禁止从 report-stats.greeted 回填任何展示位。
2. **deriveAgentState 单笔写**:五态只有一个推导函数(消费 agent-status.state + autoRun 本地态),`renderRun` 一笔写 #runState/#headStatus/#agentState(+hint/action)/标题栏点四处;别处不写这些节点。done 判定不出现在前端(D9,服务端已判)。
3. **环心防双数**:distGreet 环心=QUOTA.used、distView=STATS.detailRead、distLead=STATS.dedupPeople,均为只读派生;`renderDistAll` 不读 byJob.totals,不自行求和当环心。
4. **互锁**:「下一轮/继续时间」唯一来源 agent-status.nextRunAt,只在 renderRun 落一次;renderWorkline 与 workplan 同读**同一份** plans/me 内存对象(单次 fetch 共享);前端不存在第二个时间推算函数(原型 nextTick 不移植)。
5. **「约」纪律**:近似字段(cardsRead/detailRead/redDot*/rechatSent/waiting)展示必经 `approx()`;0 不带约(走 zeroVal/空态 sub);精确字段(usedLedger/target/三桶/dedupPeople)禁止带约。
6. **隐藏纪律**:中环+`#ringDetailVal` 行 hidden;mmDetail `/200` 分母 hidden;mmRechat 已读/未读 sub 不渲染;时间线 6 色(无 replied/unreplied/rpSelf/rpCand);`#fresh` 失败 hidden;waiting=0 行 hidden;无任何 mock/假数据残留。
7. **账号隔离**:首页所有新取数经 api() 自动带 X-Boss-Account-Id;hydration token 使快速连点切号后 DOM 数据全部属于最终账号(在途响应被丢弃)。
8. **轮询清场**:所有 setInterval/setTimeout 句柄进注册表,hydrateHome 重入前 clearAll;liveModal 关闭不遗留独立轮询;document.hidden 暂停。

---

## C. 任务卡

### C-B1. 后端:P1 只读端点(先行,F2 依赖其形状)

**文件清单**
- `src/services/toc-automation/repository.js` — 仅新增两个只读函数:`ledgerGreetCountForAccount(bossAccountId, runDate)`、`ledgerGreetCountsByJob(bossAccountId, runDate)`(仿 :315-327,注释注明与首页 greeted 口径有意分叉)。**不得改动任何既有函数/写路径/ledgerGreetCountForJob 语义。**
- `src/services/candidate-service.js` — `#getDailyReportStatsSqlite` 扩 A1 全部字段 + responded/needsFollowup 口径修正;`normalizeDailyReportStatsRow` 同步;`getDailyReportStats` 需要注入/调用 repository 与 planService 取 usedLedger/target(经构造参数或 services 传递,遵循现有依赖注入风格)。
- `src/services/home-report-service.js`(**新建**)— report-timeline、report-byjob、agent-status 三块聚合逻辑 + 45s 探活缓存;构造注入 { pool, planService, repository, runtimeStateService, cdpFetch } 以便测试桩。
- `src/services/plan-service.js` — `#loadSlotsForPlan` select 加 `j.job_name` join(纯读);`parsePlanJobJson` 透传 job_name。
- `src/routes/toc.routes.js` — 挂 `GET /api/toc/report-timeline`、`GET /api/toc/agent-status`、`GET /api/toc/report-byjob`;`listTocAccounts` 参数化 `{skipProbe}` 接 `?probe=0`;report-stats 路由沿用。
- `tests/toc-home-report-api-sqlite.test.js`(新,supertest 模板照 `tests/toc-jobs-api-sqlite.test.js`)+ 既有 report-stats 相关测试更新。

**步骤**:repository 两函数 → report-stats 扩字段 → home-report-service(timeline→byjob→agent-status)→ 路由挂载+probe=0 → plans/me job_name → 测试。

**验收标准**
1. `npm test` 全绿(基线 1214+新增,零跳过)。
2. 新增全部只读 GET;`git diff` 中无 schema 文件改动、无迁移。
3. 口径测试:造 N 条 greet_sent 其中 1 条 confidence=low → `greeted=N-1`、`usedLedger=N`;byJob `Σgreets===usedLedger`、`Σdetails===detailRead`、`Σleads===dedupPeople`(含 null 行);`resumeBucket+phoneBucket+wechatBucket===dedupPeople`;`redDotMine+redDotCand<=redDot`。
4. 账号隔离测试:两账号造数,带 X-Boss-Account-Id 只见己方(report-stats/timeline/byjob/agent-status 各一断言)。
5. `?probe=0`:注入 cdpFetch 桩断言 **0 次调用** 且 browserOnline 全 null;缺省仍探活。
6. agent-status:五态各至少一测 + 优先级测(attention 压过 paused;done 用 usedLedger 而非 greeted——造低置信数据断言 usedLedger>=target 时 done);nextRunAt 三分支(窗口内 null/今日下窗/明日首窗)。
7. `git diff --stat` 确认禁碰文件零改动(见 D 节)。

**不许碰**:`src/services/source-loop-service.js`、`src/services/followup-loop-service.js`、`src/services/boss-commands-*.js`、`src/bootstrap.js`(tick/循环)、repository 写路径、任何 schema 破坏性迁移、前端文件。

### C-F1. 前端骨架:home.html 重写 + app.css 增量 + electron 窗口

**文件清单**
- `public/toc-app/pages/home.html` — 按原型 `docs/design/toc/pages/home.html` 整页重写。
- `public/toc-app/assets/app.css` — 增量采纳 + 断点体系。**严禁整文件覆盖为 design 版**。
- `src/toc-app/electron-main.js` — 窗口尺寸(D8)。

**home.html 要求**
1. 搬运:区块树照原型(titlebar/sidebar/page-head+account-scope/#bannerSlot/控制卡/今日数据三列/dash-cols/#safetyBar/#liveModal/#llmRequiredModal),**保留原型全部 DOM id** 与降级纪律注释。页内 `<style>` 从原型搬(today-cols/双环卡/metrics/dash-cols/dist-grid/时间线),tick 定宽 824px 魔数改弹性(容器 overflow hidden,格数由 F2 按容器宽计算)。
2. 剥离:Google Fonts 三行外链(L8-10);静态 boss-account-rail 整块(L170-234,运行时由 hydrateBossAccountRail 注入);traffic 灯(L154-156);**全部内联业务 <script>**(演示开关/QUOTA/STATS/WORK/PLAN_JOBS 字面量/种子随机时间线/liveModal 静态 tl-item/假 setTimeout/SESSION_EXPIRED——一律不搬,D5);viewport 改 `width=device-width, initial-scale=1`。
3. ❌ 项(D2/D10):中环 ar-stat 行(`#ringDetailVal` 所在)加 `hidden` 并保留原型 L394-395 注释;`#mmDetail` 的 `.denom`(/200)span 加 hidden;`#mmRechat` subOk 结构保留由 JS 决定内容;`#fresh`/`#waitingLine` 默认 hidden 照搬。
4. prod 增量:page-head 补「显示浏览器」三件套(`#browserWindowMsg`/`#browserWindowToggle`/`#browserWindowToggleLabel`,照旧页 :196-201);moreMenu「处理新回复」项带 `data-inbox-drain-once`(沿旧 id);旧首页「今日新候选人速览」(含 #candList/#candSkel/#candEmpty)与「自动复聊小结」(#rechatRecapLine)**不搬,彻底删除**。
5. skeleton/空态结构保留(renderStats 的 STATS_LOADING 骨架类由 F2 驱动),静态打开页面(无 JS 数据)不报错、无 mock 数字。

**app.css 要求**
- 采纳 design 增量约 80 行:`.account-scope` 段(design 513-548)+「今日战报 v2」段(design 1799-1842:.sec-head/.sec-title/.sec-sub/.approx/.denom 等)。
- 保留 prod 独有段:.boss-rail-eye、rail 状态态、.boss-account-manage-*、changelog、reduced-motion 补充。
- **禁止带入**:traffic 灯、.sidebar-foot/.account、.acc-dropdown、auth.html 样式、membership/usage-hero/compare、design 尾部 @920/@620 断点照抄。
- 新增断点体系(minWidth 1180 生效后实际三档工作区):
  - ≥1680 窗口:原型完整形态(--content-max 1200 居中,today-cols 360/360/1fr,dash-cols 1fr/380);
  - 1440–1679:同形态,自然收窄(metrics 2×2 每格约 142-165px,偏紧已被 feasibility 接受);
  - 1180–1439:`.today-cols` → `1fr 1fr`(双环卡并排,metrics 2×2 整行落下);`.dash-cols` → 单列(workplan 卡移至主列之后);
  - <1180 兜底(理论不出现):全单列。
  - 纵向:允许 .page-body 正常纵向滚动,**禁止为塞高度压缩环径(200×200 不动)**。

**electron-main.js 要求**:`width:1440, height:860, minWidth:1180`(minHeight 640 不动);ready-to-show 时 `screen.getPrimaryDisplay().workAreaSize.width < 1500` → `win.maximize()`;不加 zoomFactor。

**验收标准**
1. 1180 / 1440 / 1680 三宽度:无横向滚动、无重叠溢出;双环卡 200×200 恒定。
2. 页面零外网请求(fonts 已剥);页内无业务 `<script>`(允许无脚本或空);无 traffic 灯;无静态 rail;无 mock 数字残留。
3. 「显示浏览器」三件套存在;#candList/#rechatRecapLine 不存在(grep 验证,toc-api.js 引用由 F2 清理)。
4. ❌ 项按 D2/D10 hidden;降级注释保留在对应位置。
5. 其余 5 个 1180 页面在 1440 窗口宽下肉眼回归(布局居中不破,清单式确认)。
6. `npm test` 全绿(electron-main 若有测试)。

**不许碰**:`toc-api.js`(F2 范围)、后端一切文件、`docs/design/` 原型本体、prod app.css 独有段删除。

### C-F2. 前端接线:toc-api.js 重写 hydrateHome

**文件清单**:`public/toc-app/assets/toc-api.js`(主战场);home.html 仅允许 id/结构微调(与 F1 协同)。

**步骤**
1. **门控替换**:`hydrateHome` 入口改 `if (page !== 'report' || !$('#activityRings')) return;`(旧 `#candList` 门控删除);删除旧 candList 渲染(:745-768)、candidateHref、renderHomeRunRecords/startHomeRunAutoRefresh 旧 5s 全量模式、KPI setStatValues 调用点(helper 保留供他页)。
2. **数据层**:首拍 `Promise.allSettled`:plans/me、report-stats、agent-status、accounts?probe=0、report-byjob、report-timeline(runtime-state 由 agent-status.autoRun 取代,不再单独拉);单份 plans/me 对象供 renderWorkline/renderWorkplan/renderQuota 分母共享(B3-4)。
3. **单写手移植**(全部落 toc-api.js,D5):`paintRings`(中环不画,D2)、`donutSvg`、`approx`、`pctOf`、`fmtMin`、`renderQuota`(QUOTA={used:usedLedger, cap:target})、`renderStats`、`renderWorkline`(60s 本地重算)、`renderAgentTimeline`(**重写**:消费 timeline.hours,6 色,行=WORK.windows 小时 ∪ 有事件小时;CAP=floor((容器宽-40-8)/7),resize 防抖 200ms 重渲)、`renderWorkplan`(job_name 直接来自 plans/me,不再前端 join /api/jobs)、`renderDistAll`(环心派生纪律 B3-3,null 行→「其他」)、`renderFreshness`(generatedAt;失败 hidden)、`deriveAgentState`+`renderRun`(消费 agent-status;working 文案用 events 增量的 candidateName;时间文案只用 nextRunAt)。
4. **轮询注册表**:集中 registry(名称→句柄),按 B2 频率;`document.hidden` 暂停/恢复补拍;hydrateHome 顶部 `hydrationToken` 自增,所有异步回调与轮询 tick 校验 token 不符即弃(D4);重入先 clearAll。
5. **交互迁移**:autoRun 直接绑定(pause/resume,乐观+回滚,去掉 capture/stopImmediatePropagation 覆盖模式);`wireRunOnce`(llm_config_required→AppShell.openModal('llmRequiredModal'));`wireInboxDrainOnce`;`wireBrowserWindowToggle` 调用点迁入新 hydrateHome;moreMenu/accountMenu wiring;liveModal:打开时从 events 增量缓存渲染 .tl(与状态行共用同一 afterId 游标缓存,不开第二条轮询),foot 由 renderQuota 写。
6. **过期 banner**:`renderExpiredBanner` 消费 agent-status(state=attention 且 reason∈{boss_login_required,boss_auth_blocked})注入 #bannerSlot,「重新登录」接现有扫码/新增账号向导入口。
7. **account-scope chip**:accounts?probe=0 中找 localStorage 当前 id,写「displayName · bossLoginName/N职位」。

**验收标准**
1. B3 纪律 1-8 逐条通过(review agent 打勾)。
2. `npm test` 全绿;无 `#candList` 残留引用(grep toc-api.js)。
3. 手动场景:空库(全空态,0 不带约,waiting/fresh 行为正确);断网(fresh 保持 hidden/旧值不假造,页面不炸);快速连点切号(数据归属最终账号);liveModal 开/关(无泄漏轮询);低置信日(内环 usedLedger 到 cap,状态 done)。
4. 轮询频率与 B2 一致(Network 面板核对);runs events 用 afterId 增量非全量。

**不许碰**:后端一切文件;app.css(样式问题回 F1 补);其余页面 hydration 函数(hydratePlan/hydrateLogs 等,除删除死引用外);`hydrateBossAccountRail` 既有行为(rail 两行显示若需补,单独小改并说明)。

---

## D. 禁区清单(硬约束,违反=任务失败)

1. 本次改造是**纯数据聚合**,绝不能影响现有寻源/复聊流程。
2. 禁止修改 `src/services/source-loop-service.js`、`src/services/followup-loop-service.js`、`src/services/boss-commands-*.js` 的任何行为。
3. 禁止修改 `src/bootstrap.js` 的 tick/循环逻辑(如需暴露 tick 数据,新建只读服务从库读,不改 tick——agent-status 即此路径)。
4. `src/services/toc-automation/repository.js` 只允许**新增只读查询函数**,不得改动任何写路径,不得改 `ledgerGreetCountForJob` 既有语义。
5. 所有新增后端端点必须是**只读 GET**,不做任何 schema 破坏性迁移(只允许幂等 CREATE TABLE IF NOT EXISTS/新增索引,且本任务原则上不需要)。
6. 禁止 `git commit` / `git push`(主会话统一提交)。
7. 禁止修改主仓 `/Users/coldxiangyu/work/百融云创/search-boss-toc` 本体文件,一切操作在 worktree 内。
8. ❌/缺数据项整块隐藏,禁止上假数据;「约」纪律照搬(近似带约,0 不带约);P2 埋点、P3、中环 hover 采集不做。
