import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import type { ReadinessAssessment } from '../src/repositories/readiness.js'
import type { Review, ReviewDetail } from '../src/repositories/reviews.js'
import { exportHarness, importHarness } from '../src/repositories/transfer.js'
import { createHarnessStore, type Overview } from '../src/store.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

const LEGACY_SPEC = 'AC: behavior stays observable'
const STRUCTURED_SPEC = 'AC1: GET /health returns 200\nAC2: unknown id returns 404'

async function disposeHarness(): Promise<void> {
  await harness?.dispose()
}

afterEach(disposeHarness)

async function drillLegacy(
  target: TestHarness,
  taskId = 'T0',
  commands = ['pnpm test'],
): Promise<void> {
  await target.ok('readiness_set', {
    taskId,
    goal: 'deliver the task',
    acceptance: LEGACY_SPEC,
    outOfScope: ['none'],
    commands,
  })
}

async function coverageAll(target: TestHarness, ref: string, lenses: string[]): Promise<void> {
  await target.ok('review_check', {
    ref,
    checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
  })
  for (const lens of lenses) {
    await target.ok('review_coverage', {
      ref,
      coverage: [
        {
          lens,
          filesExamined: 'src/x.ts',
          result: 'clean',
          evidence: `examined ${lens}`,
        },
      ],
    })
  }
}

