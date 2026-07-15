const test = require('node:test');
const assert = require('node:assert/strict');

const { BossCliRunner } = require('../src/services/boss-cli-runner');

test('BossCliRunner exposes its normalized account CDP endpoint', () => {
  const runner = new BossCliRunner({ env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9224/' } });
  assert.equal(runner.getCdpEndpoint(), 'http://127.0.0.1:9224');
});

test('BossCliRunner bindTarget returns parsed JSON payload from executeCli', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv, options) => {
      calls.push({ argv, options });
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          session: {
            runId: '42',
            targetId: 'boss-1'
          }
        })
      };
    },
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  const payload = await runner.bindTarget({ runId: 42 });

  assert.equal(calls[0].argv[0], 'target');
  assert.equal(calls[0].argv[1], 'bind');
  assert.equal(calls[0].argv[3], '42');
  assert.equal(payload.session.targetId, 'boss-1');
});

test('BossCliRunner bindTarget can pin a newly-created login target', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, session: { runId: '42', targetId: 'boss-login' } })
      };
    }
  });

  await runner.bindTarget({ runId: 42, mode: 'login', targetId: 'boss-login' });

  assert.deepEqual(calls[0], [
    'target', 'bind', '--run-id', '42', '--prefer-chat', '--mode', 'login', '--target-id', 'boss-login'
  ]);
});

test('BossCliRunner clearBossLoginState forwards the login session run id', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, cookiesCleared: true }) };
    }
  });

  const result = await runner.clearBossLoginState({ runId: 'toc-boss-login' });

  assert.deepEqual(calls[0], ['login-clear-state', '--run-id', 'toc-boss-login']);
  assert.equal(result.cookiesCleared, true);
});

test('BossCliRunner bindTarget forwards run-scoped metadata to the CLI', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          session: {
            runId: '42',
            targetId: 'boss-1',
            jobKey: '面点师傅（B0038011）_8eca6cad',
            jobId: 'enc-job-1',
            mode: 'download'
          }
        })
      };
    }
  });

  await runner.bindTarget({
    runId: 42,
    mode: 'download',
    jobKey: '面点师傅（B0038011）_8eca6cad',
    jobId: 'enc-job-1'
  });

  assert.deepEqual(calls[0], [
    'target',
    'bind',
    '--run-id',
    '42',
    '--prefer-chat',
    '--mode',
    'download',
    '--job-key',
    '面点师傅（B0038011）_8eca6cad',
    '--job-id',
    'enc-job-1'
  ]);
});

test('BossCliRunner sendChatImage forwards run id and image path', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, sent: true, verified: true })
      };
    }
  });

  const payload = await runner.sendChatImage({ runId: 42, imagePath: '/tmp/followup.png' });

  assert.deepEqual(calls[0], ['chat-send-image', '--run-id', '42', '--image-path', '/tmp/followup.png']);
  assert.equal(payload.sent, true);
});

test('BossCliRunner listRecommendations forwards limit and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          candidates: [{ name: '张三' }]
        })
      };
    },
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  const payload = await runner.listRecommendations({ runId: 42, limit: 3 });

  assert.deepEqual(calls[0], ['recommend', '--run-id', '42', '--limit', '3']);
  assert.equal(payload.candidates[0].name, '张三');
});

test('BossCliRunner loadMoreRecommendCandidates forwards run id', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, grew: true, beforeTotal: 15, afterTotal: 30 })
      };
    }
  });

  const payload = await runner.loadMoreRecommendCandidates({ runId: 42 });

  assert.deepEqual(calls[0], ['recommend-load-more', '--run-id', '42']);
  assert.equal(payload.grew, true);
});

test('BossCliRunner clickRecommendCard forwards card index and y offset', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, x: 321, y: 246 })
      };
    }
  });

  const payload = await runner.clickRecommendCard({ runId: 42, cardIndex: 2, yOffset: -40 });

  assert.deepEqual(calls[0], [
    'recommend-click-card',
    '--run-id',
    '42',
    '--card-index',
    '2',
    '--y-offset',
    '-40'
  ]);
  assert.equal(payload.x, 321);
});

test('BossCliRunner listJobs parses structured job list result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          jobs: [{ jobName: '健康顾问（B0047007）', encryptJobId: 'enc-job-1' }]
        })
      };
    },
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  const payload = await runner.listJobs({ runId: 42 });

  assert.deepEqual(calls[0], ['joblist', '--run-id', '42']);
  assert.equal(payload.jobs[0].encryptJobId, 'enc-job-1');
});

