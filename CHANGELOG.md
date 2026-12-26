# Changelog

All notable changes to this project are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and the project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.4.0] - 2026-12-26

Released 2026-12-26: Docker `ghcr.io/artbelikov/mcp-project-memory:0.4.0` (`linux/amd64`, digest `sha256:223bcb9e24a6f2aad14722af2cd92e3fc97d85d0912907885efb6bb677e7e9b6`) and MCP Registry `io.github.artbelikov/mcp-project-memory@0.4.0`. The npm package `mcp-project-memory@0.4.0` is submitted and awaiting npm staged-release review as of 2026-12-26 (the registry currently lists only the `0.0.0-stage` holding version). The 0.3.0 artifacts remain available and immutable.

### Release summary

- **Breaking default profile change**: the server now defaults to the `core` profile (20 memory-first tools with read-only `task_next`/`task_get` views). Set `HARNESS_PROFILE=all` (or `admin`) to restore the full 67-tool surface; `memory` (36), `development` (62), and `strict` (63) are unchanged, and `strict` keeps both readiness and review gates enforced.
- **MCP initialize instructions**: the server's `initialize` result includes short onboarding instructions covering `session_resume`, recording decisions, facts, and handoffs, following the active profile and gates, and the limits of client-submitted evidence.
- **One-command project initialization (T75)**: `mcp-project-memory init` writes or merges the project MCP config, installs the bundled `work-planning` skill and rules, and maintains a managed `AGENTS.md` block.
- **MCP tool documentation**: tools carry complete MCP annotations, all input-schema fields have deep descriptions, and tool descriptions state overlap boundaries between similar tools.
- **Docs**: README clarifies strict-mode evidence limits and memory growth/retention behavior, documents the Glama listing card and backlink (with `glama.json`), and describes release/publishing boundaries.
- **Repository automation**: CodeQL workflow and Dependabot configuration.

### Added

