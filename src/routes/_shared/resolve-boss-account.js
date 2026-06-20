// 解析某 HR 当前 active 的 BOSS 账号 id。ToC 单租户:恒为 1(boss_accounts check id=1)。
// 工厂签名保留(跨组共用),仅返回固定 1。
function createResolveBossAccountForHr() {
  return async function resolveBossAccountForHr() {
    return 1;
  };
}

module.exports = {
  createResolveBossAccountForHr
};
