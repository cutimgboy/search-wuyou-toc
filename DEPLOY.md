# search-boss 企业版 — 交付与部署手册

---

## 全局角色说明

| 角色       | 说明                                                                             |
| ---------- | -------------------------------------------------------------------------------- |
| **供应商** | 拥有源码，负责构建镜像、生成授权、交付安装包，并提供不接触业务数据的实施支持     |
| **客户**   | 拥有服务器 / 主机 / 私有云环境，负责安装部署、日常运维、浏览器登录与业务数据控制 |


## 最简部署路径（推荐）

交付包解压后，优先只执行一个命令：

```bash
./install.sh setup
```

脚本会自动完成：导入离线镜像、生成 `.env` 随机密钥、按交付包 profile 写入浏览器配置、启动服务、初始化数据库，并打开后台。

如需强制指定形态：

```bash
./install.sh setup-local   # Mac/ARM，本机 Chrome 作为 CDP 浏览器
./install.sh setup-server  # AMD64 Ubuntu 服务器，容器内 Google Chrome
```

日常运维只保留少数命令：

```bash
./install.sh status
./install.sh logs search-boss
./install.sh restart
./install.sh backup
```

## 支持的交付形态（首轮）

| 交付形态                      | 推荐场景                     | 说明                                                 |
| ----------------------------- | ---------------------------- | ---------------------------------------------------- |
| **Mac mini / macOS 单机**     | 单点 HR 团队、轻量现场部署   | 适合一体机式交付，Chrome 在宿主机运行                |
| **客户私有云 / 本地虚拟化**   | 统一运维、机房资源已就绪     | 建议使用 Linux VM，Docker 与 Chrome 均由客户环境托管 |
| **Linux 小主机 / 小型一体机** | 客户现场边缘节点、低成本交付 | Ubuntu 20.04+ 优先，部署方式与私有云基本一致         |

> 首轮统一交付面为 **Docker 离线包 + `install.sh`**。  
> 不要求必须是预装 Mac mini，也不要求连接供应商云端。

---

# 第一部分：供应商操作

> 本部分在供应商开发机上执行，客户不需要阅读。

## 1. 构建通用交付包（默认）

### 前置条件

- 已 clone 源码仓库
- 本机 Docker 已启动
- 在目标 CPU 架构上构建（bytenode 字节码与 CPU 架构绑定）

### 执行构建并打包

推荐默认生成**不含客户授权文件**的通用安装包：

```bash
./deliver.sh --version 1.0.0
```

构建过程（全自动）：

```
测试闸门
  → Docker 内 bytenode 编译为 V8 字节码 (.jsc)
  → 生成生产镜像 search-boss:1.0.0
  → 导出 search-boss + postgres 离线镜像 tar
  → 组装通用交付目录（license/ 为空）
  → 打包为 dist/search-boss-enterprise-v1.0.0.tar.gz
```

产出物中不包含任何可读 JS 源码，也不包含供应商私钥或客户专属授权。通用包默认走“短激活码在线激活”主流程；客户网络不可达时，仍支持粘贴完整 signed license.key 字符串离线兜底。

> `./pack.sh 1.0.0` 只准备 `dist/search-boss-enterprise-v1.0.0/` 目录；最终 tar.gz、sha256 与 manifest 由 `deliver.sh` 生成。

### 交付包内容

```
search-boss-enterprise-v1.0.0/
├── docker-compose.yml        # 容器编排
├── install.sh                # 一键管理脚本
├── .env.template             # 配置模板
├── DEPLOY.md                 # 部署文档
├── images/                   # 离线 Docker 镜像
│   ├── search-boss-1.0.0.tar
│   └── postgres-16.13-alpine.tar
├── data/                     # 客户持久化数据目录（跨升级保留）
│   ├── postgres/             # PostgreSQL 数据文件（bind mount）
│   ├── resumes/              # 简历文件
│   ├── license/              # 授权文件；激活后写入 license.key
│   ├── chrome-profile/       # Chrome 用户数据
│   └── chrome-downloads/     # Chrome 下载目录
└── backups/                  # 本地备份目录
```

同一份通用交付包可用于：

- 预装或现场部署到 **Mac mini**
- 交付到客户 **私有云 / 本地虚拟化 Linux VM**
- 安装到客户 **Linux 小主机 / 一体机**

## 2. 自动发布版本到授权服务器（推荐）

新版本发布不需要在 license-server 控制台手工录入版本号、镜像地址、离线包 URL 或 checksum。供应商在客户交付仓库执行：

```bash
cp .env.publish.example .env.publish
# 填写 IMAGE_REGISTRY、IMAGE_REPOSITORY、LICENSE_SERVER_URL、LICENSE_SERVER_ADMIN_TOKEN、DOWNLOAD_BASE_URL
./publish.sh --version 1.0.1 --changelog "修复问题并优化升级流程"
```

`publish.sh` 会自动完成：

