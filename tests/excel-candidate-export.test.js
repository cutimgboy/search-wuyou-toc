const test = require('node:test');
const assert = require('node:assert/strict');
const ExcelJS = require('exceljs');

const { buildCandidateExportWorkbook } = require('../src/services/excel-candidate-export');

const SAMPLE_RECORD = {
  id: 42,
  name: '张三',
  boss_encrypt_geek_id: 'enc_a1b2c3',
  job_name: 'Java高级后端工程师',
  gender: '男',
  age: '28岁',
  education: '本科',
  experience: '5年',
  city: '北京',
  lifecycle_status: 'responded',
  phone: '138****8001',
  wechat: 'zhangsan01',
  phone_collected_at: '2026-05-18T02:00:00.000Z',
  wechat_collected_at: '2026-05-18T03:00:00.000Z',
  created_at: '2026-05-18T01:32:00.000Z',
  last_activity_at: '2026-05-20T06:21:00.000Z',
  resume_received_at: '2026-05-19T08:45:00.000Z',
  resume_request_count: 2,
  guard_status: 'active',
  candidate_source_type: 'search',
  candidate_source_basis: 'source_run',
  plan_slot_type: 'greeting',
  plan_slot_start_minute: 480,
  plan_slot_end_minute: 600,
  plan_slot_run_date: '2026-05-20',
  hr_name: '王招聘'
};

async function readWorkbook(buffer) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.load(buffer);
  const sheet = wb.worksheets[0];
  const headerRow = sheet.getRow(1).values.slice(1);
  const firstDataRow = sheet.getRow(2).values.slice(1);
  return { sheet, headerRow, firstDataRow };
}

test('produces a non-empty xlsx buffer', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [SAMPLE_RECORD],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  assert.ok(Buffer.isBuffer(buffer), 'should return a Buffer');
  // xlsx magic bytes: PK\x03\x04 (zip header)
  assert.equal(buffer[0], 0x50);
  assert.equal(buffer[1], 0x4b);
  assert.equal(buffer[2], 0x03);
  assert.equal(buffer[3], 0x04);
});

test('includeHrName prepends "负责 HR" column at index 0', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [SAMPLE_RECORD],
    includeHrName: true,
    timezone: 'Asia/Shanghai'
  });
  const { headerRow, firstDataRow } = await readWorkbook(buffer);
  assert.equal(headerRow[0], '负责 HR');
  assert.equal(firstDataRow[0], '王招聘');
  // The candidate name should now be at index 1
  assert.equal(headerRow[1], '候选人');
  assert.equal(firstDataRow[1], '张三');
});

test('null / undefined / missing fields render as empty string (not "-" / "null")', async () => {
  const sparseRecord = {
    name: '李四',
    boss_encrypt_geek_id: 'enc_x',
    job_name: '面点师傅',
    // age / education / experience / city / phone / wechat all missing
    lifecycle_status: 'greeted',
    guard_status: 'active',
    resume_request_count: 0
    // created_at / last_activity_at / resume_received_at all missing
    // plan_slot_type missing => source_slot empty
  };
  const buffer = await buildCandidateExportWorkbook({
    records: [sparseRecord],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { sheet } = await readWorkbook(buffer);
  const row = sheet.getRow(2);
  // ExcelJS leaves undefined cells truly empty; reading them gives null/undefined.
  // We accept empty string OR null/undefined (representing "no value written").
  const isEmpty = (v) => v === '' || v === null || v === undefined;
  // gender (col 4), age (col 5), education (col 6), experience (col 7), city (col 8)
  assert.ok(isEmpty(row.getCell(4).value), `gender expected empty, got ${JSON.stringify(row.getCell(4).value)}`);
  assert.ok(isEmpty(row.getCell(5).value), `age expected empty, got ${JSON.stringify(row.getCell(5).value)}`);
  assert.ok(isEmpty(row.getCell(6).value));
  assert.ok(isEmpty(row.getCell(7).value));
  assert.ok(isEmpty(row.getCell(8).value));
  // phone (col 10), wechat (col 11), collected times (col 12/13)
  assert.ok(isEmpty(row.getCell(10).value));
  assert.ok(isEmpty(row.getCell(11).value));
  assert.ok(isEmpty(row.getCell(12).value));
  assert.ok(isEmpty(row.getCell(13).value));
  // 入库时间 (col 14), 最近互动 (col 15), 获得简历 (col 16)
  assert.ok(isEmpty(row.getCell(14).value));
  assert.ok(isEmpty(row.getCell(15).value));
  assert.ok(isEmpty(row.getCell(16).value));
  // 来源时段 (col 21)
  assert.ok(isEmpty(row.getCell(21).value));
  // resume_request_count = 0 stays as 0, not blank
  assert.equal(row.getCell(17).value, 0);
});

test('empty records array produces a workbook with only the header row', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { sheet, headerRow } = await readWorkbook(buffer);
  assert.equal(headerRow[0], '候选人');
  // No data rows beyond header
  assert.equal(sheet.actualRowCount, 1);
});

test('data row carries every visible field intact and in order', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [SAMPLE_RECORD],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { firstDataRow } = await readWorkbook(buffer);
  assert.deepEqual(firstDataRow, [
    '张三',
    'enc_a1b2c3',
    'Java高级后端工程师',
    '男',
    '28岁',
    '本科',
    '5年',
    '北京',
    '已回复',                       // lifecycle_status localized (matches list page)
    '138****8001',
    'zhangsan01',
    '2026/5/18 10:00:00',           // phone_collected_at
    '2026/5/18 11:00:00',           // wechat_collected_at
    '2026/5/18 09:32:00',           // created_at in Asia/Shanghai, toLocaleString('zh-CN') format
    '2026/5/20 14:21:00',           // last_activity_at
    '2026/5/19 16:45:00',           // resume_received_at
    2,
    '正常',                         // guard_status localized
    '主搜',                         // candidate_source_type localized
    'Plan 调度',                    // next_step derivation for responded
    '打招呼 08:00-10:00'            // source_slot: typeLabel + minutes range
  ]);
});

