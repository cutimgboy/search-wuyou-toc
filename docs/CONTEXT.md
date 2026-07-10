# Search-Boss

Backend control plane for HR-driven candidate sourcing on BOSS 直聘. Browser automation runs through deterministic BOSS CLI / Chrome DevTools helpers; Express owns the data, scheduling, and orchestration of who-runs-what-when.

## Language

### Account hierarchy

**HR Account** (`hr_accounts`):
The HR business identity in our system. One HR is one human operator with login credentials.
_Avoid_: HR, user, operator (those are general terms — `User` is the system login row separate from `HR Account`).

**BOSS Account** (`boss_accounts`):
A BOSS 直聘 platform login owned by an HR. **The unit of resource and execution boundary.** Daily greeting quota, browser instance, online state, and orchestration plan all live here.
_Avoid_: 主账号, BOSS 号 (use BOSS Account everywhere).

**Browser Instance** (`browser_instances`):
The Chrome process / CDP endpoint bound 1:1 to a BOSS Account. The physical executor.

**BOSS Job Status** (`jobs.status`):
Must mirror BOSS 职位管理, not invent local wording. Canonical UI labels are **开放中**, **待开放**, **审核未通过**, **已关闭**. Internal values are `open`/legacy `online` for 开放中, `pending_open`, `audit_failed`, and `closed` (legacy `offline` is displayed as 已关闭). **Only 开放中 jobs may enter sourcing / greeting dispatch**; non-open jobs may still be kept for inbox-drain message attribution.

### Orchestration

**Recruitment Plan** (HR-facing UI: **Agent 排班**):
The single living orchestration document for a BOSS Account. Structured as a **flat list of Slots**, where each Slot carries an `applicable_days` set (a subset of Mon-Sun) declaring which days it runs on. Persists across weeks — once HR sets it, the system keeps running it indefinitely until HR edits or discards it. No daily template / daily instance split. Daily counters reset every day; the plan itself does not.

A given day-of-week's "today plan" is derived: filter Slots where today's day-of-week ∈ `applicable_days`, then sort by time. Each Slot's time range must fit within Agent Work Hours for **every** day it applies to.

The HR-facing tab is named **Agent 排班** (Agent Scheduling). "Recruitment Plan" is the internal / PRD term; UI surfaces should say "Agent 排班". "招聘安排" is acceptable as a synonym in PRD prose but not on UI labels.

UX requirement: HR creates one Slot and ticks the days it applies to (Mon-Sun checkboxes). No separate "copy day" mechanism — creation IS the copy. To differentiate one specific day from a multi-day Slot (e.g., "Tuesday's allocation should be different"), HR uncchecks that day from the original Slot and creates a new Slot for it (manual split, no auto-split).

_Avoid_: 时段计划 (use **Slot** for one entry on one day-of-week; the whole document is the **Recruitment Plan**).

**Plan Edit Policy — Snapshot Lock**:
When HR edits the Plan while it is running, the **currently executing slot is immune** — it uses the configuration snapshotted at slot start. **Future slots** (and the dynamic "last greeting slot" identification) use the latest configuration. UI must show "edits will take effect at the next slot" on save. The in-flight slot's config can only be changed by ending the slot first via a separate "立即结束当前时段" action.

**Plan Discard** (废弃 Plan):
HR-triggered. Current candidate's in-flight interaction completes (no half-sent messages); from that moment the BOSS Account enters a no-Plan state — no greeting, no followup, Red Dots still respond per the normal Work-Hours rules.

**Job Removed from Plan** (岗位下架 / 失效):
Discovered when a Plan references a Job that has been delisted or sync'd as unavailable. Behavior: dispatcher silently skips the entry (effective allocation = 0; no Followup attempted); dashboard shows a banner "Plan 包含已下架岗位 X，建议尽快编辑"; Plan does not auto-pause and does not auto-edit the entry — HR must decide.

**Pause** (暂停 BOSS 账号):
A BOSS-Account-level state where **all outbound action halts**: no greeting, no followup, no Red Dot reply. Browser instance is **fully released to HR** for manual operation (BOSS 岗位上下架, manual replies, etc.). Two entries to the same state:
1. HR clicks "暂停任务" button.
2. HR enters the PIP job-management flow (PRD 6.3.3) — system auto-pauses; HR's "完成设置" auto-resumes.

On Resume:
- Red Dot backlog accumulated during Pause is cleared in one pass via `selectChatUnreadFilter` (same as Work-Hours entry behavior).
- If Pause spanned slot boundaries, the system **does not catch up** — missed slots are lost. Dashboard displays "暂停期间跳过 N 个时段 / M 分钟" so HR sees the loss.
- Plan config snapshots: the slot active at resume uses the snapshot taken at *its own original slot start*, not at resume — unless the slot's original time has already passed.

**Slot** (时段 / one entry inside a Recruitment Plan):
A time range (e.g. 08:00-10:00), a single Slot Type, an `applicable_days` set (subset of Mon-Sun), and a list of Jobs:
- **Greeting Slot**: list of Jobs each with a Job Allocation. Priority is derived (allocation desc, tiebreak by UI add order); no separate "Slot Target" or "Job Order" field.
- **Followup Slot**: an ordered list of Jobs (UI add order = priority). No allocation field.