test('BossCliRunner throws when executeCli exits non-zero', async () => {
  const runner = new BossCliRunner({
    executeCliImpl: async () => ({
      exitCode: 1,
      stderr: 'boss_target_not_found'
    }),
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  await assert.rejects(
    () => runner.bindTarget({ runId: 42 }),
    /boss_target_not_found/
  );
});

test('BossCliRunner getJobDetail forwards job id and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          job: { name: '健康顾问' }
        })
      };
    },
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  const payload = await runner.getJobDetail({ runId: 42, jobId: 'enc-job-1' });

  assert.deepEqual(calls[0], ['job-detail', '--run-id', '42', '--job-id', 'enc-job-1']);
  assert.equal(payload.job.name, '健康顾问');
});

test('BossCliRunner getResumePanel forwards uid and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          resume: { name: '谢东林' }
        })
      };
    },
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  const payload = await runner.getResumePanel({ runId: 42, uid: 'enc-uid-1' });

  assert.deepEqual(calls[0], ['resume-panel', '--run-id', '42', '--uid', 'enc-uid-1']);
  assert.equal(payload.resume.name, '谢东林');
});

test('BossCliRunner getContextSnapshot forwards optional job id and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          page: { shell: 'recommend' },
          job: { encryptJobId: 'enc-job-1', matchesRunJob: true }
        })
      };
    },
    env: {
      DATABASE_URL: 'sqlite::memory:',
    }
  });

  const payload = await runner.getContextSnapshot({ runId: 42, jobId: 'enc-job-1' });

  assert.deepEqual(calls[0], ['context-snapshot', '--run-id', '42', '--job-id', 'enc-job-1']);
  assert.equal(payload.page.shell, 'recommend');
  assert.equal(payload.job.matchesRunJob, true);
});

test('BossCliRunner recommendNextCandidate forwards command and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, direction: 'next' })
      };
    }
  });

  const payload = await runner.recommendNextCandidate({ runId: 42 });

  assert.deepEqual(calls[0], ['recommend-next-candidate', '--run-id', '42']);
  assert.equal(payload.direction, 'next');
});

test('BossCliRunner openChatThread forwards uid and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, opened: true })
      };
    }
  });

  const payload = await runner.openChatThread({ runId: 42, uid: 'enc-uid-1' });

  assert.deepEqual(calls[0], ['chat-open-thread', '--run-id', '42', '--uid', 'enc-uid-1']);
  assert.equal(payload.opened, true);
});

test('BossCliRunner inspectChatThreadState forwards strict candidate identity guard', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, threadOpen: true })
      };
    }
  });

  const payload = await runner.inspectChatThreadState({ runId: 42, strict: true });

  assert.deepEqual(calls[0], ['chat-thread-state', '--run-id', '42', '--strict']);
  assert.equal(payload.threadOpen, true);
});

test('BossCliRunner inspectAttachmentState forwards run id and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, present: true })
      };
    }
  });

  const payload = await runner.inspectAttachmentState({ runId: 42 });

  assert.deepEqual(calls[0], ['attachment-state', '--run-id', '42']);
  assert.equal(payload.present, true);
});

test('BossCliRunner getResumePreviewMeta forwards run id and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          canPreview: true,
          encryptAuthorityId: 'authority-1'
        })
      };
    }
  });

  const payload = await runner.getResumePreviewMeta({ runId: 42 });

  assert.deepEqual(calls[0], ['resume-preview-meta', '--run-id', '42']);
  assert.equal(payload.encryptAuthorityId, 'authority-1');
});

test('BossCliRunner inspectExchangedContactValue forwards run id, contact type, and candidate guard', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, value: '15910405317', source: 'popover' })
      };
    }
  });

  const payload = await runner.inspectExchangedContactValue({
    runId: 42,
    contactType: 'phone',
    expectedUid: 'candidate-a'
  });

  assert.deepEqual(calls[0], [
    'contact-exchanged-value',
    '--run-id',
    '42',
    '--contact-type',
    'phone',
    '--expected-uid',
    'candidate-a'
  ]);
  assert.equal(payload.value, '15910405317');
});

test('BossCliRunner markCandidateUnfit forwards run id and context, parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          clicked: true,
          context: 'recommend_detail',
          verified: true
        })
      };
    }
  });

  const payload = await runner.markCandidateUnfit({ runId: 42, context: 'recommend_detail' });

  assert.deepEqual(calls[0], [
    'mark-candidate-unfit',
    '--run-id',
    '42',
    '--context',
    'recommend_detail'
  ]);
  assert.equal(payload.ok, true);
  assert.equal(payload.clicked, true);
  assert.equal(payload.context, 'recommend_detail');
});

