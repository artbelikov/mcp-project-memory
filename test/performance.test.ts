import { performance } from 'node:perf_hooks'
import { afterEach, describe, expect, it } from 'vitest'
import { GATE_MODES } from '../src/config.js'
import { withTransaction } from '../src/db/database.js'
import { PROFILE_NAMES, type ProfileName } from '../src/profiles.js'
import { TASK_STATUSES } from '../src/repositories/tasks.js'
import { buildOverview } from '../src/store.js'
import { createTestHarness, firstText, type TestHarness, type TracedQuery } from './support.js'

let harness: TestHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function textBytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function median(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const middle = Math.floor(sorted.length / 2)
  return sorted[middle] ?? 0
}

function p95(values: readonly number[]): number {
  const sorted = [...values].sort((left, right) => left - right)
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)
  return sorted[index] ?? 0
}

function parseToolText(text: string): Record<string, unknown> {
  const parsed: unknown = JSON.parse(text)
  if (typeof parsed !== 'object' || parsed === null) throw new Error('expected JSON object')
  return parsed as Record<string, unknown>
}

async function seedLargeBoard(h: TestHarness): Promise<void> {
  const multi = '界'
  for (let index = 0; index < 100; index += 1) {
    const prefix = `SPECMARK${index} sharedterm `
    const spec = `${prefix}${multi.repeat(2000 - prefix.length)}`
    h.store.tasks.create({
      id: `T${index}`,
      title: `任务${index} ${multi.repeat(40)}`,
      spec,
    })
  }
  for (const name of ['last-completed', 'next-up', 'blockers', 'follow-ups', 'pushed']) {
    h.store.handoff.set(name, '大'.repeat(4000))
  }
  h.store.decisions.append({
    title: `sharedterm 决定 ${'定'.repeat(80)}`,
    body: '规'.repeat(2000),
  })
  h.store.plan.put({
    id: 'scope',
    title: '范围 sharedterm',
    content: '内'.repeat(2000),
  })
  h.store.facts.append({
    kind: 'note',
    title: 'sharedterm knowledge fact',
    body: `sharedterm ${'知'.repeat(1990)}`,
    origin: 'user',
  })
}

