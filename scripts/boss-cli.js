const { loadConfig } = require('../src/config');
const { BossCdpClient } = require('../src/services/boss-cdp-client');
const { NativeAutomationClient } = require('../src/services/native-automation-client');
const { BossSessionStore } = require('../src/services/boss-session-store');
const browserCommands = require('../src/services/boss-browser-commands');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { detectImageMimeType } = require('../src/services/job-followup-image-store');

const BOSS_LOGIN_URL = 'https://www.zhipin.com/web/user/';

// BOSS 职位管理页状态桶(2026-07 实测 http://127.0.0.1:9224):
//   type=0 全部,type=5 开放中,type=6 待开放,type=7 审核未通过,type=8 已关闭。
// 不能再只看 jobStatus:当前 BOSS 返回的已关闭岗位 jobStatus=1,旧实现把 1 当开放会让助手继续寻源。
// 状态桶比 jobStatus 码更接近页面文案;未知码 fail-closed,确保寻源只跑“开放中”。
const BOSS_JOB_LIST_STATUS_BUCKETS = new Map([
  [5, { status: 'online', label: '开放中' }],
  [6, { status: 'pending_open', label: '待开放' }],
  [7, { status: 'audit_failed', label: '审核未通过' }],
  [8, { status: 'closed', label: '已关闭' }]
]);
const BOSS_JOB_LIST_TYPES = [0, ...BOSS_JOB_LIST_STATUS_BUCKETS.keys()];
function normalizeBossJobStatus(jobStatus, listType) {
  const bucket = BOSS_JOB_LIST_STATUS_BUCKETS.get(Number(listType));
  if (bucket) return bucket.status;

  const raw = Number(jobStatus);
  if (raw === 0) return 'online';
  return 'closed';
}

function bossJobStatusLabel(status) {
  return {
    online: '开放中',
    pending_open: '待开放',
    audit_failed: '审核未通过',
    closed: '已关闭'
  }[status] || '已关闭';
}

function isOpenBossJobStatus(status) {
  return String(status || '').trim().toLowerCase() === 'online';
}

function isSpecificBossJobListType(listType) {
  return BOSS_JOB_LIST_STATUS_BUCKETS.has(Number(listType));
}

function mergeBossJobRow(primary, fallback) {
  const merged = { ...(fallback || {}), ...(primary || {}) };
  for (const [key, value] of Object.entries(primary || {})) {
    if ((value == null || value === '') && fallback?.[key] != null && fallback[key] !== '') {
      merged[key] = fallback[key];
    }
  }
  return merged;
}

