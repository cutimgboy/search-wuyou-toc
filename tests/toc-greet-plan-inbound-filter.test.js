// 岗位级打招呼计划 + 主投筛选 —— 新增纯函数的语义契约测试。
// 覆盖:plan-service 的 greetPlan 校验/归一、helpers 的窗口解析与 slot 命中扩展、
// budget-dispatcher 的窗口门控与 wait 语义、followup-loop-pure 的主投筛选匹配语义、
// job-service 的 inbound_filters 白名单清洗。
const test = require('node:test');
const assert = require('node:assert/strict');

const {
  PlanValidationError,
  normalizeJobGreetPlan,
  greetPlanTotalCount
} = require('../src/services/plan-service');
const {
  parseHHMMToMinute,
  parseGreetPlanSpec,
  parseJobGreetPlan,
  resolveCurrentSlot
} = require('../src/services/toc-automation/helpers');
const { pickNextSlotJob } = require('../src/services/toc-automation/budget-dispatcher');
const {
  evaluateInboundFilters,
  parseExperienceYearsRange,
  matchesExperienceFilters,
  matchesExpectPositionWhitelist
} = require('../src/services/followup-loop-pure');
const { sanitizeInboundFilters } = require('../src/services/job-service');

// ── plan-service:greetPlan 校验/归一 ─────────────────────────────────────────

test('normalizeJobGreetPlan: system/缺省/非对象一律归 null(不落键)', () => {
  assert.equal(normalizeJobGreetPlan(null), null);
  assert.equal(normalizeJobGreetPlan(undefined), null);
  assert.equal(normalizeJobGreetPlan('custom'), null);
  assert.equal(normalizeJobGreetPlan({ mode: 'system' }), null);
  assert.equal(normalizeJobGreetPlan({ mode: 'unknown', slots: [{ start: '09:00', end: '10:00', count: 1 }] }), null);
});

test('normalizeJobGreetPlan: 合法 custom 归一并按开始时间排序', () => {
  const plan = normalizeJobGreetPlan({
    mode: 'custom',
    slots: [
      { start: '21:30', end: '23:30', count: 3 },
      { start: '18:00', end: '21:00', count: 5 }
    ]
  });
  assert.deepEqual(plan, {
    mode: 'custom',
    slots: [
      { start: '18:00', end: '21:00', count: 5 },
      { start: '21:30', end: '23:30', count: 3 }
    ]
  });
  assert.equal(greetPlanTotalCount(plan), 8);
});

test('normalizeJobGreetPlan: 跨日/非法时间/非法 count/空时段/重叠 一律拒绝', () => {
  const cases = [
    [{ mode: 'custom', slots: [] }, 'greet_plan_slots_empty'],
    [{ mode: 'custom', slots: [{ start: '21:00', end: '18:00', count: 3 }] }, 'greet_plan_invalid_time_range'],
    [{ mode: 'custom', slots: [{ start: '18:00', end: '18:00', count: 3 }] }, 'greet_plan_invalid_time_range'],
    [{ mode: 'custom', slots: [{ start: 'abc', end: '19:00', count: 3 }] }, 'greet_plan_invalid_time'],
    [{ mode: 'custom', slots: [{ start: '18:00', end: '19:00', count: 0 }] }, 'greet_plan_invalid_count'],
    [{ mode: 'custom', slots: [{ start: '18:00', end: '19:00', count: 1.5 }] }, 'greet_plan_invalid_count'],
    [{
      mode: 'custom',
      slots: [
        { start: '18:00', end: '20:00', count: 3 },
        { start: '19:30', end: '21:00', count: 2 }
      ]
    }, 'greet_plan_overlap']
  ];
  for (const [raw, code] of cases) {
    assert.throws(() => normalizeJobGreetPlan(raw), (e) => e instanceof PlanValidationError && e.code === code, code);
  }
});

