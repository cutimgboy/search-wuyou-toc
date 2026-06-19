const express = require('express');

module.exports = function createAuthRouter(deps) {
  const {
    services,
    loginRateLimit,
    loginAttemptTracker,
    captchaFailThreshold,
    captchaTtlMs,
    randomCaptchaCode,
    renderCaptchaSvg,
    normalizeCaptchaInput
  } = deps;

  const router = express.Router();

  router.get('/captcha', (req, res) => {
    const code = randomCaptchaCode(4);
    if (req.session) {
      req.session.captchaCode = code;
      req.session.captchaExpiresAt = Date.now() + captchaTtlMs;
    }
    res.type('image/svg+xml');
    res.set('Cache-Control', 'no-store, no-cache, must-revalidate, private');
    res.set('Pragma', 'no-cache');
    res.send(renderCaptchaSvg(code));
  });

  router.get('/login-status', (req, res) => {
    const email = typeof req.query.email === 'string' ? req.query.email : '';
    const status = loginAttemptTracker.getStatus(email);
    const sessionFailCount = Number(req.session?.loginFailCount) || 0;
    const needCaptcha = captchaFailThreshold > 0
      && (sessionFailCount >= captchaFailThreshold || status.attempts >= captchaFailThreshold);
    res.json({
      needCaptcha,
      locked: status.locked === true,
      lockedUntil: status.lockedUntil || null
    });
  });

  router.post('/login', loginRateLimit, async (req, res, next) => {
    try {
      if (!services.auth) {
        return res.status(501).json({ error: 'auth_not_configured' });
      }

      const body = req.body || {};
      const email = body.email;
      const password = body.password;
      const submittedCaptcha = body.captcha;

      const accountStatus = loginAttemptTracker.getStatus(email);
      if (accountStatus.locked) {
        return res.status(423).json({
          error: 'account_locked',
          message: '账号因多次登录失败已被临时锁定，请稍后再试',
          lockedUntil: accountStatus.lockedUntil || null,
          needCaptcha: captchaFailThreshold > 0
        });
      }

      const sessionFailCount = Number(req.session?.loginFailCount) || 0;
      const captchaRequired = captchaFailThreshold > 0
        && (sessionFailCount >= captchaFailThreshold
          || accountStatus.attempts >= captchaFailThreshold);

      if (captchaRequired) {
        const storedCode = req.session?.captchaCode;
        const expiresAt = Number(req.session?.captchaExpiresAt) || 0;
        if (req.session) {
          req.session.captchaCode = null;
          req.session.captchaExpiresAt = 0;
        }
        const captchaOk = storedCode
          && Date.now() <= expiresAt
          && submittedCaptcha
          && normalizeCaptchaInput(submittedCaptcha) === String(storedCode).toUpperCase();
        if (!captchaOk) {
          return res.status(400).json({
            error: 'invalid_captcha',
            message: '验证码错误或已过期，请刷新后重试',
            needCaptcha: true
          });
        }
      }

      const result = await services.auth.login({ email, password });
      if (!result.ok) {
        let tracked = { attempts: accountStatus.attempts || 0, attemptsLeft: undefined, locked: false, lockedUntil: null };
        if (result.error === 'invalid_credentials') {
          tracked = loginAttemptTracker.recordFailure(email);
        }
        if (req.session) {
          req.session.loginFailCount = sessionFailCount + 1;
        }
        const needCaptcha = captchaFailThreshold > 0
          && ((sessionFailCount + 1) >= captchaFailThreshold
            || (tracked.attempts || 0) >= captchaFailThreshold);
        const statusCode = tracked.locked ? 423 : 401;
        const payload = {
          error: tracked.locked ? 'account_locked' : result.error,
          needCaptcha
        };
        if (tracked.locked) {
          payload.message = '账号因多次登录失败已被临时锁定，请稍后再试';
          payload.lockedUntil = tracked.lockedUntil || null;
        } else if (typeof tracked.attemptsLeft === 'number') {
          payload.attemptsLeft = tracked.attemptsLeft;
        }
        return res.status(statusCode).json(payload);
      }

      loginAttemptTracker.recordSuccess(email);
      if (req.session) {
        req.session.userId = result.user.id;
        req.session.loginFailCount = 0;
        req.session.captchaCode = null;
        req.session.captchaExpiresAt = 0;
      }

      res.json({ ok: true, user: result.user });
    } catch (error) {
      next(error);
    }
  });

  router.post('/logout', (req, res) => {
    if (req.session) {
      req.session.destroy(() => {
        res.json({ ok: true });
      });
    } else {
      res.json({ ok: true });
    }
  });

  router.get('/me', async (req, res, next) => {
    try {
      if (!services.auth) {
        return res.status(501).json({ error: 'auth_not_configured' });
      }

      const userId = req.session?.userId;
      if (!userId) {
        return res.status(401).json({ error: 'unauthorized' });
      }

      const user = await services.auth.getMe(userId);
      if (!user) {
        return res.status(401).json({ error: 'user_not_found' });
      }

      res.json({ user });
    } catch (error) {
      next(error);
    }
  });

  return router;
};
