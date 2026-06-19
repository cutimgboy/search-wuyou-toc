const { createReadStream } = require('node:fs');
const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');
const { isSystemAdmin, isAdminRole } = require('../middleware/auth');
const { assertSupportedUserRole } = require('../services/auth-service');
const { getHrAccountLicenseStatus } = require('../services/license-service');
const { cdpFetch } = require('../services/cdp-fetch');
const { createAdminGuards } = require('./_shared/admin-guards');
const {
  createBrowserControlHelpers,
  isExternallyManagedBrowser,
  reconnectExternallyManagedBrowser,
  resolveLiveViewManualKey
} = require('./_shared/browser-control');

// admin 组(/api/admin):部门 / 用户 / HR / BOSS / 浏览器实例 / BOSS 停摆状态 /
// 系统升级 / 诊断 / dashboard HR 总览,以及 tunnel CRUD(包在 if (services.tunnel))。
// 全部 handler 逐字搬运自 createApp 闭包,含中文 message、error/reason 机器码、自定义响应头、
// SQL 模板、global.__buildProxyConfig/__clearHealthBackoff 的 typeof 守卫与 /proc cmdline 进程副作用,
// 零行为变更。dept_admin 行级隔离按原文保留。

// --- admin 私有模块级纯函数(原 app.js 模块级,仅 admin handler 使用,逐字搬入)---
const BROWSER_PORT_START = 9222;

// 浏览器实例 cdp_endpoint 的默认 host 必须跟 BOSS_CDP_ENDPOINT 对齐:
// server-amd64-prod = 容器内 Chrome,默认 127.0.0.1;local-arm-dev = 走宿主 Chrome,
// 默认 host.docker.internal。写死 127.0.0.1 会让 local-arm-dev 永远 offline。
function deriveBrowserBindingHost(bossCdpEndpoint) {
  try {
    return new URL(bossCdpEndpoint || 'http://127.0.0.1:9222').hostname;
  } catch {
    return '127.0.0.1';
  }
}

function normalizeExpiresAt(value) {
  if (!value) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    return new Date(value.getFullYear(), value.getMonth(), value.getDate(), 23, 59, 59, 999);
  }
  const str = String(value).trim();
  if (!str) return null;
  const dateOnly = /^\d{4}-\d{2}-\d{2}$/.test(str);
  if (dateOnly) {
    return `${str}T23:59:59.999`;
  }
  const parsed = new Date(str);
  if (Number.isNaN(parsed.getTime())) return null;
  const hasTimeComponent = /T\d{2}:\d{2}/.test(str) || /\d{2}:\d{2}/.test(str.slice(10));
  if (!hasTimeComponent) {
    return new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 23, 59, 59, 999);
  }
  return parsed;
}

function sanitizeBrowserAccountKey(account = {}) {
  const raw = String(account.boss_login_name || account.display_name || `account${account.id || ''}`)
    .trim()
    .replace(/^boss_/i, '');
  const safe = raw
    .normalize('NFKC')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80);
  return safe || `account${account.id}`;
}

function parseCdpEndpointPort(endpoint) {
  try {
    const parsed = new URL(endpoint);
    return Number(parsed.port) || null;
  } catch {
    return null;
  }
}

function buildGeneratedBrowserBinding(account, debugPort, host = '127.0.0.1') {
  const accountKey = sanitizeBrowserAccountKey(account);
  return {
    cdpEndpoint: `http://${host}:${debugPort}`,
    userDataDir: `~/.chrome-boss-profiles/${accountKey}`,
    downloadDir: `~/.chrome-boss-downloads/${accountKey}`,
    debugPort,
    host
  };
}

async function getNextBrowserDebugPort(pool) {
  const result = await pool.query(`
    select debug_port, cdp_endpoint
    from browser_instances
    where debug_port is not null or cdp_endpoint is not null
  `);
  const used = new Set();
  for (const row of result.rows || []) {
    if (row.debug_port !== null && row.debug_port !== undefined && Number.isInteger(Number(row.debug_port))) {
      used.add(Number(row.debug_port));
    }
    const cdpPort = parseCdpEndpointPort(row.cdp_endpoint);
    if (cdpPort) {
      used.add(cdpPort);
    }
  }
  let port = BROWSER_PORT_START;
  while (used.has(port)) port += 1;
  return port;
}

