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
