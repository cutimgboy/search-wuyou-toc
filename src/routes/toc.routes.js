const { spawn } = require('node:child_process');
const os = require('node:os');
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { resolveHrScope } = require('../middleware/auth');
const { isSqlitePool } = require('../db/sqlite-pool');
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
const { sanitizeFileNameSegment, buildAttachmentDisposition } = require('./_shared/resume-files');
const { normalizeCandidateIds, buildCandidateExportFileName } = require('./_shared/file-naming');

// --- group-private / cross-group helpers (inlined verbatim from app.js) ---

function normalizePin(value) {
  const pin = typeof value === 'string' ? value.trim() : '';
  return /^\d{6}$/.test(pin) ? pin : null;
}

function createPinHash(pin, { salt = crypto.randomBytes(16).toString('hex'), iterations = 120000 } = {}) {
  const hash = crypto.pbkdf2Sync(pin, salt, iterations, 32, 'sha256').toString('hex');
  return { hash, salt, iterations };
}

async function getLocalPinRecord(pool) {
  const [hash, salt, iterations] = await Promise.all([
    getAppSetting(pool, 'local_pin_hash'),
    getAppSetting(pool, 'local_pin_salt'),
    getAppSetting(pool, 'local_pin_iterations')
  ]);
  if (!hash || !salt) return null;
  return {
    hash: String(hash),
    salt: String(salt),
    iterations: Number(iterations) || 120000
  };
}

