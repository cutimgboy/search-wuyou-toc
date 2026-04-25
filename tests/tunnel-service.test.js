'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const WebSocket = require('ws');

const { TunnelService, formatPac, parseBypassHosts, DEFAULT_BYPASS_HOSTS } = require('../src/services/tunnel-service');
const { TunnelServer } = require('../src/services/tunnel-server');

// ---- Lightweight mock pool (just enough SQL to exercise the service) ----
function createMockPool({ tunnels = [], browserInstances = [] } = {}) {
  const tState = tunnels.map((r) => ({ ...r }));
  const biState = browserInstances.map((r) => ({ ...r }));
  let nextTunnelId = (tState.reduce((m, r) => Math.max(m, Number(r.id) || 0), 0) || 0) + 1;

  function findTunnel(id) {
    return tState.find((r) => String(r.id) === String(id));
  }
  function findTunnelByToken(token) {
    return tState.find((r) => r.token === token);
  }
  function findBi(id) {
    return biState.find((r) => String(r.id) === String(id));
  }

  return {
    _tunnels: tState,
    _browserInstances: biState,
    async query(sql, params = []) {
      const s = sql.trim();

      // ---- SELECT ----
      if (/^select id, enabled from tunnels where token = \$1/.test(s)) {
        const row = findTunnelByToken(params[0]);
        return { rows: row ? [{ id: row.id, enabled: !!row.enabled }] : [] };
      }
      if (/^select id, local_port from tunnels where enabled = true/.test(s)) {
        return { rows: tState.filter((r) => r.enabled).map((r) => ({ id: r.id, local_port: r.local_port })) };
      }
      if (/^select local_port from tunnels where local_port is not null/.test(s)) {
        return { rows: tState.filter((r) => r.local_port).map((r) => ({ local_port: r.local_port })) };
      }
      if (/^select local_port from tunnels where id = \$1/.test(s)) {
        const row = findTunnel(params[0]);
        return { rows: row ? [{ local_port: row.local_port }] : [] };
      }
      if (/from tunnels t/i.test(s) && /where t\.id = \$1/i.test(s)) {
        const row = findTunnel(params[0]);
        if (!row) return { rows: [] };
        const bound = biState.filter((b) => String(b.tunnel_id) === String(row.id)).length;
        return { rows: [{ ...row, department_name: null, bound_browser_count: bound }] };
      }
      if (/from tunnels t/i.test(s)) {
        return {
          rows: tState.map((r) => ({
            ...r,
            department_name: null,
            bound_browser_count: biState.filter((b) => String(b.tunnel_id) === String(r.id)).length
          }))
        };
      }
      if (/^select \* from tunnels where token = \$1/.test(s)) {
        const row = findTunnelByToken(params[0]);
        return { rows: row ? [row] : [] };
      }
      if (/from browser_instances bi\s+join tunnels t on t\.id = bi\.tunnel_id/i.test(s)) {
        const bi = findBi(params[0]);
        if (!bi) return { rows: [] };
        const t = findTunnel(bi.tunnel_id);
        if (!t || !t.enabled) return { rows: [] };
        return { rows: [t] };
      }

      // ---- INSERT tunnels ----
      if (/^insert into tunnels/.test(s)) {
        const [department_id, name, token, bypass_hosts] = params;
        const row = {
          id: nextTunnelId++,
          department_id,
          name,
          token,
          bypass_hosts,
          local_port: null,
          status: 'offline',
          last_seen_at: null,
          egress_ip: null,
          enabled: false
        };
        tState.push(row);
        return { rows: [row] };
      }

      // ---- UPDATE tunnels ----
      if (/^update tunnels set/i.test(s)) {
        const id = params[0];
        const row = findTunnel(id);
        if (!row) return { rows: [] };
        if (/set enabled = true/i.test(s)) row.enabled = true;
        if (/set enabled = false/i.test(s)) row.enabled = false;
        if (/set status=\$2/i.test(s) || /set status = \$2/i.test(s)) row.status = params[1];
        if (/egress_ip=\$3/i.test(s) && params[2]) row.egress_ip = params[2];
        if (/local_port=\$2/i.test(s)) row.local_port = params[1];
        if (/set token = \$2/i.test(s)) row.token = params[1];
        if (/set bypass_hosts = \$2/i.test(s)) row.bypass_hosts = params[1];
        // generic updateTunnel using set list
        if (/name = \$\d+/i.test(s)) {
          const nameIdx = s.match(/name = \$(\d+)/)[1];
          row.name = params[Number(nameIdx) - 1];
        }
        return { rows: [row] };
      }

      // ---- DELETE tunnels ----
      if (/^delete from tunnels where id = \$1/i.test(s)) {
        const idx = tState.findIndex((r) => String(r.id) === String(params[0]));
        if (idx >= 0) tState.splice(idx, 1);
        return { rows: [] };
      }

      return { rows: [] };
    }
  };
}

