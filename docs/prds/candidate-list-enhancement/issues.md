# 候选人列表增强 — Issue 清单 (V2)

Parent PRD: `v2.md`

---

## Issue 1: source-loop 写入 age 到 profile_metadata

**Type:** AFK
**Blocked by:** None - can start immediately
**Status:** Done (V1 已实现)

### What to build

source-loop 中候选人 upsert 时，将 `inspectRecommendList` 抓取到的 `candidate.age` 写入 `profile_metadata` jsonb。涉及 source-loop 两处 `upsertCandidate` 调用（L2 淘汰路径和正常打招呼路径），在 metadata 对象中新增 `age` 字段。不改库表结构，复用现有 jsonb 合并写入机制。

### Acceptance criteria

- [x] source-loop L2 淘汰路径的 `upsertCandidate` metadata 包含 `age: candidate.age`
- [x] source-loop 正常打招呼路径的 `upsertCandidate` metadata 包含 `age: candidate.age`
- [x] 新 upsert 的候选人 `profile_metadata` 中可查到 age 字段（有值时为字符串如"28岁"，卡片无年龄时为空字符串）
- [x] 不涉及数据库 migration
- [x] 不影响 followup-loop / reconcile-loop 路径

---

## Issue 2: 候选人列表 API：新增字段 + 多维日期筛选

**Type:** AFK
**Blocked by:** Issue 1

### What to build

`CandidateService.listCandidates` 的 SELECT 新增三个字段：`profile_metadata->>'age' as age`、`jc.created_at`、`jc.resume_received_at`。同时支持多维日期筛选：新增 `dateField` 参数（枚举：`created_at` / `last_activity` / `resume_received_at`，默认 `last_activity`），结合 `dateFrom` / `dateTo` 对所选日期字段进行范围过滤。API route 层透传三个参数。

### Acceptance criteria

- [ ] `GET /api/candidates` 响应 items 每条包含 `age`（string 或 null）、`created_at`（timestamptz）、`resume_received_at`（timestamptz 或 null）
- [ ] `dateField=last_activity`（或不传）时，dateFrom/dateTo 作用于 `coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at)`
- [ ] `dateField=created_at` 时，dateFrom/dateTo 作用于 `jc.created_at`
- [ ] `dateField=resume_received_at` 时，dateFrom/dateTo 作用于 `jc.resume_received_at`
- [ ] dateFrom 和 dateTo 可单独使用或组合使用
- [ ] 不传 dateField/dateFrom/dateTo 时行为与现有一致（无回归）
- [ ] count 查询与数据查询的 where 条件一致
- [ ] API route 正确透传 `dateField`、`dateFrom`、`dateTo` 三个 query 参数

---

## Issue 3: 候选人列表前端：新增 4 画像列 + 3 时间列

**Type:** AFK
**Blocked by:** Issue 2

### What to build

候选人列表表格做两处列变更：

1. 在"当前岗位"列之后、"流程阶段"列之前，插入 4 个画像列：年龄 → 最高学历 → 工作经验 → 期望城市。
2. 移除原单一"最近互动"列，替换为三个时间列：候选人入库时间 → 最近互动时间 → 获得简历时间，位于手机/微信列之后。

空值统一显示"-"。

### Acceptance criteria

- [ ] 表头新增 4 画像列，顺序为：年龄 → 最高学历 → 工作经验 → 期望城市
- [ ] 4 画像列位于"当前岗位"之后、"流程阶段"之前
- [ ] 年龄列取 `candidate.age`，原样显示（如"28岁""28-30岁"）
- [ ] 学历列取 `candidate.education`，经验列取 `candidate.experience`，城市列取 `candidate.city`
- [ ] 原"最近互动"单列移除，替换为三列：入库时间(`created_at`) → 最近互动(`last_activity_at`) → 获得简历(`resume_received_at`)
- [ ] 三时间列位于微信列之后、索简历次数列之前
- [ ] 以上所有字段为空/null/undefined 时显示"-"
- [ ] admin 视图和普通 HR 视图均展示新增列
- [ ] i18n 翻译键补全（中文 + 英文）

