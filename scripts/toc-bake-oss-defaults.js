#!/usr/bin/env node
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_ENV_FILE = path.join(REPO_ROOT, '.env.oss');
const DEFAULT_OUTPUT_FILE = path.join(REPO_ROOT, 'src', 'toc-app', 'oss-update-defaults.generated.js');

const SECRET_KEYS = [
  'TOC_UPDATE_SIGNING_PROXY_ENABLED',
  'TOC_PRIVATE_OSS_UPDATE_ENABLED',
  'OSS_REGION',
  'OSS_ENDPOINT',
  'OSS_BUCKET',
  'OSS_PREFIX',
  'ALIYUN_OSS_REGION',
  'ALIYUN_OSS_ENDPOINT',
  'ALIYUN_OSS_BUCKET',
  'ALIYUN_OSS_PREFIX',
  'TOC_OSS_PREFIX',
  'OSS_ACCESS_KEY_ID',
  'OSS_ACCESS_KEY_SECRET',
  'OSS_SESSION_TOKEN',
  'ALIYUN_OSS_ACCESS_KEY_ID',
  'ALIYUN_OSS_ACCESS_KEY_SECRET',
  'ALIYUN_OSS_SESSION_TOKEN',
  'ALIBABA_CLOUD_ACCESS_KEY_ID',
  'ALIBABA_CLOUD_ACCESS_KEY_SECRET',
  'ALIBABA_CLOUD_SECURITY_TOKEN',
  'TOC_UPDATE_SIGNED_URL_EXPIRES_SECONDS',
  'OSS_SIGNED_URL_EXPIRES'
];

function stripQuotes(value) {
  const trimmed = String(value || '').trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function loadEnvFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return {};

  const values = {};
  const content = fs.readFileSync(filePath, 'utf8');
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

function pickUpdateDefaults(values) {
  const picked = {};
  for (const key of SECRET_KEYS) {
    if (values[key]) picked[key] = values[key];
  }
  if (!picked.TOC_UPDATE_SIGNING_PROXY_ENABLED && !picked.TOC_PRIVATE_OSS_UPDATE_ENABLED) {
    picked.TOC_UPDATE_SIGNING_PROXY_ENABLED = 'true';
  }
  return picked;
}

function writeDefaults(outputFile, values) {
  fs.mkdirSync(path.dirname(outputFile), { recursive: true });
  fs.writeFileSync(outputFile, [
    '// Auto-generated local private OSS update defaults.',
    '// This file is intentionally git-ignored. Do not commit secrets.',
    `module.exports = ${JSON.stringify(values, null, 2)};`,
    ''
  ].join('\n'));
}

function main() {
  const envFile = path.resolve(process.env.TOC_UPDATE_OSS_ENV_FILE || DEFAULT_ENV_FILE);
  const outputFile = path.resolve(process.env.TOC_UPDATE_DEFAULTS_OUTPUT || DEFAULT_OUTPUT_FILE);

  if (!fs.existsSync(envFile)) {
    if (fs.existsSync(outputFile)) {
      console.log(`[toc-bake-oss-defaults] kept existing ${path.relative(REPO_ROOT, outputFile)}`);
      return;
    }
    console.warn(`[toc-bake-oss-defaults] ${path.relative(REPO_ROOT, envFile)} not found; private OSS update defaults not baked`);
    return;
  }

  const values = pickUpdateDefaults(loadEnvFile(envFile));
  if (!values.OSS_ACCESS_KEY_ID || !values.OSS_ACCESS_KEY_SECRET) {
    throw new Error(`${path.relative(REPO_ROOT, envFile)} must include OSS_ACCESS_KEY_ID and OSS_ACCESS_KEY_SECRET`);
  }

  writeDefaults(outputFile, values);
  console.log(`[toc-bake-oss-defaults] wrote ${path.relative(REPO_ROOT, outputFile)} with ${Object.keys(values).length} keys`);
}

if (require.main === module) {
  try {
    main();
  } catch (error) {
    console.error(`[toc-bake-oss-defaults] ${error.message}`);
    process.exitCode = 1;
  }
}

module.exports = {
  loadEnvFile,
  pickUpdateDefaults,
  writeDefaults
};
