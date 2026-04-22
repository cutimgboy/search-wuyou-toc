'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const { once } = require('node:events');
const WebSocket = require('ws');

const { TunnelService, formatPac, parseBypassHosts, DEFAULT_BYPASS_HOSTS } = require('../src/services/tunnel-service');
const { Socks5Server } = require('../src/services/socks5-server');
const { TunnelServer } = require('../src/services/tunnel-server');

// ---- Lightweight mock pool ----
function createMockPool(initial = []) {
  const rows = initial.map((r) => ({ ...r }));
  function matchWhere(where, row) {
    for (const [k, v] of Object.entries(where)) {
      if (row[k] !== v) return false;
    }
    return true;
  }
  return {
    rows,
    async query(sql, params = []) {
      sql = sql.trim();
      if (/^select/i.test(sql)) {
        // very naive parsing: detect "where id = $1" or "where tunnel_token = $1"
        if (/tunnel_token\s*=\s*\$1/.test(sql)) {
          const match = rows.find((r) => r.tunnel_token === params[0]);
          return { rows: match ? [match] : [] };
        }
        if (/where\s+tunnel_enabled\s*=\s*true/i.test(sql)) {
          return { rows: rows.filter((r) => r.tunnel_enabled).map((r) => ({ id: r.id, tunnel_local_port: r.tunnel_local_port })) };
        }
        if (/where\s+tunnel_local_port\s+is\s+not\s+null/i.test(sql)) {
          return { rows: rows.filter((r) => r.tunnel_local_port).map((r) => ({ tunnel_local_port: r.tunnel_local_port })) };
        }
        if (/where\s+id\s*=\s*\$1/.test(sql)) {
          const match = rows.find((r) => String(r.id) === String(params[0]));
          return { rows: match ? [match] : [] };
        }
        return { rows };
      }
      if (/^update/i.test(sql)) {
        const id = params[0];
        const row = rows.find((r) => String(r.id) === String(id));
        if (!row) return { rows: [] };
        if (/tunnel_enabled\s*=\s*true/i.test(sql)) row.tunnel_enabled = true;
        if (/tunnel_enabled\s*=\s*false/i.test(sql)) row.tunnel_enabled = false;
        if (/tunnel_token\s*=\s*\$2/i.test(sql) && /set\s+tunnel_token/i.test(sql)) row.tunnel_token = params[1];
        if (/set\s+tunnel_enabled\s*=\s*true,\s*tunnel_token\s*=\s*\$2/i.test(sql)) row.tunnel_token = params[1];
        if (/tunnel_local_port\s*=\s*\$2/i.test(sql)) row.tunnel_local_port = params[1];
        if (/tunnel_status\s*=\s*\$2/i.test(sql)) row.tunnel_status = params[1];
        if (/tunnel_egress_ip\s*=\s*\$3/i.test(sql)) row.tunnel_egress_ip = params[2];
        if (/tunnel_bypass_hosts\s*=\s*\$2/i.test(sql)) row.tunnel_bypass_hosts = params[1];
        return { rows: [row] };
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

test('TunnelService enable/disable updates DB and allocates a port', async () => {
  const pool = createMockPool([
    { id: 1, tunnel_enabled: false, tunnel_token: null, tunnel_local_port: null, tunnel_status: 'offline', tunnel_bypass_hosts: null }
  ]);
  const svc = new TunnelService({ pool, logger: { log() {}, warn() {} } });

  const status = await svc.enableForInstance(1);
  assert.equal(status.enabled, true);
  assert.ok(status.token);
  assert.ok(status.localPort >= 18100 && status.localPort <= 18199);

  const pac = await svc.getPacForInstance(1);
  assert.ok(pac.includes(`SOCKS5 127.0.0.1:${status.localPort}`));

  const off = await svc.disableForInstance(1);
  assert.equal(off.enabled, false);
  const pacAfter = await svc.getPacForInstance(1);
  assert.equal(pacAfter, null);
  svc.shutdown();
});

test('TunnelService setBypassHosts persists and affects PAC output', async () => {
  const pool = createMockPool([
    { id: 7, tunnel_enabled: false, tunnel_token: null, tunnel_local_port: null, tunnel_status: 'offline', tunnel_bypass_hosts: null }
  ]);
  const svc = new TunnelService({ pool, logger: { log() {}, warn() {} } });
  await svc.enableForInstance(7);
  await svc.setBypassHosts(7, ['example.com']);
  const pac = await svc.getPacForInstance(7);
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

test('end-to-end: SOCKS5 request is proxied through WS tunnel to target', async () => {
  // target TCP server: echoes "hello from target"
  const targetPort = await getFreePort();
  const target = net.createServer((socket) => {
    socket.on('data', () => {
      socket.write('hello from target');
      socket.end();
    });
  });
  await new Promise((r) => target.listen(targetPort, '127.0.0.1', r));

  const pool = createMockPool([
    { id: 42, tunnel_enabled: true, tunnel_token: 'testtoken', tunnel_local_port: null, tunnel_status: 'offline', tunnel_bypass_hosts: null }
  ]);

  const svc = new TunnelService({ pool, logger: { log() {}, warn() {} } });
  const httpServer = http.createServer();
  svc.attachTo(httpServer);
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const { port: wsPort } = httpServer.address();

  await svc.reconcile();
  const socksPort = (await svc.getStatus(42)).localPort;
  assert.ok(socksPort);

  // Client side: emulate user's local tunnel-client.js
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

  // wait a tick so server learns the connection
  await new Promise((r) => setTimeout(r, 80));

  // Make SOCKS5 request
  const socks = net.connect({ host: '127.0.0.1', port: socksPort });
  const response = await new Promise((resolve, reject) => {
    const received = [];
    let stage = 'greet';
    socks.on('error', reject);
    socks.on('connect', () => {
      socks.write(Buffer.from([0x05, 0x01, 0x00]));
    });
    socks.on('data', (chunk) => {
      if (stage === 'greet') {
        // expect 05 00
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
        // SOCKS5 reply: 10 bytes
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
  const server = new TunnelServer({ authenticate: async ({ token }) => token === 'ok' ? { tunnelId: '1' } : null, logger: { log() {}, warn() {} } });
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
