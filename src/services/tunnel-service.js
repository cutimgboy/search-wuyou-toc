'use strict';

const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const { TunnelServer } = require('./tunnel-server');
const { Socks5Server } = require('./socks5-server');

// Default hostnames routed through the shared tunnel.
// Everything not listed here is direct-connected by Chrome.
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

function mapTunnelRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    departmentId: row.department_id,
    name: row.name,
    token: row.token,
    localPort: row.local_port,
    status: row.status,
    lastSeenAt: row.last_seen_at,
    egressIp: row.egress_ip,
    bypassHosts: parseBypassHosts(row.bypass_hosts),
    enabled: !!row.enabled,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

class TunnelService extends EventEmitter {
  constructor({ pool, logger = console, socksHost = '127.0.0.1', portRange } = {}) {
    super();
    this.pool = pool;
    this.logger = logger;
    this.socksHost = socksHost;
    this.portRange = portRange || { min: DEFAULT_SOCKS5_PORT_MIN, max: DEFAULT_SOCKS5_PORT_MAX };
    this._socksServers = new Map(); // tunnelId (string) -> { server, port }
    this._server = new TunnelServer({
      authenticate: (ctx) => this._authenticate(ctx),
      logger
    });
    this._server.on('connect', (e) => this._onConnect(e));
    this._server.on('disconnect', (e) => this._onDisconnect(e));
  }

  // Attach the underlying WS server to an existing HTTP server for upgrade handling.
  attachTo(httpServer, opts) {
    this._server.attachTo(httpServer, opts);
  }

  // ---------- auth + connection lifecycle ----------

  async _authenticate({ token }) {
    if (!token || !this.pool) return null;
    const res = await this.pool.query(
      'select id, enabled from tunnels where token = $1 limit 1',
      [token]
    );
    const row = res.rows[0];
    if (!row || !row.enabled) return null;
    return { tunnelId: String(row.id) };
  }

  async _onConnect({ tunnelId, egressIp }) {
    try {
      await this._markStatus(tunnelId, 'online', egressIp);
    } catch (err) {
      this.logger.warn?.(`[tunnel] update online status failed: ${err.message}`);
    }
    try { this.logger.log?.(`[tunnel] client online tunnel=${tunnelId} egress_ip=${egressIp}`); } catch {}
    // Broadcast so subscribers (scheduler) can replay skipped tasks immediately.
    try { this.emit('online', { tunnelId: String(tunnelId), egressIp }); } catch {}
  }

  async _onDisconnect({ tunnelId }) {
    try {
      await this._markStatus(tunnelId, 'offline');
    } catch (err) {
      this.logger.warn?.(`[tunnel] update offline status failed: ${err.message}`);
    }
    try { this.logger.log?.(`[tunnel] client offline tunnel=${tunnelId}`); } catch {}
    try { this.emit('offline', { tunnelId: String(tunnelId) }); } catch {}
  }

  async _markStatus(tunnelId, status, egressIp) {
    if (!this.pool) return;
    if (egressIp) {
      await this.pool.query(
        'update tunnels set status=$2, last_seen_at=now(), egress_ip=$3, updated_at=now() where id=$1',
        [tunnelId, status, egressIp]
      );
    } else {
      await this.pool.query(
        'update tunnels set status=$2, last_seen_at=now(), updated_at=now() where id=$1',
        [tunnelId, status]
      );
    }
  }

  // ---------- SOCKS5 lifecycle per tunnel ----------

  async reconcile() {
    if (!this.pool) return;
    const result = await this.pool.query(
      'select id, local_port from tunnels where enabled = true'
    );
    const desired = new Set(result.rows.map((r) => String(r.id)));
    for (const [id] of this._socksServers) {
      if (!desired.has(String(id))) {
        await this._stopSocksFor(id);
      }
    }
    for (const row of result.rows) {
      if (!this._socksServers.has(String(row.id))) {
        await this._startSocksFor(row.id, row.local_port);
      }
    }
  }

  async _startSocksFor(tunnelId, preferredPort) {
    const port = preferredPort || (await this._allocatePort());
    const server = new Socks5Server({
      host: this.socksHost,
      port,
      logger: this.logger,
      openStream: async ({ host, port: dport }) => {
        const conn = this._server.getConnection(String(tunnelId));
        if (!conn) throw new Error('tunnel_offline');
        return conn.openStream({ host, port: dport });
      }
    });
    const actual = await server.start();
    this._socksServers.set(String(tunnelId), { server, port: actual });
    if (this.pool) {
      await this.pool.query(
        'update tunnels set local_port=$2, updated_at=now() where id=$1',
        [tunnelId, actual]
      );
    }
    try { this.logger.log?.(`[tunnel] socks5 listening for tunnel=${tunnelId} on ${this.socksHost}:${actual}`); } catch {}
    return actual;
  }