// ---- pure helpers ----

test('parseBypassHosts handles arrays, csv and defaults', () => {
  assert.deepEqual(parseBypassHosts(null), DEFAULT_BYPASS_HOSTS);
  assert.deepEqual(parseBypassHosts(['a.com', 'b.com']), ['a.com', 'b.com']);
  assert.deepEqual(parseBypassHosts('a.com,b.com,  c.com'), ['a.com', 'b.com', 'c.com']);
});

test('formatPac emits SOCKS5 proxy clause for listed hosts', () => {
  const pac = formatPac(['*.zhipin.com', 'zhipin.com'], '127.0.0.1', 18100);
  assert.match(pac, /function FindProxyForURL/);
  assert.match(pac, /SOCKS5 127\.0\.0\.1:18100/);
  assert.match(pac, /shExpMatch\(host, "\*\.zhipin\.com"\)/);
  assert.match(pac, /return "DIRECT"/);
});

// ---- service lifecycle ----

// Tests bind real SOCKS5 listeners; pick an uncommon range so we don't collide
// with a running dev server that may hold the default 18100-18199 pool.
const TEST_PORT_RANGE = { min: 38100, max: 38199 };

test('TunnelService create / enable / disable updates the tunnels table', async () => {
  const pool = createMockPool();
  const svc = new TunnelService({ pool, logger: { log() {}, warn() {} }, portRange: TEST_PORT_RANGE });

  const tunnel = await svc.createTunnel({ departmentId: 1, name: '总部出口' });
  assert.ok(tunnel.id);
  assert.ok(tunnel.token);
  assert.equal(tunnel.enabled, false);

  const enabled = await svc.enableTunnel(tunnel.id);
  assert.equal(enabled.enabled, true);
  assert.ok(enabled.localPort >= TEST_PORT_RANGE.min && enabled.localPort <= TEST_PORT_RANGE.max);

  const disabled = await svc.disableTunnel(tunnel.id);
  assert.equal(disabled.enabled, false);

  svc.shutdown();
});

test('TunnelService setBypassHosts persists and shapes PAC for bound browser', async () => {
  const pool = createMockPool({
    browserInstances: [{ id: 100, tunnel_id: null }]
  });
  const svc = new TunnelService({ pool, logger: { log() {}, warn() {} }, portRange: TEST_PORT_RANGE });

  const tunnel = await svc.createTunnel({ departmentId: 1, name: 'office' });
  await svc.enableTunnel(tunnel.id);
  await svc.setBypassHosts(tunnel.id, ['example.com']);

  // Bind the browser instance to the tunnel in the mock pool
  pool._browserInstances[0].tunnel_id = tunnel.id;

  const pac = await svc.getPacForBrowserInstance(100);
  assert.ok(pac);
  assert.match(pac, /example\.com/);
  svc.shutdown();
});

// ---- end-to-end SOCKS5 -> tunnel -> target ----

async function getFreePort() {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(() => resolve(port));
    });
  });
}

