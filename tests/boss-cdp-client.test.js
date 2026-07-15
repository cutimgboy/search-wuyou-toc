const test = require('node:test');
const assert = require('node:assert/strict');

const { BossCdpClient, connectWebSocket } = require('../src/services/boss-cdp-client');

test('BossCdpClient listTargets loads targets from the configured CDP endpoint', async () => {
  const calls = [];
  const targets = [
    { id: 'boss-1', type: 'page', url: 'https://www.zhipin.com/web/chat/recommend', title: 'BOSS直聘' }
  ];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9333',
    requestImpl: async (url) => {
      calls.push(url);
      return {
        ok: true,
        json: async () => targets
      };
    }
  });

  const result = await client.listTargets();

  assert.equal(calls[0], 'http://127.0.0.1:9333/json');
  assert.deepEqual(result, targets);
});

test('BossCdpClient createTarget opens a URL through the configured CDP endpoint', async () => {
  const calls = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9333',
    requestImpl: async (url, options) => {
      calls.push({ url, options });
      return {
        ok: true,
        json: async () => ({ id: 'boss-login', type: 'page', url: 'https://www.zhipin.com/web/user/' })
      };
    }
  });

  const target = await client.createTarget('https://www.zhipin.com/web/user/');

  assert.equal(calls[0].url, 'http://127.0.0.1:9333/json/new?https%3A%2F%2Fwww.zhipin.com%2Fweb%2Fuser%2F');
  assert.equal(calls[0].options.method, 'PUT');
  assert.equal(target.id, 'boss-login');
});

test('BossCdpClient resolveBossTarget prefers an explicit targetId', async () => {
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        { id: 'boss-1', type: 'page', url: 'https://www.zhipin.com/web/chat/recommend', title: 'BOSS直聘' },
        { id: 'boss-2', type: 'page', url: 'https://www.zhipin.com/web/chat/index', title: 'BOSS直聘' }
      ])
    })
  });

  const target = await client.resolveBossTarget({
    targetId: 'boss-2',
    urlPrefix: 'https://www.zhipin.com/'
  });

  assert.equal(target.id, 'boss-2');
  assert.equal(target.url, 'https://www.zhipin.com/web/chat/index');
});

test('BossCdpClient resolveBossTarget prefers work pages over generic BOSS tabs', async () => {
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        { id: 'blank', type: 'page', url: 'about:blank', title: 'about:blank' },
        { id: 'tools', type: 'page', url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' },
        { id: 'other', type: 'page', url: 'https://example.com/', title: 'Example' },
        { id: 'boss-user', type: 'page', url: 'https://www.zhipin.com/web/user/?ka=bticket', title: 'BOSS直聘' },
        { id: 'boss-chat', type: 'page', url: 'https://www.zhipin.com/web/chat/index', title: 'BOSS直聘' },
        { id: 'boss-1', type: 'page', url: 'https://www.zhipin.com/web/chat/recommend?jobid=1', title: 'BOSS直聘' },
        { id: 'boss-2', type: 'worker', url: 'https://www.zhipin.com/web/chat/index', title: 'Worker' }
      ])
    })
  });

  const target = await client.resolveBossTarget({
    urlPrefix: 'https://www.zhipin.com/'
  });

  assert.equal(target.id, 'boss-1');
});

test('BossCdpClient resolveBossTarget falls back to chat workbench before user center tabs', async () => {
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        { id: 'boss-user', type: 'page', url: 'https://www.zhipin.com/web/user/?ka=bticket', title: 'BOSS直聘' },
        { id: 'boss-chat', type: 'page', url: 'https://www.zhipin.com/web/chat/index', title: 'BOSS直聘' }
      ])
    })
  });

  const target = await client.resolveBossTarget({
    urlPrefix: 'https://www.zhipin.com/'
  });

  assert.equal(target.id, 'boss-chat');
});

test('BossCdpClient resolveBossTarget rejects when no matching BOSS page target exists', async () => {
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        { id: 'blank', type: 'page', url: 'about:blank', title: 'about:blank' },
        { id: 'tools', type: 'page', url: 'devtools://devtools/bundled/inspector.html', title: 'DevTools' },
        { id: 'other', type: 'page', url: 'https://example.com/', title: 'Example' }
      ])
    })
  });

  await assert.rejects(
    () => client.resolveBossTarget({ urlPrefix: 'https://www.zhipin.com/' }),
    /boss_target_not_found/
  );
});

