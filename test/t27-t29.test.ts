import { createHash } from 'node:crypto'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import type { ReadinessAssessment, ReadinessRecord } from '../src/repositories/readiness.js'
import type { Review, ReviewDetail } from '../src/repositories/reviews.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
})

afterEach(async () => {
  await harness.dispose()
})

const STRUCTURED_SPEC = 'AC1: GET /health returns 200\nAC2: unknown id returns 404'
const LEGACY_SPEC = 'AC: the behavior is observable'

async function invalidateTask(): Promise<void> {
  await harness.ok('task_create', {
    id: 'T0',
    title: 'health endpoint',
    spec: STRUCTURED_SPEC,
  })
}

async function drillLegacy(
  taskId: string,
  commands: string[] = ['pnpm test'],
  spec: string = LEGACY_SPEC,
): Promise<void> {
  await harness.ok('readiness_set', {
    taskId,
    goal: 'deliver the task',
    acceptance: spec,
    outOfScope: ['none'],
    commands,
  })
}

async function recordRoundActivity(ref: string, roundLens: string): Promise<void> {
  await harness.ok('review_check', {
    ref,
    checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
  })
  await harness.ok('review_coverage', {
    ref,
    coverage: [
      {
        lens: roundLens,
        filesExamined: 'src/x.ts',
        result: 'clean',
        evidence: 'read the changed path',
      },
    ],
  })
}

async function fixOneFinding(
  ref: string,
  title: string,
  file: string,
  line: number,
): Promise<void> {
  const recorded = (await harness.ok('review_record_findings', {
    ref,
    findings: [
      {
        lens: 'correctness',
        title,
        file,
        line,
        claim: `claim for ${title}`,
        failureMode: 'input leads to wrong output',
        evidence: `${file}:${line}`,
        introducedByDiff: true,
        confidence: 0.7,
      },
    ],
  })) as { recorded: { id: number }[] }
  const id = recorded.recorded[0]?.id as number
  await harness.ok('review_refute', {
    ref,
    verdicts: [
      {
        findingId: id,
        refuter: 'skeptic-1',
        verdict: 'confirmed',
        reasoning: 'reproduced the failure',
        killStrategy: 'guard the input edge',
        evidence: `${file}:${line}`,
        severity: 'major',
      },
    ],
  })
  await harness.ok('review_resolve', {
    ref,
    resolutions: [
      {
        findingId: id,
        status: 'fixed',
        reason: 'fixed the class of defect',
        evidence: `${file}:${line + 1}`,
        classScan: 'scanned callers for the same pattern',
      },
    ],
  })
}

