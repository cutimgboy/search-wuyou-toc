const { createReadStream } = require('node:fs');
const express = require('express');
const { resolveHrScope, isSystemAdmin, isAdminRole } = require('../middleware/auth');
const { isSqlitePool } = require('../db/sqlite-pool');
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

  function canAccessJob(user, job) {
    if (!job) return false;
    if (isSqlitePool(pool)) return true;
    if (!user) return false;
    if (isSystemAdmin(user)) return true;
    if (user.role === 'dept_admin') {
      if (!job.department_id) return false;
      return String(user.department_id) === String(job.department_id);
    }
    if (user.role === 'hr') {
      if (!job.hr_account_id) return false;
      return String(user.hr_account_id) === String(job.hr_account_id);
    }
    return false;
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
    const job = await services.jobs?.getFollowupImage?.(req.params.bossEncryptJobId);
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
  // jobKey 用 boss_encrypt_job_id（与既有 /api/jobs/:bossEncryptJobId/* 保持一致）。
  // 权限：当前 HR 必须拥有这个 job（hr_account_id 匹配；或 system_admin）。
  async function loadJobForPipUpsert(req, res) {
    const job = await services.jobs?.getJobDetail?.(req.params.jobKey);
    if (!job) {
      res.status(404).json({ error: 'job_not_found', message: '未找到对应职位' });
      return null;
    }
    return job;
  }

  router.get('/', async (req, res, next) => {
    try {
      const admin = req.user && isAdminRole(req.user);
      const scope = resolveHrScope(req) || {};
      const items = await services.jobs.listJobs({ hrAccountId: scope.hrAccountId, departmentId: scope.departmentId, includeHrName: admin });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  router.get('/:bossEncryptJobId', async (req, res, next) => {
    try {
      const item = await services.jobs.getJobDetail(req.params.bossEncryptJobId);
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
      const updated = await services.jobs.setFollowupImage(req.params.bossEncryptJobId, metadata);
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
      const updated = await services.jobs.clearFollowupImage(req.params.bossEncryptJobId);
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
      const result = await services.jobs.triggerSync({ hrAccountId: req.user?.hr_account_id });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.patch('/:bossEncryptJobId/custom-requirement', async (req, res, next) => {
    try {
      const item = await services.jobs.updateJobCustomRequirement(
        req.params.bossEncryptJobId,
        req.body?.customRequirement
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
      const item = await services.jobs.updateJobEnterpriseKnowledge(
        req.params.bossEncryptJobId,
        req.body?.enterpriseKnowledge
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
      const item = await services.jobs.updateJobReplyRulePrompt(
        req.params.bossEncryptJobId,
        req.body?.replyRulePrompt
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
      const item = await services.jobs.updateJobSourcingCustomization(
        req.params.bossEncryptJobId,
        req.body?.sourcingCustomization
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
      const item = await services.jobs.updateJobRecommendFilters(
        req.params.bossEncryptJobId,
        req.body?.recommendFilters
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

  router.post('/:jobKey/pip-upsert/start', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const job = await loadJobForPipUpsert(req, res);
      if (!job) return;
      // HR 仅能 PIP 自己名下的岗位；system_admin 不限。
      if (!isSystemAdmin(req.user) && job.hr_account_id && Number(job.hr_account_id) !== ctx.hrAccountId) {
        return res.status(403).json({ error: 'forbidden', message: '无权操作该岗位' });
      }
      const item = await services.runtimeState.startPipUpserting({ bossAccountId: ctx.bossAccountId });
      res.json({
        ok: true,
        item,
        pipUrl: 'https://www.zhipin.com/web/boss/job/list'
      });
    } catch (error) { next(error); }
  });

  router.post('/:jobKey/pip-upsert/finish', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const job = await loadJobForPipUpsert(req, res);
      if (!job) return;
      if (!isSystemAdmin(req.user) && job.hr_account_id && Number(job.hr_account_id) !== ctx.hrAccountId) {
        return res.status(403).json({ error: 'forbidden', message: '无权操作该岗位' });
      }
      const finishResult = await services.runtimeState.finishPipUpserting({ bossAccountId: ctx.bossAccountId });
      // HR 在 PIP 内可能动了岗位上下架 → 立刻刷新本地岗位列表。
      // sync 失败不阻塞 finish（HR 体感是"我已经回来了"），错误信息回写到响应。
      let syncTriggered = false;
      let syncError = null;
      if (services.jobs?.triggerSync) {
        try {
          await services.jobs.triggerSync({ hrAccountId: ctx.hrAccountId });
          syncTriggered = true;
        } catch (err) {
          syncError = err.message || String(err);
        }
      }
      res.json({
        ok: true,
        item: finishResult.state,
        pip_upserting_duration_ms: finishResult.pip_upserting_duration_ms,
        syncTriggered,
        syncError
      });
    } catch (error) { next(error); }
  });

  router.post('/:bossEncryptJobId/tasks/:taskType/trigger', async (req, res, next) => {
    try {
      const result = await services.scheduler.triggerJobTask(
        req.params.bossEncryptJobId,
        req.params.taskType,
        { hrAccountId: req.user?.hr_account_id }
      );
      res.json(result);
    } catch (error) {
      if (isBossLoginRequiredError(error)) {
        return res.status(409).json(bossLoginRequiredPayload(error));
      }
      if (error.message === 'job_not_found') {
        res.status(404).json({
          error: 'job_not_found',
          message: '未找到对应职位。'
        });
        return;
      }
      if (error.code === 'plan_active_legacy_disabled' || error.message === 'plan_active_legacy_disabled') {
        return res.status(409).json({
          error: 'plan_active_legacy_disabled',
          message: '已启用 Agent 排班，旧自动化调度任务不可手动触发。请前往 Agent 排班配置时段。'
        });
      }
      next(error);
    }
  });

  return router;
};
