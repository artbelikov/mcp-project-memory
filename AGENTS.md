<!-- BEGIN:project-memory -->
# Project memory protocol (AI sessions)

This project uses the `project-memory` MCP server as durable project memory and the source of truth for plans, tasks, dependencies, requirements, readiness, reviews, decisions, facts, handoffs, and sessions. Load the `work-planning` skill when planning or tracking work; it lives at `~/.agents/skills/work-planning/SKILL.md` when installed.

Read applicable project or workspace rules in `.agents/rules/*.md` when present. They refine style and tooling preferences; they do not replace the store, gates, or profile boundaries.

The server does not capture chats, scan repositories, or run commands on its own. Record state through the MCP tools as work happens.

## Defaults and profiles

- The default profile is `core`: memory-first with `session_resume`, handoffs, decisions, facts, plan sections, `search`, `overview`, `session_log_add`/`session_get`/`session_log_list`, and read-only task views (`task_next`, `task_get`). It exposes no task or session lifecycle mutations.
- Task creation, readiness/review gates, and session lifecycle tools require `development`, `strict`, `all`, or `admin`. `strict` also enforces both gates and adds `project_doctor`.
- Use only tools the server advertises. When the active profile does not expose lifecycle tools, use the available memory and read-only task tools and do not imply lifecycle changes were made.
- Strict-mode evidence is client-submitted: the server checks presence and consistency, not the Git diff or correctness.

## Session start

1. Call `session_resume` once at the start of a session where appropriate. It names the active or next dependency-ready task, blockers, handoff previews, and remaining readiness/review obligations. Do not duplicate it with separate `overview`, `handoff_get`, and `task_next` calls unless you need more detail.
2. Read the task spec with `task_get` (including dependencies and criteria) before changing code. Use `fact_search` or `context_for_task` when available; the answer may already be recorded.
3. Stay within the selected task's scope. Do not start unrelated tasks or refactor beyond what the task requires.

## Task lifecycle (when the profile exposes it)

1. Before writing code: `task_claim({ taskId, owner, ttlMs? })`, run the readiness drill (`readiness_get` then `readiness_set`), then `task_update({ status: "in-progress", claimToken })`. Keep the token for protected writes, extend it with `task_renew`, release it with `task_release`, and reclaim only expired leases with `task_reclaim`.
2. Record progress with `session_checkpoint` and update status with `task_update` at each state change.
3. Mark a task `done` only through the review gate: `review_start`, findings, refutation, fixes, re-review, checks/coverage/criteria, `review_close`, then `task_update({ status: "done", headSha, diffHash? })`. Never bypass readiness or review.
4. Incidental work outside the plan (bugs, migration fixes, chores): create a hotfix task in the store and treat it like any task. Do not do invisible work.
5. Blocked or waiting on a product decision? Set the task `blocked` with a `blockedReason`, record the question in handoff `blockers`, and stop or move to the next unblocked task. Do not invent user decisions.

## Knowledge and handoffs

- Record durable choices with `decision_append` (use `supersedes` when a rule changes) and observations with `fact_add`, linking facts to tasks or entities with `links` when available.
- Update handoffs with `handoff_set` or `handoff_append`; never rewrite history or the append-only session log.
- End the session by closing or logging it: prefer `session_close` with `sessionId`, `idempotencyKey`, `outcome`, `handoffChanges`, validated refs, optional gated task transition, and `claimToken`; otherwise use `session_log_add` with `handoff_set` or `handoff_append`.

## Evidence and fallback

- The store is the report. Record full evidence in `fact_add` linked to the task, the one-line outcome in `session_log_add`, and next-session state in handoff sections. Do not create per-task or per-session report, summary, progress, or tracking markdown files (`REPORT.md`, `SUMMARY.md`, `PLAN.md`, `TASKS.md`, `PROGRESS.md`, `docs/reports/`, and similar). Create a markdown file only when the user explicitly asks or a task names a generated artifact.
- D4 conditional file fallback: keep the project-memory MCP server authoritative. Only when the server is genuinely unavailable after attempting to use it may you fall back to minimal file artifacts (for example `PLAN.md`, `TASKS.md`, `PROGRESS.md`); say so explicitly, name the files, and offer to move the state into the server when it returns. Never use the fallback to bypass gates or profile boundaries.
<!-- END:project-memory -->
