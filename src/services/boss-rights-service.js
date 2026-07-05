'use strict';

const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');

const BOSS_RIGHTS_ENDPOINT = 'https://www.zhipin.com/wapi/zpblock/privilege/my/detail?from=';
const BOSS_RIGHTS_SOURCE = 'boss_privilege_my_detail';
// 官方每日沟通总量的可信下限:pickByText 正则 first-match 可能误配小额条目(如置顶/竞招类
// 个位数权益),total 还会回退 usedCount。低于此值一律视为解析误配,不得进入 targetSource=boss
// 或计划同步——否则日总闸被压缩到个位数,当天寻源实质停摆(欠打向)。
const MIN_PLAUSIBLE_CHAT_TOTAL = 10;

function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function safeJson(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function parseCountText(value) {
  const match = String(value || '').match(/-?\d+/);
  return match ? Number(match[0]) : null;
}

function normalizePrivilegeItem(item = {}) {
  return {
    desc: item.desc || item.name || '',
    count: Number.isFinite(Number(item.count)) ? Number(item.count) : null,
    unit: item.unit || '',
    used: parseCountText(item.used),
    total: parseCountText(item.limit) ?? parseCountText(item.usedCount),
    raw: item
  };
}

function pickByText(items, re) {
  return items.find((item) => re.test(String(item.desc || item.name || '')));
}

function normalizeBossRightsPayload(payload = {}) {
  const zpData = payload.zpData || payload.data?.zpData || payload;
  const accountPrivilege = Array.isArray(zpData.accountPrivilege) ? zpData.accountPrivilege[0] || {} : {};
  const dailyItems = (accountPrivilege.dailyPrivilege?.privileges || []).map(normalizePrivilegeItem);
  const usedItems = (zpData.currentPrivilegeUsed?.privileges || []).map(normalizePrivilegeItem);

  const dailyChat = pickByText(dailyItems, /沟通|打招呼/);
  const dailyView = pickByText(dailyItems, /查看/);
  const usedChat = pickByText(usedItems, /沟通|打招呼/);
  const usedView = pickByText(usedItems, /查看/);

  const chatTotal = dailyChat?.count > 0 ? dailyChat.count : (usedChat?.total > 0 ? usedChat.total : null);
  const chatUsed = usedChat?.used != null ? usedChat.used : null;
  const viewTotal = dailyView?.count > 0 ? dailyView.count : (usedView?.total > 0 ? usedView.total : null);
  const viewUsed = usedView?.used != null ? usedView.used : null;
  const scrapedAt = new Date().toISOString();

  return {
    ok: true,
    source: BOSS_RIGHTS_SOURCE,
    title: zpData.title || '我的权益',
    subTitle: accountPrivilege.subTitle || zpData.subTitle || '',
    scrapedAt,
    quotas: {
      chat: {
        total: chatTotal,
        used: chatUsed,
        remaining: chatTotal != null && chatUsed != null ? Math.max(0, chatTotal - chatUsed) : null,
        unit: dailyChat?.unit || usedChat?.raw?.unit || '个',
        desc: dailyChat?.desc || usedChat?.desc || '每日沟通总量'
      },
      view: {
        total: viewTotal,
        used: viewUsed,
        remaining: viewTotal != null && viewUsed != null ? Math.max(0, viewTotal - viewUsed) : null,
        unit: dailyView?.unit || usedView?.raw?.unit || '人',
        desc: dailyView?.desc || usedView?.desc || '每日主动查看'
      }
    },
    raw: {
      onlineJobCount: zpData.onlineJobCount ?? null,
      endDate: accountPrivilege.endDate || null,
      cityName: accountPrivilege.cityName || null
    }
  };
}

function bossRightsFetchExpression(url = BOSS_RIGHTS_ENDPOINT, timeoutMs = 5000) {
  const timeout = Math.max(1000, Math.min(15000, Math.floor(Number(timeoutMs) || 5000)));
  return `(() => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ${timeout});
    return fetch(${JSON.stringify(url)}, {
      method: 'GET',
      credentials: 'include',
      signal: controller.signal,
      headers: {
        'Accept': 'application/json, text/plain, */*',
        'X-Requested-With': 'XMLHttpRequest',
        'Referer': window.location.href
      }
    }).then(async (response) => {
      const data = await response.json().catch(() => null);
      return JSON.stringify({ ok: response.ok, status: response.status, data });
    }).catch((error) => JSON.stringify({ ok: false, error: String(error && error.message || error || 'UNKNOWN') }))
      .finally(() => clearTimeout(timer));
  })()`;
}

async function fetchBossRightsFromBrowser({ cdpClient, urlPrefix = 'https://www.zhipin.com/' } = {}) {
  if (!cdpClient) throw new Error('boss_cdp_client_required');
  const target = await cdpClient.resolveBossTarget({ urlPrefix, preferUrl: '/web/chat/index' });
  const result = await cdpClient.evaluate({
    targetId: target.id,
    urlPrefix,
    expression: bossRightsFetchExpression(BOSS_RIGHTS_ENDPOINT, 5000),
    timeoutMs: 6000,
    retries: 0
  });
  const rawValue = result?.value;
  const envelope = typeof rawValue === 'string' ? JSON.parse(rawValue) : rawValue;
  if (!envelope?.ok) {
    throw new Error(envelope?.status === 401 ? 'boss_api_auth_expired' : (envelope?.error || `boss_rights_fetch_failed:${envelope?.status || 'unknown'}`));
  }
  if (envelope.data?.code !== 0) {
    throw new Error(`boss_rights_api_failed:${envelope.data?.code ?? 'unknown'}`);
  }
  return normalizeBossRightsPayload(envelope.data);
}

async function upsertBossRightsSnapshot(pool, { bossAccountId, rights, now = new Date() } = {}) {
  const accountId = Number(bossAccountId) > 0 ? Number(bossAccountId) : DEFAULT_BOSS_ACCOUNT_ID;
  const scrapedAt = rights?.scrapedAt || now.toISOString();
  const snapshotDate = formatLocalDate(new Date(scrapedAt));
  const metrics = {
    source: rights?.source || BOSS_RIGHTS_SOURCE,
    title: rights?.title || '',
    subTitle: rights?.subTitle || '',
    raw: rights?.raw || {}
  };
  const quotas = {
    source: rights?.source || BOSS_RIGHTS_SOURCE,
    chat: rights?.quotas?.chat || {},
    view: rights?.quotas?.view || {}
  };
  await pool.query(
    `insert into boss_recruit_snapshots (boss_account_id, snapshot_date, metrics, quotas, scraped_at)
     values ($1, $2, $3, $4, $5)
     on conflict (boss_account_id, snapshot_date) do update set
       metrics = excluded.metrics,
       quotas = excluded.quotas,
       scraped_at = excluded.scraped_at`,
    [accountId, snapshotDate, metrics, quotas, scrapedAt]
  );
  return { bossAccountId: accountId, snapshotDate, metrics, quotas, scrapedAt };
}

async function getLatestBossRightsSnapshot(pool, bossAccountId = DEFAULT_BOSS_ACCOUNT_ID) {
  const accountId = Number(bossAccountId) > 0 ? Number(bossAccountId) : DEFAULT_BOSS_ACCOUNT_ID;
  const result = await pool.query(
    `select boss_account_id, snapshot_date, metrics, quotas, scraped_at
       from boss_recruit_snapshots
      where boss_account_id = $1
      order by scraped_at desc, id desc
      limit 1`,
    [accountId]
  );
  const row = result.rows[0];
  if (!row) return null;
  return {
    bossAccountId: Number(row.boss_account_id || accountId),
    snapshotDate: row.snapshot_date,
    metrics: safeJson(row.metrics, {}),
    quotas: safeJson(row.quotas, {}),
    scrapedAt: row.scraped_at
  };
}

async function getLatestBossChatQuotaTotal(pool, bossAccountId = DEFAULT_BOSS_ACCOUNT_ID) {
  const snapshot = await getLatestBossRightsSnapshot(pool, bossAccountId);
  const total = Number(snapshot?.quotas?.chat?.total);
  return Number.isFinite(total) && total >= MIN_PLAUSIBLE_CHAT_TOTAL ? Math.floor(total) : null;
}

function isSnapshotFresh(snapshot, maxAgeMs, now = new Date()) {
  if (!snapshot?.scrapedAt || !Number.isFinite(Number(maxAgeMs)) || Number(maxAgeMs) <= 0) return false;
  const t = new Date(snapshot.scrapedAt).getTime();
  return Number.isFinite(t) && now.getTime() - t < Number(maxAgeMs);
}

module.exports = {
  BOSS_RIGHTS_ENDPOINT,
  BOSS_RIGHTS_SOURCE,
  MIN_PLAUSIBLE_CHAT_TOTAL,
  normalizeBossRightsPayload,
  fetchBossRightsFromBrowser,
  upsertBossRightsSnapshot,
  getLatestBossRightsSnapshot,
  getLatestBossChatQuotaTotal,
  isSnapshotFresh
};
