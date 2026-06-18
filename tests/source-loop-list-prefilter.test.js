const test = require('node:test');
const assert = require('node:assert/strict');

const {
  evaluateListPrefilter,
  evaluateListPrefilterPage,
  evaluateTagMatch,
  buildCityMatchSet,
  parseListPrefilterVerdict,
  parseBatchVerdicts
} = require('../src/services/source-loop-list-prefilter');

function makeStubLlm(handler) {
  let callCount = 0;
  const calls = [];
  return {
    async chat(args) {
      callCount += 1;
      calls.push(args);
      return handler(args);
    },
    get callCount() { return callCount; },
    get calls() { return calls; }
  };
}

test('全部留空 → skip=false, source=pass-through, LLM 不被调用', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '张三', city: '上海', expectPosition: '前端' },
    config: { expectCityWhitelist: [], expectPositionWhitelist: [], llmPrompt: '' },
    llmEvaluator: llm
  });
  assert.equal(result.skip, false);
  assert.equal(result.source, 'pass-through');
  assert.equal(result.verdict, 'pass');
  assert.equal(llm.callCount, 0);
});

test('候选人活跃度白名单不命中 → 列表初筛硬跳过且不调 LLM', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '张三', city: '上海', expectPosition: '前端', activeText: '今日活跃' },
    config: { candidateActivityWhitelist: ['在线', '刚刚活跃'], llmPrompt: '匹配即可' },
    llmEvaluator: llm
  });
  assert.equal(result.skip, true);
  assert.equal(result.source, 'activity');
  assert.equal(result.verdict, 'reject');
  assert.equal(result.reason, 'activity_not_in_whitelist');
  assert.equal(llm.callCount, 0);
});

test('候选人活跃度白名单命中在线 → 放行且不调 LLM', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '李四', city: '上海', expectPosition: '前端', activeText: '在线' },
    config: { candidateActivityWhitelist: ['在线', '刚刚活跃'], llmPrompt: '' },
    llmEvaluator: llm
  });
  assert.equal(result.skip, false);
  assert.equal(result.source, 'activity');
  assert.equal(result.verdict, 'pass');
  assert.equal(result.reason, 'activity_match');
  assert.equal(llm.callCount, 0);
});

test('tag whitelist 命中（city + position 都满足）→ source=tag, 不调 LLM', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '张三', city: '上海', expectPosition: 'Java 工程师' },
    config: {
      expectCityWhitelist: ['上海', '北京'],
      expectPositionWhitelist: ['Java', 'Python'],
      llmPrompt: '匹配标准...'
    },
    llmEvaluator: llm
  });
  assert.equal(result.skip, false);
  assert.equal(result.source, 'tag');
  assert.equal(result.verdict, 'pass');
  assert.equal(llm.callCount, 0);
});

test('city 不匹配 → 硬排除 reject(source=tag), position 命中 / 配了 LLM 都不翻案', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '李四', city: '深圳', expectPosition: 'Java 工程师' },
    config: {
      expectCityWhitelist: ['上海', '北京'],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '医疗 SaaS 销售'
    },
    llmEvaluator: llm
  });
  assert.equal(result.skip, true);
  assert.equal(result.source, 'tag');
  assert.equal(result.verdict, 'reject');
  assert.equal(result.reason, 'city_not_in_whitelist');
  assert.equal(llm.callCount, 0);
});

// 城市变硬排除后,以下"走 LLM / fall-open"的路径改用 position 失败(仍是软语义)来
// 制造 tag-miss —— city 命中或无 city 规则,确保不被城市硬排除提前短路。
test('position 失败(city 命中) + LLM 判 reject → skip=true, source=llm', async () => {
  const llm = makeStubLlm(() => JSON.stringify({ verdict: 'reject', reason: '跳槽频繁' }));
  const result = await evaluateListPrefilter({
    candidate: { name: '王五', city: '上海', expectPosition: '产品经理' },
    config: {
      expectCityWhitelist: ['上海'],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '只要 Java 后端'
    },
    llmEvaluator: llm
  });
  assert.equal(result.skip, true);
  assert.equal(result.source, 'llm');
  assert.equal(result.verdict, 'reject');
  assert.equal(result.reason, '跳槽频繁');
});

