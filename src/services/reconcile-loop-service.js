const path = require('node:path');
const { normalizeContactValue } = require('./followup-loop-service');

// 末段补打跑完之后,在同一个浏览器实例上执行"查漏补缺":挨个进入 BOSS 沟通页的
// 「已获取简历 / 已交换电话 / 已交换微信」三个标签,扫描当日活跃过的会话,把数据库
// 里缺失的简历附件 / 手机号 / 微信号补齐;数据库里完全没有这个候选人就 upsert 进来。
//
// 设计要点:
// 1. 复用既有原子能力(BossCliRunner 上已有的 selectChatLabelFilter /
//    inspectFullChatDataSources / openChatThread / inspectContactExchangeState /
//    inspectAttachmentState / resumeDownload),不在 followup-loop 里加第 4 种 mode
//    避免 3500 行流水线再背一个分支。
// 2. 只跑当日 lastTs ≥ todayStart 的 thread —— BOSS 沟通页是按时间倒序,看到第一条
//    旧于今天就提前停。
// 3. 入口幂等:dedupeKey 全部带 run_date,同一天里再触发只会重复读不会重复写。
// 4. 失败容忍:单个 thread 出错只 recordEvent('reconcile_loop_warning'),不 fail
//    整个 run —— 末段查漏补缺是 best-effort,不能把整个 plan 卡死。
// 5. 由 plan-dispatcher #maybeRunTerminalAbsorb 在 terminal_absorb.status='completed'
//    之后调用,snapshot.reconcile 字段做多 tick 重入保护。

const RESUMES_DIR = 'resumes';

function toResumeStoredPath(resumesRoot, actualPath, fallbackStoredPath) {
  if (!actualPath) return fallbackStoredPath;
  const root = path.resolve(resumesRoot);
  const absolute = path.resolve(actualPath);
  const relative = path.relative(root, absolute);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return fallbackStoredPath;
  return `${RESUMES_DIR}/${relative.split(path.sep).join('/')}`;
}

// labelText 必须与 BOSS UI 严格一致 —— selectChatLabelFilter 不做 trim/容错。
// kind 是内部短名,用于 event/action dedupeKey 不暴露中文。
const LABELS = [
  { kind: 'resume', text: '已获取简历' },
  { kind: 'phone', text: '已交换电话' },
  { kind: 'wechat', text: '已交换微信' }
];

class ReconcileLoopService {
  constructor({
    bossCliRunner,
    agentService,
    pool,
    projectRoot = path.resolve(__dirname, '..', '..'),
    resumesRoot = null,
    threadDelayMin = 600,
    threadDelayMax = 1_500,
    sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    now = () => Date.now()
  } = {}) {
    if (!agentService) throw new Error('reconcile_loop_agent_service_required');
    if (!pool) throw new Error('reconcile_loop_pool_required');
    this.bossCliRunner = bossCliRunner;
    this.agentService = agentService;
    this.pool = pool;
    this.projectRoot = projectRoot;
    // 打包后 projectRoot 在 app.asar 内只读,Electron 通过 RESUMES_ROOT 注入可写目录。
    this.resumesRoot = resumesRoot || path.join(projectRoot, RESUMES_DIR);
    this.threadDelayMin = threadDelayMin;
    this.threadDelayMax = threadDelayMax;
    this.sleep = sleep;
    this.now = now;
    this.overlayDismissEventSequence = 0;
  }

