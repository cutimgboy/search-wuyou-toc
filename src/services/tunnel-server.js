'use strict';

const { EventEmitter } = require('node:events');
const { Duplex } = require('node:stream');
const WebSocket = require('ws');

// Multiplexed reverse tunnel over a single WebSocket per tunnel client.
// Frame format:
//   - Binary frame: first 4 bytes = uint32 BE streamId, remainder = payload bytes
//   - Text frame (JSON):
//       { type:'open',      streamId, host, port }            server -> client
//       { type:'open_ack',  streamId, ok, error? }            client -> server
//       { type:'close',     streamId, error? }                either direction
//       { type:'ping' } / { type:'pong' }                     keepalive
//
// A single TunnelServer instance hosts many tunnel endpoints keyed by token.

const FRAME_HEADER = 4;
const OPEN_TIMEOUT_MS = 15_000;
const STREAM_IDLE_LIMIT = 64 * 1024; // 64KB unacked before pausing upstream

function encodeFrame(streamId, chunk) {
  const header = Buffer.alloc(FRAME_HEADER);
  header.writeUInt32BE(streamId, 0);
  return Buffer.concat([header, chunk]);
}

class TunnelStream extends Duplex {
  constructor({ connection, streamId }) {
    super();
    this._connection = connection;
    this._streamId = streamId;
    this._closed = false;
  }

  _read() { /* flow controlled by remote */ }

  _write(chunk, _enc, cb) {
    if (this._closed) return cb(new Error('stream_closed'));
    try {
      this._connection._sendBinary(this._streamId, chunk);
      cb();
    } catch (err) {
      cb(err);
    }
  }

  _final(cb) {
    this._closeLocal();
    cb();
  }

  _destroy(err, cb) {
    this._closeLocal(err);
    cb(err);
  }

  _closeLocal(err) {
    if (this._closed) return;
    this._closed = true;
    try {
      this._connection._sendJson({ type: 'close', streamId: this._streamId, error: err?.message });
    } catch {}
    this._connection._removeStream(this._streamId);
  }

  _receiveRemoteClose(err) {
    if (this._closed) return;
    this._closed = true;
    this.push(null);
    // Remote tunnel closures are transport-level lifecycle events. Emitting an
    // `error` here can crash the process when a stream is still pending and no
    // consumer has had a chance to attach an error handler yet.
    if (err) this.destroy();
    this._connection._removeStream(this._streamId);
  }

  _receiveData(chunk) {
    if (this._closed) return;
    this.push(chunk);
  }
}

class TunnelConnection extends EventEmitter {
  constructor({ ws, tokenContext, logger }) {
    super();
    this.ws = ws;
    this.tokenContext = tokenContext;
    this.logger = logger;
    this._streams = new Map();
    this._pendingOpens = new Map();
    this._nextStreamId = 1;
    this._closed = false;
    this._keepaliveTimer = null;
    this._setupSocket();
  }

  _setupSocket() {
    this.ws.on('message', (data, isBinary) => this._onMessage(data, isBinary));
    this.ws.on('close', () => this._teardown(new Error('ws_closed')));
    this.ws.on('error', (err) => this._teardown(err));
    this._keepaliveTimer = setInterval(() => {
      if (this.ws.readyState === WebSocket.OPEN) {
        try { this.ws.ping(); } catch {}
      }
    }, 20_000);
  }

  _onMessage(data, isBinary) {
    if (isBinary) {
      if (!Buffer.isBuffer(data)) data = Buffer.from(data);
      if (data.length < FRAME_HEADER) return;
      const streamId = data.readUInt32BE(0);
      const payload = data.slice(FRAME_HEADER);
      const stream = this._streams.get(streamId);
      if (stream) stream._receiveData(payload);
      return;
    }
    let msg;
    try { msg = JSON.parse(data.toString('utf8')); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.type === 'open_ack') {
      const pending = this._pendingOpens.get(msg.streamId);
      if (!pending) return;
      this._pendingOpens.delete(msg.streamId);
      clearTimeout(pending.timer);
      if (msg.ok) {
        pending.resolve(pending.stream);
      } else {
        pending.reject(new Error(msg.error || 'open_rejected'));
        this._streams.delete(msg.streamId);
      }
      return;
    }
    if (msg.type === 'close') {
      const stream = this._streams.get(msg.streamId);
      if (stream) stream._receiveRemoteClose(msg.error);
      return;
    }
    if (msg.type === 'pong') return;
    if (msg.type === 'ping') {
      try { this._sendJson({ type: 'pong' }); } catch {}
    }
  }