test('position 失败 + LLM prompt 未配置 → fall-pass (skip=false, source=fall-open)', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '赵六', city: '广州', expectPosition: '设计师' },
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: ''
    },
    llmEvaluator: llm
  });
  assert.equal(result.skip, false);
  assert.equal(result.source, 'fall-open');
  assert.equal(result.verdict, 'pass');
  assert.equal(llm.callCount, 0);
});

test('LLM 抛错 → fall-pass + reason 含 llm_error', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm_request_timeout:30000ms'); });
  const result = await evaluateListPrefilter({
    candidate: { name: '钱七', city: '南京', expectPosition: '运营' },
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(result.skip, false);
  assert.equal(result.source, 'fall-open');
  assert.equal(result.verdict, 'pass');
  assert.match(result.reason, /^llm_error:/);
});

test('LLM 返回非法 JSON → fall-pass + reason 含 llm_parse_failed', async () => {
  const llm = makeStubLlm(() => 'not a valid json');
  const result = await evaluateListPrefilter({
    candidate: { name: '孙八', city: '武汉', expectPosition: '测试' },
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(result.skip, false);
  assert.equal(result.source, 'fall-open');
  assert.equal(result.verdict, 'pass');
  assert.match(result.reason, /^llm_parse_failed:/);
});

test('候选人 city 字段为空 → 该规则 fail-open（即视为通过城市规则）', () => {
  const m = evaluateTagMatch(
    { city: '', expectPosition: 'Java' },
    ['上海'],
    ['Java']
  );
  assert.equal(m.ruled, true);
  assert.equal(m.cityPass, true);
  assert.equal(m.positionPass, true);
  assert.equal(m.matched, true);
});

test('parseListPrefilterVerdict 支持 ```json 包裹', () => {
  const decision = parseListPrefilterVerdict('```json\n{"verdict":"pass","reason":"匹配"}\n```');
  assert.equal(decision.verdict, 'pass');
  assert.equal(decision.reason, '匹配');
});

test('parseListPrefilterVerdict 非法 verdict 抛错', () => {
  assert.throws(() => parseListPrefilterVerdict('{"verdict":"maybe"}'), /llm_parse_failed:invalid_verdict/);
});

// ============================================================================
// Batch evaluator tests — evaluateListPrefilterPage
// ============================================================================

test('batch: 空 candidates → 空 map, LLM 不被调用', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [],
    config: { expectCityWhitelist: ['上海'], expectPositionWhitelist: ['Java'], llmPrompt: '某条件' },
    llmEvaluator: llm
  });
  assert.equal(map.size, 0);
  assert.equal(stats.total, 0);
  assert.equal(llm.callCount, 0);
});

test('batch: 全部规则空 → 所有候选人 pass-through, LLM 不被调用', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const { map } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '上海', expectPosition: 'Java' },
      { geekId: 'g2', name: 'B', city: '北京', expectPosition: '前端' }
    ],
    config: { expectCityWhitelist: [], expectPositionWhitelist: [], llmPrompt: '' },
    llmEvaluator: llm
  });
  assert.equal(map.size, 2);
  assert.equal(map.get('g1').source, 'pass-through');
  assert.equal(map.get('g2').source, 'pass-through');
  assert.equal(llm.callCount, 0);
});

test('batch: 全部 tag-pass → 无 LLM 调用, 都 source=tag', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '上海', expectPosition: 'Java 工程师' },
      { geekId: 'g2', name: 'B', city: '北京', expectPosition: 'Python' }
    ],
    config: {
      expectCityWhitelist: ['上海', '北京'],
      expectPositionWhitelist: ['Java', 'Python'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'tag');
  assert.equal(map.get('g2').source, 'tag');
  assert.equal(stats.tagPass, 2);
  assert.equal(llm.callCount, 0);
});

