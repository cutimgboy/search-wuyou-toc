const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');

const {
  getUrl,
  evaluateJson,
  bossFetch,
  isBossChatConversationUrl,
  selectChatJobFilter,
  selectChatUnreadFilter,
  selectChatAllFilter,
  inspectVisibleChatList,
  inspectFullChatDataSources,
  clickChatRow,
  clearBossLoginState,
  clickRecommendPager,
  clickRecommendGreet,
  clickRecommendGreetByCoords,
  clickRecommendCard,
  selectRecommendJob,
  applyRecommendFilters,
  inspectRecommendState,
  inspectRecommendDetail,
  openChatThread,
  inspectChatThreadState,
  inspectAttachmentState,
  inspectContactExchangeState,
  inspectExchangedContactValue,
  inspectResumeConsentState,
  inspectResumeRequestState,
  acceptResumeConsent,
  inspectRecommendList,
  loadMoreRecommendCandidates,
  sendChatMessage,
  sendChatImage,
  clickRequestResume,
  clickExchangeAction,
  readOpenThreadMessages,
  inspectResumePreviewMeta,
  downloadResumeAttachment,
  closeResumeDetail,
  dismissBlockingOverlays,
  closeRecommendPopup,
  markCandidateUnfit,
  scrollChatList,
  buildRecommendQuotaStateExpression,
  buildResumeDetailScrollPlan,
  buildDismissBlockingOverlaysExpression
} = require('../src/services/boss-browser-commands');
const { buildRecommendPopupCloseTargetExpression, tryClickPopupClose } = require('../src/services/boss-commands-page');
const {
  buildRecommendStateExpression,
  buildRecommendGreetTargetExpression,
  buildRecommendGreetResultExpression,
  closeRecommendFilterPanelBestEffort
} = require('../src/services/boss-commands-recommend');
const {
  checkResumeDetailOpen,
  buildLocateResumePreviewButtonExpression
} = require('../src/services/boss-commands-resume');

async function withImmediateTimers(fn) {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (callback, _ms, ...args) => {
    callback(...args);
    return 0;
  };
  try {
    return await fn();
  } finally {
    global.setTimeout = originalSetTimeout;
  }
}


test('clearBossLoginState clears profile cookies and page storage before relogin', async () => {
  const calls = [];
  const result = await clearBossLoginState({
    cdpClient: {
      async sendCommand(payload) {
        calls.push(payload);
        return {};
      }
    },
    targetId: 'boss-login',
    urlPrefix: 'https://www.zhipin.com/'
  });

  assert.deepEqual(calls.map((call) => call.method), [
    'Runtime.evaluate',
    'Network.clearBrowserCookies'
  ]);
  assert.equal(calls[0].targetId, 'boss-login');
  assert.match(calls[0].params.expression, /localStorage\.clear/);
  assert.match(calls[0].params.expression, /sessionStorage\.clear/);
  assert.deepEqual(result, { ok: true, cookiesCleared: true, storageCleared: true });
});

test('resume detail scroll plan uses varied steps waits and occasional backtracking', () => {
  const plan = buildResumeDetailScrollPlan({
    maxScrollRange: 3200,
    maxSteps: 6,
    // Low deterministic random forces the long-wait, small-step and backtrack
    // branches so the test proves those anti-fingerprint paths exist.
    random: () => 0.01
  });

  assert.ok(plan.length > 3, 'plan should include several scroll segments');
  assert.equal(plan[0].pos, 0);
  assert.ok(plan.some((step) => step.backtrackPos !== null), 'plan should occasionally look back');
  assert.ok(plan.every((step) => step.waitMs >= 350 && step.waitMs <= 2500), 'waits should stay bounded');
  assert.ok(plan.some((step) => step.waitMs > 950), 'plan should include occasional longer reading pauses');

  const deltas = plan.slice(1).map((step, index) => step.pos - plan[index].pos);
  assert.ok(deltas.some((delta) => delta !== 800), 'scroll positions must not be fixed 800px increments');
  assert.ok(deltas.every((delta) => delta >= 220 && delta <= 920), 'forward steps should stay in the humanized bounds');
});


test('clickChatRow jitters click coordinates inside the row instead of fixed center', async () => {
  const clicks = [];
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({ ok: true, x: 200, y: 120, width: 100, height: 40, name: '张三', dataId: 'row-1' })
    }),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await withImmediateTimers(() => clickChatRow({
    cdpClient,
    targetId: 'target-1',
    urlPrefix: 'https://www.zhipin.com',
    dataId: 'row-1',
    random: () => 0
  }));

  assert.equal(result.ok, true);
  assert.equal(clicks.length, 1);
  assert.notDeepEqual(
    { x: clicks[0].x, y: clicks[0].y },
    { x: 200, y: 120 },
    '点击不应总落在行中心点'
  );
  assert.ok(clicks[0].x >= 170 && clicks[0].x <= 230);
  assert.ok(clicks[0].y >= 110 && clicks[0].y <= 130);
});

test('inspectVisibleChatList detects BOSS badge-count red dots and Vue unread count', async () => {
  const row = createFakeNode({
    className: 'geek-item',
    attributes: { 'data-id': 'row-1' },
    querySelectorMap: {
      '.geek-name, .name': createFakeNode({ textContent: '陈雪松' }),
      '.source-job, .job-name': createFakeNode({ textContent: '销售专员' }),
      '.time, .time-shadow': createFakeNode({ textContent: '10:48' }),
      '.last-msg, .message, .msg': createFakeNode({ textContent: '能介绍下贵公司和销售的产品吗' }),
      '.unread, .unread-count, [class*="unread"], .badge-count, [class*="badge-count"]': createFakeNode({
        className: 'badge-count badge-count-common-less',
        textContent: '2',
        offsetWidth: 16,
        offsetHeight: 16
      })
    }
  });
  row.__vue__ = { $props: { source: { encryptUid: 'enc-uid-1', newMsgCount: 2 } } };
  const document = createFakeDocument({ querySelectorAllMap: { '.geek-item': [row] } });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectVisibleChatList({ cdpClient, targetId: 'target-1', limit: 10 });

  assert.equal(result.threads[0].encryptUid, 'enc-uid-1');
  assert.equal(result.threads[0].unreadCount, 2);
  assert.equal(result.threads[0].hasUnread, true);
});

test('inspectFullChatDataSources preserves BOSS thread snapshot fields before a click clears unread state', async () => {
  const userList = createFakeNode({ className: 'user-list' });
  userList.__vue__ = {
    $props: {
      dataSources: [{
        uid: 505590661,
        friendId: 505590661,
        friendSource: 0,
        encryptUid: 'enc-geek-1',
        encryptJobId: 'enc-job-1',
        uniqueId: '505590661-0',
        name: '朱俊',
        jobName: '销售专员',
        newMsgCount: 1,
        unreadMidArr: [359709731644936],
        lastText: '朱俊的手机号：*****',
        lastMsgId: 359709731644936,
        lastTS: 1782958958702,
        formateTime: '昨天',
        relationLabelList: [2, 4, 5, 9],
        sourceTitle: '',
        lastIsSelf: false
      }]
    },
    $data: {
      range: { start: 0, end: 39 }
    }
  };
  const document = createFakeDocument({ querySelectorMap: { '.user-list': userList } });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectFullChatDataSources({ cdpClient, targetId: 'target-1' });

  assert.equal(result.ok, true);
  assert.equal(result.total, 1);
  assert.deepEqual(result.renderedRange, { start: 0, end: 39 });
  assert.deepEqual(result.threads[0], {
    index: 0,
    uid: 505590661,
    friendId: 505590661,
    friendSource: 0,
    dataId: '505590661-0',
    encryptUid: 'enc-geek-1',
    uniqueId: '505590661-0',
    name: '朱俊',
    jobName: '销售专员',
    encryptJobId: 'enc-job-1',
    lastText: '朱俊的手机号：*****',
    lastMsgId: 359709731644936,
    lastTs: 1782958958702,
    formateTime: '昨天',
    unreadCount: 1,
    unreadMidArr: [359709731644936],
    relationLabelList: [2, 4, 5, 9],
    sourceTitle: '',
    lastIsSelf: false
  });
});

test('readOpenThreadMessages classifies BOSS message cards and extracts full contact values from the pane', async () => {
  const phoneCard = createFakeNode({
    className: 'message-card-wrap green',
    textContent: '朱俊的手机号：13206062016 复制手机号',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '朱俊的手机号：13206062016'
      })
    }
  });
  const resumeCard = createFakeNode({
    className: 'message-card-wrap boss-green',
    textContent: '朱俊-销售专员.pdf 点击预览附件简历',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '朱俊-销售专员.pdf'
      })
    }
  });
  const jobCard = createFakeNode({
    className: 'message-card-wrap blue',
    textContent: '7月1日 沟通的职位-销售专员',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '7月1日 沟通的职位-销售专员'
      })
    }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.item-myself, .item-friend': [],
      '.message-card-wrap': [jobCard, resumeCard, phoneCard]
    }
  });
  const document = {
    querySelector(selector) {
      if (selector.includes('.chat-conversation')) return threadPane;
      return null;
    }
  };
  const cdpClient = createAsyncVmCdpClient({ document });

  const result = await readOpenThreadMessages({ cdpClient, targetId: 'target-1', limit: 10 });

  assert.equal(result.ok, true);
  assert.equal(result.messages.length, 3);
  assert.deepEqual(result.messages.map((m) => m.messageType), ['job_card', 'resume_attachment', 'contact_phone']);
  assert.equal(result.messages[1].attachment.fileName, '朱俊-销售专员.pdf');
  assert.equal(result.messages[2].contact.phone, '13206062016');
  assert.equal(result.contacts.phone, '13206062016');
  assert.equal(result.attachments[0].fileName, '朱俊-销售专员.pdf');
});

test('readOpenThreadMessages extracts unwrapped contact cards and preserves masked phone display', async () => {
  const phoneCard = createFakeNode({
    className: 'message-card green',
    textContent: '朱俊的手机号：132****2016 复制手机号',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '朱俊的手机号：132****2016'
      })
    }
  });
  const wechatCard = createFakeNode({
    className: 'message-card green',
    textContent: '朱俊的微信号：sales_wx_2016 复制微信',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '朱俊的微信号：sales_wx_2016'
      })
    }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.message-card': [phoneCard, wechatCard]
    }
  });
  const document = {
    querySelector(selector) {
      if (selector.includes('.chat-conversation')) return threadPane;
      return null;
    }
  };
  const cdpClient = createAsyncVmCdpClient({ document });

  const result = await readOpenThreadMessages({ cdpClient, targetId: 'target-1', limit: 10 });

  assert.equal(result.ok, true);
  assert.equal(result.messages.length, 2);
  assert.equal(result.messages[0].messageType, 'contact_phone');
  assert.equal(result.messages[0].contact.phoneMasked, true);
  assert.equal(result.messages[0].contact.phoneDisplay, '132****2016');
  assert.equal(result.messages[1].messageType, 'contact_wechat');
  assert.equal(result.messages[1].contact.wechat, 'sales_wx_2016');
  assert.equal(result.contacts.phone, undefined);
  assert.equal(result.contacts.wechat, 'sales_wx_2016');
});

test('readOpenThreadMessages preserves DOM order across text and card messages', async () => {
  const me = createFakeNode({
    className: 'item-myself',
    querySelectorMap: {
      '.text span': createFakeNode({ textContent: '我已经发出的上一句送达' }),
      '.message-time .time, .time': createFakeNode({ textContent: '10:00' })
    }
  });
  const phoneCard = createFakeNode({
    className: 'message-card-wrap green',
    textContent: '朱俊的手机号：13206062016 复制手机号',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '朱俊的手机号：13206062016'
      })
    }
  });
  const other = createFakeNode({
    className: 'item-friend',
    querySelectorMap: {
      '.text span': createFakeNode({ textContent: '候选人最后补充了一句' }),
      '.message-time .time, .time': createFakeNode({ textContent: '10:02' })
    }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.item-myself, .item-friend, .message-card-wrap, .message-card': [me, phoneCard, other]
    }
  });
  const document = {
    querySelector(selector) {
      if (selector.includes('.chat-conversation')) return threadPane;
      return null;
    }
  };
  const cdpClient = createAsyncVmCdpClient({ document });

  const result = await readOpenThreadMessages({ cdpClient, targetId: 'target-1', limit: 10 });

  assert.equal(result.ok, true);
  assert.deepEqual(result.messages.map((m) => m.messageType), ['text', 'contact_phone', 'text']);
  assert.deepEqual(result.messages.map((m) => m.from), ['me', 'system', 'other']);
  assert.equal(result.messages.at(-1).text, '候选人最后补充了一句');
});

test('readOpenThreadMessages deduplicates nested message-card nodes', async () => {
  const outerCard = createFakeNode({
    className: 'message-card-wrap green',
    textContent: '朱俊的微信号：sales_wx_2016 复制微信',
    querySelectorMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': createFakeNode({
        textContent: '朱俊的微信号：sales_wx_2016'
      })
    }
  });
  const innerCard = createFakeNode({
    className: 'message-card',
    textContent: '朱俊的微信号：sales_wx_2016'
  });
  outerCard.closest = (selector) => (selector === '.message-card-wrap' ? outerCard : null);
  outerCard.contains = (node) => node === outerCard || node === innerCard;
  innerCard.closest = (selector) => (selector === '.message-card-wrap' ? outerCard : null);
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.item-myself, .item-friend, .message-card-wrap, .message-card': [outerCard, innerCard]
    }
  });
  const document = {
    querySelector(selector) {
      if (selector.includes('.chat-conversation')) return threadPane;
      return null;
    }
  };
  const cdpClient = createAsyncVmCdpClient({ document });

  const result = await readOpenThreadMessages({ cdpClient, targetId: 'target-1', limit: 10 });

  assert.equal(result.ok, true);
  assert.equal(result.messages.length, 1);
  assert.equal(result.messages[0].messageType, 'contact_wechat');
  assert.equal(result.contacts.wechat, 'sales_wx_2016');
});

test('readOpenThreadMessages reads messages from conversation-box fallback', async () => {
  const me = createFakeNode({
    className: 'item-myself',
    querySelectorMap: {
      '.text span': createFakeNode({ textContent: '请问在考虑新的工作机会吗？送达' }),
      '.text': createFakeNode({ textContent: '请问在考虑新的工作机会吗？送达' }),
      '.message-time .time, .time': createFakeNode({ textContent: '10:00' })
    }
  });
  const other = createFakeNode({
    className: 'item-friend',
    querySelectorMap: {
      '.text span': createFakeNode({ textContent: '做啥子' }),
      '.text': createFakeNode({ textContent: '做啥子' }),
      '.message-time .time, .time': createFakeNode({ textContent: '10:01' })
    }
  });
  const threadPane = createFakeNode({
    className: 'conversation-box',
    querySelectorAllMap: { '.item-myself, .item-friend': [me, other] }
  });
  const document = {
    querySelector(selector) {
      if (selector.includes('.conversation-box')) return threadPane;
      return null;
    }
  };
  const cdpClient = {
    evaluate: async (payload) => {
      const context = vm.createContext({
        document,
        JSON,
        Array,
        String,
        setTimeout: (fn) => { fn(); return 0; }
      });
      return { type: 'string', value: await vm.runInContext(payload.expression, context) };
    }
  };

  const result = await readOpenThreadMessages({ cdpClient, targetId: 'target-1', limit: 5 });

  assert.equal(result.ok, true);
  assert.equal(result.total, 2);
  assert.deepEqual(result.messages.map((m) => m.from), ['me', 'other']);
  assert.equal(result.messages[0].text, '请问在考虑新的工作机会吗？');
  assert.equal(result.messages[0].readStatus, '送达');
  assert.equal(result.messages[1].text, '做啥子');
});

test('getUrl reads the current URL from the bound target', async () => {
  const calls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.push(payload);
      return {
        type: 'string',
        value: 'https://www.zhipin.com/web/chat/recommend?jobid=1'
      };
    }
  };

  const url = await getUrl({ cdpClient, targetId: 'target-1' });

  assert.equal(url, 'https://www.zhipin.com/web/chat/recommend?jobid=1');
  assert.equal(calls[0].targetId, 'target-1');
  assert.match(calls[0].expression, /window\.location\.href/);
});

test('evaluateJson parses JSON returned from Runtime.evaluate', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: '{"ok":true,"count":2}'
    })
  };

  const result = await evaluateJson({
    cdpClient,
    targetId: 'target-1',
    expression: 'JSON.stringify({ ok: true, count: 2 })'
  });

  assert.deepEqual(result, { ok: true, count: 2 });
});

test('applyRecommendFilters verifies the confirm click collapses the filter panel', async () => {
  const clicks = [];
  const panelStates = [
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: false, ready: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      let payload;
      if (expression.includes('filter_label_not_found') && expression.includes('.filter-label')) {
        payload = { ok: true, x: 100, y: 40 };
      } else if (expression.includes("const items = recDoc?.querySelectorAll('.filter-item')")) {
        payload = { ok: true, itemCount: 13 };
      } else if (expression.includes('row_not_found')) {
        payload = { ok: true, found: true, x: 120, y: 240 };
      } else if (expression.includes('recommend_filter_confirm_find_error')) {
        payload = { ok: true, found: true, x: 220, y: 320 };
      } else if (expression.includes('recommend_filter_panel_state_error')) {
        payload = panelStates.shift();
      } else {
        throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
      }
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  const result = await withImmediateTimers(() => applyRecommendFilters({
    cdpClient,
    targetId: 'target-1',
    filters: { degree: '大专' }
  }));

  assert.equal(result.ok, true);
  assert.equal(result.confirm.verifiedClosed, true);
  assert.equal(result.confirm.fallbackUsed, false);
  assert.equal(clicks.length, 3);
  assert.deepEqual(clicks[2], { targetId: 'target-1', urlPrefix: undefined, x: 220, y: 320 });
});

test('applyRecommendFilters reuses an already expanded filter panel instead of toggling it closed', async () => {
  const clicks = [];
  let labelProbeCount = 0;
  const panelStates = [
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: false, ready: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      let payload;
      if (expression.includes('filter_label_not_found') && expression.includes('.filter-label')) {
        labelProbeCount += 1;
        payload = { ok: true, x: 100, y: 40 };
      } else if (expression.includes("const items = recDoc?.querySelectorAll('.filter-item')")) {
        // Real BOSS removes the panel and every .filter-item immediately when an
        // already-expanded filter label is clicked again.
        payload = { ok: true, itemCount: 0 };
      } else if (expression.includes('row_not_found')) {
        payload = { ok: true, found: true, x: 120, y: 240 };
      } else if (expression.includes('recommend_filter_confirm_find_error')) {
        payload = { ok: true, found: true, x: 220, y: 320 };
      } else if (expression.includes('recommend_filter_panel_state_error')) {
        payload = panelStates.shift();
      } else {
        throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
      }
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  const result = await withImmediateTimers(() => applyRecommendFilters({
    cdpClient,
    targetId: 'target-1',
    filters: { degree: '大专' }
  }));

  assert.equal(result.ok, true);
  assert.equal(labelProbeCount, 0);
  assert.equal(result.open.alreadyExpanded, true);
  assert.deepEqual(clicks, [
    { targetId: 'target-1', urlPrefix: undefined, x: 120, y: 240 },
    { targetId: 'target-1', urlPrefix: undefined, x: 220, y: 320 }
  ]);
});

test('applyRecommendFilters retries one trusted open click after the first verified no-op', async () => {
  const clicks = [];
  const panelStates = [
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: false, ready: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      let payload;
      if (expression.includes('filter_label_not_found') && expression.includes('.filter-label')) {
        payload = { ok: true, x: 100, y: 40 };
      } else if (expression.includes('row_not_found')) {
        payload = { ok: true, found: true, x: 120, y: 240 };
      } else if (expression.includes('recommend_filter_confirm_find_error')) {
        payload = { ok: true, found: true, x: 220, y: 320 };
      } else if (expression.includes('recommend_filter_panel_state_error')) {
        payload = panelStates.shift();
      } else {
        throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
      }
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  const result = await withImmediateTimers(() => applyRecommendFilters({
    cdpClient,
    targetId: 'target-1',
    filters: { degree: '大专' }
  }));

  assert.equal(result.open.retryUsed, true);
  assert.deepEqual(clicks, [
    { targetId: 'target-1', urlPrefix: undefined, x: 100, y: 40 },
    { targetId: 'target-1', urlPrefix: undefined, x: 100, y: 40 },
    { targetId: 'target-1', urlPrefix: undefined, x: 120, y: 240 },
    { targetId: 'target-1', urlPrefix: undefined, x: 220, y: 320 }
  ]);
});

test('applyRecommendFilters closes a visible filter shell when its rows never become ready', async () => {
  const clicks = [];
  const panelStates = [
    { ok: true, expanded: true, ready: false },
    { ok: true, expanded: true, ready: false },
    { ok: true, expanded: true, ready: false },
    { ok: true, expanded: true, ready: false },
    { ok: true, expanded: true, ready: false },
    { ok: true, expanded: false, ready: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      let payload;
      if (expression.includes('recommend_filter_panel_close_probe_error')) {
        payload = { ok: true, x: 88, y: 44 };
      } else if (expression.includes('recommend_filter_panel_state_error')) {
        payload = panelStates.shift();
      } else {
        throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
      }
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  await assert.rejects(
    () => withImmediateTimers(() => applyRecommendFilters({
      cdpClient,
      targetId: 'target-1',
      filters: { degree: '大专' }
    })),
    /recommend_filter_panel_not_expanded/
  );

  assert.deepEqual(clicks, [
    { targetId: 'target-1', urlPrefix: undefined, x: 88, y: 44 }
  ]);
});

test('applyRecommendFilters marks cleanup uncertainty when a failed open cannot be verified closed', async () => {
  const clicks = [];
  const panelStates = [
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: false, ready: false },
    { ok: false, expanded: false, ready: false, reason: 'frame_unavailable' }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      let payload;
      if (expression.includes('filter_label_not_found') && expression.includes('.filter-label')) {
        payload = { ok: true, x: 100, y: 40 };
      } else if (expression.includes('recommend_filter_panel_state_error')) {
        payload = panelStates.shift();
      } else {
        throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
      }
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  await assert.rejects(
    () => withImmediateTimers(() => applyRecommendFilters({
      cdpClient,
      targetId: 'target-1',
      filters: { degree: '大专' }
    })),
    /recommend_filter_cleanup_unverified:recommend_filter_panel_not_expanded/
  );

  assert.deepEqual(clicks, [
    { targetId: 'target-1', urlPrefix: undefined, x: 100, y: 40 },
    { targetId: 'target-1', urlPrefix: undefined, x: 100, y: 40 }
  ]);
});

test('applyRecommendFilters throws and closes panel when confirm click is not verified', async () => {
  const clicks = [];
  let domClickExpression = '';
  const panelStates = [
    { ok: true, expanded: false, ready: false },
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: true, ready: true },
    { ok: true, expanded: false, ready: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      let payload;
      if (expression.includes('recommend_filter_panel_close_probe_error')) {
        payload = { ok: true, alreadyClosed: false, x: 88, y: 44 };
      } else if (expression.includes('filter_label_not_found') && expression.includes('.filter-label')) {
        payload = { ok: true, x: 100, y: 40 };
      } else if (expression.includes("const items = recDoc?.querySelectorAll('.filter-item')")) {
        payload = { ok: true, itemCount: 13 };
      } else if (expression.includes('row_not_found')) {
        payload = { ok: true, found: true, x: 120, y: 240 };
      } else if (expression.includes('recommend_filter_confirm_find_error')) {
        payload = { ok: true, found: true, x: 220, y: 320 };
      } else if (expression.includes('recommend_filter_panel_state_error')) {
        payload = panelStates.shift();
      } else if (expression.includes('recommend_filter_confirm_dom_click_error')) {
        domClickExpression = expression;
        payload = { ok: true, clicked: true };
      } else {
        throw new Error(`unexpected expression: ${expression.slice(0, 120)}`);
      }
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  await assert.rejects(
    () => withImmediateTimers(() => applyRecommendFilters({
      cdpClient,
      targetId: 'target-1',
      filters: { degree: '大专' }
    })),
    /recommend_filter_confirm_unverified/
  );

  assert.deepEqual(clicks.at(-1), { targetId: 'target-1', urlPrefix: undefined, x: 88, y: 44 });
  assert.match(domClickExpression, /clientX/);
  assert.match(domClickExpression, /screenX/);
  assert.doesNotMatch(domClickExpression, /confirm\.click\(\)/);
});

test('closeRecommendFilterPanelBestEffort polls through a slow close transition without toggling again', async () => {
  const clicks = [];
  const panelStates = [
    { ok: true, expanded: true, ready: true, panelVisible: true, labelExpanded: true },
    { ok: true, expanded: true, ready: false, panelVisible: true, labelExpanded: false },
    { ok: true, expanded: true, ready: false, panelVisible: true, labelExpanded: false },
    { ok: true, expanded: false, ready: false, panelVisible: false, labelExpanded: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      const payload = expression.includes('recommend_filter_panel_close_probe_error')
        ? { ok: true, x: 88, y: 44 }
        : panelStates.shift();
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  const result = await withImmediateTimers(() => closeRecommendFilterPanelBestEffort({
    cdpClient,
    targetId: 'target-1'
  }));

  assert.equal(result.ok, true);
  assert.equal(result.verifiedClosed, true);
  assert.equal(result.retryUsed, false);
  assert.deepEqual(clicks, [
    { targetId: 'target-1', urlPrefix: undefined, x: 88, y: 44 }
  ]);
});

test('closeRecommendFilterPanelBestEffort retries once after a verified stable-open no-op', async () => {
  const clicks = [];
  const stableOpen = { ok: true, expanded: true, ready: true, panelVisible: true, labelExpanded: true };
  const panelStates = [
    stableOpen,
    stableOpen,
    stableOpen,
    stableOpen,
    { ok: true, expanded: false, ready: false, panelVisible: false, labelExpanded: false }
  ];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      const payload = expression.includes('recommend_filter_panel_close_probe_error')
        ? { ok: true, x: 88, y: 44 }
        : panelStates.shift();
      return { type: 'string', value: JSON.stringify(payload) };
    },
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  const result = await withImmediateTimers(() => closeRecommendFilterPanelBestEffort({
    cdpClient,
    targetId: 'target-1'
  }));

  assert.equal(result.ok, true);
  assert.equal(result.verifiedClosed, true);
  assert.equal(result.retryUsed, true);
  assert.deepEqual(clicks, [
    { targetId: 'target-1', urlPrefix: undefined, x: 88, y: 44 },
    { targetId: 'target-1', urlPrefix: undefined, x: 88, y: 44 }
  ]);
});

test('clickRecommendCard recomputes card coordinates after scroll settle before clicking', async () => {
  const clicks = [];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      assert.match(expression, /scrollIntoView/);
      assert.match(expression, /settleAfterScroll/);
      assert.match(expression, /requestAnimationFrame/);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          cardIndex: 2,
          x: 321,
          y: 246,
          method: 'recomputed_after_scroll'
        })
      };
    },
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      clicks.push(payload);
    }
  };

  const result = await withImmediateTimers(() => clickRecommendCard({
    cdpClient,
    targetId: 'target-1',
    urlPrefix: 'https://www.zhipin.com',
    cardIndex: 2,
    yOffset: -40
  }));

  assert.equal(result.ok, true);
  assert.equal(result.method, 'recomputed_after_scroll');
  assert.deepEqual(clicks, [
    {
      targetId: 'target-1',
      urlPrefix: 'https://www.zhipin.com',
      x: 321,
      y: 246
    }
  ]);
});

test('bossFetch returns the structured browser payload on success', async () => {
  const calls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          status: 200,
          data: {
            code: 0,
            zpData: {
              list: [{ geekId: 'g-1' }]
            }
          }
        })
      };
    }
  };

  const result = await bossFetch({
    cdpClient,
    targetId: 'target-1',
    url: 'https://www.zhipin.com/wapi/zpgeek/search/geeks.json',
    method: 'POST',
    body: { page: 1 },
    timeoutMs: 2000
  });

  assert.equal(result.code, 0);
  assert.equal(result.zpData.list[0].geekId, 'g-1');
  assert.equal(calls[0].targetId, 'target-1');
  assert.match(calls[0].expression, /credentials:\s*'include'/);
  assert.match(calls[0].expression, /AbortController/);
});

