# Readiness reference

The readiness drill is the entry gate: starting is a state transition, not a decision
made in chat. It is the entry-side sibling of the review gate.

## Tools

- `requirement_set` / `requirement_list` — stable `R` refs linked to requirement text.
  Cite these in `serves`; unregistered `R` refs are rejected.
- `criteria_set` / `criteria_get` — stable per-task `AC` ids (D14 structured criteria).
  Omitting an id retires it as history; editing criteria stales affected drills and
  revokes verified review evidence.
- `readiness_get` → `readiness_set` — read the latest drill and record a new append-only
  revision. Render the `readiness-brief` prompt for the task-specific template.
- `task_update({status: "in-progress"})` — the start transition; the gate applies here.
  Profiles `core` and `memory` do not advertise readiness or task mutation tools; use
  `development` or `strict` for this phase.

## Four questions, four evidence fields

| Question | Field | What passes |
| --- | --- | --- |
| What are we doing? | `goal` | One line in your own words, phrased so it could be proven wrong. |
| Is that ok? | `acceptance` / `criteria` | Structured tasks: selected `AC` criterion ids from this task's active criteria; `acceptance` is optional context. Legacy tasks: a **verbatim quote from the task spec** (whitespace-insensitive, ≥ 8 chars). |
| Is that what we have to do? | `serves`, `outOfScope` | Registered `R` refs, `D` decisions, `F` facts, `T` tasks and this task's `AC` ids, plus explicit non-goals for this task. Every cited ref must resolve. |
| Is this how we do it? | `commands` | Exact commands that will prove the work — the same normalized names `review_check` records. |

## Rules

1. **No spec, no start.** Legacy tasks keep the D10-style quote check: an empty spec or
   paraphrase is invalid. Structured tasks (criteria defined with `criteria_set`) pass
   selected criterion ids; empty/unknown ids are refused. Editing the spec or criteria
   after the drill makes it `readiness-stale`.
2. **D14 balance.** Prefer structured criteria for non-trivial behavior so reviews can
   verify each criterion; legacy markdown specs remain supported via the quote fallback.
   Backfill only deterministic existing content; leave ambiguous legacy markdown on the
   fallback rather than inventing criteria.
3. **Refs must exist.** `serves` cites registered `R` requirements, `D` decisions, `F`
   facts, `T` tasks and active `AC` criteria; unknown refs are `not-found`.
4. **Freeze negative scope.** `outOfScope` needs at least one entry (`["none"]` only when
   nothing is excluded); it is the scope-creep guard.
5. **A changed spec, criteria or cited requirement text invalidates the drill.** Drills
   are append-only revisions with hashes/snapshots; `readiness_get` reports
   `readiness-stale` until re-recorded.
6. **Policy, not ceremony.** `HARNESS_READINESS_GATE=warn` (default) allows the transition
   but `overview` counts missing/stale drills per in-progress task; `enforce` refuses
   `task_update(in-progress)` (including re-asserting it) and `task_create(in-progress)`
   without a matching drill; `off` disables the check. Profile `strict` enforces both
   readiness and review gates even when the environment is looser; no profile lowers a
   stricter configured gate.
7. **Risk tiers depend on readiness.** Medium/high/critical reviews require a current
   drill (missing/stale blocks `review_start` under readiness enforce and appears in
   review requirements/missing evidence). Critical adds fresh context and two distinct
   reviewers; see `review.md`.
8. **Someone else reads it.** The exit-gate reviewer compares the brief-back with the
   actual diff; a mismatch is a finding. A drill no one reads is a self-quiz.
