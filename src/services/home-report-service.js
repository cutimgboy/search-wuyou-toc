'use strict';

// HomeReportService — 首页工作台只读聚合(P1 端点后端,契约 docs/plans/home-workbench-impl-contract.md §A)
//
//   getReportTimeline({ bossAccountId, date }) → GET /api/toc/report-timeline(A2)
//   getReportByJob({ bossAccountId, date })    → GET /api/toc/report-byjob(A5)
//   getAgentStatus({ bossAccountId })          → GET /api/toc/agent-status(A3)
//
// 设计红线(契约 §D):纯数据聚合,全部从库只读重推,不碰 tick/寻源/复聊任何行为;
// 唯一的非 SQL 依赖是浏览器探活(CDP /json/version),做了 45s TTL 缓存,端点可安全进 5s 轮询。
// 构造注入 { pool, planService, repository, runtimeStateService, cdpFetch, clock } 便于测试桩。

const { TocAutomationRepository } = require('./toc-automation/repository');
const { PlanService } = require('./plan-service');
const { RuntimeStateService } = require('./runtime-state-service');
const { cdpFetch: defaultCdpFetch } = require('./cdp-fetch');
const {
  sqliteShanghaiDateExpr,
  resolveCurrentSlot,
  slotGreetPlanWindows,
  minuteOfDay
} = require('./toc-automation/helpers');
const { getLatestBossChatQuotaTotal } = require('./boss-rights-service');

// 本地计划目标兜底:当日 applicable_days 命中的 greeting slot 下 allocation 之和。
// 首页/report-stats 与 agent-status 会优先使用 BOSS 官方每日沟通总量;无权益快照时才调用它。
// allocation 对 custom 岗已被 plan-service 覆盖为各时段合计。无 active plan 或无命中 slot → 0。
function computeGreetTargetForDow(plan, dow) {
  if (!plan || plan.status !== 'active') return 0;
  let total = 0;
  for (const slot of plan.slots || []) {
    if (slot.slot_type !== 'greeting') continue;
    if (!slot.applicable_days?.[dow]) continue;
    for (const job of slot.jobs || []) {
      total += Math.max(0, Number(job.allocation) || 0);
    }
  }
  return total;
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// ?date=YYYY-MM-DD 缺省 → 服务端「今天」(机器本地时区,产品部署预期上海;
// 与 candidate-service.normalizeDateOnly 同口径,避免首页两端点各自过日界)。
function normalizeDateOnly(value, now = new Date()) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  return formatLocalDate(now);
}

// YYYY-MM-DD → JS getDay()(本地解析,日期部分与时区无关)。
function dowOfDateString(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  return Number.isNaN(d.getTime()) ? new Date().getDay() : d.getDay();
}

const TIMELINE_EVENT_KEYS = ['card_read', 'detail_read', 'greet', 'inbound', 'reply', 'rechat'];
const REPLIED_LIFECYCLE_SET = ['responded', 'resume_requested', 'resume_received', 'resume_downloaded'];

// 「收到简历」是 BOSS 侧业务事实,不能依赖本地 PDF 是否下载成功。新写入以
// resume_received_at 为准;老数据若缺该字段,优先用首条 attachment 建档时间冻结收到日,
// 最后才回退 resume_downloaded_at。下载状态仍只由 candidate_attachments.status='downloaded' 表达,两者不混写。
const RESUME_RECEIVED_AT_SQLITE_EXPR = `coalesce(
  jc.resume_received_at,
  (select min(received_att.created_at)
     from candidate_attachments received_att
    where received_att.job_candidate_id = jc.id),
  jc.resume_downloaded_at
)`;

function sqliteAutoOutboundRunIdExpr(messageIdExpr) {
  const tail = `substr(${messageIdExpr}, 6)`;
  return `case
    when ${messageIdExpr} like 'auto:%:outbound:%'
    then cast(substr(${tail}, 1, instr(${tail}, ':') - 1) as integer)
    else null
  end`;
}

