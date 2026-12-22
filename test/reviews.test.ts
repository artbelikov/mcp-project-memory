import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type {
  Review,
  ReviewDetail,
  ReviewFindingDetail,
  ReviewHealth,
} from '../src/repositories/reviews.js'
import type { Task } from '../src/repositories/tasks.js'
import type { Overview } from '../src/store.js'
import { createTestHarness, resourceText, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness({ reviewGate: 'enforce' })
})

afterEach(async () => {
  await harness.dispose()
})

async function createInProgress(id = 'T0', spec = 'AC: the behavior is observable'): Promise<void> {
  await harness.ok('task_create', { id, title: `task ${id}`, spec })
  await harness.ok('task_update', { id, status: 'in-progress' })
}

async function start(overrides: Record<string, unknown> = {}): Promise<Review> {
  return (await harness.ok('review_start', {
    taskId: 'T0',
    risk: 'low',
    headSha: 'head-1',
    oracle: 'AC: the behavior is observable',
    reviewer: 'finder-1',
    freshContext: true,
    changedPaths: ['src/x.ts'],
    linesChanged: 10,
    riskJustification: 'test fixture: scoped low-risk review',
    ...overrides,
  })) as Review
}

async function coverage(ref = 'CR1', lens = 'correctness', result = 'clean'): Promise<void> {
  await harness.ok('review_coverage', {
    ref,
    coverage: [
      {
        lens,
        filesExamined: 'src/x.ts',
        result,
        evidence: `read ${lens} paths`,
      },
    ],
  })
}

async function check(ref = 'CR1', name = 'test', exitCode = 0): Promise<void> {
  await harness.ok('review_check', {
    ref,
    checks: [{ name, command: `pnpm ${name}`, exitCode }],
  })
}

async function finding(overrides: Record<string, unknown> = {}): Promise<ReviewFindingDetail> {
  const result = (await harness.ok('review_record_findings', {
    ref: 'CR1',
    findings: [
      {
        lens: 'correctness',
        title: 'unchecked input reaches the parser',
        file: 'src/x.ts',
        line: 42,
        claim: 'the parser trusts the request body',
        failureMode: 'POST /x with a string body parses as an object and crashes the handler',
        evidence: 'const parsed = JSON.parse(body)',
        ...overrides,
      },
    ],
  })) as { recorded: ReviewFindingDetail[] }
  return result.recorded[0] as ReviewFindingDetail
}

async function refute(
  findingId: number,
  refuter: string,
  verdict = 'confirmed',
  overrides: Record<string, unknown> = {},
): Promise<void> {
  await harness.ok('review_refute', {
    ref: 'CR1',
    verdicts: [
      {
        findingId,
        refuter,
        verdict,
        reasoning: 'traced the call path and the guard is absent',
        killStrategy: 'checked for an upstream schema guard; none exists',
        evidence: 'src/x.ts:42',
        ...overrides,
      },
    ],
  })
}

async function verifyCleanRound(headSha = 'head-1'): Promise<ReviewDetail> {
  await coverage()
  await check()
  return (await harness.ok('review_close', {
    ref: 'CR1',
    headSha,
  })) as ReviewDetail
}

describe('the task completion gate', () => {
  it('refuses done without a review, including create-as-done', async () => {
    await createInProgress()
    const missing = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(missing.startsWith('review-required:')).toBe(true)

    const created = await harness.err('task_create', {
      title: 'sneaky done',
      status: 'done',
    })
    expect(created.startsWith('review-required:')).toBe(true)
  })

  it('requires in-progress, an oracle, a reviewer and fresh context', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'not started' })
    const notStarted = await harness.err('review_start', { taskId: 'T0', risk: 'medium' })
    expect(notStarted.startsWith('invalid:')).toBe(true)

    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const noOracle = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'medium',
      reviewer: 'finder-1',
      freshContext: true,
    })
    expect(noOracle).toContain('requires an oracle')
    const noReviewer = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'medium',
      oracle: 'AC: x',
      freshContext: true,
    })
    expect(noReviewer).toContain('requires a reviewer identity')
    const noFresh = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'medium',
      oracle: 'AC: x',
      reviewer: 'finder-1',
    })
    expect(noFresh).toContain('requires a fresh-context reviewer')
  })

  it('completes only at the reviewed head', async () => {
    await createInProgress()
    await start({ diffHash: 'diff-1' })
    const closed = await verifyCleanRound()
    expect(closed.review.verdict).toBe('verified')
    expect(closed.gate.canComplete).toBe(true)

    const stale = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
      diffHash: 'diff-1',
    })
    expect(stale.startsWith('review-stale:')).toBe(true)
    const staleDiff = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-2',
    })
    expect(staleDiff.startsWith('review-stale:')).toBe(true)

    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(done.status).toBe('done')
    const overview = (await harness.ok('overview')) as Overview
    expect(overview.reviews.verified).toBe(1)
    expect(overview.reviews.doneWithoutReview).toBe(0)
  })

  it('requires a green check and lens coverage before close', async () => {
    await createInProgress()
    await start()
    const noChecks = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(noChecks.startsWith('review-checks:')).toBe(true)

    await check()
    const noCoverage = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(noCoverage.startsWith('review-lens-missing:')).toBe(true)

    await coverage()
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
  })

  it('invalidates a verified review when the task is reopened', async () => {
    await createInProgress()
    await start()
    await verifyCleanRound()
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })

    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const reopened = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(reopened.review.phase).toBe('verified')
    expect(reopened.review.revokedAt).not.toBeNull()
    expect(reopened.gate.canComplete).toBe(false)

    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(blocked.startsWith('review-stale:')).toBe(true)

    const restarted = await start({ headSha: 'head-2' })
    expect(restarted.ref).toBe('CR2')
    expect(restarted.cycle).toBe(2)
    expect(restarted.round).toBe(1)
    await coverage('CR2')
    await check('CR2')
    await harness.ok('review_close', { ref: 'CR2', headSha: 'head-2' })
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
    })) as Task
    expect(done.status).toBe('done')
  })

  it('requires a decision to exempt a medium-risk review', async () => {
    await createInProgress()
    await start({ risk: 'medium', freshContext: true })
    const missing = await harness.err('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'skip it',
    })
    expect(missing.startsWith('invalid:')).toBe(true)

    await harness.ok('decision_append', {
      title: 'skip the medium-risk review',
      body: 'the change is behind a disabled flag and ships next week',
      category: 'process',
    })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'skip it',
      decisionRef: 'D1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('exempt')
  })

  it('exempts non-code work with an explicit reason', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'docs-only', spec: 'AC: link works' })
    const review = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'exempt',
    })) as Review
    const closed = (await harness.ok('review_close', {
      ref: review.ref,
      verdict: 'exempt',
      summary: 'documentation-only change; no executable behavior',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('exempt')

    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
    })) as Task
    expect(done.status).toBe('done')
  })
})

