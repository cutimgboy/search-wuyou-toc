# 复聊(自动再触达)在 toC 原型中的设计方案 · 终版

> **⚠️ 2026-06-04 二次修订(toC 调度路径真相 + 消红点集成,最高优先,先读这条)**:复核 `inbox_drain`(消红点)时发现一个修正全文前提的事实——**toC 在 SQLite 模式下唯一的自动化调度器是 `TocAutomationService.tick`(`src/services/toc-automation-service.js:146`),它从头到尾只调 `startSourceOnce`(mode='source',打招呼找人,`:192`);`followup`(未读+复聊)、`inbox_drain`(消红点)、`reconcile` 一个都没接,构造里连 `followupLoopService` 都没注入(`server.js:234` 实例化只传 sourceLoopService)**。下文 §3.1/§3.3/§7/§8/§9 大量引用的 `plan-dispatcher-service`(followup 分支、followup slot 调度、`#runInboxDrain`)是 **toB/PG 路径,toC 不实例化其 tick**,且其 SQL(`:570 @>`、多处 `now()`、`:1326/1399 any($1::bigint[])`)在 toC 的 `sqlite-pool`(`:96` 只把 `$N→?`,不译这些)下会直接炸。**结论:复聊与消红点在 toC 都是「从零在 `TocAutomationService` 里新建调度分支」,不是接线已有 dispatcher。** 故 §3.3 方案A、§8 MVP-1 的「建 followup slot → dispatcher followup 分支读取」应改述为「`TocAutomationService.tick` 加 followup/inbox_drain 分支 + 注入 `followupLoopService`」;SQL **照搬 `TocAutomationService` 现有 SQLite 友好写法**(`current_timestamp`/`$N`/json 列,见 `:185-214`),**不需要、也不该去适配 plan-dispatcher**(死路)。
> - **消红点(inbox_drain)集成**:toC 单账号(bossAccountId=1)可**省掉** plan-dispatcher 的 pending/carry/snapshot 标记那套,在 tick 里 source/followup 收尾后 peek 全局 `.menu-chat-badge`>0 直接 `followupLoopService.run({mode:'inbox_drain', inboxDrainContext})`。`inboxDrainContext`(jobsByEncryptId/jobContextByJobKey/sourcingByJobKey)照 `plan-dispatcher #runInboxDrain:1466-1496` 思路、用 SQLite 查询重建。消红点不绑 slot、不需用户配置。
> - **呈现**:消红点(处理全局未读回复)在 logs **并入「跟进/处理新回复」**,与「复聊(主动顶没回的人)」分开;`toc-api.js` 注入时把 `mode` `inbox_drain`/`followup` 都映射成「处理新回复」呈现。`followup-loop-service` service 本身能跑(DB 走 agentService,toC 寻源已验证),障碍只在**调度层没调它**。
>
> **2026-06-04 修订(交互方式 interactionTypes 重大更正)**:初版把 `interactionTypes`(求简历/换电话/换微信)当复聊次要参数、还决定「MVP 固定 request_resume 不出 UI」——**这是错的**。经复核 `automation-schedule-ux.js:139-150` 与 dispatcher:它是 **followup(跟进+复聊)任务级的核心配置、per-job**,`source` 任务不带;dispatcher **优先读该职位 slot metadata.interactionTypes**(`plan-dispatcher-service.js:1846`),回落 `jobs.sourcing_customization`。正确落点是 **jobs.html「配置寻源」modal 第 5 步「拿到人之后」**(已落原型),不是 plan 复聊卡。下文 §3.1 写入路径段、§7 映射表对应行已据此更正(初稿「三项全走 sourcing_customization」中 interactionTypes 部分作废)。
>
> 由「后端语义 / 原型现状 / 旧版+规划」三路只读分析 + 综合设计 + 对照后端能力评审 workflow 产出(2026-06-04)。已逐条复核到当前代码。**本文是设计依据,尚未执行。**
>
> 设计依据(已逐条复核到当前代码):
> - 后端调度读路径:`src/services/plan-dispatcher-service.js` followup 分支 `:1839-1874` —— 天数/次数**只**从 `#getJobSourcingCustomization(jobEntry.job_id)`(即 `jobs.sourcing_customization`)读取(`:1845/:1855-1862`);slot/jobEntry.metadata **只**贡献 `interactionTypes`(`:1846-1853`);活跃时段被 slot 的 `start_minute/end_minute` 覆盖(`:1867-1869`)。
> - 写入清洗:`src/services/job-service.js` `sanitizeSourcingCustomization` `:541-564` —— **整对象重建 `out`,非 merge**;PATCH 不带 `interactionTypes` 就会被抹掉。常量:scan `[1,30]`、limit `[1,10]`、默认 limit 由调用方给(桌面端默认 3,见下)。
> - 复聊循环:`followup-loop-service.js` `#runRechatPhase :1303` → `#processRechatThread :1534` → `countConsecutiveOutbound :3999`(**从消息尾部反数当前连续 outbound 条数,对方一回就归零**)。事件 `candidate_evaluated :1854-1865`(payload 含 `consecutiveOutbound/replyText/reason/action/missingInfo`,键 = `runId+encryptUid`,**无候选人维度持久化表**)。`hasCandidateEngagement :1904-1922`:对方从未 inbound 时,纯单向 nudge **跳过所有协议按钮(含 request_resume)**,记 `rechat_interactions_skipped_no_candidate_reply`。
> - toC 写入层现状:`public/toc-app/assets/toc-api.js` `collectPlanSlotPayload :2302`(写死 `slotType:'greeting'`,单 payload)+ `wirePlanSave :2350`(单 `slotId`、单 endpoint、只 POST/PUT、**无 DELETE/无第二 slot**)。
> - 已存在的参考实现:`public/automation-schedule-ux.js`(桌面自动化 UX)把 `rechatMaxScanDays/rechatConsecutiveOutboundLimit` 列入 **followup 任务 payload 的 TASK_SPECIFIC_KEYS**,默认 = scan 7 / limit 3 —— 本方案与之对齐,**不再发明新模型**。
>
> 红线:**只设计后端能做到的。** 后端复聊真实可配的只有三项(连续复聊次数、扫描天数、interactionTypes),全部经由 `jobs.sourcing_customization`;followup slot 只决定「是否被调度 + 活跃时段」。每一项都在 §7 标注真/伪/派生。凡后端做不到的,本版要么改 UI 落回能力内,要么在 §9 显式列为「需后端新增」。