describe('T27 requirement registry, structured criteria and criterion verification', () => {
  it('stores requirements with stable refs and validates readiness serves against them', async () => {
    await invalidateTask()
    const first = await harness.ok('requirement_set', {
      ref: 'R1',
      text: 'the load balancer polls /health',
    })
    expect(first).toMatchObject({ ref: 'R1', text: 'the load balancer polls /health' })
    const second = (await harness.ok('requirement_set', {
      text: 'the load balancer polls /health every 5s',
    })) as { ref: string }
    expect(second.ref).toBe('R2')
    const updated = (await harness.ok('requirement_set', {
      ref: 'r1',
      text: 'the load balancer polls /health',
    })) as { ref: string; text: string }
    expect(updated.ref).toBe('R1')
    const listed = (await harness.ok('requirement_list')) as {
      requirements: { ref: string; text: string }[]
    }
    expect(listed.requirements.map((entry) => entry.ref)).toEqual(['R1', 'R2'])
    expect(await harness.err('requirement_set', { ref: 'R01', text: 'bad ref' })).toContain(
      'non-canonical',
    )

    const unregistered = await harness.err('readiness_set', {
      taskId: 'T0',
      goal: 'g',
      acceptance: 'AC1: GET /health returns 200',
      serves: ['R9'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    expect(unregistered).toBe('not-found: requirement "R9" does not exist')
  })

  it('uses structured criteria IDs for readiness and keeps legacy quote fallback for other tasks', async () => {
    await invalidateTask()
    await harness.ok('requirement_set', { ref: 'R1', text: 'health endpoint requirement' })
    const set = (await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [
        { ref: 'AC1', text: 'GET /health returns 200' },
        { ref: 'AC2', text: 'unknown id returns 404' },
      ],
    })) as { criteria: { ref: string; text: string }[]; criteriaHash: string }
    expect(set.criteria.map((criterion) => criterion.ref)).toEqual(['AC1', 'AC2'])
    expect(set.criteriaHash).toMatch(/^[a-f0-9]{64}$/)
    const fetched = (await harness.ok('criteria_get', { taskId: 'T0' })) as {
      criteria: { ref: string; text: string }[]
    }
    expect(fetched.criteria).toHaveLength(2)

    const missing = await harness.err('readiness_set', {
      taskId: 'T0',
      goal: 'g',
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    expect(missing).toContain('structured criteria')

    const record = (await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1'],
      serves: ['R1', 'AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })) as { record: ReadinessRecord }
    expect(record.record.criteria).toEqual(['AC1'])
    expect(record.record.criteriaHash).toBe(set.criteriaHash)
    expect(record.record.requirementsHash).toMatch(/^[a-f0-9]{64}$/)

    const unknownCriterion = await harness.err('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC9'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    expect(unknownCriterion).toBe('not-found: criterion "AC9" does not exist on task "T0"')

    await harness.ok('task_create', { id: 'T1', title: 'legacy task', spec: LEGACY_SPEC })
    const legacyCriteria = await harness.err('readiness_set', {
      taskId: 'T1',
      goal: 'g',
      acceptance: 'AC: the behavior is observable',
      criteria: ['AC1'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    expect(legacyCriteria).toContain('no structured criteria')
    const legacyRecord = (await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'legacy',
      acceptance: 'AC: the behavior is observable',
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })) as { record: ReadinessRecord }
    expect(legacyRecord.record.criteria).toBeNull()
    expect(legacyRecord.record.criteriaHash).toBeNull()

    const structuredUnknown = await harness.err('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1'],
      serves: ['AC9'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    expect(structuredUnknown).toBe('not-found: criterion "AC9" does not exist on task "T0"')
  })

  it('stales readiness when criteria or cited requirement text is edited and revokes verified reviews', async () => {
    await invalidateTask()
    await harness.ok('requirement_set', { ref: 'R1', text: 'health endpoint requirement' })
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [
        { ref: 'AC1', text: 'GET /health returns 200' },
        { ref: 'AC2', text: 'unknown id returns 404' },
      ],
    })
    const drill = (await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1', 'AC2'],
      serves: ['R1', 'AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })) as { record: ReadinessRecord }
    expect(drill.record.serves).toEqual(['R1', 'AC1'])
    let assessment = (await harness.ok('readiness_get', { taskId: 'T0' })) as ReadinessAssessment
    expect(assessment.canStart).toBe(true)

    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [
        { ref: 'AC1', text: 'GET /health returns 200 ok' },
        { ref: 'AC2', text: 'unknown id returns 404' },
      ],
    })
    assessment = (await harness.ok('readiness_get', { taskId: 'T0' })) as ReadinessAssessment
    expect(assessment.canStart).toBe(false)
    expect(assessment.blockers.some((blocker) => blocker.code === 'readiness-stale')).toBe(true)
    expect(assessment.blockers.map((blocker) => blocker.message).join(' ')).toContain('criteria')

    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1', 'AC2'],
      serves: ['R1', 'AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    await harness.ok('requirement_set', { ref: 'R1', text: 'health endpoint requirement changed' })
    assessment = (await harness.ok('readiness_get', { taskId: 'T0' })) as ReadinessAssessment
    expect(assessment.canStart).toBe(false)
    expect(assessment.blockers.map((blocker) => blocker.message).join(' ')).toContain(
      'requirement text changed',
    )

    await harness.ok('requirement_set', { ref: 'R1', text: 'health endpoint requirement' })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1', 'AC2'],
      serves: ['R1', 'AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      oracle: STRUCTURED_SPEC,
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await recordRoundActivity('CR1', 'correctness')
    await harness.ok('review_verify_criteria', {
      ref: 'CR1',
      criteria: [
        { criterionRef: 'AC1', status: 'verified', evidence: 'test passed' },
        { criterionRef: 'AC2', status: 'verified', evidence: '404 verified' },
      ],
    })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')

    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [
        { ref: 'AC1', text: 'GET /health returns 200 with body' },
        { ref: 'AC2', text: 'unknown id returns 404' },
      ],
    })
    const revoked = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(revoked.review.revokedAt).not.toBeNull()
    expect(revoked.review.revokedReason).toContain('criteria')
    const blocked = await harness.err('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
    })
    expect(blocked).toContain('review')
  })

  it('reports criterion verification and blocks strict completion for unverified criteria unless a decision exception exists', async () => {
    await invalidateTask()
    await harness.ok('requirement_set', { ref: 'R1', text: 'health endpoint requirement' })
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
      serves: ['R1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      oracle: STRUCTURED_SPEC,
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await recordRoundActivity('CR1', 'correctness')
    let detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.criteria.required).toEqual(['AC1', 'AC2'])
    expect(detail.criteria.unverified).toEqual(['AC1', 'AC2'])
    expect(detail.requirements.missing).toContain('criterion:AC1')

    const unverifiedClose = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(unverifiedClose.startsWith('review-criteria:')).toBe(true)

    await harness.ok('review_verify_criteria', {
      ref: 'CR1',
      criteria: [{ criterionRef: 'AC1', status: 'verified', evidence: '200 test passed' }],
    })
    detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.criteria.verified).toEqual(['AC1'])
    expect(detail.criteria.unverified).toEqual(['AC2'])
    const stillBlocked = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(stillBlocked).toContain('AC2')

    const decision = (await harness.ok('decision_append', {
      title: 'accept unverified 404 criterion',
      body: 'criterion AC2 is verified manually outside the suite for this release',
    })) as { ref: string }
    const recorded = (await harness.ok('review_verify_criteria', {
      ref: 'CR1',
      criteria: [
        {
          criterionRef: 'AC2',
          status: 'unverified',
          evidence: 'manual check pending',
          decisionRef: decision.ref,
        },
      ],
    })) as { criteria: { exceptions: { criterionRef: string; decisionRef: string }[] } }
    expect(recorded.criteria.exceptions).toEqual([
      { criterionRef: 'AC2', decisionRef: decision.ref },
    ])
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.gate.blockers).toEqual([])
    expect(closed.criteria.exceptions).toEqual([{ criterionRef: 'AC2', decisionRef: decision.ref }])
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-1' })
  })

  it('warns instead of blocking unverified criteria when gates are not strict', async () => {
    await harness.dispose()
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'warn' })
    await invalidateTask()
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [{ ref: 'AC1', text: 'GET /health returns 200' }],
    })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      oracle: STRUCTURED_SPEC,
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await recordRoundActivity('CR1', 'correctness')
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.gate.warnings.some((warning) => warning.code === 'review-criteria')).toBe(true)
    expect(closed.gate.blockers).toEqual([])
  })

  it('backfills deterministic requirements and criteria on migration and leaves ambiguity legacy', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'mcp-project-memory-t27-'))
    const dbPath = join(dir, 'harness.db')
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
        `INSERT INTO plan_sections (id, title, content, position, updated_at)
         VALUES ('requirements', 'Requirements', ?, 1, ?)`,
      )
      .run(
        '| R1 | Load balancer polls health | T0 |\nR2: Deterministic inline requirement\nR3: First claim\nR3: Second conflicting claim',
        at,
      )
    const insertTask = legacy.prepare(
      `INSERT INTO tasks (id, title, status, spec, created_at, updated_at)
       VALUES (?, ?, 'in-progress', ?, ?, ?)`,
    )
    insertTask.run('T0', 'structured', STRUCTURED_SPEC, at, at)
    insertTask.run('T1', 'ambiguous', 'AC1: first text\nAC1: second text', at, at)
    insertTask.run('T2', 'legacy', LEGACY_SPEC, at, at)
    legacy
      .prepare(
        `INSERT INTO readiness_checks
          (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
         VALUES ('T0', 1, 'legacy drill', ?, '["R1"]', '["none"]', '["pnpm test"]', ?, ?)`,
      )
      .run(
        'AC1: GET /health returns 200',
        createHash('sha256').update(STRUCTURED_SPEC).digest('hex'),
        at,
      )
    legacy.close()

    const upgraded = openDatabase(dbPath)
    try {
      const requirements = upgraded
        .prepare('SELECT ref, text FROM requirements ORDER BY ref')
        .all() as { ref: string; text: string }[]
      expect(requirements).toEqual([
        { ref: 'R1', text: 'Load balancer polls health' },
        { ref: 'R2', text: 'Deterministic inline requirement' },
      ])
      const criteria = upgraded
        .prepare('SELECT task_id, ref, text FROM task_criteria ORDER BY task_id, position')
        .all() as { task_id: string; ref: string; text: string }[]
      expect(criteria).toEqual([
        { task_id: 'T0', ref: 'AC1', text: 'GET /health returns 200' },
        { task_id: 'T0', ref: 'AC2', text: 'unknown id returns 404' },
      ])
      const hashes = upgraded.prepare('SELECT id, criteria_hash FROM tasks ORDER BY id').all() as {
        id: string
        criteria_hash: string
      }[]
      expect(hashes[0]?.criteria_hash).toMatch(/^[a-f0-9]{64}$/)
      expect(hashes[1]?.criteria_hash).toBe('')
      expect(hashes[2]?.criteria_hash).toBe('')
      const drill = upgraded
        .prepare('SELECT criteria, criteria_hash, requirements_hash FROM readiness_checks')
        .get() as {
        criteria: string | null
        criteria_hash: string | null
        requirements_hash: string | null
      }
      expect(drill).toEqual({ criteria: null, criteria_hash: null, requirements_hash: null })
      upgraded
        .prepare(
          `INSERT INTO reviews (ref, task_id, round, phase, risk, head_sha, changed_paths, oracle, fresh_context, summary, verdict, legacy, created_at, updated_at, closed_at)
           VALUES ('CR1', 'T0', 1, 'verified', 'critical', 'h', '[]', 'o', 1, 's', 'verified', 1, ?, ?, ?)`,
        )
        .run(at, at, at)
      upgraded
        .prepare(
          `INSERT INTO reviews (ref, task_id, round, phase, risk, head_sha, changed_paths, oracle, fresh_context, summary, verdict, legacy, created_at, updated_at, closed_at)
           VALUES ('CR2', 'T2', 1, 'verified', 'trivial', 'h', '[]', 'o', 1, 's', 'verified', 1, ?, ?, ?)`,
        )
        .run(at, at, at)
    } finally {
      upgraded.close()
    }
  })
})

