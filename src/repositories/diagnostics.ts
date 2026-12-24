import type { DatabaseSync } from 'node:sqlite'
import type { GateMode, ReviewGateMode } from '../config.js'
import { SERVER_VERSION } from '../config.js'
import { openDatabaseReadOnly } from '../db/database.js'
import { currentSchemaVersion } from '../db/migrations.js'
import type { ProfileName } from '../profiles.js'
import { createHarnessStore, type HarnessStore } from '../store.js'
import { taskNumberFromId } from '../util.js'
import { type AttentionReport, buildAttention, STALE_HANDOFF_DAYS } from './attention.js'
import { type DriftReport, detectDrift } from './drift.js'
import { getProjectIdentity, type ProjectIdentity } from './project.js'
import {
  DUMP_FORMAT,
  DUMP_TABLES,
  type DumpIssue,
  diagnoseDumpIssues,
  exportHarness,
  type HarnessDumpInput,
} from './transfer.js'

export const PROJECT_DOCTOR_CATALOG = [
  'broken-references',
  'graph-cycles',
  'dependency-cycles',
  'duplicate-identities',
  'missing-review-evidence',
  'missing-readiness-evidence',
  'expired-claims',
  'knowledge-conflicts',
  'stale-handoffs',
  'session-drift',
  'fts-mismatch',
  'dump-compatibility',
  'effective-policy',
] as const

export type DoctorStatus = 'ok' | 'warn' | 'error'

export type DoctorCheck = {
  id: string
  code: string
  status: DoctorStatus
  count: number
  counts: Record<string, number>
  examples: Record<string, unknown>[]
  message: string
  action: string | null
}

export type DoctorReport = {
  operation: 'project_doctor'
  readOnly: true
  healthy: boolean
  blockers: number
  warnings: number
  versions: { server: string; schema: number }
  profile: ProfileName
  policy: { reviewGate: ReviewGateMode; readinessGate: GateMode }
  project: ProjectIdentity
  catalog: readonly string[]
  checks: DoctorCheck[]
  drift: DriftReport
}

export type DoctorOptions = {
  dump?: unknown
  metadata?: unknown
  profile?: ProfileName
}

const EXAMPLE_LIMIT = 5

export function projectDoctor(store: HarnessStore, options: DoctorOptions = {}): DoctorReport {
  const db = store.db
  const policy = { reviewGate: store.reviewGate, readinessGate: store.readinessGate }
  const project = getProjectIdentity(db)
  const dump = exportHarness(db)
  const issues = diagnoseDumpIssues(dump)
  const drift = doctorDrift(store, options.metadata)
  const attention = buildAttention(store)
  const checks: DoctorCheck[] = [
    brokenReferencesCheck(issues),
    graphCyclesCheck(db, issues),
    dependencyCyclesCheck(issues),
    duplicateIdentitiesCheck(db, dump, issues),
    reviewEvidenceCheck(store),
    readinessEvidenceCheck(store),
    expiredClaimsCheck(attention),
    knowledgeConflictsCheck(attention),
    staleHandoffsCheck(attention),
    sessionDriftCheck(drift),
    ftsMismatchCheck(db),
    dumpCompatibilityCheck(dump, options.dump),
    effectivePolicyCheck(policy, project, options.profile ?? store.profile),
  ]
  const blockers = checks.filter((check) => check.status === 'error').length
  const warnings = checks.filter((check) => check.status === 'warn').length
  return {
    operation: 'project_doctor',
    readOnly: true,
    healthy: blockers === 0 && warnings === 0,
    blockers,
    warnings,
    versions: { server: SERVER_VERSION, schema: currentSchemaVersion() },
    profile: options.profile ?? store.profile,
    policy,
    project,
    catalog: PROJECT_DOCTOR_CATALOG,
    checks,
    drift,
  }
}