---

## 1. 产品定位与用户心智模型

**一句话定义(给用户看):**
> 复聊 = 助手在你不在的时候,替你把「聊过、但一直没回」的候选人按安全节奏自动再顶几次;到次数上限就停,回复了就自动接着要简历。

**一句话定义(给实现看):**
> 复聊是寻源自动循环的第二阶段(`mode==='followup'` 时 `FollowupLoopService` 在跑完未读跟进后调 `#runRechatPhase`),**不是**逐个候选人手点的动作,**也不是**一条独立任务 —— 它必须挂在一个 `slot_type==='followup'` 的时段上才会被 dispatcher 调度,而它读取的天数/次数来自**岗位的 `sourcing_customization`,不是 slot**。

**目标用户:** 个人 HR / 个体猎头,非运营、非管理员,封号敏感、几乎无合规意识。要的是「省心」,不是「编排」。

**三类核心顾虑 → 设计必须正面回应:**

| 顾虑 | 用户内心独白 | 设计回应位置 |
|---|---|---|
| **怕骚扰候选人** | "它会不会一天给同一个人发八条?" | plan 卡文案「到次数上限就停,绝不刷屏」+ candidate-detail 诚实显示「已连续顶 X/上限 Y」 |
| **怕看不见在跑什么** | "它到底替我跟了谁、发了啥?" | home 复聊小计 + logs 复聊 run 事件时间线(带 `replyText`) |
| **怕停不下来** | "我不想让它再跟了,怎么关?" | plan 开关(关=不下发 followup slot=真停)+ candidate-detail 停止原因 |

**两条心智落差(必须在文案/实现里弥合):**
1. **「开关」≠ 后端字段。** 后端**没有** `rechatEnabled`。开关只能映射成「是否存在 followup slot」。若只写进 greeting slot 的 metadata,dispatcher 不读,会**静默失效**。
2. **「再跟一次」≠ 一定会要简历。** 后端 `hasCandidateEngagement` 门槛:对方从没回过的人,复聊**只发话术顶一下,不点任何要简历/换电话按钮**。文案若让用户以为「沉默者也会被自动要简历」,就与行为不符(见 §6 区分两态)。

---

## 2. 信息架构:复聊的四个触点层

遵循既有「订阅归个人中心 / 跨页职责收敛」原则 —— 每个触点只承担一种认知任务,不重叠:

| 层 | 页面 | 唯一职责 | 不该出现什么 |
|---|---|---|---|
| **① 配置层** | `plan.html` | 表达意图:开不开、最多顶几次、扫几天 | 不展示运行结果/历史/单候选人状态 |
| **② 运行可见层** | `home.html`(概览) + `logs.html`(明细) | 「最近一轮复聊了谁、为谁停、为何跳过」 | 不放配置控件;home 只给小计 |
| **③ 单候选人状态层** | `candidate-detail.html` | 「这个人,助手替我顶到第几次、还顶不顶、为啥停」(**只读快照,截至上次寻源**) | 不放手动发消息按钮(已只读化);不放配置 |
| **④ 候选人列表筛选层(后置)** | `candidates.html` | 「哪批人近期联系过但没回(可能被复聊)」,支持批量挑出转人工 | 不显示逐条话术;不造「等待复聊」这类后端无对应语义的精确状态 |

