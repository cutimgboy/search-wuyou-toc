'use strict';

const crypto = require('node:crypto');
const { TunnelServer } = require('./tunnel-server');
const { Socks5Server } = require('./socks5-server');

// Default hostnames routed through the user's local tunnel.
// Everything not listed in the PAC rules is direct-connected by Chrome.
const DEFAULT_BYPASS_HOSTS = [
  '*.zhipin.com',
  'zhipin.com',
  '*.bosszhipin.com'
];

const DEFAULT_SOCKS5_PORT_MIN = 18100;
const DEFAULT_SOCKS5_PORT_MAX = 18199;

function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function parseBypassHosts(value) {
  if (Array.isArray(value)) return value.filter(Boolean).map(String);
  if (typeof value === 'string' && value.trim()) {
    return value.split(/[,\n\s]+/).map((s) => s.trim()).filter(Boolean);
  }
  return DEFAULT_BYPASS_HOSTS.slice();
}

function formatPac(hosts, socksHost, socksPort) {
  const normalized = (hosts && hosts.length ? hosts : DEFAULT_BYPASS_HOSTS).slice();
  const clauses = normalized
    .map((h) => {
      const escaped = JSON.stringify(h);
      if (h.includes('*')) {
        return `if (shExpMatch(host, ${escaped})) return proxy;`;
      }
      return `if (host === ${escaped} || dnsDomainIs(host, ${escaped})) return proxy;`;
    })
    .join('\n  ');
  return `function FindProxyForURL(url, host) {\n  var proxy = "SOCKS5 ${socksHost}:${socksPort}";\n  ${clauses}\n  return "DIRECT";\n}\n`;
}

class TunnelService {
  constructor({ pool, logger = console, socksHost = '127.0.0.1', portRange } = {}) {
    this.pool = pool;
    this.logger = logger;
    this.socksHost = socksHost;
    this.portRange = portRange || { min: DEFAULT_SOCKS5_PORT_MIN, max: DEFAULT_SOCKS5_PORT_MAX };
    this._socksServers = new Map(); // instanceId -> { server, port }
    this._server = new TunnelServer({
      authenticate: (ctx) => this._authenticate(ctx),
      logger
    });
    this._server.on('connect', (e) => this._onConnect(e));
    this._server.on('disconnect', (e) => this._onDisconnect(e));
  }

  // Expose the underlying ws server for HTTP upgrade attachment.
  attachTo(httpServer, opts) {
    this._server.attachTo(httpServer, opts);
  }

  async _authenticate({ token }) {
    if (!token || !this.pool) return null;
    const result = await this.pool.query(
      'select id, tunnel_enabled from browser_instances where tunnel_token = $1 limit 1',
      [token]
    );
    const row = result.rows[0];
    if (!row) return null;
    if (!row.tunnel_enabled) return null;
    return { tunnelId: String(row.id), instanceId: row.id };
  }

  async _onConnect({ tunnelId, egressIp }) {
    try {
      await this._markStatus(tunnelId, 'online', egressIp);
    } catch (err) {
      this.logger.warn?.(`[tunnel] update online status failed: ${err.message}`);
    }
    try { this.logger.log?.(`[tunnel] client online instance=${tunnelId} egress_ip=${egressIp}`); } catch {}
  }

  async _onDisconnect({ tunnelId }) {
    try {
      await this._markStatus(tunnelId, 'offline');
    } catch (err) {
      this.logger.warn?.(`[tunnel] update offline status failed: ${err.message}`);
    }
    try { this.logger.log?.(`[tunnel] client offline instance=${tunnelId}`); } catch {}
  }

  async _markStatus(instanceId, status, egressIp) {
    if (!this.pool) return;
    if (egressIp) {
      await this.pool.query(
        'update browser_instances set tunnel_status=$2, tunnel_last_seen_at=now(), tunnel_egress_ip=$3, updated_at=now() where id=$1',
        [instanceId, status, egressIp]
      );
    } else {
      await this.pool.query(
        'update browser_instances set tunnel_status=$2, tunnel_last_seen_at=now(), updated_at=now() where id=$1',
        [instanceId, status]
      );
    }
  }

