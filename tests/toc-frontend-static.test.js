const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const request = require('supertest');
const vm = require('node:vm');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');

test('TOC app static pages are served with the real API binding script', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {  }
  });

  try {
    for (const page of ['home', 'jobs', 'candidates', 'candidate-detail', 'plan', 'logs', 'settings']) {
      const res = await request(app).get(`/toc-app/pages/${page}.html`).expect(200);
      assert.match(res.text, /\.\.\/assets\/toc-api\.js/);
      assert.match(res.text, /寻源助手/);
    }

    const js = await request(app).get('/toc-app/assets/toc-api.js').expect(200);
    assert.match(js.text, /\/api\/jobs/);
    assert.match(js.text, /\/api\/candidates/);
    assert.match(js.text, /\/api\/plans\/me/);
    assert.match(js.text, /\/api\/runs/);
    assert.match(js.text, /\/api\/toc\/status/);
    assert.match(js.text, /\/api\/toc\/jobs\/sync/);
    assert.match(js.text, /\/api\/toc\/source\/run-once/);
    assert.match(js.text, /\/api\/toc\/inbox-drain\/run-once/);
    assert.match(js.text, /\/api\/setup\/boss-login\/start/);
  } finally {
    await pool.end();
  }
});

test('TOC app shell and prototype brand mark use the packaged desktop app icon', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {  }
  });

  try {
    const shellPages = ['home', 'jobs', 'candidates', 'candidate-detail', 'plan', 'logs', 'settings'];
    for (const page of shellPages) {
      const res = await request(app).get(`/toc-app/pages/${page}.html`).expect(200);
      assert.match(res.text, /<span class="brand-mark" aria-hidden="true">\s*<img class="brand-icon" src="\.\.\/assets\/app-icon\.svg" alt="" \/>/s, page);
    }

    await request(app).get('/toc-app/assets/app-icon.svg').expect(200).expect('Content-Type', /svg/);
    assert.equal(
      fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/app-icon.svg'), 'utf8'),
      fs.readFileSync(path.resolve(__dirname, '..', 'build-resources/icon.svg'), 'utf8')
    );

    const prototypePagesDir = path.resolve(__dirname, '..', 'docs/design/toc/pages');
    for (const file of shellPages.map((page) => `${page}.html`)) {
      const content = fs.readFileSync(path.join(prototypePagesDir, file), 'utf8');
      assert.match(content, /<span class="brand-mark" aria-hidden="true">\s*<img class="brand-icon" src="\.\.\/assets\/app-icon\.svg" alt="" \/>/s, file);
    }
    assert.equal(
      fs.readFileSync(path.resolve(__dirname, '..', 'docs/design/toc/assets/app-icon.svg'), 'utf8'),
      fs.readFileSync(path.resolve(__dirname, '..', 'build-resources/icon.svg'), 'utf8')
    );
  } finally {
    await pool.end();
  }
});


test('TOC Electron pages do not draw fake macOS traffic-light controls inside content', () => {
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  const pageFiles = fs.readdirSync(pagesDir).filter((file) => file.endsWith('.html'));
  for (const file of pageFiles) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    assert.doesNotMatch(content, /class="traffic"|dot close|dot min|dot max|红黄绿|红绿灯|macOS chrome|macOS 标题栏/, file);
  }

  const css = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/app.css'), 'utf8');
  assert.doesNotMatch(css, /\.traffic|#FF5F57|#FEBC2E|#28C840/);
  assert.match(css, /grid-template-columns:\s*minmax\(0, 1fr\) auto minmax\(0, 1fr\)/);
});

test('TOC Electron pages do not depend on external Google Fonts during menu navigation', () => {
  const appDir = path.resolve(__dirname, '..', 'public/toc-app');
  const stack = [appDir];
  const textFiles = [];

  while (stack.length > 0) {
    const current = stack.pop();
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (/\.(html|css|js)$/.test(entry.name)) {
        textFiles.push(fullPath);
      }
    }
  }

  for (const file of textFiles) {
    const content = fs.readFileSync(file, 'utf8');
    assert.doesNotMatch(content, /fonts\.googleapis\.com|fonts\.gstatic\.com/, path.relative(appDir, file));
  }
});

test('TOC SQLite app first launch is not blocked by the legacy enterprise license gate', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
    }
  });

  try {
    const page = await request(app).get('/toc-app/pages/home.html').expect(200);
    assert.match(page.text, /toc-api\.js/);

    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.mode, 'toc-sqlite');
  } finally {
    await pool.end();
  }
});

test('TOC static assets are served from repo root even when process cwd changes', async () => {
  const previousCwd = process.cwd();
  const tempCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'toc-static-cwd-'));
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);

  try {
    process.chdir(tempCwd);
    const app = createApp({
      pool,
      config: {
        bossCdpEndpoint: 'http://127.0.0.1:9223',
        selfUpgradeEnabled: false,
        loginSecurity: { ipRateLimitDisabled: true }
      },
      services: {  }
    });

    const page = await request(app).get('/toc-app/pages/home.html').expect(200);
    assert.match(page.text, /toc-api\.js/);
  } finally {
    process.chdir(previousCwd);
    await pool.end();
    fs.rmSync(tempCwd, { recursive: true, force: true });
  }
});

test('TOC logs page does not ship fake run records before API hydration', () => {
  const logs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/logs.html'), 'utf8');

  assert.doesNotMatch(logs, /高级前端工程师 · 上海|林惠雯|周锦程|陈思远|张明轩|ERR_DIALOG_TIMEOUT|RECENT_FAILURES = 6/);
  assert.doesNotMatch(logs, /var RUNS = \{|data-run="r1"|5 月 30 日|14:35:41/);
  assert.match(logs, /暂无运行记录/);
});

test('TOC home page does not ship fake live-run results before API hydration', () => {
  const home = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/home.html'), 'utf8');

  assert.doesNotMatch(home, /张磊|陈晓|触达了 8 位|14:30:31|今日已打招呼 <span class="tabular">27<\/span>/);
  assert.doesNotMatch(home, /模拟真人浏览节奏|演示开关|CAND_EMPTY \? 0 : 6/);
});

test('TOC candidates page does not ship embedded prototype candidate records', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');

  assert.doesNotMatch(candidates, /陈志远|林婉清|赵伟杰|孙雅琳|周建国|吴梦琪|郑浩然|黄一帆|刘思彤/);
  assert.doesNotMatch(candidates, /const DATA = \[\s*{/);
});

test('TOC candidates page does not ship prototype lifecycle filtering script that can fight real hydration', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');

  assert.doesNotMatch(candidates, /const DATA = \[\];/);
  assert.doesNotMatch(candidates, /function refreshLifecycleCounts\(\)/);
  assert.doesNotMatch(candidates, /document\.querySelector\("\\.lifecycle"\)\.addEventListener\("click"/);
  assert.doesNotMatch(candidates, /\/\* ── 初始渲染 ── \*\/\s*render\(\);/);
});

test('TOC candidates static fallback does not fake export or resume-download success', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');

  assert.doesNotMatch(candidates, /loading 状态演示|导出 \/ 批量下载 状态演示|原型:打开本地下载文件夹/);
  assert.doesNotMatch(candidates, /已导出 .*候选人|已下载 .*简历到本地/);
  assert.match(candidates, /toc-api\.js/);
});

test('TOC candidates bulk resume download modal does not show local quota cost copy', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  assert.doesNotMatch(candidates, /下载会消耗 BOSS 简历配额|消耗 .* 次配额|本周简历配额/);
  assert.doesNotMatch(candidates, /dl-cost|dl-remain|dl-after/);
  assert.doesNotMatch(apiScript, /dl-cost|dl-remain|dl-after/);
  assert.match(candidates, /已保存简历/);
});

test('TOC candidate list hydrator uses detail metadata for AI tier and localizes discovered status', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const tierSection = apiScript.slice(apiScript.indexOf('function candidateTier'), apiScript.indexOf('function attrs'));
  const statusSection = apiScript.slice(apiScript.indexOf('function statusLabel'), apiScript.indexOf('function badgeClass'));

  assert.match(statusSection, /discovered:\s*'待处理'/);
  assert.match(tierSection, /profile_metadata/);
  assert.match(tierSection, /priority/);
  assert.match(tierSection, /workflow_metadata/);
  assert.doesNotMatch(tierSection, /resume_state === 'downloaded'[\s\S]*lifecycle_status === 'responded'/);
});




