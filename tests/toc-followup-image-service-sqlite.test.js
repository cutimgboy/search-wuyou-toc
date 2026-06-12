const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');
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