describe('hunt, refute, fix and re-review', () => {
  it('closes a refuted candidate without touching the code', async () => {
    await createInProgress()
    await start()
    const candidate = await finding()
    await refute(candidate.id, 'skeptic-1', 'refuted', {
      reasoning: 'the upstream schema already rejects a string body',
      killStrategy: 'upstream guard found in the router',
      evidence: 'src/router.ts:12 validates the body before the handler',
    })
    const closed = await verifyCleanRound()
    expect(closed.review.verdict).toBe('verified')
    const stored = closed.findings.find((entry) => entry.id === candidate.id)
    expect(stored?.status).toBe('refuted')
  })

  it('needs two confirmations for a blocker at high risk, then a fix and a later round', async () => {
    await createInProgress()
    await start({ risk: 'high' })
    const candidate = await finding({ severityHint: 'blocker', classKey: 'missing-body-guard' })

    await refute(candidate.id, 'skeptic-1', 'confirmed', { severity: 'blocker' })
    let detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.findings[0]?.status).toBe('plausible')

    await refute(candidate.id, 'skeptic-2', 'confirmed', { severity: 'blocker' })
    detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.findings[0]?.status).toBe('confirmed')

    await harness.ok('review_resolve', {
      ref: 'CR1',
      resolutions: [
        {
          findingId: candidate.id,
          status: 'fixed',
          reason: 'reject non-object bodies at the edge',
          evidence: 'src/router.ts:20',
          classScan:
            'grepped every JSON.parse in the request path; one other caller uses the same guard',
        },
      ],
    })
    const tooEarly = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(tooEarly.startsWith('review-open:')).toBe(true)

    const next = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-2',
    })) as Review
    expect(next.round).toBe(2)
    await coverage()
    await coverage('CR1', 'tests')
    await coverage('CR1', 'security')
    await check()
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-2',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
    expect(closed.findings[0]?.status).toBe('fixed')
  })

  it('requires a decision for a waiver and reports it in the verdict', async () => {
    await createInProgress()
    await start()
    const candidate = await finding()
    await refute(candidate.id, 'skeptic-1')

    const noDecision = await harness.err('review_resolve', {
      ref: 'CR1',
      resolutions: [{ findingId: candidate.id, status: 'waived', reason: 'accepted risk' }],
    })
    expect(noDecision.startsWith('invalid:')).toBe(true)

    await harness.ok('decision_append', {
      title: 'accept the parser risk for now',
      body: 'the upstream gateway strips the field today',
      category: 'process',
    })
    await harness.ok('review_resolve', {
      ref: 'CR1',
      resolutions: [
        {
          findingId: candidate.id,
          status: 'waived',
          reason: 'accepted risk',
          decisionRef: 'D1',
        },
      ],
    })
    await coverage()
    await check()
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified-with-waivers')
    expect(closed.findings[0]?.decisionRef).toBe('D1')
  })

  it('returns the original decision validation error when the ref spells SQLITE_BUSY', async () => {
    await createInProgress()
    await start()
    const candidate = await finding()
    await refute(candidate.id, 'skeptic-1')

    const error = await harness.err('review_resolve', {
      ref: 'CR1',
      resolutions: [
        {
          findingId: candidate.id,
          status: 'waived',
          reason: 'accepted risk',
          decisionRef: 'SQLITE_BUSY',
        },
      ],
    })
    expect(error).toBe('not-found: decision "SQLITE_BUSY" does not exist')
    expect(error).not.toContain('database is busy')
  })

  it('deduplicates the same candidate across rounds', async () => {
    await createInProgress()
    await start()
    const first = await harness.ok('review_record_findings', {
      ref: 'CR1',
      findings: [
        {
          lens: 'correctness',
          title: 'same bug',
          file: 'src/x.ts',
          line: 10,
          claim: 'x',
          failureMode: 'x',
          evidence: 'x',
        },
        {
          lens: 'correctness',
          title: 'same bug',
          file: 'src/x.ts',
          line: 11,
          claim: 'x',
          failureMode: 'x',
          evidence: 'x',
        },
      ],
    })
    expect((first as { recorded: unknown[] }).recorded).toHaveLength(1)
    expect((first as { duplicates: unknown[] }).duplicates).toHaveLength(1)
  })

  it('caps review rounds at three', async () => {
    await createInProgress()
    await start()
    await verifyCleanRound()
    await start({ headSha: 'head-2' })
    await verifyCleanRound('head-2')
    await start({ headSha: 'head-3' })
    await verifyCleanRound('head-3')
    const capped = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-4',
    })
    expect(capped.startsWith('review-round-cap:')).toBe(true)
  })

  it('requires tests coverage for medium risk', async () => {
    await createInProgress()
    await start({ risk: 'medium', freshContext: true })
    await check()
    await coverage('CR1', 'correctness')
    const missing = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(missing).toContain('tests')
    await coverage('CR1', 'tests')
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
  })
})