test('normalizeJobGreetPlan: 相邻不重叠(end==next.start)允许', () => {
  const plan = normalizeJobGreetPlan({
    mode: 'custom',
    slots: [
      { start: '18:00', end: '19:00', count: 1 },
      { start: '19:00', end: '20:00', count: 1 }
    ]
  });
  assert.equal(plan.slots.length, 2);
});

// ── helpers:窗口解析 + resolveCurrentSlot 扩展 ──────────────────────────────

test('parseHHMMToMinute: 合法/非法解析', () => {
  assert.equal(parseHHMMToMinute('18:00'), 1080);
  assert.equal(parseHHMMToMinute('9:05'), 545);
  assert.equal(parseHHMMToMinute('25:00'), null);
  assert.equal(parseHHMMToMinute('abc'), null);
  assert.equal(parseHHMMToMinute(900), null);
});

test('parseGreetPlanSpec/parseJobGreetPlan: 脏窗口静默丢弃,全丢归 null', () => {
  assert.equal(parseGreetPlanSpec({ mode: 'custom', slots: [{ start: 'x', end: 'y', count: 1 }] }), null);
  const parsed = parseJobGreetPlan(JSON.stringify({
    greetPlan: { mode: 'custom', slots: [{ start: '18:00', end: '21:00', count: 5 }, { start: 'bad', end: '22:00', count: 1 }] }
  }));
  assert.equal(parsed.windows.length, 1);
  assert.deepEqual(
    { start: parsed.windows[0].start, end: parsed.windows[0].end, count: parsed.windows[0].count },
    { start: 1080, end: 1260, count: 5 }
  );
});

function planWith(greetPlanMeta) {
  return {
    slots: [{
      id: 1,
      slot_type: 'greeting',
      start_minute: 9 * 60,
      end_minute: 18 * 60,
      applicable_days: [true, true, true, true, true, true, true],
      jobs: [
        { job_id: 101, allocation: 10, position: 0, metadata: {} },
        { job_id: 103, allocation: 8, position: 1, metadata: greetPlanMeta }
      ]
    }]
  };
}

const EVENING_META = {
  greetPlan: {
    mode: 'custom',
    slots: [
      { start: '18:30', end: '21:00', count: 5 },
      { start: '21:30', end: '23:30', count: 3 }
    ]
  }
};

test('resolveCurrentSlot: 全局窗外但落在岗位自定义时段 → 仍命中该 slot', () => {
  const plan = planWith(EVENING_META);
  const evening = new Date('2026-07-01T19:00:00');
  const { slot, withinWindow } = resolveCurrentSlot(plan, evening);
  assert.equal(slot?.id, 1);
  assert.equal(withinWindow, true);
});

test('resolveCurrentSlot: 全局窗与自定义窗之间的间隙 → slot 不命中但 withinWindow 为真(跨度语义)', () => {
  const plan = planWith(EVENING_META);
  const gap = new Date('2026-07-01T18:10:00');
  const { slot, withinWindow } = resolveCurrentSlot(plan, gap);
  assert.equal(slot, null);
  assert.equal(withinWindow, true);
});

test('resolveCurrentSlot: 最后一个自定义窗之后 → 不命中且出窗', () => {
  const plan = planWith(EVENING_META);
  const late = new Date('2026-07-01T23:45:00');
  const { slot, withinWindow } = resolveCurrentSlot(plan, late);
  assert.equal(slot, null);
  assert.equal(withinWindow, false);
});

test('resolveCurrentSlot: 无自定义时段时行为与现状一致', () => {
  const plan = planWith({});
  const evening = new Date('2026-07-01T19:00:00');
  const { slot, withinWindow } = resolveCurrentSlot(plan, evening);
  assert.equal(slot, null);
  assert.equal(withinWindow, false);
});

// ── budget-dispatcher:窗口门控 + wait 语义 ──────────────────────────────────

