# Recovery and session reference

## Session lifecycle (real tool names)

Use durable sessions through the project-memory MCP server:

1. **Start / resume once.** Call `session_resume` once at session start. It returns
   project identity, versions/gates, handoff previews, next/blockers, recent changes,
   relevant refs with detail handles, remaining readiness/review obligations, other active
   work and read-only drift against optional client metadata. Do **not** duplicate startup
   reads with separate `overview`, `handoff_get` and `task_next` calls — `session_resume`
   replaces them. Pass `sessionId` to select your session or omit it to select the active
   task before new work; expose other active work without taking ownership.
2. **Bind / checkpoint.** `session_start({sessionId?, taskId?, name?, workspace?, branch?,
   head?, worktree?, versions?, capabilities?, files?})` creates durable identity with
   safe relative labels (no absolute paths). `session_checkpoint({sessionId, progress,
   ...})` appends progress independently of task completion and re-attaches an interrupted
   session after a restart. `session_get` / `session_list` read state and history.
3. **Work.** Claim the dependency-ready todo task atomically with `task_claim({taskId,
   owner, ttlMs?})`; pass its `claimToken` to protected task/readiness/review/session/
   task-scoped handoff mutations, renew with `task_renew`, release with `task_release`,
   and reclaim only an expired lease with `task_reclaim` (stale/expired tokens cannot
   mutate or complete work; unclaimed legacy tasks stay usable). Run the readiness drill
   (`readiness_get` → `readiness_set`), then `task_update({status: "in-progress",
   claimToken})`; keep decisions/facts/plan current as you learn.
4. **Close atomically.** Prefer one `session_close({sessionId, idempotencyKey, outcome,
   handoffChanges, refs, taskTransition?, claimToken?})`. Handoff changes accept
   project/task/worktree scopes with safe labels (precedence global < project < worktree
   < task) and `expectedRevision` (same revision: one succeeds, one actionable conflict;
   append never loses text; task scope retires on archive/delete). It commits the outcome,
   handoff set/append changes, validated evidence refs, exactly one `session_log` line and
   an optional gated task transition (readiness/review gates apply) in one transaction.
   Identical retries return the stored result without duplicate logs; conflicting replays
   fail; stale handoff revision or claim fails and rolls back the whole close; interrupted
   or blocked sessions can close without declaring completion.
5. **Legacy fallback (no durable session).** Use one condensed `session_log_add` line
   (`session`, `outcome`, optional `taskId`, `sessionDate`) and fresh `handoff_set`
   sections (`last-completed`, `next-up`, `blockers`/`follow-ups`), optionally scoped and
   versioned with `expectedRevision`. `handoff_append` adds a line without losing existing
   text. Never rewrite log history.

## Interruption and drift recovery

- After a server restart, an open durable session reports `state: "interrupted"` (with
  `stateReason: "server-restarted"` and `interruptedAt`); the next checkpoint re-attaches
  it or `session_resume` shows it as interrupted. Closed sessions are terminal.
- Drift is read-only and uses only client-supplied metadata (safe workspace/branch/head/
  worktree labels, files, versions, capabilities, task/review refs). Unknown metadata
  stays unknown; no filesystem scan and no automatic fact/handoff edits. `session_resume`
  and `project_doctor` report outdated restart advice, supplied missing files, changed
  versions/capabilities and stale refs; resolve flagged drift explicitly with
  `decision_append` / `fact_add` / `handoff_set` after verifying.
- Diagnostics (`project_doctor`, `harness://doctor`) are read-only and admin/strict-area
  tools (strict adds `project_doctor`; development does not advertise it). They check
  broken references, cycles, duplicate identities, missing review/readiness evidence,
  expired claims, knowledge conflicts, stale handoffs, drift, FTS mismatch, supplied dump
  compatibility and effective policy. Actionable attention items align with `task_get`
  and `session_resume` (`expired-claim`→`task_reclaim`, `knowledge-conflict`→`fact_dispute`,
  `missing-check`→`review_check`, `stale-handoff`→`handoff_set`); clean projects stay quiet.
  Fact conflicts keep both records with `conflictsWith` and `status: "disputed"` /
  `"expired"` / `"superseded"` / `"stale"` markers; resolve with append-only
  dispute/qualify/resolve/supersede events and use `fact_history` for historical rows.
- Exit profiles: `core` (default) is memory-first — resume, handoff, decisions, facts,
  plan, search, overview, read-only `task_next`/`task_get`, `session_get` and
  `session_log_list`/`session_log_add` — with no task/session lifecycle, claim, or admin
  mutations; `memory` adds fuller knowledge/planning reads and writes but still no task
  mutations/reviews/admin; `development` adds task lifecycle, deps, readiness, review and
  durable session tools; `strict` adds `project_doctor` and enforces both gates;
  `admin`/`all` (full-surface alias) expose everything including import/export and entity
  cleanup. Confirm `tools/list` before assuming a tool; calls outside the advertised set
  are refused.

## D4 conditional file fallback

The MCP store is the default and preferred state. **Only when the project-memory MCP
server is unavailable** after you attempt to use it (connection/tool unavailable, not
merely a gate refusal or a missing arg) may you fall back to minimal file artifacts
(for example `PLAN.md`, `TASKS.md`, `PROGRESS.md`), and you must say so explicitly,
name the fallback files, and offer to move the state into the server when it returns.
Never create them by default, never prefer them while the server is connected, and never
use file fallback to bypass readiness, review or profile gates. If the store is connected
but a tool is outside your profile, switch profile/ask the user rather than writing files.