**收敛原则落地:**
- 配置只在 plan,**绝不**在 candidate-detail 出现复聊旋钮。
- 「需要你人工跟进」(home 现有「等你跟进 5 人 / 2 人超过一天没回」)与「自动复聊循环指标」是**两个口径**,**并列两张卡**,文案区分清楚(§4)。

---

## 3. 配置层设计(plan 页)

### 3.1 字段与后端精确对齐

现有原型 `#rechatSwitch` / `#rechatRounds` / `#rechatDays`(plan.html)结构对,但选项/默认值与后端不一致,必须改:

| 控件 | 现状(原型) | 后端真相 | 改成 |
|---|---|---|---|
| `#rechatRounds`(最多连续复聊次数) | `1/2/3`,默认 **2** | `rechatConsecutiveOutboundLimit`,sanitize `[1,10]`,桌面端默认 **3** | 选项 `1/2/3/5`,**默认改 3**,与桌面端 `DEFAULT_RECHAT_CONSECUTIVE_OUTBOUND_LIMIT` 一致 |
| `#rechatDays`(扫描天数) | `3/7/14`,默认 7 | `rechatMaxScanDays`,sanitize `[1,30]`,默认 **7** | 保留 `3/7/14`,默认 7 ✅;加 `30` 放出上限 |
| `#rechatSwitch`(开关) | 默认 checked,无后端字段 | 无 `rechatEnabled`;映射为「是否创建 followup slot」 | **见 3.3,采用方案 A,首次开启即整对象 PATCH 默认值** |
| interactionTypes(求简历/换电话/换微信) | 未暴露(已补) | followup 级·**per-job**,白名单 `request_resume/exchange_phone/exchange_wechat`,默认 `['request_resume']` | **落 jobs「配置寻源」第 5 步「拿到人之后」多选(已做),非复聊卡**;文案按 §6 区分「沉默者只顶 / 回过的人才执行」 |

**写入路径(关键修正,逐条对齐 dispatcher;交互方式与天数/次数走不同 store):**
- **天数 / 次数**(`rechatMaxScanDays` / `rechatConsecutiveOutboundLimit`):经 `PATCH /api/jobs/:bossEncryptJobId/sourcing-customization` 写 **`jobs.sourcing_customization`** —— dispatcher followup 分支唯一从这读天数/次数(`:1855-1862`)。
- **交互方式**(`interactionTypes`,求简历/换电话/换微信):dispatcher **优先读该职位 slot metadata.interactionTypes**(`plan_slot_jobs.metadata`,buildSnapshotJobs 冻进 jobEntry,`:1846-1853`),回落 `jobs.sourcing_customization.interactionTypes`。toC 走「每职位配置寻源」,把它写进**该职位 followup slot job 的 metadata** 最直接;暂无 per-job slot 时,先写 `sourcing_customization` 作回落也能生效。
- 因 `sanitizeSourcingCustomization` 是**整对象重建**(`:541-564`):每次 PATCH `sourcing_customization` **必须带齐已有字段**(天数/次数/interactionTypes/recommend_filters 等),否则未带的键被抹掉。实现 = **先 GET 当前值,内存合并,再整对象 PATCH**。
- 以上对**每个选中的 active job** 各写一遍(dispatcher 按 jobId 逐岗位读)。

**不可配置、但要在文案里诚实交代的常量(不做控件):**
- 每日复聊上限 = **50**(`RECHAT_MAX_PER_DAY`),无覆盖入口 → 前端**改不了**,文案提一句。注意与首页进度环「打招呼/寻源每日上限 30」是**两个口径**,环分母**不含**复聊。
- 活跃时段默认 9:00-21:00 → 在 plan 路径下被**你设的寻源时段 slot 覆盖**(`:1867-1869`)。文案说「复聊和找人在同一个时间段里跑」,不单列 9-21。

### 3.2 ASCII 线框(plan 页 · 安全区第二张 safe-card)

```
┌─ 安全设置 ──────────────────────────────────────────────────┐
│  🛡  安全模式                                      [   ●——]  │
│      开启后助手更悠着点:打招呼放慢、每天上限降到 25 次。    │
│ ─────────────────────────────────────────────────────────── │
│  💬  自动复聊没回的人                              [——●  ]  │  ← #rechatSwitch(开=创建 followup slot)
│      聊过但一直没回的候选人,助手会在你设的天数内、按        │
│      同一条安全节奏自动再顶几次;到次数上限就停,绝不刷屏。  │
│                                                              │
│      最多连续复聊  [ 3 ▾ ] 次后停    ← #rechatRounds(默认3)  │
│      复聊扫描范围  最近 [ 7 ▾ ] 天内没回的 ← #rechatDays(默7)│
│                                                              │
│      ⓘ 复聊和找人在你设的同一时间段里跑,每天最多 50 条。    │
│        对方回过你之后,会自动帮你要简历;还没回的人只先      │  ← 诚实交代 hasCandidateEngagement 门槛
│        礼貌顶一下,不打扰。不占用上面的「每天找人」额度。    │  ← 诚实交代 50 vs 30 两口径
└──────────────────────────────────────────────────────────────┘
```