const W1 = { start: 18 * 60 + 30, end: 21 * 60, count: 5, startText: '18:30', endText: '21:00' };
const W2 = { start: 21 * 60 + 30, end: 23 * 60 + 30, count: 3, startText: '21:30', endText: '23:30' };

function customItem(overrides = {}) {
  return {
    job: { id: 103, job_key: 'sales' },
    position: 1,
    targetCount: 8,
    completedGreeted: 0,
    greetWindows: [{ ...W1, greeted: 0 }, { ...W2, greeted: 0 }],
    ...overrides
  };
}

function systemItem(overrides = {}) {
  return {
    job: { id: 101, job_key: 'backend' },
    position: 0,
    targetCount: 10,
    completedGreeted: 10,
    activeWindow: { start: 9 * 60, end: 18 * 60 },
    ...overrides
  };
}

test('pickNextSlotJob: 窗口内的 custom 岗可跑,batch=min(窗口剩余, cap)', () => {
  const d = pickNextSlotJob({ items: [systemItem(), customItem()], nowMinute: 19 * 60 });
  assert.equal(d.action, 'run');
  assert.equal(d.item.job.id, 103);
  assert.equal(d.batchSize, 5);
  assert.equal(d.window.startText, '18:30');
});

test('pickNextSlotJob: 窗口剩余超过 cap 时按 cap 截断', () => {
  const item = customItem({ greetWindows: [{ ...W1, count: 20, greeted: 2 }] });
  const d = pickNextSlotJob({ items: [item], nowMinute: 19 * 60, batchHardCap: 8 });
  assert.equal(d.batchSize, 8);
});

test('pickNextSlotJob: 不在窗口内但有未来未完工窗口 → wait(绝不 done)', () => {
  const d = pickNextSlotJob({ items: [systemItem(), customItem()], nowMinute: 21 * 60 + 10 });
  assert.equal(d.action, 'wait');
});

test('pickNextSlotJob: 当前窗已打满 → 未来窗未到也 wait', () => {
  const item = customItem({ greetWindows: [{ ...W1, greeted: 5 }, { ...W2, greeted: 0 }] });
  const d = pickNextSlotJob({ items: [item], nowMinute: 19 * 60 });
  assert.equal(d.action, 'wait');
});

test('pickNextSlotJob: 窗口 exhausted(跑空)后同窗不再派发,未来窗仍 wait', () => {
  const item = customItem({ greetWindows: [{ ...W1, greeted: 2, exhausted: true }, { ...W2, greeted: 0 }] });
  const d = pickNextSlotJob({ items: [item], nowMinute: 19 * 60 });
  assert.equal(d.action, 'wait');
});

test('pickNextSlotJob: 全部窗口已打满/跑空/过点 → done', () => {
  const item = customItem({ greetWindows: [{ ...W1, greeted: 5 }, { ...W2, greeted: 1, exhausted: true }] });
  const d = pickNextSlotJob({ items: [item], nowMinute: 23 * 60 + 45 });
  assert.equal(d.action, 'done');
});

test('pickNextSlotJob: system 岗全局窗已过不再补打;未满额的 custom 岗窗口内正常轮到', () => {
  const sys = systemItem({ completedGreeted: 4 }); // 还剩 6,但已过 18:00
  const d = pickNextSlotJob({ items: [sys, customItem()], nowMinute: 19 * 60 });
  assert.equal(d.action, 'run');
  assert.equal(d.item.job.id, 103);
});

test('pickNextSlotJob: system 岗全局窗未到(清晨自定义窗场景)→ wait 不误 done', () => {
  const sys = systemItem({ completedGreeted: 0 });
  const morning = customItem({
    greetWindows: [{ start: 7 * 60, end: 8 * 60, count: 2, startText: '07:00', endText: '08:00', greeted: 2 }]
  });
  const d = pickNextSlotJob({ items: [sys, morning], nowMinute: 7 * 60 + 30 });
  assert.equal(d.action, 'wait');
});