test('end-to-end: browser-bound SOCKS5 is proxied through WS tunnel to target', async () => {
  const targetPort = await getFreePort();
  const target = net.createServer((socket) => {
    socket.on('data', () => {
      socket.write('hello from target');
      socket.end();
    });
  });
  await new Promise((r) => target.listen(targetPort, '127.0.0.1', r));

  const pool = createMockPool({
    tunnels: [{
      id: 42, name: 'test', department_id: 1, token: 'testtoken',
      local_port: null, status: 'offline', bypass_hosts: null, enabled: true
    }],
    browserInstances: [{ id: 500, tunnel_id: 42 }]
  });

  const svc = new TunnelService({ pool, logger: { log() {}, warn() {} }, portRange: TEST_PORT_RANGE });
  const httpServer = http.createServer();
  svc.attachTo(httpServer);
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const { port: wsPort } = httpServer.address();

  await svc.reconcile();
  const tunnel = await svc.getTunnel(42);
  assert.ok(tunnel.localPort);

  // Emulate the user-side tunnel client
  const ws = new WebSocket(`ws://127.0.0.1:${wsPort}/tunnel/ws?token=testtoken`);
  await once(ws, 'open');

  const clientStreams = new Map();
  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!Buffer.isBuffer(data)) data = Buffer.from(data);
      const streamId = data.readUInt32BE(0);
      const payload = data.slice(4);
      const s = clientStreams.get(streamId);
      if (s) s.write(payload);
      return;
    }
    const msg = JSON.parse(data.toString('utf8'));
    if (msg.type === 'open') {
      const sock = net.connect({ host: msg.host, port: msg.port }, () => {
        ws.send(JSON.stringify({ type: 'open_ack', streamId: msg.streamId, ok: true }));
      });
      clientStreams.set(msg.streamId, sock);
      sock.on('data', (chunk) => {
        const header = Buffer.alloc(4);
        header.writeUInt32BE(msg.streamId, 0);
        ws.send(Buffer.concat([header, chunk]));
      });
      sock.on('close', () => {
        clientStreams.delete(msg.streamId);
        ws.send(JSON.stringify({ type: 'close', streamId: msg.streamId }));
      });
      sock.on('error', () => {});
    } else if (msg.type === 'close') {
      const s = clientStreams.get(msg.streamId);
      if (s) s.destroy();
      clientStreams.delete(msg.streamId);
    }
  });

  await new Promise((r) => setTimeout(r, 80));

  const socks = net.connect({ host: '127.0.0.1', port: tunnel.localPort });
  const response = await new Promise((resolve, reject) => {
    const received = [];
    let stage = 'greet';
    socks.on('error', reject);
    socks.on('connect', () => {
      socks.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socks.on('data', (chunk) => {
      if (stage === 'greet') {
        assert.equal(chunk[0], 0x05);
        assert.equal(chunk[1], 0x00);
        stage = 'reply';
        const hostBuf = Buffer.from('127.0.0.1'.split('.').map(Number));
        const req = Buffer.concat([
          Buffer.from([0x05, 0x01, 0x00, 0x01]),
          hostBuf,
          Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff])
        ]);
        socks.write(req);
        return;
      }
      if (stage === 'reply') {
        if (chunk.length < 10) { received.push(chunk); return; }
        stage = 'data';
        const payload = chunk.slice(10);
        if (payload.length) received.push(payload);
        socks.write('ping');
        return;
      }
      received.push(chunk);
    });
    socks.on('close', () => resolve(Buffer.concat(received).toString('utf8')));
  });
  assert.equal(response, 'hello from target');

  try { ws.close(); } catch {}
  await new Promise((r) => target.close(r));
  await new Promise((r) => httpServer.close(r));
  svc.shutdown();
});

test('TunnelServer rejects unauthorized tokens', async () => {
  const server = new TunnelServer({
    authenticate: async ({ token }) => token === 'ok' ? { tunnelId: '1' } : null,
    logger: { log() {}, warn() {} }
  });
  const httpServer = http.createServer();
  server.attachTo(httpServer);
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const { port } = httpServer.address();

  const ws = new WebSocket(`ws://127.0.0.1:${port}/tunnel/ws?token=wrong`);
  const result = await new Promise((resolve) => {
    ws.on('open', () => resolve('open'));
    ws.on('error', () => resolve('error'));
    ws.on('unexpected-response', (_req, res) => resolve(res.statusCode));
  });
  assert.notEqual(result, 'open');
  try { ws.close(); } catch {}
  server.closeAll();
  await new Promise((r) => httpServer.close(r));
});

test('TunnelConnection close rejects pending streams without uncaught stream errors', async () => {
  const { EventEmitter } = require('node:events');
  const { TunnelConnection } = require('../src/services/tunnel-server');

  class FakeWebSocket extends EventEmitter {
    constructor() {
      super();
      this.readyState = WebSocket.OPEN;
    }

    send() {}
    ping() {}
    close() {
      this.readyState = WebSocket.CLOSED;
    }
  }

  const connection = new TunnelConnection({
    ws: new FakeWebSocket(),
    tokenContext: { tunnelId: 'test' },
    logger: { log() {}, warn() {} }
  });

  const pending = connection.openStream({ host: 'example.com', port: 443 });
  connection.close();

  await assert.rejects(pending, /closed_by_server/);
  await new Promise((resolve) => setImmediate(resolve));
});
