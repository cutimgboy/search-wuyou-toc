const SEARCH_SOURCE_EVENT_TYPES = [
  'candidate_upserted',
  'candidate_evaluated',
  'candidate_card_read',
  'greet_sent',
  'candidate_resume_stage_skipped'
];

const CONVERSATION_MODES = [
  'inbox_drain',
  'followup',
  'rechat'
];

const CONVERSATION_TOUCH_EVENT_TYPES = [
  'candidate_upserted',
  'messages_synced',
  'resume_downloaded',
  'resume_request_sent',
  'exchange_phone_collected',
  'exchange_wechat_collected'
];

const CONVERSATION_TOUCH_ACTION_TYPES = [
  'resume_downloaded',
  'resume_request_sent',
  'exchange_phone_collected',
  'exchange_wechat_collected'
];

const CANDIDATE_SOURCE_CACHE_BACKFILL_KEY = 'candidate_source_cache_backfilled_v1';

function quotedList(values) {
  return values.map((value) => `'${String(value).replace(/'/g, "''")}'`).join(', ');
}

const SEARCH_SOURCE_EVENTS_SQL = quotedList(SEARCH_SOURCE_EVENT_TYPES);
const CONVERSATION_MODES_SQL = quotedList(CONVERSATION_MODES);
const CONVERSATION_TOUCH_EVENTS_SQL = quotedList(CONVERSATION_TOUCH_EVENT_TYPES);
const CONVERSATION_TOUCH_ACTIONS_SQL = quotedList(CONVERSATION_TOUCH_ACTION_TYPES);

function sourceTypeCase({ searchSource, searchGreet, conversationCreated, conversationTouch }) {
  return `case
    when (${searchSource}) = 1 and (${conversationTouch}) = 1 and (${searchGreet}) = 0 then 'both'
    when (${searchSource}) = 1 then 'search'
    when (${conversationCreated}) = 1 then 'inbound'
    else 'unknown'
  end`;
}

function sourceBasisCase({ searchSource, searchGreet, conversationCreated, conversationTouch }) {
  return `case
    when (${searchSource}) = 1 and (${conversationTouch}) = 1 and (${searchGreet}) = 0 then 'source_and_conversation'
    when (${searchSource}) = 1 then 'source_run'
    when (${conversationCreated}) = 1 then 'conversation_created'
    else 'no_source_signal'
  end`;
}

function recomputeTypeSql() {
  const expressions = {
    searchSource: 'has_search_source',
    searchGreet: 'has_search_greet',
    conversationCreated: 'has_conversation_created',
    conversationTouch: 'has_conversation_touch'
  };
  return {
    type: sourceTypeCase(expressions),
    basis: sourceBasisCase(expressions)
  };
}

async function ensureCandidateSourceCacheColumns(pool) {
  const info = await pool.query('pragma table_info(job_candidates)');
  const existing = new Set((info.rows || []).map((row) => row.name));
  const wanted = [
    ['has_search_source', 'integer not null default 0 check (has_search_source in (0, 1))'],
    ['has_search_greet', 'integer not null default 0 check (has_search_greet in (0, 1))'],
    ['has_conversation_created', 'integer not null default 0 check (has_conversation_created in (0, 1))'],
    ['has_conversation_touch', 'integer not null default 0 check (has_conversation_touch in (0, 1))'],
    ['candidate_source_type', "text not null default 'unknown' check (candidate_source_type in ('search', 'inbound', 'both', 'unknown'))"],
    ['candidate_source_basis', "text not null default 'no_source_signal'"]
  ];

  for (const [name, definition] of wanted) {
    if (!existing.has(name)) {
      await pool.exec(`alter table job_candidates add column ${name} ${definition}`);
    }
  }
}

