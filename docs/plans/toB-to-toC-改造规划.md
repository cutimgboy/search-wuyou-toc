# search-boss 寻源系统 toB → toC 改造规划

> 版本：v1.1　|　日期：2026-05-31　|　作者：产品架构（综合 8 维度分析）
> 适用范围：search-boss / 「寻源管理系统」从「企业多租户 Docker 交付」到「个人单机 App 交付」的完整改造
>
> **v1.1 变更**：据多智能体设计审查（原型 ⨯ 规划 ⨯ 现状代码三方对照，66 条经校验发现）订正——新增 §4.4「原型 ↔ 后端能力边界订正」；修正多处对现状代码的陈旧引用（`_ensureBossPage`、鉴权面计数、admin 路由数、`/api/runs`）；校准配额三层口径与 §8.1 伪代码；标注原型须订正的存储/价格文案。

---

## 一、执行摘要

### 现状

search-boss 是一套基于 Node.js + Express 5 的 BOSS 直聘寻源自动化系统，通过 Chrome DevTools (CDP) + 仓库内 boss-cli 驱动已登录 Chrome 完成寻源、打招呼、要简历、跟进、下载简历。当前为**企业多租户 SaaS 形态**：

- 五层租户链：`departments → users(system_admin/dept_admin/hr) → hr_accounts → boss_accounts → browser_instances`，业务表以 `hr_account_id` 为隔离键。
- 交付为 Docker Compose 离线包（`deliver.sh → pack.sh`，~800MB tar，含 Node 镜像 + Postgres 镜像），客户 IT 跑 `./install.sh setup` 部署。
- 企业网络隧道（tunnel-service / socks5-server）让多个办公地点共享统一出口 IP，规避异地登录风控。
- 商业化靠外部 license-server 发码激活 + 设备指纹绑定 + 在线升级（update-service）。
- 代码规模：`src/app.js` 4375 行、~100+ REST 路由；`public/app.js` 10313 行单文件 SPA；56 个 service 文件；migration 001–006。

### 为什么转 toC

企业采购链路长、单价高但客户少；个人猎头/个体 HR/小微招聘者是更大的长尾市场，决策链短（微信/支付宝即时付款）、可冲动购买。toC「下载一个 App → 登录自己的 BOSS 账号 → 在自己电脑跑自动寻源」是更自然、更像真人操作的形态，且天然消除了 toB 隧道方案要解决的异地登录风控问题。

### 目标形态

**单机桌面 App（推荐 Electron）**：双击 `.dmg` / `.exe` 安装，零前置依赖（内嵌 Postgres + 接管系统 Chrome），单用户、单 BOSS 账号、本机出口 IP 直连，App 内激活订阅，App 框架自带自动更新。

### 核心改造（四条主线）

| 主线 | 实质 | 工作量量级 |
|---|---|---|
| **多租户坍缩** | 删除 `departments / users / hr_accounts` 三表与全部 `/api/admin/*` 管理路由，业务表去掉 `hr_account_id` 隔离逻辑，认证降为本地 PIN/免登录 | 大 |
| **子系统删除** | 整体删除隧道（tunnel-service/tunnel-server/socks5-server）、portal-ingest/compute-use 推送、nanobot、旧 cron 调度（scheduler-service 双轨之一） | 中 |
| **App 化打包** | Electron 壳 + 内嵌 embedded-postgres + 接管系统 Chrome + electron-updater 替代 install.sh | 大 |
| **toC 体验重塑** | setup 向导重构为「连 Chrome → 扫码登录 BOSS → 同步职位 → 一键开跑」，前端从三套角色导航坍缩为单一视角 5 项导航，风控默认更保守 | 中-大 |

### 分期与风险

- **MVP（4–6 周）**：能装、能跑、能出候选人。Electron 壳 + embedded-postgres + 多租户应用层坍缩 + 隧道删除。
- **增强（3–4 周）**：onboarding 向导、设置页聚合、风控安全模式、自愈简化。
- **商业化（2–3 周）**：license-server 接自助支付、订阅心跳、自助解绑、签名公证。

**头号风险**：内嵌 Postgres 自动初始化（embedded-postgres）是工作量与不确定性最高的单点；建议**保留 Postgres、不迁 SQLite**（10+ JSONB 列 + `@>` 操作 + 全量 SQL 重写代价过大）。其次是封号合规（个人账号封禁极敏感，必须产品层兜底 + 免责前置），以及 `public/app.js` 单文件 10313 行的 UI 裁剪回归面。

---

## 二、toB vs toC 总览对比

| 维度 | toB 现状 | toC 目标 |
|---|---|---|
| 目标用户 | 企业 HR 团队、部门管理员、猎头公司 IT | 个人猎头、个体 HR、小微招聘者、兼职招募 |
| 技术能力 | 有 IT 对接人，会 Docker / 终端 | 零运维，「双击安装 → 登录 → 用」 |
| 交付形态 | Docker Compose 离线 tar（~800MB，两镜像） | 桌面 App 安装包 DMG/EXE（目标 <300MB） |
| 安装方式 | 解压 + `./install.sh setup` | 双击安装器 |
| 前置依赖 | Docker Desktop | 零前置（Postgres/Node 随包） |
| 账号体系 | departments→users(三角色)→hr_accounts→boss_accounts | 单用户，无部门/无 HR 管理，单 BOSS 账号 |
| 数据库 | Docker `postgres:16.13-alpine` 具名卷 | embedded-postgres，数据目录在 App userData |
| 浏览器 | 容器内 Chrome 或宿主 Chrome via CDP | 接管系统已装 Chrome（独立 user-data-dir） |
| 网络 | tunnel-service 共享出口 IP，fail-closed | 本机 IP 直连，无隧道 |
| 授权 | 外部 license-server 发码 + 人工审批 + 手填激活码 | 注册→下单即开通,服务端静默下发设备绑定 token(无激活码)+ 订阅心跳 |
| 多浏览器 | browser_instances 多实例并发 | 单实例（降级为配置） |
| 配额 | quota-service + 手动兜底（多 HR） | quota-service 保留，单账号，UI 显眼化 |
| UI | 三套角色导航（sys/dept/hr） | 单一视角，5 项导航 + 设置页 |
| 鉴权 | express-session + PgStore + bcrypt + captcha + IP 限速 | 监听 127.0.0.1 + 可选本地 PIN（MemoryStore） |
| 运维 | install.sh setup/backup/restore/upgrade/doctor | App 自带，用户无感知 |
| 更新 | install.sh update + Docker pull | electron-updater 增量自动更新 |
| 风控 | plan_slots 可配激进配额 | 默认保守 + 硬上限 + 安全模式 |
| 合规 | 合同转移部分责任 | 免责前置 + 产品层封号兜底 |
| 进程保活 | systemd / Docker restart | Electron 主进程 + 系统托盘 + 开机自启 |

---

## 三、产品定位与商业模式

### 3.1 用户画像差异（决定商业设计）

| 维度 | toB | toC |
|---|---|---|
| 付费决策链 | 企业采购审批、走对公、签合同、要发票 SLA | 个人自购、即时付款、冲动决策 |
| 付费意愿 | 年费 2–5 万可接受 | 心理价位 99–599 元/月，不接受 >2000 元/年买断 |
| 封禁敏感度 | 有专职运维兜底 | 封号即全损，极度敏感，直接退款差评 |
| 合规意识 | 合同转移责任 | 几乎无意识，封号第一反应「软件害的」 |

### 3.2 商业模式选型

**推荐：订阅制为主干 + 免费试用漏斗**（7 天 / 100 次打招呼）。

| 模式 | 适配度 | 结论 |
|---|---|---|
| 买断制（¥499–999 一次性） | 低 | 防盗版难、长期白嫖、无现金流 |
| **订阅制（¥149/月、¥999/年）** | **高** | **推荐**：持续现金流、可停服控风险 |
| 按量计费 | 中 | 与 BOSS 平台配额双重叠加，徒增困惑，不作主轴 |
| 免费+增值 | 中 | 适合冷启动期 |