export function diagnoseDatabaseFile(
  path: string,
  options: DoctorOptions & {
    reviewGate?: ReviewGateMode
    readinessGate?: GateMode
    profile?: ProfileName
  } = {},
): DoctorReport {
  const db = openDatabaseReadOnly(path)
  try {
    const applied = db
      .prepare('SELECT COALESCE(MAX(id), 0) AS version FROM schema_migrations')
      .get() as { version: number }
    if (applied.version !== currentSchemaVersion()) {
      const policy = {
        reviewGate: options.reviewGate ?? 'enforce',
        readinessGate: options.readinessGate ?? 'warn',
      }
      const project = getProjectIdentitySafe(db)
      const checks: DoctorCheck[] = [
        {
          id: 'effective-policy',
          code: 'schema-version-mismatch',
          status: 'error',
          count: 1,
          counts: { applied: applied.version, supported: currentSchemaVersion() },
          examples: [{ applied: applied.version, supported: currentSchemaVersion() }],
          message: `store schema version ${applied.version} is not the supported version ${currentSchemaVersion()}; open it read-write with the matching server to upgrade after taking a backup`,
          action:
            'Back up the store, then open it with the current server to run migrations before running diagnostics.',
        },
      ]
      return {
        operation: 'project_doctor',
        readOnly: true,
        healthy: false,
        blockers: 1,
        warnings: 0,
        versions: { server: SERVER_VERSION, schema: applied.version },
        profile: options.profile ?? 'all',
        policy,
        project,
        catalog: PROJECT_DOCTOR_CATALOG,
        checks,
        drift: detectDrift(undefined, {}),
      }
    }
    const store = createHarnessStore(db, {
      reviewGate: options.reviewGate ?? 'enforce',
      readinessGate: options.readinessGate ?? 'warn',
      profile: options.profile ?? 'all',
    })
    return projectDoctor(store, options)
  } finally {
    db.close()
  }
}

function getProjectIdentitySafe(db: DatabaseSync): ProjectIdentity {
  try {
    return getProjectIdentity(db)
  } catch {
    return { id: 'unknown', name: 'unknown', createdAt: '1970-01-01T00:00:00.000Z' }
  }
}

function makeCheck(
  id: (typeof PROJECT_DOCTOR_CATALOG)[number],
  status: DoctorStatus,
  code: string,
  count: number,
  counts: Record<string, number>,
  examples: Record<string, unknown>[],
  message: string,
  action: string | null,
): DoctorCheck {
  return {
    id,
    code,
    status,
    count,
    counts,
    examples: examples.slice(0, EXAMPLE_LIMIT),
    message,
    action,
  }
}

function issueCode(reason: string): string {
  if (/duplicate/i.test(reason)) return 'duplicate-reference'
  if (/cycle/i.test(reason)) return 'cycle'
  if (/missing|does not exist/i.test(reason)) return 'dangling-reference'
  if (/malformed|ambiguous/i.test(reason)) return 'malformed-reference'
  return 'invalid-reference'
}

function brokenReferencesCheck(issues: DumpIssue[]): DoctorCheck {
  const broken = issues.filter(
    (issue) => !/cycle/i.test(issue.reason) && !/duplicate/i.test(issue.reason),
  )
  const codes: Record<string, number> = {}
  for (const issue of broken) {
    const code = issueCode(issue.reason)
    codes[code] = (codes[code] ?? 0) + 1
  }
  return makeCheck(
    'broken-references',
    broken.length > 0 ? 'error' : 'ok',
    broken.length > 0 ? 'broken-reference' : 'ok',
    broken.length,
    { ...codes, total: broken.length },
    broken.map((issue) => ({
      table: issue.table,
      row: issue.index,
      code: issueCode(issue.reason),
    })),
    broken.length === 0
      ? 'all historical references resolve against active, archived or tombstoned rows'
      : `${broken.length} broken or invalid historical reference(s) found`,
    broken.length === 0
      ? null
      : 'Restore the missing referenced row or repair the dump after previewing it with harness_import; never guess ambiguous references.',
  )
}

function graphCyclesCheck(db: DatabaseSync, issues: DumpIssue[]): DoctorCheck {
  const supersession = issues.filter(
    (issue) =>
      (issue.table === 'facts' || issue.table === 'decisions' || issue.table === 'fact_events') &&
      /supersedes cycle/i.test(issue.reason),
  )
  const linkCycles = findLinkCycles(db)
  const count = supersession.length + linkCycles.length
  const status: DoctorStatus =
    supersession.length > 0 ? 'error' : linkCycles.length > 0 ? 'warn' : 'ok'
  return makeCheck(
    'graph-cycles',
    status,
    status === 'ok' ? 'ok' : status === 'error' ? 'supersession-cycle' : 'graph-cycle',
    count,
    { supersession: supersession.length, links: linkCycles.length },
    [
      ...supersession.map((issue) => ({
        table: issue.table,
        row: issue.index,
        code: 'supersession-cycle',
      })),
      ...linkCycles.map((cycle, index) => ({
        cycle: index + 1,
        code: 'link-cycle',
        sample: cycle.slice(0, 4),
      })),
    ],
    status === 'ok'
      ? 'no supersession or directed graph-link cycles detected'
      : `${supersession.length} supersession cycle row(s) and ${linkCycles.length} directed link cycle(s) detected`,
    status === 'ok'
      ? null
      : status === 'error'
        ? 'Break the supersession cycle so a decision/fact cannot supersede itself directly or transitively; restore a valid backup if needed.'
        : 'Review the cyclic links; traversal tolerates cycles, but prefer explicit acyclic relations or alias entities.',
  )
}

