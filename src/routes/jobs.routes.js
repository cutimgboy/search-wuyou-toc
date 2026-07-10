const { createReadStream } = require('node:fs');
const express = require('express');
const { resolveHrScope, isAdminRole } = require('../middleware/auth');
const { createResolveBossAccountForHr } = require('./_shared/resolve-boss-account');
const { createRuntimeStateResolvers } = require('./_shared/runtime-state-resolve');

// BOSS 登录态错误的识别 + 标准 409 响应体。bossFormFetch 会把 401 归一成
// boss_api_auth_expired,路由层统一返回 boss_login_required 供前端引导重登。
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

module.exports = function createJobsRouter(deps) {
  const { services, pool, config } = deps;
  const followupImageStore = deps.followupImageStore;
  const followupImageRawParser = deps.followupImageRawParser;

  const router = express.Router();

  const resolveBossAccountForHr = createResolveBossAccountForHr(pool);
  const { ensureRuntimeStateService, resolveRuntimeStateBossAccount } = createRuntimeStateResolvers({ services, pool, resolveBossAccountForHr });

  // ToC 单租户:本机用户拥有唯一账号下的全部岗位,存在即可访问。
  function canAccessJob(_user, job) {
    return Boolean(job);
  }

  function publicImageMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object') return null;
    return {
      mimeType: metadata.mimeType || '',
      originalName: metadata.originalName || '',
      sizeBytes: Number(metadata.sizeBytes) || 0,
      sha256: metadata.sha256 || '',
      uploadedAt: metadata.uploadedAt || '',
      updatedAt: metadata.updatedAt || ''
    };
  }

  // 跟进图片按来源(主搜/主投)分桶后,source 只接受 search/inbound。
  // GET/文件读取不带 source 时兼容读取旧顶层单图;POST/DELETE 必须显式带 source。
  function resolveImageSource(req) {
    const s = req.query?.source;
    return (s === 'search' || s === 'inbound') ? s : null;
  }

  // 从 followup_image 列对象里取某来源「已配置」的子图;无 source 时仅供读接口取旧库顶层单图。
  // 注意:配置 UI 不做旧单图跨来源展示,避免把旧图误显示成两个来源都配过。
  function pickConfiguredImage(followupImage, source) {
    if (!followupImage || typeof followupImage !== 'object') return null;
    if (source === 'search' || source === 'inbound') {
      const sub = followupImage[source];
      return sub && typeof sub === 'object' && sub.storedPath ? sub : null;
    }
    return followupImage.storedPath ? followupImage : null;
  }

  function decodeHeaderFileName(value) {
    const raw = String(value || '');
    if (!raw) return '';
    try {
      return decodeURIComponent(raw);
    } catch {
      return raw;
    }
  }

  async function loadFollowupImageJob(req, res) {
    const bossAccountId = await resolveBossAccountForHr(req);
    const job = await services.jobs?.getFollowupImage?.(req.params.bossEncryptJobId, { bossAccountId });
    if (!job) {
      res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
      return null;
    }
    if (!canAccessJob(req.user, job)) {
      res.status(403).json({ error: 'forbidden', message: '无权访问该职位图片。' });
      return null;
    }
    return job;
  }

  // PIP 上下架（PRD §6.6.3）：从岗位详情进入 → 自动 Pause + 跳 BOSS 职位管理 TAB。
  router.get('/', async (req, res, next) => {
    try {
      const admin = req.user && isAdminRole(req.user);
      const scope = resolveHrScope(req) || {};
      const bossAccountId = await resolveBossAccountForHr(req);
      const items = await services.jobs.listJobs({ hrAccountId: scope.hrAccountId, departmentId: scope.departmentId, includeHrName: admin, bossAccountId });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:bossEncryptJobId', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const hydrateBossDetail = /^(1|true|yes)$/i.test(String(req.query?.hydrateBossDetail || ''));
      const item = await services.jobs.getJobDetail(req.params.bossEncryptJobId, { bossAccountId, hydrateBossDetail });
      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }
      if (pool && !canAccessJob(req.user, item)) {
        res.status(403).json({
          error: 'forbidden',
          message: '无权访问该职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:bossEncryptJobId/followup-image', async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      const source = resolveImageSource(req);
      res.json({ image: publicImageMetadata(pickConfiguredImage(job.followup_image, source)) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:bossEncryptJobId/followup-image', followupImageRawParser, async (req, res, next) => {
    try {
      const source = resolveImageSource(req);
      // 写操作必须显式指定来源,避免非法/缺失 source 退化成整列覆盖,误伤另一来源配置。
      if (!source) {
        res.status(400).json({ error: 'invalid_source', message: 'source 必须是 search 或 inbound。' });
        return;
      }
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;

      const metadata = await followupImageStore.writeImage({
        bossEncryptJobId: req.params.bossEncryptJobId,
        buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        contentType: req.get('content-type'),
        originalName: decodeHeaderFileName(req.get('x-file-name') || req.query?.fileName || '')
      });
      const bossAccountId = await resolveBossAccountForHr(req);
      const updated = await services.jobs.setFollowupImage(req.params.bossEncryptJobId, metadata, { bossAccountId, source });
      if (!updated) {
        await followupImageStore.deleteImage(metadata).catch(() => false);
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      // 只删被本次替换掉的同来源旧图,其它来源保留。
      await followupImageStore.deleteImage(pickConfiguredImage(job.followup_image, source)).catch(() => false);
      res.json({ image: publicImageMetadata(pickConfiguredImage(updated.followup_image, source)) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:bossEncryptJobId/followup-image/file', async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      const source = resolveImageSource(req);
      const image = pickConfiguredImage(job.followup_image, source);
      if (!image?.storedPath) {
        res.status(404).json({ error: 'followup_image_not_found', message: '未配置跟进图片。' });
        return;
      }
      const { absolutePath, stat } = await followupImageStore.statImage(image);
      res.type(image.mimeType);
      res.set('Content-Length', String(stat.size));
      res.set('Cache-Control', 'private, max-age=60');
      res.set('X-Content-Type-Options', 'nosniff');
      createReadStream(absolutePath).on('error', next).pipe(res);
    } catch (error) {
      if (error.code === 'ENOENT') {
        res.status(404).json({ error: 'followup_image_file_missing', message: '跟进图片文件不存在。' });
        return;
      }
      next(error);
    }
  });

  router.delete('/:bossEncryptJobId/followup-image', async (req, res, next) => {
    try {
      const source = resolveImageSource(req);
      // 删除同样必须指定来源,避免非法/缺失 source 退化成整列清空,误删另一来源配置。
      if (!source) {
        res.status(400).json({ error: 'invalid_source', message: 'source 必须是 search 或 inbound。' });
        return;
      }
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      const bossAccountId = await resolveBossAccountForHr(req);
      const updated = await services.jobs.clearFollowupImage(req.params.bossEncryptJobId, { bossAccountId, source });
      if (!updated) {
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      // 只删被清掉的那一张图(对应来源)的磁盘文件,保留其它来源。
      await followupImageStore.deleteImage(pickConfiguredImage(job.followup_image, source)).catch(() => false);
      res.json({ image: null });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sync', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      let result;
      if (services.tocAutomation?.startJobSync) {
        result = await services.tocAutomation.startJobSync({ bossAccountId, manual: true });
      } else {
        const runtime = services.runtimeState?.getState
          ? await services.runtimeState.getState({ bossAccountId })
          : (await pool.query('select pause_state from boss_accounts where id = $1 limit 1', [bossAccountId])).rows[0];
        if (runtime?.pause_state !== 'paused') {
          const error = new Error('job_sync_requires_source_paused');
          error.code = 'job_sync_requires_source_paused';
          error.pauseState = runtime?.pause_state || 'running';
          throw error;
        }
        result = await services.jobs.triggerSync({ hrAccountId: req.user?.hr_account_id, bossAccountId, allowPaused: true });
      }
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

  router.post('/:bossEncryptJobId/shelf', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const result = await services.jobs.updateJobShelfState(req.params.bossEncryptJobId, req.body?.action, {
        hrAccountId: req.user?.hr_account_id,
        bossAccountId
      });
      if (!result) {
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      res.json(result);
    } catch (error) {
      if (error.message === 'invalid_job_shelf_action') {
        res.status(400).json({ error: 'invalid_action', message: 'action 必须为 open 或 close。' });
        return;
      }
      if (error.code === 'browser_busy' || error.message === 'browser_busy_try_later') {
        res.status(409).json({ error: 'browser_busy', message: '浏览器正忙，请稍后再操作职位上下架。' });
        return;
      }
      if (error.code === 'job_shelf_cooldown' || error.message === 'job_shelf_cooldown') {
        res.status(429).json({
          error: 'job_shelf_cooldown',
          message: '同一职位 1 小时内只能上架或下架一次，请稍后再操作。',
          cooldownUntil: error.cooldownUntil || null,
          remainingSeconds: error.remainingSeconds || null
        });
        return;
      }
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (isAccountAutomationIneligibleError(error)) {
        return res.status(409).json(accountAutomationIneligiblePayload(error));
      }
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/custom-requirement', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const item = await services.jobs.updateJobCustomRequirement(
        req.params.bossEncryptJobId,
        req.body?.customRequirement,
        { bossAccountId }
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/enterprise-knowledge', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const item = await services.jobs.updateJobEnterpriseKnowledge(
        req.params.bossEncryptJobId,
        req.body?.enterpriseKnowledge,
        { bossAccountId }
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/reply-rule-prompt', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const item = await services.jobs.updateJobReplyRulePrompt(
        req.params.bossEncryptJobId,
        req.body?.replyRulePrompt,
        { bossAccountId }
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/sourcing-customization', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const item = await services.jobs.updateJobSourcingCustomization(
        req.params.bossEncryptJobId,
        req.body?.sourcingCustomization,
        { bossAccountId }
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/recommend-filters', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const item = await services.jobs.updateJobRecommendFilters(
        req.params.bossEncryptJobId,
        req.body?.recommendFilters,
        { bossAccountId }
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/inbound-filters', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const item = await services.jobs.updateJobInboundFilters(
        req.params.bossEncryptJobId,
        req.body?.inboundFilters,
        { bossAccountId }
      );

      if (!item) {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }

      res.json({ item });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