test('both candidate source exports as 主投', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [{ ...SAMPLE_RECORD, candidate_source_type: 'both' }],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { firstDataRow } = await readWorkbook(buffer);
  assert.equal(firstDataRow[18], '主投');
});

test('SQLite current_timestamp values export in Shanghai time', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [{
      ...SAMPLE_RECORD,
      phone_collected_at: '2026-05-17 16:10:00',
      wechat_collected_at: '2026-05-17 16:20:00',
      created_at: '2026-05-17 16:30:00',
      last_activity_at: '2026-05-17 16:45:00',
      resume_received_at: '2026-05-17 17:00:00'
    }],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { firstDataRow } = await readWorkbook(buffer);
  assert.equal(firstDataRow[11], '2026/5/18 00:10:00');
  assert.equal(firstDataRow[12], '2026/5/18 00:20:00');
  assert.equal(firstDataRow[13], '2026/5/18 00:30:00');
  assert.equal(firstDataRow[14], '2026/5/18 00:45:00');
  assert.equal(firstDataRow[15], '2026/5/18 01:00:00');
});

test('skipped candidates export skip reason from workflow metadata', async () => {
  const record = {
    ...SAMPLE_RECORD,
    lifecycle_status: 'skipped',
    guard_status: 'active',
    workflow_metadata: JSON.stringify({
      skipped: { reason: '候选人期望岗位为烘焙相关岗位，与本次招聘的普工岗位职能方向完全不匹配' },
      reasoning: 'fallback reason'
    })
  };
  const buffer = await buildCandidateExportWorkbook({
    records: [record],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { firstDataRow } = await readWorkbook(buffer);
  assert.equal(firstDataRow[8], '已跳过');
  assert.equal(firstDataRow[17], '正常');
  assert.equal(firstDataRow[19], '不合适，已跳过：候选人期望岗位为烘焙相关岗位，与本次招聘的普工岗位职能方向完全不匹配');
});

test('unsuitable recommend_filter reasons are exported as Chinese labels', async () => {
  const record = {
    ...SAMPLE_RECORD,
    guard_status: 'unsuitable',
    notes: 'recommend_filter:age_max_mismatch, degree_mismatch, city_mismatch',
    workflow_metadata: JSON.stringify({ filterGate: { reasons: ['age_max_mismatch'] } })
  };
  const buffer = await buildCandidateExportWorkbook({
    records: [record],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { firstDataRow } = await readWorkbook(buffer);
  assert.equal(firstDataRow[17], '不合适');
  assert.equal(firstDataRow[19], 'B 层推荐筛选：年龄高于筛选上限、学历不匹配、期望城市不匹配');
});

test('unsuitable recommend_filter reasons fall back to workflow metadata when notes are empty', async () => {
  const record = {
    ...SAMPLE_RECORD,
    guard_status: 'unsuitable',
    notes: '',
    workflow_metadata: JSON.stringify({ filterGate: { reasons: ['degree_mismatch', 'city_mismatch'] } })
  };
  const buffer = await buildCandidateExportWorkbook({
    records: [record],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { firstDataRow } = await readWorkbook(buffer);
  assert.equal(firstDataRow[19], 'B 层推荐筛选：学历不匹配、期望城市不匹配');
});

test('header row includes contact collection times (non-admin)', async () => {
  const buffer = await buildCandidateExportWorkbook({
    records: [SAMPLE_RECORD],
    includeHrName: false,
    timezone: 'Asia/Shanghai'
  });
  const { headerRow } = await readWorkbook(buffer);
  assert.deepEqual(headerRow, [
    '候选人',
    'Geek ID',
    '当前岗位',
    '性别',
    '年龄',
    '最高学历',
    '工作经验',
    '期望城市',
    '流程阶段',
    '电话',
    '微信',
    '获得手机号时间',
    '获得微信时间',
    '入库时间',
    '最近互动时间',
    '获得简历时间',
    '索简历次数',
    '风险标记',
    '主搜/主投',
    '下一步来源',
    '来源时段'
  ]);
});