describe('response budgets', () => {
  it('keeps overview, task page, next and search within UTF-8 byte ceilings with valid JSON and markers', async () => {
    harness = await createTestHarness()
    await seedLargeBoard(harness)

    const overviewResult = await harness.call('overview', {})
    const overviewText = firstText(overviewResult)
    expect(textBytes(overviewText)).toBeLessThanOrEqual(6000)
    const overview = parseToolText(overviewText)
    expect((overview.tasks as { total: number }).total).toBe(100)
    expect(overviewText).not.toContain('界'.repeat(500))
    expect(overviewText).not.toContain('SPECMARK0')
    expect(overview.truncated).toBe(true)

    const nextResult = await harness.call('task_next', {})
    const nextText = firstText(nextResult)
    expect(textBytes(nextText)).toBeLessThanOrEqual(2000)
    const next = parseToolText(nextText)
    expect((next.next as { id: string }).id).toBe('T0')
    expect(next.readyTotal).toBe(100)
    expect(next.truncated).toBe(true)
    expect(nextText).not.toContain('SPECMARK0')

    const searchResult = await harness.call('search', { query: 'sharedterm', limit: 50 })
    const searchText = firstText(searchResult)
    expect(textBytes(searchText)).toBeLessThanOrEqual(8000)
    const search = parseToolText(searchText)
    expect((search.tasks as { id: string }[]).length).toBeGreaterThan(0)
    expect((search.tasks as { id: string }[]).every((task) => typeof task.id === 'string')).toBe(
      true,
    )
    expect(search.truncated).toBe(true)
    expect(searchText).not.toContain('SPECMARK0')

    const seen = new Set<string>()
    let cursor: string | null = null
    let pages = 0
    do {
      const listResult = await harness.call('task_list', cursor === null ? {} : { cursor })
      const listText = firstText(listResult)
      expect(textBytes(listText)).toBeLessThanOrEqual(6000)
      const page = parseToolText(listText)
      const tasks = page.tasks as { id: string; spec: string }[]
      expect(page.total).toBe(100)
      expect(tasks.length).toBeGreaterThan(0)
      for (const task of tasks) {
        expect(task.spec).toBe('')
        expect(seen.has(task.id)).toBe(false)
        seen.add(task.id)
      }
      expect(listText).not.toContain('SPECMARK0')
      cursor = (page.nextCursor as string | null) ?? null
      expect(page.truncated).toBe(true)
      pages += 1
      expect(pages).toBeLessThanOrEqual(100)
    } while (cursor !== null)
    expect(seen.size).toBe(100)
    expect([...seen]).toEqual(Array.from({ length: 100 }, (_, index) => `T${index}`))

    const detailResult = await harness.call('task_get', { id: 'T0' })
    const detailText = firstText(detailResult)
    expect(textBytes(detailText)).toBeGreaterThan(6000)
    const detail = parseToolText(detailText) as {
      task: { spec: string; title: string }
    }
    expect(detail.task.spec).toHaveLength(2000)
    expect(detail.task.spec.startsWith('SPECMARK0 sharedterm ')).toBe(true)
  })

  it('bounds overview and task read query counts independently of board size', async () => {
    const small = await createTestHarness({ trace: true })
    const large = await createTestHarness({ trace: true })
    try {
      for (let index = 0; index < 5; index += 1) {
        small.store.tasks.create({
          id: `T${index}`,
          title: `small ${index}`,
          spec: 'x'.repeat(2000),
        })
      }
      for (let index = 0; index < 100; index += 1) {
        large.store.tasks.create({
          id: `T${index}`,
          title: `large ${index}`,
          spec: 'x'.repeat(2000),
        })
      }
      small.trace.length = 0
      large.trace.length = 0
      await small.ok('overview')
      await large.ok('overview')
      const smallTrace = [...small.trace]
      const largeTrace = [...large.trace]
      expect(largeTrace.length).toBe(smallTrace.length)
      expect(largeTrace.length).toBeLessThanOrEqual(30)
      expect(assertOverviewTrace(largeTrace)).toBe(true)
      expect(largeTrace.reduce((sum, query) => sum + query.rows, 0)).toBeLessThanOrEqual(250)

      small.trace.length = 0
      large.trace.length = 0
      await small.ok('task_list')
      await large.ok('task_list')
      expect(large.trace.length).toBe(small.trace.length)
      expect(large.trace.length).toBeLessThanOrEqual(4)
      expect(large.trace.some((query) => /select \* from tasks/i.test(query.sql))).toBe(false)

      small.trace.length = 0
      large.trace.length = 0
      await small.ok('task_next')
      await large.ok('task_next')
      expect(
        large.trace.some((query) =>
          /depends_on\s+from\s+task_deps\s+where\s+task_id\s*=/i.test(query.sql),
        ),
      ).toBe(false)
    } finally {
      await small.dispose()
      await large.dispose()
    }
  })

  it('uses idx_facts_supersedes for supersession and orphan checks', async () => {
    harness = await createTestHarness()
    const plan = (
      harness.db
        .prepare(
          `EXPLAIN QUERY PLAN SELECT ref FROM facts f WHERE f.ref NOT IN
           (SELECT supersedes FROM facts WHERE supersedes IS NOT NULL)
           AND f.task_id IS NULL`,
        )
        .all() as unknown as { detail: string }[]
    )
      .map((row) => row.detail)
      .join(' ')
    expect(plan).toContain('idx_facts_supersedes')
    const indexes = (
      harness.db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'facts'")
        .all() as unknown as { name: string }[]
    ).map((row) => row.name)
    expect(indexes).toContain('idx_facts_supersedes')
  })

  it('records T18 baseline and per-profile discovery measurements with schema-byte deltas', async () => {
    const t18Baseline = { toolCount: 45, schemaBytes: 51329, prettySchemaBytes: 71406 }
    const expected: Record<
      ProfileName,
      { toolCount: number; schemaBytes: number; prettySchemaBytes: number }
    > = {
      all: { toolCount: 67, schemaBytes: 119577, prettySchemaBytes: 178084 },
      memory: { toolCount: 36, schemaBytes: 49696, prettySchemaBytes: 70102 },
      development: { toolCount: 62, schemaBytes: 104448, prettySchemaBytes: 154331 },
      strict: { toolCount: 63, schemaBytes: 107861, prettySchemaBytes: 158862 },
      admin: { toolCount: 67, schemaBytes: 119577, prettySchemaBytes: 178084 },
      core: { toolCount: 20, schemaBytes: 35853, prettySchemaBytes: 51958 },
    }
    const deltas = (current: {
      toolCount: number
      schemaBytes: number
      prettySchemaBytes: number
    }) => ({
      toolCount: current.toolCount - t18Baseline.toolCount,
      schemaBytes: current.schemaBytes - t18Baseline.schemaBytes,
      prettySchemaBytes: current.prettySchemaBytes - t18Baseline.prettySchemaBytes,
    })
    const measurements: Record<string, unknown> = {}
    for (const profile of PROFILE_NAMES) {
      const p = await createTestHarness({ profile })
      try {
        const tools = await p.client.listTools()
        const current = {
          toolCount: tools.tools.length,
          schemaBytes: Buffer.byteLength(JSON.stringify(tools.tools), 'utf8'),
          prettySchemaBytes: Buffer.byteLength(JSON.stringify(tools.tools, null, 2), 'utf8'),
        }
        const deltaVsT18 = deltas(current)
        const deltaVsAll = {
          toolCount: current.toolCount - expected.all.toolCount,
          schemaBytes: current.schemaBytes - expected.all.schemaBytes,
          prettySchemaBytes: current.prettySchemaBytes - expected.all.prettySchemaBytes,
        }
        measurements[profile] = { current, deltaVsT18, deltaVsAll }
        expect(current).toEqual(expected[profile])
        expect(deltaVsT18.toolCount).toBe(current.toolCount - t18Baseline.toolCount)
        expect(deltaVsT18.schemaBytes).toBe(current.schemaBytes - t18Baseline.schemaBytes)
        expect(deltaVsT18.prettySchemaBytes).toBe(
          current.prettySchemaBytes - t18Baseline.prettySchemaBytes,
        )
      } finally {
        await p.dispose()
      }
    }
    console.log(
      `[baseline] ${JSON.stringify({ t18Baseline, measurements, deltas: Object.fromEntries(PROFILE_NAMES.map((profile) => [profile, deltas(expected[profile])])) })}`,
    )
    expect(expected.all).toEqual({ toolCount: 67, schemaBytes: 119577, prettySchemaBytes: 178084 })
  })
})