async function markCandidateSourceFlags(pool, {
  candidateId,
  hasSearchSource = false,
  hasSearchGreet = false,
  hasConversationCreated = false,
  hasConversationTouch = false
} = {}) {
  if (!pool || !candidateId) return { rowCount: 0 };
  if (!hasSearchSource && !hasSearchGreet && !hasConversationCreated && !hasConversationTouch) {
    return { rowCount: 0 };
  }

  const searchSource = 'case when $2 then 1 else has_search_source end';
  const searchGreet = 'case when $3 then 1 else has_search_greet end';
  const conversationCreated = 'case when $4 then 1 else has_conversation_created end';
  const conversationTouch = 'case when $5 then 1 else has_conversation_touch end';

  return pool.query(
    `
      update job_candidates
      set has_search_source = ${searchSource},
          has_search_greet = ${searchGreet},
          has_conversation_created = ${conversationCreated},
          has_conversation_touch = ${conversationTouch},
          candidate_source_type = ${sourceTypeCase({ searchSource, searchGreet, conversationCreated, conversationTouch })},
          candidate_source_basis = ${sourceBasisCase({ searchSource, searchGreet, conversationCreated, conversationTouch })}
      where id = $1
    `,
    [
      candidateId,
      Boolean(hasSearchSource),
      Boolean(hasSearchGreet),
      Boolean(hasConversationCreated),
      Boolean(hasConversationTouch)
    ]
  );
}

async function markCandidateSourceFromRun(pool, { candidateId, runId, workflowMetadata } = {}) {
  if (!pool || !candidateId) return { rowCount: 0 };
  const hasWorkflowConversationTouch = workflowMetadataHasConversationTouch(workflowMetadata);
  if (!runId && !hasWorkflowConversationTouch) return { rowCount: 0 };

  const sourceRunSearch = `case when $2 is not null and exists (
    select 1 from sourcing_runs sr where sr.id = $2 and sr.mode = 'source'
  ) then 1 else has_search_source end`;
  const sourceRunConversation = `case when $2 is not null and exists (
    select 1 from sourcing_runs sr where sr.id = $2 and sr.mode in (${CONVERSATION_MODES_SQL})
  ) then 1 else has_conversation_created end`;
  const conversationTouch = `case when $3 or ($2 is not null and exists (
    select 1 from sourcing_runs sr where sr.id = $2 and sr.mode in (${CONVERSATION_MODES_SQL})
  )) then 1 else has_conversation_touch end`;
  const searchGreet = 'has_search_greet';

  return pool.query(
    `
      update job_candidates
      set has_search_source = ${sourceRunSearch},
          has_conversation_created = ${sourceRunConversation},
          has_conversation_touch = ${conversationTouch},
          candidate_source_type = ${sourceTypeCase({
            searchSource: sourceRunSearch,
            searchGreet,
            conversationCreated: sourceRunConversation,
            conversationTouch
          })},
          candidate_source_basis = ${sourceBasisCase({
            searchSource: sourceRunSearch,
            searchGreet,
            conversationCreated: sourceRunConversation,
            conversationTouch
          })}
      where id = $1
    `,
    [candidateId, runId || null, hasWorkflowConversationTouch]
  );
}

async function markCandidateSourceFromAction(pool, { candidateId, runId, actionType } = {}) {
  if (!pool || !candidateId || !actionType) return { rowCount: 0 };
  const isGreet = actionType === 'greet_sent';
  const isConversationTouchAction = CONVERSATION_TOUCH_ACTION_TYPES.includes(actionType);
  if (!isGreet && !isConversationTouchAction) return { rowCount: 0 };

  const sourceRunSearch = isGreet
    ? `case when $2 is not null and exists (
        select 1 from sourcing_runs sr where sr.id = $2 and sr.mode = 'source'
      ) then 1 else has_search_source end`
    : 'has_search_source';
  const sourceGreet = isGreet ? '1' : 'has_search_greet';
  const conversationCreated = 'has_conversation_created';
  const conversationTouch = isConversationTouchAction
    ? `case when $2 is not null and exists (
        select 1 from sourcing_runs sr where sr.id = $2 and sr.mode in (${CONVERSATION_MODES_SQL})
      ) then 1 else has_conversation_touch end`
    : 'has_conversation_touch';

  return pool.query(
    `
      update job_candidates
      set has_search_source = ${sourceRunSearch},
          has_search_greet = ${sourceGreet},
          has_conversation_touch = ${conversationTouch},
          candidate_source_type = ${sourceTypeCase({
            searchSource: sourceRunSearch,
            searchGreet: sourceGreet,
            conversationCreated,
            conversationTouch
          })},
          candidate_source_basis = ${sourceBasisCase({
            searchSource: sourceRunSearch,
            searchGreet: sourceGreet,
            conversationCreated,
            conversationTouch
          })}
      where id = $1
    `,
    [candidateId, runId || null]
  );
}