test('BossCdpClient evaluate sends Runtime.evaluate through the target websocket', async () => {
  const sentMessages = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async (url) => {
      assert.equal(url, 'ws://127.0.0.1:9222/devtools/page/boss-1');

      return {
        async send(message) {
          sentMessages.push(JSON.parse(message));
        },
        async waitForMessage() {
          return JSON.stringify({
            id: sentMessages[0].id,
            result: {
              result: {
                type: 'string',
                value: 'ok'
              }
            }
          });
        },
        async close() {}
      };
    }
  });

  const result = await client.evaluate({
    targetId: 'boss-1',
    expression: 'document.title'
  });

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].method, 'Runtime.evaluate');
  assert.equal(sentMessages[0].params.expression, 'document.title');
  assert.equal(result.type, 'string');
  assert.equal(result.value, 'ok');
});

test('BossCdpClient evaluate uses small monotonic message ids', async () => {
  const sentMessages = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async () => ({
      async send(message) {
        sentMessages.push(JSON.parse(message));
      },
      async waitForMessage() {
        const current = sentMessages[sentMessages.length - 1];
        return JSON.stringify({
          id: current.id,
          result: {
            result: {
              type: 'string',
              value: 'ok'
            }
          }
        });
      },
      async close() {}
    })
  });

  await client.evaluate({ targetId: 'boss-1', expression: 'document.title' });
  await client.evaluate({ targetId: 'boss-1', expression: 'document.location.href' });

  assert.equal(sentMessages[0].id, 1);
  assert.equal(sentMessages[1].id, 2);
});

test('BossCdpClient sendCommand clears command timeout after matching response', async () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const timeoutHandle = { type: 'command-timeout' };
  let clearedHandle = null;
  let sentMessage = null;

  global.setTimeout = (_callback, ms) => {
    assert.equal(ms, 15000);
    return timeoutHandle;
  };
  global.clearTimeout = (handle) => {
    clearedHandle = handle;
  };

  try {
    const client = new BossCdpClient({
      requestImpl: async () => ({
        ok: true,
        json: async () => ([{
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }])
      }),
      connectImpl: async () => ({
        async send(message) {
          sentMessage = JSON.parse(message);
        },
        async waitForMessage() {
          return JSON.stringify({ id: sentMessage.id, result: {} });
        },
        async close() {}
      })
    });

    await client.sendCommand({
      targetId: 'boss-1',
      method: 'Runtime.evaluate',
      params: { expression: 'document.title' }
    });
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }

  assert.equal(clearedHandle, timeoutHandle);
});

test('BossCdpClient _sendRaw clears command timeout after matching response', async () => {
  const originalSetTimeout = global.setTimeout;
  const originalClearTimeout = global.clearTimeout;
  const timeoutHandle = { type: 'command-timeout' };
  let clearedHandle = null;

  global.setTimeout = (_callback, ms) => {
    assert.equal(ms, 15000);
    return timeoutHandle;
  };
  global.clearTimeout = (handle) => {
    clearedHandle = handle;
  };

  try {
    const client = new BossCdpClient();
    let sentMessage = null;
    const connection = {
      async send(message) {
        sentMessage = JSON.parse(message);
      },
      async waitForMessage() {
        return JSON.stringify({ id: sentMessage.id, result: {} });
      }
    };

    await client._sendRaw(connection, 'Runtime.evaluate', {});
  } finally {
    global.setTimeout = originalSetTimeout;
    global.clearTimeout = originalClearTimeout;
  }

  assert.equal(clearedHandle, timeoutHandle);
});

