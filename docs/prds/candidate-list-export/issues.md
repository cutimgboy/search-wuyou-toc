# 候选人导出数据 — Issue 清单 (V1)

Parent PRD: `v1.md`

---

## Issue 1: 单条候选人导出（最薄端到端通路）

**Type:** AFK
**Blocked by:** None - can start immediately

### What to build

打通候选人导出的最薄一刀：导出模式切换、单行勾选、点击「导出 .xlsx」→ 后端生成 .xlsx 流式返回 → 浏览器下载。

涵盖：

- 顶部 header 操作区在「下载简历」左侧新增「导出数据」按钮
- `state.candidateSelectionMode` 增加 `'export'` 取值；新增 `enterCandidateExportMode()` / `exitCandidateExportMode()` 仿照下载模式
- 两个模式互斥：进入导出模式时「下载简历」按钮 disabled + hover 提示「与当前模式互斥，请先退出」；反之亦然
- 候选人列表首列在导出模式下显示行 checkbox（与候选人名列共同 sticky-left），无 `isResumeDownloadable` 类的行级禁用
- 表格上方常驻 action row：`已勾选 N 条 · 清空 | 上限 5000 条/次 [导出 .xlsx]`
- `selectedCount === 0` 或 `> 5000` 时「导出 .xlsx」按钮 disabled（>5000 加 tooltip）
- 进入/退出导出模式均清空 `state.selectedCandidateIds`
- 后端新增路由 `POST /api/candidates/export`：body `{ids: number[]}`，服务端校验长度 1~5000、二次套用 HR 权限过滤、不可见 ID 静默忽略
- 新增运行时依赖 `exceljs`；抽出独立深模块「候选人 Excel 生成器」：输入 `(records, timezone)`，输出 .xlsx Buffer/Stream；列结构与列表页 1:1，admin 视图加 HR 列，空字段渲染为空字符串
- 响应 header：`Content-Type: application/vnd.openxmlformats-officedocument.spreadsheetml.sheet` + `Content-Disposition: attachment; filename="候选人列表_YYYYMMDD-HHmm.xlsx"`
- 点击「导出 .xlsx」期间按钮显示 loading 状态直到文件流到达，防双击

本片不做：thead 全选 / 全选筛选结果 / 跨 filter 提示。

### Acceptance criteria

- [ ] 候选人列表 header 操作区出现「导出数据」按钮，位于「下载简历」左侧
- [ ] 点击「导出数据」进入导出模式，按钮高亮（primary-soft 底色）；「下载简历」按钮 disabled 且 hover tooltip 提示互斥
- [ ] 反向验证：点击「下载简历」进入下载模式时，「导出数据」按钮 disabled 且互斥
- [ ] 导出模式下表格首列出现 checkbox，与候选人名列共同 sticky-left；普通浏览模式不出现
- [ ] 行 checkbox 可逐条勾选/取消；action row 中 N 实时更新
- [ ] action row 中「清空」一键清掉全部已选
- [ ] N=0 时「导出 .xlsx」disabled；N>5000 时 disabled 且 tooltip 提示上限
- [ ] 点击「导出 .xlsx」期间按钮显示 spinner，期间禁止再次点击
- [ ] 浏览器收到 .xlsx 文件，文件名形如 `候选人列表_20260520-1530.xlsx`
- [ ] .xlsx 在 Excel 与 WPS 中可直接打开、无导入对话框
- [ ] .xlsx 列结构与列表页可见列 1:1：候选人/当前岗位/年龄/最高学历/工作经验/期望城市/流程阶段/电话/微信/入库时间/最近互动时间/获得简历时间/索简历次数/风险标记/下一步来源/来源时段；admin 额外含 HR 列
- [ ] .xlsx 时间列用本地时区字符串，格式与列表页 `formatDateTime` 一致
- [ ] .xlsx 空字段渲染为空字符串（不写「-」）
- [ ] 进入/退出导出模式均清空 `state.selectedCandidateIds`
- [ ] 后端 `POST /api/candidates/export` 在 ids 为空数组时返 400
- [ ] 后端在 ids.length > 5000 时返 400，错误信息含上限值 5000
- [ ] 后端对传入 ids 套与列表页一致的 HR 权限过滤；HR A 传入 HR B 的候选人 ID 被静默忽略，不报错也不导出
- [ ] **不影响现有下载简历功能**：下载模式进入/退出 / checkbox 表现 / 「批量下载简历」逻辑全部回归无变化；所有现有下载相关测试通过

---

## Issue 2: thead 当前页全选 + 选中跨页保留

**Type:** AFK
**Blocked by:** Issue 1

### What to build

在导出模式下，thead 第一格的 checkbox 提供「当前页全选 / 取消」并支持三态显示；选中状态翻页保留。

涵盖：

- thead checkbox 三态：(1) 无勾 / (2) 半选（当前页可见行中部分已选）/ (3) 全选（当前页所有可见行均已选）
- 点击 thead checkbox：若当前页所有可见行已选 → 从 `selectedCandidateIds` 移除这些 ID；否则 → 把当前页所有可见 ID 并入 `selectedCandidateIds`（去重）
- 翻页时 `selectedCandidateIds` 不清空；翻回原页时已选行依然处于勾选态
- action row 的 N 显示「全部已选条数」（包括其他页已选）；不只是当前页