  async _stopSocksFor(tunnelId) {
    const entry = this._socksServers.get(String(tunnelId));
    if (!entry) return;
    this._socksServers.delete(String(tunnelId));
    try { await entry.server.stop(); } catch {}
    try { this.logger.log?.(`[tunnel] socks5 stopped for tunnel=${tunnelId}`); } catch {}
  }

  async _allocatePort() {
    const used = new Set(Array.from(this._socksServers.values()).map((e) => e.port));
    if (this.pool) {
      const res = await this.pool.query(
        'select local_port from tunnels where local_port is not null'
      );
      for (const r of res.rows) {
        if (r.local_port) used.add(r.local_port);
      }
    }
    for (let p = this.portRange.min; p <= this.portRange.max; p++) {
      if (!used.has(p)) return p;
    }
    throw new Error('tunnel_port_exhausted');
  }

  // ---------- CRUD ----------

  async listTunnels({ departmentId } = {}) {
    if (!this.pool) return [];
    const whereClauses = [];
    const params = [];
    if (departmentId != null) {
      params.push(departmentId);
      whereClauses.push(`t.department_id = $${params.length}`);
    }
    const where = whereClauses.length ? `where ${whereClauses.join(' and ')}` : '';
    const res = await this.pool.query(`
      select t.*,
             d.name as department_name,
             (select count(*) from browser_instances bi where bi.tunnel_id = t.id) as bound_browser_count
      from tunnels t
      left join departments d on d.id = t.department_id
      ${where}
      order by t.id desc
    `, params);
    return res.rows.map((row) => ({
      ...mapTunnelRow(row),
      departmentName: row.department_name || null,
      boundBrowserCount: Number(row.bound_browser_count) || 0,
      connected: this._server.hasConnection(String(row.id))
    }));
  }

  async getTunnel(tunnelId) {
    if (!this.pool) return null;
    const res = await this.pool.query(
      `select t.*, d.name as department_name,
              (select count(*) from browser_instances bi where bi.tunnel_id = t.id) as bound_browser_count
         from tunnels t
         left join departments d on d.id = t.department_id
        where t.id = $1 limit 1`,
      [tunnelId]
    );
    const row = res.rows[0];
    if (!row) return null;
    const mapped = mapTunnelRow(row);
    return {
      ...mapped,
      departmentName: row.department_name || null,
      boundBrowserCount: Number(row.bound_browser_count) || 0,
      connected: this._server.hasConnection(String(mapped.id))
    };
  }

  async getStatusByToken(token) {
    if (!this.pool || !token) return null;
    const res = await this.pool.query(
      'select * from tunnels where token = $1 limit 1',
      [token]
    );
    const row = res.rows[0];
    if (!row) return null;
    const t = mapTunnelRow(row);
    return {
      ...t,
      connected: this._server.hasConnection(String(t.id))
    };
  }

  async createTunnel({ departmentId = null, name, bypassHosts }) {
    if (!this.pool) throw new Error('no_pool');
    const token = generateToken();
    const hosts = parseBypassHosts(bypassHosts).join(',');
    const res = await this.pool.query(
      `insert into tunnels (department_id, name, token, bypass_hosts, enabled)
       values ($1, $2, $3, $4, false)
       returning *`,
      [departmentId, name || '默认出口', token, hosts]
    );
    return mapTunnelRow(res.rows[0]);
  }

  async updateTunnel(tunnelId, { name, departmentId, bypassHosts } = {}) {
    if (!this.pool) throw new Error('no_pool');
    const sets = [];
    const params = [tunnelId];
    if (name !== undefined) { params.push(name); sets.push(`name = $${params.length}`); }
    if (departmentId !== undefined) { params.push(departmentId); sets.push(`department_id = $${params.length}`); }
    if (bypassHosts !== undefined) {
      const hosts = parseBypassHosts(bypassHosts).join(',');
      params.push(hosts);
      sets.push(`bypass_hosts = $${params.length}`);
    }
    if (!sets.length) return this.getTunnel(tunnelId);
    sets.push('updated_at = now()');
    const res = await this.pool.query(
      `update tunnels set ${sets.join(', ')} where id = $1 returning *`,
      params
    );
    return mapTunnelRow(res.rows[0]);
  }

  async deleteTunnel(tunnelId) {
    if (!this.pool) throw new Error('no_pool');
    const conn = this._server.getConnection(String(tunnelId));
    if (conn) try { conn.close(); } catch {}
    await this._stopSocksFor(tunnelId);
    await this.pool.query('delete from tunnels where id = $1', [tunnelId]);
    return { ok: true };
  }

  async enableTunnel(tunnelId) {
    if (!this.pool) throw new Error('no_pool');
    const res = await this.pool.query(
      'select local_port from tunnels where id = $1',
      [tunnelId]
    );
    const row = res.rows[0];
    if (!row) throw new Error('tunnel_not_found');
    await this.pool.query(
      'update tunnels set enabled = true, updated_at = now() where id = $1',
      [tunnelId]
    );
    if (!this._socksServers.has(String(tunnelId))) {
      await this._startSocksFor(tunnelId, row.local_port);
    }
    return this.getTunnel(tunnelId);
  }