describe('archived task review ownership', () => {
  it('reproduces F5 history 2: a new task never inherits the archived task review', async () => {
    await harness.ok('task_create', {
      title: 'original work',
      spec: 'AC: the original behavior is observable',
    })
    const review = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'exempt',
    })) as Review
    expect(review.ref).toBe('CR1')
    await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'documentation-only original work',
    })
    await harness.ok('task_update', { id: 'T0', status: 'done' })
    await harness.ok('task_delete', { id: 'T0' })

    const created = (await harness.ok('task_create', {
      title: 'replacement work',
      spec: 'AC: the replacement behavior is observable',
    })) as Task
    expect(created.id).toBe('T1')

    const retained = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(retained.review.taskId).toBe('T0')
    expect(retained.review.verdict).toBe('exempt')
    expect(await harness.err('review_get', { ref: 'CR2' })).toBe(
      'not-found: review "CR2" does not exist',
    )

    const blocked = await harness.err('task_update', { id: 'T1', status: 'done' })
    expect(blocked.startsWith('review-required:')).toBe(true)
    const newReview = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'exempt',
    })
    expect(newReview).toBe(
      'conflict: task "T0" is archived; archived work keeps its historical review and cannot start a new one',
    )
  })
})

describe('tombstone-only historical review readability', () => {
  it('serves review_get, resource and assess for a legacy tombstone task summary', async () => {
    const at = '2026-12-01T00:00:00.000Z'
    harness.db
      .prepare('INSERT OR IGNORE INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)')
      .run('T9', 'v5-review', at)
    harness.db
      .prepare(
        `INSERT INTO reviews (ref, task_id, cycle, phase, risk, changed_paths, oracle, reviewer, fresh_context, summary, verdict, legacy, created_at, updated_at, closed_at)
         VALUES ('CR1', 'T9', 1, 'verified', 'low', '["src/x.ts"]', 'AC: legacy', 'legacy-reviewer', 1, 'legacy verified', 'verified', 1, ?, ?, ?)`,
      )
      .run(at, at, at)
    harness.db
      .prepare(
        `INSERT INTO review_findings (review_ref, round, seq, fingerprint, lens, severity, status, title, file, line, claim, failure_mode, evidence, introduced_by_diff, confidence, created_at, updated_at, closed_at)
         VALUES ('CR1', 1, 1, 'fp-historical', 'correctness', 'minor', 'candidate', 'historical finding', 'src/x.ts', 1, 'claim', 'failure', 'evidence', 1, 0.5, ?, ?, NULL)`,
      )
      .run(at, at)

    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.task).toMatchObject({
      id: 'T9',
      title: null,
      status: null,
      archivedAt: null,
      kind: 'historical',
      historical: true,
      archived: false,
      tombstone: true,
      tombstoneSource: 'v5-review',
      tombstoneCreatedAt: at,
    })
    expect(detail.review.taskId).toBe('T9')
    expect(detail.findings).toHaveLength(1)
    expect(detail.gate.canComplete).toBe(false)
    expect(detail.gate.blockers[0]?.code).toBe('review-stale')
    expect(detail.gate.blockers.map((blocker) => blocker.message).join(' | ')).toContain(
      'historical task "T9"',
    )

    const resource = (await resourceText(harness, 'harness://reviews/CR1')) as ReviewDetail
    expect(resource.task.kind).toBe('historical')
    expect(resource.task.historical).toBe(true)
    expect(resource.findings).toHaveLength(1)
    expect(resource.gate.canComplete).toBe(false)

    const assessment = harness.store.reviews.assess('T9', 'head-1')
    expect(assessment.review?.ref).toBe('CR1')
    expect(assessment.task?.historical).toBe(true)
    expect(assessment.blockers[0]?.code).toBe('review-stale')
    const listed = (await harness.ok('review_list', { taskId: 'T9' })) as {
      reviews: Review[]
    }
    expect(listed.reviews.map((review) => review.ref)).toEqual(['CR1'])
  })

  it('marks a non-legacy tombstone review historical and refuses completion', async () => {
    const spec = 'AC: old tombstone spec'
    const at = '2026-12-01T00:00:00.000Z'
    harness.db
      .prepare('INSERT OR IGNORE INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)')
      .run('T77', 'v5-review', at)
    harness.db
      .prepare(
        `INSERT INTO reviews (ref, task_id, cycle, phase, risk, head_sha, changed_paths, oracle, reviewer, fresh_context, verdict, task_spec_hash, task_spec_snapshot, readiness_revision, lines_changed, legacy, created_at, updated_at, closed_at)
         VALUES ('CR1', 'T77', 1, 'verified', 'low', 'head-1', '["src/x.ts"]', ?, 'reviewer-1', 1, 'verified', ?, ?, NULL, 10, 0, ?, ?, ?)`,
      )
      .run(spec, sha256ForTest(spec), spec, at, at, at)

    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.task).toMatchObject({
      id: 'T77',
      kind: 'historical',
      historical: true,
      tombstone: true,
    })
    expect(detail.gate.canComplete).toBe(false)
    expect(detail.gate.blockers[0]?.code).toBe('review-stale')
    expect(detail.gate.blockers[0]?.message).toContain('historical task "T77"')
    expect(detail.gate.blockers[0]?.message).toContain('cannot authorize completion')
    const assessment = harness.store.reviews.assess('T77', 'head-1')
    expect(assessment.task?.kind).toBe('historical')
    expect(assessment.blockers[0]?.message).toContain('historical task "T77"')
  })
})