function dependencyCyclesCheck(issues: DumpIssue[]): DoctorCheck {
  const cycles = issues.filter(
    (issue) => issue.table === 'task_deps' && /cycle/i.test(issue.reason),
  )
  return makeCheck(
    'dependency-cycles',
    cycles.length > 0 ? 'error' : 'ok',
    cycles.length > 0 ? 'dependency-cycle' : 'ok',
    cycles.length,
    { rows: cycles.length },
    cycles.map((issue) => ({ table: 'task_deps', row: issue.index, code: 'dependency-cycle' })),
    cycles.length === 0
      ? 'task dependency graph is acyclic'
      : `${cycles.length} task dependency row(s) participate in a cycle`,
    cycles.length === 0
      ? null
      : 'Remove one dependency edge per cycle with task_set_deps or restore a compatible backup.',
  )
}

function duplicateIdentitiesCheck(
  _db: DatabaseSync,
  dump: HarnessDumpInput,
  issues: DumpIssue[],
): DoctorCheck {
  const duplicates = issues.filter((issue) => /duplicate/i.test(issue.reason))
  const anomalies = dump.task_id_anomalies
  const numericGroups = new Map<number, Set<string>>()
  const observe = (id: unknown): void => {
    if (typeof id !== 'string') return
    const number = taskNumberFromId(id)
    if (number === null) return
    const group = numericGroups.get(number) ?? new Set<string>()
    group.add(id)
    numericGroups.set(number, group)
  }
  for (const row of dump.tasks) observe(row.id)
  for (const row of dump.task_tombstones) observe(row.id)
  const collisions = [...numericGroups.entries()]
    .filter(([, ids]) => ids.size > 1)
    .map(([number, ids]) => ({ number, ids: [...ids].sort() }))
    .sort((left, right) => left.number - right.number)
  const allocator = dump.task_allocator[0]?.last_number
  const highest = [...numericGroups.keys()].reduce((max, value) => Math.max(max, value), -1)
  const allocatorBehind =
    typeof allocator === 'number' && Number.isSafeInteger(allocator) && allocator < highest
  const blocking = duplicates.length + collisions.length + (allocatorBehind ? 1 : 0)
  const status: DoctorStatus = blocking > 0 ? 'error' : anomalies.length > 0 ? 'warn' : 'ok'
  const examples: Record<string, unknown>[] = [
    ...duplicates.map((issue) => ({
      table: issue.table,
      row: issue.index,
      code: 'duplicate-identity',
    })),
    ...collisions.map((collision) => ({
      code: 'numeric-task-collision',
      number: collision.number,
      ids: collision.ids,
    })),
    ...(allocatorBehind
      ? [{ code: 'allocator-behind', lastNumber: allocator, highestNumber: highest }]
      : []),
    ...anomalies.map((row) => ({
      code: 'recorded-anomaly',
      taskId: row.task_id,
      source: row.source,
    })),
  ]
  return makeCheck(
    'duplicate-identities',
    status,
    status === 'ok' ? 'ok' : blocking > 0 ? 'duplicate-identity' : 'historical-anomaly',
    duplicates.length + collisions.length + (allocatorBehind ? 1 : 0) + anomalies.length,
    {
      duplicateRows: duplicates.length,
      numericCollisions: collisions.length,
      allocatorBehind: allocatorBehind ? 1 : 0,
      anomalies: anomalies.length,
    },
    examples,
    status === 'ok'
      ? 'no duplicate identities or unresolved anomalies detected'
      : `${duplicates.length} duplicate row(s), ${collisions.length} numeric identity collision(s), allocatorBehind=${allocatorBehind ? 1 : 0}, ${anomalies.length} recorded historical anomaly row(s)`,
    status === 'ok'
      ? null
      : status === 'error'
        ? 'Resolve duplicate identities and advance task_allocator above every reserved task number; restore a valid backup if the dump cannot be repaired.'
        : 'Review recorded historical anomalies (task_id_anomalies); they are preserved without guessing and do not block by themselves.',
  )
}

