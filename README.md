# mcp-project-memory

A dockerized **MCP server that gives AI coding sessions a durable memory**. It keeps the cross-session state of an AI-built project in a single SQLite file and exposes it as validated MCP tools: a task board with dependencies, an append-only decisions log, a session log, a structured handoff, a sectioned plan, and a searchable knowledge base wired into a project graph.

On top of storage, it enforces two evidence gates: a **pre-work readiness drill** before a task can start, and an **adversarial code-review gate** that refuses to mark a task done until a review has been verified against the actual diff.

No native dependencies. No vector database. No graph database. `node:sqlite` provides SQLite, FTS5, and recursive CTEs.

## Highlights

- **One small validated call per update** — no whole-file rewrites, no broken tables, no rewritten history.
- **Append-only invariants in the API** — logs and facts have no update or delete tools; `D` and `F` refs are server-allocated and immutable.
- **Dependency-aware work queue** — `task_next` resolves the next actionable task and reports what is blocking the rest.
- **Knowledge base with provenance** — facts carry kind, origin, confidence, validity window, supersession, and typed links.
- **Two gates, not two suggestions** — readiness blocks the start; review blocks completion. Both have `off` / `warn` / `enforce` policies.
- **Portable state** — the whole store exports to a versioned JSON dump and imports back in one transaction.
- **Standalone** — its own package, lockfile, tests, and Dockerfile.

## Architecture

```
MCP client (agent)
       │  stdio
       ▼
  mcp-project-memory server
       │
       ├── tools / resources / prompts  (src/mcp)
       ├── store + repositories         (src/store.ts, src/repositories)
       └── node:sqlite                  (src/db)
              │
              ▼
        harness.db   (single file; tasks, decisions, log, handoff, plan,
                      facts + FTS5, links + entities, reviews, readiness,
                      confirmations, migrations)
```

- **Transport**: stdio (`src/index.ts`).
- **Schema**: forward-only migrations 1–5, applied in `BEGIN IMMEDIATE` (`src/db/migrations.ts`).
- **Storage model**: one SQLite file at `DATA_DIR/harness.db`. The knowledge graph is a typed `links` table traversed with recursive CTEs; fact search is an FTS5 external-content table kept in sync by triggers.
- **Allocation**: `D` / `F` / `T` / `CR` refs are allocated transactionally with unique-violation retries, so concurrent writers cannot mint the same ref.

## Quick start

Requires Node 22.13+ and pnpm.

```bash
pnpm install
pnpm build
DATA_DIR=./data pnpm start
```

Or run it with Docker (stdio transport, named volume for persistence):

```bash
docker build -t mcp-project-memory .
docker run -i --rm -v mcp-harness-data:/data mcp-project-memory
```

Point the volume at a host directory to keep data beside the repo:

```bash
docker run -i --rm -v %CD%/harness-data:/data mcp-project-memory
```

## Connect an MCP client

Example Kilo CLI configuration:

```json
{
  "mcpServers": {
    "project-memory": {
      "command": "docker",
      "args": ["run", "-i", "--rm", "-v", "mcp-harness-data:/data", "mcp-project-memory"]
    }
  }
}
```

## Configuration

| Variable                 | Default   | Values                     | Effect                                                                                                       |
| ------------------------ | --------- | -------------------------- | ------------------------------------------------------------------------------------------------------------ |
| `DATA_DIR`               | `./data`  | path                       | Directory holding `harness.db`. In the image it defaults to `/data`.                                         |
| `HARNESS_REVIEW_GATE`    | `enforce` | `off` / `warn` / `enforce` | `enforce` refuses `done` without a verified review; `warn` allows it but flags it; `off` disables the gate.  |
| `HARNESS_READINESS_GATE` | `warn`    | `off` / `warn` / `enforce` | `enforce` refuses `in-progress` without a drill matching the current spec; `warn` counts gaps in `overview`. |

## The session protocol

1. **Start** — `overview` + `handoff_get` + `task_next`, then `fact_search` on the area you are about to touch. Record the readiness drill (`readiness_set`) and flip the task to `in-progress`.
2. **During** — flip status at every state change; capture binding rules with `decision_append` and observations with `fact_add` the moment they are discovered; keep the plan true with `plan_put`.
3. **Before done** — run the checks, open the review gate, hunt → refute → fix → re-review, then close it and complete the task with the reviewed `headSha`.
4. **End** — `session_log_add` one condensed line and refresh `handoff_set` sections.

The `session-start` MCP prompt renders steps 1 and the review reminder, so clients that surface prompts start on the ritual automatically.

## Tools