- **One-command project initialization (T75)**: new `mcp-project-memory` bin (`dist/cli.js`) with `init` to write or merge project MCP config (`.mcp.json` default, `.cursor/mcp.json` for Cursor, custom `--config`; `--no-config`), copy the bundled `work-planning` skill to `~/.agents/skills` (or `--skills-dir`/`AGENTS_SKILLS_DIR`), copy bundled rules to project `.agents/rules` (or `--rules-dir`), and add or update one managed `AGENTS.md` block between stable markers while preserving all content outside the block. Config merges preserve other servers, root keys, unknown entry fields, and env keys (`DATA_DIR`, extra gates, profile); `--profile` sets only `env.HARNESS_PROFILE` and rejects empty/whitespace values rather than silently defaulting, while omitting it never removes an existing profile. Conflicting `command`/`args` report conflicts unless `--force` resets only those fields; UTF-8 BOM configs parse and merge, and malformed JSON replaced with `--force` writes a `.bak` backup. Initialization is preflighted before any write, writes atomically through same-directory temp files with backup/rollback for multi-file updates, preserves CRLF in AGENTS.md, substitutes actual configured skill/rules paths into the managed block, removes stale extra files in the owned skill directory (reported by `--check`/`--dry-run`), and never deletes extra files in rules directories. Project-local lexical `..` escapes and symlink/junction ancestor redirects are rejected as hard errors even with `--force`; `--dry-run` exits nonzero on conflicts or stale removals, malformed AGENTS markers report manual-repair guidance without a misleading `--force` hint, and `init --version` is supported. Includes `--help`, `--no-*` flags, clear changed/skipped/stale/conflict summaries, packaged `skill`/`rules`/`templates` assets, and no-argument stdio server delegation unchanged. Version 0.4.0 includes this command; npm package `mcp-project-memory@0.4.0` is awaiting npm staged-release review as of 2026-12-26.
- **Viewer doctor heal action**: `POST /api/doctor/heal` and the Doctor page **Heal issues** button apply safe automatic repairs (clear expired claim leases, rebuild the facts FTS index, advance a lagging task allocator), report healed actions and failures, refresh the doctor report, and leave manual findings with recovery guidance; reads remain read-only snapshots and `GET`/`HEAD` stay the only methods on every other path.
- **Reviewer A/B hardening across T36-T39**: conflict grouping now excludes only facts hidden by a currently-valid successor (future successors keep conflicts visible); `conflictsWith` lists only overlapping pairs; `fact_supersede` requires current successors and rejects supersession cycles at runtime/import/doctor; `fact_resolve`/`fact_qualify` clear unresolved conflict warnings while keeping history and dispute changes attention to an actionable `fact_resolve` action; import normalizes fact conflict metadata and event fields. T37 resume `relevantRefs` respects visibility, the corpus has 40 queries (18 tune / 22 held-out) including genuine non-alias lexical paraphrases, baseline/candidate share the top-5 MRR limit, and T40 recommendation numbers are derived per run (baseline 0.500 recall@5 / 0.475 MRR; candidate 1.000 / 0.975; held-out alias/paraphrase gain +0.667/+0.625; 0 misses; max 3417 bytes). T38 attention uses the injected clock, bounds per category with round-robin/truncated so later categories survive, exposes scoped handoff actions/details, validates required `note` on conflict actions, and `task_reclaim` recovers expired in-progress/blocked leases (reset todo + reclaim if ready, release/invalidate unready claims). T39 pins default `--prior-ref` to schema-v5 commit `b662c66` and exercises the real migrated-schema guard before audit/process start.
- **Deterministic fact conflict metadata and lifecycle events (T36)**: migration 21 adds `facts.subject/attribute/value/environment` and append-only `fact_events` (dispute, qualify, supersede, resolve with origin/note/target/environment provenance). Same subject+attribute+environment with overlapping validity and different values is flagged (`conflict`, `conflictsWith`) separately and never merged; different environments or non-overlapping periods remain distinct. New `fact_dispute`/`fact_qualify`/`fact_resolve`/`fact_supersede`/`fact_history` tools plus distinct status markers (`expired`, `future`, `superseded`, `stale`, `disputed`, `qualified`) across `fact_search`, context, resources and `fact_history`, with `includeSuperseded`/`includeExpired`/`includeHistory`. Export/import validates and round-trips conflict metadata and events; v5 upgrade preserves rows with null metadata.
- **Offline retrieval evaluation and alias/paraphrase ranking (T37)**: explicit `alias-of` entity links (no silent data migration) expand retrieval in `fact_search`, entity filters, task context and resume relevant refs; exact `F`-ref queries resolve first. `src/evaluation/retrieval.ts` freezes 38 labeled queries (18 tune / 20 held-out) covering exact ID, alias, paraphrase, multilingual, stale, conflict and unrelated; predeclared recall@5/MRR/response-bytes/latency metrics and `pnpm retrieval:eval` show baseline lexical recall@5 0.474 / MRR 0.447 vs candidate 1.000 / 0.974 with held-out alias/paraphrase recall +0.80 and MRR +0.75, max response 3417 bytes, zero misses, and T40 go/no-go recommendation. Exact-ID and visibility tests guard against regression.
- **Integrated diagnostics, attention and profile polish (T38)**: `project_doctor` adds `expired-claims` and `knowledge-conflicts` plus active `profile`; expired claim, knowledge conflict, missing check and stale handoff details/actions align across doctor, `session_resume` `attention`, `task_get`/task resource `attention` and context conflict markers. Clean projects stay quiet (no warnings/attention; resume omits attention when only obligations apply); heavy doctor/dump/FTS work stays out of startup/resume. Profile discovery parity and schema byte budgets validated on final profiles (67 tools all/admin; memory 36; development 62; strict 63; contract snapshots updated), and obsolete `overview`/`task_next` startup instructions reconciled to `session_resume` once.
- **Release, migration and rollback rehearsal (T39)**: `scripts/release-rehearsal.mjs` / `pnpm release:rehearse` (temp-only, no publishing or live migration) builds the prior schema-v5 binary from a git ref, seeds v5, upgrades a copy to schema 21 preserving legacy rows, exercises backup/restart/interrupted resume/two-process concurrent claim/verified review completion/atomic close, restores matching pre-upgrade backup into a clean directory with the prior binary (guarded never to run old binary on migrated schema), runs offline skill install/check, and maps R1-R9 evidence while listing deferred T40-T42. `--docker` rehearses isolated named-volume clean restart and populated v5 upgrade/backup/restart; Node/Docker prerequisites are documented in README. Portability test exercises the direct-Node rehearsal; `--docker` rehearsal passed on the development host.
- **T33–T35 reviewer hardening**: archive/delete now requires a live claim token for claimed or quarantined tasks; reclaim enforces todo + dependency-ready; active claims normalize deterministically on both sides for idempotent preview/merge/replace; session_close returns effective scoped handoff on response and replay, scopes top-level claimToken strictly to the session task with distinct target token propagation; import rejects live task-scoped handoff rows for archived/missing tasks; process-death test aborts a real child process via SIGKILL without graceful DB close; stdio two-process races synchronize through an explicit file/transaction barrier preload instead of unsynchronized Promise.all.
- **Atomic task claims and leases (T33)**: migration 19 adds `task_claims`; new `task_claim`/`task_renew`/`task_release`/`task_reclaim` tools claim only dependency-ready todo tasks, enforce one active owner/token/TTL (injectable deterministic clock; optional `HARNESS_CLOCK_FILE`/`HARNESS_CLOCK_ISO` for stdio replay), quarantine expired leases until reclaim, and propagate claimToken validation across task/readiness/review/session/handoff/criteria paths. Archived claims and restored/imported active claims are invalidated, unclaimed legacy tasks stay usable, resume never claims, and claim state round-trips with an explicit restore rule. Contracts, prompts, portability, migrations and multi-worker barrier tests updated.
- **Scoped, revisioned handoff and atomic stale close (T34)**: migration 20 rebuilds `handoff_sections` with global/project/task/worktree scopes (safe labels, no absolute paths), precedence global < project < worktree < task, per-scope/name revisions with expectedRevision conflict checks, text-preserving append, preserved global sections, explicit task-scope retirement on archive/delete, effective scoped handoff in resolve/close, atomic rollback of stale session_close log/transition, and validated import/export round-trip.
- **Deterministic multi-process/worker contention tests (T35)**: explicit IPC barrier worker races for claims and handoff edits, process death/reclaim with injected clock, dependency/initialization/export contention, stdio two-process claim/session-close/reclaim/restore across independent workspace metadata labels, and property tests; all deterministic in CI without sleeps.
- **Durable sessions and interruption checkpoints (T23)**: migrations 13–14 add `sessions`, `session_checkpoints`, `session_refs`, `session_close_requests` and nullable `session_log.session_id` (legacy unscoped rows preserved). `session_start`/`session_checkpoint`/`session_get`/`session_list` persist explicit clock timestamps, safe relative workspace/branch/head/worktree labels (no absolute paths), client versions/capabilities/files metadata, multiple sessions per task and active → interrupted-after-restart → active/closed transitions without Git or filesystem access.
- **Bounded session resume (T24)**: `session_resume` selects the caller session or active task before new work, shows other active work, and returns project identity, handoff previews, next/blockers, recent changes, relevant refs with detail handles, remaining readiness checks/review obligations and drift in one ≤6000 UTF-8 byte call. `harness://resume`, `harness://sessions`, `harness://sessions/{id}`, overview session projections and the session-start prompt avoid duplicate startup reads.
- **Atomic idempotent session close (T25)**: `session_close` commits outcome, handoff changes, validated evidence refs, one session-log line and an optional gated task transition in one transaction keyed by `sessionId` + `idempotencyKey`; identical retries return the stored result without duplicate logs, conflicting replays fail, failures roll back everything, and interrupted/blocked sessions close without completion. Close idempotency and refs export, import and validate with the store.
- **Client-supplied drift and restart recovery (T26)**: drift checks on `session_resume` and `project_doctor` use only client-supplied workspace/branch/head/worktree/file/version/capability/task/review metadata and flag outdated restart advice, supplied missing files, changed versions/capabilities and stale refs while unknown stays unknown, with no filesystem scan or automatic edits; `project_doctor` gains the `session-drift` check. End-to-end stdio coverage exercises checkpoint, restart, interrupted resume, failed close retry, restart and one outcome. Surface: 53 tools (contract snapshot updated).
- **Search coverage and history (T19/T20)**: `search` evaluates the full decision set before limits
  (oldest match among 1001 decisions is reachable), sends Unicode/non-Latin terms such as 搜索 to FTS
  with deterministic mixed-script/punctuation tokenization and non-Latin substring fallback, and builds
  plan snippets after whitespace normalization. Stemming is documented as lexical morphology rather than
  semantic recall. Fact visibility now hides a predecessor only when a currently date-valid successor
  supersedes it (chains and duplicate successors deterministic), stale facts remain visible with
  `stale`/`needsVerification: true`, and ordinary decision retrieval (list, search, resources, overview)
  hides superseded decisions while `decision_list includeSuperseded`, `harness://decisions/history` and
  exact `decision_get`/`fact_get` refs preserve originals. Fact health, resources and overview use the
  same visibility.