test('pickNextSlotJob: 不带 nowMinute(旧调用)→ custom 岗不可跑,system 岗行为与旧版一致', () => {
  const sys = systemItem({ completedGreeted: 3 });
  const d = pickNextSlotJob({ items: [customItem(), sys] });
  assert.equal(d.action, 'run');
  assert.equal(d.item.job.id, 101);
  assert.equal(d.batchSize, 7);
});

test('pickNextSlotJob: 无限量岗(无 targetCount 键)保留 unbounded 语义', () => {
  // 与原实现语义一致:undefined → Number(undefined)=NaN → 无限量;显式 null 会被 Number(null)=0 当作 0
  const d = pickNextSlotJob({ items: [{ job: { id: 9 }, position: 0 }] });
  assert.equal(d.action, 'run');
  assert.equal(d.batchSize, null);
});

test('pickNextSlotJob: custom 岗日级剩余(Σcount-全天已打)小于窗口剩余 → batch 按日级截短', () => {
  // 当天改配置前已按旧配置打过 5 个(窗口账本不含它们),Σcount=8 → 只准再补 3,不双计数
  const item = customItem({ completedGreeted: 5 });
  const d = pickNextSlotJob({ items: [item], nowMinute: 19 * 60 });
  assert.equal(d.action, 'run');
  assert.equal(d.batchSize, 3);
});

test('pickNextSlotJob: custom 岗全天已打满 Σcount → 不派发,未来窗口也不为其 wait', () => {
  const item = customItem({ completedGreeted: 8 }); // 窗口账本全 0,但日级预算已花完
  const d = pickNextSlotJob({ items: [item], nowMinute: 19 * 60 });
  assert.equal(d.action, 'done');
});

test('pickNextSlotJob: custom 岗缺 targetCount(防御)→ 日级闸不生效,仍按窗口账本派发', () => {
  const item = customItem({ targetCount: undefined, completedGreeted: 99 });
  const d = pickNextSlotJob({ items: [item], nowMinute: 19 * 60 });
  assert.equal(d.action, 'run');
  assert.equal(d.batchSize, 5);
});

// ── followup-loop-pure:主投筛选匹配语义 ─────────────────────────────────────

const PANEL = {
  name: '张三',
  gender: '男',
  age: '28岁',
  experience: '8年',
  degree: '本科',
  expectedCity: '上海',
  expectedPosition: 'Java后端工程师',
  expectedSalary: '10-20K',
  expect: '上海 · Java后端工程师 10-20K'
};

test('evaluateInboundFilters: 空配置/空面板一律放行', () => {
  assert.equal(evaluateInboundFilters(null, PANEL).definitiveMismatch, false);
  assert.equal(evaluateInboundFilters({}, null).definitiveMismatch, false);
  assert.equal(evaluateInboundFilters({}, PANEL).definitiveMismatch, false);
});

test('evaluateInboundFilters: 年龄区间命中/不命中,缺失放行', () => {
  assert.equal(evaluateInboundFilters({ ageMin: 25, ageMax: 35 }, PANEL).definitiveMismatch, false);
  const low = evaluateInboundFilters({ ageMin: 30 }, PANEL);
  assert.deepEqual(low.reasons, ['age_min_mismatch']);
  const high = evaluateInboundFilters({ ageMax: 25 }, PANEL);
  assert.deepEqual(high.reasons, ['age_max_mismatch']);
  assert.equal(evaluateInboundFilters({ ageMin: 30 }, { ...PANEL, age: '' }).definitiveMismatch, false);
});

test('evaluateInboundFilters: 性别精确匹配,缺失放行', () => {
  assert.equal(evaluateInboundFilters({ gender: '男' }, PANEL).definitiveMismatch, false);
  assert.deepEqual(evaluateInboundFilters({ gender: '女' }, PANEL).reasons, ['gender_mismatch']);
  assert.equal(evaluateInboundFilters({ gender: '女' }, { ...PANEL, gender: '' }).definitiveMismatch, false);
});

