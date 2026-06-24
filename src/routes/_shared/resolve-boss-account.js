// 解析当前请求归属的 BOSS 账号 id(= boss_accounts.id)。
//
// 多账号:前端在 /api/* 请求注入头 X-Boss-Account-Id。解析优先级:
//   1) 请求头 x-boss-account-id 为正整数且 boss_accounts 存在该行 → 用之;
//   2) 否则回退 select min(id) from boss_accounts where status='active';
//   3) 再不行(库里没有任何账号)回退 1。
//
// 兼容既有调用点:有的传 req(对象,带 .header),有的直接传 hrAccountId 值/null。
//   - 入参是对象且能取到头 → 走头解析;
//   - 入参是正整数 → 当作显式 bossAccountId(校验存在,不存在则回退);
//   - 入参 null/undefined/非法 → 回退默认账号。
function createResolveBossAccountForHr(pool) {
  return async function resolveBossAccountForHr(input) {
    const headerId = readBossAccountIdFromHeader(input);
    if (headerId != null) {
      const ok = await accountExists(pool, headerId);
      if (ok) return headerId;
      return resolveDefaultBossAccountId(pool);
    }

    // 非 req 对象:可能是显式 bossAccountId(正整数)或 hrAccountId 透传(ToC 下当作账号 id)。
    const explicitId = toPositiveInt(input);
    if (explicitId != null) {
      const ok = await accountExists(pool, explicitId);
      if (ok) return explicitId;
    }

    return resolveDefaultBossAccountId(pool);
  };
}

function readBossAccountIdFromHeader(input) {
  if (!input || typeof input !== 'object') return null;
  if (typeof input.header !== 'function' && typeof input.get !== 'function' && !input.headers && !input.query) {
    return null;
  }
  let raw = null;
  if (typeof input.header === 'function') {
    raw = input.header('x-boss-account-id');
  } else if (typeof input.get === 'function') {
    raw = input.get('x-boss-account-id');
  } else if (input.headers) {
    raw = input.headers['x-boss-account-id'];
  }
  const headerId = toPositiveInt(raw);
  if (headerId != null) return headerId;
  // 直链 URL(<img src> 等)无法带头,退而读 ?bossAccountId= 查询参数。
  return input.query ? toPositiveInt(input.query.bossAccountId) : null;
}

function toPositiveInt(value) {
  if (value == null) return null;
  const n = Number(value);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

async function accountExists(pool, id) {
  if (!pool) return false;
  try {
    const result = await pool.query('select id from boss_accounts where id = $1 limit 1', [id]);
    return Boolean(result.rows[0]);
  } catch (_) {
    return false;
  }
}

async function resolveDefaultBossAccountId(pool) {
  if (!pool) return 1;
  try {
    const result = await pool.query(
      "select min(id) as id from boss_accounts where status = 'active'"
    );
    const id = toPositiveInt(result.rows[0]?.id);
    if (id != null) return id;
  } catch (_) {
    /* fallthrough */
  }
  return 1;
}

// service 层缺省回退账号:路由层未传 bossAccountId 时(纯内部/单测路径)用它,不查库。
const DEFAULT_BOSS_ACCOUNT_ID = 1;

module.exports = {
  createResolveBossAccountForHr,
  resolveDefaultBossAccountId,
  DEFAULT_BOSS_ACCOUNT_ID
};