test('bossFetch normalizes auth expired errors', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({
        ok: false,
        error: 'AUTH_EXPIRED'
      })
    })
  };

  await assert.rejects(
    () => bossFetch({
      cdpClient,
      targetId: 'target-1',
      url: 'https://www.zhipin.com/wapi/zpchat/friend/getList.json'
    }),
    /boss_api_auth_expired/
  );
});

test('bossFetch normalizes auth expired responses returned by fetch', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({
        ok: false,
        status: 401,
        data: {
          code: 401,
          message: '登录失效，请重新登录'
        }
      })
    })
  };

  await assert.rejects(
    () => bossFetch({
      cdpClient,
      targetId: 'target-1',
      url: 'https://www.zhipin.com/wapi/zpchat/friend/getList.json'
    }),
    /boss_api_auth_expired/
  );
});

test('bossFetch normalizes timeout errors', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({
        ok: false,
        error: 'TIMEOUT'
      })
    })
  };

  await assert.rejects(
    () => bossFetch({
      cdpClient,
      targetId: 'target-1',
      url: 'https://www.zhipin.com/wapi/zpchat/friend/getList.json'
    }),
    /boss_api_timeout/
  );
});

test('selectChatUnreadFilter surfaces unverified click state instead of assuming success', async () => {
  let expression = '';
  const cdpClient = {
    evaluate: async (payload) => {
      expression = payload.expression;
      return {
        type: 'string',
        value: JSON.stringify({ ok: false, reason: 'boss_chat_unread_filter_unverified' })
      };
    }
  };

  await assert.rejects(
    () => selectChatUnreadFilter({ cdpClient, targetId: 'target-1' }),
    /boss_chat_unread_filter_unverified/
  );
  assert.match(expression, /classList\.contains\('active'\)/);
});

test('selectChatUnreadFilter waits for the BOSS SPA filter area to hydrate', async () => {
  let expression = '';
  const cdpClient = {
    evaluate: async (payload) => {
      expression = payload.expression;
      return {
        type: 'string',
        value: JSON.stringify({ ok: false, reason: 'capture_expression' })
      };
    }
  };
  await assert.rejects(
    () => selectChatUnreadFilter({ cdpClient, targetId: 'target-1' }),
    /capture_expression/
  );

  let filterQueries = 0;
  let active = false;
  const unreadSpan = {
    textContent: '未读',
    classList: { contains: (name) => name === 'active' && active },
    click() { active = true; }
  };
  const filterLeft = {
    querySelectorAll: (selector) => selector === 'span' ? [unreadSpan] : []
  };
  const document = {
    querySelector(selector) {
      if (selector !== '.chat-message-filter-left') return null;
      filterQueries += 1;
      return filterQueries >= 3 ? filterLeft : null;
    },
    querySelectorAll(selector) {
      return selector === '.chat-message-filter-left span' ? [unreadSpan] : [];
    }
  };
  const result = JSON.parse(await vm.runInNewContext(expression, {
    document,
    setTimeout: (callback) => callback(),
    Date,
    JSON,
    Array,
    Promise,
    String
  }));

  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.ok(filterQueries >= 3, '筛选栏首次缺失后应继续轮询，而不是立即失败');
});

test('selectChatAllFilter waits for the BOSS SPA filter area to hydrate', async () => {
  let expression = '';
  const cdpClient = {
    evaluate: async (payload) => {
      expression = payload.expression;
      return {
        type: 'string',
        value: JSON.stringify({ ok: false, reason: 'capture_expression' })
      };
    }
  };
  await assert.rejects(
    () => selectChatAllFilter({ cdpClient, targetId: 'target-1' }),
    /capture_expression/
  );

  let filterQueries = 0;
  let active = false;
  const allSpan = {
    textContent: '全部',
    classList: { contains: (name) => name === 'active' && active },
    click() { active = true; }
  };
  const filterLeft = {
    querySelectorAll: (selector) => selector === 'span' ? [allSpan] : []
  };
  const document = {
    querySelector(selector) {
      if (selector !== '.chat-message-filter-left') return null;
      filterQueries += 1;
      return filterQueries >= 3 ? filterLeft : null;
    },
    querySelectorAll(selector) {
      return selector === '.chat-message-filter-left span' ? [allSpan] : [];
    }
  };
  const result = JSON.parse(await vm.runInNewContext(expression, {
    document,
    setTimeout: (callback) => callback(),
    Date,
    JSON,
    Array,
    Promise,
    String
  }));

  assert.equal(result.ok, true);
  assert.equal(result.verified, true);
  assert.ok(filterQueries >= 3, '强刷后筛选栏首次缺失时应继续轮询');
});

test('selectChatJobFilter normalizes local job whitespace before matching BOSS dropdown text', async () => {
  let clicked = false;
  const label = {
    textContent: '全部职位',
    click() {}
  };
  const item = {
    textContent: '大客户代表岗/销售经理--TOB -高无责底薪',
    className: '',
    click() {
      clicked = true;
      this.className = 'active';
      label.textContent = this.textContent;
    }
  };
  const chatTopJob = {
    querySelector(selector) {
      return selector === '.ui-dropmenu-label' ? label : null;
    },
    querySelectorAll(selector) {
      return selector === '.ui-dropmenu-list li' ? [item] : [];
    }
  };
  const vmContext = {
    document: {
      querySelector(selector) {
        return selector === '.chat-top-job' ? chatTopJob : null;
      }
    },
    location: { href: 'https://www.zhipin.com/web/chat/index', pathname: '/web/chat/index' },
    setTimeout: (callback) => {
      callback();
      return 0;
    }
  };
  const cdpClient = {
    evaluate: async (payload) => ({
      type: 'string',
      value: await vm.runInNewContext(payload.expression, vmContext)
    })
  };

  const result = await withImmediateTimers(() => selectChatJobFilter({
    cdpClient,
    targetId: 'target-1',
    jobName: '大客户代表岗/销售经理--TOB  -高无责底薪'
  }));

  assert.equal(result.ok, true);
  assert.equal(clicked, true);
});

test('selectChatJobFilter maps BOSS encrypt job id to chat dropdown value before falling back to name', async () => {
  let clicked = false;
  const label = {
    textContent: '全部职位',
    click() {}
  };
  const item = {
    textContent: '销售专员 _ 百融睿达 _ 重庆 6-10K',
    className: '',
    getAttribute(name) {
      return name === 'value' ? '552526089' : '';
    },
    dataset: {},
    click() {
      clicked = true;
      this.className = 'active';
      label.textContent = this.textContent;
    }
  };
  const chatTopJob = {
    querySelector(selector) {
      return selector === '.ui-dropmenu-label' ? label : null;
    },
    querySelectorAll(selector) {
      return selector === '.ui-dropmenu-list li' ? [item] : [];
    }
  };
  const vmContext = {
    document: {
      querySelector(selector) {
        return selector === '.chat-top-job' ? chatTopJob : null;
      }
    },
    fetch: async (url) => {
      assert.equal(url, '/wapi/zpjob/job/chatted/jobList');
      return {
        json: async () => ({
          code: 0,
          zpData: [{ jobId: 552526089, encryptJobId: 'enc-job-1', jobName: '销售专员' }]
        })
      };
    },
    location: { href: 'https://www.zhipin.com/web/chat/index', pathname: '/web/chat/index' },
    setTimeout: (callback) => {
      callback();
      return 0;
    }
  };
  const cdpClient = {
    evaluate: async (payload) => ({
      type: 'string',
      value: await vm.runInNewContext(payload.expression, vmContext)
    })
  };

  const result = await withImmediateTimers(() => selectChatJobFilter({
    cdpClient,
    targetId: 'target-1',
    jobName: '本地旧名字不应该参与命中',
    jobId: 'enc-job-1'
  }));

  assert.equal(result.ok, true);
  assert.equal(clicked, true);
  assert.equal(result.matchedBy, 'chatJobId');
  assert.equal(result.selectedValue, '552526089');
  assert.equal(result.selectedEncryptJobId, 'enc-job-1');
});

test('selectRecommendJob surfaces unverified selection state instead of assuming success', async () => {
  let expression = '';
  const cdpClient = {
    evaluate: async (payload) => {
      expression = payload.expression;
      return {
        type: 'string',
        value: JSON.stringify({ ok: false, reason: 'boss_recommend_job_select_unverified' })
      };
    }
  };

  await assert.rejects(
    () => selectRecommendJob({ cdpClient, targetId: 'target-1', jobName: '客服' }),
    /boss_recommend_job_select_unverified/
  );
  assert.match(expression, /classList\.contains\('curr'\)/);
});

test('selectRecommendJob preserves available job inventory on not-found errors', async () => {
  const available = [{ text: 'LV旗下美妆品牌本部直招岗位', id: 'job-lv' }];
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({ ok: false, reason: 'boss_recommend_job_not_found', available })
    })
  };

  await assert.rejects(
    () => selectRecommendJob({ cdpClient, targetId: 'target-1', jobName: 'AI设计师', jobId: 'job-ai' }),
    (error) => {
      assert.match(error.message, /boss_recommend_job_not_found\|details=/);
      assert.deepEqual(error.details.available, available);
      return true;
    }
  );
});

test('clickRecommendPager dispatches a real mouse click at the detected pager center', async () => {
  const cdpCalls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      cdpCalls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          x: 321.5,
          y: 456.25
        })
      };
    },
    dispatchMouseClick: async (payload) => {
      cdpCalls.push({ dispatch: payload });
    }
  };

  const result = await clickRecommendPager({
    cdpClient,
    targetId: 'target-1',
    direction: 'next'
  });

  assert.equal(result.ok, true);
  assert.equal(result.direction, 'next');
  assert.equal(cdpCalls[0].targetId, 'target-1');
  assert.match(cdpCalls[0].expression, /turn-btn\.next/);
  assert.deepEqual(cdpCalls[1], {
    dispatch: {
      targetId: 'target-1',
      urlPrefix: undefined,
      x: 321.5,
      y: 456.25
    }
  });
});

test('clickRecommendPager fails when the pager is not actionable', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({
        ok: false,
        reason: 'boss_recommend_pager_not_visible'
      })
    }),
    dispatchMouseClick: async () => {
      throw new Error('should not dispatch');
    }
  };

  await assert.rejects(
    () => clickRecommendPager({
      cdpClient,
      targetId: 'target-1',
      direction: 'next'
    }),
    /boss_recommend_pager_not_visible/
  );
});

test('clickRecommendPager refuses a page-level pager after the real detail closes', async () => {
  const { cdpClient, interactions } = createRecommendDetailStateHarness({
    pagePagerVisible: true
  });

  await assert.rejects(
    () => withImmediateTimers(() => clickRecommendPager({
      cdpClient,
      targetId: 'target-closed-detail',
      direction: 'next'
    })),
    /boss_recommend_detail_not_open/
  );
  assert.deepEqual(interactions, []);
});

test('clickRecommendGreet returns quota exhausted when top-level entitlement dialog appears after click', async () => {
  const dispatchCalls = [];
  const evaluateResponses = [
    // 1. pre-target authState: 无登录/风控拦截
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 2. pre-target quotaState: 未弹框
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        blocked: false
      })
    },
    // 3. target expression: 找到打招呼按钮
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    // 4. 反水合竞态双读: 仍是可打招呼态
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    // 5. 点击后轮询: quotaState 变为 blocked
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        blocked: true,
        reason: 'boss_chat_quota_exhausted',
        dialogText: '今日沟通权益数已达上限，需付费购买'
      })
    }
  ];

  const cdpClient = {
    evaluate: async () => evaluateResponses.shift(),
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    pollDelay: async () => {}
  });

  assert.equal(dispatchCalls.length, 1);
  assert.equal(result.greeted, false);
  assert.equal(result.quotaExhausted, true);
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
  assert.match(result.resultText, /今日沟通权益数已达上限/);
});

test('clickRecommendGreet short-circuits on pre-target safety verification before looking for button', async () => {
  const dispatchCalls = [];
  let targetEvaluated = false;
  const cdpClient = {
    evaluate: async (payload) => {
      if (/resume-detail-wrap|greet|打招呼/.test(payload.expression || '')) {
        targetEvaluated = true;
      }
      return {
        type: 'string',
        value: JSON.stringify({
          href: 'https://www.zhipin.com/web/passport/zp/verify.html',
          title: '安全验证',
          onLogin: false,
          onSafe: true,
          onSafeModal: true
        })
      };
    },
    dispatchMouseClick: async (payload) => { dispatchCalls.push(payload); }
  };

  const result = await clickRecommendGreet({ cdpClient, targetId: 'target-1' });

  assert.equal(targetEvaluated, false, 'greet target should not be queried under safety verification');
  assert.equal(dispatchCalls.length, 0);
  assert.equal(result.riskBlocked, true);
  assert.equal(result.reason, 'boss_risk_verify_blocked');
});

test('clickRecommendGreet short-circuits on pre-target quota block without attempting to find the greet button', async () => {
  // 回归：Boss 付费弹框会抽掉 iframe 里的详情按钮，若先做 target 查找会以
  // boss_recommend_greet_button_not_found 抛错，quota 永远识别不了。
  const dispatchCalls = [];
  let targetEvaluated = false;
  const evaluateResponses = [
    // pre-target authState: 无登录/风控拦截
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // pre-target quotaState: business-block 已经可见
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        blocked: true,
        reason: 'boss_chat_quota_exhausted',
        source: 'business_block_class',
        dialogText: '该职位今日沟通数已达上限，付费解锁上限'
      })
    }
  ];

  const cdpClient = {
    evaluate: async (payload) => {
      if (/buildRecommendGreetTargetExpression|recDoc\.querySelector\('\.resume-detail-wrap'\)/.test(payload.expression)) {
        targetEvaluated = true;
      }
      return evaluateResponses.shift();
    },
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(targetEvaluated, false, 'target expression should be skipped when pre-target quota is blocked');
  assert.equal(dispatchCalls.length, 0);
  assert.equal(result.quotaExhausted, true);
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
  assert.match(result.resultText, /该职位今日沟通数已达上限/);
});

test('clickRecommendGreet recovers quota detection when target lookup fails because the dialog hid the detail panel', async () => {
  // 回归：Boss 点 greet 后立刻隐藏 iframe 详情、弹付费框；target 查找会返回
  // boss_recommend_greet_button_not_found。此时必须再补一次 quota 探测，不能直接抛错。
  const dispatchCalls = [];
  const evaluateResponses = [
    // 1. pre-target authState: 无登录/风控拦截
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 2. pre-target quotaState: 尚未弹（竞态：点击后才弹）
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    // 3. target: 详情已经被弹框挤掉
    { type: 'string', value: JSON.stringify({ ok: false, reason: 'boss_recommend_greet_button_not_found' }) },
    // 4. post-target authState: 仍无登录/风控拦截
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 5. post-target quotaState: business-block 已可见
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        blocked: true,
        reason: 'boss_chat_quota_exhausted',
        source: 'business_block_class',
        dialogText: '购买聊天加油包 该职位今日沟通数已达上限'
      })
    }
  ];

  const cdpClient = {
    evaluate: async () => evaluateResponses.shift(),
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(dispatchCalls.length, 0);
  assert.equal(result.quotaExhausted, true);
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
});

// Regression: 主判据改成 Boss 自己的 "business-block-wrap / business-block-dialog" 语义 class，
// 因为付费拦截弹框文案在 2026-04 从"今日沟通权益数已达上限/需付费购买"被改成
// "该职位今日沟通数已达上限/付费解锁上限"，正则扫文案曾漏检导致 run_id=10233 持续打招呼直到 iframe 崩。
// 关键字扫描降级为 fallback，只用于 reason 细分或 Boss 改 class 时的兜底。
function runQuotaExpression({ dialogText = '', selector = '.business-block-wrap' } = {}) {
  const dialog = dialogText
    ? {
        innerText: dialogText,
        className: selector.replace(/^\./, ''),
        getBoundingClientRect() {
          return { width: 900, height: 600, left: 0, top: 0, right: 900, bottom: 600 };
        }
      }
    : null;
  const fakeDocument = {
    querySelectorAll(sel) {
      if (!dialog) return [];
      return sel === selector ? [dialog] : [];
    }
  };
  const fakeWindow = {
    getComputedStyle() {
      return { display: 'block', visibility: 'visible', opacity: '1' };
    }
  };
  const context = vm.createContext({
    document: fakeDocument,
    window: fakeWindow,
    getComputedStyle: fakeWindow.getComputedStyle,
    JSON,
    Array,
    RegExp,
    Number
  });
  return JSON.parse(vm.runInContext(buildRecommendQuotaStateExpression(), context));
}

test('buildRecommendQuotaStateExpression uses business-block class as the primary blocked signal', () => {
  const result = runQuotaExpression({
    selector: '.business-block-wrap',
    dialogText: '购买聊天加油包 该职位今日沟通数已达上限，付费解锁上限'
  });
  assert.equal(result.ok, true);
  assert.equal(result.blocked, true);
  assert.equal(result.source, 'business_block_class');
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
  assert.match(result.dialogText, /该职位今日沟通数已达上限/);
});

test('buildRecommendQuotaStateExpression treats unknown business-block text as chat quota to fail closed', () => {
  // 未来 Boss 再换新词时也不能漏：business-block 容器本身就是付费拦截，默认按 chat_quota 处理。
  const result = runQuotaExpression({
    selector: '.business-block-dialog',
    dialogText: '购买会员 解锁更多权益'
  });
  assert.equal(result.blocked, true);
  assert.equal(result.source, 'business_block_class');
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
});

test('buildRecommendQuotaStateExpression falls back to keyword scan on generic dialog when business-block class is absent', () => {
  const result = runQuotaExpression({
    selector: '.dialog-wrap.active',
    dialogText: '今日沟通权益数已达上限，需付费购买'
  });
  assert.equal(result.blocked, true);
  assert.equal(result.source, 'keyword_fallback');
  assert.equal(result.reason, 'boss_chat_quota_exhausted');
});

test('buildRecommendQuotaStateExpression recognizes recovered BOSS quota phrases in generic dialogs', () => {
  const phrases = [
    '今日打招呼次数已用完',
    '今日免费沟通次数已用完',
    '您今日的沟通次数已达上限',
    '今日已达打招呼上限'
  ];

  for (const phrase of phrases) {
    const result = runQuotaExpression({
      selector: '.dialog-wrap.active',
      dialogText: phrase
    });
    assert.equal(result.blocked, true, phrase);
    assert.equal(result.source, 'keyword_fallback', phrase);
    assert.equal(result.reason, 'boss_chat_quota_exhausted', phrase);
  }
});

test('buildRecommendQuotaStateExpression returns blocked=false when no dialog is visible', () => {
  const result = runQuotaExpression({ dialogText: '' });
  assert.equal(result.ok, true);
  assert.equal(result.blocked, false);
});