test('batch: tag-miss(city 命中, position 失败) 子集走 1 次 LLM, verdict 按 index 对齐', async () => {
  const llm = makeStubLlm(() => JSON.stringify([
    { index: 1, verdict: 'pass', reason: 'ok' },
    { index: 2, verdict: 'reject', reason: '不合适' }
  ]));
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '上海', expectPosition: 'Java' },     // tag-pass
      { geekId: 'g2', name: 'B', city: '上海', expectPosition: 'PM' },        // city 命中/position miss → tag-miss → LLM index 1
      { geekId: 'g3', name: 'C', city: '上海', expectPosition: 'Designer' }   // city 命中/position miss → tag-miss → LLM index 2
    ],
    config: {
      expectCityWhitelist: ['上海'],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '只要 Java'
    },
    llmEvaluator: llm
  });
  assert.equal(llm.callCount, 1, '一次 batch LLM 调用');
  assert.equal(map.get('g1').source, 'tag');
  assert.equal(map.get('g2').source, 'llm');
  assert.equal(map.get('g2').skip, false);
  assert.equal(map.get('g3').source, 'llm');
  assert.equal(map.get('g3').skip, true);
  assert.equal(stats.tagPass, 1);
  assert.equal(stats.llmPass, 1);
  assert.equal(stats.llmReject, 1);
});

test('batch: tag-miss 但无 LLM prompt → 全部 fall-pass, 无 LLM 调用', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '深圳', expectPosition: 'PM' },
      { geekId: 'g2', name: 'B', city: '杭州', expectPosition: 'Designer' }
    ],
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: ''
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'fall-open');
  assert.equal(map.get('g2').source, 'fall-open');
  assert.equal(stats.fallOpen, 2);
  assert.equal(llm.callCount, 0);
});

test('batch: LLM 抛错 → tag-miss 全部 fall-pass + reason=llm_error', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm_request_timeout:30000ms'); });
  const { map, stats, llmError } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '深圳', expectPosition: 'PM' },
      { geekId: 'g2', name: 'B', city: '杭州', expectPosition: 'Designer' }
    ],
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'fall-open');
  assert.equal(map.get('g2').source, 'fall-open');
  assert.match(map.get('g1').reason, /^llm_error:/);
  assert.equal(stats.fallOpen, 2);
  assert.ok(llmError);
});

test('batch: LLM 返回非数组 → tag-miss 全部 fall-pass + llm_parse_failed', async () => {
  const llm = makeStubLlm(() => JSON.stringify({ verdict: 'pass' }));
  const { map, llmParseError } = await evaluateListPrefilterPage({
    candidates: [{ geekId: 'g1', name: 'A', city: '深圳', expectPosition: 'PM' }],
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'fall-open');
  assert.match(map.get('g1').reason, /^llm_parse_failed:not_array/);
  assert.ok(llmParseError);
});

test('batch: LLM 返回部分数组 → 缺失 index 的 candidate fall-pass', async () => {
  const llm = makeStubLlm(() => JSON.stringify([
    { index: 1, verdict: 'reject', reason: '不行' }
    // index 2 缺失
  ]));
  const { map } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '深圳', expectPosition: 'PM' },
      { geekId: 'g2', name: 'B', city: '杭州', expectPosition: 'Designer' }
    ],
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'llm');
  assert.equal(map.get('g1').skip, true);
  assert.equal(map.get('g2').source, 'fall-open');
  assert.equal(map.get('g2').reason, 'llm_missing_entry_fall_open');
});

test('batch: LLM 返回越界 / 非法 verdict → 该 entry 被忽略, 走 fall-pass', async () => {
  const llm = makeStubLlm(() => JSON.stringify([
    { index: 5, verdict: 'reject', reason: '越界' },
    { index: 1, verdict: 'maybe', reason: '非法 verdict' }
  ]));
  const { map } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '深圳', expectPosition: 'PM' }
    ],
    config: {
      expectCityWhitelist: [],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'fall-open');
});

test('batch: 缺 geekId 的候选人被跳过, 不进 map', async () => {
  const llm = makeStubLlm(() => JSON.stringify([{ index: 1, verdict: 'pass' }]));
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [
      { name: 'no_id' },  // 没 geekId
      { geekId: 'g1', name: 'A', city: '深圳', expectPosition: 'PM' }
    ],
    config: {
      expectCityWhitelist: ['上海'],
      expectPositionWhitelist: [],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.size, 1);
  assert.ok(map.has('g1'));
  assert.equal(stats.skippedNoGeekId, 1);
});