test('BossCdpClient dispatchMouseClick emits moved, pressed, and released events', async () => {
  const sentMessages = [];
  const replies = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async () => ({
      async send(message) {
        const parsed = JSON.parse(message);
        sentMessages.push(parsed);
        replies.push(JSON.stringify({
          id: parsed.id,
          result: {}
        }));
      },
      async waitForMessage() {
        return replies.shift();
      },
      async close() {}
    })
  });

  await client.dispatchMouseClick({
    targetId: 'boss-1',
    x: 100,
    y: 200
  });

  assert.equal(sentMessages.length, 3);
  assert.equal(sentMessages[0].method, 'Input.dispatchMouseEvent');
  assert.equal(sentMessages[0].params.type, 'mouseMoved');
  assert.equal(sentMessages[1].params.type, 'mousePressed');
  assert.equal(sentMessages[2].params.type, 'mouseReleased');
  // mousePressed 落在精确目标点；mouseReleased 在 ±1px 内微抖(模拟真人按下到抬起的
  // 手指微动,见 dispatchMouseClick)。press 精确、release 容差 1px 是刻意契约。
  assert.equal(sentMessages[1].params.x, 100);
  assert.equal(sentMessages[1].params.y, 200);
  assert.ok(Math.abs(sentMessages[2].params.x - 100) <= 1);
  assert.ok(Math.abs(sentMessages[2].params.y - 200) <= 1);
});

function makeWheelClient(sentMessages) {
  const replies = [];
  return new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async () => ({
      async send(message) {
        const parsed = JSON.parse(message);
        sentMessages.push(parsed);
        replies.push(JSON.stringify({ id: parsed.id, result: {} }));
      },
      async waitForMessage() {
        return replies.shift();
      },
      async close() {}
    })
  });
}

test('BossCdpClient dispatchMouseWheel emits a single trusted mouseWheel at the target coords', async () => {
  const sentMessages = [];
  const client = makeWheelClient(sentMessages);

  await client.dispatchMouseWheel({ targetId: 'boss-1', x: 120, y: 240, deltaX: 0, deltaY: 300 });

  assert.equal(sentMessages.length, 1);
  assert.equal(sentMessages[0].method, 'Input.dispatchMouseEvent');
  assert.equal(sentMessages[0].params.type, 'mouseWheel');
  assert.equal(sentMessages[0].params.x, 120);
  assert.equal(sentMessages[0].params.y, 240);
  assert.equal(sentMessages[0].params.deltaY, 300);
  assert.equal(sentMessages[0].params.button, 'none');
});

test('BossCdpClient humanWheelScroll splits one segment into bounded ticks summing to totalDeltaY', async () => {
  const sentMessages = [];
  const client = makeWheelClient(sentMessages);

  await client.humanWheelScroll({ targetId: 'boss-1', x: 150, y: 360, totalDeltaY: 1000 });

  assert.ok(sentMessages.length >= 2, 'expected the segment to be split into multiple ticks');
  let sumY = 0;
  for (const msg of sentMessages) {
    assert.equal(msg.params.type, 'mouseWheel');
    // 落点固定在请求坐标(真人在同一位置连续滚轮)
    assert.equal(msg.params.x, 150);
    assert.equal(msg.params.y, 360);
    // 每 tick 垂直位移有界(对标 280-500px 的 mac 触控板 delta 序列)
    assert.ok(Math.abs(msg.params.deltaY) <= 500, 'per-tick deltaY must stay bounded');
    // 纯垂直滚动叠加 ±2px 水平漂移
    assert.ok(Math.abs(msg.params.deltaX) <= 2, 'horizontal drift must stay within ±2px');
    sumY += msg.params.deltaY;
  }
  assert.equal(sumY, 1000, 'tick deltas must sum to the requested totalDeltaY');
});

test('BossCdpClient humanWheelScroll rejects when no delta is provided', async () => {
  const sentMessages = [];
  const client = makeWheelClient(sentMessages);
  await assert.rejects(
    () => client.humanWheelScroll({ targetId: 'boss-1', x: 10, y: 20, totalDeltaY: 0 }),
    /boss_mouse_wheel_delta_required/
  );
  assert.equal(sentMessages.length, 0);
});

test('BossCdpClient typeTextOnAnyPage brings the page to front before inserting text', async () => {
  const sentMessages = [];
  const replies = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async () => ({
      async send(message) {
        const parsed = JSON.parse(message);
        sentMessages.push(parsed);
        replies.push(JSON.stringify({
          id: parsed.id,
          result: {}
        }));
      },
      async waitForMessage() {
        return replies.shift();
      },
      async close() {}
    })
  });

  const result = await client.typeTextOnAnyPage({ text: '测试消息' });

  assert.equal(result.ok, true);
  assert.equal(result.textLength, 4);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].method, 'Page.bringToFront');
  assert.equal(sentMessages[1].method, 'Input.insertText');
  assert.equal(sentMessages[1].params.text, '测试消息');
});

