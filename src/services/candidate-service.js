const { DEFAULT_BOSS_ACCOUNT_ID } = require('../routes/_shared/resolve-boss-account');
const {
  LAST_ACTIVITY_SQLITE_EXPR,
  sqliteDateTimeExpr,
  sqliteShanghaiDateExpr
} = require('./toc-automation/helpers');
const { TocAutomationRepository } = require('./toc-automation/repository');
const { PlanService } = require('./plan-service');
const { computeGreetTargetForDow, LEAD_PEOPLE_CTE, sqliteAutoOutboundRunIdExpr } = require('./home-report-service');
const { getLatestBossChatQuotaTotal, MIN_PLAUSIBLE_CHAT_TOTAL } = require('./boss-rights-service');

const LAST_ACTIVITY_SQL_EXPR = `case
  when jc.last_inbound_at is not null
    and jc.last_outbound_at is not null
    then case
      when jc.last_inbound_at >= jc.last_outbound_at then jc.last_inbound_at
      else jc.last_outbound_at
    end
  when jc.last_inbound_at is not null then jc.last_inbound_at
  when jc.last_outbound_at is not null then jc.last_outbound_at
  else jc.updated_at
end`;

function jobContactValueSqliteExpr(actionType) {
  return `(
    select cast(json_extract(ca.payload, '$.value') as text)
    from candidate_actions ca
    where ca.job_candidate_id = jc.id
      and ca.action_type = '${actionType}'
      and nullif(trim(coalesce(cast(json_extract(ca.payload, '$.value') as text), '')), '') is not null
    order by ${sqliteDateTimeExpr('ca.created_at')} desc, ca.id desc
    limit 1
  )`;
}

function jobContactCollectedAtSqliteExpr(actionType) {
  return `(
    select ca.created_at
    from candidate_actions ca
    where ca.job_candidate_id = jc.id
      and ca.action_type = '${actionType}'
      and nullif(trim(coalesce(cast(json_extract(ca.payload, '$.value') as text), '')), '') is not null
    order by ${sqliteDateTimeExpr('ca.created_at')} desc, ca.id desc
    limit 1
  )`;
}

const JOB_PHONE_SQLITE_EXPR = jobContactValueSqliteExpr('exchange_phone_collected');
const JOB_WECHAT_SQLITE_EXPR = jobContactValueSqliteExpr('exchange_wechat_collected');
const JOB_PHONE_COLLECTED_AT_SQLITE_EXPR = jobContactCollectedAtSqliteExpr('exchange_phone_collected');
const JOB_WECHAT_COLLECTED_AT_SQLITE_EXPR = jobContactCollectedAtSqliteExpr('exchange_wechat_collected');

class CandidateService {
  // repository/planService 仅供 getDailyReportStats 取 usedLedger(账本口径)与 target
  // (优先 BOSS 官方每日沟通总量,无快照时回退今日 greeting slot allocation 之和);缺省自建实例。
  // clock 仅供「date 是否=服务端今天」判定(历史日字段收敛),测试可注入。
  constructor({ pool, repository, planService, clock } = {}) {
    this.pool = pool;
    this.repository = repository || new TocAutomationRepository({ pool });
    this.planService = planService || new PlanService({ pool });
    this.clock = typeof clock === 'function' ? clock : () => new Date();
  }