// 有效结果环的人级互斥分桶 CTE(report-stats 三桶与 report-byjob leads 共用同一份 SQL,
// 保证 Σleads === dedupPeople 不变量出自同一真源)。$1=date $2=bossAccountId。
// 有效结果环 resume 桶只统计「文件已到手」(downloaded),与 report-stats.resumes
// (BOSS 侧收到事实)刻意分离:received 未下载可进日报,但不进 leads 互斥环。
const LEAD_PEOPLE_CTE = `
  lead_people as (
    select p.id as person_id,
           max(case when att.id is not null then 1 else 0 end) as has_resume,
           max(case when p.phone is not null
                     and ${sqliteShanghaiDateExpr('p.phone_collected_at')} = date($1)
                    then 1 else 0 end) as has_phone,
           max(case when p.wechat is not null
                     and ${sqliteShanghaiDateExpr('p.wechat_collected_at')} = date($1)
                    then 1 else 0 end) as has_wechat
      from people p
      left join job_candidates jc on jc.person_id = p.id
      left join candidate_attachments att
        on att.job_candidate_id = jc.id
       and att.status = 'downloaded'
       and ${sqliteShanghaiDateExpr('att.downloaded_at')} = date($1)
     where p.boss_account_id = $2
     group by p.id
  )`;

class HomeReportService {
  constructor({
    pool,
    planService,
    repository,
    runtimeStateService,
    cdpFetch,
    clock,
    probeTtlMs
  } = {}) {
    if (!pool) throw new Error('HomeReportService requires a pool');
    this.pool = pool;
    this.planService = planService || new PlanService({ pool });
    this.repository = repository || new TocAutomationRepository({ pool });
    this.runtimeStateService = runtimeStateService || new RuntimeStateService({ pool });
    this.cdpFetch = cdpFetch || defaultCdpFetch;
    this.clock = typeof clock === 'function' ? clock : () => new Date();
    // 探活缓存 TTL 45s(契约 A3,30-60s 区间);缓存挂在实例上,
    // 服务在组合根/路由层各只实例化一次,等效进程级缓存,且测试天然隔离。
    this.probeTtlMs = Number.isFinite(Number(probeTtlMs)) ? Number(probeTtlMs) : 45_000;
    this.browserProbeCache = new Map(); // bossAccountId -> { online, probedAt(ms) }
  }

  // ── A2 report-timeline ──────────────────────────────────────────────────
  // 三源 union,小时桶 = 上海钟点;greet 为账本口径全量行数(含低置信)——
  // 时间线是动作流不是扣费统计。自动出站按来源 run.mode 拆成 reply/rechat,
  // 避免处理新回复(inbox_drain/followup)被画成主动复聊。hours 稀疏,counts 六键固定。
  async getReportTimeline({ bossAccountId, date } = {}) {
    const day = normalizeDateOnly(date, this.clock());
    const hourExpr = (ts) => `cast(strftime('%H', datetime(${ts}, '+8 hours')) as integer)`;
    const result = await this.pool.query(
      `select hour, event, count(*) as n
         from (
           select ${hourExpr('e.occurred_at')} as hour,
                  case e.event_type when 'candidate_card_read' then 'card_read' else 'detail_read' end as event
             from sourcing_run_events e
             join sourcing_runs r on r.id = e.run_id
            where r.boss_account_id = $2
              and e.event_type in ('candidate_card_read', 'resume_detail_read')
              and ${sqliteShanghaiDateExpr('e.occurred_at')} = date($1)
           union all
           select ${hourExpr('ca.created_at')} as hour, 'greet' as event
             from candidate_actions ca
             join job_candidates jc on jc.id = ca.job_candidate_id
             join jobs j on j.id = jc.job_id
            where ca.action_type = 'greet_sent'
              and j.boss_account_id = $2
              and ${sqliteShanghaiDateExpr('ca.created_at')} = date($1)
           union all
           select ${hourExpr('coalesce(cm.sent_at, cm.created_at)')} as hour,
                  case
                    when cm.direction = 'inbound' then 'inbound'
                    when mr.mode = 'rechat' then 'rechat'
                    else 'reply'
                  end as event
             from candidate_messages cm
             join job_candidates jc on jc.id = cm.job_candidate_id
             join jobs j on j.id = jc.job_id
             left join sourcing_runs mr
               on mr.id = ${sqliteAutoOutboundRunIdExpr('cm.boss_message_id')}
              and mr.boss_account_id = $2
            where j.boss_account_id = $2
              and ${sqliteShanghaiDateExpr('coalesce(cm.sent_at, cm.created_at)')} = date($1)
              and (
                cm.direction = 'inbound'
                or (cm.direction = 'outbound' and cm.boss_message_id like 'auto:%:outbound:%')
              )
         )
        group by hour, event
        order by hour asc`,
      [day, Number(bossAccountId)]
    );

    const byHour = new Map();
    for (const row of result.rows || []) {
      const hour = Number(row.hour);
      if (!Number.isInteger(hour) || hour < 0 || hour > 23) continue;
      if (!byHour.has(hour)) {
        byHour.set(hour, Object.fromEntries(TIMELINE_EVENT_KEYS.map((k) => [k, 0])));
      }
      if (TIMELINE_EVENT_KEYS.includes(row.event)) {
        byHour.get(hour)[row.event] = Number(row.n || 0);
      }
    }
    const hours = [...byHour.keys()].sort((a, b) => a - b)
      .map((hour) => ({ hour, counts: byHour.get(hour) }));

    return { date: day, hours, generatedAt: new Date().toISOString() };
  }

