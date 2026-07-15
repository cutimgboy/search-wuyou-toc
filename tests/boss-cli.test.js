const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const { executeCli, parseArgs } = require('../scripts/boss-cli');

function tinyPngForCli() {
  return Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082',
    'hex'
  );
}

test('parseArgs requires a command group and subcommand', () => {
  assert.throws(
    () => parseArgs([]),
    /Missing command/
  );

  assert.throws(
    () => parseArgs(['target']),
    /Missing subcommand/
  );
});

test('target bind stores the current boss target in the session', async () => {
  const writes = [];
  const stdout = createWritable();
  const stderr = createWritable();

  const result = await executeCli(['target', 'bind', '--run-id', '92'], {
    stdout,
    stderr,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      cdpClient: {
        resolveBossTarget: async () => ({
          id: 'boss-1',
          url: 'https://www.zhipin.com/web/chat/recommend?jobid=1'
        })
      },
      sessionStore: {
        bindTarget: async (runId, payload) => {
          writes.push({ runId, payload });
          return {
            runId,
            ...payload,
            epoch: 0,
            lastOwner: 'boss-cli'
          };
        }
      }
    }
  });

  assert.equal(result.exitCode, 0);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].runId, '92');
  assert.equal(writes[0].payload.targetId, 'boss-1');
  assert.match(stdout.output, /"targetId": "boss-1"/);
  assert.equal(stderr.output, '');
});

test('target bind creates a login target when Chrome has no BOSS page', async () => {
  const writes = [];
  const created = [];
  const result = await executeCli(['target', 'bind', '--run-id', 'login-1', '--mode', 'login'], {
    stdout: createWritable(),
    stderr: createWritable(),
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      cdpClient: {
        async resolveBossTarget() { throw new Error('boss_target_not_found'); },
        async createTarget(url) {
          created.push(url);
          return { id: 'boss-login', url };
        }
      },
      sessionStore: {
        async bindTarget(runId, payload) {
          writes.push({ runId, payload });
          return { runId, ...payload };
        }
      }
    }
  });

  assert.equal(result.exitCode, 0);
  assert.deepEqual(created, ['https://www.zhipin.com/web/user/']);
  assert.equal(writes[0].payload.targetId, 'boss-login');
});

test('login-clear-state clears cookies and browser storage for the bound BOSS target', async () => {
  const calls = [];
  const result = await executeCli(['login-clear-state', '--run-id', 'login-1'], {
    stdout: createWritable(),
    stderr: createWritable(),
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: {
        async loadSession() { return { targetId: 'boss-login' }; }
      },
      browserCommands: {
        async clearBossLoginState(payload) {
          calls.push(payload);
          return { ok: true, cookiesCleared: true, storageCleared: true };
        }
      }
    }
  });

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-login');
  assert.equal(calls[0].urlPrefix, 'https://www.zhipin.com/');
});

test('target bind persists optional run-scoped job metadata in the session', async () => {
  const writes = [];

  const result = await executeCli(
    ['target', 'bind', '--run-id', '230', '--job-key', '面点师傅（B0038011）_8eca6cad', '--job-id', 'enc-job-1'],
    {
      stdout: createWritable(),
      stderr: createWritable(),
      env: {
        DATABASE_URL: 'sqlite::memory:',
      },
      dependencies: {
        cdpClient: {
          resolveBossTarget: async () => ({
            id: 'boss-1',
            url: 'https://www.zhipin.com/web/chat/index'
          })
        },
        sessionStore: {
          bindTarget: async (runId, payload) => {
            writes.push({ runId, payload });
            return {
              runId,
              ...payload,
              epoch: 0,
              lastOwner: 'boss-cli'
            };
          }
        }
      }
    }
  );

  assert.equal(result.exitCode, 0);
  assert.deepEqual(writes[0], {
    runId: '230',
    payload: {
      targetId: 'boss-1',
      tabUrl: 'https://www.zhipin.com/web/chat/index',
      jobKey: '面点师傅（B0038011）_8eca6cad',
      jobId: 'enc-job-1',
      mode: null,
      lastOwner: 'boss-cli'
    }
  });
});

test('target inspect returns the bound session plus the current url', async () => {
  const stdout = createWritable();

  const result = await executeCli(['target', 'inspect', '--run-id', '41'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '41',
          targetId: 'boss-1',
          epoch: 3,
          lastOwner: 'chrome-devtools'
        })
      },
      browserCommands: {
        getUrl: async () => 'https://www.zhipin.com/web/chat/index'
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(payload.session.targetId, 'boss-1');
  assert.equal(payload.currentUrl, 'https://www.zhipin.com/web/chat/index');
});

test('standalone CLI rejects input-guard acquire because process exit cannot hold the lease', async () => {
  const stderr = createWritable();
  const result = await executeCli(['acquire-input-guard', '--run-id', '41'], {
    stdout: createWritable(),
    stderr,
    env: {}
  });

  assert.equal(result.exitCode, 1);
  assert.match(stderr.output, /boss_input_guard_requires_shared_client/);
});

