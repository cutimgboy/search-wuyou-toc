const { isSystemAdmin } = require('../../middleware/auth');

// 系统管理员 / 升级确认 / license 管理 的鉴权守卫。
// canManageLicense 依赖 createApp 闭包里共享的 isSetupComplete(经 helpers 注入),
// 以便首次安装(尚无管理员)阶段放行 license 管理操作。
// requireSystemAdminUser / requireUpgradeStartGuard 还被升级(update)等组复用。
function createAdminGuards({ pool, helpers } = {}) {
  const isSetupComplete = helpers && helpers.isSetupComplete;

  function requireSystemAdminUser(req, res) {
    if (!req.user || !isSystemAdmin(req.user)) {
      res.status(403).json({ error: 'forbidden' });
      return false;
    }
    return true;
  }

  function requireUpgradeStartGuard(req, res) {
    const intent = req.get('x-search-boss-upgrade-intent');
    if (intent !== 'confirm-online-upgrade') {
      res.status(403).json({
        error: 'upgrade_confirmation_required',
        message: '升级操作需要确认请求头。'
      });
      return false;
    }

    const source = req.get('origin') || req.get('referer');
    if (source) {
      const expected = `${req.protocol}://${req.get('host')}`;
      try {
        if (new URL(source).origin !== expected) {
          res.status(403).json({
            error: 'upgrade_origin_mismatch',
            message: '升级操作必须来自同源页面。'
          });
          return false;
        }
      } catch {
        res.status(403).json({
          error: 'upgrade_origin_invalid',
          message: '升级操作来源无效。'
        });
        return false;
      }
    }

    return true;
  }


  async function canManageLicense(req, res) {
    if (!pool) {
      if (req.user && !isSystemAdmin(req.user)) {
        res.status(403).json({ error: 'forbidden' });
        return false;
      }
      return true;
    }

    if (!(await isSetupComplete())) {
      return true;
    }

    return requireSystemAdminUser(req, res);
  }

  return {
    requireSystemAdminUser,
    requireUpgradeStartGuard,
    canManageLicense
  };
}

module.exports = {
  createAdminGuards
};
