import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { ReadinessAssessment } from '../src/repositories/readiness.js'
import { type HarnessDump, importHarness } from '../src/repositories/transfer.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

async function seedStore(): Promise<void> {
  await harness.ok('task_create', { id: 'T1', title: 'root', spec: 'seed spec' })
  await harness.ok('task_create', { id: 'T2', title: 'child' })
  await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T1'] })
  await harness.ok('readiness_set', {
    taskId: 'T1',
    goal: 'seed the store',
    acceptance: 'seed spec',
    serves: ['T1'],
    outOfScope: ['none'],
    commands: ['pnpm test'],
  })
  await harness.ok('decision_append', {
    title: 'seed decision',
    body: 'keep the store append-only',
    category: 'process',
  })
  await harness.ok('session_log_add', {
    date: '2026-11-16',
    session: 'seed',
    outcome: 'seeded everything',
  })
  await harness.ok('handoff_set', { name: 'last-completed', body: 'seeding done' })
  await harness.ok('plan_put', { id: 'scope', title: 'Scope', content: 'the seed plan' })
  await harness.ok('fact_add', {
    kind: 'gotcha',
    title: 'wal checkpoint stalls',
    body: 'checkpoint blocks writers under load',
    links: [{ rel: 'affects', dst: 'entity:storage-layer' }],
  })
  await harness.ok('fact_confirm', { ref: 'F1', note: 're-observed' })
  await harness.ok('review_start', { taskId: 'T1', risk: 'exempt' })
  await harness.ok('review_close', { ref: 'CR1', verdict: 'exempt', summary: 'seeded review' })
}

async function seedTaskWithReferences(): Promise<void> {
  await seedStore()
  await harness.ok('session_log_add', {
    date: '2026-11-17',
    session: 'seed-followup',
    outcome: 'linked session',
    taskId: 'T1',
  })
}

async function dump(): Promise<HarnessDump> {
  return (await harness.ok('harness_export')) as HarnessDump
}

function withoutExportTimestamp(value: HarnessDump): HarnessDump {
  return { ...value, exportedAt: '' }
}