### 3.3 开关语义 —— 采用方案 A,但**显式承认是结构性改造**

后端无 `rechatEnabled`,dispatcher followup 分支也不读它。开关唯一诚实的实现是**方案 A:开关 = 是否存在 followup slot**。

- 开 → 在 greeting slot 之外**额外创建/维护一个 `slotType:'followup'` 的 slot**(复用同一时段 start/end_minute、同一批 jobs),复聊才被调度;天数/次数/interactionTypes 仍写在**这些 jobs 的 `sourcing_customization`**(§3.1),不写 followup slot metadata。
- 关 → **DELETE 这个 followup slot**,复聊真的不跑。

**⚠ 工作量诚实重估(修正初稿低估):** 当前 `wirePlanSave/collectPlanSlotPayload` 是**单 slot 单 slotId 模型**(toc-api.js:2302/2350,只构造一个 payload、只跟踪一个 slotId、只 POST/PUT,无 DELETE)。方案 A**不是「额外产出一行」**,而是要给 toC 写入层加**第二条完整的 slot 生命周期**:
  - 开关从关→开:`POST /api/plans/me/slots`(slotType:'followup'),**记第二个 `followupSlotId`**;
  - 开关从开→关:`DELETE` 该 followup slot,清掉 `followupSlotId`;
  - 时段/jobs/天数变更:**两个 slot 都要 PUT 同步**(greeting + followup 时段联动),且 followup 涉及的 jobs 还要重新整对象 PATCH `sourcing_customization`。
  - `upsertSlot` 后端确已支持 `slotType:'followup'`(模板端点已用),结构可行;但 toC 写入层的改造是**结构性的**,在 §8 单列为独立工作项。

**首次开启即写默认值(修正 minor):** 开关从关→开的那一刻,就把当前 UI 值(默认 3 次 / 7 天 / `['request_resume']`)**整对象 PATCH** 进每个 job 的 `sourcing_customization`,**不依赖用户拨动旋钮才触发写入**。否则 sanitize 不产生这些 key → dispatcher 回落常量(虽也是 3/7,但「UI 显示 3、实际未写入」会在用户改成 5 后才暴露不一致)。即「UI 默认 3」与「不写时回落 3」两条路径都得 3,且开启即落库。

---

## 4. 运行可见层(home + logs)

复聊事件流极丰富(`recordEvent`:`rechat_phase_started`/`rechat_queue_built`/`rechat_phase_completed`(processed/total/sent)/`rechat_consecutive_skip`/`rechat_filter_skipped`/`rechat_info_collected_skip`/`rechat_daily_limit_reached`/`rechat_skipped_off_hours`/`rechat_interactions_skipped_no_candidate_reply`/`candidate_evaluated`/`candidate_skipped`),足够还原全过程,**无需后端补任何事件**(可见性所需数据全在事件流里)。

### 4.1 home —— 只给「一眼安心」的小计,口径明确为「最近一轮 + 今日累计」

home 是默认落地页,放**一张复聊状态条**,与现有「等你跟进」KPI 卡**并列但口径分开**。

**口径定义(修正初稿模糊处):** 复聊随 followup slot 每次 tick 触发,「本轮」对用户模糊。因此:
- 主数字用**「今日累计」**:把今天所有 `rechat_phase_completed.sent` 跨 phase 加总(前端按当天 runId 聚合),用户心智是「今天替我顶了几个人」,稳定不跳变。
- 副行注明最近一轮时间,给「刚刚是不是动了」的即时感。
- **空态必须定义**(今天还没到复聊时段 / 还没跑过):见下方第三态,避免首页 0/空白被误判失灵。

```
┌─ 今日 ─────────────────────────────────────────────┐
│  打招呼  18 / 30        有回音  4        要了简历  2 │  ← 寻源口径(环分母=30,不含复聊)
└─────────────────────────────────────────────────────┘
┌─ 自动复聊(替你盯没回的人) ───────────────────────┐
│  今天替你顶了 6 人 · 3 人到上限已停 · 拿到简历 1   │  ← Σ rechat_phase_completed.sent(今日) + skip 计数
│  最近一轮 14:09 完成 · 下一轮在你设的时段内进行    │  ← 最近 phase 时间,口径=最近一轮
│                                       [看明细 →logs] │
└─────────────────────────────────────────────────────┘
┌─ 等你跟进 ─────────────────────────────────────────┐
│  5 人 · 其中 2 人超过一天没回    [去处理 →候选人]   │  ← 人工口径,保持现状不动
└─────────────────────────────────────────────────────┘
```

