// ToC 业务数据统计:岗位 / 候选人 / 寻源记录 / Plan slot 计数。
// 单一实现,供 app.js(注入 setup 路由)与 toc.routes.js 共用,统计口径与 SQL 保持一致。
//
// 多账号:传入 bossAccountId 时按该账号过滤(子表经父表 jobs/recruitment_plans join);
// 不传则统计全库(用于尚未确定当前账号的引导/总览场景)。
async function getTocBusinessCounts(pool, bossAccountId = null) {
  const acct = Number(bossAccountId);
  const scoped = Number.isInteger(acct) && acct > 0;

  if (!scoped) {
    const [jobs, candidates, runs, planSlots] = await Promise.all([
      pool.query('select count(*) as count from jobs'),
      pool.query('select count(*) as count from job_candidates'),
      pool.query('select count(*) as count from sourcing_runs'),
      pool.query('select count(*) as count from plan_slots')
    ]);
    return {
      jobs: Number(jobs.rows[0]?.count || 0),
      candidates: Number(candidates.rows[0]?.count || 0),
      runs: Number(runs.rows[0]?.count || 0),
      planSlots: Number(planSlots.rows[0]?.count || 0)
    };
  }

  const [jobs, candidates, runs, planSlots] = await Promise.all([
    pool.query('select count(*) as count from jobs where boss_account_id = $1', [acct]),
    pool.query(
      `select count(*) as count
         from job_candidates jc
         join jobs j on j.id = jc.job_id
        where j.boss_account_id = $1`,
      [acct]
    ),
    pool.query('select count(*) as count from sourcing_runs where boss_account_id = $1', [acct]),
    pool.query(
      `select count(*) as count
         from plan_slots s
         join recruitment_plans p on p.id = s.plan_id
        where p.boss_account_id = $1`,
      [acct]
    )
  ]);
  return {
    jobs: Number(jobs.rows[0]?.count || 0),
    candidates: Number(candidates.rows[0]?.count || 0),
    runs: Number(runs.rows[0]?.count || 0),
    planSlots: Number(planSlots.rows[0]?.count || 0)
  };
}

module.exports = {
  getTocBusinessCounts
};