test('buildRecommendQuotaStateExpression ignores unrelated generic dialogs without blocker class or quota keywords', () => {
  const phrases = [
    '提示 您确定要关闭当前窗口吗？ 取消 确定',
    '今日沟通次数还剩 10 次'
  ];

  for (const phrase of phrases) {
    const result = runQuotaExpression({
      selector: '.dialog-wrap.active',
      dialogText: phrase
    });
    assert.equal(result.blocked, false, phrase);
  }
});

test('clickRecommendGreet no longer reports success when post-click state stays pending', async () => {
  const dispatchCalls = [];
  const evaluateResponses = [
    // 1. pre-target authState
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 2. pre-target quotaState
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        blocked: false
      })
    },
    // 3. target expression
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    // 4. 反水合竞态双读: 仍是可打招呼态
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    }
  ];

  const pollingResponses = [
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        blocked: false
      })
    },
    {
      type: 'string',
      value: JSON.stringify({
        ok: false,
        reason: 'boss_recommend_greet_result_pending'
      })
    }
  ];
  let pollingIndex = 0;

  const cdpClient = {
    evaluate: async () => {
      if (evaluateResponses.length > 0) {
        return evaluateResponses.shift();
      }
      const response = pollingResponses[pollingIndex % pollingResponses.length];
      pollingIndex += 1;
      return response;
    },
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const startedAt = Date.now();
  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    settleTimeoutMs: 1,
    pollDelay: async () => {}
  });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(dispatchCalls.length, 1);
  assert.equal(result.greeted, false);
  assert.equal(result.quotaExhausted, false);
  assert.equal(result.reason, 'boss_recommend_greet_result_pending');
  assert.ok(elapsedMs < 500, `pending-state unit test should not wait for production 10s polling window, took ${elapsedMs}ms`);
});

test('clickRecommendGreet returns riskBlocked when timeout probe sees safety verification', async () => {
  const dispatchCalls = [];
  const evaluateResponses = [
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        width: 100,
        height: 40,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    // 反水合竞态双读: 仍是可打招呼态
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        width: 100,
        height: 40,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    {
      type: 'object',
      value: {
        href: 'https://www.zhipin.com/web/passport/zp/verify.html',
        title: '安全验证',
        onLogin: false,
        onSafe: true,
        onSafeModal: true,
        readyState: 'complete'
      }
    }
  ];

  const cdpClient = {
    evaluate: async ({ expression }) => {
      const response = evaluateResponses.shift();
      if (response?.type === 'object' && expression.includes('JSON.stringify')) {
        return { type: 'string', value: JSON.stringify(response.value) };
      }
      return response;
    },
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await withImmediateTimers(() => clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    settleTimeoutMs: 0,
    pollDelay: async () => {}
  }));

  assert.equal(dispatchCalls.length, 1);
  assert.equal(result.greeted, false);
  assert.equal(result.quotaExhausted, false);
  assert.equal(result.riskBlocked, true);
  assert.equal(result.reason, 'boss_risk_verify_blocked');
});

test('clickRecommendGreet jitters click coordinates inside the greet button instead of fixed center', async () => {
  const dispatchCalls = [];
  const evaluateResponses = [
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        width: 100,
        height: 40,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    // 反水合竞态双读: 仍是可打招呼态
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        width: 100,
        height: 40,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    { type: 'string', value: JSON.stringify({ ok: true, resultText: '已打招呼' }) }
  ];

  const cdpClient = {
    evaluate: async () => evaluateResponses.shift(),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  await withImmediateTimers(() => clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    random: () => 0
  }));

  assert.equal(dispatchCalls.length, 1);
  assert.equal(dispatchCalls[0].x, 255);
  assert.equal(dispatchCalls[0].y, 311);
});

test('clickRecommendGreet skips without clicking when hydration re-read flips button to 继续沟通', async () => {
  // 反水合竞态回归:详情按钮先渲染「打招呼」,关系数据补水后翻成「继续沟通」。
  // 首读命中「打招呼」但双读发现已翻转 → 必须按已沟通跳过,绝不能点击后把补水
  // 翻转当成"本次打招呼成功"(本地多记一笔,BOSS 不扣沟通权益,权益对不上)。
  const dispatchCalls = [];
  const evaluateResponses = [
    // 1. pre-target authState
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 2. pre-target quotaState
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    // 3. target expression: 补水前是「打招呼」
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        width: 100,
        height: 40,
        buttonText: '打招呼',
        alreadyChatting: false
      })
    },
    // 4. 双读: 已补水翻成「继续沟通」
    {
      type: 'string',
      value: JSON.stringify({
        ok: true,
        x: 280,
        y: 320,
        width: 100,
        height: 40,
        buttonText: '继续沟通',
        alreadyChatting: true
      })
    }
  ];

  const cdpClient = {
    evaluate: async () => evaluateResponses.shift(),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    pollDelay: async () => {}
  });

  assert.equal(dispatchCalls.length, 0, 'must not click a candidate that hydrated into already-chatting');
  assert.equal(result.greeted, false);
  assert.equal(result.alreadyChatting, true);
  assert.equal(result.preClickText, '打招呼');
});

test('clickRecommendGreet tags weak detail_closed evidence and passes preClickText through on success', async () => {
  // 证据分级回归:点击后只观察到"弹窗消失"(detail_closed)是弱证据——误点关闭/页面
  // 导航也会出现同样现象。必须把 evidence 透传给上层降级置信,不能与按钮翻转混同。
  const dispatchCalls = [];
  const evaluateResponses = [
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    // target + 双读: 均为可打招呼态
    {
      type: 'string',
      value: JSON.stringify({ ok: true, x: 280, y: 320, width: 100, height: 40, buttonText: '打招呼', alreadyChatting: false })
    },
    {
      type: 'string',
      value: JSON.stringify({ ok: true, x: 280, y: 320, width: 100, height: 40, buttonText: '打招呼', alreadyChatting: false })
    },
    // 点击后轮询: quota 未拦截
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    // 结果表达式: 只看到弹窗消失
    { type: 'string', value: JSON.stringify({ ok: true, resultText: 'detail_closed_after_greet', alreadyChatting: false, evidence: 'detail_closed' }) }
  ];

  const cdpClient = {
    evaluate: async () => evaluateResponses.shift(),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    pollDelay: async () => {}
  });

  assert.equal(dispatchCalls.length, 1);
  assert.equal(result.greeted, true);
  assert.equal(result.evidence, 'detail_closed');
  assert.equal(result.preClickText, '打招呼');
});

test('clickRecommendGreet aborts without clicking when the re-read semantically fails (popup closed)', async () => {
  // 双读语义失败回归:220-480ms 抖动窗口内弹窗被关/按钮消失,明知按钮不在还按首读
  // 旧坐标盲点的话,点空处会让结果表达式返回 detail_closed → 记出一笔没发出的招呼。
  // 必须补探风控/权益后按 reason 失败上抛,绝不 dispatch 点击。
  const dispatchCalls = [];
  const evaluateResponses = [
    // 1. pre-target authState
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 2. pre-target quotaState
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    // 3. target expression: 找到打招呼按钮
    {
      type: 'string',
      value: JSON.stringify({ ok: true, x: 280, y: 320, width: 100, height: 40, buttonText: '打招呼', alreadyChatting: false })
    },
    // 4. 双读: 弹窗已被关闭
    { type: 'string', value: JSON.stringify({ ok: false, reason: 'boss_recommend_detail_not_open' }) },
    // 5. 双读失败后补探 auth: 未拦截
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    // 6. 双读失败后补探 quota: 未拦截
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) }
  ];

  const cdpClient = {
    evaluate: async () => evaluateResponses.shift(),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  await assert.rejects(
    () => clickRecommendGreet({ cdpClient, targetId: 'target-1', pollDelay: async () => {} }),
    /boss_recommend_detail_not_open/
  );
  assert.equal(dispatchCalls.length, 0, 'must not blind-click stale first-read coordinates');
});

test('clickRecommendGreet falls back to first-read coordinates when the re-read evaluate throws', async () => {
  // 传输层异常(CDP 抖动)≠语义失败:按钮大概率原地未动,回退首读坐标继续点击,
  // 不因防护层自身故障误伤正常流程。
  const dispatchCalls = [];
  let evaluateCallIndex = 0;
  const evaluateResponses = [
    { type: 'string', value: JSON.stringify({ href: 'https://www.zhipin.com/web/chat/index', onLogin: false, onSafe: false, onSafeModal: false }) },
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    {
      type: 'string',
      value: JSON.stringify({ ok: true, x: 280, y: 320, width: 100, height: 40, buttonText: '打招呼', alreadyChatting: false })
    },
    // 第 4 次(双读)抛异常,由 evaluate 实现触发
    null,
    // 点击后轮询: quota 未拦截 + 按钮翻转成功
    { type: 'string', value: JSON.stringify({ ok: true, blocked: false }) },
    { type: 'string', value: JSON.stringify({ ok: true, resultText: '继续沟通', evidence: 'button_flip' }) }
  ];

  const cdpClient = {
    evaluate: async () => {
      const response = evaluateResponses[evaluateCallIndex];
      evaluateCallIndex += 1;
      if (response === null) {
        throw new Error('cdp transport hiccup');
      }
      return response;
    },
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => {
      dispatchCalls.push(payload);
    }
  };

  const result = await clickRecommendGreet({
    cdpClient,
    targetId: 'target-1',
    pollDelay: async () => {}
  });

  assert.equal(dispatchCalls.length, 1);
  assert.equal(result.greeted, true);
  assert.equal(result.evidence, 'button_flip');
  assert.equal(result.preClickText, '打招呼');
});

test('clickRecommendGreetByCoords moves the mouse before dispatching the click', async () => {
  const originalSetTimeout = global.setTimeout;
  const calls = [];
  global.setTimeout = (fn) => {
    fn();
    return 0;
  };

  try {
    const cdpClient = {
      sendCommand: async (payload) => {
        calls.push({ type: 'move', payload });
        return null;
      },
      dispatchMouseClick: async (payload) => {
        calls.push({ type: 'click', payload });
      },
      evaluate: async () => ({
        type: 'string',
        value: JSON.stringify({
          resultText: '已打招呼',
          alreadyChatting: false
        })
      })
    };

    const result = await clickRecommendGreetByCoords({
      cdpClient,
      targetId: 'target-1',
      x: 280,
      y: 320
    });

    assert.equal(result.ok, true);
    assert.ok(calls.some((call) => call.type === 'move'));
    assert.equal(calls.at(-1).type, 'click');
    assert.equal(calls.at(-1).payload.x, 280);
    assert.equal(calls.at(-1).payload.y, 320);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

function createRecommendDetailStateHarness({ detailFrameVisible = false, detailActionText = '', pagePagerVisible = false } = {}) {
  const detailFrame = detailFrameVisible
    ? createFakeNode({ tagName: 'IFRAME', attributes: { src: '/web/frame/c-resume/example' } })
    : null;
  const detailAction = detailActionText
    ? createFakeNode({ tagName: 'BUTTON', textContent: detailActionText, className: 'btn-greet' })
    : null;
  if (detailAction) detailAction.closest = () => null;

  const detailWrap = createFakeNode({
    className: 'resume-detail-wrap',
    querySelectorMap: detailFrame
      ? { 'iframe[src*="/web/frame/c-resume/"]': detailFrame }
      : {},
    querySelectorAllMap: {
      'button, a, .btn, .btn-v2': detailAction ? [detailAction] : []
    }
  });
  detailWrap.parentElement = null;

  const pagePager = pagePagerVisible
    ? createFakeNode({ className: 'turn-btn next' })
    : null;
  const recommendDocument = {
    body: { textContent: '' },
    defaultView: {
      getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' })
    },
    querySelector(selector) {
      if (selector === '.resume-detail-wrap') return detailWrap;
      if (selector === '.turn-btn.next') return pagePager;
      if (selector === '.turn-btn.prev') return null;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === '.resume-detail-wrap') return [detailWrap];
      if (selector === 'button.btn-greet, .btn-v2.btn-greet, .btn-sure-v2') {
        return detailAction ? [detailAction] : [];
      }
      return [];
    }
  };
  const recommendFrame = createFakeNode({ tagName: 'IFRAME' });
  recommendFrame.contentDocument = recommendDocument;
  const document = {
    querySelector(selector) {
      return selector.includes('iframe') ? recommendFrame : null;
    }
  };
  const interactions = [];
  return {
    interactions,
    cdpClient: {
      evaluate: async (payload) => ({
        type: 'string',
        value: await vm.runInNewContext(payload.expression, { document })
      }),
      sendCommand: async (payload) => {
        interactions.push({ type: 'command', payload });
        return null;
      },
      dispatchMouseClick: async (payload) => {
        interactions.push({ type: 'click', payload });
      },
      dispatchKeyDown: async (payload) => {
        interactions.push({ type: 'key', payload });
      }
    }
  };
}

test('inspectRecommendState ignores a page-level pager after the real detail closes', async () => {
  const { cdpClient } = createRecommendDetailStateHarness({ pagePagerVisible: true });

  const result = await inspectRecommendState({ cdpClient, targetId: 'target-closed-detail' });

  assert.equal(result.ok, true);
  assert.equal(result.detailOpen, false);
});

test('checkResumeDetailOpen ignores a page-level pager after the real detail closes', async () => {
  const { cdpClient } = createRecommendDetailStateHarness({ pagePagerVisible: true });

  const open = await checkResumeDetailOpen({ cdpClient, targetId: 'target-closed-detail' });

  assert.equal(open, false);
});

test('closeRecommendPopup treats a closed detail shell with a page pager as already closed', async () => {
  const { cdpClient, interactions } = createRecommendDetailStateHarness({ pagePagerVisible: true });

  const result = await closeRecommendPopup({
    cdpClient,
    targetId: 'target-closed-detail',
    waitResumeDetailClosedImpl: async () => false
  });

  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.alreadyClosed, true);
  assert.deepEqual(interactions, []);
});

test('recommend detail probes stay open when a real detail action is visible', async () => {
  const { cdpClient } = createRecommendDetailStateHarness({
    detailActionText: '继续沟通',
    pagePagerVisible: true
  });

  const state = await inspectRecommendState({ cdpClient, targetId: 'target-open-detail' });
  const open = await checkResumeDetailOpen({ cdpClient, targetId: 'target-open-detail' });

  assert.equal(state.detailOpen, true);
  assert.equal(open, true);
});

test('recommend detail probes stay open when the nested resume frame is visible', async () => {
  const { cdpClient } = createRecommendDetailStateHarness({
    detailFrameVisible: true,
    pagePagerVisible: true
  });

  const state = await inspectRecommendState({ cdpClient, targetId: 'target-open-frame' });
  const open = await checkResumeDetailOpen({ cdpClient, targetId: 'target-open-frame' });

  assert.equal(state.detailOpen, true);
  assert.equal(open, true);
});

test('inspectRecommendState returns detail and similar-candidate signals from recommend frame', async () => {
  const cdpCalls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      cdpCalls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          detailOpen: true,
          nextVisible: true,
          prevVisible: true,
          similarCandidatesVisible: true,
          currentActionText: '继续沟通'
        })
      };
    }
  };

  const result = await inspectRecommendState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.detailOpen, true);
  assert.equal(result.nextVisible, true);
  assert.equal(result.similarCandidatesVisible, true);
  assert.equal(result.currentActionText, '继续沟通');
  assert.equal(cdpCalls[0].targetId, 'target-1');
  assert.match(cdpCalls[0].expression, /resume-detail-wrap/);
  assert.match(cdpCalls[0].expression, /turn-btn\.next/);
  assert.match(cdpCalls[0].expression, /isRecommendCardNode/);
  assert.doesNotMatch(cdpCalls[0].expression, /detailOpen:\s*Boolean\(detailWrap\)/);
});

test('recommend detail expressions exclude similar-card buttons from real detail state', async () => {
  const stateExpression = buildRecommendStateExpression();
  const targetExpression = buildRecommendGreetTargetExpression();
  const resultExpression = buildRecommendGreetResultExpression();

  assert.match(stateExpression, /Similar-candidate|similar-candidate|为你推荐/);
  assert.match(stateExpression, /isRecommendCardNode/);
  assert.match(targetExpression, /Similar-candidate|similar-candidate/);
  assert.match(targetExpression, /isRecommendCardNode/);
  assert.match(resultExpression, /similar-card|similar-candidate/);
  assert.match(resultExpression, /isRecommendCardNode/);

  let capturedExpression = '';
  const cdpClient = {
    evaluate: async (payload) => {
      capturedExpression = payload.expression;
      return { type: 'string', value: JSON.stringify({ open: false }) };
    }
  };
  const open = await checkResumeDetailOpen({ cdpClient, targetId: 'target-1' });
  assert.equal(open, false);
  assert.match(capturedExpression, /isRecommendCardNode/);
  assert.match(capturedExpression, /similar-candidate/);
});

test('inspectRecommendDetail returns current detail summary from nested resume iframe', async () => {
  const cdpCalls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      cdpCalls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          bossEncryptGeekId: '85ba23b5c93cef231nZ609q8GVdX',
          name: '王庭',
          currentActionText: '继续沟通',
          hasExperienceSection: true,
          hasEducationSection: true,
          detailText: '王庭 31岁 9年 本科 美睿医疗 营养师/健康管理师 四川旅游学院 食品质量与安全'
        })
      };
    }
  };

  const result = await inspectRecommendDetail({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.bossEncryptGeekId, '85ba23b5c93cef231nZ609q8GVdX');
  assert.equal(result.name, '王庭');
  assert.equal(result.currentActionText, '继续沟通');
  assert.equal(result.hasExperienceSection, true);
  assert.equal(result.hasEducationSection, true);
  assert.match(cdpCalls[0].expression, /c-resume/);
  assert.match(cdpCalls[0].expression, /encrypt-geek-id/);
});

test('sendChatMessage uses native insert text and verifies the outbound message appears', async () => withImmediateTimers(async () => {
  const evaluateResponses = [
    { ok: true, messages: [{ from: 'other', text: '您好', time: '10:00', type: 'text' }], total: 1 },
    { ok: true, tagName: 'DIV' },
    { ok: true, editorTextLength: 4, submitActive: true, submitVisible: true },
    { clicked: true },
    { ok: true, len: 0, submitActive: false },
    {
      ok: true,
      messages: [
        { from: 'other', text: '您好', time: '10:00', type: 'text' },
        { from: 'me', text: '测试消息', time: '10:01', type: 'text' }
      ],
      total: 2
    }
  ];
  const cdpClient = {
    inserted: [],
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(evaluateResponses.shift())
    }),
    dispatchInsertText: async ({ text }) => {
      cdpClient.inserted.push(text);
    },
    dispatchKeyDown: async () => {
      throw new Error('should not use enter fallback');
    }
  };

  const result = await sendChatMessage({
    cdpClient,
    targetId: 'target-1',
    text: '测试消息'
  });

  assert.equal(result.ok, true);
  assert.equal(result.sent, true);
  assert.equal(result.verified, true);
  assert.equal(result.method, 'button_click');
  // 整段插入：dispatchInsertText 一次拿到完整文本，避免逐字白等 6-20s。
  // BOSS 服务器不接收 keystroke 流，客户端 SDK 只检查 input 事件是否触发，
  // 一次 Input.insertText 已经触发一次真实 input 事件足够。
  assert.deepEqual(cdpClient.inserted, ['测试消息']);
}));

test('sendChatImage writes image to clipboard, pastes, clicks send, and returns evidence', async () => withImmediateTimers(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-browser-image-'));
  const imagePath = path.join(dir, 'followup.png');
  await fs.writeFile(imagePath, Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082',
    'hex'
  ));
  const evaluateResponses = [
    { ok: true, messages: [{ from: 'other', text: '您好', time: '10:00', type: 'text' }], total: 1 },
    { ok: true },
    { ok: true, bytes: 67, mimeType: 'image/png' },
    { ok: true, hasImage: true, submitActive: true, submitVisible: true },
    { clicked: true },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    {
      ok: true,
      messages: [
        { from: 'other', text: '您好', time: '10:00', type: 'text' },
        { from: 'me', text: '[图片]', time: '10:01', type: 'image' }
      ],
      total: 2
    }
  ];
  const commands = [];
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(evaluateResponses.shift())
    }),
    sendCommand: async (payload) => {
      commands.push(payload);
      return {};
    }
  };

  const result = await sendChatImage({
    cdpClient,
    targetId: 'target-1',
    imagePath,
    mimeType: 'image/png'
  });

  assert.equal(result.ok, true);
  assert.equal(result.sent, true);
  assert.equal(result.clickedSend, true);
  assert.equal(result.verified, true);
  assert.equal(result.messageType, 'image');
  assert.ok(commands.some((c) => c.method === 'Input.dispatchKeyEvent' && c.params.commands?.includes('Paste')));
}));

test('sendChatImage uses the native clipboard lease and releases it after paste verification', async () => withImmediateTimers(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-browser-image-'));
  const imagePath = path.join(dir, 'followup.png');
  const image = Buffer.from('89504e470d0a1a0a', 'hex');
  await fs.writeFile(imagePath, image);

  const cdpClient = makeImageSendCdp({
    before: [{ from: 'other', text: '您好', type: 'text' }],
    after: [
      { from: 'other', text: '您好', type: 'text' },
      { from: 'me', text: '[图片]', type: 'image', messageType: 'image' }
    ],
    editorAfterClick: { ok: true, len: 0, hasImage: false, submitActive: false }
  });
  let acquired = null;
  let released = 0;
  const nativeAutomationClient = {
    configured: true,
    async acquireClipboardImage(payload) {
      acquired = payload;
      return {
        leaseToken: 'native-lease-1',
        bytes: payload.buffer.length,
        mimeType: payload.mimeType,
        async release() { released += 1; return true; }
      };
    }
  };

  const result = await sendChatImage({
    cdpClient,
    targetId: 'target-1',
    imagePath,
    mimeType: 'image/png',
    nativeAutomationClient
  });

  assert.equal(result.verified, true);
  assert.deepEqual(acquired.buffer, image);
  assert.equal(acquired.owner, 'target-1');
  assert.equal(released, 1);
  assert.equal(result.evidence.clipboard.mode, 'native');
}));

test('sendChatImage does not verify from editor-cleared evidence when message read fails', async () => withImmediateTimers(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-browser-image-'));
  const imagePath = path.join(dir, 'followup.png');
  await fs.writeFile(imagePath, Buffer.from(
    '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c6360000002000100ffff03000006000557bfabd40000000049454e44ae426082',
    'hex'
  ));
  const evaluateResponses = [
    { ok: true, messages: [{ from: 'other', text: '您好', time: '10:00', type: 'text' }], total: 1 },
    { ok: true },
    { ok: true, bytes: 67, mimeType: 'image/png' },
    { ok: true, hasImage: true, submitActive: true, submitVisible: true },
    { clicked: true },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false },
    { ok: true, len: 0, hasImage: false, submitActive: false }
  ];
  let evaluateCall = 0;
  const cdpClient = {
    evaluate: async () => {
      evaluateCall += 1;
      // After the click, sendChatImage alternates editor-state checks with
      // message-list reads. Simulate the message-list reads failing while the
      // editor looks cleared so editor-cleared evidence cannot become verified.
      if (evaluateCall >= 7 && evaluateCall % 2 === 1) {
        throw new Error('message_read_failed');
      }
      return {
        type: 'string',
        value: JSON.stringify(evaluateResponses.shift())
      };
    },
    sendCommand: async () => ({})
  };

  const result = await sendChatImage({
    cdpClient,
    targetId: 'target-1',
    imagePath,
    mimeType: 'image/png'
  });

  assert.equal(result.sent, true);
  assert.equal(result.clickedSend, true);
  assert.equal(result.verified, false);
  assert.equal(result.evidence.editorCleared, true);
}));

