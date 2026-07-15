const { spawn } = require('node:child_process');
const os = require('node:os');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { resolveHrScope } = require('../middleware/auth');
const { normalizeNonEmptyString } = require('../utils/strings');
const { buildCandidateExportWorkbook } = require('../services/excel-candidate-export');
const { buildZipArchive } = require('../services/zip-builder');
const {
  decodePublicAppSettings,
  getAppSetting,
  setAppSetting,
  mapTocRuntimeSetting,
  setRuntimeConfig
} = require('../services/app-settings-store');
const {
  hasTocLlmConfig,
  testOpenAiCompatibleLlmConnection
} = require('../services/llm-config');
const { sanitizeFileNameSegment, buildAttachmentDisposition, resolveResumePreviewPaths } = require('./_shared/resume-files');
const { normalizeCandidateIds, buildCandidateExportFileName } = require('./_shared/file-naming');
const { createAdminGuards } = require('./_shared/admin-guards');
const { getTocBusinessCounts } = require('./_shared/toc-stats');
const { createResolveBossAccountForHr, DEFAULT_BOSS_ACCOUNT_ID } = require('./_shared/resolve-boss-account');
const { allocateBrowserInstanceForAccount } = require('../services/browser-instance-allocator');
const { cdpFetch: defaultCdpFetch } = require('../services/cdp-fetch');
const { BossCdpClient } = require('../services/boss-cdp-client');
const { safeJson, LAST_ACTIVITY_SQLITE_EXPR, sqliteDateTimeExpr } = require('../services/toc-automation/helpers');
const { HomeReportService } = require('../services/home-report-service');
const { PlanService } = require('../services/plan-service');
const {
  MIN_PLAUSIBLE_CHAT_TOTAL,
  fetchBossRightsFromBrowser,
  getLatestBossRightsSnapshot,
  isSnapshotFresh,
  upsertBossRightsSnapshot
} = require('../services/boss-rights-service');

// --- group-private / cross-group helpers (inlined verbatim from app.js) ---

// 按 alias 'main' 给出每张业务表的账号过滤片段;未列出的表(app_settings 等本机配置)整表导出。
// 账号隔离备份:绝不把别账号的数据塞进当前账号的备份包。
function tocBackupAccountFilter(tableName) {
  switch (tableName) {
    case 'boss_accounts':
      return 'main.id = $1';
    case 'browser_instances':
    case 'account_risk_evidence':
    case 'jobs':
    case 'people':
    case 'candidate_sightings':
    case 'sourcing_runs':
    case 'boss_recruit_snapshots':
    case 'followup_image_sends':
    case 'resume_download_recoveries':
    case 'contact_recoveries':
    case 'recruitment_plans':
      return 'main.boss_account_id = $1';
    case 'job_candidates':
    case 'daily_job_stats':
      return 'main.job_id in (select id from jobs where boss_account_id = $1)';
    case 'candidate_messages':
    case 'candidate_actions':
    case 'candidate_attachments':
      return 'main.job_candidate_id in (select jc.id from job_candidates jc join jobs j on j.id = jc.job_id where j.boss_account_id = $1)';
    case 'sourcing_run_events':
      return 'main.run_id in (select id from sourcing_runs where boss_account_id = $1)';
    case 'plan_slots':
      return 'main.plan_id in (select id from recruitment_plans where boss_account_id = $1)';
    case 'plan_slot_jobs':
      return 'main.slot_id in (select s.id from plan_slots s join recruitment_plans p on p.id = s.plan_id where p.boss_account_id = $1)';
    case 'plan_slot_runs':
      return 'main.plan_id in (select id from recruitment_plans where boss_account_id = $1)';
    default:
      return null;
  }
}

async function buildTocSqliteBackupFiles(pool, bossAccountId) {
  const tableResult = await pool.query(`
    select name
    from sqlite_master
    where type = 'table'
      and name not like 'sqlite_%'
    order by name asc
  `);
  const tableNames = tableResult.rows.map((row) => row.name).filter(Boolean);
  const files = [];

  for (const tableName of tableNames) {
    const quotedName = `"${String(tableName).replace(/"/g, '""')}"`;
    const filter = bossAccountId != null ? tocBackupAccountFilter(tableName) : null;
    const result = filter
      ? await pool.query(`select main.* from ${quotedName} main where ${filter}`, [bossAccountId])
      : await pool.query(`select * from ${quotedName}`);
    const rows = tableName === 'app_settings'
      ? Object.entries(decodePublicAppSettings(result.rows))
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, value]) => ({ key, value }))
      : result.rows;
    files.push({
      name: `tables/${tableName}.json`,
      data: JSON.stringify(rows, null, 2)
    });
  }

  files.unshift({
    name: 'manifest.json',
    data: JSON.stringify({
      product: 'search-boss',
      mode: 'toc-sqlite',
      generatedAt: new Date().toISOString(),
      tables: tableNames
    }, null, 2)
  });

  return files;
}

// 仅这些顶层表带 boss_account_id;按账号删它们,子表(job_candidates/candidate_*/
// sourcing_run_events/plan_slot*/daily_job_stats)经 on delete cascade 连带清除。
// 顺序:followup_image_sends 与 sourcing_runs 都是 sourcing_run_events / candidate 的旁路,
// 先删无依赖的旁路表,再删 jobs/recruitment_plans/people 触发级联。
const TOC_WIPE_TOP_TABLES = [
  'account_risk_evidence',
  'candidate_sightings',
  'followup_image_sends',
  'boss_recruit_snapshots',
  'sourcing_runs',
  'recruitment_plans',
  'jobs',
  'people'
];

function countFromResult(result) {
  return Number(result?.rows?.[0]?.count || 0);
}