test('BossCliRunner markCandidateUnfit defaults context to recommend_detail when omitted', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({ ok: true, clicked: true, context: 'recommend_detail' })
      };
    }
  });

  await runner.markCandidateUnfit({ runId: 42 });

  assert.deepEqual(calls[0], [
    'mark-candidate-unfit',
    '--run-id',
    '42',
    '--context',
    'recommend_detail'
  ]);
});

test('BossCliRunner markCandidateUnfit propagates non-zero exit as thrown error', async () => {
  const runner = new BossCliRunner({
    executeCliImpl: async () => ({
      exitCode: 1,
      stderr: 'no_unfit_button_found'
    })
  });

  await assert.rejects(
    () => runner.markCandidateUnfit({ runId: 42, context: 'chat_dialog' }),
    /no_unfit_button_found/
  );
});

test('BossCliRunner closeResumeDetail forwards run id and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          closed: true,
          method: 'close_button'
        })
      };
    }
  });

  const payload = await runner.closeResumeDetail({ runId: 42 });

  assert.deepEqual(calls[0], ['resume-close-detail', '--run-id', '42']);
  assert.equal(payload.closed, true);
});

test('BossCliRunner dismissBlockingOverlays forwards run id and parses result', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => {
      calls.push(argv);
      return {
        exitCode: 0,
        stdout: JSON.stringify({
          ok: true,
          dismissedCount: 1
        })
      };
    }
  });

  const payload = await runner.dismissBlockingOverlays({ runId: 42 });

  assert.deepEqual(calls[0], ['dismiss-overlays', '--run-id', '42']);
  assert.equal(payload.dismissedCount, 1);
});

test('BossCliRunner recovers native isolation before mutating orphan CDP input state', async () => {
  const cliCalls = [];
  const nativeCalls = [];
  const events = [];
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async (argv) => {
      cliCalls.push(argv);
      events.push(`cdp:${argv[0]}`);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, ignore: false }) };
    },
    nativeAutomationClient: {
      configured: true,
      async recoverWindowInteraction(payload) {
        nativeCalls.push(payload);
        events.push('native:recover');
        return { ok: true, recovered: true };
      }
    }
  });

  const result = await runner.recoverBrowserWindowInteraction({ runId: 41 });

  assert.equal(result.ok, true);
  assert.deepEqual(cliCalls, [
    ['release-input-guards', '--run-id', '41'],
    ['set-ignore-input-events', '--run-id', '41', '--ignore', 'false']
  ]);
  assert.deepEqual(nativeCalls, [{ endpoint: 'http://127.0.0.1:9225' }]);
  assert.deepEqual(events, [
    'native:recover',
    'cdp:release-input-guards',
    'cdp:set-ignore-input-events'
  ]);
  assert.equal(result.cdpRecovery.recovered, true);
});

test('BossCliRunner does not mutate CDP when native recovery reports an active lease', async () => {
  const cliCalls = [];
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async (argv) => {
      cliCalls.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
    },
    nativeAutomationClient: {
      configured: true,
      async recoverWindowInteraction() {
        const error = new Error('Browser window is actively isolated');
        error.code = 'window_recovery_busy';
        throw error;
      }
    }
  });

  await assert.rejects(
    runner.recoverBrowserWindowInteraction({ runId: 42 }),
    (error) => error.code === 'window_recovery_busy'
  );
  assert.deepEqual(cliCalls, []);
});

test('BossCliRunner preserves orphan CDP state when native recovery is unavailable', async () => {
  const cliCalls = [];
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async (argv) => {
      cliCalls.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true }) };
    },
    nativeAutomationClient: { configured: false }
  });

  await assert.rejects(
    runner.recoverBrowserWindowInteraction({ runId: 43 }),
    /native_automation_bridge_unavailable/
  );
  assert.deepEqual(cliCalls, []);
});

test('BossCliRunner treats an orphan run without a bound session as never CDP-isolated', async () => {
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async (argv) => argv[0] === 'release-input-guards'
      ? { exitCode: 0, stdout: JSON.stringify({ ok: true, released: 0 }) }
      : {
          exitCode: 1,
          stderr: "ENOENT: no such file or directory, open '/tmp/boss-session-99.json'"
        },
    nativeAutomationClient: {
      configured: true,
      async recoverWindowInteraction() {
        throw new Error('browser_window_isolation_no_listening_pid');
      }
    }
  });

  const result = await runner.recoverBrowserWindowInteraction({ runId: 99 });

  assert.equal(result.ok, true);
  assert.equal(result.cdpRecovery.skipped, 'run_session_missing');
  assert.equal(result.nativeRecovery.skipped, 'browser_window_unavailable');
});

