// SQL 方言适配层 —— PG 与 SQLite 的「纯 SQL 片段」生成器集中点
//
// 背景:服务层用 this.isSqlite(= isSqlitePool(pool))在内联 SQL 里按方言切换片段,
// 此前这些片段(如 now() vs current_timestamp)以三元字面量散落各服务。集中到此处后:
//  - 方言差异成为「单一事实源」,新代码引用 helper 而非重新发明三元;
//  - 每个 helper 配 golden 单测逐值固化两方言输出,作为方言收敛/吸收的安全网。
//
// 约定:helper 接收 isSqlite:boolean,返回可直接内插进 SQL 模板的字符串片段。
// 仅放「纯字符串差异且语义等价」的方言对;涉及结构/副作用差异的分叉留在服务层(Tier C)。

// 当前时间戳表达式:PG 用 now(),SQLite 用 current_timestamp。
// 站点:browser-instance-manager(releaseInstance/markInstanceBusy)、job-service(#startSyncRun)。
function sqlNow(isSqlite) {
  return isSqlite ? 'current_timestamp' : 'now()';
}

module.exports = {
  sqlNow
};