定价锚点：月付 ¥149；年付 ¥999（折合 ¥83/月，主推转化）；≥3 账号回退 toB 私有报价。**订阅权益定义为「功能使用权」而非「次数」**——次数受 BOSS 平台配额支配（见第九章 quota-service），产品不应以打招呼次数计费。

> **原型订正**：`docs/design/toc/pages/settings.html` 订阅卡把续费价标为 ¥599，与此处锚点冲突——原型须统一为 **¥999/年（¥149/月）**。

### 3.3 激活模型：下单即开通 + 静默设备绑定（无激活码）

**核心决策：toC 删除「手动激活码」整个概念，改为「注册账号 → 下单 → 自动开通」。** 用户全程看不到激活码、看不到「在线激活服务器地址」——这些是 toB 企业采购的摩擦，toC 不要。

但**设备绑定不能一起删，只是藏到账号背后**。原因是这是个本地应用、数据和自动化全在用户机器上跑：如果只做「注册 + 登录 + 调 API 查权益」，一个 ¥149/月账号分享给 10 个朋友、10 台机器各跑各的，服务端**没有共享状态可察觉**——这不是防破解，是直接漏收入。设备指纹就是堵这个的。

新流程（复用现有 license 机器，只去掉手填激活码这一层）：

```
注册（手机号/微信）→ 微信/支付宝下单 → 服务端校验设备指纹后静默下发签名 token
→ 本地验签（可离线）→ 周期性 check-in 续期
```

现有 `src/services/license-service.js` 已具备全部底层能力，直接复用：设备指纹 `createFingerprintV2({ installId, machineId })`（`installId` 存 `data/license/install-id`，`machineId` 取 `/etc/machine-id` 或 `ioreg IOPlatformUUID`）、RSA 签名 token（含 `expiresAt`/`features[]`）、在线激活 `LicenseActivationClient.activate()`、本地离线验签 + 内存缓存（`CACHE_TTL_MS`）、bytenode `.jsc` 混淆。

| 措施 | 现有基础 | toC 改造 |
|---|---|---|
| 手动激活码输入 | 有 | **删除**：下单成功服务端自动下发 token，前端无激活码输入框 |
| 设备指纹绑定 | 已有 | 保留：1 订阅 ≤ 1–2 台活跃设备，**主要目的是防一号多机**而非防破解 |
| 自助换机迁移 | 已有吊销 | 小：加用户自助 `/transfer`，年内 2 次额度 |
| 在线开通 | 已有 activate() | 小：首启登录后自动拉取 entitlement |
| 离线宽限 | 部分（本地验签） | 中：每 24h 静默 check-in，累计 7 天离线宽限后降级为只读历史 |
| 代码混淆 | 已有（bytenode） | 无：打包继承 |

`maxHrAccounts` 在 toC 恒为 1，退化为「是否已开通」布尔判断，UI 隐藏席位/激活码相关提示。

**关于破解的老实话**：本地代码运行在用户机器上，任何 DRM 都必然可破，目标只是抬高门槛挡住 99% 不会逆向的普通用户。bytenode + 设备绑定 + 周期性 check-in 已足够，**不要在 DRM 上过度投入**，投入产出比很低。

### 3.4 license-server 取舍

**结论：license-server 架构适合 toC，无需替换为 Paddle/LemonSqueezy（避免数据出境合规风险），只需在其上加自助支付层。**

| 模块 | toC 处置 |
|---|---|
| `POST /api/license-server/activate` | 保留不变 |
| `POST /api/license-server/releases`（publish.sh 调用） | 保留，托管线上更新 |
| 手工发码控制台 | **替换**：接支付宝/微信支付 SDK，下单回调后自动下发设备绑定 token（不再发「码」、不再人工审批）；后台保留供退款/吊销/客服查询（中） |
| 账号/订阅存储（新增） | 新增：用户注册、订阅状态、设备绑定台账（替代原「按客户发码」台账）（中） |
| 吊销/封号接口 | 保留 + 加自助迁移（小） |
| 版本强制升级标记 `--mandatory` | 保留，推安全修复 |

### 3.5 合规与免责（P0 风险）

- **免责声明前置**：安装/激活首屏强制勾选「本工具辅助操作，不对账号违规封禁负责」（改 `public/setup.html`，小）。
- **操作频率个性化上限**：UI 暴露「每日最大打招呼次数」（默认保守 30–50/天），复用 `quota-service` 的 `setManualTotal` 逻辑（小）。
- **数据隐私**：候选人数据存本地 Postgres，不经供应商服务器；license-server 仅收注册手机号 + 订单号 + 设备指纹 hash，隐私政策中明确。

---

## 四、整体功能调整

### 4.1 功能去留总表

| 模块/功能 | 文件/路由/表 | toC 决策 | 说明 |
|---|---|---|---|
| 三大寻源 Loop | `source-loop-service.js`、`followup-loop-service.js`、`reconcile-loop-service.js` | **保留** | 产品核心，仅去 `hrAccountId` 多账号路由选择 |
| CDP 操作原语 | `boss-browser-commands.js`、`boss-cdp-client.js` | **保留** | 初始化简化为单实例 |
| 4 层筛选 | `jobs.recommend_filters/tag_filters/resume_keyword_filters/ai_filter_config`、`source-loop-*-filter.js`、`llm-evaluator.js` | **保留（后端需补写接口）** | 核心差异化，UI 可合并 B/C 入口。**后端当前只有 A 层 `PATCH /api/jobs/:id/recommend-filters`（app.js:1440）一个写接口；B/C/D 三层（tag/resume_keyword/ai_filter）无写入路由——原型把四层都画成可编辑 Tab 属超卖，详见 §4.4** |
| 简历下载/Excel 导出/预览 | `/api/candidates/bulk-resume-download`、`/api/candidates/export`、`excel-candidate-export.js`、`zip-builder.js` | **保留** | 导出去掉 `hr_name` 列 |
| 候选人生命周期 | `job_candidates.lifecycle_status/guard_status` | **保留** | — |
| 跟进图片 | `followup-image-service.js` | **保留** | — |
| Plan/Slot 编排 | `plan-service.js`、`plan-dispatcher-service.js`、`recruitment_plans/plan_slots/plan_slot_jobs/plan_slot_runs` | **保留+简化** | 单 Plan 单账号，去多账号并发锁；UI 简化为「工作时段 + 岗位 toggle」 |
| Agent 内部 API | `/api/agent/*`（8 条） | **保留** | boss-cli 回调协议，与多租户无关 |
| runtime-state 暂停/继续 | `/api/runtime-state/*`、`runtime-state-service.js` | **保留+简化** | 去 `hr_account_id` 参数 |
| 配额 | `quota-service.js`、`/api/quota/state`、`/api/quota/manual-total` | **保留** | UI 显眼化（见第九章） |
| 诊断 | `diagnostics-service.js`、`/api/admin/diagnostics/*` | **保留+简化** | 去 admin 前缀与多 HR 聚合，改「运行问题排查」 |
| License | `license-service.js`、`license-activation-client.js`、`/api/license/*` | **保留+简化** | 见第三章 |
| Setup 向导 | `public/setup.html`、`/api/setup/*` | **重构** | 见第八章 |
| 登录 | `public/login.html`、`/api/auth/login` | **简化** | 降为本地 PIN / 自动 session |
| 多 HR 总览 | `/api/admin/dashboard/hr-overview`、`renderAdminOverview()` | **删除** | 单用户首页已覆盖 |
| 多租户管理 | `/api/admin/departments`、`/api/admin/users`、`/api/admin/hr-accounts` | **删除** | 见 4.2 |
| 多浏览器管理 | `/api/admin/browser-instances/*`（11 条，经核实）、`browser-instance-manager.js` | **删除管理 UI/降级单实例** | 保留 `POST /api/browser/restart`（无 id） |
| 旧 cron 调度 | `scheduler-service.js`、`scheduled_jobs`、`/api/schedules/*`（5 条） | **删除** | Plan 单轨替代（需验证覆盖） |
| 隧道子系统 | tunnel-service/tunnel-server/socks5-server、`/tunnel/*`、`/api/admin/tunnels/*`、`tunnels` 表、`public/tunnel-setup.html` | **删除** | 见第九章 |
| 在线升级 | `update-service.js`、`/api/admin/system/upgrade/*`（4 条） | **删除** | electron-updater 替代 |
| 外部平台推送 | `portal-ingest-push-service.js`、`compute-use-push-service.js` | **删除** | 无对接平台 |
| Nanobot | `nanobot-runner.js`、`nanobot-execution-service.js` | **删除** | 实验功能，无 CLI |
| 确定性同步 | `deterministic-context-service.js`、`deterministic-job-sync-service.js` | **保留** | AI 召回依赖 |
| 执行导出 | `execution-export-service.js` | **保留** | — |