describe('T28 risk-tier matrix and portability', () => {
  it('records trivial reviews with a self-review summary and no lens requirement', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'docs tweak', spec: LEGACY_SPEC })
    await drillLegacy('T0', ['pnpm lint'])
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'trivial',
      headSha: 'head-1',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      changedPaths: ['docs/readme.md'],
      linesChanged: 5,
      riskJustification: 'docs-only wording review',
    })
    const detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.requirements.lenses).toEqual([])
    expect(detail.requirements.checksRequired).toBe(true)
    expect(detail.requirements.selfReviewSummary).toBe(true)
    expect(detail.requirements.missing).toContain('summary')
    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [{ name: 'lint', command: 'pnpm lint', exitCode: 0 }],
    })
    const missingSummary = await harness.err('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })
    expect(missingSummary).toContain('self-review summary')
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      summary: 'docs-only wording change reviewed by the author after lint passed',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
    expect(closed.review.risk).toBe('trivial')
  })

  it('requires two distinct reviewers, all critical lenses and exposes missing evidence', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'critical change', spec: LEGACY_SPEC })
    await drillLegacy('T0')
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const single = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['src/auth/login.ts'],
    })
    expect(single).toContain('2 independent reviewers')
    const duplicate = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      reviewers: ['r1'],
      freshContext: true,
      changedPaths: ['src/auth/login.ts'],
    })
    expect(duplicate).toContain('distinct independent reviewers')
    const noFresh = await harness.err('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: false,
      changedPaths: ['src/auth/login.ts'],
    })
    expect(noFresh).toContain('fresh-context')
    const review = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'critical',
      headSha: 'head-1',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: true,
      changedPaths: ['src/auth/login.ts'],
    })) as Review
    expect(review.reviewers).toEqual(['r1', 'r2'])
    expect(review.risk).toBe('critical')
    let detail = (await harness.ok('review_get', { ref: 'CR1' })) as ReviewDetail
    expect(detail.requirements.lenses).toEqual([
      'correctness',
      'tests',
      'security',
      'data',
      'blast-radius',
    ])
    expect(detail.requirements.missing).toEqual(
      expect.arrayContaining([
        'lens:correctness',
        'lens:tests',
        'lens:security',
        'lens:data',
        'lens:blast-radius',
        'checks',
      ]),
    )
    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
    })
    for (const lens of ['correctness', 'tests', 'security', 'data']) {
      await harness.ok('review_coverage', {
        ref: 'CR1',
        coverage: [
          {
            lens,
            filesExamined: 'src/auth/login.ts',
            result: 'clean',
            evidence: `examined ${lens}`,
          },
        ],
      })
    }
    const blocked = await harness.err('review_close', { ref: 'CR1', headSha: 'head-1' })
    expect(blocked.startsWith('review-lens-missing:')).toBe(true)
    expect(blocked).toContain('blast-radius')
    await harness.ok('review_coverage', {
      ref: 'CR1',
      coverage: [
        {
          lens: 'blast-radius',
          filesExamined: 'src/auth/login.ts',
          result: 'clean',
          evidence: 'examined callers',
        },
      ],
    })
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
    detail = closed
    expect(detail.requirements.missing).toEqual([])
  })

  it('round-trips risk tiers, requirements, criteria and criterion verification through export/import', async () => {
    await invalidateTask()
    await harness.ok('requirement_set', { ref: 'R1', text: 'health endpoint requirement' })
    await harness.ok('criteria_set', {
      taskId: 'T0',
      criteria: [{ ref: 'AC1', text: 'GET /health returns 200' }],
    })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      criteria: ['AC1'],
      serves: ['R1', 'AC1'],
      outOfScope: ['metrics'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      oracle: STRUCTURED_SPEC,
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await recordRoundActivity('CR1', 'correctness')
    await harness.ok('review_verify_criteria', {
      ref: 'CR1',
      criteria: [{ criterionRef: 'AC1', status: 'verified', evidence: 'test passed' }],
    })
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1' })
    await harness.ok('task_create', { id: 'T1', title: 'critical task', spec: LEGACY_SPEC })
    await drillLegacy('T1')
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T1',
      risk: 'critical',
      headSha: 'head-2',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      reviewers: ['r2'],
      freshContext: true,
      changedPaths: ['src/auth/login.ts'],
    })
    await harness.ok('task_create', { id: 'T2', title: 'trivial task', spec: LEGACY_SPEC })
    await drillLegacy('T2')
    await harness.ok('task_update', { id: 'T2', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T2',
      risk: 'trivial',
      headSha: 'head-3',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      changedPaths: ['docs/readme.md'],
      linesChanged: 2,
      riskJustification: 'docs-only wording review',
    })
    const exported = await harness.ok('harness_export')
    const target = await createTestHarness()
    try {
      await target.ok('harness_import', {
        data: exported,
        mode: 'replace',
        confirmProjectId: (exported as { project: { id: string } }).project.id,
      })
      const requirements = (await target.ok('requirement_list')) as {
        requirements: { ref: string; text: string }[]
      }
      expect(requirements.requirements).toMatchObject([
        { ref: 'R1', text: 'health endpoint requirement' },
      ])
      const criteria = (await target.ok('criteria_get', { taskId: 'T0' })) as {
        criteria: { ref: string; text: string }[]
      }
      expect(criteria.criteria).toEqual([{ ref: 'AC1', text: 'GET /health returns 200' }])
      const detail = (await target.ok('review_get', { ref: 'CR1' })) as ReviewDetail
      expect(detail.criteria.verified).toEqual(['AC1'])
      const critical = (await target.ok('review_get', { ref: 'CR2' })) as ReviewDetail
      expect(critical.review.risk).toBe('critical')
      expect(critical.review.reviewers).toEqual(['r1', 'r2'])
      const trivial = (await target.ok('review_get', { ref: 'CR3' })) as ReviewDetail
      expect(trivial.review.risk).toBe('trivial')
    } finally {
      await target.dispose()
    }
  })
})

