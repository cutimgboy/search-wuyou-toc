# Search Boss + License Server 整体交付流程

本文档定义 `search-boss` 客户侧产品与 `search-boss-license-server` 供应商侧授权/发布平台的标准交付流程，用于后续产品化部署、授权激活、版本发布、在线升级和生产运维。

## 1. 目标

- 客户只拿到 `search-boss`，拿不到 `license-server`。
- `license-server` 只部署在供应商自有服务器。
- `search-boss` 镜像按版本统一发布，不按客户单独打包。
- 客户通过激活码完成在线或离线激活。
- 后续升级支持后台页面检查更新和在线升级。
- 数据库变更通过 migration 管理，升级前自动备份，可回滚。
- 生产环境禁止直接覆盖 `.env`、禁止直接 rsync 本地开发分支。

---

## 2. 系统边界

### 2.1 search-boss：客户侧系统

部署在客户服务器上，包含：

- Search Boss Web 管理后台
- Search Boss API 服务
- PostgreSQL 数据库
- BOSS 浏览器自动化逻辑
- License 校验客户端
- 在线升级客户端
- 数据库迁移脚本

不包含：

- License 私钥
- License Server 后台代码
- 授权码生成逻辑
- 客户管理后台

### 2.2 search-boss-license-server：供应商侧系统

部署在供应商服务器上，包含：

- 客户管理
- 授权码管理
- 在线激活
- 离线激活
- 授权吊销
- 发布版本管理
- 更新包管理
- 客户机器激活记录

该系统只供内部使用，不交付给客户。

---

## 3. 仓库规划

建议固定为两个独立 Git 仓库：

```text
search-boss
├── 客户侧产品代码
├── Dockerfile
├── install.sh
├── deliver.sh
├── upgrade.sh
├── migrations/
├── public/
├── src/
└── docs/

search-boss-license-server
├── 供应商授权后台
├── 客户管理
├── 授权码生成
├── 在线激活接口
├── 离线激活接口
├── 版本发布接口
└── PostgreSQL 存储
```

---

## 4. 密钥设计

### 4.1 私钥只在供应商侧

`license-server` 持有私钥：

```text
search-boss-license-server/private/license-private.pem
```

用途：

- 签发在线授权文件
- 签发离线授权文件
- 签发版本发布元信息

要求：

- 私钥不能提交到 Git。
- 私钥不能进入 `search-boss` 镜像。
- 私钥不能交付给客户。

### 4.2 search-boss 只内置公钥

`search-boss` 只内置公钥，例如：

```text
config/license-public.pem
```

或在代码中以常量形式保存。

用途：

- 验证授权文件是否合法。
- 验证授权是否过期。
- 验证授权是否绑定当前机器。
- 验证版本发布元信息是否可信。

---

## 5. 版本发布流程

### 5.1 开发与合并

开发在 feature 分支完成：

```bash
git checkout -b feature/xxx
npm test
```

测试通过后合并到 `main`。

### 5.2 打版本 tag

正式版本使用语义化版本号：

```bash
git tag v1.1.0
git push origin main --tags
```

建议格式：

```text
v1.0.0
v1.0.1
v1.1.0
v2.0.0
```

避免把临时版本号作为正式交付版本，例如：

```text
1.0.88-local.155357
```

### 5.3 CI 自动构建镜像

CI 根据 tag 构建镜像：

```text
registry.cn-hangzhou.aliyuncs.com/<namespace>/search-boss:v1.1.0
```

同时生成离线交付包：

```text
search-boss-enterprise-v1.1.0.tar.gz
```

离线包内容示例：

```text
search-boss-enterprise-v1.1.0/
├── install.sh
├── upgrade.sh
├── docker-compose.yml
├── .env.template
├── images/
│   ├── search-boss-v1.1.0.tar
│   └── postgres-16.13-alpine.tar
└── docs/
    ├── DEPLOY.md
    └── UPGRADE.md
```

### 5.4 上传发布产物

- Docker 镜像上传到阿里云 ACR 或其他镜像仓库。
- 离线包上传到 OSS 或其他对象存储。

示例：

