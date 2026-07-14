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
   - 简历下载 / 求简历 / 换电话 / 换微信 前断言仍在 `/web/chat/index`
   - 离开会话页 fail-closed：`boss_chat_page_left:<purpose>`
3. **（后续）失败补偿**
   - received 未下载 / 已交换未落库 的跨 run 回访（未在本轮全部做完）

## 已落地
- `BossCdpClient.setIgnoreInputEvents`
- `boss-commands-core`: `setIgnoreInputEvents` / `isBossChatConversationUrl` / `assertBossChatConversationPage`
- `downloadResumeAttachment` / `clickRequestResume` / `clickExchangeAction` 入口 guard
- `BossCliRunner.acquireBrowserWindowIsolation`：CDP 禁手 + 可选 native freeze，release 时成对恢复
- CLI：`set-ignore-input-events --ignore true|false`
- 测试：page-left fail-closed + isolation lease 双层

## 验证
```bash
node --test tests/boss-cli-runner.test.js tests/boss-browser-commands.test.js
# 186 pass
```


## 第二阶段(已落地)
- 简历补下载补偿队列(cherry-pick + 收敛)
- 电话/微信补采: `listContactRecoveryCandidates` + inbox_drain 收尾 `#runContactRecoveryPhase`
  - 只补读已交换未落库的联系方式,不重新点交换按钮
  - 3 天窗口 + 每轮最多 2 人