### 4.2 可整文件删除的后端模块清单（按删除安全性排序）

| 优先级 | 文件/路由组 | 删除原因 | 工作量 |
|---|---|---|---|
| P0 | `tunnel-service.js`、`tunnel-server.js`、`socks5-server.js`、`scripts/tunnel-client.js` | 隧道完全无用 | 小 |
| P0 | `/api/admin/tunnels/*`（约 10 条）、`/tunnel/*`（约 5 条） | 随隧道删 | 小 |
| P0 | `portal-ingest-push-service.js`、`compute-use-push-service.js` | 无对接平台 | 小 |
| P0 | `nanobot-runner.js`、`nanobot-execution-service.js` | 实验无 CLI | 小 |
| P0 | `update-service.js`、`/api/admin/system/upgrade/*`（4 条） | App 框架更新替代 | 小 |
| P1 | `scheduler-service.js`、`/api/schedules/*`（5 条） | Plan 单轨替代旧 cron | 中（需验证 Plan 完整覆盖） |
| P1 | `/api/admin/departments/*`、`/api/admin/users/*`、`/api/admin/hr-accounts/*`（共 14 条，经核实：departments 4 / users 6 / hr-accounts 4） | 多租户管理 | 中（需清理 auth 中间件） |
| P1 | `/api/admin/dashboard/hr-overview`、`renderAdminOverview()` | 多账号总览 | 小 |
| P2 | `plan-dispatcher-service.js` 内多账号并发锁逻辑 | 单账号精简 | 大（需细读） |
| P2 | `browser-instance-manager.js` 多实例逻辑 | 降级单实例 | 中 |
| P2 | `package.json` 中 `graphile-worker`（空依赖，全仓无 `makeWorker/addJob` 调用） | 纯清理 | 小 |

### 4.3 toC 新增能力清单

| 新增项 | 说明 | 工作量 |
|---|---|---|
| App 壳（Electron） | 打包 Node 后端 + 前端为桌面 App | 大 |
| 本地 Chrome 自动发现 | 系统路径找已装 Chrome，无需手填 CDP 端口 | 中 |
| 内嵌 Postgres 启停 | embedded-postgres，首次 initdb + 幂等 migration | 中 |
| 首次启动向导 | 连 Chrome + 扫码绑 BOSS + 同步职位 + 一键开跑 | 中 |
| App 内自动更新 | electron-updater 替代 update-service | 中 |
| 系统通知/托盘 | 寻源完成、简历收到、登录过期 OS 级通知 + 托盘 | 小 |
| 无账号本地鉴权 | 127.0.0.1 绑定 + 可选 PIN | 小 |
| 风控安全模式开关 | 注入更保守的延迟/上限参数 | 中 |

### 4.4 原型 ↔ 后端能力边界订正（P0，实现前必读）

原型在多处把「纸面 UI」当成现成能力来画，而第四、五章又把它们误标为「保留/微调/小」。下表是经代码核实的能力鸿沟，每项须在动工前二选一：**（降级）** 把 UI 改到现状真实能力，或 **（新增）** 正式列入 §4.3 并计工作量。否则落地时主操作会静默丢数据、或整块功能无法兑现。

| 原型呈现 | 后端现状（已核实） | 鸿沟 | 决策建议 |
|---|---|---|---|
| 候选人 AI **0–100 分 + 四维拆解** | `llm-evaluator.js:139/215` 仅产出 `tier:A/B/C` + `reason` + `facts{matchPoints,redFlags}`，存 `job_candidates.workflow_metadata` JSONB | 无数值分、无维度 | **降级**为 tier A/B/C 徽章 + reason + 命中点/红旗；若坚持数值分则改 prompt 输出维度分并新增类型化列（按 §4.3 新增计） |
| jobs **B/C/D 三层可编辑筛选 Tab** | 仅 A 层有写接口 `PATCH /api/jobs/:id/recommend-filters`（app.js:1440）；tag/resume_keyword/ai_filter 三层无写入路由 | 一个「保存筛选」按钮会静默丢弃 3/4 输入 | **新增**三层 PATCH 写接口（或扩展 recommend-filters 同时收三层），扩 `job-service` SET 子句；否则 B/C/D 退化为只读策略摘要 |
| home 右列 **智能建议（可点「应用」）** | 无任何后端落点，动作纯前端表演 | 整块无支撑 | **新增**（移入 §4.3），或 MVP 降级为可直接算的确定性提示（「N 个聊天超 24h 未跟进」从 `last_inbound_at` 算、「今日 0 简历岗位」从 `daily_job_stats` 算），每条标数据源 + 落点 API |
| 候选人详情 **结构化简历时间线 / 正文解析** | 简历下载仅返回原始 PDF 流；已结构化的是 BOSS 卡片画像 `profile_metadata` | 无简历正文结构化 | **降级**：预览改内嵌 PDF，或展示 `profile_metadata`（须标注是「BOSS 卡片画像」而非简历正文解析） |
| 详情「**查看完整号码**（扣曝光配额）」 | `phone` 本就明文存储，不存在「曝光配额」机制 | 虚构机制 | **删除**该机制文案（或正式新建曝光配额维度，不建议） |
| 设置页 **LLM 配置即时保存 + 测试连通** | 仅 setup 期写入，无更新路由、无连通性自检路由 | 无更新/测试端点 | **新增**单字段更新端点 + `resetLlmEvaluator` + 连通性自检端点（按 §4.3 新增计） |

> **同步影响数据模型**：AI 决策散在 `workflow_metadata` JSONB 未类型化，且 `agent-service.js:383` 的覆盖型 upsert 会让 followup/reconcile 清掉寻源期写入的 AI 决策——降级或新增评分时一并修（提类型化列 `ai_tier/ai_reason/ai_facts` 或独立 `candidate_evaluations` 表），并为无 decision 的候选人（discovered / 手动 / followup-only）补「尚无 AI 评估」空态。

---

## 五、前端页面与信息架构改造

### 5.1 现状：三套角色导航（`getNavItems()`，public/app.js）

| 角色 | 可见 `state.view` |
|---|---|
| `system_admin` | admin-org / admin-resources / admin-diagnostics / health |
| `dept_admin` | admin-overview / jobs / candidates / task-runs / admin-org / admin-diagnostics / health |
| `hr` | command / jobs / candidates / agent-schedule / automation / task-runs / health |

toC 把三套坍缩为**单一视角**：所有 `isAdmin()` / `isSysAdmin()` / `isDeptAdmin()` 条件分支删除，`getNavItems()` 简化为固定列表，`titleKeys` / `deptTitleKeys` 双套 i18n key 合并为单套。

### 5.2 toC 新导航结构

**侧边栏（5 项）：**

```
今日战报   (原 command，改名)
职位       (原 jobs)
候选人     (原 candidates)
寻源计划   (原 agent-schedule，合并旧 automation)
日志       (原 task-runs，改名)
```

