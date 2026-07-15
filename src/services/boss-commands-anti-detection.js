// 纯函数 / 常量 helper —— 从 boss-browser-commands.js 外提(零行为变更,逐字搬运)。
// 类体仍在原文件,通过 require 本模块同名引用;导出供测试与类共用。

let _lastMouseX = 400 + Math.random() * 200;
let _lastMouseY = 300 + Math.random() * 200;

async function humanMouseMove({ cdpClient, targetId, urlPrefix, toX, toY }) {
  const fromX = _lastMouseX;
  const fromY = _lastMouseY;
  const dist = Math.sqrt((toX - fromX) ** 2 + (toY - fromY) ** 2);
  const steps = Math.max(5, Math.min(25, Math.floor(dist / 30)));
  const cp1x = fromX + (toX - fromX) * (0.2 + Math.random() * 0.3);
  const cp1y = fromY + (toY - fromY) * (0.1 + Math.random() * 0.2) + (Math.random() - 0.5) * 40;
  const cp2x = fromX + (toX - fromX) * (0.5 + Math.random() * 0.3);
  const cp2y = fromY + (toY - fromY) * (0.7 + Math.random() * 0.2) + (Math.random() - 0.5) * 30;

  for (let i = 1; i <= steps; i++) {
    const t = i / steps;
    const it = 1 - t;
    const x = it * it * it * fromX + 3 * it * it * t * cp1x + 3 * it * t * t * cp2x + t * t * t * toX;
    const y = it * it * it * fromY + 3 * it * it * t * cp1y + 3 * it * t * t * cp2y + t * t * t * toY;

    try {
      if (typeof cdpClient.dispatchMouseMove === 'function') {
        await cdpClient.dispatchMouseMove({
          targetId,
          urlPrefix,
          x: Math.round(x),
          y: Math.round(y)
        });
      } else {
        await cdpClient.sendCommand({
          targetId,
          urlPrefix,
          method: 'Input.dispatchMouseEvent',
          params: { type: 'mouseMoved', x: Math.round(x), y: Math.round(y) }
        });
      }
    } catch (_) {
      // non-fatal
    }
    await new Promise((r) => setTimeout(r, 8 + Math.random() * 16));
  }

  _lastMouseX = toX;
  _lastMouseY = toY;
}

function jitterPointInsideRect({ x, y, width, height, random = Math.random }) {
  const safeRandom = () => {
    const raw = Number(random());
    return Number.isFinite(raw) ? Math.min(0.999999, Math.max(0, raw)) : Math.random();
  };
  const w = Number(width);
  const h = Number(height);
  if (!(w > 8) || !(h > 8)) return { x, y };
  const jitterX = (safeRandom() - 0.5) * Math.min(56, w * 0.5);
  const jitterY = (safeRandom() - 0.5) * Math.min(22, h * 0.45);
  return {
    x: Math.round((Number(x) + jitterX) * 10) / 10,
    y: Math.round((Number(y) + jitterY) * 10) / 10
  };
}

const DETAIL_SCROLL_STEP_MIN = 520;
const DETAIL_SCROLL_STEP_MAX = 920;
const DETAIL_SCROLL_SMALL_STEP_MIN = 220;
const DETAIL_SCROLL_SMALL_STEP_MAX = 420;
const DETAIL_SCROLL_SMALL_STEP_PROBABILITY = 0.12;
const DETAIL_SCROLL_BACKTRACK_PROBABILITY = 0.08;
const DETAIL_SCROLL_BACKTRACK_MIN = 100;
const DETAIL_SCROLL_BACKTRACK_MAX = 260;
const DETAIL_SCROLL_WAIT_MIN = 350;
const DETAIL_SCROLL_WAIT_MAX = 950;
const DETAIL_SCROLL_LONG_WAIT_MIN = 1200;
const DETAIL_SCROLL_LONG_WAIT_MAX = 2500;
const DETAIL_SCROLL_LONG_WAIT_PROBABILITY = 0.14;
const MAX_SCROLL_STEPS = 10;
const MAX_EMPTY_STREAK = 2;