```text
镜像地址：
registry.cn-hangzhou.aliyuncs.com/br/search-boss:v1.1.0

离线包地址：
https://oss.example.com/releases/search-boss-enterprise-v1.1.0.tar.gz
```

### 5.5 自动登记版本到 license-server

CI 发布成功后调用 `license-server` 管理接口登记版本：

```http
POST /api/admin/releases
```

请求示例：

```json
{
  "product": "search-boss",
  "version": "1.1.0",
  "channel": "stable",
  "image": "registry.cn-hangzhou.aliyuncs.com/br/search-boss:v1.1.0",
  "offlinePackageUrl": "https://oss.example.com/releases/search-boss-enterprise-v1.1.0.tar.gz",
  "sha256": "...",
  "releaseNotes": "修复 xxx，新增 xxx",
  "minUpgradeableVersion": "1.0.0",
  "published": true
}
```

这样发布版本、镜像地址、离线包 URL 不需要在后台手动填写。

---

## 6. 客户首次交付流程

### 6.1 供应商创建客户

在 `license-server` 后台创建客户：

```text
客户名称：某某公司
授权类型：正式版 / 试用版
授权期限：2026-12-31
HR账号数量：10
功能模块：基础版 / 企业版 / 自动化
激活方式：在线 + 离线
```

生成激活码：

```text
SB-XXXX-XXXX-XXXX
```

### 6.2 交付给客户

交付内容：

```text
search-boss-enterprise-v1.1.0.tar.gz
激活码：SB-XXXX-XXXX-XXXX
部署文档：DEPLOY.md
```

不交付：

```text
license-server 源码
license 私钥
供应商后台地址
```

### 6.3 客户安装

客户服务器执行：

```bash
tar -zxvf search-boss-enterprise-v1.1.0.tar.gz
cd search-boss-enterprise-v1.1.0
./install.sh setup
```

安装脚本负责：

1. 检查 Docker 环境。
2. 生成 `.env`。
3. 导入离线镜像。
4. 启动 PostgreSQL。
5. 启动 `search-boss`。
6. 初始化数据库。
7. 输出访问地址。

---

## 7. 激活流程

### 7.1 在线激活

客户访问：

```text
http://客户服务器IP:3000
```

如果未激活，进入激活页。

客户输入激活码：

```text
SB-XXXX-XXXX-XXXX
```

`search-boss` 请求供应商 `license-server`：

```http
POST /api/activate
```

请求中包含：

- 激活码
- 产品标识
- 当前版本
- 机器指纹
- 客户部署信息

`license-server` 返回签名后的 license。

`search-boss` 保存到：

```text
/data/search-boss/license/license.key
```

之后进入正常登录页。

### 7.2 离线激活

适用于客户服务器无法访问公网的场景。

流程：

1. `search-boss` 激活页生成机器码。
2. 客户把机器码发给供应商。
3. 供应商在 `license-server` 后台录入机器码。
4. `license-server` 生成离线授权文件。
5. 客户上传离线授权文件。
6. `search-boss` 本地验签通过后激活。

### 7.3 机器码稳定性设计

当前机器码使用 v2 格式：

- 强绑定字段：安装时生成/写入的 `SEARCH_BOSS_MACHINE_ID` + 本地持久化 `data/license/install-id`。
- 不再把 IP、网卡 MAC、Docker 临时网卡、hostname 作为强绑定字段。
- 网络变化、IP 变化、Docker 重建导致的虚拟网卡变化，不应导致授权失效。
- MAC、hostname、CPU、内存等信息仅作为 `machineHints` 上报给供应商后台，用于风控审计、续期和人工换绑判断。
- 产品未上线前不保留 v1 授权兼容；所有在线激活和离线授权统一签发 v2 license。

如果客户确实迁移服务器，应在供应商控制台执行换绑/重新激活，而不是复制旧机器的 `.env` 机器 ID 与 `data/license` 授权目录。

---

## 8. 在线升级流程

### 8.1 页面入口

客户后台建议菜单：

```text
系统设置
├── 系统状态
├── 授权信息
├── 在线升级
└── 备份恢复
```

### 8.2 检查更新

客户点击「检查更新」。

`search-boss` 请求：

```http
GET /api/updates/search-boss?currentVersion=1.0.0&channel=stable
```