**顶栏右上角图标（不进主导航）：**
- 设置（齿轮）→ 新增设置页：账号 / BOSS 账号绑定 / Chrome 连接 / LLM 配置 / License / 检查更新 / 数据目录
- 控制台（眼睛）→ 直接 `openHrLiveView()`，不跳视图

### 5.3 逐页改造决策

| 页面/视图 | 现函数/位置 | toC 决策 | 关键改造点 | 工作量 |
|---|---|---|---|---|
| `setup.html` | 5 步向导 | **重构为 6 步** | 环境检查（去隧道）→ 激活授权（独立步）→ 创建账号（去「管理员」字眼）→ 连 Chrome → 同步职位 → 一键开跑（见第八章） | 大 |
| `login.html` | email+密码+captcha | **简化** | 启动自动检测 session，过期才弹 overlay；captcha 保留但放宽阈值；去多语言浮窗 | 小 |
| `tunnel-setup.html` | 隧道引导 | **删除** | 随隧道整体裁掉 | 小 |
| `command` 今日战报 | `renderCommandCenter()` L3036 | **强化** | 保留 KPI 4 卡 / BOSS 数据面板；系统健康改「Chrome 连接状态」一行；BOSS 登录卡改「我的 BOSS 账号」；**新增「自动寻源 开/暂停」大开关**（调 `/api/runtime-state/pause/resume`）+「立即寻源一次」按钮。**注意:① 智能建议无后端支撑,按 §4.4 降级为确定性提示;② `POST /api/runs` 不存在——「立即寻源」真实路径是逐 job `POST /api/jobs/:id/tasks/:taskType/trigger`(app.js:2574),或新建聚合触发端点并入 §4.3(删 `/api/schedules` 后 `:id/trigger` 一并消失,须确认替代)** | 中 |
| `jobs` 职位 | `renderJobs()` L4992 | **微调 + 后端补接口** | 删「HR 账号」列、删 admin 只读分支；「同步职位」改「从 BOSS 同步」；偿还 `recommend_filters` JSONB 混装债务（迁 `tag_filters` 列）。**4 层筛选 Modal：A 层(`renderRecommendFiltersPanel()`)可直接保留;B/C/D 三层若要可编辑须先补写接口(§4.4),工作量从「小」上修** | 小→中 |
| `candidates` 候选人 | `renderCandidates()` L5106 | **微调** | 删 `isAdmin()` 跨 HR 分支；保留批量下载/导出/冷却倒计时。**LLM 评估区「AI 智能评分」须按 §4.4 降级为 tier A/B/C 徽章(后端无 0–100 分);列表分段命名对齐后端真实 `lifecycle_status` 枚举** | 小 |
| `candidate-detail` 候选人详情 | SPA 抽屉 → 新原型独立两栏页 | **新建/中** | 现状是 SPA 抽屉,新原型是独立两栏页,非 candidates 的「微调」可覆盖。AI 评分拆解 / 简历预览 / 「查看完整号码」均须按 §4.4 对齐后端;补无简历 / 无评分 / 时间线空 / 评分中·失败 等降级态 | 中 |
| `agent-schedule` 寻源计划 | `renderAgentSchedule()` L9266 | **升格+重命名** | 改名「自动寻源计划」；运行时状态 pill 保留；暂停/恢复提到首页；工作时段改「每天几点到几点」直观选择器；`pip_upserting` 中间态加文字说明；去「只读/查看」模式概念 | 中 |
| `automation` 旧调度 | `renderAutomation()` L6686 | **合并/下线** | 短期折叠进寻源计划「高级」区；长期随 `scheduler-service.js` 下线；`renderWorkConfigPanel()` 与 `renderAgentScheduleWorkHours()` 工作时段重叠，合并为一处 | 中 |
| `task-runs` 日志 | `renderTaskRuns()` L7465 | **重命名** | 改「寻源日志」；去 dept_admin 副标题；id 列改「第 N 次/时间戳」；保留事件流详情 | 小 |
| `health` → 设置 | `renderHealth()` L8372 | **重组** | License 卡/升级中心去 `isSysAdmin()` 守卫下放（升级改 App 原生）；API+DB 徽章合并「应用运行状态」+ Chrome 连接；删 Roadmap；**新增 BOSS 账号绑定 / LLM 配置 / 数据目录路径**。**原型订正:settings/onboarding 把本地库标为「SQLite/data.db」,须改为「内置 Postgres / pgdata 目录」(§7.2);LLM 配置的保存/测连通端点见 §4.4;订阅心跳/离线宽限/试用/过期/设备满等非 happy-path 态须补(阶段3)** | 中 |
| `admin-overview` | `renderAdminOverview()` L3274 | **删除** | 首页已覆盖个人 KPI；删 5s 轮询分支 | 小 |
| `admin-org` | `renderAdminOrg()` L3466 | **删除+替换** | 替为「账号设置」微页：改昵称/密码（`/api/auth/me`）+ 绑 BOSS 账号 | 小 |
| `admin-resources` | `renderAdminResources()` L3707 / `renderSysAdminBossAndBrowser()` L3582 | **拆分** | BOSS 账号表→「我的 BOSS 账号」1 条移设置页；浏览器实例表→「Chrome 连接」1 行；隧道表删除；CDP 端点藏「高级设置」默认 `localhost:9222`；保留「检测连接」「打开控制台」；BOSS auth 暂停改 Banner 警告 | 中 |
| `admin-diagnostics` | `renderAdminDiagnostics()` L7997 | **简化** | 改「运行问题排查」；保留错误类型分布 + 截图查看；删 `renderDiagnosticsHrImpact()` 与 HR 过滤；路由改用户维度（去 admin 前缀或后端按单账号过滤） | 小 |
| **新增：设置页** | — | **新增** | 聚合散落在 setup/health/admin-resources 的配置 | 中 |
| **新增：onboarding 流** | — | **新增** | 首次绑 BOSS 引导 Modal（见第八章） | 中 |

### 5.4 toC 首屏「今日战报」推荐布局

```
顶部大卡：[我的 BOSS 账号] 状态 + 自动寻源 [开/暂停] 大开关
KPI 4 格：今日浏览 / 被浏览 / 打招呼 / 收到简历
左列：BOSS 数据面板（聊天/简历/配额，配额接近用完时橙色 banner）
右列：智能建议（3 条）+「立即寻源一次」按钮
底部：Chrome 连接状态
```

---

## 六、数据模型与架构改造

### 6.1 多租户链条坍缩（与第四、五章一致）

现状五层链 `departments → users(三角色) → hr_accounts → boss_accounts → browser_instances`，业务表挂 `hr_account_id`（`src/app.js` 约 71 处 `hr_account_id` 引用，精确）。`src/middleware/auth.js` 的 `resolveHrScope()` 把角色映射为 `{scope:'all'}` / `{scope:'department'}` / `{scope:'self'}`。

> **鉴权面计数订正（原「27 处 resolveHrScope/requireRole」严重偏低）**：经核实，`src/app.js` 中 `resolveHrScope` 实际调用 **8 处**；角色守卫（`isAdminRole` / `isSystemAdmin` / 本地闭包 `requireSystemAdminUser`）约 **85 处**；`requireRole` 在 src/ 全库 **0 调用**，系 `src/app.js:7` 的死 import，坍缩时连同 `auth.js` 的定义可直接删。鉴权坍缩的真实工作面应按「约 85 处守卫 + 71 处 hr_account_id 过滤」重估，比原「27」锚点大约一个数量级——这是「大」工作量的真实来源。

| 层 | toC 处置 | 工作量 |
|---|---|---|
| departments | 删除（保留 1 条「默认」记录用于 FK，或彻底清 FK） | 小 |
| users（三角色） | 坍缩为本地单用户/PIN，无登录会话 | 大 |
| hr_accounts | 删除中间层，hr_account_id 外键删除或常量 1 | 大 |
| boss_accounts | 简化为单行（id 固定 1），内联 auth_state / pause_state / view_mode | 中 |
| browser_instances | 简化为单行，删 boss_account_id / tunnel_id | 小 |

