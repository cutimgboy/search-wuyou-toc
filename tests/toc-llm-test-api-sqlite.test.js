const test = require('node:test');
const assert = require('node:assert/strict');
const request = require('supertest');

const { createApp } = require('../src/app');
const { createSqlitePool } = require('../src/db/sqlite-pool');
const { ensureDatabaseSchema } = require('../src/db/init');

function licenseService() {
  return {
    validate: () => ({ valid: true }),
    getFingerprintInfo: () => ({ fingerprintVersion: 'test' }),
    getLicenseProof: () => 'test-proof'
  };
}

test('POST /api/toc/llm/test probes the supplied local LLM configuration', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: licenseService(),
      llmConnectivityTester: {
        async testConnection(payload) {
          calls.push(payload);
          return { ok: true, model: payload.model, latencyMs: 12 };
        }
      }
    }
  });

  try {
    const res = await request(app)
      .post('/api/toc/llm/test')
      .send({
        apiBase: 'https://llm.example.com/v1',
        apiKey: 'sk-test',
        model: 'deepseek-chat'
      })
      .expect(200);

    assert.deepEqual(res.body, { ok: true, model: 'deepseek-chat', latencyMs: 12 });
    assert.deepEqual(calls, [{
      apiBase: 'https://llm.example.com/v1',
      apiKey: 'sk-test',
      model: 'deepseek-chat'
    }]);
  } finally {
    await pool.end();
  }
});

test('TOC LLM test can use saved settings without exposing the saved API key in status', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const calls = [];
  let resetCount = 0;
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: {
      licenseService: licenseService(),
      llmConnectivityTester: {
        async testConnection(payload) {
          calls.push(payload);
          return { ok: true, model: payload.model, latencyMs: 8 };
        }
      },
      onLlmSettingsChanged: () => { resetCount += 1; }
    }
  });

  try {
    const patched = await request(app)
      .patch('/api/toc/settings')
      .send({
        llm_base_url: 'https://saved-llm.example.com/v1',
        llm_api_key: 'sk-saved',
        llm_model: 'qwen-max'
      })
      .expect(200);
    assert.equal(patched.body.settings.llm_api_key, undefined);
    assert.equal(resetCount, 1);

    const status = await request(app).get('/api/toc/status').expect(200);
    assert.equal(status.body.settings.llm_api_key, undefined);
    assert.equal(status.body.settings.llm_base_url, 'https://saved-llm.example.com/v1');

    const runtimeConfig = await pool.query(
      'select key, value from system_config where key like $1 order by key asc',
      ['llm_%']
    );
    assert.deepEqual(runtimeConfig.rows, [
      { key: 'llm_api_base', value: 'https://saved-llm.example.com/v1' },
      { key: 'llm_api_key', value: 'sk-saved' },
      { key: 'llm_model', value: 'qwen-max' }
    ]);

    await request(app)
      .post('/api/toc/llm/test')
      .send({})
      .expect(200);

    assert.deepEqual(calls, [{
      apiBase: 'https://saved-llm.example.com/v1',
      apiKey: 'sk-saved',
      model: 'qwen-max'
    }]);
  } finally {
    await pool.end();
  }
});

test('TOC LLM test requires base URL, API key, and model', async () => {
  const pool = createSqlitePool('sqlite::memory:');
  await ensureDatabaseSchema(pool);
  const app = createApp({
    pool,
    config: {
      bossCdpEndpoint: 'http://127.0.0.1:9223',
      selfUpgradeEnabled: false,
      loginSecurity: { ipRateLimitDisabled: true }
    },
    services: { licenseService: licenseService() }
  });

  try {
    const res = await request(app)
      .post('/api/toc/llm/test')
      .send({ apiBase: 'https://llm.example.com/v1', model: 'deepseek-chat' })
      .expect(400);

    assert.equal(res.body.error, 'llm_config_required');
  } finally {
    await pool.end();
  }
});