async function getTocWipeCounts(pool, bossAccountId) {
  const [base, messages, actions, attachments, sightings] = await Promise.all([
    getTocBusinessCounts(pool, bossAccountId),
    pool.query(
      `select count(*) as count
         from candidate_messages cm
         join job_candidates jc on jc.id = cm.job_candidate_id
         join jobs j on j.id = jc.job_id
        where j.boss_account_id = $1`,
      [bossAccountId]
    ),
    pool.query(
      `select count(*) as count
         from candidate_actions ca
         join job_candidates jc on jc.id = ca.job_candidate_id
         join jobs j on j.id = jc.job_id
        where j.boss_account_id = $1`,
      [bossAccountId]
    ),
    pool.query(
      `select count(*) as count
         from candidate_attachments ca
         join job_candidates jc on jc.id = ca.job_candidate_id
         join jobs j on j.id = jc.job_id
        where j.boss_account_id = $1`,
      [bossAccountId]
    ),
    pool.query('select count(*) as count from candidate_sightings where boss_account_id = $1', [bossAccountId])
  ]);

  return {
    ...base,
    messages: countFromResult(messages),
    actions: countFromResult(actions),
    attachments: countFromResult(attachments),
    sightings: countFromResult(sightings),
    resumeFiles: {
      references: 0,
      deleted: 0,
      missing: 0,
      failed: 0
    }
  };
}

async function collectTocResumeFilePaths(pool, bossAccountId) {
  const result = await pool.query(
    `select jc.resume_path as file_path
       from job_candidates jc
       join jobs j on j.id = jc.job_id
      where j.boss_account_id = $1
        and jc.resume_path is not null
        and trim(jc.resume_path) <> ''
      union
     select ca.stored_path as file_path
       from candidate_attachments ca
       join job_candidates jc on jc.id = ca.job_candidate_id
       join jobs j on j.id = jc.job_id
      where j.boss_account_id = $1
        and ca.stored_path is not null
        and trim(ca.stored_path) <> ''`,
    [bossAccountId]
  );

  const logicalPaths = new Set();
  for (const row of result.rows || []) {
    const logicalPath = String(row.file_path || '').trim();
    if (logicalPath) logicalPaths.add(logicalPath);
  }

  return {
    references: logicalPaths.size,
    entries: [...logicalPaths].map((logicalPath) => ({
      logicalPath,
      paths: [...new Set(resolveResumePreviewPaths(logicalPath))]
    }))
  };
}

async function deleteTocResumeFiles(fileEntries) {
  const summary = { deleted: 0, missing: 0, failed: 0 };
  for (const entry of fileEntries) {
    let touched = false;
    if (!entry.paths.length) {
      summary.failed += 1;
      continue;
    }

    for (const filePath of entry.paths) {
      try {
        const stat = await fs.lstat(filePath);
        if (!stat.isFile()) {
          summary.failed += 1;
          touched = true;
          continue;
        }
        await fs.unlink(filePath);
        summary.deleted += 1;
        touched = true;
      } catch (error) {
        if (error?.code === 'ENOENT') {
          continue;
        }
        summary.failed += 1;
        touched = true;
        console.warn(`[toc-data-wipe] failed to delete resume file ${filePath}: ${error.message}`);
      }
    }

    if (!touched) summary.missing += 1;
  }
  return summary;
}

// 账号隔离的业务数据清空:只清当前账号,绝不波及其它账号(高危:全库清空会误删别人数据)。
async function wipeTocBusinessData(pool, bossAccountId) {
  const resumeFiles = await collectTocResumeFilePaths(pool, bossAccountId);
  await pool.exec('begin immediate');
  try {
    for (const tableName of TOC_WIPE_TOP_TABLES) {
      await pool.query(`delete from ${tableName} where boss_account_id = $1`, [bossAccountId]);
    }
    await pool.query(
      `update browser_instances
          set current_run_id = null,
              status = 'idle',
              updated_at = current_timestamp
        where boss_account_id = $1`,
      [bossAccountId]
    );
    await pool.query(
      `update boss_accounts
          set pause_state = 'running',
              pause_started_at = null,
              pause_reason = null,
              pip_upserting_started_at = null,
              view_mode = 'normal',
              updated_at = current_timestamp
        where id = $1`,
      [bossAccountId]
    );
    await pool.exec('commit');
  } catch (error) {
    await pool.exec('rollback').catch(() => {});
    throw error;
  }

  const deleted = await deleteTocResumeFiles(resumeFiles.entries);
  return {
    resumeFiles: {
      references: resumeFiles.references,
      ...deleted
    }
  };
}

function resolveTocDataDirectory(pool, config = {}) {
  if (config.tocDataDir) {
    return path.resolve(config.tocDataDir);
  }
  if (pool?.databasePath && pool.databasePath !== ':memory:') {
    return path.dirname(path.resolve(pool.databasePath));
  }
  return path.resolve(process.cwd(), 'data');
}

function resolveTocExportDirectory(pool, config = {}) {
  if (config.tocExportDir) {
    return path.resolve(config.tocExportDir);
  }
  const homeDir = os.homedir && os.homedir();
  if (homeDir) {
    return path.join(homeDir, 'Downloads');
  }
  return path.join(resolveTocDataDirectory(pool, config), 'exports');
}

async function resolveUniqueFilePath(directory, fileName) {
  const ext = path.extname(fileName);
  const base = path.basename(fileName, ext);
  let candidatePath = path.join(directory, fileName);
  for (let suffix = 2; suffix < 1000; suffix += 1) {
    try {
      await fs.access(candidatePath);
      candidatePath = path.join(directory, `${base}_${suffix}${ext}`);
    } catch (error) {
      if (error && error.code === 'ENOENT') return candidatePath;
      throw error;
    }
  }
  return path.join(directory, `${base}_${Date.now()}${ext}`);
}

async function removeMacQuarantine(filePath) {
  if (process.platform !== 'darwin') return false;
  return new Promise((resolve) => {
    const child = spawn('xattr', ['-d', 'com.apple.quarantine', filePath], { stdio: 'ignore' });
    child.once('error', () => resolve(false));
    child.once('exit', (code) => resolve(code === 0));
  });
}

async function openLocalPath(targetPath) {
  const resolvedPath = path.resolve(targetPath);
  const [command, args] = process.platform === 'darwin'
    ? ['open', [resolvedPath]]
    : process.platform === 'win32'
      ? ['explorer', [resolvedPath]]
      : ['xdg-open', [resolvedPath]];

  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { detached: true, stdio: 'ignore' });
    child.once('error', reject);
    child.once('spawn', () => {
      child.unref();
      resolve({ ok: true, command });
    });
  });
}

function isBossLoginRequiredError(error) {
  const message = String(error?.message || '');
  return message === 'boss_login_required'
    || message === 'boss_api_auth_expired'
    || message.includes('boss_login_required')
    || message.includes('boss_api_auth_expired');
}

