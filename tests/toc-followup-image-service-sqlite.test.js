const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
const { clearLegacyFollowupImages } = require('../src/db/toc-sqlite-schema');
const { FollowupImageService } = require('../src/services/followup-image-service');
const { JobService } = require('../src/services/job-service');

async function withService(callback) {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'followup-image-sqlite-'));
  const service = new FollowupImageService({ pool, rootDir });

  try {
    await callback({ pool, service, rootDir });
  } finally {
    await pool.end();
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
}

async function seedJob(pool, { jobKey = 'boss:job-a', bossEncryptJobId = 'job-a', followupImage = null } = {}) {
  await pool.query(
    `insert into jobs (job_key, boss_encrypt_job_id, job_name, followup_image)
     values ($1, $2, $3, $4)`,
    [jobKey, bossEncryptJobId, '测试岗位', followupImage ? JSON.stringify(followupImage) : null]
  );
}

const IMAGE_METADATA = {
  storedPath: 'job-a/followup.png',
  mimeType: 'image/png',
  originalName: 'wechat-card.png',
  sizeBytes: 1024,
  sha256: 'abc123',
  uploadedAt: '2026-06-12T01:00:00.000Z',
  updatedAt: '2026-06-12T01:00:00.000Z'
};

test('FollowupImageService getImageForJobKey parses SQLite text metadata', async () => {
  await withService(async ({ pool, service }) => {
    await seedJob(pool, { followupImage: IMAGE_METADATA });

    const image = await service.getImageForJobKey('boss:job-a');
    assert.ok(image);
    assert.equal(image.storedPath, 'job-a/followup.png');
    assert.equal(image.mimeType, 'image/png');

    const missing = await service.getImageForJobKey('boss:none');
    assert.equal(missing, null);
  });
});

test('FollowupImageService getImageForJobKey picks per-source image and ignores legacy top-level image', async () => {
  await withService(async ({ pool, service }) => {
    const SEARCH_IMG = { ...IMAGE_METADATA, storedPath: 'job-a/search.png', sha256: 'search1' };
    const INBOUND_IMG = { ...IMAGE_METADATA, storedPath: 'job-a/inbound.png', sha256: 'inbound1' };
    await seedJob(pool, { followupImage: { search: SEARCH_IMG, inbound: INBOUND_IMG } });

    const search = await service.getImageForJobKey('boss:job-a', { sourceType: 'search' });
    assert.equal(search.sha256, 'search1');
    const inbound = await service.getImageForJobKey('boss:job-a', { sourceType: 'inbound' });
    assert.equal(inbound.sha256, 'inbound1');
    // sourceType=null(未配置兜底,如候选人来源 unknown)→ 不发图
    assert.equal(await service.getImageForJobKey('boss:job-a', { sourceType: null }), null);

    // 不兼容历史顶层单图:即使残留也不按来源回退(应已被 schema 清空)→ 取不到
    await pool.query('update jobs set followup_image = $1 where job_key = $2', [JSON.stringify(IMAGE_METADATA), 'boss:job-a']);
    assert.equal(await service.getImageForJobKey('boss:job-a', { sourceType: 'search' }), null);
    assert.equal(await service.getImageForJobKey('boss:job-a', { sourceType: 'inbound' }), null);
  });
});

test('clearLegacyFollowupImages nulls legacy single-image rows but keeps per-source maps', async () => {
  await withService(async ({ pool }) => {
    // 旧库顶层单图(legacy)
    await seedJob(pool, { jobKey: 'boss:legacy', bossEncryptJobId: 'legacy', followupImage: IMAGE_METADATA });
    // 新结构按来源分桶(应保留)
    await seedJob(pool, {
      jobKey: 'boss:fresh',
      bossEncryptJobId: 'fresh',
      followupImage: { search: { ...IMAGE_METADATA, storedPath: 'fresh/s.png' } }
    });

    await clearLegacyFollowupImages(pool);

    const legacy = await pool.query("select followup_image from jobs where job_key = 'boss:legacy'");
    assert.equal(legacy.rows[0].followup_image, null);

    const fresh = await pool.query("select followup_image from jobs where job_key = 'boss:fresh'");
    assert.equal(JSON.parse(fresh.rows[0].followup_image).search.storedPath, 'fresh/s.png');
  });
});

test('FollowupImageService claimSend inserts a sending claim on SQLite', async () => {
  await withService(async ({ pool, service }) => {
    await seedJob(pool, { followupImage: IMAGE_METADATA });

    const claim = await service.claimSend({
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      imageSha256: 'abc123'
    });
    assert.equal(claim.claimed, true);
    assert.ok(claim.claimToken);
    assert.equal(claim.row.status, 'sending');
    assert.equal(Number(claim.row.attempt_count), 1);

    // 同一候选人在 sending 未超时时不可重复认领
    const second = await service.claimSend({
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      imageSha256: 'abc123'
    });
    assert.equal(second.claimed, false);
    assert.equal(second.reason, 'sending');
  });
});