**三种态(home 复聊卡):**
- **跑过(今日有 phase):** 上图。「今天替你顶了 N 人」= Σ 今日 `rechat_phase_completed.sent`;「M 人到上限已停」= 今日 `rechat_consecutive_skip` 计数;「拿到简历」= `rechat_info_collected_skip` 计数。
- **开了但今天还没到时段 / 还没跑:** 「复聊已开 · 今天的复聊时段还没到(或还没开始),到点后助手会自动顶没回的人」(吸收 `rechat_skipped_off_hours` 语义)。避免 0/空白误判。
- **没开(无 followup slot):** 「复聊已关 · 想让助手替你盯没回的人,去寻源计划打开」—— **诚实暴露未在跑**,杜绝「以为在跑」。仅当方案 A 成立时此文案才真实。

### 4.2 logs —— 复聊作为一条独立 run,事件时间线落地 rechat_*

现状本机版 logs 连泛化跟进 run 都没渲染。新增**复聊类型 run**(复用已有 `type-follow` chip,CSS 已在):

```
运行记录                              [全部] [打招呼] [复聊●] [失败]
┌─ 复聊 · 今天 14:02–14:09 · 完成 ───────────────────────┐
│  扫了最近 7 天没回的人,复聊 6 / 队列 9 · 发出 6 条     │
│  ▸ 展开                                                 │
└─────────────────────────────────────────────────────────┘
   └ 展开后(事件时间线,逐条来自 rechat_* / candidate_evaluated):
     14:02  开始复聊 · 扫描 7 天 / 每天上限 50 / 连续上限 3   ← rechat_phase_started
     14:02  本轮排队 9 人:陈思远(昨天)、李娜(2天前)…     ← rechat_queue_built
     14:03  给 陈思远 发了第 2 条复聊「…岗位亮点…」          ← candidate_evaluated(replyText)
     14:03  陈思远回过你 → 顺手帮你要了简历                  ← request_resume 实际点了(engagement=true)
     14:04  顶了 王磊「…」· 他还没回过,先不催简历            ← rechat_interactions_skipped_no_candidate_reply
     14:05  跳过 周婷 · 已经拿到简历,不用再顶                ← rechat_info_collected_skip
     14:06  跳过 赵敏 · 已连续顶 3 次没回,到上限不再跟       ← rechat_consecutive_skip
     14:06  跳过 孙琳 · 这个岗位筛下来不太合适                ← rechat_filter_skipped
     14:09  本轮完成 · 复聊 6 / 队列 9 · 发出 6 条            ← rechat_phase_completed
```

- 每条用**人话**翻译,不暴露 `rechat_*` key。
- `candidate_evaluated.replyText` 直接展示「发了啥」—— 消解「乱发」焦虑的关键。
- **新增第 14:04 行(对应 backendMismatch 修正):** 当 `rechat_interactions_skipped_no_candidate_reply` 出现时,如实说「他还没回过,先不催简历」,让 logs 与「沉默者不要简历」的真实行为一致,而非笼统说「索要简历」。
- 复聊 run 与寻源(打招呼)run **分行分类型**,不混在一条 run 里。

---

## 5. 单候选人复聊状态(candidate-detail 只读快照)

详情已收敛为只读快照(d3fcf8e)。后端 `#processRechatThread` 在 run 事件 payload 里带了 `consecutiveOutbound`/`missingInfo`/停止原因 —— 但**这些只存在于 run 事件 payload,后端无候选人维度持久化表**。所以详情要展示「顶了几次 / 为啥停」,**不是读字段,而是按该候选人 `encryptUid` 反查其最近一条 rechat 事件并解析 payload**(`candidate_evaluated` / 各 `*_skip` 事件,键 = `runId+encryptUid`)。

**数据来源诚实重述(修正 major + backendMismatch):**
- 分子 X = 该候选人最近一条复聊事件 payload 里的 `consecutiveOutbound` —— 语义是**「当前从消息尾部反数的连续未回条数」**(`countConsecutiveOutbound :3999`),**对方一回就归零重置,不是历史总复聊次数**。文案必须按「当前连续顶 X 次没回」表达,不能说「累计复聊 X 次」。
- 分母 Y = 该 job 的 `sourcing_customization.rechatConsecutiveOutboundLimit`;**可能为 null → 回落常量 3**(展示时按回落值显示)。
- 停止原因严格映射后端 gate 事件:到上限(`rechat_consecutive_skip`)/ 已收齐(`rechat_info_collected_skip`)/ 筛选不符(`rechat_filter_skipped`)/ 已标不合适(C/D 筛选 `guard_status=unsuitable`)。
- **依赖前提:** 前端要按候选人反查事件,需要**「按 candidate(encryptUid)查最近 rechat 事件」的检索能力**。当前事件按 `runId+encryptUid` 落库,**没有 by-candidate 查询接口** → 这是一项**对后端的前置依赖**(见 §9)。在该接口就绪前,§5 状态条以**降级文案**呈现(见下「降级态」)。

