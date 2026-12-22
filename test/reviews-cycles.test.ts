import { createHash } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { updateTask } from '../src/application/tasks.js'
import type { Review, ReviewDetail, ReviewFindingDetail } from '../src/repositories/reviews.js'
import type { Task } from '../src/repositories/tasks.js'
import { createTestHarness, type TestHarness } from './support.js'

const SPEC = 'AC: the behavior is observable and complete'

function sha256(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex')
}

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness({ reviewGate: 'enforce' })
})

afterEach(async () => {
  await harness.dispose()
})

async function createInProgress(id = 'T0', spec = SPEC, readiness = false): Promise<void> {
  await harness.ok('task_create', { id, title: `task ${id}`, spec })
  if (readiness) {
    await harness.ok('readiness_set', {
      taskId: id,
      goal: 'prove the behavior',
      acceptance: spec,
      serves: [id],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
  }
  await harness.ok('task_update', { id, status: 'in-progress' })
}

async function start(overrides: Record<string, unknown> = {}): Promise<Review> {
  return (await harness.ok('review_start', {
    taskId: 'T0',
    risk: 'low',
    headSha: 'head-1',
    oracle: SPEC,
    reviewer: 'finder-1',
    freshContext: true,
    changedPaths: ['src/x.ts'],
    linesChanged: 10,
    riskJustification: 'test fixture: scoped low-risk review',
    ...overrides,
  })) as Review
}

async function coverage(ref = 'CR1', lens = 'correctness'): Promise<void> {
  await harness.ok('review_coverage', {
    ref,
    coverage: [
      {
        lens,
        filesExamined: 'src/x.ts',
        result: 'clean',
        evidence: `read ${lens} paths`,
      },
    ],
  })
}

async function check(
  ref = 'CR1',
  name = 'test',
  headSha?: string,
  diffHash?: string,
): Promise<void> {
  await harness.ok('review_check', {
    ref,
    checks: [
      {
        name,
        command: `pnpm ${name}`,
        exitCode: 0,
        ...(headSha === undefined ? {} : { headSha }),
        ...(diffHash === undefined ? {} : { diffHash }),
      },
    ],
  })
}

async function verify(ref = 'CR1', headSha = 'head-1'): Promise<ReviewDetail> {
  await coverage(ref)
  await check(ref)
  return (await harness.ok('review_close', { ref, headSha })) as ReviewDetail
}

describe('review cycle snapshots and cycles', () => {
  it('records an immutable task/spec/readiness/paths/risk/head/diff snapshot', async () => {
    await createInProgress('T0', SPEC, true)
    const review = await start({ diffHash: 'diff-1', linesChanged: 12 })
    expect(review).toMatchObject({
      ref: 'CR1',
      taskId: 'T0',
      cycle: 1,
      round: 1,
      phase: 'hunting',
      risk: 'low',
      headSha: 'head-1',
      diffHash: 'diff-1',
      changedPaths: ['src/x.ts'],
      linesChanged: 12,
      taskSpecHash: sha256(SPEC),
      taskSpecSnapshot: SPEC,
      readinessRevision: 1,
      legacy: false,
      revokedAt: null,
      revokedReason: null,
    })
  })

  it('rejects a spec change before verification and starts a distinct new cycle', async () => {
    await createInProgress()
    await start()
    const changed = `${SPEC}\nAC2: second requirement`
    await harness.ok('task_update', { id: 'T0', spec: changed })

    const closed = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(closed.startsWith('review-stale:')).toBe(true)
    expect(closed).toContain('task spec')
    const done = await harness.err('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })
    expect(done.startsWith('review-stale:')).toBe(true)

    const before = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(before.gate.canComplete).toBe(false)
    expect(before.gate.blockers[0]?.code).toBe('review-stale')

    const next = await start({ oracle: changed, headSha: 'head-2' })
    expect(next.ref).toBe('CR2')
    expect(next.cycle).toBe(2)
    expect(next.round).toBe(1)
    expect(next.taskSpecSnapshot).toBe(changed)
    expect(next.taskSpecHash).toBe(sha256(changed))
    expect(next.headSha).toBe('head-2')

    const old = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(old.review.phase).toBe('hunting')
    expect(old.review.cycle).toBe(1)
    expect(old.review.revokedAt).not.toBeNull()
    expect(old.review.revokedReason).toContain('superseded')

    await verify('CR2', 'head-2')
    const completed = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
    })) as Task
    expect(completed.status).toBe('done')
  })

  it('revokes a verified approval when the spec changes and cannot reuse it in the same done call', async () => {
    await createInProgress()
    await start()
    await verify()
    const changed = `${SPEC}\nAC2: added after verification`

    const sameCall = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      spec: changed,
      headSha: 'head-1',
    })
    expect(sameCall.startsWith('review-stale:')).toBe(true)
    const unchanged = (await harness.ok('task_get', { id: 'T0' })) as { task: Task }
    expect(unchanged.task.spec).toBe(SPEC)
    expect(unchanged.task.status).toBe('in-progress')
    const stillActive = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(stillActive.review.revokedAt).toBeNull()

    await harness.ok('task_update', { id: 'T0', spec: changed })
    const revoked = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(revoked.review.phase).toBe('verified')
    expect(revoked.review.verdict).toBe('verified')
    expect(revoked.review.revokedAt).not.toBeNull()
    expect(revoked.review.revokedReason).toContain('spec changed')

    const staleDone = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(staleDone.startsWith('review-stale:')).toBe(true)

    const next = await start({ oracle: changed, headSha: 'head-2' })
    expect(next.ref).toBe('CR2')
    expect(next.cycle).toBe(2)
    await verify('CR2', 'head-2')
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
    })) as Task
    expect(done.status).toBe('done')
  })

  it('done -> cancelled -> in-progress cannot reuse the old approval and starts a new cycle', async () => {
    await createInProgress()
    await start()
    await verify()
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })

    await harness.ok('task_update', { id: 'T0', status: 'cancelled' })
    const revoked = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(revoked.review.verdict).toBe('verified')
    expect(revoked.review.revokedAt).not.toBeNull()
    expect(revoked.review.revokedReason).toContain('cancelled')

    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(blocked.startsWith('review-stale:')).toBe(true)

    const next = await start({ headSha: 'head-2' })
    expect(next.ref).toBe('CR2')
    expect(next.cycle).toBe(2)
    expect(next.round).toBe(1)
    await verify('CR2', 'head-2')
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
    })) as Task
    expect(done.status).toBe('done')

    const list = (await harness.ok('review_list', { taskId: 'T0' })) as { reviews: Review[] }
    expect(
      list.reviews.map((review) => [review.ref, review.cycle, review.revokedAt !== null]),
    ).toEqual([
      ['CR2', 2, false],
      ['CR1', 1, true],
    ])
    const history = harness.store.reviews.reviewsForTask('T0')
    expect(history.map((review) => review.cycle)).toEqual([1, 2])
    expect(history[0]?.verdict).toBe('verified')
  })

  it('done -> cancelled -> in-progress -> new cycle -> done preserves both cycles', async () => {
    await createInProgress()
    await start()
    await verify()
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })
    await harness.ok('task_update', { id: 'T0', status: 'cancelled' })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const reopened = await start({ headSha: 'head-3' })
    expect(reopened.ref).toBe('CR2')
    expect(reopened.cycle).toBe(2)
    await verify('CR2', 'head-3')
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-3',
    })) as Task
    expect(done.status).toBe('done')
    const old = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(old.review.verdict).toBe('verified')
    expect(old.review.revokedAt).not.toBeNull()
    expect(old.gate.canComplete).toBe(false)
    const current = (await harness.ok('review_get', { ref: 'CR2' })) as ReviewDetail
    expect(current.review.verdict).toBe('verified')
    expect(current.gate.canComplete).toBe(true)
  })

  it('rejects reopening a done task with the stale approval and allocates a new CR ref', async () => {
    await createInProgress()
    await start()
    await verify()
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(blocked.startsWith('review-stale:')).toBe(true)
    const old = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(old.review.phase).toBe('verified')
    expect(old.review.revokedAt).not.toBeNull()
    const next = await start({ headSha: 'head-2' })
    expect(next.ref).toBe('CR2')
    expect(next.cycle).toBe(2)
    expect(next.round).toBe(1)
    const summary = (await harness.ok('task_get', { id: 'T0' })) as {
      review: { ref: string; cycle: number; canComplete: boolean } | null
    }
    expect(summary.review).toMatchObject({ ref: 'CR2', cycle: 2, canComplete: false })
  })
})