  // ToC 下 hrAccountId 形参承载 bossAccountId;bossAccountId 由路由层解析后透传,缺省回退默认账号 1。
  #resolveBossAccountId(bossAccountId) {
    const n = Number(bossAccountId);
    if (Number.isInteger(n) && n > 0) return n;
    return DEFAULT_BOSS_ACCOUNT_ID;
  }

  async listCandidates({ jobKey, status, resumeState, phoneState, wechatState, keyword, dateField, dateFrom, dateTo, page = 1, pageSize = 20, hrAccountId, departmentId, includeHrName, bossAccountId } = {}) {
    return this.#listCandidatesSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, page, pageSize,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async getDailyReportStats({ date, hrAccountId, departmentId, bossAccountId } = {}) {
    const reportDate = normalizeDateOnly(date);
    return this.#getDailyReportStatsSqlite({
      date: reportDate,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async #getDailyReportStatsSqlite({ date, bossAccountId }) {
    // 历史日(date≠服务端今天)接口层强制「宁缺毋假」(对抗评审裁决 historyMode,不依赖前端自觉):
    //   target/targetSource 只在当日 boss_recruit_snapshots 或 plan_slot_runs.snapshot 有冻结目标时返回;
    //   没有冻结快照仍为 null,不拿当前计划现编历史分母;
    //   waiting=null —— unread_count 每 geek 最新快照,纯「此刻」语义,昨天的排队数在库中不存在;
    //   redDot 三字段=null —— candidate_sightings.updated_at upsert 无条件覆写,重观测即把行搬走,
    //   历史值单调衰减不可信,「约」盖不住方向性错误(前端历史态整卡换 responded 流水口径)。
    // 今天路径:查询集与响应形状零变化。
    const isToday = date === formatLocalDate(this.clock());
    const [baseResult, bucketResult, redDotResult, waitingResult, usedLedger, plan, bossChatTotal, historicalSnapshotTarget, rightsSnapshot] = await Promise.all([
      this.pool.query(
        `
        select
          -- 「已替你打招呼 X 人」对齐 BOSS 沟通权益口径:
          -- 1) 按行数计:BOSS 按(岗位,牛人)各扣一次权益(客户实测:同一牛人跨两岗位
          --    打招呼扣 2 次),而 job_candidates 对 (job_id, person_id) 唯一、greet_sent
          --    每 (job, 牛人) 至多一行,故 count(*) 正好等于 BOSS 扣费次数,不做人级去重;
          -- 2) 排除 confidence='low' 的弱证据招呼(仅凭"弹窗消失"推断成功的那类),
          --    它们在 BOSS 侧多半没扣权益;存量行无 confidence 字段视为 high 照常统计。
          -- 注意:配额账本 ledgerGreetCountForJob/Plan 仍按全量行数控量(保守,宁停早勿超发);
          -- 首页 cap/安全行/done 判定一律用平行返回的 usedLedger(账本口径),不用本字段。
          (select count(*)
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
           where ca.action_type = 'greet_sent'
             and coalesce(json_extract(ca.payload, '$.confidence'), 'high') <> 'low'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('ca.created_at')} = date($1)) as greeted,
          -- 「已获取简历 X 份」对齐 BOSS「附件简历到手」口径(07-14 王超 3vs4 对账修复):
          -- 按候选人级 resume_received_at 归日,而非附件行 status='downloaded'。
          -- 旧口径两处失真:1) 附件出现但 PDF 下载被打断(如被人工导航抢占)时永久少计;
          -- 2) 跨日补下成功时按 downloaded_at 归错日。resume_received_at 由
          -- recordAttachment 首次写入即冻结(coalesce),幂等、跨 run 稳定、上海日界一致;
          -- 前端兜底口径(resume_state in received/downloaded)本就与此一致。
          -- 历史遗留行(早期只写 downloaded 未回填 received_at)按 resume_downloaded_at
          -- 兜底归日,与旧口径同日,不丢历史计数。
          (select count(*)
           from job_candidates jc
           join jobs j on j.id = jc.job_id
           where coalesce(jc.resume_received_at, jc.resume_downloaded_at) is not null
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr("coalesce(jc.resume_received_at, jc.resume_downloaded_at)")} = date($1)) as resumes,
          -- 平行返回真实落地口径(当天 PDF 实际下载成功数),供前端展示「N 份待补下」
          -- 与排查对账;绝不把下载失败伪装成 downloaded。
          (select count(*)
           from candidate_attachments cat
           join job_candidates jc on jc.id = cat.job_candidate_id
           join jobs j on j.id = jc.job_id
           where cat.status = 'downloaded'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('cat.downloaded_at')} = date($1)) as resumes_downloaded,
          (select count(*)
           from job_candidates jc
           join jobs j on j.id = jc.job_id
           where j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('jc.created_at')} = date($1)) as new_candidates,
          -- 口径修正(契约 A1):今日收到候选人侧回复的人数,不再限定建档当天
          -- (sent_at 为同步时刻推算,容忍漂移,故 coalesce 到 created_at)。
          (select count(distinct cm.job_candidate_id)
           from candidate_messages cm
           join job_candidates jc on jc.id = cm.job_candidate_id
           join jobs j on j.id = jc.job_id
           where cm.direction = 'inbound'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('coalesce(cm.sent_at, cm.created_at)')} = date($1)) as responded,
          -- 口径修正(契约 A1):今日被打过招呼(greet_sent 全量,含低置信)
          -- 且 lifecycle 尚未进回复态集合的候选人数。
          (select count(distinct jc.id)
           from candidate_actions ca
           join job_candidates jc on jc.id = ca.job_candidate_id
           join jobs j on j.id = jc.job_id
           where ca.action_type = 'greet_sent'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('ca.created_at')} = date($1)
             and jc.lifecycle_status not in ('responded', 'resume_requested', 'resume_received', 'resume_downloaded')) as needs_followup,
          -- 今日收集到手机号/微信的人数(人级)
          (select count(*)
           from people p
           where p.boss_account_id = $2
             and p.phone is not null
             and ${sqliteShanghaiDateExpr('p.phone_collected_at')} = date($1)) as phones,
          (select count(*)
           from people p
           where p.boss_account_id = $2
             and p.wechat is not null
             and ${sqliteShanghaiDateExpr('p.wechat_collected_at')} = date($1)) as wechats,
          -- ⚠️约:列表卡片细读数(非真曝光,list_card_viewed 仅推 Portal)
          (select count(*)
           from sourcing_run_events e
           join sourcing_runs r on r.id = e.run_id
           where e.event_type = 'candidate_card_read'
             and r.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('e.occurred_at')} = date($1)) as cards_read,
          -- ⚠️约:今日进详情数(仅主搜+滚读成功,source-loop 唯一写入点)
          (select count(*)
           from sourcing_run_events e
           join sourcing_runs r on r.id = e.run_id
           where e.event_type = 'resume_detail_read'
             and r.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('e.occurred_at')} = date($1)) as detail_read,
          -- ⚠️约:今日主动复聊触达人数。只统计 mode='rechat' 的自动 outbound;
          -- inbox_drain/followup 的自动回复不再混入复聊。caption 消息(auto:%:caption:%)天然不命中。
          (select count(distinct jc.person_id)
           from candidate_messages cm
           join job_candidates jc on jc.id = cm.job_candidate_id
           join jobs j on j.id = jc.job_id
           join sourcing_runs mr
             on mr.id = ${sqliteAutoOutboundRunIdExpr('cm.boss_message_id')}
            and mr.mode = 'rechat'
            and mr.boss_account_id = $2
           where cm.direction = 'outbound'
             and cm.boss_message_id like 'auto:%:outbound:%'
             and j.boss_account_id = $2
             and ${sqliteShanghaiDateExpr('coalesce(cm.sent_at, cm.created_at)')} = date($1)) as rechat_sent
      `,
        [date, bossAccountId]
      ),
      // 有效结果环:服务端互斥分桶(优先级 简历>电话>微信),人级去重。
      // 不变量:resume_bucket + phone_bucket + wechat_bucket === dedup_people。
      // CTE 与 report-byjob leads 共用(home-report-service.LEAD_PEOPLE_CTE),保证 Σleads 同源。
      this.pool.query(
        `with ${LEAD_PEOPLE_CTE}
         select
           coalesce(sum(has_resume), 0) as resume_bucket,
           coalesce(sum(case when has_resume = 0 and has_phone = 1 then 1 else 0 end), 0) as phone_bucket,
           coalesce(sum(case when has_resume = 0 and has_phone = 0 and has_wechat = 1 then 1 else 0 end), 0) as wechat_bucket,
           count(*) as dedup_people
         from lead_people
         where has_resume = 1 or has_phone = 1 or has_wechat = 1`,
        [date, bossAccountId]
      ),
      // ⚠️约:消红点近似(无一等流水):今日 updated 且 route_status 达同步终态的 geek 去重;
      // 两侧按 candidate_source_type 拆解,'both'/'unknown'/无 jc/同人多岗口径冲突只计入总数,
      // 契约容忍 red_dot_mine + red_dot_cand <= red_dot。历史日不查(快照口径,见上)。
      !isToday ? null : this.pool.query(
        `with rd as (
           select distinct s.boss_encrypt_geek_id as geek
             from candidate_sightings s
            where s.boss_account_id = $2
              and ${sqliteShanghaiDateExpr('s.updated_at')} = date($1)
              and s.route_status in ('message_synced', 'contact_synced')
         ),
         rd_typed as (
           select rd.geek,
                  count(jc.id) as jc_count,
                  min(jc.candidate_source_type) as min_type,
                  max(jc.candidate_source_type) as max_type
             from rd
             left join people p on p.boss_account_id = $2 and p.boss_encrypt_geek_id = rd.geek
             left join job_candidates jc on jc.person_id = p.id
            group by rd.geek
         )
         select count(*) as red_dot,
                coalesce(sum(case when jc_count > 0 and min_type = 'search' and max_type = 'search' then 1 else 0 end), 0) as red_dot_mine,
                coalesce(sum(case when jc_count > 0 and min_type = 'inbound' and max_type = 'inbound' then 1 else 0 end), 0) as red_dot_cand
           from rd_typed`,
        [date, bossAccountId]
      ),
      // ⚠️约:每 geek 最新快照 unread_count>0 的 geek 数(不按日过滤,是"当前还欠着"的排队量);历史日不查
      !isToday ? null : this.pool.query(
        `select count(*) as waiting
           from (
             select s.unread_count,
                    row_number() over (
                      partition by s.boss_encrypt_geek_id
                      order by s.updated_at desc, s.id desc
                    ) as rn
               from candidate_sightings s
              where s.boss_account_id = $1
           ) t
          where t.rn = 1 and t.unread_count > 0`,
        [bossAccountId]
      ),
      // 账本口径分子(cap/安全行/done 判定专用;与控停账本同源,含低置信)
      this.repository.ledgerGreetCountForAccount(bossAccountId, date),
      !isToday ? null : this.planService.getPlanByBossAccountId(bossAccountId),
      !isToday ? null : getLatestBossChatQuotaTotal(this.pool, bossAccountId),
      isToday ? null : this.#getHistoricalSnapshotTarget({ date, bossAccountId }),
      this.#getBossRightsSnapshotForDate({ date, bossAccountId })
    ]);

    const historicalBossChatTotal = !isToday ? rightsSnapshot?.chatTotal || null : null;
    const target = isToday
      ? (bossChatTotal || computeGreetTargetForDow(plan, dowOfDateString(date)))
      : (historicalBossChatTotal || historicalSnapshotTarget);
    const targetSource = isToday ? (bossChatTotal ? 'boss' : 'plan')
      : (historicalBossChatTotal ? 'boss_snapshot' : (historicalSnapshotTarget == null ? null : 'snapshot'));

    return normalizeDailyReportStatsRow(date, {
      ...(baseResult.rows[0] || {}),
      ...(bucketResult.rows[0] || {}),
      ...(isToday ? (redDotResult.rows[0] || {}) : { red_dot: null, red_dot_mine: null, red_dot_cand: null }),
      ...(isToday ? (waitingResult.rows[0] || {}) : { waiting: null }),
      used_ledger: usedLedger,
      target,
      target_source: targetSource,
      view_target: rightsSnapshot?.viewTotal ?? null,
      view_target_source: rightsSnapshot?.viewTotal ? 'boss_snapshot' : null,
      view_snapshot_at: rightsSnapshot?.scrapedAt || null
    });
  }

  async #getHistoricalSnapshotTarget({ date, bossAccountId }) {
    const result = await this.pool.query(
      `select psr.slot_id, psr.id, psr.snapshot
         from plan_slot_runs psr
         join recruitment_plans rp on rp.id = psr.plan_id
        where rp.boss_account_id = $1
          and psr.run_date = date($2)
        order by psr.slot_id asc, psr.id desc`,
      [bossAccountId, date]
    );
    const latestBySlot = new Map();
    for (const row of result.rows || []) {
      const slotId = Number(row.slot_id);
      if (!Number.isInteger(slotId) || latestBySlot.has(slotId)) continue;
      latestBySlot.set(slotId, row.snapshot);
    }
    let total = 0;
    let found = false;
    for (const raw of latestBySlot.values()) {
      const target = snapshotTargetCount(raw);
      if (target == null) continue;
      total += target;
      found = true;
    }
    return found ? total : null;
  }

  async #getBossRightsSnapshotForDate({ date, bossAccountId }) {
    const result = await this.pool.query(
      `select quotas, scraped_at
         from boss_recruit_snapshots
        where boss_account_id = $1
          and snapshot_date = date($2)
        order by scraped_at desc, id desc
        limit 1`,
      [bossAccountId, date]
    );
    const row = result.rows[0];
    if (!row) return null;
    const quotas = safeJson(row.quotas, {});
    const chatTotal = quotaTotal(quotas?.chat?.total, MIN_PLAUSIBLE_CHAT_TOTAL);
    const viewTotal = quotaTotal(quotas?.view?.total, 1);
    return { chatTotal, viewTotal, scrapedAt: row.scraped_at || null };
  }

  async getCandidateDetail(candidateId, { bossAccountId, hrAccountId } = {}) {
    return this.#getCandidateDetailSqlite(candidateId, await this.#resolveBossAccountId(bossAccountId ?? hrAccountId));
  }

  async listCandidateIds({
    jobKey, status, resumeState, phoneState, wechatState, keyword,
    dateField, dateFrom, dateTo, hrAccountId, departmentId, bossAccountId
  } = {}) {
    const result = await this.#listCandidatesSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, page: 1, pageSize: 100,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
    const ids = result.items.map((row) => Number(row.id));
    return { ids, total: result.pagination.total };
  }

  async listCandidatesForExport({
    candidateIds,
    hrAccountId,
    departmentId,
    includeHrName = false,
    bossAccountId
  } = {}) {
    return this.#listCandidatesForExportSqlite({
      candidateIds,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async #listCandidatesForExportSqlite({ candidateIds, bossAccountId } = {}) {
    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    const placeholders = normalizedCandidateIds.map((_, index) => `$${index + 1}`).join(', ');
    const orderCase = normalizedCandidateIds
      .map((_, index) => `when $${index + 1} then ${index}`)
      .join(' ');
    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          p.city,
          ${JOB_PHONE_SQLITE_EXPR} as phone,
          ${JOB_WECHAT_SQLITE_EXPR} as wechat,
          ${JOB_PHONE_COLLECTED_AT_SQLITE_EXPR} as phone_collected_at,
          ${JOB_WECHAT_COLLECTED_AT_SQLITE_EXPR} as wechat_collected_at,
          p.education,
          p.experience,
          p.school,
          p.profile_metadata,
          json_extract(p.profile_metadata, '$.age') as age,
          json_extract(p.profile_metadata, '$.sourceProfile.gender') as gender,
          jc.lifecycle_status,
          jc.guard_status,
          jc.resume_state,
          jc.resume_request_count,
          jc.last_resume_requested_at,
          jc.last_inbound_at,
          jc.last_outbound_at,
          jc.resume_path,
          jc.resume_received_at,
          jc.notes,
          jc.workflow_metadata,
          jc.created_at,
          jc.candidate_source_type,
          jc.candidate_source_basis,
          ${LAST_ACTIVITY_SQLITE_EXPR} as last_activity_at,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        where jc.id in (${placeholders})
          and j.boss_account_id = $${normalizedCandidateIds.length + 1}
        order by case jc.id ${orderCase} else ${normalizedCandidateIds.length} end
      `,
      [...normalizedCandidateIds, bossAccountId]
    );

    return result.rows;
  }

  async listResumeBundleCandidates({ candidateIds, hrAccountId, departmentId, bossAccountId } = {}) {
    const normalizedCandidateIds = [...new Set(
      (Array.isArray(candidateIds) ? candidateIds : [])
        .map((candidateId) => Number(candidateId))
        .filter((candidateId) => Number.isInteger(candidateId) && candidateId > 0)
    )];

    if (!normalizedCandidateIds.length) {
      return [];
    }

    return this.#listResumeBundleCandidatesSqlite({
      candidateIds: normalizedCandidateIds,
      bossAccountId: await this.#resolveBossAccountId(bossAccountId ?? hrAccountId)
    });
  }

  async #listResumeBundleCandidatesSqlite({ candidateIds, bossAccountId } = {}) {
    const values = candidateIds.slice();
    const placeholders = candidateIds.map((_, index) => `$${index + 1}`);
    const conditions = [`jc.id in (${placeholders.join(', ')})`];

    values.push(bossAccountId);
    conditions.push(`j.boss_account_id = $${values.length}`);
    // 先存后判会保留不合适候选人的本地简历留档；批量下载这个 PII 出口仍需按 guard_status 排除。
    conditions.push(`jc.guard_status <> 'unsuitable'`);

    const orderCase = candidateIds
      .map((candidateId, index) => `when ${Number(candidateId)} then ${index}`)
      .join(' ');

    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          jc.resume_downloaded_at,
          coalesce(
            jc.resume_path,
            (
              select ca.stored_path
              from candidate_attachments ca
              where ca.job_candidate_id = jc.id
                and ca.status = 'downloaded'
                and ca.stored_path is not null
                and ca.stored_path <> ''
              order by ca.downloaded_at desc, ca.id desc
              limit 1
            )
          ) as resume_path
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        where ${conditions.join(' and ')}
        order by case jc.id ${orderCase} else ${candidateIds.length} end
      `,
      values
    );

    return result.rows;
  }

  async #listCandidatesSqlite({
    jobKey, status, resumeState, phoneState, wechatState, keyword,
    dateField, dateFrom, dateTo, page = 1, pageSize = 20, bossAccountId
  } = {}) {
    const normalizedPage = Math.max(Number(page) || 1, 1);
    const normalizedPageSize = Math.min(Math.max(Number(pageSize) || 20, 1), 100);
    const offset = (normalizedPage - 1) * normalizedPageSize;
    const { values, whereClause } = buildCandidateListWhereSqlite({
      jobKey, status, resumeState, phoneState, wechatState, keyword,
      dateField, dateFrom, dateTo, bossAccountId
    });

    const countResult = await this.pool.query(
      `
        select count(*) as total
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        ${whereClause}
      `,
      values
    );

    const result = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          p.city,
          ${JOB_PHONE_SQLITE_EXPR} as phone,
          ${JOB_WECHAT_SQLITE_EXPR} as wechat,
          ${JOB_PHONE_COLLECTED_AT_SQLITE_EXPR} as phone_collected_at,
          ${JOB_WECHAT_COLLECTED_AT_SQLITE_EXPR} as wechat_collected_at,
          p.education,
          p.experience,
          p.school,
          p.profile_metadata,
          json_extract(p.profile_metadata, '$.age') as age,
          jc.lifecycle_status,
          jc.guard_status,
          jc.resume_state,
          jc.resume_request_count,
          jc.id as candidate_id,
          jc.last_resume_requested_at,
          jc.last_inbound_at,
          jc.last_outbound_at,
          jc.resume_path,
          jc.resume_received_at,
          jc.notes,
          jc.workflow_metadata,
          jc.created_at,
          jc.candidate_source_type,
          jc.candidate_source_basis,
          ${LAST_ACTIVITY_SQLITE_EXPR} as last_activity_at,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        ${whereClause}
        order by ${sqliteDateTimeExpr(LAST_ACTIVITY_SQLITE_EXPR)} desc, jc.id desc
        limit $${values.length + 1}
        offset $${values.length + 2}
      `,
      [...values, normalizedPageSize, offset]
    );

    const total = Number(countResult.rows[0]?.total || 0);
    return {
      items: result.rows,
      pagination: {
        page: normalizedPage,
        pageSize: normalizedPageSize,
        total,
        totalPages: total ? Math.ceil(total / normalizedPageSize) : 0
      }
    };
  }

  async #getCandidateDetailSqlite(candidateId, bossAccountId) {
    const candidateResult = await this.pool.query(
      `
        select
          jc.id,
          j.job_key,
          j.job_name,
          p.boss_encrypt_geek_id,
          p.name,
          p.city,
          ${JOB_PHONE_SQLITE_EXPR} as phone,
          ${JOB_WECHAT_SQLITE_EXPR} as wechat,
          ${JOB_PHONE_COLLECTED_AT_SQLITE_EXPR} as phone_collected_at,
          ${JOB_WECHAT_COLLECTED_AT_SQLITE_EXPR} as wechat_collected_at,
          p.education,
          p.experience,
          p.school,
          p.profile_metadata,
          jc.lifecycle_status,
          jc.guard_status,
          jc.resume_state,
          jc.resume_request_count,
          jc.last_resume_requested_at,
          jc.last_inbound_at,
          jc.last_outbound_at,
          jc.resume_received_at,
          jc.resume_downloaded_at,
          jc.resume_path,
          jc.next_followup_after,
          jc.notes,
          jc.workflow_metadata,
          j.boss_account_id as hr_account_id,
          jc.candidate_source_type,
          jc.candidate_source_basis,
          ps.slot_type as plan_slot_type,
          ps.start_minute as plan_slot_start_minute,
          ps.end_minute as plan_slot_end_minute,
          psr.run_date as plan_slot_run_date
        from job_candidates jc
        join jobs j on j.id = jc.job_id
        join people p on p.id = jc.person_id
        left join sourcing_runs sr on sr.id = jc.source_run_id
        left join plan_slot_runs psr on psr.id = sr.plan_slot_run_id
        left join plan_slots ps on ps.id = psr.slot_id
        where jc.id = $1
          and j.boss_account_id = $2
        limit 1
      `,
      [candidateId, bossAccountId]
    );

    const item = candidateResult.rows[0];
    if (!item) {
      return null;
    }

    const [messagesResult, actionsResult, attachmentsResult, relatedJobsResult] = await Promise.all([
      this.pool.query(
        `
          select
            id,
            direction,
            message_type,
            content_text,
            sent_at
          from candidate_messages
          where job_candidate_id = $1
          order by sent_at is null, sent_at desc, id desc
        `,
        [candidateId]
      ),
      this.pool.query(
        `
          select
            id,
            action_type,
            payload,
            created_at
          from candidate_actions
          where job_candidate_id = $1
          order by created_at desc, id desc
        `,
        [candidateId]
      ),
      this.pool.query(
        `
          select
            id,
            file_name,
            mime_type,
            file_size,
            sha256,
            stored_path,
            status,
            downloaded_at,
            created_at
          from candidate_attachments
          where job_candidate_id = $1
          order by created_at desc, id desc
        `,
        [candidateId]
      ),
      this.pool.query(
        `
          select
            other.id,
            jobs.job_key,
            jobs.job_name,
            other.lifecycle_status,
            other.resume_state,
            other.updated_at
          from job_candidates current_candidate
          join job_candidates other on other.person_id = current_candidate.person_id and other.id <> current_candidate.id
          join jobs on jobs.id = other.job_id
          where current_candidate.id = $1
          order by other.updated_at desc, other.id desc
        `,
        [candidateId]
      )
    ]);

    return {
      ...item,
      messages: messagesResult.rows,
      actions: actionsResult.rows,
      attachments: attachmentsResult.rows,
      relatedJobs: relatedJobsResult.rows
    };
  }
}

function addContactStateCondition(conditions, valueColumn, collectedAtColumn, state) {
  if (state === 'collected') {
    conditions.push(`(nullif(btrim(${valueColumn}), '') is not null or ${collectedAtColumn} is not null)`);
  } else if (state === 'not_collected') {
    conditions.push(`(nullif(btrim(${valueColumn}), '') is null and ${collectedAtColumn} is null)`);
  }
}

function buildCandidateListWhere({
  jobKey, status, resumeState, phoneState, wechatState, keyword,
  dateField, dateFrom, dateTo, hrAccountId, departmentId
} = {}) {
  const values = [];
  const conditions = [];

  if (jobKey) {
    values.push(jobKey);
    conditions.push(`j.job_key = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`jc.lifecycle_status = $${values.length}`);
  }
  if (resumeState) {
    values.push(resumeState);
    conditions.push(`jc.resume_state = $${values.length}`);
  }
  addContactStateCondition(conditions, 'p.phone', 'p.phone_collected_at', phoneState);
  addContactStateCondition(conditions, 'p.wechat', 'p.wechat_collected_at', wechatState);
  if (keyword) {
    values.push(`%${keyword.trim()}%`);
    conditions.push(`(
      coalesce(p.name, '') ilike $${values.length}
      or p.boss_encrypt_geek_id ilike $${values.length}
      or coalesce(j.job_name, '') ilike $${values.length}
    )`);
  }
  if (hrAccountId) {
    values.push(hrAccountId);
    conditions.push(`jc.hr_account_id = $${values.length}`);
  } else if (departmentId) {
    values.push(departmentId);
    conditions.push(`jc.hr_account_id in (select id from hr_accounts where department_id = $${values.length})`);
  }
  if (dateFrom || dateTo) {
    const dateExpressions = {
      created_at: 'jc.created_at',
      resume_received_at: 'jc.resume_received_at'
    };
    const dateExpr = dateExpressions[dateField] || LAST_ACTIVITY_SQL_EXPR;
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`${dateExpr} >= $${values.length}::date`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`${dateExpr} < ($${values.length}::date + interval '1 day')`);
    }
  }

  const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
  return { values, conditions, whereClause };
}