test('shared CLI dependencies keep an acquired input guard across commands until explicit release', async () => {
  let guardActive = false;
  let releaseCalls = 0;
  const dependencies = {
    cdpClient: {},
    sessionStore: {
      async loadSession() {
        return { targetId: 'boss-1', tabUrl: 'https://www.zhipin.com/web/chat/index' };
      }
    },
    browserCommands: {
      async acquireInputGuard() {
        guardActive = true;
        return { ok: true, mechanism: 'cdp_session_guard', targetId: 'boss-1' };
      },
      async releaseInputGuards() {
        guardActive = false;
        releaseCalls += 1;
        return { ok: true, released: 1 };
      },
      async getUrl() {
        assert.equal(guardActive, true, 'guard must remain active between CLI commands');
        return 'https://www.zhipin.com/web/chat/index';
      }
    }
  };
  const options = {
    stdout: createWritable(),
    stderr: createWritable(),
    env: { DATABASE_URL: 'sqlite::memory:', BOSS_INPUT_GUARD: 'true' },
    dependencies
  };

  assert.equal((await executeCli(['acquire-input-guard', '--run-id', '41'], options)).exitCode, 0);
  assert.equal(guardActive, true);
  assert.equal(releaseCalls, 0, 'executeCli must not release a caller-owned CdpClient');
  assert.equal((await executeCli(['target', 'inspect', '--run-id', '41'], options)).exitCode, 0);
  assert.equal((await executeCli(['release-input-guards', '--run-id', '41'], options)).exitCode, 0);
  assert.equal(guardActive, false);
  assert.equal(releaseCalls, 1);
});

test('chat-send-image validates image and calls browser command', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'search-boss-cli-image-'));
  const imagePath = path.join(dir, 'followup.png');
  fs.writeFileSync(imagePath, tinyPngForCli());
  const calls = [];
  const stdout = createWritable();
  const nativeAutomationClient = { configured: true };

  const result = await executeCli(['chat-send-image', '--run-id', '41', '--image-path', imagePath], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      nativeAutomationClient,
      sessionStore: {
        loadSession: async () => ({
          runId: '41',
          targetId: 'boss-1',
          epoch: 3,
          lastOwner: 'chrome-devtools'
        })
      },
      browserCommands: {
        sendChatImage: async (payload) => {
          calls.push(payload);
          return { sent: true, verified: true, messageType: 'image' };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.sent, true);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(calls[0].imagePath, imagePath);
  assert.equal(calls[0].mimeType, 'image/png');
  assert.equal(calls[0].nativeAutomationClient, nativeAutomationClient);
});

test('joblist reads all jobs through data/list API using the bound target', async () => {
  const calls = [];
  const stdout = createWritable();

  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '7',
          targetId: 'boss-1',
          epoch: 2
        })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload);
          return {
            zpData: {
              data: [
                {
                  jobName: '健康顾问',
                  lowSalary: 8,
                  highSalary: 10,
                  experienceName: '3-5年',
                  degreeName: '本科',
                  locationName: '重庆',
                  jobStatus: 0,
                  encryptId: 'enc-job-1'
                }
              ]
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(
    calls[0].url,
    'https://www.zhipin.com/wapi/zpjob/job/data/list?type=0&page=1'
  );
  assert.equal(payload.jobs[0].jobName, '健康顾问');
  assert.equal(payload.jobs[0].salary, '8-10K'); // 无 salaryDesc 时回退到 lowSalary-highSalary 拼装
  assert.equal(payload.jobs[0].degreeName, '本科');
  assert.equal(payload.jobs[0].experienceName, '3-5年');
  assert.equal(payload.jobs[0].status, 'online');
  assert.equal(payload.jobs[0].encryptJobId, 'enc-job-1');
});

test('joblist uses BOSS status buckets: open/pending/audit_failed/closed', async () => {
  const stdout = createWritable();
  // 待开放/审核岗故意给 jobStatus=0(长得像开放):状态必须由桶归属决定,
  // 不得被 type=0 兜底的 jobStatus 猜测盖回开放(P1 回归:旧 fixture 用 jobStatus=2 掩蓔了此分支)。
  const byType = {
    0: [
      { jobName: '开放岗位', jobStatus: 0, encryptId: 'enc-open' },
      { jobName: '待开放岗位', jobStatus: 0, encryptId: 'enc-pending' },
      { jobName: '审核失败岗位', jobStatus: 0, encryptId: 'enc-audit' },
      { jobName: '已关闭岗位', jobStatus: 1, encryptId: 'enc-closed' }
    ],
    5: [{ jobName: '开放岗位', jobStatus: 0, encryptId: 'enc-open' }],
    6: [{ jobName: '待开放岗位', jobStatus: 0, encryptId: 'enc-pending' }],
    7: [{ jobName: '审核失败岗位', jobStatus: 0, encryptId: 'enc-audit' }],
    8: [{ jobName: '已关闭岗位', jobStatus: 1, encryptId: 'enc-closed' }]
  };
  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: { loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 }) },
      browserCommands: {
        bossFetch: async (payload) => {
          const type = Number(payload.url.match(/[?&]type=(\d+)/)?.[1] || 0);
          return { zpData: { hasMore: false, data: byType[type] || [] } };
        }
      }
    }
  });
  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  const byId = Object.fromEntries(payload.jobs.map((j) => [j.encryptJobId, j]));
  assert.equal(byId['enc-open'].status, 'online');
  assert.equal(byId['enc-open'].statusLabel, '开放中');
  assert.equal(byId['enc-pending'].status, 'pending_open');
  assert.equal(byId['enc-pending'].statusLabel, '待开放');
  assert.equal(byId['enc-audit'].status, 'audit_failed');
  assert.equal(byId['enc-audit'].statusLabel, '审核未通过');
  assert.equal(byId['enc-closed'].status, 'closed');
  assert.equal(byId['enc-closed'].statusLabel, '已关闭');
  assert.equal(byId['enc-closed'].jobStatus, 1, '原始码仍透出用于诊断');
  assert.equal(byId['enc-closed'].jobListType, 8);
});