test('parseBatchVerdicts 支持 ```json 包裹 + 乱序 index', () => {
  const m = parseBatchVerdicts('```json\n[{"index":2,"verdict":"pass"},{"index":1,"verdict":"reject"}]\n```', 2);
  assert.equal(m.size, 2);
  assert.equal(m.get(1).verdict, 'reject');
  assert.equal(m.get(2).verdict, 'pass');
});

// ============================================================================
// City→districts expansion tests
// ============================================================================

test('buildCityMatchSet: 市条目展开成 "市本身 + 全部下辖区"', () => {
  const set = buildCityMatchSet(['北京']);
  assert.ok(set.has('北京'));
  assert.ok(set.has('西城区'));
  assert.ok(set.has('海淀区'));
  assert.ok(set.has('朝阳区'));
  assert.ok(!set.has('深圳'));
});

test('buildCityMatchSet: 区条目不会反向带出父市', () => {
  const set = buildCityMatchSet(['西城区']);
  assert.ok(set.has('西城区'));
  assert.ok(!set.has('北京'));
});

test('buildCityMatchSet: 多条目合并', () => {
  const set = buildCityMatchSet(['上海', '深圳']);
  assert.ok(set.has('上海'));
  assert.ok(set.has('深圳'));
  assert.ok(set.has('黄浦区'));  // 上海下辖
  assert.ok(set.has('浦东新区')); // 上海下辖
});

test('buildCityMatchSet: 未知城市保留原值', () => {
  const set = buildCityMatchSet(['NotARealCity']);
  assert.ok(set.has('NotARealCity'));
  assert.equal(set.size, 1);
});

test('evaluateTagMatch: 白名单 [北京] + candidate.city=西城区 → 命中(父市覆盖下辖区)', () => {
  const m = evaluateTagMatch(
    { city: '西城区', expectPosition: 'Java' },
    ['北京'],
    ['Java']
  );
  assert.equal(m.ruled, true);
  assert.equal(m.cityPass, true);
  assert.equal(m.matched, true);
});

test('evaluateTagMatch: 白名单 [西城区] + candidate.city=北京 → 不命中(子区不反向覆盖父市)', () => {
  const m = evaluateTagMatch(
    { city: '北京', expectPosition: 'Java' },
    ['西城区'],
    ['Java']
  );
  assert.equal(m.cityPass, false);
  assert.equal(m.matched, false);
});

test('evaluateTagMatch: 白名单 [北京] + candidate.city=朝阳区 → 命中(BOSS 实测大多是市级,这条覆盖偶发区级返回)', () => {
  const m = evaluateTagMatch(
    { city: '朝阳区', expectPosition: 'Java' },
    ['北京'],
    ['Java']
  );
  assert.equal(m.matched, true);
});

test('evaluateTagMatch: 多城期望 city="杭州 & 北京" + 白名单 [北京] → 命中(任一城市在白名单即放行)', () => {
  const m = evaluateTagMatch(
    { city: '杭州 & 北京', expectPosition: 'AI产品经理' },
    ['北京'],
    ['AI产品经理']
  );
  assert.equal(m.cityPass, true);
  assert.equal(m.matched, true);
});

test('evaluateTagMatch: 多城期望全不在白名单 → 不命中', () => {
  const m = evaluateTagMatch(
    { city: '杭州 & 北京', expectPosition: 'AI产品经理' },
    ['深圳'],
    ['AI产品经理']
  );
  assert.equal(m.cityPass, false);
  assert.equal(m.matched, false);
});

test('evaluateTagMatch: 多城分隔符 、 / , ， 均支持', () => {
  for (const raw of ['杭州、北京', '杭州/北京', '杭州,北京', '杭州，北京']) {
    const m = evaluateTagMatch({ city: raw, expectPosition: 'Java' }, ['北京'], ['Java']);
    assert.equal(m.cityPass, true, `should pass: ${raw}`);
  }
});

