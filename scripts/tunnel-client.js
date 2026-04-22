#!/usr/bin/env node
'use strict';

// User-side tunnel client for search-boss.
// Connects to the cloud server over WebSocket, accepts "open" requests and
// proxies the resulting TCP streams through the user's local network.
//
// Usage:
//   TUNNEL_SERVER_URL="wss://your-server/tunnel/ws?token=xxx" node scripts/tunnel-client.js
//   # or
//   node scripts/tunnel-client.js --server wss://your-server/tunnel/ws?token=xxx
//
// Requirements: Node 18+. Uses the `ws` package (shipped with search-boss).

const net = require('node:net');
const WebSocket = (() => {
  try { return require('ws'); }
  catch { console.error('[tunnel-client] missing "ws" package. Install with: npm install ws'); process.exit(1); }
})();

const argv = process.argv.slice(2);
function argValue(flag) {
  const idx = argv.indexOf(flag);
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1];
  return null;
}

const serverUrl = argValue('--server') || process.env.TUNNEL_SERVER_URL;
const reconnectMs = Number(process.env.TUNNEL_RECONNECT_MS || '3000');
const logPrefix = '[tunnel-client]';

if (!serverUrl) {
  console.error(`${logPrefix} missing --server or TUNNEL_SERVER_URL`);
  process.exit(2);
}

function log(...args) {
  const ts = new Date().toISOString().replace('T', ' ').slice(0, 19);
  console.log(`${ts} ${logPrefix}`, ...args);
}

function connect() {
  log('connecting to', serverUrl);
  const ws = new WebSocket(serverUrl, {
    perMessageDeflate: false,
    handshakeTimeout: 10_000
  });

  const streams = new Map(); // streamId -> { socket, paused }

  function sendJson(obj) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  }
  function sendBinary(streamId, chunk) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const header = Buffer.alloc(4);
    header.writeUInt32BE(streamId, 0);
    ws.send(Buffer.concat([header, chunk]));
  }
  function closeStream(streamId, error) {
    const entry = streams.get(streamId);
    if (!entry) return;
    streams.delete(streamId);
    try { entry.socket.destroy(); } catch {}
    sendJson({ type: 'close', streamId, error: error?.message });
  }

  ws.on('open', () => {
    log('connected');
    ws.on('ping', () => { try { ws.pong(); } catch {} });
  });

  ws.on('message', (data, isBinary) => {
    if (isBinary) {
      if (!Buffer.isBuffer(data)) data = Buffer.from(data);
      if (data.length < 4) return;
      const streamId = data.readUInt32BE(0);
      const payload = data.slice(4);
      const entry = streams.get(streamId);
      if (entry) {
        entry.socket.write(payload);
      }
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'open') {
      const { streamId, host, port } = msg;
      const socket = net.connect({ host, port }, () => {
        sendJson({ type: 'open_ack', streamId, ok: true });
      });
      socket.on('data', (chunk) => sendBinary(streamId, chunk));
      socket.on('error', (err) => {
        if (!streams.has(streamId)) {
          sendJson({ type: 'open_ack', streamId, ok: false, error: err.message });
        } else {
          closeStream(streamId, err);
        }
      });
      socket.on('close', () => { if (streams.has(streamId)) closeStream(streamId); });
      streams.set(streamId, { socket });
      return;
    }
    if (msg.type === 'close') {
      const entry = streams.get(msg.streamId);
      if (entry) {
        streams.delete(msg.streamId);
        try { entry.socket.destroy(); } catch {}
      }
      return;
    }
  });

  ws.on('close', () => {
    log('disconnected, reconnecting in', reconnectMs, 'ms');
    for (const [id] of streams) closeStream(id);
    setTimeout(connect, reconnectMs);
  });

  ws.on('error', (err) => {
    log('ws error:', err.message);
    try { ws.close(); } catch {}
  });
}

process.on('SIGINT', () => { log('shutting down'); process.exit(0); });
process.on('SIGTERM', () => { log('shutting down'); process.exit(0); });

connect();