describe('CR27 fixes', () => {
  it('retires omitted criteria instead of deleting them so old readiness citations restore', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'structured', spec: STRUCTURED_SPEC })
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [
        { ref: 'AC1', text: 'GET /health returns 200' },
        { ref: 'AC2', text: 'unknown id returns 404' },
      ],
    })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1', 'AC2'],
      serves: ['AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [{ ref: 'AC1', text: 'GET /health returns 200' }],
    })
    const criteria = (await harness.ok('criteria_get', { taskId: 'T0' })) as {
      criteria: { ref: string; text: string }[]
      retiredCriteria: { ref: string; text: string }[]
    }
    expect(criteria.criteria).toEqual([{ ref: 'AC1', text: 'GET /health returns 200' }])
    expect(criteria.retiredCriteria).toEqual([{ ref: 'AC2', text: 'unknown id returns 404' }])
    const readiness = (await harness.ok('readiness_get', { taskId: 'T0' })) as ReadinessAssessment
    expect(readiness.record?.criteria).toEqual(['AC1', 'AC2'])

    const exported = await harness.ok('harness_export')
    const target = await createTestHarness()
    try {
      await target.ok('harness_import', {
        data: exported,
        mode: 'replace',
        confirmProjectId: (exported as { project: { id: string } }).project.id,
      })
      const restoredCriteria = (await target.ok('criteria_get', { taskId: 'T0' })) as {
        criteria: { ref: string }[]
        retiredCriteria: { ref: string }[]
      }
      expect(restoredCriteria.criteria.map((entry) => entry.ref)).toEqual(['AC1'])
      expect(restoredCriteria.retiredCriteria.map((entry) => entry.ref)).toEqual(['AC2'])
      const restoredReadiness = (await target.ok('readiness_get', {
        taskId: 'T0',
      })) as ReadinessAssessment
      expect(restoredReadiness.record?.criteria).toEqual(['AC1', 'AC2'])
      expect(restoredReadiness.blockers.some((blocker) => blocker.code === 'readiness-stale')).toBe(
        true,
      )
    } finally {
      await target.dispose()
    }
  })

  it('stales a legacy quote drill once the task opts into structured criteria', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'legacy drill', spec: LEGACY_SPEC })
    await drillLegacy(harness)
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [{ ref: 'AC1', text: 'behavior stays observable' }],
    })
    const assessment = (await harness.ok('readiness_get', { taskId: 'T0' })) as ReadinessAssessment
    expect(assessment.canStart).toBe(false)
    expect(assessment.blockers.some((blocker) => blocker.code === 'readiness-stale')).toBe(true)
    const overview = (await harness.ok('overview')) as Overview
    expect(overview.readiness.stale).toBe(1)
    expect(overview.readiness.samples.stale).toEqual(['T0'])
    const doctor = (await harness.ok('project_doctor')) as {
      checks: { id: string; status: string; count: number }[]
    }
    const readinessCheck = doctor.checks.find((entry) => entry.id === 'missing-readiness-evidence')
    expect(readinessCheck?.count).toBeGreaterThanOrEqual(1)
    const blocked = await harness.err('task_update', { id: 'T0', status: 'in-progress' })
    expect(blocked).toContain('readiness-stale')
  })

  it('stales readiness in health, overview and doctor when cited requirement text changes', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'req task', spec: LEGACY_SPEC })
    await harness.ok('requirement_set', { ref: 'R1', text: 'the endpoint returns 200' })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve endpoint',
      acceptance: LEGACY_SPEC,
      serves: ['R1'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    let overview = (await harness.ok('overview')) as Overview
    expect(overview.readiness.stale).toBe(0)
    await harness.ok('requirement_set', { ref: 'R1', text: 'the endpoint returns 204' })
    const assessment = (await harness.ok('readiness_get', { taskId: 'T0' })) as ReadinessAssessment
    expect(assessment.canStart).toBe(false)
    expect(assessment.blockers.map((blocker) => blocker.message).join(' ')).toContain(
      'requirement text changed',
    )
    overview = (await harness.ok('overview')) as Overview
    expect(overview.readiness.stale).toBe(1)
    expect(overview.readiness.samples.stale).toEqual(['T0'])
    const doctor = (await harness.ok('project_doctor')) as {
      checks: { id: string; status: string; count: number; counts?: Record<string, number> }[]
    }
    const readinessCheck = doctor.checks.find((entry) => entry.id === 'missing-readiness-evidence')
    expect(readinessCheck?.count).toBeGreaterThanOrEqual(1)
    expect(readinessCheck?.status).toBe('error')
    const blocked = await harness.err('task_update', { id: 'T0', status: 'in-progress' })
    expect(blocked).toContain('readiness-stale')
  })

  it('migrates a v14 readiness citation with no plan requirement into a resolvable placeholder and restores it', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-project-memory-cr27-'))
    const dbPath = join(dir, 'source.db')
    const legacy = new DatabaseSync(dbPath)
    legacy.exec('CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    for (const migration of MIGRATIONS.filter((entry) => entry.id <= 14)) {
      for (const statement of migration.statements) legacy.exec(statement)
      migration.apply?.(legacy)
      legacy
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(migration.id, '2026-01-01T00:00:00.000Z')
    }
    const at = '2026-01-01T00:00:00.000Z'
    legacy
      .prepare(
        `INSERT INTO tasks (id, title, status, spec, created_at, updated_at)
         VALUES ('T0', 'legacy', 'in-progress', ?, ?, ?)`,
      )
      .run(LEGACY_SPEC, at, at)
    legacy
      .prepare(
        `INSERT INTO readiness_checks
          (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
         VALUES ('T0', 1, 'legacy drill', ?, '["R1"]', '["none"]', '["pnpm test"]', ?, ?)`,
      )
      .run(LEGACY_SPEC, createHash('sha256').update(LEGACY_SPEC).digest('hex'), at)
    legacy
      .prepare(
        `INSERT INTO reviews
          (ref, task_id, cycle, round, phase, risk, head_sha, diff_hash, changed_paths, oracle, reviewer, fresh_context, summary, verdict, task_spec_hash, task_spec_snapshot, readiness_revision, lines_changed, legacy, created_at, updated_at, closed_at)
         VALUES ('CR1', 'T0', 1, 1, 'verified', 'low', 'head-1', 'diff-1', '["docs/x.md"]', ?, 'reviewer-1', 1, 'ok', 'verified', ?, ?, 1, 1, 0, ?, ?, ?)`,
      )
      .run(
        LEGACY_SPEC,
        createHash('sha256').update(LEGACY_SPEC).digest('hex'),
        LEGACY_SPEC,
        at,
        at,
        at,
      )
    legacy.close()

    const source = openDatabase(dbPath)
    let dump: ReturnType<typeof exportHarness>
    try {
      const requirements = source
        .prepare('SELECT ref, text FROM requirements WHERE ref = ?')
        .get('R1') as { ref: string; text: string } | undefined
      expect(requirements?.text).toContain('Legacy requirement R1')
      const snapshots = source
        .prepare('SELECT req_ref, req_text FROM readiness_requirement_snapshots')
        .all() as { req_ref: string; req_text: string }[]
      expect(snapshots).toEqual([{ req_ref: 'R1', req_text: requirements?.text }])
      dump = exportHarness(source)
      const reviewRow = source
        .prepare("SELECT requirements_hash FROM reviews WHERE ref = 'CR1'")
        .get() as { requirements_hash: string | null }
      expect(reviewRow.requirements_hash).toMatch(/^[a-f0-9]{64}$/)
      const store = createHarnessStore(source, {
        reviewGate: 'enforce',
        readinessGate: 'enforce',
      })
      expect(store.readiness.assess('T0').canStart).toBe(true)
      const reviewBefore = store.reviews.detail('CR1')
      expect(reviewBefore.gate.blockers.some((blocker) => blocker.code === 'review-stale')).toBe(
        false,
      )
      store.requirements.set({ ref: 'R1', text: 'edited legacy requirement text' })
      const reviewAfter = store.reviews.detail('CR1')
      expect(
        reviewAfter.gate.blockers.some(
          (blocker) =>
            blocker.code === 'review-stale' &&
            blocker.message.includes('cited requirement text that changed'),
        ),
      ).toBe(true)
      expect(() => store.reviews.assertCanComplete('T0', 'head-1')).toThrow(
        /cited requirement text that changed/,
      )
      const stale = store.readiness.assess('T0')
      expect(stale.canStart).toBe(false)
      expect(stale.blockers.map((blocker) => blocker.message).join(' ')).toContain(
        'requirement text changed',
      )
      expect(() => store.readiness.assertCanStart('T0')).toThrow(/requirement text changed/)
      expect(() =>
        store.reviews.start({
          taskId: 'T0',
          risk: 'medium',
          freshContext: true,
          reviewer: 'reviewer-1',
          oracle: LEGACY_SPEC,
          changedPaths: ['docs/x.md'],
          linesChanged: 1,
        }),
      ).toThrow(/requires a current readiness drill/)
    } finally {
      source.close()
    }

    const targetDb = openDatabase(join(dir, 'target.db'))
    try {
      expect(() => importHarness(targetDb, dump, 'replace')).not.toThrow()
      const restored = targetDb
        .prepare('SELECT task_id, revision, goal FROM readiness_checks')
        .all() as { task_id: string; revision: number; goal: string }[]
      expect(restored).toEqual([{ task_id: 'T0', revision: 1, goal: 'legacy drill' }])
      const requirement = targetDb
        .prepare('SELECT text FROM requirements WHERE ref = ?')
        .get('R1') as { text: string } | undefined
      expect(requirement?.text).toContain('Legacy requirement R1')
    } finally {
      targetDb.close()
    }
  })
})

