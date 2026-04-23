// In-memory restart backoff for browser_instances health check.
//
// Motivation: when an admin mis-registers a browser instance (e.g. a
// debug_port that is already occupied by another Chrome holding the same
// user_data_dir), ChromeLauncher.ensureRunning keeps failing every
// HEALTH_CHECK_INTERVAL_MS and floods server.log with identical
// "Chrome did not become ready ... after 15 attempts" lines.
//
// This tracker caps the damage: after N consecutive failures we stop
// auto-restarting the instance until an admin explicitly resets it
// (via POST /api/admin/browser-instances/:id/restart), and we surface
// the state via status='permanently_offline' in the DB.
//
// Pure / side-effect-free so it can be unit tested without a DB.

const DEFAULT_BACKOFF_STEPS_MS = [30_000, 60_000, 300_000];
const DEFAULT_MAX_FAILURES = 3;

class BrowserHealthTracker {
  constructor({
    now = () => Date.now(),
    backoffStepsMs = DEFAULT_BACKOFF_STEPS_MS,
    maxFailures = DEFAULT_MAX_FAILURES
  } = {}) {
    if (!Array.isArray(backoffStepsMs) || backoffStepsMs.length === 0) {
      throw new Error('backoffStepsMs must be a non-empty array');
    }
    if (!Number.isInteger(maxFailures) || maxFailures <= 0) {
      throw new Error('maxFailures must be a positive integer');
    }
    this._now = now;
    this._steps = backoffStepsMs;
    this._max = maxFailures;
    this._state = new Map();
  }

  _get(id) {
    let s = this._state.get(id);
    if (!s) {
      s = { failures: 0, nextTryAt: 0, reason: null, notified: false };
      this._state.set(id, s);
    }
    return s;
  }

  // Whether the next health tick should actually invoke ensureRunning.
  shouldAttempt(id) {
    const s = this._state.get(id);
    if (!s) return true;
    if (s.failures >= this._max) return false;
    return this._now() >= s.nextTryAt;
  }

  isPermanentlyOffline(id) {
    const s = this._state.get(id);
    return !!(s && s.failures >= this._max);
  }

  // Returns true only the first time the instance crosses into permanently
  // offline — caller uses this to avoid log-spamming the same line every tick.
  consumePermanentNotification(id) {
    const s = this._state.get(id);
    if (!s) return false;
    if (s.failures < this._max) return false;
    if (s.notified) return false;
    s.notified = true;
    return true;
  }

  recordFailure(id, reason = null) {
    const s = this._get(id);
    s.failures += 1;
    s.reason = reason;
    const stepIdx = Math.min(s.failures - 1, this._steps.length - 1);
    s.nextTryAt = this._now() + this._steps[stepIdx];
  }

  // Returns true iff the instance was previously failing (a recovery edge).
  recordSuccess(id) {
    const s = this._state.get(id);
    const wasFailing = !!(s && (s.failures > 0 || s.notified));
    this._state.delete(id);
    return wasFailing;
  }

  reset(id) {
    this._state.delete(id);
  }

  getReason(id) {
    return this._state.get(id)?.reason || null;
  }

  getFailures(id) {
    return this._state.get(id)?.failures || 0;
  }
}

module.exports = {
  BrowserHealthTracker,
  DEFAULT_BACKOFF_STEPS_MS,
  DEFAULT_MAX_FAILURES
};
