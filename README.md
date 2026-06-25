# Search BOSS ToC — 寻源助手桌面应用

这是从 `search-boss` 的 `toc-c-app-refactor` 分支拆出的独立 ToC 项目，面向本地桌面端交付。应用基于 Electron + Node.js / Express，使用 SQLite 作为本地数据源，并通过 BOSS CLI + Chrome DevTools 驱动已登录浏览器完成职位同步、候选人寻源、打招呼、跟进与数据导出等流程。

## 功能概述

- Electron 桌面应用入口（`src/toc-app/`）
- 本地 SQLite 数据存储与迁移
- 职位、计划、候选人、跟进与运行事件管理
- BOSS CLI 自动驱动本机 Chrome / BOSS 页面
- ToC 静态界面（`public/toc-app/`）
- macOS / Windows 打包配置（`electron-builder.toc.yml`）

## 技术栈

- **运行时**：Node.js
- **桌面端**：Electron
- **服务端**：Express 5
- **本地数据库**：SQLite（通过 `DATABASE_URL=sqlite:...`）
- **浏览器自动化**：BOSS CLI + Chrome DevTools
- **测试**：node:test + supertest

## 快速开始

```bash
npm install

# 启动 ToC 本地服务
npm run toc:server

# 另开终端启动 Electron
npm run toc:electron
```

默认开发配置会使用：

```bash
DATABASE_URL=sqlite:./data/search-boss-toc.sqlite
AGENT_TOKEN=toc-local-dev
BOSS_CDP_ENDPOINT=http://127.0.0.1:9223
BOSS_CLI_ENABLED=true
SOURCE_LOOP_ENABLED=true
```

## 常用命令

```bash
# 全量测试
npm test

# ToC 交付前检查
npm run toc:preflight

# macOS / 当前平台目录打包
npm run toc:package:dir

# 正式打包
npm run toc:package

# Windows 目录打包
npm run toc:package:win:dir
```

## 项目结构

```text
src/
  app.js                  # Express 路由
  server.js               # 本地服务入口
  toc-app/                # Electron 入口与桌面端启动逻辑
  services/               # ToC 业务服务、BOSS 自动化与数据编排
  db/                     # SQLite(node:sqlite)连接与 schema
public/
  toc-app/                # ToC 桌面端静态界面
scripts/
  boss-cli.js             # BOSS 页面自动化 CLI
  toc-*.js                # ToC 检查、探测、打包烟测脚本
tests/
  toc-*.test.js           # ToC 相关测试
docs/
  toc-*.md                # ToC 设计、交付与运行说明
build-resources/          # Electron 图标与安装说明资源
```

## 发布与打包

ToC 为 Electron 桌面应用，通过 electron-builder 交付（toB 的 Docker/Linux 服务器交付链已移除）：

```bash
npm version patch              # 递增版本 + 自动 stamp changelog + 打 tag
npm run toc:package            # macOS:dmg + zip
npm run toc:package:win        # Windows:x64 + ia32 安装包(需 wine 或在 Windows 上执行)
```

产物在 `release/toc/`。打包前可 `npm run toc:preflight` 体检，打包后 `npm run toc:packaged-smoke` 冒烟。

## 安全说明(本地配置加密)

- **敏感配置范围**：仅用户填写的 `llm_api_key` 在 SQLite 里加密(AES-256-GCM);PIN 存 PBKDF2 哈希(不可逆,不再二次加密);推送凭证是源码内置的共享默认值,明文存储。三者都从公开 `/api/toc/settings` 隐藏。
- **加密密钥**：存于 `<userData>/data/settings.key`(`toc-settings-key:v1:` 格式),随重装/更新保留、不依赖代码签名身份,因此不会轮换、不会丢配置。
- **已知安全降级(无证书阶段的明确取舍)**:该密钥与它保护的 SQLite **同处 userData 明文存放** —— 能读取用户数据目录的进程/备份/恶意软件可同时拿到密文与密钥,故 `llm_api_key` 的静态加密实质是"不裸明文"而非防本机攻击。这是当前**未签名/无 Apple Developer ID** 下、为保证"重装不丢配置"的可用性而做的取舍。
- **升级路径**:待 App 正式 **签名 + 公证(notarize)** 后,应改回 OS 级 `safeStorage`(macOS Keychain)取得真正的密钥保护——签名身份稳定后 safeStorage 不再轮换,可同时满足"安全"与"不丢配置"。

## 独立仓库说明

本仓库拆分后以当前 ToC 代码线作为 `main`，默认不再跟原 B 端 / 企业部署主分支合流。若后续需要推送到新的 Git 远端：

```bash
git remote add origin <新的 ToC 项目仓库地址>
git push -u origin main
```

## 注意事项

- 不要提交本地运行数据：`data/`、`tmp/`、`release/`、浏览器 profile、cookie/session 等。
- `BOSS_CDP_ENDPOINT` 指向的浏览器需要由用户本机启动并保持登录状态。
- 桌面端默认启用系统防休眠（Electron `powerSaveBlocker`，类型 `prevent-display-sleep`），降低锁屏/息屏后休眠打断寻源的概率；如需关闭可设 `TOC_POWER_SAVE_BLOCKER_ENABLED=0`，如需只防 App 挂起可设 `TOC_POWER_SAVE_BLOCKER_TYPE=prevent-app-suspension`。
- 自动化能力依赖第三方页面结构和风控策略，交付前应运行 `npm run toc:preflight` 与必要的真实环境探测。

## 免责声明

本项目仅供学习和技术研究之用，使用者需自行确保操作符合第三方平台用户协议及相关法律法规。开发者不对因使用本软件导致的账号封禁、数据丢失、法律纠纷或其他损失承担责任。

## License

ISC
