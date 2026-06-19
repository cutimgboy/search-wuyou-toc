const express = require('express');

// /api/agent:Agent runner 回调接口(token 守卫,免登录;在 access gate 豁免名单内)。
// 11 处 token 守卫统一为本组私有中间件:req.query.token !== config.agentToken -> 401 { error: 'unauthorized' }。
module.exports = function createAgentRouter({ services, config }) {
  const router = express.Router();

  function requireAgentToken(req, res, next) {
    if (req.query.token !== config.agentToken) {
      res.status(401).json({ error: 'unauthorized' });
      return;
    }
    next();
  }

  router.post('/jobs/batch', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.jobs.upsertJobsBatch(req.body);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/actions', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.recordAction({
        runId: req.params.runId,
        ...req.body
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.createRun(req.body);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/events', requireAgentToken, async (req, res, next) => {
    try {
      const payload = normalizeRunEventPayload(req.body, req.params.runId);
      const result = await services.agent.recordRunEvent({
        runId: req.params.runId,
        ...payload
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/candidates', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.upsertCandidate({
        runId: req.params.runId,
        ...req.body
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/import-events', requireAgentToken, async (req, res, next) => {
    try {
      const importPayload = normalizeImportEventsPayload(req.body, req.params.runId);

      const result = await services.agent.importRunEvents(importPayload);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/complete', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.completeRun({
        runId: req.params.runId,
        ...normalizeTerminalPayload(req.body)
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/fail', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.failRun({
        runId: req.params.runId,
        ...normalizeTerminalPayload(req.body)
      });
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/candidates/:candidateId/followup-decision', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.getFollowupDecision(req.params.candidateId);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/messages', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.recordMessage({
        runId: req.params.runId,
        ...req.body
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.post('/runs/:runId/attachments', requireAgentToken, async (req, res, next) => {
    try {
      const result = await services.agent.recordAttachment({
        runId: req.params.runId,
        ...req.body
      });

      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  return router;
};

function normalizeImportEventsPayload(body, fallbackRunId) {
  if (Array.isArray(body)) {
    return {
      runId: fallbackRunId,
      events: body
    };
  }

  const payload = body && typeof body === 'object' ? body : {};
  if (Array.isArray(payload.events)) {
    return {
      runId: fallbackRunId,
      ...payload,
      events: payload.events
    };
  }

  if (payload.eventId && Array.isArray(payload.jobs)) {
    return {
      runId: fallbackRunId,
      attemptId: payload.attemptId,
      sourceFile: payload.sourceFile,
      events: [
        {
          eventId: payload.eventId,
          eventType: payload.eventType || 'jobs_batch_synced',
          sequence: payload.sequence,
          occurredAt: payload.occurredAt,
          payload
        }
      ]
    };
  }

  return {
    runId: fallbackRunId,
    ...payload,
    events: []
  };
}

function normalizeRunEventPayload(body, fallbackRunId) {
  const payload = body && typeof body === 'object' ? body : {};

  if (payload.eventId || payload.eventType) {
    return payload;
  }

  if (payload.type !== 'bootstrap') {
    return payload;
  }

  const occurredAt = payload.occurredAt || payload.timestamp || new Date().toISOString();
  const runId = payload.runId || fallbackRunId;

  return {
    attemptId: payload.attemptId || null,
    eventId: `bootstrap:${runId}:${occurredAt}`,
    sequence: payload.sequence || null,
    occurredAt,
    eventType: 'agent_bootstrap',
    stage: 'bootstrap',
    message: payload.message || 'agent bootstrap',
    payload: {
      type: payload.type,
      stage: payload.stage || null,
      mode: payload.mode || null,
      timestamp: payload.timestamp || null
    }
  };
}

function normalizeTerminalPayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return body;
  }

  if (body.payload !== undefined) {
    return body;
  }

  const {
    eventId,
    attemptId,
    sequence,
    occurredAt,
    message,
    ...legacyPayload
  } = body;

  if (Object.keys(legacyPayload).length === 0) {
    return body;
  }

  return {
    eventId,
    attemptId,
    sequence,
    occurredAt,
    message,
    payload: legacyPayload
  };
}
