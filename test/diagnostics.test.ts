import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { closeDatabase, openDatabase, openDatabaseReadOnly } from '../src/db/database.js'
import { diagnoseDatabaseFile, PROJECT_DOCTOR_CATALOG } from '../src/repositories/diagnostics.js'
import { createHarnessStore } from '../src/store.js'
import { createTestHarness, resourceText, type TestHarness } from './support.js'

let harness: TestHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

type DoctorCheck = {
  id: string
  code: string
  status: 'ok' | 'warn' | 'error'
  count: number
  counts: Record<string, number>
  examples: Record<string, unknown>[]
  message: string
  action: string | null
}

type DoctorReport = {
  operation: string
  readOnly: boolean
  healthy: boolean
  blockers: number
  warnings: number
  versions: { server: string; schema: number }
  profile: string
  policy: { reviewGate: string; readinessGate: string }
  catalog: readonly string[]
  checks: DoctorCheck[]
}

function check(report: DoctorReport, id: string): DoctorCheck {
  const found = report.checks.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`missing doctor check ${id}`)
  return found
}

async function doctor(h: TestHarness, args: Record<string, unknown> = {}): Promise<DoctorReport> {
  return (await h.ok('project_doctor', args)) as DoctorReport
}

describe('project_doctor', () => {
  it('reports a healthy fresh store with the full catalog and no raw bodies', async () => {
    harness = await createTestHarness()
    await harness.ok('task_create', { id: 'T1', title: 'healthy task' })
    await harness.ok('fact_add', {
      kind: 'note',
      title: 'healthy fact',
      body: 'SECRET_BODY_SHOULD_NOT_APPEAR_IN_DOCTOR_output',
    })
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'SECRET_HANDOFF_BODY_SHOULD_NOT_APPEAR',
    })
    const text = await harness.okText('project_doctor')
    expect(text).not.toContain('SECRET_BODY_SHOULD_NOT_APPEAR_IN_DOCTOR_output')
    expect(text).not.toContain('SECRET_HANDOFF_BODY_SHOULD_NOT_APPEAR')
    const report = JSON.parse(text) as DoctorReport
    expect(report.operation).toBe('project_doctor')
    expect(report.readOnly).toBe(true)
    expect(report.healthy).toBe(true)
    expect(report.blockers).toBe(0)
    expect(report.warnings).toBe(0)
    expect(report.catalog).toEqual([...PROJECT_DOCTOR_CATALOG])
    expect(report.checks.map((entry) => entry.id)).toEqual([...PROJECT_DOCTOR_CATALOG])
    for (const entry of report.checks) {
      expect(entry.status).toBe('ok')
      expect(Array.isArray(entry.examples)).toBe(true)
    }
    const resource = (await resourceText(harness, 'harness://doctor')) as DoctorReport
    expect(resource.checks.map((entry) => [entry.id, entry.status])).toEqual(
      report.checks.map((entry) => [entry.id, entry.status]),
    )
    expect(resource.healthy).toBe(true)
  })

  it('surfaces broken references, cycles, duplicates, stale handoffs and FTS drift with bounded examples', async () => {
    harness = await createTestHarness()
    await harness.ok('task_create', { id: 'T1', title: 'cycle task one' })
    await harness.ok('task_create', { id: 'T2', title: 'cycle task two' })
    harness.db.exec("INSERT INTO task_deps (task_id, depends_on) VALUES ('T1', 'T2'), ('T2', 'T1')")
    const firstFact = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'cycle fact one',
      body: 'first cycle body',
    })) as { fact: { ref: string } }
    const secondFact = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'cycle fact two',
      body: 'second cycle body',
    })) as { fact: { ref: string } }
    harness.db.exec(
      `UPDATE facts SET supersedes = '${secondFact.fact.ref}' WHERE ref = '${firstFact.fact.ref}'`,
    )
    harness.db.exec(
      `UPDATE facts SET supersedes = '${firstFact.fact.ref}' WHERE ref = '${secondFact.fact.ref}'`,
    )
    for (let index = 0; index < 8; index += 1) {
      harness.db
        .prepare(
          `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at)
           VALUES ('fact', ?, 'dangling', 'fact', ?, '2026-01-01T00:00:00.000Z')`,
        )
        .run(`missing-${index}`, `target-${index}`)
    }
    harness.db.exec(
      `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at) VALUES
       ('fact', '${firstFact.fact.ref}', 'relates-to', 'fact', '${secondFact.fact.ref}', '2026-01-01T00:00:00.000Z'),
       ('fact', '${secondFact.fact.ref}', 'relates-to', 'fact', '${firstFact.fact.ref}', '2026-01-01T00:00:00.000Z')`,
    )
    harness.db.exec('UPDATE task_allocator SET last_number = -1 WHERE id = 1')
    harness.db
      .prepare(
        `INSERT INTO task_id_anomalies (task_id, source, detail, created_at)
         VALUES ('T9', 'legacy', 'historical anomaly', '2026-01-01T00:00:00.000Z')`,
      )
      .run()
    harness.db.exec(
      `INSERT INTO facts_fts (rowid, title, body) VALUES (999, 'ghost', 'ghost body')`,
    )
    await harness.ok('handoff_set', { name: 'next-up', body: 'SECRET_STALE_HANDOFF_BODY' })
    harness.db.exec(
      "UPDATE handoff_sections SET updated_at = '2020-01-01T00:00:00.000Z' WHERE name = 'next-up'",
    )
    const text = await harness.okText('project_doctor')
    expect(text).not.toContain('SECRET_STALE_HANDOFF_BODY')
    const report = JSON.parse(text) as DoctorReport
    expect(report.healthy).toBe(false)
    const broken = check(report, 'broken-references')
    expect(broken.status).toBe('error')
    expect(broken.count).toBeGreaterThanOrEqual(8)
    expect(broken.examples.length).toBeLessThanOrEqual(5)
    expect(check(report, 'dependency-cycles').status).toBe('error')
    expect(check(report, 'dependency-cycles').count).toBeGreaterThan(0)
    const graph = check(report, 'graph-cycles')
    expect(graph.status).toBe('error')
    expect(graph.counts.supersession).toBeGreaterThan(0)
    expect(graph.counts.links).toBeGreaterThan(0)
    const duplicates = check(report, 'duplicate-identities')
    expect(duplicates.status).toBe('error')
    expect(duplicates.counts.allocatorBehind).toBe(1)
    expect(duplicates.counts.anomalies).toBe(1)
    const stale = check(report, 'stale-handoffs')
    expect(stale.status).toBe('warn')
    expect(stale.count).toBe(1)
    expect(stale.examples[0]?.name).toBe('next-up')
    const fts = check(report, 'fts-mismatch')
    expect(fts.status).toBe('error')
    expect(fts.counts.extra).toBe(1)
    expect(check(report, 'effective-policy').status).toBe('ok')
  })

  it('reports missing review and readiness evidence according to effective gates', async () => {
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    harness.store.tasks.create({ id: 'T1', title: 'done without review', status: 'done' })
    harness.store.tasks.create({
      id: 'T2',
      title: 'in progress without drill',
      status: 'in-progress',
    })
    const report = await doctor(harness)
    const review = check(report, 'missing-review-evidence')
    expect(review.status).toBe('error')
    expect(review.code).toBe('review-evidence-missing')
    expect(review.counts.doneWithoutReview).toBe(1)
    const readiness = check(report, 'missing-readiness-evidence')
    expect(readiness.status).toBe('error')
    expect(readiness.code).toBe('readiness-evidence-missing')
    expect(readiness.counts.inProgress).toBe(1)
    expect(readiness.counts.missing).toBe(1)
  })

  it('validates supplied dumps read-only and reports incompatible format, schema and references', async () => {
    harness = await createTestHarness()
    await harness.ok('task_create', { id: 'T1', title: 'dump compatible task' })
    await harness.ok('fact_add', {
      kind: 'note',
      title: 'dump fact',
      body: 'SECRET_DUMP_FACT_BODY',
    })
    const dump = (await harness.ok('harness_export')) as Record<string, unknown>
    const stable = (value: Record<string, unknown>): string => {
      const copy = { ...value }
      delete copy.exportedAt
      return JSON.stringify(copy)
    }
    const before = stable((await harness.ok('harness_export')) as Record<string, unknown>)
    const compatible = await doctor(harness, { dump })
    expect(check(compatible, 'dump-compatibility').status).toBe('ok')
    const badFormat = await doctor(harness, { dump: { ...dump, format: 'other-format' } })
    expect(check(badFormat, 'dump-compatibility').code).toBe('dump-incompatible-format')
    expect(check(badFormat, 'dump-compatibility').status).toBe('error')
    const oldSchema = await doctor(harness, { dump: { ...dump, schemaVersion: 5 } })
    const schemaCheck = check(oldSchema, 'dump-compatibility')
    expect(schemaCheck.code).toBe('dump-incompatible-schema')
    expect(schemaCheck.action).toContain('back up')
    const incompatible = structuredClone(dump) as Record<string, unknown[]> & {
      links: Record<string, unknown>[]
    }
    incompatible.links.push({
      src_kind: 'fact',
      src_id: 'F1',
      rel: 'dangling',
      dst_kind: 'fact',
      dst_id: 'F999',
      created_at: '2026-01-01T00:00:00.000Z',
    })
    const badRefs = await doctor(harness, { dump: incompatible })
    const refsCheck = check(badRefs, 'dump-compatibility')
    expect(refsCheck.status).toBe('error')
    expect(refsCheck.code).toBe('dump-incompatible')
    expect(refsCheck.examples.length).toBeLessThanOrEqual(5)
    const badRefsText = JSON.stringify(badRefs)
    expect(badRefsText).not.toContain('SECRET_DUMP_FACT_BODY')
    const after = stable((await harness.ok('harness_export')) as Record<string, unknown>)
    expect(after).toBe(before)
  })

  it('detects stale same-rowid FTS content even when docsize rowids match', async () => {
    harness = await createTestHarness()
    await harness.ok('fact_add', {
      kind: 'note',
      title: 'parity alpha',
      body: 'original parity body',
    })
    harness.db.exec(
      "INSERT INTO facts_fts (facts_fts, rowid, title, body) VALUES ('delete', 1, 'parity alpha', 'original parity body')",
    )
    harness.db.exec(
      "INSERT INTO facts_fts (rowid, title, body) VALUES (1, 'stale title', 'stale body')",
    )
    const report = await doctor(harness)
    const fts = check(report, 'fts-mismatch')
    expect(fts.status).toBe('error')
    expect(fts.code).toBe('fts-content-mismatch')
    expect(fts.counts.missing).toBe(0)
    expect(fts.counts.extra).toBe(0)
    expect(fts.counts.contentMismatches).toBeGreaterThan(0)
    expect(fts.examples.some((example) => example.code === 'stale-fts-content')).toBe(true)
  })

  it('sees uncheckpointed WAL facts through read-only diagnostics without mutating the store', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-doctor-wal-'))
    const databasePath = path.join(dir, 'harness.db')
    const writer = openDatabase(databasePath)
    const store = createHarnessStore(writer, { reviewGate: 'off', readinessGate: 'off' })
    try {
      store.tasks.create({ id: 'T1', title: 'live wal task' })
      store.facts.append({
        kind: 'note',
        title: 'live wal fact',
        body: 'live wal body for diagnostics',
        origin: 'user',
      })
      const beforeFiles = (await readdir(dir)).sort()
      expect(beforeFiles).toContain('harness.db-wal')
      const report = diagnoseDatabaseFile(databasePath, {
        reviewGate: 'off',
        readinessGate: 'off',
      })
      const fts = check(report, 'fts-mismatch')
      expect(fts.status).toBe('ok')
      expect(fts.counts.facts).toBe(1)
      expect(fts.counts.indexed).toBe(1)
      expect(fts.counts.contentMismatches).toBe(0)
      const afterFiles = (await readdir(dir)).sort()
      expect(afterFiles).toEqual(beforeFiles)
      const rows = writer
        .prepare(
          'SELECT (SELECT COUNT(*) FROM facts) AS facts, (SELECT COUNT(*) FROM schema_migrations) AS migrations',
        )
        .get() as { facts: number; migrations: number }
      expect(rows.facts).toBe(1)
      expect(rows.migrations).toBeGreaterThan(0)
    } finally {
      closeDatabase(writer)
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports missing and inaccessible diagnostics database paths clearly', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-doctor-missing-'))
    try {
      expect(() => openDatabaseReadOnly(path.join(dir, 'absent.db'))).toThrow(/does not exist/)
      expect(() => openDatabaseReadOnly(dir)).toThrow(/not a file/)
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('opens an existing store read-only for diagnostics without WAL or migration writes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-doctor-ro-'))
    const databasePath = path.join(dir, 'harness.db')
    const db = openDatabase(databasePath)
    const store = createHarnessStore(db, { reviewGate: 'off', readinessGate: 'off' })
    store.tasks.create({ id: 'T1', title: 'read only task' })
    store.facts.append({
      kind: 'note',
      title: 'read only fact',
      body: 'read only body',
      origin: 'user',
    })
    closeDatabase(db)
    try {
      const beforeFiles = (await readdir(dir)).sort()
      expect(beforeFiles).toEqual(['harness.db'])
      const beforeBytes = await readFile(databasePath)
      const beforeHash = createHash('sha256').update(beforeBytes).digest('hex')
      const beforeMigrations = dbRowsFromFile(
        databasePath,
        'SELECT id FROM schema_migrations ORDER BY id',
      )
      const report = diagnoseDatabaseFile(databasePath, {
        reviewGate: 'off',
        readinessGate: 'off',
      })
      expect(report.readOnly).toBe(true)
      expect(report.healthy).toBe(true)
      expect(report.blockers).toBe(0)
      const afterFiles = (await readdir(dir)).sort()
      expect(afterFiles).toEqual(['harness.db'])
      const afterBytes = await readFile(databasePath)
      expect(createHash('sha256').update(afterBytes).digest('hex')).toBe(beforeHash)
      const afterMigrations = dbRowsFromFile(
        databasePath,
        'SELECT id FROM schema_migrations ORDER BY id',
      )
      expect(afterMigrations).toEqual(beforeMigrations)
      const ro = openDatabaseReadOnly(databasePath)
      try {
        expect((ro.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
        expect(() =>
          ro.exec(
            "INSERT INTO plan_sections (id,title,content,position,updated_at) VALUES ('x','x','x',1,'2026-01-01')",
          ),
        ).toThrow()
      } finally {
        ro.close()
      }
      expect((await readdir(dir)).sort()).toEqual(['harness.db'])
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('aligns actionable attention across doctor, resume, task and context for expired claims, conflicts, missing checks and stale handoffs', async () => {
    let now = new Date('2026-12-01T00:00:00.000Z')
    harness = await createTestHarness({ clock: () => now })
    const spec = 'AC: node version is printed'
    await harness.ok('task_create', { id: 'T1', title: 'polish synthetic task', spec })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'print node version',
      acceptance: spec,
      serves: ['T1'],
      outOfScope: ['none'],
      commands: ['node --version'],
    })
    const claimed = (await harness.ok('task_claim', {
      taskId: 'T1',
      owner: 'alice',
      ttlMs: 1000,
    })) as { claimToken: string }
    await harness.ok('task_update', {
      id: 'T1',
      status: 'in-progress',
      claimToken: claimed.claimToken,
    })
    await harness.ok('review_start', {
      taskId: 'T1',
      headSha: 'head-polish',
      changedPaths: ['src/a.ts'],
      linesChanged: 1,
      risk: 'medium',
      oracle: spec,
      reviewer: 'bob',
      freshContext: true,
      claimToken: claimed.claimToken,
    })
    const a = (await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'polish conflict a',
      body: 'polishconflict gateway timeout is 30s',
      subject: 'gateway',
      attribute: 'timeout',
      value: '30s',
      environment: 'production',
      links: [{ rel: 'discovered-in', dst: 'task:T1' }],
    })) as { fact: { ref: string } }
    const b = (await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'polish conflict b',
      body: 'polishconflict gateway timeout is 45s',
      subject: 'gateway',
      attribute: 'timeout',
      value: '45s',
      environment: 'production',
      links: [{ rel: 'discovered-in', dst: 'task:T1' }],
    })) as { fact: { ref: string } }
    await harness.ok('handoff_set', { name: 'state', body: 'old state body' })
    harness.db.exec(
      "UPDATE handoff_sections SET updated_at = '2026-09-01T00:00:00.000Z' WHERE name = 'state'",
    )
    now = new Date('2026-12-01T00:00:02.000Z')

    const report = await doctor(harness)
    const expiredCheck = check(report, 'expired-claims')
    expect(expiredCheck.status).toBe('warn')
    expect(expiredCheck.count).toBe(1)
    expect(expiredCheck.examples[0]).toMatchObject({
      code: 'expired-claim',
      taskId: 'T1',
      owner: 'alice',
    })
    expect(expiredCheck.action).toContain('task_reclaim')
    const conflictsCheck = check(report, 'knowledge-conflicts')
    expect(conflictsCheck.status).toBe('warn')
    expect(conflictsCheck.count).toBe(1)
    expect(conflictsCheck.examples[0]).toMatchObject({
      code: 'knowledge-conflict',
      subject: 'gateway',
      attribute: 'timeout',
      environment: 'production',
      refs: [a.fact.ref, b.fact.ref],
    })
    expect(String(conflictsCheck.examples[0]?.action)).toContain('fact_dispute')
    expect(conflictsCheck.action).toContain('fact_dispute')
    const staleCheck = check(report, 'stale-handoffs')
    expect(staleCheck.status).toBe('warn')
    expect(staleCheck.examples.some((example) => example.name === 'state')).toBe(true)
    expect(staleCheck.examples.find((example) => example.name === 'state')?.action).toBe(
      'handoff_set name=state',
    )
    const reviewCheck = check(report, 'missing-review-evidence')
    expect(reviewCheck.status).toBe('warn')
    expect(reviewCheck.examples.some((example) => example.code === 'missing-check')).toBe(true)
    expect(report.profile).toBe('all')

    const resumed = (await harness.ok('session_resume', {})) as {
      task: { id: string } | null
      attention: { counts: Record<string, number>; items: Record<string, unknown>[] }
    }
    expect(resumed.task?.id).toBe('T1')
    expect(resumed.attention.counts.expiredClaims).toBe(1)
    expect(resumed.attention.counts.knowledgeConflicts).toBe(1)
    expect(resumed.attention.counts.staleHandoffs).toBeGreaterThanOrEqual(1)
    expect(resumed.attention.counts.missingChecks).toBeGreaterThanOrEqual(1)
    const resumeExpired = resumed.attention.items.find((item) => item.code === 'expired-claim')
    expect(String(resumeExpired?.action)).toContain('task_reclaim')
    const resumeConflict = resumed.attention.items.find(
      (item) => item.code === 'knowledge-conflict',
    )
    expect(resumeConflict?.refs).toEqual([a.fact.ref, b.fact.ref])
    expect(String(resumeConflict?.action)).toContain('fact_dispute')
    const resumeMissing = resumed.attention.items.find((item) => item.code === 'missing-check')
    expect(String(resumeMissing?.action)).toContain('review_check')
    expect(String(resumeMissing?.detail)).toContain('review_get')
    expect(resumed.attention.items.find((item) => item.code === 'stale-handoff')?.action).toBe(
      'handoff_set name=state',
    )

    const taskView = (await harness.ok('task_get', { id: 'T1' })) as {
      attention: { counts: Record<string, number>; items: Record<string, unknown>[] }
    }
    expect(taskView.attention.counts).toEqual(resumed.attention.counts)
    const summarize = (items: Record<string, unknown>[]): unknown[] =>
      items.map((item) => ({
        code: item.code,
        action: item.action,
        detail: item.detail,
        taskId: item.taskId,
        refs: item.refs,
        command: item.command,
        status: item.status,
        name: item.name,
      }))
    expect(summarize(taskView.attention.items)).toEqual(summarize(resumed.attention.items))

    const context = (await harness.ok('context_for_task', { taskId: 'T1' })) as {
      items: { ref: string; conflict?: boolean; conflictsWith?: string[] }[]
    }
    const itemA = context.items.find((item) => item.ref === `fact:${a.fact.ref}`)
    const itemB = context.items.find((item) => item.ref === `fact:${b.fact.ref}`)
    expect(itemA?.conflict).toBe(true)
    expect(itemA?.conflictsWith).toEqual([b.fact.ref])
    expect(itemB?.conflict).toBe(true)
    expect(itemB?.conflictsWith).toEqual([a.fact.ref])
  })

  it('keeps clean projects quiet across doctor, resume and task views and keeps heavy diagnostics out of startup', async () => {
    harness = await createTestHarness({ trace: true })
    const spec = 'AC: clean project stays quiet'
    await harness.ok('task_create', { id: 'T1', title: 'clean task', spec })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'quiet clean state',
      acceptance: spec,
      serves: ['T1'],
      outOfScope: ['none'],
      commands: ['node --version'],
    })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    const report = await doctor(harness)
    expect(report.healthy).toBe(true)
    expect(report.warnings).toBe(0)
    expect(check(report, 'expired-claims').status).toBe('ok')
    expect(check(report, 'knowledge-conflicts').status).toBe('ok')
    const resume = (await harness.ok('session_resume', {})) as {
      attention?: { counts: Record<string, number>; items: unknown[] }
    }
    expect(resume.attention).toBeUndefined()
    const taskView = (await harness.ok('task_get', { id: 'T1' })) as {
      attention: { counts: Record<string, number>; items: unknown[] }
    }
    expect(taskView.attention.items).toEqual([])
    expect(taskView.attention.counts.total).toBe(0)

    harness.trace.length = 0
    await harness.ok('session_resume', {})
    const sql = harness.trace.map((entry) => entry.sql).join('\n')
    expect(sql).not.toContain('facts_fts')
    expect(sql).not.toContain('review_health')
    expect(sql).not.toContain('exportHarness')
    const resumeQueries = harness.trace.length
    expect(resumeQueries).toBeLessThan(140)
  })

  it('uses the injected clock for stale-handoff attention so a clean project stays quiet', async () => {
    const fixed = new Date('2020-01-01T00:00:00.000Z')
    harness = await createTestHarness({ clock: () => fixed })
    await harness.ok('handoff_set', { name: 'last-completed', body: 'fresh at injected clock' })
    const report = await doctor(harness)
    expect(check(report, 'stale-handoffs').status).toBe('ok')
    expect(check(report, 'stale-handoffs').count).toBe(0)
    const resumed = (await harness.ok('session_resume', {})) as {
      attention?: { counts: Record<string, number> }
    }
    expect(resumed.attention).toBeUndefined()
  })

  it('bounds attention per category without letting earlier expired claims hide later conflicts', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    harness = await createTestHarness({ clock: driven.clock })
    for (let index = 1; index <= 13; index += 1) {
      await harness.ok('task_create', {
        id: `T${index}`,
        title: `expired task ${index}`,
        spec: 'AC: expired claim truncation',
      })
      await harness.ok('task_claim', {
        taskId: `T${index}`,
        owner: `owner-${index}`,
        ttlMs: 1000,
      })
    }
    const a = (await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'truncation conflict a',
      body: 'truncationconflict value a',
      subject: 'truncation',
      attribute: 'value',
      value: 'a',
      environment: 'production',
    })) as { fact: { ref: string } }
    const b = (await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'truncation conflict b',
      body: 'truncationconflict value b',
      subject: 'truncation',
      attribute: 'value',
      value: 'b',
      environment: 'production',
    })) as { fact: { ref: string } }
    driven.advance(2000)
    const report = await doctor(harness)
    const expired = check(report, 'expired-claims')
    expect(expired.status).toBe('warn')
    expect(expired.count).toBe(13)
    expect(expired.examples.length).toBeGreaterThan(0)
    const conflicts = check(report, 'knowledge-conflicts')
    expect(conflicts.status).toBe('warn')
    expect(conflicts.count).toBe(1)
    const conflictExample = conflicts.examples.find(
      (example) => example.code === 'knowledge-conflict',
    )
    expect(conflictExample).toBeDefined()
    expect(conflictExample?.refs).toEqual([a.fact.ref, b.fact.ref])
    expect(String(conflictExample?.action)).toContain('note=')
    const resumed = (await harness.ok('session_resume', {})) as {
      attention: { truncated: boolean; counts: Record<string, number>; items: { code: string }[] }
    }
    expect(resumed.attention.truncated).toBe(true)
    expect(resumed.attention.counts.expiredClaims).toBe(13)
    expect(resumed.attention.counts.knowledgeConflicts).toBe(1)
    expect(resumed.attention.items.some((item) => item.code === 'knowledge-conflict')).toBe(true)
  }, 30_000)

  it('reports scoped stale-handoff actions/details and following the action updates the right scope', async () => {
    const fixed = new Date('2026-12-22T00:00:00.000Z')
    harness = await createTestHarness({ clock: () => fixed })
    await harness.ok('task_create', {
      id: 'T1',
      title: 'scoped handoff task',
      spec: 'AC: scoped handoff stale action',
    })
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'old scoped handoff',
      scope: 'task',
      taskId: 'T1',
    })
    harness.db.exec(
      "UPDATE handoff_sections SET updated_at = '2026-01-01T00:00:00.000Z' WHERE scope_kind = 'task' AND scope_id = 'T1'",
    )
    const report = await doctor(harness)
    const stale = check(report, 'stale-handoffs')
    expect(stale.status).toBe('warn')
    const staleExample = stale.examples.find((example) => example.name === 'next-up')
    expect(staleExample?.action).toBe('handoff_set name=next-up scope=task scopeId=T1')
    const taskView = (await harness.ok('task_get', { id: 'T1' })) as {
      attention: { items: { code: string; action: string; detail: string }[] }
    }
    const item = taskView.attention.items.find((entry) => entry.code === 'stale-handoff')
    expect(item?.action).toBe('handoff_set name=next-up scope=task scopeId=T1')
    expect(item?.detail).toBe('handoff_get scope=task scopeId=T1')
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'fresh scoped handoff',
      scope: 'task',
      taskId: 'T1',
    })
    const scoped = (await harness.ok('handoff_get', {
      scope: 'task',
      taskId: 'T1',
    })) as { sections: { name: string; body: string }[] }
    expect(scoped.sections.find((section) => section.name === 'next-up')?.body).toBe(
      'fresh scoped handoff',
    )
    expect(check(await doctor(harness), 'stale-handoffs').status).toBe('ok')
  })

  it('recovers an expired in-progress claim through the advertised attention action and reports event supersession cycles', async () => {
    const driven = drivenClock('2026-12-01T00:00:00.000Z')
    harness = await createTestHarness({
      clock: driven.clock,
      reviewGate: 'off',
      readinessGate: 'off',
    })
    await harness.ok('task_create', {
      id: 'T1',
      title: 'stuck task',
      spec: 'AC: recover stuck task',
    })
    const claim = (await harness.ok('task_claim', {
      taskId: 'T1',
      owner: 'alice',
      ttlMs: 1000,
    })) as { token: string }
    await harness.ok('task_update', {
      id: 'T1',
      status: 'in-progress',
      claimToken: claim.token,
    })
    driven.advance(2000)
    const detail = (await harness.ok('task_get', { id: 'T1' })) as {
      attention: { items: { code: string; action: string }[] }
    }
    const expiredItem = detail.attention.items.find((item) => item.code === 'expired-claim')
    expect(expiredItem?.action).toBe('task_reclaim taskId=T1')
    const reclaimArgs: Record<string, string> = {}
    for (const token of (expiredItem?.action ?? '').split(' ').slice(1)) {
      const index = token.indexOf('=')
      if (index > 0) reclaimArgs[token.slice(0, index)] = token.slice(index + 1)
    }
    const reclaimed = (await harness.ok('task_reclaim', reclaimArgs)) as { token: string }
    expect(reclaimed.token).not.toBe(claim.token)
    const after = (await harness.ok('task_get', { id: 'T1' })) as {
      task: { status: string }
      claim: { owner: string; active: boolean }
    }
    expect(after.task.status).toBe('todo')
    expect(after.claim.active).toBe(true)
    expect(check(await doctor(harness), 'expired-claims').status).toBe('ok')

    const cycleA = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'doctor cycle A',
      body: 'doctor cycle A',
    })) as { fact: { ref: string } }
    const cycleB = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'doctor cycle B',
      body: 'doctor cycle B',
    })) as { fact: { ref: string } }
    const now = '2026-12-01T00:00:00.000Z'
    harness.db
      .prepare(
        `INSERT INTO fact_events (fact_ref, action, target_ref, environment, note, origin, created_at)
         VALUES (?, 'supersede', ?, NULL, ?, 'agent', ?)`,
      )
      .run(cycleA.fact.ref, cycleB.fact.ref, 'B supersedes A', now)
    harness.db
      .prepare(
        `INSERT INTO fact_events (fact_ref, action, target_ref, environment, note, origin, created_at)
         VALUES (?, 'supersede', ?, NULL, ?, 'agent', ?)`,
      )
      .run(cycleB.fact.ref, cycleA.fact.ref, 'A supersedes B', now)
    const cycleReport = await doctor(harness)
    const graphCheck = check(cycleReport, 'graph-cycles')
    expect(graphCheck.status).toBe('error')
    expect(graphCheck.count).toBeGreaterThan(0)
  })
})

function drivenClock(initial: string): { clock: () => Date; advance: (ms: number) => void } {
  let now = new Date(initial)
  return {
    clock: () => now,
    advance: (ms: number) => {
      now = new Date(now.getTime() + ms)
    },
  }
}

function dbRowsFromFile(file: string, sql: string): unknown[] {
  const db = openDatabaseReadOnly(file)
  try {
    return db.prepare(sql).all() as unknown[]
  } finally {
    db.close()
  }
}