  // ── A5 report-byjob ─────────────────────────────────────────────────────
  // 三视角单归属分布。硬不变量(D7):Σgreets=usedLedger、Σdetails=detailRead、
  // Σleads=dedupPeople —— 每一视角逐条归属到唯一岗位,归不进的落 jobId:null(「其他」)。
  async getReportByJob({ bossAccountId, date } = {}) {
    const day = normalizeDateOnly(date, this.clock());
    const accountId = Number(bossAccountId);

    const [greetRows, detailRows, leadRows, attribRows, jobRows] = await Promise.all([
      // greets:账本口径 group-by(与 usedLedger 同 join/过滤,Σ 恒等)
      this.repository.ledgerGreetCountsByJob(accountId, day),
      // details:仅主搜口径(resume_detail_read 唯一写入点在主搜滚读成功),按 payload geek 归属
      this.pool.query(
        `select json_extract(e.payload, '$.bossEncryptGeekId') as geek, count(*) as n
           from sourcing_run_events e
           join sourcing_runs r on r.id = e.run_id
          where r.boss_account_id = $2
            and e.event_type = 'resume_detail_read'
            and ${sqliteShanghaiDateExpr('e.occurred_at')} = date($1)
          group by json_extract(e.payload, '$.bossEncryptGeekId')`,
        [day, accountId]
      ),
      // leads:与 report-stats 三桶同一 CTE 的人级结果
      this.pool.query(
        `with ${LEAD_PEOPLE_CTE}
         select person_id from lead_people
          where has_resume = 1 or has_phone = 1 or has_wechat = 1`,
        [day, accountId]
      ),
      // 归属链:person/geek → 其全部 jc + 各 jc 今日最后一次 greet_sent 时刻
      this.pool.query(
        `select jc.id as jc_id, jc.job_id, jc.person_id,
                p.boss_encrypt_geek_id as geek,
                (select max(ca.created_at) from candidate_actions ca
                  where ca.job_candidate_id = jc.id
                    and ca.action_type = 'greet_sent'
                    and ${sqliteShanghaiDateExpr('ca.created_at')} = date($1)) as last_greet_at,
                (select max(ca.id) from candidate_actions ca
                  where ca.job_candidate_id = jc.id
                    and ca.action_type = 'greet_sent'
                    and ${sqliteShanghaiDateExpr('ca.created_at')} = date($1)) as last_greet_id
           from job_candidates jc
           join people p on p.id = jc.person_id
           join jobs j on j.id = jc.job_id
          where j.boss_account_id = $2`,
        [day, accountId]
      ),
      this.pool.query(
        'select id, job_name from jobs where boss_account_id = $1',
        [accountId]
      )
    ]);

    // 单归属规则(details/leads 同一套):今日最近一次 greet_sent 的岗位 > jc.id 最小 > null。
    const pickJob = (candidates) => {
      if (!candidates || !candidates.length) return null;
      const greeted = candidates.filter((c) => c.last_greet_at != null);
      if (greeted.length) {
        greeted.sort((a, b) => {
          const at = String(a.last_greet_at);
          const bt = String(b.last_greet_at);
          if (at !== bt) return at > bt ? -1 : 1;
          return Number(b.last_greet_id || 0) - Number(a.last_greet_id || 0);
        });
        return Number(greeted[0].job_id);
      }
      const sorted = candidates.slice().sort((a, b) => Number(a.jc_id) - Number(b.jc_id));
      return Number(sorted[0].job_id);
    };

    const byGeek = new Map();
    const byPerson = new Map();
    for (const row of attribRows.rows || []) {
      if (row.geek != null) {
        if (!byGeek.has(row.geek)) byGeek.set(row.geek, []);
        byGeek.get(row.geek).push(row);
      }
      const pid = Number(row.person_id);
      if (!byPerson.has(pid)) byPerson.set(pid, []);
      byPerson.get(pid).push(row);
    }

    // jobId(数字或 null) → 聚合行;null 用哨兵键存放
    const NULL_KEY = '__other__';
    const agg = new Map();
    const bump = (jobId, field, n = 1) => {
      const key = jobId == null ? NULL_KEY : Number(jobId);
      if (!agg.has(key)) agg.set(key, { greets: 0, details: 0, leads: 0 });
      agg.get(key)[field] += n;
    };

    for (const row of greetRows) bump(row.jobId, 'greets', row.count);
    for (const row of detailRows.rows || []) {
      const jobId = row.geek == null ? null : pickJob(byGeek.get(row.geek));
      bump(jobId, 'details', Number(row.n || 0));
    }
    for (const row of leadRows.rows || []) {
      bump(pickJob(byPerson.get(Number(row.person_id))), 'leads', 1);
    }

    const jobNameById = new Map((jobRows.rows || []).map((r) => [Number(r.id), r.job_name || null]));
    const jobs = [...agg.entries()]
      .map(([key, counts]) => ({
        jobId: key === NULL_KEY ? null : key,
        jobName: key === NULL_KEY ? null : (jobNameById.get(key) ?? null),
        greets: counts.greets,
        details: counts.details,
        leads: counts.leads
      }))
      .filter((row) => row.greets > 0 || row.details > 0 || row.leads > 0)
      .sort((a, b) => {
        // 「其他」恒垫底;其余 greets desc,再 details/leads desc,再 jobId asc 稳定
        if ((a.jobId == null) !== (b.jobId == null)) return a.jobId == null ? 1 : -1;
        if (b.greets !== a.greets) return b.greets - a.greets;
        if (b.details !== a.details) return b.details - a.details;
        if (b.leads !== a.leads) return b.leads - a.leads;
        return Number(a.jobId) - Number(b.jobId);
      });

    // totals 仅供测试断言/调试;前端环心禁读(D7,环心从 STATS/QUOTA 派生)
    const totals = jobs.reduce(
      (acc, row) => ({
        greets: acc.greets + row.greets,
        details: acc.details + row.details,
        leads: acc.leads + row.leads
      }),
      { greets: 0, details: 0, leads: 0 }
    );

    return { date: day, jobs, totals, generatedAt: new Date().toISOString() };
  }

