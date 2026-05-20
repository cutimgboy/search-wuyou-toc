-- 寻源定制：把"交互方式 / 最多连续复聊次数 / 复聊扫描天数"从排班 slot 级
-- 下沉到岗位级，让 dispatcher 的 inbox_drain（消红点）按候选人当时所在
-- 的岗位走自己的交互方式（之前 drain 一刀切走默认 ['request_resume']）。
--
-- 结构：
--   { "interactionTypes": ["request_resume" | "exchange_phone" | "exchange_wechat"],
--     "rechatConsecutiveOutboundLimit": int,
--     "rechatMaxScanDays": int }
--
-- 与 plan_slot_jobs.metadata.interactionTypes 的关系：slot 级仍可覆盖，
-- 缺省时回落到 jobs.sourcing_customization。

alter table jobs
  add column if not exists sourcing_customization jsonb;
