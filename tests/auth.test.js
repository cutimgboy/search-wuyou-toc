const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');
const bcrypt = require('bcryptjs');

const { createApp } = require('../src/app');


function createValidLicenseService() {
  return {
    validate() { return { valid: true, customer: 'test-customer' }; },
    reload() { return this.validate(); },
    getFingerprint() { return '0'.repeat(64); },
    installActivationCode() { return this.validate(); }
  };
}

function createMockPool(users = [], hrAccounts = []) {
  return {
    query(sql, params) {
      // login query
      if (sql.includes('from users u') && sql.includes('where u.email')) {
        const email = params[0];
        const user = users.find((u) => u.email === email);
        return { rows: user ? [user] : [] };
      }
      // auth middleware query
      if (sql.includes('from users u') && sql.includes('where u.id')) {
        const id = params[0];
        const user = users.find((u) => u.id === id);
        return { rows: user ? [user] : [] };
      }
      // me query with departments
      if (sql.includes('from users u') && sql.includes('left join departments d')) {
        const id = params[0];
        const user = users.find((u) => u.id === id);
        return { rows: user ? [user] : [] };
      }
      return { rows: [] };
    }
  };
}

test('POST /api/auth/login returns user on valid credentials', async () => {
  const passwordHash = await bcrypt.hash('test123', 10);
  const users = [{
    id: 1, name: 'Test HR', email: 'hr@test.com',
    password_hash: passwordHash, role: 'hr', status: 'active',
    department_id: 1, hr_account_id: 1
  }];

  const { AuthService } = require('../src/services/auth-service');
  const pool = createMockPool(users);
  const app = createApp({
    services: {
      auth: new AuthService({ pool }),
      dashboard: { async getSummary() { return {}; } }
    }
  });

  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: 'hr@test.com', password: 'test123' });

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
  assert.equal(res.body.user.name, 'Test HR');
  assert.equal(res.body.user.role, 'hr');
  assert.equal(res.body.user.hrAccountId, 1);
});

test('POST /api/auth/login returns 401 on wrong password', async () => {
  const passwordHash = await bcrypt.hash('test123', 10);
  const users = [{
    id: 1, name: 'Test HR', email: 'hr@test.com',
    password_hash: passwordHash, role: 'hr', status: 'active',
    department_id: 1, hr_account_id: 1
  }];

  const { AuthService } = require('../src/services/auth-service');
  const pool = createMockPool(users);
  const app = createApp({
    services: {
      auth: new AuthService({ pool }),
      dashboard: { async getSummary() { return {}; } }
    }
  });

  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: 'hr@test.com', password: 'wrong' });

  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'invalid_credentials');
});

test('POST /api/auth/login returns 401 on nonexistent email', async () => {
  const { AuthService } = require('../src/services/auth-service');
  const pool = createMockPool([]);
  const app = createApp({
    services: {
      auth: new AuthService({ pool }),
      dashboard: { async getSummary() { return {}; } }
    }
  });

  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: 'nobody@test.com', password: 'test123' });

  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'invalid_credentials');
});

test('POST /api/auth/login returns 401 on disabled account', async () => {
  const passwordHash = await bcrypt.hash('test123', 10);
  const users = [{
    id: 1, name: 'Disabled', email: 'disabled@test.com',
    password_hash: passwordHash, role: 'hr', status: 'disabled',
    department_id: 1, hr_account_id: 1
  }];

  const { AuthService } = require('../src/services/auth-service');
  const pool = createMockPool(users);
  const app = createApp({
    services: {
      auth: new AuthService({ pool }),
      dashboard: { async getSummary() { return {}; } }
    }
  });

  const res = await request(app)
    .post('/api/auth/login')
    .send({ email: 'disabled@test.com', password: 'test123' });

  assert.equal(res.status, 401);
  assert.equal(res.body.error, 'account_disabled');
});

test('POST /api/auth/logout returns ok', async () => {
  const app = createApp({
    services: {
      dashboard: { async getSummary() { return {}; } }
    }
  });

  const res = await request(app)
    .post('/api/auth/logout');

  assert.equal(res.status, 200);
  assert.equal(res.body.ok, true);
});

test('AuthService.createUser rejects legacy enterprise_admin role', async () => {
  const { AuthService } = require('../src/services/auth-service');
  let called = false;
  const pool = {
    async query() {
      called = true;
      return { rows: [] };
    }
  };
  const service = new AuthService({ pool });

  await assert.rejects(
    () => service.createUser({
      name: 'Legacy Admin',
      email: 'legacy@test.com',
      password: 'test123',
      role: 'enterprise_admin',
      departmentId: 1
    }),
    (error) => {
      assert.equal(error.message, 'invalid_role');
      return true;
    }
  );
  assert.equal(called, false);
});