async function recordAndFixFinding(
  target: TestHarness,
  ref: string,
  title: string,
  file: string,
  line: number,
): Promise<void> {
  const recorded = (await target.ok('review_record_findings', {
    ref,
    findings: [
      {
        lens: 'correctness',
        title,
        file,
        line,
        claim: `claim ${title}`,
        failureMode: 'input causes wrong outcome',
        evidence: `${file}:${line}`,
        introducedByDiff: true,
        confidence: 0.7,
      },
    ],
  })) as { recorded: { id: number }[] }
  const id = recorded.recorded[0]?.id as number
  await target.ok('review_refute', {
    ref,
    verdicts: [
      {
        findingId: id,
        refuter: 'skeptic-1',
        verdict: 'confirmed',
        reasoning: 'reproduced',
        killStrategy: 'guard input',
        evidence: `${file}:${line}`,
        severity: 'minor',
      },
    ],
  })
  await target.ok('review_resolve', {
    ref,
    resolutions: [
      {
        findingId: id,
        status: 'fixed',
        reason: 'fixed',
        evidence: `${file}:${line + 1}`,
        classScan: 'scanned callers',
      },
    ],
  })
}

async function reachVerificationOnly(target: TestHarness, withHead = 'head-1'): Promise<Review> {
  await target.ok('task_create', { id: 'T0', title: 'cap task', spec: LEGACY_SPEC })
  await drillLegacy(target)
  await target.ok('task_update', { id: 'T0', status: 'in-progress' })
  await target.ok('review_start', {
    taskId: 'T0',
    risk: 'low',
    headSha: withHead,
    oracle: LEGACY_SPEC,
    reviewer: 'r1',
    freshContext: true,
    changedPaths: ['src/x.ts'],
    linesChanged: 10,
    riskJustification: 'test fixture: scoped low-risk review',
  })
  await recordAndFixFinding(target, 'CR1', 'round one defect', 'src/a.ts', 1)
  await target.ok('review_start', {
    taskId: 'T0',
    headSha: 'head-2',
    risk: 'low',
    changedPaths: ['src/x.ts'],
    linesChanged: 10,
    riskJustification: 'test fixture: scoped low-risk review',
  })
  await recordAndFixFinding(target, 'CR1', 'round two defect', 'src/b.ts', 2)
  await target.ok('review_start', {
    taskId: 'T0',
    headSha: 'head-3',
    risk: 'low',
    changedPaths: ['src/x.ts'],
    linesChanged: 10,
    riskJustification: 'test fixture: scoped low-risk review',
  })
  await recordAndFixFinding(target, 'CR1', 'round three defect', 'src/c.ts', 3)
  return (await target.ok('review_start', {
    taskId: 'T0',
    headSha: 'head-4',
    risk: 'low',
    freshContext: true,
    changedPaths: ['src/x.ts'],
    linesChanged: 10,
    riskJustification: 'test fixture: scoped low-risk review',
  })) as Review
}