function reviewEvidenceCheck(store: HarnessStore): DoctorCheck {
  let summary: ReturnType<HarnessStore['reviews']['summary']>
  let health: ReturnType<HarnessStore['reviews']['health']>
  try {
    summary = store.reviews.summary()
    health = store.reviews.health()
  } catch {
    return makeCheck(
      'missing-review-evidence',
      'error',
      'review-evidence-unreadable',
      1,
      { unreadable: 1 },
      [],
      'review evidence could not be read',
      'Repair corrupt review rows or restore a valid backup, then re-run project_doctor.',
    )
  }
  const missing =
    summary.doneWithoutReview +
    health.waiversWithoutDecision +
    health.exceptionGaps +
    health.readinessGaps
  const gaps =
    health.missingChecks +
    health.failedChecks +
    health.staleChecks +
    health.coverageGaps +
    health.findingsCoverageGaps
  const count = missing + gaps
  const doneTasks = store.db
    .prepare(
      `SELECT t.id AS id FROM tasks t
       WHERE t.status = 'done' AND t.archived_at IS NULL
         AND NOT EXISTS (
           SELECT 1 FROM reviews r
           WHERE r.task_id = t.id AND r.revoked_at IS NULL AND r.legacy = 0
             AND r.verdict IN ('verified', 'verified-with-waivers', 'exempt')
         )
       ORDER BY t.id LIMIT ?`,
    )
    .all(EXAMPLE_LIMIT) as unknown as { id: string }[]
  const examples: Record<string, unknown>[] = [
    ...doneTasks.map((row) => ({ code: 'done-without-review', taskId: row.id })),
    ...health.samples.checkGaps.slice(0, 2).map((message) => ({
      code: 'missing-check',
      action: 'review_check',
      message,
    })),
    ...health.samples.staleReviews.slice(0, 2).map((ref) => ({
      code: 'review-attention',
      ref,
    })),
  ]
  const enforce = store.reviewGate === 'enforce'
  const status: DoctorStatus = count === 0 ? 'ok' : enforce ? 'error' : 'warn'
  return makeCheck(
    'missing-review-evidence',
    status,
    status === 'ok' ? 'ok' : enforce ? 'review-evidence-missing' : 'review-evidence-gap',
    count,
    {
      doneWithoutReview: summary.doneWithoutReview,
      waiversWithoutDecision: health.waiversWithoutDecision,
      exceptionGaps: health.exceptionGaps,
      readinessGaps: health.readinessGaps,
      missingChecks: health.missingChecks,
      failedChecks: health.failedChecks,
      staleChecks: health.staleChecks,
      coverageGaps: health.coverageGaps,
      findingsCoverageGaps: health.findingsCoverageGaps,
    },
    examples,
    count === 0
      ? 'completed active tasks carry current non-legacy review evidence and decisions'
      : `${count} review evidence gap(s) found (gate=${store.reviewGate})`,
    count === 0
      ? null
      : enforce
        ? 'Open and close a current review cycle with fresh checks, coverage and recorded decisions for every active done task.'
        : 'Run review_health and close review evidence gaps; the effective gate is not enforce, so this is reported without blocking.',
  )
}

function readinessEvidenceCheck(store: HarnessStore): DoctorCheck {
  let health: ReturnType<HarnessStore['readiness']['health']>
  try {
    health = store.readiness.health()
  } catch {
    return makeCheck(
      'missing-readiness-evidence',
      'error',
      'readiness-evidence-unreadable',
      1,
      { unreadable: 1 },
      [],
      'readiness evidence could not be read',
      'Repair corrupt readiness rows or restore a valid backup, then re-run project_doctor.',
    )
  }
  const count = health.missing + health.stale
  const examples: Record<string, unknown>[] = [
    ...health.samples.missing.map((taskId) => ({ code: 'missing-readiness', taskId })),
    ...health.samples.stale.map((taskId) => ({ code: 'stale-readiness', taskId })),
  ]
  const enforce = store.readinessGate === 'enforce'
  const status: DoctorStatus = count === 0 ? 'ok' : enforce ? 'error' : 'warn'
  return makeCheck(
    'missing-readiness-evidence',
    status,
    status === 'ok' ? 'ok' : enforce ? 'readiness-evidence-missing' : 'readiness-evidence-gap',
    count,
    {
      inProgress: health.inProgress,
      missing: health.missing,
      stale: health.stale,
    },
    examples,
    count === 0
      ? 'all active in-progress tasks have a current readiness drill'
      : `${count} readiness evidence gap(s) among ${health.inProgress} active in-progress task(s) (gate=${store.readinessGate})`,
    count === 0
      ? null
      : 'Record a fresh readiness_set drill quoting the current task spec for each missing or stale in-progress task.',
  )
}

function expiredClaimsCheck(attention: AttentionReport): DoctorCheck {
  const items = attention.items.filter((item) => item.code === 'expired-claim')
  const count = attention.counts.expiredClaims
  return makeCheck(
    'expired-claims',
    count > 0 ? 'warn' : 'ok',
    count > 0 ? 'expired-claim' : 'ok',
    count,
    { expired: count, truncated: attention.truncated ? 1 : 0 },
    items.slice(0, EXAMPLE_LIMIT).map((item) => ({
      code: 'expired-claim',
      action: item.action,
      taskId: item.taskId,
      owner: item.owner,
      expiresAt: item.expiresAt,
    })),
    count === 0
      ? 'no expired task claim leases are waiting to be reclaimed'
      : `${count} expired task claim lease(s) are quarantined and need reclaim`,
    count === 0
      ? null
      : 'Take over each expired lease with task_reclaim(taskId, owner) before mutating the task; stale tokens cannot mutate it.',
  )
}