function sha256ForTest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

describe('review health', () => {
  it('surfaces done-without-review and unrefuted findings', async () => {
    harness.db
      .prepare(
        `INSERT INTO tasks (id, title, status, spec, created_at, updated_at)
         VALUES ('LEGACY', 'legacy done', 'done', '', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')`,
      )
      .run()
    await createInProgress('T1')
    await start({ taskId: 'T1' })
    await finding()

    const health = (await harness.ok('review_health')) as ReviewHealth
    expect(health.doneWithoutReview).toBe(1)
    expect(health.open).toBe(1)
    expect(health.unrefutedFindings).toBe(1)
    expect(health.coverageGaps).toBe(1)
  })
})

describe('promised check reconciliation, findings coverage and exceptions', () => {
  async function useGates(
    reviewGate: 'off' | 'warn' | 'enforce',
    readinessGate: 'off' | 'warn' | 'enforce',
  ): Promise<void> {
    await harness.dispose()
    harness = await createTestHarness({ reviewGate, readinessGate })
  }

  async function seedDrill(
    id = 'T0',
    spec = 'AC: promised checks reconcile with review evidence',
    commands = ['pnpm lint', 'pnpm typecheck', 'pnpm test'],
  ): Promise<void> {
    await harness.ok('task_create', { id, title: `task ${id}`, spec })
    await harness.ok('readiness_set', {
      taskId: id,
      goal: 'prove promised check reconciliation',
      acceptance: spec,
      serves: [id],
      outOfScope: ['none'],
      commands,
    })
    await harness.ok('task_update', { id, status: 'in-progress' })
  }

  async function startLow(
    headSha = 'head-1',
    diffHash = 'diff-1',
    taskId = 'T0',
    spec = 'AC: promised checks reconcile with review evidence',
  ): Promise<Review> {
    return (await harness.ok('review_start', {
      taskId,
      risk: 'low',
      headSha,
      diffHash,
      oracle: spec,
      reviewer: 'finder-1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })) as Review
  }

  async function recordCheck(
    command: string,
    options: {
      ref?: string
      name?: string
      exitCode?: number
      headSha?: string
      diffHash?: string
    } = {},
  ): Promise<void> {
    await harness.ok('review_check', {
      ref: options.ref ?? 'CR1',
      checks: [
        {
          name: options.name ?? command.split(' ').at(-1) ?? 'check',
          command,
          exitCode: options.exitCode ?? 0,
          ...(options.headSha === undefined ? {} : { headSha: options.headSha }),
          ...(options.diffHash === undefined ? {} : { diffHash: options.diffHash }),
        },
      ],
    })
  }

  it('blocks strict close when lint alone misses promised typecheck and test, then accepts normalized green runs', async () => {
    await useGates('enforce', 'enforce')
    await seedDrill('T0', undefined, ['  PNPM   LINT ', 'pnpm typecheck', 'pnpm test'])
    await startLow()
    await coverage('CR1', 'correctness')
    await recordCheck('pnpm lint', { name: 'lint' })
    const refused = await harness.err('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(refused.startsWith('review-checks:')).toBe(true)
    expect(refused).toContain('pnpm typecheck')
    expect(refused).toContain('pnpm test')

    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.reconciliation.mode).toBe('enforce')
    expect(detail.reconciliation.missingChecks).toEqual(['pnpm typecheck', 'pnpm test'])
    expect(detail.reconciliation.promised.map((entry) => entry.state)).toEqual([
      'satisfied',
      'missing',
      'missing',
    ])
    expect(detail.gate.blockers.some((blocker) => blocker.code === 'review-checks')).toBe(true)
    expect(detail.gate.warnings).toEqual([])
    const health = (await harness.ok('review_health')) as ReviewHealth
    expect(health.evidenceMode).toBe('enforce')
    expect(health.missingChecks).toBe(2)
    expect(health.checkGaps).toBeGreaterThanOrEqual(2)

    await recordCheck('pnpm   TYPECHECK', { name: 'typecheck' })
    await recordCheck('pnpm test', { name: 'test' })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
    expect(closed.reconciliation.missingChecks).toEqual([])
    expect(closed.reconciliation.promised.every((entry) => entry.state === 'satisfied')).toBe(true)
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(done.status).toBe('done')
  })

  it('uses only the latest run per command and rejects stale head, round and post-fix checks', async () => {
    await useGates('enforce', 'enforce')
    await seedDrill('T0', undefined, ['pnpm test'])
    await startLow()
    await coverage('CR1', 'correctness')
    await recordCheck('pnpm test', { exitCode: 1 })
    await recordCheck('pnpm test', { exitCode: 0 })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')

    await seedDrill('T1', 'AC: stale head check is rejected', ['pnpm test'])
    await startLow('head-1', 'diff-1', 'T1', 'AC: stale head check is rejected')
    await harness.ok('review_check', {
      ref: 'CR2',
      checks: [
        {
          name: 'test',
          command: 'pnpm test',
          exitCode: 0,
          headSha: 'head-old',
          diffHash: 'diff-1',
        },
      ],
    })
    const stale = await harness.err('review_close', {
      ref: 'CR2',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(stale.startsWith('review-checks:')).toBe(true)
    expect(stale).toContain('stale')
    const staleDetail = (await harness.ok('review_get', { ref: 'CR2' })) as ReviewDetail
    expect(staleDetail.reconciliation.staleChecks).toEqual(['pnpm test'])
    expect(staleDetail.reconciliation.promised[0]?.state).toBe('stale')

    await seedDrill('T2', 'AC: checks must follow the last fix', ['pnpm lint', 'pnpm test'])
    await startLow('head-1', 'diff-1', 'T2', 'AC: checks must follow the last fix')
    await recordCheck('pnpm lint', { ref: 'CR3', name: 'lint' })
    await recordCheck('pnpm test', { ref: 'CR3', name: 'test' })
    const candidate = (await harness.ok('review_record_findings', {
      ref: 'CR3',
      findings: [
        {
          lens: 'correctness',
          title: 'fixable issue',
          file: 'src/x.ts',
          line: 1,
          claim: 'claim',
          failureMode: 'failure',
          evidence: 'evidence',
        },
      ],
    })) as { recorded: ReviewFindingDetail[] }
    const findingId = candidate.recorded[0]?.id as number
    await harness.ok('review_refute', {
      ref: 'CR3',
      verdicts: [
        {
          findingId,
          refuter: 'skeptic-1',
          verdict: 'confirmed',
          reasoning: 'confirmed',
          killStrategy: 'checked guard',
          evidence: 'src/x.ts:1',
        },
      ],
    })
    await harness.ok('review_resolve', {
      ref: 'CR3',
      resolutions: [{ findingId, status: 'fixed', reason: 'fixed', evidence: 'src/x.ts:1' }],
    })
    const next = (await harness.ok('review_start', {
      taskId: 'T2',
      risk: 'low',
      headSha: 'head-2',
      diffHash: 'diff-2',
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })) as Review
    expect(next.ref).toBe('CR3')
    expect(next.round).toBe(2)
    await coverage('CR3', 'correctness')
    await recordCheck('pnpm lint', { ref: 'CR3', name: 'lint' })
    const postFix = await harness.err('review_close', {
      ref: 'CR3',
      headSha: 'head-2',
      diffHash: 'diff-2',
    })
    expect(postFix).toContain('review-checks:')
    expect(postFix).toContain('stale')
    const postFixDetail = (await harness.ok('review_get', { ref: 'CR3' })) as ReviewDetail
    expect(postFixDetail.reconciliation.staleChecks).toContain('pnpm test')
  })

  it('reports gaps under warn without blocking and keeps off explicit across detail and health', async () => {
    await useGates('enforce', 'warn')
    await seedDrill('T0', undefined, ['pnpm lint', 'pnpm test'])
    await startLow()
    await coverage('CR1', 'correctness')
    await recordCheck('pnpm lint', { name: 'lint' })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
    expect(closed.reconciliation.mode).toBe('warn')
    expect(closed.reconciliation.missingChecks).toEqual(['pnpm test'])
    expect(closed.gate.blockers).toEqual([])
    expect(closed.gate.canComplete).toBe(true)
    expect(closed.gate.warnings).toHaveLength(1)
    const warnHealth = (await harness.ok('review_health')) as ReviewHealth
    expect(warnHealth.evidenceMode).toBe('warn')
    expect(warnHealth.missingChecks).toBe(1)
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(done.status).toBe('done')

    await useGates('off', 'off')
    await seedDrill('T0', undefined, ['pnpm lint', 'pnpm test'])
    await startLow()
    await coverage('CR1', 'correctness')
    await recordCheck('pnpm lint', { name: 'lint' })
    const offClosed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(offClosed.review.verdict).toBe('verified')
    expect(offClosed.reconciliation.mode).toBe('off')
    expect(offClosed.reconciliation.missingChecks).toEqual(['pnpm test'])
    expect(offClosed.gate.blockers).toEqual([])
    expect(offClosed.gate.warnings).toEqual([])
    const offHealth = (await harness.ok('review_health')) as ReviewHealth
    expect(offHealth.evidenceMode).toBe('off')
  })

  it('requires recorded findings for a findings coverage row and a recorded decision for exceptions', async () => {
    await useGates('enforce', 'enforce')
    await seedDrill('T0', undefined, ['pnpm test'])
    await startLow()
    await recordCheck('pnpm test', { name: 'test' })
    await harness.ok('review_coverage', {
      ref: 'CR1',
      coverage: [
        {
          lens: 'correctness',
          filesExamined: 'src/x.ts',
          result: 'findings',
          evidence: 'found a parser crash',
        },
      ],
    })
    const unsupported = await harness.err('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(unsupported.startsWith('review-lens-missing:')).toBe(true)
    expect(unsupported).toContain('no recorded candidate')
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(
      detail.gate.blockers.some((blocker) => blocker.message.includes('no recorded candidate')),
    ).toBe(true)
    const health = (await harness.ok('review_health')) as ReviewHealth
    expect(health.findingsCoverageGaps).toBe(1)
    expect(health.coverageGaps).toBeGreaterThanOrEqual(1)

    const candidate = await finding({ title: 'parser crash', severityHint: 'minor' })
    await refute(candidate.id, 'skeptic-1', 'refuted', {
      reasoning: 'guard exists',
      killStrategy: 'upstream guard',
      evidence: 'src/router.ts:1',
    })
    const supported = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(supported.review.verdict).toBe('verified')

    await harness.ok('decision_append', {
      title: 'accept parser risk',
      body: 'guarded upstream for now',
      category: 'process',
    })
    await seedDrill('T1', 'AC: exceptions need recorded decisions', ['pnpm test'])
    await startLow('head-1', 'diff-1', 'T1', 'AC: exceptions need recorded decisions')
    await coverage('CR2', 'correctness')
    await recordCheck('pnpm test', { ref: 'CR2', name: 'test' })
    const secondResult = (await harness.ok('review_record_findings', {
      ref: 'CR2',
      findings: [
        {
          lens: 'correctness',
          title: 'waived issue',
          file: 'src/x.ts',
          line: 2,
          claim: 'claim',
          failureMode: 'failure',
          evidence: 'evidence',
        },
      ],
    })) as { recorded: ReviewFindingDetail[] }
    const second = secondResult.recorded[0] as ReviewFindingDetail
    await harness.ok('review_refute', {
      ref: 'CR2',
      verdicts: [
        {
          findingId: second.id,
          refuter: 'skeptic-1',
          verdict: 'confirmed',
          reasoning: 'confirmed',
          killStrategy: 'checked guard',
          evidence: 'src/x.ts:2',
        },
      ],
    })
    await harness.ok('review_resolve', {
      ref: 'CR2',
      resolutions: [
        { findingId: second.id, status: 'waived', reason: 'accepted', decisionRef: 'D1' },
      ],
    })
    harness.db.prepare("DELETE FROM decisions WHERE ref = 'D1'").run()
    const missingDecision = await harness.err('review_close', {
      ref: 'CR2',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(missingDecision.startsWith('review-open:')).toBe(true)
    expect(missingDecision).toContain('missing decision "D1"')
    const exceptionHealth = (await harness.ok('review_health')) as ReviewHealth
    expect(exceptionHealth.exceptionGaps).toBeGreaterThanOrEqual(1)
  })

  it('keeps detail, completion and health aligned when promised evidence disappears', async () => {
    await useGates('enforce', 'enforce')
    await seedDrill('T0', undefined, ['pnpm lint', 'pnpm test'])
    await startLow()
    await coverage('CR1', 'correctness')
    await recordCheck('pnpm lint', { name: 'lint' })
    await recordCheck('pnpm test', { name: 'test' })
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' })
    harness.db.prepare("DELETE FROM review_checks WHERE name = 'test'").run()
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.gate.canComplete).toBe(false)
    expect(detail.gate.blockers.some((blocker) => blocker.code === 'review-checks')).toBe(true)
    expect(detail.reconciliation.missingChecks).toEqual(['pnpm test'])
    const health = (await harness.ok('review_health')) as ReviewHealth
    expect(health.missingChecks).toBe(1)
    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(blocked.startsWith('review-checks:')).toBe(true)
    expect(blocked).toContain('pnpm test')
  })
})

describe('CR13: decision proof, head binding, round-scoped coverage and idempotent completion', () => {
  it('persists exemption decisionRef through escalated custom summaries and rejects dangling or hijacked proof', async () => {
    await createInProgress('T0')
    await start()
    await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'escalated',
      summary: 'round cap escalation',
    })
    await harness.ok('decision_append', {
      title: 'decide escalation',
      body: 'the constrained change is accepted with this decision',
      category: 'process',
    })
    await harness.ok('decision_append', {
      title: 'second decision',
      body: 'another decision that must not be borrowed by summary text',
      category: 'process',
    })
    const hijacked = await harness.err('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'approved under D1',
      decisionRef: 'D2',
    })
    expect(hijacked.startsWith('invalid:')).toBe(true)
    expect(hijacked).toContain('summary cites decision "D1" but decisionRef is "D2"')
    const dangling = await harness.err('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'approved under D999',
      decisionRef: 'D999',
    })
    expect(dangling.startsWith('not-found:')).toBe(true)
    expect(dangling).toContain('decision "D999" does not exist')
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'custom summary with no D token',
      decisionRef: 'D2',
    })) as ReviewDetail
    expect(closed.review.decisionRef).toBe('D2')
    expect(closed.review.summary).toBe('custom summary with no D token')
    expect(closed.reconciliation.decisionGaps).toEqual([])
    expect(closed.gate.canComplete).toBe(true)
    const health = (await harness.ok('review_health')) as ReviewHealth
    expect(health.exceptionGaps).toBe(0)
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(done.status).toBe('done')

    await createInProgress('T1')
    await start({ taskId: 'T1', headSha: 'head-1', diffHash: 'diff-1' })
    await harness.ok('review_close', {
      ref: 'CR2',
      verdict: 'escalated',
      summary: 'escalated for a decision',
    })
    await harness.ok('decision_append', {
      title: 'temporarily valid decision',
      body: 'will be removed to test dangling stored proof',
      category: 'process',
    })
    await harness.ok('review_close', {
      ref: 'CR2',
      verdict: 'exempt',
      summary: 'custom summary without token',
      decisionRef: 'D3',
    })
    harness.db.prepare("DELETE FROM decisions WHERE ref = 'D3'").run()
    const detail = (await harness.ok('review_get', { ref: 'CR2' })) as ReviewDetail
    expect(detail.review.decisionRef).toBe('D3')
    expect(detail.reconciliation.decisionGaps).toEqual([
      expect.stringContaining('cites missing decision "D3"'),
    ])
    expect(detail.gate.canComplete).toBe(false)
    const danglingHealth = (await harness.ok('review_health')) as ReviewHealth
    expect(danglingHealth.exceptionGaps).toBeGreaterThanOrEqual(1)
    const blocked = await harness.err('task_update', {
      id: 'T1',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(blocked.startsWith('review-open:')).toBe(true)
    expect(blocked).toContain('missing decision "D3"')
  })

  it('records exemption decisionRef on medium-risk exempt closure', async () => {
    await createInProgress()
    await start({ risk: 'medium', freshContext: true })
    await harness.ok('decision_append', {
      title: 'exempt medium',
      body: 'documented exemption reason',
      category: 'process',
    })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'skip it',
      decisionRef: 'D1',
    })) as ReviewDetail
    expect(closed.review.decisionRef).toBe('D1')
    expect(closed.reconciliation.decisionGaps).toEqual([])
    expect(closed.gate.canComplete).toBe(true)
  })

  it('rejects blank head/diff inputs and requires checks to bind to the reviewed head and diff', async () => {
    await createInProgress('T0')
    const blankHead = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'medium',
      headSha: '   ',
      oracle: 'AC: the behavior is observable',
      reviewer: 'finder-1',
      freshContext: true,
    })
    expect(blankHead).toMatch(/Invalid|whitespace|headSha/)
    expect(() =>
      harness.store.reviews.start({
        taskId: 'T0',
        risk: 'medium',
        headSha: '   ',
        oracle: 'AC: the behavior is observable',
        reviewer: 'finder-1',
        freshContext: true,
      }),
    ).toThrow(/must not be empty or whitespace/)

    const review = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      oracle: 'AC: the behavior is observable',
      reviewer: 'finder-1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })) as Review
    expect(review.headSha).toBeNull()
    expect(review.diffHash).toBeNull()
    await coverage('CR1')
    const blankCheck = await harness.err('review_check', {
      ref: 'CR1',
      checks: [{ name: 'test', command: 'pnpm test', exitCode: 0, headSha: '  ' }],
    })
    expect(blankCheck).toMatch(/Invalid|whitespace|headSha/)
    await check()
    const refused = await harness.err('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(refused.startsWith('review-checks:')).toBe(true)
    expect(refused).toContain('stale')
    expect(refused).toContain('without a head')
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.checks[0]?.headSha).toBeNull()
    expect(detail.checks[0]?.diffHash).toBeNull()

    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [
        {
          name: 'test',
          command: 'pnpm test',
          exitCode: 0,
          headSha: 'head-1',
          diffHash: 'diff-1',
        },
      ],
    })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')

    await createInProgress('T1')
    await start({ taskId: 'T1', headSha: 'head-1', diffHash: 'diff-1' })
    await coverage('CR2')
    await check('CR2')
    const bound = (await harness.ok('review_close', {
      ref: 'CR2',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as ReviewDetail
    expect(bound.review.verdict).toBe('verified')
    const blankClose = await harness.err('review_close', {
      ref: 'CR2',
      headSha: '   ',
    })
    expect(blankClose).toMatch(/Invalid|whitespace|headSha/)
  })

  it('requires findings coverage evidence in the same round', async () => {
    await createInProgress()
    await start({ diffHash: 'diff-1' })
    await coverage('CR1', 'correctness', 'findings')
    const first = await finding()
    await refute(first.id, 'skeptic-1', 'refuted', {
      reasoning: 'guarded',
      killStrategy: 'upstream guard',
      evidence: 'src/router.ts:1',
    })
    const next = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-2',
      diffHash: 'diff-2',
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })) as Review
    expect(next.round).toBe(2)
    await coverage('CR1', 'correctness', 'findings')
    await check('CR1', 'test')
    const unsupported = await harness.err('review_close', {
      ref: 'CR1',
      headSha: 'head-2',
      diffHash: 'diff-2',
    })
    expect(unsupported.startsWith('review-lens-missing:')).toBe(true)
    expect(unsupported).toContain('in that round')
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.reconciliation.coverageFindingsGaps).toHaveLength(1)
    const health = (await harness.ok('review_health')) as ReviewHealth
    expect(health.findingsCoverageGaps).toBe(1)

    const second = await finding({ title: 'round two finding', file: 'src/y.ts' })
    await refute(second.id, 'skeptic-2', 'refuted', {
      reasoning: 'guarded too',
      killStrategy: 'upstream guard',
      evidence: 'src/y.ts:1',
    })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-2',
      diffHash: 'diff-2',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
  })

  it('re-asserts done evidence even when the task is already done', async () => {
    await createInProgress()
    await start({ diffHash: 'diff-1' })
    await verifyCleanRound()
    const blankDone = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: '   ',
    })
    expect(blankDone).toMatch(/Invalid|whitespace|headSha/)
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(done.status).toBe('done')
    const again = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      title: 'renamed done task',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(again.title).toBe('renamed done task')
    expect(again.status).toBe('done')
    harness.db.prepare('DELETE FROM review_checks').run()
    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(blocked.startsWith('review-checks:')).toBe(true)
  })

  it('rejects spec-only edits on done tasks without revoking completion evidence', async () => {
    await createInProgress()
    await start({ diffHash: 'diff-1' })
    await verifyCleanRound()
    await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    const healthBefore = (await harness.ok('review_health')) as ReviewHealth
    expect(healthBefore.doneWithoutReview).toBe(0)
    const specOnly = await harness.err('task_update', {
      id: 'T0',
      spec: 'AC: a different spec after completion',
    })
    expect(specOnly.startsWith('conflict:')).toBe(true)
    expect(specOnly).toContain('done')
    expect(specOnly).toContain('in-progress')
    expect(specOnly).toContain('todo')
    expect(specOnly).toContain('cancelled')
    const taskAfter = (await harness.ok('task_get', { id: 'T0' })) as {
      task: Task
    }
    expect(taskAfter.task.status).toBe('done')
    expect(taskAfter.task.spec).toBe('AC: the behavior is observable')
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.review.revokedAt).toBeNull()
    expect(detail.review.verdict).toBe('verified')
    expect(detail.gate.canComplete).toBe(true)
    const healthAfter = (await harness.ok('review_health')) as ReviewHealth
    expect(healthAfter.doneWithoutReview).toBe(0)

    const explicitDone = await harness.err('task_update', {
      id: 'T0',
      spec: 'AC: a different spec after completion',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(explicitDone.startsWith('review-stale:')).toBe(true)
    expect(explicitDone).toContain('spec')
    const stillValid = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(stillValid.review.revokedAt).toBeNull()
    expect(stillValid.gate.canComplete).toBe(true)

    const reopened = (await harness.ok('task_update', {
      id: 'T0',
      spec: 'AC: a different spec after completion',
      status: 'todo',
    })) as Task
    expect(reopened.status).toBe('todo')
    expect(reopened.spec).toBe('AC: a different spec after completion')
    const revoked = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(revoked.review.revokedAt).not.toBeNull()
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 're-drill after spec change',
      acceptance: 'AC: a different spec after completion',
      serves: ['T0'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    const started = (await harness.ok('task_update', {
      id: 'T0',
      status: 'in-progress',
    })) as Task
    expect(started.status).toBe('in-progress')
  })
})