function assertOverviewTrace(trace: readonly TracedQuery[]): boolean {
  for (const query of trace) {
    const sql = query.sql.replace(/\s+/g, ' ').trim()
    expect(sql).not.toMatch(/facts_fts/i)
    expect(sql).not.toMatch(/task_spec_snapshot|reviews\.oracle/i)
    expect(sql).not.toMatch(
      /SELECT \* FROM (tasks|facts|reviews|plan_sections|handoff_sections|decisions|session_log)/i,
    )
  }
  return true
}

function hasLoneSurrogate(text: string): boolean {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = text.charCodeAt(index + 1)
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true
      index += 1
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true
    }
  }
  return false
}

function assertWellFormedStrings(value: unknown): void {
  if (typeof value === 'string') {
    expect(hasLoneSurrogate(value)).toBe(false)
    return
  }
  if (Array.isArray(value)) {
    for (const item of value) assertWellFormedStrings(item)
    return
  }
  if (typeof value === 'object' && value !== null) {
    for (const item of Object.values(value)) assertWellFormedStrings(item)
  }
}

describe('large-board bounds and multibyte budgets', () => {
  it('keeps overview within 6000 bytes and preserves gate enums with maximal and oversized project names', async () => {
    harness = await createTestHarness()
    await seedLargeBoard(harness)
    harness.db.prepare('UPDATE project_meta SET name = ? WHERE id = 1').run('界'.repeat(200))
    const maxState = parseToolText(firstText(await harness.call('overview', {})))
    const maxText = firstText(await harness.call('overview', {}))
    expect(textBytes(maxText)).toBeLessThanOrEqual(6000)
    expect(parseToolText(maxText).gates).toEqual({
      review: expect.any(String),
      readiness: expect.any(String),
    })
    const maxGates = maxState.gates as { review: string; readiness: string }
    expect(GATE_MODES).toContain(maxGates.review)
    expect(GATE_MODES).toContain(maxGates.readiness)
    expect(typeof (maxState.project as { name?: unknown }).name).toBe('string')

    harness.db.prepare('UPDATE project_meta SET name = ? WHERE id = 1').run('n'.repeat(7000))
    const giantText = firstText(await harness.call('overview', {}))
    expect(textBytes(giantText)).toBeLessThanOrEqual(6000)
    expect(hasLoneSurrogate(giantText)).toBe(false)
    const giant = parseToolText(giantText) as {
      gates: { review: string; readiness: string }
      project: { name: string }
    }
    expect(giant.gates.review).toBe(maxGates.review)
    expect(giant.gates.readiness).toBe(maxGates.readiness)
    expect(GATE_MODES).toContain(giant.gates.review)
    expect(GATE_MODES).toContain(giant.gates.readiness)
    expect(giant.project.name.length).toBeLessThan(7000)
    expect(giant.project.name.length).toBeGreaterThan(0)
    expect(giantText).not.toContain('n'.repeat(1000))
    assertWellFormedStrings(giant)
  })

  it('sets task_next top-level truncated when only the nested blockedOn queue is truncated', async () => {
    harness = await createTestHarness()
    for (let index = 0; index < 25; index += 1) {
      harness.store.tasks.create({
        id: `T${index}`,
        title: `dependency ${index}`,
        status: 'in-progress',
      })
    }
    harness.store.tasks.create({ id: 'T25', title: 'waiting task' })
    harness.store.tasks.setDependencies(
      'T25',
      Array.from({ length: 25 }, (_, index) => `T${index}`),
    )
    const text = firstText(await harness.call('task_next', {}))
    expect(textBytes(text)).toBeLessThanOrEqual(2000)
    const parsed = parseToolText(text) as {
      truncated: boolean
      blockedOn: { truncated?: boolean; unmetTotal?: number; unmet: unknown[] }
    }
    expect(parsed.truncated).toBe(true)
    expect(parsed.blockedOn.truncated).toBe(true)
    expect(parsed.blockedOn.unmetTotal).toBe(25)
    expect(parsed.blockedOn.unmet.length).toBeLessThanOrEqual(20)
  })

  it('keeps overview query and row reads bounded for 300 in-progress tasks and 100 dependencies', async () => {
    harness = await createTestHarness({ trace: true })
    for (let index = 0; index < 300; index += 1) {
      harness.store.tasks.create({
        id: `T${index}`,
        title: `in progress ${index}`,
        spec: `spec body ${index} ${'x'.repeat(2000)}`,
        status: 'in-progress',
      })
    }
    harness.store.tasks.create({
      id: 'T300',
      title: `等待任务 ${'大'.repeat(100)}`,
      spec: `waiting spec ${'y'.repeat(2000)}`,
    })
    harness.store.tasks.setDependencies(
      'T300',
      Array.from({ length: 100 }, (_, index) => `T${index}`),
    )
    harness.trace.length = 0
    const snapshot = (await harness.ok('overview')) as {
      tasks: {
        total: number
        byStatus: Record<string, number>
        inProgress: unknown[]
        next: {
          next: unknown
          blockedOn: {
            task: { id: string }
            unmet: unknown[]
            unmetTotal?: number
            truncated?: boolean
          } | null
        }
      }
      readiness: { inProgress: number; missing: number; samples: { missing: string[] } }
      truncated: boolean
    }
    const queries = [...harness.trace]
    expect(queries.length).toBeLessThanOrEqual(40)
    expect(queries.reduce((sum, query) => sum + query.rows, 0)).toBeLessThanOrEqual(200)
    for (const query of queries) {
      const sql = query.sql.replace(/\s+/g, ' ')
      expect(sql).not.toMatch(/\bspec\b/i)
      expect(sql).not.toMatch(
        /SELECT \* FROM (tasks|facts|reviews|plan_sections|handoff_sections|decisions|session_log)/i,
      )
    }
    expect(snapshot.tasks.total).toBe(301)
    expect(snapshot.tasks.byStatus['in-progress']).toBe(300)
    expect(snapshot.tasks.inProgress).toHaveLength(10)
    expect(snapshot.readiness.inProgress).toBe(300)
    expect(snapshot.readiness.missing).toBe(300)
    expect(snapshot.readiness.samples.missing).toHaveLength(10)
    expect(snapshot.tasks.next.next).toBeNull()
    expect(snapshot.tasks.next.blockedOn?.task.id).toBe('T300')
    expect(snapshot.tasks.next.blockedOn?.unmet.length).toBeLessThanOrEqual(10)
    expect(snapshot.tasks.next.blockedOn?.unmetTotal).toBe(100)
    expect(snapshot.tasks.next.blockedOn?.truncated).toBe(true)
    expect(snapshot.truncated).toBe(true)
    const text = firstText(await harness.call('overview', {}))
    expect(textBytes(text)).toBeLessThanOrEqual(6000)
    expect(text).not.toContain('x'.repeat(500))
  })

  it('bounds task_next with 100 unmet in-progress dependencies within 2000 bytes and keeps valid enums', async () => {
    harness = await createTestHarness({ trace: true })
    for (let index = 0; index < 100; index += 1) {
      harness.store.tasks.create({
        id: `T${index}`,
        title: `dependency ${index}`,
        spec: `spec ${index} ${'x'.repeat(2000)}`,
        status: 'in-progress',
      })
    }
    harness.store.tasks.create({
      id: 'T100',
      title: `阻塞任务 ${'大'.repeat(120)}`,
      spec: `blocked spec ${'y'.repeat(2000)}`,
    })
    harness.store.tasks.setDependencies(
      'T100',
      Array.from({ length: 100 }, (_, index) => `T${index}`),
    )
    harness.trace.length = 0
    const result = await harness.call('task_next', {})
    const text = firstText(result)
    expect(textBytes(text)).toBeLessThanOrEqual(2000)
    expect(hasLoneSurrogate(text)).toBe(false)
    const parsed = parseToolText(text) as {
      next: unknown
      ready: unknown[]
      readyTotal: number
      truncated: boolean
      blockedOn: {
        task: { id: string; title: string }
        unmet: { id: string; status: string }[]
        unmetTotal?: number
        truncated?: boolean
      } | null
    }
    expect(parsed.next).toBeNull()
    expect(parsed.truncated).toBe(true)
    expect(parsed.blockedOn?.task.id).toBe('T100')
    expect(parsed.blockedOn?.unmet.length).toBeGreaterThanOrEqual(1)
    expect(parsed.blockedOn?.unmet.length).toBeLessThanOrEqual(20)
    expect(parsed.blockedOn?.unmetTotal).toBe(100)
    expect(parsed.blockedOn?.truncated).toBe(true)
    for (const unmet of parsed.blockedOn?.unmet ?? []) {
      expect(TASK_STATUSES).toContain(unmet.status)
      expect(unmet.status).toBe('in-progress')
      expect(unmet.id).toMatch(/^T\d+$/)
    }
    for (const query of harness.trace) {
      expect(query.sql.replace(/\s+/g, ' ')).not.toMatch(/\bspec\b/i)
    }
    expect(harness.trace.reduce((sum, query) => sum + query.rows, 0)).toBeLessThanOrEqual(60)
  })

  it('keeps a single huge multibyte fact_search response valid and within budget', async () => {
    harness = await createTestHarness()
    const title = `标注 "quoted" \\ ${'😀'.repeat(60)}`
    const body = `token "${'😀'.repeat(1200)}\\\n${'大'.repeat(4000)}"`
    harness.store.facts.append({
      kind: 'note',
      title,
      body,
      origin: 'user',
    })
    for (const args of [{ limit: 1 }, { query: 'token', limit: 1 }] as const) {
      const text = firstText(await harness.call('fact_search', args))
      expect(textBytes(text)).toBeLessThanOrEqual(6000)
      expect(hasLoneSurrogate(text)).toBe(false)
      const parsed = parseToolText(text) as {
        facts: { ref: string; title: string; body: string; snippet?: string }[]
        truncated: boolean
      }
      assertWellFormedStrings(parsed)
      expect(parsed.facts).toHaveLength(1)
      expect(parsed.facts[0]?.ref).toBe('F1')
      expect(parsed.truncated).toBe(true)
    }
  })

  it('keeps the sole matching fact in search while trimming multibyte content within 8000 bytes', async () => {
    harness = await createTestHarness()
    harness.store.facts.append({
      kind: 'note',
      title: `soleterm fact "${'🎯'.repeat(20)}"`,
      body: `soleterm ${'😀'.repeat(800)} ${'大'.repeat(3000)}`,
      origin: 'user',
    })
    for (let index = 0; index < 40; index += 1) {
      harness.store.tasks.create({
        id: `T${index}`,
        title: `soleterm ${'任'.repeat(100)}`,
        spec: `soleterm ${'界'.repeat(1900)}`,
      })
    }
    harness.store.plan.put({
      id: 'scope',
      title: `soleterm ${'范'.repeat(100)}`,
      content: `soleterm ${'计'.repeat(1000)}`,
    })
    harness.store.decisions.append({
      title: `soleterm decision ${'决'.repeat(100)}`,
      body: `soleterm ${'规'.repeat(1000)}`,
    })
    const text = firstText(await harness.call('search', { query: 'soleterm', limit: 50 }))
    expect(textBytes(text)).toBeLessThanOrEqual(8000)
    expect(hasLoneSurrogate(text)).toBe(false)
    const parsed = parseToolText(text) as {
      facts: { ref: string }[]
      totals: { facts: number }
      truncated: boolean
    }
    assertWellFormedStrings(parsed)
    expect(parsed.totals.facts).toBe(1)
    expect(parsed.facts).toHaveLength(1)
    expect(parsed.facts[0]?.ref).toBe('F1')
    expect(parsed.truncated).toBe(true)
  })
})