test('BossCliRunner treats an absent browser process as having no orphan input lease', async () => {
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async (argv) => argv[0] === 'release-input-guards'
      ? { exitCode: 0, stdout: JSON.stringify({ ok: true, released: 0 }) }
      : { exitCode: 1, stderr: 'connect ECONNREFUSED 127.0.0.1:9225' },
    nativeAutomationClient: {
      configured: true,
      async recoverWindowInteraction() {
        throw new Error('browser_window_isolation_no_listening_pid');
      }
    }
  });

  const result = await runner.recoverBrowserWindowInteraction({ runId: 100 });

  assert.equal(result.cdpRecovery.skipped, 'browser_target_unavailable');
  assert.equal(result.nativeRecovery.skipped, 'browser_window_unavailable');
});

test('BossCliRunner acquires native window isolation for its own account endpoint', async () => {
  const calls = [];
  const cliCalls = [];
  const runner = new BossCliRunner({
    env: {
      BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9224',
      TOC_NATIVE_AUTOMATION_BRIDGE_URL: 'http://127.0.0.1:54323',
      TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN: 'native-token'
    },
    executeCliImpl: async (argv) => {
      cliCalls.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, mechanism: 'cdp_session_guard' }) };
    },
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation(payload) {
        calls.push(payload);
        return { leaseToken: 'window-1', release: async () => true };
      }
    }
  });

  const lease = await runner.acquireBrowserWindowIsolation({ runId: 42 });
  assert.equal(lease.leaseToken, 'window-1');
  assert.equal(lease.inputGuardVerified, true);
  assert.deepEqual(calls, [{ endpoint: 'http://127.0.0.1:9224', owner: 'run-42' }]);
  assert.deepEqual(cliCalls[0], ['acquire-input-guard', '--run-id', '42']);

  await lease.release();
  assert.deepEqual(cliCalls[1], ['release-input-guards', '--run-id', '42']);
});

test('BossCliRunner holds one shared CDP input guard across run commands until lease release', async () => {
  const cliCalls = [];
  const dependencySnapshots = [];
  const sharedCliDependencies = { cdpClient: { name: 'shared-cdp' }, sessionStore: { name: 'shared-session' } };
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    cliDependencies: sharedCliDependencies,
    executeCliImpl: async (argv, options) => {
      cliCalls.push(argv);
      dependencySnapshots.push(options.dependencies);
      if (argv[0] === 'target' && argv[1] === 'inspect') {
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, currentUrl: 'https://www.zhipin.com/web/chat/index' }) };
      }
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, mechanism: 'cdp_session_guard', targetId: 'boss-1' }) };
    },
    nativeAutomationClient: { configured: false }
  });

  const lease = await runner.acquireBrowserWindowIsolation({ runId: 77 });
  assert.ok(lease);
  assert.equal(lease.inputGuardAcquired, true);
  assert.equal(lease.leaseToken, 'cdp-guard-77');
  await runner.inspectTarget({ runId: 77 });
  await lease.release();

  assert.deepEqual(cliCalls, [
    ['acquire-input-guard', '--run-id', '77'],
    ['target', 'inspect', '--run-id', '77'],
    ['release-input-guards', '--run-id', '77']
  ]);
  assert.equal(dependencySnapshots.length, 3);
  assert.ok(dependencySnapshots.every((dependencies) => dependencies === sharedCliDependencies),
    'every command in the run must reuse the same CDP client that owns the guard connection');
});

test('BossCliRunner releases the persistent CDP guard when native acquisition fails', async () => {
  const cliCalls = [];
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async (argv) => {
      cliCalls.push(argv);
      return { exitCode: 0, stdout: JSON.stringify({ ok: true, mechanism: 'cdp_session_guard' }) };
    },
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation() { throw new Error('native_freeze_failed'); }
    }
  });

  await assert.rejects(
    () => runner.acquireBrowserWindowIsolation({ runId: 78 }),
    /native_freeze_failed/
  );
  assert.deepEqual(cliCalls, [
    ['acquire-input-guard', '--run-id', '78'],
    ['release-input-guards', '--run-id', '78']
  ]);
});

test('BossCliRunner exposes a failed native-lease rollback to the run safety gate', async () => {
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    // 守卫验证失败 → CDP 层无效;native 又是 non-Windows no-op → 整体不可用,进入回滚。
    executeCliImpl: async () => ({ exitCode: 1, stderr: 'guard_verify_failed' }),
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation() {
        return {
          leaseToken: 'native-noop',
          result: { skipped: 'non_windows_isolation_unsupported' },
          async release() { throw new Error('native_unfreeze_failed'); }
        };
      }
    }
  });

  await assert.rejects(
    () => runner.acquireBrowserWindowIsolation({ runId: 81 }),
    (error) => {
      assert.match(error.message, /browser_window_isolation_unavailable/);
      assert.match(error.rollbackError?.message || '', /native_unfreeze_failed/);
      return true;
    }
  );
});