### Tasks and dependencies

| Tool            | Purpose                                                                                       |
| --------------- | --------------------------------------------------------------------------------------------- |
| `task_next`     | The protocol pointer: `next`, every `ready` task, and `blockedOn` with unmet dependencies.    |
| `task_list`     | Board rows, naturally sorted (`T2` before `T10`).                                             |
| `task_get`      | Full record: spec plus `dependsOn` / `dependents`.                                            |
| `task_create`   | Append a task; `T`-numbers auto-allocated unless an id is supplied; `blocked` needs a reason. |
| `task_update`   | Partial update; free transitions, including reopen.                                           |
| `task_delete`   | Refuses while another task depends on it unless forced.                                       |
| `task_set_deps` | Replace the dependency set; unknown, self, and cyclic edges are rejected with the cycle path. |

### Readiness and reviews

| Tool                                                                                                                | Purpose                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------- |
| `readiness_set` / `readiness_get`                                                                                   | Append-only pre-work drill and its start gate (`readiness-required`, `readiness-stale`, `canStart`).      |
| `review_start` / `review_record_findings` / `review_refute` / `review_resolve` / `review_check` / `review_coverage` | The review state machine: oracle and risk tier, candidates, skeptic verdicts, fixes, executable evidence. |
| `review_close` / `review_get` / `review_list` / `review_health`                                                     | Verify or inspect the gate and its hygiene.                                                               |

### Progress, handoff, and plan

| Tool                                                                  | Purpose                                                                                           |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------- |
| `session_log_add` / `session_log_list`                                | One-line append-only session log with filters.                                                    |
| `decision_append` / `decision_list` / `decision_get`                  | Append-only `D`-numbered rules and gotchas with category, task link, and supersession.            |
| `handoff_get` / `handoff_set`                                         | Named handoff sections; whole-body upsert, empty body deletes.                                    |
| `plan_list` / `plan_get` / `plan_put` / `plan_delete` / `plan_export` | Sectioned plan; `plan_put` replaces exactly one section; `plan_export` renders the full document. |

### Knowledge base

| Tool                                                                | Purpose                                                                                                           |
| ------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| `fact_add`                                                          | Append-only `F`-numbered `gotcha` / `api-fact` / `insight` / `note` with provenance, validity window, and links.  |
| `fact_get`                                                          | One fact with every typed link and its full confirmation history.                                                 |
| `fact_confirm`                                                      | Re-stamp a fact as still true; appends a confirmation instead of editing.                                         |
| `fact_search`                                                       | Ranked FTS5/bm25 search; provenance-weighted; filters by kind, origin, task, or entity; hides superseded/expired. |
| `fact_link` / `fact_unlink` / `fact_neighbourhood` / `entity_merge` | Typed graph edges, recursive neighbourhood traversal, and alias folding.                                          |
| `fact_health`                                                       | Orphan facts, duplicate-title pairs, unused entities, and facts stale for 90+ days.                               |

### Meta and portability

| Tool                                | Purpose                                                                                                     |
| ----------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `overview`                          | One-call dashboard: task counts, next resolution, handoff, latest log/decisions, plan and knowledge health. |
| `search`                            | Substring search over tasks/decisions/plan plus ranked fact search.                                         |
| `harness_export` / `harness_import` | Versioned full-store dump and transactional restore (`replace` or `merge`).                                 |

## Resources

`harness://overview`, `harness://tasks`, `harness://tasks/{id}`, `harness://handoff`, `harness://decisions`, `harness://facts`, `harness://facts/{ref}`, `harness://reviews`, `harness://reviews/{ref}`, `harness://session-log`, `harness://plan`.

## Prompts

| Prompt                   | Purpose                                                                                        |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `session-start`          | The read-before-write ritual, with an optional focus area.                                     |
| `readiness-brief`        | Renders the task spec, requirements, decisions, and the four pre-work sanity questions.        |
| `plan-from-requirements` | Harvest → probe → plan → tasks → tracker, per the work-planning skill.                         |
| `plan-review`            | Fresh-context plan review: the document alone, for a reviewer that never saw the conversation. |
| `drift-report`           | Stale-fact list and the re-verify/supersede protocol against live code.                        |
| `code-review`            | The hunter brief.                                                                              |
| `oracle-review`          | Optional Oracles pass: fetch the latest skill before every run, check one law, feed the gate.  |
| `review-refute`          | One candidate, claim and evidence only, for an isolated skeptic.                               |
| `review-triage`          | Fix survivors, scan the bug class, and re-review.                                              |
| `review-recap`           | Human-readable review report.                                                                  |
| `task-completion`        | The mandatory end-of-task ritual.                                                              |