describe('CR28 fixes', () => {
  it('blocks unknown-scope risk probes and derives critical from supplied lines', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'risk probe', spec: LEGACY_SPEC })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const trivial = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'trivial',
      reviewer: 'r1',
      oracle: LEGACY_SPEC,
    })
    expect(trivial).toContain('unknown')
    const migrationsLow = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'low',
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['migrations/001.sql'],
      linesChanged: 5000,
    })
    expect(migrationsLow).toContain('critical')
    const derived = (await harness.ok('review_start', {
      taskId: 'T0',
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: true,
      linesChanged: 5000,
    })) as Review
    expect(derived.risk).toBe('critical')
  })

  it('enforces readiness requirement across risk tiers and off/warn/enforce modes', async () => {
    for (const [risk, scope] of [
      ['trivial', { changedPaths: ['docs/x.md'], linesChanged: 1, riskJustification: 'docs only' }],
      ['low', { changedPaths: ['docs/x.md'], linesChanged: 1 }],
    ] as const) {
      harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
      await harness.ok('task_create', { id: 'T0', title: 'no req', spec: LEGACY_SPEC })
      harness.db.prepare("UPDATE tasks SET status = 'in-progress' WHERE id = 'T0'").run()
      const review = (await harness.ok('review_start', {
        taskId: 'T0',
        risk,
        reviewer: 'r1',
        oracle: LEGACY_SPEC,
        ...scope,
      })) as Review
      expect(review.risk).toBe(risk)
      const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
      expect(detail.requirements.requiresReadiness).toBe(false)
      expect(detail.requirements.missing.some((item) => item.startsWith('readiness:'))).toBe(false)
      await disposeHarness()
    }

    for (const risk of ['medium', 'high', 'critical'] as const) {
      harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
      await harness.ok('task_create', { id: 'T0', title: 'enforced', spec: LEGACY_SPEC })
      harness.db.prepare("UPDATE tasks SET status = 'in-progress' WHERE id = 'T0'").run()
      const missing = await harness.err('review_start', {
        taskId: 'T0',
        risk,
        reviewer: 'r1',
        ...(risk === 'critical' ? { reviewers: ['r2'] } : {}),
        freshContext: true,
        oracle: LEGACY_SPEC,
        changedPaths: ['docs/x.md'],
        linesChanged: 1,
      })
      expect(missing).toContain('readiness')
      await disposeHarness()
    }

    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'warn' })
    await harness.ok('task_create', { id: 'T0', title: 'warn mode', spec: LEGACY_SPEC })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'medium',
      headSha: 'head-1',
      reviewer: 'r1',
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    let detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.requirements.missing).toContain('readiness:missing')
    await coverageAll(harness, 'CR1', ['correctness', 'tests'])
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      summary: 'warn mode close',
    })) as ReviewDetail
    expect(closed.gate.warnings.some((warning) => warning.code === 'readiness-required')).toBe(true)
    expect(closed.gate.blockers).toEqual([])
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })
    const doctor = (await harness.ok('project_doctor')) as {
      checks: { id: string; counts?: Record<string, number> }[]
    }
    const reviewCheck = doctor.checks.find((entry) => entry.id === 'missing-review-evidence')
    expect(reviewCheck?.counts?.readinessGaps).toBe(1)
    await disposeHarness()

    harness = await createTestHarness({ reviewGate: 'off', readinessGate: 'off' })
    await harness.ok('task_create', { id: 'T0', title: 'off mode', spec: LEGACY_SPEC })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'medium',
      headSha: 'head-1',
      reviewer: 'r1',
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.requirements.missing).toContain('readiness:missing')
    await coverageAll(harness, 'CR1', ['correctness', 'tests'])
    const offClosed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      summary: 'off close',
    })) as ReviewDetail
    expect(offClosed.gate.warnings).toEqual([])
    expect(offClosed.gate.blockers).toEqual([])
  })

  it('requires a decisionRef to exempt a critical review and keeps critical policy on exempt', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'critical exempt', spec: LEGACY_SPEC })
    await drillLegacy(harness)
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['src/auth/login.ts'],
      linesChanged: 50,
    })
    const missing = await harness.err('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'critical non-code exemption',
    })
    expect(missing.startsWith('invalid:')).toBe(true)
    const decision = (await harness.ok('decision_append', {
      title: 'critical exemption',
      body: 'recorded critical exemption reason',
      category: 'process',
    })) as { ref: string }
    harness.db.prepare("UPDATE reviews SET fresh_context = 0 WHERE ref = 'CR1'").run()
    const staleFresh = await harness.err('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'critical non-code exemption',
      decisionRef: decision.ref,
    })
    expect(staleFresh.startsWith('review-policy:')).toBe(true)
    expect(staleFresh).toContain('fresh-context')
    harness.db
      .prepare("UPDATE reviews SET fresh_context = 1, reviewers = '[\"r1\"]' WHERE ref = 'CR1'")
      .run()
    const oneReviewer = await harness.err('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'critical non-code exemption',
      decisionRef: decision.ref,
    })
    expect(oneReviewer.startsWith('review-policy:')).toBe(true)
    expect(oneReviewer).toContain('distinct independent reviewer')
    harness.db.prepare('UPDATE reviews SET reviewers = \'["r1","r2"]\' WHERE ref = \'CR1\'').run()
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'exempt',
      summary: 'critical non-code exemption',
      decisionRef: decision.ref,
    })) as ReviewDetail
    expect(closed.review.decisionRef).toBe(decision.ref)
    expect(closed.review.verdict).toBe('exempt')
    harness.db.prepare("UPDATE reviews SET fresh_context = 0 WHERE ref = 'CR1'").run()
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(
      detail.gate.blockers.some(
        (blocker) => blocker.code === 'review-policy' && blocker.message.includes('fresh-context'),
      ),
    ).toBe(true)
    const blockedDone = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(blockedDone.startsWith('review-policy:')).toBe(true)
  })

  it('blocks tampered critical reviews missing fresh context or reviewers and rejects them on import', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'critical review', spec: LEGACY_SPEC })
    await drillLegacy(harness)
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['src/auth/login.ts'],
      linesChanged: 50,
    })
    await coverageAll(harness, 'CR1', ['correctness', 'tests', 'security', 'data', 'blast-radius'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1' })
    harness.db
      .prepare("UPDATE reviews SET fresh_context = 0, reviewers = '[\"r1\"]' WHERE ref = 'CR1'")
      .run()
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.gate.canComplete).toBe(false)
    expect(
      detail.gate.blockers.some(
        (blocker) =>
          blocker.code === 'review-policy' &&
          (blocker.message.includes('fresh-context') ||
            blocker.message.includes('distinct independent reviewers')),
      ),
    ).toBe(true)
    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(blocked.startsWith('review-policy:')).toBe(true)

    const exported = (await harness.ok('harness_export')) as {
      project: { id: string }
      reviews: Record<string, unknown>[]
    }
    const tampered = structuredClone(exported)
    const row = tampered.reviews.find((entry) => entry.ref === 'CR1') as Record<string, unknown>
    row.fresh_context = 0
    row.reviewers = '["r1"]'
    const target = await createTestHarness()
    try {
      const error = await target.err('harness_import', {
        data: tampered,
        mode: 'replace',
        confirmProjectId: exported.project.id,
      })
      expect(error).toContain('fresh_context')
    } finally {
      await target.dispose()
    }
  })
})