  // Load enabled instances and start/ensure a SOCKS5 listener per instance.
  async reconcile() {
    if (!this.pool) return;
    const result = await this.pool.query(
      'select id, tunnel_local_port from browser_instances where tunnel_enabled = true'
    );
    const desired = new Set(result.rows.map((r) => String(r.id)));
    for (const [id] of this._socksServers) {
      if (!desired.has(String(id))) {
        await this._stopSocksFor(id);
      }
    }
    for (const row of result.rows) {
      if (!this._socksServers.has(String(row.id))) {
        await this._startSocksFor(row.id, row.tunnel_local_port);
      }
    }
  }

  async _startSocksFor(instanceId, preferredPort) {
    const port = preferredPort || (await this._allocatePort());
    const server = new Socks5Server({
      host: this.socksHost,
      port,
      logger: this.logger,
      openStream: async ({ host, port: dport }) => {
        const conn = this._server.getConnection(String(instanceId));
        if (!conn) throw new Error('tunnel_offline');
        return conn.openStream({ host, port: dport });
      }
    });
    const actual = await server.start();
    this._socksServers.set(String(instanceId), { server, port: actual });
    if (this.pool) {
      await this.pool.query(
        'update browser_instances set tunnel_local_port=$2, updated_at=now() where id=$1',
        [instanceId, actual]
      );
    }
    try { this.logger.log?.(`[tunnel] socks5 listening for instance=${instanceId} on ${this.socksHost}:${actual}`); } catch {}
    return actual;
  }

  async _stopSocksFor(instanceId) {
    const entry = this._socksServers.get(String(instanceId));
    if (!entry) return;
    this._socksServers.delete(String(instanceId));
    try { await entry.server.stop(); } catch {}
    try { this.logger.log?.(`[tunnel] socks5 stopped for instance=${instanceId}`); } catch {}
  }

  async _allocatePort() {
    const used = new Set(Array.from(this._socksServers.values()).map((e) => e.port));
    if (this.pool) {
      const res = await this.pool.query(
        'select tunnel_local_port from browser_instances where tunnel_local_port is not null'
      );
      for (const r of res.rows) {
        if (r.tunnel_local_port) used.add(r.tunnel_local_port);
      }
    }
    for (let p = this.portRange.min; p <= this.portRange.max; p++) {
      if (!used.has(p)) return p;
    }
    throw new Error('tunnel_port_exhausted');
  }

  async enableForInstance(instanceId) {
    if (!this.pool) throw new Error('no_pool');
    const existing = await this.pool.query(
      'select id, tunnel_enabled, tunnel_token, tunnel_local_port, tunnel_bypass_hosts from browser_instances where id=$1',
      [instanceId]
    );
    const row = existing.rows[0];
    if (!row) throw new Error('instance_not_found');
    const token = row.tunnel_token || generateToken();
    await this.pool.query(
      `update browser_instances
         set tunnel_enabled = true,
             tunnel_token = $2,
             updated_at = now()
       where id = $1`,
      [instanceId, token]
    );
    if (!this._socksServers.has(String(instanceId))) {
      await this._startSocksFor(instanceId, row.tunnel_local_port);
    }
    return this.getStatus(instanceId);
  }

  async disableForInstance(instanceId) {
    if (!this.pool) throw new Error('no_pool');
    await this.pool.query(
      `update browser_instances
         set tunnel_enabled = false,
             tunnel_status = 'offline',
             updated_at = now()
       where id = $1`,
      [instanceId]
    );
    const conn = this._server.getConnection(String(instanceId));
    if (conn) {
      try { conn.close(); } catch {}
    }
    await this._stopSocksFor(instanceId);
    return this.getStatus(instanceId);
  }

