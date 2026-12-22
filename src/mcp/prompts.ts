import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { ProfileName } from '../profiles.js'
import {
  type ReviewDetail,
  type ReviewFindingDetail,
  type ReviewTaskSummary,
  requiredLenses,
  riskPolicy,
} from '../repositories/reviews.js'
import type { HarnessStore } from '../store.js'

const ORACLE_SKILL_VERSION = '@tanstack/oracles@0.0.8'
const ORACLE_SKILL_SHA256 = 'ed7558b630bb97de9950c9e457eaffc1a4da7524900f0f41f54be12db6ac59a2'
const ORACLE_SKILL_URL = `https://raw.githubusercontent.com/TanStack/oracles/${ORACLE_SKILL_VERSION}/packages/oracles/skills/oracles-explore/SKILL.md`

export function registerHarnessPrompts(
  server: McpServer,
  store: HarnessStore,
  profile: ProfileName = 'all',
): void {
  server.registerPrompt(
    'session-start',
    {
      title: 'Session start ritual',
      description:
        'The read-before-write protocol: dashboard, handoff, next task, then prior knowledge about the area you are about to touch.',
      argsSchema: { focus: z.string().optional() },
    },
    (args: { focus?: string }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: sessionStartText(store, args.focus, profile),
          },
        },
      ],
    }),
  )

  server.registerPrompt(
    'plan-from-requirements',
    {
      title: 'Plan from requirements',
      description:
        'Kick off the work-planning skill: harvest requirements, probe the live system, then write a verified plan and session-ready tasks into the store.',
      argsSchema: { deliverable: z.string() },
    },
    (args: { deliverable: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: planFromRequirementsText(args.deliverable, profile) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'plan-review',
    {
      title: 'Fresh-context plan review',
      description:
        'The goldfish input: the plan document alone, framed for a reviewer spawned without the conversation that wrote it.',
      argsSchema: { section: z.string().optional() },
    },
    (args: { section?: string }) => ({
      messages: [
        { role: 'user', content: { type: 'text', text: planReviewText(store, args.section) } },
      ],
    }),
  )

  server.registerPrompt(
    'drift-report',
    {
      title: 'Knowledge drift report',
      description:
        'Render the stale-fact list and the re-verify protocol: compare what the store claims with what the code does right now.',
      argsSchema: { focus: z.string().optional() },
    },
    (args: { focus?: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: driftReportText(store, args.focus, profile) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'readiness-brief',
    {
      title: 'Pre-work readiness drill',
      description:
        'The brief-back before starting a task: the task spec, its requirements and decisions, and the four sanity questions (what are we doing, is that ok, is it what we have to do, is this how we do it) with the evidence each readiness_set field must carry.',
      argsSchema: { taskId: z.string() },
    },
    (args: { taskId: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: readinessBriefText(store, args.taskId) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'code-review',
    {
      title: 'Fresh-context code review',
      description:
        'The hunter brief for a task review: task spec, oracle, scope, risk tier and lens checklists, framed for a reviewer spawned without the conversation that wrote the code. Record candidates only; fixes and severity come later.',
      argsSchema: { taskId: z.string(), lens: z.string().optional() },
    },
    (args: { taskId: string; lens?: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: codeReviewText(store, args.taskId, args.lens) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'oracle-review',
    {
      title: 'Oracle review pass (optional)',
      description:
        'Optional second review pass using pinned, digest-verified TanStack Oracles guidance (cached offline, explicit refresh), deriving one law from the task acceptance criteria and feeding disagreements into the existing review gate as findings and checks.',
      argsSchema: { taskId: z.string() },
    },
    (args: { taskId: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: oracleReviewText(store, args.taskId) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'review-refute',
    {
      title: 'Refute one review finding',
      description:
        'The skeptic brief for one candidate: claim, evidence and scope only â€” not the finderâ€™s reasoning. Try to kill it, then record a verdict with review_refute.',
      argsSchema: { reviewRef: z.string(), findingId: z.string() },
    },
    (args: { reviewRef: string; findingId: string }) => ({
      messages: [
        {
          role: 'user',
          content: {
            type: 'text',
            text: refuteText(store, args.reviewRef, args.findingId),
          },
        },
      ],
    }),
  )

  server.registerPrompt(
    'review-triage',
    {
      title: 'Triage the surviving findings',
      description:
        'Render the confirmed/plausible findings and the fix protocol: fix the class, record waivers as decisions, re-review the delta, then close.',
      argsSchema: { reviewRef: z.string() },
    },
    (args: { reviewRef: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: triageText(store, args.reviewRef) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'review-recap',
    {
      title: 'Review recap',
      description:
        'Render one review as a human-readable report: verdict, rounds, findings by status, checks, coverage and the remaining gate blockers.',
      argsSchema: { reviewRef: z.string() },
    },
    (args: { reviewRef: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: recapText(store, args.reviewRef) },
        },
      ],
    }),
  )

  server.registerPrompt(
    'task-completion',
    {
      title: 'Task completion ritual',
      description:
        'The mandatory end-of-task sequence: run checks, start the review, hunt, refute, fix survivors, re-review the delta, close the gate, then mark the task done with the head SHA (and claimToken while a task claim lease is active).',
      argsSchema: { taskId: z.string() },
    },
    (args: { taskId: string }) => ({
      messages: [
        {
          role: 'user',
          content: { type: 'text', text: taskCompletionText(store, args.taskId) },
        },
      ],
    }),
  )
}

function sessionStartText(
  store: HarnessStore,
  focus: string | undefined,
  profile: ProfileName,
): string {
  const focusLine = focus
    ? `\n- Focus area for this session: ${focus}. Run fact_search and fact_neighbourhood on it before you change anything.`
    : ''
  const counts = store.facts.summary().total
  if (profile === 'memory') {
    return `Run the session-start ritual against the project-memory MCP server (memory profile) before writing any code.

1. Call session_resume ONCE — it is the bounded startup read and replaces separate overview, handoff_get and task_next calls. It selects your session when you pass sessionId, otherwise the active task before suggesting new work, and returns project identity, handoff, next/blockers, recent changes, relevant refs, remaining checks/review obligations, other active work and optional metadata drift. Do not duplicate these startup calls.
2. If you have client metadata (safe workspace/branch/head/worktree labels, files, versions, capabilities, task/review refs), pass it to session_resume as metadata; drift is read-only and never scans the filesystem or edits facts. Unknown metadata stays unknown.
3. Read the current state with the advertised read tools: task_list/task_get, context_for_task, decision_list/decision_get, plan_list/plan_get, requirement_list, criteria_get, session_get/session_list and session_log_list. If you must pick work, follow the resume task handoff or task_next and stop and report blockers. Do not pick your own work.
4. Call fact_search (and fact_neighbourhood on the component you will touch) — the answer to your next question may already be recorded. The knowledge base holds ${counts} fact(s).
5. Call fact_health if the dashboard shows orphans, duplicates or stale facts; clean them as you go.
6. Record durable knowledge and planning state with the advertised mutators: plan_put for plan sections, decision_append for binding rules, fact_add (linked) / fact_link / fact_confirm for observations, handoff_set / handoff_append for handoff sections (global by default; optional project/task/worktree scopes use safe labels, precedence global < project < worktree < task, and expectedRevision detects concurrent edits) and session_log_add for progress lines.${focusLine}

Task status changes, readiness drills and review-gate workflows are not part of this memory profile; if the work needs them, stop and ask the user to start a development or strict profile instead of attempting unadvertised calls.

Rules: call only tools advertised by your server profile (check tools/list); append-only state — record decisions with decision_append, observations with fact_add (linked), never rewrite history; end with one condensed session_log_add line and fresh handoff_set sections (durable-session close tools belong to the development/strict profiles).`
  }
  return `Run the session-start ritual against the project-memory MCP server before writing any code.

1. Call session_resume ONCE — it is the bounded startup read and replaces separate overview, handoff_get and task_next calls. It selects your session when you pass sessionId, otherwise the active task before suggesting new work, and returns project identity, handoff, next/blockers, recent changes, relevant refs, remaining checks/review obligations, other active work and optional metadata drift. Do not duplicate these startup calls.
2. If you have client metadata (safe workspace/branch/head/worktree labels, files, versions, capabilities, task/review refs), pass it to session_resume as metadata; drift is read-only and never scans the filesystem or edits facts. Unknown metadata stays unknown.
3. Start or continue a durable session with session_start/session_checkpoint; if you must pick work, follow the resume task handoff or task_next and stop and report blockers. Do not pick your own work.
4. Before mutating a todo task, claim it atomically with task_claim(taskId, owner, ttlMs?) once its dependencies are done/cancelled. The returned token is required as claimToken on protected task/readiness/review/session/handoff task-scope mutations; renew with task_renew, release with task_release, and take over only an expired lease with task_reclaim. A stale or expired token cannot mutate or complete protected work; unclaimed legacy tasks remain usable and resume never creates a claim.
5. Call fact_search (and fact_neighbourhood on the component you will touch) — the answer to your next question may already be recorded. The knowledge base holds ${counts} fact(s).
6. Call fact_health if the dashboard shows orphans, duplicates or stale facts; clean them as you go.
7. Before flipping the task to in-progress, run the readiness drill: readiness_get, then readiness_set with the goal restated in your own words, the selected structured criterion IDs (or the legacy verbatim acceptance quote when the task has no structured criteria), the registered R/D/F/T/AC refs it serves, the explicit out-of-scope list and the exact commands that will prove it. Run the readiness-brief prompt if you need the template. Under HARNESS_READINESS_GATE=enforce the status flip refuses without a valid drill.
8. Flip task status to in-progress the moment you start, passing claimToken when claimed, and keep plan_put honest as you learn.
9. Before marking any task done, close its adversarial review gate: run the project checks, start review_start, complete the hunt/refute/fix/re-review rounds, then task_update with the reviewed headSha (and claimToken when claimed). The gate refuses done without a verified review.${focusLine}

Rules: call only tools advertised by your server profile (check tools/list); append-only state — record decisions with decision_append, observations with fact_add (linked), never rewrite history; handoff_set/handoff_append support optional project/task/worktree scopes (safe labels, precedence global < project < worktree < task) and expectedRevision for concurrent updates (one success, one actionable conflict; append never loses text); end with one atomic session_close (outcome, handoff changes, refs, optional gated task transition) or one condensed session_log_add line and fresh handoff_set sections.`
}

function planFromRequirementsText(deliverable: string, profile: ProfileName): string {
  if (profile === 'memory') {
    return `Turn this deliverable into a verified, session-ready plan using the work-planning skill and the project-memory MCP server (memory profile):

Deliverable: ${deliverable}

1. Harvest: collect every requirement from the conversation and any provided files; write them into a plan section (plan_put). Mark each as stated, derived or open — no silent assumptions. Use requirement_list to see registered R refs when the registry is populated.
2. Probe: ground-truth the live system where safe (read-only endpoints, health checks, response shapes). Record each probed behavior as a fact (fact_add, kind api-fact) linked to its entity; when a probe contradicts docs, the probe wins and the conflict goes into the plan.
3. Design: write the plan sections (scope, architecture, risks, verified-facts) with plan_put; route binding choices to decision_append with rationale and rejected alternatives.
4. Break down: capture the task breakdown (task ids, dependencies, acceptance criteria and structured AC ids when applicable) in a plan section with plan_put. Task creation, criteria registration, readiness and review tools are not advertised in the memory profile, so ask the user to switch to a development or strict profile to materialize and schedule the tasks.
5. Track: set the handoff block (handoff_set), then run session_log_add. Every later session starts with one session_resume call (no duplicate overview/handoff_get/task_next reads) and fact_search.

Never keep plan, task or decision state in chat — the store is the lookup.`
  }
  return `Turn this deliverable into a verified, session-ready plan using the work-planning skill and the project-memory MCP server:

Deliverable: ${deliverable}

1. Harvest: collect every requirement from the conversation and any provided files; write them into a plan section (plan_put). Mark each as stated, derived or open — no silent assumptions.
2. Probe: ground-truth the live system where safe (read-only endpoints, health checks, response shapes). Record each probed behavior as a fact (fact_add, kind api-fact) linked to its entity; when a probe contradicts docs, the probe wins and the conflict goes into the plan.
3. Design: write the plan sections (scope, architecture, risks, verified-facts) with plan_put; route binding choices to decision_append with rationale and rejected alternatives.
4. Break down: create tasks with task_create — each with goal/scope/acceptance criteria in the spec (optionally structured criteria via criteria_set / D14, with legacy quote fallback when absent), dependencies wired through task_set_deps so task_next resolves.
5. Track: set the handoff block (handoff_set), then run session_log_add. Every later session starts with one session_resume call (no duplicate overview/handoff_get/task_next reads) and fact_search.

Never keep plan, task or decision state in chat — the store is the lookup.`
}

function planReviewText(store: HarnessStore, section: string | undefined): string {
  const { scope, document } = renderPlan(store, section)
  return `You are the fresh-eyes reviewer for a design. You have NO prior conversation â€” you never saw the requirements discussion, the reasoning, or the drafts. Everything you may rely on is the document below and the code it references in this repository. Verify against the code; do not trust the document.

Challenge ${scope} on:

1. Unstated assumptions â€” anything taken as true without evidence (versions, APIs, data shapes, user behavior).
2. Requirements coverage â€” requirements the document does not address or resolves differently than stated.
3. Acceptance criteria â€” non-testable wording, presence-not-behavior checks, or missing criteria for clickable behavior.
4. Fit with the code â€” files, components or interfaces the plan names that do not exist or work differently than described; read them yourself.
5. Implementation risks â€” ordering, migrations, concurrency, rollback, scope creep against the deadline.

Output a numbered findings list. Each finding: severity (blocker | major | minor), the exact section, and concrete evidence (file:line or a quote from the document). If a suspected problem is contradicted by the code, cite the code instead of reporting it. End with an explicit verdict: approve, approve-with-changes, or reject.

Review scope: ${scope}

${document}`
}

function renderPlan(
  store: HarnessStore,
  section: string | undefined,
): {
  scope: string
  document: string
} {
  if (section === undefined) {
    return { scope: 'the whole plan', document: store.plan.export() }
  }
  try {
    const planSection = store.plan.get(section)
    return {
      scope: `only the "${section}" section`,
      document: `# ${planSection.title}\n\n${planSection.content}`,
    }
  } catch {
    return {
      scope: 'the whole plan (the requested section was not found)',
      document: store.plan.export(),
    }
  }
}

function driftReportText(
  store: HarnessStore,
  focus: string | undefined,
  profile: ProfileName,
): string {
  const health = store.facts.health()
  const staleLines =
    health.staleFacts.length === 0
      ? '- none: every fact was re-confirmed within the last 90 days'
      : health.staleFacts
          .map((fact) => `- ${fact.ref} (${fact.daysSince} days): ${fact.title}`)
          .join('\n')
  const focusLine = focus
    ? `\nScope the probes to "${focus}": start from fact_neighbourhood on entity:${focus} and drift-check only the facts reachable from it; report the rest as out of scope.`
    : ''
  const shared = `Run a drift report: compare what the store claims with what the code does right now. Knowledge that used to be true but no longer is the failure mode this catches.

Knowledge health counts: ${JSON.stringify(health.counts)}

Stale facts (not re-confirmed for 90+ days) — re-probe each against the live code or a read-only probe:${staleLines}${focusLine}

For each fact in scope:
1. Re-verify it: read the referenced code or run the probe the fact is about; note the evidence (file:line or probe result).
2. Still true → fact_confirm(ref, note) with that evidence.
3. Changed → fact_add the corrected fact with supersedes pointing at the old ref, carrying the same links; say what changed in the body.
4. Gone or unverifiable → supersede it with a note saying why, rather than leaving it standing.

Also compare the verified-facts plan section with current behavior: drifted entries are fixed with plan_put, and every changed behavior becomes a fact.`
  const sessionDrift = `For session/restart drift, supply client metadata to session_resume (safe workspace/branch/head/worktree labels, supplied files, versions, capabilities, task/review refs). The check is deterministic and read-only: it flags outdated restart advice in the handoff, supplied missing files, changed versions and stale task/review refs, keeps unknown metadata unknown, performs no filesystem scan and makes no automatic fact or handoff edits. Resolve flagged drift explicitly with decision_append/fact_add/handoff_set after verifying it.`
  if (profile === 'memory') {
    return `${shared}

${sessionDrift}

Finish with one condensed session_log_add line (confirmed / superseded counts) and fresh handoff_set sections, plus fact_health if new problems surfaced.`
  }
  if (profile === 'development') {
    return `${shared}

${sessionDrift} Read-only diagnostics are not advertised in development; strict adds that surface.

Finish with one session_close (or one session_log_add line for legacy clients: confirmed / superseded counts), fresh handoff_set sections and fact_health if new problems surfaced.`
  }
  return `${shared}

For session/restart drift, supply client metadata to session_resume or project_doctor (safe workspace/branch/head/worktree labels, supplied files, versions, capabilities, task/review refs). The check is deterministic and read-only: it flags outdated restart advice in the handoff, supplied missing files, changed versions and stale task/review refs, keeps unknown metadata unknown, performs no filesystem scan and makes no automatic fact or handoff edits. Resolve flagged drift explicitly with decision_append/fact_add/handoff_set after verifying it.

Finish with one session_close (or one session_log_add line for legacy clients: confirmed / superseded counts) and fact_health if new problems surfaced.`
}

function readinessBriefText(store: HarnessStore, taskId: string): string {
  let task: ReturnType<HarnessStore['tasks']['get']>
  try {
    task = store.tasks.get(taskId)
  } catch {
    return `Task "${taskId}" does not exist. Call task_list and use a real task id.`
  }
  const assessment = store.readiness.assess(taskId)
  const criteria = store.criteria.listForTask(taskId)
  const structured = criteria.length > 0
  const registered = store.requirements.list()
  const spec = task.spec.trim().length === 0 ? '(empty)' : task.spec.trim()
  const requirements = planSectionText(store, 'requirements')
  const requirementLines =
    registered.length === 0
      ? '- none registered yet (register with requirement_set before citing R-refs)'
      : registered.map((requirement) => `- ${requirement.ref} â€” ${requirement.text}`).join('\n')
  const criteriaLines =
    criteria.length === 0
      ? '- none defined (legacy task: quote the spec with acceptance)'
      : criteria.map((criterion) => `- ${criterion.ref} â€” ${criterion.text}`).join('\n')
  const decisions = store.decisions.list({ limit: 10 })
  const decisionLines =
    decisions.length === 0
      ? '- none recorded yet'
      : decisions.map((decision) => `- ${decision.ref} â€” ${decision.title}`).join('\n')
  const current =
    assessment.record === null
      ? 'No drill recorded. This task is not ready to start.'
      : `Latest drill: revision ${assessment.record.revision}, recorded ${assessment.record.createdAt}. ${
          assessment.canStart
            ? 'It matches the current spec.'
            : assessment.blockers.map((blocker) => blocker.message).join(' ')
        }`
  const secondQuestion = structured
    ? '2. Is that ok? -> criteria: pass the selected criterion IDs from this taskâ€™s structured criteria (for example criteria: ["AC1"]); acceptance is optional context. Editing criteria stales the drill.'
    : '2. Is that ok? -> acceptance: quote the task spec verbatim (whitespace-insensitive, at least 8 characters). If the spec has no testable acceptance criteria, stop and fix the task spec first â€” the drill refuses to pass on an empty or paraphrased quote.'
  const setCall = structured
    ? `Call readiness_set({ taskId: "${task.id}", goal, criteria, acceptance?, serves, outOfScope, commands }).`
    : `Call readiness_set({ taskId: "${task.id}", goal, acceptance, serves, outOfScope, commands }).`
  return `Record the pre-work readiness drill for task ${task.id} â€” ${task.title} (${task.status}) before writing any code. This is a brief-back, not a status update: every answer carries evidence or a ref, never confidence.

${current}

Task spec â€” the source of truth for acceptance:
${spec}

Structured acceptance criteria (${structured ? 'task uses structured criteria IDs' : 'legacy markdown quote fallback'}):
${criteriaLines}

Registered requirements (cite their R-refs in serves; unregistered R-refs are rejected):
${requirementLines}

Plan requirements section:
${requirements}

Recent decisions (cite their D-refs in serves):
${decisionLines}

Answer the four sanity questions, then persist them with readiness_set:

1. What are we doing? -> goal: restate the task in one line, in your own words, in a form that could be proven wrong.
${secondQuestion}
3. Is that what we have to do? -> serves: the R<n> registered requirement, D<n> decision, F<n> fact, T<n> task and AC<n> criterion refs this task implements (every cited ref must resolve); outOfScope: the explicit non-goals for this task, so scope cannot creep silently.
4. Is this the way we do it? -> commands: the exact commands that will prove the work (for example pnpm lint, pnpm typecheck, pnpm test). These become the commands you record with review_check at the exit gate.

${setCall}

Rules: each call appends a revision; editing the task spec or its criteria after the drill makes it stale (readiness-stale) and task_update(in-progress) refuses under HARNESS_READINESS_GATE=enforce. The exit-gate reviewer compares this brief-back with the actual diff â€” a drill that claims one thing while the diff does another is a review finding, not a formality.`
}

function planSectionText(store: HarnessStore, id: string): string {
  try {
    const section = store.plan.get(id)
    return section.content.trim().length === 0 ? '(empty)' : section.content.trim()
  } catch {
    return `(no "${id}" section in the plan yet)`
  }
}

function codeReviewText(store: HarnessStore, taskId: string, lens: string | undefined): string {
  let task: ReturnType<HarnessStore['tasks']['get']>
  try {
    task = store.tasks.get(taskId)
  } catch {
    return `Task "${taskId}" does not exist. Call task_list and use a real task id.`
  }
  const review = store.reviews.findByTask(taskId)
  if (review === null) {
    return `Task ${taskId} â€” ${task.title} has no review on record. Call review_start({ taskId: "${taskId}", headSha, oracle, reviewer, freshContext: true }) first, then run this brief.`
  }
  if (review.phase === 'verified' || review.phase === 'waived' || review.phase === 'escalated') {
    return `Review ${review.ref} for task ${taskId} is already ${review.phase}. Read it with review_get({ ref: "${review.ref}" }) or the review-recap prompt; do not re-hunt until a new round is started with review_start.`
  }
  if (review.phase === 'refuting') {
    return `Review ${review.ref} is in the refutation phase. Do not add more candidates now: run the review-refute prompt for every finding with status candidate, then resolve the survivors.`
  }
  if (review.phase === 'fixing') {
    return `Review ${review.ref} is in the fixing phase. Run the review-triage prompt, fix or close every confirmed/plausible finding, then start the next round with review_start to verify the delta.`
  }
  const lensFocus = lens
    ? `\nFocus this pass on the "${lens}" lens only; other lenses are covered by parallel reviewers.`
    : ''
  return `You are a fresh-context code reviewer. You did not write this code and you have no conversation history. The task spec, this review record and the repository are your only inputs. Do not propose fixes and do not trust the author.

Task ${task.id} â€” ${task.title} (${task.status})
Review ${review.ref}, round ${review.round}${review.verificationOnly ? ' (verification-only pass)' : ''}, risk ${review.risk}
Changed paths: ${review.changedPaths.length === 0 ? '(none recorded â€” derive the diff yourself from base/head)' : review.changedPaths.join(', ')}
Base: ${review.baseRef ?? review.baseSha ?? '(unrecorded)'}  Head: ${review.headSha ?? '(unrecorded)'}
Required coverage for this risk tier: ${requiredLenses(review.risk).join(', ') || '(none; trivial risk still records relevant checks and a concise self-review summary)'}
Risk requirements: fresh context ${riskPolicy(review.risk).freshContextRequired ? 'required' : 'not mandatory'}, reviewer count ${riskPolicy(review.risk).reviewerCount}, block confirmations ${riskPolicy(review.risk).blockConfirmations}, checks required ${riskPolicy(review.risk).checksRequired ? 'yes' : 'no'}${review.verificationOnly ? '; this pass verifies the round-3 fixes only â€” no new findings or further fixes, escalate or split instead' : ''}

Oracle â€” the invariants the code must satisfy, quoted before reading the code:
${review.oracle}

Protocol:
1. Before opening the diff, restate the oracle in your own words. Read the code only after that.
2. Read every changed file and enough surrounding code to know the callers, guards, tests and data constraints.
3. Hunt each required lens. Recall first: every suspicion is a candidate, even if you are unsure.
   - correctness: boundaries (>, >=, zero, empty, max), null vs absent vs zero, enum exhaustion, async ordering, read-modify-write races.
   - security: injection/authorization/secret handling, user-controlled paths, trust boundaries.
   - data: constraints, migrations, backfills, transactionality, soft-delete filters, cross-client writes.
   - tests: new branches untested, boundary values, behavior vs implementation assertions, fixtures that dodge realistic state.
   - conventions: project rules, duplicated domain logic, choke-point bypasses, feature-flag states.
   - blast-radius: callers a symbol grep misses, cache/queue/API compatibility, rollback.
   - over-engineering: code the diff could delete without losing behavior.
   - spec: a requirement the change misses or resolves differently than the oracle says.
4. For every candidate, record file:line, a one-sentence claim, a concrete failure mode (state + input â†’ wrong outcome) and quoted evidence. If you cannot state the triggering input, record a lead, not a finding.
5. Do not assign final severity, do not edit code, do not filter for plausibility â€” a separate skeptic does that.

Record candidates with review_record_findings({ ref: "${review.ref}", findings: [...] }).${lensFocus}

A clean lens is only credible with review_coverage: record the files you actually examined for each lens, then stop.`
}

function oracleReviewText(store: HarnessStore, taskId: string): string {
  let task: ReturnType<HarnessStore['tasks']['get']>
  try {
    task = store.tasks.get(taskId)
  } catch {
    return `Task "${taskId}" does not exist. Call task_list and use a real task id.`
  }
  const review = store.reviews.findByTask(taskId)
  const reviewLine =
    review === null
      ? 'No review is open for this task yet. This pass can start as exploration, but call review_start before recording candidates so the gate has a home for them.'
      : `Review ${review.ref}, round ${review.round}, phase ${review.phase}, risk ${review.risk}. Reviewed head: ${review.headSha ?? '(unrecorded)'}.`
  const spec = task.spec.trim().length === 0 ? '(empty)' : task.spec.trim()
  return `Run the optional TanStack Oracles review pass for task ${task.id} â€” ${task.title} (${task.status}). It is an extra behavioral pass, separate from the adversarial gate: it does not replace hunting, refutation, fixes, coverage or review_close.

${reviewLine}

Task spec:
${spec}

1. Use the pinned, digest-verified Oracles explorer skill (tag \`${ORACLE_SKILL_VERSION}\`, sha256 \`${ORACLE_SKILL_SHA256}\`):
   ${ORACLE_SKILL_URL}
   In this repository run \`pnpm oracle:fetch\`. It reuses a valid cached copy offline and prints the path, byte count, sha256 and provenance metadata; pass \`--refresh\` only when you deliberately want to re-download the pinned source. It writes atomically and keeps the last good copy if a download is bad or incomplete. In any other repository, use the pinned tag URL and verify sha256 before reading. Read the cached file in full. If no valid cached copy exists and the source is unavailable, stop and report that the Oracle guidance is unavailable â€” do not work from memory of an older version.
2. Pick exactly one law. Derive it from the task acceptance criteria and the decisions/facts linked to this task. A law states expected behavior, its authority (the T/D/F refs that established it) and its limits. Keep it independent of how the production code is written.
3. Build the oracle in the repository, not in the MCP store (for example under test/oracles/): histories, a small independent model that computes expected answers, a driver that exercises production, and a check that compares them. The model must not reuse production implementation code.
4. Run it with a pinned seed and a bounded budget. When a history fails, shrink it to the smallest reproduction that preserves the disagreement, and keep the seed, command and output.
5. Feed the gate. Record each disagreement with review_record_findings: failureMode is the minimal history with expected vs actual result, evidence quotes the run output, and classKey is the law id. Then refute, fix and re-review exactly as the normal gate requires.
6. Distrust a passing oracle. Calibration (corrupt an expected answer) and \`oracle-gaps\` mutation runs tell you whether the checker would notice. If production was already wrong but the oracle passed, fix the model or checker first and describe the sweep under classScan.
7. Record evidence honestly. Use review_check with name \`oracle:<law-id>\` only for a run that actually happened, and cite the exercised laws under the \`tests\` lens in review_coverage. A lens is not covered because an oracle exists.
8. Stay optional. Do not change review_close requirements, do not skip a required lens because an oracle exists, and never waive an oracle gap without a recorded decision.

Rules: one law per pass; production can be wrong and so can the oracle; the adversarial gate still decides when the task is done.`
}

function refuteText(store: HarnessStore, reviewRef: string, rawFindingId: string): string {
  const findingId = Number(rawFindingId)
  if (!Number.isSafeInteger(findingId) || findingId < 1) {
    return `"${rawFindingId}" is not a valid numeric finding id. Use review_get({ ref: "${reviewRef}" }) to list ids.`
  }
  let detail: ReviewDetail
  try {
    detail = store.reviews.detail(reviewRef)
  } catch {
    return `Review "${reviewRef}" does not exist.`
  }
  const finding = detail.findings.find((entry) => entry.id === findingId)
  if (finding === undefined) {
    return `Finding ${findingId} is not in ${reviewRef}. Use review_get({ ref: "${reviewRef}" }) to list ids.`
  }
  const historical = detail.task.historical
    ? `Historical task: ${formatReviewTask(detail.task)}.\n\n`
    : ''
  return `${historical}You are the skeptic. You did not write this code and you are not here to agree with the finder. The claim and its cited facts are below; the finderâ€™s reasoning is intentionally absent.

${finding.ref} â€” ${finding.title}
Lens: ${finding.lens}; severity hint: ${finding.severity}; status: ${finding.status}
File: ${finding.file}:${finding.line}
Claim: ${finding.claim}
Failure mode: ${finding.failureMode}
Evidence: ${finding.evidence}
${finding.classKey === null ? '' : `Bug class: ${finding.classKey}\n`}
Your job is to kill it. Try, in this order:
1. Upstream guard â€” is the bad state made impossible before this line?
2. Unreachable path â€” is there a caller, flag or type constraint that prevents the input?
3. Existing test â€” does a test already pin the behavior, and does it pass?
4. Misread line â€” is the quoted code actually the code that runs (shadowing, generated code, stale branch)?
5. Authorâ€™s best rebuttal â€” state the strongest case that this is intentional or harmless, then check it.
If the claim depends on framework/ORM/SQL behavior, run code or a query; do not settle it by reading the library docs alone.
Do not propose fixes. Do not accept the claim because it sounds plausible.

Record exactly one verdict with review_refute({ ref: "${reviewRef}", verdicts: [{ findingId: ${finding.id}, refuter, verdict: "confirmed" | "refuted" | "plausible", reasoning, killStrategy, evidence, severity, oneFactThatWouldOverturn, repro }] }).

Refuted means you found a concrete reason it cannot happen. Confirmed means you traced or reproduced the failure. Plausible means one named assumption remains unverified; say what it is. Blocker/major need a second confirming refuter before they become confirmed.`
}

function triageText(store: HarnessStore, reviewRef: string): string {
  let detail: ReviewDetail
  try {
    detail = store.reviews.detail(reviewRef)
  } catch {
    return `Review "${reviewRef}" does not exist.`
  }
  const open = detail.findings.filter((finding) =>
    ['confirmed', 'plausible'].includes(finding.status),
  )
  const fixed = detail.findings.filter((finding) => finding.status === 'fixed')
  const lines =
    open.length === 0 ? 'No surviving findings are open.' : open.map(formatFinding).join('\n\n')
  const historical = detail.task.historical
    ? `\nHistorical task: ${formatReviewTask(detail.task)}. This review is read-only history; do not attempt to authorize completion.\n`
    : ''
  return `Triage ${reviewRef} (${detail.review.phase}, round ${detail.review.round}, risk ${detail.review.risk}).${historical}

Surviving findings:
${lines}

${fixed.length === 0 ? '' : `Already fixed this round: ${fixed.map((finding) => finding.ref).join(', ')}. They still need a later re-review round before close.\n`}
Protocol:
1. For each confirmed or plausible finding, either fix it or close it with a recorded reason. A waiver is a decision: decision_append it first, then review_resolve with status "waived" and the D-number. A rejected finding needs concrete evidence, and blocker/major rejections also need a decision.
2. Fix the class, not the line. For blocker/major fixes, pass classScan describing how every other instance of the bug class was found or cleared.
3. Run the project gates and record them with review_check (exact command + exit code). Red runs are allowed; a later green run of the same name supersedes them.
4. Record the coverage you actually performed with review_coverage for each required lens: ${requiredLenses(detail.review.risk).join(', ')}.
5. When the survivors are closed, call review_start for the next round (max 3 discovery/fix rounds). If round 3 recorded fixes, at most one later verification-only round (fresh context, checks, required lenses) may verify them; any new material finding or further fix in that pass requires escalation or splitting the task, never another discovery pass.
6. For structured tasks, record criterion verification with review_verify_criteria for each selected criterion (verified with evidence, or unverified with a recorded exception decision), then close with review_close and the final headSha, then task_update({ id: "${detail.review.taskId}", status: "done", headSha }).

Never close a finding as fixed without a later re-review round. Never let a plausible blocker disappear without a decision. Never verify criteria in the same round they were fixed.`
}

function recapText(store: HarnessStore, reviewRef: string): string {
  let detail: ReviewDetail
  try {
    detail = store.reviews.detail(reviewRef)
  } catch {
    return `Review "${reviewRef}" does not exist.`
  }
  const { review } = detail
  const taskLine = formatReviewTask(detail.task)
  const historical = detail.task.historical
    ? `\nHistorical task: ${taskLine}; this review is read-only and cannot authorize completion.\n`
    : ''
  const findings =
    detail.findings.length === 0
      ? '- none recorded'
      : detail.findings
          .map(
            (finding) =>
              `- ${finding.ref} [${finding.severity}/${finding.status}] ${finding.title} â€” ${finding.file}:${finding.line}`,
          )
          .join('\n')
  const checks =
    detail.checks.length === 0
      ? '- none recorded'
      : detail.checks
          .map(
            (check) =>
              `- round ${check.round}: ${check.name} â€” exit ${check.exitCode} â€” \`${check.command}\``,
          )
          .join('\n')
  const coverage =
    detail.coverage.length === 0
      ? '- none recorded'
      : detail.coverage
          .map(
            (row) => `- round ${row.round}: ${row.lens} â€” ${row.result} â€” ${row.filesExamined}`,
          )
          .join('\n')
  const blockers =
    detail.gate.blockers.length === 0
      ? '- none: the gate allows task completion at the reviewed head'
      : detail.gate.blockers.map((blocker) => `- ${blocker.code}: ${blocker.message}`).join('\n')
  const criteria =
    detail.criteria.items.length === 0
      ? '- not structured (legacy markdown quote fallback)'
      : detail.criteria.items
          .map(
            (item) =>
              `- ${item.criterionRef} [${item.status}]${item.decisionRef === null ? '' : ` decision:${item.decisionRef}`} â€” ${item.text}`,
          )
          .join('\n')
  const requirements = `required lenses: ${detail.requirements.lenses.join(', ') || '(none)'}; fresh context: ${detail.requirements.freshContextRequired ? 'required' : 'optional'}; reviewers: ${detail.requirements.reviewerCount}; checks: ${detail.requirements.checksRequired ? 'required' : 'no'}; block confirmations: ${detail.requirements.blockConfirmations}; missing: ${detail.requirements.missing.join(', ') || '(none)'}`
  return `# Review ${review.ref} â€” ${review.verdict ?? review.phase}${historical}

- Task: ${taskLine}
- Round: ${review.round} / 3${review.verificationOnly ? ' (verification-only pass)' : ''}
- Risk: ${review.risk}
- Phase: ${review.phase}
- Reviewer: ${review.reviewer ?? '(unrecorded)'}${review.reviewers.length > 1 ? `; reviewers: ${review.reviewers.join(', ')}` : ''} (fresh context: ${review.freshContext ? 'yes' : 'no'})
- Head: ${review.headSha ?? '(unrecorded)'}
- Diff: ${review.diffHash ?? '(unrecorded)'}
- Oracle: ${review.oracle}

## Criteria
${criteria}

## Risk requirements
${requirements}

## Findings
${findings}

## Checks
${checks}

## Coverage
${coverage}

## Gate
${blockers}

## Summary
${review.summary ?? '(none)'}`
}

function taskCompletionText(store: HarnessStore, taskId: string): string {
  let task: ReturnType<HarnessStore['tasks']['get']>
  try {
    task = store.tasks.get(taskId)
  } catch {
    return `Task "${taskId}" does not exist.`
  }
  const review = store.reviews.summaryForTask(taskId)
  const reviewLine =
    review === null
      ? 'No review exists yet. Call review_start after the implementation and project checks are ready.'
      : `Review ${review.ref}, round ${review.round}, phase ${review.phase}, ${review.openFindings} open finding(s), canComplete=${review.canComplete}.`
  return `Complete task ${taskId} â€” ${task.title} through the adversarial review gate.

${reviewLine}

1. Run the project gates (lint, typecheck, tests, build, security where the repo has it). Capture the exact command and exit code.
2. If the review is not started, call review_start({ taskId: "${taskId}", headSha: <git rev-parse HEAD>, diffHash, changedPaths, oracle, reviewer, freshContext: true }). The oracle is the taskâ€™s acceptance criteria, quoted before reading the code.
3. Spawn a fresh-context finder (or one per lens) with the code-review prompt. It records candidates only â€” no fixes, no final severity.
4. For every candidate, spawn a skeptic with the review-refute prompt. It sees the claim and evidence, not the finderâ€™s reasoning. Blockers/majors need a second confirming refuter.
5. Run the review-triage prompt. Fix every confirmed or plausible finding; fix the class, not the line. Record waivers only with a decision_append decision.
6. Record checks with review_check and coverage with review_coverage for the required lenses.
7. Start the next round with review_start and re-review the delta. Fixes must be verified by a later round; the close will refuse otherwise. After round 3 fixes, exactly one verification-only round (fresh context, checks, required lenses) may verify them; any new material finding or further fix requires escalation or splitting the task.
8. For structured tasks, call review_verify_criteria for each selected criterion (verified with evidence or unverified with a recorded decisionRef exception), then call review_close with the final headSha. Then task_update({ id: "${taskId}", status: "done", headSha: <same SHA> }).
9. Record the outcome in session_log_add and refresh handoff_set (or session_close with scoped handoffChanges and expectedRevision; stale revision conflicts roll back the whole close) before ending.

If the gate blocks, read the exact code in the error: review-required, review-open, review-stale, review-checks, review-lens-missing, review-round-cap. Fix the named gap; do not mark the task done around the gate.`
}

function formatReviewTask(task: ReviewTaskSummary): string {
  if (task.historical) {
    const detail = task.tombstone ? 'tombstone-only history' : 'historical record'
    return `${task.id} â€” historical task (${detail}; read-only, cannot authorize completion)`
  }
  if (task.archived) {
    return `${task.id} â€” ${task.title ?? '(untitled)'} (archived; ${task.status ?? 'unknown'})`
  }
  return `${task.id} â€” ${task.title ?? '(untitled)'} (${task.status ?? 'unknown'})`
}

function formatFinding(finding: ReviewFindingDetail): string {
  return `${finding.ref} â€” ${finding.title} [${finding.severity}, ${finding.status}]
- Lens: ${finding.lens}; file: ${finding.file}:${finding.line}
- Claim: ${finding.claim}
- Failure mode: ${finding.failureMode}
- Evidence: ${finding.evidence}
- Votes: ${finding.votesFor} confirmed / ${finding.votesAgainst} refuted
${finding.rebuttal === null ? '' : `- Last refutation: ${finding.rebuttal}\n`}${finding.oneFactThatWouldOverturn === null ? '' : `- One fact that would overturn: ${finding.oneFactThatWouldOverturn}\n`}`
}
