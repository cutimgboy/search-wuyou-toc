-- 职位级回复规则 prompt:配置寻源里给 LLM 的回复规则入口,
-- followup/复聊生成回复时注入;LLM 据此可判定「无需回复」直接跳过候选人。

alter table jobs
  add column if not exists reply_rule_prompt text;
