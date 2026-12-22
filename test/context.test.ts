import { afterEach, describe, expect, it } from 'vitest'
import type { TaskContext } from '../src/repositories/context.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness | undefined

afterEach(async () => {
  await harness?.dispose()
  harness = undefined
})

function naturalCompare(left: string, right: string): number {
  const lm = /^(.*?)(\d+)$/.exec(left)
  const rm = /^(.*?)(\d+)$/.exec(right)
  if (lm !== null && rm !== null) {
    const lp = lm[1] ?? ''
    const rp = rm[1] ?? ''
    if (lp !== rp) return lp < rp ? -1 : 1
    const diff = Number(lm[2] ?? 0) - Number(rm[2] ?? 0)
    if (diff !== 0) return diff
  }
  return left < right ? -1 : left > right ? 1 : 0
}

async function context(h: TestHarness, args: Record<string, unknown>): Promise<TaskContext> {
  return (await h.ok('context_for_task', args)) as TaskContext
}

describe('context_for_task', () => {
  it('assembles deduplicated direct evidence with deterministic reasons and current visibility', async () => {
    harness = await createTestHarness()
    await harness.ok('task_create', { id: 'T0', title: 'dependency task' })
    await harness.ok('task_create', {
      id: 'T1',
      title: 'gatewaytoken path fix',
      status: 'in-progress',
      spec: 'AC: update src/repositories/facts.ts and storage-layer behavior. gatewaytoken must stay bounded.',
    })
    await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })
    await harness.ok('plan_put', {
      id: 'scope',
      title: 'Scope',
      content: 'Scope mentions gatewaytoken.',
    })
    await harness.ok('fact_link', { src: 'task:T1', rel: 'references', dst: 'plan:scope' })

    const direct = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'direct fact',
      body: 'direct fact body mentions src/repositories/facts.ts and gatewaytoken',
      taskId: 'T1',
      links: [{ rel: 'about', dst: 'task:T1' }],
    })) as { fact: { ref: string } }
    const component = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'component fact',
      body: 'storage-layer holds the cache',
      links: [{ rel: 'about', dst: 'entity:storage-layer' }],
    })) as { fact: { ref: string } }
    const pathFact = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'path fact',
      body: 'implementation notes for src/repositories/facts.ts',
    })) as { fact: { ref: string } }
    const searchFact = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'search fact',
      body: 'gatewaytoken observations in an unrelated component',
    })) as { fact: { ref: string } }
    const oldFact = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'old fact',
      body: 'gatewaytoken superseded body',
      taskId: 'T1',
      links: [{ rel: 'about', dst: 'task:T1' }],
    })) as { fact: { ref: string } }
    const newFact = (await harness.ok('fact_add', {
      kind: 'note',
      title: 'replacement fact',
      body: 'gatewaytoken replacement body',
      supersedes: oldFact.fact.ref,
      taskId: 'T1',
      links: [{ rel: 'about', dst: 'task:T1' }],
    })) as { fact: { ref: string } }
    const d1 = (await harness.ok('decision_append', {
      title: 'old decision',
      body: 'old decision gatewaytoken',
    })) as { ref: string }
    const d2 = (await harness.ok('decision_append', {
      title: 'middle decision',
      body: 'middle decision gatewaytoken',
      supersedes: d1.ref,
    })) as { ref: string }
    const d3 = (await harness.ok('decision_append', {
      title: 'current decision',
      body: 'current decision gatewaytoken storage-layer src/repositories/facts.ts',
      supersedes: d2.ref,
      taskId: 'T1',
    })) as { ref: string }

    const review = harness.store.reviews.start({
      taskId: 'T1',
      risk: 'medium',
      headSha: 'head-1',
      oracle: 'AC: path matches are surfaced',
      reviewer: 'finder-1',
      freshContext: true,
      changedPaths: ['src/repositories/facts.ts'],
    })
    harness.store.reviews.recordFindings(review.ref, [
      {
        lens: 'correctness',
        title: 'past finding title',
        file: 'src/repositories/facts.ts',
        line: 12,
        claim: 'finding claim mentions gatewaytoken',
        failureMode: 'stale context',
        evidence: 'evidence',
      },
    ])
    harness.store.readiness.record({
      taskId: 'T1',
      goal: 'Assemble context',
      acceptance: 'update src/repositories/facts.ts and storage-layer behavior.',
      outOfScope: ['unrelated'],
      commands: ['pnpm test'],
      serves: [d3.ref, component.fact.ref],
    })

    const first = await context(harness, { taskId: 'T1' })
    const repeated = await context(harness, { taskId: 'T1' })
    expect(
      repeated.items.map((item) => [item.ref, item.reason, item.reasons, item.detail]),
    ).toEqual(first.items.map((item) => [item.ref, item.reason, item.reasons, item.detail]))
    expect(first.task.id).toBe('T1')
    expect(first.task.dependsOn).toEqual(['T0'])
    expect(first.task.detail).toBe('task_get T1')
    expect(first.task.uri).toBe('harness://tasks/T1')
    const refs = first.items.map((item) => item.ref)
    expect(new Set(refs).size).toBe(refs.length)
    expect(refs).toContain('task:T0')
    expect(refs).toContain(`fact:${direct.fact.ref}`)
    expect(refs).toContain(`fact:${component.fact.ref}`)
    expect(refs).toContain(`fact:${pathFact.fact.ref}`)
    expect(refs).toContain(`fact:${searchFact.fact.ref}`)
    expect(refs).toContain(`fact:${newFact.fact.ref}`)
    expect(refs).toContain(`decision:${d3.ref}`)
    expect(refs).toContain(`finding:${review.ref}#1`)
    expect(refs).toContain('plan:scope')
    expect(refs).not.toContain(`fact:${oldFact.fact.ref}`)
    expect(refs).not.toContain(`decision:${d1.ref}`)
    expect(refs).not.toContain(`decision:${d2.ref}`)
    const dep = first.items.find((item) => item.ref === 'task:T0')
    expect(dep?.reason).toBe('dependency')
    const directItem = first.items.find((item) => item.ref === `fact:${direct.fact.ref}`)
    expect(directItem?.reason).toBe('direct-link')
    expect(directItem?.reasons).toContain('task-link')
    expect(directItem?.detail).toBe(`fact_get ${direct.fact.ref}`)
    expect(directItem?.uri).toBe(`harness://facts/${direct.fact.ref}`)
    const componentItem = first.items.find((item) => item.ref === `fact:${component.fact.ref}`)
    expect(componentItem?.reason).toBe('readiness-serves')
    expect(componentItem?.reasons).toContain('component-match')
    const pathItem = first.items.find((item) => item.ref === `fact:${pathFact.fact.ref}`)
    expect(pathItem?.reason).toBe('path-match')
    const searchItem = first.items.find((item) => item.ref === `fact:${searchFact.fact.ref}`)
    expect(searchItem?.reason).toBe('search-match')
    const findingItem = first.items.find((item) => item.ref === `finding:${review.ref}#1`)
    expect(findingItem?.reason).toBe('review-finding')
    expect(findingItem?.reasons).toContain('path-match')
    expect(findingItem?.detail).toBe(`review_get ${review.ref}`)
    const decisionItem = first.items.find((item) => item.ref === `decision:${d3.ref}`)
    expect(decisionItem?.reasons).toEqual(expect.arrayContaining(['task-link', 'readiness-serves']))
    expect(['task-link', 'readiness-serves']).toContain(decisionItem?.reason)
    const planItem = first.items.find((item) => item.ref === 'plan:scope')
    expect(planItem?.reason).toBe('direct-link')
    const entityItem = first.items.find((item) => item.ref === 'entity:storage-layer')
    expect(entityItem?.detail).toBe('fact_neighbourhood entity:storage-layer')
    expect(entityItem?.uri).toBeUndefined()
    const hood = (await harness.ok('fact_neighbourhood', {
      start: 'entity:storage-layer',
      depth: 1,
    })) as { nodes: { ref: string }[] }
    expect(hood.nodes.map((node) => node.ref)).toContain('entity:storage-layer')

    expect(first.totals.facts).toBeGreaterThanOrEqual(4)
    expect(first.omitted).toBe(0)
    expect(first.truncated).toBe(false)
  })

  it('ranks direct evidence first and breaks ties by natural ref', async () => {
    harness = await createTestHarness()
    await harness.ok('task_create', { id: 'T1', title: 'tie break task', status: 'in-progress' })
    const refs: string[] = []
    for (let index = 0; index < 10; index += 1) {
      const added = (await harness.ok('fact_add', {
        kind: 'note',
        title: `tie fact ${index}`,
        body: `tie body ${index}`,
        links: [{ rel: 'about', dst: 'task:T1' }],
      })) as { fact: { ref: string } }
      refs.push(added.fact.ref)
    }
    const result = await context(harness, { taskId: 'T1' })
    const directFacts = result.items.filter(
      (item) => item.kind === 'fact' && item.reason === 'direct-link',
    )
    expect(directFacts.map((item) => item.id)).toEqual([...refs].sort(naturalCompare))
    const priorities = result.items.map((item) => item.reason)
    const lastDirect = Math.max(
      ...priorities.flatMap((reason, index) =>
        reason === 'direct-link' || reason === 'dependency' || reason === 'task-link'
          ? [index]
          : [],
      ),
    )
    const firstSearch = priorities.indexOf('search-match')
    if (firstSearch >= 0) expect(firstSearch).toBeGreaterThan(lastDirect)
  })

  it('stays within default and smaller byte budgets with huge bodies and keeps detail handles', async () => {
    harness = await createTestHarness()
    const hugeSpec = `AC: huge body task; keywords hugecontexttoken ${'界'.repeat(4000)}`
    await harness.ok('task_create', {
      id: 'T1',
      title: `huge context task ${'任'.repeat(80)}`,
      spec: hugeSpec,
    })
    const addedRefs: string[] = []
    for (let index = 0; index < 30; index += 1) {
      const added = (await harness.ok('fact_add', {
        kind: 'note',
        title: `huge fact ${index}`,
        body: `hugecontexttoken ${'知'.repeat(3000)} src/repositories/facts.ts`,
        links: [{ rel: 'about', dst: 'task:T1' }],
      })) as { fact: { ref: string } }
      addedRefs.push(added.fact.ref)
    }
    const defaultText = await harness.okText('context_for_task', { taskId: 'T1' })
    const defaultBytes = Buffer.byteLength(defaultText, 'utf8')
    expect(defaultBytes).toBeLessThanOrEqual(12000)
    const defaultResult = JSON.parse(defaultText) as TaskContext
    expect(defaultResult.items.length).toBeGreaterThan(0)
    expect(defaultResult.items.length).toBeLessThan(30)
    expect(defaultResult.truncated).toBe(true)
    expect(defaultResult.omitted).toBeGreaterThan(0)
    expect(defaultResult.task.detail).toBe('task_get T1')
    expect(defaultResult.items[0]?.detail).toBeTruthy()
    expect(defaultText).not.toContain('知'.repeat(500))
    expect(defaultText).not.toContain('界'.repeat(500))
    const keptRefs = defaultResult.items.map((item) => item.ref)
    expect(keptRefs).toContain('fact:F1')
    for (const ref of keptRefs) expect(addedRefs).toContain(ref.replace('fact:', ''))

    for (const budget of [4000, 1200, 512, 256]) {
      const text = await harness.okText('context_for_task', { taskId: 'T1', budget })
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(budget)
      const parsed = JSON.parse(text) as TaskContext
      expect(parsed.taskId).toBe('T1')
      expect(parsed.task.id).toBe('T1')
      if (budget > 256) expect(parsed.task.detail).toBe('task_get T1')
      expect(parsed.budget).toBe(budget)
      expect(parsed.truncated).toBe(true)
      if (parsed.items.length > 0) {
        expect(parsed.items[0]?.detail).toBeTruthy()
        expect(parsed.items[0]?.reason).toBe('direct-link')
      }
    }
    const slugId = 'a'.repeat(48)
    await harness.ok('task_create', {
      id: slugId,
      title: 'slug task',
      spec: 'AC: slug budget test',
    })
    await harness.ok('fact_add', {
      kind: 'note',
      title: 'slug fact',
      body: 'slug fact body',
      links: [{ rel: 'about', dst: `task:${slugId}` }],
    })
    for (const budget of [256, 257, 512]) {
      const slugText = await harness.okText('context_for_task', { taskId: slugId, budget })
      expect(Buffer.byteLength(slugText, 'utf8')).toBeLessThanOrEqual(budget)
      const slugParsed = JSON.parse(slugText) as TaskContext
      expect(slugParsed.taskId).toBe(slugId)
      expect(slugParsed.task.id).toBe(slugId)
      expect(Array.isArray(slugParsed.items)).toBe(true)
      expect(typeof slugParsed.totals).toBe('object')
      expect(typeof slugParsed.totals.items).toBe('number')
      expect(slugParsed.budget).toBe(budget)
      expect(typeof slugParsed.truncated).toBe('boolean')
      expect(typeof slugParsed.omitted).toBe('number')
    }
    const invalid = await harness.err('context_for_task', { taskId: 'T1', budget: 100 })
    expect(invalid).toContain('budget')
    const missing = await harness.err('context_for_task', { taskId: 'T99' })
    expect(missing).toContain('not-found')
  })
})