**措辞基调:** 严守「快照不自动刷新」—— 所有复聊状态标注「截至上次寻源 · 本机快照不会自动刷新」,不假装实时。

### 5.1 状态条线框(替换 `#takeoverStatus` 单行静态文案)

```
┌─ 沟通记录 ───────────────────────────────────────────┐
│  …时间线气泡…                                         │
│  ┌──────────────────────────────────────────┐        │
│  │ 助手 · 复聊                       自动 🔁 │        │  ← 复聊气泡加 .auto-flag 复聊变体(🔁)
│  │ 您好,这个岗位还提供…(顶一下)             │        │     来自 candidate_evaluated.replyText
│  └──────────────────────────────────────────┘        │
│ ─────────────────────────────────────────────────────│
│  状态条(只读,标注"截至上次寻源");有 by-candidate   │
│  事件检索能力时显示精确态,否则显示降级态:            │  ← #takeoverStatus 升级
│                                                       │
│  ① 进行中(精确):                                   │
│   🔁 已连续顶 2 / 3 次他还没回 · 下次会在你设的       │
│      时段内继续(截至上次寻源,本机快照不刷新)       │  ← X=consecutiveOutbound, Y=limit(null→3)
│                                                       │
│  ② 已停·到上限:                                     │
│   ⏹ 已连续顶 3 次没回,按你的设置已停;要不要你        │
│      亲自跟一句?(截至上次寻源)                      │  ← rechat_consecutive_skip
│                                                       │
│  ③ 已停·已达成:                                     │
│   ✅ 对方回过、已拿到简历,复聊自动结束                │  ← rechat_info_collected_skip
│                                                       │
│  ④ 降级态(by-candidate 接口未就绪时):              │
│   🔁 助手会在复聊时段内替你顶没回的人;具体顶到第几    │
│      次,去「运行记录」看最近一轮复聊明细              │  ← 不编造数字,导流 logs(§4.2)
└───────────────────────────────────────────────────────┘
```

- **「下次复聊预计时间」不给精确时刻** —— 后端按队列扫描触发,无确定调度时刻;只说「在你设的时段内继续」,不编造「X 小时后」。
- 时间线复聊气泡复用 `.auto-flag`,加 🔁 变体,让用户区分「哪条是复聊发的」。

---

## 6. 文案口径表(全站统一)

| 场景 | 统一文案 | 禁止 / 注意 |
|---|---|---|
| 复聊总定义 | 「自动复聊没回的人」 | 不叫「再触达 / nudge / followup」 |
| 安全承诺 | 「按同一条安全节奏自动再顶几次;到次数上限就停,绝不刷屏骚扰」 | 与「安全模式」同叙事,同安全区 |
| 次数 | 「最多连续复聊 N 次后停」 | 默认 **3**(对齐桌面端常量),不写 2 |
| 天数 | 「复聊最近 N 天内没回的」 | 跳过当天,只复聊昨天起 |
| 每日上限 | 「每天最多 50 条」 | **不要**和「每天找人 30 次」混;明确「不占用找人额度」 |
| 活跃时段 | 「和找人在你设的同一时间段里跑」 | 不单列「9-21」(已被 slot 覆盖) |
| **要简历的两态(修正)** | 还没回的人:「先礼貌顶一下,不催简历」;**回过你之后**:「自动帮你要简历」 | **对应 `hasCandidateEngagement` 门槛:沉默者不点任何协议按钮。禁止笼统说「自动帮你要简历」让用户以为沉默者也被要** |
| 单候选人进度 | 「已连续顶 X / Y 次他还没回」 | **是「当前连续未回条数」,对方一回归零;禁止说「累计复聊 X 次」** |
| 关闭后 | 「复聊已关 · 助手不会再替你顶没回的人」 | 仅当方案 A(真停)成立时才这么说 |
| 会员额度 | 复聊**不引入**周额度数字 | 删掉原型写死的「每周100次/本周已用92」—— 本机版无周额度源 |
| 快照标注 | 「截至上次寻源 · 本机快照不会自动刷新」 | candidate-detail 所有复聊状态都带 |

**与既有口径的关系:** 「日上限 30」专指 plan 页打招呼/寻源;会员额度按周(个人中心);复聊「50/天」是第三个独立口径,**只在复聊卡和 home 复聊条出现,不进任何进度环分母**。

---

## 7. 后端参数 ↔ UI 控件映射表(已修正写入路径)

