const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const request = require('supertest');

const { createApp } = require('../src/app');

const publicDir = path.resolve(__dirname, '..', 'public');

function readPublic(file) {
  return fs.readFileSync(path.join(publicDir, file), 'utf8');
}

test('login navigation keeps the nginx proxy prefix by using relative targets', () => {
  const app = readPublic('app.js');
  const login = readPublic('login.html');
  const setup = readPublic('setup.html');

  assert.doesNotMatch(app, /window\.location\.href\s*=\s*['"]\/login\.html['"]/);
  assert.match(app, /window\.location\.href\s*=\s*['"]login\.html['"]/);

  assert.doesNotMatch(login, /window\.location\.href\s*=\s*['"]\/['"]/);
  assert.match(login, /window\.location\.href\s*=\s*['"]\.\/['"]/);

  assert.doesNotMatch(setup, /window\.location\.href\s*=\s*['"]\/login\.html['"]/);
  assert.match(setup, /window\.location\.href\s*=\s*['"]login\.html['"]/);
});

test('public entry pages avoid root-absolute assets and login API calls', () => {
  for (const file of ['index.html', 'login.html', 'setup.html']) {
    const html = readPublic(file);
    assert.doesNotMatch(html, /href=["']\/styles\.css["']/, `${file} should load styles relative to the current mount path`);
  }

  const login = readPublic('login.html');
  assert.match(login, /function apiUrl\(path\)/);
  assert.doesNotMatch(login, /fetch\(['"]\/api\//);
  assert.doesNotMatch(login, /img\.src\s*=\s*['"]\/api\//);

  const setup = readPublic('setup.html');
  assert.match(setup, /function apiUrl\(path\)/);
  assert.doesNotMatch(setup, /fetch\(['"]\/api\//);
});


test('server entry redirects are relative so browser keeps nginx mount path', async () => {
  const services = {
    licenseService: {
      validate() {
        return { valid: true, customer: 'test', expiresAt: '2099-12-31T23:59:59Z' };
      },
      reload() {
        return this.validate();
      },
      getFingerprint() {
        return '0'.repeat(64);
      }
    }
  };

  const completePool = {
    query(sql) {
      if (String(sql).includes('count(*) from users')) {
        return Promise.resolve({ rows: [{ count: '1' }] });
      }
      return Promise.resolve({ rows: [] });
    }
  };
  const completeApp = createApp({ services, pool: completePool });
  const loginRedirect = await request(completeApp).get('/').redirects(0);
  assert.equal(loginRedirect.status, 302);
  assert.equal(loginRedirect.headers.location, 'login.html');

  const incompletePool = {
    query(sql) {
      if (String(sql).includes('count(*) from users')) {
        return Promise.resolve({ rows: [{ count: '0' }] });
      }
      return Promise.resolve({ rows: [] });
    }
  };
  const incompleteApp = createApp({ services, pool: incompletePool });
  const setupRedirect = await request(incompleteApp).get('/').redirects(0);
  assert.equal(setupRedirect.status, 302);
  assert.equal(setupRedirect.headers.location, 'setup.html');
});