describe('fact timing distributions', () => {
  function seedFacts(h: TestHarness, count: number): void {
    const insert = h.db.prepare(
      `INSERT INTO facts (ref, kind, title, body, origin, confidence, supersedes, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    withTransaction(h.db, () => {
      for (let index = 1; index <= count; index += 1) {
        const ref = `F${index}`
        const supersedes = index > 1 && index % 10 === 0 ? `F${index - 1}` : null
        insert.run(
          ref,
          'note',
          `fact entry ${index} token`,
          `body ${index} ${'x'.repeat(80)}`,
          'agent',
          1,
          supersedes,
          '2025-01-01T00:00:00.000Z',
        )
      }
    })
  }

  it('records 100/1000/5000-fact overview and health timing distributions separately without a wall-clock gate', async () => {
    const results: Record<string, unknown>[] = []
    for (const count of [100, 1000, 5000]) {
      const h = await createTestHarness()
      try {
        seedFacts(h, count)
        for (let index = 0; index < 2; index += 1) buildOverview(h.store)
        const overviewSamples: number[] = []
        const healthSamples: number[] = []
        for (let index = 0; index < 11; index += 1) {
          const start = performance.now()
          buildOverview(h.store)
          overviewSamples.push(Number((performance.now() - start).toFixed(3)))
          const healthStart = performance.now()
          const health = h.store.facts.health()
          healthSamples.push(Number((performance.now() - healthStart).toFixed(3)))
          expect(health.counts.orphanFacts).toBeGreaterThanOrEqual(0)
        }
        results.push({
          facts: count,
          overviewMedianMs: median(overviewSamples),
          overviewP95Ms: p95(overviewSamples),
          overviewSamplesMs: overviewSamples,
          healthMedianMs: median(healthSamples),
          healthP95Ms: p95(healthSamples),
          healthSamplesMs: healthSamples,
        })
        expect(overviewSamples.every((sample) => Number.isFinite(sample) && sample >= 0)).toBe(true)
      } finally {
        await h.dispose()
      }
    }
    console.log(`[timing] ${JSON.stringify(results)}`)
    expect(results).toHaveLength(3)
  })
})