async function markCandidateSourceFromMessage(pool, { candidateId, runId, rawPayload } = {}) {
  if (!pool || !candidateId) return { rowCount: 0 };
  const payloadConversationTouch = payloadSource(rawPayload) === 'followup_visible_thread_sync';

  const searchSource = 'has_search_source';
  const searchGreet = 'has_search_greet';
  const conversationCreated = 'has_conversation_created';
  const conversationTouch = `case when $3 or ($2 is not null and exists (
    select 1 from sourcing_runs sr where sr.id = $2 and sr.mode in (${CONVERSATION_MODES_SQL})
  )) then 1 else has_conversation_touch end`;

  if (!runId && !payloadConversationTouch) return { rowCount: 0 };

  return pool.query(
    `
      update job_candidates
      set has_conversation_touch = ${conversationTouch},
          candidate_source_type = ${sourceTypeCase({ searchSource, searchGreet, conversationCreated, conversationTouch })},
          candidate_source_basis = ${sourceBasisCase({ searchSource, searchGreet, conversationCreated, conversationTouch })}
      where id = $1
    `,
    [candidateId, runId || null, payloadConversationTouch]
  );
}

async function markCandidateSourceFromAttachment(pool, { candidateId, runId } = {}) {
  if (!pool || !candidateId || !runId) return { rowCount: 0 };

  const searchSource = 'has_search_source';
  const searchGreet = 'has_search_greet';
  const conversationCreated = 'has_conversation_created';
  const conversationTouch = `case when exists (
    select 1 from sourcing_runs sr where sr.id = $2 and sr.mode in (${CONVERSATION_MODES_SQL})
  ) then 1 else has_conversation_touch end`;

  return pool.query(
    `
      update job_candidates
      set has_conversation_touch = ${conversationTouch},
          candidate_source_type = ${sourceTypeCase({ searchSource, searchGreet, conversationCreated, conversationTouch })},
          candidate_source_basis = ${sourceBasisCase({ searchSource, searchGreet, conversationCreated, conversationTouch })}
      where id = $1
    `,
    [candidateId, runId]
  );
}