- **Read-only project diagnostics (T21)**: new `project_doctor` tool and `harness://doctor` resource with
  a fixed catalog of broken references, graph and dependency cycles, duplicate identities/anomalies,
  missing review and readiness evidence, stale handoffs, FTS rowid/content mismatch, supplied dump compatibility
  and effective policy. Checks return counts, bounded examples with actionable codes and recovery
  guidance, never raw sensitive bodies, and never write. Optional `dump` validates format, schema
  version, references and project identity without importing; `openDatabase(path, { readOnly: true })` /
  `openDatabaseReadOnly` read live WAL state through a read-only connection (immutable URI only when no uncheckpointed WAL exists), never mutate the store, use in-memory temp tables for same-rowid FTS content parity, and report missing/inaccessible paths clearly. Contract snapshot updated
  (47 tools; 54903 compact / 75482 pretty schema bytes; delta vs T18 baseline +2 tools, +3574 / +4076).
- **Bounded task context (T22)**: new `context_for_task` tool (taskId + optional UTF-8 byte budget,
  default 12000, smaller caller budgets supported) assembles deduplicated current evidence from existing
  graph/search/task/review data — direct links, dependencies, task-linked facts/decisions, readiness-served
  refs, past findings and component/path/keyword matches — with source refs, deterministic selection
  reasons, natural-ref tie-breaks, detail handles and previews; huge bodies stay compact and trailing
  low-priority refs drop with `truncated`/`omitted`. No embeddings. Contract snapshot and docs updated.