test('TOC shared avatar colors use restrained C-end solid tokens', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/app.css'), 'utf8');
  const avatarSection = css.slice(css.indexOf(' * Avatars / color blocks'), css.indexOf(' * Inputs & fields'));

  assert.match(avatarSection, /--avatar-bg/);
  assert.match(avatarSection, /background: var\(--avatar-bg, var\(--accent\)\)/);
  assert.match(avatarSection, /box-shadow: inset 0 0 0 1px rgba\(255,255,255,\.22\)/);
  assert.match(avatarSection, /text-shadow: 0 1px 1px rgba\(15,23,42,\.18\)/);
  assert.match(avatarSection, /\.avatar\.c1 \{ --avatar-bg:/);
  assert.match(avatarSection, /\.avatar\.c6 \{ --avatar-bg:/);
  assert.doesNotMatch(avatarSection, /linear-gradient/);
  assert.doesNotMatch(avatarSection, /\.avatar\.c1 \{ background: #[0-9A-Fa-f]{6}; \}/);
});

test('TOC candidates real hydrator mirrors prototype row grouping, AI expansion, selected highlight, and avatar colors', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('async function hydrateCandidateDetail'));

  assert.match(candidatesSection, /function candidateAvatarClass/);
  assert.match(candidatesSection, /function candidateAvatarText/);
  assert.match(candidatesSection, /value\.slice\(0, 1\)/);
  assert.match(candidatesSection, /avatar avatar-round \$\{candidateAvatarClass\(c\)\}">\$\{html\(candidateAvatarText\(c\)\)\}/);
  assert.match(candidatesSection, /function renderCandidateDataTable/);
  assert.match(candidatesSection, /候选人 \/ Geek ID/);
  assert.doesNotMatch(candidatesSection, /String\(c\.name \|\| '候'\)\.slice\(0, 2\)/);
  assert.doesNotMatch(candidatesSection, /avatar avatar-(?:lg avatar-)?round c1/);

  assert.match(candidatesSection, /function renderCandidateRowsWithGroups/);
  assert.match(candidatesSection, /class="group-label/);
  assert.match(candidatesSection, /可优先跟进/);
  assert.match(candidatesSection, /其余候选人/);
  assert.match(candidatesSection, /renderCandidateRowsWithGroups\(pageItems, rows\)/);

  assert.match(candidatesSection, /class="cand-row\$\{tier === 'A' \? ' is-tier-a' : ''\}\$\{selected \? ' is-selected' : ''\}/);
  assert.match(candidatesSection, /\$\{statusMeta\.isAttention \? ' is-unsuitable' : ''\}/);
  assert.match(candidatesSection, /state\.mode === 'data'/);
  assert.match(candidatesSection, /#data-mode-toggle/);
  assert.doesNotMatch(candidatesSection, /class="card cand-card card-hover/);

  assert.match(candidatesSection, /data-ai-toggle="\$\{c\.id\}"/);
  assert.match(candidatesSection, /class="ai-expand/);
  assert.match(candidatesSection, /function toggleCandidateAi/);
  assert.match(candidatesSection, /closest\('\.ai-cell\[data-ai-toggle\]'\)/);
  assert.match(candidatesSection, /event\.key !== 'Enter' && event\.key !== ' '/);
  assert.match(candidatesSection, /AI 评语/);
  assert.match(candidatesSection, /ai-chips/);
});

test('TOC candidate list AI expansion uses real AI metadata instead of internal workflow states', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/app.css'), 'utf8');
  const aiProfileSection = apiScript.slice(apiScript.indexOf('function candidateAiProfile'), apiScript.indexOf('function renderCandidateAiChips'));
  const aiChipsSection = apiScript.slice(apiScript.indexOf('function renderCandidateAiChips'), apiScript.indexOf('function renderCandidateCooldown'));
  const rowSection = apiScript.slice(apiScript.indexOf('function renderCandidateRow'), apiScript.indexOf('function renderCandidateCard'));

  assert.match(aiProfileSection, /profile\.facts/);
  assert.match(aiProfileSection, /facts\.matchPoints/);
  assert.match(aiProfileSection, /facts\.redFlags/);
  assert.match(aiProfileSection, /profile\.reasoning/);
  assert.match(aiProfileSection, /AI 评语待同步/);
  assert.doesNotMatch(aiProfileSection, /candidate\.resume_state/);
  assert.doesNotMatch(aiProfileSection, /candidate\.lifecycle_status/);
  assert.doesNotMatch(aiProfileSection, /candidate\.notes/);
  assert.match(aiChipsSection, /AI 证据待同步/);
  assert.match(css, /\.chip-muted/);
  assert.doesNotMatch(aiChipsSection, /真实数据/);
  assert.match(rowSection, /最近状态:\$\{html\(candidateRecentStatus\(c\)\)\}/);
  assert.doesNotMatch(rowSection, /最近状态:\$\{html\(c\.notes \|\| c\.resume_state \|\| c\.lifecycle_status/);
});

test('TOC candidate list and data table localize unsuitable guard and recommend filter reasons', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesPage = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');
  const statusSection = apiScript.slice(apiScript.indexOf('function statusLabel'), apiScript.indexOf('function resumeStateLabel'));
  const noteSection = apiScript.slice(apiScript.indexOf('function humanizeCandidateNote'), apiScript.indexOf('function candidateSourceLabel'));
  const rowSection = apiScript.slice(apiScript.indexOf('function renderCandidateRow'), apiScript.indexOf('function renderContactCell'));
  const dataTableSection = apiScript.slice(apiScript.indexOf('function renderCandidateDataTable'), apiScript.indexOf('function formatPlanMinute'));
  const reasonSection = apiScript.slice(apiScript.indexOf('function humanizeRunReason'), apiScript.indexOf('function firstText'));

  assert.ok(statusSection.includes("unsuitable: '不合适'"));
  assert.ok(noteSection.includes('B 层推荐筛选'));
  assert.ok(noteSection.includes('humanizeRunReason(recommend[1])'));
  assert.ok(noteSection.includes('candidateRecentStatus(candidate)'));
  assert.ok(noteSection.includes('candidateSkippedReason(candidate)'));
  assert.ok(noteSection.includes('candidateMetadataUnfitReason(candidate)'));
  assert.ok(noteSection.includes('candidateInlineStatusReason(candidate)'));
  assert.ok(noteSection.includes('candidateRowStatusMeta(candidate, lifecycle)'));
  assert.ok(noteSection.includes('workflow?.skipped?.reason'));
  assert.ok(noteSection.includes('filterGate?.reasons'));
  assert.ok(noteSection.includes('不合适，已跳过'));
  assert.ok(noteSection.includes("label: '不合适'"));
  assert.ok(rowSection.includes('cand-unfit-reason'));
  assert.ok(rowSection.includes('is-unsuitable'));
  assert.ok(dataTableSection.includes("const normalizedGuard = String(guard || '').toLowerCase();"));
  assert.ok(dataTableSection.includes("const guardLabel = normalizedGuard === 'active' ? '正常跟进' : statusLabel(guard);"));
  assert.doesNotMatch(dataTableSection, /guardLabel = skipped \? '已跳过'/);
  assert.ok(candidatesPage.includes('.cand-row.is-unsuitable'));
  assert.ok(candidatesPage.includes('.cand-unfit-reason'));
  assert.ok(reasonSection.includes("city_mismatch: '期望城市不匹配'"));
  assert.ok(reasonSection.includes('推荐筛选不匹配'));
});

test('TOC candidates priority follow-up group uses a visible but restrained background wash', () => {
  const candidatesPage = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');
  const prioritySection = candidatesPage.slice(candidatesPage.indexOf('可优先跟进区域'), candidatesPage.indexOf('姓名 + 应聘岗位合并为一列'));

  assert.match(prioritySection, /\.cand-row\.is-tier-a \{ border-left-color: var\(--tier-a-fg\); background: color-mix\(in srgb, var\(--tier-a-bg\) 18%, var\(--surface\)\); \}/);
  assert.match(prioritySection, /\.cand-row\.is-tier-a:hover \{ background: color-mix\(in srgb, var\(--tier-a-bg\) 26%, var\(--surface\)\); \}/);
  assert.match(prioritySection, /\.group-label\.is-priority \{/);
  assert.match(prioritySection, /background: color-mix\(in srgb, var\(--tier-a-bg\) 22%, var\(--surface\)\);/);
  assert.doesNotMatch(prioritySection, /var\(--tier-a-bg\) 10%/);
  assert.doesNotMatch(prioritySection, /var\(--tier-a-bg\) 24%/);
  assert.doesNotMatch(prioritySection, /var\(--tier-a-bg\) 38%/);
});

test('TOC candidates page ships prototype-aligned pagination and cross-page bulk-selection shell', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');

  assert.match(candidates, /id="cand-pager"/);
  assert.match(candidates, /aria-label="候选人列表分页"/);
  assert.match(candidates, /id="pager-count"/);
  assert.match(candidates, /id="pager-nav"/);
  assert.match(candidates, /id="pager-size"/);
  assert.match(candidates, /<option value="20">20<\/option>/);
  assert.match(candidates, /<option value="50">50<\/option>/);
  assert.match(candidates, /<option value="100">100<\/option>/);
  assert.match(candidates, /id="pager-jump-input"/);
  assert.match(candidates, /id="pager-live"/);
  assert.match(candidates, /id="bulk-allhint"/);
});

test('TOC candidates toolbar has search, milestone filters, and an unfit shortcut', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');
  const toolbar = candidates.slice(candidates.indexOf('<div class="cand-toolbar">'), candidates.indexOf('<div class="toolbar-right">'));

  assert.match(toolbar, /id="candidate-search"/);
  assert.match(toolbar, /placeholder="搜索姓名 \/ Geek ID \/ 岗位 \/ 手机号 \/ 微信"/);
  assert.match(toolbar, /data-stage="all"/);
  assert.match(toolbar, /data-stage="today"[\s\S]*今日/);
  assert.match(toolbar, /data-stage="replied"[\s\S]*有回音/);
  assert.match(toolbar, /data-stage="resume"[\s\S]*收到简历/);
  assert.match(toolbar, /data-stage="phone"[\s\S]*已交换手机/);
  assert.match(toolbar, /data-stage="wechat"[\s\S]*已交换微信/);
  assert.match(toolbar, /data-stage="unfit"[\s\S]*不合适 \/ 跳过/);
  assert.ok(toolbar.indexOf('data-stage="all"') < toolbar.indexOf('data-stage="today"'));
  assert.ok(toolbar.indexOf('data-stage="today"') < toolbar.indexOf('data-stage="replied"'));
  assert.ok(toolbar.indexOf('data-stage="wechat"') < toolbar.indexOf('data-stage="unfit"'));
  assert.doesNotMatch(toolbar, /data-stage="contacted"|已联系/);
  assert.doesNotMatch(toolbar, /data-stage="requested"|要了简历/);
  assert.doesNotMatch(toolbar, /data-stage="received"|已收到/);
});

test('TOC design candidate prototype mirrors lookup plus data export mode', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'docs/design/toc/pages/candidates.html'), 'utf8');

  assert.match(candidates, /placeholder="搜索姓名 \/ Geek ID \/ 岗位 \/ 手机号 \/ 微信"/);
  assert.match(candidates, /id="data-mode-toggle"/);
  assert.match(candidates, /id="data-filter-panel"/);
  assert.match(candidates, /id="data-view"/);
  assert.match(candidates, /id="cand-data-table"/);
  assert.match(candidates, /候选人 \/ Geek ID/);
  assert.match(candidates, /const returningToLookup = mode === "data"/);
  assert.match(candidates, /if \(returningToLookup\) selected\.clear\(\);/);
  assert.doesNotMatch(candidates, /id="view-card"|id="card-view"|id="cand-cards"|cand-card|view-toggle/);
});

test('TOC candidates page hydrates top runtime status instead of shipping static sourcing text', () => {
  const candidates = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidates.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const runtimeSection = apiScript.slice(apiScript.indexOf('function renderRuntimeHeadStatus'), apiScript.indexOf('let tocStatusPromise'));
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('async function hydrateCandidateDetail'));

  assert.match(candidates, /id="headStatus"/);
  assert.doesNotMatch(candidates, /<span class="status-dot running">寻源中<\/span>/);
  assert.match(runtimeSection, /pause_state/);
  assert.match(runtimeSection, /运行中/);
  assert.match(runtimeSection, /已暂停/);
  assert.match(candidatesSection, /hydratePageRuntimeStatus\(\)/);
  assert.match(apiScript, /api\('\/api\/runtime-state\/me'\)/);
});

test('TOC candidates hydrator paginates candidates and treats master checkbox as page-only selection', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('async function hydrateCandidateDetail'));

  assert.match(candidatesSection, /pageSize:\s*20/);
  assert.match(candidatesSection, /function candidatePageItems/);
  assert.match(candidatesSection, /function renderCandidatePager/);
  assert.match(candidatesSection, /function candidatePageList/);
  assert.match(candidatesSection, /function goCandidatePage/);
  assert.match(candidatesSection, /#pager-size/);
  assert.match(candidatesSection, /#pager-jump-input/);
  assert.match(candidatesSection, /data-bulk="all-filtered"/);
  assert.match(candidatesSection, /data-bulk="page-only"/);
  assert.match(candidatesSection, /function toggleCandidateMasterSelection/);
  assert.match(candidatesSection, /function pruneCandidateSelectionToRows/);
  assert.match(candidatesSection, /pruneCandidateSelectionToRows\(rows\)/);
  assert.match(candidatesSection, /allowedIds\.has\(String\(id\)\)/);
  assert.match(candidatesSection, /document\.addEventListener\('change'[\s\S]*#head-master, #bulk-master/);
  assert.doesNotMatch(candidatesSection, /\['#head-master', '#bulk-master'\]\.forEach\(\(selector\) => \{\s*\$\(selector\)\?\.addEventListener\('change'/);
  assert.match(candidatesSection, /const pageItems = candidatePageItems\(allVisible\)/);
  assert.match(candidatesSection, /pageItems\.forEach/);
  assert.match(candidatesSection, /allFilteredSelected/);
  assert.match(candidatesSection, /state\.selected\.clear\(\)/);
  assert.doesNotMatch(candidatesSection, /filteredRealCandidates\(\)\.forEach\(\(candidate\) => \{\s*const id = String\(candidate\.id\);\s*if \(checked\) state\.selected\.add\(id\);\s*else state\.selected\.delete\(id\);\s*\}\);/);
});

test('TOC candidates hydrator filters phone and wechat only when actual values are present', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('async function hydrateCandidateDetail'));

  assert.match(candidatesSection, /keyword: ''/);
  assert.match(candidatesSection, /function candidateHasResume/);
  assert.match(candidatesSection, /function candidateHasPhone/);
  assert.match(candidatesSection, /function candidateHasWechat/);
  assert.match(candidatesSection, /function candidateTouchedToday/);
  assert.match(candidatesSection, /function shanghaiDateKey/);
  assert.match(candidatesSection, /last_outbound_at, candidate\.last_inbound_at/);
  assert.match(candidatesSection, /function candidateIsUnfit/);
  assert.match(candidatesSection, /function candidateMatchesStage/);
  assert.match(candidatesSection, /stage === 'today'/);
  assert.match(candidatesSection, /stage === 'phone'/);
  assert.match(candidatesSection, /stage === 'wechat'/);
  assert.match(candidatesSection, /stage === 'unfit'/);
  assert.match(candidatesSection, /counts\.today/);
  assert.match(candidatesSection, /counts\.unfit/);
  assert.match(candidatesSection, /function candidateSearchText/);
  assert.match(candidatesSection, /candidateMatchesKeyword\(c, state\.keyword\)/);
  assert.match(candidatesSection, /#candidate-search/);
  assert.match(candidatesSection, /String\(candidate\.phone \|\| ''\)\.trim\(\)/);
  assert.match(candidatesSection, /String\(candidate\.wechat \|\| ''\)\.trim\(\)/);
  assert.doesNotMatch(candidatesSection, /phone_collected_at|wechat_collected_at/);
});


test('TOC candidates bulk resume download opens the confirmation modal before the real download API call', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const downloadSection = apiScript.slice(apiScript.indexOf('function wireCandidateDownloads'), apiScript.indexOf('async function hydrateCandidateDetail'));

  assert.match(downloadSection, /openCandidateDownloadModal/);
  assert.match(downloadSection, /#btn-download/);
  assert.match(downloadSection, /#dl-confirm/);
  assert.ok(downloadSection.indexOf("$('#btn-download')") < downloadSection.indexOf("$('#dl-confirm')"));
  assert.match(downloadSection, /candidateIds:\s*ids/);
  assert.match(downloadSection, /\/api\/candidates\/bulk-resume-download/);
});

test('TOC production pages do not expose prototype-only demo controls', () => {
  const jobs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/jobs.html'), 'utf8');
  const logs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/logs.html'), 'utf8');
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');

  assert.doesNotMatch(jobs, /demo-zone|仅设计稿|状态演示|demoOffline|demoEmpty|data-demo-restore/);
  assert.doesNotMatch(logs, /emptyDemoBtn|restoreDemoBtn|恢复演示数据|切换到空态预览/);
  assert.doesNotMatch(settings, /<body[^>]*data-proto|proto-only|演示用:|boss-toggle-state/);
});

test('TOC settings page exposes LLM configuration and maps it to runtime settings', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const llmSection = settings.slice(settings.indexOf('id="spanel-llm"'), settings.indexOf('id="spanel-data"'));
  const llmConfigCard = llmSection.slice(0, llmSection.indexOf('llm-behavior-card'));

  // 对齐原型「AI 评分」:set-card + set-row 结构(非旧的 hero/field-grid 后台表单感)
  assert.match(llmSection, /<h2>AI 评分<\/h2>/);
  assert.match(llmSection, /不经过我们的服务器/);
  assert.match(llmConfigCard, /<span class="section-label">模型与密钥<\/span>/);
  assert.match(llmConfigCard, /class="set-row"/);
  assert.match(llmConfigCard, /连通性测试/);
  // 保留企业自有网关的真实功能契约:自由填模型名 + 显眼必填接口地址 + 测试并保存
  assert.match(llmSection, /id="llm-base"/);
  assert.match(llmSection, /id="llm-model"/);
  assert.match(llmSection, /id="api-key"/);
  assert.match(llmSection, /id="llm-config-summary"/);
  assert.match(llmSection, /https:\/\/your-llm-endpoint\.example\.com\/v1/);
  assert.match(llmSection, /your-model-name/);
  assert.match(llmSection, /留空则沿用已保存密钥/);
  assert.match(llmSection, /测试并保存/);
  // 未退回旧后台表单结构
  assert.doesNotMatch(llmSection, /llm-hero|llm-field-grid|llm-action-bar|llm-config-card/);
  assert.doesNotMatch(llmSection, /DeepSeek V3|deepseek-chat\\(推荐\\)|platform\\.deepseek\\.com/);
  assert.ok(apiScript.includes('function normalizeLlmModelName'));
  assert.ok(apiScript.includes("llm_base_url: payload.apiBase"));
  assert.ok(apiScript.includes("llm_model: payload.model"));
});

test('TOC settings LLM fields save only through explicit test-and-save action', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const saveSection = apiScript.slice(apiScript.indexOf('function wireSettingsSave'), apiScript.indexOf('function applySettingsNickname'));
  const testSection = apiScript.slice(apiScript.indexOf('function wireSettingsLlmTest'), apiScript.indexOf('function wireSettingsBossConnection'));

  assert.equal(saveSection.includes("llmModel.addEventListener('change'"), false);
  assert.equal(saveSection.includes("llmBase.addEventListener('change'"), false);
  assert.equal(saveSection.includes("apiKey.addEventListener('change'"), false);
  assert.ok(testSection.includes('测试并保存中…'));
  assert.ok(testSection.includes('保存后会用于自动寻源评分'));
});

test('TOC job sync waits for the async run to finish before reading jobs', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const syncSection = apiScript.slice(apiScript.indexOf('function wireJobSync'), apiScript.indexOf('async function loadAllCandidatePages'));

  assert.ok(apiScript.includes('async function waitForTocRun'));
  assert.ok(apiScript.includes('/api/runs/${encodeURIComponent(runId)}'));
  assert.ok(syncSection.includes("const result = await api('/api/toc/jobs/sync'"));
  assert.ok(syncSection.includes('const run = await waitForTocRun(result.runId);'));
  assert.ok(syncSection.indexOf('await waitForTocRun(result.runId)') < syncSection.indexOf('await hydrateJobs()'));
});

test('TOC jobs page wires BOSS shelf open/close action', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));

  assert.ok(jobsSection.includes('data-toc-job-shelf'));
  assert.ok(jobsSection.includes('data-shelf-action'));
  assert.ok(jobsSection.includes('wireJobShelfActions'));
  assert.ok(jobsSection.includes('/api/jobs/${encodeURIComponent(bossJobId)}/shelf'));
  assert.ok(jobsSection.includes("JSON.stringify({ action })"));
  assert.ok(jobsSection.includes("'打开'"));
  assert.ok(jobsSection.includes("'关闭'"));
});

test('TOC jobs page renders BOSS synced exposure stats', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));
  assert.ok(apiScript.includes('function bossJobStatsLine'));
  assert.ok(jobsSection.includes('看过我'));
  assert.ok(jobsSection.includes('沟通过'));
  assert.ok(jobsSection.includes('感兴趣'));
  assert.ok(jobsSection.includes('boss_view_count'));
});


test('TOC jobs status filter operates on hydrated rows instead of the initial placeholder', () => {
  const jobs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/jobs.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));

  assert.match(jobs, /function currentJobRows\(\)/);
  assert.match(jobs, /document\.querySelectorAll\("#jobsBody tr"\)/);
  assert.doesNotMatch(jobs, /const rows\s*=\s*Array\.from\(document\.querySelectorAll\("#jobsBody tr"\)\)/);
  assert.match(jobs, /window\.TocJobsPage\s*=\s*Object\.assign/);
  assert.match(jobs, /toc:jobs-hydrated/);
  assert.match(jobsSection, /jobRowFilterStatus\(status\)/);
  assert.match(jobsSection, /isJobOpenStatus\(j\.status\)/);
  assert.match(jobsSection, /new CustomEvent\('toc:jobs-hydrated'/);
  assert.match(apiScript, /online:\s*'开放中'/);
  assert.match(apiScript, /pending_open:\s*'待开放'/);
  assert.match(apiScript, /audit_failed:\s*'审核未通过'/);
  // 进页默认只展示「开放中」,不默认全部;无 data-status 的占位/空态行不受状态筛选误伤
  assert.match(jobs, /class="is-active" data-status="open"/);
  assert.match(jobs, /let curStatus\s*=\s*"open"/);
  assert.match(jobs, /status === null \|\| curStatus === "all"/);
});


test('TOC candidates filters and data export mode render from real backend candidates', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('function selectedCandidateIds'));

  assert.ok(candidatesSection.includes('renderCandidateViews'));
  assert.ok(candidatesSection.includes('wireCandidateFilters'));
  assert.ok(candidatesSection.includes("'#cand-data-table'"));
  assert.ok(candidatesSection.includes("'#data-mode-toggle'"));
  assert.ok(candidatesSection.includes('const returningToLookup = state.mode === \'data\''));
  assert.ok(candidatesSection.includes('if (returningToLookup) state.selected.clear();'));
  assert.ok(candidatesSection.includes('candidateMatchesDataFilters'));
  assert.ok(candidatesSection.includes("'#job-filter'"));
  assert.ok(candidatesSection.includes("'.lifecycle button[data-stage]'"));
  assert.ok(candidatesSection.includes('data-stage="${html(candidateStage(c))}"'));
  assert.ok(candidatesSection.includes("data-job-key=\"${html(c.job_key || '')}\""));
  assert.ok(candidatesSection.includes('event.stopImmediatePropagation();'));
  assert.ok(candidatesSection.includes('capture: true'));
});

