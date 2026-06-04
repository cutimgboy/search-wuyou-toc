# 原型改动落地到真实本机版(public/toc-app)实施计划

> 由 5 领域只读分析 + 综合 workflow 产出(2026-06-04)。**本文是计划,尚未执行。**
> 目标:把原型 `docs/design/toc/`(含会员设计)+ 我们三笔改动(`1e76a4a` 个人中心收敛+对比表 / `139efb1` 订阅区收敛+额度口径 / `d3fcf8e` 详情只读+复聊)落地到真实本机版 `public/toc-app/`。

## 关键现实(动手前必读)

1. **本机版落后于原型**:`public/toc-app/` 还停在我们改动**之前**的旧结构(account 仍是 6 锚点带头像 summary-head),且被「本机版化」砍掉会员/价格。所以落地 = 既要补我们的改动,也要把本机版结构对齐到原型当前态。
2. **`toc-api.js` 保持原型布局、靠选择器注入真实数据**。改/删它引用的元素(`manualReply`/`confirmGreet`/`confirmAsk`/`manualSend`/`takeoverStatus`/`banner-warn`/`#quota*` 等)必须同步改 toc-api.js,否则 live app 崩。
3. **后端没有会员体系**:`/api/toc/status` 只回 bossAccount/runtime/settings/counts;`boss_recruit_snapshots.quotas` 是 BOSS 平台配额,非会员周额度。tier/周额度/订单/设备/支付全依赖**尚未就绪的「真实账号系统」**。
4. **复聊后端已就绪**:`followup-loop-service.js`(#processRechatThread)+ `migration 005`(最多连续复聊次数/复聊扫描天数)+ sanitize + PATCH 路由 + dispatcher 读取**全在**;唯一硬缺口=前端写入层 + **followup slot 创建策略**(当前 toC 只建 greeting slot,无 followup slot 则复聊永不被调度)。
5. **双份 app.css**:`public/toc-app/assets/app.css` 与原型那份是独立两份,需手工对齐,小心与 account.html 内联 `.compare` 覆盖样式打架。

## 风险分档执行(按"改坏 live 的代价"从低到高)

### 阶段 1 — 纯前端零数据风险(可立即独立上)`frontend-only`
- `public/toc-app/assets/app.css`:套 `1e76a4a` 的对比表对齐(`.compare{table-layout:fixed}` + colgroup 两列等宽 + `th/td{vertical-align:middle}` + `.col-pro line-height` + `.ic-yes/.ic-no{display:flex 居中}`(根因=全局 `svg{display:block}` 致勾左偏)+ `@media(max-width:1080){.acc-summary{display:none}}`)。
- `public/toc-app/pages/plan.html:399` field-hint 后补纯口径文案「这是每天的安全节奏上限;会员额度按周计、周一重置」(**不含动态数字 92**,本机版无周额度源)。**不要**引入 d3fcf8e 捆绑的 rechat 旋钮(那属阶段 5)。
- **验证**:真跑 app,对比表两列等宽/勾居中/≤1080 隐右栏;plan 滑块与安全开关行为不变。

### 阶段 2 — account 6→5 锚点重构 + 会员 UI 恢复(静态)+ 必配 toc-api host fallback `frontend+api`
- `account.html`:合并 `#account`+`#security`→「账号与安全」(danger-zone 移入),删 `#security` section/第六 tab/`scroll-margin` 选择器/内联 `sections` 数组的 `security`;tab + IntersectionObserver 补 `aria-current`。
- `account.html`:右栏 `.summary-head` 头像名片 → `.summary-cap` 小标题;usage-hero 强按钮 → `.upsell-link`;nolock 移对比表上方;用量 `text-2xl→text-xl`;补内联 `.summary-cap`/`.upsell-link` 样式、删 `.summary-head` 死样式。
- `account.html`(**王超拍板·静态过渡态**):恢复会员真实文案——usage-hero 方案名/有效期、planCompare 免费vs专业真值、planPrice ¥999/¥149+payQr+data-pay、nolock 去占位语、定价去营销化。
- `toc-api.js`:**必配**——`wireAccountCloudActionsUnavailable` 的 host fallback `$('#security')`(~2244)改 `$('#account')`/`.danger-zone`(否则换绑/移除设备提示 banner 落到 body 兜底位)。
- **验证**:account 只剩 5 tab、aria-current 正确;换绑/移除设备提示落在账号区内;data-pay/续费仍弹「接入真实账号系统后再开放」;`#tocUsageSummary` 注入仍正常。

### 阶段 3 — settings 恢复「订阅与授权」tab(静态移植)`frontend+api`
- `settings.html`:二级 nav 加 `stab-sub`;移植原型 `spanel-sub`(订阅一行 set-card + 授权校验卡 + 设备管理卡 + autorenew 开关,保留 139efb1 收敛形态:订阅一行只读 + 链 `account.html#membership`,不搬回续费 modal);移植 `#migrate-modal`。`activateTab` 自动接管、`hydrateSettings` 零交集,不改 live 注入。
- 全部假数据改「待接入真实账号系统」口径(删 2027-05-30/设备数/离线宽限/订单号);autorenew 默认 disabled。
- `toc-api.js`(推荐):`wireSettingsSubUnavailable` 拦 `#migrate-btn`/`#autorenew` 弹同款 banner。
- **验证**:出现「订阅与授权」tab 可切换;BOSS/LLM/数据计数注入正常;无硬编码假数据残留。

### 阶段 4 — candidate-detail 只读化(全栈)`full-stack`
- `candidate-service.js` `#getCandidateDetailSqlite` select(555-583)补 `jc.created_at`(PG 路径已有,表已有列无需 migration)。
- `candidate-detail.html`:删 greetBtn/askResumeBtn/manualReply/manualComposer/greetModal/resumeModal,noteToggle 升全宽「加备注」,保留 rejectModal/rejectBtn/confirmReject;联系方式 row 前加「数据采集」row(`#collectedAt`);act-ai-hint/takeoverStatus 改只读文案;内联 JS 删对应监听。
- `toc-api.js`:`hydrateCandidateDetail` 删 `wireCandidateDetailManualReplyUnavailable` 调用与函数;`renderCandidateDetailSummary`(1157,**高危:用 `.info-k` 中文子串匹配写值**)加「数据采集」行注入(`item.created_at`→N天前),key 不与「来源/联系方式」重叠、放进 forEach 同级 `.info-row`;`wireCandidateDetailManualActions` 改为 `wireCandidateDetailReject`:`#confirmReject` 真调 `PATCH /api/candidates/:id/guard-status {guardStatus:'do_not_contact'}`。
- **后端验证/修复**:`guard-status` 路由(app.js:2606)update 用 `now()`(2655),而 sqlite-pool 只译 `$N→?` **无 now() UDF**——toC SQLite 模式极可能抛错;实测若挂,改 `datetime('now')` 或注册 now() UDF。
- **验证**:详情页无打招呼/要简历/手动回复、加备注全宽、显示「本机于N天前抓取」、时间线/翻页/简历下载注入正常;标记不合适真写 `job_candidates.guard_status=do_not_contact` 无报错;控制台无死绑定报错。

### 阶段 5 — plan 自动复聊接线(全栈,最高风险)`full-stack`
- `plan.html`:从 `git show d3fcf8e` 取「自动复聊」safe-card 插到 `#safeSwitch` 卡后;`#rechatSwitch`(默认 on)/`#rechatRounds`(1/2/3,默认2→rechatConsecutiveOutboundLimit)/`#rechatDays`(3/7/14,默认7→rechatMaxScanDays),与后端 sanitize 边界(1-10/1-30)对齐。**绝不动** `#safeSwitch`/`#limitSlider`/`.day-chip` 的 id/class。
- `toc-api.js`:新增 `collectRechatConfig()`+`persistRechatConfig()`——**绝不塞进 greeting slot 的 metadata**(dispatcher 不读,静默失效);对每个活跃 job **先 GET 旧 `sourcing_customization` 合并 rechat 字段再 PATCH**(sanitize 是整对象替换,直写会抹掉 interactionTypes);接 `wirePlanSave`、hydrate 回填。
- **后端**:(若 off 须真停)`sanitizeSourcingCustomization`(806)放行 `rechatEnabled` 布尔 + dispatcher followup 分支(1845)读它 skip。**followup slot 创建策略**=本次最大不确定项,需决策(见下)。
- **验证**:改旋钮→toc-api 先 GET 后 PATCH 不丢 interactionTypes→落库正确→存在 followup slot→followup-loop 事件 `effectiveRechat*` 等于所设值;off 真停(若做);greeting slot 保存不受影响。

### 阶段 6 — 会员/周额度/订单/设备真实数值(被真实账号系统硬卡,仅占位)`backend-only`
- 账号系统就绪后:新增 `/api/toc/account` 或扩展 `/api/toc/status` 回 tier/weekly_quota/orders/devices;schema 新增 membership/subscription/orders 表 + migration;`hydrateAccount` 注入真实数值并按 ≤10% 阈值动态插预警 banner;`hydrateHome` 加 `#quotaWeek` 注脚(默认隐藏,**绝不回退 92/100 假数据**)。
- 可提前做(不依赖账号系统):修 `hydrateHome:417` `quotaCap` 从假的 `Math.max(30,greeted)` 改绑真实每日上限(取 `/api/plans/me` slot allocation 合计)。

## 待王超拍板的决策

1. **followup slot 创建策略**(阻塞复聊真生效):toC 是否随 greeting slot 自动建同窗 followup slot?当前只建 greeting slot,无 followup slot 复聊永不被调度。
2. **复聊「关」开关语义**:`#rechatSwitch=off` 只做 UI 视觉,还是必须真停复聊(需加 `rechatEnabled` 后端字段)?
3. **恢复的会员价格/周额度是否上线前必须置空**:本机版刻意「不预置假数据」,恢复 ¥999/92-100 是静态过渡态——真实账号系统就绪前是否对真实用户隐藏?
4. **account-meta / 侧边栏文案**:保持「本机版·本地数据」,还是先写静态「免费版·本周92/100」(引入假数据)?
5. **sourcing_customization 语义借用债**:该字段原是岗位级寻源定制,toC 复用承载账号级复聊偏好属语义借用(类似 recommend_filters 债)——接受还是后续 schema 分叉归位?
6. **加备注真接口**:`job_candidates.notes` 列已存在但无 PATCH notes 路由——本轮新增路由让加备注真生效,还是保留兜底提示?

## 最高风险(执行时盯死)
- 改坏 live `toc-api.js` 注入致真 app 崩:`renderCandidateDetailSummary` 中文子串匹配、`hydrateHome` quota 链需 null 检查不嵌主链。
- 删 `#security` → `toc-api.js:~2244` host fallback 必须同改。
- 复聊配置静默失效:勿塞 greeting slot metadata;sanitize 整对象替换须先 GET 合并。
- `guard-status` 路由 SQLite `now()` 不兼容,标记不合适真接线前必须实测。
- 无 followup slot 则复聊「设置已保存但从不生效」。
- 静态会员假数据 vs 本机版「不预置假数据」产品意图冲突。
