const path = require('node:path');

// 端口/profile 分配:新增一个 BOSS 账号时,为其 browser_instances 行分配独立的
// debug_port / cdp_endpoint / user_data_dir / download_dir —— 这是登录态隔离的根本
// (同 profile 两个 zhipin 登录会互顶)。基准端口 9223 起按已占端口递增,DB 唯一性兜底
// (debug_port 冲突 → 重试下一个端口)。C 阶段「新增账号向导」start 接口建账号后调用之。
//
// 设计:不在 SQL 层做事务串行(SQLite 单连接已串行化),而是先选一个候选端口,
//   再以 update ... where boss_account_id=? 写回;若违反 debug_port 唯一约束(并发/重入
//   竞态)则把候选端口 +1 重试。host 固定 127.0.0.1(本机直连)。

const DEFAULT_BASE_PORT = 9223;
const DEFAULT_HOST = '127.0.0.1';
const MAX_PORT_PROBE = 200; // 9223..9422,足够覆盖任何现实账号数

function endpointFor(host, port) {
  return `http://${host}:${port}`;
}

// 该账号的隔离 profile / 下载目录(<userDataRoot>/chrome-profiles/<accountId> 等)。
// userDataRoot 缺省时回退当前工作目录下 .toc-user-data(仅兜底,生产由 config 注入)。
function profileDirsFor({ userDataRoot, bossAccountId }) {
  const root = userDataRoot && String(userDataRoot).trim()
    ? String(userDataRoot)
    : path.join(process.cwd(), '.toc-user-data');
  return {
    userDataDir: path.join(root, 'chrome-profiles', String(bossAccountId)),
    downloadDir: path.join(root, 'downloads', String(bossAccountId))
  };
}

// 从 http://host:port 端点串里解析端口号(失败返回 null)。
function portFromEndpoint(endpoint) {
  if (!endpoint) return null;
  try {
    const p = Number(new URL(String(endpoint)).port);
    return Number.isInteger(p) && p > 0 ? p : null;
  } catch (_) {
    return null;
  }
}

// 查询当前已占用的端口集合(其它账号行)。排除 selfAccountId 自己的端口,使同账号重复分配
// 幂等(不会因自己已占该端口而被迫挪到下一个)。debug_port 与 cdp_endpoint 解析出的端口都计入:
// 种子账号 #1 只有 cdp_endpoint(9223)而 debug_port 为 null,若只看 debug_port 会把 9223
// 误判为空闲、与种子账号互顶。
async function loadUsedPorts(pool, selfAccountId = null) {
  const result = await pool.query(
    'select boss_account_id, debug_port, cdp_endpoint from browser_instances'
  );
  const used = new Set();
  for (const row of result.rows || []) {
    if (selfAccountId != null && Number(row.boss_account_id) === Number(selfAccountId)) continue;
    const p = Number(row.debug_port);
    if (Number.isInteger(p) && p > 0) used.add(p);
    const ep = portFromEndpoint(row.cdp_endpoint);
    if (ep != null) used.add(ep);
  }
  return used;
}

// 从 basePort 起找第一个未占用端口。skipPorts 为本次重试已知冲突的端口。
function pickPort({ usedPorts, basePort, skipPorts }) {
  for (let offset = 0; offset < MAX_PORT_PROBE; offset += 1) {
    const candidate = basePort + offset;
    if (usedPorts.has(candidate)) continue;
    if (skipPorts.has(candidate)) continue;
    return candidate;
  }
  return null;
}

// 为指定 bossAccountId 分配并落库端口/profile。账号必须已存在(browser_instances 行由
// schema 的 boss_accounts 触发/或本函数 upsert 保证)。返回写回后的实例行
// { id, boss_account_id, cdp_endpoint, debug_port, user_data_dir, download_dir, host }。
//
// 参数:
//   pool            必填
//   bossAccountId   必填(boss_accounts.id)
//   userDataRoot    profile 根目录(config.tocUserDataRoot / userData);缺省兜底
//   basePort        起始端口(默认 9223)
//   host            默认 127.0.0.1
async function allocateBrowserInstanceForAccount({
  pool,
  bossAccountId,
  userDataRoot = null,
  basePort = DEFAULT_BASE_PORT,
  host = DEFAULT_HOST
} = {}) {
  const accountId = Number(bossAccountId);
  if (!Number.isInteger(accountId) || accountId <= 0) {
    throw new Error('allocate_browser_instance_invalid_account');
  }
  const { userDataDir, downloadDir } = profileDirsFor({ userDataRoot, bossAccountId: accountId });
  const skipPorts = new Set();

  // 至多重试 MAX_PORT_PROBE 次:每次重读已占端口(防并发新增)、选端口、尝试写回;
  // 命中 debug_port 唯一冲突(竞态)→ 把该端口加入 skip 重试下一个。
  for (let attempt = 0; attempt < MAX_PORT_PROBE; attempt += 1) {
    const usedPorts = await loadUsedPorts(pool, accountId);
    const port = pickPort({ usedPorts, basePort: Number(basePort) || DEFAULT_BASE_PORT, skipPorts });
    if (port === null) {
      throw new Error('allocate_browser_instance_no_free_port');
    }
    const endpoint = endpointFor(host, port);
    try {
      // browser_instances.boss_account_id 唯一:存量行 update,无行则 insert。
      // 先尝试 update(覆盖账号 1 的默认占位 9223,以及补已存在账号的端口)。
      const updated = await pool.query(
        `update browser_instances
            set cdp_endpoint = $2,
                debug_port = $3,
                user_data_dir = $4,
                download_dir = $5,
                host = $6,
                updated_at = current_timestamp
          where boss_account_id = $1
          returning id, boss_account_id, cdp_endpoint, debug_port, user_data_dir, download_dir, host`,
        [accountId, endpoint, port, userDataDir, downloadDir, host]
      );
      if (updated.rows[0]) return updated.rows[0];

      const inserted = await pool.query(
        `insert into browser_instances
           (boss_account_id, instance_name, cdp_endpoint, debug_port, user_data_dir, download_dir, host, status)
         values ($1, $2, $3, $4, $5, $6, $7, 'idle')
         returning id, boss_account_id, cdp_endpoint, debug_port, user_data_dir, download_dir, host`,
        [accountId, `账号#${accountId} Chrome`, endpoint, port, userDataDir, downloadDir, host]
      );
      return inserted.rows[0];
    } catch (error) {
      // debug_port 唯一约束冲突(并发分到同端口)→ 跳过该端口重试。
      const msg = String(error?.message || '');
      if (/unique|constraint|debug_port/i.test(msg)) {
        skipPorts.add(port);
        continue;
      }
      throw error;
    }
  }
  throw new Error('allocate_browser_instance_exhausted');
}

module.exports = {
  allocateBrowserInstanceForAccount,
  profileDirsFor,
  DEFAULT_BASE_PORT,
  DEFAULT_HOST
};