  // 入口:plan-dispatcher 在 terminal_absorb completed 之后传入新建的 reconcile run。
  // runner 是 plan-dispatcher acquireRunner 拿到的 per-instance BossCliRunner,
  // 必须复用以保持 chrome 实例独占;不传则退回构造时注入的 default runner(主要供测试)。
  async run({
    runId,
    hrAccountId,
    bossCliRunner: runnerOverride,
    heartbeat,
    signal
  } = {}) {
    const runner = runnerOverride || this.bossCliRunner;
    if (!runner) throw new Error('reconcile_loop_runner_missing');
    if (!runId) throw new Error('reconcile_loop_run_id_required');

    const stats = {
      labelsVisited: 0,
      threadsScanned: 0,
      candidatesUpserted: 0,
      phoneRecorded: 0,
      wechatRecorded: 0,
      attachmentRecorded: 0,
      resumeDownloaded: 0,
      skipped: 0,
      errors: 0
    };

    const safeHeartbeat = () => {
      if (typeof heartbeat !== 'function') return;
      try { heartbeat(); } catch (_) { /* non-fatal */ }
    };

    await this.#recordEvent(runId, {
      eventId: `reconcile-loop-start:${runId}`,
      eventType: 'reconcile_loop_started',
      stage: 'reconcile_loop',
      message: 'end-of-day reconcile loop started',
      payload: { hrAccountId }
    });

    try {
      await runner.bindTarget({ runId, mode: 'reconcile' });
    } catch (error) {
      await this.#failRun(runId, `browser_bind_failed:${error.message}`, stats);
      return { ok: false, stats, reason: 'browser_bind_failed' };
    }

    // 防 Chrome 后台节流。默认走 focus emulation,bringToFront 为 no-op(不抢前台);
    // BOSS_BROWSER_FOCUS_EMULATION=0 时回退为 Page.bringToFront。
    try { await runner.bringToFront({ runId }); } catch (_) { /* non-fatal */ }

    const startupOverlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      phase: 'after_bind'
    });
    if (!startupOverlayGuard.ok) return startupOverlayGuard.result;

    try {
      await runner.navigateTo({
        runId,
        url: 'https://www.zhipin.com/web/chat/index'
      });
    } catch (error) {
      await this.#failRun(runId, `chat_page_navigation_failed:${error.message}`, stats);
      return { ok: false, stats, reason: 'chat_page_unavailable' };
    }

    const postNavigationOverlayGuard = await this.#guardBlockingOverlays({
      runId,
      runner,
      stats,
      phase: 'after_chat_navigation'
    });
    if (!postNavigationOverlayGuard.ok) return postNavigationOverlayGuard.result;

    const todayStart = this.#localDayStartMs();
    const runDateKey = this.#localDateKey();
    const seenGeekIds = new Set();

    for (const label of LABELS) {
      if (signal?.aborted) {
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-aborted:${runId}:${label.kind}`,
          eventType: 'reconcile_loop_aborted',
          stage: 'reconcile_loop',
          message: `aborted before label ${label.text}`,
          payload: { label: label.kind }
        });
        break;
      }
      safeHeartbeat();

      const labelOverlayGuard = await this.#guardBlockingOverlays({
        runId,
        runner,
        stats,
        phase: `before_label_${label.kind}`
      });
      if (!labelOverlayGuard.ok) return labelOverlayGuard.result;

      try {
        await runner.selectChatLabelFilter({ runId, labelText: label.text });
        stats.labelsVisited += 1;
      } catch (error) {
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-label-error:${runId}:${label.kind}`,
          eventType: 'reconcile_loop_warning',
          stage: 'reconcile_loop',
          message: `select label ${label.text} failed: ${error.message}`,
          payload: { label: label.kind, error: error.message }
        });
        continue;
      }

      // 切完标签 BOSS 要时间把 .user-list 的 dataSources 换上来 ——
      // selectChatLabelFilter 内部已经 sleep 600-1200ms,这里再多给一点冗余。
      await this.sleep(800);

      let dsResult;
      try {
        dsResult = await runner.inspectFullChatDataSources({ runId });
      } catch (error) {
        stats.errors += 1;
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-ds-error:${runId}:${label.kind}`,
          eventType: 'reconcile_loop_warning',
          stage: 'reconcile_loop',
          message: `read dataSources failed under label ${label.text}: ${error.message}`,
          payload: { label: label.kind, error: error.message }
        });
        continue;
      }

      const threads = Array.isArray(dsResult?.threads) ? dsResult.threads : [];
      // BOSS dataSources 按 lastTs 倒序,且 ts 是毫秒 epoch;只留今天的会话。
      // ts 缺失退化为 0,会被过滤掉(已退出当日范围),符合"只看当日"。
      const todayThreads = threads.filter((t) => Number(t.lastTs || 0) >= todayStart);

      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-label-loaded:${runId}:${label.kind}`,
        eventType: 'reconcile_loop_label_loaded',
        stage: 'reconcile_loop',
        message: `label ${label.text} loaded ${todayThreads.length} thread(s) for today`,
        payload: {
          label: label.kind,
          totalInList: threads.length,
          todayCount: todayThreads.length
        }
      });

      for (const thread of todayThreads) {
        if (signal?.aborted) break;
        safeHeartbeat();

        const threadOverlayGuard = await this.#guardBlockingOverlays({
          runId,
          runner,
          stats,
          phase: `before_thread_${label.kind}`
        });
        if (!threadOverlayGuard.ok) return threadOverlayGuard.result;

        stats.threadsScanned += 1;
        try {
          await this.#processThreadForLabel({
            runId,
            runner,
            label,
            thread,
            stats,
            seenGeekIds,
            runDateKey,
            hrAccountId
          });
        } catch (error) {
          stats.errors += 1;
          await this.#recordEvent(runId, {
            eventId: `reconcile-loop-thread-error:${runId}:${label.kind}:${thread.encryptUid || thread.index}`,
            eventType: 'reconcile_loop_warning',
            stage: 'reconcile_loop',
            message: `process thread under ${label.text} failed: ${error.message}`,
            payload: {
              label: label.kind,
              encryptUid: thread.encryptUid,
              candidateName: thread.name,
              error: error.message
            }
          });
        }
        await this.sleep(this.#jitter(this.threadDelayMin, this.threadDelayMax));
      }
    }

    await this.#recordEvent(runId, {
      eventId: `reconcile-loop-done:${runId}`,
      eventType: 'reconcile_loop_completed',
      stage: 'reconcile_loop',
      message: 'end-of-day reconcile loop completed',
      payload: stats
    });
    await this.agentService.completeRun({ runId, payload: stats });
    return { ok: true, stats };
  }

  async #processThreadForLabel({
    runId,
    runner,
    label,
    thread,
    stats,
    seenGeekIds,
    runDateKey,
    hrAccountId
  }) {
    const encryptUid = String(thread.encryptUid || '').trim();
    if (!encryptUid) {
      stats.skipped += 1;
      return;
    }

    // 同一 candidate 可能同时挂在 3 个标签下:第一次处理时已经一次性把简历/手机/微信
    // 都补齐了,后两个标签遇到再开 thread 纯属浪费 —— jobKey 解析过的也已经稳定。
    // seenGeekIds 跨 label 跨 thread 共享,只在本次 reconcile run 内有效。
    const seenKey = `${encryptUid}::${this.#resolveJobLookupKey(thread)}`;
    if (seenGeekIds.has(seenKey)) {
      stats.skipped += 1;
      return;
    }
    seenGeekIds.add(seenKey);

    // 通过 BOSS dataSources 直给的 encryptJobId 找到内部 jobKey;查不到说明这条 chat
    // 来自我们系统没同步的 job(异常情况),只 log warning,放弃后续写库 ——
    // upsertCandidate 没 jobKey 会硬抛 'job_not_found'。
    const bossAccountId = await this.#resolveBossAccountIdFromRun(runId);
    const jobLookup = await this.#resolveJobKey({
      encryptJobId: thread.encryptJobId,
      jobName: thread.jobName,
      hrAccountId,
      bossAccountId
    });

    if (!jobLookup.jobKey) {
      stats.skipped += 1;
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-job-unknown:${runId}:${label.kind}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `cannot resolve internal jobKey for thread`,
        payload: {
          label: label.kind,
          encryptUid,
          candidateName: thread.name,
          encryptJobId: thread.encryptJobId,
          jobName: thread.jobName,
          reason: jobLookup.reason
        }
      });
      return;
    }
    const jobKey = jobLookup.jobKey;

    // 先看看 DB 里有没有这个候选人。没有则 upsert(状态置 greeted —— 既然出现在
    // 沟通页 BOSS 上,说明至少已经发过招呼了);有则后续 contact/resume 只补缺。
    const existingPerson = await this.#findPersonByGeekId(encryptUid, bossAccountId);
    let candidateId = null;
    let needCandidateUpsert = !existingPerson;
    if (!needCandidateUpsert) {
      const existingCandidate = await this.agentService.findLatestCandidateByGeekId(encryptUid, jobKey, bossAccountId);
      if (!existingCandidate) {
        // people 存在但 job_candidates 没该 job 的关联,补一行。
        needCandidateUpsert = true;
      } else {
        candidateId = existingCandidate.id;
      }
    }

    if (needCandidateUpsert) {
      try {
        const upsertResult = await this.agentService.upsertCandidate({
          runId,
          eventId: `reconcile-loop-candidate:${runId}:${label.kind}:${encryptUid}`,
          occurredAt: new Date().toISOString(),
          jobKey,
          bossEncryptGeekId: encryptUid,
          name: thread.name || null,
          // BOSS dataSources 不暴露候选人 city/edu/exp/school,纯靠 chat list 没法
          // 补出完整 profile —— 只填 name,详细字段留给后续 followup-loop 打开时补。
          status: 'greeted',
          metadata: {
            source: 'end_of_day_reconcile',
            jobName: thread.jobName || null,
            label: label.kind,
            reconciledAt: new Date().toISOString()
          }
        });
        candidateId = upsertResult?.candidateId || null;
        stats.candidatesUpserted += 1;
      } catch (error) {
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-upsert-error:${runId}:${label.kind}:${encryptUid}`,
          eventType: 'reconcile_loop_warning',
          stage: 'reconcile_loop',
          message: `upsert candidate failed: ${error.message}`,
          payload: { label: label.kind, encryptUid, jobKey, error: error.message }
        });
        return;
      }
    }

    // 打开会话面板 —— 拿手机号 / 微信号 / 简历附件状态都需要右侧面板渲染当前候选人。
    try {
      await runner.openChatThread({ runId, uid: encryptUid });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-open-error:${runId}:${label.kind}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `open thread failed: ${error.message}`,
        payload: { label: label.kind, encryptUid, error: error.message }
      });
      return;
    }
    await this.sleep(600);

    if (label.kind === 'phone' || label.kind === 'wechat') {
      await this.#reconcileContact({
        runId,
        runner,
        label,
        encryptUid,
        candidateId,
        jobKey,
        thread,
        stats,
        runDateKey
      });
    }

    if (label.kind === 'resume') {
      await this.#reconcileResume({
        runId,
        runner,
        encryptUid,
        candidateId,
        jobKey,
        thread,
        stats,
        runDateKey
      });
    }
  }

  async #reconcileContact({
    runId,
    runner,
    label,
    encryptUid,
    candidateId,
    jobKey,
    thread,
    stats,
    runDateKey
  }) {
    // 先看 DB 里这个字段是否已经有值;有值 → 不重复写 / 不重复 push,以"首次写入即冻结"
    // 为口径(与 recordPersonContact 行为对齐)。
    const existing = await this.#getPersonContacts(encryptUid, await this.#resolveBossAccountIdFromRun(runId));
    const target = label.kind === 'phone' ? 'phone' : 'wechat';
    if (existing && existing[target]) {
      stats.skipped += 1;
      return;
    }

    let exchangeState;
    try {
      exchangeState = await runner.inspectContactExchangeState({ runId });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-contact-state-error:${runId}:${label.kind}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `inspect contact exchange state failed: ${error.message}`,
        payload: { label: label.kind, encryptUid, error: error.message }
      });
      return;
    }

    const slot = label.kind === 'phone' ? exchangeState?.phone : exchangeState?.wechat;
    if (!slot?.collected) {
      // 候选人挂在「已交换电话」/「已交换微信」标签下,但右侧面板没显示已交换状态。
      // 可能是 BOSS 标签滞后或 candidate 在不同 hr 视角下状态不一致 —— 不写库,记日志。
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-contact-missing:${runId}:${label.kind}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `${label.text} label hit but contact not collected on thread`,
        payload: {
          label: label.kind,
          encryptUid,
          phoneCollected: Boolean(exchangeState?.phone?.collected),
          wechatCollected: Boolean(exchangeState?.wechat?.collected)
        }
      });
      return;
    }

    let value = normalizeContactValue(slot.value, target);
    if (!value) {
      // BOSS 有时候面板只显示"查看电话"按钮没把 value 写进 message-card;
      // contact-exchanged-value 会点开 tooltip 兜底读取。
      try {
        const fetched = await runner.inspectExchangedContactValue({
          runId,
          contactType: target,
          expectedUid: encryptUid
        });
        value = normalizeContactValue(fetched?.value, target);
      } catch (_) {
        // 兜底失败也不重抛,下面 value 为空走 warning 退出。
      }
    }
    if (!value) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-contact-value-missing:${runId}:${label.kind}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `${label.text} value not readable from chat ui`,
        payload: { label: label.kind, encryptUid }
      });
      return;
    }

    try {
      await this.agentService.recordPersonContact({
        bossEncryptGeekId: encryptUid,
        phone: target === 'phone' ? value : undefined,
        wechat: target === 'wechat' ? value : undefined,
        occurredAt: new Date().toISOString(),
        runId
      });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-contact-persist-error:${runId}:${label.kind}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `recordPersonContact failed: ${error.message}`,
        payload: { label: label.kind, encryptUid, error: error.message }
      });
      return;
    }

    const actionType = target === 'phone' ? 'exchange_phone_collected' : 'exchange_wechat_collected';
    try {
      await this.agentService.recordAction({
        runId,
        candidateId,
        eventId: `reconcile-${actionType}:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        actionType,
        // dedupeKey 跟 followup-loop 同 key 形态(<actionType>:<encryptUid>),
        // 这样同一候选人不会因为 followup 已经写过、reconcile 又写一遍而双行;
        // 失败则各自再尝试,候选 dedupe 索引会兜底。
        dedupeKey: `${actionType}:${candidateId || jobKey || runId}:${encryptUid}`,
        jobKey,
        bossEncryptGeekId: encryptUid,
        payload: {
          candidateName: thread.name,
          value,
          source: 'end_of_day_reconcile',
          runDate: runDateKey
        }
      });
    } catch (_) {
      // Non-fatal
    }

    if (target === 'phone') stats.phoneRecorded += 1; else stats.wechatRecorded += 1;
  }

  async #reconcileResume({
    runId,
    runner,
    encryptUid,
    candidateId,
    jobKey,
    thread,
    stats,
    runDateKey
  }) {
    // 已经下载过的简历不再重抓 —— resume_state='downloaded' 表示 followup-loop 已经
    // 把附件简历落到 resumes/<jobKey>/<name>_<uid>.<ext>,并写过 candidate_attachments。
    // 当 stored_path 残缺导致文件在磁盘上找不到的情况,这里不处理(那是 backfill 工具
    // 的事,不在末段查漏补缺范围内)。
    const state = await this.#getCandidateResumeState({ candidateId, encryptUid, jobKey, bossAccountId: await this.#resolveBossAccountIdFromRun(runId) });
    if (state?.resumeState === 'downloaded') {
      stats.skipped += 1;
      return;
    }

    let attachmentState;
    try {
      attachmentState = await runner.inspectAttachmentState({ runId });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-att-state-error:${runId}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `inspect attachment state failed: ${error.message}`,
        payload: { encryptUid, error: error.message }
      });
      return;
    }

    // inspectAttachmentState 返回 { ok, present, buttonEnabled, buttonDisabled, fileName }。
    // 跟 followup-loop #processOneThread 用同一组判定:present 表示页面上有附件实体
    // (按钮 or PDF 卡片),buttonEnabled 表示按钮可以点(没被禁用)。两者都成立才下载。
    if (!attachmentState?.present || !attachmentState?.buttonEnabled) {
      // 在「已获取简历」标签下却读不到可点的附件按钮 —— 多半是 BOSS 把标签状态算成
      // "曾经收到"即便附件已被对方撤回,或者按钮在 hydrate 中暂时 disabled。
      // 不写假数据,记一行 warning 给排查用。
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-att-missing:${runId}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `已获取简历 label hit but attachment not downloadable (present=${attachmentState?.present}, enabled=${attachmentState?.buttonEnabled})`,
        payload: { encryptUid, attachmentState }
      });
      return;
    }

    // 先落 attachment 'discovered':即使后续 resume-download 失败,DB 也知道有附件
    // (bossAttachmentId 这一步还没法拿,留 null;downloaded 那一步补)。
    const candidateName = thread.name || encryptUid;
    try {
      await this.agentService.recordAttachment({
        runId,
        candidateId,
        eventId: `reconcile-att-discovered:${runId}:${encryptUid}`,
        occurredAt: new Date().toISOString(),
        jobKey,
        bossEncryptGeekId: encryptUid,
        bossAttachmentId: null,
        fileName: attachmentState.fileName || null,
        status: 'discovered'
      });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-att-discover-error:${runId}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `recordAttachment(discovered) failed: ${error.message}`,
        payload: { encryptUid, error: error.message }
      });
      // 落库失败仍然继续下载 —— 至少把 PDF 抓回来。
    }

    // 下载:resumeDownload 内部会自己点开附件卡片 -> 等预览 ready(iframe 或图片) ->
    // fetch 附件内容。初始输出名与 followup-loop 对齐,实际扩展名由 CLI 按 mime 修正。
    const fileName = `${candidateName}_${encryptUid}.pdf`;
    // 按日期/岗位分文件夹:resumes/<YYYY-MM-DD>/<jobKey>/<file>,方便按天按岗位翻找。
    const outputPath = path.join(this.resumesRoot, runDateKey, jobKey, fileName);
    let downloadResult;
    let downloadFailed = false;
    try {
      downloadResult = await runner.resumeDownload({ runId, outputPath, expectedUid: encryptUid });
    } catch (error) {
      downloadFailed = true;
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-download-error:${runId}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `resume download failed: ${error.message}`,
        payload: { encryptUid, error: error.message }
      });
      stats.errors += 1;
    }

    if (!downloadFailed && !downloadResult?.ok) {
      downloadFailed = true;
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-download-incomplete:${runId}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `resume download incomplete`,
        payload: { encryptUid, downloadResult }
      });
    }

    // 不管 download 成功失败,只要 resumeDownload 真的点开了附件按钮,
    // 预览弹层就留在那里 —— 必须 closeResumeDetail,否则下个 thread 切回沟通页时
    // 右侧面板被 preview 盖着,inspectAttachmentState 会读到错误的 DOM 区域。
    // 用 finally 风格的兜底,失败仅 log 不抛。
    let previewMeta = null;
    if (!downloadFailed) {
      // 这时 preview 已经在前台,encryptResumeId / encryptGeekId 才会被 BOSS 填进
      // window 全局态 —— download 之前调 getResumePreviewMeta 读到的几乎都是空。
      try {
        previewMeta = await runner.getResumePreviewMeta({ runId });
      } catch (error) {
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-preview-meta-error:${runId}:${encryptUid}`,
          eventType: 'reconcile_loop_warning',
          stage: 'reconcile_loop',
          message: `getResumePreviewMeta failed: ${error.message}`,
          payload: { encryptUid, error: error.message }
        });
      }
    }
    const bossAttachmentId = previewMeta?.encryptResumeId
      || previewMeta?.encryptGeekId
      || null;

    if (!downloadFailed) {
      const storedPath = toResumeStoredPath(
        this.resumesRoot,
        downloadResult?.storedPath,
        `${RESUMES_DIR}/${runDateKey}/${jobKey}/${fileName}`
      );
      try {
        await this.agentService.recordAttachment({
          runId,
          candidateId,
          eventId: `reconcile-att-downloaded:${runId}:${encryptUid}`,
          occurredAt: new Date().toISOString(),
          jobKey,
          bossEncryptGeekId: encryptUid,
          bossAttachmentId,
          fileName: downloadResult.fileName || fileName,
          sha256: downloadResult.sha256 || null,
          storedPath,
          status: 'downloaded'
        });
        stats.attachmentRecorded += 1;
      } catch (error) {
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-att-record-error:${runId}:${encryptUid}`,
          eventType: 'reconcile_loop_warning',
          stage: 'reconcile_loop',
          message: `recordAttachment(downloaded) failed: ${error.message}`,
          payload: { encryptUid, error: error.message }
        });
      }

      try {
        await this.agentService.recordAction({
          runId,
          candidateId,
          eventId: `reconcile-resume-dl:${runId}:${encryptUid}`,
          occurredAt: new Date().toISOString(),
          actionType: 'resume_downloaded',
          dedupeKey: `resume-download:${candidateId || encryptUid}:${bossAttachmentId || runId}`,
          jobKey,
          bossEncryptGeekId: encryptUid,
          payload: {
            storedPath,
            source: 'end_of_day_reconcile',
            runDate: runDateKey
          }
        });
      } catch (_) {
        // Non-fatal
      }
      stats.resumeDownloaded += 1;
    }

    // 收尾:不管 download 成败,只要前面 resumeDownload 跑过(无论是否中途抛错,
    // findPreviewState 内部都可能 click 过附件卡片),preview 弹层都可能
    // 留在前台。closeResumeDetail 没 preview 时是 no-op,有也安全。
    try {
      await runner.closeResumeDetail({ runId });
    } catch (error) {
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-close-preview-warn:${runId}:${encryptUid}`,
        eventType: 'reconcile_loop_warning',
        stage: 'reconcile_loop',
        message: `closeResumeDetail failed: ${error.message}`,
        payload: { encryptUid, error: error.message }
      });
    }
  }

  // ── DB lookup helpers ────────────────────────────────────────────────────

  async #findPersonByGeekId(bossEncryptGeekId, bossAccountId = null) {
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const result = await this.pool.query(
      `select id, phone, wechat from people where boss_encrypt_geek_id = $1 and boss_account_id = $2 limit 1`,
      [bossEncryptGeekId, accountId]
    );
    return result.rows[0] || null;
  }

  async #getPersonContacts(bossEncryptGeekId, bossAccountId = null) {
    const row = await this.#findPersonByGeekId(bossEncryptGeekId, bossAccountId);
    if (!row) return null;
    return {
      phone: row.phone || null,
      wechat: row.wechat || null
    };
  }

  async #getCandidateResumeState({ candidateId, encryptUid, jobKey, bossAccountId = null }) {
    if (candidateId) {
      const result = await this.pool.query(
        `select id, resume_state as "resumeState", resume_path as "resumePath"
         from job_candidates where id = $1 limit 1`,
        [candidateId]
      );
      return result.rows[0] || null;
    }
    const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
    const result = await this.pool.query(
      `select jc.id, jc.resume_state as "resumeState", jc.resume_path as "resumePath"
       from job_candidates jc
       join people p on p.id = jc.person_id
       join jobs j on j.id = jc.job_id
       where p.boss_encrypt_geek_id = $1
         and j.job_key = $2
         and j.boss_account_id = $3
       order by jc.updated_at desc
       limit 1`,
      [encryptUid, jobKey, accountId]
    );
    return result.rows[0] || null;
  }

  async #resolveJobKey({ encryptJobId, jobName, hrAccountId, bossAccountId = null }) {
    // 优先用 BOSS 暴露的 encryptJobId 直接命中 jobs.boss_encrypt_job_id(已有 unique 索引)
    if (encryptJobId) {
      const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0 ? Number(bossAccountId) : 1;
      const result = await this.pool.query(
        `select job_key from jobs where boss_encrypt_job_id = $1 and boss_account_id = $2 limit 1`,
        [String(encryptJobId), accountId]
      );
      if (result.rows[0]?.job_key) {
        return { jobKey: result.rows[0].job_key, source: 'boss_encrypt_job_id' };
      }
    }
    // 回退:同一 BOSS 账号下按 job_name 精确匹配。chat list 的 jobName 已经是完整 BOSS 端
    // job_name,匹配率高;打错或多账号同名会撞 null,留给 warning 排查。
    if (jobName) {
      const accountId = Number.isInteger(Number(bossAccountId)) && Number(bossAccountId) > 0
        ? Number(bossAccountId)
        : (Number.isInteger(Number(hrAccountId)) && Number(hrAccountId) > 0 ? Number(hrAccountId) : 1);
      const result = await this.pool.query(
        `select job_key from jobs where job_name = $1 and boss_account_id = $2 limit 1`,
        [jobName, accountId]
      );
      if (result.rows[0]?.job_key) {
        return { jobKey: result.rows[0].job_key, source: 'job_name_with_boss_account' };
      }
    }
    // 多账号:不再用"无任何账号约束的 job_name 全局兜底"反查 job_key —— 同名岗位会撞到别账号的
    // job_key,把对账写入(候选人/联系方式/简历)挂到错误账号的岗位。宁可解析失败记 job_not_found。
    return { jobKey: null, reason: 'job_not_found' };
  }

  async #resolveBossAccountIdFromRun(runId) {
    if (runId != null) {
      try {
        const result = await this.pool.query(
          'select boss_account_id from sourcing_runs where id = $1 limit 1',
          [runId]
        );
        const id = Number(result.rows[0]?.boss_account_id);
        if (Number.isInteger(id) && id > 0) return id;
      } catch (_) { /* fall through */ }
    }
    return 1;
  }

  // ── small utilities ──────────────────────────────────────────────────────

  #resolveJobLookupKey(thread) {
    return String(thread.encryptJobId || thread.jobName || 'unknown');
  }

  #localDateKey() {
    const d = new Date(this.now());
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
  }

  #localDayStartMs() {
    const d = new Date(this.now());
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  }

  #jitter(min, max) {
    if (max <= min) return min;
    return min + Math.floor(Math.random() * (max - min + 1));
  }

  async #guardBlockingOverlays({ runId, runner, stats, phase }) {
    if (typeof runner?.dismissBlockingOverlays !== 'function') {
      return { ok: true, dismissedCount: 0 };
    }

    const sequence = ++this.overlayDismissEventSequence;
    try {
      const result = await runner.dismissBlockingOverlays({ runId });
      if (result?.ok === false) {
        const failure = new Error(result.reason || 'boss_dismiss_blocking_overlays_failed');
        failure.overlayDiagnostic = result.unknownOverlay || result.overlayDiagnostic || null;
        throw failure;
      }
      const dismissedCount = Number(result?.dismissedCount || 0);
      if (dismissedCount > 0) {
        await this.#recordEvent(runId, {
          eventId: `reconcile-loop-overlay-dismissed:${runId}:${phase}:${sequence}`,
          eventType: 'boss_overlay_dismissed',
          stage: 'reconcile_loop',
          message: `dismissed ${dismissedCount} blocking BOSS overlay(s)`,
          payload: { phase, ...result, dismissedCount }
        });
      }
      return { ok: true, dismissedCount };
    } catch (error) {
      stats.errors += 1;
      const reason = 'reconcile_blocking_overlay_close_uncertain';
      const summary = {
        ...stats,
        reason,
        overlayPhase: phase,
        overlayError: error?.message || String(error),
        ...(error?.overlayDiagnostic ? { overlayDiagnostic: error.overlayDiagnostic } : {})
      };
      await this.#recordEvent(runId, {
        eventId: `reconcile-loop-overlay-stopped:${runId}:${phase}:${sequence}`,
        eventType: 'reconcile_loop_overlay_close_stopped',
        stage: 'reconcile_loop',
        message: `blocking overlay could not be verified closed at ${phase}; stopping reconcile run`,
        payload: summary
      });
      await this.#failRun(runId, reason, summary);
      return {
        ok: false,
        result: { ok: false, stats: summary, reason }
      };
    }
  }

  async #recordEvent(runId, { eventId, eventType, stage, message, payload }) {
    try {
      await this.agentService.recordRunEvent({
        runId,
        eventId,
        occurredAt: new Date().toISOString(),
        eventType,
        stage,
        message,
        payload
      });
    } catch (_) {
      // Non-fatal: event log failure must not abort reconcile loop.
    }
  }

  async #failRun(runId, message, stats) {
    await this.#recordEvent(runId, {
      eventId: `reconcile-loop-fail:${runId}`,
      eventType: 'reconcile_loop_failed',
      stage: 'reconcile_loop',
      message,
      payload: stats
    });
    try {
      await this.agentService.failRun({ runId, message, payload: stats });
    } catch (_) {
      // ignore: failRun is the terminal write
    }
  }
}

module.exports = {
  ReconcileLoopService,
  RECONCILE_LABELS: LABELS
};
