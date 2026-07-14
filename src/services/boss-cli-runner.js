const { executeCli } = require('../../scripts/boss-cli');
const { NativeAutomationClient } = require('./native-automation-client');

class BossCliRunner {
  constructor({
    executeCliImpl = executeCli,
    env = process.env,
    envFilePath,
    nativeAutomationClient = null
  } = {}) {
    this.executeCliImpl = executeCliImpl;
    this.env = env;
    this.envFilePath = envFilePath;
    this.nativeAutomationClient = nativeAutomationClient || new NativeAutomationClient({
      url: env.TOC_NATIVE_AUTOMATION_BRIDGE_URL,
      token: env.TOC_NATIVE_AUTOMATION_BRIDGE_TOKEN
    });
  }

  async bindTarget({ runId, mode = null, jobKey = null, jobId = null }) {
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

  async inspectChatThreadState({ runId }) {
    return this.#run([
      'chat-thread-state',
      '--run-id',
      String(runId)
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

  async acquireBrowserWindowIsolation({ runId }) {
    // 两层隔离:
    // 1) 页级 CDP Input.setIgnoreInputEvents(true) —— Mac/Win 都能挡住网页内用户点击
    // 2) OS 窗口冻结(Win32 EnableWindow) —— 仅 native bridge 可用时生效
    // 释放时先解 CDP 禁手,再释放 OS lease;CDP 解禁失败不阻断 OS 释放。
    let inputIgnored = false;
    try {
      await this.#run([
        'set-ignore-input-events',
        '--run-id', String(runId),
        '--ignore', 'true'
      ]);
      inputIgnored = true;
    } catch (error) {
      // 页级禁手失败不阻断 run(兼容旧 Chrome / 单测 mock),记日志后继续。
      console.warn(`[boss-cli-runner] setIgnoreInputEvents(true) failed for run ${runId}: ${error.message}`);
    }

    let nativeLease = null;
    if (this.nativeAutomationClient?.configured) {
      const endpoint = String(this.env.BOSS_CDP_ENDPOINT || '').trim();
      if (!endpoint) throw new Error('window_isolation_endpoint_required');
      nativeLease = await this.nativeAutomationClient.acquireWindowIsolation({
        endpoint,
        owner: `run-${runId}`
      });
    }

    if (!inputIgnored && !nativeLease) return null;

    return {
      leaseToken: nativeLease?.leaseToken || `cdp-ignore-${runId}`,
      inputIgnored,
      release: async () => {
        if (inputIgnored) {
          try {
            await this.#run([
              'set-ignore-input-events',
              '--run-id', String(runId),
              '--ignore', 'false'
            ]);
          } catch (error) {
            console.warn(`[boss-cli-runner] setIgnoreInputEvents(false) failed for run ${runId}: ${error.message}`);
          }
        }
        if (nativeLease?.release) {
          return nativeLease.release();
        }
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

  async clickRequestResume({ runId }) {
    return this.#run([
      'chat-request-resume',
      '--run-id',
      String(runId)
    ]);
  }

  async clickExchangeAction({ runId, actionText = '求简历' }) {
    return this.#run([
      'chat-exchange-action',
      '--run-id',
      String(runId),
      '--action-text',
      String(actionText)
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
  async inspectExchangedContactValue({ runId, contactType }) {
    return this.#run([
      'contact-exchanged-value',
      '--run-id',
      String(runId),
      '--contact-type',
      String(contactType)
    ]);
  }

  async inspectResumeConsentState({ runId }) {
    return this.#run([
      'resume-consent-state',
      '--run-id',
      String(runId)
    ]);
  }

  async acceptResumeConsent({ runId }) {
    return this.#run([
      'resume-accept-consent',
      '--run-id',
      String(runId)
    ]);
  }

  async inspectContactRequestConsentState({ runId }) {
    return this.#run([
      'contact-request-consent-state',
      '--run-id',
      String(runId)
    ]);
  }

  async acceptContactRequestConsent({ runId }) {
    return this.#run([
      'contact-request-accept-consent',
      '--run-id',
      String(runId)
    ]);
  }

  async resumeDownload({ runId, outputPath }) {
    return this.#run([
      'resume-download',
      '--run-id',
      String(runId),
      '--output-path',
      String(outputPath)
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

  async #run(argv) {
    const result = await this.executeCliImpl(argv, {
      env: this.env,
      envFilePath: this.envFilePath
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