1. 调用 `deliver.sh --version <version>` 生成通用交付包与 checksum。
2. 将本地 `search-boss:<version>` tag 为 `${IMAGE_REGISTRY}${IMAGE_REPOSITORY}:<version>` 并 `docker push`。如需覆盖远程 tag，可设置 `IMAGE_TAG` 或传 `--image-tag`；阿里云 ACR 的 `IMAGE_REPOSITORY` 需要写成 `<命名空间>/<仓库名>`。
3. 如配置 `PUBLISH_UPLOAD_CMD`，上传 `tar.gz`、`.sha256` 和 manifest 到下载站。
4. 自动调用 `LICENSE_SERVER_URL/api/license-server/releases` 登记：`version`、`channel`、`image`、`packageUrl`、`checksum`、`changelog`、`mandatory`、`published`。

典型 `.env.publish`：

```bash
IMAGE_REGISTRY=prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com/
IMAGE_REPOSITORY=provider/seeker
# 发布前先登录 ACR：docker login --username=<用户名> prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com
# 留空时默认 ${VERSION}
IMAGE_TAG=
LICENSE_SERVER_URL=https://license.example.com
LICENSE_SERVER_ADMIN_TOKEN=请替换为供应商管理Token
DOWNLOAD_BASE_URL=https://downloads.example.com/search-boss/
UPDATE_CHANNEL=stable
# 可选：上传离线包
# PUBLISH_UPLOAD_CMD=rsync -av "$PACKAGE_FILE" "$CHECKSUM_FILE" "$MANIFEST_FILE" deploy@downloads.example.com:/var/www/search-boss/
```

客户侧更新清单地址固定配置为：

```bash
UPDATE_CHECK_URL=https://license.example.com/api/updates/search-boss
```

如果只做离线交付、不推送镜像或不登记授权服务器，可使用 `--skip-push`、`--skip-upload`、`--skip-license-server`；生产在线升级必须使用明确版本号，禁止 `latest`。

## 3. 生成客户激活码 / 授权字符串

客户仓库和客户交付包不包含发码、吊销、私钥签名或授权服务器管理能力；这些能力只存在于独立供应商授权仓库。

供应商发码、吊销、签名和管理接口已经从本客户交付仓库拆出，统一由独立仓库维护：

```text
../search-boss-license-server
```

推荐流程是由该独立授权服务签发短激活码（例如 `SB-ACT-...`）。客户在后台粘贴短码后，客户侧服务会携带机器指纹和版本信息访问 `LICENSE_ACTIVATION_SERVER_URL`（或页面填写的服务器地址），换取本机可验证的 signed license，并自动保存为 `license/license.key`。

离线兜底流程仍然兼容：客户在后台查看机器指纹（不绑定授权可使用 `*`），供应商在独立授权仓库/受控环境生成完整 signed license 字符串。该字符串可直接粘贴到后台，也兼容保存为 `license/license.key`。

### 场景 A：在线短码激活（推荐）

供应商在独立授权服务中创建激活码后，仅把短码发给客户；不要把供应商私钥、授权服务器管理 token、store 文件或发码 CLI 放入客户交付包。客户侧 `.env` 只需要可选预置默认激活服务器：

```bash
LICENSE_ACTIVATION_SERVER_URL=https://license.example.com
```

若未预置，客户可在激活页面手动填写服务器地址。在线激活成功后，本地仍只信任后端保存的 signed license (`license/license.key`)。

### 场景 B：离线 signed license 兜底

供应商在独立授权服务器项目或受控签名环境中生成完整 signed license 字符串，然后把字符串发给客户粘贴到后台。客户交付包内不包含供应商 CLI、私钥路径、发码 store 或管理 token。

## 4. 预置授权包策略

先让客户在目标服务器后台查看机器指纹（见第二部分“激活系统”），拿到指纹后：

供应商在独立授权服务器项目中按客户、指纹、到期日、HR 上限等参数生成签名授权字符串，再发给客户由客户在管理后台粘贴激活。不要把供应商私钥、授权服务器管理 token、store 文件或发码 CLI 放进交付包或客户环境。

### 离线参数说明

离线 signed license 的客户、指纹、到期日、HR 上限与供应商私钥路径均在独立供应商授权仓库中配置和执行；客户仓库不保存这些签发参数，也不提供预置授权包模式。

## 5. 交付给客户

将以下内容发送给客户：

```
search-boss-enterprise-v1.0.0.tar.gz          # 通用安装包
search-boss-enterprise-v1.0.0.tar.gz.sha256   # 校验和
search-boss-enterprise-v1.0.0.manifest.txt    # manifest，license_included=no
```

短激活码或离线 signed license 可后续单独发送。客户在线激活或离线导入后，系统都会把签名授权保存到 `license/license.key` 并热加载。

---

# 第二部分：客户部署

> 以下所有操作在客户服务器上执行。

## 运行架构