- **Bounded projections, deterministic pagination and response budgets**: `task_list`,
  `task_next`, `review_list`, `fact_search` and the list resources now return bounded
  projections with `total`, opaque `nextCursor` and `truncated` markers instead of spec/body
  payloads; full evidence stays behind `task_get`, `review_get`, `fact_get` and detail
  resources. Serialized tool text is capped at 6000 UTF-8 bytes for `overview` and task pages,
  2000 for `task_next` and 8000 for `search`. `task_list`, `review_list`, `fact_search`,
  `decision_list` and `session_log_list` schemas gain `cursor` (and `task_list` `limit`);
  the contract snapshot is updated and the profile discovery metric records both the
  pre-change baseline (45 tools, 51329 compact / 71406 pretty schema bytes) and current
  post-T15-T18 measurement (45 tools, 52030 compact / 72193 pretty; delta +701 / +787) in
  README and `test/performance.test.ts`; per-profile values are recorded under T30 below.
- **Deterministic plan/handoff ordering and migration 10**: plan positions order by
  `(position, id)` and rebalance inside a transaction when a fractional gap is exhausted, so
  100 same-anchor insertions keep the latest insert after the anchor with distinct positions;
  updates retain position; migration 10 repairs pre-existing plan/handoff ties deterministically
  and adds ordering indexes; export/import preserves order and positions.
