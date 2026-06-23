const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const crypto = require('node:crypto');

const DEFAULT_REGION = 'cn-beijing';
const DEFAULT_ENDPOINT = 'oss-cn-beijing.aliyuncs.com';
const DEFAULT_BUCKET = 'aihr-storage-br';
const DEFAULT_PREFIX = 'search-boss-toc/stable';
const DEFAULT_EXPIRES_SECONDS = 1800;

function readEnv(env, ...keys) {
  for (const key of keys) {
    const value = env[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return '';
}

function readBooleanEnv(env, key, defaultValue = false) {
  const value = readEnv(env, key);
  if (!value) return defaultValue;
  return /^(1|true|yes|on)$/i.test(value);
}

function stripSlashes(value) {
  return String(value || '').replace(/^\/+|\/+$/g, '');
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

function loadBakedDefaults(filePath = path.join(__dirname, 'oss-update-defaults.generated.js')) {
  if (!filePath || !fs.existsSync(filePath)) return {};
  const resolved = require.resolve(filePath);
  delete require.cache[resolved];
  const values = require(resolved);
  if (!values || typeof values !== 'object' || Array.isArray(values)) return {};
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

function resolveOssUpdateFeedConfig({
  env = process.env,
  repoRoot = path.resolve(__dirname, '..', '..'),
  cwd = process.cwd(),
  defaultsFilePath = path.join(__dirname, 'oss-update-defaults.generated.js')
} = {}) {
  const explicitEnvFile = readEnv(env, 'TOC_UPDATE_OSS_ENV_FILE');
  const mergedEnv = {
    ...loadBakedDefaults(defaultsFilePath),
    ...loadEnvFile(path.join(repoRoot, '.env.oss')),
    ...loadEnvFile(path.join(cwd, '.env.oss')),
    ...loadEnvFile(explicitEnvFile),
    ...env
  };
  const enabled = readBooleanEnv(mergedEnv, 'TOC_UPDATE_SIGNING_PROXY_ENABLED') || readBooleanEnv(mergedEnv, 'TOC_PRIVATE_OSS_UPDATE_ENABLED');
  const accessKeyId = readEnv(mergedEnv, 'OSS_ACCESS_KEY_ID', 'ALIYUN_OSS_ACCESS_KEY_ID', 'ALIBABA_CLOUD_ACCESS_KEY_ID');
  const accessKeySecret = readEnv(mergedEnv, 'OSS_ACCESS_KEY_SECRET', 'ALIYUN_OSS_ACCESS_KEY_SECRET', 'ALIBABA_CLOUD_ACCESS_KEY_SECRET');
  return {
    enabled: enabled && Boolean(accessKeyId && accessKeySecret),
    region: readEnv(mergedEnv, 'OSS_REGION', 'ALIYUN_OSS_REGION') || DEFAULT_REGION,
    endpoint: readEnv(mergedEnv, 'OSS_ENDPOINT', 'ALIYUN_OSS_ENDPOINT') || DEFAULT_ENDPOINT,
    bucket: readEnv(mergedEnv, 'OSS_BUCKET', 'ALIYUN_OSS_BUCKET') || DEFAULT_BUCKET,
    prefix: stripSlashes(readEnv(mergedEnv, 'OSS_PREFIX', 'ALIYUN_OSS_PREFIX', 'TOC_OSS_PREFIX') || DEFAULT_PREFIX),
    accessKeyId,
    accessKeySecret,
    stsToken: readEnv(mergedEnv, 'OSS_SESSION_TOKEN', 'ALIYUN_OSS_SESSION_TOKEN', 'ALIBABA_CLOUD_SECURITY_TOKEN'),
    expires: Number(readEnv(mergedEnv, 'TOC_UPDATE_SIGNED_URL_EXPIRES_SECONDS', 'OSS_SIGNED_URL_EXPIRES')) || DEFAULT_EXPIRES_SECONDS
  };
}

function createOssClient(config) {
  const OSS = require('ali-oss');
  return new OSS({
    region: config.region,
    endpoint: config.endpoint,
    bucket: config.bucket,
    accessKeyId: config.accessKeyId,
    accessKeySecret: config.accessKeySecret,
    stsToken: config.stsToken || undefined,
    secure: true
  });
}

function buildObjectKey(prefix, name) {
  return [stripSlashes(prefix), stripSlashes(name)].filter(Boolean).join('/');
}

function isManifestName(name) {
  return /^latest(?:-[A-Za-z0-9_.-]+)?\.ya?ml$/.test(name);
}

function normalizeManifestContent(content) {
  if (Buffer.isBuffer(content)) return content.toString('utf8');
  return String(content || '');
}

function readOssContent(result) {
  if (result && Object.prototype.hasOwnProperty.call(result, 'content')) {
    return normalizeManifestContent(result.content);
  }
  return normalizeManifestContent(result);
}

function parseYamlScalar(rawValue) {
  const trimmed = String(rawValue || '').trim();
  const quote = (trimmed.startsWith('"') && trimmed.endsWith('"')) || (trimmed.startsWith("'") && trimmed.endsWith("'"))
    ? trimmed[0]
    : '';
  const value = quote ? trimmed.slice(1, -1) : trimmed;
  return { value, quote };
}

function shouldSignManifestValue(value) {
  if (!value || /^https?:\/\//i.test(value)) return false;
  return /\.(zip|dmg|exe|AppImage|blockmap|deb|rpm)$/i.test(value);
}

function rewriteUpdateManifestUrls({ manifest, prefix, signObject }) {
  return String(manifest || '').replace(/^(\s*(?:-\s*)?(?:url|path):\s*)([^\r\n]+)$/gm, (line, keyPrefix, rawValue) => {
    const { value, quote } = parseYamlScalar(rawValue);
    if (!shouldSignManifestValue(value)) return line;

    const signedUrl = signObject(buildObjectKey(prefix, value));
    return `${keyPrefix}${quote}${signedUrl}${quote}`;
  });
}

async function startOssUpdateFeedServer(options = {}) {
  const host = options.host || '127.0.0.1';
  const port = Number(options.port || 0);
  const prefix = stripSlashes(options.prefix || DEFAULT_PREFIX);
  const expires = Number(options.expires) || DEFAULT_EXPIRES_SECONDS;
  const token = options.token || crypto.randomBytes(18).toString('hex');
  const client = options.client || createOssClient(options);

  const server = http.createServer(async (req, res) => {
    try {
      if (req.method !== 'GET') {
        sendText(res, 405, 'method not allowed');
        return;
      }
      const requestUrl = new URL(req.url || '/', `http://${host}`);
      const parts = requestUrl.pathname.split('/').filter(Boolean);
      if (parts.length !== 2 || parts[0] !== token || !isManifestName(parts[1])) {
        sendText(res, 404, 'not found');
        return;
      }

      const manifestObjectKey = buildObjectKey(prefix, parts[1]);
      const manifestResult = await client.get(manifestObjectKey);
      const manifest = readOssContent(manifestResult);
      const rewritten = rewriteUpdateManifestUrls({
        manifest,
        prefix,
        signObject: (objectKey) => client.signatureUrl(objectKey, {
          expires,
          method: 'GET'
        })
      });

      res.writeHead(200, {
        'Content-Type': 'text/yaml; charset=utf-8',
        'Cache-Control': 'no-store'
      });
      res.end(rewritten);
    } catch (error) {
      sendText(res, 502, error.message || 'update feed proxy failed');
    }
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, resolve);
  });

  const address = server.address();
  return {
    url: `http://${host}:${address.port}/${token}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

function sendText(res, statusCode, message) {
  res.writeHead(statusCode, {
    'Content-Type': 'text/plain; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(message);
}

module.exports = {
  resolveOssUpdateFeedConfig,
  rewriteUpdateManifestUrls,
  startOssUpdateFeedServer,
  loadBakedDefaults
};