test('TOC candidates preserve list filters through candidate detail navigation', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('function defaultCandidateFilterState'), apiScript.indexOf('function selectedCandidateIds'));
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(apiScript.includes("const CANDIDATE_FILTER_STORAGE_KEY = 'tocCandidateListFilters'"));
  assert.ok(candidatesSection.includes('Object.assign(state, restoreCandidateFilterState());'));
  assert.ok(candidatesSection.includes('window.sessionStorage?.getItem(CANDIDATE_FILTER_STORAGE_KEY)'));
  assert.ok(candidatesSection.includes('window.sessionStorage?.setItem(CANDIDATE_FILTER_STORAGE_KEY'));
  assert.ok(candidatesSection.includes('window.history.replaceState(null, \'\', nextUrl);'));
  assert.ok(candidatesSection.includes('applyCandidateFilterControls();'));
  assert.ok(candidatesSection.includes('candidate-detail.html?id=${encodeURIComponent(row.id || row.candidate_id)}&return=${encodeURIComponent(candidateListReturnUrl())}'));
  assert.ok(detailSection.includes('hydrateCandidateReturnLink();'));
  assert.ok(apiScript.includes("link.setAttribute('href', href);"));
  assert.ok(apiScript.includes('candidateDetailReturnSuffix()'));
});

test('TOC candidates data table displays 主搜/主投 candidate source from backend fields', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('function selectedCandidateIds'));

  assert.ok(candidatesSection.includes('function candidateSourceLabel'));
  assert.ok(candidatesSection.includes("candidate_source_type"));
  assert.ok(candidatesSection.includes("主搜/主投"));
  assert.ok(candidatesSection.includes("if (type === 'inbound' || type === 'both') return '主投';"));
  assert.ok(candidatesSection.includes("candidateSourceLabel(c)"));
});

test('TOC candidates page export saves Excel through the local backend and keeps browser download as fallback', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  assert.ok(apiScript.includes('/api/toc/candidates/export-xlsx/save'));
  assert.ok(apiScript.includes('/api/candidates/export'));
  assert.ok(apiScript.includes('/api/candidates/bulk-resume-download'));
  assert.ok(apiScript.includes('function saveLocalCandidateExport'));
  assert.ok(apiScript.includes('function downloadBlob'));
  assert.ok(apiScript.includes('wireCandidateDownloads'));
  const downloadSection = apiScript.slice(apiScript.indexOf('function wireCandidateDownloads'), apiScript.indexOf('async function hydrateCandidateDetail'));
  assert.ok(downloadSection.includes('await saveLocalCandidateExport(ids)'));
  assert.ok(downloadSection.indexOf('await saveLocalCandidateExport(ids)') < downloadSection.indexOf("downloadBlob('/api/candidates/export'"));
  assert.ok(downloadSection.includes('event.stopImmediatePropagation();'));
  assert.ok(downloadSection.includes('capture: true'));
});


test('TOC candidates refresh reloads real backend data and suppresses prototype skeleton refresh', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const candidatesSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidates'), apiScript.indexOf('function selectedCandidateIds'));

  assert.ok(candidatesSection.includes('wireCandidateRefresh'));
  assert.ok(candidatesSection.includes("'#btn-reload'"));
  assert.ok(apiScript.includes('async function loadAllCandidatePages'));
  assert.ok(apiScript.includes("api('/api/candidates?page=1&pageSize=100')"));
  assert.ok(candidatesSection.includes('loadAllCandidatePages()'));
  assert.ok(candidatesSection.includes('event.stopImmediatePropagation();'));
  assert.ok(candidatesSection.includes('capture: true'));
});


test('TOC plan page uses daily report stats instead of cumulative job counts for greeted today', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const hydrateSection = apiScript.slice(apiScript.indexOf('async function hydratePlan'), apiScript.indexOf('function selectPlanJobs'));

  assert.ok(hydrateSection.includes('/api/toc/report-stats?date='));
  assert.ok(hydrateSection.includes('reportStats'));
  assert.ok(hydrateSection.includes('stats.greeted'));
  assert.ok(!hydrateSection.includes("jobItems.reduce((n, j) => n + Number(j.greeted_count || 0), 0)"));
});

test('TOC plan page saves work window and daily limit to the real plan API', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  assert.ok(apiScript.includes('wirePlanSave'));
  assert.ok(apiScript.includes('collectPlanSlotPayload'));
  assert.ok(apiScript.includes('/api/plans/me/slots'));
  assert.ok(apiScript.includes("method: existingSlotId ? 'PUT' : 'POST'"));
  const planSection = apiScript.slice(apiScript.indexOf('async function hydratePlan'), apiScript.indexOf('function minuteText'));
  assert.ok(planSection.includes("api('/api/jobs')"));
});



test('TOC plan weekday chips are saved by data-day index instead of DOM order', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const collectSection = apiScript.slice(apiScript.indexOf('function collectPlanSlotPayload'), apiScript.indexOf('function parsePlanTime'));

  assert.ok(collectSection.includes('collectApplicableDaysFromChips()'));
  assert.ok(apiScript.includes('Number(chip.dataset.day)'));
  assert.ok(!collectSection.includes("applicableDays: $$('.day-chip').map((chip) => chip.getAttribute('aria-pressed') === 'true')"));
});

test('TOC plan per-job allocation is capped by the chosen daily limit', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const planSection = apiScript.slice(apiScript.indexOf('function collectPlanSlotPayload'), apiScript.indexOf('function parsePlanTime'));

  assert.ok(planSection.includes('plan_allocation_exceeds_limit'));
  assert.ok(planSection.includes('slotJobs.reduce'));
  assert.doesNotMatch(planSection, /totalAllocation < limit/, 'daily limit is a ceiling, not an allocation target');
});

test('TOC plan allocation total excludes saved allocations for hidden non-open jobs', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');
  const renderSection = page.slice(page.indexOf('function renderJobAllocList'), page.indexOf('// 折叠/展开'));

  assert.match(renderSection, /activeJobIds/);
  assert.match(renderSection, /activeJobIds\.has\(Number\(jid\)\)/);
  assert.doesNotMatch(renderSection, /quotaSource === 'boss'/, 'official quota must not auto-fill visible job allocations');
});

test('TOC plan per-job allocation uses manual numeric inputs with over-limit validation', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');

  assert.ok(page.includes('type="number"'));
  assert.ok(page.includes('inputmode="numeric"'));
  assert.ok(page.includes('allocationsValid'));
  assert.ok(page.includes('岗位分配不能超过每日上限'));
  assert.ok(page.includes('ja-drag'));
  assert.ok(page.includes('is-drop-before'));
  assert.ok(page.includes('拖动左侧把手调整优先级'));
  assert.ok(page.includes('__tocGetJobAllocationOrder'));
  assert.ok(!page.includes('<select class="select" data-job-id='));
});

test('TOC plan per-job allocation row template closes each job item', () => {
  const page = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');
  const start = page.indexOf('return \'<div class="ja-item"');
  const end = page.indexOf("        }).join('');", start);
  const template = page.slice(start, end);

  assert.ok(start >= 0 && end > start, 'job allocation row template should be discoverable');
  assert.equal((template.match(/<div\b/g) || []).length, (template.match(/<\/div>/g) || []).length);
});

test('TOC plan per-job allocation save/backfill uses real API state', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const hydrateSection = apiScript.slice(apiScript.indexOf('async function hydratePlan'), apiScript.indexOf('function selectPlanJobs'));
  const saveSection = apiScript.slice(apiScript.indexOf('function wirePlanSave'), apiScript.indexOf('function renderRunEventView')); 

  assert.ok(hydrateSection.includes('j.job_id || j.jobId'));
  assert.ok(hydrateSection.includes('savedOrder'));
  assert.ok(hydrateSection.includes('window.__tocSetJobAllocations(jobItems, jobItems.length > 0 ? savedAllocs : {}, savedOrder)'));
  assert.ok(saveSection.includes('#jobAllocList input[data-job-id]'));
  assert.ok(saveSection.includes("document.addEventListener('toc:plan-allocation-change'"));
  assert.ok(saveSection.includes('scheduleSave'));
});

test('TOC plan per-job allocation saves dragged priority order as slot job position', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const collectSection = apiScript.slice(apiScript.indexOf('function collectPlanSlotPayload'), apiScript.indexOf('function parsePlanTime'));
  const selectSection = apiScript.slice(apiScript.indexOf('function selectPlanJobs'), apiScript.indexOf('function resolveBossJobId'));

  assert.ok(collectSection.includes('__tocGetJobAllocationOrder'));
  assert.ok(collectSection.includes('orderedActiveJobs'));
  assert.ok(collectSection.includes('.map((job, index) => ({ ...job, position: index }))'));
  assert.ok(selectSection.includes('__tocGetJobAllocationOrder'));
  assert.ok(selectSection.includes('byPriority(activeJobs)'));
});

test('TOC plan prototype shows per-job allocation without real API binding', () => {
  const prototype = fs.readFileSync(path.resolve(__dirname, '..', 'docs/design/toc/pages/plan.html'), 'utf8');

  assert.ok(prototype.includes('jobAllocList'));
  assert.ok(prototype.includes('分配到岗位'));
  assert.ok(prototype.includes('type="number"'));
  assert.ok(prototype.includes('__tocSetJobAllocations'));
  assert.ok(prototype.includes('__tocGetJobAllocationOrder'));
  assert.ok(prototype.includes('ja-drag'));
  assert.ok(prototype.includes('优先 '));
  assert.ok(prototype.includes('原型示例数据'));
  assert.ok(!prototype.includes('../assets/toc-api.js'));
});


test('TOC BOSS account rail injects from /api/toc/accounts and switches by reload', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const railSection = apiScript.slice(apiScript.indexOf('async function hydrateBossAccountRail'), apiScript.indexOf('function ensureBossAccountManageModal'));

  // 数据来自 /api/toc/accounts，注入 .boss-account-rail 并切到 with-boss-rail 布局
  assert.ok(apiScript.includes("api('/api/toc/accounts')"));
  assert.ok(railSection.includes("classList.add('with-boss-rail')"));
  assert.ok(railSection.includes("rail.className = 'boss-account-rail'"));
  assert.ok(railSection.includes("appShell.insertBefore(rail, sidebar)"));
  // 仅在带侧边栏的菜单页注入，onboarding/auth/unlock 无壳不渲染
  assert.ok(railSection.includes("if (!appShell || !sidebar) return"));
  assert.ok(railSection.includes("if ($('.boss-account-rail')) return"));
  // 切号 = setCurrentBossAccountId(id) + location.reload()
  const renderSection = apiScript.slice(apiScript.indexOf('function renderBossAccountRail'), apiScript.indexOf('async function hydrateBossAccountRail'));
  assert.ok(renderSection.includes('data-boss-account-id'));
  assert.ok(renderSection.includes('setCurrentBossAccountId(id)'));
  assert.ok(renderSection.includes('location.reload()'));
  assert.ok(renderSection.includes('boss-rail-add'));
  // localStorage 指向已删除账号时，必须持久化回退账号，避免后续 API 继续发送陈旧账号头。
  const resolveSection = apiScript.slice(apiScript.indexOf('function resolveCurrentBossAccount'), apiScript.indexOf('function renderBossAccountRail'));
  assert.ok(resolveSection.includes('Number(current.id) !== stored'));
  assert.ok(resolveSection.includes('setCurrentBossAccountId(current.id)'));
  // boot 优先注入切换栏
  assert.ok(apiScript.includes('await hydrateBossAccountRail();'));
});

test('TOC BOSS account rail renders risk-blocked accounts with a prominent non-layout badge', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/app.css'), 'utf8');

  assert.ok(apiScript.includes('function bossAccountHasRiskBlock'));
  assert.ok(apiScript.includes("return 'is-risk'"));
  assert.ok(apiScript.includes("return '风控验证'"));
  assert.ok(css.includes('.boss-rail-btn.is-risk::after'));
  assert.ok(css.includes('content: "!"'));
  assert.ok(css.includes('width: 18px'));
  assert.ok(css.includes('height: 18px'));
  // 按钮仍保持原 48×48 尺寸,只改变内部/绝对定位徽标,不改变侧栏布局。
  assert.ok(css.includes('.boss-rail-btn {'));
  assert.ok(css.includes('width: 48px'));
  assert.ok(css.includes('height: 48px'));
});

test('TOC BOSS account add wizard reuses C-phase boss-login start/status/finish with consent', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const addSection = apiScript.slice(apiScript.indexOf('async function runBossAccountAddFlow'), apiScript.indexOf('async function removeBossAccount'));

  // 新建分支:start(createAccount=true) → 轮询 status → finish(accountId) → set id + reload
  assert.ok(addSection.includes("body: JSON.stringify({ createAccount: true })"));
  assert.ok(addSection.includes("api('/api/setup/boss-login/start'"));
  assert.ok(addSection.includes('pollBossLoginStatus(accountId)'));
  assert.ok(addSection.includes("api('/api/setup/boss-login/finish'"));
  assert.ok(addSection.includes('setCurrentBossAccountId(accountId)'));
  assert.ok(addSection.includes('location.reload()'));
  // 隐私协议勾选门禁(落 consent 由 finish 写库)
  assert.ok(addSection.includes('consent.checked'));
  // 重试/续登绝不重复建号:有 pending 时走 createAccount:false 对同一账号重开登录页
  assert.ok(addSection.includes('bossAddPendingAccountId'), '应按 pending 账号分支,避免重试重复建号');
  assert.ok(addSection.includes('createAccount: false'), '重试应对已建账号重开登录页(createAccount:false)');
  // 临时账号只在扫码成功后才算数:弹窗关闭/放弃时中止并清理(provisioning 不进列表)
  assert.ok(addSection.includes('bossAddPendingAccountId !== accountId'), '关闭弹窗后应中止 finish,避免落到默认账号');
  const apiBody = apiScript;
  assert.ok(apiBody.includes('function discardProvisionalAccount'), '应提供放弃时清理临时招聘号的逻辑');
  assert.ok(apiBody.includes('bossAddPendingProvisional'), '应区分新增临时号和已有账号续登');
  assert.ok(apiBody.includes('?provisionalOnly=1'), '放弃新增只能请求删除 provisioning 临时号');
  assert.ok(apiBody.includes('if (!provisional || !Number.isInteger(id) || id <= 0) return;'), '续登已有账号关闭弹窗不得触发删除');
  const pollSection = apiScript.slice(apiScript.indexOf('async function pollBossLoginStatus'), apiScript.indexOf('async function removeBossAccount'));
  assert.ok(pollSection.includes('/api/setup/boss-login/status?accountId='));
  assert.ok(pollSection.includes('live?.loginStatus?.loggedIn'));
  // 新增向导 modal 暴露固定 DOM 钩子
  const modalSection = apiScript.slice(apiScript.indexOf('function ensureBossAccountManageModal'), apiScript.indexOf('function renderBossAccountManageList'));
  assert.ok(modalSection.includes("overlay.id = 'bossAccountManageModal'"));
  assert.ok(modalSection.includes('id="bossAccountAddConfirm"'));
  assert.ok(modalSection.includes('id="bossAddConsent"'));
});

test('TOC BOSS account remove reuses DELETE /api/toc/accounts and switches off the removed account', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const removeSection = apiScript.slice(apiScript.indexOf('async function removeBossAccount'), apiScript.indexOf('async function boot'));

  assert.ok(removeSection.includes('/api/toc/accounts/${encodeURIComponent(accountId)}'));
  assert.ok(removeSection.includes("method: 'DELETE'"));
  assert.ok(removeSection.includes('至少需要保留一个 BOSS 招聘号'));
  // 移除当前账号 → 切到其余首个再刷新
  assert.ok(removeSection.includes('Number(accountId) === Number(currentId)'));
  assert.ok(removeSection.includes('setCurrentBossAccountId(next.id)'));
  assert.ok(removeSection.includes('location.reload()'));
});