  // ── A7 report-trend ─────────────────────────────────────────────────────
  // 近 N 天完成度条带 + 周对周结论(对抗评审裁决:趋势收窄为「日柱+一句话」)。
  // 只读纯 SELECT,进页取一次不进轮询;days 服务端钳制 1..14。
  // 口径纪律:
  //   usedLedger=账本口径(与 ledgerGreetCountForAccount 同 join/同过滤,任意日 === report-stats.usedLedger);
  //   greeted=BOSS 扣费口径(排除低置信,同 report-stats.greeted 谓词),只进 tooltip 对账;
  //   leads=LEAD_PEOPLE_CTE 原样逐日一拍(禁止重写近似区间 SQL,保证 === report-stats.dedupPeople);
  //   replies=当日收到回复人数(A1 到达日口径,与 report-stats.responded 完全同 SQL);
  //   summary 转化=窗内 greet 去重 jc 中 exists 后续 inbound(按打招呼日归因,随回复回填上涨,
  //   与 replies 的到达日口径显式区分,前端两处命名不同防打架);
  //   targetByDow=当前计划(仅供 0 柱分级与 tooltip「按当前设置」;历史 cap 无留痕,不做参考线)。
  async getReportTrend({ bossAccountId, days } = {}) {
    const startMs = Date.now();
    const accountId = Number(bossAccountId);
    const now = this.clock();
    const endDate = formatLocalDate(now);
    const parsed = Math.floor(Number(days));
    const n = Math.min(28, Math.max(1, Number.isFinite(parsed) ? parsed : 14)); // 28=分析页四周窗;首页仍 14
    // 日标签服务端生成(含零行);前端只消费不自算日期(时区口径单点,非东八区机器不分叉)
    const dates = [];
    for (let i = n - 1; i >= 0; i -= 1) {
      dates.push(formatLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
    }
    const fromDate = dates[0];
    const greetDay = sqliteShanghaiDateExpr('ca.created_at');
    const msgDay = sqliteShanghaiDateExpr('coalesce(cm.sent_at, cm.created_at)');

    // 同步 SQLite 驱动下每条语句阻塞事件循环:greets/replies 各一遍 group-by 单拍,
    // 明令禁止循环 14×getDailyReportStats(≈98 条阻塞语句)。
    const [greetRows, replyRows, earliestRow, plan] = await Promise.all([
      this.pool.query(
        `select ${greetDay} as day,
                count(*) as used_ledger,
                sum(case when coalesce(json_extract(ca.payload, '$.confidence'), 'high') <> 'low' then 1 else 0 end) as greeted
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
          where ca.action_type = 'greet_sent'
            and j.boss_account_id = $3
            and ${greetDay} >= date($1) and ${greetDay} <= date($2)
          group by ${greetDay}`,
        [fromDate, endDate, accountId]
      ),
      this.pool.query(
        `select ${msgDay} as day, count(distinct cm.job_candidate_id) as replies
           from candidate_messages cm
           join job_candidates jc on jc.id = cm.job_candidate_id
           join jobs j on j.id = jc.job_id
          where cm.direction = 'inbound'
            and j.boss_account_id = $3
            and ${msgDay} >= date($1) and ${msgDay} <= date($2)
          group by ${msgDay}`,
        [fromDate, endDate, accountId]
      ),
      // earliestDate=该账号最早流水的上海日(日期选择下界:装机前的空白≠停摆)
      this.pool.query(
        `select min(d) as earliest from (
           select min(${sqliteShanghaiDateExpr('ca.created_at')}) as d
             from candidate_actions ca
             join job_candidates jc on jc.id = ca.job_candidate_id
             join jobs j on j.id = jc.job_id
            where j.boss_account_id = $1
           union all
           select min(${sqliteShanghaiDateExpr('e.occurred_at')}) as d
             from sourcing_run_events e
             join sourcing_runs r on r.id = e.run_id
            where r.boss_account_id = $1
         ) t where d is not null`,
        [accountId]
      ),
      this.planService.getPlanByBossAccountId(accountId)
    ]);

    // leads:LEAD_PEOPLE_CTE 原样逐日一拍($1=day)。小表毫秒级,换取与回放页/三桶同源;
    // 区间改写会引入跨日去重新口径(同人两日各有信号会少计),明令不做。
    const leadsByDay = new Map();
    for (const day of dates) {
      const r = await this.pool.query(
        `with ${LEAD_PEOPLE_CTE}
         select count(*) as n from lead_people
          where has_resume = 1 or has_phone = 1 or has_wechat = 1`,
        [day, accountId]
      );
      leadsByDay.set(day, Number(r.rows[0]?.n || 0));
    }

    const greetByDay = new Map((greetRows.rows || []).map((r) => [r.day, r]));
    const replyByDay = new Map((replyRows.rows || []).map((r) => [r.day, Number(r.replies || 0)]));
    const rows = dates.map((date) => {
      const g = greetByDay.get(date) || {};
      return {
        date,
        dow: dowOfDateString(date),
        usedLedger: Number(g.used_ledger || 0),
        greeted: Number(g.greeted || 0),
        leads: leadsByDay.get(date) || 0,
        replies: replyByDay.get(date) || 0
      };
    });

    // 周对周:滚动近7 vs 前7(不用自然周);线索=窗口内日值合计(与条带同源);
    // 转化=cohort 口径(窗内被打招呼的人里后来回了的 ÷ 被打招呼数,回复不限窗内)。
    const cohort = async (windowDates) => {
      if (!windowDates.length) return { contacted: 0, replied: 0, convRate: null, leads: 0 };
      const r = await this.pool.query(
        `select count(distinct jc.id) as contacted,
                count(distinct case when exists (
                  select 1 from candidate_messages cm
                   where cm.job_candidate_id = jc.id
                     and cm.direction = 'inbound'
                     and coalesce(cm.sent_at, cm.created_at) >= ca.created_at
                ) then jc.id end) as replied
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
          where ca.action_type = 'greet_sent'
            and j.boss_account_id = $3
            and ${greetDay} >= date($1) and ${greetDay} <= date($2)`,
        [windowDates[0], windowDates[windowDates.length - 1], accountId]
      );
      const contacted = Number(r.rows[0]?.contacted || 0);
      const replied = Number(r.rows[0]?.replied || 0);
      return {
        contacted,
        replied,
        convRate: contacted > 0 ? Math.round((replied / contacted) * 100) : null,
        leads: windowDates.reduce((s, d) => s + (leadsByDay.get(d) || 0), 0)
      };
    };
    const last7Dates = dates.slice(-7);
    const prev7Dates = dates.slice(0, Math.max(0, dates.length - 7)).slice(-7);
    const [last7, prev7] = [await cohort(last7Dates), await cohort(prev7Dates)];
    // sufficient=周对周两窗(恒为窗口尾部 14 天,slice 数学自动保证)都被真实使用史覆盖:
    // 最早流水日 ≤ 尾部第 14 天;n<14 时对比窗不完整恒 false(前端降级「数据不足两周,暂无对比」)。
    // 注意不能写 earliestDate <= fromDate:n=28 时 fromDate 是 4 周前,会把「只用了 3 周」误判为不足。
    const earliestDate = earliestRow.rows[0]?.earliest || null;
    const sufficient = Boolean(earliestDate) && n >= 14 && earliestDate <= dates[dates.length - 14];

    const targetByDow = Array.from({ length: 7 }, (_, dow) => computeGreetTargetForDow(plan, dow));

    const tookMs = Date.now() - startMs;
    // 阈值按窗放宽:leads 逐日 CTE 明令不改区间 SQL(口径>速度),28 天≈31 条同步语句仍应毫秒级
    if (tookMs > (n > 14 ? 100 : 50)) {
      console.warn(`[home-report] report-trend took ${tookMs}ms (account ${accountId}, days ${n})`);
    }

    return {
      endDate,
      days: n,
      earliestDate,
      targetByDow,
      rows,
      summary: { last7, prev7, sufficient },
      generatedAt: new Date().toISOString()
    };
  }

  // ── A8 report-byjob-range ───────────────────────────────────────────────
  // 分析页「岗位效率对比」:近 N 天按岗位的 账本打招呼量 + cohort 转化(与 trend.summary 同款
  // cohort SQL 仅加 group by jc.job_id——jc 天然带 job_id,人级归属难题不存在)。
  // 纯 SELECT 零写库零计划变更,进页绝不触发任何同步(a16b86b 只读契约红线)。
  // v1 不做「有效线索」列:人→岗归属是 JS 内当日规则(pickJob),窗口化要么上百条阻塞查询
  // 要么发明与周表打架的窗口重归属第二口径;v2 口径已预定=Σ逐日 report-byjob 归属。
  async getReportByJobRange({ bossAccountId, days } = {}) {
    const accountId = Number(bossAccountId);
    const now = this.clock();
    const endDate = formatLocalDate(now);
    const parsed = Math.floor(Number(days));
    const n = Math.min(28, Math.max(1, Number.isFinite(parsed) ? parsed : 28));
    const fromDate = formatLocalDate(new Date(now.getFullYear(), now.getMonth(), now.getDate() - (n - 1)));
    const greetDay = sqliteShanghaiDateExpr('ca.created_at');

    const [greetRows, cohortRows, jobRows] = await Promise.all([
      this.repository.ledgerGreetCountsByJobRange(accountId, fromDate, endDate),
      this.pool.query(
        `select jc.job_id as job_id,
                count(distinct jc.id) as contacted,
                count(distinct case when exists (
                  select 1 from candidate_messages cm
                   where cm.job_candidate_id = jc.id
                     and cm.direction = 'inbound'
                     and coalesce(cm.sent_at, cm.created_at) >= ca.created_at
                ) then jc.id end) as replied
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
          where ca.action_type = 'greet_sent'
            and j.boss_account_id = $3
            and ${greetDay} >= date($1) and ${greetDay} <= date($2)
          group by jc.job_id`,
        [fromDate, endDate, accountId]
      ),
      this.pool.query('select id, job_name from jobs where boss_account_id = $1', [accountId])
    ]);

    const nameById = new Map((jobRows.rows || []).map((r) => [Number(r.id), r.job_name || null]));
    const byId = new Map();
    for (const row of greetRows) {
      byId.set(row.jobId, { jobId: row.jobId, jobName: nameById.get(row.jobId) ?? null, greets: row.count, contacted: 0, replied: 0, convRate: null });
    }
    for (const row of cohortRows.rows || []) {
      const jobId = Number(row.job_id);
      if (!byId.has(jobId)) {
        byId.set(jobId, { jobId, jobName: nameById.get(jobId) ?? null, greets: 0, contacted: 0, replied: 0, convRate: null });
      }
      const item = byId.get(jobId);
      item.contacted = Number(row.contacted || 0);
      item.replied = Number(row.replied || 0);
      item.convRate = item.contacted > 0 ? Math.round((item.replied / item.contacted) * 100) : null;
    }
    const jobs = [...byId.values()].sort((a, b) => b.greets - a.greets || Number(a.jobId) - Number(b.jobId));

    return { days: n, fromDate, endDate, jobs, generatedAt: new Date().toISOString() };
  }

  // ── A3 agent-status ─────────────────────────────────────────────────────
  // 五态服务端权威推导,优先级 attention > paused > done > working/resting(D9:done 用账本口径)。
  // 全部从库只读重推,不碰 tick;唯一非 SQL 成本是探活,走 45s TTL 缓存。
  async getAgentStatus({ bossAccountId } = {}) {
    const accountId = Number(bossAccountId);
    const now = this.clock();
    const today = formatLocalDate(now);

    const [accountRow, runtime, plan] = await Promise.all([
      this.pool.query(
        'select auth_state, auth_reason, pause_state, risk_level, bound_boss_user_id from boss_accounts where id = $1 limit 1',
        [accountId]
      ),
      this.runtimeStateService.getState({ bossAccountId: accountId }),
      this.planService.getPlanByBossAccountId(accountId)
    ]);
    const account = accountRow.rows[0] || {};
    const pauseState = runtime?.pause_state || account.pause_state || 'running';
    const autoRun = pauseState === 'running';
    const planActive = Boolean(plan) && plan.status === 'active';

    const [rawAuthBlock, rawSourceQuotaBlock, activeRun, usedLedger, probe, bossChatTotal, activeAccountCount] = await Promise.all([
      plan ? this.repository.getAuthBlock(plan.id) : null,
      plan ? this.repository.getSourceQuotaBlock(plan.id) : null,
      this.repository.findActiveRun(accountId),
      this.repository.ledgerGreetCountForAccount(accountId, today),
      this.#probeBrowserOnlineCached(accountId),
      getLatestBossChatQuotaTotal(this.pool, accountId),
      this.#activeAccountCount()
    ]);
    const authBlock = unexpiredBlock(rawAuthBlock, now);
    const sourceQuotaBlock = unexpiredBlock(rawSourceQuotaBlock, now);

    const target = bossChatTotal || computeGreetTargetForDow(plan, now.getDay());
    const { slot, withinWindow } = plan ? resolveCurrentSlot(plan, now) : { slot: null, withinWindow: false };
    const done = target > 0 && usedLedger >= target;

    let state;
    let reason;
    let runId = null;
    if (account.auth_state === 'verifying') {
      state = 'attention';
      reason = 'boss_verification_required';
    } else if (account.auth_state && account.auth_state !== 'active') {
      state = 'attention';
      reason = normalizeAuthAttentionReason(account.auth_reason);
    } else if (account.auth_state === 'active' && activeAccountCount > 1 && !String(account.bound_boss_user_id || '').trim()) {
      state = 'attention';
      reason = 'boss_identity_binding_required';
    } else if (account.risk_level === 'hard_gate') {
      state = 'attention';
      reason = 'boss_hard_risk_gate';
    } else if (authBlock) {
      state = 'attention';
      reason = 'boss_auth_blocked';
    } else if (sourceQuotaBlock) {
      state = 'attention';
      reason = 'source_quota_blocked';
    } else if (probe.online === false && autoRun) {
      state = 'attention';
      reason = 'browser_offline';
    } else if (pauseState === 'paused') {
      state = 'paused';
      reason = 'user_paused';
    } else if (done) {
      state = 'done';
      reason = 'quota_reached';
    } else if (activeRun) {
      state = 'working';
      reason = 'run_active';
      runId = Number(activeRun.id);
    } else if (withinWindow && planActive) {
      state = 'working';
      reason = 'within_window';
    } else {
      state = 'resting';
      reason = planActive && (plan.slots || []).length > 0 ? 'outside_window' : 'no_active_plan';
    }

    // nextRunAt(D6,唯一时间推算点):done → 跳过今日剩余窗口(即使身在窗口内),
    // 未来最近命中 applicable_days 日子的首窗;窗口内 → null;其余 → 今日下个窗口 start,
    // 没有则未来首窗。窗口级精度,不承诺分钟级(真实 ticker 60s±jitter,前端不得再算第二份)。
    const nextRunAt = done
      ? computeNextGreetWindowStart(plan, now, { skipToday: true })
      : (withinWindow ? null : computeNextGreetWindowStart(plan, now, { skipToday: false }));

    return {
      state,
      reason,
      runId,
      nextRunAt,
      withinWindow: Boolean(withinWindow),
      currentSlotId: slot ? Number(slot.id) : null,
      autoRun,
      quota: { usedLedger, target },
      authBlock,
      sourceQuotaBlock,
      browserOnline: probe.online,
      browserProbedAt: probe.probedAt ? new Date(probe.probedAt).toISOString() : null,
      generatedAt: new Date().toISOString()
    };
  }

  // 探活缓存:TTL 内直接用缓存,过期才真探(逻辑复刻 toc.routes.js probeBrowserOnline,
  // 1.5s 超时;不改动原函数本身)。多账号/浏览器离线时 5s 轮询不会放大探测流量。
  async #activeAccountCount() {
    try {
      const result = await this.pool.query("select count(*) as n from boss_accounts where status = 'active'");
      return Number(result.rows[0]?.n || 0);
    } catch (_) {
      return 1;
    }
  }