function buildCandidateListWhereSqlite({
  jobKey, status, resumeState, phoneState, wechatState, keyword,
  dateField, dateFrom, dateTo, bossAccountId
} = {}) {
  const values = [];
  const conditions = [];

  if (bossAccountId != null) {
    values.push(bossAccountId);
    conditions.push(`j.boss_account_id = $${values.length}`);
  }
  if (jobKey) {
    values.push(jobKey);
    conditions.push(`j.job_key = $${values.length}`);
  }
  if (status) {
    values.push(status);
    conditions.push(`jc.lifecycle_status = $${values.length}`);
  }
  if (resumeState) {
    values.push(resumeState);
    conditions.push(`jc.resume_state = $${values.length}`);
  }
  addContactStateConditionSqlite(conditions, JOB_PHONE_SQLITE_EXPR, JOB_PHONE_COLLECTED_AT_SQLITE_EXPR, phoneState);
  addContactStateConditionSqlite(conditions, JOB_WECHAT_SQLITE_EXPR, JOB_WECHAT_COLLECTED_AT_SQLITE_EXPR, wechatState);
  if (keyword) {
    values.push(`%${String(keyword).trim().toLowerCase()}%`);
    conditions.push(`(
      lower(coalesce(p.name, '')) like $${values.length}
      or lower(p.boss_encrypt_geek_id) like $${values.length}
      or lower(coalesce(j.job_name, '')) like $${values.length}
    )`);
  }
  if (dateFrom || dateTo) {
    const dateExpressions = {
      created_at: 'jc.created_at',
      resume_received_at: 'jc.resume_received_at'
    };
    const dateExpr = dateExpressions[dateField] || LAST_ACTIVITY_SQLITE_EXPR;
    if (dateFrom) {
      values.push(dateFrom);
      conditions.push(`${sqliteShanghaiDateExpr(dateExpr)} >= date($${values.length})`);
    }
    if (dateTo) {
      values.push(dateTo);
      conditions.push(`${sqliteShanghaiDateExpr(dateExpr)} <= date($${values.length})`);
    }
  }

  const whereClause = conditions.length ? `where ${conditions.join(' and ')}` : '';
  return { values, conditions, whereClause };
}