test('TOC app.css ships the BOSS account rail layout and switcher styles', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/app.css'), 'utf8');

  assert.match(css, /\.app\.with-boss-rail \{/);
  assert.match(css, /grid-template-columns:\s*72px var\(--sidebar-w\) minmax\(0, 1fr\)/);
  assert.match(css, /"bossrail sidebar main"/);
  assert.match(css, /\.boss-account-rail \{/);
  assert.match(css, /\.boss-rail-btn\.is-running::after \{ background: var\(--success-fill\); \}/);
  assert.match(css, /\.boss-rail-btn\.is-error::after \{ background: var\(--danger-fill\); \}/);
  assert.match(css, /\.boss-account-manage-row \{/);
});

test('TOC settings does not expose custom Chrome/CDP endpoint editing', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  assert.doesNotMatch(settings, /我的 Chrome 端口不是|自定义调试端口|id="cdp-endpoint"|id="chrome-bin"/);
  assert.doesNotMatch(apiScript, /#cdp-endpoint/);
});

test('TOC direct-link image URLs carry the current BOSS account id as a query param', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  // <img src> 不经 api() 注入头,需带 ?bossAccountId=
  assert.ok(apiScript.includes('function withBossAccountParam'));
  assert.ok(apiScript.includes('bossAccountId=${encodeURIComponent(id)}'));
  assert.ok(apiScript.includes('thumb.src = withBossAccountParam('));
});

test('TOC settings BOSS relogin and Chrome detect use real local endpoints', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.ok(settingsSection.includes('wireSettingsBossConnection'));
  assert.ok(settingsSection.includes('wireSettingsBossUnbind'));
  assert.ok(settingsSection.includes("api('/api/setup/boss-login/start'"));
  assert.ok(settingsSection.includes('result.loginNavigation?.ok !== true'));
  assert.ok(settingsSection.includes("api('/api/setup/boss-login/unbind'"));
  assert.ok(settingsSection.includes('confirmText'));
  assert.ok(settingsSection.includes('重置绑定'));
  const settingsPage = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  assert.ok(settingsPage.includes('重置身份绑定（危险）'));
  assert.ok(settingsPage.includes('切换到其它 BOSS 请新增招聘号'));
  assert.ok(settingsPage.includes('已有业务数据的招聘号会被后端拒绝重置'));
  assert.ok(settingsSection.includes("api('/api/toc/status')"));
  assert.ok(settingsSection.includes("'#boss-relogin, #boss-fix'"));
  assert.ok(settingsSection.includes("'#unbind-confirm'"));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
});

test('TOC settings nickname save persists through the real local settings API', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.doesNotMatch(settings, /模拟本地写入\(失败演示|lastSavedNick|function saveNick\(\)/);
  assert.ok(settingsSection.includes('wireSettingsNicknameSave'));
  assert.ok(settingsSection.includes('saveSettings({ nickname: value }'));
  assert.ok(settingsSection.includes("api('/api/toc/settings'"));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
  assert.ok(settingsSection.includes('applySettingsNickname'));
});

test('TOC settings built-in browser download does not fake a successful install', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.doesNotMatch(settings, /下载内置浏览器\(进度演示\)|Math\.random\(\) \* 14|已就绪/);
  assert.match(settings, /不会伪造内置浏览器下载完成/);
  assert.ok(settingsSection.includes('wireSettingsBrowserDownload'));
  assert.ok(settingsSection.includes("'#dl-chromium'"));
  assert.ok(settingsSection.includes("/api/toc/status"));
  assert.ok(settingsSection.includes('当前版本不提供内置浏览器下载'));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
});

test('TOC candidate detail sidebar replaces prototype company and source fields with real metadata', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(detailSection.includes('renderCandidateDetailSummary'));
  assert.ok(detailSection.includes('profile_metadata'));
  assert.ok(detailSection.includes('workflow_metadata'));
  assert.ok(detailSection.includes('sourceProfile'));
  assert.ok(detailSection.includes("k.includes('当前公司')"));
  assert.ok(detailSection.includes("k.includes('来源')"));
});

test('TOC candidate detail hydrates attrs, AI tier and BOSS-card portrait from real metadata', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));
  const detailHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidate-detail.html'), 'utf8');

  // 三块新 hydration 都接上(年龄/学历/经验 + AI 评级 + 招呼卡画像)
  assert.ok(detailSection.includes('renderCandidateDetailIdentity(item)'));
  assert.ok(detailSection.includes('renderCandidateDetailPortrait(item)'));
  // 取自真实 metadata 字段,非伪造
  assert.ok(detailSection.includes('#candAttrs'));
  assert.ok(detailSection.includes('profile.priority || profile.tier'));
  assert.ok(detailSection.includes('profile.reasoning'));
  assert.ok(detailSection.includes('candidateSourceProfile'));
  assert.ok(detailSection.includes('#portraitSlot'));
  // P0:facts 按已知 schema 二分,redFlags 必须走风险样式(flag),绝不画成命中(hit)
  assert.ok(detailSection.includes('candFactList(facts.redFlags)'));
  assert.ok(detailSection.includes('CAND_FLAG_ICON'), '需有独立的风险图标常量');
  assert.ok(detailSection.includes("row('flag', CAND_FLAG_ICON"), 'redFlags 必须渲染为 fact-row flag');
  assert.ok(!detailSection.includes('Object.entries(facts)'), 'facts 不应再被无差别遍历成命中行');
  // tierSub 兑现命中/风险计数承诺
  assert.ok(detailSection.includes('项命中') && detailSection.includes('项风险'));
  // 页面暴露 hook,且诚实占位仍在(无真数据时 JS 不替换、不造假)
  for (const id of ['candAttrs', 'tierBadge', 'tierLabel', 'factGroup', 'aiNote', 'portraitSlot']) {
    assert.ok(detailHtml.includes(`id="${id}"`), `candidate-detail.html should expose #${id} hook`);
  }
  assert.match(detailHtml, /暂无画像资料/);
  // 已查看详情的候选人:BOSS 卡片资料区展示完整简历全文 + 查看时间,与仅卡片摘要区分
  assert.ok(detailSection.includes('workflow.fullResumeText'));
  assert.ok(detailSection.includes('workflow.resumeReadAt'));
  assert.ok(detailSection.includes('完整简历详情'));
  assert.ok(detailSection.includes('已查看详情'));
});

test('TOC candidate detail does not show fake A tier before real AI rating hydrates', () => {
  const detailHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidate-detail.html'), 'utf8');

  const tierBadgeMatch = detailHtml.match(/<span class="([^"]*)" id="tierBadge"[^>]*>([^<]*)<\/span>/);
  assert.ok(tierBadgeMatch, 'candidate-detail.html should expose #tierBadge');
  assert.equal(tierBadgeMatch[1], 'tier unknown tier-lg');
  assert.equal(tierBadgeMatch[2], '—');
  assert.ok(!tierBadgeMatch[0].includes('AI 评级 A'), 'static fallback must not claim an A rating');
});



test('TOC candidate detail BOSS-card portrait uses roomy grouped sections instead of one compact kv grid', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidate-detail.html'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(apiScript.includes('const CAND_PORTRAIT_GROUPS'), 'short BOSS-card fields should be grouped by meaning, not flattened');
  assert.ok(apiScript.includes('renderPortraitInfoGroups'), 'portrait should render grouped info cards');
  assert.ok(detailSection.includes('renderPortraitInfoGroups(sp)'), 'candidate portrait should use grouped cards for short facts');
  assert.ok(!detailSection.includes('<div class="rs-grid">${scalars.join'), 'flat compact kv grid should not be used for the wide BOSS-card panel');
  assert.ok(apiScript.includes('parsePortraitTimelineEntry'), 'work/education rows should split organization/title/time for readability');
  assert.ok(apiScript.includes('rs-info-groups') && apiScript.includes('rs-info-card') && apiScript.includes('rs-info-list'));
  assert.ok(detailHtml.includes('.rs-info-groups'), 'page CSS should define the roomier grouped layout');
  assert.ok(detailHtml.includes('grid-template-columns: repeat(auto-fit, minmax(220px, 1fr))'), 'groups should breathe across the wide right column');
  assert.ok(detailHtml.includes('.rs-info-item'), 'short facts should render as label-over-value items, not edge-to-edge flex rows');
});
test('TOC candidate detail timeline reads nested API item messages/actions with real message text', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(detailSection.includes('const messages = item.messages || []'), 'GET /api/candidates/:id returns timeline arrays under item');
  assert.ok(detailSection.includes('const actions = item.actions || []'), 'candidate actions should also be read from item');
  assert.ok(apiScript.includes('m.content_text || m.content || m.message_text'), 'message body must include backend content_text field');
});

test('TOC candidate detail timeline renders real records with prototype bubble layout', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(apiScript.includes('function renderCandidateDetailTimeline'), 'timeline rendering should be centralized, not inline system rows');
  assert.ok(detailSection.includes('renderCandidateDetailTimeline({ item, messages, actions })'));
  assert.ok(apiScript.includes('class="tl-day"'), 'real timeline should keep prototype date separators');
  assert.ok(apiScript.includes("direction === 'outbound' ? 'is-self' : 'is-them'"), 'message direction should map to prototype left/right bubbles');
  assert.ok(apiScript.includes('class="bubble"'), 'message text should render inside prototype bubble');
  assert.ok(apiScript.includes('auto-flag') && apiScript.includes('manual-flag'), 'outbound messages should keep prototype auto/manual badges');
  assert.ok(apiScript.includes('class="tl-system"'), 'actions should render as prototype system timeline rows');
  assert.ok(!detailSection.includes('class="msg system"><span class="msg-time"'), 'hydrated records must not collapse to the placeholder system-row style');
});

test('TOC candidate detail timeline renders BOSS exchange action labels in Chinese', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  assert.ok(apiScript.includes("exchange_phone_sent: '已点击换电话'"), 'exchange_phone_sent must not be shown as raw English');
  assert.ok(apiScript.includes("exchange_wechat_sent: '已点击换微信'"), 'exchange_wechat_sent must not be shown as raw English');
  assert.ok(apiScript.includes("exchange_phone_collected: '已收集手机号'"), 'phone collection should have a Chinese timeline label');
  assert.ok(apiScript.includes("exchange_wechat_collected: '已收集微信号'"), 'wechat collection should have a Chinese timeline label');
});

test('TOC candidate detail pager navigates through real candidate ids', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(detailSection.includes('wireCandidateDetailPager'));
  assert.ok(detailSection.includes('/api/candidates?pageSize=500'));
  assert.ok(detailSection.includes("'#prevCandBtn'"));
  assert.ok(detailSection.includes("'#nextCandBtn'"));
  assert.ok(detailSection.includes("'#candPos'"));
  assert.ok(detailSection.includes('location.href = `candidate-detail.html?id=${encodeURIComponent(target.id)}${candidateDetailReturnSuffix()}`'));
  assert.ok(detailSection.includes('event.stopImmediatePropagation();'));
  assert.ok(detailSection.includes('capture: true'));
});


test('TOC candidate detail manual reply does not append prototype chat messages', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(detailSection.includes('wireCandidateDetailManualReplyUnavailable'));
  assert.ok(detailSection.includes("'#manualReply, #manualSend'"));
  assert.ok(detailSection.includes('当前详情页不支持手动发送 BOSS 消息'));
  assert.ok(detailSection.includes('event.stopImmediatePropagation();'));
  assert.ok(detailSection.includes('capture: true'));
});

test('TOC candidate detail resume buttons use real attachment endpoints', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const detailSection = apiScript.slice(apiScript.indexOf('async function hydrateCandidateDetail'), apiScript.indexOf('async function hydrateSettings'));

  assert.ok(detailSection.includes('wireCandidateDetailResumeActions'));
  assert.ok(detailSection.includes('wireCandidateDetailManualActions'));
  assert.ok(detailSection.includes("'#confirmGreet, #confirmAsk, #confirmReject'"));
  assert.ok(detailSection.includes('请通过自动寻源/跟进流程执行'));
  assert.ok(detailSection.includes('/api/candidates/bulk-resume-download'));
  assert.ok(detailSection.includes('/api/resume-preview?path='));
  assert.ok(detailSection.includes('event.stopImmediatePropagation();'));
  assert.ok(detailSection.includes('capture: true'));
  // 不得硬编码兜底假简历文件名;无真实附件/路径时保留诚实占位并禁用下载
  assert.ok(!detailSection.includes("'候选人简历.pdf'"), '不应硬编码兜底假简历文件名');
  assert.ok(detailSection.includes('const hasResume'));
  assert.ok(detailSection.includes('dlBtn.disabled = !hasResume'));
});

test('TOC candidate detail static fallback does not fake BOSS actions or downloads', () => {
  const detail = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidate-detail.html'), 'utf8');

  assert.doesNotMatch(detail, /下载中…|已保存到你的电脑|正在打招呼…|已打招呼|已向候选人发出招呼/);
  assert.doesNotMatch(detail, /var POS = 3, TOTAL = 12|appendSelfMsg\(|goCand\(|13886276052|号码已复制到剪贴板/);
  assert.doesNotMatch(detail, /时间线追加一条|状态演示|演示位|手动接管回复:展开内联输入/);
  assert.match(detail, /不会伪造下载成功/);
  assert.match(detail, /不会伪造聊天记录/);
  assert.match(detail, /本机详情/);
});

test('TOC candidate detail page does not ship embedded prototype person profile before API hydration', () => {
  const detail = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/candidate-detail.html'), 'utf8');

  assert.doesNotMatch(detail, /张晓宇|高级前端工程师|北京邮电大学|某中型 SaaS|某互联网公司/);
  assert.doesNotMatch(detail, /138••••6052|5 月 28|5\/28|5\/29|2014 — 2018|2021\.03|2018\.07/);
  assert.doesNotMatch(detail, /已收到简历|PDF · 2\.4 MB · 已存到你的电脑|LCP 从 3\.2s/);
  assert.match(detail, /等待 BOSS 同步简历附件/);
  assert.match(detail, /暂无沟通记录；真实 BOSS 消息与动作回调同步后会显示在这里/);
  assert.match(detail, /暂无画像资料/);
});


test('TOC pages do not ship prototype account holder names', () => {
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  for (const file of fs.readdirSync(pagesDir).filter((name) => name.endsWith('.html'))) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    assert.doesNotMatch(content, /王超|杭州某科技有限公司/, file);
  }
});

test('TOC home auto-run switch uses runtime-state API with direct binding (workbench page ships no inline handlers)', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));
  const toggleSection = apiScript.slice(apiScript.indexOf('function promptHardGateRecoveryConfirmation'), apiScript.indexOf('function wireHomeMoreMenu'));

  assert.ok(toggleSection.includes("'#autoRun'"));
  assert.ok(toggleSection.includes('/api/runtime-state/pause'));
  assert.ok(toggleSection.includes('/api/runtime-state/resume'));
  assert.ok(toggleSection.includes('/api/toc/account-safety/recover'));
  assert.ok(toggleSection.includes('恢复自动化'));
  assert.ok(toggleSection.includes('home-toggle'));
  assert.ok(toggleSection.includes('isHardGateRecoveryAttention'));
  assert.ok(toggleSection.includes('function promptHardGateRecoveryConfirmation'));
  assert.ok(toggleSection.includes('点击「确认恢复」表示你已确认'));
  assert.ok(toggleSection.includes('data-recovery-confirm>确认恢复'));
  assert.doesNotMatch(toggleSection, /data-recovery-confirmation-input|输入确认文本|请输入完整/);
  assert.doesNotMatch(toggleSection, /window\.(confirm|prompt)/);
  // 乐观切换 + 失败回滚 + 成功后立即回拍服务端权威五态
  assert.ok(toggleSection.includes('autoRun.checked = !desiredRunning'));
  assert.ok(toggleSection.includes('homeFetchAgentStatus(homeToken)'));
  // 新 home.html 无内联业务脚本(契约 D5)→ 不再需要 capture/stopImmediatePropagation 覆盖模式
  assert.ok(!toggleSection.includes('stopImmediatePropagation'));
  assert.ok(!toggleSection.includes('capture: true'));
  // runtime-state 单独拉取已废:开关态来自 agent-status.autoRun(B1 交接)
  assert.ok(!homeSection.includes('/api/runtime-state/me'));
  assert.ok(homeSection.includes('autoRun.checked = desiredHomeAutoRunChecked()'));
});