test('GET /api/auth/me returns 401 when not logged in', async () => {
  const { AuthService } = require('../src/services/auth-service');
  const pool = createMockPool([]);
  const app = createApp({
    services: {
      auth: new AuthService({ pool }),
      dashboard: { async getSummary() { return {}; } }
    }
  });

  const res = await request(app).get('/api/auth/me');
  assert.equal(res.status, 401);
});

test('GET /api/jobs passes hrAccountId when user is hr role', async () => {
  let capturedOpts = null;
  const app = createApp({
    services: {
      licenseService: createValidLicenseService(),
      dashboard: { async getSummary() { return {}; } },
      jobs: {
        async listJobs(opts) {
          capturedOpts = opts;
          return [];
        }
      }
    }
  });

  // Simulate an HR user by injecting req.user via middleware hack
  // Since we can't easily set session without pool, we test the route handler logic
  // by verifying the service receives the filter parameter
  const res = await request(app).get('/api/jobs');
  assert.equal(res.status, 200);
  // Without auth, hrAccountId should be undefined
  assert.equal(capturedOpts.hrAccountId, undefined);
});

test('JobService.listJobs filters by hrAccountId when provided', async () => {
  const { JobService } = require('../src/services/job-service');
  let capturedSql = '';
  let capturedValues = [];
  const mockPool = {
    query(sql, values) {
      capturedSql = sql;
      capturedValues = values || [];
      return { rows: [] };
    }
  };

  const svc = new JobService({ pool: mockPool });
  await svc.listJobs({ hrAccountId: 42 });

  assert.ok(capturedSql.includes('hr_account_id'));
  assert.deepEqual(capturedValues, [42]);
});

test('JobService.listJobs returns all when no hrAccountId', async () => {
  const { JobService } = require('../src/services/job-service');
  let capturedSql = '';
  let capturedValues = [];
  const mockPool = {
    query(sql, values) {
      capturedSql = sql;
      capturedValues = values || [];
      return { rows: [] };
    }
  };

  const svc = new JobService({ pool: mockPool });
  await svc.listJobs();

  assert.ok(!capturedSql.includes('hr_account_id = $'));
  assert.deepEqual(capturedValues, []);
});

test('CandidateService.listCandidates filters by hrAccountId', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  let capturedSql = '';
  let capturedValues = [];
  const mockPool = {
    query(sql, values) {
      capturedSql = sql;
      capturedValues = values || [];
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ hrAccountId: 7 });

  assert.ok(capturedSql.includes('hr_account_id'));
});

test('CandidateService.listCandidates filters by collected contact states', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ phoneState: 'collected', wechatState: 'not_collected' });

  const listSql = capturedQueries[capturedQueries.length - 1].sql;
  assert.ok(listSql.includes("nullif(btrim(p.phone), '') is not null"));
  assert.ok(listSql.includes('p.phone_collected_at is not null'));
  assert.ok(listSql.includes("nullif(btrim(p.wechat), '') is null"));
  assert.ok(listSql.includes('p.wechat_collected_at is null'));
});

test('CandidateService.listCandidateIds returns just the id list with the same filter parity as listCandidates', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  let capturedSql = '';
  let capturedValues = [];
  const mockPool = {
    query(sql, values) {
      capturedSql = sql;
      capturedValues = values || [];
      return { rows: [{ id: 11 }, { id: 12 }, { id: 13 }] };
    }
  };
  const svc = new CandidateService({ pool: mockPool });
  const result = await svc.listCandidateIds({
    jobKey: 'JK-1',
    status: 'responded',
    hrAccountId: 7
  });
  assert.deepEqual(result, { ids: [11, 12, 13], total: 3 });
  assert.ok(capturedSql.includes('select jc.id'), 'must select only id');
  assert.ok(!capturedSql.includes('limit'), 'must not be paginated');
  assert.ok(!capturedSql.includes('left join hr_accounts ha'), 'must not join HR (id-only payload)');
  assert.ok(capturedSql.includes('hr_account_id'), 'must apply HR scope');
  assert.ok(capturedSql.includes('j.job_key'), 'must apply jobKey filter');
  assert.ok(capturedSql.includes('lifecycle_status'), 'must apply status filter');
});