function addContactStateConditionSqlite(conditions, valueColumn, collectedAtColumn, state) {
  if (state === 'collected') {
    conditions.push(`(nullif(trim(${valueColumn}), '') is not null or ${collectedAtColumn} is not null)`);
  } else if (state === 'not_collected') {
    conditions.push(`(nullif(trim(${valueColumn}), '') is null and ${collectedAtColumn} is null)`);
  }
}

function normalizeDateOnly(value) {
  if (typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value)) return value;
  const d = value ? new Date(value) : new Date();
  if (Number.isNaN(d.getTime())) return formatLocalDate(new Date());
  return formatLocalDate(d);
}

function safeJson(value, fallback = {}) {
  if (!value) return fallback;
  if (typeof value === 'object') return value;
  try { return JSON.parse(value); } catch (_) { return fallback; }
}

function finiteNonNegativeInteger(value) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.floor(n);
}

function snapshotTargetCount(rawSnapshot) {
  const snapshot = safeJson(rawSnapshot, {});
  const jobs = Array.isArray(snapshot.jobs) ? snapshot.jobs : [];
  if (jobs.length) {
    let total = 0;
    let found = false;
    for (const job of jobs) {
      const target = finiteNonNegativeInteger(job?.targetCount);
      if (target == null) continue;
      total += target;
      found = true;
    }
    if (found) return total;
  }
  return finiteNonNegativeInteger(snapshot.targetCount);
}