function bossLoginRequiredPayload(error) {
  return {
    error: 'boss_login_required',
    message: '请先在 BOSS 页面完成登录，再执行自动寻源。',
    loginStatus: error?.loginStatus || null
  };
}

function bossAuthBlockedPayload(error) {
  return {
    error: 'boss_auth_blocked',
    reason: error?.reason || 'boss_risk_verify_blocked',
    blockedUntil: error?.blockedUntil || null,
    message: 'BOSS 账号处于安全验证/风控停摆状态，请先在 Chrome 中完成验证后再同步职位。'
  };
}

function isAccountAutomationIneligibleError(error) {
  return error?.code === 'account_automation_ineligible' || error?.message === 'account_automation_ineligible';
}

function accountAutomationIneligiblePayload(error) {
  return {
    error: 'account_automation_ineligible',
    reason: error?.reason || 'account_automation_ineligible',
    accountSafety: error?.accountSafety || null,
    message: error?.accountSafety?.message || '该 BOSS 账号当前不可执行自动化，请先处理账号安全状态。'
  };
}

function normalizeInboxDrainLimit(value, fallback = 3) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(30, Math.max(1, Math.round(n)));
}

// 账号切换栏/新增向导用:列出各账号的展示态。jobCount 单 group-by 查询一次取齐;
// browserOnline 对每个实例端点做一次短超时 CDP /json/version 探活(失败/超时→false)。
async function probeBrowserOnline(endpoint, fetchCdp) {
  if (!endpoint) return false;
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 1500);
    const resp = await fetchCdp(`${endpoint}/json/version`, { signal: controller.signal });
    clearTimeout(timeout);
    await resp.json();
    return true;
  } catch (_) {
    return false;
  }
}

// skipProbe(?probe=0 轻量变体,契约 A4):跳过逐账号串行 CDP 探活(1.5s 超时/账号,
// 多账号离线时单拍可达 N×1.5s),browserOnline 置 null,其余字段逐字段一致
// (running 判定本就不依赖探活)。rail/account-scope chip 的 30s 轮询用;缺省仍探活。
async function listTocAccounts(pool, fetchCdp, { skipProbe = false, accountSafety = null } = {}) {
  const accountsResult = await pool.query(
    `select a.id, a.boss_login_name, a.display_name, a.status, a.auth_state, a.auth_reason,
            a.pause_state, a.view_mode, a.consent_accepted_at, a.last_login_at,
            a.bound_identity, a.bound_boss_user_id,
            bi.cdp_endpoint, bi.status as browser_status, bi.current_run_id
       from boss_accounts a
       left join browser_instances bi on bi.boss_account_id = a.id
      where a.status != 'provisioning'
      order by a.id asc`
  );
  const jobCountResult = await pool.query(
    'select boss_account_id, count(*) as count from jobs group by boss_account_id'
  );
  const planResult = await pool.query(
    `select id, boss_account_id, metadata
       from recruitment_plans
      where status != 'discarded'`
  );
  const jobCountByAccount = new Map();
  for (const row of jobCountResult.rows || []) {
    jobCountByAccount.set(Number(row.boss_account_id), Number(row.count || 0));
  }

  const authBlockByAccount = new Map();
  const nowMs = Date.now();
  for (const row of planResult.rows || []) {
    const block = safeJson(row.metadata, {}).authBlock;
    const blockedUntil = block?.blockedUntil ? new Date(block.blockedUntil).getTime() : 0;
    if (!block || !Number.isFinite(blockedUntil) || blockedUntil <= nowMs) continue;
    authBlockByAccount.set(Number(row.boss_account_id), {
      planId: Number(row.id),
      reason: block.reason || 'boss_risk_verify_blocked',
      blockedUntil: block.blockedUntil
    });
  }

  const accounts = [];
  for (const row of accountsResult.rows || []) {
    const browserOnline = skipProbe ? null : await probeBrowserOnline(row.cdp_endpoint, fetchCdp);
    const authBlock = authBlockByAccount.get(Number(row.id)) || null;
    const accountSafetyStatus = accountSafety?.getStatus
      ? await accountSafety.getStatus({ bossAccountId: Number(row.id) })
      : null;
    accounts.push({
      id: Number(row.id),
      bossLoginName: row.boss_login_name || null,
      displayName: row.display_name || null,
      status: row.status,
      authState: row.auth_state,
      authReason: row.auth_reason || null,
      pauseState: row.pause_state,
      viewMode: row.view_mode,
      consentAcceptedAt: row.consent_accepted_at || null,
      lastLoginAt: row.last_login_at || null,
      boundIdentity: row.bound_identity || null,
      boundBossUserId: row.bound_boss_user_id || null,
      identityBound: Boolean(row.bound_boss_user_id),
      identityBindingMissing: row.auth_state === 'active' && !row.bound_boss_user_id,
      cdpEndpoint: row.cdp_endpoint || null,
      browserOnline,
      authBlocked: Boolean(authBlock) || accountSafetyStatus?.status === 'hard_risk_gate',
      authBlock,
      accountSafety: accountSafetyStatus,
      jobCount: jobCountByAccount.get(Number(row.id)) || 0,
      // running = 该账号浏览器实例正在跑某个 run(current_run_id 非空)且账号未暂停。
      running: Boolean(row.current_run_id) && row.pause_state === 'running' && !authBlock && accountSafetyStatus?.automationEligible !== false
    });
  }
  return accounts;
}