The same Slot runs on every day in `applicable_days` (e.g., a Mon-Fri Slot is one entity that runs five times per week, not five copies).

_Avoid_: 时段计划 (the whole **Recruitment Plan** holds many **Slots**; one slot is just a slot).

**Slot Type** (时段类型):
The kind of work a Slot Plan does. One of **Greeting** (打招呼) or **Followup** (复聊). A slot is exclusively one type.

**Job Allocation** (岗位分配值):
Per-Job greeting target inside a Greeting Slot, e.g. A=10 / B=5 / C=5. Greeting Slots have **only** allocations — no separate Slot Target field, no separate Job Order field. The slot's effective target is the sum of allocations.

**Slot Job Priority**:
The order in which Jobs are processed inside a Slot. Derived, not separately configured:
- **Greeting Slot**: priority = allocation descending. Tiebreak = UI add order (the first job HR added to the slot wins).
- **Followup Slot**: priority = UI add order directly (Followup Slots have no allocation field).
The top-priority Job runs first within the slot.

**Last Greeting Slot Absorb Pass**:
Special behavior of the **last Greeting Slot of the current day** in a Recruitment Plan (the "current day" is the today-row of the weekly grid):
1. All jobs run their normal allocations in priority order, top first.
2. After all jobs finish (allocation met or candidates exhausted), the system performs a second Quota Sync against BOSS.
3. The top-priority Job runs *again*, absorbing the remaining BOSS quota until the quota is zero, candidates run out, or the slot's time ends.

This pass only fires in the last Greeting Slot — not in non-last slots (which idle per Q7c). Non-greeting slots (Followup) never trigger an absorb pass.

**Allocation Fluctuation** (浮动):
Per-Job per-slot ±15% randomization of the configured allocation, with a floor of `max(1, allocation - 3)` for small allocations. Not HR-configurable. Goal: avoid identical day-over-day execution patterns that would skew the account's behavioral fingerprint.

**Followup Constraints** (复聊约束):
Followup is bounded by Job Strategy parameters, not slot-level caps:
- **Scan Window** (扫描天数 / max age, default 7 days, per-Job configurable) — candidates older than this are not re-engaged.
- **Reply Pacing** (cooldown + batch + human-like timing, per-Job configurable) — keeps reply cadence indistinguishable from a human operator.
A Followup Slot processes its current Job until its eligible-candidate queue is empty, then advances to the next Job. No allocation, no per-slot count cap.