- **Overview hot-path and knowledge-health efficiency**: `overview` uses aggregate/projection
  queries, count-only fact health, a one-query review summary, bounded SQL ready/waiting and
  unmet-dependency summaries, and aggregate readiness health over stored `tasks.spec_hash`
  columns (migration 12) with limited sample ids — no spec/acceptance bodies on the hot path.
  Duplicate-title detection scans the newest 100 titles once with Unicode-safe normalization
  and token similarity (CJK unigrams/bigrams + Latin stems) without per-row FTS searches;
  `alpha beta` vs `alpha gamma` is not a duplicate while CJK exact/similar titles are.
  Migration 11 adds the partial `idx_facts_supersedes` index, the redundant orphan predicate
  is removed, and `test/performance.test.ts` records 100/1000/5000-fact timing distributions
  along with deterministic query-count/row-read bounds.
- **Optional Oracle review pass**: the `oracle-review` prompt and `pnpm oracle:fetch`. The
  fetch script uses the pinned TanStack Oracles explorer skill version/tag
  (`@tanstack/oracles@0.0.8`) with a known sha256, caches `SKILL.md` plus provenance metadata
  in the OS temp directory, reuses a valid cache offline, and only re-downloads with explicit
  `--refresh`; validated temp files replace the last good copy atomically and bad/incomplete
  downloads or digest mismatches leave the cached copy untouched (unavailable guidance reports
  clearly). The pass derives one law from the task acceptance criteria and feeds the existing
  review gate via `review_record_findings`, `review_check`, and `review_coverage` — no new
  tools or schema, no normal review-gate change, and `review_close` requirements are unchanged.
- **Focused MCP tool profiles (T30)**: `HARNESS_PROFILE` selects `all` (default full
  backward-compatible surface), `memory` (knowledge/handoff/plan/decisions/reads/overview/
  search/resume), `development` (memory + task lifecycle/deps/readiness/review/session),
  `strict` (development + `project_doctor`, both gates at least `enforce`) or `admin` (full
  incl. import/export/merge/doctor/entity cleanup). Unknown profiles fail closed at startup,
  policy floors never lower stricter configured gates, and direct calls outside the advertised
  tools/prompts/resources are refused. Contract snapshots cover the full and per-profile
  surfaces, stdio discovery/client filtering is tested, and per-profile schema bytes are
  recorded against the T18 baseline (45 tools, 51329 compact / 71406 pretty): all 58
  (79010 / 119950), memory 31 (30608 / 42378), development 53 (67723 / 101403), strict 54
  (69734 / 104237), admin 58 (79010 / 119950). Prompt exposure is profile-aware: the
  session-start, plan-from-requirements and drift-report prompts render profile-specific
  instructions using only advertised tools, and profile tests verify every rendered
  prompt/resource stays within its profile's tool set and reads successfully (CR30).
- **Compact work-planning skill and validated installer (T31)**: the skill is now a short core
  with on-demand `references/` for planning, readiness (D14), review (D15), knowledge, and
  recovery. Obsolete universal one-task-per-session,
  duplicated startup-read and blanket file-fallback instructions are removed while D4's
  conditional fallback when MCP is unavailable is preserved; prompts, README and the rules
  boundary enumerate product defaults versus personal/workspace `rules/*.md` ownership. The
  installer strictly validates skill YAML frontmatter (rejecting malformed YAML, empty/null/
  block descriptions and bad types), discovers every skill directory including missing
  `SKILL.md` and fails closed before any write, stages and byte-verifies in an isolated
  destination, replaces prior installs atomically with rollback, and removes stale files
  (CR31). The Oracle cache commits `SKILL.md` + `provenance.json` as a verified pair with
  backup/rollback on any failure, so a second-rename failure restores the last good offline
  pair instead of leaving mixed files (CR32).

- **Readiness drill (entry gate)**: `readiness_set` records a pre-work brief-back — restated
  `goal`, `acceptance` quoted verbatim from the task spec, `serves` (R/D/F/T refs that must
  exist), explicit `outOfScope`, and the `commands` that will prove the work — and
  `readiness_get` returns the latest revision plus the start gate. Revisions are append-only
  and carry a spec hash, so editing the task makes the drill `readiness-stale`.
