#!/usr/bin/env node

const DEFAULT_ENDPOINT = 'http://127.0.0.1:9223';
const BOSS_LOGIN_URL = 'https://www.zhipin.com/web/user/';

function normalizeEndpoint(value) {
  return String(value || DEFAULT_ENDPOINT).replace(/\/+$/, '');
}

async function fetchJson(url, options = {}) {
  const response = await fetch(url, options);
  if (!response.ok) {
    throw new Error(`${url} returned ${response.status}`);
  }
  return response.json();
}

async function getCdpVersion({ endpoint = DEFAULT_ENDPOINT, fetchJsonImpl = fetchJson } = {}) {
  return fetchJsonImpl(`${normalizeEndpoint(endpoint)}/json/version`);
}

async function listTargets({ endpoint = DEFAULT_ENDPOINT, fetchJsonImpl = fetchJson } = {}) {
  const targets = await fetchJsonImpl(`${normalizeEndpoint(endpoint)}/json`);
  return Array.isArray(targets) ? targets : [];
}

function findBossTargets(targets = []) {
  return targets.filter((target) =>
    target?.type === 'page' && /(^https?:\/\/)?([^/]+\.)?zhipin\.com\//i.test(target.url || '')
  );
}

function isBossLoginTarget(target) {
  const url = target?.url || '';
  const title = target?.title || '';
  return /\/web\/user\/?/i.test(url) || /注册登录|登录|login/i.test(title);
}

function isBossAutomationTarget(target) {
  const url = target?.url || '';
  if (!/(^https?:\/\/)?([^/]+\.)?zhipin\.com\//i.test(url)) return false;
  if (isBossLoginTarget(target)) return false;
  return /\/web\/(chat|boss|geek)\//i.test(url);
}

async function openBossLoginTarget({ endpoint = DEFAULT_ENDPOINT, fetchImpl = fetch } = {}) {
  const base = normalizeEndpoint(endpoint);
  const response = await fetchImpl(`${base}/json/new?${encodeURIComponent(BOSS_LOGIN_URL)}`, {
    method: 'PUT'
  });
  if (!response.ok) {
    throw new Error(`open_boss_login_failed:${response.status}`);
  }
  return response.json();
}

async function probeRealBossE2eReadiness({
  endpoint = DEFAULT_ENDPOINT,
  openLogin = false,
  fetchJsonImpl = fetchJson,
  fetchImpl = fetch
} = {}) {
  const normalizedEndpoint = normalizeEndpoint(endpoint);
  const version = await getCdpVersion({ endpoint: normalizedEndpoint, fetchJsonImpl });
  let targets = await listTargets({ endpoint: normalizedEndpoint, fetchJsonImpl });
  let bossTargets = findBossTargets(targets);
  let openedTarget = null;

  if (bossTargets.length === 0 && openLogin) {
    openedTarget = await openBossLoginTarget({ endpoint: normalizedEndpoint, fetchImpl });
    targets = await listTargets({ endpoint: normalizedEndpoint, fetchJsonImpl });
    bossTargets = findBossTargets(targets);
  }

  const loginTargets = bossTargets.filter(isBossLoginTarget);
  const automationTargets = bossTargets.filter(isBossAutomationTarget);
  const readyForAutomation = automationTargets.length > 0;

  return {
    ok: readyForAutomation,
    endpoint: normalizedEndpoint,
    browser: version.Browser || version.browser || 'unknown',
    protocolVersion: version['Protocol-Version'] || null,
    bossTargetCount: bossTargets.length,
    loginTargetCount: loginTargets.length,
    automationTargetCount: automationTargets.length,
    loginRequired: loginTargets.length > 0 && automationTargets.length === 0,
    readyForAutomation,
    openedLogin: Boolean(openedTarget),
    bossTargets: bossTargets.map((target) => ({
      id: target.id,
      title: target.title || '',
      url: target.url || ''
    })),
    nextStep: readyForAutomation
      ? 'Run the TOC app first-launch flow, scan/login if needed, then trigger /api/toc/jobs/sync and /api/toc/source/run-once.'
      : bossTargets.length > 0
        ? 'BOSS login is open but not authenticated yet. Scan/login in the CDP-bound browser, then rerun this probe and trigger /api/toc/jobs/sync and /api/toc/source/run-once.'
      : 'Start Chrome with --remote-debugging-port=9223, or rerun with --open-login to create a BOSS login tab.'
  };
}

async function main(argv = process.argv.slice(2)) {
  const endpointArg = argv.find((arg) => arg.startsWith('--endpoint='));
  const endpoint = endpointArg ? endpointArg.slice('--endpoint='.length) : process.env.BOSS_CDP_ENDPOINT || DEFAULT_ENDPOINT;
  const openLogin = argv.includes('--open-login');
  const result = await probeRealBossE2eReadiness({ endpoint, openLogin });
  console.log(JSON.stringify(result, null, 2));
  if (!result.ok) {
    process.exitCode = 2;
  }
}

if (require.main === module) {
  main().catch((error) => {
    console.error(`TOC real E2E probe failed: ${error.message}`);
    process.exitCode = 1;
  });
}

module.exports = {
  BOSS_LOGIN_URL,
  findBossTargets,
  isBossLoginTarget,
  isBossAutomationTarget,
  normalizeEndpoint,
  probeRealBossE2eReadiness,
  openBossLoginTarget
};
