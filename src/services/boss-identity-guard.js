'use strict';

function normalizeBossUserId(value) {
  const text = String(value ?? '').replace(/^"|"$/g, '').trim();
  return text || null;
}

function normalizeDisplayName(value) {
  const text = String(value || '').replace(/\s+/g, ' ').trim();
  return text || null;
}

function bossUserIdFromLoginStatus(loginStatus = {}) {
  return normalizeBossUserId(loginStatus.bossUserId || loginStatus.identity?.userId || loginStatus.userId);
}

function displayNameFromLoginStatus(loginStatus = {}) {
  return normalizeDisplayName(loginStatus.displayName || loginStatus.identity?.displayName || loginStatus.identity?.name);
}

function evaluateBossIdentityGuard(account = {}, loginStatus = {}, { source = 'browser_health' } = {}) {
  const liveBossUserId = bossUserIdFromLoginStatus(loginStatus);
  const liveDisplayName = displayNameFromLoginStatus(loginStatus);
  const boundBossUserId = normalizeBossUserId(account.bound_boss_user_id);
  const boundDisplayName = normalizeDisplayName(account.bound_identity);
  const active = account?.status === 'active';
  const boundDisplayKey = boundDisplayName ? boundDisplayName.toLowerCase() : '';
  const liveDisplayKey = liveDisplayName ? liveDisplayName.toLowerCase() : '';

  const evidence = (reason) => ({
    reason,
    expectedBossUserId: boundBossUserId || null,
    actualBossUserId: liveBossUserId || null,
    expected: boundDisplayName || null,
    actual: liveDisplayName || null,
    identity: loginStatus.identity || null,
    at: new Date().toISOString(),
    source
  });

  if (!active) {
    return {
      block: false,
      liveBossUserId,
      liveDisplayName,
      boundBossUserId,
      boundDisplayName,
      backfillBossUserId: null,
      backfillDisplayName: null
    };
  }

  if (boundBossUserId) {
    if (liveBossUserId) {
      if (boundBossUserId !== liveBossUserId) {
        return { block: true, reason: 'boss_identity_changed', evidence: evidence('boss_identity_changed') };
      }
      return { block: false, liveBossUserId, liveDisplayName, boundBossUserId, boundDisplayName };
    }

    if (boundDisplayName && liveDisplayName && boundDisplayKey === liveDisplayKey) {
      return { block: false, liveBossUserId, liveDisplayName, boundBossUserId, boundDisplayName };
    }

    if (boundDisplayName && liveDisplayName && boundDisplayKey !== liveDisplayKey) {
      return { block: true, reason: 'boss_identity_changed', evidence: evidence('boss_identity_changed') };
    }

    return { block: true, reason: 'boss_identity_unverified', evidence: evidence('boss_identity_unverified') };
  }

  if (boundDisplayName) {
    if (!liveDisplayName) {
      return { block: true, reason: 'boss_identity_unverified', evidence: evidence('boss_identity_unverified') };
    }
    if (boundDisplayKey !== liveDisplayKey) {
      return { block: true, reason: 'boss_identity_changed', evidence: evidence('boss_identity_changed') };
    }
    return {
      block: false,
      liveBossUserId,
      liveDisplayName,
      boundBossUserId,
      boundDisplayName,
      backfillBossUserId: liveBossUserId || null,
      backfillDisplayName: liveDisplayName || null
    };
  }

  return {
    block: false,
    liveBossUserId,
    liveDisplayName,
    boundBossUserId,
    boundDisplayName,
    backfillBossUserId: null,
    backfillDisplayName: null
  };
}

module.exports = {
  normalizeBossUserId,
  normalizeDisplayName,
  bossUserIdFromLoginStatus,
  displayNameFromLoginStatus,
  evaluateBossIdentityGuard
};