function knowledgeConflictsCheck(attention: AttentionReport): DoctorCheck {
  const items = attention.items.filter((item) => item.code === 'knowledge-conflict')
  const count = attention.counts.knowledgeConflicts
  const facts = items.reduce((sum, item) => sum + (item.refs?.length ?? 0), 0)
  return makeCheck(
    'knowledge-conflicts',
    count > 0 ? 'warn' : 'ok',
    count > 0 ? 'knowledge-conflict' : 'ok',
    count,
    { groups: count, facts, truncated: attention.truncated ? 1 : 0 },
    items.slice(0, EXAMPLE_LIMIT).map((item) => ({
      code: 'knowledge-conflict',
      action: item.action,
      refs: item.refs,
      subject: item.subject,
      attribute: item.attribute,
      environment: item.environment ?? null,
    })),
    count === 0
      ? 'no overlapping fact conflicts share subject, attribute and environment'
      : `${count} fact conflict group(s) across ${facts} fact(s) have overlapping validity and different values`,
    count === 0
      ? null
      : 'Review each conflicting group and resolve it explicitly with fact_dispute, fact_qualify, fact_resolve or fact_supersede; facts stay separate and provenance is preserved.',
  )
}

function staleHandoffsCheck(attention: AttentionReport): DoctorCheck {
  const items = attention.items.filter((item) => item.code === 'stale-handoff')
  const count = attention.counts.staleHandoffs
  return makeCheck(
    'stale-handoffs',
    count > 0 ? 'warn' : 'ok',
    count > 0 ? 'stale-handoff' : 'ok',
    count,
    {
      sections: count,
      stale: count,
      thresholdDays: STALE_HANDOFF_DAYS,
      truncated: attention.truncated ? 1 : 0,
    },
    items.slice(0, EXAMPLE_LIMIT).map((item) => ({
      code: 'stale-handoff',
      action: item.action,
      name: item.name,
      scope: item.scope,
      scopeId: item.scopeId ?? null,
      ageDays: item.ageDays ?? null,
    })),
    count === 0
      ? 'handoff sections are current within the staleness window'
      : `${count} handoff section(s) were not updated for more than ${STALE_HANDOFF_DAYS} days`,
    count === 0
      ? null
      : 'Refresh handoff_set with the current state or confirm the parked section is still accurate.',
  )
}

function doctorDrift(store: HarnessStore, metadata: unknown): DriftReport {
  const allSessions = store.sessions.listAll()
  const nonClosed = allSessions.find((entry) => entry.state !== 'closed')
  const fallbackClosed = nonClosed === undefined && allSessions.length > 0
  const latest = nonClosed ?? allSessions[0]
  const session = latest === undefined ? null : store.sessions.get(latest.id)
  const taskId = session?.taskId ?? null
  let reviewedFiles: string[] | undefined
  let reviewRefs: string[] | undefined
  if (taskId !== null) {
    const reviews = store.reviews.reviewsForTask(taskId)
    const latestReview = reviews.at(-1)
    if (latestReview !== undefined) reviewedFiles = latestReview.changedPaths.slice(0, 50)
    reviewRefs = reviews.map((review) => review.ref)
  }
  return detectDrift(metadata, {
    session,
    handoff: store.handoff.get(),
    reviewedFiles,
    reviewRefs,
    subject: {
      sessionId: session?.id ?? null,
      state: session?.state ?? null,
      fallbackClosed,
    },
    lookupTask: (id) => {
      const row = store.db.prepare('SELECT status, archived_at FROM tasks WHERE id = ?').get(id) as
        | { status: string; archived_at: string | null }
        | undefined
      return row === undefined ? null : { status: row.status, archived: row.archived_at !== null }
    },
    lookupReview: (ref) => {
      const row = store.db
        .prepare('SELECT task_id, phase, revoked_at, head_sha FROM reviews WHERE ref = ?')
        .get(ref) as
        | { task_id: string; phase: string; revoked_at: string | null; head_sha: string | null }
        | undefined
      return row === undefined
        ? null
        : {
            taskId: row.task_id,
            phase: row.phase,
            revoked: row.revoked_at !== null,
            headSha: row.head_sha,
          }
    },
    lookupReviewsForTask: (id) =>
      (
        store.db
          .prepare('SELECT ref FROM reviews WHERE task_id = ? ORDER BY id')
          .all(id) as unknown as { ref: string }[]
      ).map((row) => row.ref),
  })
}