test('BossCdpClient pressKeyOnAnyPage emits raw keydown, char, and keyup events', async () => {
  const sentMessages = [];
  const replies = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async () => ({
      async send(message) {
        const parsed = JSON.parse(message);
        sentMessages.push(parsed);
        replies.push(JSON.stringify({
          id: parsed.id,
          result: {}
        }));
      },
      async waitForMessage() {
        return replies.shift();
      },
      async close() {}
    })
  });

  const result = await client.pressKeyOnAnyPage({
    key: 'Enter',
    code: 'Enter',
    keyCode: 13,
    text: '\n'
  });

  assert.equal(result.ok, true);
  assert.equal(result.key, 'Enter');
  assert.equal(sentMessages.length, 4);
  assert.equal(sentMessages[0].method, 'Page.bringToFront');
  assert.equal(sentMessages[1].method, 'Input.dispatchKeyEvent');
  assert.equal(sentMessages[1].params.type, 'rawKeyDown');
  assert.equal(sentMessages[2].params.type, 'char');
  assert.equal(sentMessages[2].params.text, '\n');
  assert.equal(sentMessages[3].params.type, 'keyUp');
});

test('BossCdpClient scrollOnAnyPage forwards mouseWheel deltas at the target coordinates', async () => {
  const sentMessages = [];
  const replies = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async () => ({
      ok: true,
      json: async () => ([
        {
          id: 'boss-1',
          type: 'page',
          url: 'https://www.zhipin.com/web/chat/recommend',
          title: 'BOSS直聘',
          webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
        }
      ])
    }),
    connectImpl: async () => ({
      async send(message) {
        const parsed = JSON.parse(message);
        sentMessages.push(parsed);
        replies.push(JSON.stringify({
          id: parsed.id,
          result: {}
        }));
      },
      async waitForMessage() {
        return replies.shift();
      },
      async close() {}
    })
  });

  const result = await client.scrollOnAnyPage({
    x: 320,
    y: 480,
    deltaX: 24,
    deltaY: -160
  });

  assert.equal(result.ok, true);
  assert.equal(sentMessages.length, 2);
  assert.equal(sentMessages[0].method, 'Page.bringToFront');
  assert.equal(sentMessages[1].method, 'Input.dispatchMouseEvent');
  assert.equal(sentMessages[1].params.type, 'mouseWheel');
  assert.equal(sentMessages[1].params.x, 320);
  assert.equal(sentMessages[1].params.y, 480);
  assert.equal(sentMessages[1].params.deltaX, 24);
  assert.equal(sentMessages[1].params.deltaY, -160);
});

test('connectWebSocket queues messages that arrive before waitForMessage is called', async () => {
  const originalWebSocket = global.WebSocket;

  class FakeWebSocket extends EventTarget {
    constructor(url) {
      super();
      this.url = url;
      this.readyState = FakeWebSocket.CONNECTING;

      queueMicrotask(() => {
        this.readyState = FakeWebSocket.OPEN;
        this.dispatchEvent(new Event('open'));
        this.#dispatchMessage('{"id":999,"method":"Runtime.executionContextCreated"}');
        this.#dispatchMessage('{"id":1,"result":{"result":{"type":"string","value":"ok"}}}');
      });
    }

    send() {}

    close() {
      this.readyState = FakeWebSocket.CLOSED;
      this.dispatchEvent(new Event('close'));
    }

    #dispatchMessage(data) {
      const event = new Event('message');
      Object.defineProperty(event, 'data', { value: data });
      this.dispatchEvent(event);
    }
  }

  FakeWebSocket.CONNECTING = 0;
  FakeWebSocket.OPEN = 1;
  FakeWebSocket.CLOSING = 2;
  FakeWebSocket.CLOSED = 3;

  global.WebSocket = FakeWebSocket;

  try {
    const connection = await connectWebSocket('ws://127.0.0.1:9222/devtools/page/boss-1');
    await new Promise((resolve) => setTimeout(resolve, 0));

    const first = await connection.waitForMessage();
    const second = await connection.waitForMessage();

    assert.equal(first, '{"id":999,"method":"Runtime.executionContextCreated"}');
    assert.equal(second, '{"id":1,"result":{"result":{"type":"string","value":"ok"}}}');
  } finally {
    global.WebSocket = originalWebSocket;
  }
});