function quotaTotal(value, minInclusive) {
  const n = Number(value);
  if (!Number.isFinite(n) || n < Number(minInclusive || 1)) return null;
  return Math.floor(n);
}

function formatLocalDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

// YYYY-MM-DD → JS getDay()(本地解析,日期部分与时区无关;target 的 applicable_days 判日用)。
function dowOfDateString(dateStr) {
  const d = new Date(`${dateStr}T00:00:00`);
  return Number.isNaN(d.getTime()) ? new Date().getDay() : d.getDay();
}

// 首页工作台契约 A1:既有 5 字段形状不破坏(旧页兼容),新增字段全部平铺在 stats 内。
// usedLedger=账本口径分子(cap/安全行/done 判定专用);带「约」的近似字段由前端 approx() 标注。
// 显式 null 保留(历史日无冻结 target、waiting/redDot 等不可用字段,前端以 null 判「不可用」而非 0)。
function nullableCount(...values) {
  for (const v of values) {
    if (v === null) return null;
    if (v !== undefined) return Number(v || 0);
  }
  return 0;
}
function normalizeDailyReportStatsRow(date, row) {
  return {
    date,
    greeted: Number(row.greeted || 0),
    usedLedger: Number(row.used_ledger || row.usedLedger || 0),
    target: nullableCount(row.target),
    targetSource: row.target_source === null ? null : (row.target_source || row.targetSource || 'plan'),
    resumes: Number(row.resumes || 0),
    resumesDownloaded: Number(row.resumes_downloaded || row.resumesDownloaded || 0),
    newCandidates: Number(row.new_candidates || row.newCandidates || 0),
    responded: Number(row.responded || 0),
    needsFollowup: Number(row.needs_followup || row.needsFollowup || 0),
    phones: Number(row.phones || 0),
    wechats: Number(row.wechats || 0),
    resumeBucket: Number(row.resume_bucket || row.resumeBucket || 0),
    phoneBucket: Number(row.phone_bucket || row.phoneBucket || 0),
    wechatBucket: Number(row.wechat_bucket || row.wechatBucket || 0),
    dedupPeople: Number(row.dedup_people || row.dedupPeople || 0),
    cardsRead: Number(row.cards_read || row.cardsRead || 0),
    detailRead: Number(row.detail_read || row.detailRead || 0),
    redDot: nullableCount(row.red_dot, row.redDot),
    redDotMine: nullableCount(row.red_dot_mine, row.redDotMine),
    redDotCand: nullableCount(row.red_dot_cand, row.redDotCand),
    rechatSent: Number(row.rechat_sent || row.rechatSent || 0),
    waiting: nullableCount(row.waiting),
    viewTarget: nullableCount(row.view_target ?? row.viewTarget ?? null),
    viewTargetSource: row.view_target_source === null ? null : (row.view_target_source || row.viewTargetSource || null),
    viewSnapshotAt: row.view_snapshot_at || row.viewSnapshotAt || null,
    generatedAt: new Date().toISOString()
  };
}

module.exports = {
  CandidateService
};