function sessionDriftCheck(drift: DriftReport): DoctorCheck {
  const examples = drift.items.slice(0, EXAMPLE_LIMIT).map((item) => ({
    code: item.code,
    field: item.field,
    ...(item.section === undefined ? {} : { section: item.section }),
    ...(item.ref === undefined ? {} : { ref: item.ref }),
    ...(item.path === undefined ? {} : { path: item.path }),
  }))
  return makeCheck(
    'session-drift',
    drift.hasDrift ? 'warn' : 'ok',
    drift.hasDrift ? 'session-drift' : 'ok',
    drift.items.length,
    {
      drift: drift.items.length,
      unknown: drift.unknown.length,
      checks: Object.keys(drift.checks).length,
      fallbackClosed: drift.subject?.fallbackClosed === true ? 1 : 0,
    },
    examples,
    drift.hasDrift
      ? `${drift.subject?.fallbackClosed === true ? 'closed-session fallback: ' : ''}${drift.items.length} client-supplied metadata drift item(s) found; unknown dimensions stay unknown`
      : `${drift.subject?.fallbackClosed === true ? 'closed-session fallback: ' : ''}no drift detected against supplied metadata (${drift.unknown.length} unknown dimension(s)); no filesystem scan or automatic edits were performed`,
    drift.hasDrift
      ? 'Reconcile the flagged branch/head/worktree/version/capability/file/ref drift or refresh the handoff/session checkpoint; unknown metadata remains unknown until supplied.'
      : null,
  )
}

function ftsMismatchCheck(db: DatabaseSync): DoctorCheck {
  try {
    const factRows = db
      .prepare('SELECT id, title, body FROM facts ORDER BY id')
      .all() as unknown as { id: number; title: string; body: string }[]
    const factIds = factRows.map((row) => row.id)
    const indexedIds = (
      db.prepare('SELECT rowid AS id FROM facts_fts_docsize ORDER BY rowid').all() as unknown as {
        id: number
      }[]
    ).map((row) => row.id)
    const factSet = new Set(factIds)
    const indexSet = new Set(indexedIds)
    const missing = factIds.filter((id) => !indexSet.has(id))
    const extra = indexedIds.filter((id) => !factSet.has(id))
    let contentMismatchDocs: number[] = []
    let parityError: string | null = null
    let queryOnlyDisabled = false
    try {
      db.exec('PRAGMA temp_store = MEMORY')
      const queryOnly = db.prepare('PRAGMA query_only').get() as { query_only?: number } | undefined
      if (queryOnly?.query_only === 1) {
        db.exec('PRAGMA query_only = OFF')
        queryOnlyDisabled = true
      }
      db.exec('DROP TABLE IF EXISTS temp.__doctor_expected_vocab')
      db.exec('DROP TABLE IF EXISTS temp.__doctor_live_vocab')
      db.exec('DROP TABLE IF EXISTS temp.__doctor_expected_fts')
      db.exec(
        "CREATE VIRTUAL TABLE temp.__doctor_expected_fts USING fts5(title, body, tokenize='porter unicode61')",
      )
      const insertExpected = db.prepare(
        'INSERT INTO temp.__doctor_expected_fts (rowid, title, body) VALUES (?, ?, ?)',
      )
      for (const row of factRows) insertExpected.run(row.id, row.title, row.body)
      db.exec(
        "CREATE VIRTUAL TABLE temp.__doctor_live_vocab USING fts5vocab(main, facts_fts, 'instance')",
      )
      db.exec(
        "CREATE VIRTUAL TABLE temp.__doctor_expected_vocab USING fts5vocab(temp, __doctor_expected_fts, 'instance')",
      )
      const liveDiff = `SELECT term, doc, col, offset FROM temp.__doctor_live_vocab
        EXCEPT
        SELECT term, doc, col, offset FROM temp.__doctor_expected_vocab`
      const expectedDiff = `SELECT term, doc, col, offset FROM temp.__doctor_expected_vocab
        EXCEPT
        SELECT term, doc, col, offset FROM temp.__doctor_live_vocab`
      const diffRows = db
        .prepare(`SELECT DISTINCT doc FROM (${liveDiff} UNION ${expectedDiff}) ORDER BY doc`)
        .all() as unknown as { doc: number }[]
      contentMismatchDocs = diffRows
        .map((row) => row.doc)
        .filter((doc) => factSet.has(doc) && indexSet.has(doc))
    } catch (error) {
      parityError = error instanceof Error ? error.message : String(error)
    } finally {
      try {
        db.exec('DROP TABLE IF EXISTS temp.__doctor_expected_vocab')
      } catch {
        void 0
      }
      try {
        db.exec('DROP TABLE IF EXISTS temp.__doctor_live_vocab')
      } catch {
        void 0
      }
      try {
        db.exec('DROP TABLE IF EXISTS temp.__doctor_expected_fts')
      } catch {
        void 0
      }
      if (queryOnlyDisabled) {
        try {
          db.exec('PRAGMA query_only = ON')
        } catch {
          void 0
        }
      }
    }
    const contentMismatches = contentMismatchDocs.length
    const count = missing.length + extra.length + contentMismatches
    const code =
      count === 0
        ? 'ok'
        : contentMismatches > 0 && missing.length === 0 && extra.length === 0
          ? 'fts-content-mismatch'
          : 'fts-mismatch'
    return makeCheck(
      'fts-mismatch',
      parityError !== null ? 'error' : count > 0 ? 'error' : 'ok',
      parityError !== null ? 'fts-unreadable' : code,
      parityError !== null ? Math.max(1, count) : count,
      {
        facts: factIds.length,
        indexed: indexedIds.length,
        missing: missing.length,
        extra: extra.length,
        contentMismatches,
      },
      [
        ...missing.slice(0, EXAMPLE_LIMIT).map((id) => ({ code: 'missing-fts-row', rowId: id })),
        ...extra.slice(0, EXAMPLE_LIMIT).map((id) => ({ code: 'extra-fts-row', rowId: id })),
        ...contentMismatchDocs
          .slice(0, EXAMPLE_LIMIT)
          .map((id) => ({ code: 'stale-fts-content', rowId: id })),
      ],
      parityError !== null
        ? `FTS content parity could not be verified: ${parityError}`
        : count === 0
          ? 'facts_fts rowids and indexed token content match the facts table'
          : `facts_fts has ${missing.length} missing row(s), ${extra.length} extra row(s) and ${contentMismatches} stale same-rowid content mismatch(es)`,
      count === 0 && parityError === null
        ? null
        : 'Rebuild FTS parity by exporting and restoring the store with harness_export/harness_import replace, or repair the index before searching.',
    )
  } catch {
    return makeCheck(
      'fts-mismatch',
      'error',
      'fts-unreadable',
      1,
      { unreadable: 1 },
      [],
      'the FTS index could not be inspected',
      'Restore a valid backup or rebuild the FTS index through a validated export/import.',
    )
  }
}