test('FollowupImageService markSent finalizes the claim and blocks duplicates on SQLite', async () => {
  await withService(async ({ pool, service }) => {
    await seedJob(pool, { followupImage: IMAGE_METADATA });

    const claim = await service.claimSend({ jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-1' });
    const marked = await service.markSent({
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      claimToken: claim.claimToken,
      resultPayload: { sent: true, verified: true }
    });
    assert.equal(marked.ok, true);
    assert.equal(marked.row.status, 'sent');
    assert.ok(marked.row.sent_at);
    assert.deepEqual(JSON.parse(marked.row.result_payload), { sent: true, verified: true });

    // sent 终态不可重新认领(每人只发一次)
    const again = await service.claimSend({ jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-1' });
    assert.equal(again.claimed, false);
    assert.equal(again.reason, 'sent');
  });
});

test('FollowupImageService markFailed allows reclaim on SQLite', async () => {
  await withService(async ({ pool, service }) => {
    await seedJob(pool, { followupImage: IMAGE_METADATA });

    const claim = await service.claimSend({ jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-1' });
    const marked = await service.markFailed({
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      claimToken: claim.claimToken,
      lastError: 'send_timeout'
    });
    assert.equal(marked.ok, true);
    assert.equal(marked.row.status, 'failed');
    assert.equal(marked.row.last_error, 'send_timeout');

    // failed 可重抢,attempt_count 累加
    const retry = await service.claimSend({ jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-1' });
    assert.equal(retry.claimed, true);
    assert.equal(Number(retry.row.attempt_count), 2);
  });
});

test('FollowupImageService markUnknownAfterClick is terminal on SQLite', async () => {
  await withService(async ({ pool, service }) => {
    await seedJob(pool, { followupImage: IMAGE_METADATA });

    const claim = await service.claimSend({ jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-1' });
    const marked = await service.markUnknownAfterClick({
      jobKey: 'boss:job-a',
      bossEncryptGeekId: 'geek-1',
      claimToken: claim.claimToken,
      lastError: 'clicked_but_unverified'
    });
    assert.equal(marked.ok, true);
    assert.equal(marked.row.status, 'unknown_after_click');

    const again = await service.claimSend({ jobKey: 'boss:job-a', bossEncryptGeekId: 'geek-1' });
    assert.equal(again.claimed, false);
    assert.equal(again.reason, 'unknown_after_click');
  });
});

test('FollowupImageService 按 BOSS 账号隔离图片配置与发送台账', async () => {
  await withService(async ({ pool, service }) => {
    // 账号1(默认)与账号2 各有同 job_key 的岗位,但配置不同的跟进图
    await pool.query("insert into boss_accounts (id, display_name) values (2, '账号二')");
    await seedJob(pool, {
      jobKey: 'boss:shared', bossEncryptJobId: 'shared-1',
      followupImage: { ...IMAGE_METADATA, sha256: 'acc1' }
    });
    await pool.query(
      `insert into jobs (boss_account_id, job_key, boss_encrypt_job_id, job_name, followup_image)
       values (2, 'boss:shared', 'shared-1', '账号二岗位', $1)`,
      [JSON.stringify({ ...IMAGE_METADATA, sha256: 'acc2' })]
    );

    // 同 job_key 按账号取到各自的图片配置(followup-loop 凭 run 归属账号传入 bossAccountId)
    const img1 = await service.getImageForJobKey('boss:shared', { bossAccountId: 1 });
    const img2 = await service.getImageForJobKey('boss:shared', { bossAccountId: 2 });
    assert.equal(img1.sha256, 'acc1');
    assert.equal(img2.sha256, 'acc2');

    // 账号1对 geek-x 发图占位并 markSent(账号内幂等终态)
    const c1 = await service.claimSend({ jobKey: 'boss:shared', bossEncryptGeekId: 'geek-x', bossAccountId: 1 });
    assert.equal(c1.claimed, true);
    await service.markSent({
      jobKey: 'boss:shared', bossEncryptGeekId: 'geek-x',
      claimToken: c1.claimToken, resultPayload: { sent: true, verified: true }, bossAccountId: 1
    });

    // 账号2同 job_key 同候选人仍可独立认领(唯一键含 boss_account_id,不被账号1终态串号挡住)
    const c2 = await service.claimSend({ jobKey: 'boss:shared', bossEncryptGeekId: 'geek-x', bossAccountId: 2 });
    assert.equal(c2.claimed, true, '账号2不应被账号1的发送台账挡住');

    // 账号1自己再认领被自己的终态挡住(账号内"每人只发一次"仍生效)
    const c1again = await service.claimSend({ jobKey: 'boss:shared', bossEncryptGeekId: 'geek-x', bossAccountId: 1 });
    assert.equal(c1again.claimed, false);
    assert.equal(c1again.reason, 'sent');

    // 台账两账号各一行,互不串
    const rows = await pool.query(
      "select boss_account_id from followup_image_sends where job_key='boss:shared' and boss_encrypt_geek_id='geek-x' order by boss_account_id"
    );
    assert.deepEqual(rows.rows.map((r) => Number(r.boss_account_id)), [1, 2]);
  });
});

test('JobService followup image accessors return parsed objects on SQLite', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const jobs = new JobService({ pool });
  try {
    await seedJob(pool);

    const saved = await jobs.setFollowupImage('job-a', IMAGE_METADATA);
    assert.ok(saved);
    assert.equal(typeof saved.followup_image, 'object');
    assert.equal(saved.followup_image.storedPath, 'job-a/followup.png');

    const loaded = await jobs.getFollowupImage('job-a');
    assert.equal(typeof loaded.followup_image, 'object');
    assert.equal(loaded.followup_image.mimeType, 'image/png');

    const cleared = await jobs.clearFollowupImage('job-a');
    assert.equal(cleared.followup_image, null);
  } finally {
    await pool.end();
  }
});