## Knowledge base (facts + graph)

The knowledge base is a property graph inside the same SQLite file. There is no separate search or graph service.

- **Facts vs decisions** — a decision is a binding rule or choice with rationale and a rejected alternative. A fact is an observation: a gotcha, measured behavior, insight, or note. Link a fact to the decision it supports rather than duplicating it.
- **Provenance** — every fact has `origin` (`user` outranks `agent`), `confidence` (0..1), an optional validity window, and `supersedes`. Search ranks user-stated and high-confidence facts higher and hides superseded or expired ones by default.
- **Append-only** — facts keep immutable `F` refs. Retire one by superseding it; re-verify one with `fact_confirm`. Confirmation history feeds staleness detection.
- **Graph** — typed links (`affects`, `discovered-in`, `uses`, `about`, `implements`, …) join facts, decisions, tasks, plan sections, and entities. Entities (components, files, technologies) are auto-created on first reference and never garbage-collected; `entity_merge` folds aliases.
- **Retrieval** — `fact_search` uses FTS5 + bm25 with a porter tokenizer, so "polling" matches "polls" and paraphrase recall works where substring search fails. `fact_neighbourhood` walks the graph with recursive CTEs for impact questions.
- **Hygiene** — `fact_health` reports orphans, duplicate-title candidates, unused entities, and facts not re-confirmed for 90 days; the counts also ride in every `overview`.

## Readiness drill (entry gate)

A task is ready to start when the agent can restate it in falsifiable terms and show evidence.

| Question                    | Field                  | Evidence rule                                                                      |
| --------------------------- | ---------------------- | ---------------------------------------------------------------------------------- |
| What are we doing?          | `goal`                 | One line, in the agent's own words, phrased so it could be proven wrong.           |
| Is that ok?                 | `acceptance`           | A verbatim quote from the task spec (whitespace-insensitive, at least 8 chars).    |
| Is that what we have to do? | `serves`, `outOfScope` | Existing `R` / `D` / `F` / `T` refs, plus explicit non-goals.                      |
| Is that how we do it?       | `commands`             | The exact checks that will prove the work — the same names the review will record. |

Every `readiness_set` adds an append-only revision carrying a spec hash. Editing the task makes the drill `readiness-stale`, so the next `in-progress` write is refused until it is re-recorded. Under `enforce`, both `task_update(status:"in-progress")` and `task_create(status:"in-progress")` require a matching drill.

## Adversarial review gate (red-team gate)

The gate separates finding bugs from confirming them, and makes the result a state transition the task cannot skip.

```
in-progress
   ↓
review_start      oracle + scope + risk tier
   ↓
HUNTING           fresh finders append candidates (no severity, no fixes)
   ↓
REFUTING          isolated skeptics try to kill each candidate
   ↓
FIXING            only survivors; fix the class, not the line
   ↓
RE-REVIEW         new round, delta scope; fingerprints dedupe
   ↓
VERIFIED          review_close + task_update(done, headSha)
```

Rules the server enforces:

- **One review per task, max three rounds.** A new round is refused while candidates are unrefuted or findings unresolved; a fourth round requires escalation.
- **Candidates are not findings.** Each needs `file:line`, a claim, a concrete failure mode, and quoted evidence. Style without a failure mode is rejected.
- **Refutation is a separate phase.** Blockers and majors need two confirming refuters; a single confirmation leaves the finding `plausible` so the safe fix can proceed.
- **Fixes need a later round.** A finding marked `fixed` cannot be verified by closing the same round; the delta must be re-reviewed.
- **Clean is evidence, not silence.** Coverage records the files each lens examined. Required lenses: correctness for low risk, correctness + tests for medium, correctness + tests + security for high.
- **The reviewed head is the completed head.** `task_update(done)` requires the `headSha` (and `diffHash` when recorded) that the review verified.
- **No silent completion.** The only exits are a verified review or an explicit `exempt` review with a summary, plus a recorded decision when risk is medium/high or the review was escalated.

**Risk tiers** are derived from `changedPaths` / `linesChanged` when not supplied.

| Tier     | Typical change                                                  | Required lenses              |
| -------- | --------------------------------------------------------------- | ---------------------------- |
| `low`    | docs, copy, additive behind a flag                              | correctness                  |
| `medium` | ordinary product code                                           | correctness, tests           |
| `high`   | auth, billing, migrations, CI, infra, public schema, >800 lines | correctness, tests, security |

