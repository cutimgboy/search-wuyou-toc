# home 工作台形态落地可行性评估

## 1. 一句话总结论

**有条件能落地**:数据层约七成元素靠现有端点+纯 SQL 扩展即可(前后端首批约 9.5–11 人天,分两期交付),真正的硬前置只有三件——①窗口默认尺寸+断点体系(原型 1680 画布在现窗 1180 完全放不下,`electron-main.js:319-321`)、②report-stats 聚合面扩展、③`hydrateHome` 门控与单写手重写;另有两处行级但必修的正确性缺口——④打招呼计数口径分叉(report-stats.greeted 排除低置信、控停账本按全量行数,环/安全行/完成判定必须与账本同源,否则账本停跑时环停在 28/30)、⑤`/api/toc/accounts` 每拍逐账号串行 CDP 探活,不能进 5s 轮询(需降频或加免探测轻量变体);仅有的两处 ❌ 数据(详情权益分母 /200、复聊已读未读)按原型自带的降级纪律(「抓取落地前本行+本环整体隐藏」,home.html:389 区块注释)隐藏后**不构成上线阻塞**。多账号 rail 已在 main(merge `e94544b`,`toc-api.js:5504` `hydrateBossAccountRail`),项目记忆过期,**不是前置依赖**。

---

## 2. 元素级可行性矩阵