test('BossCliRunner surfaces a native-acquire rollbackError (bridge freeze+unfreeze both failed) to the gate', async () => {
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, mechanism: 'cdp_session_guard' }) }),
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation() {
        const error = new Error('window_isolation_failed');
        error.rollbackError = new Error('unfreeze_powershell_dead');
        throw error;
      }
    }
  });

  await assert.rejects(
    () => runner.acquireBrowserWindowIsolation({ runId: 84 }),
    (error) => {
      assert.match(error.message, /window_isolation_failed/);
      assert.match(error.rollbackError?.message || '', /unfreeze_powershell_dead/);
      return true;
    }
  );
});

test('BossCliRunner rejects a non-Windows native no-op when CDP guard verification is unavailable', async () => {
  let nativeReleased = false;
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async () => ({ exitCode: 1, stderr: 'guard_verify_failed' }),
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation() {
        return {
          leaseToken: 'native-noop',
          result: { skipped: 'non_windows_isolation_unsupported' },
          async release() { nativeReleased = true; }
        };
      }
    }
  });

  await assert.rejects(
    () => runner.acquireBrowserWindowIsolation({ runId: 80 }),
    /browser_window_isolation_unavailable/
  );
  assert.equal(nativeReleased, true);
});

test('BossCliRunner retries native window unfreeze before releasing the lease', async () => {
  let nativeReleaseAttempts = 0;
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true }) }),
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation() {
        return {
          leaseToken: 'native-retry',
          async release() {
            nativeReleaseAttempts += 1;
            if (nativeReleaseAttempts === 1) throw new Error('native_unfreeze_transient');
            return true;
          }
        };
      }
    }
  });

  const lease = await runner.acquireBrowserWindowIsolation({ runId: 82 });
  const released = await lease.release();

  assert.equal(released, true);
  assert.equal(nativeReleaseAttempts, 2);
});

test('BossCliRunner release rejects when native window unfreeze fails', async () => {
  const runner = new BossCliRunner({
    env: { BOSS_CDP_ENDPOINT: 'http://127.0.0.1:9225' },
    executeCliImpl: async () => ({ exitCode: 0, stdout: JSON.stringify({ ok: true, mechanism: 'cdp_session_guard' }) }),
    nativeAutomationClient: {
      configured: true,
      async acquireWindowIsolation() {
        return { leaseToken: 'window-9', release: async () => { throw new Error('native_unfreeze_failed'); } };
      }
    }
  });

  const lease = await runner.acquireBrowserWindowIsolation({ runId: 79 });
  await assert.rejects(() => lease.release(), /native_unfreeze_failed/);
});

test('BossCliRunner release rejects when the persistent CDP guard cannot be released', async () => {
  let commandCount = 0;
  const runner = new BossCliRunner({
    env: {},
    executeCliImpl: async () => {
      commandCount += 1;
      if (commandCount === 1) return { exitCode: 0, stdout: JSON.stringify({ ok: true, mechanism: 'cdp_session_guard' }) };
      return { exitCode: 1, stderr: 'cdp_guard_release_failed' };
    },
    nativeAutomationClient: { configured: false }
  });

  const lease = await runner.acquireBrowserWindowIsolation({ runId: 83 });
  await assert.rejects(() => lease.release(), /cdp_guard_release_failed/);
});

test('BossCliRunner bringToFront is a no-op under focus emulation default (never raises the window)', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => { calls.push(argv); return { exitCode: 0, stdout: '{}' }; },
    env: {}
  });

  const result = await runner.bringToFront({ runId: 42 });

  assert.equal(calls.length, 0);
  assert.equal(result.skipped, 'focus_emulation');
});

test('BossCliRunner bringToFront falls back to Page.bringToFront when BOSS_BROWSER_FOCUS_EMULATION=0', async () => {
  const calls = [];
  const runner = new BossCliRunner({
    executeCliImpl: async (argv) => { calls.push(argv); return { exitCode: 0, stdout: JSON.stringify({ ok: true }) }; },
    env: { BOSS_BROWSER_FOCUS_EMULATION: '0' }
  });

  await runner.bringToFront({ runId: 42 });

  assert.deepEqual(calls[0], ['bring-to-front', '--run-id', '42']);
});