test('evaluateInboundFilters: 学历命中任一即通过,复合枚举展开,缺失放行', () => {
  assert.equal(evaluateInboundFilters({ degree: ['大专', '本科'] }, PANEL).definitiveMismatch, false);
  assert.deepEqual(evaluateInboundFilters({ degree: ['硕士', '博士'] }, PANEL).reasons, ['degree_mismatch']);
  assert.equal(evaluateInboundFilters({ degree: ['中专/中技'] }, { ...PANEL, degree: '中技' }).definitiveMismatch, false);
  assert.equal(evaluateInboundFilters({ degree: ['硕士'] }, { ...PANEL, degree: '' }).definitiveMismatch, false);
});

test('evaluateInboundFilters: 期望城市白名单精确匹配(多城命中其一即过),缺失放行', () => {
  assert.equal(evaluateInboundFilters({ expectCityWhitelist: ['上海'] }, PANEL).definitiveMismatch, false);
  assert.deepEqual(evaluateInboundFilters({ expectCityWhitelist: ['北京'] }, PANEL).reasons, ['city_mismatch']);
  assert.equal(
    evaluateInboundFilters({ expectCityWhitelist: ['北京'] }, { ...PANEL, expectedCity: '上海 & 北京' }).definitiveMismatch,
    false
  );
  assert.equal(
    evaluateInboundFilters({ expectCityWhitelist: ['北京'] }, { ...PANEL, expectedCity: '', expect: '' }).definitiveMismatch,
    false
  );
});

test('evaluateInboundFilters: 期望岗位子串匹配,字段空放行', () => {
  assert.equal(evaluateInboundFilters({ expectPositionWhitelist: ['java'] }, PANEL).definitiveMismatch, false);
  assert.deepEqual(
    evaluateInboundFilters({ expectPositionWhitelist: ['销售'] }, PANEL).reasons,
    ['position_mismatch']
  );
  assert.equal(
    evaluateInboundFilters({ expectPositionWhitelist: ['销售'] }, { ...PANEL, expectedPosition: '' }).definitiveMismatch,
    false
  );
});

test('evaluateInboundFilters: 期望薪资区间有交集即通过,面议/缺失放行', () => {
  assert.equal(evaluateInboundFilters({ salary: '10-20K' }, PANEL).definitiveMismatch, false);
  assert.equal(evaluateInboundFilters({ salary: '20-50K' }, PANEL).definitiveMismatch, false); // 20K 边界交集
  assert.deepEqual(evaluateInboundFilters({ salary: '3-5K' }, PANEL).reasons, ['salary_mismatch']);
  assert.equal(
    evaluateInboundFilters({ salary: '3-5K' }, { ...PANEL, expectedSalary: '面议', expect: '上海 · Java 面议' }).definitiveMismatch,
    false
  );
});

test('evaluateInboundFilters: 经验桶命中任一即通过,解析不出放行', () => {
  assert.equal(evaluateInboundFilters({ experience: ['5-10年'] }, PANEL).definitiveMismatch, false);
  assert.deepEqual(evaluateInboundFilters({ experience: ['1-3年'] }, PANEL).reasons, ['experience_mismatch']);
  assert.equal(evaluateInboundFilters({ experience: ['在校/应届'] }, { ...PANEL, experience: '应届生' }).definitiveMismatch, false);
  assert.equal(evaluateInboundFilters({ experience: ['1-3年'] }, { ...PANEL, experience: '未知格式' }).definitiveMismatch, false);
});