// 按表达式分派的图片发送 mock:区分 clipboard / focus / 读消息 / 点发送 / 编辑器状态 五类 evaluate,
// 让"点击后编辑器状态"和"点击后消息流"能各自独立脚本化,精确复现真机时序。
function makeImageSendCdp({ before = [], after = [], editorAfterClick, clicked = true, beforeReadError = false } = {}) {
  let clickedFlag = false;
  let msgReadCount = 0;
  const commands = [];
  const reply = (obj) => ({ type: 'string', value: JSON.stringify(obj) });
  return {
    commands,
    sendCommand: async (payload) => { commands.push(payload); return {}; },
    evaluate: async ({ expression }) => {
      if (expression.includes('navigator.clipboard')) return reply({ ok: true, bytes: 12, mimeType: 'image/png' });
      if (expression.includes('editor.focus()')) return reply({ ok: true });
      if (expression.includes('chat-message-list')) {
        msgReadCount += 1;
        if (msgReadCount === 1 && beforeReadError) {
          throw new Error('before_message_read_failed');
        }
        return reply({ ok: true, messages: msgReadCount === 1 ? before : after });
      }
      if (expression.includes('btn.click()')) {
        clickedFlag = true;
        return reply({ clicked });
      }
      if (expression.includes('submitActive')) {
        // 点击前的 pasteReady 探测必须回 hasImage=true 才能继续走到发送;点击后回场景态。
        if (!clickedFlag) return reply({ ok: true, hasImage: true, submitActive: true, submitVisible: true });
        return reply(editorAfterClick);
      }
      return reply({ ok: true });
    }
  };
}

test('sendChatImage no longer false-positives when an inbound message lands during the verify window', async () => withImmediateTimers(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-browser-image-'));
  const imagePath = path.join(dir, 'followup.png');
  await fs.writeFile(imagePath, Buffer.from('89504e470d0a1a0a', 'hex'));

  // 老逻辑用 afterMessages.length > beforeMessages.length 裸计数:牛人在轮询窗口里发来一条,
  // 计数从 1 涨到 2 就误判"已发出"。新逻辑只认"新增一条自己发出的图片"。
  const cdpClient = makeImageSendCdp({
    before: [{ from: 'other', text: '您好', type: 'text' }],
    after: [
      { from: 'other', text: '您好', type: 'text' },
      { from: 'other', text: '在吗', type: 'text' } // 并发进来的入站消息,不是我发的图片
    ],
    editorAfterClick: { ok: true, len: 0, hasImage: false, submitActive: false } // editor 已清空 = 真·不确定
  });

  const result = await sendChatImage({ cdpClient, targetId: 'target-1', imagePath, mimeType: 'image/png' });

  assert.equal(result.verified, false, 'inbound peer message must NOT count as a verified image send');
  assert.equal(result.editorStillHasImage, false, 'editor cleared → ambiguous, not provably-unsent');
  assert.equal(result.reason, 'clicked_but_unverified');
}));

test('sendChatImage does not verify an old own image when the pre-send baseline read fails', async () => withImmediateTimers(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-browser-image-'));
  const imagePath = path.join(dir, 'followup.png');
  await fs.writeFile(imagePath, Buffer.from('89504e470d0a1a0a', 'hex'));

  // 发送前消息读取偶发失败时,不能把 after 里已有的历史 own image 当成本次新增图片。
  const cdpClient = makeImageSendCdp({
    beforeReadError: true,
    after: [{ from: 'me', text: '[图片]', type: 'image', messageType: 'image' }],
    editorAfterClick: { ok: true, len: 0, hasImage: true, submitActive: true }
  });

  const result = await sendChatImage({ cdpClient, targetId: 'target-1', imagePath, mimeType: 'image/png' });

  assert.equal(result.verified, false, 'baseline read failure must disable own-image increment verification');
  assert.equal(result.editorStillHasImage, true);
  assert.equal(result.reason, 'image_still_in_editor');
  assert.equal(result.evidence.beforeMessagesReadOk, false);
  assert.equal(result.evidence.beforeOwnImages, null);
}));

test('sendChatImage reports editorStillHasImage so a stuck send becomes retryable, not terminal', async () => withImmediateTimers(async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'search-boss-browser-image-'));
  const imagePath = path.join(dir, 'followup.png');
  await fs.writeFile(imagePath, Buffer.from('89504e470d0a1a0a', 'hex'));

  // 合成点击被 BOSS 忽略:图片仍卡在输入框(hasImage:true),没有任何 own image 出现。
  const cdpClient = makeImageSendCdp({
    before: [{ from: 'other', text: '您好', type: 'text' }],
    after: [{ from: 'other', text: '您好', type: 'text' }],
    editorAfterClick: { ok: true, len: 0, hasImage: true, submitActive: true }
  });

  const result = await sendChatImage({ cdpClient, targetId: 'target-1', imagePath, mimeType: 'image/png' });

  assert.equal(result.verified, false);
  assert.equal(result.editorStillHasImage, true, 'image provably still in composer → send did not happen');
  assert.equal(result.reason, 'image_still_in_editor');
}));

test('readOpenThreadMessages surfaces an own image message so image sends can be verified', async () => {
  const ownImage = createFakeNode({
    className: 'item-myself',
    querySelectorAllMap: { img: [createFakeNode({ tagName: 'IMG' })] }
  });
  const other = createFakeNode({
    className: 'item-friend',
    querySelectorMap: { '.text span': createFakeNode({ textContent: '你好' }) }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.item-myself, .item-friend, .message-card-wrap, .message-card': [other, ownImage]
    }
  });
  const document = {
    querySelector(selector) {
      if (selector.includes('.chat-conversation')) return threadPane;
      return null;
    }
  };
  const cdpClient = createAsyncVmCdpClient({ document });

  const result = await readOpenThreadMessages({ cdpClient, targetId: 'target-1', limit: 10 });

  assert.equal(result.ok, true);
  const own = result.messages.find((m) => m.from === 'me');
  assert.ok(own, 'own image message must not be dropped by the text-length gate');
  assert.equal(own.type, 'image');
  assert.equal(own.messageType, 'image');
});

test('inspectResumeRequestState reads disabled hint from the request button area', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({
        ok: true,
        found: true,
        enabled: false,
        disabled: true,
        hintText: '双方回复后可用'
      })
    })
  };

  const result = await inspectResumeRequestState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.enabled, false);
  assert.equal(result.disabled, true);
  assert.equal(result.hintText, '双方回复后可用');
});

test('clickRequestResume retries the request click when confirm dialog does not open', async () => withImmediateTimers(async () => {
  const clicks = [];
  const evaluateResponses = [
    { found: true, disabled: false },
    { ok: true, found: true, disabled: false, x: 120, y: 80, width: 80, height: 28 },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { found: false, reason: 'confirm_dialog_not_open' },
    { ok: true, found: true, disabled: false, x: 124, y: 82, width: 80, height: 28 },
    { found: true, x: 240, y: 180, width: 56, height: 28 },
    { ok: true, open: false },
    { ok: true, found: true, enabled: false, disabled: true, buttonText: '求简历', hintText: '请求中', surroundingText: '求简历 请求中' }
  ];
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async () => ({ type: 'string', value: JSON.stringify(evaluateResponses.shift()) })),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await clickRequestResume({ cdpClient, targetId: 'target-1' });

  assert.equal(result.confirmed, true);
  assert.equal(result.requested, true);
  assert.equal(result.attempts, 2);
  assert.equal(result.confirmAttempts, 1);
  assert.equal(clicks.length, 3, 'first action click + retry action click + confirm click');
  assert.equal(evaluateResponses.length, 0);
}));

test('clickRequestResume confirms when attachment appears even if request button stays enabled', async () => withImmediateTimers(async () => {
  const clicks = [];
  const evaluateResponses = [
    { found: true, disabled: false },
    { ok: true, found: true, disabled: false, x: 120, y: 80, width: 80, height: 28 },
    { found: true, x: 240, y: 180, width: 56, height: 28 },
    { ok: true, open: false },
    {
      ok: true,
      found: true,
      enabled: true,
      disabled: false,
      buttonText: '求简历',
      hintText: '',
      surroundingText: '求简历',
      attachmentPresent: true,
      attachmentButtonEnabled: true,
      attachmentFileName: '李雨晴的简历.pdf'
    }
  ];
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async () => ({ type: 'string', value: JSON.stringify(evaluateResponses.shift()) })),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await clickRequestResume({ cdpClient, targetId: 'target-1' });

  assert.equal(result.confirmed, true);
  assert.equal(result.requested, true);
  assert.equal(result.verification.method, 'resume_attachment_visible');
  assert.equal(result.verification.state.attachmentFileName, '李雨晴的简历.pdf');
  assert.equal(clicks.length, 2, 'action click + confirm click');
  assert.equal(evaluateResponses.length, 0);
}));

test('clickRequestResume returns unconfirmed when confirm closes but request state never changes', async () => withImmediateTimers(async () => {
  const clicks = [];
  const evaluateResponses = [
    { found: true, disabled: false },
    { ok: true, found: true, disabled: false, x: 120, y: 80, width: 80, height: 28 },
    { found: true, x: 240, y: 180, width: 56, height: 28 },
    { ok: true, open: false },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' },
    { ok: true, found: true, enabled: true, disabled: false, buttonText: '求简历', hintText: '', surroundingText: '求简历' }
  ];
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async () => ({ type: 'string', value: JSON.stringify(evaluateResponses.shift()) })),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await clickRequestResume({ cdpClient, targetId: 'target-1' });

  assert.equal(result.confirmed, false);
  assert.equal(result.requested, false);
  assert.equal(result.reason, 'resume_request_submit_unverified');
  assert.equal(clicks.length, 2, 'action click + confirm click');
  assert.equal(evaluateResponses.length, 0);
}));

test('clickExchangeAction retries confirm click until the tooltip closes', async () => withImmediateTimers(async () => {
  const clicks = [];
  const evaluateResponses = [
    { found: true, disabled: false },
    { ok: true, found: true, disabled: false, x: 120, y: 80, width: 80, height: 28 },
    { found: true, x: 240, y: 180, width: 56, height: 28 },
    { ok: true, open: true },
    { ok: true, open: true },
    { ok: true, open: true },
    { ok: true, open: true },
    { ok: true, open: true },
    { ok: true, open: true },
    { found: true, x: 241, y: 181, width: 56, height: 28 },
    { ok: true, open: false },
    { ok: true, submitted: true, method: 'pending_text', buttonText: '换微信请求中' }
  ];
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async () => ({ type: 'string', value: JSON.stringify(evaluateResponses.shift()) })),
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await clickExchangeAction({ cdpClient, targetId: 'target-1', actionText: '换微信' });

  assert.equal(result.confirmed, true);
  assert.equal(result.requested, true);
  assert.equal(result.confirmAttempts, 2);
  assert.equal(result.verification.method, 'pending_text');
  assert.equal(clicks.length, 3, 'action click + first confirm click + retry confirm click');
  assert.equal(evaluateResponses.length, 0);
}));

test('inspectRecommendDetail fails when the detail iframe payload is structurally empty', async () => {
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({
        ok: true,
        name: null,
        currentActionText: null,
        hasExperienceSection: false,
        hasEducationSection: false,
        detailText: ''
      })
    })
  };

  await assert.rejects(
    () => inspectRecommendDetail({
      cdpClient,
      targetId: 'target-1'
    }),
    /boss_recommend_detail_empty/
  );
});

test('inspectRecommendList marks online-marker cards as 在线 activity', async () => {
  const span = (text) => ({ tagName: 'SPAN', textContent: text });
  const baseInfo = { children: [span('28岁'), span('3年'), span('本科'), span('在职-月内到岗')] };
  const expectInfo = { children: [span('上海'), span('前端开发')] };
  const inner = createFakeNode({
    className: 'card-inner',
    attributes: { 'data-geekid': 'geek-online' }
  });
  const greetBtn = createFakeNode({ tagName: 'BUTTON', textContent: '打招呼' });
  greetBtn.getBoundingClientRect = () => ({ left: 700, top: 120, width: 80, height: 32 });
  const wrap = createFakeNode({
    className: 'candidate-card-wrap',
    innerText: '陈在线 28岁 3年 本科 在职-月内到岗 期望 上海 前端开发',
    querySelectorMap: {
      '.card-inner[data-geekid], .card-inner[data-geek]': inner,
      '.name-wrap .name': createFakeNode({ textContent: '陈在线' }),
      '.name-wrap .active-text': null,
      '.name-wrap .online-marker': createFakeNode({ tagName: 'IMG', className: 'online-marker' }),
      '.salary-wrap span': createFakeNode({ textContent: '15-20K' }),
      '.svg-icon.gender use, .avatar-wrap svg use': createFakeNode({ attributes: { href: '#icon-icon-women' } }),
      '.join-text-wrap.base-info': baseInfo,
      '.expect-wrap .content .join-text-wrap': expectInfo,
      '.geek-desc .content': createFakeNode({ textContent: '沟通积极' }),
      '.tooltip-wrap.chat-history, .chat-history': null,
      'button.btn-greet, .btn-greet, .button-chat .btn-doc': greetBtn
    },
    querySelectorAllMap: {
      '.tags-wrap .tag-item': [],
      '.timeline-wrap.work-exps .timeline-item': [],
      '.timeline-wrap.edu-exps .timeline-item': []
    }
  });
  wrap.getBoundingClientRect = () => ({ left: 20, top: 80, width: 600, height: 140 });
  const recDoc = {
    querySelectorAll(selector) {
      if (selector === '.candidate-card-wrap') return [wrap];
      return [];
    }
  };
  const recFrame = {
    contentDocument: recDoc,
    getBoundingClientRect: () => ({ left: 100, top: 50, width: 900, height: 700 })
  };
  const mainDocument = {
    querySelector(selector) {
      if (selector === 'iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]') return recFrame;
      return null;
    }
  };
  const cdpClient = {
    evaluate: async (payload) => {
      const context = vm.createContext({
        document: mainDocument,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        Set,
        Map,
        Math
      });
      return {
        type: 'string',
        value: vm.runInContext(payload.expression, context)
      };
    }
  };

  const result = await inspectRecommendList({ cdpClient, targetId: 'target-1', limit: 1 });

  assert.equal(result.ok, true);
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].activeText, '在线');
  assert.equal(result.candidates[0].online, true);
});

test('loadMoreRecommendCandidates treats same-count last-id changes as growth', async () => {
  const makeCard = (geekId) => {
    const inner = createFakeNode({
      className: 'card-inner',
      attributes: { 'data-geekid': geekId }
    });
    const wrap = createFakeNode({
      className: 'candidate-card-wrap',
      querySelectorMap: {
        '.card-inner[data-geekid], .card-inner[data-geek]': inner
      }
    });
    wrap.scrollIntoView = () => {};
    return wrap;
  };

  const beforeCards = [makeCard('old-1'), makeCard('old-2')];
  const afterCards = [makeCard('new-1'), makeCard('new-2')];
  let queryCount = 0;
  const scroller = { scrollTop: 0, scrollHeight: 1000, clientHeight: 600 };
  const wheelEvents = [];
  const recDoc = {
    scrollingElement: scroller,
    documentElement: scroller,
    body: scroller,
    querySelectorAll(selector) {
      if (selector === '.candidate-card-wrap') {
        queryCount += 1;
        return queryCount === 1 ? beforeCards : afterCards;
      }
      return [];
    },
    // 新架构不再做页内合成 wheel;保留 dispatchEvent 以便断言它「不再被调用」。
    dispatchEvent(evt) {
      if (evt?.type === 'wheel') wheelEvents.push(evt);
    }
  };
  const recFrame = {
    contentDocument: recDoc,
    contentWindow: {
      dispatchEvent(evt) {
        if (evt?.type === 'wheel') wheelEvents.push(evt);
      }
    },
    getBoundingClientRect: () => ({ left: 50, top: 120, width: 400, height: 600 })
  };
  const mainDocument = {
    querySelector(selector) {
      if (selector === 'iframe[name="recommendFrame"], iframe[src*="/web/frame/recommend/"]') {
        return recFrame;
      }
      return null;
    }
  };
  const cdpClient = {
    evaluate: async (payload) => {
      const context = vm.createContext({
        document: mainDocument,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        Set,
        Map
      });
      return {
        type: 'string',
        value: await vm.runInContext(payload.expression, context)
      };
    },
    // 滚动已上移到 CDP 真实滚轮:记录调用,断言其落点与位移。
    wheelCalls: [],
    async humanWheelScroll(args) {
      this.wheelCalls.push(args);
      return { ok: true };
    }
  };

  const result = await loadMoreRecommendCandidates({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.beforeTotal, 2);
  assert.equal(result.afterTotal, 2);
  assert.equal(result.beforeLastGeekId, 'old-2');
  assert.equal(result.afterLastGeekId, 'new-2');
  // 条数没变但末尾 geekId 变了 → 仍判为加载到新内容。
  assert.equal(result.grew, true);
  // 不再有任何页内合成 wheel 事件(isTrusted=false 漏点已消除)。
  assert.equal(wheelEvents.length, 0, 'no in-page synthetic wheel events should be dispatched anymore');
  // 改走 CDP 真实滚轮:落点在 iframe 矩形内,位移有界 900-1700。
  assert.ok(cdpClient.wheelCalls.length >= 1, 'load more should drive a real CDP wheel');
  for (const call of cdpClient.wheelCalls) {
    assert.ok(call.x >= 50 && call.x <= 450, 'wheel x must land inside the iframe rect');
    assert.ok(call.y >= 120 && call.y <= 720, 'wheel y must land inside the iframe rect');
    assert.ok(call.totalDeltaY >= 900 && call.totalDeltaY <= 1700, 'wheel delta should stay in a safe bounded range');
  }
});

test('scrollChatList drives a bounded real CDP wheel instead of an in-page synthetic event', async () => {
  const wheelEvents = [];
  const container = {
    dispatchEvent(evt) {
      if (evt?.type === 'wheel') wheelEvents.push(evt);
    },
    getBoundingClientRect: () => ({ left: 0, top: 80, width: 320, height: 700 })
  };
  const documentStub = {
    querySelector(selector) {
      if (selector === '.user-list.b-scroll-stable' || selector === '.user-list' || selector === '.geek-list') {
        return container;
      }
      return null;
    }
  };
  const cdpClient = {
    evaluate: async (payload) => {
      const context = vm.createContext({ document: documentStub, JSON });
      return {
        type: 'string',
        value: vm.runInContext(payload.expression, context)
      };
    },
    wheelCalls: [],
    async humanWheelScroll(args) {
      this.wheelCalls.push(args);
      return { ok: true };
    }
  };

  const result = await scrollChatList({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.method, 'cdp_wheel');
  // 不再派发任何页内合成 wheel(虚拟列表改由 CDP 真实滚轮驱动)。
  assert.equal(wheelEvents.length, 0, 'no in-page synthetic wheel event should be dispatched');
  assert.notEqual(result.scrollAmount, 500);
  assert.ok(result.scrollAmount >= 360 && result.scrollAmount <= 760);
  assert.equal(cdpClient.wheelCalls.length, 1, 'scrollChatList should drive exactly one CDP wheel segment');
  const call = cdpClient.wheelCalls[0];
  assert.equal(call.totalDeltaY, result.scrollAmount);
  assert.ok(call.x >= 0 && call.x <= 320, 'wheel x must land inside the list container');
  assert.ok(call.y >= 80 && call.y <= 780, 'wheel y must land inside the list container');
});

test('openChatThread uses a stable chat row selector and real mouse click instead of generic data-uid nodes', async () => {
  const calls = [];
  const clicks = [];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.push(payload);
      if (calls.length === 1) {
        return {
          type: 'string',
          value: JSON.stringify({ ok: true, uid: 'enc-uid-1', clickX: 210, clickY: 120, clickWidth: 120, clickHeight: 32, name: '张三', dataId: 'row-1' })
        };
      }
      return {
        type: 'string',
        value: JSON.stringify({ ok: true, threadOpen: true, activeUid: 'enc-uid-1', encryptUid: 'enc-uid-1' })
      };
    },
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await withImmediateTimers(() => openChatThread({
    cdpClient,
    targetId: 'target-1',
    uid: 'enc-uid-1',
    random: () => 0
  }));

  assert.equal(result.opened, true);
  assert.equal(result.verified, true);
  assert.equal(clicks.length, 1);
  assert.notDeepEqual({ x: clicks[0].x, y: clicks[0].y }, { x: 210, y: 120 });
  assert.match(calls[0].expression, /\.geek-item/);
  assert.doesNotMatch(calls[0].expression, /document\\.querySelectorAll\\('\\[data-uid\\], \\[data-encrypt-uid\\]'\\)/);
});

test('openChatThread can match a row by visible text hints when uid attributes are absent', async () => {
  const row = createFakeNode({
    className: 'geek-item',
    textContent: '13:50 谢小洪 面点师傅（B0038011） [送达]你好，请问你最近在看机会吗？',
    attributes: {
      'data-id': '124264786-0'
    },
    rect: { x: 100, y: 200, width: 320, height: 72 }
  });
  const document = createFakeDocument({
    querySelectorAllMap: {
      '.geek-item, .user-item, .dialog-item, .chat-item': [row]
    }
  });
  const vmClient = createVmCdpClient({ document });
  const clicks = [];
  let evaluateCount = 0;
  const cdpClient = {
    evaluate: async (payload) => {
      evaluateCount += 1;
      if (evaluateCount === 1) return vmClient.evaluate(payload);
      return {
        type: 'string',
        value: JSON.stringify({ ok: true, threadOpen: true, activeUid: 'enc-uid-1', encryptUid: 'enc-uid-1' })
      };
    },
    sendCommand: async () => {},
    dispatchMouseClick: async (payload) => { clicks.push(payload); }
  };

  const result = await withImmediateTimers(() => openChatThread({
    cdpClient,
    targetId: 'target-1',
    uid: 'enc-uid-1',
    friendName: '谢小洪',
    jobName: '面点师傅（B0038011）'
  }));

  assert.equal(result.opened, true);
  assert.equal(row.clicked, false);
  assert.equal(clicks.length, 1);
  assert.ok(clicks[0].x > 100 && clicks[0].x < 420);
  assert.ok(clicks[0].y > 200 && clicks[0].y < 272);
});

test('inspectChatThreadState reads active thread state from chat shell anchors', async () => {
  const calls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          threadOpen: true,
          activeUid: 'enc-uid-2',
          attachmentPresent: false
        })
      };
    }
  };

  const result = await inspectChatThreadState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.threadOpen, true);
  assert.equal(result.activeUid, 'enc-uid-2');
  assert.match(calls[0].expression, /\.geek-item\.selected/);
  assert.match(calls[0].expression, /chat-conversation|conversation-box/);
});

test('inspectChatThreadState accepts right-pane Vue identity when active row class is absent', async () => {
  const identityNode = createFakeNode();
  identityNode.__vue__ = { $data: { currentData: { encryptUid: 'enc-pane-uid', uid: '12345' } } };
  const threadPane = createFakeNode({ className: 'chat-conversation', innerText: '候选人：你好' });
  threadPane.children = [identityNode];

  const document = {
    title: 'BOSS直聘',
    body: { innerText: '' },
    querySelector(selector) {
      if (selector.includes('chat-conversation')) return threadPane;
      return null;
    },
    querySelectorAll() { return []; }
  };
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectChatThreadState({ cdpClient, targetId: 'target-1' });

  assert.equal(result.threadOpen, true);
  assert.equal(result.encryptUid, 'enc-pane-uid');
  assert.equal(result.uid, '12345');
});