describe('CR29 fixes', () => {
  it('rejects verification-only update-current calls without fresh context', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    const verification = await reachVerificationOnly(harness)
    expect(verification.verificationOnly).toBe(true)
    const bypass = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-4',
      risk: 'low',
      freshContext: false,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    expect(bypass).toContain('verification-only pass requires a fresh-context')
    const updated = (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-4',
      risk: 'low',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })) as Review
    expect(updated.verificationOnly).toBe(true)
    expect(updated.freshContext).toBe(true)
  })

  it('rejects a new cycle that reuses the previous cycle head or diff', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', { id: 'T0', title: 'fresh cycle', spec: LEGACY_SPEC })
    await drillLegacy(harness)
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      diffHash: 'diff-1',
      reviewer: 'r1',
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    await coverageAll(harness, 'CR1', ['correctness'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' })
    await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const sameHead = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      diffHash: 'diff-2',
      reviewer: 'r1',
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    expect(sameHead).toContain('fresh headSha')
    const sameDiff = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-2',
      diffHash: 'diff-1',
      reviewer: 'r1',
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    expect(sameDiff).toContain('fresh diffHash')
    const fresh = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-2',
      diffHash: 'diff-2',
      reviewer: 'r1',
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })) as Review
    expect(fresh.ref).toBe('CR2')
    expect(fresh.cycle).toBe(2)
  })

  it('enforces verification-only fresh context at closure and on import', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await reachVerificationOnly(harness)
    await coverageAll(harness, 'CR1', ['correctness'])
    harness.db.prepare("UPDATE reviews SET fresh_context = 0 WHERE ref = 'CR1'").run()
    const closeBlocked = await harness.err('review_close', { ref: 'CR1', headSha: 'head-4' })
    expect(closeBlocked.startsWith('review-policy:')).toBe(true)
    expect(closeBlocked).toContain('verification-only')
    harness.db.prepare("UPDATE reviews SET fresh_context = 1 WHERE ref = 'CR1'").run()
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-4' })
    harness.db.prepare("UPDATE reviews SET fresh_context = 0 WHERE ref = 'CR1'").run()
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.gate.canComplete).toBe(false)
    expect(
      detail.gate.blockers.some(
        (blocker) =>
          blocker.code === 'review-policy' && blocker.message.includes('verification-only'),
      ),
    ).toBe(true)
    const done = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-4',
    })
    expect(done.startsWith('review-policy:')).toBe(true)

    const exported = (await harness.ok('harness_export')) as {
      project: { id: string }
      reviews: Record<string, unknown>[]
    }
    const tampered = structuredClone(exported)
    const row = tampered.reviews.find((entry) => entry.ref === 'CR1') as Record<string, unknown>
    row.fresh_context = 0
    row.verification_only = 1
    const target = await createTestHarness()
    try {
      const error = await target.err('harness_import', {
        data: tampered,
        mode: 'replace',
        confirmProjectId: exported.project.id,
      })
      expect(error).toContain('verification_only=1 requires fresh_context=1')
    } finally {
      await target.dispose()
    }
  })

  it('blocks another discovery cycle after a verification-only scope reset and round-trips verification state', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await reachVerificationOnly(harness)
    await coverageAll(harness, 'CR1', ['correctness'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-4' })
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [{ ref: 'AC1', text: 'new criterion after verification pass' }],
    })
    const blocked = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-5',
      risk: 'low',
      reviewer: 'r1',
      oracle: LEGACY_SPEC,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    expect(blocked.startsWith('review-round-cap:')).toBe(true)
    expect(blocked).toContain('escalate')
    await harness.ok('task_update', { id: 'T0', spec: `${LEGACY_SPEC}\nAC2: new spec` })
    const blockedSpec = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-5',
      risk: 'low',
      reviewer: 'r1',
      oracle: `${LEGACY_SPEC}\nAC2: new spec`,
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })
    expect(blockedSpec.startsWith('review-round-cap:')).toBe(true)

    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await reachVerificationOnly(harness)
    await coverageAll(harness, 'CR1', ['correctness'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-4' })
    const pathsReset = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-5',
      risk: 'low',
      reviewer: 'r1',
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['src/other.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    expect(pathsReset.startsWith('review-round-cap:')).toBe(true)
    expect(pathsReset).toContain('escalate')

    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await reachVerificationOnly(harness)
    await coverageAll(harness, 'CR1', ['correctness'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-4' })
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-4' })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await drillLegacy(harness)
    const readinessReset = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-5',
      risk: 'low',
      reviewer: 'r1',
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    expect(readinessReset.startsWith('review-round-cap:')).toBe(true)
    expect(readinessReset).toContain('escalate')

    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await reachVerificationOnly(harness)
    await coverageAll(harness, 'CR1', ['correctness'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-4' })
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-4' })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const pathsAfterReopen = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-5',
      risk: 'low',
      reviewer: 'r1',
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['src/other.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    expect(pathsAfterReopen.startsWith('review-round-cap:')).toBe(true)
    expect(pathsAfterReopen).toContain('escalate')

    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await reachVerificationOnly(harness)
    await coverageAll(harness, 'CR1', ['correctness'])
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-4' })
    const exported = (await harness.ok('harness_export')) as { project: { id: string } }
    const target = await createTestHarness()
    try {
      await target.ok('harness_import', {
        data: exported,
        mode: 'replace',
        confirmProjectId: exported.project.id,
      })
      const restored = (await target.ok('review_get', { ref: 'CR1' })) as ReviewDetail
      expect(restored.review.verificationOnly).toBe(true)
      expect(restored.review.round).toBe(4)
      expect(restored.review.verdict).toBe('verified')
      await target.ok('task_update', {
        id: 'T0',
        status: 'done',
        headSha: 'head-4',
      })
    } finally {
      await target.dispose()
    }
  })
})

describe('CR28 fresh-critical import validation', () => {
  let h: TestHarness
  afterEach(async () => {
    await h?.dispose()
  })
  it('rejects tampered dump even when fresh_context stays valid', async () => {
    h = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await h.ok('task_create', { id: 'T0', title: 'critical review', spec: LEGACY_SPEC })
    await drillLegacy(h)
    await h.ok('task_update', { id: 'T0', status: 'in-progress' })
    await h.ok('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: true,
      oracle: LEGACY_SPEC,
      changedPaths: ['src/auth/login.ts'],
      linesChanged: 50,
    })
    const exported = (await h.ok('harness_export')) as {
      project: { id: string }
      reviews: Record<string, unknown>[]
    }
    const tampered = structuredClone(exported)
    const row = tampered.reviews.find((entry) => entry.ref === 'CR1') as Record<string, unknown>
    row.reviewers = '["r1"]'
    const target = await createTestHarness()
    try {
      const error = await target.err('harness_import', {
        data: tampered,
        mode: 'replace',
        confirmProjectId: exported.project.id,
      })
      expect(error).toContain('distinct independent reviewer')
    } finally {
      await target.dispose()
    }
  })
})
