// ToC 单机:多用户登录/RBAC 已移除。下列三个 scope 助手在单租户下恒返回 no-op
// (req.user 不存在 → null/false),但仍被 candidates/runs/jobs/dashboard/toc 等 live 路由
// 调用(各处以 `|| {}` 兜底),故保留为稳定的占位实现。
function resolveHrScope(req) {
  const user = req.user;
  if (!user) return null;

  if (user.role === 'system_admin') {
    return { scope: 'all' };
  }

  if (user.role === 'dept_admin') {
    return { scope: 'department', departmentId: user.department_id };
  }

  if (user.role === 'hr') {
    return { scope: 'self', hrAccountId: user.hr_account_id };
  }

  return null;
}

function isSystemAdmin(user) {
  return user && user.role === 'system_admin';
}

function isAdminRole(user) {
  return user && ['system_admin', 'dept_admin'].includes(user.role);
}

module.exports = { resolveHrScope, isSystemAdmin, isAdminRole };