test('inspectChatThreadState reads communicated job id from the right chat pane', async () => {
  const identityNode = createFakeNode();
  identityNode.__vue__ = { $data: { currentData: { encryptUid: 'enc-pane-uid', uid: '12345' } } };
  const messageListNode = createFakeNode();
  messageListNode.__vue__ = { $data: { geek: { encryptJobId: 'enc-job-from-message-list', jobName: '销售专员' } } };
  const jobContentNode = createFakeNode();
  jobContentNode.__vue__ = { $props: { currentData: { toPositionId: 'enc-job-from-job-content', jobId: 552526089, toPosition: '销售专员' } } };
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    innerText: '沟通职位：销售专员',
    querySelectorMap: {
      '.conversation-message': messageListNode,
      '.job-content': jobContentNode,
      '.position-content .position-name, .position-name': createFakeNode({ textContent: '销售专员' })
    }
  });
  threadPane.children = [identityNode];

  const document = {
    title: 'BOSS直聘',
    body: { innerText: '' },
    querySelector(selector) {
      if (selector.includes('chat-conversation')) return threadPane;
      return null;
    },
    querySelectorAll() { return []; }
  };
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectChatThreadState({ cdpClient, targetId: 'target-1' });

  assert.equal(result.threadOpen, true);
  assert.equal(result.communicatedJobName, '销售专员');
  assert.equal(result.communicatedEncryptJobId, 'enc-job-from-message-list');
  assert.equal(result.communicatedJobId, '552526089');
  assert.deepEqual(result.job, {
    name: '销售专员',
    encryptJobId: 'enc-job-from-message-list',
    jobId: '552526089'
  });
});

test('inspectAttachmentState scopes attachment detection to the active right pane', async () => {
  const calls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          present: true,
          buttonEnabled: true,
          fileName: '曾艳简历.pdf'
        })
      };
    }
  };

  const result = await inspectAttachmentState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.present, true);
  assert.equal(result.fileName, '曾艳简历.pdf');
  assert.match(calls[0].expression, /chat-conversation|conversation-box/);
  assert.match(calls[0].expression, /threadPane\.querySelectorAll/);
});

test('inspectAttachmentState detects non-pdf attachment resume filenames', async () => {
  for (const fileName of ['候选人简历.docx', '候选人简历.png']) {
    const card = createFakeNode({
      tagName: 'DIV',
      textContent: `${fileName} 点击预览附件简历`,
      className: 'message-card-wrap'
    });
    const threadPane = createFakeNode({
      querySelectorAllMap: {
        'button, a, span, div': [],
        '.message-card-wrap, .message-item a, .message-item div, .message-item span': [card]
      }
    });
    const document = createFakeDocument({
      querySelectorMap: {
        '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message': threadPane
      }
    });
    const cdpClient = createVmCdpClient({ document });

    const result = await inspectAttachmentState({
      cdpClient,
      targetId: 'target-1'
    });

    assert.equal(result.present, true, `${fileName} should count as an attachment resume`);
    assert.equal(result.fileName, fileName);
  }
});

test('inspectAttachmentState reports the profile attachment entry when the historical message card is not mounted', async () => {
  const profileAttachmentButton = createFakeNode({
    tagName: 'A',
    className: 'btn resume-btn-file',
    textContent: '附件简历',
    rect: { x: 1274, y: 122, width: 92, height: 35 }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorMap: {
      '.resume-btn-file, a.resume-btn-file, div.resume-btn-file': profileAttachmentButton
    },
    querySelectorAllMap: {
      '.message-card-wrap, .message-item a, .message-item div, .message-item span': []
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message': threadPane
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectAttachmentState({ cdpClient, targetId: 'target-1' });

  assert.equal(result.present, true);
  assert.equal(result.buttonEnabled, true);
  assert.equal(result.fileName, '');
  assert.equal(result.source, 'profile_attachment');
});

test('inspectAttachmentState ignores broad wrapper text when no concrete attachment filename is present', async () => {
  const wrapper = createFakeNode({
    tagName: 'DIV',
    textContent: '谢小洪 今日活跃 46岁 10年以上 在线简历 附件简历 求简历 换电话 换微信 约面试 不合适 发送',
    className: 'wrap-v2'
  });
  const threadPane = createFakeNode({
    innerText: wrapper.textContent,
    querySelectorAllMap: {
      'button, a, span, div': [wrapper],
      'a, div, span': [wrapper]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message': threadPane
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectAttachmentState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.present, false);
  assert.equal(result.fileName, '');
});

test('inspectContactExchangeState returns phone and wechat values from exchange cards', async () => {
  const phoneCard = createFakeNode({
    className: 'message-card-top-title message-card-top-text',
    textContent: '张宗晓的手机号：15910405317'
  });
  const wechatCard = createFakeNode({
    className: 'message-card-top-title message-card-top-text',
    textContent: '李佳的微信号：15339228914'
  });
  const phoneButton = createFakeNode({
    textContent: '查看电话',
    className: 'operate-btn'
  });
  const wechatButton = createFakeNode({
    textContent: '查看微信',
    className: 'operate-btn'
  });
  const operateArea = createFakeNode({
    textContent: '查看电话 查看微信',
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, button, a, span, div': [phoneButton, wechatButton]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-operate, .conversation-operate, .chat-conversation': operateArea
    },
    querySelectorAllMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap': [phoneCard, wechatCard]
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectContactExchangeState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.phone.collected, true);
  assert.equal(result.phone.value, '15910405317');
  assert.equal(result.wechat.collected, true);
  assert.equal(result.wechat.value, '15339228914');
});

test('inspectContactExchangeState detects auto-exposed phone from active conversation text', async () => {
  const phoneButton = createFakeNode({ textContent: '查看电话', className: 'operate-btn' });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    innerText: '该牛人通过优选额外曝光邀请 蒙东婷的手机号：15086102961 复制手机号',
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, button, a, span, div': [phoneButton]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content': threadPane,
      '.chat-operate, .conversation-operate, .chat-input-operate, .conversation-footer, .chat-footer, .chat-conversation': threadPane
    },
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, .operate-btn, button, a, span, div': [phoneButton]
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectContactExchangeState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.phone.collected, true);
  assert.equal(result.phone.value, '15086102961');
  assert.equal(result.phone.valueSource, 'conversation_text');
});

test('inspectContactExchangeState leaves value empty when buttons show not-collected', async () => {
  const phoneButton = createFakeNode({ textContent: '换电话', className: 'operate-btn' });
  const wechatButton = createFakeNode({ textContent: '换微信', className: 'operate-btn' });
  const operateArea = createFakeNode({
    textContent: '换电话 换微信',
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, button, a, span, div': [phoneButton, wechatButton]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-operate, .conversation-operate, .chat-conversation': operateArea
    },
    querySelectorAllMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap': []
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectContactExchangeState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.phone.collected, false);
  assert.equal(result.phone.value, '');
  assert.equal(result.wechat.collected, false);
  assert.equal(result.wechat.value, '');
});

test('inspectContactExchangeState ignores candidate-typed wechat in conversation text (card-only)', async () => {
  // 候选人在聊天气泡里直发「微信号:xxx」——BOSS 会打码,即便没打码也不该当成已交换。
  // 微信只认官方交换卡片,不扫会话文本;手机号仍保留会话文本兜底。
  const wechatButton = createFakeNode({ textContent: '换微信', className: 'operate-btn' });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    innerText: '你好 微信号：wxabc123 方便加一下',
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, button, a, span, div': [wechatButton]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content': threadPane,
      '.chat-operate, .conversation-operate, .chat-input-operate, .conversation-footer, .chat-footer, .chat-conversation': threadPane
    },
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, .operate-btn, button, a, span, div': [wechatButton]
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectContactExchangeState({ cdpClient, targetId: 'target-1' });

  assert.equal(result.ok, true);
  assert.equal(result.wechat.collected, false, '直发微信不应翻成已交换');
  assert.equal(result.wechat.value, '');
});

test('inspectContactExchangeState ignores BOSS-masked wechat card value', async () => {
  // 直发被 BOSS 打码后渲染成「微信号:****」——即便落在卡片节点也不认作真实交换值。
  const wechatCard = createFakeNode({
    className: 'message-card-top-title message-card-top-text',
    textContent: '微信号：**********'
  });
  const wechatButton = createFakeNode({ textContent: '换微信', className: 'operate-btn' });
  const operateArea = createFakeNode({
    textContent: '换微信',
    querySelectorAllMap: {
      '.operate-icon-item, .operate-item, button, a, span, div': [wechatButton]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-operate, .conversation-operate, .chat-conversation': operateArea
    },
    querySelectorAllMap: {
      '.message-card-top-title, .message-card-top-title-wrap, .message-card-wrap': [wechatCard],
      '.operate-icon-item, .operate-item, .operate-btn, button, a, span, div': [wechatButton]
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectContactExchangeState({ cdpClient, targetId: 'target-1' });

  assert.equal(result.ok, true);
  assert.equal(result.wechat.collected, false, '打码微信不应翻成已交换');
  assert.equal(result.wechat.value, '');
});

test('inspectExchangedContactValue reads auto-exposed phone from conversation text before clicking', async () => {
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    innerText: '该牛人通过优选额外曝光邀请 蒙东婷的手机号：15086102961 复制手机号'
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message, .chat-content': threadPane
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectExchangedContactValue({
    cdpClient,
    targetId: 'target-1',
    contactType: 'phone'
  });

  assert.equal(result.ok, true);
  assert.equal(result.value, '15086102961');
  assert.equal(result.source, 'conversation_text');
});

test('inspectExchangedContactValue rejects unknown contact type', async () => {
  await assert.rejects(async () => {
    await inspectExchangedContactValue({
      cdpClient: { evaluate: async () => ({ type: 'string', value: '{}' }) },
      targetId: 'target-1',
      contactType: 'email'
    });
  }, /boss_exchanged_contact_value_invalid_type/);
});

test('inspectExchangedContactValue opens the 查看电话 tooltip with a real CDP click, not a synthetic one', async () => withImmediateTimers(async () => {
  // Phase 1 扫描无值 → 进 Phase 2:定位按钮坐标(不页内合成点击)→ 真实 CDP 鼠标点击 → 读 tooltip 真值。
  const calls = { mouse: [] };
  const reply = (obj) => ({ type: 'string', value: JSON.stringify(obj) });
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async ({ expression }) => {
      if (expression.includes('boss_exchanged_value_scan_error')) return reply({ ok: true, value: '', source: 'none' });
      if (expression.includes('boss_exchanged_value_click_error')) return reply({ ok: true, x: 400, y: 300 });
      if (expression.includes('boss_exchanged_value_popover_error')) return reply({ ok: true, value: '13800001234' });
      return reply({ ok: true }); // 关闭 tooltip
    }),
    dispatchMouseClick: async (payload) => { calls.mouse.push(payload); }
  };

  const result = await inspectExchangedContactValue({ cdpClient, targetId: 'target-1', contactType: 'phone' });

  assert.equal(result.ok, true);
  assert.equal(result.value, '13800001234');
  assert.equal(result.source, 'popover');
  assert.equal(calls.mouse.length, 1, 'tooltip must be opened by a real CDP mouse click');
  assert.deepEqual({ x: calls.mouse[0].x, y: calls.mouse[0].y }, { x: 400, y: 300 });
}));

test('inspectResumePreviewMeta ignores broad page wrappers whose text merely contains attachment copy', async () => {
  const wrapper = createFakeNode({
    className: 'wrap-v2',
    textContent: '在线简历 附件简历 求简历 换电话 换微信'
  });
  const document = createFakeDocument({
    querySelectorAllMap: {
      'button, a, span, div': [wrapper]
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectResumePreviewMeta({ cdpClient, targetId: 'target-1' });

  assert.equal(result.buttonClassName, '');
});

test('inspectResumePreviewMeta returns preview identifiers from live runtime state', async () => {
  const calls = [];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          canPreview: true,
          encryptGeekId: 'geek-1',
          encryptResumeId: 'resume-1',
          encryptAuthorityId: 'authority-1',
          previewType: 1
        })
      };
    }
  };

  const result = await inspectResumePreviewMeta({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.encryptGeekId, 'geek-1');
  assert.equal(result.encryptResumeId, 'resume-1');
  assert.equal(result.encryptAuthorityId, 'authority-1');
  assert.equal(result.previewType, 1);
  assert.match(calls[0].expression, /encryptAuthorityId/);
  assert.match(calls[0].expression, /resume-btn-file/);
});

test('resume preview locator falls back to the visible profile entry when a mounted message card is offscreen', () => {
  const cardButton = createFakeNode({
    className: 'card-btn',
    textContent: '点击预览附件简历',
    rect: { x: 691, y: -500, width: 234, height: 34 }
  });
  cardButton.contains = (node) => node === cardButton;
  const card = createFakeNode({
    className: 'message-card-wrap boss-green',
    textContent: '夏科简历.pdf 点击预览附件简历',
    querySelectorMap: {
      '.card-btn, .message-card-buttons .card-btn': cardButton
    }
  });
  const profileButton = createFakeNode({
    tagName: 'A',
    className: 'btn resume-btn-file',
    textContent: '附件简历',
    rect: { x: 1274, y: 122, width: 92, height: 35 }
  });
  profileButton.contains = (node) => node === profileButton;
  const threadPane = createFakeNode({
    querySelectorMap: {
      '.resume-btn-file, a.resume-btn-file, div.resume-btn-file': profileButton
    },
    querySelectorAllMap: {
      '.message-card-wrap, .message-item .message-card-wrap': [card]
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message': threadPane
    }
  });
  document.elementFromPoint = (x, y) => (
    x >= 1274 && x <= 1366 && y >= 122 && y <= 157 ? profileButton : null
  );

  const raw = vm.runInNewContext(buildLocateResumePreviewButtonExpression(), {
    document,
    window: { innerWidth: 1512, innerHeight: 784 },
    JSON
  });
  const result = JSON.parse(raw);

  assert.equal(result.ok, true);
  assert.equal(result.source, 'profile_attachment');
  assert.deepEqual({ x: result.x, y: result.y }, { x: 1320, y: 139.5 });
});

test('downloadResumeAttachment returns browser-authenticated PDF bytes and metadata', async () => {
  const calls = [];
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async (payload) => {
      calls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          fileName: '曾艳简历.pdf',
          mimeType: 'application/pdf',
          fileSize: 3,
          base64: 'QUJD',
          sourceUrl: 'https://www.zhipin.com/wflow/zpgeek/download/preview4boss/foo'
        })
      };
    })
  };

  const result = await downloadResumeAttachment({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.fileName, '曾艳简历.pdf');
  assert.equal(result.mimeType, 'application/pdf');
  assert.equal(result.base64, 'QUJD');
  const downloadCall = calls.find((call) => String(call.expression || '').includes('preview4boss'));
  assert.ok(downloadCall, 'should evaluate the resume download expression');
  assert.match(downloadCall.expression, /arrayBuffer/);
  assert.match(downloadCall.expression, /attachment-iframe|card-btn/);
});

test('downloadResumeAttachment returns image attachment resumes when BOSS preview is an img dialog', async () => {
  let previewOpen = false;
  let fetchUrl = '';
  const button = createFakeNode({
    tagName: 'SPAN',
    className: 'card-btn',
    textContent: '点击预览附件简历'
  });
  button.click = () => {
    previewOpen = true;
  };
  const fileNameNode = createFakeNode({
    className: 'message-card-top-title-wrap',
    textContent: 'Screenshot_2021-06-28-16-24-42-560_com.tencent.mtt.jpg'
  });
  const card = createFakeNode({
    className: 'message-card-wrap boss-green',
    textContent: 'Screenshot_2021-06-28-16-24-42-560_com.tencent.mtt.jpg 点击预览附件简历',
    querySelectorMap: {
      '.card-btn, .message-card-buttons .card-btn': button,
      '.message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': fileNameNode
    }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.message-card-wrap, .message-item .message-card-wrap': [card]
    }
  });
  const imagePreview = {
    complete: true,
    naturalWidth: 1080,
    src: 'https://www.zhipin.com/wflow/zpgeek/download/preview4boss/img-token',
    getAttribute(name) {
      if (name === 'src') return '/wflow/zpgeek/download/preview4boss/img-token';
      return null;
    }
  };
  const document = {
    querySelector(selector) {
      if (selector === '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message') {
        return threadPane;
      }
      if (selector === 'iframe.attachment-box.attachment-iframe, iframe[src*="preview4boss"], iframe[src*="pdf-viewer-b"]') {
        return null;
      }
      if (selector.includes('.attachment-view img')) {
        return previewOpen ? imagePreview : null;
      }
      return null;
    }
  };

  const cdpClient = createAsyncVmCdpClient({
    document,
    fetchImpl: async (url) => {
      fetchUrl = url;
      return createFetchResponse({
        bodyText: 'JPEG',
        headers: { 'content-type': 'image/jpeg;charset=utf-8' }
      });
    }
  });

  const result = await downloadResumeAttachment({
    cdpClient,
    targetId: 'target-1',
    timeoutMs: 2_000
  });

  assert.equal(result.fileName, 'Screenshot_2021-06-28-16-24-42-560_com.tencent.mtt.jpg');
  assert.equal(result.mimeType, 'image/jpeg');
  assert.equal(result.base64, Buffer.from('JPEG').toString('base64'));
  assert.match(fetchUrl, /\/wflow\/zpgeek\/download\/preview4boss\/img-token$/);
});

test('downloadResumeAttachment waits for preview viewer readiness before fetching PDF', async () => {
  let viewerReady = false;
  let sleepCount = 0;
  let fetchCount = 0;

  const iframeDocument = {
    get readyState() {
      return viewerReady ? 'complete' : 'loading';
    },
    body: {
      get innerText() {
        return viewerReady ? 'PDF viewer ready' : '';
      }
    },
    querySelector(selector) {
      if (!viewerReady) {
        return null;
      }
      if (selector === 'embed[type="application/pdf"], object[type="application/pdf"], canvas, .pdfViewer, #viewer, #app, [class*="viewer"]') {
        return { tagName: 'CANVAS' };
      }
      return null;
    }
  };

  const cdpClient = createResumePreviewDownloadCdpClient({
    iframeDocument,
    onSleep() {
      sleepCount += 1;
      if (sleepCount >= 2) {
        viewerReady = true;
      }
    },
    fetchImpl: async () => {
      fetchCount += 1;
      if (!viewerReady) {
        return { ok: false, status: 425 };
      }
      return createFetchResponse({ bodyText: 'ABC' });
    }
  });

  const result = await downloadResumeAttachment({
    cdpClient,
    targetId: 'target-1',
    timeoutMs: 2_000
  });

  assert.equal(result.fileName, '候选人简历.pdf');
  assert.equal(result.base64, 'QUJD');
  assert.equal(fetchCount, 1);
  assert.equal(viewerReady, true);
});

test('downloadResumeAttachment fails when preview viewer never becomes ready', async () => {
  const iframeDocument = {
    readyState: 'loading',
    body: {
      innerText: ''
    },
    querySelector() {
      return null;
    }
  };

  const cdpClient = createResumePreviewDownloadCdpClient({
    iframeDocument,
    fetchImpl: async () => createFetchResponse({ bodyText: 'ABC' })
  });

  await assert.rejects(
    () => downloadResumeAttachment({
      cdpClient,
      targetId: 'target-1',
      timeoutMs: 1_000
    }),
    /boss_resume_preview_not_ready/
  );
});

test('downloadResumeAttachment escalates to a real CDP click when the synthetic preview click no-ops', async () => withImmediateTimers(async () => {
  // 合成 button.click() 不生效(previewOpen 一直 false)→ 首次下载表达式报 url_unavailable;
  // 升级路径定位 .card-btn 坐标、真实 CDP 点击(把 previewOpen 置真)、重跑后成功取到简历。
  let previewOpen = false;
  const calls = { mouse: [], download: 0 };
  const reply = (obj) => ({ type: 'string', value: JSON.stringify(obj) });
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async ({ expression }) => {
      if (expression.includes('boss_resume_download_error')) {
        calls.download += 1;
        return reply(previewOpen
          ? { ok: true, fileName: 'r.pdf', mimeType: 'application/pdf', fileSize: 3, sourceUrl: 'u', base64: 'QUJD' }
          : { ok: false, reason: 'boss_resume_preview_url_unavailable' });
      }
      if (expression.includes('boss_locate_resume_preview_button_error')) {
        return reply(previewOpen
          ? { ok: true, previewOpen: true }
          : { ok: true, previewOpen: false, x: 320, y: 240 });
      }
      return reply({ open: previewOpen }); // checkResumePreviewOpen 探测
    }),
    dispatchMouseClick: async (payload) => { calls.mouse.push(payload); previewOpen = true; }
  };

  const result = await downloadResumeAttachment({ cdpClient, targetId: 'target-1', timeoutMs: 1_000 });

  assert.equal(result.ok, true);
  assert.equal(result.base64, 'QUJD');
  assert.equal(calls.mouse.length, 1, 'must fire a real CDP mouse click to open the preview');
  assert.deepEqual({ x: calls.mouse[0].x, y: calls.mouse[0].y }, { x: 320, y: 240 });
  assert.equal(calls.download, 2, 'retries the download expression after the real click opened the preview');
}));

test('downloadResumeAttachment opens the profile attachment entry when the historical card is not mounted', async () => withImmediateTimers(async () => {
  let downloadCalls = 0;
  const calls = { mouse: [], locate: 0 };
  const reply = (obj) => ({ type: 'string', value: JSON.stringify(obj) });
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async ({ expression }) => {
      if (expression.includes('boss_resume_download_error')) {
        downloadCalls += 1;
        return reply(downloadCalls === 1
          ? { ok: false, reason: 'boss_resume_preview_button_not_found' }
          : { ok: true, fileName: '夏科简历.pdf', mimeType: 'application/pdf', fileSize: 3, sourceUrl: 'u', base64: 'QUJD' });
      }
      if (expression.includes('boss_locate_resume_preview_button_error')) {
        calls.locate += 1;
        assert.match(expression, /resume-btn-file/, 'fallback locator must support the persistent profile attachment entry');
        return reply({ ok: true, previewOpen: false, source: 'profile_attachment', x: 1320, y: 140 });
      }
      return reply({ open: true });
    }),
    dispatchMouseClick: async (payload) => { calls.mouse.push(payload); }
  };

  const result = await downloadResumeAttachment({ cdpClient, targetId: 'target-1', timeoutMs: 1_000 });

  assert.equal(result.ok, true);
  assert.equal(result.fileName, '夏科简历.pdf');
  assert.equal(downloadCalls, 2);
  assert.equal(calls.locate, 1);
  assert.deepEqual(calls.mouse.map(({ x, y }) => ({ x, y })), [{ x: 1320, y: 140 }]);
}));

test('downloadResumeAttachment does not escalate (no extra click) when preview truly cannot open', async () => withImmediateTimers(async () => {
  // 首次失败,但定位发现附件按钮压根不存在 → 不做真实点击,原样抛出首因,不掩盖。
  const calls = { mouse: [] };
  const reply = (obj) => ({ type: 'string', value: JSON.stringify(obj) });
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async ({ expression }) => {
      if (expression.includes('boss_resume_download_error')) {
        return reply({ ok: false, reason: 'boss_resume_preview_url_unavailable' });
      }
      if (expression.includes('boss_locate_resume_preview_button_error')) {
        return reply({ ok: false, previewOpen: false, reason: 'boss_resume_preview_button_not_found' });
      }
      return reply({ open: false });
    }),
    dispatchMouseClick: async (payload) => { calls.mouse.push(payload); }
  };

  await assert.rejects(
    () => downloadResumeAttachment({ cdpClient, targetId: 'target-1', timeoutMs: 1_000 }),
    /boss_resume_preview_url_unavailable/
  );
  assert.equal(calls.mouse.length, 0, 'no real click when there is nothing to open');
}));