describe('T29 one verification-only pass after round 3', () => {
  async function reachRoundFour(): Promise<Review> {
    await harness.ok('task_create', { id: 'T0', title: 'cap task', spec: LEGACY_SPEC })
    await drillLegacy('T0')
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      oracle: LEGACY_SPEC,
      reviewer: 'r1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await fixOneFinding('CR1', 'round one defect', 'src/a.ts', 1)
    await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-2',
      risk: 'low',
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'same scoped low-risk review',
    })
    await fixOneFinding('CR1', 'round two defect', 'src/b.ts', 2)
    await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-3',
      risk: 'low',
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'same scoped low-risk review',
    })
    await fixOneFinding('CR1', 'round three defect', 'src/c.ts', 3)
    const sameRound = await harness.err('review_close', { ref: 'CR1', headSha: 'head-3' })
    expect(sameRound).toContain('fixes recorded in round 3')
    const noFresh = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-4',
      risk: 'low',
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'same scoped low-risk review',
    })
    expect(noFresh).toContain('verification-only pass requires a fresh-context')
    return (await harness.ok('review_start', {
      taskId: 'T0',
      headSha: 'head-4',
      risk: 'low',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'same scoped low-risk review',
    })) as Review
  }

  it('replays round-three fixes through one fresh verification-only round that can close the review', async () => {
    const verification = await reachRoundFour()
    expect(verification.round).toBe(4)
    expect(verification.verificationOnly).toBe(true)
    expect(verification.freshContext).toBe(true)
    await recordRoundActivity('CR1', 'correctness')
    const closed = (await harness.ok('review_close', {
      ref: 'CR1',
      headSha: 'head-4',
    })) as ReviewDetail
    expect(closed.review.verdict).toBe('verified')
    expect(closed.review.round).toBe(4)
    expect(closed.review.verificationOnly).toBe(true)
    await harness.ok('task_update', { id: 'T0', status: 'done', headSha: 'head-4' })
    const further = await harness.err('review_start', { taskId: 'T0' })
    expect(further).toContain('reopen')
  })

  it('rejects a new defect or further fix in the verification pass and requires escalation', async () => {
    await reachRoundFour()
    const newDefect = await harness.err('review_record_findings', {
      ref: 'CR1',
      findings: [
        {
          lens: 'correctness',
          title: 'new material defect found during verification',
          file: 'src/d.ts',
          line: 4,
          claim: 'claim',
          failureMode: 'failure',
          evidence: 'src/d.ts:4',
          introducedByDiff: true,
          confidence: 0.8,
        },
      ],
    })
    expect(newDefect).toContain('verification-only')
    expect(newDefect).toContain('escalation or splitting')
    const findingRow = harness.db
      .prepare('SELECT id FROM review_findings WHERE review_ref = ? ORDER BY id LIMIT 1')
      .get('CR1') as { id: number }
    const secondFix = await harness.err('review_resolve', {
      ref: 'CR1',
      resolutions: [
        {
          findingId: findingRow.id,
          status: 'fixed',
          reason: 'second fix attempt in verification pass',
          evidence: 'src/d.ts:5',
          classScan: 'scanned',
        },
      ],
    })
    expect(secondFix).toContain('verification-only')
    expect(secondFix).toContain('escalate or split')
    const escalated = (await harness.ok('review_close', {
      ref: 'CR1',
      verdict: 'escalated',
      summary: 'new material defect found during the verification-only pass; split the task',
    })) as ReviewDetail
    expect(escalated.review.phase).toBe('escalated')
    expect(escalated.review.verdict).toBe('escalated')
    const blocked = await harness.err('review_start', { taskId: 'T0' })
    expect(blocked).toContain('escalated')
  })

  it('rejects a second verification pass after the verification-only round is used', async () => {
    await reachRoundFour()
    await recordRoundActivity('CR1', 'correctness')
    const earlierFix = harness.db
      .prepare('SELECT id FROM review_findings WHERE review_ref = ? ORDER BY id LIMIT 1')
      .get('CR1') as { id: number }
    harness.db
      .prepare(
        `UPDATE review_findings SET status = 'fixed', fixed_round = 4, updated_at = ? WHERE id = ?`,
      )
      .run(new Date().toISOString(), earlierFix.id)
    const secondPass = await harness.err('review_start', {
      taskId: 'T0',
      headSha: 'head-5',
      freshContext: true,
    })
    expect(secondPass.startsWith('review-round-cap:')).toBe(true)
    expect(secondPass).toContain('verification-only')
  })
})