### 6.2 表处置清单

**删除：** `departments`、`users`、`hr_accounts`、`hr_account_work_config`（合并到 system_config/boss_accounts）、`tunnels`、`boss_account_auth_state`（内联 boss_accounts.auth_state）、`boss_account_runtime_state`（内联 pause_state/view_mode）。

**简化为单行：** `boss_accounts`（删 hr_account_id，内联 auth/pause/view 字段，`primary key default 1`）、`browser_instances`（删 boss_account_id/tunnel_id，cdp_endpoint 默认 `localhost:9222`）。

**保留、删 hr_account_id：** `jobs`、`sourcing_runs`（保留 browser_instance_id 固定 1）、`job_candidates`、`boss_recruit_snapshots`（unique 退回 `(snapshot_date)`）、`recruitment_plans`（保留 boss_account_id 常量，删 hr_account_id）。`scheduled_jobs/scheduled_job_runs` 随旧 cron 下线一并删除（或保留 unique 退回 `(job_key, task_type)`）。

**保留不变：** `people`、`candidate_messages`、`candidate_actions`、`candidate_attachments`、`sourcing_run_events`、`daily_job_stats`、`plan_slots`、`plan_slot_jobs`、`plan_slot_runs`、`followup_image_sends`。`system_config` 保留并新增 `app_pin_hash` 键。

### 6.3 认证/会话替代

现状 `express-session + connect-pg-simple(PgStore)`（`src/app.js` 约 265 行）→ `users` 表 → bcrypt → `req.session.userId`，配 captcha + IP 限速。

**推荐方案（本地 PIN + 内存 session）：**
- Express 只 `app.listen(port, '127.0.0.1')`，操作系统作访问控制边界。
- session 改 `memorystore` / `cookie-session`，删 PgStore（`src/app.js:266` 改 1 处）。
- 首启引导设 4–6 位 PIN，哈希存 `system_config(key=app_pin_hash)`。
- `src/middleware/auth.js`：`authMiddleware` 改为校验 `authenticated===true`；删 `resolveHrScope/requireRole/isSystemAdmin/isAdminRole`。
- `src/services/auth-service.js`：删 `AuthService`，新增 `verifyPin(pin, pool)`。
- `/api/auth/login` 改 `/api/auth/unlock`（收 PIN）。
- captcha/IP 限速删除或默认禁用（localhost-only 无意义）。
- `isSetupComplete()` 检测从「是否有 system_admin」改为「是否已绑定 BOSS 账号」。

### 6.4 单机运行时改造

| 模块 | 文件 | toC 决策 | 改造要点 | 工作量 |
|---|---|---|---|---|
| Express App | `src/app.js` | 保留大幅裁剪 | 删多租户路由、简化鉴权、保留业务路由 | 大 |
| Server 入口 | `src/server.js` | 保留改造 | `app.listen` 绑 127.0.0.1；去 tunnelService 分支；`ensureBrowserInstances` 简化单实例 | 小 |
| Config | `src/config.js`、`src/runtime-env.js` | 保留改造 | 从 App userData 读 config（替代仓库根 `.env`/`REPO_ROOT`）；`DATABASE_URL`/`AGENT_TOKEN` 改首启自动生成；端口加 `findFreePort()` 避冲突 | 中 |
| ChromeLauncher | `src/services/chrome-launcher.js` | 保留基本不动 | `userDataDir/downloadDir` 默认指 `app.getPath('userData')` 子目录；`needsVirtualDisplay()` 已有平台判断（macOS/Win 跳过 Xvfb） | 小 |
| BrowserInstanceManager | `src/services/browser-instance-manager.js` | 保留简化 | `acquireRunner` 去 DB 查询改内存锁（并发保护仍有价值，防两 loop 抢 Chrome） | 小 |
| BrowserStartupPlan | `src/services/browser-startup-plan.js` | 保留 | 单实例自然退化，逻辑正确 | 无 |
| SchedulerService | `src/services/scheduler-service.js` | 保留简化（或随旧 cron 删） | 去 tunnelService 注入与 ready-check；去多 HR `_shouldDeferToPlan`；加 `stopTicker()` | 小 |
| PlanDispatcher | `src/services/plan-dispatcher-service.js` | 保留 | `hrConcurrency=1`；去多账号并发锁与 tunnel 注入 | 小-大 |
| 三大 Loop | source/followup/reconcile-loop-service.js | 保留 | 去 hrAccountId 路由；followup `maxThreads=1` 默认 | 小 |
| Session 存储 | `src/app.js:266` | 替换 MemoryStore | 删 PgStore | 小 |

**Graphile Worker**：`package.json` 声明 `graphile-worker:^0.16.6`，但全仓无 `makeWorker/addJob/WorkerUtils` 调用，是**空依赖**——直接从 `package.json` 删除，减少体积，零功能影响。实际调度是 `SchedulerService`（setInterval + jitter）+ `TaskLock`（内存）+ `PlanDispatcherService`。

**App 生命周期**：关闭时 Electron `before-quit` → SIGTERM → `schedulerService.stopTicker()` → `AbortController` 取消运行中 loop，Chrome 不强杀（保 session）。休眠：timer 冻结唤醒后继续，tick 幂等。断网：loop 内 CDP 超时 → 任务失败 → 下次 tick 重试。开机自启：`app.setLoginItemSettings({openAtLogin:true})`。后台静默：托盘图标，关窗只 hide。

### 6.5 数据迁移兼容

**toB 客户历史数据不需要迁移路径**——toC 是全新安装包，Postgres 从空库初始化。可保留 migration 框架（`scripts/setup-db.js` 已幂等）跑精简后的 001–006，或合并为一次性建库 SQL。

---

## 七、交付与打包方案

### 7.1 App 外壳选型

**推荐：Electron。** 后端 `src/server.js → src/app.js` 是纯 Node.js，Electron 主进程即 Node.js，可直接 `fork` 子进程运行 Express，**不改一行 Express 代码**；`electron-builder + electron-updater` 提供 Win NSIS / macOS DMG+公证 + 增量更新，正好替代 `update-service.js + install.sh update`。Tauri（Rust 壳 + Node sidecar 两套生命周期，成熟度低）和原生托盘壳（需两套原生代码）均不推荐。

### 7.2 三件套打包

**Node 后端**：`src/` 打进 ASAR，主进程 `fork('src/server.js')`。改造点：`DATABASE_URL` 从 `postgres:5432` 改 `127.0.0.1:5432`；`chrome-launcher.js` 探测宿主 Chrome；删 tunnel；多租户简化。bytenode 视代码保护需求可选保留。

