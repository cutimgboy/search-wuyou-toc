// 升级确认守卫。
// ToC 桌面版默认没有登录态;requireUpgradeStartGuard 被升级(update)组复用。
function createAdminGuards() {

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

  return {
    requireUpgradeStartGuard
  };
}

module.exports = {
  createAdminGuards
};