`license-server` 返回：

```json
{
  "hasUpdate": true,
  "version": "1.1.0",
  "releaseNotes": "...",
  "packageUrl": "https://oss.example.com/releases/search-boss-enterprise-v1.1.0.tar.gz",
  "sha256": "...",
  "requiresBackup": true
}
```

### 8.3 执行升级

客户点击「升级」。

`search-boss` 执行：

1. 校验当前 license 是否有效。
2. 下载升级包。
3. 校验 sha256。
4. 备份数据库。
5. 备份 `.env`、license 文件和关键配置。
6. 导入或拉取新镜像。
7. 执行数据库 migration。
8. 重启 `search-boss`。
9. 健康检查。
10. 写入升级日志。

### 8.4 升级失败处理

升级失败时执行回滚：

1. 恢复上一版本镜像。
2. 恢复数据库备份。
3. 恢复 `.env`。
4. 恢复 license 文件。
5. 重启服务。
6. 记录失败原因。

---

## 9. 数据库一致性设计

### 9.1 所有结构变更走 migration

示例目录：

```text
migrations/
├── 001_init.sql
├── 002_add_license_tables.sql
├── 003_add_upgrade_history.sql
└── 004_add_candidate_index.sql
```

每次启动或升级时执行：

```bash
npm run db:migrate
```

### 9.2 migration 记录表

建议使用：

```sql
create table if not exists schema_migrations (
  version text primary key,
  name text not null,
  checksum text not null,
  executed_at timestamptz not null default now()
);
```

### 9.3 升级前自动备份

升级前生成：

```text
backups/
├── search-boss-db-20260426-210000.dump
├── env-20260426-210000.tar.gz
└── license-20260426-210000.tar.gz
```

### 9.4 高风险 SQL 限制

升级脚本禁止直接执行：

```sql
DROP TABLE
TRUNCATE
DELETE FROM xxx
```

除非同时满足：

- 已完成备份。
- 有明确迁移说明。
- 有回滚方案。
- 经过人工确认。

---

## 10. 生产环境运维规范

### 10.1 不在生产目录直接开发

生产目录：

```text
/data/search-boss
```

只允许部署正式 release，不允许直接 rsync 本地开发分支。

### 10.2 生产部署必须有版本号

每次部署记录：

```text
版本：v1.1.0
Git tag：v1.1.0
Commit：xxxxxxxx
部署时间：2026-04-26 21:00
部署人：xxx
```

### 10.3 `.env` 单独保护

升级时：

- 保留生产现有 `.env`。
- 只补齐新增配置项。
- 自动生成 `.env.bak-时间戳`。
- 禁止用本地 `.env` 覆盖生产 `.env`。

### 10.4 search-boss 与 license-server 独立部署

```text
/data/search-boss
/data/search-boss-license-server
```

建议端口：

```text
search-boss：3000
license-server：3010
```

两个服务互不覆盖、互不重启。

---

## 11. 标准交付闭环

### 11.1 我们内部流程

```text
1. search-boss 合并到 main
2. 打 tag：v1.x.x
3. CI 自动构建镜像和离线包
4. CI 上传镜像到 ACR，上传离线包到 OSS
5. CI 自动登记版本到 license-server
6. license-server 后台创建客户和激活码
```

### 11.2 客户侧流程

```text
1. 获取离线安装包和激活码
2. 执行 ./install.sh setup
3. 打开 http://服务器IP:3000
4. 输入激活码在线激活，或上传离线授权文件
5. 正常使用系统
6. 后续在页面点击检查更新和在线升级
```

---

## 12. 最终产品体验目标

客户体验应接近普通商业软件：

```text
下载安装包 → 执行安装 → 打开网页 → 输入激活码 → 使用系统 → 页面升级
```

供应商侧体验应自动化：

```text
合并代码 → 打 tag → CI 发布 → license-server 自动登记版本 → 后台发激活码
```

核心原则：

> `search-boss` 是客户侧产品，`license-server` 是供应商侧 SaaS 控制台。客户拿激活码，不拿授权服务器；镜像按版本统一发布，不按客户单独打包；客户数据通过 migrations、backup、rollback 保证一致性。