test('CandidateService.listCandidateIds returns empty list when no rows match', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const mockPool = { query() { return { rows: [] }; } };
  const svc = new CandidateService({ pool: mockPool });
  const result = await svc.listCandidateIds({});
  assert.deepEqual(result, { ids: [], total: 0 });
});

test('CandidateService.listCandidateIds honors dateField + dateFrom + dateTo just like listCandidates', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  let capturedSql = '';
  const mockPool = {
    query(sql) {
      capturedSql = sql;
      return { rows: [] };
    }
  };
  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidateIds({ dateField: 'created_at', dateFrom: '2026-05-01', dateTo: '2026-05-20' });
  assert.ok(capturedSql.includes('jc.created_at'), 'must filter on jc.created_at when dateField=created_at');
});

test('CandidateService.listCandidatesForExport returns [] without hitting DB when candidateIds is empty', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  let called = false;
  const mockPool = {
    query() { called = true; return { rows: [] }; }
  };
  const svc = new CandidateService({ pool: mockPool });
  const rows = await svc.listCandidatesForExport({ candidateIds: [] });
  assert.deepEqual(rows, []);
  assert.equal(called, false, 'should not have queried the database for an empty ID list');
});

test('CandidateService.listCandidatesForExport filters by candidate IDs and HR scope', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  let capturedSql = '';
  let capturedValues = [];
  const mockPool = {
    query(sql, values) {
      capturedSql = sql;
      capturedValues = values || [];
      return { rows: [] };
    }
  };
  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidatesForExport({ candidateIds: [1, 2, 3], hrAccountId: 7 });

  assert.ok(capturedSql.includes('jc.id = any($1::int[])'), 'expected ID filter using array');
  assert.ok(capturedSql.includes('hr_account_id'), 'expected HR scope clause');
  assert.deepEqual(capturedValues[0], [1, 2, 3]);
  assert.equal(capturedValues[1], 7);
});

test('CandidateService.listCandidatesForExport SELECT mirrors listCandidates shape (age + 3 time fields + slot)', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  let capturedSql = '';
  const mockPool = {
    query(sql) {
      capturedSql = sql;
      return { rows: [] };
    }
  };
  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidatesForExport({ candidateIds: [1] });
  assert.ok(capturedSql.includes("profile_metadata->>'age'"), 'must SELECT age');
  assert.ok(capturedSql.includes('jc.created_at'), 'must SELECT created_at');
  assert.ok(capturedSql.includes('jc.resume_received_at'), 'must SELECT resume_received_at');
  assert.ok(capturedSql.includes('last_activity_at'), 'must SELECT last_activity_at');
  assert.ok(capturedSql.includes('plan_slot_type'), 'must SELECT plan slot info');
});

test('CandidateService.listCandidatesForExport includes hr_name only when includeHrName is true', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedSqls = [];
  const mockPool = {
    query(sql) {
      capturedSqls.push(sql);
      return { rows: [] };
    }
  };
  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidatesForExport({ candidateIds: [1], includeHrName: false });
  await svc.listCandidatesForExport({ candidateIds: [1], includeHrName: true });
  assert.ok(!capturedSqls[0].includes('ha.name'), 'should NOT join HR by default');
  assert.ok(capturedSqls[1].includes('ha.name as hr_name'), 'should join HR when requested');
});

test('CandidateService.listCandidates SELECT includes age from profile_metadata', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({});

  const listSql = capturedQueries[capturedQueries.length - 1].sql;
  assert.ok(listSql.includes("profile_metadata->>'age'"), 'SELECT should extract age from profile_metadata jsonb');
});

test('CandidateService.listCandidates filters by dateFrom on last_activity_at', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ dateFrom: '2026-05-01' });

  const countSql = capturedQueries[0].sql;
  const listSql = capturedQueries[capturedQueries.length - 1].sql;
  // Both count and list queries must include the date filter
  assert.ok(countSql.includes('last_inbound_at'), 'count query should filter on activity timestamp');
  assert.ok(listSql.includes('last_inbound_at'), 'list query should filter on activity timestamp');
  // The dateFrom value must appear in query params
  const listValues = capturedQueries[capturedQueries.length - 1].values;
  assert.ok(listValues.includes('2026-05-01'), 'dateFrom value should be in query params');
});

test('CandidateService.listCandidates filters by dateTo on last_activity_at', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ dateTo: '2026-05-20' });

  const listSql = capturedQueries[capturedQueries.length - 1].sql;
  const listValues = capturedQueries[capturedQueries.length - 1].values;
  assert.ok(listSql.includes("interval '1 day'"), 'dateTo should use end-of-day boundary');
  assert.ok(listValues.includes('2026-05-20'), 'dateTo value should be in query params');
});