test('BossCdpClient captureAnyScreenshot returns base64 data from first page target', async () => {
  const screenshotData = 'iVBORw0KGgoAAAANSUhEUg==';
  const targets = [
    { id: 'page-1', type: 'page', url: 'https://www.zhipin.com/web/user/safe/verify-slider', title: 'BOSS直聘', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/page-1' }
  ];
  let sentCommand = null;
  const sentCommands = [];

  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    requestImpl: async (url) => {
      if (url.endsWith('/json')) {
        return { ok: true, json: async () => targets };
      }
      return { ok: false };
    },
    connectImpl: async () => ({
      send(msg) {
        sentCommand = JSON.parse(msg);
        sentCommands.push(sentCommand);
      },
      waitForMessage() {
        if (sentCommand.method === 'Page.captureScreenshot') {
          return Promise.resolve(JSON.stringify({
            id: sentCommand.id,
            result: { data: screenshotData }
          }));
        }
        return Promise.resolve(JSON.stringify({
          id: sentCommand.id,
          result: { result: { type: 'string', value: '{"width":1024,"height":768,"dpr":1}' } }
        }));
      },
      close() { return Promise.resolve(); }
    })
  });

  const result = await client.captureAnyScreenshot({ format: 'jpeg', quality: 70, includeViewport: true });

  assert.equal(result.data, screenshotData);
  assert.equal(result.format, 'jpeg');
  assert.equal(result.url, targets[0].url);
  assert.equal(result.title, targets[0].title);
  assert.equal(sentCommands[0].method, 'Page.captureScreenshot');
  assert.equal(result.viewport.width, 1024);
  assert.equal(result.viewport.height, 768);
});

// ---- 执行期 input guard(P0 重构:实测语义,见 docs/plans/protect-browser-exchange.md）----

function makeGuardHarness({ lowerBehaviour } = {}) {
  // 记录跨所有连接的全局事件顺序;守卫持久连接打 'guard' tag,sendCommand 短连接打 'cmd'。
  // 守卫连接 = 每个 target 的第一个连接(_ensureInputGuard 在任何 dispatch 前先建它)。
  const events = [];
  let guardConnections = 0;
  const target = {
    id: 'boss-1',
    type: 'page',
    url: 'https://www.zhipin.com/web/chat/index',
    title: 'BOSS直聘',
    webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
  };
  const makeConnection = (tag) => {
    let lastId = 0;
    return {
      async send(message) {
        const parsed = JSON.parse(message);
        lastId = parsed.id;
        events.push({ tag, method: parsed.method, ignore: parsed.params?.ignore, params: parsed.params });
        if (tag === 'guard'
          && parsed.method === 'Input.setIgnoreInputEvents'
          && parsed.params?.ignore === false
          && lowerBehaviour === 'throw') {
          throw new Error('guard_lower_socket_dead');
        }
      },
      async waitForMessage() {
        return JSON.stringify({ id: lastId, result: {} });
      },
      async close() {}
    };
  };
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    inputGuard: true,
    requestImpl: async () => ({ ok: true, json: async () => [target] }),
    connectImpl: async () => {
      const isGuard = client._inputGuards.size === 0 && guardConnections === 0;
      if (isGuard) {
        guardConnections += 1;
        return makeConnection('guard');
      }
      return makeConnection('cmd');
    }
  });
  return { client, events, get guardConnections() { return guardConnections; } };
}

test('BossCdpClient verifyInputGuard toggles ignore true→false on a real target and closes', async () => {
  const events = [];
  let closed = false;
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    inputGuard: true,
    requestImpl: async () => ({ ok: true, json: async () => [{
      id: 'boss-1', type: 'page', url: 'https://www.zhipin.com/web/chat/index',
      title: 'BOSS直聘', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
    }] }),
    connectImpl: async () => {
      let lastId = 0;
      return {
        async send(message) { const p = JSON.parse(message); lastId = p.id; events.push({ method: p.method, ignore: p.params?.ignore }); },
        async waitForMessage() { return JSON.stringify({ id: lastId, result: {} }); },
        async close() { closed = true; }
      };
    }
  });

  const result = await client.verifyInputGuard({ targetId: 'boss-1' });
  assert.equal(result.ok, true);
  assert.equal(result.mechanism, 'cdp_session_guard');
  assert.deepEqual(events, [
    { method: 'Input.setIgnoreInputEvents', ignore: true },
    { method: 'Input.setIgnoreInputEvents', ignore: false }
  ]);
  assert.equal(closed, true);
});