describe('revoked open reviews are read-only', () => {
  it('rejects every mutation of a revoked open review with an actionable stale error', async () => {
    await createInProgress()
    await start()
    const recorded = (await harness.ok('review_record_findings', {
      ref: 'CR1',
      findings: [
        {
          lens: 'correctness',
          title: 'open candidate',
          file: 'src/x.ts',
          line: 1,
          claim: 'c',
          failureMode: 'f',
          evidence: 'e',
        },
      ],
    })) as { recorded: { id: number }[] }
    const findingId = recorded.recorded[0]?.id
    expect(findingId).toBeDefined()

    await harness.ok('task_update', { id: 'T0', status: 'cancelled' })
    const before = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(before.review.phase).toBe('hunting')
    expect(before.review.revokedAt).not.toBeNull()

    const errors: string[] = []
    errors.push(
      await harness.err('review_record_findings', {
        ref: 'CR1',
        findings: [
          {
            lens: 'correctness',
            title: 'another',
            file: 'src/x.ts',
            line: 2,
            claim: 'c2',
            failureMode: 'f2',
            evidence: 'e2',
          },
        ],
      }),
    )
    errors.push(
      await harness.err('review_refute', {
        ref: 'CR1',
        verdicts: [
          {
            findingId,
            refuter: 'skeptic',
            verdict: 'confirmed',
            reasoning: 'r',
            killStrategy: 'k',
            evidence: 'e',
          },
        ],
      }),
    )
    errors.push(
      await harness.err('review_resolve', {
        ref: 'CR1',
        resolutions: [{ findingId, status: 'fixed', reason: 'r', evidence: 'e' }],
      }),
    )
    errors.push(
      await harness.err('review_check', {
        ref: 'CR1',
        checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
      }),
    )
    errors.push(
      await harness.err('review_coverage', {
        ref: 'CR1',
        coverage: [
          {
            lens: 'correctness',
            filesExamined: 'src/x.ts',
            result: 'clean',
            evidence: 'read',
          },
        ],
      }),
    )
    for (const error of errors) {
      expect(error.startsWith('review-stale:')).toBe(true)
      expect(error).toContain('revoked')
      expect(error).toContain('start a new review cycle')
    }

    const after = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(after.findings).toHaveLength(1)
    expect(after.findings[0]?.refutations).toHaveLength(0)
    expect(after.checks).toHaveLength(0)
    expect(after.coverage).toHaveLength(0)
  })
})