describe('harness_export', () => {
  it('returns the full store with a format tag, schema version and project identity', async () => {
    await seedStore()
    const result = await dump()
    expect(result.format).toBe('mcp-project-memory')
    expect(result.schemaVersion).toBe(21)
    expect(result.exportedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(result.project.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
    expect(result.project.name).toBe('default')
    expect(result.project.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(result.tasks).toHaveLength(2)
    expect(result.task_deps).toEqual([{ task_id: 'T2', depends_on: 'T1' }])
    expect(result.task_dep_history).toEqual([])
    expect(result.task_tombstones.map((row) => row.id).sort()).toEqual(['T1', 'T2'])
    expect(result.task_allocator).toEqual([{ id: 1, last_number: 2 }])
    expect(result.task_id_anomalies).toEqual([])
    expect(result.readiness_checks).toHaveLength(1)
    expect(result.decisions).toHaveLength(1)
    expect(result.session_log).toHaveLength(1)
    expect(result.handoff_sections).toHaveLength(1)
    expect(result.plan_sections).toHaveLength(1)
    expect(result.facts).toHaveLength(1)
    expect(result.fact_confirmations).toHaveLength(1)
    expect(result.entities.map((entity) => entity.name)).toEqual(['storage-layer'])
    expect(result.links).toHaveLength(1)
    expect(result.reviews).toHaveLength(1)
    expect(result.review_checks).toHaveLength(0)
  })
})

describe('harness_import', () => {
  it('restores a wiped store with replace mode', async () => {
    await seedStore()
    const result = await dump()

    harness.db.exec('DELETE FROM links')
    harness.db.exec('DELETE FROM fact_confirmations')
    harness.db.exec('DELETE FROM facts')
    harness.db.exec('DELETE FROM entities')
    harness.db.exec('DELETE FROM task_deps')
    harness.db.exec('DELETE FROM plan_sections')
    harness.db.exec('DELETE FROM handoff_sections')
    harness.db.exec('DELETE FROM session_log')
    harness.db.exec('DELETE FROM decisions')
    harness.db.exec('DELETE FROM tasks')
    expect((harness.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(0)

    const imported = (await harness.ok('harness_import', {
      data: result,
      mode: 'replace',
    })) as { mode: string; inserted: Record<string, number> }
    expect(imported.mode).toBe('replace')
    expect(imported.inserted.tasks).toBe(2)
    expect(imported.inserted.facts).toBe(1)
    expect(imported.inserted.reviews).toBe(1)
    expect(imported.inserted.readiness_checks).toBe(1)

    const readiness = (await harness.ok('readiness_get', { taskId: 'T1' })) as ReadinessAssessment
    expect(readiness.record).toMatchObject({
      taskId: 'T1',
      revision: 1,
      goal: 'seed the store',
      acceptance: 'seed spec',
      serves: ['T1'],
      commands: ['pnpm test'],
    })
    expect(readiness.canStart).toBe(true)

    const tasks = (await harness.ok('task_list', {})) as { tasks: { id: string }[] }
    expect(tasks.tasks.map((task) => task.id).sort()).toEqual(['T1', 'T2'])
    const next = (await harness.ok('task_next', {})) as { next: { id: string } | null }
    expect(next.next?.id).toBe('T1')
    const detail = (await harness.ok('fact_get', { ref: 'F1' })) as {
      confirmations: unknown[]
      links: unknown[]
    }
    expect(detail.confirmations).toHaveLength(1)
    expect(detail.links).toHaveLength(1)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(result))
  })

  it('round-trips a valid backup with replace mode over an existing store', async () => {
    await seedStore()
    const backup = await dump()
    await harness.ok('fact_add', {
      kind: 'insight',
      title: 'local addition',
      body: 'added after the backup',
    })
    await harness.ok('task_create', { id: 'T3', title: 'added after the backup' })

    await harness.ok('harness_import', { data: backup, mode: 'replace' })
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(backup))
  })

  it('assigns distinct project ids to new stores and adopts the source identity on an empty restore', async () => {
    await seedStore()
    const source = await dump()
    const other = await createTestHarness()
    try {
      const emptyBefore = (await other.ok('harness_export')) as HarnessDump
      expect(emptyBefore.project.id).not.toBe(source.project.id)

      const imported = (await other.ok('harness_import', {
        data: source,
        mode: 'replace',
      })) as { inserted: Record<string, number> }
      expect(imported.inserted.tasks).toBe(2)
      const restored = (await other.ok('harness_export')) as HarnessDump
      expect(restored.project).toEqual(source.project)
      expect(withoutExportTimestamp(restored)).toEqual(withoutExportTimestamp(source))
      const overview = (await other.ok('overview')) as { project: { id: string } }
      expect(overview.project.id).toBe(source.project.id)
    } finally {
      await other.dispose()
    }
  })

  it('requires confirmProjectId to replace a different non-empty project and previews the mismatch', async () => {
    await seedStore()
    const source = await dump()
    const other = await createTestHarness()
    try {
      await other.ok('task_create', { id: 'T1', title: 'other project root' })
      const before = (await other.ok('harness_export')) as HarnessDump
      expect(before.project.id).not.toBe(source.project.id)

      const missing = await other.err('harness_import', { data: source, mode: 'replace' })
      expect(missing).toContain('project identity mismatch')
      expect(missing).toContain(before.project.id)
      expect(missing).toContain(source.project.id)
      expect(missing).toContain(`confirmProjectId: "${source.project.id}"`)
      expect(missing).toContain('No changes were written')
      expect(withoutExportTimestamp((await other.ok('harness_export')) as HarnessDump)).toEqual(
        withoutExportTimestamp(before),
      )

      const wrong = await other.err('harness_import', {
        data: source,
        mode: 'replace',
        confirmProjectId: before.project.id,
      })
      expect(wrong).toContain('does not match dump project id')
      expect(withoutExportTimestamp((await other.ok('harness_export')) as HarnessDump)).toEqual(
        withoutExportTimestamp(before),
      )

      const confirmed = (await other.ok('harness_import', {
        data: source,
        mode: 'replace',
        confirmProjectId: source.project.id,
      })) as { inserted: Record<string, number> }
      expect(confirmed.inserted.tasks).toBe(2)
      expect(withoutExportTimestamp((await other.ok('harness_export')) as HarnessDump)).toEqual(
        withoutExportTimestamp(source),
      )
    } finally {
      await other.dispose()
    }
  })

  it('round-trips archived tasks, released edges, tombstones and allocator state into an empty store', async () => {
    await seedStore()
    await harness.ok('task_delete', { id: 'T1', force: true })
    const backup = await dump()
    expect(backup.task_dep_history).toHaveLength(1)
    expect(backup.tasks.find((row) => row.id === 'T1')?.archived_at).not.toBeNull()

    const other = await createTestHarness()
    try {
      await other.ok('harness_import', { data: backup, mode: 'replace' })
      expect(withoutExportTimestamp((await other.ok('harness_export')) as HarnessDump)).toEqual(
        withoutExportTimestamp(backup),
      )
      const survivor = (await other.ok('task_get', { id: 'T2' })) as {
        task: { id: string; archivedAt: string | null }
        dependsOn: string[]
      }
      expect(survivor.dependsOn).toEqual([])
      const archived = (await other.ok('task_get', { id: 'T1' })) as {
        task: { id: string; archivedAt: string | null }
      }
      expect(archived.task.archivedAt).not.toBeNull()

      const reuse = await other.err('task_create', { id: 'T1', title: 'reuse' })
      expect(reuse).toBe('conflict: task "T1" was archived; task ids are never reused')
      const next = (await other.ok('task_create', { title: 'after restore' })) as { id: string }
      expect(next.id).toBe('T3')
    } finally {
      await other.dispose()
    }
  })

  it('rejects a legacy dump with dangling task references before any write', async () => {
    await seedStore()
    const before = await dump()
    const dangling = {
      ...before,
      tasks: before.tasks.filter((row) => row.id !== 'T1'),
    }
    const error = await harness.err('harness_import', { data: dangling, mode: 'replace' })
    expect(error).toContain('task "T1" does not exist')
    expect(error).toContain('not a tombstone')
    expect(error).toContain('restore the missing task or remove the dangling reference')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
  })

  it('rejects malformed non-string task references before any write', async () => {
    await seedStore()
    const before = await dump()
    const cases: { label: string; mutate: (copy: HarnessDump) => void }[] = [
      {
        label: 'reviews.task_id',
        mutate: (copy) => {
          ;(copy.reviews[0] as Record<string, unknown>).task_id = 123
        },
      },
      {
        label: 'facts.task_id',
        mutate: (copy) => {
          ;(copy.facts[0] as Record<string, unknown>).task_id = 123
        },
      },
      {
        label: 'decisions.task_id',
        mutate: (copy) => {
          ;(copy.decisions[0] as Record<string, unknown>).task_id = 123
        },
      },
      {
        label: 'session_log.task_id',
        mutate: (copy) => {
          ;(copy.session_log[0] as Record<string, unknown>).task_id = 123
        },
      },
      {
        label: 'links.dst_id',
        mutate: (copy) => {
          const link = copy.links[0] as Record<string, unknown>
          link.dst_kind = 'task'
          link.dst_id = 123
        },
      },
      {
        label: 'task_deps.depends_on',
        mutate: (copy) => {
          ;(copy.task_deps[0] as Record<string, unknown>).depends_on = 123
        },
      },
      {
        label: 'task_dep_history.task_id',
        mutate: (copy) => {
          copy.task_dep_history.push({
            task_id: 123,
            depends_on: 'T1',
            released_at: '2026-12-22T00:00:00.000Z',
            reason: 'malformed-test',
          })
        },
      },
      {
        label: 'readiness_checks.task_id',
        mutate: (copy) => {
          ;(copy.readiness_checks[0] as Record<string, unknown>).task_id = 123
        },
      },
    ]
    for (const entry of cases) {
      const bad = structuredClone(before)
      entry.mutate(bad)
      const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
      expect(error, entry.label).toContain('must be a non-empty string task reference')
      expect(withoutExportTimestamp(await dump()), entry.label).toEqual(
        withoutExportTimestamp(before),
      )
    }
  })

  it('validates persisted review exemption decision_ref on import and preview', async () => {
    await seedStore()
    const before = await dump()
    const bad = structuredClone(before)
    ;(bad.reviews[0] as Record<string, unknown>).decision_ref = 'D99'
    const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
    expect(error).toContain('decision "D99" does not exist')
    expect(error).toContain('reviews[0].decision_ref')
    const preview = (await harness.ok('harness_import', { data: bad, mode: 'preview' })) as {
      conflicts: Record<string, number>
      conflictDetails: { table: string; key: string; reason: string }[]
    }
    expect(preview.conflicts.reviews).toBe(1)
    expect(preview.conflictDetails).toEqual([
      expect.objectContaining({
        table: 'reviews',
        key: 'reviews[0]',
        reason: expect.stringContaining('decision "D99" is missing or malformed'),
      }),
    ])
    expect(preview.conflictDetails[0]?.reason).toContain('reviews[0].decision_ref')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))

    const malformed = structuredClone(before)
    ;(malformed.reviews[0] as Record<string, unknown>).decision_ref = 'bad ref'
    expect(await harness.err('harness_import', { data: malformed, mode: 'replace' })).toContain(
      'must be a D-ref like D12',
    )

    const valid = structuredClone(before)
    ;(valid.reviews[0] as Record<string, unknown>).decision_ref = 'D1'
    await harness.ok('harness_import', { data: valid, mode: 'replace' })
    const restored = await dump()
    expect(restored.reviews[0]?.decision_ref).toBe('D1')
  })

  it('validates review head/diff/base scalar fields on replace and preview', async () => {
    await seedStore()
    const before = await dump()
    const cases: {
      label: string
      mutate: (review: Record<string, unknown>) => void
      expect: string
    }[] = [
      {
        label: 'head_sha whitespace',
        mutate: (review) => {
          review.head_sha = '   '
        },
        expect: 'head_sha must be null or a non-empty string',
      },
      {
        label: 'head_sha non-string',
        mutate: (review) => {
          review.head_sha = 123
        },
        expect: 'head_sha must be null or a non-empty string',
      },
      {
        label: 'diff_hash whitespace',
        mutate: (review) => {
          review.diff_hash = ' '
        },
        expect: 'diff_hash must be null or a non-empty string',
      },
      {
        label: 'diff_hash non-string',
        mutate: (review) => {
          review.diff_hash = 123
        },
        expect: 'diff_hash must be null or a non-empty string',
      },
      {
        label: 'base_sha blank',
        mutate: (review) => {
          review.base_sha = ''
        },
        expect: 'base_sha must be null or a non-empty string',
      },
      {
        label: 'base_ref non-string',
        mutate: (review) => {
          review.base_ref = 123
        },
        expect: 'base_ref must be null or a non-empty string',
      },
      {
        label: 'reviewer whitespace',
        mutate: (review) => {
          review.reviewer = '  '
        },
        expect: 'reviewer must be null or a non-empty string',
      },
      {
        label: 'summary non-string',
        mutate: (review) => {
          review.summary = 123
        },
        expect: 'summary must be null or a non-empty string',
      },
    ]
    for (const entry of cases) {
      const bad = structuredClone(before)
      entry.mutate(bad.reviews[0] as Record<string, unknown>)
      const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
      expect(error, entry.label).toContain(entry.expect)
      const preview = (await harness.ok('harness_import', { data: bad, mode: 'preview' })) as {
        conflicts: Record<string, number>
        conflictDetails: { table: string; key: string; reason: string }[]
      }
      expect(preview.conflicts.reviews, entry.label).toBe(1)
      expect(preview.conflictDetails[0]?.reason, entry.label).toContain(entry.expect)
      expect(withoutExportTimestamp(await dump()), entry.label).toEqual(
        withoutExportTimestamp(before),
      )
    }
  })

  it('rejects importing an active task that depends on an archived task', async () => {
    await seedStore()
    await harness.ok('task_delete', { id: 'T1', force: true })
    const before = await dump()
    const bad = structuredClone(before)
    bad.task_deps.push({ task_id: 'T2', depends_on: 'T1' })
    const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
    expect(error).toContain('active task "T2" cannot depend on archived task "T1"')
    expect(error).toContain('release the edge or archive the dependent')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
  })

  it('restores legacy dumps with both T1 and T01 task rows and reports the collision', async () => {
    await seedStore()
    const before = await dump()
    const withAlias = structuredClone(before)
    const first = withAlias.tasks[0] as Record<string, unknown>
    withAlias.tasks.push({ ...first, id: 'T01' })
    await harness.ok('harness_import', { data: withAlias, mode: 'replace' })
    const restored = await dump()
    expect(restored.tasks.map((row) => row.id)).toEqual(['T01', 'T1', 'T2'])
    expect(restored.task_tombstones.map((row) => row.id).sort()).toEqual(['T01', 'T1', 'T2'])
    expect(restored.task_id_anomalies).toHaveLength(2)
    const anomalyText = restored.task_id_anomalies
      .map((row) => `${row.task_id} ${row.detail}`)
      .join(' | ')
    expect(anomalyText).toContain('T01')
    expect(anomalyText).toContain('T1')
    expect(restored.task_allocator).toEqual(before.task_allocator)
    const next = (await harness.ok('task_create', { title: 'after legacy alias restore' })) as {
      id: string
    }
    expect(next.id).toBe('T3')
    expect(await harness.err('task_create', { id: 'T1', title: 'reuse' })).toBe(
      'conflict: task "T1" already exists',
    )
    expect(await harness.err('task_create', { id: 'T01', title: 'reuse' })).toBe(
      'conflict: task "T01" already exists',
    )
  })

  it('reports an imported task/tombstone numeric collision without guessing', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'legacy styled task' })
    const original = await dump()
    expect(original.task_id_anomalies).toEqual([])
    const legacy = structuredClone(original)
    ;(legacy.tasks[0] as Record<string, unknown>).id = 'T01'
    await harness.ok('harness_import', { data: legacy, mode: 'replace' })
    const restored = await dump()
    expect(restored.tasks.map((row) => row.id)).toEqual(['T01'])
    expect(restored.task_tombstones.map((row) => row.id).sort()).toEqual(['T01', 'T1'])
    expect(restored.task_id_anomalies).toHaveLength(2)
    const anomalyText = restored.task_id_anomalies
      .map((row) => `${row.task_id} ${row.detail}`)
      .join(' | ')
    expect(anomalyText).toContain('numeric task identity T01 collides with T1')
    expect(anomalyText).toContain('numeric task identity T1 collides with T01')
    expect(restored.task_allocator).toEqual([{ id: 1, last_number: 1 }])
    const next = (await harness.ok('task_create', { title: 'safe allocation' })) as { id: string }
    expect(next.id).toBe('T2')
    expect(await harness.err('task_create', { id: 'T1', title: 'reuse' })).toBe(
      'conflict: task "T1" is reserved by history; task ids are never reused',
    )
  })

  it('rejects a readiness row whose task_id is only a tombstone', async () => {
    await seedStore()
    const before = await dump()
    const bad = structuredClone(before)
    bad.task_tombstones.push({
      id: 'T9',
      source: 'legacy-test',
      created_at: '2026-12-22T00:00:00.000Z',
    })
    ;(bad.readiness_checks[0] as Record<string, unknown>).task_id = 'T9'
    const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
    expect(error).toContain('readiness_checks[0].task_id')
    expect(error).toContain('not a tombstone')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
  })

  it('rejects merging unrelated project histories before any write so independent F1 stores cannot mix evidence', async () => {
    await seedStore()
    const other = await createTestHarness()
    try {
      await other.ok('fact_add', {
        kind: 'gotcha',
        title: 'android release stalls',
        body: 'android evidence belongs to the other store',
      })
      await other.ok('fact_confirm', { ref: 'F1', note: 'android re-observed' })
      await other.ok('fact_link', {
        src: 'fact:F1',
        rel: 'affects',
        dst: 'entity:android-release',
      })
      await other.ok('task_create', { id: 'T9', title: 'android task', spec: 'android spec' })
      await other.ok('task_update', { id: 'T9', status: 'in-progress' })
      const otherReview = (await other.ok('review_start', {
        taskId: 'T9',
        risk: 'low',
        oracle: 'android spec',
        reviewer: 'android-reviewer',
        changedPaths: ['docs/android.md'],
        linesChanged: 1,
      })) as { ref: string }
      await other.ok('review_record_findings', {
        ref: otherReview.ref,
        findings: [
          {
            lens: 'correctness',
            title: 'android finding',
            file: 'src/android.ts',
            line: 7,
            claim: 'android claim',
            failureMode: 'android failure',
            evidence: 'src/android.ts:7',
          },
        ],
      })
      const incoming = (await other.ok('harness_export')) as HarnessDump
      const before = await dump()

      const error = await harness.err('harness_import', { data: incoming, mode: 'merge' })
      expect(error).toContain('cannot merge unrelated project histories')
      expect(error).toContain('same project UUID')
      expect(error).toContain('replace')
      expect(error).toContain(`confirmProjectId: "${incoming.project.id}"`)
      expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))

      const detail = (await harness.ok('fact_get', { ref: 'F1' })) as {
        fact: { title: string }
        confirmations: unknown[]
        links: unknown[]
      }
      expect(detail.fact.title).toBe('wal checkpoint stalls')
      expect(detail.confirmations).toHaveLength(1)
      expect(detail.links).toHaveLength(1)
      const reviews = (await harness.ok('review_list', {})) as { reviews: { ref: string }[] }
      expect(reviews.reviews.map((review) => review.ref)).toEqual(['CR1'])
      const reviewDetail = (await harness.ok('review_get', { ref: 'CR1' })) as {
        findings: unknown[]
        checks: unknown[]
        coverage: unknown[]
      }
      expect(reviewDetail.findings).toEqual([])
      expect(reviewDetail.checks).toEqual([])
      expect(reviewDetail.coverage).toEqual([])
    } finally {
      await other.dispose()
    }
  })

  it('previews a compatible same-project merge without writes and merges with idempotent replay', async () => {
    await seedStore()
    const base = await dump()
    const twin = await createTestHarness()
    try {
      await twin.ok('harness_import', { data: base, mode: 'replace' })
      await twin.ok('task_create', { id: 'T3', title: 'branch addition', spec: 'branch spec' })
      await twin.ok('fact_add', {
        kind: 'insight',
        title: 'branch fact',
        body: 'added on the compatible branch',
        links: [{ rel: 'affects', dst: 'entity:branch-layer' }],
      })
      await twin.ok('fact_confirm', { ref: 'F2', note: 'branch re-observed' })
      await twin.ok('decision_append', {
        title: 'branch decision',
        body: 'branch-compatible rule',
        category: 'process',
      })
      const incoming = (await twin.ok('harness_export')) as HarnessDump
      const before = await dump()

      const preview = (await harness.ok('harness_import', {
        data: incoming,
        mode: 'preview',
      })) as {
        mode: string
        inserted: Record<string, number>
        skipped: Record<string, number>
        updated: Record<string, number>
        conflicts: Record<string, number>
        conflictDetails: unknown[]
      }
      expect(preview.mode).toBe('preview')
      expect(preview.inserted.tasks).toBe(1)
      expect(preview.skipped.tasks).toBe(2)
      expect(preview.inserted.facts).toBe(1)
      expect(preview.skipped.facts).toBe(1)
      expect(preview.inserted.decisions).toBe(1)
      expect(preview.skipped.decisions).toBe(1)
      expect(preview.updated.task_allocator).toBe(1)
      expect(preview.skipped.task_allocator).toBe(0)
      expect(preview.conflicts.facts ?? 0).toBe(0)
      expect(preview.conflictDetails).toEqual([])
      expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))

      const merged = (await harness.ok('harness_import', {
        data: incoming,
        mode: 'merge',
      })) as {
        mode: string
        inserted: Record<string, number>
        skipped: Record<string, number>
        updated: Record<string, number>
        conflicts: Record<string, number>
      }
      expect(merged.mode).toBe('merge')
      expect(merged.inserted.tasks).toBe(1)
      expect(merged.skipped.tasks).toBe(2)
      expect(merged.inserted.facts).toBe(1)
      expect(merged.skipped.facts).toBe(1)
      expect(merged.updated.task_allocator).toBe(1)
      expect(merged.conflicts.facts).toBe(0)
      expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(incoming))
      const detail = (await harness.ok('fact_get', { ref: 'F2' })) as {
        fact: { title: string }
        confirmations: unknown[]
        links: unknown[]
      }
      expect(detail.fact.title).toBe('branch fact')
      expect(detail.confirmations).toHaveLength(1)
      expect(detail.links).toHaveLength(1)

      const replay = (await harness.ok('harness_import', {
        data: incoming,
        mode: 'merge',
      })) as {
        inserted: Record<string, number>
        skipped: Record<string, number>
        updated: Record<string, number>
        conflicts: Record<string, number>
      }
      expect(Object.values(replay.inserted).every((count) => count === 0)).toBe(true)
      expect(Object.values(replay.updated).every((count) => count === 0)).toBe(true)
      expect(replay.skipped.tasks).toBe(3)
      expect(replay.skipped.facts).toBe(2)
      expect(replay.skipped.task_allocator).toBe(1)
      expect(replay.conflicts.facts).toBe(0)
      expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(incoming))
    } finally {
      await twin.dispose()
    }
  })

  it('rejects divergent same-ID merge rows, ambiguous ancestry and inconsistent children atomically', async () => {
    await seedStore()
    const base = await dump()
    const divergent = structuredClone(base)
    ;(divergent.tasks[0] as Record<string, unknown>).title = 'a different title'
    const preview = (await harness.ok('harness_import', {
      data: divergent,
      mode: 'preview',
    })) as {
      conflicts: Record<string, number>
      conflictDetails: { table: string; reason: string }[]
    }
    expect(preview.conflicts.tasks).toBe(1)
    expect(
      preview.conflictDetails.some((detail) => detail.reason.includes('divergent tasks row')),
    ).toBe(true)
    const before = await dump()
    expect(withoutExportTimestamp(before)).toEqual(withoutExportTimestamp(base))
    const error = await harness.err('harness_import', { data: divergent, mode: 'merge' })
    expect(error).toContain('divergent tasks row')
    expect(error).toContain('title')
    expect(error).toContain('No changes were written')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(base))

    const ambiguous = structuredClone(base)
    const templateTask = ambiguous.tasks[0] as Record<string, unknown>
    const templateTombstone = ambiguous.task_tombstones[0] as Record<string, unknown>
    ambiguous.tasks.push({ ...templateTask, id: 'T01', title: 'padded alias' })
    ambiguous.task_tombstones.push({ ...templateTombstone, id: 'T01' })
    const ancestry = await harness.err('harness_import', { data: ambiguous, mode: 'merge' })
    expect(ancestry).toContain('ambiguous task ancestry')
    expect(ancestry).toContain('T01')
    expect(ancestry).toContain('T1')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(base))

    const missingChild = structuredClone(base)
    missingChild.review_checks.push({
      id: 99,
      review_ref: 'CR9',
      round: 1,
      name: 'lint',
      command: 'pnpm lint',
      exit_code: 0,
      output_digest: null,
      output_excerpt: null,
      created_at: '2026-12-22T00:00:00.000Z',
    })
    const missing = await harness.err('harness_import', { data: missingChild, mode: 'merge' })
    expect(missing).toContain('review "CR9" does not exist')
    expect(missing).toContain('review_checks[0].review_ref')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(base))

    const inconsistent = structuredClone(base)
    const review = inconsistent.reviews[0] as Record<string, unknown>
    inconsistent.reviews.push({ ...review, id: 2, ref: 'CR2', task_id: 'T2' })
    inconsistent.review_findings.push({
      id: 1,
      review_ref: 'CR1',
      round: 1,
      seq: 1,
      fingerprint: 'fp-1',
      class_key: null,
      lens: 'correctness',
      severity: 'minor',
      status: 'candidate',
      title: 'finding',
      file: 'src/a.ts',
      line: 1,
      claim: 'claim',
      failure_mode: 'mode',
      evidence: 'evidence',
      introduced_by_diff: 1,
      confidence: 0.5,
      refuter: null,
      rebuttal: null,
      votes_for: 0,
      votes_against: 0,
      one_fact_that_would_overturn: null,
      class_scan: null,
      resolution: null,
      decision_ref: null,
      fixed_round: null,
      created_at: '2026-12-22T00:00:00.000Z',
      updated_at: '2026-12-22T00:00:00.000Z',
      closed_at: null,
    })
    inconsistent.review_refutations.push({
      id: 1,
      review_ref: 'CR2',
      finding_id: 1,
      round: 1,
      refuter: 'skeptic',
      verdict: 'confirmed',
      reasoning: 'confirmed',
      kill_strategy: 'tried',
      evidence: 'evidence',
      severity: 'minor',
      one_fact_that_would_overturn: null,
      repro: null,
      created_at: '2026-12-22T00:00:00.000Z',
    })
    const childError = await harness.err('harness_import', { data: inconsistent, mode: 'merge' })
    expect(childError).toContain('inconsistent child')
    expect(childError).toContain('finding 1')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(base))

    const childPreview = (await harness.ok('harness_import', {
      data: inconsistent,
      mode: 'preview',
    })) as {
      conflicts: Record<string, number>
      conflictDetails: { table: string; reason: string }[]
    }
    expect(childPreview.conflicts.review_refutations).toBe(1)
    expect(
      childPreview.conflictDetails.some((detail) => detail.reason.includes('inconsistent child')),
    ).toBe(true)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(base))
  })

  it('validates entities, links and fact confirmations in replace, merge and preview', async () => {
    await seedStore()
    const base = await dump()
    const cases: {
      label: string
      table: string
      expected: string
      mutate: (copy: HarnessDump) => void
    }[] = [
      {
        label: 'dangling entity link',
        table: 'links',
        expected: 'entity "ghost" does not exist',
        mutate: (copy) => {
          copy.links.push({
            src_kind: 'fact',
            src_id: 'F1',
            rel: 'affects',
            dst_kind: 'entity',
            dst_id: 'ghost',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
      },
      {
        label: 'mixed-case entity row',
        table: 'entities',
        expected: 'must be normalized lowercase',
        mutate: (copy) => {
          copy.entities.push({
            id: 99,
            name: 'Storage-Layer',
            kind: 'concept',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
      },
      {
        label: 'malformed entity row',
        table: 'entities',
        expected: 'malformed',
        mutate: (copy) => {
          copy.entities.push({
            id: 99,
            name: 'bad entity!',
            kind: 'concept',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
      },
      {
        label: 'invalid link rel',
        table: 'links',
        expected: 'must be a lowercase slug',
        mutate: (copy) => {
          copy.links.push({
            src_kind: 'fact',
            src_id: 'F1',
            rel: 'Bad Rel',
            dst_kind: 'entity',
            dst_id: 'storage-layer',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
      },
      {
        label: 'dangling fact confirmation',
        table: 'fact_confirmations',
        expected: 'fact "F9" does not exist',
        mutate: (copy) => {
          copy.fact_confirmations.push({
            id: 99,
            fact_ref: 'F9',
            confirmed_at: '2026-12-22T00:00:00.000Z',
            note: 'dangling',
          })
        },
      },
      {
        label: 'duplicate fact confirmation id',
        table: 'fact_confirmations',
        expected: 'duplicates fact_confirmations[0]',
        mutate: (copy) => {
          copy.fact_confirmations.push({
            ...(copy.fact_confirmations[0] as Record<string, unknown>),
          })
        },
      },
    ]
    for (const entry of cases) {
      const bad = structuredClone(base)
      entry.mutate(bad)
      const replaceError = await harness.err('harness_import', { data: bad, mode: 'replace' })
      expect(replaceError, `${entry.label} replace`).toContain(entry.expected)
      expect(withoutExportTimestamp(await dump()), `${entry.label} replace unchanged`).toEqual(
        withoutExportTimestamp(base),
      )
      const mergeError = await harness.err('harness_import', { data: bad, mode: 'merge' })
      expect(mergeError, `${entry.label} merge`).toContain(entry.expected)
      expect(withoutExportTimestamp(await dump()), `${entry.label} merge unchanged`).toEqual(
        withoutExportTimestamp(base),
      )
      const preview = (await harness.ok('harness_import', {
        data: bad,
        mode: 'preview',
      })) as {
        inserted: Record<string, number>
        conflicts: Record<string, number>
        conflictDetails: { table: string; reason: string }[]
      }
      expect(
        preview.conflicts[entry.table],
        `${entry.label} preview conflict`,
      ).toBeGreaterThanOrEqual(1)
      expect(preview.inserted[entry.table], `${entry.label} preview insert`).toBe(0)
      expect(
        preview.conflictDetails.some((detail) => detail.reason.includes(entry.expected)),
        `${entry.label} preview detail`,
      ).toBe(true)
      expect(withoutExportTimestamp(await dump()), `${entry.label} preview unchanged`).toEqual(
        withoutExportTimestamp(base),
      )
    }
  })

  it('rejects merge and preview when existing target rows have dangling links or entities', async () => {
    await seedStore()
    const base = await dump()
    harness.db.exec(
      `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at)
       VALUES ('fact', 'F1', 'affects', 'entity', 'ghost', '2026-12-22T00:00:00.000Z')`,
    )
    const before = await dump()
    const preview = (await harness.ok('harness_import', {
      data: base,
      mode: 'preview',
    })) as {
      conflicts: Record<string, number>
      conflictDetails: { reason: string }[]
    }
    expect(preview.conflicts.links).toBe(1)
    expect(preview.conflictDetails.some((detail) => detail.reason.includes('ghost'))).toBe(true)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
    const error = await harness.err('harness_import', { data: base, mode: 'merge' })
    expect(error).toContain('entity "ghost" does not exist')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))

    harness.db.exec(
      `INSERT INTO entities (id, name, kind, created_at)
       VALUES (99, 'BadEntity', 'concept', '2026-12-22T00:00:00.000Z')`,
    )
    const withBadEntity = await dump()
    const entityPreview = (await harness.ok('harness_import', {
      data: base,
      mode: 'preview',
    })) as { conflicts: Record<string, number>; conflictDetails: { reason: string }[] }
    expect(entityPreview.conflicts.entities).toBeGreaterThanOrEqual(1)
    expect(
      entityPreview.conflictDetails.some((detail) =>
        detail.reason.includes('normalized lowercase'),
      ),
    ).toBe(true)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(withBadEntity))
    const entityError = await harness.err('harness_import', { data: base, mode: 'merge' })
    expect(entityError).toContain('normalized lowercase')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(withBadEntity))
  })

  it('validates reference classes, cycles and malformed refs before writing', async () => {
    await seedTaskWithReferences()
    const before = await dump()
    const cases: { label: string; mutate: (copy: HarnessDump) => void; expect: string[] }[] = [
      {
        label: 'task deps cycle',
        mutate: (copy) => {
          copy.task_deps.push({ task_id: 'T1', depends_on: 'T2' })
        },
        expect: ['task_deps cycle', 'T1 → T2 → T1'],
      },
      {
        label: 'self dependency',
        mutate: (copy) => {
          copy.task_deps.push({ task_id: 'T1', depends_on: 'T1' })
        },
        expect: ['task_deps cycle', 'T1 → T1'],
      },
      {
        label: 'task dep history missing parent',
        mutate: (copy) => {
          copy.task_dep_history.push({
            task_id: 'T9',
            depends_on: 'T1',
            released_at: '2026-12-22T00:00:00.000Z',
            reason: 'test',
          })
        },
        expect: ['task "T9" does not exist', 'task_dep_history'],
      },
      {
        label: 'facts supersedes missing parent',
        mutate: (copy) => {
          ;(copy.facts[0] as Record<string, unknown>).supersedes = 'F9'
        },
        expect: ['fact "F9" does not exist', 'facts[0].supersedes'],
      },
      {
        label: 'facts supersedes malformed ref',
        mutate: (copy) => {
          ;(copy.facts[0] as Record<string, unknown>).supersedes = 'X1'
        },
        expect: ['facts[0]: supersedes', 'must be an F-ref'],
      },
      {
        label: 'facts supersedes cycle',
        mutate: (copy) => {
          const first = copy.facts[0] as Record<string, unknown>
          first.supersedes = 'F2'
          copy.facts.push({ ...first, id: 2, ref: 'F2', title: 'second', supersedes: 'F1' })
        },
        expect: ['facts supersedes cycle', 'F1 → F2 → F1'],
      },
      {
        label: 'decisions supersedes missing parent',
        mutate: (copy) => {
          ;(copy.decisions[0] as Record<string, unknown>).supersedes = 'D9'
        },
        expect: ['decision "D9" does not exist', 'decisions[0].supersedes'],
      },
      {
        label: 'decision supersedes cycle',
        mutate: (copy) => {
          const first = copy.decisions[0] as Record<string, unknown>
          first.supersedes = 'D2'
          copy.decisions.push({
            ...first,
            id: 2,
            ref: 'D2',
            title: 'second decision',
            supersedes: 'D1',
          })
        },
        expect: ['decisions supersedes cycle', 'D1 → D2 → D1'],
      },
      {
        label: 'links missing fact parent',
        mutate: (copy) => {
          copy.links.push({
            src_kind: 'fact',
            src_id: 'F9',
            rel: 'affects',
            dst_kind: 'entity',
            dst_id: 'svc',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
        expect: ['fact "F9" does not exist', 'links[1].src_id', 'dangling link'],
      },
      {
        label: 'links mixed-case entity reference',
        mutate: (copy) => {
          copy.links.push({
            src_kind: 'entity',
            src_id: 'Bad Entity!',
            rel: 'affects',
            dst_kind: 'entity',
            dst_id: 'svc',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
        expect: ['mixed-case or non-normalized entity reference', 'links[1].src_id'],
      },
      {
        label: 'links invalid kind',
        mutate: (copy) => {
          copy.links.push({
            src_kind: 'file',
            src_id: 'a.ts',
            rel: 'affects',
            dst_kind: 'entity',
            dst_id: 'svc',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
        expect: ['links[1].src_kind', 'must be one of'],
      },
      {
        label: 'review children missing finding parent',
        mutate: (copy) => {
          copy.review_refutations.push({
            id: 1,
            review_ref: 'CR1',
            finding_id: 999,
            round: 1,
            refuter: 'skeptic',
            verdict: 'confirmed',
            reasoning: 'confirmed',
            kill_strategy: 'tried',
            evidence: 'evidence',
            severity: 'minor',
            one_fact_that_would_overturn: null,
            repro: null,
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
        expect: [
          'finding "999" does not exist',
          'review_refutations[0].finding_id',
          'dangling refutation',
        ],
      },
      {
        label: 'session log missing task parent',
        mutate: (copy) => {
          copy.session_log.push({
            id: 3,
            date: '2026-12-22',
            session: 'bad',
            outcome: 'dangling',
            task_id: 'T9',
          })
        },
        expect: ['task "T9" does not exist', 'session_log[2].task_id'],
      },
      {
        label: 'session log malformed task ref',
        mutate: (copy) => {
          ;(copy.session_log[0] as Record<string, unknown>).task_id = 'bad task'
        },
        expect: ['session_log[0].task_id', 'malformed or ambiguous task reference'],
      },
      {
        label: 'task anomaly malformed row',
        mutate: (copy) => {
          copy.task_id_anomalies.push({
            id: 1,
            task_id: 'T9',
            source: 'legacy',
            detail: '',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
        expect: ['task_id_anomalies[0]: detail must be a non-empty string'],
      },
      {
        label: 'archive tombstone malformed id',
        mutate: (copy) => {
          copy.task_tombstones.push({
            id: 'bad task',
            source: 'legacy',
            created_at: '2026-12-22T00:00:00.000Z',
          })
        },
        expect: ['task_tombstones[2]: id "bad task" is a malformed or ambiguous task id'],
      },
    ]
    for (const entry of cases) {
      const bad = structuredClone(before)
      entry.mutate(bad)
      const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
      for (const expected of entry.expect) {
        expect(error, entry.label).toContain(expected)
      }
      expect(withoutExportTimestamp(await dump()), entry.label).toEqual(
        withoutExportTimestamp(before),
      )
    }
  })

  it('rejects a foreign format, a mismatched schema version and malformed payloads', async () => {
    await seedStore()
    const result = await dump()

    const badFormat = await harness.err('harness_import', {
      data: { ...result, format: 'other' },
      mode: 'replace',
    })
    expect(badFormat).toContain('Input validation error')

    let repositoryFormatError = ''
    try {
      importHarness(
        harness.db,
        { ...result, format: 'other' } as unknown as Parameters<typeof importHarness>[1],
        'replace',
      )
    } catch (error) {
      repositoryFormatError = error instanceof Error ? error.message : String(error)
    }
    expect(repositoryFormatError).toContain('dump format "other" is not mcp-project-memory')
    expect(repositoryFormatError).toContain('valid backup')
    expect(repositoryFormatError).toContain('no changes were written')

    const futureSchema = await harness.err('harness_import', {
      data: { ...result, schemaVersion: 999 },
      mode: 'replace',
    })
    expect(futureSchema).toContain('dump schema version 999 is newer than this server (21)')
    expect(futureSchema).toContain('upgrade this server')
    expect(futureSchema).toContain('schema 999')
    expect(futureSchema).toContain('backup')
    expect(futureSchema).toContain('no changes were written')

    const oldSchema = await harness.err('harness_import', {
      data: { ...result, schemaVersion: 1 },
      mode: 'preview',
    })
    expect(oldSchema).toContain('dump schema version 1 is older than this server (21)')
    expect(oldSchema).toContain('upgrade the server')
    expect(oldSchema).toContain('no changes were written')

    expect(
      await harness.err('harness_import', {
        data: { ...result, facts: 'nope' },
        mode: 'replace',
      }),
    ).toContain('Invalid')

    expect(await harness.err('harness_import', { data: result, mode: 'sideways' })).toContain(
      'Invalid',
    )
  })

  it('returns the original import error for a column named sqlite_busy', async () => {
    await seedStore()
    const result = await dump()
    result.tasks = result.tasks.map((row) => ({ ...row, sqlite_busy: 'x' }))

    const error = await harness.err('harness_import', { data: result, mode: 'replace' })
    expect(error.startsWith('invalid: import failed on table "tasks":')).toBe(true)
    expect(error).toContain('sqlite_busy')
    expect(error).not.toContain('database is busy')
    expect((harness.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(2)
  })

  it('rolls back the whole import when any row fails', async () => {
    await seedStore()
    const before = await dump()
    const result = await dump()
    result.tasks.push({
      id: 'T-broken',
      title: 'broken row',
      status: null,
      blocked_reason: null,
      spec: '',
      created_at: '2026-11-16T00:00:00.000Z',
      updated_at: '2026-11-16T00:00:00.000Z',
    })

    const error = await harness.err('harness_import', { data: result, mode: 'replace' })
    expect(error).toContain('import failed on table "tasks"')
    expect((harness.db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(2)
    expect((harness.db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number }).n).toBe(1)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
  })

  it('restores archive, forced archive, re-drills and full review history with no counter reuse', async () => {
    const spec = 'AC1: archived work restores with its drills and review history'
    await harness.ok('task_create', { id: 'T1', title: 'reviewed task', spec })
    await harness.ok('task_create', { id: 'T2', title: 'dependent task', spec })
    await harness.ok('task_create', { id: 'T3', title: 'dependency task', spec })
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T3'] })
    await harness.ok('decision_append', {
      title: 'allow restore test decision',
      body: 'decision referenced by review resolution',
      category: 'process',
    })
    await harness.ok('fact_add', {
      kind: 'gotcha',
      title: 'restore quirk',
      body: 'archive order matters',
      links: [{ rel: 'affects', dst: 'entity:restore-layer' }],
    })
    await harness.ok('fact_confirm', { ref: 'F1', note: 'observed before backup' })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'restore the archive',
      acceptance: spec,
      serves: ['T1'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'restore the archive after re-drill',
      acceptance: spec,
      serves: ['T1', 'F1', 'D1'],
      outOfScope: ['none'],
      commands: ['pnpm test', 'pnpm lint'],
    })
    await harness.ok('task_delete', { id: 'T3', force: true })
    await harness.ok('task_delete', { id: 'T2' })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    const review = (await harness.ok('review_start', {
      taskId: 'T1',
      risk: 'low',
      oracle: spec,
      reviewer: 'reviewer-1',
      headSha: 'head-1',
      diffHash: 'diff-1',
      changedPaths: ['docs/restore.md'],
      linesChanged: 1,
    })) as { ref: string }
    const findingResult = (await harness.ok('review_record_findings', {
      ref: review.ref,
      findings: [
        {
          lens: 'correctness',
          title: 'waived finding',
          file: 'src/restore.ts',
          line: 12,
          claim: 'restore could drop a row',
          failureMode: 'dropped row',
          evidence: 'src/restore.ts:12',
        },
      ],
    })) as { recorded: { id: number }[] }
    const findingId = findingResult.recorded[0]?.id as number
    await harness.ok('review_refute', {
      ref: review.ref,
      verdicts: [
        {
          findingId,
          refuter: 'skeptic-1',
          verdict: 'confirmed',
          reasoning: 'traced the restore path',
          killStrategy: 'checked for an upstream guard',
          evidence: 'src/restore.ts:12',
        },
      ],
    })
    await harness.ok('review_resolve', {
      ref: review.ref,
      resolutions: [
        {
          findingId,
          status: 'waived',
          reason: 'accepted for this release',
          decisionRef: 'D1',
        },
      ],
    })
    await harness.ok('review_check', {
      ref: review.ref,
      checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
    })
    await harness.ok('review_coverage', {
      ref: review.ref,
      coverage: [
        {
          lens: 'correctness',
          filesExamined: 'src/restore.ts',
          result: 'clean',
          evidence: 'read restore path',
        },
      ],
    })
    await harness.ok('review_close', {
      ref: review.ref,
      headSha: 'head-1',
      diffHash: 'diff-1',
      summary: 'restored history verified',
    })
    await harness.ok('session_log_add', {
      date: '2026-11-18',
      session: 'restore-seed',
      outcome: 'seeded archive and review history',
      taskId: 'T1',
    })
    const backup = await dump()
    expect(backup.readiness_checks).toHaveLength(2)
    expect(backup.task_dep_history).toHaveLength(1)
    expect(backup.reviews).toHaveLength(1)
    expect(backup.review_findings).toHaveLength(1)
    expect(backup.review_refutations).toHaveLength(1)
    expect(backup.review_checks).toHaveLength(1)
    expect(backup.review_coverage).toHaveLength(1)

    const other = await createTestHarness()
    try {
      await other.ok('harness_import', { data: backup, mode: 'replace' })
      expect(withoutExportTimestamp((await other.ok('harness_export')) as HarnessDump)).toEqual(
        withoutExportTimestamp(backup),
      )
      const readiness = (await other.ok('readiness_get', { taskId: 'T1' })) as ReadinessAssessment
      expect(readiness.record?.revision).toBe(2)
      expect(readiness.record?.serves).toEqual(['T1', 'F1', 'D1'])
      const archived = (await other.ok('task_get', { id: 'T3' })) as {
        task: { archivedAt: string | null }
        dependsOn: string[]
      }
      expect(archived.task.archivedAt).not.toBeNull()
      expect(archived.dependsOn).toEqual([])
      const detail = (await other.ok('review_get', { ref: 'CR1' })) as {
        review: { verdict: string }
        findings: { status: string; refutations: unknown[] }[]
        checks: unknown[]
        coverage: unknown[]
      }
      expect(detail.review.verdict).toBe('verified-with-waivers')
      expect(detail.findings[0]?.status).toBe('waived')
      expect(detail.findings[0]?.refutations).toHaveLength(1)
      expect(detail.checks).toHaveLength(1)
      expect(detail.coverage).toHaveLength(1)

      const nextTask = (await other.ok('task_create', { title: 'after restore' })) as { id: string }
      expect(nextTask.id).toBe('T4')
      const nextDecision = (await other.ok('decision_append', {
        title: 'after restore decision',
        body: 'must not reuse D1',
      })) as { ref: string }
      expect(nextDecision.ref).toBe('D2')
      const nextFact = (await other.ok('fact_add', {
        kind: 'note',
        title: 'after restore fact',
        body: 'must not reuse F1',
      })) as { fact: { ref: string } }
      expect(nextFact.fact.ref).toBe('F2')
      const nextReview = (await other.ok('review_start', {
        taskId: nextTask.id,
        risk: 'exempt',
      })) as { ref: string }
      expect(nextReview.ref).toBe('CR2')
      expect(await other.err('task_create', { id: 'T3', title: 'reuse archived' })).toBe(
        'conflict: task "T3" was archived; task ids are never reused',
      )
      expect(await other.err('task_create', { id: 'T2', title: 'reuse archived' })).toBe(
        'conflict: task "T2" was archived; task ids are never reused',
      )
    } finally {
      await other.dispose()
    }
  })

  it('round-trips review snapshots, cycles and revocations through export and import', async () => {
    const spec = 'AC: review cycles survive export and restore'
    await harness.ok('task_create', { id: 'T1', title: 'cycle task', spec })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'prove review cycles',
      acceptance: spec,
      serves: ['T1'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    const first = (await harness.ok('review_start', {
      taskId: 'T1',
      risk: 'low',
      headSha: 'head-1',
      diffHash: 'diff-1',
      oracle: spec,
      reviewer: 'reviewer-1',
      freshContext: true,
      changedPaths: ['docs/cycles.md'],
      linesChanged: 10,
    })) as {
      ref: string
      cycle: number
      taskSpecHash: string
      taskSpecSnapshot: string
      readinessRevision: number | null
      linesChanged: number
      legacy: boolean
      revokedAt: string | null
    }
    expect(first).toMatchObject({
      ref: 'CR1',
      cycle: 1,
      taskSpecSnapshot: spec,
      readinessRevision: 1,
      linesChanged: 10,
      legacy: false,
      revokedAt: null,
    })
    await harness.ok('review_coverage', {
      ref: 'CR1',
      coverage: [
        { lens: 'correctness', filesExamined: 'src/x.ts', result: 'clean', evidence: 'read' },
      ],
    })
    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
    })
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' })
    await harness.ok('task_update', {
      id: 'T1',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    const second = (await harness.ok('review_start', {
      taskId: 'T1',
      risk: 'medium',
      headSha: 'head-2',
      diffHash: 'diff-2',
      oracle: spec,
      reviewer: 'reviewer-1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
    })) as {
      ref: string
      cycle: number
      riskJustification: string | null
      revokedAt: string | null
      linesChanged: number
    }
    expect(second).toMatchObject({
      ref: 'CR2',
      cycle: 2,
      riskJustification: null,
      revokedAt: null,
      linesChanged: 10,
    })

    const backup = await dump()
    expect(backup.reviews).toHaveLength(2)
    expect(backup.review_checks[0]).toMatchObject({
      review_ref: 'CR1',
      round: 1,
      command: 'pnpm test',
      head_sha: 'head-1',
      diff_hash: 'diff-1',
    })
    const firstRow = backup.reviews[0] as Record<string, unknown>
    const secondRow = backup.reviews[1] as Record<string, unknown>
    expect(firstRow).toMatchObject({
      ref: 'CR1',
      cycle: 1,
      legacy: 0,
      task_spec_snapshot: spec,
      readiness_revision: 1,
      lines_changed: 10,
      risk_justification: null,
    })
    expect(firstRow.revoked_at).not.toBeNull()
    expect(firstRow.task_spec_hash).toBe(first.taskSpecHash)
    expect(secondRow).toMatchObject({
      ref: 'CR2',
      cycle: 2,
      legacy: 0,
      task_spec_snapshot: spec,
      readiness_revision: 1,
      lines_changed: 10,
      diff_hash: 'diff-2',
      revoked_at: null,
      revoked_reason: null,
      risk_justification: null,
    })

    const other = await createTestHarness()
    try {
      await other.ok('harness_import', { data: backup, mode: 'replace' })
      expect(withoutExportTimestamp((await other.ok('harness_export')) as HarnessDump)).toEqual(
        withoutExportTimestamp(backup),
      )
      const oldDetail = (await other.ok('review_get', { ref: 'CR1' })) as {
        review: { cycle: number; revokedAt: string | null; verdict: string }
        gate: { canComplete: boolean; blockers: { code: string }[] }
      }
      expect(oldDetail.review.cycle).toBe(1)
      expect(oldDetail.review.revokedAt).not.toBeNull()
      expect(oldDetail.review.verdict).toBe('verified')
      expect(oldDetail.gate.canComplete).toBe(false)
      expect(oldDetail.gate.blockers[0]?.code).toBe('review-stale')
      const currentDetail = (await other.ok('review_get', { ref: 'CR2' })) as {
        review: {
          cycle: number
          revokedAt: string | null
          taskSpecHash: string
          taskSpecSnapshot: string
        }
      }
      expect(currentDetail.review).toMatchObject({
        cycle: 2,
        revokedAt: null,
        taskSpecHash: first.taskSpecHash,
        taskSpecSnapshot: spec,
      })
      const listed = (await other.ok('review_list', { taskId: 'T1' })) as {
        reviews: { ref: string; cycle: number }[]
      }
      expect(listed.reviews.map((review) => [review.ref, review.cycle])).toEqual([
        ['CR2', 2],
        ['CR1', 1],
      ])
      await other.ok('review_coverage', {
        ref: 'CR2',
        coverage: [
          { lens: 'correctness', filesExamined: 'src/x.ts', result: 'clean', evidence: 'read' },
          { lens: 'tests', filesExamined: 'test/x.test.ts', result: 'clean', evidence: 'read' },
        ],
      })
      await other.ok('review_check', {
        ref: 'CR2',
        checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
      })
      await other.ok('review_close', { ref: 'CR2', headSha: 'head-2' })
      const completed = (await other.ok('task_update', {
        id: 'T1',
        status: 'done',
        headSha: 'head-2',
      })) as { status: string }
      expect(completed.status).toBe('done')
    } finally {
      await other.dispose()
    }
  })

  it('rejects review rows with missing snapshots, mismatched hashes or multiple active cycles', async () => {
    await seedStore()
    const base = await dump()
    const cases: { label: string; expected: string; mutate: (copy: HarnessDump) => void }[] = [
      {
        label: 'duplicate active cycle',
        expected: 'already has an active review',
        mutate: (copy) => {
          const review = copy.reviews[0] as Record<string, unknown>
          copy.reviews.push({ ...review, id: 2, ref: 'CR2', cycle: 2 })
        },
      },
      {
        label: 'missing snapshot fields on non-legacy row',
        expected: 'non-legacy reviews require task_spec_hash',
        mutate: (copy) => {
          const review = copy.reviews[0] as Record<string, unknown>
          review.task_spec_hash = null
        },
      },
      {
        label: 'mismatched snapshot hash',
        expected: 'task_spec_hash does not match task_spec_snapshot',
        mutate: (copy) => {
          const review = copy.reviews[0] as Record<string, unknown>
          review.task_spec_hash = 'a'.repeat(64)
        },
      },
      {
        label: 'missing lines_changed on non-legacy row',
        expected: 'non-legacy reviews require lines_changed',
        mutate: (copy) => {
          const review = copy.reviews[0] as Record<string, unknown>
          review.lines_changed = null
        },
      },
    ]
    for (const entry of cases) {
      const bad = structuredClone(base)
      entry.mutate(bad)
      const error = await harness.err('harness_import', { data: bad, mode: 'replace' })
      expect(error, entry.label).toContain(entry.expected)
      expect(withoutExportTimestamp(await dump()), entry.label).toEqual(
        withoutExportTimestamp(base),
      )
    }
  })

  it('previews every validated reference class faithfully for empty and non-empty targets', async () => {
    await seedStore()
    const base = await dump()
    const emptyTarget = await createTestHarness()
    try {
      const emptyBefore = (await emptyTarget.ok('harness_export')) as HarnessDump
      const cases: {
        label: string
        table: string
        conflicts: number
        emptyInserted: number
        nonEmptyInserted: number
        nonEmptySkipped?: number
        mutate: (copy: HarnessDump) => void
      }[] = [
        {
          label: 'dangling session_log task_id with valid new row',
          table: 'session_log',
          conflicts: 1,
          emptyInserted: 2,
          nonEmptyInserted: 1,
          nonEmptySkipped: 1,
          mutate: (copy) => {
            copy.session_log.push({
              id: 2,
              date: '2026-12-22',
              session: 'valid-new',
              outcome: 'valid new row',
              task_id: 'T1',
            })
            copy.session_log.push({
              id: 3,
              date: '2026-12-22',
              session: 'bad',
              outcome: 'dangling row',
              task_id: 'T9',
            })
          },
        },
        {
          label: 'facts dangling task_id',
          table: 'facts',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            ;(copy.facts[0] as Record<string, unknown>).task_id = 'T999'
          },
        },
        {
          label: 'facts malformed supersedes',
          table: 'facts',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            ;(copy.facts[0] as Record<string, unknown>).supersedes = 'X1'
          },
        },
        {
          label: 'facts malformed ref',
          table: 'facts',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            ;(copy.facts[0] as Record<string, unknown>).ref = 'not-a-ref'
          },
        },
        {
          label: 'facts supersedes cycle',
          table: 'facts',
          conflicts: 2,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            const first = copy.facts[0] as Record<string, unknown>
            first.supersedes = 'F2'
            copy.facts.push({ ...first, id: 2, ref: 'F2', title: 'second', supersedes: 'F1' })
          },
        },
        {
          label: 'decisions dangling task_id',
          table: 'decisions',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            ;(copy.decisions[0] as Record<string, unknown>).task_id = 'T999'
          },
        },
        {
          label: 'decisions malformed ref',
          table: 'decisions',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            ;(copy.decisions[0] as Record<string, unknown>).ref = 'not-a-ref'
          },
        },
        {
          label: 'decisions supersedes cycle',
          table: 'decisions',
          conflicts: 2,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            const first = copy.decisions[0] as Record<string, unknown>
            first.supersedes = 'D2'
            copy.decisions.push({
              ...first,
              id: 2,
              ref: 'D2',
              title: 'second decision',
              supersedes: 'D1',
            })
          },
        },
        {
          label: 'task_deps cycle',
          table: 'task_deps',
          conflicts: 2,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            copy.task_deps.push({ task_id: 'T1', depends_on: 'T2' })
          },
        },
        {
          label: 'task_dep_history invalid rows',
          table: 'task_dep_history',
          conflicts: 2,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            copy.task_dep_history.push({
              task_id: 'T1',
              depends_on: 'T9',
              released_at: '2026-12-22T00:00:00.000Z',
              reason: 'missing parent',
            })
            copy.task_dep_history.push({
              task_id: 'T1',
              depends_on: 'T2',
              released_at: 'not-a-date',
              reason: 'bad timestamp',
            })
          },
        },
        {
          label: 'malformed tombstone',
          table: 'task_tombstones',
          conflicts: 1,
          emptyInserted: 2,
          nonEmptyInserted: 0,
          nonEmptySkipped: 2,
          mutate: (copy) => {
            copy.task_tombstones.push({
              id: 'bad task',
              source: 'legacy',
              created_at: '2026-12-22T00:00:00.000Z',
            })
          },
        },
        {
          label: 'malformed task_allocator',
          table: 'task_allocator',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            ;(copy.task_allocator[0] as Record<string, unknown>).last_number = 'bad'
          },
        },
        {
          label: 'malformed anomaly row',
          table: 'task_id_anomalies',
          conflicts: 1,
          emptyInserted: 0,
          nonEmptyInserted: 0,
          mutate: (copy) => {
            copy.task_id_anomalies.push({
              id: 1,
              task_id: 'T9',
              source: 'legacy',
              detail: '',
              created_at: '2026-12-22T00:00:00.000Z',
            })
          },
        },
        {
          label: 'structural task row with valid sibling',
          table: 'tasks',
          conflicts: 1,
          emptyInserted: 1,
          nonEmptyInserted: 0,
          nonEmptySkipped: 1,
          mutate: (copy) => {
            ;(copy.tasks[0] as Record<string, unknown>).archived_at = 'not-a-date'
          },
        },
      ]
      for (const entry of cases) {
        const bad = structuredClone(base)
        entry.mutate(bad)
        const emptyPreview = (await emptyTarget.ok('harness_import', {
          data: bad,
          mode: 'preview',
        })) as {
          inserted: Record<string, number>
          conflicts: Record<string, number>
        }
        expect(emptyPreview.conflicts[entry.table], `${entry.label} empty conflicts`).toBe(
          entry.conflicts,
        )
        expect(emptyPreview.inserted[entry.table], `${entry.label} empty inserted`).toBe(
          entry.emptyInserted,
        )
        expect(
          withoutExportTimestamp((await emptyTarget.ok('harness_export')) as HarnessDump),
          `${entry.label} empty unchanged`,
        ).toEqual(withoutExportTimestamp(emptyBefore))

        const before = await dump()
        const nonEmptyPreview = (await harness.ok('harness_import', {
          data: bad,
          mode: 'preview',
        })) as {
          inserted: Record<string, number>
          skipped: Record<string, number>
          conflicts: Record<string, number>
        }
        expect(nonEmptyPreview.conflicts[entry.table], `${entry.label} non-empty conflicts`).toBe(
          entry.conflicts,
        )
        expect(nonEmptyPreview.inserted[entry.table], `${entry.label} non-empty inserted`).toBe(
          entry.nonEmptyInserted,
        )
        if (entry.nonEmptySkipped !== undefined) {
          expect(nonEmptyPreview.skipped[entry.table], `${entry.label} non-empty skipped`).toBe(
            entry.nonEmptySkipped,
          )
        }
        expect(withoutExportTimestamp(await dump()), `${entry.label} non-empty unchanged`).toEqual(
          withoutExportTimestamp(before),
        )
      }
    } finally {
      await emptyTarget.dispose()
    }
  })

  it('preview does not let invalid or duplicate anomaly rows authorize dangling refs', async () => {
    await seedStore()
    const base = await dump()
    const emptyTarget = await createTestHarness()
    try {
      const emptyBefore = (await emptyTarget.ok('harness_export')) as HarnessDump
      const withDanglingSession = (copy: HarnessDump, anomalies: Record<string, unknown>[]) => {
        copy.task_id_anomalies.push(...anomalies)
        copy.session_log.push({
          id: 99,
          date: '2026-12-22',
          session: 'anomalous',
          outcome: 'dangling session',
          task_id: 'T9',
        })
      }
      const invalid = structuredClone(base)
      withDanglingSession(invalid, [
        {
          id: 1,
          task_id: 'T9',
          source: 'session_log',
          detail: '',
          created_at: '2026-12-22T00:00:00.000Z',
        },
      ])
      const duplicate = structuredClone(base)
      withDanglingSession(duplicate, [
        {
          id: 1,
          task_id: 'T9',
          source: 'session_log',
          detail: 'recorded anomaly',
          created_at: '2026-12-22T00:00:00.000Z',
        },
        {
          id: 2,
          task_id: 'T9',
          source: 'session_log',
          detail: 'recorded anomaly',
          created_at: '2026-12-22T00:00:00.000Z',
        },
      ])
      for (const [label, bad] of [
        ['invalid anomaly', invalid],
        ['duplicate anomaly', duplicate],
      ] as const) {
        const emptyPreview = (await emptyTarget.ok('harness_import', {
          data: bad,
          mode: 'preview',
        })) as { inserted: Record<string, number>; conflicts: Record<string, number> }
        expect(emptyPreview.conflicts.task_id_anomalies, `${label} empty anomaly`).toBe(1)
        expect(emptyPreview.conflicts.session_log, `${label} empty session`).toBe(1)
        expect(emptyPreview.inserted.session_log, `${label} empty inserted`).toBe(1)
        expect(
          withoutExportTimestamp((await emptyTarget.ok('harness_export')) as HarnessDump),
          `${label} empty unchanged`,
        ).toEqual(withoutExportTimestamp(emptyBefore))

        const before = await dump()
        const nonEmptyPreview = (await harness.ok('harness_import', {
          data: bad,
          mode: 'preview',
        })) as { inserted: Record<string, number>; conflicts: Record<string, number> }
        expect(nonEmptyPreview.conflicts.task_id_anomalies, `${label} target anomaly`).toBe(1)
        expect(nonEmptyPreview.conflicts.session_log, `${label} target session`).toBe(1)
        expect(nonEmptyPreview.inserted.session_log, `${label} target inserted`).toBe(0)
        expect(withoutExportTimestamp(await dump()), `${label} target unchanged`).toEqual(
          withoutExportTimestamp(before),
        )
        const mergeError = await harness.err('harness_import', { data: bad, mode: 'merge' })
        expect(mergeError, `${label} merge rejected`).toContain('task_id_anomalies')
      }
    } finally {
      await emptyTarget.dispose()
    }
  })

  it('preview counts every overlapping dependency cycle row as a conflict', async () => {
    await seedStore()
    const base = await dump()
    const emptyTarget = await createTestHarness()
    try {
      const emptyBefore = (await emptyTarget.ok('harness_export')) as HarnessDump
      const cyclic = structuredClone(base)
      const template = cyclic.tasks[0] as Record<string, unknown>
      cyclic.tasks.push({ ...template, id: 'T3', title: 'third task', spec: 'third spec' })
      cyclic.tasks.push({ ...template, id: 'T4', title: 'fourth task', spec: 'fourth spec' })
      cyclic.task_deps = [
        { task_id: 'T1', depends_on: 'T2' },
        { task_id: 'T1', depends_on: 'T3' },
        { task_id: 'T2', depends_on: 'T4' },
        { task_id: 'T4', depends_on: 'T1' },
        { task_id: 'T3', depends_on: 'T4' },
      ]
      const emptyPreview = (await emptyTarget.ok('harness_import', {
        data: cyclic,
        mode: 'preview',
      })) as { inserted: Record<string, number>; conflicts: Record<string, number> }
      expect(emptyPreview.conflicts.task_deps).toBe(5)
      expect(emptyPreview.inserted.task_deps).toBe(0)
      expect(
        withoutExportTimestamp((await emptyTarget.ok('harness_export')) as HarnessDump),
      ).toEqual(withoutExportTimestamp(emptyBefore))

      const before = await dump()
      const nonEmptyPreview = (await harness.ok('harness_import', {
        data: cyclic,
        mode: 'preview',
      })) as {
        inserted: Record<string, number>
        skipped: Record<string, number>
        conflicts: Record<string, number>
      }
      expect(nonEmptyPreview.conflicts.task_deps).toBe(5)
      expect(nonEmptyPreview.inserted.task_deps).toBe(0)
      expect(nonEmptyPreview.inserted.tasks).toBe(2)
      expect(nonEmptyPreview.skipped.tasks).toBe(2)
      expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
    } finally {
      await emptyTarget.dispose()
    }
  })

  it('preview applies cross-history combined cycles even when other conflicts exist', async () => {
    await seedStore()
    const base = await dump()
    const incoming = structuredClone(base)
    incoming.task_deps = [{ task_id: 'T1', depends_on: 'T2' }]
    ;(incoming.tasks[0] as Record<string, unknown>).title = 'divergent title'
    const before = await dump()
    const preview = (await harness.ok('harness_import', {
      data: incoming,
      mode: 'preview',
    })) as {
      inserted: Record<string, number>
      skipped: Record<string, number>
      conflicts: Record<string, number>
      conflictDetails: { table: string; reason: string }[]
    }
    expect(preview.conflicts.task_deps).toBe(1)
    expect(preview.inserted.task_deps).toBe(0)
    expect(preview.conflicts.tasks).toBe(1)
    expect(preview.inserted.tasks).toBe(0)
    expect(preview.skipped.tasks).toBe(1)
    expect(
      preview.conflictDetails.some(
        (detail) => detail.table === 'task_deps' && detail.reason.includes('task_deps cycle'),
      ),
    ).toBe(true)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
    const mergeError = await harness.err('harness_import', { data: incoming, mode: 'merge' })
    expect(mergeError).toContain('divergent tasks row')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))

    const cycleOnly = structuredClone(base)
    cycleOnly.task_deps = [{ task_id: 'T1', depends_on: 'T2' }]
    const cycleOnlyPreview = (await harness.ok('harness_import', {
      data: cycleOnly,
      mode: 'preview',
    })) as { inserted: Record<string, number>; conflicts: Record<string, number> }
    expect(cycleOnlyPreview.conflicts.task_deps).toBe(1)
    expect(cycleOnlyPreview.inserted.task_deps).toBe(0)
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
    const cycleMergeError = await harness.err('harness_import', { data: cycleOnly, mode: 'merge' })
    expect(cycleMergeError).toContain('task_deps cycle')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
  })

  it('reports preview conflicts without writing when the project identity differs', async () => {
    await seedStore()
    const before = await dump()
    const other = await createTestHarness()
    try {
      await other.ok('fact_add', {
        kind: 'note',
        title: 'foreign fact',
        body: 'belongs to another project',
      })
      const incoming = (await other.ok('harness_export')) as HarnessDump
      const preview = (await harness.ok('harness_import', {
        data: incoming,
        mode: 'preview',
      })) as {
        conflicts: Record<string, number>
        conflictDetails: { table: string; reason: string }[]
      }
      expect(preview.conflicts.project).toBe(1)
      expect(
        preview.conflictDetails.some((detail) =>
          detail.reason.includes('unrelated project identity'),
        ),
      ).toBe(true)
      expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(before))
    } finally {
      await other.dispose()
    }
  })

  it('round-trips plan insertion order and deterministic tie-broken positions', async () => {
    await harness.ok('plan_put', { id: 'anchor', title: 'Anchor', content: 'a' })
    await harness.ok('plan_put', { id: 'tail', title: 'Tail', content: 'z' })
    for (let index = 0; index < 100; index += 1) {
      await harness.ok('plan_put', {
        id: `same-anchor-${String(index).padStart(3, '0')}`,
        title: `Insert ${index}`,
        content: `body ${index}`,
        after: 'anchor',
      })
    }
    const source = (await dump()) as HarnessDump & {
      plan_sections: { id: string; position: number }[]
    }
    const sourcePositions = source.plan_sections.map((row) => [row.id, row.position])
    expect(new Set(source.plan_sections.map((row) => row.position)).size).toBe(
      source.plan_sections.length,
    )
    const target = await createTestHarness()
    try {
      await target.ok('harness_import', { data: source, mode: 'replace' })
      const restored = (await target.ok('harness_export')) as HarnessDump & {
        plan_sections: { id: string; position: number }[]
      }
      expect(restored.plan_sections.map((row) => [row.id, row.position])).toEqual(sourcePositions)
      const outline = (await target.ok('plan_list')) as { sections: { id: string }[] }
      expect(outline.sections.map((section) => section.id)).toEqual(
        source.plan_sections.map((row) => row.id),
      )
    } finally {
      await target.dispose()
    }
  })

  it('rejects oversized project.name on import and accepts a maximal bounded name', async () => {
    await seedStore()
    const source = await dump()
    const oversized = {
      ...source,
      project: { ...source.project, name: 'n'.repeat(7000) },
    }
    const error = await harness.err('harness_import', { data: oversized, mode: 'replace' })
    expect(error).toContain('project.name')
    expect(error).toContain('200')
    expect(withoutExportTimestamp(await dump())).toEqual(withoutExportTimestamp(source))
    const maxName = '界'.repeat(200)
    const bounded = {
      ...source,
      project: { ...source.project, name: maxName },
    }
    const target = await createTestHarness()
    try {
      await target.ok('harness_import', { data: bounded, mode: 'replace' })
      const restored = (await target.ok('harness_export')) as HarnessDump
      expect(restored.project.name).toBe(maxName)
    } finally {
      await target.dispose()
    }
  })

  it('round-trips fact conflict metadata and append-only events with validation', async () => {
    const first = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'primary timeout',
      body: 'primary timeout fact',
      subject: 'gateway',
      attribute: 'timeout',
      value: '30s',
      environment: 'production',
    })) as { fact: { ref: string } }
    const second = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'secondary timeout',
      body: 'secondary timeout fact',
      subject: 'gateway',
      attribute: 'timeout',
      value: '45s',
      environment: 'production',
    })) as { fact: { ref: string } }
    await harness.ok('fact_dispute', {
      ref: first.fact.ref,
      note: 'runs disagree',
      origin: 'user',
      targetRef: second.fact.ref,
    })
    await harness.ok('fact_qualify', {
      ref: first.fact.ref,
      note: 'only in production',
      environment: 'production',
    })
    const other = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'old storage mode',
      body: 'old storage mode fact',
      subject: 'storage',
      attribute: 'mode',
      value: 'delete',
      environment: 'production',
    })) as { fact: { ref: string } }
    const successor = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'new storage mode',
      body: 'new storage mode fact',
      subject: 'storage',
      attribute: 'mode',
      value: 'wal',
      environment: 'production',
    })) as { fact: { ref: string } }
    await harness.ok('fact_supersede', {
      ref: other.fact.ref,
      supersededBy: successor.fact.ref,
      note: 'newer measurement',
    })
    const source = await dump()
    expect(source.fact_events).toHaveLength(3)
    const facts = source.facts as {
      ref: string
      subject: string
      attribute: string
      value: string
      environment: string
    }[]
    const storedFirst = facts.find((row) => row.ref === first.fact.ref)
    expect(storedFirst).toMatchObject({
      subject: 'gateway',
      attribute: 'timeout',
      value: '30s',
      environment: 'production',
    })

    const target = await createTestHarness()
    try {
      await target.ok('harness_import', { data: source, mode: 'replace' })
      const restored = (await target.ok('fact_get', { ref: first.fact.ref })) as {
        fact: {
          subject: string
          attribute: string
          value: string
          environment: string
          superseded: boolean
          disputed: boolean
          qualified: boolean
          status: string
          conflict: boolean
          conflictsWith: string[]
        }
        events: {
          action: string
          note: string
          origin: string
          targetRef: string | null
          environment: string | null
        }[]
      }
      expect(restored.fact).toMatchObject({
        subject: 'gateway',
        attribute: 'timeout',
        value: '30s',
        environment: 'production',
        superseded: false,
        disputed: true,
        qualified: true,
        status: 'disputed',
        conflict: true,
        conflictsWith: [second.fact.ref],
      })
      expect(restored.events.map((event) => event.action)).toEqual(['dispute', 'qualify'])
      expect(restored.events[0]).toMatchObject({
        note: 'runs disagree',
        origin: 'user',
        targetRef: second.fact.ref,
      })
      expect(restored.events[1]?.environment).toBe('production')
      const restoredOther = (await target.ok('fact_get', { ref: other.fact.ref })) as {
        fact: { superseded: boolean; status: string }
        events: { action: string; note: string; targetRef: string | null }[]
      }
      expect(restoredOther.fact.superseded).toBe(true)
      expect(restoredOther.fact.status).toBe('superseded')
      expect(restoredOther.events).toHaveLength(1)
      expect(restoredOther.events[0]).toMatchObject({
        action: 'supersede',
        note: 'newer measurement',
        targetRef: successor.fact.ref,
      })

      const broken = structuredClone(source)
      broken.fact_events = [
        {
          id: 1,
          fact_ref: 'F999',
          action: 'dispute',
          target_ref: null,
          environment: null,
          note: 'dangling',
          origin: 'agent',
          created_at: '2026-12-22T00:00:00.000Z',
        },
      ]
      const preview = (await target.ok('harness_import', { data: broken, mode: 'preview' })) as {
        conflicts: Record<string, number>
        conflictDetails: { table: string; reason: string }[]
      }
      expect(preview.conflicts.fact_events).toBe(1)
      expect(preview.conflictDetails[0]?.reason).toContain('does not exist')
      expect(await target.err('harness_import', { data: broken, mode: 'replace' })).toContain(
        'does not exist',
      )
      const badAction = structuredClone(source)
      badAction.fact_events = [
        { ...(source.fact_events[0] as Record<string, unknown>), action: 'merge' },
      ]
      const badActionPreview = (await target.ok('harness_import', {
        data: badAction,
        mode: 'preview',
      })) as { conflictDetails: { reason: string }[] }
      expect(badActionPreview.conflictDetails[0]?.reason).toContain('action must be one of')
    } finally {
      await target.dispose()
    }
  })

  it('normalizes imported fact conflict metadata and event fields and rejects event supersession cycles', async () => {
    const source = await createTestHarness()
    const target = await createTestHarness()
    try {
      const a = (await source.ok('fact_add', {
        kind: 'api-fact',
        title: 'import conflict a',
        body: 'importconflict value a',
        subject: 'Gateway',
        attribute: 'Timeout',
        value: '30S',
        environment: 'Production',
      })) as { fact: { ref: string } }
      const b = (await source.ok('fact_add', {
        kind: 'api-fact',
        title: 'import conflict b',
        body: 'importconflict value b',
        subject: 'gateway',
        attribute: 'timeout',
        value: '45s',
        environment: 'production',
      })) as { fact: { ref: string } }
      await source.ok('fact_dispute', {
        ref: a.fact.ref,
        note: 'runs disagree',
        origin: 'user',
        targetRef: b.fact.ref,
        environment: 'production',
      })
      const sourceDump = (await source.ok('harness_export')) as HarnessDump
      const normalized = structuredClone(sourceDump)
      for (const row of normalized.facts as Record<string, unknown>[]) {
        if (row.ref === a.fact.ref) {
          row.subject = '  GATEWAY  '
          row.attribute = '  Timeout '
          row.value = '  30S '
          row.environment = '  PRODUCTION '
        }
      }
      for (const row of normalized.fact_events as Record<string, unknown>[]) {
        row.action = '  DISPUTE '
        row.origin = '  USER '
        row.environment = '  PRODUCTION '
        row.note = '  runs disagree  '
      }
      await target.ok('harness_import', { data: normalized, mode: 'replace' })
      const restoredA = (await target.ok('fact_get', { ref: a.fact.ref })) as {
        fact: {
          subject: string
          attribute: string
          value: string
          environment: string
          conflict: boolean
          conflictsWith: string[]
          disputed: boolean
        }
        events: {
          action: string
          origin: string
          environment: string | null
          note: string
        }[]
      }
      expect(restoredA.fact).toMatchObject({
        subject: 'gateway',
        attribute: 'timeout',
        value: '30s',
        environment: 'production',
        conflict: true,
        conflictsWith: [b.fact.ref],
        disputed: true,
      })
      expect(restoredA.events).toHaveLength(1)
      expect(restoredA.events[0]).toMatchObject({
        action: 'dispute',
        origin: 'user',
        environment: 'production',
        note: 'runs disagree',
      })
      const restoredB = (await target.ok('fact_get', { ref: b.fact.ref })) as {
        fact: { conflictsWith: string[] }
      }
      expect(restoredB.fact.conflictsWith).toEqual([a.fact.ref])

      const cyclic = structuredClone(sourceDump)
      const now = '2026-12-22T00:00:00.000Z'
      cyclic.fact_events = [
        {
          id: 1,
          fact_ref: a.fact.ref,
          action: 'supersede',
          target_ref: b.fact.ref,
          environment: null,
          note: 'b supersedes a',
          origin: 'agent',
          created_at: now,
        },
        {
          id: 2,
          fact_ref: b.fact.ref,
          action: 'supersede',
          target_ref: a.fact.ref,
          environment: null,
          note: 'a supersedes b',
          origin: 'agent',
          created_at: now,
        },
      ]
      expect(await target.err('harness_import', { data: cyclic, mode: 'replace' })).toContain(
        'supersedes cycle',
      )
      const preview = (await target.ok('harness_import', { data: cyclic, mode: 'preview' })) as {
        conflictDetails: { table: string; reason: string }[]
      }
      expect(
        preview.conflictDetails.some((detail) => /supersedes cycle/i.test(detail.reason)),
      ).toBe(true)
    } finally {
      await source.dispose()
      await target.dispose()
    }
  })

  it('rehearses clean start, v5 upgrade, backup/restart/resume, claimed reviewed completion, rollback with prior binary and offline skill install', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
    const result = spawnSync(
      process.execPath,
      [path.join(repoRoot, 'scripts', 'release-rehearsal.mjs')],
      {
        cwd: repoRoot,
        encoding: 'utf8',
        timeout: 120_000,
        maxBuffer: 10 * 1024 * 1024,
      },
    )
    expect(result.status, `${result.stdout}\n${result.stderr}`).toBe(0)
    const report = JSON.parse(result.stdout) as {
      priorRef: string
      releasePerformed: boolean
      liveMigration: boolean
      steps: {
        priorBinary: { schema: number; built: boolean }
        v5Seed: { schema: number }
        preUpgradeBackup: { schema: number; sha256: string }
        upgrade: { fromSchema: number; toSchema: number; legacyRowsPreserved: boolean }
        concurrentClaim: { oneOwner: boolean; loserRejected: boolean; winnerOwner: string }
        backup: { schema: number; saved: boolean }
        restartResumeCompletion: {
          restartResumeState: string
          reviewVerdict: string
          missingCheckBlocked: boolean
          taskStatus: string
          sessionState: string
        }
        rollback: {
          restoredHashMatchesBackup: boolean
          schema: number
          priorBinaryServedSeededRows: boolean
          postUpgradeTaskAbsent: boolean
          priorRanOnMigratedSchema: boolean
          migratedSchemaGuardRejected: boolean
          migratedSchemaGuardAuditAdded: boolean
          migratedSchemaGuardError: string
        }
        priorAudit: { schema: number }[]
        offlineSkillInstall: { installed: boolean; inSync: boolean }
        docker: { ran: boolean; prerequisites?: unknown }
      }
      requirements: Record<string, string>
      deferred: { id: string }[]
    }
    expect(report.releasePerformed).toBe(false)
    expect(report.liveMigration).toBe(false)
    expect(report.priorRef).toBe('b662c66')
    expect(report.steps.priorBinary).toMatchObject({ schema: 5, built: true })
    expect(report.steps.v5Seed.schema).toBe(5)
    expect(report.steps.preUpgradeBackup.schema).toBe(5)
    expect(report.steps.upgrade).toMatchObject({
      fromSchema: 5,
      toSchema: 21,
      legacyRowsPreserved: true,
    })
    expect(report.steps.concurrentClaim).toMatchObject({ oneOwner: true, loserRejected: true })
    expect(report.steps.backup).toMatchObject({ schema: 21, saved: true })
    expect(report.steps.restartResumeCompletion).toMatchObject({
      restartResumeState: 'interrupted',
      reviewVerdict: 'verified',
      missingCheckBlocked: true,
      taskStatus: 'done',
      sessionState: 'closed',
    })
    expect(report.steps.rollback).toMatchObject({
      restoredHashMatchesBackup: true,
      schema: 5,
      priorBinaryServedSeededRows: true,
      postUpgradeTaskAbsent: true,
      priorRanOnMigratedSchema: false,
      migratedSchemaGuardRejected: true,
      migratedSchemaGuardAuditAdded: false,
      migratedSchemaGuardError: expect.stringContaining('refusing to run prior'),
    })
    expect(report.steps.priorAudit.every((entry) => entry.schema <= 5)).toBe(true)
    expect(report.steps.offlineSkillInstall).toMatchObject({ installed: true, inSync: true })
    expect(report.steps.docker.ran).toBe(false)
    expect(report.steps.docker.prerequisites).toBeDefined()
    for (const requirement of ['R1', 'R2', 'R3', 'R4', 'R5', 'R6', 'R7', 'R8', 'R9']) {
      expect(report.requirements[requirement]).toBeTruthy()
    }
    expect(report.deferred.map((entry) => entry.id)).toEqual(['T40', 'T41', 'T42'])
  }, 60_000)
})
