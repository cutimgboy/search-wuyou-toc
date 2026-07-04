// 单步 dispatcher 的纯决策函数(无 I/O、无 this、无 await)。
// 取代 #finishSlotJobsSequentially 的 while(true) 跨岗长循环里"选哪个岗、打多少"的判断:
// 每次只选 position 最小且未满额的一个岗,batchSize 用保守硬上限截断(宁可欠配绝不超配)。
// 控量真值(completedGreeted / greetWindows[].greeted)由 caller 用 candidate_actions 账本
// 算好后塞进 item,本函数只做排序 + 时段判定 + 选择。
//
// 岗位级打招呼计划扩展(nowMinute 提供时生效):
//  - item.greetWindows = [{start,end,count,greeted,exhausted,startText,endText}](分钟窗口,已按账本填 greeted):
//    只有当前分钟落在某未满/未跑空窗口内才可跑,batchSize = min(窗口剩余, 日级剩余, cap);
//    不在窗口内但今天还有未来窗口未完工 → 该岗计 'wait'(绝不能让 slot_run 被判 done,
//    否则晚间窗口永远不会被拾起);exhausted(窗口内跑空)的窗口不再派发,防窗口内重试风暴。
//    日级剩余 = targetCount(Σcount) - completedGreeted(全天账本):窗口账本只数窗口内的动作,
//    当天先按旧配置(系统时段/旧窗口)打过的招呼不落在新窗口里,没有这道闸会「设置的招呼数
//    +上原来的招呼数」双计数超发;窗口之间的每窗 count 硬隔离语义不变,日级闸只封顶不重分。
//  - item.activeWindow = {start,end}(system 岗的全局工作窗):自定义窗口把 tick 的活跃期
//    扩到全局窗之外后,system 岗必须显式按全局窗门控 —— 窗口已过不跑,窗口未到计 'wait'。
//  - nowMinute 缺省(旧调用/旧路径)→ 跳过全部时段判定,greetWindows 岗不可跑(由调用方过滤),
//    与既有单测/旧行为零漂移。
// 返回 { action: 'run', item, batchSize, window? } | { action: 'wait' } | { action: 'done' }

const BATCH_HARD_CAP = 8;

function pickNextSlotJob({ items, batchHardCap = BATCH_HARD_CAP, nowMinute = null } = {}) {
  const cap = Number.isFinite(Number(batchHardCap)) && Number(batchHardCap) > 0
    ? Math.floor(Number(batchHardCap))
    : BATCH_HARD_CAP;
  // 注意 Number(null)===0:缺省必须显式判 null/undefined,否则旧调用会被当成午夜 0 点。
  const minute = nowMinute == null || !Number.isFinite(Number(nowMinute)) ? null : Number(nowMinute);
  const ranked = (Array.isArray(items) ? items : []).slice().sort((a, b) => (
    Number(a.position || 0) - Number(b.position || 0)
    || Number(a.job?.id || 0) - Number(b.job?.id || 0)
  ));
  let sawWaitingJob = false;
  for (const item of ranked) {
    const windows = Array.isArray(item.greetWindows) && item.greetWindows.length
      ? item.greetWindows
      : null;
    if (windows) {
      if (minute === null) continue; // 无时刻上下文 → custom 岗不可跑(旧路径由调用方过滤)
      // 日级余额闸:completedGreeted 是全天账本(含窗口外/改配置前/手动立即寻源的招呼),
      // targetCount = Σcount。日级剩余 ≤0 → 该岗今天已满,既不派发也不 wait(未来窗口
      // 不该为一个已花完预算的岗把 slot_run 吊着)。
      const dayTarget = Number.isFinite(Number(item.targetCount)) ? Number(item.targetCount) : null;
      const dayDone = Math.max(0, Math.round(Number(item.completedGreeted) || 0));
      const dayRemaining = dayTarget === null ? null : Math.max(0, dayTarget - dayDone);
      if (dayRemaining !== null && dayRemaining <= 0) continue;
      const isOpen = (w) => !w.exhausted && Math.max(0, Math.round(Number(w.greeted) || 0)) < w.count;
      const current = windows.find((w) => w.start <= minute && minute < w.end);
      if (current && isOpen(current)) {
        const done = Math.max(0, Math.round(Number(current.greeted) || 0));
        const windowRemaining = Math.max(0, current.count - done);
        return {
          action: 'run',
          item,
          batchSize: dayRemaining === null
            ? Math.min(windowRemaining, cap)
            : Math.min(windowRemaining, dayRemaining, cap),
          window: current
        };
      }
      if (windows.some((w) => w.start > minute && isOpen(w))) sawWaitingJob = true;
      continue;
    }

    const target = Number.isFinite(Number(item.targetCount)) ? Number(item.targetCount) : null;
    if (target === null) {
      // 无限量岗(followup-type / 无 allocation):保留旧 unbounded 语义,batchSize=null 透传给
      // source-loop 自限(maxSkips/consecutiveSkips 等),不截断成有界小批 —— 否则对 followup slot
      // 产生行为漂移。greeting 岗 target 恒非 null,不走这条。
      return { action: 'run', item, batchSize: null };
    }
    const done = Math.max(0, Math.round(Number(item.completedGreeted) || 0));
    const remaining = Math.max(0, target - done);
    if (remaining <= 0) continue;
    // system 岗全局窗门控:仅在提供了时刻与窗口时生效(自定义窗口把活跃期扩出全局窗后必需)。
    const win = item.activeWindow;
    if (minute !== null && win && Number.isFinite(Number(win.start)) && Number.isFinite(Number(win.end))) {
      if (minute < Number(win.start)) {
        sawWaitingJob = true;
        continue;
      }
      if (minute >= Number(win.end)) continue; // 全局窗已过:今天不再补打
    }
    return { action: 'run', item, batchSize: Math.min(remaining, cap) };
  }
  return sawWaitingJob ? { action: 'wait' } : { action: 'done' };
}

module.exports = { pickNextSlotJob, BATCH_HARD_CAP };