**Followup Eligibility** (a candidate is in Job J's "可复聊队列" iff all of):
1. Lifecycle = open thread (已打过招呼 且 未关闭)
2. Within Job J's Scan Window
3. Now ≥ candidate's `next_followup_after` (per-candidate cooldown)
4. `guard_status` ≠ 不合适
5. Followup rounds attempted < Job J's max rounds
6. At least one of Job J's communication goals (resume / phone / wechat) is unmet

**Queue Refresh Semantics**:
- The eligible queue is **recomputed every time** the dispatcher picks the next candidate within a Followup Slot — not a snapshot at slot/job start.
- "A 岗清空" means the queue is empty *at the moment of the next pick*, not "all candidates that were eligible at slot start are processed".
- Queue ordering hint: prefer earliest `next_followup_after`, then oldest `last_outbound_at`.

**Cross-Slot Followup State**:
- Each Followup Slot's processing of a Job is **completely independent** from prior slots — no cursor, no "resume where we left off". Dispatcher recomputes the queue from scratch each time.
- After A → B handoff inside a single slot, the dispatcher **never switches back to A** even if A becomes eligible again. Forward-only ordering preserves explainability.
- Red Dot interrupts are separate: a Red Dot triggers Q2's 5s-SLA path and returns to *the current job* afterward (not to the prior job), and is not the same as "rejoining A's followup queue".

### Filtering Pipeline

The progressive filter chain that decides whether a candidate from the recommend list gets a greeting. **Single mode** — no per-account "fast / standard" toggle (rationale: HR cognitive simplicity. Code complexity does not actually decrease — short-circuit + per-layer empty-skip yields a similar branch count to a two-mode design — but HR onboarding does). The pipeline is **layered with short-circuit**: any layer's reject ends the candidate's evaluation immediately; a layer with empty configuration is skipped (treated as pass-through).

**L1 — BOSS Native Recommendation Filter** (BOSS 网页筛选框):
The filter UI HR configures inside BOSS itself. Our system **sync's** the configuration into the BOSS page so the recommend list is pre-filtered server-side. Coarsest layer, runs on BOSS — non-matching candidates never reach our system. Pre-existing.

**L2 — Card-Level Tag Filter** (卡片标签过滤层):
Hard-rule structured filter on data **available on the recommend card without opening the detail popup** (`inspectRecommendList` output, `boss-browser-commands.js:2483-2565`). HR-configured fields:
- 性别 (男 / 女 / 不限) — *adoption pending DOM data-availability prove-out; current `inspectRecommendList` does not extract gender*
- 年龄 (区间，最大/最小可空) — *BOSS rarely exposes age on cards; adoption pending prove-out*
- 学历 (多选: 初中及以下 / 中专技校 / 高中 / 大专 / 应届 / 本科 / 硕士 / 博士) — multi-select means "含其中一个即可"
- 工作年限 (≥N 年 或 不限)
- 期望城市 (多选)
- 薪资 (区间，最大/最小可空，或 不限)
- 期望岗位 (关键词，可填多个) — matched against card text only; **distinct from L3** which matches resume body

Reject → no popup opened, no quota consumed, candidate iterated past. **This is the hot path; the throughput target lives here.** Supersedes and replaces the legacy `recommend_filters` concept previously referenced under Disqualify Rules.

**L3 — Resume Keyword Filter** (简历关键词过滤层):
Keyword match against the **resume body** (`scrollAndReadResumeDetail` output, post-popup). HR provides multiple keywords; default semantics is "any one match passes". Distinct from L2 期望岗位 keywords (those match card text only). Reject → close popup, no greeting, no quota consumed.

**L4 — LLM 评估** (AI 精筛):
Existing `llmEvaluator.evaluateCandidate` against full resume + custom requirement + enterprise knowledge. Runs only if HR filled the 精筛条件 field on Job Strategy. Empty → L4 skipped, candidate proceeds to greeting. Highest cost layer, lowest deterministic-ness.

**Throughput Target — ~3-5s per card (average, soft)**:
- L2 reject (most cards): ~0.5-2s — no popup, no resume scrape, no LLM.
- L2 pass with L3+L4 both empty: ~3-6s — opens popup, runs **T6 short dwell only** (does **not** call `scrollAndReadResumeDetail`), clicks greet inside popup. See `### Timing Compression` T6.
- L2 pass with L3 OR L4 set: ~7-14s — popup + capped `scrollAndReadResumeDetail` (T7) + L3 keyword match + optional L4 LLM + click greet.

The 3-5s figure is a **per-card-evaluation throughput** target, **not a per-greeting latency** target — cards that pass all layers and actually get greeted still take longer. Anti-fingerprinting constraints (Allocation Fluctuation, Work Hours, mouse trajectory humanisation, T6 popup-open) take precedence over throughput when in conflict — including the explicit choice to **open the popup** on L2-pass-only cards rather than greet from the card list directly (see `### Timing Compression` T6 concept-pivot note).

_Avoid_: 标准模式 / 极速模式 — no mode distinction exists in the system (proposed and rejected; resolved as single mode).
_Avoid_: 标签筛选 used to mean both L1 (BOSS UI box) and L2 (card data) — they are separate layers; reserve "标签" for L2.
_Avoid_: 精筛 used to mean both L3 and L4 — L3 is **Resume Keyword Filter**, L4 is **LLM 评估 / AI 精筛**. The HR-facing field labelled "AI 精筛条件" maps to L4 only.

### Timing Compression

The set of delays inside the source-loop greeting pipeline (`source-loop-service.js`) and the resume-reader (`boss-browser-commands.js: scrollAndReadResumeDetail`). Designed against the throughput target in `Filtering Pipeline`. **Architectural principle — Real Wait vs Fake Wait** (formalised in ADR 0001 — to be drafted):

- **Real Wait (真等)**: waits on an actual DOM/network/event with an explicit timeout. Timeout → fail-fast branch (counted as error). **Not scaled** by Daily Activity Skew.
- **Fake Wait (假等 / 节奏扰动)**: pure `setTimeout` for rhythm shaping; no underlying event. **Scaled by Daily Activity Skew.**

**Mixing the two classes is forbidden.** A `setTimeout` that pretends to wait for a DOM ready (the legacy T3 was this) is an architecture violation — convert it to Real Wait. The repo already has a `waitForPageReady` helper (`boss-browser-commands.js:1907`) used by `navigateTo` — reuse it for new Real Wait positions instead of writing fresh polling.

**Baseline state at `origin/main bdf48b2`** (what dev `coldxiangyu` already shipped in commit `fcd1eae` "激进优化浏览器延迟行为"):

- ✅ Candidate-to-candidate delay compressed: `candidateDelayMin/Max` default → 500/1500ms (was 2000/5000)
- ✅ "Reading delay" magnitude compressed: `readingDelayMin/Max` default → 3000/10000ms (was 5000/15000)
- ✅ "Long idle every 3-6 candidates 8-23s" **deleted** — comment in source notes "规律性的周期 stall 本身就是行为指纹特征"
- ✅ `humanMouseMove` mouse trajectory humanisation in place at click sites
- ✅ `waitForPageReady` exists and is wired to `navigateTo`

**The PRD's Timing Compression scope is what is *still* to do on top of that baseline.**

**Timing positions (target state after this PRD's work)**:

| Pos | Class | Range | Status / Concept Migration |
|---|---|---|---|
| **T1.short** (between cards, L2 rejected or L2-pass-short-dwell complete) | Fake | `uniform[300, 1500]ms × (1+skew)` | Differentiated from origin/main flat 500-1500ms. PRD scope: split T1 into short and full bands per path, plus apply DAS multiplicatively. |
| **T1.full** (post-greet card-to-card, after a card actually greeted via L3+L4 path) | Fake | `uniform[1500, 3500]ms × (1+skew)` | Same — split out of origin/main flat 500-1500ms; tail jitter only on full-path cards. |
| **T2 — Cadence Jitter Pulse** (节奏扰动脉冲, every 3-6 cards) | Fake | `uniform[300, 800]ms × (1+skew)` | **Currently absent in code** — `fcd1eae` deleted the legacy 8-23s long idle and did **not** replace it. PRD scope: add back at 300-800ms with **new** semantics ("break per-second event-density regularity", not "simulate operator going idle"). Trigger period `3 + Math.floor(Math.random() * 4)` to be re-introduced. **Concept change**: legacy long-idle phrase "mimic human browsing rhythm" is dead — do not re-introduce that semantics. |
| **T3 — Popup Load Wait** | Real | reuse `waitForPageReady` helper (`boss-browser-commands.js:1907`); 5s timeout; fail-fast on timeout | **Concept change**: at `origin/main bdf48b2` this is still a 0.5-1.5s `setTimeout` (`source-loop-service.js:819-820`, reusing `candidateDelayMin/Max`). PRD scope: replace with `waitForPageReady` polling. Slow-network behaviour shifts from "false success with empty DOM" to "explicit error counted toward `maxSkips`". |
| **T4 — Resume Reading Delay** | — | **DELETED (PRD scope)** | At `origin/main bdf48b2` this is 3-10s (`source-loop-service.js:822-825`, compressed by `fcd1eae` from legacy 5-15s). PRD scope: **delete the invocation** in the source-loop greet path. Justification: (a) L4 LLM (when configured) provides natural 2-5s dwell, (b) per-card dwell time is a weaker fingerprint signal than Work-Hours activity envelope, (c) on the new L2-pass-short-dwell path the new T6 already provides 0.8-1.5s of dwell. Anyone re-introducing a per-card "reading" sleep should treat it as suspicious. |
| **T5 — Greet Click + Confirm** | Real | event-driven on button-state flip | Unchanged — already correct. |
| **T6 — L2-Pass Short Dwell** (new) | Fake | `uniform[800, 1500]ms × (1+skew)` | **New position**. Triggered when L2 passes AND (L3 keyword config empty AND L4 精筛 config empty). Replaces the popup-open path's `scrollAndReadResumeDetail` invocation: open popup → short dwell only → click greet inside popup → close. Throughput cost ~1-2s/card vs "skip popup entirely" alternative; chosen for anti-fingerprint reasons (real HR doesn't greet without ever opening the detail). **Concept pivot**: the v1 PRD plan to bypass the popup entirely (calling `clickRecommendGreetByCoords` directly on the card) was rejected by dev review and replaced by this T6 path. |
| **T7 — `scrollAndReadResumeDetail` Wall-Clock Cap** (new) | Real | hard cap 5-6s; early-exit when collected ≥ N chars (N tunable, MVP ~1500 chars) | **New behaviour**. At `origin/main bdf48b2` the function has no wall-clock; theoretical worst case 4s + 6 segments × 3.2s ≈ 23s. PRD scope: add a `deadline = Date.now() + capMs` checked at every Phase-1/Phase-3 await, and break out of segment loop when accumulated text length exceeds threshold. Only fires on cards that pass L2 AND need resume body (L3 set OR L4 set). |

**Daily Activity Skew (DAS)**:
Per-BOSS-Account daily multiplicative skew applied to all Fake-class delays.
- **Lifetime**: generated at Work Hours daily entry; regenerated at the next Work Hours entry. Preserved across Pause/Resume within the same day.
- **Value**: magnitude `uniform[0.10, 0.25]`, sign 50/50 coin flip → effective skew ∈ {±10% .. ±25%}. **Bimodal by design** — every day has a clear "fast mood" or "slow mood", no neutral days. Reason: a uniform `[-25%, +25%]` would clump near zero and produce too many bot-flat days.
- **Scope (positive — applies to)**: T1.short, T1.full, T2, T6.
- **Scope (negative — does NOT apply to)**: T3 / T5 / T7 (all Real Wait — bounded by event/timeout, not by jitter), L4 LLM (network-bound), Scroll-and-Skip probability (separate dimension), Allocation Fluctuation (already has its own ±15% — stacking would pollute semantics).

**Scroll-and-Skip Lottery**:
Pre-L2 behavioural noise that emulates "real HR scrolls past a card without engaging at all".
- **MVP default: DISABLED** (`SCROLL_SKIP_ENABLED=false`). Reason: HR's primary pain in MVP is "daily quota not consumed within Work Hours"; subtracting 8-15% from candidate budget upfront is counter-productive. Re-enable only if BOSS-side fingerprint signals emerge in production. **This reverses the earlier-grilling decision to ship enabled** — captured here so future readers see the trade-off was reconsidered, not forgotten.
- **When enabled** — per-day probability `p ∈ uniform[0.08, 0.15]`, fixed for the day, regenerated alongside DAS at Work Hours entry. Per-day rather than per-card so the account has a consistent daily "browse mood".
- **Per-card test (when enabled)**: `Math.random() < p`. On hit:
  1. `scrollCardIntoView` (existing CDP path);
  2. dwell `uniform[200, 500]ms`;
  3. advance to next card. **No** `inspectRecommendList` field-extract, **no** L2-L4, **no** click.
- **Counter**: `stats.scrolled_skipped` (new). Excluded from `stats.totalEvaluated`, `stats.skipped`, and `maxSkips` accounting — Scroll-and-Skip is intentional non-interaction, not a degradation signal.
- **Independent dimension** — not scaled by DAS.

**Randomness Dimensions Summary** (independence required by design — coupling = predictability):

| Dimension | Generator | Lifetime | Scope |
|---|---|---|---|
| Per-step jitter | `uniform[min, max]` per delay | Per-call | T1.short, T1.full, T2, T6, Scroll-and-Skip dwell |
| Daily Activity Skew | `±uniform[0.10, 0.25]` (bimodal) | Per Work-Hours entry | Multiplicative on T1.short, T1.full, T2, T6 |
| Scroll-and-Skip rate | `uniform[0.08, 0.15]`, only when enabled | Per Work-Hours entry | Per-card lottery threshold |
| T2 trigger period | `3 + uniform[0, 4]` candidates | Per trigger | When T2 fires (re-introduced; was deleted in `fcd1eae`) |
| Allocation Fluctuation | `±15%` per Job per Slot | Per slot start | Job allocations only — pre-existing, untouched |

**Throughput (expected after this PRD's work)**:
- L2-rejected card (most cards): ~0.5-2s (T1.short + inspect cost)
- L2-pass card with L3+L4 both empty (new path via T6): ~3-6s (popup open + T3 wait + T6 short dwell + click greet + T1.short tail)
- L2-pass card going through L3 keyword OR L4 LLM: ~7-14s after T7 cap (popup + T3 wait + capped `scrollAndReadResumeDetail` + L4 LLM + click + T1.full tail)
- Daily average per card: ~1.5-4s (depends on L2 hit rate) — meets `Filtering Pipeline` 3-5s/card throughput target.

_Avoid_: 拟人阅读延时 / mimic human reading / "Simulate human reading" — T4 invocation is **slated for deletion** in PRD scope; phrase semantics is dead. If you find a `readingDelay` setTimeout in `#openCandidateDetail` after the PRD ships, it's a regression.
_Avoid_: 长 idle / "mimic human browsing rhythm" — was T2's legacy semantics. Already deleted from code by `fcd1eae`. PRD adds **Cadence Jitter Pulse** at 300-800ms with **different** semantics (event-density jitter, not break simulation). Do not conflate the two.
_Avoid_: "L2 通过 → 不开弹层直点 `clickRecommendGreetByCoords`" — was the v1 PRD plan; **rejected** in v2 dev review for anti-fingerprint reasons. The L2-pass path opens the popup (T6 short dwell), even though `clickRecommendGreetByCoords` is wired and tested. Do not "optimise" by re-routing through the card-direct greet path without re-opening this trade-off.
_Avoid_: putting `setTimeout(..., N)` in front of "wait until DOM ready" code — architecture violation per the Real/Fake distinction (ADR 0001).

### Disqualification

**不合适 / Disqualify**:
A per-Job per-candidate state. Triggered by HR-configured rules or LLM judgment, executed by the system clicking BOSS's native "不合适" button on the candidate's thread. Once set, the candidate is excluded from Job J's Greeting and Followup queues; if the same candidate triggers a Red Dot or reappears in BOSS's recommendation / unread list **for the same Job J**, the system re-clicks "不合适" without engaging.

**不合适 Scope**:
Strictly **per-Job**. The same person on a different Job in the same BOSS Account is evaluated from scratch. (Rationale: 不合适 reasons are nearly always job-specific — skills / location / salary mismatch. Cross-job propagation would over-block honest candidates.)

**Disqualify Triggers** (the three scenarios where the system must re-click 不合适 if the candidate is already disqualified):
1. Red Dot from a disqualified candidate → re-click 不合适, no reply.
2. Disqualified candidate reappears in BOSS recommendation list → filtered out before Greeting (no quota consumed).
3. Disqualified candidate appears in unread list → re-click 不合适, skip Followup.

**Disqualify Rules** (HR-configurable, per-Job; lives on Job Strategy):
- Rule-based **first**, LLM as fallback. Rule matches against any of: candidate's message content, resume text (post-download), candidate profile fields (education, experience, license, etc.).
- Distinct from the **Filtering Pipeline** (L1-L4 above):
  - **Filtering Pipeline** = pre-Greeting filter chain. Reject → candidate is skipped silently, no quota consumed, no 不合适 click.
  - **Disqualify Rules** = mid-conversation / post-resume auto-不合适 click. Triggers when an *already-greeted* candidate's later behavior or richer data crosses a hard line, OR when a recommend-list candidate matches an explicit 不合适 rule strong enough to warrant the click (vs. silent skip).
- Goal: rules cover obvious cases without LLM cost / latency; LLM handles semantic ambiguity (e.g., interpreting candidate's vague intent).

**Job Strategy** (岗位策略):
Per-Job configuration that defines *how* the work is done — knowledge base, enhanced filters, communication targets, info-collection order, followup rules, "不合适" rules, plus reused job-default execution parameters (cooldown, batch size, daily cap, priority). Distinct from Slot Plan, which defines *when* and *with whom*.

**Job** (`jobs`):
A position on BOSS to recruit for. Belongs to one BOSS Account. Many Jobs share one BOSS Account's quota.
_Avoid_: Position, role (use Job).

**Greeting** (打招呼 / `mode='source'`):
Outbound first-touch action against a candidate the Job has not contacted yet. Consumes BOSS Account daily quota.
_Avoid_: Source (it's the internal mode name, not the user-facing concept).

**Followup** (复聊 / `mode='followup'`):
Subsequent action on candidates that already have an open thread — replying, asking for resume / phone / WeChat, marking 不合适. Does **not** consume greeting quota.
_Avoid_: Chat (overloaded — `mode='chat'` exists separately).

**Red Dot** (红点):
An inbound candidate message that lights up the BOSS UI. Preempts whatever Greeting / Followup work is in flight on that BOSS Account, with a target reaction time of **≤ 5 seconds** from appearance to skill action — **but only within the BOSS Account's Work Hours**. Red Dots accumulating outside Work Hours are cleared as a backlog at the next Work-Hours entry. This is a hard anti-fingerprinting constraint, not a perf preference: replying at 4am skews the account's activity-time distribution toward "bot".
_Avoid_: Inbound, reply (those are general terms — Red Dot is the canonical name).

**Work Hours** (HR-facing UI: **Agent 工作时间**):
The per-day-of-week window per BOSS Account during which all activity (Greeting, Followup, Red Dot response) is permitted. Configured as a 7-entry table (Mon-Sun); each entry is either a `{start, end}` range or `null` (off all day). **Hard kill-switch per day.** A day with `null` Work Hours = BOSS Account fully offline that day, equivalent to an automatic Pause for the day; on the next active day's Work-Hours entry the accumulated Red Dot backlog is cleared in one pass.

UI labels surface this as **Agent 工作时间** to make the agent-vs-HR distinction explicit (this is when the agent runs, not when the HR is personally available). Slots reference this — creating a Slot that applies to a day requires that day's Agent 工作时间 to be set; the Slot's time range must fit within the work hours of every day it applies to.

**Slot Constraints** (general rules):
- Slots may not overlap (sequential within a day; gaps allowed — system idles in gaps but still watches Red Dots).
- Slots may not cross midnight (split into two adjacent slots if needed).
- Each Slot must lie entirely within Work Hours.

### Quota

**Greeting Quota** (打招呼配额):
The BOSS-imposed daily cap on outbound first-touch Greetings for a BOSS Account. **BOSS is the sole source of truth.** The system never stores HR-configured caps — HR may consume the quota from the mobile APP, which the backend cannot observe, so any locally-tracked counter would drift.

**Quota Sync** (同步账号权益):
The act of scraping BOSS's "today remaining" number into the system. Three triggers, no others:
1. **Auto — Greeting Slot start**: at the moment a Greeting Slot starts, before any greeting fires.
2. **Auto — Last-Slot Absorb Pass**: in the last Greeting Slot of the day, after normal allocations finish and before the top-priority Job's absorb pass begins.
3. **Manual** — HR clicks "同步账号权益" in the BOSS Account settings.

Within a slot, the system maintains a local decrement against the last-synced value to drive in-slot pacing; that local value is **discarded and re-fetched** at the next sync. Quota Sync does not run for Followup Slots (Followups don't consume quota).

**Followup Quota Independence**:
Followup actions (复聊, Red Dot replies) do not consume Greeting Quota. Confirmed against BOSS's actual model.

**Quota Sync Failure Handling**:
- **At Greeting Slot start**: retry 3× with exponential backoff (~5s/15s/45s); on persistent failure, **skip the slot's greeting work** entirely (Followup and Red Dot handling unaffected). Dashboard banner: "X 时段配额同步失败，未执行打招呼".
- **At Last-Slot Absorb Pass**: same retry policy; on failure, skip the absorb pass (the slot's main allocations already ran).
- **Manual sync (HR clicks 同步账号权益)**: on failure, toast error; HR can retry. Last-known synced value remains displayed with a "X 分钟前同步" timestamp.

**Manual Quota Override** (HR fallback):
When auto-sync persistently fails (e.g., BOSS UI changed, scrape broken), HR is shown a manual entry "今日总配额" in the BOSS Account settings. Semantics:
- Activates **local decrement mode** for the day: each system-fired Greeting decrements the local counter by 1; HR is responsible for manually adjusting the value to account for any mobile-APP consumption.
- Lifetime: today only. At the next Work-Hours entry, the manual value clears and the system returns to auto-sync mode.
- Override priority: if a successful auto-sync occurs after a manual entry, the auto-sync value wins (BOSS is the truth source). The manual value is a strict fallback for "auto-sync is broken".
- Visibility: the manual entry is hidden by default; surfaced in dashboard after 3+ consecutive auto-sync failures.

### Telemetry & Event Tracking

The system distinguishes two streams. They are **not symmetric** — one is operational state with long-term retention, the other is diagnostic / analytics with periodic cleanup.

**Stream split principle**: 凡是承载分析价值的**状态变化**进业务流（长期存）；凡是**过程性诊断**进系统流（定期清）。Retention is decided by the nature of the data, not by per-field exception lists — exemption-based retention is a maintenance trap.

**业务事件流 (Business Event Stream)** — long-term retention:
**Mostly not a new concept** — composed largely of existing operational tables:
- `candidate_messages` — every inbound / outbound message (direction, content_text, sent_at, raw_payload).
- `candidate_actions` — every per-candidate system action (greet, mark 不合适, request resume, etc.) with `action_type` + `payload` + `dedupe_key`.
- `daily_job_stats` — pre-aggregated per-(job, day) counters.
- `boss_recruit_snapshots` — daily quota / metric snapshot scraped from BOSS.

Analytics questions like "HR 先打招呼还是候选人先打招呼" are **derived queries** against `candidate_messages`, not separate埋点 fields. Adding a parallel "business analytics events" table was rejected — it would force double-write and create a consistency surface for no benefit.

**Two real new additions to this stream** (gaps in current schema, not covered by any existing table):
- **`job_state_events`** (new, TBD schema) — Job state changes: 上/下架, title change, type change, JD change, salary change. Today `jobs.status` only stores current state — once a job is delisted or retitled, the prior state is lost. Required for BOSS 流量运营 trend analysis (months/quarters).
- **HR Configuration Change Diff** (extension to `audit_logs`, TBD schema) — Today `audit_logs` records HTTP method/path/status only, no diff. HR edits to Recruitment Plan / Job Strategy / Slot allocation / BOSS Account state currently leave no before/after trail. Required for incident attribution and behavioural analysis.

_Avoid_: "业务埋点" as a code/schema concept. The phrase is fine in conversation but should not appear as a table name, column, or module name — it would imply a separate stream that does not exist.

**System Event Stream (TBD — under design)** — periodic cleanup:
Diagnostic / forensic stream for **过程性** signals only. Cleared on a TTL — long-term analytical value should not live here (if it does, it belongs in business stream instead).

Trunk scope (干线流程) **resolved as all of**: source-loop, followup-loop, Red Dot, resume scrape, Job sync (call log only — state changes go to business stream), Quota sync (call log only), Slot scheduling, Browser instance lifecycle, LLM invocations, frontend HR actions. LLM does not stand alone — it is attached to whichever parent flow invoked it via shared trace_id. Frontend coverage = **关键页面访问 + 关键操作点击 + 执行结果**, not full-page interaction telemetry; HR config change events specifically belong in business stream (audit_logs extension), not here.

Existing partial coverage lives in `sourcing_run_events` (source-loop only); everything else is uninstrumented today. Retention, transport, table layout (extend `sourcing_run_events` vs new unified table), trace_id model all open.

## Relationships

- A **User** owns one or more **HR Accounts**.
- An **HR Account** owns one or more **BOSS Accounts**.
- A **BOSS Account** has at most one active **Browser Instance** and a single daily greeting quota shared across its **Jobs**.
- A **BOSS Account** has many **Jobs**.
- Orchestration is scoped to a **BOSS Account**: time-slot plans, quota accounting, "one execution channel" rule, and Red Dot preemption all apply *within* a BOSS Account, not across.
- **Greeting** consumes the BOSS Account's daily quota; **Followup** and **Red Dot** handling do not.

## Example dialogue

> **Dev:** "If an HR has two BOSS Accounts, do they share the daily greeting quota?"
> **Domain expert:** "No — each BOSS Account has its own quota and its own browser. The HR is just the owner; orchestration runs per BOSS Account."

> **Dev:** "While we're greeting on Job A, a candidate on Job B replies. What happens?"
> **Domain expert:** "That's a Red Dot. We pause the Job A greeting work, handle the Job B reply first, then resume — same BOSS Account, the candidate doesn't care which Job we were on."

## Flagged ambiguities

- "账号" / "账户" used to mean both **HR Account** and **BOSS Account** — resolved: orchestration boundary is **BOSS Account**; **HR Account** is the organizational owner.
- "排班" / "招聘安排" / "时段计划" used interchangeably in PRD — resolved: the whole document is the **Recruitment Plan** (one per BOSS Account); each entry inside it is a **Slot**.
- The Recruitment Plan is a **single living document**, not a template + daily-instance pair. HR sets it; system runs it indefinitely until HR edits or discards. Daily counters reset; the plan does not.
- Recruitment Plan fully replaces the existing per-(job, task) cron-based `scheduled_jobs` orchestration model. Job-level execution params (cooldown, batch, daily cap, priority) live on **Job Strategy**; Slot-level (order, allocation, target) lives on the **Recruitment Plan**.
- Greeting Quota is BOSS-derived only. **Local "used count" is unreliable** because HR may consume quota from the mobile APP — any local tracking would silently drift. The Last Greeting Slot Absorb Pass therefore performs a second Quota Sync after non-absorb work finishes, before the top-priority Job runs its absorb pass.
- Greeting Slot configuration is allocation-only. The PRD's separate "Slot Target" and "Job Order" fields collapse into Job Allocation; priority is derived (allocation desc, tiebreak by UI add order). Followup Slot configuration is order-only; priority is UI add order directly.
- "3-5 秒打一次招呼" was originally stated as per-greet latency; resolved to **per-card-evaluation throughput** under the layered Filtering Pipeline (most cards short-circuit at L2 without ever opening the detail popup; cards that actually get greeted still take longer). Latency-mode interpretation was rejected because it would have required deleting L3/L4 from the greet path, gutting the递进过滤 design.
- "极速模式 / 标准模式" was proposed as a configuration toggle and rejected. Single mode wins not because code complexity drops (it doesn't, materially) but because HR cognitive load drops.
- "标签 / 关键词 / 精筛 / AI 精筛" used loosely across PRD revisions; resolved to the four-layer pipeline above (L1 BOSS native / L2 Card-Level Tag / L3 Resume Keyword / L4 LLM 评估). The field labelled "AI 精筛条件" in the HR UI is **L4 only** — neither L2 nor L3.
- The legacy `recommend_filters` term/variable is superseded by **L2 — Card-Level Tag Filter**. Code or DB columns still named `recommend_filters` are pre-migration shells; future references should use the L2 terminology. Reading the old name as "L1" is wrong — L1 is the BOSS native UI filter.
- **v1 PRD numbers were stale.** The v1 (drafted 2026-05-06) described "current state" as 4-10s candidate delay / 5-15s reading delay / 8-23s long idle every 3-6. By the time of the v2 dev-review, those had **already been compressed in `fcd1eae` "激进优化浏览器延迟行为"** to 0.5-1.5s / 3-10s / deleted respectively. **All "current-state" numbers in `CONTEXT.md` and PRD must be read against `origin/main bdf48b2` baseline, not against the legacy commit `46e41b2` (now discarded).**
- "Simulate human reading the resume detail" (`source-loop-service.js:822-825` at `bdf48b2`, currently 3-10s) is **slated for deletion in PRD scope**, NOT yet deleted in code. v1 PRD claimed it deleted; that was forward-looking. Anyone reading source in `bdf48b2` will still see it.
- "Long idle every 3-6 candidates 8-23s" was **deleted by `fcd1eae`** and is **not currently in code**. PRD scope re-introduces a different concept under the name **Cadence Jitter Pulse** (300-800ms, event-density jitter) — it is *not* a revival of the legacy long-idle. Conflating them is wrong.
- The popup-load `setTimeout` at `bdf48b2` is 0.5-1.5s (re-using `candidateDelayMin/Max`, `source-loop-service.js:819-820`), **not** 4-10s as v1 PRD said. PRD scope still converts it to **Real Wait via existing `waitForPageReady`** helper (`boss-browser-commands.js:1907`), but the savings vs current state is small; the architectural reason (deterministic failure mode on slow networks) is the real driver.
- **`scrollAndReadResumeDetail` is the dominant cost**, not the setTimeouts. Theoretical worst case at `bdf48b2` is ~23s/card (Phase 1 4s + 6 segments × 3.2s); typical 6-15s. v1 PRD did not name this — surfaced by dev review. PRD v2 adds T7 wall-clock cap (5-6s + early-exit at ≥1500 chars).
- **L2-pass shortcut path pivot**: v1 PRD specified "L2 通过 + L3+L4 都空 → skip popup, click `clickRecommendGreetByCoords` on card directly". v2 dev review reversed this to "open popup + short dwell (T6 800-1500ms) + skip `scrollAndReadResumeDetail` + click greet inside popup". Reasoning: real HR rarely greets without ever opening detail; long-term BOSS-side behavioural fingerprint risk outweighs the 1-2s/card throughput cost. `clickRecommendGreetByCoords` remains wired and tested but **MVP does not use it from source-loop**.
- **Scroll-and-Skip Lottery default reversed**: an earlier grilling round locked `p ∈ uniform[0.08, 0.15]` enabled by default. v2 dev review reversed to **MVP default OFF** (`SCROLL_SKIP_ENABLED=false`). Reasoning: HR's MVP pain is "quota not consumed", and pre-subtracting 8-15% from candidate budget conflicts with that. Re-enable only if BOSS-side fingerprint signals appear in production. Captured here so a future reader sees the trade-off was reconsidered, not forgotten.
- "业务埋点" / "数据埋点" was proposed as a new tracking layer; resolved to **no new concept** — most named data points already live in `candidate_messages` + `candidate_actions` + `boss_recruit_snapshots` + `daily_job_stats`. Two real gaps surfaced and were promoted to the business stream (long-term retention): **`job_state_events`** (job 上下架/标题/类型变更历史) and an **`audit_logs` diff extension** (HR 配置变更 before/after). See `### Telemetry & Event Tracking`.
- Stream-split principle for telemetry: state-change-with-analytical-value → business stream (long-term); process-diagnostic → system stream (TTL'd). Per-field retention exceptions are forbidden — they create a double standard that rots over time.