test('downloadResumeAttachment retries the download when the fallback finds the preview already open', async () => withImmediateTimers(async () => {
  // not_ready 的语义=iframe 已开、viewer 未就绪:升级时定位会看到 previewOpen:true(alreadyOpen),
  // 不需真实点击,但必须重跑下载表达式再给 viewer 一轮就绪时间,否则升级白做、简历漏采。
  let downloadCalls = 0;
  const calls = { mouse: [] };
  const reply = (obj) => ({ type: 'string', value: JSON.stringify(obj) });
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(async ({ expression }) => {
      if (expression.includes('boss_resume_download_error')) {
        downloadCalls += 1;
        return reply(downloadCalls === 1
          ? { ok: false, reason: 'boss_resume_preview_not_ready' }
          : { ok: true, fileName: 'r.pdf', mimeType: 'application/pdf', fileSize: 3, sourceUrl: 'u', base64: 'QUJD' });
      }
      if (expression.includes('boss_locate_resume_preview_button_error')) {
        return reply({ ok: true, previewOpen: true }); // 预览其实已经开着
      }
      return reply({ open: true });
    }),
    dispatchMouseClick: async (payload) => { calls.mouse.push(payload); }
  };

  const result = await downloadResumeAttachment({ cdpClient, targetId: 'target-1', timeoutMs: 1_000 });

  assert.equal(result.ok, true);
  assert.equal(result.base64, 'QUJD');
  assert.equal(calls.mouse.length, 0, 'no real click needed when the preview is already open');
  assert.equal(downloadCalls, 2, 'must retry the download once the preview is confirmed open');
}));


test('chat conversation URL guard accepts only the exact BOSS chat index route', () => {
  assert.equal(isBossChatConversationUrl('https://www.zhipin.com/web/chat/index?foo=1'), true);
  assert.equal(isBossChatConversationUrl('http://www.zhipin.com/web/chat/index'), false);
  assert.equal(isBossChatConversationUrl('/web/chat/index'), false);
  assert.equal(isBossChatConversationUrl('https://evil.example/web/chat/index'), false);
  assert.equal(isBossChatConversationUrl('https://www.zhipin.com/web/chat'), false);
  assert.equal(isBossChatConversationUrl('https://www.zhipin.com/web/chat/index/other'), false);
  assert.equal(isBossChatConversationUrl('https://www.zhipin.com/web/chat/job/list'), false);
});

test('exchange actions fail closed when the active candidate thread changes', async () => {
  let clicks = 0;
  const cdpClient = {
    evaluate: async ({ expression }) => {
      if (expression === 'window.location.href') {
        return { type: 'string', value: 'https://www.zhipin.com/web/chat/index' };
      }
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          threadOpen: true,
          encryptUid: 'candidate-b',
          activeUid: 'candidate-b'
        })
      };
    },
    dispatchMouseClick: async () => { clicks += 1; }
  };

  await assert.rejects(
    () => clickExchangeAction({
      cdpClient,
      targetId: 'target-1',
      actionText: '换电话',
      expectedUid: 'candidate-a'
    }),
    /boss_chat_thread_changed:exchange_phone/
  );
  assert.equal(clicks, 0);
});

test('downloadResumeAttachment fails closed when chat page has been navigated away', async () => {
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(
      async () => ({
        type: 'string',
        value: JSON.stringify({ ok: true, fileName: 'x.pdf', base64: 'QUJD' })
      }),
      'https://www.zhipin.com/web/chat/job/list'
    )
  };

  await assert.rejects(
    () => downloadResumeAttachment({ cdpClient, targetId: 'target-1' }),
    /boss_chat_page_left:resume_download/
  );
});

test('clickExchangeAction rechecks the page immediately before its real click', async () => withImmediateTimers(async () => {
  let urlReads = 0;
  let clicks = 0;
  const cdpClient = {
    evaluate: async ({ expression }) => {
      if (expression === 'window.location.href') {
        urlReads += 1;
        return {
          type: 'string',
          value: urlReads === 1
            ? 'https://www.zhipin.com/web/chat/index'
            : 'https://www.zhipin.com/web/chat/recommend'
        };
      }
      if (expression.includes('action_button_ready_error')) {
        return { type: 'string', value: JSON.stringify({ found: true, disabled: false }) };
      }
      if (expression.includes('action_button_locate_error')) {
        return {
          type: 'string',
          value: JSON.stringify({ ok: true, found: true, disabled: false, x: 120, y: 80, width: 80, height: 28 })
        };
      }
      return { type: 'string', value: JSON.stringify({ found: false }) };
    },
    dispatchMouseClick: async () => { clicks += 1; }
  };

  await assert.rejects(
    () => clickExchangeAction({ cdpClient, targetId: 'target-1', actionText: '换电话' }),
    /boss_chat_page_left:exchange_phone/
  );
  assert.equal(clicks, 0);
  assert.ok(urlReads >= 2);
}));

test('clickExchangeAction fails closed when chat page has been navigated away', async () => {
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(
      async () => ({ type: 'string', value: JSON.stringify({ found: true, disabled: false }) }),
      'https://www.zhipin.com/web/chat/recommend'
    ),
    dispatchMouseClick: async () => {}
  };

  await assert.rejects(
    () => clickExchangeAction({ cdpClient, targetId: 'target-1', actionText: '换电话' }),
    /boss_chat_page_left:exchange_phone/
  );
});

test('clickRequestResume fails closed when chat page has been navigated away', async () => {
  const cdpClient = {
    evaluate: withChatPageUrlEvaluate(
      async () => ({ type: 'string', value: JSON.stringify({ found: true, disabled: false }) }),
      'https://www.zhipin.com/web/chat/job/list'
    ),
    dispatchMouseClick: async () => {}
  };

  await assert.rejects(
    () => clickRequestResume({ cdpClient, targetId: 'target-1' }),
    /boss_chat_page_left:request_resume/
  );
});

// 校验态可注入,避免真实墙钟轮询;每次 wait 调用回一个脚本化布尔,精确模拟"点后是否真的关掉"。
function makeCloseResumeCdp(evalResponses = []) {
  const calls = { evaluate: [], mouse: [], keys: [] };
  const queue = [...evalResponses];
  const cdpClient = {
    evaluate: async (payload) => {
      calls.evaluate.push(payload);
      const next = queue.length ? queue.shift() : { ok: true };
      return { type: 'string', value: JSON.stringify(next) };
    },
    dispatchMouseClick: async (payload) => { calls.mouse.push(payload); },
    dispatchKeyDown: async (payload) => { calls.keys.push(payload); }
  };
  return { cdpClient, calls };
}

function scriptedWaitClosed(sequence) {
  let i = 0;
  return async () => {
    const value = sequence[Math.min(i, sequence.length - 1)];
    i += 1;
    return value;
  };
}

test('closeResumeDetail returns early without touching the page when no preview is open', async () => {
  const { cdpClient, calls } = makeCloseResumeCdp();
  const result = await closeResumeDetail({
    cdpClient,
    targetId: 'target-1',
    checkPreviewOpenImpl: async () => false
  });
  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.alreadyClosed, true);
  assert.equal(result.method, 'no_preview_open');
  assert.equal(calls.evaluate.length, 0, 'must not click anything when nothing is open');
});

test('closeResumeDetail verifies the synthetic close actually dismissed the preview', async () => {
  // 真实表达式跑在假 DOM 上:定位关闭按钮、点击、回传坐标;wait 注入为"已关闭"。
  let clicked = false;
  const closeBtn = {
    className: 'close-btn',
    click() { clicked = true; },
    getBoundingClientRect() { return { left: 600, top: 80, width: 20, height: 20 }; }
  };
  const activeDialog = {
    className: 'dialog-wrap active',
    querySelector(selector) { return selector.includes('.close-btn') ? closeBtn : null; }
  };
  const imagePreview = { closest() { return activeDialog; }, remove() {} };
  const document = {
    querySelector(selector) {
      if (selector.includes('.attachment-view img')) return imagePreview;
      if (selector === '.dialog-wrap.active') return activeDialog;
      return null;
    }
  };
  const cdpClient = createAsyncVmCdpClient({ document, fetchImpl: async () => createFetchResponse() });

  const result = await closeResumeDetail({
    cdpClient,
    targetId: 'target-1',
    checkPreviewOpenImpl: async () => true,
    waitPreviewClosedImpl: async () => true
  });

  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'active_dialog_close');
  assert.equal(clicked, true);
});

test('closeResumeDetail escalates to a real CDP mouse click when the synthetic click no-ops', async () => {
  const { cdpClient, calls } = makeCloseResumeCdp([
    // buildCloseResumeDetailExpression: 点了合成按钮,回传坐标
    { ok: true, previewOpen: true, clicked: true, method: 'active_dialog_close', closeX: 640, closeY: 88 }
  ]);

  const result = await closeResumeDetail({
    cdpClient,
    targetId: 'target-1',
    checkPreviewOpenImpl: async () => true,
    // 合成点击后仍开着(false),真实鼠标点击后关掉(true)
    waitPreviewClosedImpl: scriptedWaitClosed([false, true])
  });

  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'cdp_mouse_close');
  assert.equal(calls.mouse.length, 1, 'must fire a real CDP mouse click as fallback');
  assert.equal(calls.mouse[0].x, 640);
  assert.equal(calls.mouse[0].y, 88);
});

test('closeResumeDetail force-removes the preview as a last resort so it never blocks the next thread', async () => {
  const { cdpClient, calls } = makeCloseResumeCdp([
    { ok: true, previewOpen: true, clicked: true, method: 'active_dialog_close', closeX: 5, closeY: 5 },
    { ok: true, removed: true, previewOpen: false } // buildForceRemoveResumePreviewExpression
  ]);

  const result = await closeResumeDetail({
    cdpClient,
    targetId: 'target-1',
    checkPreviewOpenImpl: async () => true,
    // 合成、真实鼠标、ESC 全失败,只有强制移除后才关掉
    waitPreviewClosedImpl: scriptedWaitClosed([false, false, false, true])
  });

  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'dom_removal');
  assert.equal(calls.mouse.length, 1, 'tried real mouse click before nuking the node');
  assert.equal(calls.keys.length, 2, 'tried ESC (down+up) before nuking the node');
  assert.equal(calls.evaluate.length, 2, 'ran the synthetic-close then the force-remove expression');
});

test('closeResumeDetail throws when even force removal cannot clear the preview', async () => {
  const { cdpClient } = makeCloseResumeCdp([
    { ok: true, previewOpen: true, clicked: false, reason: 'close_button_not_found' },
    { ok: false, reason: 'boss_force_remove_resume_preview_error:boom' }
  ]);

  await assert.rejects(
    closeResumeDetail({
      cdpClient,
      targetId: 'target-1',
      checkPreviewOpenImpl: async () => true,
      waitPreviewClosedImpl: async () => false
    }),
    /boss_close_resume_detail_unverified/
  );
});

test('dismissBlockingOverlays closes whitelisted overlays with a real CDP click and verifies removal', async () => {
  const evaluateCalls = [];
  const mouseClicks = [];
  const safeTarget = {
    key: 'safe-dialog-close:boss-dynamic-dialog-1',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    hit: { matches: true, tagName: 'i' },
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-1', text: '立即下载' }
  };
  const probeResults = [
    { ok: true, target: safeTarget },
    { ok: true, target: safeTarget },
    { ok: true, target: null }
  ];
  const cdpClient = {
    evaluate: async (payload) => {
      evaluateCalls.push(payload);
      return {
        type: 'string',
        value: JSON.stringify(probeResults.shift())
      };
    },
    async dispatchMouseClick(payload) {
      mouseClicks.push(payload);
    }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(result.dismissedCount, 1);
  assert.equal(evaluateCalls.length, 3, 'probe, recheck after mouse movement, then verify removal');
  assert.equal(mouseClicks.length, 1, 'safe overlay is closed through a trusted CDP mouse event');
  assert.equal(mouseClicks[0].x, 1103);
  assert.equal(mouseClicks[0].y, 112);
  assert.equal(result.dismissed[0].method, 'safe-dialog-close');
  assert.match(evaluateCalls[0].expression, /boss-dynamic-dialog|boss-popup__close|ad-banner-close/);
});

test('dismissBlockingOverlays refuses a safe target when the close coordinate is covered', async () => {
  const overlayDiagnostic = {
    reason: 'recognized_dialog_target',
    root: { id: 'boss-dynamic-dialog-covered', className: 'dialog-wrap active' }
  };
  const target = {
    key: 'safe-dialog-close:boss-dynamic-dialog-covered',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    hit: { matches: false, tagName: 'div' },
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-covered', text: '立即下载' },
    overlayDiagnostic
  };
  const probeResults = [
    { ok: true, target },
    { ok: true, target },
    { ok: true, target: null }
  ];
  let clickCount = 0;
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(probeResults.shift())
    }),
    async dispatchMouseClick() { clickCount += 1; }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => {}
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_dismiss_blocking_overlay_target_unhittable');
  assert.equal(clickCount, 0, 'a full-screen shell must not intercept the trusted close click');
  assert.deepEqual(result.overlayDiagnostic, overlayDiagnostic);
});

test('dismissBlockingOverlays waits for a just-closed dialog companion shell to unmount', async () => {
  const companionOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: {
      tagName: 'div', id: '', className: 'boss-layer__wrapper', role: '',
      rect: { x: 0, y: 0, width: 1512, height: 784 }
    }
  };
  const target = {
    key: 'safe-dialog-close:boss-dynamic-dialog-companion',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    hit: { matches: true, tagName: 'i' },
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-companion', text: '立即下载' },
    companionOverlay
  };
  const probeResults = [
    { ok: true, target },
    { ok: true, target },
    { ok: true, target: null, unknownOverlay: companionOverlay, companionShell: true },
    { ok: true, target: null }
  ];
  let clickCount = 0;
  let settleCount = 0;
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(probeResults.shift())
    }),
    async dispatchMouseClick() { clickCount += 1; }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    maxDismissAttempts: 1,
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => { settleCount += 1; }
  });

  assert.equal(result.ok, true);
  assert.equal(result.dismissedCount, 1);
  assert.equal(clickCount, 1);
  assert.equal(settleCount, 2, 'one normal click settle plus one bounded companion-shell settle');
});

test('dismissBlockingOverlays fails immediately when the companion root mutates into an unknown overlay', async () => {
  const companionOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: {
      tagName: 'div', id: '', className: 'boss-layer__wrapper', role: '',
      rect: { x: 0, y: 0, width: 1512, height: 784 },
      textLength: 0
    }
  };
  const mutatedOverlay = {
    ...companionOverlay,
    root: { ...companionOverlay.root, textLength: 8, textMarkers: ['验证'] }
  };
  const target = {
    key: 'safe-dialog-close:boss-dynamic-dialog-mutating-companion',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    hit: { matches: true, tagName: 'i' },
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-mutating-companion', text: '立即下载' },
    companionOverlay
  };
  const probeResults = [
    { ok: true, target },
    { ok: true, target },
    { ok: true, target: null, unknownOverlay: mutatedOverlay },
    { ok: true, target: null }
  ];
  let clickCount = 0;
  let settleCount = 0;
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(probeResults.shift())
    }),
    async dispatchMouseClick() { clickCount += 1; }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    maxDismissAttempts: 1,
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => { settleCount += 1; }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_blocking_overlay_unknown');
  assert.deepEqual(result.unknownOverlay, mutatedOverlay);
  assert.equal(clickCount, 1);
  assert.equal(settleCount, 1, 'mutated unknown overlay receives no companion grace period');
});

test('dismissBlockingOverlays fails closed when the just-closed dialog companion shell persists', async () => {
  const companionOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: {
      tagName: 'div', id: '', className: 'boss-layer__wrapper', role: '',
      rect: { x: 0, y: 0, width: 1512, height: 784 }
    }
  };
  const target = {
    key: 'safe-dialog-close:boss-dynamic-dialog-persistent-companion',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    hit: { matches: true, tagName: 'i' },
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-persistent-companion', text: '立即下载' },
    companionOverlay
  };
  const probeResults = [
    { ok: true, target },
    { ok: true, target },
    { ok: true, target: null, unknownOverlay: companionOverlay, companionShell: true },
    { ok: true, target: null, unknownOverlay: companionOverlay, companionShell: true },
    { ok: true, target: null, unknownOverlay: companionOverlay, companionShell: true }
  ];
  let clickCount = 0;
  let settleCount = 0;
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(probeResults.shift())
    }),
    async dispatchMouseClick() { clickCount += 1; }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => { settleCount += 1; }
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_blocking_overlay_unknown');
  assert.equal(result.dismissedCount, 1);
  assert.equal(clickCount, 1);
  assert.equal(settleCount, 3, 'persistent shell gets one click settle and two bounded rechecks');
});

test('dismissBlockingOverlays does not click stale coordinates when the overlay disappears during mouse movement', async () => {
  const target = {
    key: 'safe-dialog-close:boss-dynamic-dialog-race',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-race', text: '立即下载' }
  };
  const probeResults = [
    { ok: true, target },
    { ok: true, target: null }
  ];
  let clickCount = 0;
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify(probeResults.shift())
    }),
    async dispatchMouseClick() { clickCount += 1; }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => {}
  });

  assert.equal(result.ok, true);
  assert.equal(result.dismissedCount, 0);
  assert.equal(clickCount, 0, 'a vanished overlay must not leave a click aimed at the page underneath');
});

test('dismissBlockingOverlays fails with an unknown overlay fingerprint without clicking', async () => {
  const unknownOverlay = {
    reason: 'unrecognized_visible_dialog',
    root: { id: 'boss-dynamic-dialog-new', className: 'dialog-wrap active' }
  };
  let clickCount = 0;
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({ ok: true, target: null, unknownOverlay })
    }),
    async dispatchMouseClick() { clickCount += 1; }
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => {}
  });

  assert.equal(result.ok, false, 'an unknown blocker must fail the command so ok-only callers stop');
  assert.equal(result.reason, 'boss_blocking_overlay_unknown');
  assert.equal(result.dismissedCount, 0);
  assert.deepEqual(result.unknownOverlay, unknownOverlay);
  assert.equal(clickCount, 0);
});

test('dismissBlockingOverlays fails closed with a DOM fingerprint when the same overlay remains after a real click', async () => {
  const overlayDiagnostic = {
    reason: 'recognized_dialog_target',
    root: { id: 'boss-dynamic-dialog-stuck', className: 'dialog-wrap active' },
    tree: { tagName: 'div', children: [] },
    closeCandidates: [{ tagName: 'i', className: 'boss-popup__close' }],
    images: []
  };
  const target = {
    key: 'safe-dialog-close:boss-dynamic-dialog-stuck',
    x: 1103,
    y: 112,
    method: 'safe-dialog-close',
    hit: { matches: true, tagName: 'i' },
    button: { className: 'boss-popup__close' },
    overlay: { id: 'boss-dynamic-dialog-stuck', text: '立即下载' },
    overlayDiagnostic
  };
  const cdpClient = {
    evaluate: async () => ({
      type: 'string',
      value: JSON.stringify({ ok: true, target })
    }),
    async dispatchMouseClick() {}
  };

  const result = await dismissBlockingOverlays({
    cdpClient,
    targetId: 'target-1',
    maxDismissAttempts: 1,
    humanMouseMoveImpl: async () => {},
    settleDelayImpl: async () => {}
  });

  assert.equal(result.ok, false);
  assert.equal(result.reason, 'boss_dismiss_blocking_overlay_unverified');
  assert.equal(result.dismissedCount, 1);
  assert.deepEqual(result.overlayDiagnostic, overlayDiagnostic);
});

function runBlockingOverlayProbe({
  overlayText,
  overlayId = 'boss-dynamic-dialog-current',
  overlayClassName = 'dialog-wrap active',
  closeButtonClassName = 'boss-popup__close',
  closeButtonTagName = 'I',
  closeButtonAttrs = {},
  nestedHunter = false,
  imageSrc = '',
  inputValue = '',
  includeCloseButton = true,
  additionalUnknownOverlay = false,
  additionalProtectedOverlay = false,
  additionalEmptyBossLayerShell = false,
  emptyBossLayerShellClassName = 'boss-layer__wrapper',
  emptyBossLayerShellAttrs = {},
  closeTargetHittable = true
}) {
  const rect = (x, y, width, height) => ({
    x, y, width, height,
    left: x,
    top: y,
    right: x + width,
    bottom: y + height
  });
  const classNames = (node) => String(node.className || '').split(/\s+/).filter(Boolean);
  const matches = (node, selector) => {
    const value = selector.trim();
    if (!value || value.includes(' ')) return false;
    if (['button', 'a', 'img', 'input', 'i', 'span', 'svg'].includes(value)) {
      return node.tagName.toLowerCase() === value;
    }
    if (value.startsWith('.')) {
      return value.split('.').filter(Boolean).every((className) => classNames(node).includes(className));
    }
    const idPrefix = value.match(/^\[id\^="([^"]+)"\]$/);
    if (idPrefix) return String(node.id || '').startsWith(idPrefix[1]);
    const attrEquals = value.match(/^\[([^=]+)="([^"]+)"\]$/);
    if (attrEquals) return node.getAttribute(attrEquals[1]) === attrEquals[2];
    const attrContains = value.match(/^\[([^*]+)\*="([^"]+)"\]$/);
    if (attrContains) return String(node.getAttribute(attrContains[1]) || '').includes(attrContains[2]);
    return false;
  };
  const matchesAny = (node, selector) => selector.split(',').some((part) => matches(node, part));
  const createNode = ({
    tagName = 'DIV', id = '', className = '', text = '', attrs = {}, bounds = rect(0, 0, 100, 100), value = ''
  } = {}) => {
    const node = {
      tagName,
      id,
      className,
      innerText: text,
      textContent: text,
      value,
      children: [],
      parentElement: null,
      getAttribute: (name) => {
        if (name === 'id') return id;
        // attrs.class lets a test model SVG, where the attribute is a string
        // while the className property is an SVGAnimatedString object.
        if (name === 'class') return attrs.class !== undefined ? attrs.class : className;
        return attrs[name] || '';
      },
      getBoundingClientRect: () => bounds,
      matches: (selector) => matchesAny(node, selector),
      closest(selector) {
        let current = node;
        while (current) {
          if (matchesAny(current, selector)) return current;
          current = current.parentElement;
        }
        return null;
      },
      querySelectorAll(selector) {
        const found = [];
        const visit = (current) => {
          for (const child of current.children) {
            if (matchesAny(child, selector)) found.push(child);
            visit(child);
          }
        };
        visit(node);
        return found;
      },
      querySelector(selector) {
        return node.querySelectorAll(selector)[0] || null;
      },
      contains(candidate) {
        let current = candidate;
        while (current) {
          if (current === node) return true;
          current = current.parentElement;
        }
        return false;
      }
    };
    return node;
  };
  const append = (parent, child) => {
    child.parentElement = parent;
    parent.children.push(child);
    return child;
  };

  const overlay = createNode({
    id: overlayId,
    className: nestedHunter ? 'dialog-wrap active' : overlayClassName,
    text: overlayText,
    bounds: rect(0, 0, 1512, 784)
  });
  const content = nestedHunter
    ? append(overlay, createNode({ className: 'hunter-recall-user-dialog', bounds: rect(500, 100, 520, 600) }))
    : overlay;
  const closeButton = includeCloseButton
    ? append(content, createNode({
      tagName: closeButtonTagName,
      className: closeButtonClassName,
      attrs: closeButtonAttrs,
      bounds: rect(990, 120, 24, 24)
    }))
    : null;
  if (imageSrc) {
    append(content, createNode({
      tagName: 'IMG',
      attrs: { src: imageSrc, alt: '营销活动图' },
      bounds: rect(520, 140, 470, 520)
    }));
  }
  if (inputValue) {
    append(content, createNode({
      tagName: 'INPUT',
      attrs: { type: 'text' },
      value: inputValue,
      bounds: rect(600, 680, 200, 32)
    }));
  }

  const roots = [overlay];
  if (additionalUnknownOverlay) {
    const unknownRoot = createNode({
      id: 'new-campaign-root',
      className: 'campaign-sheet',
      text: '新品活动',
      bounds: rect(320, 80, 720, 620)
    });
    append(unknownRoot, createNode({
      tagName: 'I',
      className: 'campaign-dismiss',
      text: '×',
      bounds: rect(1000, 100, 24, 24)
    }));
    roots.push(unknownRoot);
  }
  if (additionalProtectedOverlay) {
    roots.push(createNode({
      className: 'dialog-wrap active',
      text: '安全验证 请完成验证',
      bounds: rect(360, 100, 680, 560)
    }));
  }
  let emptyBossLayerShell = null;
  if (additionalEmptyBossLayerShell) {
    emptyBossLayerShell = createNode({
      className: emptyBossLayerShellClassName,
      attrs: emptyBossLayerShellAttrs,
      bounds: rect(0, 0, 1512, 784)
    });
    roots.push(emptyBossLayerShell);
  }

  const allNodes = [];
  const collect = (node) => {
    allNodes.push(node);
    node.children.forEach(collect);
  };
  roots.forEach(collect);
  const document = {
    querySelectorAll(selector) {
      if (selector.includes('.c-menu-bottom-ad')) return [];
      return allNodes.filter((node) => matchesAny(node, selector));
    },
    elementFromPoint() {
      return closeTargetHittable ? closeButton : emptyBossLayerShell;
    }
  };
  const window = {
    innerWidth: 1512,
    innerHeight: 784,
    location: { href: 'https://www.zhipin.com/web/chat/recommend' },
    getComputedStyle: (node) => ({
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      position: roots.includes(node) ? 'fixed' : 'static',
      zIndex: roots.includes(node) ? '2000' : 'auto'
    })
  };
  const expression = buildDismissBlockingOverlaysExpression();
  const result = JSON.parse(new Function('window', 'document', `return ${expression};`)(window, document));
  return { result, overlay, content, closeButton };
}

