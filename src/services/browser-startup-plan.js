function normalizeEndpoint(endpoint) {
  if (!endpoint) return '';
  try {
    const parsed = new URL(endpoint);
    const protocol = parsed.protocol || 'http:';
    const host = parsed.hostname;
    const port = parsed.port || (protocol === 'https:' ? '443' : '80');
    return `${protocol}//${host}:${port}`;
  } catch {
    return String(endpoint).replace(/\/+$/, '');
  }
}

function endpointsEqual(a, b) {
  return normalizeEndpoint(a) === normalizeEndpoint(b);
}

function endpointPort(endpoint) {
  if (!endpoint) return null;
  try {
    const parsed = new URL(endpoint);
    const port = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
    return Number(port) || null;
  } catch {
    const match = String(endpoint).match(/:(\d+)(?:\/|$)/);
    return match ? Number(match[1]) : null;
  }
}

function instanceUsesEndpoint(instance, endpoint) {
  if (endpointsEqual(instance.cdp_endpoint, endpoint)) return true;

  const globalPort = endpointPort(endpoint);
  if (!globalPort) return false;

  if (Number(instance.debug_port) === globalPort) return true;
  return endpointPort(instance.cdp_endpoint) === globalPort;
}

function buildBrowserStartupTargets({ globalTarget, instances = [] } = {}) {
  const targets = [];
  const globalEndpoint = globalTarget?.cdpEndpoint;
  const hasGlobalInstance = globalEndpoint
    ? instances.some((instance) => instanceUsesEndpoint(instance, globalEndpoint))
    : true;

  if (globalEndpoint && !hasGlobalInstance) {
    targets.push({
      kind: 'global',
      id: null,
      cdp_endpoint: globalEndpoint,
      user_data_dir: globalTarget.userDataDir || null,
      download_dir: globalTarget.downloadDir || null,
      instance_name: 'global config fallback'
    });
  }

  for (const instance of instances) {
    targets.push({ ...instance, kind: 'instance' });
  }

  return targets;
}

module.exports = { buildBrowserStartupTargets, endpointsEqual, normalizeEndpoint, endpointPort };