test('joblist 状态桶结果压过 type=0 兜底;仅同为具体桶时才 fail-open 保开放', async () => {
  const stdout = createWritable();
  const byType = {
    0: [
      { jobName: '待开放岗', jobStatus: 0, encryptId: 'enc-p' },
      { jobName: '已关闭岗', jobStatus: 0, encryptId: 'enc-c' },
      { jobName: '漂移岗', jobStatus: 1, encryptId: 'enc-drift' }
    ],
    // enc-p/enc-c 虽带 jobStatus=0,但桶归属说了算
    5: [{ jobName: '漂移岗', jobStatus: 1, encryptId: 'enc-drift' }],
    6: [
      { jobName: '待开放岗', jobStatus: 0, encryptId: 'enc-p' },
      // 降级态(桶语义漂移,同一职位落进多个具体桶):同级之间 fail-open 保开放
      { jobName: '漂移岗', jobStatus: 1, encryptId: 'enc-drift' }
    ],
    8: [
      { jobName: '已关闭岗', jobStatus: 0, encryptId: 'enc-c' },
      { jobName: '漂移岗', jobStatus: 1, encryptId: 'enc-drift' }
    ]
  };
  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: { loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 }) },
      browserCommands: {
        bossFetch: async (payload) => {
          const type = Number(payload.url.match(/[?&]type=(\d+)/)?.[1] || 0);
          return { zpData: { hasMore: false, data: byType[type] || [] } };
        }
      }
    }
  });
  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  const byId = Object.fromEntries(payload.jobs.map((j) => [j.encryptJobId, j]));
  assert.equal(byId['enc-p'].status, 'pending_open', 'type=0 的 jobStatus=0 不得盖回开放');
  assert.equal(byId['enc-c'].status, 'closed', 'type=0 的 jobStatus=0 不得盖回开放');
  assert.equal(byId['enc-drift'].status, 'online', '同为具体桶时 fail-open 保开放(错判开放仅浪费配额,错判关闭会漏招)');
});

test('joblist 对不落任何状态桶的异常行按 jobStatus 兜底(0=开放,其余=已关闭)', async () => {
  const stdout = createWritable();
  // 状态桶全空但全量桶有职位的异常场景:未进「开放中」桶的职位不得被寻源,
  // jobStatus=1 真机实测为已关闭(不能再沿用旧的 0/1 都算开放)。
  const byType = {
    0: [
      { jobName: '开放岗', jobStatus: 0, encryptId: 'enc-a' },
      { jobName: '已关闭岗', jobStatus: 1, encryptId: 'enc-b' },
      { jobName: '已下线岗', jobStatus: 3, encryptId: 'enc-c' }
    ]
  };
  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: { loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 }) },
      browserCommands: {
        bossFetch: async (payload) => {
          const type = Number(payload.url.match(/[?&]type=(\d+)/)?.[1] || 0);
          return { zpData: { hasMore: false, data: byType[type] || [] } };
        }
      }
    }
  });
  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  const byId = Object.fromEntries(payload.jobs.map((j) => [j.encryptJobId, j]));
  assert.equal(byId['enc-a'].status, 'online');
  assert.equal(byId['enc-b'].status, 'closed');
  assert.equal(byId['enc-c'].status, 'closed');
});

test('joblist prefers BOSS salaryDesc/degreeName display text over raw codes', async () => {
  const stdout = createWritable();

  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 })
      },
      browserCommands: {
        bossFetch: async () => ({
          zpData: {
            data: [
              {
                jobName: 'AI产品经理',
                lowSalary: 30,
                highSalary: 45,
                salaryDesc: '30-45K·15薪',
                salaryMonth: 15,
                experienceName: '5-10年',
                degreeName: '本科',
                locationName: '重庆',
                jobStatus: 0,
                encryptId: 'enc-job-9'
              }
            ]
          }
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  // salaryDesc 完整文案优先于 lowSalary-highSalary 拼装,保留「·N薪」
  assert.equal(payload.jobs[0].salary, '30-45K·15薪');
  assert.equal(payload.jobs[0].salaryMonth, 15);
  assert.equal(payload.jobs[0].degreeName, '本科');
  assert.equal(payload.jobs[0].experienceName, '5-10年');
});

test('joblist paginates through all pages until hasMore is false', async () => {
  const calls = [];
  const stdout = createWritable();
  const pages = {
    '0:1': { zpData: { hasMore: true, totalSize: 2, data: [{ jobName: '职位A', jobStatus: 0, encryptId: 'job-a' }] } },
    '0:2': { zpData: { hasMore: false, totalSize: 2, data: [{ jobName: '职位B', jobStatus: 0, encryptId: 'job-b' }] } }
  };

  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);
          const typeMatch = payload.url.match(/[?&]type=(\d+)/);
          const pageMatch = payload.url.match(/[?&]page=(\d+)/);
          return pages[`${typeMatch ? Number(typeMatch[1]) : 0}:${pageMatch ? Number(pageMatch[1]) : 1}`] || { zpData: { hasMore: false, data: [] } };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  // 翻页直到 hasMore=false,两页职位都被收集(>20 个开放职位不再漏同步)
  assert.equal(payload.jobs.length, 2);
  assert.equal(payload.jobs[0].encryptJobId, 'job-a');
  assert.equal(payload.jobs[1].encryptJobId, 'job-b');
  const type0Calls = calls.filter((url) => /[?&]type=0/.test(url));
  assert.equal(type0Calls.length, 2);
  assert.match(type0Calls[0], /[?&]page=1/);
  assert.match(type0Calls[1], /[?&]page=2/);
  for (const type of [5, 6, 7, 8]) {
    assert.equal(calls.some((url) => url.includes(`type=${type}`)), true, `sync should read BOSS status bucket ${type}`);
  }
});