```
┌─────────────────────────────────────────────┐
│                 客户服务器                    │
│                                             │
│  ┌─── Docker ─────────────────────────┐     │
│  │                                    │     │
│  │  search-boss 容器 (:3000)          │     │
│  │    └─ 管理后台 + API + 自动化引擎   │     │
│  │                                    │     │
│  │  PostgreSQL 容器 (:5432)           │     │
│  │    └─ 业务数据                     │     │
│  │                                    │     │
│  └────────────────────────────────────┘     │
│                    │                         │
│                    │ CDP (9222)               │
│                    ▼                         │
│  Chrome 浏览器（宿主机运行）                  │
│    └─ BOSS 招聘端登录态                      │
│                                             │
│  resumes/  ← 简历文件（本地磁盘）             │
│  license/  ← 授权文件（本地磁盘）             │
└─────────────────────────────────────────────┘
                    │
                    │ HTTPS（按客户配置）
                    ▼
            客户自有 LLM / 客户指定外部端点
```

默认情况下，业务数据保留在客户环境内：

- **默认不需要供应商云代理**
- **LLM 端点由客户自行决定**，可以是客户内网模型服务、客户私有云模型网关，或客户批准的第三方接口
- **外部业务系统推送默认关闭**
- 如客户启用了授权续期、运维支持或第三方系统集成，应按客户审批后的网络策略单独放通

## 环境要求

| 项目     | 要求                                                                                    |
| -------- | --------------------------------------------------------------------------------------- |
| 操作系统 | **推荐** Ubuntu 20.04+、macOS 12+；Windows 仅建议用于内部测试，不作为首轮客户交付主路径 |
| Docker   | 20.10+，含 Docker Compose V2                                                            |
| 内存     | 4 GB+（建议 8 GB+）                                                                     |
| 磁盘     | 20 GB+（建议 50 GB+，便于备份与简历存储）                                               |
| Chrome   | 宿主机安装；需支持 `--remote-debugging-port`                                            |
| 网络     | 可离线部署；若启用 LLM / 续期 / 第三方系统集成，仅放通客户批准的出口                    |

## 部署前自检

上线前建议先确认以下事项：

- [ ] 已确定本次交付形态：Mac mini / 私有云 VM / Linux 小主机
- [ ] Docker 与 `docker compose` 可正常运行
- [ ] 宿主机 Chrome 可启动并允许 `--remote-debugging-port`
- [ ] `.env` 中仅填写客户控制的地址、密钥与令牌
- [ ] 如不需要外部业务系统推送，`COMPUTE_USE_PUSH_ENABLED=false`
- [ ] 已确认 LLM 出口属于客户批准范围；若暂不启用 LLM，可接受相关功能不可用
- [ ] 备份目录、简历目录、授权目录均位于客户受控存储

## 部署步骤

### 步骤 1：准备运行环境（已有则跳过）

**Linux / 私有云 VM / Linux 小主机：**

```bash
curl -fsSL https://get.docker.com | sh
sudo usermod -aG docker $USER
# 重新登录终端
```

**macOS：**

安装 Docker Desktop 并启动。

**Windows（仅内部测试场景）：**

安装 Docker Desktop 并启动。首轮客户交付不建议采用 Windows 作为目标运行环境。

**验证：**

```bash
docker --version
docker compose version
```

### 步骤 2：解压通用安装包

```bash
tar xzf search-boss-enterprise-v1.0.0.tar.gz
cd search-boss-enterprise-v1.0.0
```

### 步骤 3：一键安装

```bash
./install.sh setup
```

本命令会自动导入镜像、生成配置、启动服务并初始化数据库。Mac/ARM 交付包会自动走宿主机 Chrome CDP；AMD64 服务器交付包会使用容器内 Chrome。

通用包默认不要求提前放入 `license/license.key`：服务会先启动，客户随后在后台完成在线激活或离线导入。业务 API 在授权完成前会保持受限。

### 步骤 4：激活系统

打开 `http://localhost:3000`，进入管理后台的授权/激活区域：

1. 优先使用供应商发放的短激活码（例如 `SB-ACT-...`）。如 `.env` 未预置 `LICENSE_ACTIVATION_SERVER_URL`，在页面填写供应商提供的激活服务器地址。
2. 如供应商要求绑定机器，页面会自动携带本机指纹；离线兜底时也可复制页面展示的机器指纹并发送给供应商。
3. 将短激活码粘贴到后台并提交；若现场不能访问激活服务器，则粘贴供应商返回的完整 signed license 字符串。
4. 系统会写入 `license/license.key`、热加载授权，并显示 `valid=true`。

如需命令行核验：

```bash
curl http://localhost:3000/api/license
```

如需离线/手工兜底，也可把供应商返回的完整签名字符串保存为 `license/license.key` 后热加载：

```bash
printf '%s' '<供应商返回的签名激活码>' > license/license.key
curl -X POST http://localhost:3000/api/license/reload
```

### 步骤 5：填写客户自有配置

`./install.sh setup` 已自动从 `.env.template` 生成 `.env` 并填入随机密钥。按需编辑 `.env`：

| 配置项           | 说明         | 生成方式                                 |
| ---------------- | ------------ | ---------------------------------------- |
| `DB_PASSWORD`    | 数据库密码   | 脚本自动生成，可按客户策略替换           |
| `AGENT_TOKEN`    | 内部认证令牌 | 脚本自动生成，可按客户策略替换           |
| `SESSION_SECRET` | Session 密钥 | 脚本自动生成，可按客户策略替换           |
| `LICENSE_ACTIVATION_SERVER_URL` | 默认激活服务器 | 可留空并在 UI 手动填写；离线 signed license 兜底不需要 |
| `LLM_API_BASE`   | LLM 接口地址 | 向客户自有模型平台或客户批准的提供方获取 |
| `LLM_API_KEY`    | LLM 接口密钥 | 由客户自行保管并填写                     |