function extensionFromResumeMimeType(mimeType) {
  const type = String(mimeType || '').split(';')[0].trim().toLowerCase();
  if (type === 'application/pdf') return '.pdf';
  if (type === 'image/jpeg') return '.jpg';
  if (type === 'image/png') return '.png';
  if (type === 'image/webp') return '.webp';
  if (type === 'application/msword') return '.doc';
  if (type === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document') return '.docx';
  return '';
}

function extensionFromResumeFileName(fileName) {
  const ext = path.extname(String(fileName || '')).toLowerCase();
  return ['.pdf', '.jpg', '.jpeg', '.png', '.webp', '.doc', '.docx'].includes(ext) ? ext : '';
}

function resolveResumeOutputPath(outputPath, result = {}) {
  const absoluteOutputPath = path.resolve(outputPath);
  const ext = extensionFromResumeMimeType(result.mimeType) || extensionFromResumeFileName(result.fileName);
  if (!ext) return absoluteOutputPath;

  const parsed = path.parse(absoluteOutputPath);
  if (parsed.ext.toLowerCase() === ext) return absoluteOutputPath;
  return path.join(parsed.dir, `${parsed.name}${ext}`);
}

async function executeCli(
  argv,
  {
    stdout = process.stdout,
    stderr = process.stderr,
    env = process.env,
    envFilePath,
    dependencies = {}
  } = {}
) {
  let resolvedDependencies = null;
  const ownsCdpClient = !dependencies.cdpClient;
  try {
    const options = parseArgs(argv);
    // Input guard 依赖调用方持有同一个 in-process CdpClient。独立 CLI 进程退出时连接必然
    // 关闭，若仍返回 acquired=true 会形成虚假的安全承诺。
    if (options.command === 'acquire-input-guard' && ownsCdpClient) {
      throw new Error('boss_input_guard_requires_shared_client');
    }
    const config = loadConfig({ env, envFilePath });
    resolvedDependencies = createDependencies({ config, dependencies });
    const payload = await runCommand({
      options,
      config,
      ...resolvedDependencies
    });

    stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
    return { exitCode: 0, stdout: JSON.stringify(payload) };
  } catch (error) {
    const message = error.message || String(error);
    stderr.write(`${message}\n`);
    return { exitCode: 1, stderr: message };
  } finally {
    // standalone CLI 自建 client 时命令结束即释放；BossCliRunner 注入的共享 client
    // 由 run isolation lease 持有，必须跨命令保留到显式 release-input-guards。
    if (ownsCdpClient) {
      await resolvedDependencies?.cdpClient?.releaseInputGuards?.().catch(() => {});
    }
  }
}

function parseArgs(argv) {
  const [first, second, ...rest] = argv;

  if (!first) {
    throw new Error('Missing command');
  }

  if (first === 'target') {
    if (!second || second.startsWith('--')) {
      throw new Error('Missing subcommand');
    }

    return parseOptions(rest, {
      command: first,
      subcommand: second
    });
  }

  return parseOptions(second ? [second, ...rest] : rest, {
    command: first
  });
}

function parseOptions(args, initialOptions) {
  const options = { ...initialOptions };

  for (let index = 0; index < args.length; index += 1) {
    const key = args[index];
    const value = args[index + 1];

    if (!key.startsWith('--')) {
      throw new Error(`Unexpected argument: ${key}`);
    }

    const booleanFlags = ['--prefer-chat', '--force', '--strict'];
    if (booleanFlags.includes(key)) {
      options[toCamelCase(key.slice(2))] = true;
      continue;
    }

    if (value === undefined || value.startsWith('--')) {
      throw new Error(`Missing value for ${key}`);
    }

    options[toCamelCase(key.slice(2))] = value;
    index += 1;
  }

  return options;
}

function createDependencies({ config, dependencies }) {
  return {
    cdpClient: dependencies.cdpClient || new BossCdpClient({
      endpoint: config.bossCdpEndpoint,
      inputGuard: config.bossInputGuard
    }),
    sessionStore: dependencies.sessionStore || new BossSessionStore({
      sessionDir: config.bossCliSessionDir
    }),
    nativeAutomationClient: dependencies.nativeAutomationClient || new NativeAutomationClient({
      url: config.nativeAutomationBridgeUrl,
      token: config.nativeAutomationBridgeToken
    }),
    browserCommands: dependencies.browserCommands || browserCommands
  };
}

async function runCommand({ options, config, cdpClient, sessionStore, nativeAutomationClient, browserCommands }) {
  validateRequired(options);

  if (options.command === 'target' && options.subcommand === 'bind') {
    let target;
    try {
      target = await cdpClient.resolveBossTarget({
        targetId: options.targetId || null,
        urlPrefix: config.bossCdpTargetUrlPrefix,
        preferUrl: options.preferChat ? '/web/chat/index' : null
      });
    } catch (error) {
      if (options.mode !== 'login' || error?.message !== 'boss_target_not_found') throw error;
      target = await cdpClient.createTarget(BOSS_LOGIN_URL);
    }
    const session = await sessionStore.bindTarget(options.runId, {
      targetId: target.id,
      tabUrl: target.url,
      jobKey: options.jobKey || null,
      jobId: options.jobId || null,
      mode: options.mode || null,
      lastOwner: 'boss-cli'
    });

    return { ok: true, session };
  }

  if (options.command === 'target' && options.subcommand === 'inspect') {
    const session = await sessionStore.loadSession(options.runId);
    const currentUrl = await browserCommands.getUrl({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return { ok: true, session, currentUrl };
  }

  if (options.command === 'login-clear-state') {
    const session = await sessionStore.loadSession(options.runId);
    return browserCommands.clearBossLoginState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
  }

  if (options.command === 'joblist') {
    const session = await sessionStore.loadSession(options.runId);

    // BOSS job/data/list 固定每页 20 条(pageSize 参数无效),靠 hasMore 翻页。
    // 不能只同步“开放中”桶:候选人可能给已下架岗位发消息,本地需要保留这些
    // boss_encrypt_job_id 做 inbox_drain 归属。这里扫全量桶 + 历史状态桶并按 encryptId 去重。
    const MAX_JOBLIST_PAGES = 50; // 安全上限(50×20=1000 职位),防异常情况下死循环
    const collectedById = new Map();
    const collectedWithoutId = [];

    const rememberJob = (job, listType) => {
      const status = normalizeBossJobStatus(job.jobStatus, listType);
      const taggedJob = {
        ...job,
        __bossListType: Number(listType),
        __bossListSpecific: isSpecificBossJobListType(listType),
        __bossListStatus: status,
        __bossListStatusLabel: bossJobStatusLabel(status)
      };
      const key = taggedJob.encryptId || '';
      if (!key) {
        collectedWithoutId.push(taggedJob);
        return;
      }
      const existing = collectedById.get(key);
      if (!existing) {
        collectedById.set(key, taggedJob);
        return;
      }
      // 同一职位在“全部”和具体状态桶里都会出现。状态可信度:具体状态桶(5/6/7/8)
      // 一律压过 type=0 兜底(兜底状态是拿已证不可靠的 jobStatus 猜的,不能反过来
      // 把待开放/已关闭岗盖回开放)。只有两行同级时才 fail-open 保开放行——这覆盖
      // BOSS 桶语义漂移的降级态(未知 type 兜底返回全量,同一职位在每个桶都出现):
      // 错判开放只浪费配额(BOSS 平台会拦),错判关闭会漏招。字段缺失时用另一行补齐。
      if (existing.__bossListSpecific !== taggedJob.__bossListSpecific) {
        const specificRow = taggedJob.__bossListSpecific ? taggedJob : existing;
        const fallbackRow = taggedJob.__bossListSpecific ? existing : taggedJob;
        collectedById.set(key, mergeBossJobRow(specificRow, fallbackRow));
        return;
      }
      const existingOpen = isOpenBossJobStatus(existing.__bossListStatus);
      const incomingOpen = isOpenBossJobStatus(taggedJob.__bossListStatus);
      if (!existingOpen && incomingOpen) {
        collectedById.set(key, mergeBossJobRow(taggedJob, existing));
        return;
      }
      collectedById.set(key, mergeBossJobRow(existing, taggedJob));
    };

    for (const listType of BOSS_JOB_LIST_TYPES) {
      for (let page = 1; page <= MAX_JOBLIST_PAGES; page += 1) {
        const data = await browserCommands.bossFetch({
          cdpClient,
          targetId: session.targetId,
          urlPrefix: config.bossCdpTargetUrlPrefix,
          url: `https://www.zhipin.com/wapi/zpjob/job/data/list?type=${listType}&page=${page}`
        });

        const rows = Array.isArray(data?.zpData?.data) ? data.zpData.data : [];
        for (const job of rows) rememberJob(job, listType);

        if (!data?.zpData?.hasMore || rows.length === 0) {
          break;
        }
      }
    }

    const collected = [...collectedById.values(), ...collectedWithoutId];

    return {
      ok: true,
      jobs: collected.map((job) => ({
        jobName: job.jobName || '',
        positionName: job.positionName || '',
        // BOSS 列表接口(job/data/list)直接返回现成展示文案,优先用 salaryDesc
        // (含「·N薪」/面议/日薪单位),仅在缺失时回退到 lowSalary-highSalary 拼装。
        salary: job.salaryDesc || (job.lowSalary && job.highSalary ? `${job.lowSalary}-${job.highSalary}K` : ''),
        salaryMonth: job.salaryMonth || null,
        // 学历/经验同样取列表接口的现成文案,避免依赖编辑接口的编码 + 码表反推
        // (BOSS 实际 degree 编码与本地码表不符,例 203 实为「本科」却被映射成「高中」)。
        experienceName: job.experienceName || '',
        degreeName: job.degreeName || '',
        brandName: job.brandName || '',
        jobTypeName: job.jobTypeName || '',
        addressShowText: job.addressShowText || '',
        city: job.locationName || '',
        viewCount: Number(job.viewCount || 0),
        concatCount: Number(job.concatCount || 0),
        interestCount: Number(job.interestCount || 0),
        status: job.__bossListStatus || normalizeBossJobStatus(job.jobStatus, job.__bossListType),
        statusLabel: job.__bossListStatusLabel || bossJobStatusLabel(job.__bossListStatus),
        jobStatus: Number(job.jobStatus), // 透出 BOSS 原始码,便于后续精确扩展/诊断
        jobListType: Number(job.__bossListType || 0),
        encryptJobId: job.encryptId || ''
      }))
    };
  }

  if (options.command === 'recommend') {
    const session = await sessionStore.loadSession(options.runId);
    const labelData = await browserCommands.bossFetch({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: 'https://www.zhipin.com/wapi/zprelation/friend/label/get'
    });
    const recommendData = await browserCommands.bossFetch({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: 'https://www.zhipin.com/wapi/zprelation/friend/greetRecSortList'
    });
    const labelMap = buildLabelMap(labelData?.zpData?.labels);
    const limit = Number(options.limit || 20);
    const friends = normalizeFriendList(recommendData);

    return {
      ok: true,
      candidates: friends.slice(0, limit).map((friend) => ({
        name: friend.name || '',
        jobName: friend.jobName || '',
        lastTime: friend.lastTime || '',
        labels: (friend.relationLabelList || [])
          .map((labelId) => labelMap.get(labelId) || String(labelId))
          .join(', '),
        encryptUid: friend.encryptUid || '',
        securityId: friend.securityId || '',
        encryptJobId: friend.encryptJobId || ''
      }))
    };
  }

  if (options.command === 'recommend-pager') {
    const session = await sessionStore.loadSession(options.runId);
    const direction = options.direction || 'next';
    const result = await browserCommands.clickRecommendPager({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      direction
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'recommend-next-candidate') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.clickRecommendPager({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      direction: 'next'
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'recommend-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectRecommendState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'recommend-detail') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectRecommendDetail({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'auth-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectTopPageAuthState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'recommend-greet') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.clickRecommendGreet({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  // 只读探测推荐页是否弹出付费/权益拦截层(business-block class 为主判据)。
  // 原本该探测只内嵌在 recommend-greet 流程里;独立出来是为了让"打开候选人
  // 详情读简历"这一步在 popup 打不开时也能区分"权益耗尽"与"纯加载慢"。
  if (options.command === 'recommend-quota-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectRecommendQuotaState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'context-snapshot') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectContextSnapshot({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      jobId: options.jobId || null
    });

    result.thread = await enrichThreadIdentity({
      result: result.thread,
      session,
      browserCommands,
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'job-detail') {
    const session = await sessionStore.loadSession(options.runId);
    const editData = await browserCommands.bossFetch({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: `https://www.zhipin.com/wapi/zpjob/job/edit?encJobId=${encodeURIComponent(options.jobId)}`
    });

    if (!editData?.zpData?.job) {
      throw new Error('boss_job_not_found');
    }

    return {
      ok: true,
      job: normalizeJobEditDetail(editData)
    };
  }

  if (options.command === 'job-shelf') {
    const session = await sessionStore.loadSession(options.runId);
    const action = normalizeJobShelfAction(options.action);
    if (!options.jobId) {
      throw new Error('Missing required argument: --job-id');
    }
    if (!browserCommands.bossFormFetch) {
      throw new Error('boss_form_fetch_unavailable');
    }
    const result = await runJobShelfAction({
      browserCommands,
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      jobId: options.jobId,
      action
    });

    return {
      ok: true,
      action,
      jobId: options.jobId,
      status: action === 'open' ? 'open' : 'closed',
      boss: result
    };
  }

  if (options.command === 'chatlist') {
    const session = await sessionStore.loadSession(options.runId);
    const page = Number(options.page || 1);
    const limit = Number(options.limit || 20);
    const jobId = options.jobId || '0';
    const data = await browserCommands.bossFetch({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: `https://www.zhipin.com/wapi/zprelation/friend/getBossFriendListV2.json?page=${page}&status=0&jobId=${encodeURIComponent(jobId)}`
    });

    return {
      ok: true,
      chats: normalizeFriendList(data).slice(0, limit).map((friend) => ({
        name: friend.name || '',
        jobName: friend.jobName || '',
        lastMessage: friend.lastMessageInfo?.text || '',
        lastTime: friend.lastTime || '',
        encryptUid: friend.encryptUid || '',
        securityId: friend.securityId || ''
      }))
    };
  }

  if (options.command === 'chatmsg') {
    const session = await sessionStore.loadSession(options.runId);
    const page = Number(options.page || 1);
    const friend = await findFriendByUid({
      browserCommands,
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      encryptUid: options.uid
    });

    if (!friend) {
      throw new Error('boss_chat_friend_not_found');
    }

    const history = await browserCommands.bossFetch({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: `https://www.zhipin.com/wapi/zpchat/boss/historyMsg?gid=${encodeURIComponent(friend.uid)}&securityId=${encodeURIComponent(friend.securityId || '')}&page=${page}&c=20&src=0`
    });

    return {
      ok: true,
      messages: normalizeMessages(history, friend)
    };
  }

  if (options.command === 'chat-open-thread') {
    const session = await sessionStore.loadSession(options.runId);
    const friend = typeof browserCommands.bossFetch === 'function'
      ? await findFriendByUid({
        browserCommands,
        cdpClient,
        targetId: session.targetId,
        urlPrefix: config.bossCdpTargetUrlPrefix,
        encryptUid: options.uid,
        jobId: session.jobId || '0'
      })
      : null;
    const result = await browserCommands.openChatThread({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      uid: options.uid,
      friendName: friend?.name || '',
      jobName: friend?.jobName || '',
      lastTime: friend?.lastTime || '',
      lastMessage: friend?.lastMessageInfo?.text || ''
    });

    if (result?.opened && typeof sessionStore.saveSession === 'function') {
      await sessionStore.saveSession(options.runId, {
        ...session,
        selectedUid: options.uid,
        lastOwner: 'boss-cli'
      });
    }

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-thread-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectChatThreadState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    if (result.threadOpen && !result.activeUid && result.encryptUid) {
      result.activeUid = result.encryptUid;
    }

    if (!options.strict && !result.activeUid && result.threadOpen) {
      const enriched = await enrichThreadIdentity({
        result,
        session,
        browserCommands,
        cdpClient,
        targetId: session.targetId,
        urlPrefix: config.bossCdpTargetUrlPrefix
      });
      Object.assign(result, enriched);
    }

    if (result.threadOpen && !result.activeUid) {
      throw new Error('boss_chat_active_uid_unresolved');
    }

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-select-job') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.jobName && !options.jobId) {
      throw new Error('Missing required argument: --job-name or --job-id');
    }

    const result = await browserCommands.selectChatJobFilter({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      jobName: options.jobName || '',
      jobId: options.jobId || null
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-select-unread') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.selectChatUnreadFilter({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-peek-unread') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.peekChatUnreadCount({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-select-all') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.selectChatAllFilter({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-select-label') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.label) {
      throw new Error('Missing value for --label');
    }
    const result = await browserCommands.selectChatLabelFilter({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      labelText: options.label
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-visible-list') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectVisibleChatList({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      limit: Number(options.limit || 30)
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-scroll-list') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.scrollChatList({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-full-datasources') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectFullChatDataSources({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-scroll-to-uid') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.scrollChatListToUid({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      encryptUid: options.uid
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'bring-to-front') {
    const session = await sessionStore.loadSession(options.runId);
    await browserCommands.bringToFront({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true };
  }

  if (options.command === 'set-ignore-input-events') {
    const session = await sessionStore.loadSession(options.runId);
    const rawIgnore = options.ignore;
    const ignore = !(rawIgnore === false || rawIgnore === 'false' || rawIgnore === 0 || rawIgnore === '0');
    const result = await browserCommands.setIgnoreInputEvents({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      ignore
    });
    return { ok: true, ignore: Boolean(result?.ignore ?? ignore) };
  }

  if (options.command === 'acquire-input-guard') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.acquireInputGuard({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: result?.ok === true, mechanism: result?.mechanism || null, targetId: result?.targetId || null };
  }

  if (options.command === 'release-input-guards') {
    const result = await browserCommands.releaseInputGuards({ cdpClient });
    return { ok: result?.ok === true, released: Number(result?.released || 0) };
  }

  if (options.command === 'verify-input-guard') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.verifyInputGuard({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: result?.ok === true, mechanism: result?.mechanism || null, targetId: result?.targetId || null };
  }

  if (options.command === 'dismiss-overlays') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.dismissBlockingOverlays({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    // Keep the CLI contract explicit: unknown overlays carry only the bounded,
    // sanitized DOM fingerprint produced by boss-commands-core.
    return {
      ok: result?.ok !== false,
      dismissedCount: Number(result?.dismissedCount || 0),
      dismissed: Array.isArray(result?.dismissed) ? result.dismissed : [],
      ...(result?.reason ? { reason: result.reason } : {}),
      ...(result?.unknownOverlay ? { unknownOverlay: result.unknownOverlay } : {}),
      ...(result?.overlayDiagnostic ? { overlayDiagnostic: result.overlayDiagnostic } : {})
    };
  }

  if (options.command === 'recommend-list') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectRecommendList({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      limit: Number(options.limit || 10)
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-load-more') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.loadMoreRecommendCandidates({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-greet-coords') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.x || !options.y) {
      throw new Error('Missing --x or --y');
    }
    const result = await browserCommands.clickRecommendGreetByCoords({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      x: Number(options.x),
      y: Number(options.y)
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-scroll-card') {
    const session = await sessionStore.loadSession(options.runId);
    if (options.cardIndex === undefined) {
      throw new Error('Missing --card-index');
    }
    const result = await browserCommands.scrollRecommendCardIntoView({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      cardIndex: Number(options.cardIndex)
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-click-card') {
    const session = await sessionStore.loadSession(options.runId);
    if (options.cardIndex === undefined) {
      throw new Error('Missing --card-index');
    }
    const result = await browserCommands.clickRecommendCard({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      cardIndex: Number(options.cardIndex),
      yOffset: options.yOffset === undefined ? -40 : Number(options.yOffset)
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-switch-latest') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.switchRecommendToLatest({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'click-at-coords') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.x || !options.y) {
      throw new Error('Missing --x or --y');
    }
    const result = await browserCommands.clickAtCoords({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      x: Number(options.x),
      y: Number(options.y)
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-close-popup') {
    // JSON contract intentionally preserves closeRecommendPopup.reason, including
    // boss_recommend_popup_close_target_unhittable for same-run navigation recovery.
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.closeRecommendPopup({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-switch-grid') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.switchRecommendToGridView({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-select-job') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.jobName && !options.jobId) {
      throw new Error('Missing required argument: --job-name or --job-id');
    }
    const result = await browserCommands.selectRecommendJob({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      jobName: options.jobName || '',
      jobId: options.jobId || null
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-click-first-card') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.clickFirstRecommendCard({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'chat-read-messages') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.readOpenThreadMessages({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      limit: Number(options.limit || 20)
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-click-row') {
    const session = await sessionStore.loadSession(options.runId);
    const index = options.index !== undefined ? Number(options.index) : undefined;
    const dataId = options['data-id'] || undefined;

    const result = await browserCommands.clickChatRow({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      index,
      dataId
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'navigate') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.url) {
      throw new Error('Missing value for --url');
    }

    const result = await browserCommands.navigateTo({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: options.url,
      skipIfMatches: !options.force
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-send-message') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.text) {
      throw new Error('Missing value for --text');
    }

    const result = await browserCommands.sendChatMessage({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      text: options.text
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-send-image') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.imagePath) {
      throw new Error('Missing value for --image-path');
    }
    const imagePath = path.resolve(options.imagePath);
    const stat = fs.statSync(imagePath);
    if (!stat.isFile()) {
      throw new Error('boss_chat_image_path_not_file');
    }
    const buffer = fs.readFileSync(imagePath);
    const mimeType = detectImageMimeType(buffer);
    if (!mimeType) {
      throw new Error('boss_chat_image_unsupported_type');
    }

    const result = await browserCommands.sendChatImage({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      imagePath,
      mimeType,
      nativeAutomationClient
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-request-resume') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.clickRequestResume({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      expectedUid: options.expectedUid || ''
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-exchange-action') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.clickExchangeAction({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      actionText: options.actionText || '求简历',
      expectedUid: options.expectedUid || ''
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'chat-request-resume-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectResumeRequestState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'resume-panel') {
    const session = await sessionStore.loadSession(options.runId);
    const resume = await browserCommands.evaluateJson({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      expression: buildResumePanelExpression()
    });

    return {
      ok: true,
      resume
    };
  }

  if (options.command === 'attachment-state') {
    // JSON contract preserves source: message_card | profile_attachment so callers
    // can distinguish the preferred historical-message entry from the profile fallback.
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectAttachmentState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'contact-exchange-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectContactExchangeState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'contact-exchanged-value') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectExchangedContactValue({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      contactType: options.contactType || 'phone',
      expectedUid: options.expectedUid || ''
    });

    return {
      ok: result?.ok !== false,
      ...result
    };
  }

  if (options.command === 'resume-consent-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectResumeConsentState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'resume-accept-consent') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.acceptResumeConsent({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      expectedUid: options.expectedUid || ''
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'contact-request-consent-state') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectContactRequestConsentState({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'contact-request-accept-consent') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.acceptContactRequestConsent({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      expectedUid: options.expectedUid || ''
    });
    return { ok: true, ...result };
  }

  if (options.command === 'resume-preview-meta') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.inspectResumePreviewMeta({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'resume-download') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.downloadResumeAttachment({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      expectedUid: options.expectedUid || ''
    });
    const outputPath = options.outputPath;
    if (!outputPath) {
      throw new Error('Missing value for --output-path');
    }
    const absoluteOutputPath = resolveResumeOutputPath(outputPath, result);
    fs.mkdirSync(path.dirname(absoluteOutputPath), { recursive: true });
    const bytes = Buffer.from(result.base64, 'base64');
    fs.writeFileSync(absoluteOutputPath, bytes);
    const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');

    return {
      ok: true,
      fileName: result.fileName,
      mimeType: result.mimeType,
      fileSize: result.fileSize,
      sha256,
      storedPath: absoluteOutputPath,
      sourceUrl: result.sourceUrl
    };
  }

  if (options.command === 'resume-close-detail') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.closeResumeDetail({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });

    return {
      ok: true,
      ...result
    };
  }

  if (options.command === 'recommend-setup-canvas-capture') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.setupResumeCanvasCapture({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-reset-canvas-capture') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.resetResumeCanvasCapture({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recommend-scroll-read-detail') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.scrollAndReadResumeDetail({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix
    });
    return { ok: true, ...result };
  }

  if (options.command === 'recruit-data') {
    const session = await sessionStore.loadSession(options.runId);
    const data = await browserCommands.bossFetch({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      url: 'https://www.zhipin.com/wapi/zpboss/h5/weeklyReportV3/recruitDataCenter/get.json?jobId=0&platform=1&date='
    });

    if (!data?.zpData?.todayData) {
      throw new Error('boss_recruit_data_unavailable');
    }

    return {
      ok: true,
      ...normalizeRecruitApiData(data.zpData)
    };
  }

  if (options.command === 'recommend-apply-filters') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.filters) {
      throw new Error('Missing value for --filters');
    }
    const filters = JSON.parse(options.filters);
    const result = await browserCommands.applyRecommendFilters({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      filters
    });
    return { ok: true, ...result };
  }

  if (options.command === 'mark-candidate-unfit') {
    const session = await sessionStore.loadSession(options.runId);
    const result = await browserCommands.markCandidateUnfit({
      cdpClient,
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      context: options.context || 'recommend_detail'
    });
    // markCandidateUnfit 内部已经把失败包成 { ok:false, reason }，不抛错。
    // 这里把它的结果原样透出（保留 ok 字段），让上层 runner adapter 直接拿到。
    return result;
  }

  if (options.command === 'screenshot') {
    const session = await sessionStore.loadSession(options.runId);
    if (!options.outputPath) {
      throw new Error('Missing value for --output-path');
    }
    const shot = await cdpClient.captureScreenshot({
      targetId: session.targetId,
      urlPrefix: config.bossCdpTargetUrlPrefix,
      format: 'jpeg',
      quality: 60
    });
    const outDir = path.dirname(options.outputPath);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(options.outputPath, Buffer.from(shot.data, 'base64'));
    return {
      ok: true,
      path: options.outputPath,
      format: shot.format,
      bytes: Buffer.from(shot.data, 'base64').length
    };
  }

  throw new Error(`Unknown command: ${options.command}${options.subcommand ? ` ${options.subcommand}` : ''}`);
}

function validateRequired(options) {
  if (!options.runId) {
    throw new Error('Missing required argument: --run-id');
  }
}

function toCamelCase(value) {
  return value.replace(/-([a-z])/g, (_, char) => char.toUpperCase());
}

function buildLabelMap(labels) {
  const map = new Map();

  if (!Array.isArray(labels)) {
    return map;
  }

  for (const label of labels) {
    map.set(label.labelId, label.label || String(label.labelId));
  }

  return map;
}

function normalizeFriendList(data) {
  if (Array.isArray(data?.zpData?.friendList)) {
    return data.zpData.friendList;
  }

  if (Array.isArray(data?.friendList)) {
    return data.friendList;
  }

  return [];
}

function normalizeJobList(data) {
  if (Array.isArray(data?.zpData)) {
    return data.zpData;
  }

  if (Array.isArray(data?.zpData?.jobList)) {
    return data.zpData.jobList;
  }

  return [];
}

async function findFriendByUid({
  browserCommands,
  cdpClient,
  targetId,
  urlPrefix,
  encryptUid,
  jobId = '0'
}) {
  const data = await browserCommands.bossFetch({
    cdpClient,
    targetId,
    urlPrefix,
    url: `https://www.zhipin.com/wapi/zprelation/friend/getBossFriendListV2.json?page=1&status=0&jobId=${encodeURIComponent(jobId)}`
  });

  return normalizeFriendList(data).find((friend) => friend.encryptUid === encryptUid) || null;
}

async function enrichThreadIdentity({ result, session, browserCommands, cdpClient, targetId, urlPrefix }) {
  if (!result) {
    return result;
  }

  if (result.encryptUid || result.activeUid) {
    return result;
  }

  const fallbackUid = session?.selectedUid || '';
  if (fallbackUid) {
    return {
      ...result,
      encryptUid: result.encryptUid || fallbackUid,
      activeUid: result.activeUid || fallbackUid
    };
  }

  const inferredUid = typeof browserCommands.bossFetch === 'function'
    ? await inferUidFromThreadMetadata({
      result,
      session,
      browserCommands,
      cdpClient,
      targetId,
      urlPrefix
    })
    : '';

  if (inferredUid) {
    return {
      ...result,
      encryptUid: result.encryptUid || inferredUid,
      activeUid: result.activeUid || inferredUid
    };
  }

  return result;
}

async function inferUidFromThreadMetadata({ result, session, browserCommands, cdpClient, targetId, urlPrefix }) {
  const thread = result?.activeThread || result?.thread || {};
  const threadName = String(thread.name || '').trim();
  const threadJobName = String(thread.jobName || '').trim();
  const threadLastTime = String(thread.lastTime || '').trim();

  if (!threadName && !threadJobName && !threadLastTime) {
    return '';
  }

  const data = await browserCommands.bossFetch({
    cdpClient,
    targetId,
    urlPrefix,
    url: `https://www.zhipin.com/wapi/zprelation/friend/getBossFriendListV2.json?page=1&status=0&jobId=${encodeURIComponent(session?.jobId || '0')}`
  });

  const matches = normalizeFriendList(data).filter((friend) => {
    if (threadName && friend.name !== threadName) {
      return false;
    }
    if (threadJobName && friend.jobName !== threadJobName) {
      return false;
    }
    if (threadLastTime && friend.lastTime !== threadLastTime) {
      return false;
    }
    return true;
  });

  return matches.length === 1 ? (matches[0].encryptUid || '') : '';
}

function normalizeJobDetail(data) {
  const zpData = data?.zpData || {};
  const jobInfo = zpData.jobInfo || {};
  const bossInfo = zpData.bossInfo || {};
  const brandComInfo = zpData.brandComInfo || {};

  return {
    name: jobInfo.jobName || '',
    salary: jobInfo.salaryDesc || '',
    experience: jobInfo.experienceName || '',
    degree: jobInfo.degreeName || '',
    city: jobInfo.locationName || '',
    district: [jobInfo.areaDistrict, jobInfo.businessDistrict].filter(Boolean).join('·'),
    description: jobInfo.postDescription || '',
    skills: Array.isArray(jobInfo.showSkills) ? jobInfo.showSkills.join(', ') : '',
    welfare: Array.isArray(brandComInfo.labels) ? brandComInfo.labels.join(', ') : '',
    bossName: bossInfo.name || '',
    bossTitle: bossInfo.title || '',
    activeTime: bossInfo.activeTimeDesc || '',
    company: brandComInfo.brandName || bossInfo.brandName || '',
    industry: brandComInfo.industryName || '',
    scale: brandComInfo.scaleName || '',
    stage: brandComInfo.stageName || '',
    address: jobInfo.address || '',
    url: jobInfo.encryptId
      ? `https://www.zhipin.com/job_detail/${jobInfo.encryptId}.html`
      : ''
  };
}

function normalizeRecruitApiData(zpData) {
  const d = zpData.todayData || {};
  const rights = zpData.dailyRightStates || {};
  const viewRight = rights.viewRightState?.progressBarList?.[0] || {};
  const chatRight = rights.chatRightState?.progressBarList?.[0] || {};

  return {
    metrics: {
      viewed: { value: d.view ?? 0, delta: d.viewCTY ?? 0 },
      viewedMe: { value: d.viewed ?? 0, delta: d.viewedCTY ?? 0 },
      greeted: { value: d.chatInitiative ?? 0, delta: d.chatInitiativeCTY ?? 0 },
      newGreetings: { value: d.contactMe ?? 0, delta: d.contactMeCTY ?? 0 },
      chatted: { value: d.chat ?? 0, delta: d.chatCTY ?? 0 },
      resumesReceived: { value: d.resume ?? 0, delta: d.resumeCTY ?? 0 },
      contactExchanged: { value: d.exchangePhoneAndWeiXin ?? 0, delta: d.exchangePhoneAndWeiXinCTY ?? 0 },
      interviewAccepted: { value: d.interviewAccept ?? 0, delta: d.interviewAcceptCTY ?? 0 }
    },
    quotas: {
      view: { used: viewRight.usedCount ?? 0, total: viewRight.limitCount ?? 0 },
      chat: { used: chatRight.usedCount ?? 0, total: chatRight.limitCount ?? 0 }
    },
    scrapedAt: new Date().toISOString()
  };
}

function normalizeJobShelfAction(action) {
  const normalized = String(action || '').trim().toLowerCase();
  if (normalized === 'open' || normalized === 'online') return 'open';
  if (normalized === 'close' || normalized === 'closed' || normalized === 'offline') return 'close';
  throw new Error('invalid_job_shelf_action');
}

async function runJobShelfAction({ browserCommands, cdpClient, targetId, urlPrefix, jobId, action }) {
  if (action === 'open') {
    const data = await browserCommands.bossFormFetch({
      cdpClient,
      targetId,
      urlPrefix,
      method: 'POST',
      url: 'https://www.zhipin.com/wapi/zpjob/job/online',
      body: { jid: jobId, sourceType: 2, status: 0, lid: 0 }
    });
    assertBossShelfSuccess(data, action);
    return data;
  }

  const first = await browserCommands.bossFormFetch({
    cdpClient,
    targetId,
    urlPrefix,
    method: 'POST',
    url: 'https://www.zhipin.com/wapi/zpjob/job/offline',
    body: { jid: jobId, status: 1 }
  });
  if (first?.code === 0 && first?.zpData?.jobOfflineDialog) {
    const confirmed = await browserCommands.bossFormFetch({
      cdpClient,
      targetId,
      urlPrefix,
      method: 'POST',
      url: 'https://www.zhipin.com/wapi/zpjob/job/offline',
      body: { jid: jobId, status: 1, preCheck: 1 }
    });
    assertBossShelfSuccess(confirmed, action);
    return confirmed;
  }
  assertBossShelfSuccess(first, action);
  return first;
}

function assertBossShelfSuccess(data, action) {
  if (Number(data?.code) !== 0) {
    throw new Error(data?.message || data?.msg || `boss_job_${action}_failed`);
  }
  const zpData = data?.zpData || {};
  if (Number(zpData.rescode) === 1) return;
  const message = zpData.resmsg || zpData.blockTitle || data?.message || data?.msg || `boss_job_${action}_blocked`;
  throw new Error(message);
}

function normalizeJobEditDetail(data) {
  const zpData = data?.zpData || {};
  const job = zpData.job || {};
  const skillList = Array.isArray(zpData.skillList) ? zpData.skillList : [];
  const jobPoi = zpData.jobPoi || {};
  const brandInfo = zpData.brandInfo || zpData.proxyRecruitData || {};

  // ⚠️ 编辑接口(job/edit)只返回学历/经验编码,下列码表为早期推断、与 BOSS 实际编码不符
  // (已实测 degree=202 实为「大专」、203 实为「本科」,而非此处的「中专/中技」「高中」)。
  // 同步链路已改用列表接口(job/data/list)返回的 degreeName/experienceName 现成文案,
  // 此映射仅作离线兜底、不应作为权威来源;如需修正请以 BOSS 真实字典为准。
  const experienceMap = { 101: '不限', 103: '1年以内', 104: '1-3年', 105: '3-5年', 106: '5-10年', 107: '10年以上' };
  const degreeMap = { 200: '不限', 201: '初中及以下', 202: '中专/中技', 203: '高中', 204: '大专', 205: '本科', 206: '硕士', 207: '博士' };

  const salaryDesc = (job.lowSalary && job.highSalary)
    ? `${job.lowSalary}-${job.highSalary}K`
    : '';

  return {
    name: job.jobName || '',
    salary: salaryDesc,
    experience: experienceMap[job.experience] || '',
    degree: degreeMap[job.degree] || '',
    city: job.locationName || zpData.cityName || '',
    district: [jobPoi.area, jobPoi.businessName].filter(Boolean).join('·'),
    description: job.postDescription || '',
    skills: skillList.join(', '),
    welfare: '',
    bossName: '',
    bossTitle: '',
    activeTime: '',
    company: brandInfo.brandName || brandInfo.name || '',
    industry: brandInfo.industryName || '',
    scale: '',
    stage: '',
    address: jobPoi.address || job.addressText || '',
    url: job.encryptId
      ? `https://www.zhipin.com/job_detail/${job.encryptId}.html`
      : ''
  };
}

function buildResumePanelExpression() {
  return `(() => {
    const container = document.querySelector('.base-info-single-container') || document.querySelector('.base-info-content');
    if (!container) {
      throw new Error('boss_resume_panel_not_found');
    }

    const pickText = (selector) => {
      const el = container.querySelector(selector);
      return el ? (el.textContent || '').trim() : '';
    };

    const detailDiv = container.querySelector('.base-info-single-detial');
    let gender = '';
    let age = '';
    let experience = '';
    let degree = '';
    let city = '';

    if (detailDiv) {
      const uses = detailDiv.querySelectorAll('use');
      for (const useEl of uses) {
        const href = useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '';
        if (href.includes('icon-men')) gender = '男';
        if (href.includes('icon-women')) gender = '女';
      }

      for (const child of Array.from(detailDiv.children)) {
        if (child.classList.contains('name-contet') || child.classList.contains('high-light-orange') ||
            child.classList.contains('resume-btn-content') || child.classList.contains('label-remark-content') ||
            child.classList.contains('base-info-item')) continue;
        const text = (child.textContent || '').trim();
        if (!text) continue;
        if (/\\d+岁/.test(text)) age = text;
        else if (/年|经验|应届/.test(text)) experience = text;
        else if (['博士', '硕士', '本科', '大专', '高中', '中专', '中技', '初中'].some((item) => text.includes(item))) degree = text;
      }
    }

    const workTimes = [];
    const eduTimes = [];
    const workDetails = [];
    const eduDetails = [];

    const timeList = container.querySelector('.experience-content.time-list');
    if (timeList) {
      for (const li of timeList.querySelectorAll('li')) {
        const useEl = li.querySelector('use');
        const href = useEl ? (useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '') : '';
        const timeSpan = li.querySelector('.time');
        const timeText = timeSpan ? (timeSpan.textContent || '').trim() : (li.textContent || '').trim();
        if (!timeText) continue;
        if (href.includes('base-info-edu')) eduTimes.push(timeText);
        else if (href.includes('base-info-work') || !href) workTimes.push(timeText);
      }
    }

    const detailList = container.querySelector('.experience-content.detail-list');
    if (detailList) {
      for (const li of detailList.querySelectorAll('li')) {
        const useEl = li.querySelector('use');
        const href = useEl ? (useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '') : '';
        const valueSpan = li.querySelector('.value');
        const valueText = valueSpan ? (valueSpan.textContent || '').trim() : (li.textContent || '').trim();
        if (!valueText) continue;
        if (href.includes('base-info-edu')) eduDetails.push(valueText);
        else if (href.includes('base-info-work') || !href) workDetails.push(valueText);
      }
    }

    const buildHistory = (times, details) => {
      const rows = [];
      for (let i = 0; i < Math.max(times.length, details.length); i += 1) {
        const parts = [];
        if (times[i]) parts.push(times[i]);
        if (details[i]) parts.push(details[i]);
        if (parts.length) rows.push(parts.join('  '));
      }
      return rows;
    };

    const positionContent = container.querySelector('.position-content');
    const communicatedJobName = positionContent ? ((positionContent.querySelector('.position-name')?.textContent || '').replace(/\\s+/g, ' ').trim()) : '';
    const expectValue = positionContent
      ? ((positionContent.querySelector('.position-item.expect .value')?.textContent || '').replace(/\\s+/g, ' ').trim())
      : '';
    const splitExpectation = (value) => {
      const text = (value || '').replace(/\\s+/g, ' ').trim();
      if (!text) return { city: '', expectedPosition: '', expectedSalary: '' };
      const salaryPattern = /(?:\\d+\\s*-\\s*\\d+\\s*K|\\d+\\s*K(?:以下|以上)?|面议)/i;
      const parts = text.split('·').map((part) => part.trim()).filter(Boolean);
      const salaryMatch = text.match(salaryPattern);
      const expectedSalary = salaryMatch ? salaryMatch[0].replace(/\\s+/g, '') : '';
      if (parts.length > 1) {
        const expectedPosition = parts.slice(1)
          .map((part) => part.replace(salaryPattern, '').trim())
          .filter(Boolean)
          .join(' · ');
        return { city: parts[0] || '', expectedPosition, expectedSalary };
      }
      const withoutSalary = text.replace(salaryPattern, '').trim();
      const tokens = withoutSalary.split(/\\s+/).filter(Boolean);
      return {
        city: tokens.length > 1 ? tokens[0] : '',
        expectedPosition: tokens.length > 1 ? tokens.slice(1).join(' ') : '',
        expectedSalary
      };
    };
    const expectation = splitExpectation(expectValue);
    if (expectation.city) city = expectation.city;

    const timeRows = [];
    for (const li of container.querySelectorAll('.experience-content.time-list li')) {
      const useEl = li.querySelector('use');
      const href = useEl ? (useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '') : '';
      const timeText = (li.querySelector('.time')?.textContent || li.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!timeText || /工作经历|教育经历/.test(timeText)) continue;
      timeRows.push({ href, text: timeText });
    }

    const detailRows = [];
    for (const li of container.querySelectorAll('.experience-content.detail-list li')) {
      const useEl = li.querySelector('use');
      const href = useEl ? (useEl.getAttribute('xlink:href') || useEl.getAttribute('href') || '') : '';
      const valueText = (li.querySelector('.value')?.textContent || li.textContent || '').replace(/\\s+/g, ' ').trim();
      if (!valueText || /未填写工作经历/.test(valueText)) continue;
      detailRows.push({ href, text: valueText });
    }

    const classifyRows = (rows, type) => rows.filter((row) => {
      if (!row.text) return false;
      if (type === 'edu') return row.href.includes('edu') || /大学|学院|专科|本科|硕士|博士|中学/.test(row.text);
      return !row.href.includes('edu');
    }).map((row) => row.text);

    const workHistory = buildHistory(
      classifyRows(timeRows, 'work'),
      classifyRows(detailRows, 'work')
    );
    const education = buildHistory(
      classifyRows(timeRows, 'edu'),
      classifyRows(detailRows, 'edu')
    );

    return JSON.stringify({
      name: pickText('.base-name'),
      gender,
      age,
      experience,
      degree,
      city,
      expectedCity: expectation.city || city,
      expectedPosition: expectation.expectedPosition,
      expectedSalary: expectation.expectedSalary,
      activeTime: pickText('.active-time'),
      workHistory: workHistory.length > 0 ? workHistory : buildHistory(workTimes, workDetails),
      education: education.length > 0 ? education : buildHistory(eduTimes, eduDetails),
      communicatedJobName,
      jobChatting: communicatedJobName,
      expect: expectValue
    });
  })()`;
}

function normalizeMessages(data, friend) {
  const messages = data?.zpData?.messages || data?.zpData?.historyMsgList || [];
  const typeMap = new Map([
    [1, 'text'],
    [2, 'image'],
    [3, 'greeting'],
    [4, 'resume'],
    [5, 'system'],
    [6, 'card'],
    [7, 'voice'],
    [8, 'video'],
    [9, 'emoji']
  ]);

  return messages.map((message) => {
    const from = message.from || {};
    const fromSelf = typeof from === 'object' ? from.uid !== friend.uid : false;

    return {
      from: fromSelf ? 'me' : (from.name || friend.name || ''),
      type: typeMap.get(message.type) || `other:${message.type}`,
      text: message.text || message.body?.text || '',
      time: message.time || ''
    };
  });
}

if (require.main === module) {
  executeCli(process.argv.slice(2)).then((result) => {
    process.exitCode = result.exitCode;
  });
}

module.exports = {
  executeCli,
  parseArgs
};