function dumpCompatibilityCheck(current: HarnessDumpInput, supplied: unknown): DoctorCheck {
  if (supplied === undefined) {
    return makeCheck(
      'dump-compatibility',
      'ok',
      'ok',
      0,
      { supplied: 0 },
      [],
      'no dump supplied; pass dump to check compatibility without writing',
      null,
    )
  }
  if (typeof supplied !== 'object' || supplied === null || Array.isArray(supplied)) {
    return dumpError(
      'dump-malformed',
      'supplied dump is not a JSON object',
      'Pass a harness_export payload as dump.',
    )
  }
  const record = supplied as Record<string, unknown>
  if (record.format !== DUMP_FORMAT) {
    return dumpError(
      'dump-incompatible-format',
      `supplied dump format "${String(record.format)}" is not "${DUMP_FORMAT}"`,
      'Export a fresh dump with harness_export from this server; no changes were written.',
    )
  }
  const expected = currentSchemaVersion()
  if (record.schemaVersion !== expected) {
    const relation =
      typeof record.schemaVersion === 'number' && record.schemaVersion < expected
        ? 'older than'
        : 'newer than'
    return dumpError(
      'dump-incompatible-schema',
      `supplied dump schema version ${String(record.schemaVersion)} is ${relation} this server (${expected})`,
      record.schemaVersion === expected
        ? 'Re-export the dump.'
        : typeof record.schemaVersion === 'number' && record.schemaVersion < expected
          ? 'Upgrade the server that exported the dump or restore with the matching schema version; back up before upgrading.'
          : 'Upgrade this server to a version supporting that schema version, keeping a pre-upgrade backup; no changes were written.',
    )
  }
  const missingTables = DUMP_TABLES.filter((table) => !Array.isArray(record[table]))
  if (missingTables.length > 0) {
    return makeCheck(
      'dump-compatibility',
      'error',
      'dump-malformed',
      missingTables.length,
      { missingTables: missingTables.length },
      missingTables.slice(0, EXAMPLE_LIMIT).map((table) => ({ code: 'missing-table', table })),
      `supplied dump is missing ${missingTables.length} required table array(s)`,
      'Re-export the complete store with harness_export; no changes were written.',
    )
  }
  let issues: DumpIssue[]
  try {
    issues = diagnoseDumpIssues(record as unknown as HarnessDumpInput)
  } catch {
    return dumpError(
      'dump-malformed',
      'supplied dump could not be validated for references',
      'Re-export the store with harness_export and retry; no changes were written.',
    )
  }
  const tableCounts: Record<string, number> = {}
  for (const issue of issues) tableCounts[issue.table] = (tableCounts[issue.table] ?? 0) + 1
  const suppliedProject =
    typeof record.project === 'object' && record.project !== null
      ? (record.project as Record<string, unknown>)
      : null
  const projectMismatch =
    suppliedProject !== null &&
    typeof suppliedProject.id === 'string' &&
    suppliedProject.id !== current.project.id
  if (issues.length > 0) {
    return makeCheck(
      'dump-compatibility',
      'error',
      'dump-incompatible',
      issues.length,
      { issues: issues.length, ...tableCounts },
      issues.map((issue) => ({
        table: issue.table,
        row: issue.index,
        code: issueCode(issue.reason),
      })),
      `supplied dump has ${issues.length} invalid or inconsistent row reference(s)`,
      'Fix or restore the dump before importing; preview it with harness_import and never write a partial import.',
    )
  }
  if (projectMismatch) {
    return makeCheck(
      'dump-compatibility',
      'warn',
      'dump-project-mismatch',
      1,
      { issues: 0, projectMismatch: 1 },
      [
        {
          code: 'project-mismatch',
          currentProjectId: current.project.id,
          dumpProjectId: suppliedProject?.id,
        },
      ],
      'supplied dump is structurally compatible but belongs to a different project identity',
      'Replace requires confirmProjectId; merge requires the same project UUID or an empty target. No changes were written.',
    )
  }
  return makeCheck(
    'dump-compatibility',
    'ok',
    'ok',
    0,
    { issues: 0 },
    [],
    'supplied dump format, schema version and references are compatible',
    null,
  )
}