test('TOC home live timeline renders real run events and never leaves prototype people or job names', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const liveSection = apiScript.slice(apiScript.indexOf('function renderLiveTimeline'), apiScript.indexOf('function wireHomeLiveModal'));
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));

  assert.ok(liveSection.includes('本机运行记录'));
  assert.ok(liveSection.includes('暂无运行记录'));
  assert.ok(liveSection.includes('formatRunEventForTimeline'));
  // liveModal 与状态行共用同一 afterId 游标缓存(HOME.events),不开第二条轮询
  assert.ok(liveSection.includes('HOME?.events?.items'));
  assert.doesNotMatch(homeSection, /张磊|陈晓|Java 后端开发/);
  // foot 数字位只由 renderQuota 写(单写手纪律 B3-1):liveModal 渲染不碰这三个 id
  assert.ok(!liveSection.includes('#liveQuotaUsed'));
  assert.ok(!liveSection.includes('#liveQuotaCap'));
  assert.ok(!liveSection.includes('#liveQuotaMood'));
});

test('TOC home workbench polls by the contract B2 frequency table with a cleanup registry', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));

  // 轮询注册表:重入先 clearAll;document.hidden 暂停,可见恢复补拍(B3-8)
  assert.ok(apiScript.includes('function clearHomeTimers'));
  assert.ok(apiScript.includes('function registerHomePoll'));
  assert.ok(apiScript.includes("document.addEventListener('visibilitychange'"));
  assert.ok(apiScript.includes('if (!document.hidden) fn();'));
  assert.ok(homeSection.includes('clearHomeTimers();'));
  // B2 频率:events/agent-status 5s、stats/rail 30s、timeline/byjob 60s、workline 60s 本地重算
  assert.ok(homeSection.includes("registerHomePoll('agentStatus', () => homeFetchAgentStatus(token), 5000)"));
  assert.ok(homeSection.includes("registerHomePoll('runEvents', () => homeFetchRunEvents(token), 5000)"));
  assert.ok(homeSection.includes("registerHomePoll('stats', () => homeFetchStats(token), 30000)"));
  assert.ok(homeSection.includes("registerHomePoll('rail', () => homeFetchAccounts(token), 30000)"));
  assert.ok(homeSection.includes("registerHomePoll('timeline', () => homeFetchTimeline(token), 60000)"));
  assert.ok(homeSection.includes("registerHomePoll('byjob', () => homeFetchByJob(token), 60000)"));
  assert.ok(homeSection.includes("registerHomePoll('workline', () => { if (token === homeToken) renderWorkline(); }, 60000)"));
  // runs 事件用 afterId 增量游标,不全量重拉;竞态 token 防串(D4)
  assert.ok(homeSection.includes('/api/runs/${encodeURIComponent(runId)}/events?afterId='));
  assert.ok(homeSection.includes('if (token !== homeToken) return;'));
  assert.ok(apiScript.includes('const token = ++homeToken'));
  // 旧 5s 全量拉 runs 列表模式已删除
  assert.ok(!apiScript.includes('startHomeRunAutoRefresh'));
  assert.ok(!apiScript.includes('/api/runs?pageSize=5&dateFrom='));
});

test('TOC home workbench keeps the contract B3 render disciplines', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));

  // B3-2:五态只有一个推导函数(消费服务端 agent-status.state),done 判定不在前端重算
  assert.equal(apiScript.split('function deriveAgentState').length - 1, 1);
  assert.ok(homeSection.includes('return agent.state;'));
  assert.ok(!homeSection.includes('usedLedger >= target'));
  // B3-4 互锁:「下一轮」唯一来源 agent-status.nextRunAt;原型 nextTick jitter 推算不移植
  assert.ok(homeSection.includes('agent.nextRunAt'));
  assert.ok(!apiScript.includes('function nextTick'));
  // workline 与 workplan 同读同一份 plans/me 内存对象(单次 fetch 共享)
  assert.ok(homeSection.includes('function homePlanGreetingSlots'));
  assert.ok(homeSection.includes('HOME.plan = payload.item || null'));

  // B3-3 环心防双数:三分布环心从 STATS/QUOTA 派生,不读 byjob totals
  const distSection = homeSection.slice(homeSection.indexOf('function renderDistAll'), homeSection.indexOf('function renderFreshness'));
  assert.ok(distSection.includes('stats.detailRead'));
  assert.ok(distSection.includes('stats.dedupPeople'));
  assert.ok(distSection.includes('HOME.quota'));
  assert.ok(!homeSection.includes('HOME.byjob.totals'));
  assert.ok(!homeSection.includes('byjob?.totals'));

  // BOSS 查看详情权益同步后,中环 r60 只在官方 view quota 存在时展示,未同步不上假分母。
  const ringsSection = homeSection.slice(homeSection.indexOf('function paintRings'), homeSection.indexOf('function donutSvg'));
  assert.ok(ringsSection.includes('r: 84'));
  assert.ok(ringsSection.includes('r: 60'));
  assert.ok(ringsSection.includes('r: 36'));
  assert.ok(ringsSection.includes('HOME.ring.detail == null ? []'));

  // D3:时间线 7 色版(6 事件类 + 前端派生 idle),自动回复 reply 与主动复聊 rechat 分流
  const evSection = homeSection.slice(homeSection.indexOf('const HOME_EV_TYPES'), homeSection.indexOf('function renderAgentTimeline'));
  for (const key of ['card_read', 'detail_read', 'greet', 'inbound', 'reply', 'rechat', 'idle']) {
    assert.ok(evSection.includes(`'${key}'`), `timeline 缺事件类 ${key}`);
  }
  assert.ok(!evSection.includes('replied'));
  assert.ok(!evSection.includes('rpSelf'));
  // 弹性 tick:格数按容器宽计算 + resize 防抖(原型 CAP=118 定宽已废)
  assert.ok(homeSection.includes('Math.floor(((width || 880) - 40 - 8) / 7)'));
  assert.ok(homeSection.includes('setTimeout(() => renderAgentTimeline(), 200)'));
  assert.ok(!homeSection.includes('CAP = 118'));

  // D10「约」纪律:近似字段必经 approx(),0 不带约;精确字段(dedupPeople/三桶)不带约
  for (const call of ['approx(cardsRead)', 'approx(detailRead)', 'approx(redDot)', 'approx(rechatSent)', 'approx(waiting)']) {
    assert.ok(homeSection.includes(call), `缺少「约」输出 ${call}`);
  }
  assert.ok(homeSection.includes("zeroVal: '0'"));
  assert.ok(!homeSection.includes('approx(dedup'));
  assert.ok(!homeSection.includes('approx(used'));
  // mmRechat 已读/未读 sub ❌ 不渲染(P2);查看详情权益卡优先展示 BOSS 官方 used/total,不硬编码 /200
  assert.ok(!homeSection.includes('已读 '));
  assert.ok(!homeSection.includes('detailMax'));
  assert.ok(homeSection.includes('function homeOfficialViewQuota'));
  assert.ok(homeSection.includes('#ringDetailVal'));
  assert.ok(homeSection.includes('#mmDetail'));
  // 详情位分子=本地流水(带约),官方快照只供分母(used 是抓取时点值,禁止再消费——真机 0/100 撞脸教训)
  assert.ok(homeSection.includes('<span class="denom">/${viewQuota.total}</span>'));
  assert.ok(homeSection.includes('Number(stats?.viewTarget)'));
  assert.ok(!homeSection.includes('viewQuota.used'));

  // #fresh 只认后端 generatedAt,失败保持 hidden 不显示假时间
  // (Date.now 禁令收窄到 renderFreshness 区间:历史态 stats 跳拍节流合法使用 Date.now,
  //  与「不显示假时间」无关;历史态 #fresh 走静态「已收官」不走本地时钟)
  const freshSection = homeSection.slice(homeSection.indexOf('function renderFreshness'), homeSection.indexOf('function deriveAgentState'));
  assert.ok(freshSection.includes('HOME?.stats?.generatedAt'));
  assert.ok(freshSection.includes('if (!generatedAt) return;'));
  assert.ok(!freshSection.includes('Date.now()'));
});

test('TOC home date scope + trend strip follow the adversarial review verdict', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));
  const homeHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/home.html'), 'utf8');

  // viewDate 哨兵纪律:严禁存今天字符串(跨午夜粘旧日期 bug 的根)、未来钳回;下界=earliestDate
  assert.ok(homeSection.includes('if (v === today || (v && v > today)) v = null;'));
  assert.ok(homeSection.includes('earliestDate'));
  // L2 钉今天:历史态 stats 跳拍降频但拉取日期仍是今天现算(QUOTA/liveModal/安全行/今日柱不下线)
  assert.ok(homeSection.includes('homeStatsLastFetchMs'));
  // L3 单拍键:历史态 viewStats/timeline/byjob 同一 viewDate 只拉一次(轮询 tick 短路),失败清键可重试
  for (const key of ['homeViewStatsFetchedFor', 'homeTimelineFetchedFor', 'homeByJobFetchedFor']) {
    assert.ok(homeSection.includes(key), `缺少历史单拍键 ${key}`);
  }
  // token+viewDate 双校验(D4 延伸:快速连点切日不串日)
  assert.ok(homeSection.includes('homeViewDate !== vd'));
  // trend:首页仍进页一拍(earliestDate=日期下界四消费者 + 停摆条),不进轮询注册表
  assert.ok(homeSection.includes("api('/api/toc/report-trend?days=14')"));
  assert.ok(!homeSection.includes("registerHomePoll('trend'"));
  // 历史态快照封口:查看权益分母读当日 viewTarget,无冻结目标时摘 aria-valuemax、外环显示 100%「已收官」;
  // 有冻结 target 时内环必须继续消费 HOME.ring.greet,不能整环灰掉。
  assert.ok(!homeSection.includes('homeViewDate ? null : homeOfficialViewQuota()'));
  assert.ok(homeSection.includes('const viewCap = hist ? (viewStats?.target != null'));
  assert.ok(homeSection.includes("block.removeAttribute('aria-valuemax')"));
  assert.ok(homeSection.includes("val.innerHTML = '100%<span class=\"denom\">已收官</span>'"));
  assert.ok(homeSection.includes('HOME.ring.time = 1'));
  assert.ok(homeSection.includes('{ r: 84, ratio: HOME.ring.time'));
  assert.ok(homeSection.includes('{ r: 36, ratio: HOME.ring.greet'));
  // 控制面零改动:renderRun/deriveAgentState 不读 viewDate(控制与观察分离)
  const runSection = homeSection.slice(homeSection.indexOf('function deriveAgentState'), homeSection.indexOf('function renderExpiredBanner'));
  assert.ok(!runSection.includes('homeViewDate'));
  // 页面结构:日期控件簇(‹›/日历/回到今天)+ 空态占位;趋势条带/结论句已迁分析页(二轮裁决)
  for (const anchor of ['id="pageTitle"', 'id="dayPrev"', 'id="dayLabel"', 'id="dayNext"', 'id="datePickBtn"', 'id="datePick"', 'id="backToday"', 'id="emptyDayNote"']) {
    assert.ok(homeHtml.includes(anchor), `home.html 缺锚点 ${anchor}`);
  }
  for (const gone of ['dayStrip', 'trendLine', 'day-strip-card']) {
    assert.ok(!homeHtml.includes(gone), `home.html 残留已迁走的 ${gone}`);
  }
  // 条带渲染彻底出首页调用图(迁分析页,防两份实现漂移)
  assert.ok(!homeSection.includes('renderDayStrip('));
  assert.ok(!homeSection.includes('renderAnaStrip('));
  // 日历入口:原生 date input + showPicker(不自绘);min/max/value 由单写手同步
  assert.ok(homeSection.includes('pick.showPicker()'));
  assert.ok(homeSection.includes('pick.max = formatLocalDate(now)'));
  // 停摆条:逐日回看按钮(≤3),不再指向已迁走的条带
  assert.ok(apiScript.includes('data-stall-date'));
  assert.ok(!apiScript.includes('点下方条带'));
});

test('TOC analytics page follows the split verdict (deep page, one-shot fetch, single-caliber)', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const anaHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/analytics.html'), 'utf8');
  const anaSection = apiScript.slice(apiScript.indexOf('async function hydrateAnalytics'), apiScript.indexOf('async function hydrateJobs'));

  // 门控与 boot 分发
  assert.ok(apiScript.includes("if (page === 'analytics') await hydrateAnalytics();"));
  assert.ok(anaSection.includes("page !== 'analytics'"));
  // 进页一拍两端点(28 天窗),零轮询;与首页解耦(不读 HOME 状态/viewDate)
  assert.ok(anaSection.includes("api('/api/toc/report-trend?days=28')"));
  assert.ok(anaSection.includes("api('/api/toc/report-byjob-range?days=28')"));
  assert.ok(!anaSection.includes('registerHomePoll('));
  assert.ok(!anaSection.includes('homeViewDate'));
  // 单日深看归宿唯一=首页 #date= 回放(点柱跳转)
  assert.ok(anaSection.includes("home.html#date="));
  // 单口径红线:周表不算转化率(率只出现在 cohort 一处);岗位小样本不出比率
  assert.ok(anaSection.includes('样本不足'));
  // 页面结构:四模块 + 口径说明 + 独立页身份
  for (const anchor of ['data-page="analytics"', 'id="anaStrip"', 'id="anaStallNote"', 'id="anaSummary"', 'id="anaWeekTable"', 'id="anaJobTable"', 'id="anaRefresh"', '数字口径说明']) {
    assert.ok(anaHtml.includes(anchor), `analytics.html 缺锚点 ${anchor}`);
  }
  // 入口=首页触达点而非侧栏菜单项(用户裁决:深层页不占一级导航,与 candidate-detail 同类);
  // 所有页面侧栏不得出现 data-nav="analytics"(防回潮)
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  for (const file of fs.readdirSync(pagesDir).filter((f) => f.endsWith('.html'))) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    assert.ok(!content.includes('data-nav="analytics"'), `${file} 侧栏不应有「数据分析」菜单项`);
  }
  const homeHtml = fs.readFileSync(path.join(pagesDir, 'home.html'), 'utf8');
  assert.ok(homeHtml.includes('class="sec-link" href="analytics.html"'), '首页缺数据分析触达点');
});

test('TOC home workbench gates on the new anchors and drops the legacy candidate preview hydration', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));

  // 门控换新锚点(旧 #candList 门控在新页恒早退,必须废弃)
  assert.ok(homeSection.includes("if (page !== 'report' || !$('#activityRings')) return;"));
  // 旧「今日新候选人速览」「自动复聊小结」hydration 死代码不留
  assert.ok(!apiScript.includes('#candList'));
  assert.ok(!apiScript.includes('#candSkel'));
  assert.ok(!apiScript.includes('#candEmpty'));
  assert.ok(!apiScript.includes('#rechatRecapLine'));
  assert.ok(!apiScript.includes('renderHomeRunRecords'));
});

test('TOC app renders SQLite UTC timestamps in Shanghai time', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const dateSection = apiScript.slice(
    apiScript.indexOf('function normalizeDisplayDateInput'),
    apiScript.indexOf('function formatLocalDate')
  );
  assert.ok(dateSection.includes('function normalizeDisplayDateInput'));

  const context = { Intl, Date, Number, String };
  vm.runInNewContext(`${dateSection}; this.formatDate = formatDate;`, context);

  assert.equal(context.formatDate('2026-06-10 01:05:00'), '06/10 09:05');
  assert.equal(context.formatDate('2026-06-10T01:05:00.000Z'), '06/10 09:05');

  const normalizeSection = apiScript.slice(
    apiScript.indexOf('function normalizeDisplayDateInput'),
    apiScript.indexOf('function formatDate')
  );
  const shanghaiDateSection = apiScript.slice(
    apiScript.indexOf('function shanghaiDateKey'),
    apiScript.indexOf('function candidateTouchedToday')
  );
  const dateKeyContext = { Intl, Date, Number, String };
  vm.runInNewContext(`${normalizeSection};${shanghaiDateSection}; this.shanghaiDateKey = shanghaiDateKey;`, dateKeyContext);
  assert.equal(dateKeyContext.shanghaiDateKey('2026-06-09 16:30:00'), '2026-06-10');
});

