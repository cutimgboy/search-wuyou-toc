const { createReadStream } = require('node:fs');
const express = require('express');
const { resolveHrScope, isAdminRole } = require('../middleware/auth');
const { createResolveBossAccountForHr } = require('./_shared/resolve-boss-account');
const { createRuntimeStateResolvers } = require('./_shared/runtime-state-resolve');

// boss_login_required 错误的识别 + 标准 409 响应体。原为 app.js 模块级纯函数,
// 未导出,jobs(tasks/trigger)组内联使用,语义须与原文件一字不差。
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
      const item = await services.jobs.getJobDetail(req.params.bossEncryptJobId, { bossAccountId });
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
      res.json({ image: publicImageMetadata(job.followup_image) });
    } catch (error) {
      next(error);
    }
  });

  router.post('/:bossEncryptJobId/followup-image', followupImageRawParser, async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;

      const metadata = await followupImageStore.writeImage({
        bossEncryptJobId: req.params.bossEncryptJobId,
        buffer: Buffer.isBuffer(req.body) ? req.body : Buffer.alloc(0),
        contentType: req.get('content-type'),
        originalName: decodeHeaderFileName(req.get('x-file-name') || req.query?.fileName || '')
      });
      const bossAccountId = await resolveBossAccountForHr(req);
      const updated = await services.jobs.setFollowupImage(req.params.bossEncryptJobId, metadata, { bossAccountId });
      if (!updated) {
        await followupImageStore.deleteImage(metadata).catch(() => false);
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      await followupImageStore.deleteImage(job.followup_image).catch(() => false);
      res.json({ image: publicImageMetadata(updated.followup_image) });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:bossEncryptJobId/followup-image/file', async (req, res, next) => {
    try {
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      if (!job.followup_image?.storedPath) {
        res.status(404).json({ error: 'followup_image_not_found', message: '未配置跟进图片。' });
        return;
      }
      const { absolutePath, stat } = await followupImageStore.statImage(job.followup_image);
      res.type(job.followup_image.mimeType);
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
      const job = await loadFollowupImageJob(req, res);
      if (!job) return;
      const bossAccountId = await resolveBossAccountForHr(req);
      const updated = await services.jobs.clearFollowupImage(req.params.bossEncryptJobId, { bossAccountId });
      if (!updated) {
        res.status(404).json({ error: 'job_not_found', message: '未找到对应职位。' });
        return;
      }
      await followupImageStore.deleteImage(job.followup_image).catch(() => false);
      res.json({ image: null });
    } catch (error) {
      next(error);
    }
  });

  router.post('/sync', async (req, res, next) => {
    try {
      const bossAccountId = await resolveBossAccountForHr(req);
      const result = await services.jobs.triggerSync({ hrAccountId: req.user?.hr_account_id, bossAccountId });
      res.json(result);
    } catch (error) {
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

  return router;
};