| UI 控件 / 显示 | 页面元素 | 后端字段 | 边界 / 默认 | 写入/读取路径 | 真伪 |
|---|---|---|---|---|---|
| 最多连续复聊次数 | `#rechatRounds` | `rechatConsecutiveOutboundLimit` | `[1,10]`,默认 3 | **`jobs.sourcing_customization`**(GET 合并后整对象 PATCH);dispatcher 从 `#getJobSourcingCustomization` 读(`:1859-1860`) | ✅ 真可配 |
| 复聊扫描范围 | `#rechatDays` | `rechatMaxScanDays` | `[1,30]`,默认 7 | 同上(`:1856-1857`) | ✅ 真可配 |
| 自动复聊开关 | `#rechatSwitch` | 无字段 → **映射为是否存在 followup slot** | — | 开=POST 创建 followup slot(记 `followupSlotId`);关=DELETE。**结构性改造,见 §8** | ⚠️ 需实现方案 A(非小改) |
| 交互方式(求简历/换电话/换微信) | jobs「配置寻源」第5步 `data-panel="E"` · `data-chip-group="actions"` | `interactionTypes` | followup 级·**per-job**,白名单3项,默认 `['request_resume']` | dispatcher **优先该职位 slot metadata.interactionTypes**(`:1846`),回落 `sourcing_customization` | ✅ 真可配·已落原型 |
| 每天最多 50 条 | plan 卡文案 ⓘ | `RECHAT_MAX_PER_DAY` | 常量 50,无覆盖入口 | — | ❌ 只读文案 |
| 同时段内跑 | plan 卡文案 ⓘ | `rechatActiveMinutesStart/End` | 默认 540/1260,**被 followup slot start/end_minute 覆盖** | followup slot 的 start/end_minute(跟随寻源时段)→ dispatcher `:1867-1869` | ◐ 派生,跟随寻源时段 |
| 沉默者不要简历 | plan 卡 + logs + 详情文案 | `hasCandidateEngagement` 门槛 | — | dispatcher 行为(`:1904-1922`),前端只如实描述 | ❌ 只读行为,文案对齐 |
| 拿到简历就停 | plan 卡 + 详情 ✅ | `rechatRequiredInfo`(派生自 interactionTypes,逻辑 all) | 默认 `['resume']` | — | ❌ 只读文案 |
| 今日累计复聊 N / 停 M | home 复聊条 | Σ `rechat_phase_completed.sent` / `rechat_consecutive_skip` | 今日聚合 | 读事件流(按当天 runId) | ✅ 真数据 |
| 复聊 run + 事件时间线 | logs(复用 `type-follow`) | 全套 `rechat_*` + `candidate_evaluated` | — | 读事件流 | ✅ 真数据 |
| 已连续顶 X/Y 次 + 停止原因 | candidate-detail `#takeoverStatus` | `consecutiveOutbound`(事件 payload)/ `*_skip` 事件 | X=当前连续未回条数;Y=该 job limit(null→3) | **按 encryptUid 反查最近 rechat 事件 payload(需 by-candidate 检索能力,见 §9)** | ◐ 真数据但**依赖后端新增检索接口** |

---

## 8. 落地优先级

### MVP(「可配置 + 可见 + 不失控」三件套缺一不可)

1. **【阻塞,最高优先】followup slot 生命周期 + 开关真停(§3.3 方案 A) —— 结构性改造,非小改。**
   - 给 toC 写入层从「单 slot 单 slotId」扩成**维护两个 slotId(greeting + followup)**:开关关→开 POST 创建 followup slot 并记 `followupSlotId`;开→关 DELETE;时段/jobs 变更时**两 slot 联动 PUT**。
   - **不做这一步,后面全是死代码** —— 当前 toC 只建 greeting slot,复聊永不被调度。这是整个特性的存在前提。
2. **plan 配置层写入对齐(§3.1) —— 三参数全走 `sourcing_customization`,不走 slot metadata。**
   - `#rechatRounds` 默认改 3、选项扩到含 5;`#rechatDays` 加 30;
   - 三项(天数/次数/interactionTypes)**GET 当前 sourcing_customization → 内存合并 → 整对象 PATCH**,对每个选中 active job 各写一次(防 sanitize 抹键);
   - **开关首次打开即写默认值**(3次/7天/request_resume),不依赖旋钮变更;
   - 删掉原型写死的周额度假数字;补 ⓘ 常量文案(50/天、同时段、回过才要简历)。
3. **candidate-detail 状态升级(§5):** `#takeoverStatus` 从静态文案改为状态条。**精确态依赖 §9 的 by-candidate 事件检索接口**;接口未就绪前先上**降级态④**(导流 logs,不编造数字)。数字语义按「当前连续未回 X/Y」,带「截至上次寻源」标注。
4. **home 复聊状态条(§4.1):** 「今天替你顶了 N 人 / M 人已停」卡,定义清楚「今日累计 + 最近一轮」口径与三种态(含「开了但未到时段」「没开」空态)。

### 第二批(可见性做厚)

5. **logs 复聊 run + rechat_* 事件时间线(§4.2):** 复用 `type-follow` chip,展开显示逐条 `replyText` 与跳过原因,**含「他还没回过、先不催简历」(`rechat_interactions_skipped_no_candidate_reply`)行**。
6. **candidate-detail 时间线复聊气泡标注(.auto-flag 🔁 变体)。**

### 后置(能力扩展,非信任必需)