test('BossCdpClient guarded click lowers ignore only around its own dispatch and re-raises', async () => {
  const harness = makeGuardHarness();
  await harness.client.acquireInputGuard({ targetId: 'boss-1' });
  await harness.client.dispatchMouseClick({ targetId: 'boss-1', x: 100, y: 100 });

  const guardEvents = harness.events.filter((e) => e.tag === 'guard');
  // 守卫连接建立时先 raise(true),dispatch 前 lower(false),dispatch 后再 raise(true)。
  assert.deepEqual(guardEvents.map((e) => e.ignore), [true, false, true]);

  const seq = harness.events.map((e) => `${e.tag}:${e.method}${e.ignore === undefined ? '' : `(${e.ignore})`}`);
  const lowerIdx = seq.indexOf('guard:Input.setIgnoreInputEvents(false)');
  const raiseBackIdx = seq.lastIndexOf('guard:Input.setIgnoreInputEvents(true)');
  const firstMouseIdx = seq.findIndex((s) => s.startsWith('cmd:Input.dispatchMouseEvent'));
  const lastMouseIdx = seq.map((s) => s.startsWith('cmd:Input.dispatchMouseEvent')).lastIndexOf(true);
  // 所有 mouse dispatch 都落在 lower 与 re-raise 之间。
  assert.ok(lowerIdx < firstMouseIdx, 'lower before first dispatch');
  assert.ok(lastMouseIdx < raiseBackIdx, 're-raise after last dispatch');
  assert.equal(harness.guardConnections, 1);
});

test('BossCdpClient reuses one guard connection across successive guarded dispatches', async () => {
  const harness = makeGuardHarness();
  await harness.client.acquireInputGuard({ targetId: 'boss-1' });
  await harness.client.dispatchMouseClick({ targetId: 'boss-1', x: 10, y: 10 });
  await harness.client.dispatchInsertText({ targetId: 'boss-1', text: 'hi' });
  assert.equal(harness.guardConnections, 1);
  // 每次 dispatch 各有一对 lower/raise;建立时的首个 raise 只发生一次。
  const guardIgnores = harness.events.filter((e) => e.tag === 'guard').map((e) => e.ignore);
  assert.deepEqual(guardIgnores, [true, false, true, false, true]);
});

test('BossCdpClient gates raw hover and clipboard shortcut inputs under the run guard', async () => {
  const harness = makeGuardHarness();
  await harness.client.acquireInputGuard({ targetId: 'boss-1' });
  await harness.client.dispatchMouseMove({ targetId: 'boss-1', x: 30, y: 40 });
  await harness.client.dispatchKeyDown({
    targetId: 'boss-1',
    type: 'rawKeyDown',
    key: 'v',
    code: 'KeyV',
    keyCode: 86,
    modifiers: 2,
    commands: ['Paste']
  });

  const guardIgnores = harness.events.filter((e) => e.tag === 'guard').map((e) => e.ignore);
  assert.deepEqual(guardIgnores, [true, false, true, false, true]);
  const keyEvent = harness.events.find((e) => e.tag === 'cmd' && e.method === 'Input.dispatchKeyEvent');
  assert.equal(keyEvent.params.modifiers, 2);
  assert.deepEqual(keyEvent.params.commands, ['Paste']);
});

test('BossCdpClient guarded dispatch proceeds fail-open when the guard lower fails', async () => {
  const harness = makeGuardHarness({ lowerBehaviour: 'throw' });
  await harness.client.acquireInputGuard({ targetId: 'boss-1' });
  // lower 抛错(守卫连接已死→Chrome 侧 ignore 已复位)不应阻断 dispatch。
  await harness.client.dispatchMouseClick({ targetId: 'boss-1', x: 5, y: 5 });
  const mouseDispatched = harness.events.some((e) => e.tag === 'cmd' && e.method === 'Input.dispatchMouseEvent');
  assert.equal(mouseDispatched, true);
});

