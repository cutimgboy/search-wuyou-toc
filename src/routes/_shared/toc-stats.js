// ToC 业务数据统计:岗位 / 候选人 / 寻源记录 / Plan slot 计数。
// 单一实现,供 app.js(注入 setup 路由)与 toc.routes.js 共用,统计口径与 SQL 保持一致。
async function getTocBusinessCounts(pool) {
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

module.exports = {
  getTocBusinessCounts
};