7. **交互方式(求简历/换电话/换微信)已提前落 jobs 配置第5步(per-job):** 原列为后置,但经复核它是 followup 级核心配置、不是复聊次要参数,已做进 jobs「配置寻源 · 拿到人之后」多选;配套「只对回过你的人执行」文案(`hasCandidateEngagement` 门槛)已在该步 banner 落地。剩余:把多选值写进该职位 followup slot job metadata(见 §3.1 写入路径)。
8. **candidates.html 复聊生命周期分段(§2 第④层):** 仅做「近 N 天联系过但未回(可能被复聊)」这种**派生口径并标注非后端真实状态**,**不造「等待复聊」这种后端无对应确定语义的精确分类**(候选人只是恰好落在扫描窗口,要到 phase 跑时才知道)。批量转人工是 nice-to-have。

### 明确不做(后端做不到 / 违背收敛)

- 不做「每天 50 条」可调控件(常量无覆盖入口)。
- 不做精确「下次复聊在 X 小时后」(无确定调度时刻)。
- 不在 candidate-detail 放任何复聊配置或手动复聊按钮(详情已只读化)。
- 不把复聊条数算进首页今日进度环(分母是 greeting 的 30)。
- 不把天数/次数写进 slot metadata(dispatcher 不读,会静默失效)。
- 不向沉默者承诺「自动要简历」(被 `hasCandidateEngagement` 门槛拦截)。

---

## 9. 对后端的前置依赖与待决策项

逐项标注:是「设计可在现有后端落地」还是「需后端新增能力」。

| # | 事项 | 当前后端状态 | 设计需要的决策/能力 | 是否阻塞 MVP |
|---|---|---|---|---|
| **D1** | **followup slot 创建策略**(开关语义的唯一真出口) | `upsertSlot` 已支持 `slotType:'followup'`,但 toC 写入层是单 slot 模型 | **拍板方案 A**:开关 = 创建/删除 followup slot。前端需扩成双 slotId 生命周期。**无需新增后端字段**,但需确认 `DELETE /api/plans/me/slots/:id` 可用、且 followup 与 greeting 两 slot 并存时 dispatcher 调度无冲突 | **是**(不做则复聊永不调度) |
| **D2** | **`rechatEnabled` 开关字段** | 不存在;sanitize 不放行;dispatcher 不读 | **决策:不新增此字段**,改用 D1 的 slot 存在性表达开关(治本)。若产品坚持要「保留 slot 但暂停复聊」的第三态,才需后端新增 enabled 字段 —— 当前不建议 | 否(D1 已覆盖) |
| **D3** | **per-candidate 复聊状态来源** | 无候选人维度持久化表;`consecutiveOutbound`/停止原因只在 run 事件 payload(键 `runId+encryptUid`) | **需后端新增「按 candidate(encryptUid)查最近 rechat 事件」检索接口**(或一个聚合视图)。否则 candidate-detail 只能上降级态④ | 否(MVP 可先降级态;精确态待此接口) |
| **D4** | **写入清洗是整对象重建** | `sanitizeSourcingCustomization` 重建 out,非 merge(`:541-564`) | **无需改后端**,前端按「GET→合并→整对象 PATCH」规避;但需确认 `PATCH /api/jobs/:bossEncryptJobId/sourcing-customization` 接受三键齐发并幂等 | 是(写入层正确性前提) |
| **D5** | **每日 50 条上限是否需可配** | `RECHAT_MAX_PER_DAY` 常量,无覆盖入口 | **决策:不可配**,仅文案告知。如未来要做,需后端开放覆盖入口(本版不做) | 否 |
| **D6** | **沉默者 interactionTypes 行为** | `hasCandidateEngagement` 门槛:沉默者跳过所有协议按钮 | **无需改后端**,文案按 §6 两态表达即可。放出 interactionTypes UI(后置7)时此约束必须随 UI 一起说明 | 否 |
| **D7** | **home/logs 复聊指标数据** | 事件流已含全部所需(`rechat_*`+`candidate_evaluated`) | **无需新增后端**,前端按 runId/当天聚合即可 | 否(只读层,纯前端聚合) |

---

**给实现的一句话总纲:** 先打通「开关 → 维护 followup slot(双 slotId 生命周期)→ 复聊真被调度」这条命脉(D1,否则一切是死代码);天数/次数/interactionTypes 三参数**一律 GET-合并-整对象 PATCH 进 `jobs.sourcing_customization`**,**绝不写 slot metadata**(D4,否则旋钮静默失效);home/logs 的可见性纯靠前端聚合后端早已产出的 `rechat_*` 事件(D7,零后端改动);candidate-detail 精确「X/Y 次」依赖后端新增 by-candidate 事件检索(D3),未就绪前以降级态导流 logs,绝不编造数字;全程严守「沉默者只顶不催简历」(D6)与「当前连续未回条数 ≠ 历史总数」两条文案红线。
