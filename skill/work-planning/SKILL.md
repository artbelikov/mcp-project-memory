---
name: work-planning
description: >
  Compact planning and tracking core for the project-memory MCP server: harvest
  requirements, write a verified plan and session-sized tasks, run readiness and
  adversarial review gates, keep linked knowledge current, and resume/close sessions.
  Load focused references (planning, readiness, review, knowledge, recovery)
  on demand. Use when starting a project or feature, when the user asks for a plan,
  roadmap, or task breakdown, or when coordinating work across sessions.
---

# Work planning (core)

The skill is the method; the **project-memory MCP server** is the single source of truth
for plan sections, tasks and dependencies, requirements/criteria, readiness drills,
reviews, decisions, handoff, sessions and the fact graph. Keep durable state in the store,
not in chat or one-off files. Principles: **evidence over assumptions** (probe the live
system), **artifacts over conversation**, **scope discipline**, **append-only history**.

## Load references on demand

Read only the reference you need for the current step:

| Reference | Load it when you need |
| --- | --- |
| `references/planning.md` | Harvesting requirements, probing, writing plan sections, sizing/creating tasks, the fresh-context plan review, design-doc bridging, reiteration passes. |
| `references/readiness.md` | Starting a task: structured criteria (D14), the legacy quote fallback, readiness drill fields, start-gate policy. |
| `references/review.md` | Finishing a task: risk tiers (D15), review state machine, refutation, fixes, verification-only pass, criteria verification, close/completion. |
| `references/knowledge.md` | Recording or retrieving decisions/facts, graph links, visibility, health, context assembly. |
| `references/recovery.md` | Session startup/resume/checkpoint/close, interruption/drift recovery, legacy log/handoff fallback, D4 conditional file fallback, diagnostics. |

Do not preload every reference into context; open the one matching the current phase.

## Profiles and policy

The server exposes a tool profile selected by the client's `HARNESS_PROFILE` (default
`core`): `core` (memory-first: resume, handoff, decisions, facts, plan, search, overview,
and read-only tasks; no lifecycle mutations), `memory` (fuller knowledge/planning reads
and writes; task and session lifecycle remain read-only), `development` (memory plus task
lifecycle/deps/readiness/review/session), `strict` (development plus `project_doctor` and
enforced review + readiness gates), `admin` (full surface including
import/export/merge/doctor/entity cleanup; `all` is an alias for the full surface). Use
only tools advertised by your server; never assume an admin tool exists in a development
session. Full task/review/session lifecycle workflow requires `development` or `strict`.
A profile can raise policy (`strict`) but never lower a configured gate.

## Core workflow

1. **Harvest** every requirement source verbatim (files, threads, tickets, URLs,
   screenshots); mark stated/derived/open and persist the registry with
   `requirement_set` and a `requirements` plan section (`plan_put`). Details:
   `references/planning.md`.
2. **Probe before planning.** Ground-truth external behavior/versions; record
   observations as `fact_add` linked to entities (`references/knowledge.md`).
3. **Plan** ordered sections with `plan_put`; record binding choices with
   `decision_append` (rationale + rejected alternative). Run the fresh-context
   `plan-review` prompt before implementation; resolve blockers in the store.
4. **Decompose** into session-sized tasks with `task_create` and `task_set_deps`.
   Tasks are session-sized, not a universal one-task-per-session rule: a task may take
   several sessions and a session may advance other ready read-only work. Keep one
   writer per store state. Give each task a testable spec; add structured criteria with
   `criteria_set` where useful (tasks without criteria keep the D14 legacy quote
   fallback).
5. **Start cleanly.** Read `session_resume` once (it never creates a claim), claim the
   dependency-ready todo task with `task_claim` (owner + TTL; keep the token and pass
   `claimToken` on protected mutations, `task_renew` to extend, `task_release` to give up
   or `task_reclaim` after expiry), run the readiness drill (`readiness_get` →
   `readiness_set`), then `task_update({status: "in-progress", claimToken})`. Details:
   `references/readiness.md`.
6. **Execute and record.** Checkpoint with `session_checkpoint`; record durable
   decisions with `decision_append` and linked observations with `fact_add` as you learn;
   keep the plan true.
7. **Finish through the review gate.** Close the adversarial review (`review_start` →
   findings → refutation → fixes → re-review → `review_close`) and complete with
   `task_update({status: "done", headSha, diffHash?})`. Risk tiers, the verification-only
   pass and structured criteria verification live in `references/review.md`.
8. **End atomically.** Prefer one `session_close` (`sessionId` + `idempotencyKey`,
   `outcome`, `handoffChanges` with optional global/project/task/worktree `scope` and
   `expectedRevision`, validated `refs`, optional gated `taskTransition`, `claimToken`
   when claimed). A stale revision/claim rolls back the whole close (log and transition).
   If the client has no durable session, use `session_log_add` + `handoff_set`/
   `handoff_append` instead. Real tool names and recovery paths: `references/recovery.md`.
9. **Reiterate** after material changes: review emergent points, walk requirement refs
   to evidence, check privacy, and self-critique scope (`references/planning.md`).

## Rules ownership and D4 fallback

- **Product defaults** ship in this skill and the MCP server contracts: store-as-truth,
  append-only refs, profile capability boundaries, D14 structured criteria + legacy
  fallback, D15 risk policy, review/readiness gates. `pnpm skill:install` only installs
  this skill directory. The `init` CLI installs this skill, copies the bundled rules into
  the project rules directory, may write project MCP config and the managed AGENTS.md
  block, and never rewrites user-owned workspace rules or user-global instructions.
- **Personal/workspace rules** (for example a workspace `rules/*.md` set or personal
  user-global instructions about comments, package manager, scratch paths, web-reading
  tools, or report-file preferences) are owned by the user/workspace, not by the product
  defaults. Read them when present and let them refine style/tooling; they do not replace
  the store, gates, or profile boundaries. Do not rewrite them from this skill.
- **D4 conditional fallback:** keep the project-memory MCP server authoritative. Only
  when the MCP server is genuinely unavailable after attempting to use it may you fall
  back to minimal file artifacts (for example `PLAN.md`, `TASKS.md`, `PROGRESS.md`) and
  you must say so explicitly. Never create those files by default, never silently prefer
  them when the server is connected, and never fall back around a gate or review.

## Non-negotiables

- No silent scope growth: record a decision and update the plan/tasks.
- No paraphrased legacy readiness quotes; structured tasks pass criterion IDs.
- No completion without the applicable review evidence; no fix verified in the same
  round; no infinite review loops (escalate/split at the cap).
- No ad-hoc report files while the store is connected; the store is the report.
- No duplicate startup reads (`session_resume` replaces separate overview/handoff/task
  calls) and no hand-maintained code-structure graph (link knowledge; derive code graphs).