test('dismissBlockingOverlays expression recognizes the current BOSS client-download dialog shape', () => {
  const { result } = runBlockingOverlayProbe({ overlayText: '立即下载' });

  assert.equal(result.ok, true);
  assert.equal(result.target.method, 'safe-dialog-close');
  assert.equal(result.target.overlay.id, 'boss-dynamic-dialog-current');
  assert.equal(result.target.button.className, 'boss-popup__close');
});

test('dismissBlockingOverlays closes the client-download dialog when BOSS also mounts an empty layer shell', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '立即下载',
    additionalEmptyBossLayerShell: true
  });

  assert.equal(result.ok, true);
  assert.equal(result.unknownOverlay, undefined);
  assert.equal(result.target.method, 'safe-dialog-close');
  assert.equal(result.target.overlay.id, 'boss-dynamic-dialog-current');
  assert.equal(result.target.companionOverlay.root.className, 'boss-layer__wrapper');
});

test('dismissBlockingOverlays marks a client-download close target covered by the companion shell as unhittable', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '立即下载',
    additionalEmptyBossLayerShell: true,
    closeTargetHittable: false
  });

  assert.equal(result.target.method, 'safe-dialog-close');
  assert.equal(result.target.hit.matches, false);
  assert.equal(result.target.hit.tagName, 'div');
});

test('dismissBlockingOverlays does not ignore an empty BOSS layer shell just because a protected dialog is also visible', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '立即下载',
    additionalProtectedOverlay: true,
    additionalEmptyBossLayerShell: true
  });

  assert.equal(result.target, null);
  assert.equal(result.unknownOverlay.reason, 'unrecognized_visible_dialog');
  assert.equal(result.unknownOverlay.root.className, 'boss-layer__wrapper');
});

test('dismissBlockingOverlays does not defer a BOSS layer shell with extra class or dialog semantics', () => {
  for (const shell of [
    { className: 'boss-layer__wrapper unrelated-security-gate', attrs: {} },
    { className: 'boss-layer__wrapper', attrs: { role: 'dialog', 'aria-modal': 'true' } }
  ]) {
    const { result } = runBlockingOverlayProbe({
      overlayText: '立即下载',
      additionalEmptyBossLayerShell: true,
      emptyBossLayerShellClassName: shell.className,
      emptyBossLayerShellAttrs: shell.attrs
    });

    assert.equal(result.target, null, `non-companion shell ${shell.className} must win over the safe target`);
    assert.equal(result.unknownOverlay.reason, 'unrecognized_visible_dialog');
  }
});

test('dismissBlockingOverlays expression recognizes the nested image-only BOSS 直猎邦 Pro marketing dialog', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '',
    nestedHunter: true,
    closeButtonClassName: 'iboss-close-hollow recall-close'
  });

  assert.equal(result.ok, true);
  assert.equal(result.target.method, 'safe-dialog-close');
  assert.equal(result.target.overlay.id, 'boss-dynamic-dialog-current');
  assert.match(result.target.button.className, /recall-close/);
  assert.equal(result.target.overlayDiagnostic.reason, 'recognized_dialog_target');
  assert.match(result.target.overlayDiagnostic.root.className, /dialog-wrap/);
});

// 直猎邦 Pro 弹层的文案高频命中 risk 词表(开通/会员/牛人权益):精确 class 命中
// hunter-recall-user-dialog 必须赢过 protected 文本短路,否则带文案变体会被静默放过。
test('dismissBlockingOverlays expression still closes the hunter-recall dialog when its copy contains upsell risk words', () => {
  for (const overlayText of ['开通直猎邦Pro会员，立享极速联系', '牛人权益升级 立即开通']) {
    const { result } = runBlockingOverlayProbe({
      overlayText,
      nestedHunter: true,
      closeButtonClassName: 'iboss-close-hollow recall-close'
    });

    assert.equal(result.ok, true);
    assert.ok(result.target, `hunter-recall dialog with copy "${overlayText}" must stay dismissible`);
    assert.equal(result.target.method, 'safe-dialog-close');
    assert.match(result.target.button.className, /recall-close/);
    assert.equal(result.unknownOverlay, undefined);
  }
});

// hunter-recall 白名单只允许覆盖营销词;登录/验证码/安全验证/授权/简历同意等
// 硬风险词无论在什么壳里都必须恒保护,绝不自动关闭。
test('dismissBlockingOverlays expression never closes hard-risk dialogs even inside the hunter-recall shell', () => {
  for (const overlayText of ['安全验证:请输入验证码', '对方想发送附件简历,是否同意接收', '请扫码登录后继续']) {
    const { result } = runBlockingOverlayProbe({
      overlayText,
      nestedHunter: true,
      closeButtonClassName: 'iboss-close-hollow recall-close'
    });

    assert.equal(result.target, null, `hard-risk copy "${overlayText}" must never be auto-closed`);
    assert.equal(result.unknownOverlay, undefined, 'hard-risk dialogs stay owned by dedicated probes');
  }
});

test('dismissBlockingOverlays expression never closes quota or purchase dialogs inside the hunter-recall shell', () => {
  for (const overlayText of ['配额不足，请购买额度', '确认购买并充值', '打招呼权益不足']) {
    const { result } = runBlockingOverlayProbe({
      overlayText,
      nestedHunter: true,
      closeButtonClassName: 'iboss-close-hollow recall-close'
    });

    assert.equal(result.target, null, `protected business copy "${overlayText}" must never be auto-closed`);
    assert.equal(result.unknownOverlay, undefined, 'protected business dialogs stay owned by dedicated probes');
  }
});

// 真实 DOM 里 SVG 元素的 className 是 SVGAnimatedString 对象而非字符串:
// 关闭键识别必须走 class 属性,否则纯 svg 关闭图标会被漏识别成 close_not_found。
test('dismissBlockingOverlays expression recognizes an svg-only close control via the class attribute', () => {
  const svgAnimatedString = { baseVal: 'iboss-close-hollow recall-close', toString() { return '[object SVGAnimatedString]'; } };
  const { result } = runBlockingOverlayProbe({
    overlayText: '',
    nestedHunter: true,
    closeButtonTagName: 'SVG',
    closeButtonClassName: svgAnimatedString,
    closeButtonAttrs: { class: 'iboss-close-hollow recall-close' }
  });

  assert.equal(result.ok, true);
  assert.ok(result.target, 'svg close control must be recognized through getAttribute("class")');
  assert.equal(result.target.method, 'safe-dialog-close');
  assert.match(result.target.button.className, /recall-close/);
});

test('dismissBlockingOverlays expression keeps protecting business dialogs with risk words outside the hunter-recall shell', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '开通会员 购买权益 立即充值'
  });

  assert.equal(result.target, null, 'risk copy without the exact marketing shell stays protected');
  assert.equal(result.unknownOverlay, undefined);
});

test('dismissBlockingOverlays expression records a sanitized DOM fingerprint for an unknown dialog', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '新品活动 联系 13800138000 user@example.com',
    overlayId: 'candidate-ZhangSan',
    overlayClassName: 'dialog-wrap active 张三 phone-138-0013-8000',
    closeButtonClassName: 'icon-close',
    imageSrc: 'https://img.bosszhipin.com/avatar/20260701/123456789012.png?token=secret',
    inputValue: 'private-input-value'
  });

  assert.equal(result.ok, true);
  assert.equal(result.target, null);
  assert.equal(result.unknownOverlay.reason, 'unrecognized_visible_dialog');
  assert.ok(result.unknownOverlay.root.id, 'redacted id keeps a stable structural fingerprint');
  assert.match(result.unknownOverlay.root.className, /dialog-wrap/);
  assert.match(result.unknownOverlay.closeCandidates[0].className, /icon-close/);
  assert.equal(
    result.unknownOverlay.images[0].src,
    'https://img.bosszhipin.com/avatar/[number]/[number].png',
    'digit runs in image pathnames may embed user ids and must be redacted'
  );
  const serialized = JSON.stringify(result.unknownOverlay);
  assert.doesNotMatch(serialized, /13800138000|138-0013-8000|user@example\.com|token=secret|private-input-value|ZhangSan|张三|123456789012/);
});

test('dismissBlockingOverlays expression reports a recognized safe dialog when its close control is missing', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '立即下载',
    includeCloseButton: false
  });

  assert.equal(result.target, null);
  assert.equal(result.unknownOverlay.reason, 'recognized_dialog_close_not_found');
});

test('dismissBlockingOverlays expression discovers an unknown fixed dialog with a new wrapper', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '新品活动',
    overlayId: 'campaign-root',
    overlayClassName: 'campaign-sheet',
    closeButtonClassName: 'campaign-dismiss'
  });

  assert.equal(result.target, null);
  assert.equal(result.unknownOverlay.reason, 'unrecognized_visible_dialog');
  assert.ok(result.unknownOverlay.root.id);
  assert.equal(result.unknownOverlay.closeCandidates.length, 1);
});

test('dismissBlockingOverlays expression reports unknown overlays before returning any safe click target', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '立即下载',
    additionalUnknownOverlay: true
  });

  assert.equal(result.target, null, 'unknown blocker must prevent a click on another safe dialog');
  assert.equal(result.unknownOverlay.reason, 'unrecognized_visible_dialog');
});

test('dismissBlockingOverlays still reports a standalone empty BOSS layer shell as unknown', () => {
  const { result } = runBlockingOverlayProbe({
    overlayText: '',
    overlayId: '',
    overlayClassName: 'boss-layer__wrapper',
    includeCloseButton: false
  });

  assert.equal(result.target, null);
  assert.equal(result.unknownOverlay.reason, 'unrecognized_visible_dialog');
  assert.equal(result.unknownOverlay.root.className, 'boss-layer__wrapper');
});

test('dismissBlockingOverlays expression protects login safety and consent dialogs', () => {
  const expression = buildDismissBlockingOverlaysExpression();
  const { result: protectedResult } = runBlockingOverlayProbe({ overlayText: '安全验证 请完成验证 关闭' });
  const { result: genericDialogResult } = runBlockingOverlayProbe({ overlayText: '提示 取消 关闭' });
  const { result: genericImageDialogResult } = runBlockingOverlayProbe({ overlayText: '' });

  assert.match(expression, /BOSS直聘\\s\*\(Mac\|Windows\)\?/);
  assert.match(expression, /立即下载/);
  assert.match(expression, /安全验证/);
  assert.match(expression, /对方想发送附件简历/);
  assert.match(expression, /是否同意/);
  assert.match(expression, /配额/);
  assert.match(expression, /权益不足/);
  assert.match(expression, /hasRiskOrBusinessText/);
  assert.equal(protectedResult.target, null, 'risk verification dialogs must never be auto-closed');
  assert.equal(protectedResult.unknownOverlay, undefined, 'known protected dialogs are handled by dedicated probes');
  assert.equal(genericDialogResult.target, null, 'generic close/cancel copy is not sufficient to whitelist a business dialog');
  assert.equal(genericDialogResult.unknownOverlay.reason, 'unrecognized_visible_dialog');
  assert.equal(genericImageDialogResult.target, null, 'only the exact image-marketing wrapper is safe without text');
  assert.equal(genericImageDialogResult.unknownOverlay.reason, 'unrecognized_visible_dialog');
});

// closeRecommendPopup 用一个 stateful 假 cdpClient：detail 状态由测试驱动，
// 验证四招（close 按钮 → ESC → 再 close 按钮 → ESC 连击）按顺序生效，每一步关上后立刻短路。
function makeClosePopupCdp({ closeOnAttempt }) {
  // closeOnAttempt: 1=第一次 click 后关闭，2=ESC 后关闭，3=第二次 click 后关闭，
  // 4=ESC 连击的第二下才关闭(叠层被第一下吃掉)，0=永远关不上
  let popupOpen = true;
  let clickCount = 0;
  let escCount = 0;
  const calls = [];
  return {
    calls,
    isOpen: () => popupOpen,
    cdpClient: {
      evaluate: async (payload) => {
        calls.push({ type: 'evaluate', expression: payload.expression });
        const expr = payload.expression || '';
        if (expr.includes('.resume-detail-wrap') && !expr.includes('.boss-popup__close')) {
          // checkResumeDetailOpen
          return { type: 'string', value: JSON.stringify({ open: popupOpen }) };
        }
        if (expr.includes('.boss-popup__close')) {
          // tryClickPopupClose
          if (!popupOpen) return { type: 'string', value: JSON.stringify({ ok: false, reason: 'no_popup' }) };
          return { type: 'string', value: JSON.stringify({ ok: true, x: 800, y: 100 }) };
        }
        return { type: 'string', value: JSON.stringify({}) };
      },
      dispatchMouseClick: async (opts) => {
        calls.push({ type: 'click', x: opts.x, y: opts.y });
        clickCount += 1;
        if (clickCount === 1 && closeOnAttempt === 1) popupOpen = false;
        if (clickCount === 2 && closeOnAttempt === 3) popupOpen = false;
      },
      dispatchKeyDown: async (opts) => {
        calls.push({ type: 'key', kind: opts.type, key: opts.key });
        if (opts.type === 'rawKeyDown' && opts.key === 'Escape') {
          escCount += 1;
          if (escCount === 1 && closeOnAttempt === 2) popupOpen = false;
          // 第 2 招发 1 次 ESC,第 4 招连击两次:escCount===3 即连击的第二下。
          if (escCount === 3 && closeOnAttempt === 4) popupOpen = false;
        }
      }
    }
  };
}

function fastCloseOptions(fixture) {
  return {
    waitResumeDetailClosedImpl: async () => !fixture.isOpen(),
    escComboPauseMs: 0
  };
}

test('buildRecommendPopupCloseTargetExpression supports inline recommend detail and similar-section close buttons', () => {
  const expression = buildRecommendPopupCloseTargetExpression();
  assert.match(expression, /resume-detail-wrap/);
  assert.match(expression, /similar-candidate/);
  assert.match(expression, /icon-close/);
  assert.match(expression, /iboss-close/);
  assert.match(expression, /\[class\*="close"\]/);
  assert.match(expression, /isNearRecommendDetail/);
  // 落点命中校验 + 空壳判别诊断字段(纯诊断,不参与关闭判定)。
  assert.match(expression, /elementFromPoint/);
  assert.match(expression, /detailState/);
  assert.match(expression, /resumeIframeVisible/);
});

test('buildRecommendPopupCloseTargetExpression ignores an offscreen stale close button and selects the hittable dialog close', () => {
  const makeCloseNode = ({ className, rect }) => {
    const node = createFakeNode({ className, rect });
    node.id = '';
    node.isConnected = true;
    node.contains = (candidate) => candidate === node;
    node._style = {
      display: 'block',
      visibility: 'visible',
      opacity: '1',
      pointerEvents: 'auto'
    };
    return node;
  };
  const staleClose = makeCloseNode({
    className: 'close iboss-close',
    rect: { x: 1248, y: -375, width: 16, height: 26 }
  });
  const dialogClose = makeCloseNode({
    className: 'close-btn',
    rect: { x: 1206, y: 6, width: 24, height: 24 }
  });
  const shell = createFakeNode({
    className: 'boss-popup__wrapper boss-dialog__wrapper recommendV2',
    rect: { x: 108, y: 0, width: 1128, height: 744 },
    querySelectorAllMap: {
      '.boss-popup__close,.boss-dialog__close,.boss-modal__close,.icon-close,.iboss-close,.close-btn,[ka="dialog_close"],[aria-label*="关闭"],[title*="关闭"],[class*="close"]': [staleClose, dialogClose]
    }
  });
  shell.isConnected = true;
  shell._style = { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' };
  const detailWrap = createFakeNode({
    className: 'resume-detail-wrap',
    rect: { x: 108, y: 0, width: 778, height: 744 },
    querySelectorAllMap: {
      '.boss-popup__close,.boss-dialog__close,.boss-modal__close,.icon-close,.iboss-close,.close-btn,[ka="dialog_close"],[aria-label*="关闭"],[title*="关闭"],[class*="close"]': [staleClose]
    }
  });
  detailWrap.isConnected = true;
  detailWrap._style = { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' };
  detailWrap.parentElement = shell;
  detailWrap.closest = () => shell;
  staleClose.parentElement = detailWrap;
  dialogClose.parentElement = shell;

  const closeSelector = '.boss-popup__close,.boss-dialog__close,.boss-modal__close,.icon-close,.iboss-close,.close-btn,[ka="dialog_close"],[aria-label*="关闭"],[title*="关闭"],[class*="close"]';
  const recDoc = {
    defaultView: {
      innerWidth: 1344,
      innerHeight: 744,
      getComputedStyle(node) {
        return node._style || { display: 'block', visibility: 'visible', opacity: '1', pointerEvents: 'auto' };
      }
    },
    querySelector(selector) {
      if (selector === '.resume-detail-wrap') return detailWrap;
      return null;
    },
    querySelectorAll(selector) {
      if (selector === closeSelector) return [staleClose, dialogClose];
      if (selector === '.boss-popup__wrapper, .boss-dialog__wrapper, .dialog-wrap.active') return [shell];
      return [];
    },
    elementFromPoint(x, y) {
      if (x >= 1206 && x <= 1230 && y >= 6 && y <= 30) return dialogClose;
      return null;
    }
  };
  const recFrame = createFakeNode({ rect: { x: 168, y: 40, width: 1344, height: 744 } });
  recFrame.contentDocument = recDoc;
  const document = {
    querySelector() { return recFrame; },
    elementFromPoint(x, y) {
      if (x >= 1374 && x <= 1398 && y >= 46 && y <= 70) return recFrame;
      return null;
    }
  };

  const raw = vm.runInNewContext(buildRecommendPopupCloseTargetExpression(), { document, JSON });
  const result = JSON.parse(raw);

  assert.equal(result.ok, true);
  assert.equal(result.button.className, 'close-btn');
  assert.equal(result.button.rect.top, 6);
  assert.equal(result.hit.matches, true);
});

test('closeRecommendPopup short-circuits when detail is already closed', async () => {
  const cdpClient = {
    evaluate: async () => ({ type: 'string', value: JSON.stringify({ open: false }) }),
    dispatchMouseClick: async () => { throw new Error('should not be called'); },
    dispatchKeyDown: async () => { throw new Error('should not be called'); }
  };
  const result = await closeRecommendPopup({ cdpClient, targetId: 'target-1' });
  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.alreadyClosed, true);
});

test('closeRecommendPopup closes via close-button on first attempt', async () => {
  const fixture = makeClosePopupCdp({ closeOnAttempt: 1 });
  const result = await closeRecommendPopup({ cdpClient: fixture.cdpClient, targetId: 'target-1' });
  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'close-button');
  assert.equal(result.attempts, 1);
  // 不应触发 ESC fallback
  const escCall = fixture.calls.find((c) => c.type === 'key' && c.key === 'Escape');
  assert.equal(escCall, undefined);
});

test('closeRecommendPopup rechecks state before ESC when the popup disappears during target reprobe', async () => {
  let popupOpen = true;
  let closeProbeCount = 0;
  const keys = [];
  const cdpClient = {
    evaluate: async ({ expression }) => {
      if (expression.includes('.resume-detail-wrap') && !expression.includes('.boss-popup__close')) {
        return { type: 'string', value: JSON.stringify({ open: popupOpen }) };
      }
      if (expression.includes('.boss-popup__close')) {
        closeProbeCount += 1;
        if (closeProbeCount === 1) {
          return {
            type: 'string',
            value: JSON.stringify({
              ok: true,
              x: 1416,
              y: -322,
              hit: { matches: false, topTag: '', topClass: '', innerTag: '', innerClass: '' }
            })
          };
        }
        popupOpen = false;
        return { type: 'string', value: JSON.stringify({ ok: false, reason: 'no_popup' }) };
      }
      return { type: 'string', value: JSON.stringify({}) };
    },
    dispatchMouseClick: async () => { throw new Error('must not click an unhittable target'); },
    dispatchKeyDown: async (payload) => { keys.push(payload); }
  };

  const result = await closeRecommendPopup({
    cdpClient,
    targetId: 'target-1',
    waitResumeDetailClosedImpl: async () => !popupOpen,
    escComboPauseMs: 0
  });

  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'state-recheck');
  assert.equal(result.attempts, 1);
  assert.deepEqual(keys, [], 'ESC must not leak onto the normal recommend page after the popup is already gone');
});