  _teardown(err) {
    if (this._closed) return;
    this._closed = true;
    clearInterval(this._keepaliveTimer);
    for (const [streamId, stream] of this._streams) {
      try { stream._receiveRemoteClose(err?.message); } catch {}
    }
    this._streams.clear();
    for (const [, pending] of this._pendingOpens) {
      clearTimeout(pending.timer);
      pending.reject(err || new Error('tunnel_closed'));
    }
    this._pendingOpens.clear();
    try { this.ws.close(); } catch {}
    this.emit('close');
  }

  _sendJson(obj) {
    if (this.ws.readyState !== WebSocket.OPEN) return;
    this.ws.send(JSON.stringify(obj));
  }

  _sendBinary(streamId, chunk) {
    if (this.ws.readyState !== WebSocket.OPEN) throw new Error('ws_not_open');
    this.ws.send(encodeFrame(streamId, chunk));
  }

  _removeStream(streamId) {
    this._streams.delete(streamId);
  }

  close() {
    this._teardown(new Error('closed_by_server'));
  }

  openStream({ host, port }) {
    if (this._closed) return Promise.reject(new Error('tunnel_closed'));
    const streamId = this._nextStreamId++;
    const stream = new TunnelStream({ connection: this, streamId });
    this._streams.set(streamId, stream);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this._pendingOpens.delete(streamId)) {
          this._streams.delete(streamId);
          reject(new Error('open_timeout'));
        }
      }, OPEN_TIMEOUT_MS);
      this._pendingOpens.set(streamId, { resolve, reject, timer, stream });
      try {
        this._sendJson({ type: 'open', streamId, host, port });
      } catch (err) {
        clearTimeout(timer);
        this._pendingOpens.delete(streamId);
        this._streams.delete(streamId);
        reject(err);
      }
    });
  }
}

class TunnelServer extends EventEmitter {
  constructor({ authenticate, logger = console } = {}) {
    super();
    if (typeof authenticate !== 'function') {
      throw new Error('authenticate callback is required');
    }
    this.authenticate = authenticate;
    this.logger = logger;
    this._wss = new WebSocket.Server({ noServer: true });
    this._connections = new Map(); // tunnelId -> TunnelConnection
  }

  // Hook into a Node HTTP server's upgrade event.
  attachTo(httpServer, { path = '/tunnel/ws' } = {}) {
    this._attachedPath = path;
    httpServer.on('upgrade', (req, socket, head) => {
      let url;
      try { url = new URL(req.url, 'http://localhost'); } catch { socket.destroy(); return; }
      if (url.pathname !== path) return;
      const token = url.searchParams.get('token');
      Promise.resolve()
        .then(() => this.authenticate({ token, req }))
        .then((context) => {
          if (!context) {
            socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
            socket.destroy();
            return;
          }
          this._wss.handleUpgrade(req, socket, head, (ws) => {
            this._onConnect(ws, context, req);
          });
        })
        .catch((err) => {
          try { this.logger.warn?.(`[tunnel] auth error: ${err.message}`); } catch {}
          try {
            socket.write('HTTP/1.1 500 Internal Server Error\r\n\r\n');
            socket.destroy();
          } catch {}
        });
    });
  }

  _onConnect(ws, context, req) {
    const tunnelId = context.tunnelId;
    const existing = this._connections.get(tunnelId);
    if (existing) {
      try { existing.close(); } catch {}
    }
    const egressIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '').toString().split(',')[0].trim();
    const connection = new TunnelConnection({ ws, tokenContext: { ...context, egressIp }, logger: this.logger });
    this._connections.set(tunnelId, connection);
    this.emit('connect', { tunnelId, context, egressIp, connection });
    connection.once('close', () => {
      if (this._connections.get(tunnelId) === connection) {
        this._connections.delete(tunnelId);
      }
      this.emit('disconnect', { tunnelId, context });
    });
  }

  getConnection(tunnelId) {
    return this._connections.get(tunnelId) || null;
  }

  hasConnection(tunnelId) {
    return this._connections.has(tunnelId);
  }

  closeAll() {
    for (const [, c] of this._connections) {
      try { c.close(); } catch {}
    }
    this._connections.clear();
  }
}

module.exports = { TunnelServer, TunnelConnection, TunnelStream, encodeFrame };
