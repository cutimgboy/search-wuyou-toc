#!/usr/bin/env node
const fs = require('node:fs/promises');
const fsSync = require('node:fs');
const path = require('node:path');
const OSS = require('ali-oss');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_RELEASE_DIR = path.join(REPO_ROOT, 'release', 'toc');
const DEFAULT_REGION = 'cn-beijing';
const DEFAULT_ENDPOINT = 'oss-cn-beijing.aliyuncs.com';
const DEFAULT_BUCKET = 'aihr-storage-br';

function readEnv(env, ...keys) {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function stripSlashes(value) {
  return String(value || '').replace(/^\/+|\/+$/g, '');
}

function loadPublishEnv({ env = process.env, envFilePath = path.join(REPO_ROOT, '.env.oss') } = {}) {
  return {
    ...loadEnvFile(envFilePath),
    ...env
  };
}

function loadEnvFile(filePath) {
  if (!filePath || !fsSync.existsSync(filePath)) {
    return {};
  }

  const values = {};
  const content = fsSync.readFileSync(filePath, 'utf8');
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const normalizedLine = line.startsWith('export ') ? line.slice(7) : line;
    const separatorIndex = normalizedLine.indexOf('=');
    if (separatorIndex <= 0) continue;

    const key = normalizedLine.slice(0, separatorIndex).trim();
    const rawValue = normalizedLine.slice(separatorIndex + 1).trim();
    values[key] = stripQuotes(rawValue);
  }

  return values;
}

function stripQuotes(value) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }
  return value;
}

function requireEnv(name, value) {
  if (!value) {
    throw new Error(`${name} is required`);
  }
  return value;
}

async function walkFiles(dir) {
  const entries = await fs.readdir(dir, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (/unpacked$/i.test(entry.name)) continue;
      files.push(...await walkFiles(fullPath));
      continue;
    }
    if (isReleaseArtifact(entry.name)) files.push(fullPath);
  }
  return files;
}

function isReleaseArtifact(name) {
  return /(^latest.*\.ya?ml$|\.(exe|dmg|zip|AppImage|blockmap|deb|rpm)$)/i.test(name);
}

function redact(value) {
  if (!value) return '';
  return String(value).replace(/([^:/?#]{4})[^/]*(@?)/g, '$1***$2');
}

function buildObjectKey({ prefix, releaseDir, filePath }) {
  const rel = path.relative(releaseDir, filePath).split(path.sep).join('/');
  return [prefix, rel].filter(Boolean).join('/');
}

async function uploadReleaseArtifact({ client, objectKey, filePath, objectAcl = '' }) {
  await client.put(objectKey, filePath);
  if (objectAcl) {
    await client.putACL(objectKey, objectAcl);
  }
}

async function main() {
  const env = loadPublishEnv();
  const releaseDir = path.resolve(readEnv(env, 'TOC_RELEASE_DIR') || DEFAULT_RELEASE_DIR);
  const channel = readEnv(env, 'UPDATE_CHANNEL') || 'stable';
  const region = readEnv(env, 'OSS_REGION', 'ALIYUN_OSS_REGION') || DEFAULT_REGION;
  const endpoint = readEnv(env, 'OSS_ENDPOINT', 'ALIYUN_OSS_ENDPOINT') || DEFAULT_ENDPOINT;
  const bucket = readEnv(env, 'OSS_BUCKET', 'ALIYUN_OSS_BUCKET') || DEFAULT_BUCKET;
  const prefix = stripSlashes(readEnv(env, 'OSS_PREFIX', 'ALIYUN_OSS_PREFIX', 'TOC_OSS_PREFIX') || `search-boss-toc/${channel}`);
  const accessKeyId = requireEnv('OSS_ACCESS_KEY_ID', readEnv(env, 'OSS_ACCESS_KEY_ID', 'ALIYUN_OSS_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_ID'));
  const accessKeySecret = requireEnv('OSS_ACCESS_KEY_SECRET', readEnv(env, 'OSS_ACCESS_KEY_SECRET', 'ALIYUN_OSS_ACCESS_KEY_SECRET', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET'));
  const stsToken = readEnv(env, 'OSS_SESSION_TOKEN', 'ALIYUN_OSS_SESSION_TOKEN', 'ALIBABA_CLOUD_SECURITY_TOKEN');
  const objectAcl = readEnv(env, 'OSS_OBJECT_ACL', 'ALIYUN_OSS_OBJECT_ACL');
  const dryRun = process.argv.includes('--dry-run');

  const files = await walkFiles(releaseDir);
  const metadata = files.filter((file) => /^latest.*\.ya?ml$/i.test(path.basename(file)));
  if (!metadata.length) {
    throw new Error(`No latest*.yml metadata found in ${releaseDir}; build Electron update metadata before publishing.`);
  }
  if (!files.length) {
    throw new Error(`No release artifacts found in ${releaseDir}`);
  }

  const client = new OSS({
    region,
    endpoint,
    bucket,
    accessKeyId,
    accessKeySecret,
    stsToken: stsToken || undefined
  });

  console.log(`[toc-publish-oss] bucket=${bucket} prefix=${prefix} files=${files.length}`);
  for (const filePath of files) {
    const objectKey = buildObjectKey({ prefix, releaseDir, filePath });
    if (dryRun) {
      console.log(`[dry-run] ${path.relative(releaseDir, filePath)} -> oss://${bucket}/${objectKey}`);
      continue;
    }
    await uploadReleaseArtifact({ client, objectKey, filePath, objectAcl });
    console.log(`[uploaded] ${path.relative(releaseDir, filePath)} -> oss://${bucket}/${objectKey}`);
  }

  const publicBase = readEnv(env, 'TOC_UPDATE_BASE_URL')
    || `https://${bucket}.${endpoint}/${prefix}`;
  console.log(`[toc-publish-oss] update feed base: ${redact(publicBase)}`);
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`[toc-publish-oss] ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  isReleaseArtifact,
  buildObjectKey,
  walkFiles,
  loadPublishEnv,
  uploadReleaseArtifact,
};