补充说明：

- 若暂未配置 `LLM_API_BASE` / `LLM_API_KEY`，则 LLM 相关能力不可用；不应通过供应商代理代填
- `COMPUTE_USE_PUSH_*` 默认为关闭；除非客户明确要接入其自有业务系统，否则保持关闭
- 建议将 `.env`、`license/`、`backups/` 放在客户受控目录或受控磁盘中

### 步骤 6：启动 Chrome 并登录

Chrome 必须在宿主机运行（需要手动扫码登录 BOSS 招聘端）。

**macOS：**

```bash
/Applications/Google\ Chrome.app/Contents/MacOS/Google\ Chrome \
  --remote-debugging-port=9222 \
  --user-data-dir=$HOME/.chrome-boss-profile
```

**Windows（PowerShell）：**

```powershell
& "C:\Program Files\Google\Chrome\Application\chrome.exe" `
  --remote-debugging-port=9222 `
  --user-data-dir=C:\chrome-boss-profile
```

**Linux：**

```bash
google-chrome \
  --remote-debugging-port=9222 \
  --user-data-dir=$HOME/.chrome-boss-profile
```

在打开的 Chrome 中访问 `https://www.zhipin.com`，完成登录，**保持窗口不要关闭**。

### 步骤 7：验证部署

```bash
./install.sh status
```

预期输出：

```
[INFO]  服务状态:
 NAME              STATUS
 search-boss       running
 search-boss-db    running
[INFO]  API 健康检查: 正常
[INFO]  Chrome CDP: 在线
```

访问 `http://localhost:3000` 进入管理后台。

### 步骤 8：核验“默认零业务数据回传”边界

建议在客户环境上线前完成以下检查：

```bash
grep -E '^(LLM_API_BASE|COMPUTE_USE_PUSH_ENABLED|COMPUTE_USE_PUSH_API_BASE)=' .env
```

预期原则：

- `LLM_API_BASE` 指向客户自有 / 客户批准的端点
- `COMPUTE_USE_PUSH_ENABLED=false`
- 未额外配置供应商侧业务 API、日志回传或代理出口

如客户确需接入外部系统，应由客户 IT 单独审批出口并保留变更记录。

---

# 第三部分：日常运维

## 管理命令

| 命令                            | 说明                 |
| ------------------------------- | -------------------- |
| `./install.sh start`            | 启动所有服务         |
| `./install.sh stop`             | 停止所有服务         |
| `./install.sh restart`          | 重启所有服务         |
| `./install.sh status`           | 服务状态 + 健康检查  |
| `./install.sh logs`             | 查看全部日志（实时） |
| `./install.sh logs search-boss` | 仅查看应用日志       |
| `./install.sh logs postgres`    | 仅查看数据库日志     |
| `./install.sh db-setup`         | 初始化/升级数据库    |
| `./install.sh db-migrate`       | 执行数据库版本化迁移 |
| `./install.sh db-status`        | 查看数据库迁移状态   |
| `./install.sh backup`           | 备份数据库 + data 文件归档 |
| `./install.sh restore DIR`      | 从备份目录恢复；恢复前先自动再备份一次 |
| `./install.sh upgrade`          | 离线升级：备份 → 导入包内 images → 重建容器 |
| `./install.sh update-online VERSION` | 在线更新到指定非 `latest` 镜像版本 |
| `./install.sh rollback DIR`     | 从备份目录回滚数据并重建容器 |
| `./install.sh doctor`           | 检查 Docker、Compose、数据目录和健康状态 |
| `./install.sh load-images`      | 仅导入离线镜像       |

## 备份与恢复

### 备份

```bash
./install.sh backup
```

产出在 `backups/<日期时间>/`：

| 文件 | 内容 |
| ---- | ---- |
| `database.sql` | 完整数据库转储（PostgreSQL 运行且就绪时生成） |
| `resumes.tar.gz` | `data/resumes/` 简历文件归档 |
| `license.tar.gz` | `data/license/` 授权文件归档 |
| `chrome-profile.tar.gz` | `data/chrome-profile/` 浏览器用户数据归档 |
| `env.backup` | 当前配置 |

> 当前首轮交付中，备份文件仍是**客户本地明文归档**。  
> 请将 `backups/` 放在客户受控磁盘、加密卷或受控 NAS 中，不建议发回供应商侧存储。

### 恢复

```bash
./install.sh restore backups/20260403-120000
```

`restore` 会先调用 `backup` 保护当前状态，再恢复 `database.sql`、`data/resumes/`、`data/license/` 和 `data/chrome-profile/`；`env.backup` 会写成 `.env.restored`，请人工核对后再决定是否覆盖当前 `.env`。

## 数据库迁移与升级一致性