describe('bounded review projections and pagination', () => {
  it('omits oracle, spec snapshot and finding evidence from review_list while review_get keeps full evidence', async () => {
    const longSpec = `AC: ${'s'.repeat(1900)}`
    const longOracle = `ORACLE ${'o'.repeat(1900)}`
    await createInProgress('T0', longSpec)
    await start({ oracle: longOracle })
    await createInProgress('T1', 'AC: second task')
    await start({ taskId: 'T1', oracle: 'AC: second task' })
    const first = (await harness.ok('review_list', { limit: 1 })) as {
      reviews: Record<string, unknown>[]
      total: number
      nextCursor: string | null
      truncated: boolean
    }
    expect(first.total).toBe(2)
    expect(first.reviews.map((review) => review.ref)).toEqual(['CR2'])
    expect(first.nextCursor).not.toBeNull()
    expect(first.truncated).toBe(true)
    expect(first.reviews[0]).not.toHaveProperty('oracle')
    expect(first.reviews[0]).not.toHaveProperty('taskSpecSnapshot')
    expect(first.reviews[0]).not.toHaveProperty('changedPaths')
    expect(first.reviews[0]).not.toHaveProperty('findings')
    expect(JSON.stringify(first)).not.toContain('ORACLE')
    const second = (await harness.ok('review_list', {
      limit: 1,
      cursor: first.nextCursor,
    })) as {
      reviews: Record<string, unknown>[]
      total: number
      nextCursor: string | null
    }
    expect(second.reviews.map((review) => review.ref)).toEqual(['CR1'])
    expect(second.nextCursor).toBeNull()
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.review.oracle).toBe(longOracle)
    expect(detail.review.taskSpecSnapshot).toBe(longSpec)
    const resource = (await resourceText(harness, 'harness://reviews')) as {
      reviews: Record<string, unknown>[]
      total: number
      nextCursor: string | null
      truncated: boolean
    }
    expect(resource.total).toBe(2)
    expect(resource.reviews.map((review) => review.ref)).toEqual(['CR2', 'CR1'])
    expect(resource.reviews[0]).not.toHaveProperty('oracle')
    expect(JSON.stringify(resource)).not.toContain('ORACLE')
    expect(await harness.err('review_list', { cursor: 'bad-cursor' })).toContain('cursor')
  })
})