| UI 元素 | 数据可行性 | 后端缺口 | 前端工作 | 结论 |
|---|---|---|---|---|
| **壳层:多账号 rail** | ✅ 已在 main,动态注入(`toc-api.js:5504-5527`) | 无 | **不迁移**原型静态 rail;核对「公司·部门/N职位」两行是否补进 `renderBossAccountRail`;**切换账号后 hydrateHome 全量重入**(清场旧账号数据、取消在途轮询、竞态 token 防串) | **现在就能** |
| 壳层:account-scope chip(page-head) | ✅ `fetchBossAccounts` 现成 | 无 | 新写 hydration,与 rail 当前账号同源 | **现在就能** |
| 壳层:侧边栏职位/候选人计数(按 scope) | ✅ 现有 API 带 `X-Boss-Account-Id`(`toc-api.js:62-71`) | 无 | 计数 hydration | **现在就能** |
| 壳层:过期 banner | ✅ `plan.metadata.authBlock` 经 `/api/toc/accounts` 暴露(`toc.routes.js:277-288`) | 无 | 注入逻辑照搬,「重新登录」接扫码流程 | **现在就能** |
| ① autoRun 开关 + 立即寻源 + LLM 引导 | ✅ `/api/runtime-state/pause\|resume`、`/api/toc/source/run-once`、LLM settings 均现成 | 无 | 沿用旧版双绑定机制,换新 DOM id | **现在就能** |
| ① Agent 五态状态行 | ⚠️ paused/working/attention ✅ 三既有端点可拼(`runtime-state.routes.js:9-17`、`toc.routes.js:290-313`);**但 accounts 端点每次调用对每个账号串行 CDP 探活**(1.5s 超时/账号,`toc.routes.js:252,304`),不适合 5s 轮询;**resting/done ❌ 无端点**(tick 判定结果被吞,`bootstrap.js:172-179`;`plan_slot_runs` 无路由) | 新 `GET /api/toc/agent-status`,复用 `resolveCurrentSlot`(`helpers.js:106`)/`findActiveRun`/`getAuthBlock`(服务端做探活缓存);顺带或单独给 accounts 加免探测轻量变体,**小时级** | `deriveAgentState` 单笔写纪律照搬;降级版前端拼三端点+slot 自算——accounts 拍必须降频至 30–60s;done 近似(greeted≥allocation)受口径分叉污染系统性偏低,只作展示不作判定 | **降级版现在就能(accounts 降频);完整版补后端后能** |
| ① working「正在向谁打招呼」 | ✅ `runs/:id/events?afterId=` 增量轮询,payload 带 `candidateName`(`runs.routes.js:38-53`,专用索引 `toc-sqlite-schema.js:439-440`) | 无 | 5s 轮询接线(logs 页已有同款模式,`toc-api.js:8`) | **现在就能** |
| ①「下一轮 14:32」 | ⚠️ 后端 ticker 不暴露 nextRunAt(60s±jitter,`bootstrap.js:162-191`) | 可选:agent-status 里带 | 前端按 plan_slots 推算下个窗口,与工作时长环同读一份数据(互锁纪律 home.html:678-679) | **现在就能(推算口径)** |
| ② 外环·工作时长 | ✅ `/api/plans/me` slots+本地时钟(矩阵#11) | 无 | `renderWorkline` 照搬,保留 60s 重算 | **现在就能** |
| ② 中环·详情权益 x/200 | ❌ 分母:`boss_recruit_snapshots` 死表无写入方(矩阵#7) | BOSS 权益页抓取写入方,**天级**,依赖反爬评估 | 落地前整环+mmDetail 分母隐藏(原型注释自认目标态) | **阻塞 → 隐藏上线** |
| ② 内环·打招呼 used/cap | ⚠️ **分子口径分叉**:report-stats.greeted 排除 confidence='low'(`candidate-service.js:64` `coalesce(json_extract(ca.payload,'$.confidence'),'high')<>'low'`),而控停配额账本 `ledgerGreetCountForJob` 按全量行数计(`repository.js:311-315`,注释自认「计数口径与首页有意分叉」「宁停早勿超发」)——低置信招呼出现的当天,账本打满停跑时环显示 28/30 永远到不了 cap;分母=plans/me allocation 求和 ✅(矩阵#1) | stats 补账本口径 `usedLedger`(+可选 `target`),**行级** | `renderQuota` 唯一写手纪律原样落进 toc-api(home.html:619-621);P0 可先上 greeted 展示版,但「打满/逼近 cap」判定必须等账本口径 | **展示版现在就能;与控停一致的 cap 语义补后端后能(P1)** |
| ② 有效结果环(去重+互斥分桶) | ✅ SQL 可写:`people` 人级唯一(schema:149)+ case 分桶,复核已给骨架 | report-stats 扩字段(互斥三桶+去重总数),**行级~小时级** | `donutSvg` 照搬;分桶必须服务端做,前端不去重 | **补后端后能(P1)** |
| ② mmSeen 列表浏览/详情率 | ⚠️ cardsRead=细读口径带「约」(真曝光仅推 Portal,`portal-ingest-push-service.js:243`) | report-stats 扩 cardsRead/detailRead,**行级** | approx() 纪律照搬 | **补后端后能(P1,带约)** |
| ② mmRedDot 消红点拆解 | ⚠️ 无一等流水,candidate_sightings 近似;unknown/both 归不进两侧 | 扩字段 **行级**;去约需 `red_dot_cleared` 埋点 **小时级** | 文案容忍两侧之和<总数 | **补后端后能(带约);去约在 P2** |
| ② mmRechat 复聊 | ⚠️ 人数可出(auto:% 解析,脆);**已读/未读 sub ❌**(readStatus 已解析未持久化,`followup-loop-service.js:4084-4089`) | 人数 **行级**;readStatus 落库 **行级**+迁移;`rechat_sent` 一等埋点 **小时级** | sub 在 P2 前隐藏 | **主数补后端后能;sub 在 P2** |
| ② waiting 排队行 | ⚠️ unread_count 最新快照近似(矩阵#10) | 扩字段 **行级** | 0 隐藏纪律照搬 | **补后端后能(P1)** |
| ② #fresh 更新时间 | ✅ 前端取数时刻;后端口径需 `generatedAt` | 补 generatedAt,**行级** | 失败保持 hidden,不显假时间 | **现在就能;P1 切后端口径** |
| ③ Agent 小时时间线 | ⚠️ 三源 union SQL 可写(<50ms);**8 类中 6 类精确、2 类分不出**(真曝光、红点两侧拆解);复聊两色需 readStatus | 新 `GET /api/toc/report-timeline`,**小时级(半天)** | 118 tick 定宽魔数改弹性;两类合并/隐藏 | **补后端后能(P1,6–7 色版)** |
| ③ 三张 per-job 分布 | ✅ 打招呼=`ledgerGreetCountForJob` group-by 化(`repository.js:315-327`);线索=三支 union;详情⚠️仅主搜口径 | byJob 扩字段或新端点,**小时级** | 环心从 STATS/QUOTA 派生防双数(home.html:1028-1030) | **补后端后能(P1)** |
| ③ 执行计划侧栏(只读) | ✅ plans/me 基本齐:applicable_days/时段/allocation/position(schema:367)/mode 全有 | job_name 缺:后端补 join **行级**,或前端 join /api/jobs(plan 页已这么做,`toc-api.js:3982-4098`) | `renderWorkplan` 照搬 | **现在就能** |
| ③ 优先级拖拽排序 | ⚠️ position 字段存在,PATCH 接口待确认 | 疑似新增接口 | 首版降级为只读列表(原型本就未接 DnD) | **首版降级,后补** |
| ④ 安全行 | ⚠️ 纯前端派生自 QUOTA,零 API;**但被同一口径分叉污染**——QUOTA 分子若用 greeted 口径,阈值/打满告警在低置信日会「永远差几个」 | 无独立缺口(随内环共用 `usedLedger`) | 阈值逻辑留在 renderQuota 内,判定基于账本口径 | **展示现在就能;可靠阈值随 P1 口径对齐** |
| liveModal 动作时间线 | ✅ 同 working 数据链(runs/:id/events) | 无 | 打开时拉取+轮询;foot 只读 QUOTA | **现在就能** |
| 「显示浏览器」按钮(prod 增量) | ✅ `/api/toc/browser/window` 现成 | 无 | **迁移时必须保留**(原型没有此按钮) | **保留** |

---

## 3. 分期路线

### P0 — 现有数据+现有端点直接上(前端约 5.5–6.5 人天,后端 0)

清单:首页 HTML/内联样式搬运(剥 Google Fonts 外链 home.html:8-10、静态 rail、traffic 灯)、SVG 渲染函数移植、`hydrateHome` 重写(**必须换掉 `if(!$('#candList'))return` 门控**)、**账号切换(rail 点击)后的全量重入与清场**(取消在途轮询、竞态 token、旧账号数据清空——首页所有新取数按 scope 隔离后这是必做项)、autoRun/立即寻源/LLM 引导、五态降级版(三端点拼,**accounts 拍降频至 30–60s**,不与 5s 事件轮询同频)、「正在向谁」事件轮询、工作时长环、打招呼内环+安全行(**greeted 展示版;打满/阈值/done 判定禁用,待 P1 账本口径**)、执行计划侧栏只读版、liveModal、account-scope chip、过期 banner;窗口默认尺寸改 1440×860 + minWidth 1180 + 四档断点(980/1180/1440/1680);app.css 采 design 增量约 80 行(account-scope/sec-head/approx 等),保 prod 独有段。
估算依据:差距评估工作项 B(2.5–3 天)+C(0.5 天)+D(1–1.5 天)+E(1 天)+账号切换清场(0.5 天)。❌ 项按原型纪律隐藏(中环、mmRechat sub、时间线两色)。

### P1 — 纯 SQL 扩端点(后端 3–3.5 人天 + 前端接线 1 人天)

清单(全部行级~小时级,依据后端复核清单表):report-stats 扩字段(target/**usedLedger 账本口径分子**/phones/wechats/互斥分桶/cardsRead/detailRead/redDot 拆解/rechat 人数/waiting/generatedAt)、responded/needsFollowup 口径修正(现语义错:「今天新建且已回复」,`candidate-service.js:79-84`)、`GET /api/toc/report-timeline`(半天)、byJob 三视角分布、`GET /api/toc/agent-status` 五态完整版(服务端缓存探活,前端不再直连 accounts 拿在线态)、`/api/toc/accounts` 免探测轻量变体(行级,rail 高频刷新用)、plans/me 补 job_name。解锁:有效结果环、指标卡 2×2(带约)、小时时间线(6–7 色)、三分布卡、resting/done 精确态、**内环 cap 语义+安全行阈值+done 判定与控停账本同源**。仓库 1200 测试绿纪律含在估算内(工作项 A)。

### P2 — 新埋点(后端 2–3 人天)

readStatus 落库(一行透传 `followup-loop-service.js:4084-4089`,数据已解析在手 `boss-commands-chat.js:1352-1366`)→ 解锁复聊已读/未读 sub+时间线两色;`rechat_sent`/`red_dot_cleared` 一等埋点(替代 auto:% 字符串解析,`followup-loop-service.js:3848`)→ mmRedDot/mmRechat 去约;`list_card_viewed` 本地化(`source-loop-service.js:2533` push 处旁路写,注意最大表写放大)→ mmSeen 去约。估算依据:工作项 F(+2–3 天)。

### P3 — 大工程或产品决策(天级/待拍板)

BOSS 官方权益抓取写入方(详情分母 /200,依赖真机反爬评估,**天级**)→ 中环+mmDetail 分母解锁;跨账号汇总分支(`resolve-boss-account.js:12-30` 现强制单账号);拖拽排序 PATCH 接口;执行模式三态与后端 `metadata.greetPlan.mode` 语义对齐;SSE/推送通道——**明确不建议**(天级,收益低,轮询已够)。

**合计:首批可上线版本(P0+P1)约 9.5–11 人天;全量对齐原型(含 P2)约 11.5–14 人天;中环取决于 P3 反爬评估,无法承诺时间。**

---

## 4. 硬风险与决策点(需老板拍板)

1. **窗口选型(最硬)**:原型 1680 画布 vs 现窗 1180(主区净宽仅约 832px,双环卡就要 736+gap,**完全放不下**);且原型仅有 1080 一个断点,`dash-cols` 无任何断点,1180–1500 主力区间零适配。建议:默认 1440×860 + minWidth 提到 1180(**放弃 980**——工作台形态在 980 只能单列,与信息密度目标自相矛盾)+ 四档断点;13 寸 MacBook(逻辑 1440)workArea<1500 时首启 maximize;不引入 zoomFactor(会连坐其余 1180 页面)。**纵向同样未验证**:740→860 只解决了宽度推算,双环卡(200px 环)+小时时间线+指标 2×2 的整页高度预算尚无实测,需在 860 逻辑高及 workArea 更矮的实机上核验;兜底允许主区纵向滚动,禁止为塞高度压缩环径。
2. **多账号 rail**:已核实**在 main**(`e94544b`),非前置依赖,记忆过期。残余决策:首页所有新取数必须带 `X-Boss-Account-Id` 按 scope 隔离(并配套切换时的重入/清场时序,见 P0);rail 是否补「公司·部门/N 职位」两行展示。
3. **❌ 元素上线策略**:建议按原型自带降级纪律「隐藏上线」而非等后端——但**三环退化为双环**是设计层变化,需设计确认;禁止上假数(「约」纪律与 0 不带约照搬)。
4. **产品一致性**:工作台形态与其余 5 个 1180 消费级页面共存(运行时无冲突,viewport meta 被桌面 Chromium 忽略,但需在 1440 宽下对其余页面做一轮视觉回归);旧版「今日新候选人速览」「自动复聊小结」被原型删除——需产品确认舍弃;「显示浏览器」按钮为 prod 增量必须保留(有 Win 遮挡节流修复背景)。
5. **实时性架构**:轮询路线整体成立——纯 HTTP 轮询(现有 5s 节奏)+ afterId 增量事件可覆盖「秒级动作流+分钟级统计」,本地 SQLite 聚合均 ms 级,不建推送通道。**但有一个例外必须处理**:`/api/toc/accounts` 每次调用对每个账号**串行** `await probeBrowserOnline`(CDP `/json/version` 探活,1.5s 超时/账号,`toc.routes.js:252,304`)——多账号+浏览器离线时单拍延迟可达 N×1.5s,纳入 5s 轮询会既拖慢自身又放大探测流量。对策二选一(P0 先降频、P1 补正解):accounts 轮询降频至 30–60s;或加免探测轻量变体/由 agent-status 做服务端探活缓存。另两处新鲜度短板是真实存在的(见下)。
6. **打招呼双口径拍板**:greeted(排除低置信,对齐 BOSS 扣费)与账本(全量行数,控停用,「宁停早勿超发」)是**有意分叉**(`repository.js:311-315` 注释)。建议:凡与「停跑/配额」相关的 UI(内环 cap 逼近、安全行阈值、done 判定)一律用账本口径,统计指标卡保留 greeted 口径——两口径并存时环与卡片数字可能不同,展示方式需产品确认。

---

## 5. 诚实边界(实现后与 mock 的肉眼可见差异)

- **时间线颜色与形态**:8 色只能上 6–7 色(真曝光分不出、红点「我主动/候选人」拆不开、复聊两色 P2 前合并);mock 是种子随机的连续甘特色段,真实事件流会**稀疏、断续、成簇**;候选人来信的小时桶有漂移——watcher 5-12s 下近似真实,**停摆后补 drain 会把积压来信整批记到 drain 那一小时**(occurredAt 为同步时刻合成,`followup-loop-service.js:4073-4077`)。
- **低置信日的环观感(P1 口径对齐前)**:账本按全量行数控停、环分子排除低置信——当天出现低置信招呼时,账本打满已停跑而内环停在 28/30「永远差几个」;P0 的 done 降级判定(greeted≥allocation 求和)同样系统性误判「未完成」,故 P0 只展示不判定。
- **「约」值波动**:列表浏览(细读口径)、消红点(快照近似,两侧之和可小于总数)、复聊人数(字符串解析)、排队人数(最新快照)均为近似,日间会跳动,与 mock 的稳定数字观感不同。
- **attention 非秒级点亮**:run 内三处探测可靠(`source-loop-service.js:1686/1796/1869`),但 agent 空闲时 BOSS 弹验证**无常驻探测,分钟级滞后**——要等下一次 tick/run 撞上才发现;且降级版 accounts 拍降频到 30–60s 后,attention/过期 banner 的点亮节奏同为 30–60s 级(P1 agent-status 缓存探活后回到 5s 拍)。
- **「下一轮 14:32」的精确感是演示假象**:真实 ticker 是 60s±jitter,前端只能推算窗口级时间;done 降级版(P0)近似值受口径分叉污染且 warmup/quota-block 等细分 reason 拿不到,P1 后才精确。
- **中环缺席**:P3 抓取落地前页面是双环+缺一张指标分母,与参考稿三环观感不同。
- **详情分布仅主搜口径**:主投路径的详情浏览不计入 per-job 分布(resume_detail_read 仅主搜+滚读成功,`source-loop-service.js:1269`)。
- **1440 主力档下布局偏紧**:指标 2×2 每格约 165px(净宽约 1092),比 1680 设计稿明显局促;1920 外接才接近原型观感。

**关键文件**:原型 `/Users/coldxiangyu/work/百融云创/search-boss-toc/docs/design/toc/pages/home.html`;真实旧首页 `/Users/coldxiangyu/work/百融云创/search-boss-toc/public/toc-app/pages/home.html`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/public/toc-app/assets/toc-api.js`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/src/toc-app/electron-main.js`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/src/services/candidate-service.js`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/src/services/toc-automation/repository.js`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/src/routes/toc.routes.js`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/src/services/followup-loop-service.js`;`/Users/coldxiangyu/work/百融云创/search-boss-toc/src/bootstrap.js`。

---

## 附录 · BOSS 权益接口实测(2026-07-04,CDP 9225 真机)

实地连客户浏览器(Chrome/149,CDP 9225)抓聊天页/推荐页/找人页(manage_v2)三场景约 150 个 `/wapi/` 接口。**核心结论:BOSS web 端不以定量形式暴露每日详情/沟通配额**——原评估「中环 x/200 靠权益页抓取(反爬评估,天级)」需修正:不是反爬难度问题,是**数据根本不存在定量接口**。

**三类权益的真实获取方式**:
1. **VIP 定性状态 ✅ 可抓**:`/wapi/zpblock/vip/state` → `{vip:true, paid:true, hasBzb:true, vipF3Guide.guideDesc:"已被分配VIP账号", endDate:"2027.03.04到期", privilege.hasSeniorScreen:true}`。给的是「是不是VIP/什么等级/到期日/有无高级筛选权益」,**没有任何 x/N 余额数字**。
2. **可充值道具券 ✅ 可抓(但通常为 0)**:`/wapi/zpitem/web/boss/getItemConfig` → `{myItemCount:0}`;`/wapi/zpitem/web/userItem/myitem/defaultTab.json` → `zpData:0`。此 VIP 账号无道具券;有券账号这里给数量。
3. **每日详情/沟通配额 x/200 ❌ 无定量接口**:三场景 reload 后含配额关键字(剩余/已用/上限/额度/quota/remain/limit…)的接口数=**0**。名字可疑的 `geekListPower` 实为直播招聘开关(`show:0`)。**配额是否耗尽只能靠「点击查看/打招呼时是否弹 business-block 付费拦截框」定性判定**——这正是真实 App `boss-commands-recommend.js:374-436` 已在用的方式(`quotaExhausted` 靠弹框探测),反证「无干净定量接口」。

**对原型中环「详情权益 98/200」的影响**:分母 200 在真实 web 端**取不到权威值**。三个可行方向(需产品决策):
- (A)**隐藏中环**,三环退化为双环(工作时长+打招呼)——最干净,原型注释已自认目标态;
- (B)**改定性表达**:中环换成 VIP 状态环/到期提醒,或「今日是否触及上限」(靠拦截框事件 `boss_chat_quota_exhausted` 反推布尔),不给 x/N;
- (C)分子用本地 `resume_detail_read`(今日已查看详情数,✅ 可得)、分母**留空或写死行业经验值**并标注非官方——不推荐(伪精度)。
- `boss_recruit_snapshots.quotas` 死表即便要救活,写入方也只能塞 (A)/(B) 级的定性数据 + 道具余额,塞不进 x/200 定量。原 P3「BOSS 权益抓取(天级,依赖反爬)」应下调为「(A)/(B) 零后端成本、(C) 不做」。

---

## 附录修正(2026-07-04,同日晚 · CDP 9225 深挖后)

**上面附录的结论「BOSS 不以定量形式暴露每日配额」是错的,以此为准。**

客户截图证明:顶部导航「账号权益」hover 浮层(标题「全部账号权益使用量」)明确显示定量配额——**今日查看权益消耗 0(共100)、今日沟通权益消耗 0(共50)、在线竞招/集招职位 1(共2)**。

- **入口**:`.top-nav .nav-item` 文本「账号权益」,埋点 `ka="header_nav_rights"`,Vue hover 浮层组件(无 href)。
- **为什么第一版误判**:该浮层数据 **hover 时才懒加载**,不在聊天页/推荐页/找人页/用户中心任何首屏 reload 的接口里——只 reload 抓当然抓不到。
- **确切接口名未取到**:CDP 合成 hover 触发不了浮层(dispatchEvent 全序列 / Input.dispatchMouseEvent 真实坐标 / Page.bringToFront 夺焦点后重试均 NO_POPUP;判断为 `:hover` 伪类或 `isTrusted` 检查);盲猜 30+ 接口名全 404。取确切接口需:真实鼠标 hover(用户配合)或真实 App 用 `page.hover()`(真实指针激活 :hover)。

**对 P3 / 中环 x/200 的结论修正**:
- 原型中环「详情权益 x/200」→ 真实对应 **「今日查看权益 x/100」,数据能拿到**,不是产品性缺失,也不是死表无源。
- 内环打招呼 → 可对应「今日沟通权益 x/50」(与本地扣费账本口径需对齐,见正文 §4.6 双口径拍板)。
- 「在线竞招/集招职位 1/2」→ 对应原型的在线职位数(项目已有职位上下架功能)。
- **获取方式 = 真实 App 里 hover「账号权益」触发浮层接口**。真实 App 的 `boss-commands-*` 系列本就在浏览器里做真实手势(滚动/点击/CDP 真实滚轮),加一个「hover 账号权益 → 抓浮层接口 → 写 boss_recruit_snapshots.quotas」的采集动作**可行**,工作量 **小时级(找到接口+接采集)**,**不是原 P3 说的天级+反爬不确定**。
- 因此:**中环不必隐藏,可实现**;P3 的「BOSS 权益抓取」从「大工程/待反爬评估」下调为「P1-P2 级(定位 hover 接口后接采集)」。`boss_recruit_snapshots` 死表的写入方就是这个采集动作。