**数据库（推荐保留 Postgres，不迁 SQLite）**：用 `@embedded-postgres`（内置平台二进制，~50–70MB），主进程启动时 `pg_ctl start`，数据目录放 `~/Library/Application Support/search-boss/pgdata/`（mac）/ `%APPDATA%\search-boss\pgdata\`（win），随后跑幂等 `scripts/setup-db.js`，再 fork server。

> **SQLite 迁移评估（不推荐首期）**：10+ JSONB 列（`recommend_filters/tag_filters/ai_filter_config/resume_keyword_filters/quotas/metrics` 等，001–006 均有）+ `@>` 包含操作 / `json_build_object` / `::jsonb` cast 散落各 SQL + `connect-pg-simple` + 全量 `pg` 查询 + 事务锁语义差异 + 全部 migration 重写。**代价大（4–8 周，高风险）**，应作为后期极致轻量优化单独立项。

**Chrome（探测系统 Chrome 二进制 + App 独立 profile + 没装则按需下载）**：这块现有 `chrome-launcher.js` 已基本现成，toC 改动量「小」。

要点（行号为现有代码）：

- **用系统已装 Chrome 的二进制，不是接管用户当前开着的 Chrome**：探测 `/Applications/Google Chrome.app/...`（`chrome-launcher.js:62`）/ `C:\Program Files\Google\Chrome\Application\chrome.exe`（`:63`），`spawn` 拉起新进程（`:474`）带 `--remote-debugging-port`（`:389`）。已运行的 Chrome 无法事后开调试端口，故必须由 App 拉起新进程。
- **独立 `--user-data-dir`**（`:390`，现默认 `~/.chrome-boss-profile` `:149`）→ toC 改指 `app.getPath('userData')/chrome-profile`。独立 profile 三个好处：① 不污染用户日常 Chrome；② 独立进程 = 用户日常 Chrome 与 App 的 Chrome 可**同时开**，不撞 SingletonLock；③ BOSS 扫码登录一次，登录态持久化在该 profile，不必每次重登。
- **headful 可见窗口**（桌面端不走 headless）：首次需用户扫码，且 headless 更易被风控识别；可用现有 live-view/截图能力把窗口嵌入界面或最小化后台运行。
- **注入 `process.env.BOSS_CDP_ENDPOINT`（127.0.0.1:9222）→ fork server**，`browser-instance-manager.js` CDP 连接逻辑不改。
- **Fallback：未装 Chrome 时首次按需下载 Chromium**（下到 userData，类似 Playwright），**不打包进 installer**（保 installer ~250MB），仅没 Chrome 的用户付一次下载成本。需配下载进度 UI + Chromium 二进制托管点。

> 风控加分：用用户真实安装的 Chrome（真实版本/字体/GPU）指纹最像真人；内置统一 Chromium 反而更易被批量识别——所以「探测系统 Chrome」不只是省体积，安全性也更好。

### 7.3 自动更新

| toB | toC |
|---|---|
| `update-service.js` spawn `install.sh update` → Docker pull | `electron-updater` 下载新 ASAR + 差量，重启完成 |
| `UPDATE_CHECK_URL` → 版本 manifest | `electron-builder` publish → S3/GitHub Releases/自建（含 license-server `/releases`） |

`update-service.js` 的 `parseUpdateManifest/compareVersions` 可保留供后端版本检查，但触发改 `autoUpdater.checkForUpdatesAndNotify()`。

### 7.4 跨平台、签名、体积

| 项 | macOS | Windows |
|---|---|---|
| 安装包 | DMG | NSIS .exe |
| 签名 | Developer ID + codesign | EV Code Signing（OV SmartScreen 评分低） |
| 公证 | `xcrun notarytool`（Gatekeeper 必需） | 无（SmartScreen 看签名信誉） |
| 预计体积 | ~250MB | ~280MB |

**SmartScreen 风险**：新 EXE 初期警告「未知发布者」，需 EV 证书（~3000–5000 CNY/年）或积累信誉。

### 7.5 推荐架构与构建产物

```
Electron 主进程 main.js:
  embedded-postgres.start → 等 ready → setup-db.js migration
  → 探测系统 Chrome（--remote-debugging-port=9222）
  → fork src/server.js（DATABASE_URL=localhost:5432, BOSS_CDP_ENDPOINT=localhost:9222）
  → 等 /health 就绪 → BrowserWindow.load(http://localhost:3000)
  → 系统托盘 + 开机自启 + electron-updater
渲染进程：加载现有 public/app.js（零改动 SPA）
内嵌资源：src/(ASAR) + public/(ASAR) + node_modules/(ASAR外,native addon) + postgres-bin/(ASAR外)
用户数据目录：pgdata/ + resumes/ + chrome-profile/ + license/
```

产物：`search-boss-Setup-1.0.0.exe`、`search-boss-1.0.0.dmg`、`latest.yml`/`latest-mac.yml`（updater manifest）、增量包。

---

## 八、入驻引导与使用流程

### 8.1 toC 首次启动端到端向导（6 步，替换现 5 步）

```
Step 1 · 环境检查      ← 复用，去隧道项，Chrome 检测下移
Step 2 · 登录 / 开通    ← 注册登录 + 下单即开通（无激活码）
Step 3 · 设置本机 PIN   ← 可选，锁本地 App（区别于 Step 2 云端账号）
Step 4 · 登录 BOSS 直聘 ← 新建，替换 tunnel-setup（最关键）
Step 5 · 同步你的职位   ← 新建，调 /api/jobs/sync
Step 6 · 开始自动寻源   ← 新建，触发默认计划
```

**Step 1**：保留「后台服务 `/health`」「数据库 `/api/setup/status`」「授权 `/api/license`」三项，去「隧道状态」，Chrome 检测移到 Step 4。`setupRequired===false` 时跳过。（小）

**Step 2（登录/开通，无激活码）**：改为「登录或注册账号」步——手机号/微信注册登录后，App 自动拉取 entitlement：已开通显示「已开通·到期 xxxx」直接跳过，未开通则内嵌「微信/支付宝下单」入口，支付成功服务端静默下发设备绑定 token。**删除激活码输入框与「在线激活服务器地址」字段**。复用 `POST /api/license/activate`（改为登录后自动调）、`GET /api/license/fingerprint`（下单时带设备指纹）。（中）

**Step 3（本机 PIN，区别于 Step 2 云端账号）**：Step 2 的账号是云端身份（计费/授权），Step 3 仅设一个 4–6 位本机 PIN 锁住本地 App（防同事乱点），哈希存 `system_config(app_pin_hash)`；可勾选「不设 PIN」跳过。复用原 create-admin 端点改造或新建 `/api/setup/set-pin`。（小）

**Step 4（核心，须新增 3 端点）**：复用 `chrome-launcher.js` 的 `_ensureBossPage()`（已能导航 zhipin.com，`chrome-launcher.js:637`；**私有方法，需导出或加公开包装后才能被 `/api/setup/boss-login/*` 端点直接调用**）和 `boss-auth-state-service.js` 的 `classify()`（URL 模式判登录态）。

```
POST /api/setup/boss-login/start   → 触发 _ensureBossPage()，已登录则返回 {alreadyLoggedIn:true}
GET  /api/setup/boss-login/status  → CDP 取 URL/title，classify() 判登录，提取 boss_login_name 写 boss_accounts+browser_instances，返回 {loggedIn, bossLoginName}
POST /api/setup/boss-login/finish  → 确认绑定（toC 下 hr_account 即 admin 自身；cdp_endpoint 固定 config.bossCdpEndpoint；tunnel_id=NULL）
```

前端：「打开 BOSS 登录页」大按钮 + 每 2s 轮询状态指示器 + 手机号确认框（DOM 提取失败时手填兜底）+「手动确认」跳过链接。（中，DOM 提取脆弱，必须有手填兜底）

**Step 5**：复用 `POST /api/jobs/sync`，展示职位列表，勾选「参与自动寻源」写 `plan_slot_jobs`；0 条时引导「先在 BOSS App 发布在招职位」。（小）

**Step 6（替换「完成」页）**：新增 `POST /api/setup/activate-sourcing`（事务幂等创建 plan + slot + slot_jobs）。默认模板：

```
recruitment_plans { boss_account_id, status:'active' }
plan_slots { slot_type:'greeting', start:'09:00', end:'18:00', days:[1-5] }
plan_slot_jobs ← Step 5 勾选职位，每条 allocation:<打招呼配额>  // 注:plan_slots 无 max_greetings 列,打招呼数靠 plan_slot_jobs.allocation 表达(migration 003)
jobs 4 层筛选默认全关（ai_filter_config.enabled:false），保证有初始产出
```

前端：策略摘要 +「现在开始」大按钮 +「高级设置→」链接 + 小字「约 5 分钟后可在候选人页看结果」。（中）

### 8.2 再登录（BOSS session 失效）引导

`boss-auth-state-service.js` 的 `markIfDetected()` 检测登录/验证页写 `auth_state`（`login_required`/`verifying`）触发 `'paused'` 事件，`source-loop-service.js` 停摆。toC 改造：App 监听 `'paused'` 推 OS 通知「BOSS 登录已过期，点击重新登录」+ 主界面顶部 banner；用户扫码后轮询 `/api/setup/boss-login/status` 检测成功，自动调 `clearByBossAccount()` 恢复。

### 8.3 失败引导与帮助触点（toC 无 IT 支持，须内联引导）

| 场景 | toC 引导 |
|---|---|
| Chrome 连接失败 | 「App 正在启动 Chrome，请稍等 5 秒…」+ 自动重试；持续失败「检查安全软件拦截，查看帮助→」 |
| BOSS 登录超时 | 90s 倒计时，「还没扫码？重新打开登录页」+ 微信客服二维码/邮件 |
| License 激活失败 | 「无法联网？联系获取离线授权文件 support@xxx」 |
| jobs/sync 返回 0 | 「没找到在招职位，请先在 BOSS App 发布职位再同步」 |
| 寻源停摆 | 顶部 banner「BOSS 登录已过期 [重新登录]」跳简化版 Step 4 |

### 8.4 首启结束时数据库目标状态

`departments` 1 行（默认）、`users` 1 行（或 PIN 替代）、`boss_accounts` 1 行（Step 4 填入）、`browser_instances` 1 行（cdp_endpoint 默认，tunnel_id=NULL）、`recruitment_plans` 1 行、`plan_slots` 1 行（greeting 工作日 09:00–18:00）、`plan_slot_jobs` N 行、`boss_account_auth_state` 0 行（正常无记录）。

---

## 九、自动化、风控与网络

### 9.1 隧道子系统整体删除

toB 隧道（`tunnel-service.js` + `tunnel-server.js` 的 WS `/tunnel/ws` + `socks5-server.js` 端口 18100–18199）是 fail-closed 设计，把远端浏览器 `*.zhipin.com` 流量经办公室 `tunnel-client.js` 引出统一出口 IP。**toC 用户本机直连，自己的网络出口就是真实用户 IP——隧道全部前提不成立。**

删除清单：服务文件 3 个 + `scripts/tunnel-client.js` + `public/tunnel-setup.html` + 路由 `/tunnel/*`（约 5 条）与 `/api/admin/tunnels/*`（约 10 条，均在 `if (services.tunnel)` 闸门块）+ `tunnels` 表 + `browser_instances.tunnel_id` 列 + `src/server.js` 的 `loadTunnelService()`/`buildProxyConfig()`/`reconcile()`/`attachTo()` + `ENABLE_TUNNEL_SUBSYSTEM` 配置 + scheduler 的 `tunnelService` 注入与 ready-check + `ws` 依赖（若无他用）。**风控影响正向**（消除 egress IP 与 Cookie 归属不一致风险）。工作量：中。

### 9.2 toC 默认更保守的风控参数

现有已落地措施保留：候选人间随机延迟（`source-loop-service.js` 500–1500ms）、跟进 thread 延迟（`followup-loop-service.js` 600–1800ms）、tick jitter（`scheduler-service.js` `computeNextTickDelayMs`，commit 1d9e901）、消红点 jitter（`plan-dispatcher-service.js`）、allocation ±15% 波动、Referer 注入（`boss-browser-commands.js` `deriveBossReferer()`，commit 214df4f）、去强制硬刷、工作时间窗口 9:00–21:00。

toC 建议默认值（注入构造函数）：

| 参数 | toB | toC 建议 |
|---|---|---|
| `candidateDelayMin/Max` | 500/1500ms | 1500/4000ms |
| `threadDelayMin/Max`（followup） | 600/1800ms | 1500/4500ms |
| 单次 run `targetCount` | 可配 | 硬上限 30/run |
| `tickIntervalMs` | 60s | 90s |
| `tickJitterMs` | 已引入 | ±30s |
| 每日打招呼上限（App 层硬阀） | 无 | 50/天（可调低） |

**安全模式开关**（App 偏好）：`candidateDelay 3000/8000ms`、每日上限 25、`tickInterval 120s`、时段 10:00–20:00。`consecutiveSkipsLimit=25`/`maxSkips=200` 是保护性退出，保留不变。

**配额三层口径（必须在 UI/规划统一，避免双写与自相矛盾）**：实际生效的打招呼上限 = 三者取最小——① **用户自设每日上限**（plan 页滑块，= 各 `plan_slot_jobs.allocation` 之和）；② **App 层硬阀 50/天**（封顶常量，安全模式 25）；③ **BOSS 平台单日配额** `quota.chat`（约 100，由 `quota-service` 同步）。UI 须把①②两条线分别标注，并点明「先撞到哪个停哪个」。

> **原型订正**：`plan.html` 滑块默认 30 可保留，但**封顶须从 80 收到 ≤50**（80 直接违反 App 硬阀 50）；安全模式落点改 **25**（而非 20）以对齐本节。两处「剩余次数」（原型 `7` 与 `3` 自相矛盾）须取**同一数据源**。

### 9.3 配额感知 quota-service 必须保留

BOSS 平台级每日主动沟通硬配额（`quota.chat`），超出触发风控。`quota-service.js` 的 `syncWithRetry()` 在 Greeting Slot 入口和末段补打前同步剩余配额存 `boss_recruit_snapshots.quotas`，`isManualActive()` 自动 sync 失败 3 次后由用户手填兜底。**toC 保留**（个人账号超配额代价远高于企业），`hrAccountId` 固定单值；UI 把配额余量显示在主界面显眼处，不足 20% 橙色 banner，耗尽自动停当日 sourcing。

### 9.4 单机自愈

保留：`BrowserHealthTracker`（退避 30s/60s/300s，最多 3 次）、`ChromeLauncher.ensureRunning()/restart()`、每 15s health check（改针对单实例，去 DB 遍历）、`bossAuthStateService` 崩溃清状态。简化：去 proxy drift 检测（无隧道 proxy 恒 null）；`permanently_offline` + 管理员手动 reset 改 App 本地通知 + 一键重试。

toC 特有：macOS/Windows 休眠后 Chrome 活但 CDP 断。`BossCdpClient.sendCommand`（已有 3 次重试 + 指数退避，`timeoutMs=15000`）之上，在 `boss_target_not_found` 错误时额外等 3s 重试一次再走 `browser_bind_failed`，避免休眠恢复期（Chrome 需 2–5s 重响应 CDP）误判整条 run 失败。工作量：小。

---

## 十、实施路线图

### 阶段 0 · 预备（约 0.5 周）

| 任务 | 改动 | 产出 |
|---|---|---|
| 建立 toC 构建分支与目标定义 | 新分支、`docs/plans` 本文档落地 | 改造基线 |
| 删空依赖与无关推送 | 删 `graphile-worker`（package.json）、`portal-ingest-push-service.js`、`compute-use-push-service.js`、`nanobot-*.js` 及 `src/server.js` 初始化引用 | 代码瘦身，零功能影响 |

### 阶段 1 · MVP：能装、能跑、能出候选人（约 4–6 周）

里程碑：**双击安装 → 扫码登录 BOSS → 一键开跑 → 候选人页出结果。**

| 任务 | 改哪些文件/模块 | 产出物 | 量级 |
|---|---|---|---|
| Electron 壳搭建 | 新增 `electron/main.js`（BrowserWindow/托盘/IPC/fork server） | 可启动 App 壳 | 中 |
| 内嵌 Postgres | `@embedded-postgres` 集成、复用 `scripts/setup-db.js` | App 启动自动起库 + 迁移 | 中 |
| Chrome 接管 | `chrome-launcher.js`（userDataDir/downloadDir 指 userData）、主进程探测 + 注入 `BOSS_CDP_ENDPOINT` | 自动连本机 Chrome | 小 |
| Config 改造 | `src/config.js`、`src/runtime-env.js`（从 userData 读、自动生成 AGENT_TOKEN、findFreePort） | 打包后可配置 | 中 |
| Server 入口改造 | `src/server.js`（绑 127.0.0.1、去 tunnel 分支、单实例 ensureBrowserInstances） | 单机常驻 | 小 |
| 隧道整体删除 | tunnel-service/server、socks5-server、tunnel-client.js、`/tunnel/*`、`/api/admin/tunnels/*`、`tunnels` 表、`tunnel-setup.html`、scheduler 注入 | 子系统清零 | 中 |
| 多租户应用层坍缩 | `src/app.js`（删 `/api/admin/departments|users|hr-accounts` 14 条；清 hr_account_id 过滤约 71 处 + 角色守卫约 85 处）、`src/middleware/auth.js`、`src/services/auth-service.js` | 单视角后端 | 大 |
| 鉴权简化 | `src/app.js:265`（MemoryStore 替 PgStore）、登录改 PIN/自动 session、captcha/限速禁用 | 本地鉴权 | 中 |
| schema 坍缩 migration | 新 migration：删 departments/users/hr_accounts/tunnels/auth_state/runtime_state 表，boss_accounts/browser_instances 单行内联，业务表去 hr_account_id | toC 精简 schema | 中 |
| 前端单视角化 | `public/app.js`（`getNavItems` 固定 5 项，删 isAdmin/isSysAdmin/isDeptAdmin 分支与 admin-* 渲染函数，i18n 单套 key） | 5 项导航 SPA | 大 |
| 旧 cron 下线 | 删 `scheduler-service.js` 旧轨 / `/api/schedules/*`（验证 Plan 覆盖后） | Plan 单轨 | 中 |

### 阶段 2 · 增强：体验与稳健（约 3–4 周）

里程碑：**完整 onboarding 向导 + 设置页 + 风控安全模式 + 自愈。**

| 任务 | 改哪些文件/模块 | 产出物 | 量级 |
|---|---|---|---|
| Setup 6 步向导 | `public/setup.html`、新增 `/api/setup/boss-login/{start,status,finish}`、`/api/setup/activate-sourcing` | 端到端首启向导 | 中 |
| BOSS 登录态轮询 | 复用 `chrome-launcher._ensureBossPage()`、`boss-auth-state-service.classify()` | 扫码自动绑定 | 中 |
| 设置页聚合 | `public/app.js` 新增设置页（账号/BOSS/Chrome/LLM/License/更新/数据目录），重组 `renderHealth()` | 统一设置入口 | 中 |
| 今日战报强化 | `renderCommandCenter()` 加自动寻源大开关 + 立即寻源按钮 + 配额显眼化 | toC 首页 | 中 |
| 寻源计划升格 | `renderAgentSchedule()` 重命名/简化工作时段选择器；automation 折叠 | 直观计划页 | 中 |
| 风控保守默认 + 安全模式 | source/followup/scheduler 构造默认值、`targetCount` clamp、安全模式开关 UI | 更安全的默认 | 中 |
| 自愈简化 | `server.js` health check 去 DB 遍历/proxy drift；CDP 休眠恢复延迟重试 | 单机自愈 | 小 |
| 失败引导内联 | setup/主界面错误文案 + 帮助触点 + i18n | 无 IT 也能自助 | 小 |
| 系统通知/托盘 | `electron/main.js` OS 通知（登录过期/寻源完成） | 后台可感知 | 小 |

### 阶段 3 · 商业化：付费闭环（约 2–3 周）

里程碑：**自助购买 → 激活 → 订阅心跳 → 自助解绑 → 签名公证发版。**

| 任务 | 改哪些文件/模块 | 产出物 | 量级 |
|---|---|---|---|
| license-server 接自助支付 | license-server 侧（注册/订阅存储 + 支付回调自动下发设备绑定 token，无激活码）、客户端登录+购买入口 | 注册下单即开通 | 中 |
| 订阅心跳 + 离线宽限 | `license-service.js`（24h check-in、7 天宽限降级只读）、前端激活 banner | 防盗版闭环 | 中 |
| 自助解绑迁移 | license-server `/transfer`、`license-activation-client.js` | 换机自助 | 小 |
| electron-updater | 替 `update-service.js`，`electron-builder` publish 配置 | 自动更新 | 中 |
| 免责声明前置 | `setup.html` 首屏强制勾选 + 每日上限默认保守 | 合规兜底 | 小 |
| 签名公证 CI | macOS notarytool / Windows EV 签名流水线 | 可分发安装包 | 中 |
| 获客落地 | 独立站 + 免费试用落地页（垂直社群/知乎小红书优先） | 上线 | — |

---

## 十一、风险与未决问题

| 风险/决策点 | 影响 | 建议 |
|---|---|---|
| **内嵌 Postgres 自动初始化** | 整个 toC 化工作量最大单点；`pg_ctl initdb/start`、数据目录权限、版本一致性 | **首期保留 Postgres 用 embedded-postgres**，不迁 SQLite；做好首次 initdb 失败的引导与重试 |
| **Postgres vs SQLite** | SQLite 迁移 4–8 周、高风险（10+ JSONB 列 + `@>` + 全量 SQL 重写 + connect-pg-simple 替换） | **不迁**；如需极致轻量/移动端再单独立项 |
| **封号合规** | 个人账号封禁极敏感，「软件害的」直接退款差评 | 免责前置（P0）+ 每日硬上限（P0）+ 时段锁（P0）+ 安全模式（P1）+ 连续风控自动暂停 24h（P2）；不承诺「绝不封号」 |
| **`public/app.js` 单文件 10313 行裁剪** | admin 与业务渲染混在同一组件树，回归面广 | 分模块按视图删除，先删整块 admin-* 渲染函数，再逐条核查 isAdmin 分支；保留快照/手测回归 |
| **app.js 71 处 hr_account_id + ~85 处角色守卫（resolveHrScope 仅 8 处调用）** | 过滤逻辑 inline 散落，无统一封装；原「27 处」锚点低估约一个数量级 | 逐路由核查；可先让 `resolveHrScope` 恒返回单账号过渡，再逐步删字段；`requireRole` 死 import 可直接删 |
| **BOSS 登录态 DOM 提取脆弱** | `boss_login_name` 提取依赖 BOSS 前端结构 | 必须有手填兜底；`classify()` 仅靠 URL 模式更稳 |
| **Plan 单轨是否完整覆盖旧 cron** | 删 scheduler-service 前需确认无功能缺口 | 阶段 1 末验证 Plan 覆盖全部 scheduled_jobs 用例再下线 |
| **一号多机分享（toC 主要漏收风险）** | 本地数据无共享冲突，账号极易被多人分享 | 保留设备指纹绑定，1 订阅 ≤ 1–2 设备 + 自助迁移；这是 toC 仍保留 license 机器（而非纯账号登录）的核心理由 |
| **安装包体积 <300MB** | embedded-postgres ~50–70MB + Electron ~80MB + 探测系统 Chrome（不打包 Chromium） | 不打包 Chromium；探测系统 Chrome，没装则首次按需下载 Chromium 到 userData；目标 250–280MB 可达 |
| **Windows SmartScreen** | 新 EXE 初期「未知发布者」告警，转化损失 | EV 证书（~3000–5000 CNY/年）或初期积累信誉 |
| **license-server 自助支付合规** | 引第三方境外 SaaS 鉴权有数据出境风险 | 用国内支付 SDK 自建支付层，复用现有 license-server，不引 Paddle/LemonSqueezy |
| **macOS/Windows 休眠 CDP 断连** | 误判整条 run 失败 | `boss_target_not_found` 延迟 3s 重试再降级 |
| **`recommend_filters` JSONB 混装债务** | B-side 与本地初筛字段混装，正确归宿是 `tag_filters` 列 | 借 toC schema 重整时一并偿还（见 MEMORY 记录） |