  async disableTunnel(tunnelId) {
    if (!this.pool) throw new Error('no_pool');
    await this.pool.query(
      `update tunnels set enabled = false, status = 'offline', updated_at = now() where id = $1`,
      [tunnelId]
    );
    const conn = this._server.getConnection(String(tunnelId));
    if (conn) try { conn.close(); } catch {}
    await this._stopSocksFor(tunnelId);
    return this.getTunnel(tunnelId);
  }

  async regenerateToken(tunnelId) {
    if (!this.pool) throw new Error('no_pool');
    const token = generateToken();
    await this.pool.query(
      'update tunnels set token = $2, updated_at = now() where id = $1',
      [tunnelId, token]
    );
    const conn = this._server.getConnection(String(tunnelId));
    if (conn) try { conn.close(); } catch {}
    return this.getTunnel(tunnelId);
  }

  async setBypassHosts(tunnelId, hosts) {
    if (!this.pool) throw new Error('no_pool');
    const hostsArr = parseBypassHosts(hosts);
    await this.pool.query(
      'update tunnels set bypass_hosts = $2, updated_at = now() where id = $1',
      [tunnelId, hostsArr.join(',')]
    );
    return hostsArr;
  }

  // ---------- PAC resolution for a browser instance ----------

  async getTunnelForBrowserInstance(instanceId) {
    if (!this.pool) return null;
    const res = await this.pool.query(
      `select t.* from browser_instances bi
         join tunnels t on t.id = bi.tunnel_id
        where bi.id = $1 and t.enabled = true
        limit 1`,
      [instanceId]
    );
    return mapTunnelRow(res.rows[0]);
  }

  async getPacForBrowserInstance(instanceId) {
    const t = await this.getTunnelForBrowserInstance(instanceId);
    if (!t || !t.localPort) return null;
    return formatPac(t.bypassHosts, this.socksHost, t.localPort);
  }

  async getProxyPacUrlForBrowserInstance(instanceId, { host } = {}) {
    const t = await this.getTunnelForBrowserInstance(instanceId);
    if (!t || !t.localPort) return null;
    const base = host || `http://127.0.0.1:${process.env.PORT || 3000}`;
    return `${base.replace(/\/$/, '')}/tunnel/pac/browser-${instanceId}.pac`;
  }

  // Preferred over PAC: a fixed SOCKS5 proxy is fail-closed. Chrome will NOT
  // silently fall back to DIRECT when the tunnel is down (that happens only
  // in PAC mode). The bypass list only covers local/loopback so non-Boss
  // traffic out of this cloud Chrome is also forced through the tunnel,
  // which is fine because the browser's sole purpose is to reach Boss.
  async getProxyConfigForBrowserInstance(instanceId) {
    const t = await this.getTunnelForBrowserInstance(instanceId);
    if (!t || !t.localPort) return null;
    return {
      server: `socks5://${this.socksHost}:${t.localPort}`,
      bypass: '<-loopback>;localhost;127.0.0.1;[::1]'
    };
  }

  // ---------- Readiness checks for scheduler ----------

  // Returns the enabled tunnel bound to any of the HR's active browser instances, or null.
  async getTunnelForHrAccount(hrAccountId) {
    if (!this.pool || !hrAccountId) return null;
    const res = await this.pool.query(
      `select t.*
         from tunnels t
         join browser_instances bi on bi.tunnel_id = t.id
         join boss_accounts ba on ba.id = bi.boss_account_id
        where ba.hr_account_id = $1 and ba.status = 'active' and t.enabled = true
        limit 1`,
      [hrAccountId]
    );
    return mapTunnelRow(res.rows[0]);
  }

  // Answers "is it safe to start a run for this HR right now?"
  //   - ready=true  : no tunnel required, or tunnel online
  //   - ready=false : tunnel required but client offline
  async isHrAccountTunnelReady(hrAccountId) {
    const t = await this.getTunnelForHrAccount(hrAccountId);
    if (!t) return { ready: true, tunnel: null, reason: 'no_tunnel_bound' };
    const connected = this._server.hasConnection(String(t.id));
    if (connected) return { ready: true, tunnel: t, reason: 'online' };
    return { ready: false, tunnel: t, reason: 'tunnel_offline' };
  }

  isTunnelConnected(tunnelId) {
    return this._server.hasConnection(String(tunnelId));
  }

  // Per-instance readiness — used after the scheduler has locked in a specific
  // browser_instance so we can catch bindings that the HR-level check missed.
  async isBrowserInstanceTunnelReady(instanceId) {
    const t = await this.getTunnelForBrowserInstance(instanceId);
    if (!t) return { ready: true, tunnel: null, reason: 'no_tunnel_bound' };
    const connected = this._server.hasConnection(String(t.id));
    if (connected) return { ready: true, tunnel: t, reason: 'online' };
    return { ready: false, tunnel: t, reason: 'tunnel_offline' };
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