  async #probeBrowserOnlineCached(bossAccountId) {
    const cached = this.browserProbeCache.get(bossAccountId);
    const nowMs = Date.now();
    if (cached && nowMs - cached.probedAt < this.probeTtlMs) return cached;

    const instRow = await this.pool.query(
      'select cdp_endpoint from browser_instances where boss_account_id = $1 limit 1',
      [bossAccountId]
    );
    const endpoint = instRow.rows[0]?.cdp_endpoint || null;
    let online = false;
    if (endpoint) {
      try {
        const controller = new AbortController();
        const timeout = setTimeout(() => controller.abort(), 1500);
        const resp = await this.cdpFetch(`${endpoint}/json/version`, { signal: controller.signal });
        clearTimeout(timeout);
        await resp.json();
        online = true;
      } catch (_) {
        online = false;
      }
    }
    const entry = { online, probedAt: Date.now() };
    this.browserProbeCache.set(bossAccountId, entry);
    return entry;
  }
}

function normalizeAuthAttentionReason(authReason) {
  if (authReason === 'boss_identity_changed') return 'boss_identity_changed';
  if (authReason === 'boss_identity_unverified') return 'boss_identity_unverified';
  return 'boss_login_required';
}

// plan.metadata 的停摆块:blockedUntil 未过期才生效(与 listTocAccounts 同判法)。
function unexpiredBlock(block, now) {
  if (!block || !block.blockedUntil) return null;
  const until = new Date(block.blockedUntil).getTime();
  if (!Number.isFinite(until) || until <= now.getTime()) return null;
  return block;
}