test('joblist syncs non-open jobs from BOSS closed bucket', async () => {
  const calls = [];
  const stdout = createWritable();
  const byType = {
    0: [
      { jobName: '开放中岗位', jobStatus: 0, encryptId: 'job-open' },
      { jobName: '已关闭岗位', jobStatus: 1, encryptId: 'job-closed' }
    ],
    5: [{ jobName: '开放中岗位', jobStatus: 0, encryptId: 'job-open' }],
    8: [{ jobName: '已关闭岗位', jobStatus: 1, encryptId: 'job-closed' }]
  };

  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);
          const type = Number(payload.url.match(/[?&]type=(\d+)/)?.[1] || 0);
          return { zpData: { hasMore: false, data: byType[type] || [] } };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  const byId = Object.fromEntries(payload.jobs.map((j) => [j.encryptJobId, j]));
  assert.equal(byId['job-open'].status, 'online');
  assert.equal(byId['job-closed'].status, 'closed');
  assert.deepEqual(calls, [0, 5, 6, 7, 8].map((type) => `https://www.zhipin.com/wapi/zpjob/job/data/list?type=${type}&page=1`));
});

test('joblist dedupes jobs when an out-of-range page returns fallback rows', async () => {
  const stdout = createWritable();
  // 模拟 BOSS 对越界 page 兜底返回重复职位(已实测 page=2 在仅 2 条时仍回数据),
  // 验证按 encryptId 去重不会把同一职位落库两次。
  const pages = {
    1: { zpData: { hasMore: true, data: [{ jobName: 'A', jobStatus: 0, encryptId: 'job-a' }] } },
    2: { zpData: { hasMore: false, data: [{ jobName: 'A', jobStatus: 0, encryptId: 'job-a' }] } }
  };

  const result = await executeCli(['joblist', '--run-id', '7'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '7', targetId: 'boss-1', epoch: 2 })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          const m = payload.url.match(/[?&]page=(\d+)/);
          return pages[m ? Number(m[1]) : 1] || { zpData: { hasMore: false, data: [] } };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.jobs.length, 1); // 重复职位被去重
  assert.equal(payload.jobs[0].encryptJobId, 'job-a');
});

test('recommend returns structured candidate rows from the current target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recommend', '--run-id', '9', '--limit', '1'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '9',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);
          if (payload.url.includes('/friend/label/get')) {
            return {
              code: 0,
              zpData: {
                labels: [{ labelId: 1, label: '活跃' }]
              }
            };
          }

          return {
            zpData: {
              friendList: [
                {
                  name: '张三',
                  jobName: '健康顾问',
                  lastTime: '刚刚',
                  relationLabelList: [1],
                  encryptUid: 'enc-uid-1',
                  securityId: 'sec-1',
                  encryptJobId: 'enc-job-1'
                }
              ]
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls.length, 2);
  assert.match(calls[0], /friend\/label\/get/);
  assert.match(calls[1], /greetRecSortList/);
  assert.equal(payload.candidates[0].name, '张三');
  assert.equal(payload.candidates[0].labels, '活跃');
});

test('recommend-pager triggers a real-click pager action on the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recommend-pager', '--run-id', '10', '--direction', 'next'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '10',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        clickRecommendPager: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            direction: 'next',
            x: 120,
            y: 240
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(calls[0].direction, 'next');
  assert.equal(payload.direction, 'next');
  assert.equal(payload.x, 120);
});

test('recommend-click-card clicks a recomputed card point on the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recommend-click-card', '--run-id', '10', '--card-index', '2', '--y-offset', '-40'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '10',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        clickRecommendCard: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            cardIndex: 2,
            x: 321,
            y: 246
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(calls[0].cardIndex, 2);
  assert.equal(calls[0].yOffset, -40);
  assert.equal(payload.x, 321);
  assert.equal(payload.y, 246);
});

test('recommend-state returns deterministic recommend detail signals for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recommend-state', '--run-id', '11'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '11',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        inspectRecommendState: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            detailOpen: true,
            nextVisible: true,
            prevVisible: true,
            similarCandidatesVisible: true
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(payload.detailOpen, true);
  assert.equal(payload.nextVisible, true);
  assert.equal(payload.similarCandidatesVisible, true);
});

test('recommend-detail returns deterministic nested detail summary for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recommend-detail', '--run-id', '12'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '12',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        inspectRecommendDetail: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            name: '王庭',
            currentActionText: '继续沟通',
            hasExperienceSection: true,
            hasEducationSection: true
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(payload.name, '王庭');
  assert.equal(payload.currentActionText, '继续沟通');
  assert.equal(payload.hasExperienceSection, true);
});

test('context-snapshot returns normalized structured page facts for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['context-snapshot', '--run-id', '12', '--job-id', 'enc-job-1'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '12',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        inspectContextSnapshot: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            page: {
              url: 'https://www.zhipin.com/web/chat/recommend?jobid=enc-job-1',
              title: '推荐牛人',
              shell: 'recommend'
            },
            job: {
              encryptJobId: 'enc-job-1',
              jobName: '健康顾问',
              matchesRunJob: true
            },
            candidate: {
              bossEncryptGeekId: 'geek-1',
              name: '王庭',
              inDetail: true
            },
            thread: {
              encryptUid: 'uid-1',
              isUnread: false
            },
            attachment: {
              present: false,
              buttonEnabled: false
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(calls[0].jobId, 'enc-job-1');
  assert.equal(payload.page.shell, 'recommend');
  assert.equal(payload.job.matchesRunJob, true);
  assert.equal(payload.candidate.name, '王庭');
});

