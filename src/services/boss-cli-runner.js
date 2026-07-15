const path = require('node:path');
const { executeCli } = require('../../scripts/boss-cli');
const { resolveRuntimeEnv } = require('../runtime-env');
const { BossCdpClient } = require('./boss-cdp-client');
const { BossSessionStore } = require('./boss-session-store');
const { NativeAutomationClient } = require('./native-automation-client');

class BossCliRunner {
  constructor({
    executeCliImpl = executeCli,
    env = process.env,
    envFilePath,
    nativeAutomationClient = null,
    cliDependencies = null
  } = {}) {
    this.executeCliImpl = executeCliImpl;
    this.env = env;
    this.envFilePath = envFilePath;
    this.cliDependencies = cliDependencies;
    // 默认 in-process CLI 必须复用同一 CdpClient:run 级 input guard 的持久 WebSocket
    // 就挂在该实例上。测试/自定义 executeCliImpl 可显式注入 cliDependencies。
    if (!this.cliDependencies && executeCliImpl === executeCli) {
      const runtimeEnv = resolveRuntimeEnv({ env, envFilePath });
      const guardValue = String(runtimeEnv.BOSS_INPUT_GUARD ?? 'true').trim().toLowerCase();
      this.cliDependencies = {
        cdpClient: new BossCdpClient({
          endpoint: runtimeEnv.BOSS_CDP_ENDPOINT || 'http://127.0.0.1:9222',
          inputGuard: !['0', 'false', 'no', 'off'].includes(guardValue)
        }),
        sessionStore: new BossSessionStore({
          sessionDir: runtimeEnv.BOSS_CLI_SESSION_DIR || path.resolve(__dirname, '../../tmp')
        })
      };
    }
    this.nativeAutomationClient = nativeAutomationClient || new NativeAutomationClient({
      url: env.TOC_NATIVE_AUTOMATION_BRIDGE_URL,
      token: env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN
    });
  }

  getCdpEndpoint() {
    return String(this.env.BOSS_CDP_ENDPOINT || '').trim().replace(/\/+$/, '') || null;
  }

  async bindTarget({ runId, mode = null, jobKey = null, jobId = null, targetId = null }) {
    const args = ['target', 'bind', '--run-id', String(runId)];
    if (mode && mode !== 'source' && mode !== 'sync') {
      args.push('--prefer-chat');
    }
    if (mode) {
      args.push('--mode', String(mode));
    }
    if (jobKey) {
      args.push('--job-key', String(jobKey));
    }
    if (jobId) {
      args.push('--job-id', String(jobId));
    }
    if (targetId) {
      args.push('--target-id', String(targetId));
    }
    const result = await this.#run(args);

    if (jobKey || jobId) {
      result.session = {
        ...(result.session || {}),
        jobKey: jobKey || result.session?.jobKey || null,
        jobId: jobId || result.session?.jobId || null,
        mode: mode || result.session?.mode || null
      };
    }

    return result;
  }

  async inspectTarget({ runId }) {
    return this.#run(['target', 'inspect', '--run-id', String(runId)]);
  }

  async clearBossLoginState({ runId }) {
    return this.#run(['login-clear-state', '--run-id', String(runId)]);
  }

  async listJobs({ runId }) {
    return this.#run(['joblist', '--run-id', String(runId)]);
  }

  async listRecommendations({ runId, limit = 5 }) {
    return this.#run(['recommend', '--run-id', String(runId), '--limit', String(limit)]);
  }