// 某 dow 当日全部 greeting 窗口起点(分钟,升序):slot 本体窗 + 岗位自定义时段窗。
function greetingWindowStartsForDow(plan, dow) {
  const starts = [];
  for (const slot of plan?.slots || []) {
    if (slot.slot_type !== 'greeting') continue;
    if (!slot.applicable_days?.[dow]) continue;
    starts.push(slot.start_minute);
    for (const w of slotGreetPlanWindows(slot)) starts.push(w.start);
  }
  return starts.sort((a, b) => a - b);
}

// 下一个 greeting 窗口起点(ISO)。skipToday=true(done)时今日剩余窗口不算,
// 直接找未来最近命中 applicable_days 的日子的首窗;向后最多找 7 天(dow 周期覆盖)。
function computeNextGreetWindowStart(plan, now, { skipToday = false } = {}) {
  if (!plan || plan.status !== 'active') return null;
  if (!skipToday) {
    const minute = minuteOfDay(now);
    const upcoming = greetingWindowStartsForDow(plan, now.getDay()).filter((m) => m > minute);
    if (upcoming.length) return minuteToIso(now, 0, upcoming[0]);
  }
  for (let ahead = 1; ahead <= 7; ahead += 1) {
    const day = new Date(now.getFullYear(), now.getMonth(), now.getDate() + ahead);
    const starts = greetingWindowStartsForDow(plan, day.getDay());
    if (starts.length) return minuteToIso(now, ahead, starts[0]);
  }
  return null;
}

function minuteToIso(base, daysAhead, minute) {
  const d = new Date(
    base.getFullYear(),
    base.getMonth(),
    base.getDate() + daysAhead,
    Math.floor(minute / 60),
    minute % 60,
    0,
    0
  );
  return d.toISOString();
}

module.exports = {
  HomeReportService,
  computeGreetTargetForDow,
  LEAD_PEOPLE_CTE,
  RESUME_RECEIVED_AT_SQLITE_EXPR,
  sqliteAutoOutboundRunIdExpr
};