本片不做：跨 filter 持久 / inline-chip / 全选筛选结果。

### Acceptance criteria

- [ ] 导出模式下 thead 第一格出现 checkbox
- [ ] 当前页 0 条已选 → thead checkbox 无勾
- [ ] 当前页部分已选 → thead checkbox 显示半选（indeterminate）
- [ ] 当前页所有可见行已选 → thead checkbox 全勾
- [ ] 点击 thead checkbox（半选或无勾态）→ 当前页所有可见 ID 并入 selectedCandidateIds；点击（全勾态）→ 当前页所有可见 ID 从 selectedCandidateIds 移除
- [ ] 翻到第 2 页，第 1 页的勾选不丢；翻回第 1 页这些勾选依然存在
- [ ] action row 的 N 等于 selectedCandidateIds.size，跨页累计
- [ ] 翻页期间「导出 .xlsx」按钮的 disable 规则正确：仍按全局 N 判 0 / 5000
- [ ] **不影响现有下载简历功能**：下载模式 thead checkbox 现有"全选当前页（受 `isResumeDownloadable` 约束）"行为零回归

---

## Issue 3: 全选筛选结果 + 跨 filter 提示

**Type:** AFK
**Blocked by:** Issue 2

### What to build

当前页全选后浮出 inline-chip，提供「全选筛选结果 X 条」一键扩选；切换 filter 不清空选中；action row 显示「其中 M 条不在当前筛选内」提示。

涵盖：

- 后端新增 `GET /api/candidates/ids`：query 参数与 `GET /api/candidates` 完全一致；套同样 HR 权限过滤；响应 `{ids: number[], total: number}`；只 SELECT 候选人 ID，无 join、无分页
- 前端在导出模式下，**当前页全选且 `selectedCandidateIds.size < filteredTotal`** 时浮现 inline-chip：黄色底（warning-soft），文案「已选当前页 N 条 · [全选筛选结果 X 条]」
- 点击「全选筛选结果 X 条」：先弹 native confirm（仅 X >= 1000 时；< 1000 直接执行），确认后调用 `/api/candidates/ids` 拉 ID 列表，**追加并集合并**进 `selectedCandidateIds`，去重不替换
- 切换任一 filter（job/status/resume/phone/wechat/keyword/dateField/date）时不清空 `selectedCandidateIds`
- action row 跨 filter 提示：M = `selectedCandidateIds` 与「当前 filter 命中 ID 集合」的差集大小；M > 0 时显示「· 其中 M 条不在当前筛选内」；M = 0 时隐藏
- M 的计算需要拿到当前 filter 命中 ID 集合：可在 filter 变化或 loadCandidates 后预取一次 `/api/candidates/ids` 缓存在本地，避免每次 render 都重算
- 「全选筛选结果」按钮的 X 显示「filteredTotal」当前值；filter 切换后 X 同步更新
- 当 `selectedCandidateIds.size >= filteredTotal` 时 inline-chip 不再显示（用户已勾完，无需再提示）

### Acceptance criteria

- [ ] 后端 `GET /api/candidates/ids` 路由可用，参数透传与 listCandidates 一致
- [ ] 未登录用户请求 `/api/candidates/ids` 返 401
- [ ] HR A 与 HR B 请求 `/api/candidates/ids` 返回的 IDs 集合受 HR 权限过滤约束
- [ ] admin 请求 `/api/candidates/ids` 拿到全部可见 ID
- [ ] 不传 filter 时返回当前 HR 可见全部 ID
- [ ] 响应 ids 长度 = listCandidates 在 pageSize=∞ 下 items 长度
- [ ] 前端：导出模式下当前页全选 且 N < filteredTotal → inline-chip 浮现（黄底）
- [ ] 当前页未全选 → inline-chip 不显示
- [ ] `selectedCandidateIds.size >= filteredTotal` → inline-chip 不显示
- [ ] 「全选筛选结果」按钮文案显示当前 filter 命中总数（X）
- [ ] X >= 1000 时点击会先弹 confirm；取消则不执行；确认才扩选
- [ ] X < 1000 时点击直接执行，不弹 confirm
- [ ] 「全选筛选结果」执行后：调 `/api/candidates/ids` 拿 IDs，与已有 selectedCandidateIds 做并集去重；不替换、不丢失既有的跨 filter 已选
- [ ] 切换 filter（任一字段）后 selectedCandidateIds 不清空
- [ ] 切换 filter 后 action row 自动重算 M；M > 0 显示「· 其中 M 条不在当前筛选内」；M = 0 隐藏
- [ ] 切换 filter 后 inline-chip 浮现条件按新 filter 重新评估
- [ ] 跨 filter 勾选场景：在 filter A 下勾几个、切到 filter B 再勾几个，最终点导出能拿到两组合并的 .xlsx
- [ ] 「全选筛选结果」拉到的 IDs 数若与 selectedCandidateIds 合并后超过 5000，「导出 .xlsx」按钮 disabled
- [ ] **不影响现有下载简历功能**：下载模式不引入 inline-chip 与跨 filter 提示，行为与现状一致；所有现有下载相关测试通过