  async regenerateToken(instanceId) {
    if (!this.pool) throw new Error('no_pool');
    const token = generateToken();
    await this.pool.query(
      'update browser_instances set tunnel_token=$2, updated_at=now() where id=$1',
      [instanceId, token]
    );
    const conn = this._server.getConnection(String(instanceId));
    if (conn) {
      try { conn.close(); } catch {}
    }
    return this.getStatus(instanceId);
  }

  async setBypassHosts(instanceId, hosts) {
    if (!this.pool) throw new Error('no_pool');
    const hostsArr = parseBypassHosts(hosts);
    await this.pool.query(
      'update browser_instances set tunnel_bypass_hosts=$2, updated_at=now() where id=$1',
      [instanceId, hostsArr.join(',')]
    );
    return hostsArr;
  }

  async getStatusByToken(token) {
    if (!this.pool || !token) return null;
    const res = await this.pool.query(
      `select bi.id, bi.instance_name, bi.tunnel_enabled, bi.tunnel_status,
              bi.tunnel_last_seen_at, bi.tunnel_egress_ip, bi.tunnel_local_port
         from browser_instances bi
        where bi.tunnel_token = $1
        limit 1`,
      [token]
    );
    const row = res.rows[0];
    if (!row) return null;
    const connected = this._server.hasConnection(String(row.id));
    return {
      instanceId: row.id,
      instanceLabel: row.instance_name || `#${row.id}`,
      enabled: !!row.tunnel_enabled,
      connected,
      status: connected ? 'online' : (row.tunnel_status || 'offline'),
      lastSeenAt: row.tunnel_last_seen_at,
      egressIp: row.tunnel_egress_ip,
      localPort: row.tunnel_local_port
    };
  }

  async getStatus(instanceId) {
    if (!this.pool) return null;
    const res = await this.pool.query(
      `select id, tunnel_enabled, tunnel_token, tunnel_local_port, tunnel_status,
              tunnel_last_seen_at, tunnel_egress_ip, tunnel_bypass_hosts
         from browser_instances where id = $1`,
      [instanceId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const connected = this._server.hasConnection(String(row.id));
    return {
      instanceId: row.id,
      enabled: !!row.tunnel_enabled,
      token: row.tunnel_token || null,
      localPort: row.tunnel_local_port || null,
      status: connected ? 'online' : (row.tunnel_status || 'offline'),
      lastSeenAt: row.tunnel_last_seen_at,
      egressIp: row.tunnel_egress_ip,
      bypassHosts: parseBypassHosts(row.tunnel_bypass_hosts)
    };
  }

  async getPacForInstance(instanceId) {
    const status = await this.getStatus(instanceId);
    if (!status || !status.enabled) return null;
    const port = status.localPort;
    if (!port) return null;
    return formatPac(status.bypassHosts, this.socksHost, port);
  }

  async getProxyPacUrlForInstance(instanceId, { host } = {}) {
    const status = await this.getStatus(instanceId);
    if (!status || !status.enabled) return null;
    const base = host || `http://127.0.0.1:${process.env.PORT || 3000}`;
    return `${base.replace(/\/$/, '')}/tunnel/pac/${instanceId}.pac`;
  }

  getInstallSnippet({ serverBase, token }) {
    const wsBase = (serverBase || '').replace(/^http/, 'ws').replace(/\/$/, '');
    const url = `${wsBase}/tunnel/ws?token=${encodeURIComponent(token)}`;
    return {
      command: `node scripts/tunnel-client.js --server "${url}"`,
      env: { TUNNEL_SERVER_URL: url }
    };
  }

  shutdown() {
    for (const [, entry] of this._socksServers) {
      try { entry.server.stop(); } catch {}
    }
    this._socksServers.clear();
    this._server.closeAll();
  }
}

module.exports = {
  TunnelService,
  formatPac,
  parseBypassHosts,
  DEFAULT_BYPASS_HOSTS
};
