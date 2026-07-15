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

## 已落地
- `BossCdpClient.setIgnoreInputEvents`
- `boss-commands-core`: `setIgnoreInputEvents` / `isBossChatConversationUrl` / `assertBossChatConversationPage`
- `downloadResumeAttachment` / `clickRequestResume` / `clickExchangeAction` / consent / 查看联系方式：入口和真实点击前 guard
- target bind 成功后才申请隔离，确保新 run 已有精确 session target
- `BossCliRunner.acquireBrowserWindowIsolation`：CDP 禁手 + 可选 native freeze；部分 acquire 失败立即回滚，release 失败向上抛出
- Mac native no-op 不算有效隔离；CDP 与 native 至少一层必须真实成功
- 正常 SIGTERM/SIGINT 先 abort + drain 活跃 run，让 launcher 释放禁手；启动 orphan-run 对账再按该 run 的账号/session 恢复 CDP + native 输入，失败则打开 `automation_uncertain` hard gate
- CLI：`set-ignore-input-events --ignore true|false`
- 测试：page-left fail-closed、点击前二次守卫、isolation rollback/release

## 验证
```bash
node --test tests/boss-cli-runner.test.js tests/boss-browser-commands.test.js
```


## 第二阶段(已落地)
- 简历补下载补偿队列(cherry-pick + 收敛)
- 电话/微信补采: `listContactRecoveryCandidates` + inbox_drain 收尾 `#runContactRecoveryPhase`
  - 以 job_candidate 级 `exchange_*_collected` action 为完成真源，people 值只用于免开浏览器补写
  - 按 candidate + contact type 持久退避，不设年龄硬截止；每轮最多 2 人
  - 打开会话后先严格同步消息，再落联系方式
  - 只补读/落本地库：禁止发消息、图片及外部推送，不重新点交换按钮
