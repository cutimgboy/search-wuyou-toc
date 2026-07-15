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

因此 `BossCdpClient` 改为 **run 级持久守卫连接 + dispatch 门控**(`inputGuard` 开关,默认开):
- 每个账号 runner 复用同一 `BossCdpClient`;target bind 后 acquire 一条持久连接并常驻
  `ignore=true`,直到 run isolation lease release,覆盖命令之间的等待/读操作;
- 每次自动化输入 dispatch 串行地 `false → dispatch → true`,仅短暂放行自动化动作;
- 普通非 run CLI 命令不会懒创建 guard,避免产生无人持有的禁手连接;
- runner/backend 进程崩溃时连接死亡,Chrome 自动复位(fail-open),不会滞留禁用态;
- guard 任一环节失败不阻断已有页面/UID fail-closed 守卫,但该层不计为有效 isolation。

## 已落地
- `BossCdpClient` input guard:`acquireInputGuard` / `_withInputGate` / `releaseInputGuards`;
  `verifyInputGuard`、`setIgnoreInputEvents` 仅保留诊断/孤儿恢复用途
- `boss-commands-core`: `verifyInputGuard` / `isBossChatConversationUrl` / `assertBossChatConversationPage`
- `downloadResumeAttachment` / `clickRequestResume` / `clickExchangeAction` / consent / 查看联系方式：入口和真实点击前 guard
- target bind 成功后才申请隔离，确保新 run 已有精确 session target
- `BossCliRunner.acquireBrowserWindowIsolation`：真实持有 CDP guard + 可选 native freeze;
  任一后续 acquire 失败回滚已持有层,任一 release 失败向上抛出
- Mac native no-op 不算有效隔离；CDP 守卫与 native 至少一层必须真实成功
- 正常 SIGTERM/SIGINT 先 abort + drain 活跃 run，让 launcher 释放禁手；启动 orphan-run 对账再按该 run 的账号/session 恢复 CDP + native 输入，恢复失败则**保留该 run 于 active 供下次重启重试**并打开 `automation_uncertain` hard gate(账号可知时)
- native bridge 冻结失败且解冻也失败 → 错误带 `rollbackError` 经 HTTP/client 透传到 launcher 硬门禁
- CLI：runner 内部以共享 client 调用 `acquire-input-guard` / `release-input-guards`；standalone
  acquire 会拒绝虚假 lease；`set-ignore-input-events` / `verify-input-guard` 保留诊断
- 测试：page-left fail-closed、点击前二次守卫、input guard 门控/复用/fail-open、isolation rollback/release、orphan 恢复失败保留 run + 重试终结

## 验证
```bash
node --test tests/boss-cli-runner.test.js tests/boss-browser-commands.test.js \
  tests/boss-cdp-client.test.js tests/toc-native-automation-bridge.test.js \
  tests/run-orchestrator.test.js tests/toc-automation-service-sqlite.test.js \
  tests/agent-service-sqlite.test.js
```
CDP 守卫用隔离真机 Chrome 的 runner 全链路探针实测确认：acquire 后外部点击被挡、自动化
跨命令 dispatch 落地、只读命令后 guard 仍有效、lease release 后外部点击恢复。


## 第二阶段(已落地)
- 简历附件 `downloaded` 由 SQLite trigger 在同一语句原子投影候选人状态；启动时回填历史分裂态
- startup 与普通 scheduler stale cleanup 都先恢复 orphan 的 CDP/native 输入；恢复失败保留 active run
- 简历补下载补偿队列(cherry-pick + 收敛)
- 电话/微信补采: `listContactRecoveryCandidates` + inbox_drain 收尾 `#runContactRecoveryPhase`
  - 以 job_candidate 级 `exchange_*_collected` action 为完成真源，people 值只用于免开浏览器补写
  - 按 candidate + contact type 持久退避，不设年龄硬截止；每轮最多 2 人
  - 打开会话后先严格同步消息，再落联系方式
  - 只补读/落本地库：禁止发消息、图片及外部推送，不重新点交换按钮