数据库升级使用版本化迁移表 `schema_migrations` 记录已经执行过的脚本、校验和、执行时间与耗时。迁移文件位于镜像内 `src/db/migrations/`，按 `001_xxx.sql`、`002_xxx.sql` 顺序执行。

常用命令：

```bash
# 查看当前数据库已执行/待执行的迁移
./install.sh db-status

# 手动执行待执行迁移；setup、upgrade 也会自动执行
./install.sh db-migrate
```

设计约束：

- 已发布迁移文件视为不可变；如果客户库中的 `schema_migrations.checksum` 与当前镜像脚本不一致，升级会中止，避免同一版本脚本在不同客户现场产生不同结构。
- 新版本只追加新的 `src/db/migrations/NNN_name.sql`，不要修改旧编号迁移。
- 表结构变更遵循 `expand → migrate → contract`：先兼容性加字段/表/索引，再迁移数据并发布兼容代码，最后在后续版本删除旧字段或旧逻辑。
- 数据库回滚不自动“反向迁移”。如升级后需要回退，应使用升级前 `./install.sh backup` 生成的 `database.sql` 通过 `./install.sh restore DIR` 恢复。

## 数据目录

| 目录 / 资源 | 用途 | 说明 |
| ---- | ---- | ---- |
| Docker 卷 `${COMPOSE_PROJECT_NAME:-search-boss}_pgdata` | 数据库文件 | 改用 Docker 具名卷(不在 `data/` 下);由 Docker 管理属主/权限,规避宿主 bind 目录在 Docker Desktop / 共享或网络 FS / SELinux 下属主不匹配导致 `42501 Permission denied`。从旧版 `./data/postgres` 升级时会自动迁移进卷(详见下文) |
| `data/resumes/` | 简历文件 | 挂载到容器 `/app/resumes`，容器删除不丢失 |
| `data/license/` | 授权文件 | 可写挂载到容器 `/app/license`；后台激活会写入 `license.key` |
| `data/chrome-profile/` | Chrome 用户数据 | 保留登录态与浏览器 profile |
| `data/chrome-downloads/` | Chrome 下载目录 | 保留浏览器下载文件 |
| `backups/` | 备份文件 | 宿主机本地；建议放客户受控磁盘/加密卷/NAS |

`docker-compose.yml` 固定 `name: ${COMPOSE_PROJECT_NAME:-search-boss}`，`.env.template` 默认 `COMPOSE_PROJECT_NAME=search-boss`。请勿在升级时随意改名，否则 Docker 资源名(含具名卷 `<project>_pgdata`)会变化，可能导致误连新空库或新 volume。旧版 `resumes/`、`license/` 会在启动时尽量非破坏性迁移到 `data/`，目标目录非空时不会覆盖。

**PostgreSQL 数据从 bind mount 迁移到具名卷(自动)**:旧版把数据库放在宿主 `./data/postgres`，新版改用 Docker 具名卷 `<project>_pgdata`。升级时 `install.sh`(`migrate_pgdata_to_named_volume`)会在 `docker compose up` 之前检查:若目标卷为空且检测到旧 `./data/postgres`(含 `PG_VERSION`)有效集群,则自动把数据拷入具名卷,并将原目录改名保留为 `data/postgres.migrated-<时间戳>` 以便回滚;若迁移失败会中止启动而非以空库覆盖。最早一代使用的同名 Docker 卷会被 compose 直接复用,无需迁移。**确认应用数据正常后,可手工删除 `data/postgres.migrated-*` 释放磁盘。**

## 支持边界（首轮）

- 供应商默认提供**安装指导、配置说明、脱敏日志分析**
- 若需远程协助，应由**客户主动发起**屏幕共享 / 远程会议
- 不建议将包含手机号、微信号、简历正文的原始数据库或备份直接发送给供应商
- 如需排障，优先提供：
  - `./install.sh status`
  - `./install.sh logs search-boss`
  - 脱敏后的错误截图或配置截图

---

# 第四部分：授权管理与续期

## 首次激活（通用包默认流程）

通用包默认不内置 `license/license.key`。客户安装并打开后台后：

1. 客户粘贴供应商发放的短激活码，必要时填写在线激活服务器地址。
2. 系统携带本机指纹向供应商授权服务器换取 signed license。
3. 系统保存到 `license/license.key` 并热加载。
4. 如现场无法联网，客户可改为粘贴供应商提供的完整 signed license 字符串，沿用离线兜底流程。

命令行兜底流程：

```bash
printf '%s' '<供应商返回的签名激活码>' > license/license.key
curl -X POST http://localhost:3000/api/license/reload
curl http://localhost:3000/api/license
```

## 查看授权状态

```bash
curl http://localhost:3000/api/license
```

三种状态：

**正常（剩余 > 30 天）：**

```json
{
  "valid": true,
  "customer": "某某公司",
  "expiresAt": "2027-04-03",
  "maxHrAccounts": 10,
  "daysRemaining": 365
}
```

**即将到期（剩余 <= 30 天，服务正常但有预警）：**