describe('new cycles require fresh head and diff values', () => {
  it('does not inherit base/head/diff after a spec change and rejects old values at close and done', async () => {
    await createInProgress()
    const first = await start({
      headSha: 'head-1',
      diffHash: 'diff-1',
      baseRef: 'main',
      baseSha: 'base-1',
    })
    expect(first.headSha).toBe('head-1')
    expect(first.diffHash).toBe('diff-1')
    const changed = `${SPEC}\nAC2: changed before verification`

    await harness.ok('task_update', { id: 'T0', spec: changed })
    const next = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      oracle: changed,
      reviewer: 'finder-1',
      freshContext: true,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })) as Review
    expect(next.ref).toBe('CR2')
    expect(next.cycle).toBe(2)
    expect(next.baseRef).toBeNull()
    expect(next.baseSha).toBeNull()
    expect(next.headSha).toBeNull()
    expect(next.diffHash).toBeNull()
    expect(next.risk).toBe('low')

    await coverage('CR2')
    await check('CR2', 'test', 'head-2', 'diff-2')
    const withoutHead = await harness.err('review_close', { ref: 'CR2' })
    expect(withoutHead.startsWith('review-stale:')).toBe(true)
    expect(withoutHead).toContain('headSha')
    const oldValues = await harness.err('review_close', {
      ref: 'CR2',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(oldValues.startsWith('review-stale:')).toBe(true)
    expect(oldValues).toContain('previous cycle CR1')
    const headOnly = await harness.err('review_close', { ref: 'CR2', headSha: 'head-2' })
    expect(headOnly.startsWith('review-stale:')).toBe(true)
    expect(headOnly).toContain('fresh diffHash')

    await harness.ok('review_close', { ref: 'CR2', headSha: 'head-2', diffHash: 'diff-2' })
    const oldDone = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(oldDone.startsWith('review-stale:')).toBe(true)
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
      diffHash: 'diff-2',
    })) as Task
    expect(done.status).toBe('done')
  })

  it('does not inherit base/head/diff after reopening a done task and rejects old values', async () => {
    await createInProgress()
    await start({
      headSha: 'head-1',
      diffHash: 'diff-1',
      baseRef: 'main',
      baseSha: 'base-1',
    })
    await coverage('CR1')
    await check('CR1')
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' })
    await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })

    const next = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })) as Review
    expect(next.ref).toBe('CR2')
    expect(next.cycle).toBe(2)
    expect(next.baseRef).toBeNull()
    expect(next.baseSha).toBeNull()
    expect(next.headSha).toBeNull()
    expect(next.diffHash).toBeNull()

    await coverage('CR2')
    await check('CR2', 'test', 'head-3', 'diff-3')
    const withoutHead = await harness.err('review_close', { ref: 'CR2' })
    expect(withoutHead.startsWith('review-stale:')).toBe(true)
    const oldValues = await harness.err('review_close', {
      ref: 'CR2',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(oldValues.startsWith('review-stale:')).toBe(true)
    expect(oldValues).toContain('previous cycle CR1')
    const headOnly = await harness.err('review_close', { ref: 'CR2', headSha: 'head-3' })
    expect(headOnly.startsWith('review-stale:')).toBe(true)
    expect(headOnly).toContain('fresh diffHash')

    await harness.ok('review_close', { ref: 'CR2', headSha: 'head-3', diffHash: 'diff-3' })
    const oldDone = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(oldDone.startsWith('review-stale:')).toBe(true)
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-3',
      diffHash: 'diff-3',
    })) as Task
    expect(done.status).toBe('done')
  })
})