async function markCandidateSourceFromRunEvent(pool, { runId, eventType, payload } = {}) {
  if (!pool || !runId || !eventType) return { rowCount: 0 };
  const bossEncryptGeekId = payloadBossEncryptGeekId(payload);
  if (!bossEncryptGeekId) return { rowCount: 0 };
  const jobKey = payloadJobKey(payload);

  const isSearchSourceEvent = SEARCH_SOURCE_EVENT_TYPES.includes(eventType);
  const isSearchGreetEvent = eventType === 'greet_sent';
  const isConversationTouchEvent = CONVERSATION_TOUCH_EVENT_TYPES.includes(eventType);
  const isConversationCreatedEvent = eventType === 'candidate_upserted';
  if (!isSearchSourceEvent && !isSearchGreetEvent && !isConversationTouchEvent && !isConversationCreatedEvent) {
    return { rowCount: 0 };
  }

  const sourceMode = `exists (select 1 from sourcing_runs sr where sr.id = $1 and sr.mode = 'source')`;
  const conversationMode = `exists (select 1 from sourcing_runs sr where sr.id = $1 and sr.mode in (${CONVERSATION_MODES_SQL}))`;
  const searchSource = `case when $4 and ${sourceMode} then 1 else has_search_source end`;
  const searchGreet = `case when $5 and ${sourceMode} then 1 else has_search_greet end`;
  const conversationCreated = `case when $7 and ${conversationMode} then 1 else has_conversation_created end`;
  const conversationTouch = `case when $6 and ${conversationMode} then 1 else has_conversation_touch end`;

  return pool.query(
    `
      update job_candidates
      set has_search_source = ${searchSource},
          has_search_greet = ${searchGreet},
          has_conversation_created = ${conversationCreated},
          has_conversation_touch = ${conversationTouch},
          candidate_source_type = ${sourceTypeCase({ searchSource, searchGreet, conversationCreated, conversationTouch })},
          candidate_source_basis = ${sourceBasisCase({ searchSource, searchGreet, conversationCreated, conversationTouch })}
      where person_id in (
              select id from people where boss_encrypt_geek_id = $2
            )
        and (
          ($3 is not null and job_id in (select id from jobs where job_key = $3))
          or ($3 is null and job_id in (
            select sr.job_id from sourcing_runs sr where sr.id = $1 and sr.job_id is not null
          ))
        )
    `,
    [
      runId,
      bossEncryptGeekId,
      jobKey || null,
      isSearchSourceEvent,
      isSearchGreetEvent,
      isConversationTouchEvent,
      isConversationCreatedEvent
    ]
  );
}

