# Planning reference

## Phase 0 — Harvest initial requirements (never skip)

1. **Inventory the sources.** List every artifact carrying task intent: chat threads,
   briefs, requirement docs, tickets, emails, TXT/MD/PDF/DOCX files, URLs, screenshots,
   prior transcripts. State the inventory up front so nothing is consumed silently.
2. **Ingest end-to-end.** If an artifact cannot be read (locked/scan-only PDF, image-only,
   paywall, login wall), say so and ask the user to paste the relevant text. Never plan
   around a document you could not read.
3. **Extract requirements verbatim.** Quote explicit requirements word-for-word, tag the
   source, and give each a stable `R` id. Register them in the server with
   `requirement_set` (stable refs; text updates in place) and write the mapping table into
   a `requirements` plan section.
4. **Separate requirements from preferences.** Stack, tooling, deploy target, quality bar
   and style choices are binding preferences too; record them as decisions
   (`decision_append`) when non-obvious.
5. **Resolve unknowns evidence-first, user second.** Check the live system/repo before
   asking; record the answer. Guessing is a bug.
6. **Persist immediately.** `plan_put` the `requirements` section: source inventory +
   mapping table (ID → verbatim requirement → type → implementation → evidence → verdict).

## Phase 1 — Research with local caching

1. Fetch authoritative external docs into local captures (with source URL + capture date)
   when bulky; link them from a `resources` plan section rather than re-researching.
2. **Ground-truth probe the live system** where safe: read-only endpoints, health checks,
   response shapes, CORS/headers, auth flows. Write a `verified-facts` plan section
   (fact → how verified → date). When a probe contradicts docs, the probe wins and the
   conflict is recorded. Record each probed behavior as `fact_add` (`kind: "api-fact"`,
   `origin: "user"` when observed live) linked to the relevant entity.
3. For UI work only when the user asks for it, capture real reference screenshots and a
   visual spec; see `ui.md`.
4. Verify tooling versions live before pinning; log numbers in `verified-facts`; check
   breaking changes for recently released packages.

## Phase 2 — The plan (plan sections in the store)

Build ordered sections with `plan_put` (use `after` anchors): `requirements`,
`verified-facts`, `scope`, `architecture`, optional `ui-spec`, `testing-strategy`,
`tooling`, `schedule`, `deployment`, `risks`, `definition-of-done`.

- **requirements** — Phase 0 mapping table, nothing invented or missing.
- **verified-facts** — authoritative environment contract from Phase 1.
- **scope** — MVP-1 (maps to the demo flow), MVP-2, Tier-3, explicit Out of scope; demo
  flow as user-visible steps.
- **architecture** — diagram plus numbered decisions with rationale and rejected
  alternative; full rationale in `decision_append`, one line each in the section.
- **testing-strategy** — pyramid table (level / tools / target counts / coverage); E2E
  against a mock layer, never a live account.
- **tooling / schedule / deployment / risks** — concrete commands, sequence mapped to
  task IDs, target config (Dockerfile/env/healthz), risk → mitigation including schedule
  and privacy.
- **definition-of-done** — observable demo script, delivery checklist, review gate, and
  requirement-to-evidence trace.

Scope grows only through a recorded decision. Budget backwards from the deadline; every
quality practice names the phase that pays for it.

## Phase 3 — Task decomposition

- Break the plan into **session-sized** tasks (not a universal one task per session):
  `task_create` with a one-line title; the spec carries **Goal**, **Scope** (files), and
  **AC** (concrete, testable, behavior-first for anything clickable).
- Record global rules once as decisions: stack pins, per-task gates (lint / typecheck /
  test / build green + review closed + docs updated), secrets never committed,
  centralized strings, no stray comments.
- Every task needs testable acceptance criteria. **D14 structured criteria:** define
  stable per-task `AC` ids with `criteria_set` when the task benefits from structured
  verification; readiness selects criterion ids and reviews verify them. Tasks without
  structured criteria keep the legacy fallback: readiness quotes the spec verbatim and
  refuses a paraphrase or empty/vague spec.
- Wire dependencies with `task_set_deps` so `task_next` resolves. Prefer sequential
  execution unless parallel work has defined coordination; never let two writers mutate
  the same store snapshot without coordination.
- Cut ceremony under schedule pressure (hooks/commitlint/dead-code sweeps become a
  hardening task), never the demo path or core test pyramid. Include explicit quality
  iterations as first-class tasks.

## Goldfish gate — fresh-context plan review

A plan reviewed by its author inside the same conversation passes itself. After Phase 3
and before implementation:

1. **Spawn a fresh-context reviewer on input only**: the rendered plan (`plan-review`
   prompt with optional `section`, or `plan_export`) and this repository. Never the chat
   or rationale.
2. Demand structured findings: unstated assumptions, requirements missed or resolved
   differently, non-testable ACs, named files/components that do not exist or behave
   differently, implementation risks. Each finding: severity (`blocker|major|minor`),
   section, evidence (`file:line` or quote).
3. Triage every finding in the parent session: accepted → `plan_put`/`task_update`/
   `decision_append`; rejected → recorded decision with why. A silently dropped finding
   resurfaces as a bug.
4. **Gate:** no implementation starts while a blocker is unresolved or unwaived (a waiver
   is a recorded decision). Re-run after any material plan change.

## Design docs in the repo (spec bridge)

An approved design document (`docs/designs/*.md`, exported `design_draft.md`, PR plan) is
an input, never the tracker: ingest it with `plan_put`/`decision_append`; produce approved
plans through the store; a stale store beside a newer design doc is drift to fix in the
same session.

## Phase 5 — Reiteration passes (after the plan exists)

1. **Emergent-point pass:** list everything that appeared after planning (files,
   decisions, probe outputs, store data) and check the plan accounts for each.
2. **Requirements-validation pass:** walk every `R` id end-to-end through tasks →
   evidence → verdict; fix discrepancies through `plan_put`/`task_update`/`decision_append`.
3. **Privacy/PII pass:** redact real identifiers from repo-bound docs/fixtures; ensure
   private files are gitignored before the first commit; verify with `git status`.
4. **Tech-lead self-review:** critique over-engineering vs deadline, state weight, scope
   cuts and demo hygiene; apply accepted critiques and record a decision.

## Planning anti-patterns

- Planning from an unread artifact or docs alone without a live probe.
- A plan section naming a technology without its decision and rejected alternative.
- Acceptance criteria like "works correctly" or presence-only ("button renders") where
  user-visible behavior is the requirement.
- Writing plan/task/tracking state into chat or one-off files while the store is connected.
- Treating review or readiness as ceremony: see `readiness.md` and `review.md`.