function dumpError(code: string, message: string, action: string): DoctorCheck {
  return makeCheck(
    'dump-compatibility',
    'error',
    code,
    1,
    { issues: 1 },
    [{ code }],
    message,
    action,
  )
}

function effectivePolicyCheck(
  policy: { reviewGate: ReviewGateMode; readinessGate: GateMode },
  project: ProjectIdentity,
  profile: ProfileName,
): DoctorCheck {
  return makeCheck(
    'effective-policy',
    'ok',
    'effective-policy',
    0,
    {
      reviewEnforce: policy.reviewGate === 'enforce' ? 1 : 0,
      readinessEnforce: policy.readinessGate === 'enforce' ? 1 : 0,
    },
    [],
    `effective gates: review=${policy.reviewGate}, readiness=${policy.readinessGate}, profile=${profile}; project=${project.id}`,
    null,
  )
}

function findLinkCycles(db: DatabaseSync): string[][] {
  const rows = db
    .prepare(
      `SELECT src_kind, src_id, dst_kind, dst_id FROM links
       ORDER BY src_kind, src_id, dst_kind, dst_id`,
    )
    .all() as unknown as {
    src_kind: string
    src_id: string
    dst_kind: string
    dst_id: string
  }[]
  if (rows.length === 0) return []
  const adjacency = new Map<string, Set<string>>()
  const nodes = new Set<string>()
  for (const row of rows) {
    const src = `${row.src_kind}:${row.src_id}`
    const dst = `${row.dst_kind}:${row.dst_id}`
    nodes.add(src)
    nodes.add(dst)
    const set = adjacency.get(src) ?? new Set<string>()
    set.add(dst)
    adjacency.set(src, set)
  }
  const nodeList = [...nodes].sort()
  for (const node of nodeList) {
    if (!adjacency.has(node)) adjacency.set(node, new Set())
  }
  let index = 0
  const indexes = new Map<string, number>()
  const lowlink = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  const cycles: string[][] = []
  const strongConnect = (node: string): void => {
    indexes.set(node, index)
    lowlink.set(node, index)
    index += 1
    stack.push(node)
    onStack.add(node)
    for (const next of [...(adjacency.get(node) ?? [])].sort()) {
      if (!indexes.has(next)) {
        strongConnect(next)
        lowlink.set(node, Math.min(lowlink.get(node) ?? 0, lowlink.get(next) ?? 0))
      } else if (onStack.has(next)) {
        lowlink.set(node, Math.min(lowlink.get(node) ?? 0, indexes.get(next) ?? 0))
      }
    }
    if ((lowlink.get(node) ?? 0) === indexes.get(node)) {
      const component: string[] = []
      let member = stack.pop()
      while (member !== undefined) {
        onStack.delete(member)
        component.push(member)
        if (member === node) break
        member = stack.pop()
      }
      const cyclic =
        component.length > 1 ||
        (component.length === 1 &&
          (adjacency.get(component[0] ?? '')?.has(component[0] ?? '') ?? false))
      if (cyclic) cycles.push(component.sort())
    }
  }
  for (const node of nodeList) {
    if (!indexes.has(node)) strongConnect(node)
  }
  return cycles.sort((left, right) => left.join(',').localeCompare(right.join(',')))
}