**Trust boundary**: the server does not spawn reviewers or read the diff. It enforces that a structurally complete review artifact exists, matches the declared head, covers the required lenses, and has no unresolved survivors. It is a commitment and audit gate, not a security boundary.

## Optional: Oracle review pass

`oracle-review` is an optional behavioral pass that runs alongside the adversarial gate; it does not change any gate requirement. It uses [TanStack Oracles](https://tanstack.com/blog/introducing-tanstack-oracles) to state one law from the task acceptance criteria, generate histories, compare production against an independent model, and shrink any disagreement to a minimal reproduction.

The process always begins by downloading the latest Oracles explorer skill:

```bash
pnpm oracle:fetch    # fresh download; prints the path, byte count and sha256
```

The script writes to the OS temp directory, overwrites the previous copy on every invocation, and fails if the response is not a non-empty Oracles skill. The `oracle-review` prompt embeds the canonical `raw.githubusercontent.com/TanStack/oracles/...` URL and instructs the agent to fetch it before every run, even if it already ran earlier in the session.

Oracle output feeds the existing tools; no new tables or tools are involved:

| Oracles output                   | Recorded with                                                    |
| -------------------------------- | ---------------------------------------------------------------- |
| Law + authority                  | Task spec and `decision_append` refs                             |
| Shrunk disagreement              | `review_record_findings` (`failureMode`, `evidence`, `classKey`) |
| Oracle run (seed, command, exit) | `review_check` as `oracle:<law-id>`                              |
| Exercised laws                   | `review_coverage` under the `tests` lens                         |
| Missed bug or mutation gap       | `classScan` and a `review_health` follow-up                      |

Use it when a task changes stateful behavior — ordering, incremental updates, dependency resolution, ref allocation, transactionality, visibility filters, import/export — where a small model can compute expected results independently. A passing oracle is not coverage: record the run and keep hunting the required lenses.

## Work-planning skill

The methodology lives in `skill/work-planning/SKILL.md`: research → verified plan → session-ready tasks → living tracker → reiteration passes. The skill is the method; this server is the state.

```bash
pnpm skill:install   # copy skill/ into ~/.kilocode/skills
pnpm skill:check     # verify sync without writing (exit 1 = out of sync)
```

Override the destination with `--dest <dir>` or `KILO_SKILLS_DIR`. Installs are byte-verified and detect stale files.

## Development

```bash
pnpm dev         # tsx watch, stdio
pnpm build       # tsc -p tsconfig.build.json
pnpm start       # node dist/index.js
pnpm lint        # biome check
pnpm lint:fix    # biome check --write
pnpm typecheck   # tsc --noEmit
pnpm test        # vitest run
pnpm oracle:fetch # download the latest Oracles explorer skill
```

Project layout:

```
src/
  index.ts              entry point, stdio transport, lifecycle
  config.ts             env parsing, version, gate modes
  store.ts              HarnessStore wiring + overview/search aggregation
  db/                   database open/close, migrations
  repositories/         one module per domain (tasks, decisions, facts, graph, …)
  mcp/                  server, tools/, resources, prompts
test/                   unit, property, portability, migrations, readiness, knowledge, contracts
scripts/                skill install and Oracles skill fetch
skill/work-planning/    the installable skill
```

Contract and migration safety: tool/resource/prompt changes fail the surface snapshot in `test/contracts`; migrations are exercised by upgrading a populated v1 fixture. Re-record the contract snapshot deliberately when the surface changes:

```bash
pnpm exec vitest run -u test/contracts.test.ts
```

## Design notes

- Append-only invariants live in the API surface: there are no mutation tools for logs or facts, and `D` / `F` refs are immutable.
- Statuses, fact kinds, fact origins, review phases, lenses, and severities are `CHECK`-constrained in SQLite; `facts.supersedes` format is enforced by a schema trigger.
- The plan and handoff use fractional ordering columns so insertions stay O(1).
- Facts are indexed by an FTS5 external-content table (porter tokenizer) kept in sync by triggers; the knowledge graph is traversed with recursive CTEs.
- Deleting a task or plan section cleans its links and nulls dependent `facts.task_id`; deleting a task abandons its open review.
- The package has no imports from the surrounding repository; it builds and gates anywhere.

## Releasing

Bump the version in both `package.json` and `src/config.ts` (`SERVER_VERSION`), then:

```bash
pnpm lint && pnpm typecheck && pnpm test && pnpm build
git tag v0.3.0 && git push origin main v0.3.0
docker build -t mcp-project-memory:0.3.0 -t mcp-project-memory:latest .
```

`CHANGELOG.md` follows Keep a Changelog. Never ship a schema change without a migration entry and its upgrade test.
