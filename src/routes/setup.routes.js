const express = require('express');
const { setRuntimeConfig } = require('../services/app-settings-store');
const { sendPlanValidationError } = require('./_shared/plan-validation');

// /api/setup:首启引导向导(无需鉴权,挂在 access gate 之前)。
// 步骤:状态探测 -> 建管理员 -> 存 LLM 配置 -> 拉起/校验 Chrome -> BOSS 扫码登录绑定 -> 一键激活寻源。
// 整组原本在 createApp 的 `if (pool) {...}` 内注册,故 conditionalMount = if (pool)。
// 共享首启状态:isSetupComplete(读,async)/setSetupComplete(写)由 createApp 闭包注入,
// 替代原闭包变量 _setupComplete(create-admin 成功后置 true)。
// TOC Chrome/CDP helper(checkTocChromeLive/ensureTocChromeReadyForAction/readTocBossLoginStatus/
// getTocBusinessCounts/TOC_DEFAULT_BOSS_CDP_ENDPOINT)与 settingsCodec 由 createApp 闭包注入。
module.exports = function createSetupRouter({
  services,
  pool,
  config,
  settingsCodec,
  isSetupComplete,
  setSetupComplete,
  checkTocChromeLive,
  ensureTocChromeReadyForAction,
  readTocBossLoginStatus,
  getTocBusinessCounts,
  cdpFetch,
  TOC_DEFAULT_BOSS_CDP_ENDPOINT
}) {
  const router = express.Router();


  router.get('/check-chrome', async (req, res) => {
    try {
      const status = await checkTocChromeLive({
        services,
        config,
        pool,
        ensure: /^(1|true|yes|on)$/i.test(String(req.query.ensure || ''))
      });
      res.json(status);
    } catch (error) {
      res.status(503).json({
        ok: false,
        running: false,
        status: 'offline',
        endpoint: error.endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT,
        message: error.message || 'browser_not_ready'
      });
    }
  });

  router.post('/boss-login/start', async (_req, res, next) => {
    try {
      const endpoint = config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
      await pool.query(
        `update browser_instances
            set cdp_endpoint = $1,
                status = 'connecting',
                updated_at = current_timestamp
          where id = 1`,
        [endpoint]
      );
      const result = await pool.query(
        `update boss_accounts
            set auth_state = 'verifying',
                auth_reason = 'setup_boss_login_started',
                auth_evidence = $1,
                updated_at = current_timestamp
          where id = 1
          returning *`,
        [{ endpoint }]
      );
      const browserReady = await ensureTocChromeReadyForAction({
        services,
        config,
        pool,
        reason: 'boss_login_start',
        requireBossLogin: false
      });
      const loginUrl = 'https://www.zhipin.com/web/user/';
      let loginNavigation = browserReady ? { browserReady } : null;
      if (services.bossCliRunner?.bindTarget && services.bossCliRunner?.navigateTo) {
        try {
          await services.bossCliRunner.bindTarget({ runId: 'toc-boss-login', mode: 'login' });
          loginNavigation = await services.bossCliRunner.navigateTo({
            runId: 'toc-boss-login',
            url: loginUrl,
            force: true
          });
          await pool.query(
            `update browser_instances
                set status = 'idle',
                    last_seen_at = current_timestamp,
                    updated_at = current_timestamp
              where id = 1`
          );
        } catch (error) {
          loginNavigation = { ok: false, error: error.message };
        }
      }
      const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
      res.json({
        ok: true,
        item: result.rows[0],
        browserInstance: browser.rows[0] || null,
        loginUrl,
        loginNavigation
      });
    } catch (error) {
      next(error);
    }
  });

  router.get('/boss-login/status', async (_req, res, next) => {
    try {
      const boss = await pool.query('select * from boss_accounts where id = 1 limit 1');
      const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
      const endpoint = browser.rows[0]?.cdp_endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
      const loginStatus = await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
      res.json({
        ok: true,
        item: boss.rows[0] || null,
        browserInstance: browser.rows[0] || null,
        loginStatus
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/boss-login/finish', async (req, res, next) => {
    try {
      const browserBefore = await pool.query('select * from browser_instances where id = 1 limit 1');
      const endpoint = browserBefore.rows[0]?.cdp_endpoint || config.bossCdpEndpoint || TOC_DEFAULT_BOSS_CDP_ENDPOINT;
      const loginStatus = await readTocBossLoginStatus(endpoint, services.cdpFetch || cdpFetch);
      if (!loginStatus.loggedIn) {
        await pool.query(
          `update boss_accounts
              set auth_state = 'verifying',
                  auth_reason = 'boss_login_not_verified',
                  auth_evidence = $1,
                  updated_at = current_timestamp
            where id = 1`,
          [loginStatus]
        );
        return res.status(409).json({
          error: 'boss_login_not_verified',
          message: '尚未检测到登录后的 BOSS 页面，请扫码登录完成后再继续。',
          loginStatus
        });
      }

      const result = await pool.query(
        `update boss_accounts
            set boss_login_name = coalesce($1, boss_login_name),
                display_name = coalesce($2, display_name),
                auth_state = 'active',
                auth_reason = null,
                auth_evidence = $3,
                last_login_at = current_timestamp,
                updated_at = current_timestamp
          where id = 1
          returning *`,
        [req.body?.bossLoginName || null, req.body?.displayName || null, loginStatus]
      );
      await pool.query(
        `update browser_instances
            set status = 'idle',
                last_seen_at = current_timestamp,
                updated_at = current_timestamp
          where id = 1`
      );
      const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
      res.json({ ok: true, item: result.rows[0], browserInstance: browser.rows[0] || null, loginStatus });
    } catch (error) {
      next(error);
    }
  });

  router.post('/boss-login/unbind', async (_req, res, next) => {
    try {

      const counts = await getTocBusinessCounts(pool);
      const result = await pool.query(
        `update boss_accounts
            set boss_login_name = null,
                display_name = '未绑定 BOSS 账号',
                auth_state = 'login_required',
                auth_reason = 'boss_account_unbound',
                auth_evidence = $1,
                pause_state = 'running',
                pause_started_at = null,
                pause_reason = null,
                pip_upserting_started_at = null,
                view_mode = 'normal',
                last_login_at = null,
                updated_at = current_timestamp
          where id = 1
          returning *`,
        [{ reason: 'user_unbound', at: new Date().toISOString() }]
      );
      await pool.query(
        `update browser_instances
            set status = 'idle',
                current_run_id = null,
                updated_at = current_timestamp
          where id = 1`
      );
      const browser = await pool.query('select * from browser_instances where id = 1 limit 1');
      res.json({
        ok: true,
        item: result.rows[0],
        browserInstance: browser.rows[0] || null,
        counts
      });
    } catch (error) {
      next(error);
    }
  });

  router.post('/activate-sourcing', async (_req, res, next) => {
    try {
      if (!services.plan || !services.jobs) {
        return res.status(503).json({ error: 'toc_services_unavailable' });
      }
      const plan = await services.plan.ensurePlan({ bossAccountId: 1, hrAccountId: null });
      const existingPlan = await services.plan.getPlanByBossAccountId(1);
      if (existingPlan?.slots?.length) {
        return res.json({ ok: true, plan: existingPlan, slots: existingPlan.slots, reused: true });
      }
      const jobs = await services.jobs.listJobs();
      if (!jobs.length) {
        return res.status(400).json({ error: 'no_jobs', message: '请先同步 BOSS 职位' });
      }
      const setupSlotJobs = jobs.slice(0, 3).map((job, index) => ({
        jobId: job.id,
        allocation: Math.max(5, 20 - index * 5),
        position: index
      }));
      // 每日总上限随 slot 一起落库,后端控量(每日总闸)才有真值可读。
      // 默认=各岗 allocation 之和;用户随后可在计划页滑块调整(经 toc-api 回写 metadata.dailyLimit)。
      const setupDailyLimit = setupSlotJobs.reduce((acc, j) => acc + j.allocation, 0);
      const slot = await services.plan.upsertSlot({
        planId: plan.id,
        slotType: 'greeting',
        startMinute: 9 * 60,
        endMinute: 11 * 60,
        applicableDays: [false, true, true, true, true, true, false],
        jobs: setupSlotJobs,
        metadata: { from_setup: 'toc_activate_sourcing', dailyLimit: setupDailyLimit }
      });
      res.json({ ok: true, plan, slots: [slot] });
    } catch (error) {
      if (error?.name === 'PlanValidationError') return sendPlanValidationError(res, error);
      next(error);
    }
  });

  return router;
};