---

## Issue 4: 表格 sticky 首尾列 + nowrap 自适应布局

**Type:** AFK
**Blocked by:** Issue 3

### What to build

候选人列表表格采用自适应横滚布局：第一列（候选人）sticky left，最后一列（操作）sticky right，所有中间列 `white-space: nowrap` 不换行不截断，表格宽度由内容撑开自适应页面。

### Acceptance criteria

- [ ] 横向滚动时第一列（候选人名 + geekId）始终可见，固定在左侧
- [ ] 横向滚动时最后一列（操作按钮）始终可见，固定在右侧
- [ ] sticky 列有背景色和 box-shadow，滚动时不被中间列内容穿透
- [ ] 表头行的 sticky 列同样固定（z-index 高于 tbody sticky）
- [ ] 所有中间列 `white-space: nowrap`，数据不换行、不截断、不加省略号
- [ ] 表格宽度 `width: max-content; min-width: 100%`，内容撑开，窄屏横滚、宽屏铺满
- [ ] 在 1366px / 1440px / 1920px 宽度下均表现正常
- [ ] checkbox 列（批量下载模式）存在时，与第一列一起 sticky left
- [ ] hover 行时 sticky 列背景色同步变化

---

## Issue 5: 日期筛选行：类型下拉 + 快捷按钮组 + 自定义框

**Type:** AFK
**Blocked by:** Issue 2

### What to build

候选人列表筛选栏第二行新增多维日期筛选，替换 V1 的下拉模式。布局为平铺一行：`[日期类型▼] [今日] [近3天] [近7天] [开始日期] ~ [结束日期] [查询] [重置]`。日期类型下拉单选（候选人入库时间 / 最近互动时间 / 获得简历时间）。快捷按钮组为三个 toggle 按钮，选中态高亮。自定义日期框（开始 + 结束）始终可见。单向联动：快捷按钮 → 自动填充自定义框并立即查询；手动改自定义框 → 快捷按钮不同步，需点"查询"触发。

### Acceptance criteria

- [ ] 日期筛选位于现有筛选行下方，独立一行，用分隔线与上方分开
- [ ] 日期类型下拉：候选人入库时间 / 最近互动时间 / 获得简历时间，默认"最近互动时间"
- [ ] 快捷按钮组：今日 / 近 3 天 / 近 7 天，平铺按钮样式，选中态高亮
- [ ] 自定义日期框（开始日期 + 结束日期）始终可见，非条件展开
- [ ] 点击快捷按钮 → 自定义日期框自动填充对应日期范围 → 立即触发列表刷新
- [ ] 手动修改自定义日期框 → 快捷按钮选中态不变
- [ ] 手动修改后点"查询"按钮触发列表刷新
- [ ] "重置"按钮清空日期类型/快捷选中/自定义框，恢复默认
- [ ] 前端传 `dateField` + `dateFrom` + `dateTo` 给 API
- [ ] i18n 翻译键补全（中文 + 英文）

---

## Issue 6: 回归清理：移除 V1 日期筛选下拉实现

**Type:** AFK
**Blocked by:** Issue 5

### What to build

移除 V1 实现中被 Issue 5 替换的日期筛选代码：`datePreset` 状态字段、`updateCandidateDatePreset` 函数、`applyCandidateCustomDateRange` 函数、以及对应的下拉式 HTML 模板和 i18n 键（`dateAll`、`dateToday`、`date3d`、`date7d`、`date30d`、`dateCustom`、`dateFromLabel`、`dateToLabel`）。确认 Issue 5 的新实现覆盖了所有日期筛选场景后再清理。

### Acceptance criteria

- [ ] `state.candidateQuery` 中不再包含 `datePreset`
- [ ] `updateCandidateDatePreset` 和 `applyCandidateCustomDateRange` 函数已移除
- [ ] V1 下拉式日期 HTML 模板已移除
- [ ] 被替换的 i18n 键已清理（不影响 Issue 5 新增的键）
- [ ] 全量测试通过，无回归
