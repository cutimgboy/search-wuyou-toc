const express = require('express');
const { createRuntimeStateResolvers } = require('./_shared/runtime-state-resolve');

// /api/runtime-state(PIP 三态,PRD §6.6.3):pause_state + view_mode,挂在当前 HR 绑定的 BOSS 账号。
module.exports = function createRuntimeStateRouter({ services, pool }) {
  const { ensureRuntimeStateService, resolveRuntimeStateBossAccount } = createRuntimeStateResolvers({ services, pool });
  const router = express.Router();

  router.get('/me', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const item = await services.runtimeState.getState({ bossAccountId: ctx.bossAccountId });
      res.json({ item, bossAccountId: ctx.bossAccountId });
    } catch (error) { next(error); }
  });

  router.post('/pause', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const item = await services.runtimeState.pause({
        bossAccountId: ctx.bossAccountId,
        reason: req.body?.reason || null
      });
      res.json({ ok: true, item });
    } catch (error) { next(error); }
  });

  router.post('/resume', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const result = await services.runtimeState.resume({ bossAccountId: ctx.bossAccountId });
      // PRD §6.6.3 候选人来信：Resume 时一次性走 selectChatUnreadFilter 清积压。
      // 本期不主动触发——followup-loop 已支持 unread 模式，下次 dispatcher tick
      // 进入 followup slot 时自然会走到。这里仅记 audit 标记。
      if (result.pending_inbox_hint) {
        result.runtime_state_resumed_with_pending_inbox = true;
      }
      res.json({
        ok: true,
        item: result.state,
        paused_duration_ms: result.paused_duration_ms,
        paused_started_at: result.paused_started_at,
        runtime_state_resumed_with_pending_inbox: !!result.runtime_state_resumed_with_pending_inbox
      });
    } catch (error) { next(error); }
  });

  router.post('/view-mode', async (req, res, next) => {
    try {
      if (!ensureRuntimeStateService(res)) return;
      const ctx = await resolveRuntimeStateBossAccount(req, res);
      if (!ctx) return;
      const mode = String(req.body?.mode || '').trim();
      if (mode !== 'normal' && mode !== 'read_only') {
        return res.status(400).json({ error: 'invalid_view_mode', message: 'mode 必须是 normal 或 read_only' });
      }
      const item = await services.runtimeState.setViewMode({ bossAccountId: ctx.bossAccountId, mode });
      res.json({ ok: true, item });
    } catch (error) { next(error); }
  });

  return router;
};