  async clickRecommendPager({ runId, direction = 'next' }) {
    return this.#run([
      'recommend-pager',
      '--run-id',
      String(runId),
      '--direction',
      String(direction)
    ]);
  }

  async recommendNextCandidate({ runId }) {
    return this.#run([
      'recommend-next-candidate',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectRecommendState({ runId }) {
    return this.#run([
      'recommend-state',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectRecommendDetail({ runId }) {
    return this.#run([
      'recommend-detail',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectTopPageAuthState({ runId }) {
    return this.#run([
      'auth-state',
      '--run-id',
      String(runId)
    ]);
  }

  async clickRecommendGreet({ runId }) {
    return this.#run([
      'recommend-greet',
      '--run-id',
      String(runId)
    ]);
  }

  // 只读探测推荐页是否弹出付费/权益拦截层(business-block class 主判据)。
  // 与 inspectRecommendState 一样纯只读、仅需 runId;原本只内嵌在 greet 流程,
  // 独立出来供"打开详情读简历"步骤在 popup 打不开时区分权益耗尽 vs 加载慢。
  async inspectRecommendQuotaState({ runId }) {
    return this.#run([
      'recommend-quota-state',
      '--run-id',
      String(runId)
    ]);
  }

  async getContextSnapshot({ runId, jobId = null }) {
    const args = [
      'context-snapshot',
      '--run-id',
      String(runId)
    ];

    if (jobId) {
      args.push('--job-id', String(jobId));
    }

    return this.#run(args);
  }

  async getJobDetail({ runId, jobId }) {
    return this.#run(['job-detail', '--run-id', String(runId), '--job-id', String(jobId)]);
  }

  async setJobShelfState({ runId, jobId, action }) {
    return this.#run([
      'job-shelf',
      '--run-id',
      String(runId),
      '--job-id',
      String(jobId),
      '--action',
      String(action)
    ]);
  }

  async listChats({ runId, limit = 5, jobId = '0' }) {
    return this.#run([
      'chatlist',
      '--run-id',
      String(runId),
      '--job-id',
      String(jobId),
      '--limit',
      String(limit)
    ]);
  }

  async listMessages({ runId, uid, page = 1 }) {
    return this.#run([
      'chatmsg',
      '--run-id',
      String(runId),
      '--uid',
      String(uid),
      '--page',
      String(page)
    ]);
  }

  async openChatThread({ runId, uid }) {
    return this.#run([
      'chat-open-thread',
      '--run-id',
      String(runId),
      '--uid',
      String(uid)
    ]);
  }

  async inspectChatThreadState({ runId, strict = false }) {
    return this.#run([
      'chat-thread-state',
      '--run-id',
      String(runId),
      ...(strict ? ['--strict'] : [])
    ]);
  }

  async getResumePanel({ runId, uid }) {
    return this.#run([
      'resume-panel',
      '--run-id',
      String(runId),
      '--uid',
      String(uid)
    ]);
  }

  async selectChatJobFilter({ runId, jobName, jobId = null }) {
    const args = [
      'chat-select-job',
      '--run-id',
      String(runId),
      '--job-name',
      String(jobName)
    ];
    if (jobId) args.push('--job-id', String(jobId));
    return this.#run(args);
  }

  async selectChatUnreadFilter({ runId }) {
    return this.#run([
      'chat-select-unread',
      '--run-id',
      String(runId)
    ]);
  }

  // 探测 BOSS 全局 nav 上"沟通"菜单项的未读徽标数。轻量(单次 CDP evaluate),
  // 用于 source loop 红点抢占检测;不切 tab、不点击。
  async peekChatUnreadCount({ runId }) {
    return this.#run([
      'chat-peek-unread',
      '--run-id',
      String(runId)
    ]);
  }

  async selectChatAllFilter({ runId }) {
    return this.#run([
      'chat-select-all',
      '--run-id',
      String(runId)
    ]);
  }

  async selectChatLabelFilter({ runId, labelText }) {
    return this.#run([
      'chat-select-label',
      '--run-id',
      String(runId),
      '--label',
      String(labelText)
    ]);
  }

  async inspectVisibleChatList({ runId, limit = 30 }) {
    return this.#run([
      'chat-visible-list',
      '--run-id',
      String(runId),
      '--limit',
      String(limit)
    ]);
  }

  async scrollChatList({ runId }) {
    return this.#run([
      'chat-scroll-list',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectFullChatDataSources({ runId }) {
    return this.#run([
      'chat-full-datasources',
      '--run-id',
      String(runId)
    ]);
  }

  async scrollChatListToUid({ runId, encryptUid }) {
    return this.#run([
      'chat-scroll-to-uid',
      '--run-id',
      String(runId),
      '--uid',
      String(encryptUid)
    ]);
  }

  async bringToFront({ runId }) {
    // 默认(BOSS_BROWSER_FOCUS_EMULATION != '0')不再 Page.bringToFront 把窗口顶到前台:
    // 防 Chrome 后台节流已由 chrome-launcher 启动时注入的 focus emulation
    // (Emulation.setFocusEmulationEnabled + Page.setWebLifecycleState='active')接管,
    // 避免在个人电脑(toC)上抢走用户正在使用的其它应用焦点。设 =0 回退到 bring-to-front。
    if (this.env.BOSS_BROWSER_FOCUS_EMULATION !== '0') {
      return { ok: true, skipped: 'focus_emulation' };
    }
    return this.#run(['bring-to-front', '--run-id', String(runId)]);
  }

  async recoverBrowserWindowInteraction({ runId }) {
    const endpoint = String(this.env.BOSS_CDP_ENDPOINT || '').trim();
    if (!endpoint) throw new Error('window_isolation_endpoint_required');
    if (!this.nativeAutomationClient?.configured || !this.nativeAutomationClient?.recoverWindowInteraction) {
      throw new Error('native_automation_bridge_unavailable');
    }

    // Native owns the cross-process lease table. Check/recover it before touching CDP so a second
    // backend can never clear Input.setIgnoreInputEvents for a still-active native lease owner.
    let nativeRecovery = null;
    let nativeWindowUnavailableError = null;
    try {
      nativeRecovery = await this.nativeAutomationClient.recoverWindowInteraction({ endpoint });
      if (nativeRecovery?.ok !== true || nativeRecovery?.recovered !== true) {
        throw new Error(nativeRecovery?.error || 'browser_window_native_recovery_unconfirmed');
      }
    } catch (error) {
      if (/no_listening_pid|window_not_found/i.test(`${error?.code || ''} ${error?.message || ''}`)) {
        // Absence is only proof after CDP independently confirms that the old browser/session is gone.
        nativeWindowUnavailableError = error;
      } else {
        throw error;
      }
    }

    let cdpRecovery = null;
    let cdpRecoveryError = null;
    let guardRelease = null;
    // Native is now recovered (or tentatively absent). Close any in-process guard connection, then
    // clear cross-process/old-version target state with an independent false command.
    try {
      guardRelease = await this.#releaseRunInputGuards({ runId });
    } catch (error) {
      cdpRecoveryError = error;
    }
    try {
      const inputReset = await this.#setRunInputIgnored({ runId, ignore: false });
      if (inputReset?.ok !== true) {
        throw new Error(inputReset?.error || 'browser_window_cdp_recovery_unconfirmed');
      }
      cdpRecovery = {
        ...inputReset,
        ok: true,
        recovered: true,
        releasedGuards: Number(guardRelease?.released || 0)
      };
    } catch (error) {
      const message = error?.message || '';
      // pending run may have crashed before bind, so no session (and therefore no CDP lease) ever existed.
      if (/boss-session-.*(?:ENOENT|no such file or directory)|(?:ENOENT|no such file or directory).*boss-session-/i.test(message)) {
        cdpRecovery = { ok: true, recovered: false, skipped: 'run_session_missing' };
      } else if (/ECONNREFUSED|fetch failed|boss_(?:cdp_)?target_not_found|cdp_target_not_found/i.test(message)) {
        // Input.ignore is target-process state. If the local browser/target no longer exists, the old lease
        // disappeared with it; startup will launch/bind a fresh target later.
        cdpRecovery = { ok: true, recovered: false, skipped: 'browser_target_unavailable' };
      } else if (!cdpRecoveryError) {
        cdpRecoveryError = error;
      }
    }

    if (nativeWindowUnavailableError) {
      const browserAbsent = cdpRecovery?.skipped === 'browser_target_unavailable'
        || cdpRecovery?.skipped === 'run_session_missing';
      if (!browserAbsent) throw nativeWindowUnavailableError;
      nativeRecovery = { ok: true, recovered: false, skipped: 'browser_window_unavailable' };
    }
    if (cdpRecoveryError) throw cdpRecoveryError;

    return { ok: true, cdpRecovery, nativeRecovery };
  }

  async acquireBrowserWindowIsolation({ runId }) {
    // 两层 run 级隔离:
    // 1) CDP guard 从 target bind 后持有到 lease release。所有 in-process CLI 命令复用
    //    同一 BossCdpClient,自动化 dispatch 才短暂 lower,命令之间仍保持 ignore=true。
    // 2) Windows native EnableWindow(false) lease。
    let inputGuardAcquired = false;
    let nativeLease = null;
    try {
      try {
        await this.#acquireRunInputGuard({ runId });
        inputGuardAcquired = true;
      } catch (error) {
        console.warn(`[boss-cli-runner] input guard acquisition failed for run ${runId}: ${error.message}`);
      }

      if (this.nativeAutomationClient?.configured) {
        const endpoint = String(this.env.BOSS_CDP_ENDPOINT || '').trim();
        if (!endpoint) throw new Error('window_isolation_endpoint_required');
        nativeLease = await this.nativeAutomationClient.acquireWindowIsolation({
          endpoint,
          owner: `run-${runId}`
        });
      }

      const nativeEffective = Boolean(nativeLease) && !(
        nativeLease?.skipped
        || nativeLease?.result?.skipped
      );
      if (!inputGuardAcquired && !nativeEffective) {
        throw new Error('browser_window_isolation_unavailable');
      }
    } catch (error) {
      const rollbackErrors = error.rollbackError ? [error.rollbackError] : [];
      if (inputGuardAcquired) {
        await this.#releaseRunInputGuards({ runId }).catch((rollbackError) => {
          rollbackErrors.push(rollbackError);
          console.warn(`[boss-cli-runner] input guard rollback failed for run ${runId}: ${rollbackError.message}`);
        });
      }
      if (nativeLease?.release) {
        await this.#releaseNativeWindowLease(nativeLease).catch((rollbackError) => {
          rollbackErrors.push(rollbackError);
          console.warn(`[boss-cli-runner] native isolation rollback failed for run ${runId}: ${rollbackError.message}`);
        });
      }
      if (rollbackErrors.length > 0) {
        error.rollbackError = rollbackErrors.length === 1
          ? rollbackErrors[0]
          : new AggregateError(rollbackErrors, 'browser_window_isolation_rollback_failed');
      }
      throw error;
    }

    let released = false;
    return {
      leaseToken: nativeLease?.leaseToken || `cdp-guard-${runId}`,
      inputGuardAcquired,
      // 兼容既有观测字段,语义从 capability verified 升级为真实 lease acquired。
      inputGuardVerified: inputGuardAcquired,
      release: async () => {
        if (released) return false;
        const releaseErrors = [];
        if (inputGuardAcquired) {
          await this.#releaseRunInputGuards({ runId }).catch((error) => releaseErrors.push(error));
        }
        if (nativeLease?.release) {
          await this.#releaseNativeWindowLease(nativeLease).catch((error) => releaseErrors.push(error));
        }
        if (releaseErrors.length > 0) {
          throw releaseErrors.length === 1
            ? releaseErrors[0]
            : new AggregateError(releaseErrors, 'browser_window_isolation_release_failed');
        }
        released = true;
        return true;
      }
    };
  }

  async dismissBlockingOverlays({ runId }) {
    return this.#run(['dismiss-overlays', '--run-id', String(runId)]);
  }

  async inspectRecommendList({ runId, limit = 10 }) {
    return this.#run([
      'recommend-list',
      '--run-id',
      String(runId),
      '--limit',
      String(limit)
    ]);
  }

  async loadMoreRecommendCandidates({ runId }) {
    return this.#run([
      'recommend-load-more',
      '--run-id',
      String(runId)
    ]);
  }

  async clickRecommendGreetByCoords({ runId, x, y }) {
    return this.#run([
      'recommend-greet-coords',
      '--run-id',
      String(runId),
      '--x',
      String(x),
      '--y',
      String(y)
    ]);
  }

  async scrollCardIntoView({ runId, cardIndex }) {
    return this.#run([
      'recommend-scroll-card',
      '--run-id', String(runId),
      '--card-index', String(cardIndex)
    ]);
  }

  async clickRecommendCard({ runId, cardIndex, yOffset = -40 }) {
    return this.#run([
      'recommend-click-card',
      '--run-id', String(runId),
      '--card-index', String(cardIndex),
      '--y-offset', String(yOffset)
    ]);
  }

  async switchRecommendToLatest({ runId }) {
    return this.#run(['recommend-switch-latest', '--run-id', String(runId)]);
  }

  async clickAtCoords({ runId, x, y }) {
    return this.#run([
      'click-at-coords',
      '--run-id', String(runId),
      '--x', String(x),
      '--y', String(y)
    ]);
  }

  async closeRecommendPopup({ runId }) {
    return this.#run(['recommend-close-popup', '--run-id', String(runId)]);
  }

  async switchRecommendToGridView({ runId }) {
    return this.#run(['recommend-switch-grid', '--run-id', String(runId)]);
  }

  async selectRecommendJob({ runId, jobName, jobId = null }) {
    const args = [
      'recommend-select-job',
      '--run-id',
      String(runId),
      '--job-name',
      String(jobName || '')
    ];
    if (jobId) {
      args.push('--job-id', String(jobId));
    }
    return this.#run(args);
  }

  async clickFirstRecommendCard({ runId }) {
    return this.#run([
      'recommend-click-first-card',
      '--run-id',
      String(runId)
    ]);
  }

  async readOpenThreadMessages({ runId, limit = 20 }) {
    return this.#run([
      'chat-read-messages',
      '--run-id',
      String(runId),
      '--limit',
      String(limit)
    ]);
  }

  async clickChatRow({ runId, index, dataId }) {
    const args = ['chat-click-row', '--run-id', String(runId)];
    if (index !== undefined) {
      args.push('--index', String(index));
    }
    if (dataId) {
      args.push('--data-id', String(dataId));
    }
    return this.#run(args);
  }

  async navigateTo({ runId, url, force = false }) {
    const args = [
      'navigate',
      '--run-id',
      String(runId),
      '--url',
      String(url)
    ];
    if (force) {
      args.push('--force');
    }
    return this.#run(args);
  }

  async captureScreenshot({ runId, outputPath }) {
    return this.#run([
      'screenshot',
      '--run-id',
      String(runId),
      '--output-path',
      String(outputPath)
    ]);
  }

  async sendChatMessage({ runId, text }) {
    return this.#run([
      'chat-send-message',
      '--run-id',
      String(runId),
      '--text',
      String(text)
    ]);
  }

  async sendChatImage({ runId, imagePath }) {
    return this.#run([
      'chat-send-image',
      '--run-id',
      String(runId),
      '--image-path',
      String(imagePath)
    ]);
  }

  async clickRequestResume({ runId, expectedUid = '' }) {
    return this.#run([
      'chat-request-resume',
      '--run-id',
      String(runId),
      ...(expectedUid ? ['--expected-uid', String(expectedUid)] : [])
    ]);
  }

  async clickExchangeAction({ runId, actionText = '求简历', expectedUid = '' }) {
    return this.#run([
      'chat-exchange-action',
      '--run-id',
      String(runId),
      '--action-text',
      String(actionText),
      ...(expectedUid ? ['--expected-uid', String(expectedUid)] : [])
    ]);
  }

  async inspectResumeRequestState({ runId }) {
    return this.#run([
      'chat-request-resume-state',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectAttachmentState({ runId }) {
    return this.#run([
      'attachment-state',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectContactExchangeState({ runId }) {
    return this.#run([
      'contact-exchange-state',
      '--run-id',
      String(runId)
    ]);
  }
  async inspectExchangedContactValue({ runId, contactType, expectedUid = '' }) {
    return this.#run([
      'contact-exchanged-value',
      '--run-id',
      String(runId),
      '--contact-type',
      String(contactType),
      ...(expectedUid ? ['--expected-uid', String(expectedUid)] : [])
    ]);
  }

  async inspectResumeConsentState({ runId }) {
    return this.#run([
      'resume-consent-state',
      '--run-id',
      String(runId)
    ]);
  }

  async acceptResumeConsent({ runId, expectedUid = '' }) {
    return this.#run([
      'resume-accept-consent',
      '--run-id',
      String(runId),
      ...(expectedUid ? ['--expected-uid', String(expectedUid)] : [])
    ]);
  }

  async inspectContactRequestConsentState({ runId }) {
    return this.#run([
      'contact-request-consent-state',
      '--run-id',
      String(runId)
    ]);
  }

  async acceptContactRequestConsent({ runId, expectedUid = '' }) {
    return this.#run([
      'contact-request-accept-consent',
      '--run-id',
      String(runId),
      ...(expectedUid ? ['--expected-uid', String(expectedUid)] : [])
    ]);
  }

  async resumeDownload({ runId, outputPath, expectedUid = '' }) {
    return this.#run([
      'resume-download',
      '--run-id',
      String(runId),
      '--output-path',
      String(outputPath),
      ...(expectedUid ? ['--expected-uid', String(expectedUid)] : [])
    ]);
  }

  async getResumePreviewMeta({ runId }) {
    return this.#run([
      'resume-preview-meta',
      '--run-id',
      String(runId)
    ]);
  }

  async closeResumeDetail({ runId }) {
    return this.#run([
      'resume-close-detail',
      '--run-id',
      String(runId)
    ]);
  }

  async scrapeRecruitData({ runId }) {
    return this.#run([
      'recruit-data',
      '--run-id',
      String(runId)
    ]);
  }

  async setupResumeCanvasCapture({ runId }) {
    return this.#run([
      'recommend-setup-canvas-capture',
      '--run-id',
      String(runId)
    ]);
  }

  async resetResumeCanvasCapture({ runId }) {
    return this.#run([
      'recommend-reset-canvas-capture',
      '--run-id',
      String(runId)
    ]);
  }

  async scrollAndReadResumeDetail({ runId }) {
    return this.#run([
      'recommend-scroll-read-detail',
      '--run-id',
      String(runId)
    ]);
  }

  async applyRecommendFilters({ runId, filters }) {
    return this.#run([
      'recommend-apply-filters',
      '--run-id',
      String(runId),
      '--filters',
      JSON.stringify(filters)
    ]);
  }

  // C/D 层命中后调用 BOSS 推荐详情 popup / chat 对话框里的"不合适"按钮。
  // context: 'recommend_detail' | 'chat_dialog'
  // 返回 { ok:true, clicked:true, ...} 或 { ok:false, reason:... }（不抛错）
  async markCandidateUnfit({ runId, context = 'recommend_detail' } = {}) {
    return this.#run([
      'mark-candidate-unfit',
      '--run-id',
      String(runId),
      '--context',
      String(context)
    ]);
  }

  async #releaseNativeWindowLease(nativeLease, attempts = 3) {
    let lastError = null;
    const maxAttempts = Math.max(1, Math.floor(Number(attempts) || 1));
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await nativeLease.release();
      } catch (error) {
        lastError = error;
        if (attempt + 1 < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
        }
      }
    }
    throw lastError || new Error('native_window_isolation_release_failed');
  }

  async #acquireRunInputGuard({ runId }) {
    const result = await this.#run(['acquire-input-guard', '--run-id', String(runId)]);
    if (result?.ok !== true) throw new Error('boss_input_guard_acquisition_rejected');
    return result;
  }

  // 执行期掉守卫(连接死亡/re-raise 失败)只在共享 CdpClient 里留了记录,这里透出
  // 给 service 层写 run 事件;取走即清空。
  drainInputGuardDrops() {
    return this.cliDependencies?.cdpClient?.drainInputGuardDrops?.() || [];
  }

  async #releaseRunInputGuards({ runId }) {
    const result = await this.#run(['release-input-guards', '--run-id', String(runId)]);
    if (result?.ok !== true) throw new Error('boss_input_guard_release_rejected');
    return result;
  }

  async #setRunInputIgnored({ runId, ignore, attempts = 3 }) {
    let lastError = null;
    const maxAttempts = Math.max(1, Math.floor(Number(attempts) || 1));
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      try {
        return await this.#run([
          'set-ignore-input-events',
          '--run-id', String(runId),
          '--ignore', ignore ? 'true' : 'false'
        ]);
      } catch (error) {
        lastError = error;
        if (attempt + 1 < maxAttempts) {
          await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
        }
      }
    }
    throw lastError || new Error('boss_input_isolation_command_failed');
  }

  async #run(argv) {
    const result = await this.executeCliImpl(argv, {
      env: this.env,
      envFilePath: this.envFilePath,
      dependencies: this.cliDependencies || {}
    });

    if (!result || result.exitCode !== 0) {
      throw new Error(result?.stderr || 'boss_cli_command_failed');
    }

    if (!result.stdout) {
      throw new Error('boss_cli_stdout_missing');
    }

    return JSON.parse(result.stdout);
  }
}

module.exports = {
  BossCliRunner
};
