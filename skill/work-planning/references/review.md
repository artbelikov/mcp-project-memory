# Review reference

The adversarial review gate makes completion a state transition the task cannot skip.
The server owns the state machine; prompts carry the reviewer discipline:
`code-review` (hunter brief), `review-refute` (one candidate), `review-triage` (fix
survivors), `review-recap` (report), `task-completion` (whole ritual), plus optional
`oracle-review`.

## State machine and tools

`review_start` → `review_record_findings` → `review_refute` → `review_resolve` →
`review_check` / `review_coverage` / `review_verify_criteria` → `review_close`, then
`task_update({status: "done", headSha, diffHash?})` with the reviewed head/diff.
`review_get` / `review_list` / `review_health` inspect the gate. Profiles `memory` omits
review tools; use `development` or `strict` (strict enforces review + readiness gates).

## Hunt, refute, fix, re-review

1. **Oracle before code.** `review_start` with the task's acceptance criteria quoted into
   `oracle` (defaults to the task spec), base/head, diff fingerprint, changed paths,
   lines and risk tier. No testable acceptance criteria → fix the task first.
2. **Hunt with fresh context.** Fresh finder subagents, no conversation history, one
   lens each. Candidates need `file:line`, a one-sentence claim, a concrete failure mode
   (state + input → wrong outcome) and quoted evidence; no severity, no fixes, no
   plausibility filter yet.
3. **Refute every candidate.** A separate skeptic sees the claim and evidence, not the
   finder's reasoning, and tries to kill it (upstream guard, unreachable path, existing
   test, misread line, author's best rebuttal). Framework/ORM claims are settled by
   running code. Blockers/majors need two confirming refuters at high/critical; one
   confirmation leaves the finding `plausible` so the safe fix can proceed.
4. **Fix only survivors.** Fix the class, not the line; pass `classScan` for blocker/major
   fixes. Refuted findings are closed with evidence and never fixed. A waiver is a
   `decision_append` first, then `review_resolve` with the D-ref; high-severity
   rejections need a decision too.
5. **Re-review the delta.** After fixes, `review_start` the next discovery/fix round
   (max 3), re-hunt changed areas and unresolved findings, and record current-round
   `review_check`s and per-lens `review_coverage`. A fix recorded in round N cannot be
   verified by closing round N.
6. **One verification-only pass after the cap.** If round 3 records fixes, exactly one
   later verification-only round (fresh context, checks, required lenses) may verify
   those fixes and close the original review. Any new material finding or further fix in
   that pass requires escalation or splitting — never another discovery pass.
7. **Reopen = new cycle.** Reopening completed work or changing scope/spec/readiness uses
   a distinct review cycle/new `CR` ref bound to fresh snapshot, head and diff; prior
   approvals cannot authorize the new work.

## Risk policy (D15)

Risk is derived from `changedPaths` / `linesChanged` when not supplied; supplied lines
count even with empty paths (`>2000` critical, `>800` high). Unknown/omitted scope is at
least `medium`; missing inputs never lower risk. Explicit risk cannot go below
max(derived, unknown-scope floor, same-cycle baseline) without `riskJustification` with
fully known scope; unknown scope cannot drop below medium even with justification.

| Tier | Required lenses | Fresh context | Reviewers | Blocker/major confirmations |
| --- | --- | --- | --- | --- |
| `trivial` | none (relevant checks + concise self-review summary) | not mandatory | 1 | 1 |
| `low` | correctness | not mandatory | 1 | 1 |
| `medium` | correctness, tests | required | 1 | 1 |
| `high` | correctness, tests, security | required | 1 | 2 |
| `critical` | correctness, tests, security, data, blast-radius | required | 2 distinct | 2 |
| `exempt` | legacy historical exemption; recorded decision required for medium/high/critical | n/a | 0 | 0 |

Medium/high/critical require a current readiness drill; critical requires fresh context
and two distinct independent reviewers at start and closure (including exempt closes), and
critical exempt closes require a recorded decisionRef. Unknown scope defaults at least
medium.

## Evidence rules

- **Coverage makes clean credible.** "No findings" without a `review_coverage` row for
  each required lens is not a result. A coverage row with `result: "findings"` must be
  backed by a recorded finding in that lens and round.
- **Promised checks are reconciled.** Readiness `commands` and `review_check` records are
  compared after deterministic normalization (trim, collapse whitespace, case-fold).
  Only the latest run per command counts; it must be in the reviewed round, bind to the
  reviewed head/diff and come after the last fix. Under strict gates (both enforce) every
  promised command must pass — lint alone cannot satisfy promised test/typecheck.
  Failed checks and fresh green checks remain enforced on close.
- **D14 criteria verification.** For structured tasks, `review_verify_criteria` records
  each selected criterion as `verified` with evidence or `unverified` with a recorded
  exception decision. Unverified criteria block strict completion; warn/off report as
  configured. Never verify criteria in the round they were fixed.
- **Reviewed head = completed head.** Completion requires the verified `headSha` (and
  `diffHash` when recorded); re-asserts review evidence even if already done.
- **Exempt only explicitly.** Docs/config/investigation tasks still get a light review or
  an `exempt` close with a recorded reason; exempting medium/high/critical or escalated
  reviews needs a recorded decision. The server cannot prove a reviewer ran; it enforces
  the evidence shape as a commitment/audit gate, not a security boundary.

## Oracle pass (optional, reproducible)

`oracle-review` is an optional behavioral pass using pinned, digest-verified Oracles
guidance cached locally (`pnpm oracle:fetch`, explicit `--refresh` to update). It derives
one law from task criteria/decisions/facts, builds an independent oracle under tests,
shrinks disagreements, and feeds them into the normal gate via `review_record_findings`
/ `review_check` / `review_coverage`. It never changes review gate requirements or
replaces required lenses.
