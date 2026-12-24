import { afterEach, describe, expect, it } from 'vitest'
import { projectDoctor } from '../src/repositories/diagnostics.js'
import { healProject, type ProjectHealReport } from '../src/repositories/repair.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function check(
  report: { checks: { id: string; status: string; counts: Record<string, number> }[] },
  id: string,
) {
  const found = report.checks.find((entry) => entry.id === id)
  if (found === undefined) throw new Error(`missing doctor check ${id}`)
  return found
}

describe('project heal', () => {
  it('repairs expired claims, FTS parity and a lagging task allocator, leaving manual issues intact', async () => {
    let now = new Date('2026-12-01T00:00:00.000Z')
    harness = await createTestHarness({ clock: () => now })
    await harness.ok('task_create', { id: 'T1', title: 'claimed task' })
    await harness.ok('task_create', { id: 'T2', title: 'other task' })
    await harness.ok('fact_add', { kind: 'note', title: 'alpha fact', body: 'alpha body' })
    await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'conflict low',
      body: 'low value',
      subject: 'Cache',
      attribute: 'ttl',
      value: '60s',
      environment: 'prod',
    })
    await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'conflict high',
      body: 'high value',
      subject: 'Cache',
      attribute: 'ttl',
      value: '100s',
      environment: 'prod',
    })
    await harness.ok('task_claim', { taskId: 'T1', owner: 'alice', ttlMs: 1000 })
    now = new Date('2026-12-01T01:00:00.000Z')
    harness.db.exec(
      "INSERT INTO facts_fts (rowid, title, body) VALUES (999, 'ghost', 'ghost body')",
    )
    harness.db.exec('UPDATE task_allocator SET last_number = -1 WHERE id = 1')

    const before = projectDoctor(harness.store)
    expect(check(before, 'expired-claims').status).toBe('warn')
    expect(check(before, 'fts-mismatch').status).toBe('error')
    expect(check(before, 'duplicate-identities').counts.allocatorBehind).toBe(1)
    expect(check(before, 'knowledge-conflicts').status).toBe('warn')

    const result: ProjectHealReport = healProject(harness.store)
    expect(result.operation).toBe('project_heal')
    expect(result.readOnly).toBe(false)
    expect(result.healedCount).toBe(3)
    expect(result.failedCount).toBe(0)
    expect(result.healed.map((action) => [action.checkId, action.action, action.status])).toEqual([
      ['expired-claims', 'clear-expired-claims', 'healed'],
      ['fts-mismatch', 'rebuild-fts', 'healed'],
      ['duplicate-identities', 'advance-task-allocator', 'healed'],
    ])

    expect(check(result.report, 'expired-claims').status).toBe('ok')
    expect(check(result.report, 'fts-mismatch').status).toBe('ok')
    expect(check(result.report, 'duplicate-identities').counts.allocatorBehind).toBe(0)
    expect(check(result.report, 'knowledge-conflicts').status).toBe('warn')

    const claim = harness.db
      .prepare("SELECT state, invalidated_reason AS reason FROM task_claims WHERE task_id = 'T1'")
      .get() as { state: string; reason: string | null }
    expect(claim.state).toBe('invalidated')
    expect(claim.reason).toContain('doctor heal')

    const allocator = harness.db
      .prepare('SELECT last_number AS value FROM task_allocator WHERE id = 1')
      .get() as { value: number }
    expect(allocator.value).toBe(2)

    const ghost = harness.db
      .prepare("SELECT rowid FROM facts_fts WHERE facts_fts MATCH 'ghost'")
      .all()
    expect(ghost).toEqual([])
    const alpha = harness.db
      .prepare("SELECT rowid FROM facts_fts WHERE facts_fts MATCH 'alpha'")
      .all()
    expect(alpha).toHaveLength(1)

    const second = healProject(harness.store)
    expect(second.healed).toEqual([])
    expect(second.healedCount).toBe(0)
    expect(check(second.report, 'knowledge-conflicts').status).toBe('warn')
  })

  it('reports no actions on a healthy store', async () => {
    harness = await createTestHarness()
    await harness.ok('task_create', { id: 'T1', title: 'healthy task' })
    const result = healProject(harness.store)
    expect(result.healed).toEqual([])
    expect(result.healedCount).toBe(0)
    expect(result.failedCount).toBe(0)
    expect(result.report.healthy).toBe(true)
  })
})