describe('risk monotonicity within a review cycle', () => {
  it('does not lower high risk when lines or paths are omitted and requires justification to lower it', async () => {
    await createInProgress()
    const high = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-1',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
      changedPaths: ['src/util.ts'],
      linesChanged: 900,
    })) as Review
    expect(high.risk).toBe('high')
    expect(high.linesChanged).toBe(900)

    const omitted = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-1',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
    })) as Review
    expect(omitted.ref).toBe('CR1')
    expect(omitted.risk).toBe('high')
    expect(omitted.linesChanged).toBe(900)
    expect(omitted.changedPaths).toEqual(['src/util.ts'])

    const lowerWithout = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-1',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
      risk: 'medium',
    })
    expect(lowerWithout.startsWith('invalid:')).toBe(true)
    expect(lowerWithout).toContain('riskJustification')

    const justified = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-1',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
      risk: 'medium',
      changedPaths: ['src/util.ts'],
      linesChanged: 100,
      riskJustification: 'diff shrank to a focused guard after verification',
    })) as Review
    expect(justified.risk).toBe('medium')
    expect(justified.linesChanged).toBe(100)
    expect(justified.riskJustification).toBe('diff shrank to a focused guard after verification')

    const next = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-1',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
    })) as Review
    expect(next.risk).toBe('medium')
  })

  it('defaults omitted or empty changed paths to at least medium', async () => {
    await createInProgress('T0')
    const review = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-1',
      oracle: SPEC,
      reviewer: 'finder-1',
      freshContext: true,
    })) as Review
    expect(review.risk).toBe('medium')
    expect(review.changedPaths).toEqual([])
  })
})