module.exports = function createAdminRouter(deps = {}) {
  const { services, pool, config, updateService, isSetupComplete } = deps;
  const router = express.Router();

  // 与 app.js 中 createApp 闭包等价:browserBindingHost 在工厂初始化时由 config.bossCdpEndpoint 派生。
  const browserBindingHost = deriveBrowserBindingHost(config.bossCdpEndpoint);

  const { requireSystemAdminUser, requireUpgradeStartGuard } = createAdminGuards({
    pool,
    helpers: { isSetupComplete }
  });

  const {
    findBrowserInstanceById,
    createBossCdpClient,
    ensureViewModeWritable
  } = createBrowserControlHelpers({ pool, services });

  router.get('/system/upgrade/status', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      const status = await updateService.getStatus();
      res.json(status);
    } catch (error) {
      next(error);
    }
  });

  router.post('/system/upgrade/check', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      const update = await updateService.checkForUpdate();
      res.json(update);
    } catch (error) {
      next(error);
    }
  });

  router.post('/system/upgrade/start', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      if (!requireUpgradeStartGuard(req, res)) return;
      const version = req.body?.version || req.body?.targetVersion;
      if (!version) {
        return res.status(400).json({
          error: 'target_version_required',
          message: '请先检查更新并指定明确目标版本。'
        });
      }
      const job = await updateService.startOnlineUpgrade(version);
      res.status(202).json(job);
    } catch (error) {
      next(error);
    }
  });

  router.get('/system/upgrade/logs', async (req, res, next) => {
    try {
      if (!requireSystemAdminUser(req, res)) return;
      const result = await updateService.getLogs(Number(req.query.limit) || undefined);
      res.json(result);
    } catch (error) {
      next(error);
    }
  });

  router.get('/dashboard/hr-overview', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const departmentId = isSystemAdmin(req.user) ? undefined : req.user.department_id;
      const items = await services.dashboard.getHrOverview({ departmentId });
      res.json({ items });
    } catch (error) {
      next(error);
    }
  });

  // 失败诊断：列出 followup_loop_failed / source_loop_failed 等 *_failed 事件，
  // 带 HR / 部门 / 错误类型聚合，前端在 admin-diagnostics 视图消费。
  router.get('/diagnostics/failed-runs', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!services.diagnostics) {
        return res.status(503).json({ error: 'diagnostics_unavailable' });
      }
      const departmentId = isSystemAdmin(req.user) ? null : (req.user.department_id || null);
      const since = req.query.since || null;
      const errorType = req.query.errorType || null;
      const requestedHrId = req.query.hrAccountId ? Number(req.query.hrAccountId) : null;
      const page = Math.max(1, Number(req.query.page) || 1);
      const pageSize = Math.min(200, Math.max(1, Number(req.query.pageSize) || 50));
      const offset = (page - 1) * pageSize;

      // dept_admin 不能跨部门查 HR
      if (departmentId && requestedHrId) {
        const check = await pool?.query(
          'select id from hr_accounts where id = $1 and department_id = $2 limit 1',
          [requestedHrId, departmentId]
        );
        if (!check?.rows?.length) {
          return res.status(403).json({ error: 'forbidden_hr_account', message: '无权查看该 HR 的诊断数据' });
        }
      }

      const [items, filteredTotal, aggregate] = await Promise.all([
        services.diagnostics.listFailedRuns({
          since,
          hrAccountId: requestedHrId,
          errorType,
          departmentId,
          limit: pageSize,
          offset
        }),
        services.diagnostics.countFailedRuns({
          since,
          hrAccountId: requestedHrId,
          errorType,
          departmentId
        }),
        services.diagnostics.aggregateFailures({ since, departmentId })
      ]);

      res.json({
        items,
        page,
        pageSize,
        // filteredTotal: 当前 since/errorType/hrAccountId 过滤下的命中总数，
        //                用于分页器；total 仍然给到 aggregate 总数以保持回退兼容。
        filteredTotal,
        total: aggregate.total,
        aggregate
      });
    } catch (error) {
      next(error);
    }
  });

  // 截图查看：路径必须在诊断目录下，扩展名只接受常见图片格式；
  // dept_admin 还需校验路径属于本部门 HR 的事件，避免直接拼路径越权窥视他部门。
  router.get('/diagnostics/screenshot', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const requestedPath = req.query.path;
      if (!requestedPath || typeof requestedPath !== 'string') {
        return res.status(400).json({ error: 'path_required' });
      }

      const projectRoot = path.resolve(__dirname, '..', '..');
      const diagDir = path.resolve(config.diagnosticRoot || path.join(projectRoot, 'tmp', 'diag'));
      const candidate = path.isAbsolute(requestedPath)
        ? path.resolve(requestedPath)
        : path.resolve(projectRoot, requestedPath);

      // 路径越界防护：解析后必须严格在 diagDir 下
      if (candidate !== diagDir && !candidate.startsWith(diagDir + path.sep)) {
        return res.status(403).json({ error: 'path_out_of_scope' });
      }
      const ext = path.extname(candidate).toLowerCase();
      if (!['.jpg', '.jpeg', '.png'].includes(ext)) {
        return res.status(400).json({ error: 'invalid_extension' });
      }

      // 部门权限：非 system_admin 必须在该部门可见的事件里查得到这条 path
      if (!isSystemAdmin(req.user) && req.user.department_id) {
        const owns = await pool?.query(
          `select 1
             from sourcing_run_events e
             join sourcing_runs r on r.id = e.run_id
             join hr_accounts ha on ha.id = r.hr_account_id
            where e.payload->>'screenshotPath' = $1
              and ha.department_id = $2
            limit 1`,
          [requestedPath, req.user.department_id]
        );
        if (!owns?.rows?.length) {
          return res.status(403).json({ error: 'forbidden_screenshot' });
        }
      }

      try {
        await fs.access(candidate);
      } catch {
        return res.status(404).json({ error: 'screenshot_not_found' });
      }

      const contentType = ext === '.png' ? 'image/png' : 'image/jpeg';
      res.set({
        'Content-Type': contentType,
        'Cache-Control': 'private, max-age=300'
      });
      createReadStream(candidate).pipe(res);
    } catch (error) {
      next(error);
    }
  });

  // --- Admin routes (require auth + admin role) ---
  router.get('/departments', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      let result;
      if (isSystemAdmin(req.user)) {
        result = await pool?.query('select * from departments order by id');
      } else {
        result = await pool?.query('select * from departments where id = $1 order by id', [req.user.department_id]);
      }
      result ||= { rows: [] };
      res.json({ items: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/departments', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const name = (req.body?.name || '').trim();
      if (!name) {
        return res.status(400).json({ error: 'name_required', message: '部门名称不能为空' });
      }
      const exists = await pool?.query('select id from departments where name = $1 limit 1', [name]);
      if (exists?.rows[0]) {
        return res.status(409).json({ error: 'department_name_exists', message: '部门名称已存在' });
      }
      const result = await pool?.query(
        'insert into departments (name) values ($1) returning *',
        [name]
      );
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/departments/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { name, status } = req.body;
      const trimmedName = typeof name === 'string' ? name.trim() : name;
      if (typeof trimmedName === 'string' && trimmedName.length > 0) {
        const exists = await pool?.query(
          'select id from departments where name = $1 and id <> $2 limit 1',
          [trimmedName, req.params.id]
        );
        if (exists?.rows[0]) {
          return res.status(409).json({ error: 'department_name_exists', message: '部门名称已存在' });
        }
      }
      if (status === 'inactive' || status === 'disabled') {
        const hasUsers = await pool?.query(
          'select count(*) from users where department_id = $1', [req.params.id]
        );
        if (parseInt(hasUsers.rows[0].count) > 0) {
          return res.status(400).json({ error: 'department_has_users', message: '该部门下还有用户，无法禁用，请先移除或转移该部门下的所有用户' });
        }
        const hasHr = await pool?.query(
          'select count(*) from hr_accounts where department_id = $1', [req.params.id]
        );
        if (parseInt(hasHr.rows[0].count) > 0) {
          return res.status(400).json({ error: 'department_has_hr_accounts', message: '该部门下还有HR账号，无法禁用，请先移除或转移该部门下的HR账号' });
        }
      }
      const result = await pool?.query(`
        update departments
        set name = coalesce($2, name),
            status = coalesce($3, status),
            updated_at = now()
        where id = $1
        returning *
      `, [req.params.id, trimmedName || null, status]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'department_not_found' });
      }
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/departments/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasUsers = await pool?.query(
        'select count(*) from users where department_id = $1', [req.params.id]
      );
      if (parseInt(hasUsers.rows[0].count) > 0) {
        return res.status(400).json({ error: 'department_has_users', message: '该部门下还有用户，无法删除，请先移除或转移该部门下的所有用户' });
      }
      const hasHr = await pool?.query(
        'select count(*) from hr_accounts where department_id = $1', [req.params.id]
      );
      if (parseInt(hasHr.rows[0].count) > 0) {
        return res.status(400).json({ error: 'department_has_hr_accounts', message: '该部门下还有HR账号，无法删除，请先移除或转移该部门下的HR账号' });
      }
      await pool?.query('delete from departments where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/users', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      let query = `
        select u.id, u.name, u.email, u.phone, u.role, u.department_id,
               u.status, u.expires_at, u.max_hr_accounts,
               d.name as department_name
        from users u
        left join departments d on d.id = u.department_id
      `;
      const values = [];
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ` where u.department_id = $1`;
      }
      query += ' order by u.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      assertSupportedUserRole(req.body.role);
      if (!isSystemAdmin(req.user)) {
        // 部门管理员只能创建本部门下的普通 HR 用户，不能创建另一个 dept_admin 或 system_admin
        if (req.body.role && req.body.role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能创建 HR 角色的用户' });
        }
        if (!req.body.role) {
          req.body.role = 'hr';
        }
        if (req.body.departmentId && String(req.body.departmentId) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能在自己的部门下创建用户' });
        }
        if (!req.body.departmentId) {
          req.body.departmentId = req.user.department_id;
        }
      }
      const user = await services.auth.createUser(req.body);
      res.json({ item: user });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/users/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const normalize = (v) => (typeof v === 'string' && v.trim() === '' ? null : v);
      const name = normalize(req.body.name);
      const email = normalize(req.body.email);
      const phone = normalize(req.body.phone);
      const role = normalize(req.body.role);
      const departmentId = normalize(req.body.departmentId);
      const status = normalize(req.body.status);
      assertSupportedUserRole(role);
      if (!isSystemAdmin(req.user)) {
        const target = await pool?.query('select department_id, role from users where id = $1', [req.params.id]);
        if (!target?.rows[0] || String(target.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能编辑自己部门的用户' });
        }
        // 部门管理员只能编辑本部门的普通 HR；不能编辑同部门的其他 dept_admin/system_admin
        if (target.rows[0].role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能编辑本部门的 HR 用户' });
        }
        // 不允许把目标角色改为 hr 以外，避免提权
        if (role && role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员不能修改用户角色' });
        }
      }
      if (email) {
        const dup = await pool?.query('select id from users where email = $1 and id <> $2 limit 1', [email, req.params.id]);
        if (dup?.rows[0]) {
          return res.status(409).json({ error: 'email_already_exists', message: '该邮箱已被注册' });
        }
      }
      const fields = ['name', 'email', 'phone', 'role', 'department_id', 'status'];
      const vals = [name, email, phone, role, departmentId, status];
      const setClauses = fields.map((f, i) => `${f} = coalesce($${i + 2}, ${f})`).join(', ');
      const result = await pool?.query(`
        update users
        set ${setClauses}, updated_at = now()
        where id = $1
        returning id, name, email, phone, role, department_id, status, expires_at, max_hr_accounts
      `, [req.params.id, ...vals]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'user_not_found' });
      }
      res.json({ item: result.rows[0] });
    } catch (error) {
      if (error?.code === '23505') {
        return res.status(409).json({ error: 'email_already_exists', message: '该邮箱已被注册' });
      }
      next(error);
    }
  });

  router.patch('/users/:id/limits', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { expiresAt, maxHrAccounts } = req.body;
      const normalizedExpiresAt = normalizeExpiresAt(expiresAt);
      const result = await pool?.query(`
        update users
        set expires_at = $2,
            max_hr_accounts = coalesce($3, max_hr_accounts),
            updated_at = now()
        where id = $1
        returning id, name, email, role, department_id, status, expires_at, max_hr_accounts
      `, [req.params.id, normalizedExpiresAt, maxHrAccounts]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'user_not_found' });
      }
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.post('/users/:id/reset-password', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!isSystemAdmin(req.user)) {
        const target = await pool?.query('select department_id, role from users where id = $1', [req.params.id]);
        if (!target?.rows[0] || String(target.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能重置本部门用户的密码' });
        }
        if (target.rows[0].role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能重置本部门 HR 用户的密码' });
        }
      }
      const { password } = req.body;
      if (!password || password.length < 6) {
        return res.status(400).json({ error: 'password_too_short', message: '密码不能少于6位' });
      }
      const bcrypt = require('bcryptjs');
      const hash = await bcrypt.hash(password, 10);
      await pool?.query('update users set password_hash = $2, updated_at = now() where id = $1', [req.params.id, hash]);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/users/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (String(req.params.id) === String(req.user.id)) {
        return res.status(400).json({ error: 'cannot_delete_self', message: '不能删除自己的账号' });
      }
      if (!isSystemAdmin(req.user)) {
        const target = await pool?.query('select department_id, role from users where id = $1', [req.params.id]);
        if (!target?.rows[0] || String(target.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能删除本部门用户' });
        }
        if (target.rows[0].role !== 'hr') {
          return res.status(403).json({ error: 'forbidden', message: '部门管理员只能删除本部门 HR 用户' });
        }
      }
      const hasHr = await pool?.query(
        'select count(*) from hr_accounts where user_id = $1', [req.params.id]
      );
      if (parseInt(hasHr.rows[0].count) > 0) {
        return res.status(400).json({ error: 'user_has_hr_account', message: '该用户关联了HR账号，请先解除关联' });
      }
      const isManager = await pool?.query(
        'select count(*) from hr_accounts where manager_user_id = $1', [req.params.id]
      );
      if (parseInt(isManager.rows[0].count) > 0) {
        return res.status(400).json({ error: 'user_is_hr_manager', message: '该用户是其他HR账号的管理者，请先变更管理者' });
      }
      await pool?.query('delete from users where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) {
      next(error);
    }
  });

  router.get('/hr-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      let query = `
        select ha.id, ha.name, ha.status, ha.notes,
               ha.user_id, ha.department_id, ha.manager_user_id,
               u.name as user_name, u.email as user_email,
               d.name as department_name
        from hr_accounts ha
        join users u on u.id = ha.user_id
        left join departments d on d.id = ha.department_id
      `;
      const values = [];
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ` where ha.department_id = $1`;
      }
      query += ' order by ha.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows });
    } catch (error) {
      next(error);
    }
  });

  router.post('/hr-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { userId, departmentId, managerUserId, name, notes } = req.body;
      if (!isSystemAdmin(req.user)) {
        const deptId = departmentId || req.user.department_id;
        if (String(deptId) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能在自己的部门下创建HR账号' });
        }
        // 同 PATCH 路径：被关联的用户必须属于本部门
        const ids = [userId, managerUserId].filter(Boolean);
        if (ids.length > 0) {
          const targetUsers = await pool?.query(
            'select id, department_id, status from users where id = any($1::int[])',
            [ids]
          );
          if ((targetUsers?.rows?.length || 0) !== ids.length) {
            return res.status(400).json({ error: 'user_not_found', message: '关联的用户不存在' });
          }
          for (const u of targetUsers.rows) {
            if (String(u.department_id) !== String(req.user.department_id)) {
              return res.status(403).json({ error: 'forbidden', message: '关联的用户必须属于本部门' });
            }
            if (u.status !== 'active') {
              return res.status(400).json({ error: 'invalid_user_status', message: '关联的用户必须是启用状态' });
            }
          }
        }
        if (req.user.max_hr_accounts > 0) {
          const countResult = await pool?.query(
            'select count(*) from hr_accounts where department_id = $1',
            [req.user.department_id]
          );
          if (parseInt(countResult.rows[0].count) >= req.user.max_hr_accounts) {
            return res.status(400).json({
              error: 'hr_account_limit_reached',
              message: `HR账号数量已达上限（${req.user.max_hr_accounts}个），请联系系统管理员`
            });
          }
        }
      }
      const licenseStatus = await getHrAccountLicenseStatus({
        pool,
        license: req.license
      });
      if (!licenseStatus.allowed) {
        return res.status(400).json({
          error: licenseStatus.error,
          message: licenseStatus.message,
          limit: licenseStatus.limit,
          activeCount: licenseStatus.activeCount
        });
      }
      const result = await pool?.query(`
        insert into hr_accounts (user_id, department_id, manager_user_id, name, notes)
        values ($1, $2, $3, $4, $5)
        returning *
      `, [userId, departmentId || null, managerUserId || null, name, notes || null]);
      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.patch('/hr-accounts/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!isSystemAdmin(req.user)) {
        const ha = await pool?.query('select department_id from hr_accounts where id = $1', [req.params.id]);
        if (!ha?.rows[0] || String(ha.rows[0].department_id) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '只能编辑自己部门的HR账号' });
        }
        if (req.body.departmentId && String(req.body.departmentId) !== String(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden', message: '不能将HR账号迁出本部门' });
        }
      }
      const normalizeStr = (v) => (typeof v === 'string' && v.trim() === '' ? null : v);
      const name = normalizeStr(req.body.name);
      const status = normalizeStr(req.body.status);
      const notes = req.body.notes === undefined ? null : req.body.notes; // 允许清空备注
      const managerUserId = normalizeStr(req.body.managerUserId);
      const userId = normalizeStr(req.body.userId);
      const departmentId = normalizeStr(req.body.departmentId);

      // 安全校验：dept_admin 改 user_id / manager_user_id 时，被关联的用户必须属于本部门，
      // 否则会通过把外部门用户绑到本部门 HR 账号、再让其登录的方式跨部门访问数据。
      // system_admin 不受此限制（可以做跨部门重新分配）。
      if (!isSystemAdmin(req.user) && (userId || managerUserId)) {
        const ids = [userId, managerUserId].filter(Boolean);
        const targetUsers = await pool?.query(
          'select id, department_id, status, role from users where id = any($1::int[])',
          [ids]
        );
        const targetDeptId = String(req.user.department_id);
        for (const u of targetUsers?.rows || []) {
          if (String(u.department_id) !== targetDeptId) {
            return res.status(403).json({
              error: 'forbidden',
              message: '关联的用户必须属于本部门'
            });
          }
          if (u.status !== 'active') {
            return res.status(400).json({
              error: 'invalid_user_status',
              message: '关联的用户必须是启用状态'
            });
          }
        }
        if ((targetUsers?.rows?.length || 0) !== ids.length) {
          return res.status(400).json({
            error: 'user_not_found',
            message: '关联的用户不存在'
          });
        }
      }
      // notes 用 coalesce 不允许清空，这里走 case 判断：传 null 时不动，传字符串时覆盖
      const result = await pool?.query(`
        update hr_accounts
        set name = coalesce($2, name),
            status = coalesce($3, status),
            notes = case when $4::text is null then notes else $4 end,
            manager_user_id = coalesce($5, manager_user_id),
            user_id = coalesce($6, user_id),
            department_id = coalesce($7, department_id),
            updated_at = now()
        where id = $1
        returning *
      `, [req.params.id, name, status, notes, managerUserId, userId, departmentId]);
      if (!result.rows[0]) {
        return res.status(404).json({ error: 'hr_account_not_found' });
      }

      // 级联停用：HR 停用时，关联的 BOSS 账号和浏览器实例也应停用
      if (status === 'inactive') {
        const bossIds = await pool?.query(
          "select id from boss_accounts where hr_account_id = $1 and status = 'active'",
          [req.params.id]
        );
        if (bossIds.rows.length > 0) {
          await pool?.query(
            "update boss_accounts set status = 'inactive', updated_at = now() where hr_account_id = $1 and status = 'active'",
            [req.params.id]
          );
          const ids = bossIds.rows.map(r => r.id);
          await pool?.query(
            `update browser_instances set status = 'disabled', current_run_id = null, updated_at = now()
             where boss_account_id = any($1) and status != 'disabled'`,
            [ids]
          );
        }
        // 停用关联的调度任务
        await pool?.query(
          "update scheduled_jobs set enabled = false, updated_at = now() where hr_account_id = $1 and enabled = true",
          [req.params.id]
        );
      }

      // 级联启用：HR 重新启用时，恢复关联的 BOSS 账号和浏览器实例
      if (status === 'active') {
        await pool?.query(
          "update boss_accounts set status = 'active', updated_at = now() where hr_account_id = $1 and status = 'inactive'",
          [req.params.id]
        );
        const bossIds = await pool?.query(
          "select id from boss_accounts where hr_account_id = $1",
          [req.params.id]
        );
        if (bossIds.rows.length > 0) {
          const ids = bossIds.rows.map(r => r.id);
          await pool?.query(
            `update browser_instances set status = 'idle', updated_at = now()
             where boss_account_id = any($1) and status = 'disabled'`,
            [ids]
          );
        }
      }

      res.json({ item: result.rows[0] });
    } catch (error) {
      next(error);
    }
  });

  router.delete('/hr-accounts/:id', async (req, res, next) => {
    let transactionStarted = false;
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasBoss = await pool?.query(
        'select count(*) from boss_accounts where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasBoss.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_boss_accounts', message: '该HR账号下还有BOSS账号，请先删除关联的BOSS账号' });
      }
      const hasJobs = await pool?.query(
        'select count(*) from jobs where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasJobs.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_jobs', message: '该HR账号下还有职位数据，无法删除' });
      }
      const hasRuns = await pool?.query(
        'select count(*) from sourcing_runs where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasRuns.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_runs', message: '该HR账号下还有执行记录，无法删除' });
      }
      const hasCandidates = await pool?.query(
        'select count(*) from job_candidates where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasCandidates.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_candidates', message: '该HR账号下还有候选人数据，无法删除' });
      }
      const hasSchedules = await pool?.query(
        'select count(*) from scheduled_jobs where hr_account_id = $1', [req.params.id]
      );
      if (parseInt(hasSchedules.rows[0].count) > 0) {
        return res.status(400).json({ error: 'hr_account_has_schedules', message: '该HR账号下还有调度任务，无法删除' });
      }
      await pool?.query('begin');
      transactionStarted = true;
      await pool?.query('delete from hr_account_work_config where hr_account_id = $1', [req.params.id]);
      await pool?.query('delete from hr_accounts where id = $1', [req.params.id]);
      await pool?.query('commit');
      transactionStarted = false;
      res.json({ ok: true });
    } catch (error) {
      if (transactionStarted) {
        await pool?.query('rollback').catch(() => {});
      }
      next(error);
    }
  });

  // --- BOSS accounts ---
  router.get('/boss-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const values = [];
      let query = `
        select ba.*, ha.name as hr_account_name
        from boss_accounts ba
        left join hr_accounts ha on ha.id = ba.hr_account_id
      `;
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ' where ha.department_id = $1';
      }
      query += ' order by ba.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows });
    } catch (error) { next(error); }
  });

  router.post('/boss-accounts', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { hrAccountId, bossLoginName, displayName } = req.body;
      const result = await pool?.query(`
        insert into boss_accounts (hr_account_id, boss_login_name, display_name)
        values ($1, $2, $3) returning *
      `, [hrAccountId, bossLoginName || null, displayName || null]);
      res.json({ item: result.rows[0] });
    } catch (error) { next(error); }
  });

  router.patch('/boss-accounts/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { bossLoginName, displayName, status } = req.body;
      const result = await pool?.query(`
        update boss_accounts
        set boss_login_name = coalesce($2, boss_login_name),
            display_name = coalesce($3, display_name),
            status = coalesce($4, status),
            updated_at = now()
        where id = $1 returning *
      `, [req.params.id, bossLoginName, displayName, status]);
      if (!result.rows[0]) return res.status(404).json({ error: 'not_found' });
      res.json({ item: result.rows[0] });
    } catch (error) { next(error); }
  });

  router.delete('/boss-accounts/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasBi = await pool?.query('select count(*) from browser_instances where boss_account_id = $1', [req.params.id]);
      if (parseInt(hasBi.rows[0].count) > 0) {
        return res.status(400).json({ error: 'has_browser_instances', message: '该BOSS账号下还有浏览器实例，请先删除' });
      }
      await pool?.query('delete from boss_accounts where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  // --- Browser instances ---
  router.get('/browser-instances', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const values = [];
      let query = `
        select bi.*, ba.boss_login_name, ba.display_name as boss_display_name,
               ba.hr_account_id, ha.name as hr_account_name,
               t.name as tunnel_name, t.enabled as tunnel_enabled, t.status as tunnel_status,
               s.state as boss_auth_state, s.reason as boss_auth_reason,
               s.evidence as boss_auth_evidence, s.changed_at as boss_auth_changed_at
        from browser_instances bi
        left join boss_accounts ba on ba.id = bi.boss_account_id
        left join hr_accounts ha on ha.id = ba.hr_account_id
        left join tunnels t on t.id = bi.tunnel_id
        left join boss_account_auth_state s on s.boss_account_id = ba.id
      `;
      if (!isSystemAdmin(req.user)) {
        values.push(req.user.department_id);
        query += ' where ha.department_id = $1';
      }
      query += ' order by bi.id';
      const result = await pool?.query(query, values) || { rows: [] };
      res.json({ items: result.rows, bindingHost: browserBindingHost });
    } catch (error) { next(error); }
  });

  router.post('/browser-instances', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { bossAccountId, instanceName, tunnelId } = req.body;
      if (!bossAccountId) {
        return res.status(400).json({ error: 'missing_fields', message: 'bossAccountId 必填' });
      }
      try {
        const accountResult = await pool?.query(
          'select id, boss_login_name, display_name from boss_accounts where id = $1',
          [Number(bossAccountId)]
        );
        const account = accountResult?.rows?.[0];
        if (!account) {
          return res.status(404).json({ error: 'boss_account_not_found', message: '未找到关联的 BOSS 账号' });
        }
        const binding = buildGeneratedBrowserBinding(account, await getNextBrowserDebugPort(pool), browserBindingHost);
        const result = await pool?.query(`
          insert into browser_instances (boss_account_id, instance_name, cdp_endpoint, user_data_dir, download_dir, debug_port, host, tunnel_id)
          values ($1, $2, $3, $4, $5, $6, $7, $8) returning *
        `, [
          Number(bossAccountId),
          instanceName || null,
          binding.cdpEndpoint,
          binding.userDataDir,
          binding.downloadDir,
          binding.debugPort,
          binding.host,
          tunnelId || null
        ]);
        res.json({ item: result.rows[0] });
      } catch (err) {
        if (err && err.code === '23505') {
          return res.status(409).json({
            error: 'duplicate_instance',
            message: '端口或 profile 目录已被其它浏览器实例占用，无法新增'
          });
        }
        throw err;
      }
    } catch (error) { next(error); }
  });

  router.patch('/browser-instances/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { instanceName, status, tunnelId } = req.body;
      const tunnelIdParam = tunnelId === undefined ? undefined : (tunnelId === null || tunnelId === '' ? null : Number(tunnelId));
      try {
        const result = await pool?.query(`
          update browser_instances
          set instance_name = coalesce($2, instance_name),
              status = coalesce($3, status),
              tunnel_id = case when $5::boolean then $4::bigint else tunnel_id end,
              updated_at = now()
          where id = $1 returning *
        `, [req.params.id, instanceName, status, tunnelIdParam ?? null, tunnelIdParam !== undefined]);
        if (!result.rows[0]) return res.status(404).json({ error: 'not_found' });
        res.json({ item: result.rows[0] });
      } catch (err) {
        if (err && err.code === '23505') {
          return res.status(409).json({
            error: 'duplicate_instance',
            message: '端口或 profile 目录已被其它浏览器实例占用，无法修改'
          });
        }
        throw err;
      }
    } catch (error) { next(error); }
  });

  router.delete('/browser-instances/:id', async (req, res, next) => {
    try {
      if (!req.user || !isSystemAdmin(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const hasRuns = await pool?.query(
        'select count(*) from sourcing_runs where browser_instance_id = $1', [req.params.id]
      );
      if (parseInt(hasRuns.rows[0].count) > 0) {
        return res.status(400).json({ error: 'browser_instance_has_runs', message: '该浏览器实例还有关联的执行记录，无法删除' });
      }
      await pool?.query('delete from browser_instances where id = $1', [req.params.id]);
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  // --- BOSS 账号停摆状态（登录失效 / 风控验证）---
  router.get('/boss-auth-state', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!services.bossAuthState) return res.json({ items: [] });
      const departmentId = isSystemAdmin(req.user) ? null : (req.user.department_id || null);
      const items = await services.bossAuthState.listPaused({ departmentId });
      res.json({ items });
    } catch (error) { next(error); }
  });

  // 管理员手动恢复：HR 已经在 Chrome 里重新登录 / 完成验证后调用，
  // 解除停摆状态并触发一次 catch-up tick 重新派任务。
  router.post('/boss-accounts/:id/auth-state/clear', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      if (!services.bossAuthState) return res.status(503).json({ error: 'service_unavailable' });
      const bossAccountId = Number(req.params.id);
      if (!Number.isFinite(bossAccountId) || bossAccountId <= 0) {
        return res.status(400).json({ error: 'invalid_id' });
      }
      // dept_admin 只能清自己部门的账号
      if (!isSystemAdmin(req.user)) {
        const r = await pool?.query(
          `select ha.department_id
           from boss_accounts ba
           left join hr_accounts ha on ha.id = ba.hr_account_id
           where ba.id = $1`,
          [bossAccountId]
        );
        const deptId = r?.rows?.[0]?.department_id;
        if (!deptId || Number(deptId) !== Number(req.user.department_id)) {
          return res.status(403).json({ error: 'forbidden' });
        }
      }
      const cleared = await services.bossAuthState.clearByBossAccount(bossAccountId);
      res.json({ ok: cleared });
    } catch (error) { next(error); }
  });

  router.get('/browser-instances/:id/screenshot', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      try {
        const includeViewport = req.query.viewport === '1';
        const result = await client.captureAnyScreenshot({ format: 'jpeg', quality: 60, includeViewport });
        const buffer = Buffer.from(result.data, 'base64');
        const headers = {
          'Content-Type': 'image/jpeg',
          'Content-Length': buffer.length,
          'Cache-Control': 'no-store',
          'X-Page-Url': encodeURIComponent(result.url || ''),
          'X-Page-Title': encodeURIComponent(result.title || '')
        };
        if (result.viewport) {
          headers['X-Viewport-Width'] = String(result.viewport.width || 0);
          headers['X-Viewport-Height'] = String(result.viewport.height || 0);
        }
        res.set(headers);
        res.send(buffer);
      } catch (err) {
        res.status(502).json({ error: 'screenshot_failed', message: err.message });
      }
    } catch (error) { next(error); }
  });

  router.post('/browser-instances/:id/click', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { x, y } = req.body;
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.clickOnAnyPage({ x, y });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/browser-instances/:id/type', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { text } = req.body || {};
      if (typeof text !== 'string' || text.length === 0) {
        return res.status(400).json({ error: 'missing_text', message: '请输入要发送到浏览器的文字' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.typeTextOnAnyPage({ text });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/browser-instances/:id/key', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const keyPayload = resolveLiveViewManualKey(req.body?.key);
      if (!keyPayload) {
        return res.status(400).json({ error: 'unsupported_key', message: '当前仅支持 Enter、Tab、Escape、Backspace、Delete' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.pressKeyOnAnyPage(keyPayload);
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/browser-instances/:id/scroll', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const { x, y, deltaX, deltaY } = req.body || {};
      if (x === undefined || y === undefined) {
        return res.status(400).json({ error: 'missing_coordinates', message: '滚动操作需要目标坐标' });
      }
      if ((Number(deltaX) || 0) === 0 && (Number(deltaY) || 0) === 0) {
        return res.status(400).json({ error: 'missing_wheel_delta', message: '滚动操作需要 deltaX 或 deltaY' });
      }
      const browserInstance = await findBrowserInstanceById(req.params.id);
      if (!browserInstance) return res.status(404).json({ error: 'not_found' });
      if (!(await ensureViewModeWritable(req, res, browserInstance))) return;
      const client = createBossCdpClient(browserInstance.cdp_endpoint);
      const result = await client.scrollOnAnyPage({ x, y, deltaX, deltaY });
      res.json(result);
    } catch (error) { next(error); }
  });

  router.post('/browser-instances/:id/check', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const bi = await pool?.query('select * from browser_instances where id = $1', [req.params.id]);
      if (!bi.rows[0]) return res.status(404).json({ error: 'not_found' });
      const endpoint = bi.rows[0].cdp_endpoint;
      try {
        const resp = await cdpFetch(`${endpoint}/json/version`);
        const data = await resp.json();
        // Also report the Chrome process's actual command line (Linux only)
        // so admin can visually confirm --proxy-server is present. This is
        // the one thing that catches "restart looked fine but was a no-op".
        let chromeCmdline = null;
        try {
          const os = require('node:os');
          if (os.platform() === 'linux') {
            const { execFileSync } = require('node:child_process');
            const url = new URL(endpoint);
            const port = url.port || '9222';
            const out = execFileSync('sh', ['-c',
              `for pid in $(lsof -t -iTCP:${port} -sTCP:LISTEN 2>/dev/null); do tr '\\0' ' ' < /proc/$pid/cmdline 2>/dev/null && echo; done`
            ], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 }).toString().trim();
            if (out) chromeCmdline = out.split('\n')[0];
          }
        } catch {}
        // Expected proxy for comparison
        let expectedProxy = null;
        try {
          if (typeof global.__buildProxyConfig === 'function') {
            expectedProxy = await global.__buildProxyConfig(Number(req.params.id));
          }
        } catch {}
        await pool?.query('update browser_instances set last_seen_at = now(), status = $2 where id = $1', [req.params.id, 'idle']);
        res.json({
          ok: true,
          browser: data.Browser || 'unknown',
          status: 'online',
          chromeCmdline,
          expectedProxy,
          proxyApplied: chromeCmdline && expectedProxy
            ? chromeCmdline.includes(`--proxy-server=${expectedProxy.server}`)
            : null
        });
      } catch {
        await pool?.query("update browser_instances set status = 'offline' where id = $1", [req.params.id]);
        res.json({ ok: false, status: 'offline', message: '无法连接到浏览器 CDP: ' + endpoint });
      }
    } catch (error) { next(error); }
  });

  router.post('/browser-instances/:id/restart', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) {
        return res.status(403).json({ error: 'forbidden' });
      }
      const bi = await pool?.query('select * from browser_instances where id = $1', [req.params.id]);
      if (!bi.rows[0]) return res.status(404).json({ error: 'not_found' });
      const instance = bi.rows[0];
      if (instance.status === 'busy') {
        return res.status(409).json({ error: 'instance_busy', message: '浏览器实例正在执行任务，请等待任务完成后再重启' });
      }
      await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
      const { ChromeLauncher } = require('../services/chrome-launcher');
      // Must pass proxyServer on restart — otherwise Chrome comes back up
      // without any proxy config and silently bypasses the tunnel.
      let proxyConfig = null;
      try {
        if (typeof global.__buildProxyConfig === 'function') {
          proxyConfig = await global.__buildProxyConfig(instance.id);
        } else if (services?.tunnel?.getProxyConfigForBrowserInstance) {
          proxyConfig = await services.tunnel.getProxyConfigForBrowserInstance(instance.id);
        }
      } catch { proxyConfig = null; }
      const launcher = new ChromeLauncher({
        cdpEndpoint: instance.cdp_endpoint,
        chromePath: config.chromePath,
        userDataDir: instance.user_data_dir,
        downloadDir: instance.download_dir,
        proxyServer: proxyConfig?.server || null,
        proxyBypassList: proxyConfig?.bypass || null
      });
      try {
        if (isExternallyManagedBrowser(config)) {
          const result = await reconnectExternallyManagedBrowser({
            launcher,
            pool,
            instanceId: instance.id,
            endpoint: instance.cdp_endpoint,
            clearHealthBackoff: true
          });
          return res.status(result.status).json({ ...result.payload, proxy: proxyConfig });
        }

        await launcher.restart();
        if (typeof global.__clearHealthBackoff === 'function') {
          global.__clearHealthBackoff(instance.id);
        }
        await pool?.query("update browser_instances set status = 'idle', last_seen_at = now(), updated_at = now() where id = $1", [instance.id]);
        res.json({ ok: true, message: '浏览器已重启', proxy: proxyConfig });
      } catch (err) {
        await pool?.query("update browser_instances set status = 'offline', updated_at = now() where id = $1", [instance.id]);
        res.status(502).json({ error: 'restart_failed', message: '重启失败: ' + err.message });
      }
    } catch (error) { next(error); }
  });

  // --- Tunnel CRUD (department-scoped; system_admin sees everything) ---
  // The entire subsystem is gated behind `services.tunnel`. When the server
  // is started with ENABLE_TUNNEL_SUBSYSTEM=false (the default, and the only
  // supported state for customer delivery), none of these routes register.
  if (services.tunnel) {
  // Resolve a tunnel record for admin operations (department-scoped).
  async function findTunnelForAdmin(tunnelId, user) {
    if (!pool || !services.tunnel) return null;
    const tunnel = await services.tunnel.getTunnel(Number(tunnelId));
    if (!tunnel) return null;
    if (!isSystemAdmin(user)) {
      if (String(tunnel.departmentId) !== String(user.department_id)) return null;
    }
    return tunnel;
  }

  router.get('/tunnels', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const filter = isSystemAdmin(req.user) ? {} : { departmentId: req.user.department_id };
      const items = await services.tunnel.listTunnels(filter);
      res.json({ items });
    } catch (error) { next(error); }
  });

  router.get('/tunnels/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      res.json({ item: tunnel });
    } catch (error) { next(error); }
  });

  router.post('/tunnels', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const { name, bypassHosts } = req.body || {};
      let { departmentId } = req.body || {};
      if (!isSystemAdmin(req.user)) {
        departmentId = req.user.department_id;
      }
      if (!name || !String(name).trim()) {
        return res.status(400).json({ error: 'name_required' });
      }
      const tunnel = await services.tunnel.createTunnel({
        departmentId: departmentId || null,
        name: String(name).trim(),
        bypassHosts
      });
      res.json({ item: tunnel });
    } catch (error) { next(error); }
  });

  router.patch('/tunnels/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const payload = {};
      if (req.body?.name !== undefined) payload.name = String(req.body.name).trim() || tunnel.name;
      if (req.body?.bypassHosts !== undefined) payload.bypassHosts = req.body.bypassHosts;
      if (isSystemAdmin(req.user) && req.body?.departmentId !== undefined) {
        payload.departmentId = req.body.departmentId || null;
      }
      const updated = await services.tunnel.updateTunnel(Number(req.params.id), payload);
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  router.delete('/tunnels/:id', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      await services.tunnel.deleteTunnel(Number(req.params.id));
      res.json({ ok: true });
    } catch (error) { next(error); }
  });

  router.post('/tunnels/:id/enable', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const updated = await services.tunnel.enableTunnel(Number(req.params.id));
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  router.post('/tunnels/:id/disable', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const updated = await services.tunnel.disableTunnel(Number(req.params.id));
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  router.post('/tunnels/:id/rotate-token', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const updated = await services.tunnel.regenerateToken(Number(req.params.id));
      res.json({ item: updated });
    } catch (error) { next(error); }
  });

  router.put('/tunnels/:id/bypass-hosts', async (req, res, next) => {
    try {
      if (!req.user || !isAdminRole(req.user)) return res.status(403).json({ error: 'forbidden' });
      if (!services.tunnel) return res.status(404).json({ error: 'tunnel_disabled' });
      const tunnel = await findTunnelForAdmin(req.params.id, req.user);
      if (!tunnel) return res.status(404).json({ error: 'not_found' });
      const hosts = await services.tunnel.setBypassHosts(Number(req.params.id), req.body?.hosts);
      res.json({ hosts });
    } catch (error) { next(error); }
  });
  } // end of `if (services.tunnel)` — tunnel subsystem gate

  return router;
};