function boundedRandomInt(random, min, max) {
  const lo = Math.ceil(min);
  const hi = Math.floor(max);
  return lo + Math.floor(Math.max(0, Math.min(0.999999, random())) * (hi - lo + 1));
}

function buildResumeDetailScrollPlan({
  maxScrollRange = 2400,
  maxSteps = MAX_SCROLL_STEPS,
  random = Math.random
} = {}) {
  const safeRandom = typeof random === 'function' ? random : Math.random;
  const safeMaxSteps = Math.max(1, Math.floor(Number(maxSteps) || MAX_SCROLL_STEPS));
  const range = Math.max(0, Number(maxScrollRange) || 0);
  const target = Math.min(range + DETAIL_SCROLL_STEP_MAX, safeMaxSteps * DETAIL_SCROLL_STEP_MAX);
  const plan = [];
  let pos = 0;

  for (let stepIndex = 0; stepIndex < safeMaxSteps && pos <= target; stepIndex++) {
    const longWait = safeRandom() < DETAIL_SCROLL_LONG_WAIT_PROBABILITY;
    const waitMs = longWait
      ? boundedRandomInt(safeRandom, DETAIL_SCROLL_LONG_WAIT_MIN, DETAIL_SCROLL_LONG_WAIT_MAX)
      : boundedRandomInt(safeRandom, DETAIL_SCROLL_WAIT_MIN, DETAIL_SCROLL_WAIT_MAX);

    let backtrackPos = null;
    let backtrackWaitMs = 0;
    if (stepIndex > 0 && safeRandom() < DETAIL_SCROLL_BACKTRACK_PROBABILITY) {
      const distance = boundedRandomInt(safeRandom, DETAIL_SCROLL_BACKTRACK_MIN, DETAIL_SCROLL_BACKTRACK_MAX);
      backtrackPos = Math.max(0, Math.round(pos - distance));
      backtrackWaitMs = boundedRandomInt(safeRandom, 180, 520);
    }

    plan.push({
      pos: Math.round(pos),
      waitMs,
      backtrackPos,
      backtrackWaitMs
    });

    if (pos >= target) break;

    const smallStep = safeRandom() < DETAIL_SCROLL_SMALL_STEP_PROBABILITY;
    const delta = smallStep
      ? boundedRandomInt(safeRandom, DETAIL_SCROLL_SMALL_STEP_MIN, DETAIL_SCROLL_SMALL_STEP_MAX)
      : boundedRandomInt(safeRandom, DETAIL_SCROLL_STEP_MIN, DETAIL_SCROLL_STEP_MAX);
    pos += delta;
  }

  return plan;
}

module.exports = {
  humanMouseMove,
  jitterPointInsideRect,
  DETAIL_SCROLL_STEP_MIN,
  DETAIL_SCROLL_STEP_MAX,
  DETAIL_SCROLL_SMALL_STEP_MIN,
  DETAIL_SCROLL_SMALL_STEP_MAX,
  DETAIL_SCROLL_SMALL_STEP_PROBABILITY,
  DETAIL_SCROLL_BACKTRACK_PROBABILITY,
  DETAIL_SCROLL_BACKTRACK_MIN,
  DETAIL_SCROLL_BACKTRACK_MAX,
  DETAIL_SCROLL_WAIT_MIN,
  DETAIL_SCROLL_WAIT_MAX,
  DETAIL_SCROLL_LONG_WAIT_MIN,
  DETAIL_SCROLL_LONG_WAIT_MAX,
  DETAIL_SCROLL_LONG_WAIT_PROBABILITY,
  MAX_SCROLL_STEPS,
  MAX_EMPTY_STREAK,
  boundedRandomInt,
  buildResumeDetailScrollPlan
};