test('TOC home workbench hydrates the P1 read-only endpoints for the current local date only', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));

  assert.ok(apiScript.includes('function formatLocalDate'));
  // 三个按日聚合端点都取本地今天(取数函数内自算,跨午夜轮询不粘旧日期)
  assert.ok(homeSection.includes('const reportDate = formatLocalDate(new Date())'));
  assert.ok(homeSection.includes('/api/toc/report-stats?date=${encodeURIComponent(reportDate)}'));
  assert.ok(homeSection.includes('/api/toc/report-timeline?date=${encodeURIComponent(reportDate)}'));
  assert.ok(homeSection.includes('/api/toc/report-byjob?date=${encodeURIComponent(reportDate)}'));
  // 其余首拍数据源:plans/me 单份共享 + agent-status + accounts 轻量变体
  assert.ok(homeSection.includes("api('/api/plans/me')"));
  assert.ok(homeSection.includes("api('/api/toc/agent-status')"));
  assert.ok(homeSection.includes("api('/api/toc/accounts?probe=0')"));
  // 首页不再拉候选人列表/全量 runs(工作台无速览区)
  assert.ok(!homeSection.includes('/api/candidates'));
  assert.ok(!homeSection.includes("api('/api/runs?"));
});

test('TOC home quota is ledger-sourced (usedLedger/target) with renderQuota as the single writer', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));
  const quotaSection = apiScript.slice(apiScript.indexOf('function renderQuota'), apiScript.indexOf('const HOME_DONUT_CATS'));

  // D1:分子=账本口径 usedLedger(含低置信,与控停同源),分母=report-stats.target
  assert.ok(homeSection.includes('used: Math.max(0, Number(HOME.stats.usedLedger) || 0)'));
  assert.ok(homeSection.includes('cap: Math.max(0, Number(HOME.stats.target) || 0)'));
  // 旧「plans/me 求和当分母」路径已删(target 已由服务端按今日 applicable_days 求和)
  assert.ok(!apiScript.includes('resolveGreetingDailyLimitFromPlan'));
  // 禁止从 greeted 回填任何展示位(greeted 仅统计场景,新首页无消费位)
  assert.ok(!homeSection.includes('stats.greeted'));
  // renderQuota 唯一写手(B3-1):四组配额 DOM 的写入点全部位于 renderQuota 函数体内
  for (const id of ['#ringGreetVal', '#liveQuotaUsed', '#liveQuotaCap', '#liveQuotaMood', '#safetyText']) {
    const hits = apiScript.split(id).length - 1;
    const inQuota = quotaSection.split(id).length - 1;
    const inComment = (apiScript.match(new RegExp(`^.*//.*${id}`, 'gm')) || []).length;
    assert.equal(hits - inComment, inQuota, `${id} 只能在 renderQuota 内写`);
  }
  // 阈值/打满语义基于账本口径:full=used>=cap、warn=pct>80,warn/full 注入「查看计划」
  assert.ok(quotaSection.includes('const full = cap > 0 && used >= cap'));
  assert.ok(quotaSection.includes('pct > 80'));
  assert.ok(quotaSection.includes('查看计划'));
  assert.ok(quotaSection.includes("block.setAttribute('aria-valuenow', String(used))"));
});


test('TOC home workbench leaves sidebar counts to the shared shell hydration', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const homeSection = apiScript.slice(apiScript.indexOf('async function hydrateHome'), apiScript.indexOf('function wireRunOnce'));

  // 侧栏计数由 hydrateShellStatus(/api/toc/status,带 X-Boss-Account-Id scope)统一注水,
  // 新首页不再自己拉 candidates/jobs 重复写 nav-count(防双写手)。
  assert.ok(!homeSection.includes('updateNavCounts'));
  const shellSection = apiScript.slice(apiScript.indexOf('async function hydrateShellStatus'), apiScript.indexOf('function normalizeLlmModelName'));
  assert.ok(shellSection.includes('updateNavCounts'));
});

test('TOC resume state chips stay localized for candidate views', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const labelSection = apiScript.slice(apiScript.indexOf('function resumeStateLabel'), apiScript.indexOf('function badgeClass'));

  assert.match(labelSection, /not_requested:\s*'未索取'/);
  assert.match(labelSection, /downloaded:\s*'已下载'/);
  assert.doesNotMatch(apiScript, /html\(c\.resume_state \|\| 'resume_unknown'\)/);
});

test('TOC home workbench drops KPI cards and keeps contact filter links out of generic candidate views', () => {
  // 2026-07 工作台改版:战报 KPI 四卡已移除,联系人过滤入口改由有效结果环图例
  // (JS 渲染,candidates.html?contact=phone|wechat&range=today)承载——原型内联脚本
  // DONUT_CATS 为移植参考;home.html 静态不再携带 stage=phone/wechat 卡片链接。
  const home = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/home.html'), 'utf8');
  const prototype = fs.readFileSync(path.resolve(__dirname, '..', 'docs/design/toc/pages/home.html'), 'utf8');

  assert.match(prototype, /candidates\.html\?contact=phone&range=today/);
  assert.match(prototype, /candidates\.html\?contact=wechat&range=today/);
  for (const content of [home, prototype]) {
    assert.doesNotMatch(content, /值得优先看|等你跟进|candidates\.html\?tier=A|candidates\.html\?stage=followup/);
  }
  // 工作台 home 不再保留 KPI 卡结构(旧速览/复聊小结一并删除,数据聚合入环与指标卡)
  assert.doesNotMatch(home, /kpi-card|id="candList"|id="candSkel"|id="candEmpty"|id="rechatRecapLine"/);
  assert.match(home, /id="activityRings"/);
  assert.match(home, /id="effectiveLegend"/);
});

test('TOC home run-once buttons both call the real source API', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const runOnceSection = apiScript.slice(apiScript.indexOf('function wireRunOnce'), apiScript.indexOf('async function hydrateJobs'));

  assert.ok(runOnceSection.includes("'#runOnce, #emptyRunOnce, [data-run-once]'"));
  assert.ok(runOnceSection.includes('/api/toc/source/run-once'));
  assert.ok(runOnceSection.includes('event.stopImmediatePropagation();'));
  assert.ok(runOnceSection.includes('capture: true'));
});

test('TOC home more menu wires manual inbox drain API with default 3 limit', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const home = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/home.html'), 'utf8');
  const plan = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');

  assert.ok(home.includes('data-inbox-drain-once'));
  assert.ok(apiScript.includes('function wireInboxDrainOnce'));
  assert.ok(apiScript.includes('/api/toc/inbox-drain/run-once'));
  assert.ok(apiScript.includes('manual_inbox_drain_limit'));
  assert.ok(apiScript.includes('targetCount = 3') || apiScript.includes('maxThreads = 3'));
  assert.ok(plan.includes('id="manualInboxDrainLimit"'));
  assert.ok(plan.includes('value="3"'));
  assert.ok(plan.includes('id="autoInboxDrainLimit"'));
  assert.match(plan, /id="autoInboxDrainLimit"[^>]+value="8"/);
  assert.ok(apiScript.includes("normalizeDrainLimitInput($('#autoInboxDrainLimit'), 8)"));
});

test('TOC plan uses number inputs for rechat and inbox drain limits', () => {
  const plan = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');

  assert.match(plan, /id="rechatRounds"[^>]+type="number"/);
  assert.match(plan, /id="rechatDays"[^>]+type="number"/);
  assert.match(plan, /id="manualInboxDrainLimit"[^>]+type="number"/);
  assert.match(plan, /id="autoInboxDrainLimit"[^>]+type="number"/);
  assert.doesNotMatch(plan, /<select class="select" id="rechatRounds"/);
  assert.doesNotMatch(plan, /<select class="select" id="manualInboxDrainLimit"/);
});

test('TOC plan exposes manual BOSS rights sync button', () => {
  const plan = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const syncSection = apiScript.slice(apiScript.indexOf('function wireBossRightsSyncButton'), apiScript.indexOf('async function hydrateHome'));

  assert.ok(plan.includes('id="syncBossRightsBtn"'));
  assert.ok(plan.includes('同步账号权益'));
  assert.ok(syncSection.includes("syncBossRightsIfStale(0, { force: true, throwOnError: true })"));
  assert.ok(syncSection.includes('账号权益已同步'));
});


test('TOC shell browser dot probes live Chrome status instead of mirroring runtime pause state', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const shellSection = apiScript.slice(apiScript.indexOf('async function hydrateShellStatus'), apiScript.indexOf('function normalizeLlmModelName'));
  const runSection = apiScript.slice(apiScript.indexOf('function renderRun()'), apiScript.indexOf('function renderExpiredBanner'));

  assert.ok(shellSection.includes("api('/api/setup/check-chrome')"));
  assert.ok(shellSection.includes('renderBrowserTitleStatus'));
  // 首页 renderRun 写标题栏点只用 agent-status 的服务端探活缓存 browserOnline(Chrome 在线态),
  // 绝不镜像 pause_state(自动寻源开关不代表 Chrome 断连)。
  assert.ok(runSection.includes('typeof agent.browserOnline === \'boolean\''));
  assert.doesNotMatch(runSection, /pause_state/);
  const home = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/home.html'), 'utf8');
  assert.doesNotMatch(home, /Chrome 已连接,正常工作中|Chrome 仍连接但不发起新动作/);
});

test('TOC settings Chrome detect uses live Chrome check endpoint instead of cached status only', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('function wireSettingsBossConnection'), apiScript.indexOf('function wireSettingsBrowserDownload'));

  assert.ok(settingsSection.includes("api('/api/setup/check-chrome?ensure=1'"));
  assert.ok(settingsSection.includes('result.running'));
  assert.ok(settingsSection.includes('loginStatus'));
  assert.ok(settingsSection.includes('需要先登录 BOSS'));
  assert.doesNotMatch(settingsSection, /const status = await api\('\/api\/toc\/status'\);\s*const browser = status\.browserInstance/s);
});

test('TOC settings BOSS account card does not claim bound while login is still verifying', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const bossOk = settings.slice(settings.indexOf('id="boss-ok"'), settings.indexOf('id="boss-err"'));
  assert.doesNotMatch(bossOk, />已绑定<\/span>/);
  assert.ok(bossOk.includes('待检测'));

  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const bossStateSection = apiScript.slice(apiScript.indexOf('function applySettingsBossState'), apiScript.indexOf('function wireSettingsBossConnection'));
  assert.ok(bossStateSection.includes("authState === 'active' && !boundBossUserId"));
  assert.ok(bossStateSection.includes('待确认'));
  assert.ok(bossStateSection.includes('BOSS 账号不匹配'));
  assert.ok(bossStateSection.includes('当前 Chrome 登录的是'));
  assert.doesNotMatch(bossStateSection, /needsLogin \? '需登录' : '已绑定'/);
});

test('TOC shell display name ignores placeholder BOSS account names', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const displaySection = apiScript.slice(apiScript.indexOf('function isPlaceholderDisplayName'), apiScript.indexOf('function renderBrowserTitleStatus'));
  const shellSection = apiScript.slice(apiScript.indexOf('async function hydrateShellStatus'), apiScript.indexOf('function normalizeLlmModelName'));
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('function updateSettingsLlmSummary'));
  const nicknameSection = apiScript.slice(apiScript.indexOf('function applySettingsNickname'), apiScript.indexOf('function setNicknameSaveStatus'));

  assert.ok(displaySection.includes('我的 BOSS 账号'));
  assert.ok(displaySection.includes('pickDisplayName'));
  assert.ok(shellSection.includes('pickDisplayName({ settings: status.settings || {}, boss })'));
  assert.ok(shellSection.includes('live?.loginStatus?.displayName'));
  assert.ok(shellSection.includes('display_name: live.loginStatus.displayName'));
  assert.doesNotMatch(shellSection, /boss\.display_name \|\| boss\.boss_login_name \|\| status\.settings\?\.nickname/);
  assert.ok(settingsSection.includes("pickDisplayName({ settings, boss, fallback: '' })"));
  assert.ok(nicknameSection.includes('homeSub'));
});

test('TOC home run-once surfaces LLM configuration errors from the API', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const apiSection = apiScript.slice(apiScript.indexOf('async function api'), apiScript.indexOf('function sleep'));
  const runOnceSection = apiScript.slice(apiScript.indexOf('function wireRunOnce'), apiScript.indexOf('async function hydrateJobs'));

  assert.ok(apiSection.includes('error.publicMessage'));
  assert.ok(apiSection.includes('JSON.parse(text)'));
  assert.ok(runOnceSection.includes('error.publicMessage'));
  // LLM 未配置 → 检测后端权威错误码并弹 C 端引导弹层(而非只闪一下按钮文案)
  assert.ok(runOnceSection.includes('llm_config_required'));
  assert.ok(runOnceSection.includes("openModal('llmRequiredModal')"));

  // home 必须随附该引导弹层,且主 CTA 深链到 settings 的「AI 评分」tab
  const home = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/home.html'), 'utf8');
  assert.ok(home.includes('id="llmRequiredModal"'));
  assert.ok(home.includes('settings.html#llm'));
});

test('TOC jobs reconnect button starts the real BOSS login flow instead of prototype navigation', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));

  assert.ok(jobsSection.includes('wireJobsReconnect'));
  assert.ok(jobsSection.includes("'#reconnectBtn'"));
  assert.ok(jobsSection.includes("api('/api/setup/boss-login/start'"));
  assert.ok(jobsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(jobsSection.includes('capture: true'));
});

test('TOC expired banner relogin resumes the current account without opening account management deletion flow', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const renderBannerSection = apiScript.slice(apiScript.indexOf('function renderExpiredBanner'), apiScript.indexOf('function wireHomeBannerSlot'));
  const bannerStart = apiScript.indexOf('function wireHomeBannerSlot');
  const bannerSection = apiScript.slice(bannerStart, bannerStart + 1700);
  const actionSection = apiScript.slice(apiScript.indexOf('function wireHomeAgentStateAction'), apiScript.indexOf('function renderLiveTimeline'));
  const reloginSection = apiScript.slice(apiScript.indexOf('async function startCurrentBossAccountLoginFromBanner'), apiScript.indexOf('// 正在新增/续登'));

  assert.ok(bannerSection.includes('startCurrentBossAccountLoginFromBanner()'));
  assert.doesNotMatch(bannerSection, /openBossAccountManageModal\(HOME\?\.accounts/);
  assert.ok(reloginSection.includes("api('/api/setup/boss-login/start'"));
  assert.ok(reloginSection.includes('createAccount: false'));
  assert.ok(reloginSection.includes('accountId'));
  assert.ok(renderBannerSection.includes('boss_identity_changed'));
  assert.ok(renderBannerSection.includes('BOSS 账号不匹配'));
  assert.ok(renderBannerSection.includes('登录正确账号'));
  assert.ok(actionSection.includes("reason === 'boss_identity_changed'"));
  assert.ok(actionSection.includes('startCurrentBossAccountLoginFromBanner()'));
});

test('TOC jobs page real rows keep config sourcing and persist the prompt to backend', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));

  assert.ok(jobsSection.includes('wireJobFilterConfig'));
  assert.ok(jobsSection.includes('data-toc-config-job'));
  assert.ok(jobsSection.includes('boss_encrypt_job_id'));
  assert.ok(jobsSection.includes("'#filterModal'"));
  assert.ok(jobsSection.includes("'#filterJobName'"));
  assert.ok(jobsSection.includes("'#jobCustomRequirement'"));
  assert.ok(jobsSection.includes("'#saveFilters'"));
  assert.ok(jobsSection.includes('/api/jobs/${encodeURIComponent(bossJobId)}/custom-requirement'));
  assert.ok(jobsSection.includes('customRequirement'));
  assert.ok(jobsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(jobsSection.includes('capture: true'));
});