test('parseExperienceYearsRange/matchesExperienceFilters: 边界语义', () => {
  assert.deepEqual(parseExperienceYearsRange('应届生'), { student: true });
  assert.deepEqual(parseExperienceYearsRange('8年'), { min: 8, max: 8, maxExclusive: false });
  assert.deepEqual(parseExperienceYearsRange('1年以内'), { min: 0, max: 1, maxExclusive: true });
  assert.deepEqual(parseExperienceYearsRange('10年以上'), { min: 10, max: Number.POSITIVE_INFINITY, maxExclusive: false });
  // '3年' 归 3-5 年桶(半开区间),不归 1-3 年
  assert.equal(matchesExperienceFilters('3年', ['3-5年']), true);
  assert.equal(matchesExperienceFilters('3年', ['1-3年']), false);
  // '1年以内' 不命中 1-3 年桶(上界开)
  assert.equal(matchesExperienceFilters('1年以内', ['1-3年']), false);
  assert.equal(matchesExperienceFilters('1年以内', ['1年以内']), true);
  // '10年以上' 命中 10年以上,不命中 5-10 年
  assert.equal(matchesExperienceFilters('10年以上', ['10年以上']), true);
  assert.equal(matchesExperienceFilters('10年以上', ['5-10年']), false);
  // 学生不命中数字桶
  assert.equal(matchesExperienceFilters('在校生', ['1-3年']), false);
});

test('matchesExpectPositionWhitelist: 大小写不敏感子串', () => {
  assert.equal(matchesExpectPositionWhitelist('Java后端工程师', ['JAVA']), true);
  assert.equal(matchesExpectPositionWhitelist('Java后端工程师', ['前端']), false);
  assert.equal(matchesExpectPositionWhitelist('', ['前端']), true);
  assert.equal(matchesExpectPositionWhitelist('Java后端工程师', []), true);
});

// ── job-service:inbound_filters 白名单清洗 ──────────────────────────────────

test('sanitizeInboundFilters: 全默认 → null(未配置)', () => {
  assert.equal(sanitizeInboundFilters(null), null);
  assert.equal(sanitizeInboundFilters({}), null);
  assert.equal(sanitizeInboundFilters({
    ageMin: 16, ageMax: 99, gender: '', degree: [], expectCityWhitelist: [],
    expectPositionWhitelist: [], salary: '', experience: []
  }), null);
});

test('sanitizeInboundFilters: 只保留非默认合法值,去重/裁剪/出界归默认', () => {
  const out = sanitizeInboundFilters({
    ageMin: 10,           // 出界(<16)→ 按不限处理,不落
    ageMax: 45.6,         // round 46
    gender: '男',
    degree: ['本科', '本科', '野鸡枚举'],
    expectCityWhitelist: [' 上海 ', '上海', ''],
    expectPositionWhitelist: ['销售'],
    salary: '10-20K',
    experience: ['1-3年', '非法']
  });
  assert.deepEqual(out, {
    ageMax: 46,
    gender: '男',
    degree: ['本科'],
    expectCityWhitelist: ['上海'],
    expectPositionWhitelist: ['销售'],
    salary: '10-20K',
    experience: ['1-3年']
  });
});

test('sanitizeInboundFilters: ageMin>ageMax 视为无效,整个年龄条件按不限处理', () => {
  const out = sanitizeInboundFilters({ ageMin: 40, ageMax: 30, gender: '女' });
  assert.deepEqual(out, { gender: '女' });
});

test('sanitizeInboundFilters: 前端清空输入漏出的 ageMax=0 按不限处理,绝不 clamp 成硬上限', () => {
  // Number('')===0 这类值若被 clamp 成 ageMax:16,会静默误杀几乎全部主投候选人
  assert.equal(sanitizeInboundFilters({ ageMin: 0, ageMax: 0 }), null);
  assert.deepEqual(sanitizeInboundFilters({ ageMax: 0, gender: '男' }), { gender: '男' });
});

test('sanitizeInboundFilters: 非法枚举全被清掉后仍为 null', () => {
  assert.equal(sanitizeInboundFilters({ gender: '未知', salary: '1-2K', degree: ['x'], experience: ['y'] }), null);
});
