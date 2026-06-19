const fs = require('node:fs/promises');
const path = require('node:path');
const express = require('express');

// 与 app.js 中 REPO_ROOT 等价:app.js 位于 src/ 用 path.resolve(__dirname, '..'),
// 本文件位于 src/routes/ 故多回退一级,运行时解析到同一仓库根目录。
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// --- Shared enterprise network tunnel (public endpoints) ---
// The entire subsystem is gated behind `services.tunnel`. When the server
// is started with ENABLE_TUNNEL_SUBSYSTEM=false (the default, and the only
// supported state for customer delivery), this router is not mounted
// and no tunnel-related file I/O is attempted.
module.exports = function createTunnelRouter(deps) {
  const { services } = deps;
  const router = express.Router();

  // Public PAC endpoint: Chrome fetches this PAC file on startup.
  // URL encodes the browser instance id so Chrome uses the tunnel bound to that instance.
  router.get('/pac/browser-:instanceId.pac', async (req, res) => {
    try {
      if (!services.tunnel) return res.status(404).send('tunnel_disabled');
      const pac = await services.tunnel.getPacForBrowserInstance(Number(req.params.instanceId));
      if (!pac) return res.status(404).send('not_found');
      res.set('Content-Type', 'application/x-ns-proxy-autoconfig');
      res.set('Cache-Control', 'no-store');
      res.send(pac);
    } catch (err) {
      res.status(500).send('pac_error');
    }
  });

  // Public distribution endpoints so the user can run the tunnel client without cloning the repo.
  // These serve source files (no secrets). Token must be supplied separately via env.
  router.get('/client.js', async (_req, res) => {
    try {
      const scriptPath = path.join(REPO_ROOT, 'scripts', 'tunnel-client.js');
      const content = await fs.readFile(scriptPath, 'utf8');
      res.set('Content-Type', 'application/javascript; charset=utf-8');
      res.set('Cache-Control', 'no-store');
      res.send(content);
    } catch (err) {
      res.status(500).send('client_unavailable');
    }
  });

  // Public self-serve setup page. Admin shares this URL (with token) with the user.
  router.get('/setup', async (req, res) => {
    const token = String(req.query.token || '');
    if (!token) return res.status(400).send('missing token');
    try {
      const filePath = path.join(REPO_ROOT, 'public', 'tunnel-setup.html');
      const content = await fs.readFile(filePath, 'utf8');
      res.set('Content-Type', 'text/html; charset=utf-8');
      res.set('Cache-Control', 'no-store');
      res.send(content);
    } catch {
      res.status(500).send('setup_unavailable');
    }
  });

  // Status endpoint consumed by the setup page; authenticated by the tunnel token itself.
  router.get('/setup-status', async (req, res) => {
    if (!services.tunnel) return res.json({ valid: false });
    const token = String(req.query.token || '');
    const status = await services.tunnel.getStatusByToken(token).catch(() => null);
    if (!status) return res.json({ valid: false });
    res.json({
      valid: status.enabled,
      tunnelId: status.id,
      tunnelName: status.name,
      connected: status.connected,
      egressIp: status.egressIp,
      lastSeenAt: status.lastSeenAt
    });
  });

  router.get('/install.sh', async (req, res) => {
    const base = `${req.protocol}://${req.get('host')}`;
    const script = `#!/usr/bin/env bash
set -euo pipefail
# search-boss tunnel installer
# Usage: curl -fsSL ${base}/tunnel/install.sh | bash -s -- <TUNNEL_SERVER_URL>
SERVER_URL="\${1:-\${TUNNEL_SERVER_URL:-}}"
if [ -z "$SERVER_URL" ]; then
  echo "Usage: curl -fsSL ${base}/tunnel/install.sh | bash -s -- 'wss://.../tunnel/ws?token=xxx'" >&2
  exit 2
fi
if ! command -v node >/dev/null 2>&1; then
  echo "[tunnel] Node.js not found. Please install Node.js 18+ first: https://nodejs.org/" >&2
  exit 3
fi
NODE_VER=$(node -p "process.versions.node.split('.')[0]")
if [ "$NODE_VER" -lt 18 ]; then
  echo "[tunnel] Node.js >= 18 is required, current: $(node -v)" >&2
  exit 3
fi
DIR="\${TUNNEL_HOME:-$HOME/.search-boss-tunnel}"
mkdir -p "$DIR"
cd "$DIR"
echo "[tunnel] installing into $DIR"
curl -fsSL "${base}/tunnel/client.js" -o tunnel-client.js
if [ ! -d node_modules/ws ]; then
  echo '{"name":"search-boss-tunnel","private":true,"dependencies":{"ws":"^8.18.0"}}' > package.json
  if command -v npm >/dev/null 2>&1; then
    npm install --silent --no-audit --no-fund --loglevel=error
  else
    echo "[tunnel] npm not found. Install Node.js with npm bundled." >&2
    exit 4
  fi
fi
echo "[tunnel] starting client against $SERVER_URL"
echo "[tunnel] press Ctrl+C to stop. To run in background: nohup ... > tunnel.log 2>&1 &"
exec node tunnel-client.js --server "$SERVER_URL"
`;
    res.set('Content-Type', 'text/x-sh; charset=utf-8');
    res.set('Cache-Control', 'no-store');
    res.send(script);
  });

  return router;
};