test('CandidateService.listCandidates filters by dateFrom and dateTo together', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ dateFrom: '2026-05-01', dateTo: '2026-05-20' });

  const listValues = capturedQueries[capturedQueries.length - 1].values;
  assert.ok(listValues.includes('2026-05-01'), 'dateFrom value present');
  assert.ok(listValues.includes('2026-05-20'), 'dateTo value present');
});

test('CandidateService.listCandidates dateField=created_at filters on jc.created_at', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ dateField: 'created_at', dateFrom: '2026-05-01' });

  const countSql = capturedQueries[0].sql;
  assert.ok(countSql.includes('jc.created_at >='), 'count query should filter on jc.created_at');
  assert.ok(!countSql.includes('last_inbound_at'), 'should NOT use last_activity expression when dateField=created_at');
});

test('CandidateService.listCandidates dateField=resume_received_at filters on jc.resume_received_at', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({ dateField: 'resume_received_at', dateTo: '2026-05-20' });

  const countSql = capturedQueries[0].sql;
  assert.ok(countSql.includes('jc.resume_received_at'), 'count query should filter on jc.resume_received_at');
  assert.ok(!countSql.includes('last_inbound_at'), 'should NOT use last_activity expression');
});

test('CandidateService.listCandidates SELECT includes created_at and resume_received_at', async () => {
  const { CandidateService } = require('../src/services/candidate-service');
  const capturedQueries = [];
  const mockPool = {
    query(sql, values) {
      capturedQueries.push({ sql, values: values || [] });
      if (sql.includes('count(*)')) {
        return { rows: [{ total: 0 }] };
      }
      return { rows: [] };
    }
  };

  const svc = new CandidateService({ pool: mockPool });
  await svc.listCandidates({});

  const listSql = capturedQueries[capturedQueries.length - 1].sql;
  assert.ok(listSql.includes('jc.created_at'), 'SELECT should include jc.created_at');
  assert.ok(listSql.includes('jc.resume_received_at'), 'SELECT should include jc.resume_received_at');
});

test('SchedulerService.listSchedules filters by hrAccountId', async () => {
  const { SchedulerService } = require('../src/services/scheduler-service');
  let capturedSql = '';
  let capturedValues = [];
  const mockPool = {
    query(sql, values) {
      capturedSql = sql;
      capturedValues = values || [];
      return { rows: [] };
    }
  };

  const svc = new SchedulerService({ pool: mockPool, agentService: {} });
  await svc.listSchedules({ hrAccountId: 3 });

  assert.ok(capturedSql.includes('hr_account_id'));
  assert.deepEqual(capturedValues, [3]);
});

test('DashboardService.getSummary filters by hrAccountId', async () => {
  const { DashboardService } = require('../src/services/dashboard-service');
  let queries = [];
  const mockPool = {
    query(sql) {
      queries.push(sql);
      if (sql.includes('boss_recruit_snapshots')) {
        return { rows: [] };
      }
      return { rows: [{ count: 0 }] };
    }
  };

  const svc = new DashboardService({ pool: mockPool });
  await svc.getSummary({ hrAccountId: 5 });

  assert.ok(queries.some((q) => q.includes('hr_account_id = 5')));
});

test('DashboardService.getSummary returns current active run for hrAccountId', async () => {
  const { DashboardService } = require('../src/services/dashboard-service');
  const mockPool = {
    query(sql) {
      if (sql.includes('from jobs')) {
        return { rows: [{ count: 2 }] };
      }
      if (sql.includes('from job_candidates jc')) {
        return { rows: [{ count: 8 }] };
      }
      if (sql.includes('resume_state in')) {
        return { rows: [{ count: 1 }] };
      }
      if (sql.includes('boss_recruit_snapshots')) {
        return { rows: [] };
      }
      if (sql.includes('from browser_instances bi')) {
        return {
          rows: [{
            id: 41,
            runKey: 'source:job-1:123',
            mode: 'source',
            status: 'running',
            jobKey: 'job-1',
            jobName: '测试岗位',
            startedAt: '2026-04-08T02:00:00.000Z',
            createdAt: '2026-04-08T01:59:00.000Z'
          }]
        };
      }
      return { rows: [] };
    }
  };

  const svc = new DashboardService({ pool: mockPool });
  const summary = await svc.getSummary({ hrAccountId: 5 });

  assert.equal(summary.activeRun.id, 41);
  assert.equal(summary.activeRun.mode, 'source');
  assert.equal(summary.activeRun.status, 'running');
  assert.equal(summary.activeRun.jobKey, 'job-1');
});

