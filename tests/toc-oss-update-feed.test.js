const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  resolveOssUpdateFeedConfig,
  rewriteUpdateManifestUrls,
  startOssUpdateFeedServer
} = require('../src/toc-app/oss-update-feed');

test('OSS update feed rewrites Electron metadata artifact URLs to signed URLs', () => {
  const manifest = [
    'version: 1.0.2',
    'files:',
    '  - url: 寻源助手-1.0.2-mac-arm64.zip',
    '    sha512: abc',
    'path: 寻源助手-1.0.2-mac-arm64.zip',
    'releaseDate: 2026-06-22T00:00:00.000Z'
  ].join('\n');

  const rewritten = rewriteUpdateManifestUrls({
    manifest,
    prefix: 'search-boss-toc/stable',
    signObject: (objectKey) => `https://signed.example/${encodeURIComponent(objectKey)}`
  });

  assert.match(rewritten, /url: https:\/\/signed\.example\/search-boss-toc%2Fstable%2F/);
  assert.match(rewritten, /path: https:\/\/signed\.example\/search-boss-toc%2Fstable%2F/);
  assert.doesNotMatch(rewritten, /url: 寻源助手/);
});

test('OSS update feed config can load local cwd env file for packaged smoke tests', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toc-update-feed-env-'));
  const previousCwd = process.cwd();
  fs.writeFileSync(path.join(tmpDir, '.env.oss'), [
    'TOC_UPDATE_SIGNING_PROXY_ENABLED=true',
    'OSS_ACCESS_KEY_ID=file-id',
    'OSS_ACCESS_KEY_SECRET=file-secret',
    'OSS_PREFIX=search-boss-toc/stable'
  ].join('\n'));

  try {
    process.chdir(tmpDir);
    const config = resolveOssUpdateFeedConfig({ env: {}, repoRoot: '/missing/repo-root' });
    assert.equal(config.enabled, true);
    assert.equal(config.accessKeyId, 'file-id');
    assert.equal(config.prefix, 'search-boss-toc/stable');
  } finally {
    process.chdir(previousCwd);
  }
});

test('OSS update feed config can load program-baked private OSS defaults', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'toc-update-feed-defaults-'));
  const defaultsFilePath = path.join(tmpDir, 'oss-update-defaults.generated.js');
  fs.writeFileSync(defaultsFilePath, [
    'module.exports = {',
    "  TOC_UPDATE_SIGNING_PROXY_ENABLED: 'true',",
    "  OSS_ACCESS_KEY_ID: 'baked-id',",
    "  OSS_ACCESS_KEY_SECRET: 'baked-secret',",
    "  OSS_PREFIX: 'search-boss-toc/stable'",
    '};'
  ].join('\n'));

  const config = resolveOssUpdateFeedConfig({
    env: {},
    repoRoot: '/missing/repo-root',
    cwd: '/missing/cwd',
    defaultsFilePath
  });

  assert.equal(config.enabled, true);
  assert.equal(config.accessKeyId, 'baked-id');
  assert.equal(config.prefix, 'search-boss-toc/stable');
});

test('OSS update feed server serves private metadata with signed artifact URLs', async () => {
  const requested = [];
  const client = {
    async get(objectKey) {
      requested.push(['get', objectKey]);
      return {
        content: Buffer.from([
          'version: 1.0.2',
          'files:',
          '  - url: 寻源助手-1.0.2-mac-arm64.zip',
          '    sha512: abc',
          'path: 寻源助手-1.0.2-mac-arm64.zip'
        ].join('\n'))
      };
    },
    signatureUrl(objectKey, options) {
      requested.push(['sign', objectKey, options.expires]);
      return `https://signed.example/${encodeURIComponent(objectKey)}?expires=${options.expires}`;
    }
  };

  const server = await startOssUpdateFeedServer({
    client,
    prefix: 'search-boss-toc/stable',
    expires: 1800,
    token: 'feed-token'
  });

  try {
    const response = await fetch(`${server.url}/latest-mac.yml`);
    const body = await response.text();

    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), 'text/yaml; charset=utf-8');
    assert.match(body, /https:\/\/signed\.example\/search-boss-toc%2Fstable%2F/);
    assert.deepEqual(requested[0], ['get', 'search-boss-toc/stable/latest-mac.yml']);
    assert.ok(requested.some((entry) => entry[0] === 'sign' && entry[1] === 'search-boss-toc/stable/寻源助手-1.0.2-mac-arm64.zip' && entry[2] === 1800));
  } finally {
    await server.close();
  }
});