test('recommend-next-candidate reuses the pager helper and returns the resulting direction', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recommend-next-candidate', '--run-id', '14'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '14',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        clickRecommendPager: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            direction: 'next',
            x: 88,
            y: 99
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].direction, 'next');
  assert.equal(payload.direction, 'next');
});

test('chat-open-thread opens a chat row for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['chat-open-thread', '--run-id', '15', '--uid', 'enc-uid-9'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '15',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        openChatThread: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            uid: 'enc-uid-9',
            opened: true
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].uid, 'enc-uid-9');
  assert.equal(payload.opened, true);
});

test('chat-open-thread persists selected uid after a successful open', async () => {
  const writes = [];
  const stdout = createWritable();

  const result = await executeCli(['chat-open-thread', '--run-id', '15', '--uid', 'enc-uid-9'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '15',
          targetId: 'boss-1',
          epoch: 0,
          selectedUid: null,
          lastOwner: 'boss-cli'
        }),
        saveSession: async (runId, session) => {
          writes.push({ runId, session });
          return session;
        }
      },
      browserCommands: {
        bossFetch: async () => ({
          zpData: {
            friendList: [
              {
                encryptUid: 'enc-uid-9',
                name: '谢小洪',
                jobName: '面点师傅（B0038011）',
                lastTime: '13:50',
                lastMessageInfo: { text: '你好' }
              }
            ]
          }
        }),
        openChatThread: async () => ({
          ok: true,
          uid: 'enc-uid-9',
          opened: true
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.opened, true);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].runId, '15');
  assert.equal(writes[0].session.selectedUid, 'enc-uid-9');
});

test('chat-thread-state returns normalized thread facts for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['chat-thread-state', '--run-id', '16'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '16',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        inspectChatThreadState: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            threadOpen: true,
            activeUid: 'enc-uid-3',
            uid: 546910300,
            attachmentPresent: true
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(payload.threadOpen, true);
  assert.equal(payload.uid, 546910300);
  assert.equal(payload.attachmentPresent, true);
});

test('chat-thread-state falls back to the session selected uid when the DOM omits activeUid', async () => {
  const stdout = createWritable();

  const result = await executeCli(['chat-thread-state', '--run-id', '16'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '16',
          targetId: 'boss-1',
          epoch: 0,
          selectedUid: 'enc-uid-3'
        })
      },
      browserCommands: {
        inspectChatThreadState: async () => ({
          ok: true,
          threadOpen: true,
          activeUid: '',
          attachmentPresent: true
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.threadOpen, true);
  assert.equal(payload.activeUid, 'enc-uid-3');
});

test('chat-thread-state strict mode never trusts the stale session selected uid', async () => {
  const stdout = createWritable();
  const stderr = createWritable();

  const result = await executeCli(['chat-thread-state', '--run-id', '16', '--strict'], {
    stdout,
    stderr,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '16',
          targetId: 'boss-1',
          selectedUid: 'stale-selected-uid'
        })
      },
      browserCommands: {
        inspectChatThreadState: async () => ({
          ok: true,
          threadOpen: true,
          activeUid: ''
        })
      }
    }
  });

  assert.equal(result.exitCode, 1);
  assert.match(stderr.output, /boss_chat_active_uid_unresolved/);
});

test('chat-thread-state infers active uid from visible thread metadata when selected uid is missing', async () => {
  const stdout = createWritable();

  const result = await executeCli(['chat-thread-state', '--run-id', '16'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '16',
          targetId: 'boss-1',
          epoch: 0,
          selectedUid: null,
          jobId: 'enc-job-1'
        })
      },
      browserCommands: {
        inspectChatThreadState: async () => ({
          ok: true,
          threadOpen: true,
          activeUid: '',
          attachmentPresent: false,
          activeThread: {
            name: '谢小洪',
            jobName: '面点师傅（B0038011）',
            lastTime: '13:50'
          }
        }),
        bossFetch: async () => ({
          zpData: {
            friendList: [
              {
                encryptUid: 'f987eab72b3a61211nZ-2du5F1pW',
                name: '谢小洪',
                jobName: '面点师傅（B0038011）',
                lastTime: '13:50',
                securityId: 'sec-1'
              }
            ]
          }
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.activeUid, 'f987eab72b3a61211nZ-2du5F1pW');
});

test('chat-thread-state fails fast when the active thread remains unresolved', async () => {
  const stdout = createWritable();
  const stderr = createWritable();

  const result = await executeCli(['chat-thread-state', '--run-id', '16'], {
    stdout,
    stderr,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '16',
          targetId: 'boss-1',
          epoch: 0,
          selectedUid: null,
          jobId: 'enc-job-1'
        })
      },
      browserCommands: {
        inspectChatThreadState: async () => ({
          ok: true,
          threadOpen: true,
          activeUid: '',
          attachmentPresent: false,
          activeThread: {
            name: '谢小洪',
            jobName: '面点师傅（B0038011）',
            lastTime: '13:50'
          }
        }),
        bossFetch: async () => ({
          zpData: {
            friendList: []
          }
        })
      }
    }
  });

  assert.equal(result.exitCode, 1);
  assert.equal(stdout.output, '');
  assert.match(stderr.output, /boss_chat_active_uid_unresolved/);
});

test('attachment-state returns attachment facts for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['attachment-state', '--run-id', '17'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '17',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        inspectAttachmentState: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            present: true,
            buttonEnabled: true,
            fileName: 'resume.pdf',
            source: 'profile_attachment'
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(payload.present, true);
  assert.equal(payload.fileName, 'resume.pdf');
  assert.equal(payload.source, 'profile_attachment');
});