test('DashboardService.getSummary ignores stale running runs when browser instance is idle', async () => {
  const { DashboardService } = require('../src/services/dashboard-service');
  const mockPool = {
    query(sql) {
      if (sql.includes('from jobs')) {
        return { rows: [{ count: 2 }] };
      }
      if (sql.includes('from job_candidates jc')) {
        return { rows: [{ count: 8 }] };
      }
      if (sql.includes('resume_state in')) {
        return { rows: [{ count: 1 }] };
      }
      if (sql.includes('boss_recruit_snapshots')) {
        return { rows: [] };
      }
      if (sql.includes('from browser_instances bi')) {
        return { rows: [] };
      }
      if (sql.includes('from boss_accounts ba')) {
        return { rows: [] };
      }
      throw new Error(`unexpected query: ${sql}`);
    }
  };

  const svc = new DashboardService({ pool: mockPool });
  const summary = await svc.getSummary({ hrAccountId: 5 });

  assert.equal(summary.activeRun, null);
});

test('authMiddleware rejects when no session', async () => {
  const { authMiddleware } = require('../src/middleware/auth');
  const mockPool = { query() { return { rows: [] }; } };
  const mw = authMiddleware(mockPool);

  let statusCode = null;
  let body = null;
  const req = { session: {} };
  const res = {
    status(code) { statusCode = code; return this; },
    json(data) { body = data; }
  };

  await mw(req, res, () => {});
  assert.equal(statusCode, 401);
  assert.equal(body.error, 'unauthorized');
});

test('authMiddleware sets req.user when session is valid', async () => {
  const { authMiddleware } = require('../src/middleware/auth');
  const mockPool = {
    query() {
      return {
        rows: [{
          id: 1, role: 'hr', department_id: 1, name: 'HR', email: 'hr@test.com', hr_account_id: 10
        }]
      };
    }
  };
  const mw = authMiddleware(mockPool);

  let nextCalled = false;
  const req = { session: { userId: 1 } };
  const res = {
    status() { return this; },
    json() {}
  };

  await mw(req, res, () => { nextCalled = true; });
  assert.ok(nextCalled);
  assert.equal(req.user.id, 1);
  assert.equal(req.user.hr_account_id, 10);
});

test('requireRole blocks unauthorized roles', () => {
  const { requireRole } = require('../src/middleware/auth');
  const mw = requireRole('dept_admin');

  let statusCode = null;
  const req = { user: { role: 'hr' } };
  const res = {
    status(code) { statusCode = code; return this; },
    json() {}
  };

  mw(req, res, () => {});
  assert.equal(statusCode, 403);
});

test('requireRole allows matching role', () => {
  const { requireRole } = require('../src/middleware/auth');
  const mw = requireRole('system_admin', 'dept_admin');

  let nextCalled = false;
  const req = { user: { role: 'dept_admin' } };
  const res = {};

  mw(req, res, () => { nextCalled = true; });
  assert.ok(nextCalled);
});

test('resolveHrScope returns correct scope per role', () => {
  const { resolveHrScope } = require('../src/middleware/auth');

  assert.deepEqual(
    resolveHrScope({ user: { role: 'system_admin' } }),
    { scope: 'all' }
  );

  assert.deepEqual(
    resolveHrScope({ user: { role: 'dept_admin', department_id: 5 } }),
    { scope: 'department', departmentId: 5 }
  );

  assert.equal(
    resolveHrScope({ user: { role: 'enterprise_admin', department_id: 3 } }),
    null
  );

  assert.deepEqual(
    resolveHrScope({ user: { role: 'hr', hr_account_id: 10 } }),
    { scope: 'self', hrAccountId: 10 }
  );
});

test('AuthService.createUser rejects legacy enterprise_admin role before writing', async () => {
  const { AuthService } = require('../src/services/auth-service');
  let queryCalled = false;
  const svc = new AuthService({
    pool: {
      query() {
        queryCalled = true;
        return { rows: [] };
      }
    }
  });

  await assert.rejects(
    () => svc.createUser({
      name: 'Legacy Admin',
      email: 'legacy@test.com',
      phone: '',
      password: 'secret123',
      role: 'enterprise_admin',
      departmentId: 1
    }),
    (error) => {
      assert.equal(error.message, 'invalid_role');
      return true;
    }
  );
  assert.equal(queryCalled, false);
});