test('BossCdpClient shares one guard connection across concurrent acquisitions of the same target', async () => {
  let connections = 0;
  let closedConnections = 0;
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    inputGuard: true,
    requestImpl: async () => ({ ok: true, json: async () => [{
      id: 'boss-1', type: 'page', url: 'https://www.zhipin.com/web/chat/index',
      title: 'BOSS直聘', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
    }] }),
    connectImpl: async () => {
      connections += 1;
      let lastId = 0;
      return {
        async send(message) { lastId = JSON.parse(message).id; },
        async waitForMessage() { return JSON.stringify({ id: lastId, result: {} }); },
        async close() { closedConnections += 1; }
      };
    }
  });

  const [a, b] = await Promise.all([
    client.acquireInputGuard({ targetId: 'boss-1' }),
    client.acquireInputGuard({ targetId: 'boss-1' })
  ]);
  assert.equal(a.ok, true);
  assert.equal(b.ok, true);
  // 并发 acquire 各建一条连接时,后写者覆盖前者,被覆盖的连接 release 永远找不到,
  // 浏览器会长期滞留禁手态。必须共用同一条守卫连接。
  assert.equal(connections, 1, 'concurrent acquires must share one guard connection');
  assert.equal(client._inputGuards.size, 1);

  const releaseResult = await client.releaseInputGuards();
  assert.equal(releaseResult.released, 1);
  assert.equal(closedConnections, 1, 'no orphaned guard connection may survive release');
  assert.equal(client._inputGuards.size, 0);
});

test('BossCdpClient records guard drops and drains them for run-event visibility', async () => {
  const harness = makeGuardHarness({ lowerBehaviour: 'throw' });
  await harness.client.acquireInputGuard({ targetId: 'boss-1' });
  await harness.client.dispatchMouseClick({ targetId: 'boss-1', x: 5, y: 5 });

  const drops = harness.client.drainInputGuardDrops();
  assert.equal(drops.length, 1);
  assert.equal(drops[0].targetId, 'boss-1');
  assert.equal(drops[0].phase, 'lower');
  assert.equal(drops[0].error, 'guard_lower_socket_dead');
  assert.ok(drops[0].droppedAt);
  assert.deepEqual(harness.client.drainInputGuardDrops(), [], 'drain must clear the buffer');
});

test('BossCdpClient keeps an uncertain guard retryable when reset and connection close both fail', async () => {
  const client = new BossCdpClient({ inputGuard: true });
  client._inputGuards.set('boss-1', {
    targetId: 'boss-1',
    connection: {
      async send() { throw new Error('guard_reset_failed'); },
      async waitForMessage() { throw new Error('unexpected_wait'); },
      async close() { throw new Error('guard_close_failed'); }
    }
  });

  await assert.rejects(() => client.releaseInputGuards(), /boss_input_guard_release_failed:boss-1/);
  assert.equal(client._inputGuards.has('boss-1'), true, 'failed guard must remain available for release retry');
});

test('BossCdpClient refuses to acquire an input guard when the configured safety layer is disabled', async () => {
  const client = new BossCdpClient({ inputGuard: false });
  await assert.rejects(() => client.acquireInputGuard({ targetId: 'boss-1' }), /boss_input_guard_disabled/);
});

test('BossCdpClient does not touch input guard when inputGuard is disabled', async () => {
  const events = [];
  const client = new BossCdpClient({
    endpoint: 'http://127.0.0.1:9222',
    inputGuard: false,
    requestImpl: async () => ({ ok: true, json: async () => [{
      id: 'boss-1', type: 'page', url: 'https://www.zhipin.com/web/chat/index',
      title: 'BOSS直聘', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/boss-1'
    }] }),
    connectImpl: async () => {
      let lastId = 0;
      return {
        async send(message) { const p = JSON.parse(message); lastId = p.id; events.push(p.method); },
        async waitForMessage() { return JSON.stringify({ id: lastId, result: {} }); },
        async close() {}
      };
    }
  });

  await client.dispatchMouseClick({ targetId: 'boss-1', x: 1, y: 1 });
  assert.equal(events.includes('Input.setIgnoreInputEvents'), false);
});