test('TOC jobs config modal restores enterprise knowledge, local requirement and followup image config', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));
  const jobsPage = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/jobs.html'), 'utf8');

  // 本地寻源附加条件:回填 custom_requirement(历史误存的默认评估 prompt 显示为空),保存走原 PATCH
  assert.ok(jobsPage.includes('id="jobCustomRequirement"'));
  assert.ok(jobsPage.includes('本地寻源附加条件'));
  assert.ok(jobsSection.includes('defaultJobPrompt(job)'));

  // 企业知识库:独立 textarea,保存 PATCH enterprise-knowledge 并回写本地缓存
  assert.ok(jobsPage.includes('id="jobEnterpriseKnowledge"'));
  assert.ok(jobsPage.includes('企业知识库'));
  assert.ok(jobsSection.includes('/api/jobs/${encodeURIComponent(bossJobId)}/enterprise-knowledge'));
  assert.ok(jobsSection.includes('enterpriseKnowledge'));
  assert.ok(jobsSection.includes('job.enterprise_knowledge = updatedKnowledge.enterprise_knowledge ?? enterpriseKnowledge'));

  // 回复规则 prompt:独立 textarea,保存 PATCH reply-rule-prompt,命中无需回复直接跳过候选人
  assert.ok(jobsPage.includes('id="jobReplyRulePrompt"'));
  assert.ok(jobsPage.includes('回复规则'));
  assert.ok(jobsSection.includes('/api/jobs/${encodeURIComponent(bossJobId)}/reply-rule-prompt'));
  assert.ok(jobsSection.includes('replyRulePrompt'));

  // 自动发送图片:按候选人来源(主搜/主投)各一组上传/删除 + 固定话术,预览走 /followup-image/file?source=
  assert.ok(jobsPage.includes('id="followupImageUploadBtn_search"'));
  assert.ok(jobsPage.includes('id="followupImageUploadBtn_inbound"'));
  assert.ok(jobsPage.includes('id="followupImageInput_search"'));
  assert.ok(jobsPage.includes('id="followupImageInput_inbound"'));
  assert.ok(jobsPage.includes('id="followupCaption_search"'));
  assert.ok(jobsPage.includes('id="followupCaption_inbound"'));
  assert.ok(jobsPage.includes('accept="image/png,image/jpeg"'));
  assert.ok(jobsSection.includes('wireFollowupImageControls'));
  assert.ok(jobsSection.includes('renderFollowupImage'));
  assert.ok(jobsSection.includes("'X-File-Name'"));
  assert.ok(jobsSection.includes('/followup-image/file'));
  assert.ok(jobsSection.includes("method: 'DELETE'"));
  assert.ok(jobsSection.includes('FOLLOWUP_IMAGE_MAX_BYTES'));
  // 固定话术按来源收集并随 sourcing_customization.followupActions 保存;上传/删除按 ?source= 分桶
  assert.ok(jobsSection.includes('partial.followupActions = collectFollowupCaptions()'));
  assert.ok(jobsSection.includes('hydrateFollowupCaptions(job.sourcing_customization)'));
  assert.ok(jobsSection.includes('?source=${encodeURIComponent(source)}'));
  // 固定话术发送事件在日志 UI 有中文文案(两处事件映射都覆盖),不显示原始英文事件名
  assert.ok(apiScript.includes("followup_caption_sent: '已发送固定话术'"));
  assert.ok(apiScript.includes("followup_caption_failed: '固定话术发送失败'"));
  assert.ok(apiScript.includes("followup_caption_sent: ['动作', '已发送固定话术', 'ok']"));
  assert.ok(apiScript.includes("followup_caption_failed: ['动作', '固定话术发送失败', 'error']"));
});


test('TOC jobs config modal hydrates saved follow-up actions from job detail sourcing customization', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const jobsSection = apiScript.slice(apiScript.indexOf('async function hydrateJobs'), apiScript.indexOf('async function hydrateCandidates'));

  assert.ok(jobsSection.includes('function normalizeTocSourcingCustomization'));
  assert.ok(jobsSection.includes('function hydrateSourcingActionChips'));
  assert.ok(jobsSection.includes('c.dataset.value || labelToType'));
  assert.ok(jobsSection.includes('throw interactionErr'));
  assert.ok(jobsSection.includes('await api(`/api/jobs/${encodeURIComponent(bossJobId)}`)'));
  assert.ok(jobsSection.includes('hydrateSourcingActionChips(job.sourcing_customization)'));
  assert.ok(jobsSection.includes('collectSourcingActionTypes()'));
  assert.ok(jobsSection.includes('job.sourcing_customization = savedSourcing'));

  const jobsPage = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/jobs.html'), 'utf8');
  assert.ok(jobsPage.includes('data-value="exchange_phone"'));
  assert.ok(jobsPage.includes('data-value="exchange_wechat"'));
});

test('TOC logs page stop run calls the real run stop API instead of prototype stopping', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const logsSection = apiScript.slice(apiScript.indexOf('async function hydrateLogs'), apiScript.indexOf('async function boot'));

  assert.ok(apiScript.includes('function selectInitialLogRun'));
  assert.ok(apiScript.includes("items.find((item) => !isTerminalRunStatus(item.status)) || items[0] || null"));
  assert.ok(logsSection.includes('const selectedRun = selectInitialLogRun(items);'));
  assert.ok(logsSection.includes('if (selectedRun) await renderRunDetail(selectedRun.id);'));
  assert.ok(logsSection.includes('wireLogsStopRun'));
  assert.ok(logsSection.includes("'#stopRunBtn'"));
  assert.ok(logsSection.includes("'#stopConfirmBtn'"));
  assert.ok(logsSection.includes('/api/runs/${encodeURIComponent(runId)}/stop'));
  assert.ok(logsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(logsSection.includes('capture: true'));
});

test('TOC logs page blocks prototype empty preview and static load-more previews', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const logsSection = apiScript.slice(apiScript.indexOf('async function hydrateLogs'), apiScript.indexOf('async function boot'));

  assert.ok(logsSection.includes('wireLogsStaticPreviewControlsUnavailable'));
  assert.ok(logsSection.includes("'#loadMoreBtn'"));
  assert.ok(logsSection.includes('当前页面只展示本机真实运行记录'));
  assert.ok(logsSection.includes('不能加载静态预览内容'));
  assert.doesNotMatch(logsSection, /原型假数据|tocPrototypeBound/);
  assert.ok(logsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(logsSection.includes('capture: true'));
});

test('TOC logs type filter counts are hydrated from real run records', () => {
  const logs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/logs.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const logsSection = apiScript.slice(apiScript.indexOf('async function hydrateLogs'), apiScript.indexOf('async function boot'));

  assert.match(logs, /id="runTypeAllCount"/);
  assert.doesNotMatch(logs, /全部\s*<span[^>]*>18<\/span>/);
  assert.ok(apiScript.includes('function updateLogTypeCounts'));
  assert.ok(logsSection.includes('updateLogTypeCounts(items);'));
  assert.ok(apiScript.includes("setText('#runTypeAllCount', String(items.length));"));
});

test('TOC logs page auto-refreshes run list and selected run detail without duplicate click binding', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const logsSection = apiScript.slice(apiScript.indexOf('async function hydrateLogs'), apiScript.indexOf('async function boot'));

  assert.ok(apiScript.includes('let logsRunRefreshTimer'));
  assert.ok(apiScript.includes('let logsRunRefreshInFlight'));
  assert.ok(apiScript.includes('function renderLogsRunList'));
  assert.ok(apiScript.includes('function startLogsRunAutoRefresh'));
  assert.ok(logsSection.includes('renderLogsRunList(items, selectedRun);'));
  assert.ok(logsSection.includes('startLogsRunAutoRefresh();'));
  assert.ok(apiScript.includes('setInterval(refreshLogsRunRecords'));
  assert.ok(apiScript.includes('scroll.dataset.tocRunClickBound'));
});

test('TOC logs raw-record modal uses real local actions instead of close-only fake buttons', () => {
  const logs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/logs.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const logsSection = apiScript.slice(apiScript.indexOf('async function hydrateLogs'), apiScript.indexOf('async function boot'));

  assert.match(logs, /id="rawRecordsBody"/);
  assert.match(logs, /id="openRunDirBtn"/);
  assert.match(logs, /id="exportRunBtn"/);
  assert.doesNotMatch(logs, /id="openRunDirBtn"[^>]*data-close-modal/);
  assert.doesNotMatch(logs, /id="exportRunBtn"[^>]*data-close-modal/);
  assert.ok(logsSection.includes('wireLogsRawActions'));
  assert.ok(logsSection.includes("api('/api/toc/data/reveal'"));
  assert.ok(logsSection.includes('downloadJson(`toc-run-${runId}.json`, currentRunExport)'));
});

test('TOC logs run detail renders readable event timeline instead of payload JSON', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const runDetailSection = apiScript.slice(apiScript.indexOf('async function renderRunDetail'), apiScript.indexOf('function renderRawRunRecords'));

  assert.ok(apiScript.includes('function formatRunEventForTimeline'));
  assert.ok(apiScript.includes('function summarizeRunEventPayload'));
  assert.ok(runDetailSection.includes('formatRunEventForTimeline(e)'));
  assert.ok(runDetailSection.includes('ev-title'));
  assert.ok(runDetailSection.includes('ev-sub'));
  assert.ok(runDetailSection.includes('ev-stage'));
  assert.doesNotMatch(runDetailSection, /JSON\.stringify\(e\.payload/);
  assert.doesNotMatch(runDetailSection, /\.slice\(0,\s*140\)/);
});

test('TOC logs keep raw JSON only inside the explicit raw-record export', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));
  const rawSection = apiScript.slice(apiScript.indexOf('function renderRawRunRecords'), apiScript.indexOf('function wireLogsRawActions'));

  assert.ok(formatterSection.includes('candidate_upserted'));
  assert.ok(formatterSection.includes('llm_error'));
  assert.ok(formatterSection.includes('boss_action'));
  assert.doesNotMatch(formatterSection, /JSON\.stringify/);
  // 原始记录弹窗按原型图渲染逐行 log-line,原始 JSON 仅保留在导出数据里
  assert.ok(rawSection.includes('currentRunExport'));
  assert.ok(rawSection.includes('events: rows'));
  assert.ok(rawSection.includes('log-line'));
  assert.doesNotMatch(rawSection, /JSON\.stringify\(event\.payload/);
});


test('TOC logs timeline renders no-progress watchdog as readable stop reason', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));

  assert.ok(formatterSection.includes('run_no_progress_timeout'), 'watchdog reason should not render as raw technical text');
  assert.ok(formatterSection.includes('长时间没有进展，已停止'));
});


test('TOC logs timeline highlights candidate skip reasons before generic candidate events', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));
  const runDetailSection = apiScript.slice(apiScript.indexOf('async function renderRunDetail'), apiScript.indexOf('function renderRawRunRecords'));

  assert.ok(formatterSection.includes('candidate_resume_stage_skipped'), 'resume-stage skip should have an explicit readable branch');
  assert.ok(formatterSection.includes('candidate_list_prefilter_skipped'), 'list prefilter skip should have an explicit readable branch');
  assert.ok(formatterSection.includes('candidate_db_dedup_skipped'), 'db dedup skip should not be merged into generic candidate events');
  assert.ok(
    formatterSection.indexOf("key.includes('skip')") < formatterSection.indexOf("key.includes('candidate_upserted') || key.includes('candidate')"),
    'skip events must be classified before the generic candidate branch'
  );
  assert.ok(runDetailSection.includes("view.className.includes('is-skip')"), 'skip reason should be rendered in timeline detail, not hidden in raw JSON');
});

test('TOC logs timeline shows followup filter-unfit reasons from B-layer payload', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));
  const summarySection = apiScript.slice(apiScript.indexOf('function summarizeRunEventPayload'), apiScript.indexOf('function firstText'));
  const runDetailSection = apiScript.slice(apiScript.indexOf('async function renderRunDetail'), apiScript.indexOf('function renderRawRunRecords'));

  assert.ok(summarySection.includes('payload.reasons'), 'B-layer followup_filter_unfit stores mismatch codes in reasons[]');
  assert.ok(summarySection.includes('reasonText'), 'newer events can expose a human-readable reasonText/reason');
  assert.ok(summarySection.includes('skipReason'), 'skip reason aliases should be rendered from payloads');
  assert.ok(summarySection.includes('extractReasonFromRunEventMessage(eventMessage)'), 'legacy events may carry skip reason only in message');
  assert.ok(formatterSection.includes('followup_filter_unfit'), 'filter-unfit should have an explicit readable branch');
  assert.ok(formatterSection.includes('筛选不合适，已标记'));
  assert.ok(formatterSection.includes('function humanizeRunReason'));
  assert.ok(formatterSection.includes("gender_mismatch: '性别不匹配'"));
  assert.ok(runDetailSection.includes('ev-fail-reason'), 'skip/error reason should be visible in the timeline card');
});



test('TOC logs timeline does not label followup filter guard-skip as marked unsuitable', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));

  assert.ok(
    apiScript.includes("followup_filter_unfit_skipped_in_conversation: ['处理新回复', '已建立会话，跳过初筛不合适', 'info']"),
    'guard-skip event should have its own exact readable label'
  );
  assert.ok(formatterSection.includes("if (key === 'followup_filter_unfit')"), 'marked-unfit fallback must only match the exact event');
  assert.doesNotMatch(formatterSection, /key\.includes\('followup_filter_unfit'\)/, 'guard-skip event must not be swallowed by substring matching');
});


test('TOC logs timeline does not label push-skip events as unsuitable candidate skips', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));

  assert.ok(formatterSection.includes('compute_use_push_skipped'), 'compute push skip should have an explicit readable branch');
  assert.ok(formatterSection.includes('portal_ingest_push_skipped'), 'portal push skip should have an explicit readable branch');
  assert.ok(formatterSection.includes('数据上传未执行'), 'push skip should be displayed as data-upload status');
  assert.ok(
    formatterSection.indexOf("key.includes('compute_use_push_skipped')") < formatterSection.indexOf("key.includes('candidate_skipped') || key.includes('skip')"),
    'push skip events must be classified before generic skip events'
  );
});

test('TOC logs timeline does not label resume detail reads as resume requests', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));
  const actionTitleSection = apiScript.slice(apiScript.indexOf('function readableActionTitle'), apiScript.indexOf('function readableEventType'));

  assert.ok(formatterSection.includes("key.includes('resume_detail_read')"), 'resume detail read should have an explicit display branch');
  assert.ok(formatterSection.includes('已查看简历详情'), 'resume detail read should be displayed as viewing details');
  assert.ok(
    formatterSection.indexOf("key.includes('resume_detail_read')") < formatterSection.indexOf("key.includes('boss_action') || key.includes('greet') || key.includes('message') || key.includes('resume')"),
    'resume detail read must be classified before generic resume/action events'
  );
  assert.ok(actionTitleSection.includes("key.includes('resume_request')"), 'resume requests should still have an explicit title');
  assert.doesNotMatch(actionTitleSection, /if \(key\.includes\('resume'\)\) return '已要简历'/);
});

test('TOC logs timeline formatter accepts SQLite camelCase events and string payloads', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const formatterSection = apiScript.slice(apiScript.indexOf('function formatRunEventForTimeline'), apiScript.indexOf('async function hydrateLogs'));
  const runDetailSection = apiScript.slice(apiScript.indexOf('async function renderRunDetail'), apiScript.indexOf('function renderRawRunRecords'));

  assert.ok(formatterSection.includes('event.eventType'));
  assert.ok(formatterSection.includes('parseRunEventPayload(event.payload)'));
  assert.ok(formatterSection.includes('JSON.parse'));
  assert.ok(runDetailSection.includes('e.occurredAt'));
});

test('TOC settings backup button downloads a real local data backup', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.ok(settingsSection.includes('wireSettingsDataBackup'));
  assert.ok(settingsSection.includes("'#backup'"));
  assert.ok(settingsSection.includes("/api/toc/data/backup"));
  assert.ok(settingsSection.includes('downloadBlob'));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
});