test('closeRecommendPopup falls back to ESC when first click misses', async () => {
  const fixture = makeClosePopupCdp({ closeOnAttempt: 2 });
  const startedAt = Date.now();
  const result = await closeRecommendPopup({
    cdpClient: fixture.cdpClient,
    targetId: 'target-1',
    ...fastCloseOptions(fixture)
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'esc');
  assert.equal(result.attempts, 2);
  // 应触发 ESC keyDown + keyUp
  const keyCalls = fixture.calls.filter((c) => c.type === 'key');
  assert.equal(keyCalls.length, 2);
  assert.equal(keyCalls[0].kind, 'rawKeyDown');
  assert.equal(keyCalls[1].kind, 'keyUp');
  assert.ok(elapsedMs < 500, `ESC fallback unit test should not wait for production close timeout, took ${elapsedMs}ms`);
});

test('closeRecommendPopup retries close-button after ESC also fails', async () => {
  const fixture = makeClosePopupCdp({ closeOnAttempt: 3 });
  const startedAt = Date.now();
  const result = await closeRecommendPopup({
    cdpClient: fixture.cdpClient,
    targetId: 'target-1',
    ...fastCloseOptions(fixture)
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'close-button-retry');
  assert.equal(result.attempts, 3);
  assert.ok(elapsedMs < 500, `retry unit test should not wait for production close timeouts, took ${elapsedMs}ms`);
});

test('closeRecommendPopup escalates to double-ESC when stacked overlays eat the first ESC', async () => {
  const fixture = makeClosePopupCdp({ closeOnAttempt: 4 });
  const result = await closeRecommendPopup({
    cdpClient: fixture.cdpClient,
    targetId: 'target-1',
    ...fastCloseOptions(fixture)
  });
  assert.equal(result.ok, true);
  assert.equal(result.closed, true);
  assert.equal(result.method, 'esc-double');
  assert.equal(result.attempts, 4);
  // 第 2 招 1 次 ESC + 第 4 招连击 2 次 = 3 次 rawKeyDown。
  const escDowns = fixture.calls.filter((c) => c.type === 'key' && c.kind === 'rawKeyDown');
  assert.equal(escDowns.length, 3);
  // 逐招诊断:前三招 closedAfter=false,连击招 true。
  assert.deepEqual(result.diagnostics.map((d) => d.tactic), ['close-button', 'esc', 'close-button-retry', 'esc-double']);
  assert.deepEqual(result.diagnostics.map((d) => d.closedAfter), [false, false, false, true]);
});

test('closeRecommendPopup returns closed=false with per-tactic diagnostics when all attempts fail', async () => {
  const fixture = makeClosePopupCdp({ closeOnAttempt: 0 });
  const startedAt = Date.now();
  const result = await closeRecommendPopup({
    cdpClient: fixture.cdpClient,
    targetId: 'target-1',
    ...fastCloseOptions(fixture)
  });
  const elapsedMs = Date.now() - startedAt;
  assert.equal(result.ok, false);
  assert.equal(result.closed, false);
  assert.equal(result.attempts, 4);
  assert.ok(result.reason);
  // (a)/(b) 判别字段:两次按钮点击都点出去了 → 关闭键找得到,是"点了没关掉"。
  assert.equal(result.closeButtonFound, true);
  assert.equal(result.diagnostics.length, 4);
  assert.ok(result.diagnostics.every((d) => d.closedAfter === false));
  assert.ok(elapsedMs < 500, `failure unit test should not wait for production close timeouts, took ${elapsedMs}ms`);
});

test('tryClickPopupClose reprobes for fresh coordinates when the hit-test misses the close button', async () => {
  // 第一次探测:落点被 mask 盖住(hit.matches=false);重探后拿到新坐标且命中。
  let probeCount = 0;
  const clicks = [];
  const cdpClient = {
    evaluate: async () => {
      probeCount += 1;
      if (probeCount === 1) {
        return {
          type: 'string',
          value: JSON.stringify({
            ok: true,
            x: 800,
            y: 100,
            source: 'scoped',
            button: { text: '', className: 'close-btn', ka: '', rect: { left: 780, top: 90, width: 40, height: 20 } },
            hit: { matches: false, topTag: 'DIV', topClass: 'boss-mask', innerTag: '', innerClass: '' }
          })
        };
      }
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          x: 812,
          y: 108,
          source: 'scoped',
          button: { text: '', className: 'close-btn', ka: '', rect: { left: 792, top: 98, width: 40, height: 20 } },
          hit: { matches: true, topTag: 'IFRAME', topClass: '', innerTag: 'I', innerClass: 'close-btn' }
        })
      };
    },
    dispatchMouseClick: async (opts) => { clicks.push({ x: opts.x, y: opts.y }); }
  };

  const result = await tryClickPopupClose({ cdpClient, targetId: 'target-1' });

  assert.equal(result.clicked, true);
  assert.equal(result.reprobed, true);
  assert.equal(probeCount, 2);
  // 必须用重探后的新坐标点击,而不是被遮挡的旧坐标。
  assert.deepEqual(clicks, [{ x: 812, y: 108 }]);
  assert.equal(result.hit.matches, true);
  // 第一次的未命中信息保留进诊断,供区分瞬时 mask 与持续遮挡。
  assert.equal(result.firstHit.matches, false);
  assert.equal(result.firstHit.topClass, 'boss-mask');
});

test('tryClickPopupClose refuses to click when the reprobed target is still not hittable', async () => {
  let probeCount = 0;
  const clicks = [];
  const cdpClient = {
    evaluate: async () => {
      probeCount += 1;
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          x: 1416,
          y: -322,
          source: 'scoped',
          button: { text: '', className: 'close iboss-close', ka: '', rect: { left: 1248, top: -375, width: 16, height: 26 } },
          hit: { matches: false, topTag: '', topClass: '', innerTag: '', innerClass: '' }
        })
      };
    },
    dispatchMouseClick: async (opts) => { clicks.push(opts); }
  };

  const result = await tryClickPopupClose({ cdpClient, targetId: 'target-1' });

  assert.equal(probeCount, 2);
  assert.equal(result.clicked, false);
  assert.equal(result.reason, 'boss_recommend_popup_close_target_unhittable');
  assert.deepEqual(clicks, []);
});

test('inspectResumeConsentState detects pending consent from notice bar', async () => {
  const acceptLink = createFakeNode({
    tagName: 'A',
    className: 'btn',
    textContent: '同意',
    attributes: {}
  });
  const noticeBar = createFakeNode({
    className: 'notice-list notice-blue-list',
    textContent: '对方想发送附件简历给您，您是否同意 拒绝 同意',
    querySelectorMap: {
      'a.btn': acceptLink
    }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorMap: {
      '.notice-list': noticeBar
    },
    querySelectorAllMap: {
      '.message-card-wrap.boss-green': []
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message': threadPane
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectResumeConsentState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.consentPending, true);
  assert.equal(result.source, 'notice_bar');
});

test('inspectResumeConsentState returns false when no consent card is present', async () => {
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorMap: {
      '.notice-list': null
    },
    querySelectorAllMap: {
      '.message-card-wrap.boss-green': []
    }
  });
  const document = createFakeDocument({
    querySelectorMap: {
      '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message': threadPane
    }
  });
  const cdpClient = createVmCdpClient({ document });

  const result = await inspectResumeConsentState({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.consentPending, false);
  assert.equal(result.source, null);
});

test('acceptResumeConsent clicks accept and polls for attachment', async () => withImmediateTimers(async () => {
  let callCount = 0;
  const cdpClient = {
    evaluate: async (payload) => {
      if (payload.expression === 'window.location.href') {
        return { type: 'string', value: 'https://www.zhipin.com/web/chat/index' };
      }
      callCount += 1;
      if (callCount === 1) {
        return {
          type: 'string',
          value: JSON.stringify({
            ok: true,
            found: true,
            source: 'notice_bar',
            x: 948,
            y: 553
          })
        };
      }
      return {
        type: 'string',
        value: JSON.stringify({
          ok: true,
          present: true,
          buttonEnabled: true,
          fileName: '陶洪简历.pdf'
        })
      };
    },
    dispatchMouseClick: async () => {}
  };

  const result = await acceptResumeConsent({
    cdpClient,
    targetId: 'target-1'
  });

  assert.equal(result.ok, true);
  assert.equal(result.accepted, true);
  assert.equal(result.source, 'notice_bar');
  assert.equal(result.attachmentAppeared, true);
}));

function createVmCdpClient({ document, window = {} }) {
  return {
    evaluate: async (payload) => {
      const context = vm.createContext({
        window: {
          location: {
            href: 'https://www.zhipin.com/web/chat/index',
            origin: 'https://www.zhipin.com',
            protocol: 'https:',
            hostname: 'www.zhipin.com',
            pathname: '/web/chat/index'
          },
          ...window
        },
        document,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        Set,
        Map,
        decodeURIComponent,
        encodeURIComponent
      });
      return {
        type: 'string',
        value: vm.runInContext(payload.expression, context)
      };
    }
  };
}

function createResumePreviewDownloadCdpClient({ iframeDocument, fetchImpl, onSleep }) {
  let previewOpen = false;
  const button = createFakeNode({
    tagName: 'BUTTON',
    className: 'card-btn',
    textContent: '点击预览附件简历'
  });
  button.click = () => {
    previewOpen = true;
  };
  const fileNameNode = createFakeNode({
    className: 'message-card-top-title-wrap',
    textContent: '候选人简历.pdf'
  });
  const card = createFakeNode({
    className: 'message-card-wrap',
    textContent: '候选人简历.pdf 点击预览附件简历',
    querySelectorMap: {
      '.card-btn, .message-card-buttons .card-btn': button,
      '.message-card-top-title-wrap, .message-card-top-content, .message-card-top-wrap': fileNameNode
    }
  });
  const threadPane = createFakeNode({
    className: 'chat-conversation',
    querySelectorAllMap: {
      '.message-card-wrap, .message-item .message-card-wrap': [card]
    }
  });
  const iframe = {
    className: 'attachment-box attachment-iframe',
    dataset: {},
    getAttribute(name) {
      if (name === 'src') {
        return 'https://www.zhipin.com/wflow/zpgeek/download/preview4boss?url='
          + encodeURIComponent('https://www.zhipin.com/wflow/zpgeek/download/file/resume.pdf');
      }
      return null;
    },
    get contentDocument() {
      return iframeDocument;
    },
    get contentWindow() {
      return { document: iframeDocument };
    }
  };
  const document = {
    querySelector(selector) {
      if (selector === '.chat-conversation, .conversation-box, .chat-message-list, .conversation-message') {
        return threadPane;
      }
      if (selector === 'iframe.attachment-box.attachment-iframe, iframe[src*="preview4boss"], iframe[src*="pdf-viewer-b"]') {
        return previewOpen ? iframe : null;
      }
      return null;
    }
  };

  return createAsyncVmCdpClient({ document, fetchImpl, onSleep });
}


function withChatPageUrlEvaluate(evaluateImpl, chatUrl = 'https://www.zhipin.com/web/chat/index') {
  return async (payload = {}) => {
    if (payload.expression === 'window.location.href') {
      return { type: 'string', value: chatUrl };
    }
    return evaluateImpl(payload);
  };
}

function createAsyncVmCdpClient({ document, window = {}, fetchImpl, onSleep }) {
  return {
    evaluate: async (payload) => {
      let fakeNow = 0;
      class FakeDate extends Date {
        static now() {
          return fakeNow;
        }
      }
      const context = vm.createContext({
        window: {
          location: {
            href: 'https://www.zhipin.com/web/chat/index',
            origin: 'https://www.zhipin.com',
            protocol: 'https:',
            hostname: 'www.zhipin.com',
            pathname: '/web/chat/index'
          },
          ...window
        },
        document,
        JSON,
        Array,
        Object,
        String,
        Number,
        Boolean,
        RegExp,
        Set,
        Map,
        Promise,
        URL,
        Uint8Array,
        Date: FakeDate,
        decodeURIComponent,
        encodeURIComponent,
        fetch: fetchImpl,
        btoa(value) {
          return Buffer.from(value, 'binary').toString('base64');
        },
        setTimeout(fn, ms = 0) {
          if (typeof onSleep === 'function') {
            onSleep();
          }
          fakeNow += Number(ms) || 0;
          fn();
          return 1;
        },
        clearTimeout() {}
      });
      return {
        type: 'string',
        value: await vm.runInContext(payload.expression, context)
      };
    }
  };
}

function createFetchResponse({ bodyText = '', status = 200, headers = {} } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get(name) {
        return headers[String(name || '').toLowerCase()] || null;
      }
    },
    async arrayBuffer() {
      return Uint8Array.from(Buffer.from(bodyText)).buffer;
    }
  };
}

function createFakeDocument({ querySelectorMap = {}, querySelectorAllMap = {} } = {}) {
  return {
    title: 'BOSS直聘',
    body: {
      innerText: ''
    },
    querySelector(selector) {
      return querySelectorMap[selector] || null;
    },
    querySelectorAll(selector) {
      return querySelectorAllMap[selector] || [];
    }
  };
}

function createFakeNode({
  tagName = 'DIV',
  textContent = '',
  innerText,
  className = '',
  attributes = {},
  dataset = {},
  disabled = false,
  offsetWidth = 100,
  offsetHeight = 30,
  rect = null,
  querySelectorMap = {},
  querySelectorAllMap = {}
} = {}) {
  return {
    tagName,
    textContent,
    innerText: innerText === undefined ? textContent : innerText,
    className,
    dataset,
    disabled,
    offsetWidth,
    offsetHeight,
    clicked: false,
    click() {
      this.clicked = true;
      this.className = `${this.className} active`.trim();
    },
    getAttribute(name) {
      return Object.prototype.hasOwnProperty.call(attributes, name) ? attributes[name] : null;
    },
    getAttributeNames() {
      return Object.keys(attributes);
    },
    getBoundingClientRect() {
      const resolved = rect || { x: 0, y: 0, width: offsetWidth, height: offsetHeight };
      const x = Number(resolved.x ?? resolved.left ?? 0);
      const y = Number(resolved.y ?? resolved.top ?? 0);
      const width = Number(resolved.width ?? offsetWidth);
      const height = Number(resolved.height ?? offsetHeight);
      return { x, y, left: x, top: y, width, height, right: x + width, bottom: y + height };
    },
    querySelector(selector) {
      return querySelectorMap[selector] || null;
    },
    querySelectorAll(selector) {
      return querySelectorAllMap[selector] || [];
    },
    classList: {
      contains(name) {
        return className.split(/\s+/).includes(name);
      }
    }
  };
}

// markCandidateUnfit 测试 helper：宿主 cdpClient 用一组 evaluate 队列 + click recorder
// 模拟 BOSS 浏览器侧；测试通过队列项控制每次 evaluateJson 的返回值。
function makeUnfitCdpClient({ evalReturns = [], evaluateThrows = false } = {}) {
  const calls = [];
  const evalQueue = evalReturns.slice();
  return {
    calls,
    evaluate: async (payload) => {
      calls.push({ type: 'evaluate', payload });
      if (evaluateThrows) throw new Error('evaluate_failed');
      const next = evalQueue.shift();
      const value = next === undefined
        ? JSON.stringify({ ok: false, reason: 'no_more_eval_returns' })
        : JSON.stringify(next);
      return { type: 'string', value };
    },
    dispatchMouseClick: async (payload) => {
      calls.push({ type: 'click', payload });
    },
    sendCommand: async (payload) => {
      calls.push({ type: 'send', payload });
      return null;
    }
  };
}

test('markCandidateUnfit recommend_detail: locates .btn-quxiao in iframe, dispatches click, returns ok', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = makeUnfitCdpClient({
      evalReturns: [
        // first evaluateJson: locate .btn-quxiao
        { ok: true, matchedSelector: '.btn-quxiao', x: 540, y: 720 },
        // second evaluateJson: checkResumeDetailOpen 验证 popup 已关闭
        { open: false }
      ]
    });

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'recommend_detail'
    });

    assert.equal(result.ok, true);
    assert.equal(result.clicked, true);
    assert.equal(result.context, 'recommend_detail');
    assert.equal(result.matchedSelector, '.btn-quxiao');
    assert.equal(result.verified, true);

    // 调用顺序：evaluate(locate) -> click -> evaluate(verify)
    assert.equal(cdpClient.calls.length, 3);
    assert.equal(cdpClient.calls[0].type, 'evaluate');
    assert.match(cdpClient.calls[0].payload.expression, /recommendFrame/);
    assert.match(cdpClient.calls[0].payload.expression, /\.btn-quxiao/);
    assert.equal(cdpClient.calls[1].type, 'click');
    assert.equal(cdpClient.calls[1].payload.x, 540);
    assert.equal(cdpClient.calls[1].payload.y, 720);
    assert.equal(cdpClient.calls[2].type, 'evaluate');
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

// Case A：主选择器 .toolbar-box .not-fit-wrap .operate-btn 命中
test('markCandidateUnfit chat_dialog (case A): primary .toolbar-box .not-fit-wrap .operate-btn hit dispatches click', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = makeUnfitCdpClient({
      evalReturns: [
        // chat_dialog 模式只跑一个 evaluate（不验证 popup 关闭）
        {
          ok: true,
          matchedSelector: '.toolbar-box .not-fit-wrap .operate-btn',
          x: 1361,
          y: 592
        }
      ]
    });

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'chat_dialog'
    });

    assert.equal(result.ok, true);
    assert.equal(result.clicked, true);
    assert.equal(result.context, 'chat_dialog');
    assert.equal(result.verified, null);
    assert.equal(result.matchedSelector, '.toolbar-box .not-fit-wrap .operate-btn');

    // chat_dialog 模式应走 buildChatDialogUnfitButtonExpression（含新 selector + visibility 校验）
    assert.equal(cdpClient.calls.length, 3);
    assert.equal(cdpClient.calls[0].type, 'evaluate');
    const expr = cdpClient.calls[0].payload.expression;
    assert.match(expr, /\.toolbar-box \.not-fit-wrap \.operate-btn/);
    assert.match(expr, /\.not-fit-wrap \.operate-btn/);
    assert.match(expr, /\.not-fit-wrap/);
    // 必须含 visibility 校验（offsetWidth + getBoundingClientRect 双校验）
    assert.match(expr, /offsetWidth/);
    assert.match(expr, /offsetHeight/);
    assert.match(expr, /getBoundingClientRect/);
    // 不应在 iframe 里查（chat 是 main document）
    assert.doesNotMatch(expr, /recommendFrame/);
    assert.equal(cdpClient.calls[1].type, 'send');
    assert.equal(cdpClient.calls[1].payload.method, 'Input.dispatchMouseEvent');
    assert.equal(cdpClient.calls[2].type, 'click');
    assert.equal(cdpClient.calls[2].payload.x, 1361);
    assert.equal(cdpClient.calls[2].payload.y, 592);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

// Case B：第一个 selector miss，第二个 .not-fit-wrap .operate-btn 命中
test('markCandidateUnfit chat_dialog (case B): falls back to .not-fit-wrap .operate-btn when primary misses', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    // 这个 case 由浏览器侧 expression 完成 selector 链遍历，evaluateJson
    // 收到的就是次选 selector 命中的最终结果 —— 我们只需断言：当返回的
    // matchedSelector 是 .not-fit-wrap .operate-btn 时，仍能走到 click。
    const cdpClient = makeUnfitCdpClient({
      evalReturns: [
        {
          ok: true,
          matchedSelector: '.not-fit-wrap .operate-btn',
          x: 1340,
          y: 580
        }
      ]
    });

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'chat_dialog'
    });

    assert.equal(result.ok, true);
    assert.equal(result.clicked, true);
    assert.equal(result.matchedSelector, '.not-fit-wrap .operate-btn');
    assert.equal(cdpClient.calls.filter((c) => c.type === 'click').length, 1);
    const clickCall = cdpClient.calls.find((c) => c.type === 'click');
    assert.equal(clickCall.payload.x, 1340);
    assert.equal(clickCall.payload.y, 580);

    // 同时校验 expression 里这个 fallback selector 真的存在（防止改回归）
    const expr = cdpClient.calls[0].payload.expression;
    assert.match(expr, /\.not-fit-wrap \.operate-btn/);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

// Case C（防回归）：浏览器侧 expression 必须 skip rect 0×0 的隐藏 .more-label 项。
// 我们没有真实 DOM，所以只能断言 expression 字符串里含必备的 visibility 校验逻辑：
// offsetWidth/offsetHeight > 0 + getBoundingClientRect width/height > 0。
// 这是杜绝 .more-label > li 隐藏"不合适"被误点（派发到 (0,0)）的关键。
test('markCandidateUnfit chat_dialog (case C): expression contains visibility guards to skip hidden .more-label items', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = makeUnfitCdpClient({
      evalReturns: [
        // 模拟浏览器侧整条 selector 链遍历完都没命中可见元素的最终结果
        { ok: false, reason: 'no_unfit_button_found' }
      ]
    });

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'chat_dialog'
    });

    // 隐藏的 .more-label > li 不应触发 click —— 浏览器侧 isVisible 把它过滤掉
    // evaluateJson 最终返回 no_unfit_button_found。
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_unfit_button_found');
    assert.equal(cdpClient.calls.filter((c) => c.type === 'click').length, 0);

    // 关键断言：expression 必须含 visibility 校验
    const expr = cdpClient.calls[0].payload.expression;
    assert.match(expr, /offsetWidth\s*>\s*0/);
    assert.match(expr, /offsetHeight\s*>\s*0/);
    assert.match(expr, /getBoundingClientRect/);
    assert.match(expr, /r\.width\s*>\s*0/);
    assert.match(expr, /r\.height\s*>\s*0/);
    // 文案兜底必须限定 .toolbar-box，避免选到下拉 .more-label 的 "不合适"
    assert.match(expr, /\.toolbar-box/);
    assert.match(expr, /closest\(['"]\.toolbar-box['"]\)/);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

// Case D：所有 selector 都没命中 → return { ok: false, reason: 'no_unfit_button_found' }，不抛错
test('markCandidateUnfit chat_dialog (case D): no selector matches returns { ok:false, reason:no_unfit_button_found } without throwing', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = makeUnfitCdpClient({
      evalReturns: [
        { ok: false, reason: 'no_unfit_button_found' }
      ]
    });

    let threw = false;
    let result;
    try {
      result = await markCandidateUnfit({
        cdpClient,
        targetId: 'tab-1',
        context: 'chat_dialog'
      });
    } catch (_) {
      threw = true;
    }

    assert.equal(threw, false, 'must not throw');
    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_unfit_button_found');
    assert.equal(cdpClient.calls.filter((c) => c.type === 'click').length, 0);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('markCandidateUnfit returns { ok: false, reason } when no button found, does not throw', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = makeUnfitCdpClient({
      evalReturns: [
        { ok: false, reason: 'no_unfit_button_found' }
      ]
    });

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'recommend_detail'
    });

    assert.equal(result.ok, false);
    assert.equal(result.reason, 'no_unfit_button_found');
    // 没有 click 调用
    assert.equal(cdpClient.calls.filter((c) => c.type === 'click').length, 0);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('markCandidateUnfit handles evaluate throwing (CDP failure) without throwing', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = makeUnfitCdpClient({ evaluateThrows: true });

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'recommend_detail'
    });

    assert.equal(result.ok, false);
    assert.match(result.reason, /^evaluate_failed/);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});

test('markCandidateUnfit handles dispatchMouseClick throwing without throwing', async () => {
  const originalSetTimeout = global.setTimeout;
  global.setTimeout = (fn) => { fn(); return 0; };

  try {
    const cdpClient = {
      evaluate: async () => ({
        type: 'string',
        value: JSON.stringify({ ok: true, matchedSelector: '.btn-quxiao', x: 100, y: 200 })
      }),
      dispatchMouseClick: async () => { throw new Error('cdp_disconnect'); }
    };

    const result = await markCandidateUnfit({
      cdpClient,
      targetId: 'tab-1',
      context: 'recommend_detail'
    });

    assert.equal(result.ok, false);
    assert.match(result.reason, /^click_dispatch_failed/);
  } finally {
    global.setTimeout = originalSetTimeout;
  }
});
