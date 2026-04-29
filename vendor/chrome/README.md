# vendor/chrome

存放 Google Chrome 离线 deb 包，供 `Dockerfile` 在构建 `server-amd64-prod` 镜像时使用。

`*.deb` 已被 `.gitignore` 排除，不进 git。第一次构建（或更新 Chrome 版本）时由
`scripts/fetch-chrome-deb.sh` 自动下载到此目录。

## 工作机制

`pack.sh` 在 `docker build` 之前调用 `scripts/fetch-chrome-deb.sh`：

1. 检查 `vendor/chrome/google-chrome-stable_${GOOGLE_CHROME_VERSION}_amd64.deb` 是否已存在
2. 不存在则按以下顺序拉取：
   - **首选**：阿里云 OSS `aihr-storage-br/vendor/chrome/`（私有读，需要 AK 鉴权）
   - **回落**：`https://dl.google.com/linux/chrome/deb/pool/...` 直链（兜底）
3. `Dockerfile` 通过 `apt-get install ./...deb` 离线安装

为什么走 OSS：

- **快**：OSS 北京节点对国内构建机访问明显快于 dl.google.com
- **稳**：dl.google.com 的 stable 仓库只保留最新一档版本；OSS 上保存我们自己的副本，永久可控
- **共享**：所有构建机/CI/新人 clone 后跑 `./pack.sh` 即可自动拉

## 配置（构建机一次性）

bucket 是私有读（受阿里云"阻止公共访问"策略限制，无法对外公开），构建机需要
AccessKey 才能拉取。在 `.env.publish` 里加：

```
OSS_ACCESS_KEY_ID=<your-id>
OSS_ACCESS_KEY_SECRET=<your-secret>
```

`scripts/fetch-chrome-deb.sh` 与 `scripts/upload-chrome-deb.sh` 都会自动加载
`.env.publish`。`.env.publish` 已被 `.gitignore` 忽略，AK 不会进 git。

> 这套 AK 当前只在内部部署服务器上使用；如需更精细的访问控制可改用 RAM 子账号
> + STS 短期凭证。

## 上传新版本到 OSS（仅维护者执行）

```bash
# 假设本地已有 deb（来自 fetch 脚本回落到 dl.google.com 拉取的结果）
GOOGLE_CHROME_VERSION=147.0.7727.116-1 bash scripts/upload-chrome-deb.sh
```

`upload-chrome-deb.sh` 会从 `.env.publish` 读 AK，PUT 对象到
`oss://aihr-storage-br/vendor/chrome/`（默认 ACL，私有读，不会触发 BPA 拦截）。

## 跨机器迁移（无 OSS 时）

也可以直接把缓存的 deb 拷贝过去：

```bash
rsync -av vendor/chrome/*.deb new-host:/path/to/repo/vendor/chrome/
```

## 升级 Chrome 版本

1. 修改 `pack.sh` 与 `Dockerfile` 中 `GOOGLE_CHROME_VERSION` 默认值
2. 删除旧 deb：`rm vendor/chrome/google-chrome-stable_<旧版本>_amd64.deb`
3. 跑 `bash scripts/fetch-chrome-deb.sh` 拉取新版本（OSS 上还没的话会回落到 dl.google.com）
4. 把新版本 deb 上传到 OSS：`bash scripts/upload-chrome-deb.sh`
5. 重新 `./pack.sh`
