// 业务错误码 → HTTP 响应映射。替代 app.js 错误中间件里的字符串 if 链(P2 余项)。
// body(error) 返回的 JSON 结构 / 字段顺序 / 文案与原中间件逐字一致(C 端 UI 契约)。
const ERROR_CODE_MAP = {
  boss_encrypt_geek_id_missing: {
    status: 400,
    body: () => ({
      error: 'boss_encrypt_geek_id_missing',
      message: '候选人写入缺少 bossEncryptGeekId。'
    })
  },
  candidate_identifier_missing: {
    status: 400,
    body: () => ({
      error: 'candidate_identifier_missing',
      message: '候选人写入缺少 candidateId 或 bossEncryptGeekId。'
    })
  },
  job_key_required_for_geek_lookup: {
    status: 400,
    body: () => ({
      error: 'job_key_required_for_geek_lookup',
      message: '按 bossEncryptGeekId 写入消息、动作或附件时必须同时提供 jobKey。'
    })
  },
  automation_daily_limit_reached: {
    status: 503,
    body: () => ({
      error: 'automation_daily_limit_reached',
      message: '自动化执行通道当日额度已用尽，未实际触发职位同步。'
    })
  },
  automation_provider_error: {
    status: 502,
    body: () => ({
      error: 'automation_provider_error',
      message: '自动化执行通道调用上游服务失败，未实际触发职位同步。'
    })
  },
  boss_login_page_open_failed: {
    status: 502,
    body: () => ({
      error: 'boss_login_page_open_failed',
      message: '未能打开 BOSS 登录页，请确认对应 Chrome 可用后重试。'
    })
  },
  boss_account_not_found: {
    status: 404,
    body: () => ({
      error: 'boss_account_not_found',
      message: '未找到指定的 BOSS 招聘号，请刷新后重试。'
    })
  },
  boss_login_request_forbidden: {
    status: 403,
    body: () => ({
      error: 'boss_login_request_forbidden',
      message: '仅允许从本机寻源助手发起 BOSS 登录。'
    })
  },
  task_already_running: {
    status: 409,
    body: (error) => ({
      error: 'task_already_running',
      message: '当前已有任务在执行，请等待完成后再试。',
      holder: error.holder || null
    })
  },
  job_sync_requires_source_paused: {
    status: 409,
    body: (error) => ({
      error: 'job_sync_requires_source_paused',
      pauseState: error.pauseState || 'running',
      message: '请先在「今日战报」关闭自动寻源，再同步职位。'
    })
  },
  invalid_role: {
    status: 400,
    body: () => ({
      error: 'invalid_role',
      message: '不支持 legacy enterprise_admin 角色，请改用 dept_admin、system_admin 或 hr。'
    })
  },
  schedule_not_found: {
    status: 404,
    body: () => ({
      error: 'schedule_not_found',
      message: '未找到对应的自动化任务配置。'
    })
  },
  source_schedule_blocked: {
    status: 409,
    body: (error) => {
      // 文案按权益类型区分:detail 页查看/下载墙(view/resume)沿用"沟通"会误导用户。
      // reason 由 scheduler 从 sourceScheduleBlock.reason 透传(boss_chat/view/resume_quota_exhausted)。
      const quotaLabel = error.reason === 'boss_view_quota_exhausted'
        ? '查看候选人'
        : error.reason === 'boss_resume_quota_exhausted'
          ? '简历下载'
          : '沟通';
      return {
        error: 'source_schedule_blocked',
        reason: error.reason || 'boss_chat_quota_exhausted',
        blockedUntil: error.blockedUntil || null,
        message: `今日${quotaLabel}权益已达上限，source 寻源已暂停至次日，请勿重复手动触发。`
      };
    }
  },
  boss_auth_paused: {
    status: 409,
    body: (error) => {
      const stateLabel = error.authState === 'login_required'
        ? '该 BOSS 账号当前需重新登录'
        : (error.authState === 'verifying' ? '该 BOSS 账号当前需完成安全验证' : '该 BOSS 账号当前已暂停');
      return {
        error: 'boss_auth_paused',
        authState: error.authState || null,
        authReason: error.authReason || null,
        bossAccountId: error.bossAccountId || null,
        hrAccountId: error.hrAccountId || null,
        message: `${stateLabel}。请 HR 在 Chrome 中重新登录 / 完成验证后，由管理员到"资源管理 → 浏览器实例"点击"标记已恢复"再触发任务。`
      };
    }
  }
};

module.exports = {
  ERROR_CODE_MAP
};