describe('readiness snapshot binding', () => {
  it('blocks close and done when readiness changes and binds the new cycle to the new revision', async () => {
    await createInProgress('T0', SPEC, true)
    const first = await start()
    expect(first.readinessRevision).toBe(1)

    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 're-drill before closing',
      acceptance: SPEC,
      serves: ['T0'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    const staleClose = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(staleClose.startsWith('review-stale:')).toBe(true)
    expect(staleClose).toContain('readiness')

    const second = await start({ headSha: 'head-2' })
    expect(second.ref).toBe('CR2')
    expect(second.cycle).toBe(2)
    expect(second.readinessRevision).toBe(2)
    expect(
      ((await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail).review.revokedAt,
    ).not.toBeNull()

    await verify('CR2', 'head-2')
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 're-drill after verification',
      acceptance: SPEC,
      serves: ['T0'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    const staleDone = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-2',
    })
    expect(staleDone.startsWith('review-stale:')).toBe(true)

    const third = await start({ headSha: 'head-3' })
    expect(third.ref).toBe('CR3')
    expect(third.cycle).toBe(3)
    expect(third.readinessRevision).toBe(3)
    await verify('CR3', 'head-3')
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-3',
    })) as Task
    expect(done.status).toBe('done')
  })
})

describe('transactional rollback', () => {
  it('rolls back a task status change when revoking the review fails', async () => {
    await createInProgress()
    await start()
    await verify()
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })
    harness.db.exec(
      `CREATE TRIGGER fail_revoke BEFORE UPDATE OF revoked_at ON reviews
       WHEN NEW.revoked_at IS NOT NULL
       BEGIN SELECT RAISE(ABORT, 'injected revoke failure'); END`,
    )
    expect(() => updateTask(harness.store, { id: 'T0', status: 'in-progress' })).toThrow(
      /injected revoke failure/,
    )
    const task = (await harness.ok('task_get', { id: 'T0' })) as { task: Task }
    expect(task.task.status).toBe('done')
    const review = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(review.review.revokedAt).toBeNull()
    expect(review.review.phase).toBe('verified')
  })

  it('rolls back revocation and insertion together when a new cycle fails to start', async () => {
    await createInProgress()
    const first = await start()
    const changed = `${SPEC}\nAC2: changed after start`
    await harness.ok('task_update', { id: 'T0', spec: changed })
    harness.db.exec(
      `CREATE TRIGGER fail_review_insert BEFORE INSERT ON reviews
       BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`,
    )
    expect(() =>
      harness.store.reviews.start({
        taskId: 'T0',
        risk: 'low',
        headSha: 'head-2',
        oracle: changed,
        reviewer: 'finder-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 10,
        riskJustification: 'test fixture: scoped low-risk review',
      }),
    ).toThrow(/injected insert failure/)
    const stored = (await harness.ok('review_get', { ref: first.ref })) as ReviewDetail
    expect(stored.review.revokedAt).toBeNull()
    expect(harness.store.reviews.reviewsForTask('T0')).toHaveLength(1)
    const task = (await harness.ok('task_get', { id: 'T0' })) as { task: Task }
    expect(task.task.spec).toBe(changed)
  })
})

describe('review history and findings remain usable across cycles', () => {
  it('keeps prior cycle findings readable after a new cycle starts', async () => {
    await createInProgress()
    await start()
    const recorded = (await harness.ok('review_record_findings', {
      ref: 'CR1',
      findings: [
        {
          lens: 'correctness',
          title: 'candidate in first cycle',
          file: 'src/x.ts',
          line: 5,
          claim: 'x',
          failureMode: 'x',
          evidence: 'x',
        },
      ],
    })) as { recorded: ReviewFindingDetail[] }
    expect(recorded.recorded).toHaveLength(1)
    const changed = `${SPEC}\nAC2: changed`
    await harness.ok('task_update', { id: 'T0', spec: changed })
    const next = await start({ oracle: changed, headSha: 'head-2' })
    expect(next.ref).toBe('CR2')
    const old = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(old.findings).toHaveLength(1)
    expect(old.findings[0]?.title).toBe('candidate in first cycle')
    expect(old.review.revokedAt).not.toBeNull()
  })
})