```json
{
  "valid": true,
  "customer": "某某公司",
  "expiresAt": "2026-04-20",
  "daysRemaining": 17,
  "warning": {
    "expiresSoon": true,
    "daysRemaining": 17,
    "message": "授权将在 17 天后到期"
  }
}
```

此时所有 API 响应头附带 `X-License-Warning` 和 `X-License-Days-Remaining`。

**已过期（所有业务 API 返回 403）：**

```json
{
  "valid": false,
  "error": "license_expired",
  "message": "授权已过期 (2026-04-01)"
}
```

## 续期流程

```
客户                                 供应商
 │                                    │
 │  1. curl /api/license 发现到期      │
 │                                    │
 │  2. 获取机器指纹                    │
 │     后台授权页面或                  │
 │     curl /api/license/fingerprint  │
 │                                    │
 │  3. 将指纹发送给供应商              │
 │  ────────────────────────────────> │
 │                                    │  4. 在独立授权服务器项目中
 │                                    │     签发新短激活码
 │                                    │     或离线 signed license
 │  5. 收到新激活码 / license.key       │
 │  <──────────────────────────────── │
 │                                    │
 │  6. 后台粘贴激活码在线续期          │
 │     或粘贴完整 signed license       │
 │                                    │
 │  7. 系统写入 license/license.key    │
 │     并热加载                        │
 │                                    │
 │  8. 验证                            │
 │     curl /api/license              │
 │     确认 valid=true                 │
 └────────────────────────────────────┘
```

### 热加载续期（推荐，零停机）

```bash
cp /path/to/new-license.key license/license.key
curl -X POST http://localhost:3000/api/license/reload
```

返回 `valid: true` 即续期成功，无需重启，不影响正在使用的用户。

### 重启续期

```bash
cp /path/to/new-license.key license/license.key
./install.sh restart
```

## 授权状态速查表

| 状态              | API 表现          | 用户影响       | 处理方式                  |
| ----------------- | ----------------- | -------------- | ------------------------- |
| 正常 (>30天)      | 正常              | 无             | 无需操作                  |
| 即将到期 (<=30天) | 正常 + Warning 头 | 前端可弹窗提醒 | 联系供应商续期            |
| 已过期            | 业务 API 403      | 无法操作       | 后台粘贴新激活码，或替换 license.key + 热加载 |
| 文件缺失          | 业务 API 403      | 无法操作       | 后台粘贴激活码，系统写入 license.key          |
| 被篡改            | 业务 API 403      | 无法操作       | 使用原始激活码重新激活或替换 license.key      |
| 指纹不匹配        | 业务 API 403      | 无法操作       | 联系供应商重新生成        |

> `/health` 和登录接口不受授权限制，始终可用。

---

# 第五部分：多 HR 账号 / 多浏览器实例

每个 HR 绑定独立 BOSS 账号，每个 BOSS 账号对应独立 Chrome 实例。

### 启动多个 Chrome 实例

```bash
# HR-张三
chrome --remote-debugging-port=9222 --user-data-dir=$HOME/.chrome-boss-a

# HR-李四
chrome --remote-debugging-port=9223 --user-data-dir=$HOME/.chrome-boss-b

# HR-王五
chrome --remote-debugging-port=9224 --user-data-dir=$HOME/.chrome-boss-c
```

每个 Chrome 窗口单独登录对应的 BOSS 账号。

### 在管理后台配置

进入管理后台 → 浏览器实例，为每个 HR 账号添加对应的 CDP 地址：

| HR 账号 | CDP 地址                           |
| ------- | ---------------------------------- |
| 张三    | `http://host.docker.internal:9222` |
| 李四    | `http://host.docker.internal:9223` |
| 王五    | `http://host.docker.internal:9224` |

---

# 第六部分：版本升级

## 离线升级（默认交付包）

推荐在**原安装目录就地升级**：`./install.sh upgrade <新包.tar.gz>` 会自动备份、导入包内 `images/`、用新包覆盖 `docker-compose.yml`/`install.sh`/`.env.template`/`DEPLOY.md`、并重建容器。Compose 项目名固定为 `search-boss`，不会因目录名不同切换到另一套 Docker 资源。

```bash
# 1. 先做本地备份（自动 pg_dump + 文件归档）
./install.sh backup

# 2. 就地导入新离线包并重建容器
./install.sh upgrade search-boss-enterprise-v1.1.0.tar.gz

# 3. 查看/执行数据库版本化迁移
./install.sh db-status
./install.sh db-migrate
./install.sh doctor
```

> PostgreSQL 数据改用 Docker 具名卷 `<project>_pgdata`，升级会复用同一个卷，数据随升级保留；`data/resumes`、`data/license`、`data/chrome-*` 仍是宿主 bind 目录，就地升级天然继承。

### ⚠ 一次性：从使用 bind 挂载的早期版本升级到具名卷版本

早期版本把数据库放在宿主 `./data/postgres`，现版本改用 Docker 具名卷。如果客户机器上是这种早期安装，`./install.sh upgrade` **由客户机器上已冻结的旧 `install.sh` 驱动，它会在跑任何新逻辑前就用新 compose 起一个空的具名卷库**（数据不会丢：仍完整保留在 `./data/postgres` 与升级前 `backups/<时间戳>/database.sql` 内）。升级后若系统显示为空，按下面一次性修复：