test('recommend-close-popup preserves the unhittable-target reason in its JSON contract', async () => {
  const stdout = createWritable();

  const result = await executeCli(['recommend-close-popup', '--run-id', '18'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '18',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        closeRecommendPopup: async () => ({
          ok: false,
          closed: false,
          attempts: 4,
          reason: 'boss_recommend_popup_close_target_unhittable'
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.closed, false);
  assert.equal(payload.reason, 'boss_recommend_popup_close_target_unhittable');
});

test('chatlist reads the friend list for the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['chatlist', '--run-id', '13', '--job-id', 'enc-job-1', '--page', '2', '--limit', '1'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '13',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);
          return {
            zpData: {
              friendList: [
                {
                  name: '李四',
                  jobName: '健康顾问',
                  lastMessageInfo: { text: '你好' },
                  lastTime: '10:00',
                  encryptUid: 'enc-uid-2',
                  securityId: 'sec-2'
                }
              ]
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.match(calls[0], /page=2/);
  assert.match(calls[0], /jobId=enc-job-1/);
  assert.equal(payload.chats[0].name, '李四');
  assert.equal(payload.chats[0].lastMessage, '你好');
});

test('chatmsg resolves the friend and fetches message history', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['chatmsg', '--run-id', '21', '--uid', 'enc-uid-3', '--page', '1'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '21',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);
          if (payload.url.includes('getBossFriendListV2')) {
            return {
              zpData: {
                friendList: [
                  {
                    uid: 1001,
                    name: '王五',
                    encryptUid: 'enc-uid-3',
                    securityId: 'sec-3'
                  }
                ]
              }
            };
          }

          return {
            zpData: {
              messages: [
                {
                  type: 1,
                  text: '你好',
                  time: '2026-03-28T10:00:00.000Z',
                  from: { uid: 1001, name: '王五' }
                }
              ]
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.match(calls[0], /getBossFriendListV2/);
  assert.match(calls[1], /historyMsg/);
  assert.match(calls[1], /securityId=sec-3/);
  assert.equal(payload.messages[0].type, 'text');
  assert.equal(payload.messages[0].text, '你好');
});

test('job-detail fetches structured detail from job edit API', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['job-detail', '--run-id', '31', '--job-id', 'enc-job-9'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '31',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);

          return {
            zpData: {
              job: {
                encryptId: 'enc-job-9',
                jobName: '健康顾问',
                lowSalary: 8,
                highSalary: 10,
                experience: 105,
                degree: 205,
                locationName: '重庆',
                postDescription: '负责客户跟进',
                addressText: '渝兴广场'
              },
              skillList: ['销售', '沟通'],
              jobPoi: {
                address: '重庆渝北区渝兴广场',
                area: '渝北',
                businessName: '两江新区'
              },
              brandInfo: {
                brandName: '北京好还',
                industryName: '互联网'
              }
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.match(calls[0], /zpjob\/job\/edit\?encJobId=enc-job-9/);
  assert.equal(payload.job.name, '健康顾问');
  assert.equal(payload.job.salary, '8-10K');
  assert.equal(payload.job.description, '负责客户跟进');
  assert.equal(payload.job.skills, '销售, 沟通');
  assert.equal(payload.job.address, '重庆渝北区渝兴广场');
  assert.equal(payload.job.url, 'https://www.zhipin.com/job_detail/enc-job-9.html');
});

test('job-shelf open posts BOSS online form endpoint', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['job-shelf', '--run-id', '32', '--job-id', 'enc-job-9', '--action', 'open'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '32', targetId: 'boss-1', epoch: 0 })
      },
      browserCommands: {
        bossFormFetch: async (payload) => {
          calls.push(payload);
          return { code: 0, zpData: { rescode: 1, resmsg: '职位打开成功' } };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.status, 'open');
  assert.match(calls[0].url, /zpjob\/job\/online$/);
  assert.deepEqual(calls[0].body, { jid: 'enc-job-9', sourceType: 2, status: 0, lid: 0 });
});

test('job-shelf close confirms BOSS offline precheck dialog', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['job-shelf', '--run-id', '33', '--job-id', 'enc-job-9', '--action', 'close'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '33', targetId: 'boss-1', epoch: 0 })
      },
      browserCommands: {
        bossFormFetch: async (payload) => {
          calls.push(payload);
          if (calls.length === 1) {
            return { code: 0, zpData: { jobOfflineDialog: { title: '确认关闭' } } };
          }
          return { code: 0, zpData: { rescode: 1, resmsg: '职位关闭成功' } };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.status, 'closed');
  assert.equal(calls.length, 2);
  assert.match(calls[0].url, /zpjob\/job\/offline$/);
  assert.deepEqual(calls[0].body, { jid: 'enc-job-9', status: 1 });
  assert.deepEqual(calls[1].body, { jid: 'enc-job-9', status: 1, preCheck: 1 });
});

test('resume-panel scrapes the currently opened right panel from the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['resume-panel', '--run-id', '55', '--uid', 'enc-uid-7'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '55',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        evaluateJson: async (payload) => {
          calls.push(payload);
          return {
            name: '谢东林',
            gender: '男',
            age: '29岁',
            experience: '5-10年',
            degree: '本科',
            activeTime: '今日活跃',
            workHistory: ['2021-至今 重庆某公司 面点师'],
            education: ['2014-2018 重庆工商大学 本科'],
            jobChatting: '健康顾问',
            expect: '重庆 8-10K'
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.match(calls[0].expression, /base-info-single-container|base-info-content/);
  assert.match(calls[0].expression, /experience-content\.time-list/);
  assert.match(calls[0].expression, /experience-content\.detail-list/);
  assert.match(calls[0].expression, /base-info-edu/);
  assert.match(calls[0].expression, /base-info-work/);
  assert.equal(payload.resume.name, '谢东林');
  assert.equal(payload.resume.jobChatting, '健康顾问');
  assert.equal(payload.resume.expect, '重庆 8-10K');
});

test('resume-panel extracts city from current chat expectation block', async () => {
  const stdout = [];
  const result = await executeCli(['resume-panel', '--run-id', '42'], {
    stdout: { write: (chunk) => stdout.push(chunk) },
    env: {
      DATABASE_URL: 'sqlite::memory:'
    },
    dependencies: {
      sessionStore: {
        async loadSession() {
          return { targetId: 'target-1' };
        }
      },
      cdpClient: {
        evaluate: async () => ({
          type: 'string',
          value: JSON.stringify({
            name: '樊佳楠',
            gender: '女',
            age: '27岁',
            experience: '26年应届生',
            degree: '硕士',
            city: '北京',
            activeTime: '刚刚活跃',
            workHistory: [],
            education: ['首都医科大学 · 临床医学专业 · 硕士'],
            jobChatting: '健康顾问-演示（B0317011）',
            expect: '北京 · 医生/医技 10-15K'
          })
        })
      }
    }
  });

  assert.equal(result.exitCode, 0);
  const payload = JSON.parse(stdout.join(''));
  assert.equal(payload.resume.city, '北京');
  assert.equal(payload.resume.expect, '北京 · 医生/医技 10-15K');
});

test('resume-panel parses work and education from current candidate chat panel', async () => {
  const stdout = [];
  const result = await executeCli(['resume-panel', '--run-id', '43'], {
    stdout: { write: (chunk) => stdout.push(chunk) },
    env: {
      DATABASE_URL: 'sqlite::memory:'
    },
    dependencies: {
      sessionStore: {
        async loadSession() {
          return { targetId: 'target-1' };
        }
      },
      cdpClient: {
        evaluate: async () => ({
          type: 'string',
          value: JSON.stringify({
            name: '李敬涛',
            age: '30岁',
            experience: '9年',
            degree: '本科',
            city: '北京',
            workHistory: ['2022.04-至今  博思软件 · Java'],
            education: ['2013-2017  石家庄学院 · 软件工程 · 本科'],
            jobChatting: 'AI全栈工程师',
            expect: '北京 · Java 30-45K'
          })
        })
      }
    }
  });

  assert.equal(result.exitCode, 0);
  const payload = JSON.parse(stdout.join(''));
  assert.equal(payload.resume.city, '北京');
  assert.equal(payload.resume.workHistory[0], '2022.04-至今  博思软件 · Java');
  assert.equal(payload.resume.education[0], '2013-2017  石家庄学院 · 软件工程 · 本科');
});

test('resume-preview-meta returns preview identifiers from the bound target', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['resume-preview-meta', '--run-id', '55'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '55',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        inspectResumePreviewMeta: async (payload) => {
          calls.push(payload);
          return {
            ok: true,
            canPreview: true,
            encryptGeekId: 'geek-1',
            encryptResumeId: 'resume-1',
            encryptAuthorityId: 'authority-1',
            previewType: 1
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);

  assert.equal(result.exitCode, 0);
  assert.equal(calls[0].targetId, 'boss-1');
  assert.equal(payload.canPreview, true);
  assert.equal(payload.encryptAuthorityId, 'authority-1');
});

test('resume-download writes browser-authenticated PDF bytes to disk and returns metadata', async () => {
  const stdout = createWritable();
  const outputPath = path.join(os.tmpdir(), `boss-resume-download-${Date.now()}.pdf`);

  try {
    const result = await executeCli(['resume-download', '--run-id', '55', '--output-path', outputPath], {
      stdout,
      env: {
        DATABASE_URL: 'sqlite::memory:',
      },
      dependencies: {
        sessionStore: {
          loadSession: async () => ({
            runId: '55',
            targetId: 'boss-1',
            epoch: 0
          })
        },
        browserCommands: {
          downloadResumeAttachment: async () => ({
            ok: true,
            fileName: '曾艳简历.pdf',
            mimeType: 'application/pdf',
            fileSize: 3,
            base64: Buffer.from('ABC').toString('base64'),
            sourceUrl: 'https://www.zhipin.com/wflow/zpgeek/download/preview4boss/foo'
          })
        }
      }
    });

    const payload = JSON.parse(stdout.output);
    assert.equal(result.exitCode, 0);
    assert.equal(fs.readFileSync(outputPath, 'utf8'), 'ABC');
    assert.equal(payload.fileName, '曾艳简历.pdf');
    assert.equal(payload.storedPath, outputPath);
    assert.equal(payload.sha256.length, 64);
  } finally {
    if (fs.existsSync(outputPath)) {
      fs.unlinkSync(outputPath);
    }
  }
});

test('resume-download uses image extension when attachment preview returns an image', async () => {
  const stdout = createWritable();
  const outputPath = path.join(os.tmpdir(), `boss-resume-download-${Date.now()}-image.pdf`);
  const imagePath = outputPath.replace(/\.pdf$/, '.jpg');

  try {
    const result = await executeCli(['resume-download', '--run-id', '55', '--output-path', outputPath], {
      stdout,
      env: {
        DATABASE_URL: 'sqlite::memory:',
      },
      dependencies: {
        sessionStore: {
          loadSession: async () => ({
            runId: '55',
            targetId: 'boss-1',
            epoch: 0
          })
        },
        browserCommands: {
          downloadResumeAttachment: async () => ({
            ok: true,
            fileName: 'Screenshot_2021-06-28-16-24-42-560_com.tencent.mtt.jpg',
            mimeType: 'image/jpeg',
            fileSize: 4,
            base64: Buffer.from('JPEG').toString('base64'),
            sourceUrl: 'https://www.zhipin.com/wflow/zpgeek/download/preview4boss/img-token'
          })
        }
      }
    });

    const payload = JSON.parse(stdout.output);
    assert.equal(result.exitCode, 0);
    assert.equal(fs.readFileSync(imagePath, 'utf8'), 'JPEG');
    assert.equal(fs.existsSync(outputPath), false);
    assert.equal(payload.fileName, 'Screenshot_2021-06-28-16-24-42-560_com.tencent.mtt.jpg');
    assert.equal(payload.mimeType, 'image/jpeg');
    assert.equal(payload.storedPath, imagePath);
  } finally {
    for (const file of [outputPath, imagePath]) {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
  }
});

test('resume-close-detail closes resume preview for the bound target', async () => {
  const stdout = createWritable();

  const result = await executeCli(['resume-close-detail', '--run-id', '55'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '55',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        closeResumeDetail: async () => ({
          ok: true,
          closed: true,
          method: 'close_button'
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.ok, true);
  assert.equal(payload.closed, true);
  assert.equal(payload.method, 'close_button');
});

test('dismiss-overlays closes whitelisted blocking overlays for the bound target', async () => {
  const stdout = createWritable();

  const result = await executeCli(['dismiss-overlays', '--run-id', '55'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({
          runId: '55',
          targetId: 'boss-1',
          epoch: 0
        })
      },
      browserCommands: {
        dismissBlockingOverlays: async () => ({
          ok: false,
          reason: 'boss_blocking_overlay_unknown',
          dismissedCount: 1,
          dismissed: [{ method: 'safe-dialog-close' }],
          unknownOverlay: {
            reason: 'unrecognized_visible_dialog',
            root: { id: 'boss-dynamic-dialog-new', className: 'dialog-wrap active' }
          }
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.ok, false, 'an unknown blocker fails the command even after partial dismissals');
  assert.equal(payload.reason, 'boss_blocking_overlay_unknown');
  assert.equal(payload.dismissedCount, 1);
  assert.equal(payload.dismissed[0].method, 'safe-dialog-close');
  assert.equal(payload.unknownOverlay.reason, 'unrecognized_visible_dialog');
  assert.equal(payload.unknownOverlay.root.id, 'boss-dynamic-dialog-new');
});

test('dismiss-overlays preserves a structured close-failure DOM diagnostic', async () => {
  const stdout = createWritable();
  const overlayDiagnostic = {
    reason: 'recognized_dialog_target',
    root: { id: 'boss-dynamic-dialog-stuck', className: 'dialog-wrap active' }
  };

  const result = await executeCli(['dismiss-overlays', '--run-id', '56'], {
    stdout,
    env: { DATABASE_URL: 'sqlite::memory:' },
    dependencies: {
      sessionStore: {
        loadSession: async () => ({ runId: '56', targetId: 'boss-1', epoch: 0 })
      },
      browserCommands: {
        dismissBlockingOverlays: async () => ({
          ok: false,
          reason: 'boss_dismiss_blocking_overlay_unverified',
          dismissedCount: 1,
          dismissed: [{ method: 'safe-dialog-close' }],
          overlayDiagnostic
        })
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.ok, false);
  assert.equal(payload.reason, 'boss_dismiss_blocking_overlay_unverified');
  assert.deepEqual(payload.overlayDiagnostic, overlayDiagnostic);
});

test('recruit-data fetches BOSS recruit data via API', async () => {
  const stdout = createWritable();
  const calls = [];

  const result = await executeCli(['recruit-data', '--run-id', '200'], {
    stdout,
    env: {
      DATABASE_URL: 'sqlite::memory:',
    },
    dependencies: {
      cdpClient: {},
      sessionStore: {
        loadSession: async () => ({
          targetId: 'boss-1',
          tabUrl: 'https://www.zhipin.com/web/chat/index'
        })
      },
      browserCommands: {
        bossFetch: async (payload) => {
          calls.push(payload.url);
          return {
            zpData: {
              todayData: {
                view: 93,
                viewCTY: 70,
                viewed: 65,
                viewedCTY: 20,
                chatInitiative: 33,
                chatInitiativeCTY: 19,
                contactMe: 4,
                contactMeCTY: -3,
                chat: 50,
                chatCTY: 15,
                resume: 8,
                resumeCTY: 6,
                exchangePhoneAndWeiXin: 0,
                exchangePhoneAndWeiXinCTY: 0,
                interviewAccept: 0,
                interviewAcceptCTY: 0
              },
              dailyRightStates: {
                viewRightState: { progressBarList: [{ usedCount: 83, limitCount: 100 }] },
                chatRightState: { progressBarList: [{ usedCount: 33, limitCount: 50 }] }
              }
            }
          };
        }
      }
    }
  });

  const payload = JSON.parse(stdout.output);
  assert.equal(result.exitCode, 0);
  assert.equal(payload.ok, true);
  assert.match(calls[0], /recruitDataCenter\/get\.json/);
  assert.equal(payload.metrics.viewed.value, 93);
  assert.equal(payload.metrics.greeted.value, 33);
  assert.equal(payload.metrics.resumesReceived.value, 8);
  assert.equal(payload.quotas.chat.used, 33);
  assert.equal(payload.quotas.chat.total, 50);
});

function createWritable() {
  return {
    output: '',
    write(chunk) {
      this.output += chunk;
    }
  };
}