async function backfillCandidateSourceCache(pool, { force = false } = {}) {
  if (!pool) return { skipped: true };
  if (!force) {
    const existing = await pool.query(
      'select value from app_settings where key = $1 limit 1',
      [CANDIDATE_SOURCE_CACHE_BACKFILL_KEY]
    );
    if (String(existing.rows[0]?.value || '') === '1') {
      return { skipped: true };
    }
  }

  await pool.exec('begin');
  try {
    await pool.query(
      `
        update job_candidates
        set has_search_source = 0,
            has_search_greet = 0,
            has_conversation_created = 0,
            has_conversation_touch = 0,
            candidate_source_type = 'unknown',
            candidate_source_basis = 'no_source_signal'
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_search_source = 1
        where source_run_id in (
          select id from sourcing_runs where mode = 'source'
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_conversation_created = 1,
            has_conversation_touch = 1
        where source_run_id in (
          select id from sourcing_runs where mode in (${CONVERSATION_MODES_SQL})
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_conversation_touch = 1
        where json_extract(workflow_metadata, '$.source') in ('deterministic_followup_loop', 'rechat_loop')
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_conversation_touch = 1
        where id in (
          select job_candidate_id
          from candidate_messages
          where json_extract(raw_payload, '$.source') = 'followup_visible_thread_sync'
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_search_greet = 1
        where id in (
          select job_candidate_id
          from candidate_actions
          where action_type = 'greet_sent'
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_search_source = 1
        where id in (
          select jc.id
          from sourcing_run_events sre
          join sourcing_runs sr on sr.id = sre.run_id
          join people p on p.boss_encrypt_geek_id = json_extract(sre.payload, '$.bossEncryptGeekId')
          join job_candidates jc on jc.person_id = p.id
          join jobs j on j.id = jc.job_id
          where sr.mode = 'source'
            and sre.event_type in (${SEARCH_SOURCE_EVENTS_SQL})
            and (
              json_extract(sre.payload, '$.jobKey') is null
              or json_extract(sre.payload, '$.jobKey') = j.job_key
            )
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_search_greet = 1
        where id in (
          select jc.id
          from sourcing_run_events sre
          join sourcing_runs sr on sr.id = sre.run_id
          join people p on p.boss_encrypt_geek_id = json_extract(sre.payload, '$.bossEncryptGeekId')
          join job_candidates jc on jc.person_id = p.id
          join jobs j on j.id = jc.job_id
          where sr.mode = 'source'
            and sre.event_type = 'greet_sent'
            and (
              json_extract(sre.payload, '$.jobKey') is null
              or json_extract(sre.payload, '$.jobKey') = j.job_key
            )
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_conversation_created = 1
        where id in (
          select jc.id
          from sourcing_run_events sre
          join sourcing_runs sr on sr.id = sre.run_id
          join people p on p.boss_encrypt_geek_id = json_extract(sre.payload, '$.bossEncryptGeekId')
          join job_candidates jc on jc.person_id = p.id
          join jobs j on j.id = jc.job_id
          where sr.mode in (${CONVERSATION_MODES_SQL})
            and sre.event_type = 'candidate_upserted'
            and (
              json_extract(sre.payload, '$.jobKey') is null
              or json_extract(sre.payload, '$.jobKey') = j.job_key
            )
        )
      `
    );

    await pool.query(
      `
        update job_candidates
        set has_conversation_touch = 1
        where id in (
          select jc.id
          from sourcing_run_events sre
          join sourcing_runs sr on sr.id = sre.run_id
          join people p on p.boss_encrypt_geek_id = json_extract(sre.payload, '$.bossEncryptGeekId')
          join job_candidates jc on jc.person_id = p.id
          join jobs j on j.id = jc.job_id
          where sr.mode in (${CONVERSATION_MODES_SQL})
            and sre.event_type in (${CONVERSATION_TOUCH_EVENTS_SQL})
            and (
              json_extract(sre.payload, '$.jobKey') is null
              or json_extract(sre.payload, '$.jobKey') = j.job_key
            )
        )
      `
    );

    const recompute = recomputeTypeSql();
    await pool.query(
      `
        update job_candidates
        set candidate_source_type = ${recompute.type},
            candidate_source_basis = ${recompute.basis}
      `
    );

    await pool.query(
      `
        insert into app_settings (key, value, updated_at)
        values ($1, '1', current_timestamp)
        on conflict (key) do update
          set value = excluded.value,
              updated_at = current_timestamp
      `,
      [CANDIDATE_SOURCE_CACHE_BACKFILL_KEY]
    );

    await pool.exec('commit');
    return { skipped: false };
  } catch (error) {
    try {
      await pool.exec('rollback');
    } catch (_rollbackError) {}
    throw error;
  }
}

function workflowMetadataHasConversationTouch(value) {
  const metadata = metadataObject(value);
  return ['deterministic_followup_loop', 'rechat_loop'].includes(String(metadata.source || ''));
}

function payloadSource(value) {
  const payload = metadataObject(value);
  return String(payload.source || '');
}

function payloadBossEncryptGeekId(value) {
  const payload = metadataObject(value);
  return payload.bossEncryptGeekId || payload.boss_encrypt_geek_id || payload.encryptGeekId || payload.geekId || null;
}

function payloadJobKey(value) {
  const payload = metadataObject(value);
  return payload.jobKey || payload.job_key || null;
}

function metadataObject(value) {
  if (!value) return {};
  if (typeof value === 'object') return value;
  try {
    return JSON.parse(value);
  } catch (_error) {
    return {};
  }
}

module.exports = {
  CANDIDATE_SOURCE_CACHE_BACKFILL_KEY,
  SEARCH_SOURCE_EVENT_TYPES,
  CONVERSATION_MODES,
  CONVERSATION_TOUCH_EVENT_TYPES,
  CONVERSATION_TOUCH_ACTION_TYPES,
  ensureCandidateSourceCacheColumns,
  markCandidateSourceFlags,
  markCandidateSourceFromRun,
  markCandidateSourceFromAction,
  markCandidateSourceFromMessage,
  markCandidateSourceFromAttachment,
  markCandidateSourceFromRunEvent,
  backfillCandidateSourceCache
};