function verifyLocalPin(pin, record) {
  if (!record?.hash || !record?.salt) return false;
  const expected = Buffer.from(record.hash, 'hex');
  const actual = Buffer.from(createPinHash(pin, {
    salt: record.salt,
    iterations: record.iterations
  }).hash, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function buildTocSqliteBackupFiles(pool) {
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
    const result = await pool.query(`select * from ${quotedName}`);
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

async function getTocBusinessCounts(pool) {
  const [jobs, candidates, runs, planSlots] = await Promise.all([
    pool.query('select count(*) as count from jobs'),
    pool.query('select count(*) as count from job_candidates'),
    pool.query('select count(*) as count from sourcing_runs'),
    pool.query('select count(*) as count from plan_slots')
  ]);
  return {
    jobs: Number(jobs.rows[0]?.count || 0),
    candidates: Number(candidates.rows[0]?.count || 0),
    runs: Number(runs.rows[0]?.count || 0),
    planSlots: Number(planSlots.rows[0]?.count || 0)
  };
}

const TOC_WIPE_TABLES = [
  'followup_image_sends',
  'candidate_attachments',
  'candidate_actions',
  'candidate_messages',
  'job_candidates',
  'people',
  'sourcing_run_events',
  'sourcing_runs',
  'daily_job_stats',
  'boss_recruit_snapshots',
  'plan_slot_jobs',
  'plan_slot_runs',
  'plan_slots',
  'recruitment_plans',
  'jobs'
];

async function wipeTocBusinessData(pool) {
  await pool.exec('begin immediate');
  try {
    for (const tableName of TOC_WIPE_TABLES) {
      await pool.query(`delete from ${tableName}`);
    }
    await pool.query(
      `update browser_instances
          set current_run_id = null,
              status = 'idle',
              updated_at = current_timestamp
        where id = 1`
    );
    await pool.query(
      `update boss_accounts
          set pause_state = 'running',
              pause_started_at = null,
              pause_reason = null,
              pip_upserting_started_at = null,
              view_mode = 'normal',
              updated_at = current_timestamp
        where id = 1`
    );
    await pool.exec('commit');
  } catch (error) {
    await pool.exec('rollback').catch(() => {});
    throw error;
  }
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
  return error?.message === 'boss_login_required'
    || String(error?.message || '').includes('boss_login_required');
}

function bossLoginRequiredPayload(error) {
  return {
    error: 'boss_login_required',
    message: '请先在 BOSS 页面完成登录，再执行自动寻源。',
    loginStatus: error?.loginStatus || null
  };
}

function normalizeInboxDrainLimit(value, fallback = 3) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return Math.min(30, Math.max(1, Math.round(n)));
}

// /api/toc:TOC local app status/settings/PIN/备份/导出/wipe/更新/LLM 测试/自动化触发(single-user SQLite mode)。
module.exports = function createTocRouter({ services, pool, config, settingsCodec, updateService }) {
  const router = express.Router();

  router.get('/pin/status', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      const record = await getLocalPinRecord(pool);
      res.json({ ok: true, enabled: Boolean(record) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/pin/set', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const pin = normalizePin(req.body?.pin);
      if (!pin) {
        return res.status(400).json({ error: 'invalid_pin_shape' });
      }

      const existing = await getLocalPinRecord(pool);
      if (existing) {
        const oldPin = normalizePin(req.body?.oldPin);
        if (!oldPin) {
          return res.status(400).json({ error: 'old_pin_required' });
        }
        if (!verifyLocalPin(oldPin, existing)) {
          return res.status(401).json({ error: 'invalid_old_pin' });
        }
      }

      const nextPin = createPinHash(pin);
      await Promise.all([
        setAppSetting(pool, 'local_pin_hash', nextPin.hash),
        setAppSetting(pool, 'local_pin_salt', nextPin.salt),
        setAppSetting(pool, 'local_pin_iterations', nextPin.iterations)
      ]);
      res.json({ ok: true, enabled: true });
    } catch (error) {
      next(error);
    }
  });

  router.post('/pin/verify', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const record = await getLocalPinRecord(pool);
      if (!record) {
        return res.json({ ok: true, unlocked: true });
      }

      const pin = normalizePin(req.body?.pin);
      if (!pin || !verifyLocalPin(pin, record)) {
        return res.status(401).json({ error: 'invalid_pin' });
      }

      res.json({ ok: true, unlocked: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/status', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const [
        bossAccount,
        browserInstance,
        settings,
        jobCount,
        candidateCount,
        planSlotCount,
        runCount
      ] = await Promise.all([
        pool.query('select * from boss_accounts where id = 1 limit 1'),
        pool.query('select * from browser_instances where id = 1 limit 1'),
        pool.query('select key, value from app_settings order by key asc'),
        pool.query('select count(*) as count from jobs'),
        pool.query('select count(*) as count from job_candidates'),
        pool.query('select count(*) as count from plan_slots'),
        pool.query('select count(*) as count from sourcing_runs')
      ]);

      const runtime = services.runtimeState?.getState
        ? await services.runtimeState.getState({ bossAccountId: 1 })
        : {
            boss_account_id: 1,
            pause_state: bossAccount.rows[0]?.pause_state || 'running',
            view_mode: bossAccount.rows[0]?.view_mode || 'normal'
          };

      res.json({
        mode: 'toc-sqlite',
        bossAccount: bossAccount.rows[0] || null,
        browserInstance: browserInstance.rows[0] || null,
        runtime,
        settings: decodePublicAppSettings(settings.rows),
        counts: {
          jobs: Number(jobCount.rows[0]?.count || 0),
          candidates: Number(candidateCount.rows[0]?.count || 0),
          planSlots: Number(planSlotCount.rows[0]?.count || 0),
          runs: Number(runCount.rows[0]?.count || 0)
        }
      });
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
      const stats = await services.candidates.getDailyReportStats({
        date: req.query.date,
        hrAccountId: scope.hrAccountId,
        departmentId: scope.departmentId
      });
      res.json({ stats });
    } catch (error) {
      next(error);
    }
  });

  router.get('/update/status', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const status = await updateService.getStatus();
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  router.post('/update/check', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const update = await updateService.checkForUpdate();
      res.json(update);
    } catch (error) {
      next(error);
    }
  });

  router.post('/update/start', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const version = req.body?.version || req.body?.targetVersion;
      if (!version) {
        return res.status(400).json({
          error: 'target_version_required',
          message: '请先检查更新并指定明确目标版本。'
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
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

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
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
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

  router.post('/data/backup', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      const files = await buildTocSqliteBackupFiles(pool);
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

  router.post('/data/export-xlsx', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.candidates?.listCandidatesForExport) {
        return res.status(503).json({ error: 'candidate_service_unavailable' });
      }

      const idResult = await pool.query(
        `select jc.id
           from job_candidates jc
          order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
          limit 5001`
      );
      const candidateIds = idResult.rows.map((row) => Number(row.id)).filter(Boolean);

      if (candidateIds.length > 5000) {
        return res.status(400).json({
          error: 'candidate_export_too_many',
          message: '单次最多支持导出 5000 条候选人，请先清理或筛选后再导出。'
        });
      }

      const records = await services.candidates.listCandidatesForExport({ candidateIds });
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
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.candidates?.listCandidatesForExport) {
        return res.status(503).json({ error: 'candidate_service_unavailable' });
      }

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
        const idResult = await pool.query(
          `select jc.id
             from job_candidates jc
            order by coalesce(jc.last_inbound_at, jc.last_outbound_at, jc.updated_at) desc, jc.id desc
            limit 5001`
        );
        candidateIds = idResult.rows.map((row) => Number(row.id)).filter(Boolean);
      }

      if (candidateIds.length > 5000) {
        return res.status(400).json({
          error: 'candidate_ids_too_many',
          message: '单次最多支持导出 5000 条候选人，请收紧筛选条件后重试。'
        });
      }

      const records = await services.candidates.listCandidatesForExport({ candidateIds });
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
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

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
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }

      if (req.body?.confirmation !== '清空数据' || req.body?.acknowledged !== true) {
        return res.status(400).json({
          error: 'wipe_confirmation_required',
          message: '清空本地数据需要输入确认文本并勾选不可撤销确认。'
        });
      }

      const counts = await getTocBusinessCounts(pool);
      await wipeTocBusinessData(pool);
      res.json({ ok: true, counts });
    } catch (error) {
      next(error);
    }
  });

  router.post('/jobs/sync', async (_req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.tocAutomation?.startJobSync) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      const result = await services.tocAutomation.startJobSync();
      res.json(result);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      next(error);
    }
  });

  router.post('/source/run-once', async (req, res, next) => {
    try {
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
      if (!services.tocAutomation?.startSourceOnce) {
        return res.status(501).json({ error: 'toc_automation_not_configured' });
      }
      if (!await hasTocLlmConfig({ pool, config })) {
        return res.status(400).json({
          error: 'llm_config_required',
          message: '请先在设置中完成 LLM 接口地址、模型名称和 API Key 配置并测试保存，再发起寻源。'
        });
      }
      const result = await services.tocAutomation.startSourceOnce({
        jobKey: req.body?.jobKey || null,
        targetCount: Number.isFinite(Number(req.body?.targetCount)) ? Number(req.body.targetCount) : null,
        reason: 'manual'
      });
      const { finished: _finished, ...payload } = result;
      res.json(payload);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (error.message === 'job_not_found') {
        return res.status(404).json({ error: 'job_not_found', message: '请先同步 BOSS 职位。' });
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
      if (!isSqlitePool(pool)) {
        return res.status(404).json({ error: 'toc_sqlite_only' });
      }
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
      const result = await services.tocAutomation.startInboxDrainOnce({
        maxThreads,
        reason: 'manual'
      });
      const { finished: _finished, ...payload } = result;
      res.json({ ...payload, maxThreads });
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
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