test('evaluateTagMatch: 白名单 [北京] + candidate.city=深圳 → 不命中(不同市)', () => {
  const m = evaluateTagMatch(
    { city: '深圳', expectPosition: 'Java' },
    ['北京'],
    ['Java']
  );
  assert.equal(m.cityPass, false);
  assert.equal(m.matched, false);
});

test('evaluateListPrefilterPage: city 不命中 → 硬排除 reject + 计入 tagCityReject, 配了 LLM 也不调', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '北京', expectPosition: 'Java' },   // 命中 → pass
      { geekId: 'g2', name: 'B', city: '上海', expectPosition: 'Java' }    // 不命中 → 硬拒
    ],
    config: {
      expectCityWhitelist: ['北京'],
      expectPositionWhitelist: [],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'tag');
  assert.equal(map.get('g1').skip, false);
  assert.equal(map.get('g2').source, 'tag');
  assert.equal(map.get('g2').skip, true);
  assert.equal(map.get('g2').reason, 'city_not_in_whitelist');
  assert.equal(stats.tagCityReject, 1);
  assert.equal(llm.callCount, 0);
});

test('evaluateTagMatch: position 关键词大小写不敏感(HR 配 "java" 命中候选人 "Java 工程师")', () => {
  const m = evaluateTagMatch(
    { city: '北京', expectPosition: 'Java 工程师' },
    ['北京'],
    ['java']
  );
  assert.equal(m.positionPass, true);
  assert.equal(m.matched, true);
});

test('evaluateTagMatch: position 关键词大小写反向(HR 配 "JAVA" 命中候选人 "java 后端")', () => {
  const m = evaluateTagMatch(
    { city: '北京', expectPosition: 'java 后端' },
    ['北京'],
    ['JAVA']
  );
  assert.equal(m.positionPass, true);
  assert.equal(m.matched, true);
});

test('evaluateTagMatch: 多关键词混大小写,任一命中即 pass', () => {
  // HR 配 ['AI', 'java'](生产真实数据形态),候选人 expectPosition='Java 后端' 应通过
  const m = evaluateTagMatch(
    { city: '北京', expectPosition: 'Java 后端工程师' },
    ['北京'],
    ['AI', 'java']
  );
  assert.equal(m.positionPass, true);
  assert.equal(m.matched, true);
});

test('evaluateTagMatch: 关键词与候选人无重叠 → 不命中(大小写不影响 negative 路径)', () => {
  const m = evaluateTagMatch(
    { city: '北京', expectPosition: '产品经理' },
    ['北京'],
    ['Java', 'AI']
  );
  assert.equal(m.positionPass, false);
  assert.equal(m.matched, false);
});

test('evaluateTagMatch: 中文关键词不受 toLowerCase 影响', () => {
  const m = evaluateTagMatch(
    { city: '北京', expectPosition: 'AI 算法工程师' },
    ['北京'],
    ['算法']
  );
  assert.equal(m.positionPass, true);
  assert.equal(m.matched, true);
});

test('evaluateListPrefilterPage: 白名单 [北京] 整页混市/区候选人 → 全部 tag-pass, 不调 LLM', async () => {
  const llm = makeStubLlm(() => { throw new Error('llm should not be called'); });
  const { map, stats } = await evaluateListPrefilterPage({
    candidates: [
      { geekId: 'g1', name: 'A', city: '北京', expectPosition: 'Java' },
      { geekId: 'g2', name: 'B', city: '西城区', expectPosition: 'Java 工程师' },
      { geekId: 'g3', name: 'C', city: '海淀区', expectPosition: 'Java 后端' }
    ],
    config: {
      expectCityWhitelist: ['北京'],
      expectPositionWhitelist: ['Java'],
      llmPrompt: '某条件'
    },
    llmEvaluator: llm
  });
  assert.equal(map.get('g1').source, 'tag');
  assert.equal(map.get('g2').source, 'tag');
  assert.equal(map.get('g3').source, 'tag');
  assert.equal(stats.tagPass, 3);
  assert.equal(llm.callCount, 0);
});