- `task_update(status:"in-progress")` refuses to start a task without a valid drill under
  `HARNESS_READINESS_GATE=enforce`; `task_create(status:"in-progress")` is refused too. The
  gate re-checks an already in-progress task, so re-asserting in-progress cannot bypass a
  missing or stale drill; a spec edit marks the drill stale and the next in-progress write
  is refused until it is re-recorded. The gate defaults to `warn`, which counts
  missing/stale drills per in-progress task in `overview`; `off` disables it.
- `acceptance` must appear in the task spec after whitespace normalization (≥ 8 chars), so a
  task with no testable acceptance criteria cannot start, and a paraphrase is rejected.
- MCP prompt `readiness-brief` renders the task spec, plan requirements and recent decision
  refs for the four sanity questions; `session-start` now includes the drill before the
  status flip.
- `overview` gained a `readiness` block (`inProgress`, `missing`, `stale`, samples, gate);
  `task_get` and `harness://tasks/{id}` carry the drill and its blockers.
- Migration 5: `readiness_checks` (cascading on task delete); `harness_export` /
  `harness_import` carry it, so the dump schema version is 5.

### Changed

- **Agent-agnostic skill installation**: `pnpm skill:install` and `pnpm skill:check` target the shared `~/.agents/skills` directory by default and accept `--dest <dir>` or `AGENTS_SKILLS_DIR` for custom locations, replacing the Kilo-specific `~/.kilocode/skills` default and `KILO_SKILLS_DIR` variable; missing `--dest`/`--source` values now fail with exit code 2.
- Dump schema version is 12 (migrations 10, 11 and 12); contract tests, migration fixtures
  and stdio/overview version assertions are updated. `fact_search` results carry truncated
  body previews plus pagination metadata; legacy `limit`/`offset` still works alongside
  `cursor`. `decision_list` and `session_log_list` accept cursors matching their resource
  payloads; `harness://session-log` keeps newest rows in chronological default order and
  exposes older rows through the cursor, with stable-snapshot pagination documented.
- Response budgets trim oversized strings iteratively by UTF-8 bytes, preserve valid JSON and
  enum/identity fields, avoid splitting surrogate pairs, keep the sole matching fact in
  `search`, and bound `task_next` unmet dependency summaries with accurate `unmetTotal` and
  `truncated` markers (including top-level `truncated` when only the nested blockedOn queue is
  cut). `project.name` is capped at 200 characters on import, and overview safely shortens an
  oversized stored name without touching `gates.review`/`gates.readiness` enums. Duplicate
  title health ignores titles differing only by a numeric token; `harness://session-log`
  documents continuing via `session_log_list` cursors.

### Fixed

- `harness_import` now validates readiness rows before committing: revision must be a
  positive integer (also CHECK-constrained), `spec_hash` must be a sha256, and the list
  columns must be JSON string arrays. Forged or corrupt drills cannot enter the store and
  brick `overview`/`task_get` with a raw `SyntaxError`.
- The start gate re-validates the stored drill against the current spec on read (hash and
  the verbatim acceptance quote), so an imported row cannot start a task whose acceptance
  never quoted the spec.
- Revision allocation is transactional and unique-retried, so two writers on one database
  cannot surface a raw `UNIQUE constraint failed` error.
- `task_delete` refuses to delete a task cited by another readiness drill's `serves`
  unless `force` is passed, so drills cannot silently cite a task that no longer exists.

## [0.3.0] - 2026-11-26

### Added

- **Adversarial code review gate**: `review_start`, `review_record_findings`, `review_refute`,
  `review_resolve`, `review_check`, `review_coverage`, `review_close`, `review_get`,
  `review_list`, and `review_health` — a per-task hunt → refute → fix → re-review → verify
  state machine capped at three rounds.