// /api/toc:TOC local app status/settings/备份/导出/wipe/更新/LLM 测试/自动化触发(single-user SQLite mode)。
module.exports = function createTocRouter({ services, pool, config, settingsCodec, updateService }) {
  const router = express.Router();
  const { requireUpgradeStartGuard } = createAdminGuards({ pool });
  const resolveBossAccountForHr = createResolveBossAccountForHr(pool);
  // cdp client 工厂(可经 services.createBossCdpClient 注入,便于测试不触达真实浏览器):
  // 供「显示/隐藏浏览器」与「移除/放弃账号时优雅关浏览器」复用。
  const makeBossCdpClient = services.createBossCdpClient || ((opts) => new BossCdpClient(opts));
  const upgradeIntentToken = crypto.randomBytes(18).toString('hex');

  router.get('/status', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);

      const [
        bossAccount,
        browserInstance,
        settings,
        counts,
        accountSafetyStatus
      ] = await Promise.all([
        pool.query('select * from boss_accounts where id = $1 limit 1', [bossAccountId]),
        pool.query('select * from browser_instances where boss_account_id = $1 limit 1', [bossAccountId]),
        pool.query('select key, value from app_settings order by key asc'),
        getTocBusinessCounts(pool, bossAccountId),
        services.accountSafety?.getStatus ? services.accountSafety.getStatus({ bossAccountId }) : null
      ]);

      const runtime = services.runtimeState?.getState
        ? await services.runtimeState.getState({ bossAccountId })
        : {
            boss_account_id: bossAccountId,
            pause_state: bossAccount.rows[0]?.pause_state || 'running',
            view_mode: bossAccount.rows[0]?.view_mode || 'normal'
          };

      res.json({
        mode: 'toc-sqlite',
        bossAccount: bossAccount.rows[0] || null,
        browserInstance: browserInstance.rows[0] || null,
        runtime,
        accountSafety: accountSafetyStatus,
        settings: decodePublicAppSettings(settings.rows),
        counts: {
          jobs: counts.jobs,
          candidates: counts.candidates,
          planSlots: counts.planSlots,
          runs: counts.runs
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/account-safety/status', async (req, res, next) => {
    try {
      if (!services.accountSafety?.getStatus) {
        return res.status(501).json({ error: 'account_safety_not_configured' });
      }
      const bossAccountId = await resolveBossAccountForHr(req);
      const status = await services.accountSafety.getStatus({ bossAccountId });
      res.json({ ok: true, item: status });
    } catch (error) {
      next(error);
    }
  });

  router.post('/account-safety/hard-gate', async (req, res, next) => {
    try {
      if (!services.accountSafety?.openHardGate) {
        return res.status(501).json({ error: 'account_safety_not_configured' });
      }
      const bossAccountId = await resolveBossAccountForHr(req);
      const evidence = await services.accountSafety.openHardGate({
        bossAccountId,
        signalClass: req.body?.signalClass || 'manual_hard_gate',
        severity: req.body?.severity || 'hard',
        source: req.body?.source || 'manual_operator',
        hrMessage: req.body?.hrMessage || req.body?.message || null,
        recoveryHint: req.body?.recoveryHint || null,
        command: req.body?.command || null,
        diagnostics: req.body?.diagnostics || {}
      });
      const status = await services.accountSafety.getStatus({ bossAccountId });
      res.json({ ok: true, evidence, accountSafety: status });
    } catch (error) {
      next(error);
    }
  });

  router.post('/account-safety/recover', async (req, res, next) => {
    try {
      if (!services.accountSafety?.recoverHardGate) {
        return res.status(501).json({ error: 'account_safety_not_configured' });
      }
      if (req.body?.acknowledged !== true) {
        return res.status(400).json({
          error: 'recovery_confirmation_required',
          message: '恢复自动化需要点击确认恢复。'
        });
      }
      const bossAccountId = await resolveBossAccountForHr(req);
      const status = await services.accountSafety.recoverHardGate({
        bossAccountId,
        source: 'manual_recovery',
        diagnostics: req.body?.diagnostics || {}
      });
      res.json({ ok: true, accountSafety: status });
    } catch (error) {
      next(error);
    }
  });

  // --- BOSS 账号 CRUD/列举(供前端切换栏与新增向导;属"无需账号头"例外) ---

  const fetchCdpForAccounts = services.cdpFetch || defaultCdpFetch;
  const planForBossRights = services.plan || (pool ? new PlanService({ pool }) : null);

  async function syncPlanFromBossRightsSnapshot(bossAccountId, snapshot) {
    const total = Number(snapshot?.quotas?.chat?.total);
    // total 低于可信下限视为解析误配(误拿小额条目/已用量):快照照存,但绝不动计划,
    // 否则日总闸被压缩到个位数,当天寻源实质停摆。
    if (!planForBossRights?.syncOfficialDailyGreetLimit || !Number.isFinite(total) || total < MIN_PLAUSIBLE_CHAT_TOTAL) return null;
    return planForBossRights.syncOfficialDailyGreetLimit({
      bossAccountId,
      dailyLimit: total,
      source: 'boss'
    });
  }

  // 权益抓取失败不落快照 → isSnapshotFresh 永不新鲜 → 若无此闸,每次进首页/计划页都会
  // 对 zhipin 发一次真实请求(失败无归宿=本库反复出过的事故型)。进程内存态即可:
  // 重启丢失只是多试一次,仍有界。手动 force 不受冷却限制(用户显式点同步,单发有界)。
  const BOSS_RIGHTS_FAILURE_COOLDOWN_MS = 30 * 60 * 1000;
  const bossRightsFailureAt = new Map();

  // BOSS 风控拦截(plan.metadata.authBlock 未过期)期间不发权益请求:账号已被平台盯上时
  // 继续打 wapi 只会加深自动化画像。与停摆判定同源(listTocAccounts 的 authBlock 口径)。
  async function getActiveBossAuthBlock(bossAccountId) {
    const result = await pool.query(
      `select metadata from recruitment_plans where boss_account_id = $1 and status != 'discarded'`,
      [bossAccountId]
    );
    const nowMs = Date.now();
    for (const row of result.rows || []) {
      const block = safeJson(row.metadata, {}).authBlock;
      const blockedUntil = block?.blockedUntil ? new Date(block.blockedUntil).getTime() : 0;
      if (block && Number.isFinite(blockedUntil) && blockedUntil > nowMs) return block;
    }
    return null;
  }

  // profile 根目录:同 setup 路由口径(electron 注入 chromeUserDataDir=<userData>/chrome-profile)。
  function resolveUserDataRoot() {
    if (config?.tocUserDataRoot) return String(config.tocUserDataRoot);
    if (config?.chromeUserDataDir) return path.dirname(String(config.chromeUserDataDir));
    return null;
  }

  router.get('/accounts', async (req, res, next) => {
    try {
      const skipProbe = req.query.probe === '0' || req.query.probe === 'false';
      const accounts = await listTocAccounts(pool, fetchCdpForAccounts, { skipProbe, accountSafety: services.accountSafety || null });
      res.json({ ok: true, accounts });
    } catch (error) {
      next(error);
    }
  });

  // 新增账号:建 boss_accounts 行 + 分配独立端口/profile 的 browser_instances 行,返回新账号。
  // 与 setup boss-login/start({createAccount:true}) 同一套建账号逻辑;此处只建库,扫码/协议仍走
  // setup boss-login/{start(accountId),status,finish}。
  router.post('/accounts', async (req, res, next) => {
    try {
      const displayName = normalizeNonEmptyString(req.body?.displayName) || '新 BOSS 账号';
      const created = await pool.query(
        `insert into boss_accounts (display_name, status, auth_state, auth_reason)
         values ($1, 'provisioning', 'login_required', 'account_created')
         returning *`,
        [displayName]
      );
      const account = created.rows[0];
      const instance = await allocateBrowserInstanceForAccount({
        pool,
        bossAccountId: account.id,
        userDataRoot: resolveUserDataRoot()
      });
      res.status(201).json({ ok: true, account, browserInstance: instance });
    } catch (error) {
      next(error);
    }
  });

  // 移除招聘号:物理删除账号行,FK on delete cascade 一并清掉其浏览器实例/计划/职位/候选人/
  // 快照/跟进图等全部本地数据(腾出端口/实例)。
  //  - provisioning(新增向导半途放弃的临时账号):无条件删除(清理,本就没正式数据)。
  //  - 正式(active)招聘号:保护默认 #1 不可删、且至少保留一个 active(避免删到无账号可用)。
  // 需要使用其它 BOSS 账号请新增招聘号;重置身份绑定只能走 /api/setup/boss-login/unbind 且后端会拒绝已有业务数据的账号。
  router.delete('/accounts/:id', async (req, res, next) => {
    try {
      const accountId = Number(req.params.id);
      if (!Number.isInteger(accountId) || accountId <= 0) {
        return res.status(400).json({ error: 'invalid_account_id' });
      }
      const row = (await pool.query('select id, status from boss_accounts where id = $1 limit 1', [accountId])).rows[0];
      if (!row) {
        return res.status(404).json({ error: 'account_not_found' });
      }
      const isProvisioning = row.status === 'provisioning';
      const provisionalOnly = /^(1|true|yes|on)$/i.test(String(req.query.provisionalOnly || ''));
      if (provisionalOnly && !isProvisioning) {
        return res.status(409).json({
          error: 'account_not_provisioning',
          message: '该招聘号不是临时账号，不能按放弃新增流程删除。'
        });
      }
      if (!isProvisioning) {
        if (accountId === DEFAULT_BOSS_ACCOUNT_ID) {
          return res.status(400).json({
            error: 'default_account_not_removable',
            message: '默认招聘号不可移除;如需更换 BOSS 身份,请在该招聘号上重新登录。'
          });
        }
        const activeCount = Number(
          (await pool.query("select count(*) as n from boss_accounts where status = 'active'")).rows[0]?.n || 0
        );
        if (activeCount <= 1) {
          return res.status(400).json({ error: 'last_account_not_removable', message: '至少需要保留一个招聘号。' });
        }
      }
      // 删账号前取其浏览器实例端点,删除后优雅关掉该浏览器——放弃新增/移除招聘号都不留孤儿 Chrome。
      const instEndpoint = (await pool.query(
        'select cdp_endpoint from browser_instances where boss_account_id = $1 limit 1',
        [accountId]
      )).rows[0]?.cdp_endpoint || null;
      const counts = await getTocBusinessCounts(pool, accountId);
      await pool.query('delete from boss_accounts where id = $1', [accountId]);
      if (instEndpoint) {
        try {
          await makeBossCdpClient({ endpoint: instEndpoint }).closeBrowser({ endpoint: instEndpoint });
        } catch (_) { /* 浏览器没起/已关:best-effort,忽略 */ }
      }
      res.json({ ok: true, accountId, removed: true, provisional: isProvisioning, counts });
    } catch (error) {
      next(error);
    }
  });

  // 显示/隐藏当前招聘号的浏览器窗口(多账号多开时分辨哪个浏览器是哪个号):
  // action=show → 透明度恢复 + 最大化置前;action=hide → Windows 透明隐藏。
  // 对齐网招精灵:隐藏只调窗口 alpha,不 minimize,避免外接屏/远程桌面下 Chrome 被 Windows 判为
  // minimized/occluded 后停帧。
  router.post('/browser/window', async (req, res, next) => {
    try {
      const action = String(req.body?.action || '');
      if (action !== 'show' && action !== 'hide') {
        return res.status(400).json({ error: 'invalid_action', message: 'action 必须为 show 或 hide。' });
      }
      // body.accountId 指定某招聘号(切换栏快捷,可控非当前账号);缺省则当前账号(战报按钮)。
      const requested = Number(req.body?.accountId);
      const bossAccountId = (Number.isInteger(requested) && requested > 0)
        ? requested
        : await resolveBossAccountForHr(req);
      const inst = (await pool.query(
        'select cdp_endpoint from browser_instances where boss_account_id = $1 limit 1',
        [bossAccountId]
      )).rows[0];
      if (!inst?.cdp_endpoint) {
        return res.status(404).json({ error: 'browser_instance_not_found', message: '该招聘号还没有浏览器实例。' });
      }
      const client = makeBossCdpClient({ endpoint: inst.cdp_endpoint });
      if (action === 'hide') {
        const opacity = await client.setBrowserWindowOpacity({ alpha: 0 });
        return res.json({
          ok: true,
          action,
          bossAccountId,
          hideMode: 'opacity',
          message: opacity?.skipped
            ? '当前系统不支持透明隐藏，已避免最小化浏览器。'
            : '已透明隐藏浏览器，窗口未最小化，寻源仍可继续运行。',
          ...opacity
        });
      }
      let opacity = null;
      try {
        opacity = await client.setBrowserWindowOpacity({ alpha: 255 });
      } catch (error) {
        // show 不能因为透明度恢复失败而退化:至少沿用 CDP 最大化置前能力,便于人工找回窗口。
        opacity = { ok: false, error: error?.message || 'browser_window_opacity_unavailable' };
      }
      const result = await client.setBrowserWindowState({ state: 'maximized' });
      res.json({ ok: true, action, bossAccountId, opacity, ...result });
    } catch (error) {
      // 浏览器未运行/无可控页面 → 可读 409,不当 500。
      return res.status(409).json({
        error: 'browser_window_unavailable',
        message: '浏览器未运行或暂不可控,请确认该招聘号的浏览器已打开后重试。'
      });
    }
  });

  router.get('/boss-rights', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const snapshot = await getLatestBossRightsSnapshot(pool, bossAccountId);
      res.json({ ok: true, bossAccountId, rights: snapshot });
    } catch (error) {
      next(error);
    }
  });

  router.post('/boss-rights/sync', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const force = req.body?.force === true;
      // 自动同步至少 24h 一次;不接受 query 绕过缓存。只有显式手动 force=true 才跳过缓存。
      const requestedMaxAgeHours = Number(req.body?.maxAgeHours ?? 24);
      const maxAgeHours = Number.isFinite(requestedMaxAgeHours) && requestedMaxAgeHours > 0
        ? Math.max(24, requestedMaxAgeHours)
        : 24;
      const maxAgeMs = maxAgeHours * 60 * 60 * 1000;
      const cached = await getLatestBossRightsSnapshot(pool, bossAccountId);
      if (!force && isSnapshotFresh(cached, maxAgeMs)) {
        // 缓存命中仍要同步计划:权益快照是计划每日上限真源;不打 BOSS,但要修复老计划/新建计划
        // 尚未套用最新官方总量的场景。PlanService 内部有幂等闸,同额度不会反复磨平岗位配比。
        const planSync = await syncPlanFromBossRightsSnapshot(bossAccountId, cached);
        return res.json({ ok: true, bossAccountId, cached: true, rights: cached, planSync });
      }
      if (!force) {
        const authBlock = await getActiveBossAuthBlock(bossAccountId);
        if (authBlock) {
          return res.json({ ok: true, bossAccountId, cached: true, skipped: 'auth_blocked', rights: cached, planSync: null });
        }
        const failedAt = bossRightsFailureAt.get(Number(bossAccountId)) || 0;
        if (Date.now() - failedAt < BOSS_RIGHTS_FAILURE_COOLDOWN_MS) {
          return res.json({ ok: true, bossAccountId, cached: true, skipped: 'failure_cooldown', rights: cached, planSync: null });
        }
      }

      const inst = (await pool.query(
        'select cdp_endpoint from browser_instances where boss_account_id = $1 limit 1',
        [bossAccountId]
      )).rows[0];
      if (!inst?.cdp_endpoint) {
        return res.status(404).json({ error: 'browser_instance_not_found', message: '该招聘号还没有浏览器实例。' });
      }
      const client = makeBossCdpClient({ endpoint: inst.cdp_endpoint });
      let rights;
      try {
        rights = await fetchBossRightsFromBrowser({
          cdpClient: client,
          urlPrefix: config?.bossCdpTargetUrlPrefix || 'https://www.zhipin.com/'
        });
      } catch (error) {
        bossRightsFailureAt.set(Number(bossAccountId), Date.now());
        throw error;
      }
      bossRightsFailureAt.delete(Number(bossAccountId));
      const snapshot = await upsertBossRightsSnapshot(pool, { bossAccountId, rights });
      const planSync = await syncPlanFromBossRightsSnapshot(bossAccountId, snapshot);
      res.json({ ok: true, bossAccountId, cached: false, rights: snapshot, planSync });
    } catch (error) {
      next(error);
    }
  });

  router.get('/report-stats', async (req, res, next) => {
    try {
      if (!services.candidates?.getDailyReportStats) {
        return res.status(501).json({ error: 'report_stats_unavailable' });
      }
      const scope = resolveHrScope(req) || {};
      const bossAccountId = await resolveBossAccountForHr(req);
      const stats = await services.candidates.getDailyReportStats({
        date: req.query.date,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId,
        bossAccountId
      });
      res.json({ stats });
    } catch (error) {
      next(error);
    }
  });

  // --- 首页工作台 P1 只读聚合(契约 §A2/A3/A5;纯读,不碰 tick/寻源/复聊) ---
  // 组合根注入 services.homeReport;未注入时(最小 createApp/单测)按需自建,
  // cdpFetch 沿用 accounts 探活同一注入点(services.cdpFetch),便于测试桩。
  // 无 pool 的纯 mock 应用(部分旧单测)下不可自建 → 路由回 501,与 report-stats 同款兜底。
  const homeReport = services.homeReport || (pool
    ? new HomeReportService({
      pool,
      planService: services.plan,
      runtimeStateService: services.runtimeState,
      cdpFetch: fetchCdpForAccounts
    })
    : null);

  router.get('/report-timeline', async (req, res, next) => {
    try {
      if (!homeReport) return res.status(501).json({ error: 'home_report_unavailable' });
      const bossAccountId = await resolveBossAccountForHr(req);
      res.json(await homeReport.getReportTimeline({ bossAccountId, date: req.query.date }));
    } catch (error) {
      next(error);
    }
  });

  router.get('/report-byjob', async (req, res, next) => {
    try {
      if (!homeReport) return res.status(501).json({ error: 'home_report_unavailable' });
      const bossAccountId = await resolveBossAccountForHr(req);
      res.json(await homeReport.getReportByJob({ bossAccountId, date: req.query.date }));
    } catch (error) {
      next(error);
    }
  });

  // A7:近 N 天完成度条带+周对周结论(days 服务端钳制 1..28;只读,进页取一次不进轮询)
  router.get('/report-trend', async (req, res, next) => {
    try {
      if (!homeReport) return res.status(501).json({ error: 'home_report_unavailable' });
      const bossAccountId = await resolveBossAccountForHr(req);
      res.json(await homeReport.getReportTrend({ bossAccountId, days: req.query.days }));
    } catch (error) {
      next(error);
    }
  });

  // A8:分析页岗位效率对比(近 N 天账本打招呼 + cohort 转化,days 钳制 1..28;纯 SELECT)
  router.get('/report-byjob-range', async (req, res, next) => {
    try {
      if (!homeReport) return res.status(501).json({ error: 'home_report_unavailable' });
      const bossAccountId = await resolveBossAccountForHr(req);
      res.json(await homeReport.getReportByJobRange({ bossAccountId, days: req.query.days }));
    } catch (error) {
      next(error);
    }
  });

  router.get('/agent-status', async (req, res, next) => {
    try {
      if (!homeReport) return res.status(501).json({ error: 'home_report_unavailable' });
      const bossAccountId = await resolveBossAccountForHr(req);
      res.json(await homeReport.getAgentStatus({ bossAccountId }));
    } catch (error) {
      next(error);
    }
  });

  router.get('/update/status', async (_req, res, next) => {
    try {

      const status = await updateService.getStatus();
      res.json({ ...status, upgradeIntentToken });
    } catch (error) {
      next(error);
    }
  });

  router.post('/update/check', async (_req, res, next) => {
    try {

      const update = await updateService.checkForUpdate();
      res.json(update);
    } catch (error) {
      next(error);
    }
  });

  router.post('/update/start', async (req, res, next) => {
    try {

      const version = req.body?.version || req.body?.targetVersion;
      if (!version) {
        return res.status(400).json({
          error: 'target_version_required',
          message: '请先检查更新并指定明确目标版本。'
        });
      }

      if (!requireUpgradeStartGuard(req, res)) return;
      if (req.get('x-search-boss-upgrade-token') !== upgradeIntentToken) {
        return res.status(403).json({
          error: 'upgrade_token_required',
          message: '升级操作需要当前页面的确认令牌。'
        });
      }

      const job = await updateService.startOnlineUpgrade(version);
      res.status(202).json(job);
    } catch (error) {
      next(error);
    }
  });

  router.post('/llm/test', async (req, res, next) => {
    try {

      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const [savedBase, savedKey, savedModel] = await Promise.all([
        getAppSetting(pool, 'llm_base_url', settingsCodec),
        getAppSetting(pool, 'llm_api_key', settingsCodec),
        getAppSetting(pool, 'llm_model', settingsCodec)
      ]);
      const apiBase = normalizeNonEmptyString(body.apiBase) || normalizeNonEmptyString(savedBase);
      const apiKey = normalizeNonEmptyString(body.apiKey) || normalizeNonEmptyString(savedKey);
      const model = normalizeNonEmptyString(body.model) || normalizeNonEmptyString(savedModel);

      if (!apiBase || !apiKey || !model) {
        return res.status(400).json({
          error: 'llm_config_required',
          message: '请填写 LLM 接口地址、模型名称和 API Key 后再测试。'
        });
      }

      const tester = services.llmConnectivityTester?.testConnection
        ? services.llmConnectivityTester
        : { testConnection: testOpenAiCompatibleLlmConnection };
      const result = await tester.testConnection({ apiBase, apiKey, model });
      res.json({ ok: true, ...result });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/settings', async (req, res, next) => {
    try {
      const body = req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {};
      const entries = Object.entries(body)
        .filter(([key]) => /^[a-zA-Z0-9_.:-]{1,80}$/.test(key) && !String(key).startsWith('local_pin_'));
      let llmRuntimeChanged = false;
      for (const [key, value] of entries) {
        await setAppSetting(pool, key, value, settingsCodec);
        const runtimeSetting = mapTocRuntimeSetting(key, value);
        if (runtimeSetting) {
          await setRuntimeConfig(pool, runtimeSetting.key, runtimeSetting.value, settingsCodec);
          llmRuntimeChanged = true;
        }
      }
      if (llmRuntimeChanged && typeof services.onLlmSettingsChanged === 'function') {
        services.onLlmSettingsChanged();
      }
      if (typeof services.onTocSettingsChanged === 'function') {
        await services.onTocSettingsChanged();
      }
      const settings = await pool.query('select key, value from app_settings order by key asc');
      res.json({ ok: true, settings: decodePublicAppSettings(settings.rows) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/data/backup', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const files = await buildTocSqliteBackupFiles(pool, bossAccountId);
      const archive = buildZipArchive(files);
      const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+$/, '').replace('T', '-');
      const fileName = `search-boss-toc-backup-${stamp}.zip`;

      res.type('application/zip');
      res.set('Content-Length', String(archive.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'search-boss-toc-backup.zip'));
      res.send(archive);
    } catch (error) {
      next(error);
    }
  });

  router.post('/data/export-xlsx', async (req, res, next) => {
    try {
      if (!services.candidates?.listCandidatesForExport) {
        return res.status(503).json({ error: 'candidate_service_unavailable' });
      }

      const bossAccountId = await resolveBossAccountForHr(req);
      const idResult = await pool.query(
        `select jc.id
           from job_candidates jc
           join jobs j on j.id = jc.job_id
          where j.boss_account_id = $1
          order by ${sqliteDateTimeExpr(LAST_ACTIVITY_SQLITE_EXPR)} desc, jc.id desc
          limit 5001`,
        [bossAccountId]
      );
      const candidateIds = idResult.rows.map((row) => Number(row.id)).filter(Boolean);

      if (candidateIds.length > 5000) {
        return res.status(400).json({
          error: 'candidate_export_too_many',
          message: '单次最多支持导出 5000 条候选人，请先清理或筛选后再导出。'
        });
      }

      const records = await services.candidates.listCandidatesForExport({ candidateIds, bossAccountId });
      const buffer = await buildCandidateExportWorkbook({
        records,
        includeHrName: false,
        timezone: 'Asia/Shanghai'
      });
      const fileName = buildCandidateExportFileName();

      res.type('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.set('Content-Length', String(buffer.length));
      res.set('Content-Disposition', buildAttachmentDisposition(fileName, 'candidate-list.xlsx'));
      res.set('X-Candidate-Export-Count', String(records.length));
      res.send(buffer);
    } catch (error) {
      next(error);
    }
  });

  router.post('/candidates/export-xlsx/save', async (req, res, next) => {
    try {
      if (!services.candidates?.listCandidatesForExport) {
        return res.status(503).json({ error: 'candidate_service_unavailable' });
      }
      const bossAccountId = await resolveBossAccountForHr(req);

      let candidateIds;
      if (Object.prototype.hasOwnProperty.call(req.body || {}, 'ids')) {
        candidateIds = normalizeCandidateIds(req.body?.ids);
        if (!candidateIds.length) {
          return res.status(400).json({
            error: 'candidate_ids_required',
            message: '请先选择需要导出的候选人。'
          });
        }
      } else {
        // 全量本地导出:必须经 jobs.boss_account_id 过滤到当前账号,否则会导出他账号候选人名单。
        const idResult = await pool.query(
          `select jc.id
             from job_candidates jc
             join jobs j on j.id = jc.job_id
            where j.boss_account_id = $1
            order by ${sqliteDateTimeExpr(LAST_ACTIVITY_SQLITE_EXPR)} desc, jc.id desc
            limit 5001`,
          [bossAccountId]
        );
        candidateIds = idResult.rows.map((row) => Number(row.id)).filter(Boolean);
      }

      if (candidateIds.length > 5000) {
        return res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持导出 5000 条候选人，请收紧筛选条件后重试。'
        });
      }

      const records = await services.candidates.listCandidatesForExport({ candidateIds, bossAccountId });
      const buffer = await buildCandidateExportWorkbook({
        records,
        includeHrName: false,
        timezone: 'Asia/Shanghai'
      });
      const exportDir = resolveTocExportDirectory(pool, config);
      await fs.mkdir(exportDir, { recursive: true });
      const fileName = buildCandidateExportFileName();
      const filePath = await resolveUniqueFilePath(exportDir, fileName);
      await fs.writeFile(filePath, buffer);
      const quarantineRemoved = await removeMacQuarantine(filePath);

      res.json({
        ok: true,
        path: filePath,
        fileName: path.basename(filePath),
        count: records.length,
        quarantineRemoved
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/data/reveal', async (_req, res, next) => {
    try {

      const dataDir = resolveTocDataDirectory(pool, config);
      await fs.mkdir(dataDir, { recursive: true });
      const opener = services.localFileOpener?.openPath
        ? services.localFileOpener
        : { openPath: openLocalPath };
      const openResult = await opener.openPath(dataDir);
      res.json({
        ok: true,
        path: dataDir,
        opened: openResult?.ok !== false
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/data/wipe', async (req, res, next) => {
    try {

      if (req.body?.confirmation !== '清空数据' || req.body?.acknowledged !== true) {
        return res.status(400).json({
          error: 'wipe_confirmation_required',
          message: '清空本地数据需要输入确认文本并勾选不可撤销确认。'
        });
      }

      const bossAccountId = await resolveBossAccountForHr(req);
      const counts = await getTocWipeCounts(pool, bossAccountId);
      const wipeResult = await wipeTocBusinessData(pool, bossAccountId);
      res.json({
        ok: true,
        counts: {
          ...counts,
          resumeFiles: wipeResult.resumeFiles
        }
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/jobs/sync', async (req, res, next) => {
    try {
      if (!services.tocAutomation?.startJobSync) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      const bossAccountId = await resolveBossAccountForHr(req);
      const result = await services.tocAutomation.startJobSync({ bossAccountId, manual: true });
      res.json(result);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (error.message === 'boss_auth_blocked' || error.code === 'boss_auth_blocked') {
        return res.status(409).json(bossAuthBlockedPayload(error));
      }
      if (isAccountAutomationIneligibleError(error)) {
        return res.status(409).json(accountAutomationIneligiblePayload(error));
      }
      next(error);
    }
  });

  router.post('/source/run-once', async (req, res, next) => {
    try {
      if (!services.tocAutomation?.startSourceOnce) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      if (!await hasTocLlmConfig({ pool, config })) {
        return res.status(400).json({
          error: 'llm_config_required',
          message: '请先在设置中完成 LLM 接口地址、模型名称和 API Key 配置并测试保存，再发起寻源。'
        });
      }
      const bossAccountId = await resolveBossAccountForHr(req);
      const result = await services.tocAutomation.startSourceOnce({
        jobKey: req.body?.jobKey || null,
        targetCount: Number.isFinite(Number(req.body?.targetCount)) ? Number(req.body.targetCount) : null,
        reason: 'manual',
        bossAccountId
      });
      const { finished: _finished, ...payload } = result;
      res.json(payload);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (isAccountAutomationIneligibleError(error)) {
        return res.status(409).json(accountAutomationIneligiblePayload(error));
      }
      if (error.message === 'job_not_found') {
        return res.status(404).json({ error: 'job_not_found', message: '请先同步 BOSS 职位。' });
      }
      if (error.message === 'job_not_open') {
        return res.status(409).json({
          error: 'job_not_open',
          message: '寻源只针对 BOSS「开放中」的职位；当前职位不在开放中（待开放/审核未通过/已关闭），请先在 BOSS 上开放职位。'
        });
      }
      if (error.message === 'run_already_active') {
        return res.status(409).json({
          error: 'run_already_active',
          runId: error.runId || null,
          message: '当前已有寻源/跟进任务在执行，请等待完成后再发起新的手动寻源。'
        });
      }
      if (error.message === 'source_loop_not_configured') {
        return res.status(503).json({ error: 'source_loop_not_configured', message: 'BOSS 自动化未启用。' });
      }
      next(error);
    }
  });

  router.post('/inbox-drain/run-once', async (req, res, next) => {
    try {
      if (!services.tocAutomation?.startInboxDrainOnce) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      const bodyMax = req.body && Object.prototype.hasOwnProperty.call(req.body, 'maxThreads')
        ? req.body.maxThreads
        : null;
      const savedMax = bodyMax == null
        ? await getAppSetting(pool, 'manual_inbox_drain_limit')
        : null;
      const maxThreads = normalizeInboxDrainLimit(bodyMax == null ? savedMax : bodyMax, 3);
      const bossAccountId = await resolveBossAccountForHr(req);
      const result = await services.tocAutomation.startInboxDrainOnce({
        maxThreads,
        reason: 'manual',
        bossAccountId
      });
      const { finished: _finished, ...payload } = result;
      res.json({ ...payload, maxThreads });
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (isAccountAutomationIneligibleError(error)) {
        return res.status(409).json(accountAutomationIneligiblePayload(error));
      }
      if (error.message === 'run_already_active') {
        return res.status(409).json({
          error: 'run_already_active',
          runId: error.runId || null,
          message: '当前已有寻源/跟进任务在执行，请等待完成后再处理新回复。'
        });
      }
      if (error.message === 'job_not_found') {
        return res.status(404).json({ error: 'job_not_found', message: '请先同步 BOSS 职位。' });
      }
      if (error.message === 'followup_loop_not_configured') {
        return res.status(503).json({ error: 'followup_loop_not_configured', message: 'BOSS 消息处理未启用。' });
      }
      next(error);
    }
  });

  return router;
};