test('TOC settings Excel export button saves all local candidates without Chrome download quarantine', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.ok(settingsSection.includes('wireSettingsCandidateExport'));
  assert.ok(settingsSection.includes("'#export-xlsx'"));
  assert.ok(apiScript.includes("/api/toc/candidates/export-xlsx/save"));
  assert.ok(settingsSection.includes('saveLocalCandidateExport()'));
  assert.ok(settingsSection.includes("/api/toc/data/export-xlsx"));
  assert.ok(settingsSection.includes('downloadBlob'));
  assert.ok(settingsSection.indexOf('saveLocalCandidateExport()') < settingsSection.indexOf("downloadBlob('/api/toc/data/export-xlsx'"));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
});

test('TOC settings open directory button reveals the local data directory', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.ok(settingsSection.includes('wireSettingsDataDirectory'));
  assert.ok(settingsSection.includes("'#open-dir'"));
  assert.ok(settingsSection.includes("/api/toc/data/reveal"));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
});

test('TOC settings page keeps account entitlements in personal center', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.match(settings, /本机偏好/);
  assert.match(settings, /BOSS 连接/);
  assert.doesNotMatch(settings, /href="account\.html/);
  assert.doesNotMatch(settings, /打开个人中心/);
  assert.doesNotMatch(settings, /stab-sub|spanel-sub|订阅与授权|migrate-code|renew-pay|autorenew/);
  assert.doesNotMatch(settingsSection, /wireSettingsSubscriptionUnavailable|wireSettingsMigrationUnavailable|renew-pay|migrate-btn/);
});


test('TOC internal trial removes the lower-left personal account entry from the shell', () => {
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  const shellPages = ['home.html', 'jobs.html', 'candidates.html', 'candidate-detail.html', 'plan.html', 'logs.html', 'settings.html'];

  for (const file of shellPages) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    assert.doesNotMatch(content, /class="sidebar-foot"/, file);
    assert.doesNotMatch(content, /href="account\.html/, file);
    assert.doesNotMatch(content, /id="accountMenu"|id="account-menu"|id="accMenu"|id="accountEntry"/, file);
  }
});

test('TOC top-right gear is labeled as system settings to distinguish it from personal center', () => {
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  const pageFiles = ['home.html', 'jobs.html', 'candidates.html', 'candidate-detail.html', 'plan.html', 'logs.html', 'settings.html'];

  for (const file of pageFiles) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    assert.match(content, /aria-label="系统设置"/, file);
    assert.match(content, /title="系统设置"/, file);
    assert.doesNotMatch(content, /aria-label="设置" title="设置"/, file);
  }
});

test('TOC settings update controls call real local update endpoints', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.doesNotMatch(settings, /updateFound|Math\.random\(\) \* 11|正在连接更新服务器|已是最新可下载版本|下载完成,准备安装|重启以更新/);
  assert.match(settings, /不会伪造更新下载完成/);
  assert.ok(settingsSection.includes('wireSettingsUpdates'));
  assert.ok(settingsSection.includes("'#check-update'"));
  assert.ok(settingsSection.includes("'#download-update'"));
  assert.ok(settingsSection.includes("/api/toc/update/status"));
  assert.ok(settingsSection.includes("/api/toc/update/check"));
  assert.ok(settingsSection.includes("/api/toc/update/start"));
  assert.ok(settingsSection.includes('x-search-boss-upgrade-intent'));
  assert.ok(settingsSection.includes('confirm-online-upgrade'));
  assert.ok(settingsSection.includes('x-search-boss-upgrade-token'));
  assert.ok(settingsSection.includes('upgradeIntentToken'));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
  assert.ok(settingsSection.includes('pollSettingsUpdateStatus'));
  assert.ok(settingsSection.includes('renderSettingsUpdateJob'));
  assert.doesNotMatch(settingsSection, /更新任务已启动[\\s\\S]{0,400}update-progress-value', '100%'/);
});

test('TOC settings LLM test button calls the real local LLM test endpoint', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));
  const settingsHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');

  assert.doesNotMatch(settingsHtml, /连通正常 · 响应 0\.9s|正在请求 DeepSeek/);
  assert.ok(settingsSection.includes('wireSettingsLlmTest'));
  assert.ok(settingsSection.includes("'#llm-test'"));
  assert.ok(settingsSection.includes("'#api-key'"));
  assert.ok(settingsSection.includes("'#llm-base'"));
  assert.ok(settingsSection.includes("'#llm-model'"));
  assert.ok(settingsSection.includes("/api/toc/llm/test"));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
  assert.doesNotMatch(settingsHtml, /value="sk-/);
});

test('TOC settings wipe button calls the protected local data wipe API', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.ok(settingsSection.includes('wireSettingsDataWipe'));
  assert.ok(settingsSection.includes("'#wipe-confirm'"));
  assert.ok(settingsSection.includes("/api/toc/data/wipe"));
  assert.ok(settingsSection.includes('confirmation'));
  assert.ok(settingsSection.includes('acknowledged'));
  assert.ok(settingsSection.includes('event.stopImmediatePropagation();'));
  assert.ok(settingsSection.includes('capture: true'));
});

test('TOC settings static fallback does not claim local action success without API evidence', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');

  assert.doesNotMatch(settings, /已重新登录|连接正常 · 往返 18ms|Chrome 124\.0\.6367\.93|当前 3 个标签页/);
  assert.doesNotMatch(settings, /已在访达打开|已保存到桌面|备份已生成|BOSS 账号已解绑|本机已无 BOSS 登录态/);
  assert.doesNotMatch(settings, /演示用|状态演示|失败演示|进度演示/);
  assert.match(settings, /请等待本机状态接口返回 Chrome\/CDP 检测结果/);
  assert.match(settings, /请等待本机目录接口返回/);
  assert.match(settings, /请等待本机导出接口返回/);
  assert.match(settings, /请等待本机备份接口返回/);
});

test('TOC app shell does not ship fake sidebar account or navigation counts', () => {
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  const shellPages = ['home.html', 'jobs.html', 'candidates.html', 'candidate-detail.html', 'plan.html', 'logs.html', 'settings.html'];

  for (const file of shellPages) {
    const content = fs.readFileSync(path.join(pagesDir, file), 'utf8');
    assert.doesNotMatch(content, /<span class="nav-count">(?:6|128)<\/span>/, file);
    assert.doesNotMatch(content, /免费版 · 本周 92\/100|专业版 · 不限额度/, file);
  }
});

test('TOC app pages do not ship remaining prototype business data before API hydration', () => {
  const pagesDir = path.resolve(__dirname, '..', 'public/toc-app/pages');
  const pageText = (file) => fs.readFileSync(path.join(pagesDir, file), 'utf8');

  assert.doesNotMatch(pageText('home.html'), /2026年5月30日 周六/);
  assert.doesNotMatch(pageText('jobs.html'), /今日已打招呼 126 次|Java 开发工程师|高级产品经理|销售代表|你是资深 Java 技术面试官/);
  assert.doesNotMatch(pageText('candidates.html'), /共 9 位候选人|全部岗位\(6\)|RESUME_QUOTA_LEFT\s*=\s*8/);
  assert.doesNotMatch(pageText('settings.html'), /138\*\*\*\*6621|百融云创信息科技 · 上海|v1\.4\.2|build 2026\.05\.21|候选人<\/span> 128|简历文件<\/span> 96 份 · 214 MB/);
});

test('TOC API hydrates shared shell data from toc status on every app page', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const shellSection = apiScript.slice(apiScript.indexOf('async function hydrateShellStatus'), apiScript.indexOf('async function hydrateHome'));
  const bootSection = apiScript.slice(apiScript.indexOf('async function boot'), apiScript.length);

  assert.ok(apiScript.includes("api('/api/toc/status')"));
  assert.ok(shellSection.includes('getTocStatus()'));
  assert.ok(shellSection.includes('updateNavCounts'));
  assert.ok(shellSection.includes("'.account-meta'"));
  assert.ok(shellSection.includes('applySettingsNickname'));
  assert.ok(bootSection.includes('await hydrateShellStatus();'));
});

test('TOC jobs filter modal persists the full recommend_filters set aligned with the legacy schema', () => {
  const jobs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/jobs.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');

  // 内联脚本暴露 TocJobFilters 集成口,含 collect / hydrate
  assert.match(jobs, /window\.TocJobFilters\s*=/);
  assert.match(jobs, /function collectRecommendFilters\(\)/);
  assert.match(jobs, /function hydrateRecommendFilters\(/);
  assert.match(jobs, /collect:\s*collectRecommendFilters/);
  assert.match(jobs, /hydrate:\s*hydrateRecommendFilters/);
  // 组名 jobHop → schema 键 jobHopFrequency 改名落实
  assert.match(jobs, /jobHopFrequency:\s*activeSingle\("jobHop"\)/);
  // 本地初筛 DOM→键映射保留既有 id；期望岗位是自由文本，保存时也要收集尚未按 Enter 的输入框草稿。
  assert.match(jobs, /candidateListSource:\s*activeSingle\("candidateListSource"\)\s*\|\|\s*"recommend"/);
  assert.match(jobs, /candidateActivityWhitelist:\s*activeMulti\("candidateActivityWhitelist"\)/);
  assert.match(jobs, /expectCityWhitelist:\s*kwTagTexts\("cityKwField"\)/);
  assert.match(jobs, /expectPositionWhitelist:\s*kwTagTexts\("positionKwField", "positionKwInput"\)/);
  assert.match(jobs, /listPrefilterLlmPrompt:\s*listPrompt\s*\?\s*listPrompt\.value\.trim\(\)/);
  assert.match(jobs, /data-chip-group="candidateListSource"/);
  assert.match(jobs, /data-chip-group="candidateActivityWhitelist"/);
  assert.match(jobs, /applyCandidateListSourceState/);
  assert.match(jobs, /最新不能勾选在线/);

  // 切换 A/B 职位时 hydrate 必须清空关键词输入框，避免 A 职位未提交草稿串到 B。
  assert.match(jobs, /clearKwField\("positionKwField", "positionKwInput"\)/);

  // toc-api 保存会 PATCH recommend-filters,且回填读 recommend_filters
  assert.match(apiScript, /\/recommend-filters/);
  assert.match(apiScript, /recommendFilters:\s*collectedFilters/);
  assert.match(apiScript, /window\.TocJobFilters\.hydrate\(/);
  assert.match(apiScript, /window\.TocJobFilters\.defaults\(\)/);

  // 静默收窄默认已移除:本科 / 211 不再预勾
  assert.doesNotMatch(jobs, /chip is-active" data-value="本科"/);
  assert.doesNotMatch(jobs, /chip is-active" data-value="211"/);
  // 城市种子标签 上海 / 杭州 已移除
  assert.doesNotMatch(jobs, /kw-tag" data-kw>上海/);
  assert.doesNotMatch(jobs, /kw-tag" data-kw>杭州/);
});

test('TOC jobs 期望工作地 reuses the shared city library + CityMatchHelper for canonical validation', () => {
  const jobs = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/jobs.html'), 'utf8');

  // 加载与原有端共用的城市库 + 城市匹配助手
  assert.match(jobs, /<script src="\.\.\/\.\.\/china-cities\.js" defer><\/script>/);
  assert.match(jobs, /<script src="\.\.\/\.\.\/city-match-helper\.js" defer><\/script>/);

  // 期望工作地复用 CityMatchHelper 做城市库校验/规范化(唯一命中才落)
  assert.match(jobs, /window\.CityMatchHelper/);
  assert.match(jobs, /resolveCanonicalCityInput\(raw, CITY_SRC\)/);
  assert.match(jobs, /commitKey:\s*CMH\.shouldCommitCityInputKey/);
  assert.match(jobs, /m\.status === "unique"/);
  // 未加载城市库时降级为自由文本
  assert.match(jobs, /wireKwField\("cityKwField", "cityKwInput", false\);/);

  // 已删除无后端归宿的 aiThreshold「跟进哪几级」
  assert.doesNotMatch(jobs, /aiThreshold/);
  assert.doesNotMatch(jobs, /跟进哪几级/);
});

test('TOC settings exposes only a data upload switch for hidden push configuration', () => {
  const settings = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/settings.html'), 'utf8');
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const settingsSection = apiScript.slice(apiScript.indexOf('async function hydrateSettings'), apiScript.indexOf('async function hydratePlan'));

  assert.ok(settings.includes('id="data-upload-enabled"'));
  assert.ok(settings.includes('是否上传数据'));
  assert.doesNotMatch(settings, /COMPUTE_USE_PUSH_API_BASE|PORTAL_INGEST_PUSH_API_BASE|compute_use_push_api_base|portal_ingest_push_api_base/);
  assert.ok(settingsSection.includes('wireSettingsDataUpload'));
  assert.ok(settingsSection.includes('settings.data_upload_enabled'));
  assert.ok(settingsSection.includes('saveSettings({ data_upload_enabled: upload.checked }'));
});

test('TOC plan hydrator reads back every field it persists (no save-then-lose on tab switch)', () => {
  const apiScript = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/assets/toc-api.js'), 'utf8');
  const planHtml = fs.readFileSync(path.resolve(__dirname, '..', 'public/toc-app/pages/plan.html'), 'utf8');
  const hydrate = apiScript.slice(apiScript.indexOf('async function hydratePlan'), apiScript.indexOf('function selectPlanJobs'));

  // 每日上限以写入时的 metadata.dailyLimit 为准,而非用各岗位分配求和重算(否则上限会缩水)。
  assert.match(hydrate, /meta\.dailyLimit/);
  // 安全模式 / 复聊开关 / 生效星期都要从持久化数据回填,而不是停留在 HTML 默认值。
  assert.match(hydrate, /meta\.safetyMode/);
  assert.match(hydrate, /meta\.rechatEnabled/);
  assert.match(hydrate, /first\.applicable_days/);
  // 复聊次数/天数从进 plan 的 job 详情 sourcing_customization 读回。
  assert.match(hydrate, /rechatConsecutiveOutboundLimit/);
  assert.match(hydrate, /rechatMaxScanDays/);
  // 按计划优先级遍历前若干个岗位、命中即停,而非 first-job-wins(首个 job 失败/缺 id 会回退默认或读错)。
  assert.match(hydrate, /for \(const jobId of savedOrder/);
  assert.doesNotMatch(hydrate, /savedOrder\[0\]/);
  // 计划配置必须在岗位分配渲染之前回填,岗位分配才能读到正确的每日上限。
  assert.ok(
    hydrate.indexOf('__tocHydratePlanConfig') < hydrate.indexOf('__tocSetJobAllocations'),
    'planConfig 回填须先于岗位分配渲染'
  );

  // plan.html 的桥接函数经联动逻辑回填,而非裸改 DOM。
  const bridge = planHtml.slice(planHtml.indexOf('window.__tocHydratePlanConfig'), planHtml.indexOf('window.__tocHydratePlanConfig') + 2200);
  assert.match(bridge, /applySafe\(true, false\)/);
  assert.match(bridge, /aria-pressed/);
  assert.match(bridge, /#rechatSwitch/);
  assert.match(bridge, /#rechatRounds/);
  assert.match(bridge, /#rechatDays/);
});

test('每日上限滑杆只在 BOSS 官方总量在管或计划编辑锁时禁用', () => {
  const js = fs.readFileSync(path.join(__dirname, '../public/toc-app/assets/toc-api.js'), 'utf8');
  // renderPlanEditLock 不得无条件禁用滑杆:权益从未同步成功的账号必须能手动调节兜底值。
  assert.match(js, /el\.disabled = isLocked \|\| el\.dataset\.quotaSource === 'boss'/);

  const planHtml = fs.readFileSync(path.join(__dirname, '../public/toc-app/pages/plan.html'), 'utf8');
  const bridge = planHtml.slice(planHtml.indexOf('window.__tocHydratePlanConfig'), planHtml.indexOf('window.__tocHydratePlanConfig') + 2200);
  // 无官方快照(quotaSource=plan)分支必须放开滑杆;boss 分支保持锁死。
  assert.match(bridge, /slider\.disabled = false/);
  assert.match(bridge, /slider\.dataset\.quotaSource = "plan"/);
  assert.match(bridge, /slider\.dataset\.quotaSource = "boss"/);
});
