const test = require('node:test');
const assert = require('node:assert/strict');

const {
  humanMouseMove,
  jitterPointInsideRect,
  boundedRandomInt,
  buildResumeDetailScrollPlan
} = require('../src/services/boss-browser-commands');

// ── 反风控行为指纹 golden 快照 ──────────────────────────────────────────────
// 这些函数的输出(鼠标轨迹/落点抖动/滚动节奏/随机区间)是规避 BOSS 风控的实际有效
// 路径,任何漂移都可能触发风控/封号且难以被普通测试发现。本套件用确定性 RNG 把当前
// 行为逐值固化,作为后续把 boss-browser-commands 拆分为 core/anti-detection/auth-probe
// + 动作域模块时的安全网:拆分必须保持这些值逐字不变(尤其 _lastMouseX/_lastMouseY
// 必须保持单实例连续性 —— 见下方 continuity 断言)。

test('golden: humanMouseMove 贝塞尔轨迹 + _lastMouseX/Y 连续性(random=0.5)', async () => {
  const points = [];
  const cdpClient = {
    async sendCommand({ params }) {
      if (params && params.type === 'mouseMoved') points.push({ x: params.x, y: params.y });
    }
  };
  const origRandom = Math.random;
  Math.random = () => 0.5;
  try {
    // prime:把模块级 _lastMouseX/_lastMouseY 推到确定的 (700,500)。
    await humanMouseMove({ cdpClient, targetId: 't', urlPrefix: '', toX: 700, toY: 500 });
    points.length = 0;
    // golden:from 必须 = 上一次的 (700,500)(连续性),to=(200,350)。
    await humanMouseMove({ cdpClient, targetId: 't', urlPrefix: '', toX: 200, toY: 350 });
  } finally {
    Math.random = origRandom;
  }

  // dist=sqrt(500^2+150^2)≈522 → steps=clamp(floor(522/30),5,25)=17
  assert.equal(points.length, 17, '步数公式 max(5,min(25,floor(dist/30)))');
  // 首点必须从 from=(700,500) 起算 —— 若 _lastMouseX 未保持连续(拆分后各域各持一份),
  // 首点会错乱,此断言即失败。
  assert.deepEqual(points[0], { x: 669, y: 494 }, '_lastMouseX/Y 连续性 + 贝塞尔起点');
  assert.deepEqual(points[points.length - 1], { x: 200, y: 350 }, '终点 = 目标点');
  assert.deepEqual(points, [
    { x: 669, y: 494 }, { x: 639, y: 487 }, { x: 609, y: 479 }, { x: 580, y: 470 },
    { x: 551, y: 461 }, { x: 522, y: 451 }, { x: 493, y: 441 }, { x: 464, y: 430 },
    { x: 436, y: 420 }, { x: 407, y: 409 }, { x: 378, y: 399 }, { x: 349, y: 389 },
    { x: 320, y: 380 }, { x: 291, y: 371 }, { x: 261, y: 363 }, { x: 231, y: 356 },
    { x: 200, y: 350 }
  ], '三次贝塞尔轨迹 + 落点取整逐字契约');
});

test('golden: jitterPointInsideRect 落点抖动幅度(random=0.3)', () => {
  const p = jitterPointInsideRect({ x: 100, y: 200, width: 60, height: 40, random: () => 0.3 });
  assert.deepEqual(p, { x: 94, y: 196.4 }, '偏移 (rand-0.5)*min(56,w*0.5)/min(22,h*0.45) + 0.1 取整');
});

test('golden: boundedRandomInt 区间映射(下界/中值/上界)', () => {
  assert.equal(boundedRandomInt(() => 0, 1, 10), 1, '下界');
  assert.equal(boundedRandomInt(() => 0.5, 1, 10), 6, '中值');
  assert.equal(boundedRandomInt(() => 0.999, 1, 10), 10, '上界');
});

test('golden: buildResumeDetailScrollPlan 滚动节奏(random=0.4)', () => {
  const plan = buildResumeDetailScrollPlan({ maxScrollRange: 2400, random: () => 0.4 });
  assert.deepEqual(plan, [
    { pos: 0, waitMs: 590, backtrackPos: null, backtrackWaitMs: 0 },
    { pos: 680, waitMs: 590, backtrackPos: null, backtrackWaitMs: 0 },
    { pos: 1360, waitMs: 590, backtrackPos: null, backtrackWaitMs: 0 },
    { pos: 2040, waitMs: 590, backtrackPos: null, backtrackWaitMs: 0 },
    { pos: 2720, waitMs: 590, backtrackPos: null, backtrackWaitMs: 0 }
  ], 'STEP/WAIT/BACKTRACK 概率与区间常量逐字契约');
});
