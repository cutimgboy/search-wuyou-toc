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

  // trajectory:false 关掉贝塞尔轨迹,锁定"落点 mouseMoved→press→release 恰好三连"
  // 这一合成点击核心契约,不被轨迹步污染下标(默认开启的行为见下一条回归用例)。
  await client.dispatchMouseClick({
    targetId: 'boss-1',
    x: 100,
    y: 200,
    trajectory: false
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

test('BossCdpClient dispatchMouseClick injects a bezier move trajectory before pressing', async () => {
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
        replies.push(JSON.stringify({ id: parsed.id, result: {} }));
      },
      async waitForMessage() {
        return replies.shift();
      },
      async close() {}
    })
  });

  await client.dispatchMouseClick({ targetId: 'boss-1', x: 100, y: 200, trajectory: true });

  const types = sentMessages.map((m) => m.params.type);
  const moved = types.filter((t) => t === 'mouseMoved');
  const pressedIdx = types.indexOf('mousePressed');
  const releasedIdx = types.indexOf('mouseReleased');

  // 必须存在"移动过程":press 之前不止一个 mouseMoved。
  assert.ok(moved.length > 1, 'expected multiple mouseMoved trajectory steps');
  // 轨迹必须在按下之前完成:pressed 之前的事件全为 mouseMoved。
  assert.ok(pressedIdx > 0);
  for (let i = 0; i < pressedIdx; i++) {
    assert.equal(sentMessages[i].params.type, 'mouseMoved');
  }
  // 落点精确:pressed 仍落在目标点。
  assert.equal(sentMessages[pressedIdx].params.x, 100);
  assert.equal(sentMessages[pressedIdx].params.y, 200);
  // release 紧随 press 且 ±1px。
  assert.equal(releasedIdx, sentMessages.length - 1);
  assert.ok(Math.abs(sentMessages[releasedIdx].params.x - 100) <= 1);
  assert.ok(Math.abs(sentMessages[releasedIdx].params.y - 200) <= 1);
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
