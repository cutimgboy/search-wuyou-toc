# 执行期浏览器保护 + 交换链路 page-guard

## 背景
2026-07-14 王超账号：张小军简历已识别为 `discovered`，但下载时报
`boss_resume_preview_button_not_found`，随后 `boss_chat_editor_not_found`。
同天现场该会话入口正常 → 瞬时页面态被冲掉 + 无跨 run 补下。

简历 / 电话 / 微信交换都依赖「当前打开的聊天会话页」，同一类风险。

## 本 worktree 目标
1. **执行期禁手**
   - 页级：`Input.setIgnoreInputEvents(true)`（Mac/Win 通用）
   - OS 级：保留现有 Win32 `EnableWindow(false)` lease
2. **交换前 page-guard**
   - 简历下载 / 求简历 / 换电话 / 换微信 / consent 前逐次断言仍在精确的 HTTPS BOSS `/web/chat/index`，且 active candidate UID 未变化
   - 离开会话页 fail-closed：`boss_chat_page_left:<purpose>`；会话切换 fail-closed：`boss_chat_thread_changed:<purpose>`
3. **失败补偿**
   - received 未下载 / 已交换未落库 的跨 run 持久化回访

## 执行期禁手：CDP session guard(实测语义,勿再退回短连接 set-ignore)
`Input.setIgnoreInputEvents` 是 **DevTools 会话作用域** 状态,设置它的连接一断开,Chrome
立即复位;且 ignore=true 会同时屏蔽所有连接的 CDP 合成输入(无同连接豁免)。实机探针证实:
- 短连接 `set(true)` 后关闭 → 状态随即复位,等于没设(旧实现的致命缺陷)。
- 保持连接持有 ignore=true → 外部/用户输入被挡,但自动化自己的 dispatch 也被挡。

因此 `BossCdpClient` 改为 **持久守卫连接 + dispatch 门控**(`inputGuard` 开关,默认开):
- 每 target 一条持久 CDP 连接常驻 ignore=true,挡住用户输入;
- 每次自动化输入 dispatch 串行地 `false → dispatch → true`,放行窗口毫秒级;
- CLI 是「每命令一进程」,守卫连接生命周期 = 单条命令执行期;命令收尾统一放开(ignore=false
  + 断连),进程崩溃则连接死亡由 Chrome 自动复位(fail-open),不滞留禁用态;
- 守卫任一环节失败不阻断自动化(页面守卫+补偿兜底后果),但必须可见(warn)。

## 已落地
- `BossCdpClient` input guard:`_withInputGate` / `verifyInputGuard` / `releaseInputGuards`;
  `setIgnoreInputEvents` 仅保留清残留/诊断用途
- `boss-commands-core`: `verifyInputGuard` / `isBossChatConversationUrl` / `assertBossChatConversationPage`
- `downloadResumeAttachment` / `clickRequestResume` / `clickExchangeAction` / consent / 查看联系方式：入口和真实点击前 guard
- target bind 成功后才申请隔离，确保新 run 已有精确 session target
- `BossCliRunner.acquireBrowserWindowIsolation`：CDP 守卫**能力验证**(在真实 target 上跑一次
  true→false 切换)+ 可选 native freeze;native 部分 acquire 失败立即回滚,native release 失败向上抛出
- Mac native no-op 不算有效隔离；CDP 守卫与 native 至少一层必须真实成功
- 正常 SIGTERM/SIGINT 先 abort + drain 活跃 run，让 launcher 释放禁手；启动 orphan-run 对账再按该 run 的账号/session 恢复 CDP + native 输入，恢复失败则**保留该 run 于 active 供下次重启重试**并打开 `automation_uncertain` hard gate(账号可知时)
- native bridge 冻结失败且解冻也失败 → 错误带 `rollbackError` 经 HTTP/client 透传到 launcher 硬门禁
- CLI：`set-ignore-input-events --ignore true|false`、`verify-input-guard`
- 测试：page-left fail-closed、点击前二次守卫、input guard 门控/复用/fail-open、isolation rollback/release、orphan 恢复失败保留 run + 重试终结

## 验证
```bash
node --test tests/boss-cli-runner.test.js tests/boss-browser-commands.test.js \
  tests/boss-cdp-client.test.js tests/toc-native-automation-bridge.test.js \
  tests/run-orchestrator.test.js tests/toc-automation-service-sqlite.test.js \
  tests/agent-service-sqlite.test.js
```
CDP 守卫「禁用户、放行自动化」用隔离真机 Chrome 集成探针实测确认(dispatch 落地 / 守卫期外部
点击被挡 / 释放后恢复)。


## 第二阶段(已落地)
- 简历补下载补偿队列(cherry-pick + 收敛)
- 电话/微信补采: `listContactRecoveryCandidates` + inbox_drain 收尾 `#runContactRecoveryPhase`
  - 以 job_candidate 级 `exchange_*_collected` action 为完成真源，people 值只用于免开浏览器补写
  - 按 candidate + contact type 持久退避，不设年龄硬截止；每轮最多 2 人
  - 打开会话后先严格同步消息，再落联系方式
  - 只补读/落本地库：禁止发消息、图片及外部推送，不重新点交换按钮