```bash
./install.sh upgrade <新包.tar.gz>     # 旧脚本：替换文件 + 起一个空具名卷库
./install.sh migrate-pgdata --force    # 新脚本：删掉空库卷，把 ./data/postgres 搬进卷并重启
./install.sh db-migrate                # 在迁移回来的数据上补跑新版迁移
./install.sh doctor
```

`migrate-pgdata` 会把原 `./data/postgres` 改名保留为 `data/postgres.migrated-<时间戳>` 以便回滚；确认数据正常后可删除释放磁盘。**现版本及以后的版本间升级无需此步**（具名卷持久化，`upgrade` 会自动复用）；全新安装也不涉及此步。

## 在线更新（可选 registry 通道）

在线更新仅在客户网络允许访问镜像仓库时使用。生产环境必须指定版本号，禁止使用 `latest`。

```bash
# .env 示例：registry 前缀建议以 / 结尾；页面升级通常由 license-server 返回 image 自动写入这些值。
IMAGE_REGISTRY=prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com/
IMAGE_REPOSITORY=provider/seeker
IMAGE_TAG=
UPDATE_CHANNEL=stable

./install.sh update-online 1.1.0
./install.sh doctor
```

## 页面在线升级（软件化入口）

后台 `系统状态 → 版本更新` 会显示当前版本、更新通道、最近检查结果和升级日志。系统管理员可在页面点击“检查更新”，该动作读取 `.env` 中的 `UPDATE_CHECK_URL`。推荐将它配置为供应商控制台的公开更新接口，例如 `https://license.example.com/api/updates/search-boss`；同时仍兼容返回纯版本号、`version: 1.1.0` 或 JSON：

```json
{
  "version": "1.1.0",
  "changelog": "更新说明",
  "checksum": "可选 sha256"
}
```

出于安全边界考虑，页面“立即升级”默认关闭：

```bash
SELF_UPGRADE_ENABLED=false
```

需要把页面升级真正打开时，必须先确认现场已经部署受控升级器或等价安全运行环境；开启后页面只会触发固定的 `install.sh update <明确版本>`，不接受任意 shell 命令。命令行仍是兜底入口：

```bash
./install.sh update 1.1.0
./install.sh upgrade search-boss-enterprise-v1.1.0.tar.gz
```

## 回滚

```bash
# 查看备份目录后回滚，回滚前 restore 会再次保护当前状态
find backups -mindepth 1 -maxdepth 1 -type d | sort
./install.sh rollback backups/20260403-120000
```

脚本会完成：备份数据库/简历 → 解压交付包到临时目录 → 导入新离线镜像 → 复制新版 `docker-compose.yml` / `install.sh` / `.env.template` / `DEPLOY.md` → 写入 `APP_VERSION=1.1.0` → 启动并执行数据库版本化迁移。无需手工复制 `.env` 或授权文件。

## 方案 B：在线 registry 更新（可选）

客户安全策略允许访问私有镜像仓库时，可在 `.env` 配置：

```bash
IMAGE_REGISTRY=prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com/   # 留空表示本地离线镜像；配置时建议以 / 结尾
IMAGE_REPOSITORY=provider/seeker
IMAGE_TAG=
UPDATE_CHANNEL=stable
UPDATE_CHECK_URL=https://license.example.com/api/updates/search-boss
```

然后执行明确版本更新：

```bash
./install.sh update 1.1.0
```

如果配置了 `UPDATE_CHECK_URL`，也可以省略版本号：

```bash
./install.sh update
```

更新检查接口可返回纯版本号、`version: 1.1.0`，或 JSON `{"version":"1.1.0","image":"prod-beijing-exbu-acr-registry.cn-beijing.cr.aliyuncs.com/provider/seeker:1.1.0"}`。如果返回了 `image`，升级脚本会自动解析并写入 `IMAGE_REGISTRY`、`IMAGE_REPOSITORY`、`IMAGE_TAG`。生产更新禁止使用 `latest`；如需回到离线模式，清空 `IMAGE_REGISTRY`/`IMAGE_TAG` 并使用离线交付包升级。

---

# 第七部分：卸载

```bash
# 停止服务并删除容器
./install.sh stop

# 彻底清除数据库（不可逆）：数据库已改用 Docker 具名卷,需删卷而非删目录
docker volume rm "${COMPOSE_PROJECT_NAME:-search-boss}_pgdata"
# 或一并清除本项目全部卷： docker compose down -v
# 如曾从旧版迁移,残留备份目录可一并清理： rm -rf data/postgres.migrated-*
```

`data/resumes/` 和 `data/license/` 目录保留在宿主机，不随容器删除。

---

# 附录

## 附录 A：完整配置参数

