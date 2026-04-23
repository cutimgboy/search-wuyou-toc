const test = require('node:test');
const assert = require('node:assert/strict');

const {
  BrowserHealthTracker,
  DEFAULT_BACKOFF_STEPS_MS,
  DEFAULT_MAX_FAILURES
} = require('../src/services/browser-health-tracker');

function createClock(start = 0) {
  let now = start;
  return {
    now: () => now,
    advance(ms) { now += ms; }
  };
}

test('BrowserHealthTracker allows attempt before any failure', () => {
  const tracker = new BrowserHealthTracker({ now: () => 0 });
  assert.equal(tracker.shouldAttempt(42), true);
  assert.equal(tracker.isPermanentlyOffline(42), false);
  assert.equal(tracker.getFailures(42), 0);
});

test('BrowserHealthTracker blocks attempts inside the backoff window', () => {
  const clock = createClock(1_000);
  const tracker = new BrowserHealthTracker({
    now: clock.now,
    backoffStepsMs: [30_000, 60_000, 300_000],
    maxFailures: 3
  });

  tracker.recordFailure(1, 'boom');
  assert.equal(tracker.getFailures(1), 1);
  assert.equal(tracker.shouldAttempt(1), false);

  clock.advance(29_999);
  assert.equal(tracker.shouldAttempt(1), false);

  clock.advance(1);
  assert.equal(tracker.shouldAttempt(1), true);
});

test('BrowserHealthTracker grows the backoff window with each failure', () => {
  const clock = createClock(0);
  const tracker = new BrowserHealthTracker({
    now: clock.now,
    backoffStepsMs: [10, 100, 1_000],
    maxFailures: 10
  });

  tracker.recordFailure(7, 'e1');
  clock.advance(10);
  assert.equal(tracker.shouldAttempt(7), true);

  tracker.recordFailure(7, 'e2');
  clock.advance(10);
  assert.equal(tracker.shouldAttempt(7), false, 'second backoff should be 100ms, not 10ms');
  clock.advance(90);
  assert.equal(tracker.shouldAttempt(7), true);

  tracker.recordFailure(7, 'e3');
  clock.advance(100);
  assert.equal(tracker.shouldAttempt(7), false, 'third backoff should be 1000ms');
  clock.advance(900);
  assert.equal(tracker.shouldAttempt(7), true);

  // Beyond the last step, the final step duration is reused (does not wrap).
  tracker.recordFailure(7, 'e4');
  clock.advance(999);
  assert.equal(tracker.shouldAttempt(7), false);
  clock.advance(1);
  // Still blocked because maxFailures=10 but step is clamped: 1000ms from advance=999+1=1000
  // Confirm the clamp didn't wrap back to 10ms.
  assert.equal(tracker.getFailures(7), 4);
});

test('BrowserHealthTracker marks instance permanently offline after max failures', () => {
  const clock = createClock(0);
  const tracker = new BrowserHealthTracker({
    now: clock.now,
    backoffStepsMs: [1, 1, 1],
    maxFailures: 3
  });

  tracker.recordFailure(5, 'boom1');
  clock.advance(10);
  tracker.recordFailure(5, 'boom2');
  clock.advance(10);
  tracker.recordFailure(5, 'boom3');

  assert.equal(tracker.isPermanentlyOffline(5), true);
  assert.equal(tracker.shouldAttempt(5), false);
  clock.advance(1_000_000);
  assert.equal(tracker.shouldAttempt(5), false, 'permanently offline ignores elapsed time');
});

test('BrowserHealthTracker consumePermanentNotification fires exactly once', () => {
  const tracker = new BrowserHealthTracker({
    now: () => 0,
    backoffStepsMs: [1],
    maxFailures: 2
  });

  assert.equal(tracker.consumePermanentNotification(9), false, 'no state yet');

  tracker.recordFailure(9, 'a');
  assert.equal(tracker.consumePermanentNotification(9), false, 'not yet permanent');

  tracker.recordFailure(9, 'b');
  assert.equal(tracker.consumePermanentNotification(9), true, 'crossed threshold once');
  assert.equal(tracker.consumePermanentNotification(9), false, 'second call suppressed');
});

test('BrowserHealthTracker recordSuccess clears state and reports recovery', () => {
  const tracker = new BrowserHealthTracker({ now: () => 0 });

  assert.equal(tracker.recordSuccess(11), false, 'no prior failures → not a recovery');

  tracker.recordFailure(11, 'x');
  assert.equal(tracker.recordSuccess(11), true, 'was failing → recovery edge');
  assert.equal(tracker.shouldAttempt(11), true);
  assert.equal(tracker.getFailures(11), 0);
});

test('BrowserHealthTracker reset clears state without signalling recovery', () => {
  const tracker = new BrowserHealthTracker({ now: () => 0 });

  tracker.recordFailure(3, 'x');
  tracker.recordFailure(3, 'y');
  tracker.reset(3);

  assert.equal(tracker.getFailures(3), 0);
  assert.equal(tracker.shouldAttempt(3), true);
  assert.equal(tracker.isPermanentlyOffline(3), false);
});

test('BrowserHealthTracker stores the latest failure reason', () => {
  const tracker = new BrowserHealthTracker({ now: () => 0 });
  tracker.recordFailure(4, 'first');
  assert.equal(tracker.getReason(4), 'first');
  tracker.recordFailure(4, 'second');
  assert.equal(tracker.getReason(4), 'second');
  tracker.recordSuccess(4);
  assert.equal(tracker.getReason(4), null);
});

test('BrowserHealthTracker rejects invalid construction arguments', () => {
  assert.throws(() => new BrowserHealthTracker({ backoffStepsMs: [] }),
    /backoffStepsMs/);
  assert.throws(() => new BrowserHealthTracker({ maxFailures: 0 }),
    /maxFailures/);
  assert.throws(() => new BrowserHealthTracker({ maxFailures: 1.5 }),
    /maxFailures/);
});

test('BrowserHealthTracker exports reasonable defaults', () => {
  assert.ok(Array.isArray(DEFAULT_BACKOFF_STEPS_MS));
  assert.ok(DEFAULT_BACKOFF_STEPS_MS.length > 0);
  DEFAULT_BACKOFF_STEPS_MS.forEach((ms) => assert.ok(ms > 0 && Number.isInteger(ms)));
  assert.ok(Number.isInteger(DEFAULT_MAX_FAILURES) && DEFAULT_MAX_FAILURES > 0);
});
