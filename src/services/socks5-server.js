'use strict';

const net = require('node:net');

// Minimal SOCKS5 server that handles only "no auth" + CONNECT.
// For each CONNECT request, calls `openStream({ host, port })` which must return
// a Duplex-like stream that will be bi-directionally piped with the client socket.

const SOCKS_VERSION = 0x05;
const NO_AUTH = 0x00;
const CMD_CONNECT = 0x01;
const ATYP_IPV4 = 0x01;
const ATYP_DOMAIN = 0x03;
const ATYP_IPV6 = 0x04;
const REP_SUCCESS = 0x00;
const REP_GENERAL_FAILURE = 0x01;
const REP_CONN_REFUSED = 0x05;
const REP_ADDR_NOT_SUPPORTED = 0x08;

function buildReply(rep) {
  const buf = Buffer.alloc(10);
  buf[0] = SOCKS_VERSION;
  buf[1] = rep;
  buf[2] = 0x00;
  buf[3] = ATYP_IPV4;
  return buf;
}

function readAtLeast(socket, needed, cb) {
  let buffered = Buffer.alloc(0);
  function onData(chunk) {
    buffered = Buffer.concat([buffered, chunk]);
    if (buffered.length >= needed) {
      socket.removeListener('data', onData);
      cb(null, buffered);
    }
  }
  function onError(err) {
    socket.removeListener('data', onData);
    cb(err);
  }
  socket.once('error', onError);
  socket.on('data', onData);
}

class Socks5Server {
  constructor({ host = '127.0.0.1', port = 0, openStream, logger = console } = {}) {
    if (typeof openStream !== 'function') {
      throw new Error('openStream callback is required');
    }
    this.host = host;
    this.port = port;
    this.openStream = openStream;
    this.logger = logger;
    this._server = null;
  }

  async start() {
    if (this._server) return this.port;
    await new Promise((resolve, reject) => {
      this._server = net.createServer((socket) => this._handleConnection(socket));
      this._server.once('error', reject);
      this._server.listen(this.port, this.host, () => {
        const address = this._server.address();
        if (address && typeof address === 'object') {
          this.port = address.port;
        }
        resolve();
      });
    });
    return this.port;
  }

  async stop() {
    if (!this._server) return;
    await new Promise((resolve) => this._server.close(() => resolve()));
    this._server = null;
  }

  _handleConnection(socket) {
    socket.on('error', () => {});
    readAtLeast(socket, 2, (err, greeting) => {
      if (err) return socket.destroy();
      if (greeting[0] !== SOCKS_VERSION) return socket.destroy();
      const nMethods = greeting[1];
      const needed = 2 + nMethods;
      const consumeRest = (buf) => {
        socket.write(Buffer.from([SOCKS_VERSION, NO_AUTH]));
        this._readRequest(socket);
      };
      if (greeting.length >= needed) {
        consumeRest(greeting);
      } else {
        readAtLeast(socket, needed, (err2, full) => {
          if (err2) return socket.destroy();
          consumeRest(full);
        });
      }
    });
  }

  _readRequest(socket) {
    readAtLeast(socket, 5, (err, buf) => {
      if (err) return socket.destroy();
      if (buf[0] !== SOCKS_VERSION) return socket.destroy();
      if (buf[1] !== CMD_CONNECT) {
        socket.end(buildReply(REP_GENERAL_FAILURE));
        return;
      }
      const atyp = buf[3];
      let headerLen;
      if (atyp === ATYP_IPV4) headerLen = 4 + 4 + 2;
      else if (atyp === ATYP_IPV6) headerLen = 4 + 16 + 2;
      else if (atyp === ATYP_DOMAIN) headerLen = 4 + 1 + buf[4] + 2;
      else {
        socket.end(buildReply(REP_ADDR_NOT_SUPPORTED));
        return;
      }
      const consume = (full) => {
        let host;
        if (atyp === ATYP_IPV4) {
          host = `${full[4]}.${full[5]}.${full[6]}.${full[7]}`;
        } else if (atyp === ATYP_IPV6) {
          const parts = [];
          for (let i = 0; i < 8; i++) {
            parts.push(full.readUInt16BE(4 + i * 2).toString(16));
          }
          host = parts.join(':');
        } else {
          const len = full[4];
          host = full.slice(5, 5 + len).toString('utf8');
        }
        const port = full.readUInt16BE(headerLen - 2);
        this._dispatch(socket, host, port);
      };
      if (buf.length >= headerLen) consume(buf);
      else {
        readAtLeast(socket, headerLen, (err2, full) => {
          if (err2) return socket.destroy();
          consume(full);
        });
      }
    });
  }

  async _dispatch(socket, host, port) {
    let stream;
    try {
      stream = await this.openStream({ host, port });
    } catch (err) {
      try {
        this.logger.warn?.(`[socks5] open stream failed ${host}:${port} ${err.message}`);
      } catch {}
      // Critical: we must NOT return a SOCKS5 proxy-level failure (e.g.
      // CONN_REFUSED / GENERAL_FAILURE). If we do, Chrome marks this PAC
      // proxy as "bad" and TRANSPARENTLY FALLS BACK TO DIRECT, which would
      // leak the cloud server's IP to Boss — the exact thing the tunnel
      // exists to prevent. Instead, pretend the proxy tunnel was
      // established successfully, then immediately close the socket.
      // Chrome treats a post-CONNECT reset as an upstream/network error
      // (not a proxy error) and does NOT fall back; the page simply fails
      // with ERR_EMPTY_RESPONSE / ERR_CONNECTION_RESET.
      try { socket.write(buildReply(REP_SUCCESS)); } catch {}
      try { socket.end(); } catch {}
      return;
    }
    try { socket.write(buildReply(REP_SUCCESS)); } catch {}
    socket.on('error', () => { try { stream.destroy?.(); } catch {} });
    stream.on?.('error', () => { try { socket.destroy(); } catch {} });
    socket.on('close', () => { try { stream.destroy?.(); } catch {} });
    stream.on?.('close', () => { try { socket.destroy(); } catch {} });
    stream.pipe(socket);
    socket.pipe(stream);
  }
}

module.exports = { Socks5Server };