| 参数                  | 必填 | 默认值                             | 说明             |
| --------------------- | ---- | ---------------------------------- | ---------------- |
| `DB_PASSWORD`         | 是   | —                                  | 数据库密码       |
| `AGENT_TOKEN`         | 是   | —                                  | 内部认证令牌     |
| `SESSION_SECRET`      | 是   | —                                  | Session 密钥     |
| `LLM_API_BASE`        | 按需 | —                                  | LLM 接口地址     |
| `LLM_API_KEY`         | 按需 | —                                  | LLM 接口密钥     |
| `PORT`                | 否   | `3000`                             | 服务端口         |
| `DB_USER`             | 否   | `search_boss`                      | 数据库用户名     |
| `DB_NAME`             | 否   | `search_boss_ops`                  | 数据库名         |
| `DB_PORT`             | 否   | `5432`                             | 数据库外部端口   |
| `BOSS_CDP_ENDPOINT`   | 否   | `http://127.0.0.1:9222`            | Chrome CDP 地址；server-amd64-prod 默认指向容器内 Chrome |
| `CHROME_REMOTE_DEBUGGING_ADDRESS` | 否 | `0.0.0.0`              | 容器内 Chrome CDP 监听地址；需监听容器网卡，Docker 端口映射才可从宿主机访问 |
| `CHROME_DEBUG_PORT_RANGE` | 否 | `9222-9999`                       | 宿主机与容器之间映射的 Chrome CDP 端口段；需覆盖数据库递增的 `debug_port` |
| `CHROME_DEBUG_PORT_BIND` | 否 | `127.0.0.1`                        | 宿主机监听 Chrome CDP 端口段的地址；默认仅本机可访问 |
| `BOSS_CLI_ENABLED`    | 否   | `true`                             | 启用浏览器自动化 |
| `SOURCE_LOOP_ENABLED` | 否   | `true`                             | 启用寻源循环     |
| `LLM_MODEL`           | 否   | `gpt-5.4`                          | LLM 模型         |
| `APP_VERSION`         | 否   | `1.0.0`                            | 应用版本号，生产禁止 `latest` |
| `IMAGE_REGISTRY`      | 否   | 空                                 | 可选在线镜像仓库前缀，留空使用离线镜像 |
| `IMAGE_REPOSITORY`    | 否   | `search-boss`                      | 可选在线镜像仓库名称 |
| `IMAGE_TAG`           | 否   | 空                                 | 可选在线镜像 tag；留空默认使用 `APP_VERSION`，在线升级会按版本清单的 `image` 写入 |
| `UPDATE_CHANNEL`      | 否   | `stable`                           | 更新检查通道 |
| `UPDATE_CHECK_URL`    | 否   | 空                                 | 可选版本检查接口；供应商控制台默认路径为 `/api/updates/search-boss` |
| `SELF_UPGRADE_ENABLED` | 否  | `false`                            | 是否允许后台页面触发受控在线升级 |

## 附录 B：常见问题

### 服务启动失败

```bash
./install.sh logs search-boss
```

常见原因：`.env` 必填项未填写、Docker 未启动、端口被占用。

### Chrome CDP 连接不上

1. server-amd64-prod 默认在容器内启动 Chrome，数据库中的 `browser_instances.debug_port` 会按 `9222`、`9223`、`9224` 递增。
2. 容器内 Chrome 默认用 `CHROME_REMOTE_DEBUGGING_ADDRESS=0.0.0.0` 监听容器网卡，否则 Docker 即使发布端口，宿主机也连不到只监听容器 `127.0.0.1` 的 CDP。
3. compose 默认把容器内 `CHROME_DEBUG_PORT_RANGE=9222-9999` 映射到宿主机 `127.0.0.1:9222-9999`，宿主机监控可验证：`curl http://127.0.0.1:9222/json/version`。
4. 如果浏览器实例超过 7778 个，请在 `.env` 继续扩大端口段，例如 `CHROME_DEBUG_PORT_RANGE=9222-12000`，然后执行 `docker compose up -d` 重建端口映射。
5. 如果需要从其他机器访问监控控制台，先配置防火墙/VPN，再把 `CHROME_DEBUG_PORT_BIND=0.0.0.0`；不要直接把 CDP 暴露到公网，CDP 无认证。
6. local-arm-dev / 宿主机 Chrome 模式下，确认 Chrome 带 `--remote-debugging-port=9222` 启动；Windows WSL2 场景下 `host.docker.internal` 不通时，改用宿主机 IP。

### 数据库连接失败

```bash
docker compose ps postgres
docker compose exec postgres psql -U search_boss -d search_boss_ops -c "SELECT 1"
```

### 端口冲突

修改 `.env`：

```bash
PORT=3001
DB_PORT=5433
```

## 附录 C：Chrome 开机自启（可选）

**Linux (systemd)：**

```ini
# /etc/systemd/system/chrome-boss.service
[Unit]
Description=Chrome for BOSS CDP
After=network.target

[Service]
ExecStart=/usr/bin/google-chrome \
  --remote-debugging-port=9222 \
  --user-data-dir=/home/user/.chrome-boss-profile \
  --no-first-run
Restart=on-failure

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable chrome-boss
sudo systemctl start chrome-boss
```

**Windows：**

创建 Chrome 快捷方式，目标追加 `--remote-debugging-port=9222 --user-data-dir=C:\chrome-boss-profile`，放入 `shell:startup` 文件夹。