- `task_update(done)` now refuses completion without a verified review at the same `headSha`
  (and `diffHash` when recorded), or an explicit exempt/escalated review, and
  `task_create(status:"done")` is refused under the gate. Reopening a done task invalidates
  its review and forces a new round. `HARNESS_REVIEW_GATE=enforce|warn|off` (default
  `enforce`) controls the policy.
- Separate refutation phase: every candidate needs `file:line`, a claim, a concrete failure
  mode and evidence; skeptics see the claim/evidence only; blockers/majors need two
  confirmations; refuted candidates never consume fix effort.
- Convergence controls: fingerprints dedupe findings across rounds, fixes require a later
  re-review round, current-round checks and per-lens coverage are required before close, and
  round 4 is refused in favour of escalation.
- Risk tiers derived from `changedPaths`/`linesChanged` (low/medium/high/exempt) with
  required lens coverage; waiver/rejection requires a recorded decision where risk demands it.
- MCP prompts `code-review`, `review-refute`, `review-triage`, `review-recap`, and
  `task-completion`; `session-start` now includes the gate reminder.
- Resources `harness://reviews` and `harness://reviews/{ref}`; `overview` gained a `reviews`
  block and `review_health` reports open/stale reviews, unrefuted findings, waivers without
  decisions, done-without-review tasks and coverage gaps.
- Migration 4: `reviews`, `review_findings`, `review_refutations`, `review_checks`,
  `review_coverage`, plus the `tasks_ad_reviews` cleanup trigger.
- `harness_export` / `harness_import` carry the review tables; the dump schema version is 4.

### Changed

- `task_get` and `harness://tasks/{id}` include a compact `review` summary.
- Work-planning skill gained the **red-team gate** section and an updated definition of done.

## [0.2.0] - 2026-11-16

### Added

- **Knowledge base**: append-only F-numbered facts (`fact_add`, `fact_get`, `fact_search`,
  `fact_link`, `fact_unlink`, `fact_neighbourhood`) with FTS5 full-text search, provenance
  (origin/confidence/validity/supersedes), and a typed entity graph — in the same SQLite file.
- `fact_confirm` re-stamps a fact as still true when re-observed; confirmation history is served
  by `fact_get` and the `harness://facts/{ref}` resource and drives staleness detection.
- `fact_health` reports orphan facts, duplicate-title pairs, unused entities and stale facts
  (90+ days without confirmation); counts are surfaced in every `overview`.
- `entity_merge` folds an alias entity into another, rewiring all links atomically.
- `harness_export` / `harness_import`: schema-versioned full-store dump with transactional
  `replace` (restore) and `merge` (skip-conflicts) import modes.
- MCP prompts `session-start` (read-before-write ritual), `plan-from-requirements`
  (work-planning kickoff), `plan-review` (goldfish input: the plan document alone for a
  fresh reviewer with no conversation history), and `drift-report` (stale facts + the
  re-verify/supersede protocol against live code).
- Work-planning skill: the **goldfish gate** (fresh-context plan review before any
  implementation session, findings triaged into the store) and the **spec bridge**
  (design docs are inputs; approval and ingestion land via `plan_put` / `decision_append`).
- Resource template `harness://facts/{ref}` for reading a single fact; `fact_search` pagination
  via `limit` + `offset`.
- Migration 3: `fact_confirmations` table and a schema-level constraint that rejects malformed
  `facts.supersedes` refs.
- Test coverage for protocol contracts (`test/contracts` snapshot), migration upgrades from a
  populated v1 fixture, FTS index integrity, and fast-check property tests (ref allocation,
  search fuzzing, graph BFS).

### Changed

- Ref allocation (facts and decisions) now runs inside the write transaction with a
  unique-violation retry, closing the multi-process ref collision race.
- `overview` gained `facts.health` counts.
- `fact_get` now returns `confirmations` and `lastConfirmedAt` alongside the fact and links.

## [0.1.0] - 2026-11-15

### Added

- Initial release: SQLite-backed harness served as MCP tools and resources — tasks with
  dependencies, append-only decisions log and session log, handoff block, sectioned plan,
  overview/search meta tools — plus the work-planning skill and a Docker image.
