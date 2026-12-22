import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Fact, FactHealth, FactSearchHit } from '../src/repositories/facts.js'
import type { Neighbourhood } from '../src/repositories/graph.js'
import type { Overview, SearchResults } from '../src/store.js'
import { createTestHarness, resourceText, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

async function addFact(overrides: Record<string, unknown> = {}): Promise<Fact> {
  const result = (await harness.ok('fact_add', {
    kind: 'gotcha',
    title: 'gateway kills idle long-polls',
    body: 'the upstream gateway terminates idle long polling connections at about fifteen seconds so the client must heartbeat below that window',
    ...overrides,
  })) as { fact: Fact }
  return result.fact
}

describe('fact_add', () => {
  it('allocates immutable F-refs and defaults origin to agent', async () => {
    const first = await addFact()
    const second = await addFact({ title: 'another quirk', body: 'unrelated body text' })
    expect(first.ref).toBe('F1')
    expect(second.ref).toBe('F2')
    expect(first.origin).toBe('agent')
    expect(first.confidence).toBe(1)
    expect(first.kind).toBe('gotcha')
  })

  it('records provenance, confidence, validity and task link', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'root' })
    const fact = await addFact({
      origin: 'user',
      confidence: 0.5,
      taskId: 'T0',
      validFrom: '2026-01-01',
      validTo: '2026-12-31',
    })
    expect(fact.origin).toBe('user')
    expect(fact.confidence).toBe(0.5)
    expect(fact.taskId).toBe('T0')
    expect(fact.validFrom).toBe('2026-01-01')
    expect(fact.validTo).toBe('2026-12-31')
  })

  it('attaches inline links atomically and auto-creates entities', async () => {
    await harness.ok('task_create', { id: 'T3', title: 'storage work' })
    const result = (await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'wal checkpoint stalls',
      body: 'checkpoint blocks writers under load',
      links: [
        { rel: 'affects', dst: 'entity:storage-layer' },
        { rel: 'discovered-in', dst: 'task:T3' },
      ],
    })) as { fact: Fact }
    const detail = (await harness.ok('fact_get', { ref: result.fact.ref })) as {
      links: { src: string; rel: string; dst: string }[]
    }
    expect(detail.links).toHaveLength(2)
    expect(detail.links.map((link) => link.dst).sort()).toEqual(['entity:storage-layer', 'task:T3'])
  })

  it('warns about similar existing facts instead of silently duplicating', async () => {
    await addFact()
    const result = (await harness.ok('fact_add', {
      kind: 'gotcha',
      title: 'gateway kills idle long polls',
      body: 'the gateway terminates idle long polling connections near fifteen seconds',
    })) as { fact: Fact; similar: { ref: string }[] }
    expect(result.similar.map((entry) => entry.ref)).toContain('F1')
    expect(result.fact.ref).toBe('F2')
  })

  it('supersedes an older fact by reference without editing history', async () => {
    const old = await addFact()
    const newer = await addFact({
      title: 'gateway idle window is twenty seconds',
      body: 'measured again: the gateway actually allows twenty seconds idle',
      supersedes: old.ref,
    })
    expect(newer.supersedes).toBe(old.ref)
    const fetched = (await harness.ok('fact_get', { ref: old.ref })) as { fact: Fact }
    expect(fetched.fact.title).toBe(old.title)
  })

  it('rejects invalid input', async () => {
    expect(await harness.err('fact_add', { kind: 'bogus', title: 't', body: 'b' })).toContain(
      'Invalid option',
    )
    expect(await harness.err('fact_add', { kind: 'note', title: '  ', body: 'b' })).toBe(
      'invalid: title must be a non-empty string',
    )
    expect(
      await harness.err('fact_add', { kind: 'note', title: 't', body: 'b', confidence: 2 }),
    ).toContain('Too big')
    expect(
      await harness.err('fact_add', { kind: 'note', title: 't', body: 'b', validFrom: 'nope' }),
    ).toBe('invalid: validFrom must be an ISO date (YYYY-MM-DD)')
    expect(
      await harness.err('fact_add', { kind: 'note', title: 't', body: 'b', taskId: 'T999' }),
    ).toBe('not-found: task "T999" does not exist')
    expect(
      await harness.err('fact_add', { kind: 'note', title: 't', body: 'b', supersedes: 'F999' }),
    ).toBe('not-found: fact "F999" does not exist')
  })
})

describe('fact_search', () => {
  it('recalls by stem and paraphrase where substring search fails', async () => {
    await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'engine poll cadence',
      body: 'the engine polls the queue every ten seconds',
    })
    const byStem = (await harness.ok('fact_search', { query: 'polling' })) as {
      facts: FactSearchHit[]
    }
    expect(byStem.facts.map((fact) => fact.ref)).toEqual(['F1'])
    expect(byStem.facts[0]?.snippet).toContain('[polls]')
    const substring = (await harness.ok('search', { query: 'polling' })) as SearchResults
    expect(substring.tasks).toEqual([])
    expect(substring.facts.map((fact) => fact.ref)).toEqual(['F1'])
  })

  it('ranks user-stated facts above agent inferences of equal relevance', async () => {
    await addFact({
      title: 'timeout window',
      body: 'the timeout window is fifteen seconds',
      origin: 'agent',
    })
    await addFact({
      title: 'timeout window',
      body: 'the timeout window is fifteen seconds',
      origin: 'user',
    })
    const hits = (await harness.ok('fact_search', { query: 'timeout window' })) as {
      facts: FactSearchHit[]
    }
    expect(hits.facts[0]?.origin).toBe('user')
    expect(hits.facts[0]?.rank).toBeLessThan(hits.facts[1]?.rank ?? 0)
  })

  it('filters by kind, origin, task and entity', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'root' })
    await addFact({
      kind: 'gotcha',
      taskId: 'T0',
      links: [{ rel: 'affects', dst: 'entity:storage-layer' }],
    })
    await addFact({
      kind: 'insight',
      title: 'unrelated insight',
      body: 'a different observation entirely',
    })
    const byKind = (await harness.ok('fact_search', { kind: 'insight' })) as { facts: Fact[] }
    expect(byKind.facts.map((fact) => fact.ref)).toEqual(['F2'])
    const byTask = (await harness.ok('fact_search', { taskId: 'T0' })) as { facts: Fact[] }
    expect(byTask.facts.map((fact) => fact.ref)).toEqual(['F1'])
    const byEntity = (await harness.ok('fact_search', { entity: 'storage-layer' })) as {
      facts: Fact[]
    }
    expect(byEntity.facts.map((fact) => fact.ref)).toEqual(['F1'])
    const byOrigin = (await harness.ok('fact_search', { origin: 'user' })) as { facts: Fact[] }
    expect(byOrigin.facts).toEqual([])
  })

  it('hides superseded and expired facts unless asked', async () => {
    const old = await addFact({ title: 'window fifteen', body: 'the window is fifteen seconds' })
    await addFact({
      title: 'window twenty',
      body: 'the window is twenty seconds',
      supersedes: old.ref,
    })
    await addFact({
      title: 'expired window',
      body: 'the window was thirty seconds',
      validTo: '2020-01-01',
    })
    const current = (await harness.ok('fact_search', { query: 'window' })) as { facts: Fact[] }
    expect(current.facts.map((fact) => fact.ref)).toEqual(['F2'])
    const all = (await harness.ok('fact_search', { query: 'window', includeSuperseded: true })) as {
      facts: Fact[]
    }
    expect(all.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
  })

  it('lists recent facts when no query is given and validates limit', async () => {
    await addFact()
    await addFact({ title: 'second', body: 'second body' })
    const recent = (await harness.ok('fact_search', {})) as { facts: Fact[] }
    expect(recent.facts.map((fact) => fact.ref)).toEqual(['F2', 'F1'])
    expect(await harness.err('fact_search', { limit: 0 })).toContain('Too small')
  })
})

describe('graph links and neighbourhood', () => {
  it('links typed nodes idempotently and unlinks', async () => {
    const fact = await addFact()
    await harness.ok('task_create', { id: 'T0', title: 'root' })
    const first = (await harness.ok('fact_link', {
      src: `fact:${fact.ref}`,
      rel: 'discovered-in',
      dst: 'task:T0',
    })) as { created: boolean }
    expect(first.created).toBe(true)
    const again = (await harness.ok('fact_link', {
      src: `fact:${fact.ref}`,
      rel: 'discovered-in',
      dst: 'task:T0',
    })) as { created: boolean }
    expect(again.created).toBe(false)
    const removed = (await harness.ok('fact_unlink', {
      src: `fact:${fact.ref}`,
      rel: 'discovered-in',
      dst: 'task:T0',
    })) as { removed: number }
    expect(removed.removed).toBe(1)
  })

  it('rejects self-links, unknown nodes and malformed refs/rels', async () => {
    const fact = await addFact()
    expect(
      await harness.err('fact_link', {
        src: `fact:${fact.ref}`,
        rel: 'relates-to',
        dst: `fact:${fact.ref}`,
      }),
    ).toBe('invalid: a node cannot link to itself')
    expect(
      await harness.err('fact_link', { src: `fact:${fact.ref}`, rel: 'affects', dst: 'task:T999' }),
    ).toBe('not-found: task "T999" does not exist')
    expect(
      await harness.err('fact_link', { src: 'bogus:x', rel: 'affects', dst: 'entity:y' }),
    ).toContain('invalid: node ref')
    expect(
      await harness.err('fact_link', { src: `fact:${fact.ref}`, rel: 'Bad Rel!', dst: 'entity:y' }),
    ).toContain('invalid: rel')
  })

  it('walks the neighbourhood from a component to everything known about it', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'storage work' })
    await harness.ok('decision_append', {
      title: 'use wal',
      body: 'wal mode chosen',
      category: 'architecture',
    })
    const fact = await addFact({ links: [{ rel: 'affects', dst: 'entity:storage-layer' }] })
    await harness.ok('fact_link', { src: 'decision:D1', rel: 'about', dst: 'entity:storage-layer' })
    await harness.ok('fact_link', {
      src: 'task:T0',
      rel: 'implements',
      dst: 'entity:storage-layer',
    })
    const hood = (await harness.ok('fact_neighbourhood', {
      start: 'entity:storage-layer',
      depth: 1,
    })) as Neighbourhood
    const refs = hood.nodes.map((node) => node.ref).sort()
    expect(refs).toEqual(
      [`fact:${fact.ref}`, 'decision:D1', 'entity:storage-layer', 'task:T0'].sort(),
    )
    expect(hood.edges).toHaveLength(3)
    const factNode = hood.nodes.find((node) => node.ref === `fact:${fact.ref}`)
    expect(factNode?.label).toBe(fact.title)
  })

  it('respects direction and depth and survives cycles', async () => {
    const a = await addFact({ title: 'alpha', body: 'alpha body' })
    const b = await addFact({ title: 'beta', body: 'beta body' })
    await harness.ok('fact_link', { src: `fact:${a.ref}`, rel: 'relates-to', dst: `fact:${b.ref}` })
    await harness.ok('fact_link', { src: `fact:${b.ref}`, rel: 'relates-to', dst: `fact:${a.ref}` })
    const out = (await harness.ok('fact_neighbourhood', {
      start: `fact:${a.ref}`,
      direction: 'out',
      depth: 1,
    })) as Neighbourhood
    expect(out.nodes.map((node) => node.ref).sort()).toEqual(
      [`fact:${a.ref}`, `fact:${b.ref}`].sort(),
    )
    const cyclic = (await harness.ok('fact_neighbourhood', {
      start: `fact:${a.ref}`,
      depth: 5,
    })) as Neighbourhood
    expect(cyclic.nodes).toHaveLength(2)
    expect(await harness.err('fact_neighbourhood', { start: `fact:${a.ref}`, depth: 9 })).toContain(
      'Too big',
    )
  })

  it('keeps archived task citations while deleting plan links', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'root' })
    await harness.ok('plan_put', { id: 'scope', title: 'Scope', content: 'text' })
    const fact = await addFact({
      taskId: 'T0',
      links: [
        { rel: 'discovered-in', dst: 'task:T0' },
        { rel: 'about', dst: 'plan:scope' },
      ],
    })
    await harness.ok('task_delete', { id: 'T0' })
    await harness.ok('plan_delete', { id: 'scope' })
    const detail = (await harness.ok('fact_get', { ref: fact.ref })) as {
      fact: Fact
      links: { src: string; rel: string; dst: string }[]
    }
    expect(detail.links).toEqual([
      expect.objectContaining({
        src: `fact:${fact.ref}`,
        rel: 'discovered-in',
        dst: 'task:T0',
      }),
    ])
    expect(detail.fact.taskId).toBe('T0')
  })
})

describe('fact_confirm', () => {
  it('re-stamps a fact without editing its content', async () => {
    const fact = await addFact()
    const first = (await harness.ok('fact_confirm', {
      ref: fact.ref,
      note: 're-probed live',
    })) as { ref: string; confirmedAt: string; note: string | null; confirmations: number }
    expect(first.ref).toBe('F1')
    expect(first.note).toBe('re-probed live')
    expect(first.confirmations).toBe(1)
    expect(first.confirmedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)

    await harness.ok('fact_confirm', { ref: fact.ref })
    const detail = (await harness.ok('fact_get', { ref: fact.ref })) as {
      fact: Fact
      confirmations: { confirmedAt: string; note: string | null }[]
      lastConfirmedAt: string | null
    }
    expect(detail.confirmations).toHaveLength(2)
    expect(detail.confirmations.at(-1)?.note).toBeNull()
    expect(detail.lastConfirmedAt).toBe(detail.confirmations.at(-1)?.confirmedAt)
    expect(detail.fact.title).toBe(fact.title)
    expect(detail.fact.createdAt).toBe(fact.createdAt)
  })

  it('validates the ref and the note', async () => {
    expect(await harness.err('fact_confirm', { ref: 'F99' })).toBe(
      'not-found: fact "F99" does not exist',
    )
    const fact = await addFact()
    expect(await harness.err('fact_confirm', { ref: fact.ref, note: 'n'.repeat(201) })).toContain(
      'note is 201 characters; limit 200 (over by 1)',
    )
  })
})

describe('fact_health', () => {
  it('flags orphans, duplicate pairs, unused entities and stale facts', async () => {
    const orphan = await addFact({ title: 'lonely observation', body: 'this fact touches nothing' })
    const linked = await addFact({
      title: 'wired observation',
      body: 'this fact is linked to a component',
      links: [{ rel: 'affects', dst: 'entity:storage' }],
    })
    await addFact({ title: 'checkpoint stalls under load', body: 'wal checkpoint blocks writers' })
    await addFact({ title: 'checkpoint stalls under load', body: 'wal checkpoint blocks writers' })
    await harness.ok('fact_link', {
      src: `fact:${linked.ref}`,
      rel: 'about',
      dst: 'entity:temp-node',
    })
    await harness.ok('fact_unlink', {
      src: `fact:${linked.ref}`,
      rel: 'about',
      dst: 'entity:temp-node',
    })
    harness.db.exec(
      `UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE ref = '${orphan.ref}'`,
    )

    const health = (await harness.ok('fact_health')) as FactHealth
    expect(health.orphanFacts.map((entry) => entry.ref)).toContain(orphan.ref)
    expect(health.orphanFacts.map((entry) => entry.ref)).not.toContain(linked.ref)
    const duplicateRefs = health.duplicatePairs.flatMap((pair) => [pair.a, pair.b])
    expect(duplicateRefs).toContain('F3')
    expect(duplicateRefs).toContain('F4')
    expect(health.unusedEntities).toContain('temp-node')
    expect(health.unusedEntities).not.toContain('storage')
    expect(health.staleFacts.map((entry) => entry.ref)).toEqual([orphan.ref])
    expect(health.staleFacts[0]?.daysSince).toBeGreaterThan(90)
    expect(health.counts.orphanFacts).toBe(3)
    expect(health.counts.duplicatePairs).toBeGreaterThanOrEqual(1)
    expect(health.counts.unusedEntities).toBe(1)
    expect(health.counts.staleFacts).toBe(1)
  })

  it('drops a fact from staleness once it is re-confirmed', async () => {
    const fact = await addFact({ title: 'old quirk', body: 'recorded long ago' })
    harness.db.exec(
      `UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE ref = '${fact.ref}'`,
    )
    const before = (await harness.ok('fact_health')) as FactHealth
    expect(before.staleFacts.map((entry) => entry.ref)).toContain(fact.ref)
    await harness.ok('fact_confirm', { ref: fact.ref })
    const after = (await harness.ok('fact_health')) as FactHealth
    expect(after.staleFacts.map((entry) => entry.ref)).not.toContain(fact.ref)
    expect(after.counts.staleFacts).toBe(0)
  })

  it('surfaces health counts in the overview', async () => {
    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.facts.health).toEqual({
      orphanFacts: 0,
      duplicatePairs: 0,
      unusedEntities: 0,
      staleFacts: 0,
    })
  })
})

describe('entity_merge', () => {
  it('moves every link to the surviving entity and deletes the source', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'storage work' })
    await harness.ok('decision_append', {
      title: 'use wal',
      body: 'wal mode chosen',
      category: 'architecture',
    })
    const fact = await addFact({ links: [{ rel: 'affects', dst: 'entity:storage' }] })
    await harness.ok('fact_link', { src: 'decision:D1', rel: 'about', dst: 'entity:storage' })
    await harness.ok('fact_link', { src: 'task:T0', rel: 'implements', dst: 'entity:storage' })
    const other = await addFact({
      title: 'second component fact',
      body: 'about the other component',
      links: [{ rel: 'affects', dst: 'entity:storage-layer' }],
    })

    const merged = (await harness.ok('entity_merge', {
      from: 'entity:storage',
      to: 'entity:storage-layer',
    })) as { from: string; to: string; relinked: number }
    expect(merged).toEqual({
      from: 'entity:storage',
      to: 'entity:storage-layer',
      relinked: 3,
    })

    const detail = (await harness.ok('fact_get', { ref: fact.ref })) as {
      links: { dst: string }[]
    }
    expect(detail.links.map((link) => link.dst)).toEqual(['entity:storage-layer'])

    const hood = (await harness.ok('fact_neighbourhood', {
      start: 'entity:storage-layer',
      depth: 1,
    })) as Neighbourhood
    expect(hood.nodes.map((node) => node.ref).sort()).toEqual(
      [
        `fact:${fact.ref}`,
        `fact:${other.ref}`,
        'decision:D1',
        'entity:storage-layer',
        'task:T0',
      ].sort(),
    )

    expect(
      await harness.err('entity_merge', {
        from: 'entity:storage',
        to: 'entity:storage-layer',
      }),
    ).toContain('entity "storage" does not exist')
    expect(
      await harness.err('entity_merge', { from: `fact:${fact.ref}`, to: 'entity:storage-layer' }),
    ).toContain('two entity refs')
    expect(
      await harness.err('entity_merge', {
        from: 'entity:storage-layer',
        to: 'entity:storage-layer',
      }),
    ).toContain('into itself')
    expect(
      await harness.err('entity_merge', { from: 'entity:storage-layer', to: 'entity:nope' }),
    ).toContain('entity "nope" does not exist')
  })
})

describe('fact resource and pagination', () => {
  it('exposes facts through the resource template', async () => {
    const fact = await addFact({ title: 'resource-worthy', body: 'readable through the template' })
    const templates = await harness.client.listResourceTemplates()
    expect(templates.resourceTemplates.map((template) => template.uriTemplate)).toContain(
      'harness://facts/{ref}',
    )
    const list = await harness.client.listResources()
    expect(list.resources.map((resource) => resource.uri)).toContain(`harness://facts/${fact.ref}`)
    const payload = (await resourceText(harness, `harness://facts/${fact.ref}`)) as {
      fact: Fact
      links: unknown[]
      confirmations: unknown[]
      lastConfirmedAt: string | null
    }
    expect(payload.fact.ref).toBe(fact.ref)
    expect(payload.fact.title).toBe('resource-worthy')
    const missing = await harness.readResource('harness://facts/F99').then(
      () => null,
      (error: unknown) => error,
    )
    expect(missing).toBeInstanceOf(Error)
  })

  it('pages through facts with limit and offset', async () => {
    await addFact({ title: 'page alpha', body: 'first page entry' })
    await addFact({ title: 'page beta', body: 'second page entry' })
    await addFact({ title: 'page gamma', body: 'third page entry' })
    const first = (await harness.ok('fact_search', { limit: 2, offset: 0 })) as {
      facts: Fact[]
    }
    expect(first.facts.map((fact) => fact.ref)).toEqual(['F3', 'F2'])
    const second = (await harness.ok('fact_search', { limit: 2, offset: 1 })) as {
      facts: Fact[]
    }
    expect(second.facts.map((fact) => fact.ref)).toEqual(['F2', 'F1'])
    const ranked = (await harness.ok('fact_search', {
      query: 'page',
      limit: 1,
      offset: 1,
    })) as { facts: Fact[] }
    expect(ranked.facts).toHaveLength(1)
    expect(await harness.err('fact_search', { offset: -1 })).toContain('Too small')
  })

  it('returns bounded body previews with deterministic cursor pagination and totals', async () => {
    for (let index = 0; index < 3; index += 1) {
      await addFact({
        title: `bounded page fact ${index}`,
        body: `body preview marker ${'z'.repeat(1900)}`,
      })
    }
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page = (await harness.ok(
        'fact_search',
        cursor === null ? { limit: 1 } : { limit: 1, cursor },
      )) as {
        facts: { ref: string; body: string; bodyChars: number; bodyTruncated: boolean }[]
        total: number
        nextCursor: string | null
        truncated: boolean
      }
      expect(page.total).toBe(3)
      expect(page.truncated).toBe(true)
      expect(page.facts).toHaveLength(1)
      expect(page.facts[0]?.bodyChars ?? 0).toBeGreaterThan(1900)
      expect(page.facts[0]?.bodyTruncated).toBe(true)
      expect(page.facts[0]?.body.length ?? 0).toBeLessThanOrEqual(200)
      for (const fact of page.facts) seen.push(fact.ref)
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(seen).toEqual(['F3', 'F2', 'F1'])
    expect(new Set(seen).size).toBe(3)

    const ranked = (await harness.ok('fact_search', {
      query: 'preview',
      limit: 1,
    })) as { facts: { ref: string }[]; total: number; nextCursor: string | null }
    expect(ranked.total).toBe(3)
    expect(ranked.nextCursor).not.toBeNull()
    const rankedNext = (await harness.ok('fact_search', {
      query: 'preview',
      limit: 2,
      cursor: ranked.nextCursor,
    })) as { facts: { ref: string }[]; total: number; nextCursor: string | null }
    const rankedRefs = [...ranked.facts, ...rankedNext.facts].map((fact) => fact.ref)
    expect(new Set(rankedRefs).size).toBe(3)
    expect(rankedNext.total).toBe(3)
    expect(rankedNext.nextCursor).toBeNull()
    expect(await harness.err('fact_search', { cursor: 'bad' })).toContain('cursor')
  })
})

describe('overview and search integration', () => {
  it('summarizes the knowledge base in the overview', async () => {
    await addFact({ kind: 'gotcha' })
    await addFact({ kind: 'insight', title: 'insight', body: 'insight body' })
    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.facts.total).toBe(2)
    expect(snapshot.facts.byKind.gotcha).toBe(1)
    expect(snapshot.facts.byKind.insight).toBe(1)
    expect(snapshot.facts.recent[0]?.ref).toBe('F2')
  })

  it('exposes facts through the resource and the unified search', async () => {
    await addFact()
    const resource = (await harness.readResource('harness://facts').then((result) => {
      const block = result.contents.at(0) as { text?: string }
      return JSON.parse(block.text ?? '{}')
    })) as { facts: Fact[] }
    expect(resource.facts.map((fact) => fact.ref)).toEqual(['F1'])
    const results = (await harness.ok('search', { query: 'gateway' })) as SearchResults
    expect(results.facts.map((fact) => fact.ref)).toEqual(['F1'])
  })

  it('keeps overview fact health counts equal to explicit fact_health counts', async () => {
    const orphan = await addFact({
      title: 'orphan observation token',
      body: 'unlinked fact body',
    })
    await addFact({ title: 'duplicate title token', body: 'first copy' })
    await addFact({ title: 'duplicate title token', body: 'second copy' })
    const linked = await addFact({
      title: 'linked observation',
      body: 'linked fact body',
      links: [{ rel: 'affects', dst: 'entity:shared-layer' }],
    })
    await addFact({
      title: 'superseding observation',
      body: 'replacement body',
      supersedes: orphan.ref,
    })
    expect(linked.ref).not.toBe(orphan.ref)
    const overview = (await harness.ok('overview')) as Overview & {
      facts: { health: Record<string, number> }
    }
    const health = (await harness.ok('fact_health')) as { counts: Record<string, number> }
    expect(overview.facts.health).toEqual(health.counts)
    expect(health.counts.duplicatePairs).toBeGreaterThanOrEqual(1)
    expect(health.counts.orphanFacts).toBeGreaterThanOrEqual(1)
    const afterOverview = (await harness.ok('fact_health')) as {
      counts: Record<string, number>
    }
    expect(afterOverview.counts).toEqual(health.counts)
  })

  it('detects identical and similar CJK duplicate titles in fact_health', async () => {
    const first = await addFact({ title: '数据库连接超时', body: 'first observation' })
    const second = await addFact({ title: '数据库连接超时', body: 'duplicate observation' })
    const third = await addFact({ title: '数据库连接超时设置', body: 'similar observation' })
    const health = (await harness.ok('fact_health')) as {
      counts: { duplicatePairs: number }
      duplicatePairs: { a: string; b: string }[]
    }
    expect(
      health.duplicatePairs.some(
        (pair) =>
          (pair.a === first.ref && pair.b === second.ref) ||
          (pair.a === second.ref && pair.b === first.ref),
      ),
    ).toBe(true)
    expect(
      health.duplicatePairs.some(
        (pair) =>
          (pair.a === third.ref && (pair.b === first.ref || pair.b === second.ref)) ||
          (pair.b === third.ref && (pair.a === first.ref || pair.a === second.ref)),
      ),
    ).toBe(true)
    expect(health.counts.duplicatePairs).toBe(health.duplicatePairs.length)
    const overview = (await harness.ok('overview')) as Overview & {
      facts: { health: Record<string, number> }
    }
    expect(overview.facts.health).toEqual(health.counts)
  })

  it('does not flag alpha beta versus alpha gamma as a duplicate title', async () => {
    await addFact({ title: 'alpha beta', body: 'first distinct title' })
    await addFact({ title: 'alpha gamma', body: 'second distinct title' })
    const health = (await harness.ok('fact_health')) as {
      counts: { duplicatePairs: number }
      duplicatePairs: unknown[]
    }
    expect(health.duplicatePairs).toEqual([])
    expect(health.counts.duplicatePairs).toBe(0)
    const overview = (await harness.ok('overview')) as Overview & {
      facts: { health: Record<string, number> }
    }
    expect(overview.facts.health).toEqual(health.counts)
  })

  it('does not flag titles differing only by a number token as duplicates', async () => {
    await addFact({ title: 'retry policy 1', body: 'first numbered policy' })
    await addFact({ title: 'retry policy 2', body: 'second numbered policy' })
    const health = (await harness.ok('fact_health')) as {
      counts: { duplicatePairs: number }
      duplicatePairs: unknown[]
    }
    expect(health.duplicatePairs).toEqual([])
    expect(health.counts.duplicatePairs).toBe(0)
  })
})

describe('lexical and historical search coverage', () => {
  it('searches all 1001 decisions before applying the result limit and counts every match', async () => {
    const insert = harness.db.prepare(
      'INSERT INTO decisions (ref, title, body, category, created_at) VALUES (?, ?, ?, ?, ?)',
    )
    for (let index = 2; index <= 1001; index += 1) {
      insert.run(
        `D${index}`,
        `filler decision ${index}`,
        'unrelated filler body',
        null,
        '2026-12-01T00:00:00.000Z',
      )
    }
    insert.run(
      'D1',
      'oldest matching rule',
      'needleunique at the oldest record',
      null,
      '2020-01-01T00:00:00.000Z',
    )
    const oldest = (await harness.ok('search', { query: 'needleunique' })) as SearchResults
    expect(oldest.decisions.map((decision) => decision.ref)).toEqual(['D1'])
    expect(oldest.totals.decisions).toBe(1)
    const none = (await harness.ok('search', { query: 'absentterm' })) as SearchResults
    expect(none.decisions).toEqual([])
    expect(none.totals.decisions).toBe(0)
    const limited = (await harness.ok('search', { query: 'filler', limit: 2 })) as SearchResults
    expect(limited.decisions.map((decision) => decision.ref)).toEqual(['D1001', 'D1000'])
    expect(limited.totals.decisions).toBe(1000)
  })

  it('sends non-Latin terms to FTS and handles mixed script and punctuation deterministically', async () => {
    await addFact({
      title: '搜索 cache behavior',
      body: 'the 搜索 index matches 数据库 records and API timeout notes',
    })
    await addFact({
      title: '搜索行为',
      body: '支持执行搜索的接口说明',
    })
    const first = (await harness.ok('fact_search', { query: '搜索' })) as {
      facts: FactSearchHit[]
    }
    expect(first.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
    expect(first.facts.some((fact) => fact.snippet.includes('搜索'))).toBe(true)
    const unified = (await harness.ok('search', { query: '搜索' })) as SearchResults
    expect(unified.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
    const punctuated = (await harness.ok('search', { query: '搜索，API!' })) as SearchResults
    const repeated = (await harness.ok('search', { query: '搜索，API!' })) as SearchResults
    expect(punctuated.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
    expect(repeated.facts.map((fact) => fact.ref)).toEqual(punctuated.facts.map((fact) => fact.ref))
    const mixed = (await harness.ok('fact_search', { query: '搜索 API!' })) as {
      facts: FactSearchHit[]
    }
    expect(mixed.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
    const punctuationOnly = (await harness.ok('search', { query: '!!! ...' })) as SearchResults
    expect(punctuationOnly.facts).toEqual([])
    expect(punctuationOnly.totals.facts).toBe(0)
  })

  it('keeps a plan snippet pointing at the match after whitespace normalization', async () => {
    await harness.ok('plan_put', {
      id: 'scope',
      title: 'Scope',
      content: `prefix ${' '.repeat(40)}\n\n\t   snippetneedle followed by tail text`,
    })
    const results = (await harness.ok('search', { query: 'snippetneedle' })) as SearchResults
    expect(results.plan).toHaveLength(1)
    expect(results.plan[0]?.snippet.startsWith('snippetneedle')).toBe(true)
    expect(results.plan[0]?.snippet).toContain('followed by tail')
  })
})

describe('knowledge validity, history and stale markers', () => {
  it('suppresses a predecessor only when a successor is currently valid across chains and duplicates', async () => {
    const current = await addFact({
      title: 'window current',
      body: 'windowtoken current value',
    })
    await addFact({
      title: 'window future',
      body: 'windowtoken future value',
      supersedes: current.ref,
      validFrom: '2999-01-01',
    })
    const futureOnly = (await harness.ok('fact_search', { query: 'windowtoken' })) as {
      facts: FactSearchHit[]
    }
    expect(futureOnly.facts.map((fact) => fact.ref)).toEqual([current.ref])
    await addFact({
      title: 'window expired',
      body: 'windowtoken expired value',
      supersedes: current.ref,
      validTo: '2020-01-01',
    })
    const expiredOnly = (await harness.ok('fact_search', { query: 'windowtoken' })) as {
      facts: FactSearchHit[]
    }
    expect(expiredOnly.facts.map((fact) => fact.ref)).toEqual([current.ref])
    const valid = await addFact({
      title: 'window valid',
      body: 'windowtoken valid value',
      supersedes: current.ref,
      validFrom: '2020-01-01',
      validTo: '2999-12-31',
    })
    const afterValid = (await harness.ok('fact_search', { query: 'windowtoken' })) as {
      facts: FactSearchHit[]
    }
    expect(afterValid.facts.map((fact) => fact.ref)).toEqual([valid.ref])
    const history = (await harness.ok('fact_search', {
      query: 'windowtoken',
      includeSuperseded: true,
    })) as { facts: FactSearchHit[] }
    expect(history.facts.map((fact) => fact.ref).sort()).toEqual([current.ref, valid.ref].sort())
    const chainBase = await addFact({
      title: 'future chain base',
      body: 'validchaintoken base rule',
    })
    const chainFuture = await addFact({
      title: 'future chain middle',
      body: 'validchaintoken future middle',
      supersedes: chainBase.ref,
      validFrom: '2999-01-01',
    })
    const chainCurrent = await addFact({
      title: 'future chain current',
      body: 'validchaintoken current leaf',
      supersedes: chainFuture.ref,
      validFrom: '2020-01-01',
      validTo: '2999-12-31',
    })
    const futureChainHits = (await harness.ok('fact_search', {
      query: 'validchaintoken',
    })) as { facts: FactSearchHit[] }
    expect(futureChainHits.facts.map((fact) => fact.ref).sort()).toEqual(
      [chainBase.ref, chainCurrent.ref].sort(),
    )
    expect(futureChainHits.facts.some((fact) => fact.ref === chainFuture.ref)).toBe(false)

    const chainRoot = await addFact({
      title: 'chain root',
      body: 'chaintoken root rule',
    })
    const chainMiddle = await addFact({
      title: 'chain middle',
      body: 'chaintoken middle rule',
      supersedes: chainRoot.ref,
    })
    const chainLeaf = await addFact({
      title: 'chain leaf',
      body: 'chaintoken leaf rule',
      supersedes: chainMiddle.ref,
    })
    const chainHits = (await harness.ok('fact_search', { query: 'chaintoken' })) as {
      facts: FactSearchHit[]
    }
    expect(chainHits.facts.map((fact) => fact.ref)).toEqual([chainLeaf.ref])

    const dupRoot = await addFact({ title: 'dup root', body: 'duptoken root rule' })
    const dupA = await addFact({
      title: 'dup alpha',
      body: 'duptoken alpha rule',
      supersedes: dupRoot.ref,
    })
    const dupB = await addFact({
      title: 'dup beta',
      body: 'duptoken beta rule',
      supersedes: dupRoot.ref,
    })
    const dupHits = (await harness.ok('fact_search', { query: 'duptoken' })) as {
      facts: FactSearchHit[]
    }
    expect(dupHits.facts.map((fact) => fact.ref).sort()).toEqual([dupA.ref, dupB.ref].sort())
    const repeated = (await harness.ok('fact_search', { query: 'duptoken' })) as {
      facts: FactSearchHit[]
    }
    expect(repeated.facts.map((fact) => fact.ref)).toEqual(dupHits.facts.map((fact) => fact.ref))
    const original = (await harness.ok('fact_get', { ref: chainRoot.ref })) as { fact: Fact }
    expect(original.fact.title).toBe('chain root')
  })

  it('keeps stale facts visible with a needs-verification marker across tools and resources', async () => {
    const stale = await addFact({
      title: 'stale observation',
      body: 'stalescan body remains searchable',
    })
    harness.db.exec(
      `UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE ref = '${stale.ref}'`,
    )
    const searchHits = (await harness.ok('fact_search', { query: 'stalescan' })) as {
      facts: FactSearchHit[]
    }
    expect(searchHits.facts.map((fact) => fact.ref)).toEqual([stale.ref])
    expect(searchHits.facts[0]?.stale).toBe(true)
    expect(searchHits.facts[0]?.needsVerification).toBe(true)
    const unified = (await harness.ok('search', { query: 'stalescan' })) as SearchResults
    expect(unified.facts.map((fact) => fact.ref)).toEqual([stale.ref])
    expect(unified.facts[0]?.needsVerification).toBe(true)
    const detail = (await harness.ok('fact_get', { ref: stale.ref })) as {
      fact: Fact
      stale?: boolean
    }
    expect(detail.fact.stale).toBe(true)
    expect(detail.fact.needsVerification).toBe(true)
    const resource = (await resourceText(harness, 'harness://facts')) as {
      facts: { ref: string; stale: boolean; needsVerification: boolean }[]
    }
    expect(resource.facts.map((fact) => fact.ref)).toEqual([stale.ref])
    expect(resource.facts[0]?.stale).toBe(true)
    expect(resource.facts[0]?.needsVerification).toBe(true)
    const health = (await harness.ok('fact_health')) as {
      staleFacts: { ref: string; stale?: boolean; needsVerification?: boolean }[]
      counts: { staleFacts: number }
    }
    expect(health.staleFacts.map((entry) => entry.ref)).toEqual([stale.ref])
    expect(health.staleFacts[0]?.stale).toBe(true)
    expect(health.staleFacts[0]?.needsVerification).toBe(true)
    expect(health.counts.staleFacts).toBe(1)
  })

  it('uses the same visibility for search, resources, overview and health', async () => {
    const hidden = await addFact({
      title: 'hidden old observation',
      body: 'visibilitytoken old body',
    })
    harness.db.exec(
      `UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE ref = '${hidden.ref}'`,
    )
    const keeper = await addFact({
      title: 'future keeps current',
      body: 'visibilitytoken future body',
      supersedes: hidden.ref,
      validFrom: '2999-01-01',
    })
    const replacement = await addFact({
      title: 'current replacement',
      body: 'visibilitytoken replacement body',
      supersedes: hidden.ref,
      validFrom: '2020-01-01',
      validTo: '2999-12-31',
      links: [{ rel: 'about', dst: 'entity:visibility-layer' }],
    })
    const hits = (await harness.ok('fact_search', {
      query: 'visibilitytoken',
      includeSuperseded: true,
    })) as { facts: FactSearchHit[] }
    expect(hits.facts.map((fact) => fact.ref).sort()).toEqual([hidden.ref, replacement.ref].sort())
    expect(hits.facts.some((fact) => fact.ref === keeper.ref)).toBe(false)
    const current = (await harness.ok('fact_search', { query: 'visibilitytoken' })) as {
      facts: FactSearchHit[]
    }
    expect(current.facts.map((fact) => fact.ref)).toEqual([replacement.ref])
    const unified = (await harness.ok('search', { query: 'visibilitytoken' })) as SearchResults
    expect(unified.facts.map((fact) => fact.ref)).toEqual([replacement.ref])
    const resource = (await resourceText(harness, 'harness://facts')) as {
      facts: { ref: string }[]
    }
    expect(resource.facts.map((fact) => fact.ref)).toEqual([replacement.ref])
    const health = (await harness.ok('fact_health')) as {
      counts: { orphanFacts: number; staleFacts: number }
      orphanFacts: { ref: string }[]
      staleFacts: { ref: string }[]
    }
    expect(health.staleFacts).toEqual([])
    expect(health.counts.staleFacts).toBe(0)
    expect(health.orphanFacts.map((entry) => entry.ref)).toEqual([])
    expect(health.counts.orphanFacts).toBe(0)
    const overview = (await harness.ok('overview')) as Overview & {
      facts: { total: number; health: Record<string, number>; recent: { ref: string }[] }
    }
    expect(overview.facts.total).toBe(1)
    expect(overview.facts.health).toEqual(health.counts)
    expect(overview.facts.recent.map((fact) => fact.ref)).toEqual([replacement.ref])
    const original = (await harness.ok('fact_get', { ref: hidden.ref })) as { fact: Fact }
    expect(original.fact.title).toBe('hidden old observation')
    const hiddenResource = (await resourceText(harness, `harness://facts/${hidden.ref}`)) as {
      fact: Fact
    }
    expect(hiddenResource.fact.title).toBe('hidden old observation')
  })

  it('flags same subject+attribute+environment conflicts without merging and keeps environments and periods distinct', async () => {
    await harness.ok('task_create', {
      id: 'T1',
      title: 'conflict task',
      spec: 'AC: conflicts visible',
    })
    const first = await addFact({
      title: 'gateway timeout production',
      body: 'conflicttoken gateway timeout is 30s',
      subject: '  API-Gateway ',
      attribute: 'timeout',
      value: '30s',
      environment: 'Production',
      validFrom: '2025-01-01',
      validTo: '2035-12-31',
      links: [{ rel: 'discovered-in', dst: 'task:T1' }],
    })
    const second = await addFact({
      title: 'gateway timeout production other',
      body: 'conflicttoken gateway timeout is 45s',
      subject: 'api-gateway',
      attribute: 'TIMEOUT',
      value: '45s',
      environment: 'production',
      validFrom: '2025-01-01',
      validTo: '2035-12-31',
      links: [{ rel: 'discovered-in', dst: 'task:T1' }],
    })
    const otherEnv = await addFact({
      title: 'gateway timeout staging',
      body: 'conflicttoken gateway timeout staging is 10s',
      subject: 'api-gateway',
      attribute: 'timeout',
      value: '10s',
      environment: 'staging',
      validFrom: '2025-01-01',
      validTo: '2035-12-31',
    })
    const otherPeriod = await addFact({
      title: 'gateway timeout old period',
      body: 'conflicttoken gateway timeout old period is 5s',
      subject: 'api-gateway',
      attribute: 'timeout',
      value: '5s',
      environment: 'production',
      validFrom: '2010-01-01',
      validTo: '2011-12-31',
    })
    expect(first.subject).toBe('api-gateway')
    expect(first.environment).toBe('production')
    const firstDetail = (await harness.ok('fact_get', { ref: first.ref })) as { fact: Fact }
    const secondDetail = (await harness.ok('fact_get', { ref: second.ref })) as { fact: Fact }
    expect(firstDetail.fact.conflict).toBe(true)
    expect(secondDetail.fact.conflict).toBe(true)
    expect(firstDetail.fact.conflictsWith).toEqual([second.ref])
    expect(secondDetail.fact.conflictsWith).toEqual([first.ref])
    expect(otherEnv.conflict).toBe(false)
    expect(otherEnv.conflictsWith).toEqual([])
    expect(otherPeriod.conflict).toBe(false)
    expect(otherPeriod.conflictsWith).toEqual([])
    const hits = (await harness.ok('fact_search', { query: 'conflicttoken' })) as {
      facts: FactSearchHit[]
    }
    const currentHits = hits.facts.filter((fact) =>
      [first.ref, second.ref, otherEnv.ref].includes(fact.ref),
    )
    expect(currentHits.map((fact) => fact.ref).sort()).toEqual(
      [first.ref, second.ref, otherEnv.ref].sort(),
    )
    expect(currentHits.find((fact) => fact.ref === first.ref)?.conflictsWith).toEqual([second.ref])
    expect(currentHits.find((fact) => fact.ref === second.ref)?.conflictsWith).toEqual([first.ref])
    expect(currentHits.find((fact) => fact.ref === first.ref)?.value).toBe('30s')
    expect(currentHits.find((fact) => fact.ref === second.ref)?.value).toBe('45s')

    const context = (await harness.ok('context_for_task', { taskId: 'T1' })) as {
      items: { ref: string; conflict?: boolean; conflictsWith?: string[] }[]
    }
    const contextFirst = context.items.find((item) => item.ref === `fact:${first.ref}`)
    const contextSecond = context.items.find((item) => item.ref === `fact:${second.ref}`)
    expect(contextFirst?.conflict).toBe(true)
    expect(contextFirst?.conflictsWith).toEqual([second.ref])
    expect(contextSecond?.conflict).toBe(true)
    expect(contextSecond?.conflictsWith).toEqual([first.ref])

    const partial = await harness.err('fact_add', {
      kind: 'note',
      title: 'partial metadata',
      body: 'missing value',
      subject: 'api-gateway',
      attribute: 'timeout',
    })
    expect(partial).toContain('subject, attribute and value')
    const envOnly = await harness.err('fact_add', {
      kind: 'note',
      title: 'env only',
      body: 'missing coordinates',
      environment: 'production',
    })
    expect(envOnly).toContain('environment requires')
  })

  it('keeps dispute, qualify, resolve and supersede events append-only with distinct status across search, context and history', async () => {
    await harness.ok('task_create', {
      id: 'T2',
      title: 'lifecycle task',
      spec: 'AC: lifecycle visible',
    })
    const disputed = await addFact({
      title: 'disputed observation',
      body: 'lifecycletoken disputed current observation',
      links: [{ rel: 'discovered-in', dst: 'task:T2' }],
    })
    const target = await addFact({
      title: 'conflicting supporting fact',
      body: 'lifecycletoken supporting observation',
    })
    const recordedDispute = (await harness.ok('fact_dispute', {
      ref: disputed.ref,
      note: 'two runs disagreed',
      origin: 'user',
      targetRef: target.ref,
    })) as { action: string; origin: string; targetRef: string; note: string }
    expect(recordedDispute.action).toBe('dispute')
    expect(recordedDispute.origin).toBe('user')
    expect(recordedDispute.targetRef).toBe(target.ref)
    expect(recordedDispute.note).toBe('two runs disagreed')
    const qualified = (await harness.ok('fact_qualify', {
      ref: disputed.ref,
      note: 'only under cold cache',
      environment: 'staging',
      origin: 'agent',
    })) as { action: string; environment: string }
    expect(qualified.action).toBe('qualify')
    expect(qualified.environment).toBe('staging')

    let detail = (await harness.ok('fact_get', { ref: disputed.ref })) as {
      fact: Fact
      events: {
        action: string
        origin: string
        note: string
        targetRef: string | null
        environment: string | null
      }[]
    }
    expect(detail.fact.disputed).toBe(true)
    expect(detail.fact.qualified).toBe(true)
    expect(detail.fact.status).toBe('disputed')
    expect(detail.events.map((event) => event.action)).toEqual(['dispute', 'qualify'])
    expect(detail.events[0]?.origin).toBe('user')
    expect(detail.events[1]?.environment).toBe('staging')

    const search = (await harness.ok('fact_search', { query: 'lifecycletoken' })) as {
      facts: FactSearchHit[]
    }
    const hit = search.facts.find((fact) => fact.ref === disputed.ref)
    expect(hit?.disputed).toBe(true)
    expect(hit?.qualified).toBe(true)
    expect(hit?.status).toBe('disputed')

    const context = (await harness.ok('context_for_task', { taskId: 'T2' })) as {
      items: { ref: string; disputed?: boolean; qualified?: boolean; status?: string }[]
    }
    const item = context.items.find((entry) => entry.ref === `fact:${disputed.ref}`)
    expect(item?.disputed).toBe(true)
    expect(item?.qualified).toBe(true)
    expect(item?.status).toBe('disputed')

    await harness.ok('fact_resolve', {
      ref: disputed.ref,
      note: 'confirmed after re-run',
      origin: 'user',
    })
    detail = (await harness.ok('fact_get', { ref: disputed.ref })) as typeof detail
    expect(detail.fact.disputed).toBe(false)
    expect(detail.fact.qualified).toBe(true)
    expect(detail.events.map((event) => event.action)).toEqual(['dispute', 'qualify', 'resolve'])

    const successor = await addFact({
      title: 'successor observation',
      body: 'lifecycletoken successor observation',
    })
    const supersedeEvent = (await harness.ok('fact_supersede', {
      ref: target.ref,
      supersededBy: successor.ref,
      note: 'newer measurement',
      origin: 'user',
    })) as { action: string; targetRef: string; note: string }
    expect(supersedeEvent.action).toBe('supersede')
    expect(supersedeEvent.targetRef).toBe(successor.ref)

    const expired = await addFact({
      title: 'expired observation',
      body: 'lifecycletoken expired observation',
      validFrom: '2010-01-01',
      validTo: '2011-12-31',
    })
    const stale = await addFact({
      title: 'stale observation',
      body: 'lifecycletoken stale observation',
    })
    harness.db.exec(
      `UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE ref = '${stale.ref}'`,
    )

    const defaultSearch = (await harness.ok('fact_search', { query: 'lifecycletoken' })) as {
      facts: FactSearchHit[]
    }
    expect(defaultSearch.facts.map((fact) => fact.ref).sort()).toEqual(
      [disputed.ref, successor.ref, stale.ref].sort(),
    )
    expect(defaultSearch.facts.find((fact) => fact.ref === stale.ref)?.status).toBe('stale')
    expect(defaultSearch.facts.find((fact) => fact.ref === stale.ref)?.stale).toBe(true)
    expect(defaultSearch.facts.some((fact) => fact.ref === target.ref)).toBe(false)
    expect(defaultSearch.facts.some((fact) => fact.ref === expired.ref)).toBe(false)

    const expiredSearch = (await harness.ok('fact_search', {
      query: 'lifecycletoken',
      includeExpired: true,
    })) as { facts: FactSearchHit[] }
    expect(expiredSearch.facts.find((fact) => fact.ref === expired.ref)?.expired).toBe(true)
    expect(expiredSearch.facts.find((fact) => fact.ref === expired.ref)?.status).toBe('expired')
    expect(expiredSearch.facts.some((fact) => fact.ref === target.ref)).toBe(false)

    const history = (await harness.ok('fact_search', {
      query: 'lifecycletoken',
      includeHistory: true,
    })) as { facts: FactSearchHit[] }
    const statusByRef = new Map(history.facts.map((fact) => [fact.ref, fact.status]))
    expect(statusByRef.get(target.ref)).toBe('superseded')
    expect(statusByRef.get(expired.ref)).toBe('expired')
    expect(statusByRef.get(stale.ref)).toBe('stale')
    expect(history.facts.find((fact) => fact.ref === target.ref)?.superseded).toBe(true)

    const factHistory = (await harness.ok('fact_history', { ref: target.ref })) as {
      facts: Fact[]
      events: { action: string; note: string; origin: string }[]
    }
    expect(factHistory.facts[0]?.superseded).toBe(true)
    expect(factHistory.events.at(-1)).toMatchObject({
      action: 'supersede',
      note: 'newer measurement',
      origin: 'user',
    })
  })

  it('keeps future-successor conflicts visible, lists only overlapping conflictsWith pairs and rejects supersession cycles', async () => {
    const current = await addFact({
      kind: 'api-fact',
      title: 'future conflict current',
      body: 'futureconflict value one',
      subject: 'future-subject',
      attribute: 'setting',
      value: 'one',
      environment: 'production',
    })
    const futureSuccessor = await addFact({
      kind: 'api-fact',
      title: 'future conflict successor',
      body: 'futureconflict value two',
      subject: 'future-subject',
      attribute: 'setting',
      value: 'two',
      environment: 'production',
      supersedes: current.ref,
      validFrom: '2099-01-01',
    })
    expect(futureSuccessor.status).toBe('future')
    const currentDetail = (await harness.ok('fact_get', { ref: current.ref })) as { fact: Fact }
    const futureDetail = (await harness.ok('fact_get', { ref: futureSuccessor.ref })) as {
      fact: Fact
    }
    expect(currentDetail.fact.superseded).toBe(false)
    expect(currentDetail.fact.conflict).toBe(true)
    expect(currentDetail.fact.conflictsWith).toEqual([futureSuccessor.ref])
    expect(futureDetail.fact.conflict).toBe(true)
    expect(futureDetail.fact.conflictsWith).toEqual([current.ref])

    const currentTarget = await addFact({
      kind: 'note',
      title: 'current target for invalid future successor',
      body: 'futureconflict target',
    })
    const futureRejected = await harness.err('fact_supersede', {
      ref: currentTarget.ref,
      supersededBy: futureSuccessor.ref,
    })
    expect(futureRejected).toContain('currently valid')

    const overlapA = await addFact({
      kind: 'note',
      title: 'overlap A',
      body: 'overlapwindow value a',
      subject: 'window-subject',
      attribute: 'window',
      value: 'a',
      environment: 'test',
      validFrom: '2026-01-01',
      validTo: '2026-01-31',
    })
    const overlapB = await addFact({
      kind: 'note',
      title: 'overlap B',
      body: 'overlapwindow value b',
      subject: 'window-subject',
      attribute: 'window',
      value: 'b',
      environment: 'test',
      validFrom: '2026-01-15',
      validTo: '2026-03-31',
    })
    const overlapC = await addFact({
      kind: 'note',
      title: 'overlap C',
      body: 'overlapwindow value c',
      subject: 'window-subject',
      attribute: 'window',
      value: 'c',
      environment: 'test',
      validFrom: '2026-03-01',
      validTo: '2026-03-31',
    })
    const detailA = ((await harness.ok('fact_get', { ref: overlapA.ref })) as { fact: Fact }).fact
    const detailB = ((await harness.ok('fact_get', { ref: overlapB.ref })) as { fact: Fact }).fact
    const detailC = ((await harness.ok('fact_get', { ref: overlapC.ref })) as { fact: Fact }).fact
    expect(detailA.conflictsWith).toEqual([overlapB.ref])
    expect(detailB.conflictsWith).toEqual([overlapA.ref, overlapC.ref])
    expect(detailC.conflictsWith).toEqual([overlapB.ref])
    expect(detailA.conflictsWith).not.toContain(overlapC.ref)

    const cycleA = await addFact({ kind: 'note', title: 'cycle A', body: 'cycle body A' })
    const cycleB = await addFact({ kind: 'note', title: 'cycle B', body: 'cycle body B' })
    await harness.ok('fact_supersede', {
      ref: cycleA.ref,
      supersededBy: cycleB.ref,
      note: 'B succeeds A',
    })
    const cycleError = await harness.err('fact_supersede', {
      ref: cycleB.ref,
      supersededBy: cycleA.ref,
      note: 'A cannot succeed B',
    })
    expect(cycleError.toLowerCase()).toContain('cycle')
  })

  it('dispute/qualify/resolve change conflict warnings and advertised actions are valid', async () => {
    const parseAction = (action: string): { name: string; args: Record<string, string> } => {
      const [name, ...tokens] = action.split(' ')
      const args: Record<string, string> = {}
      for (const token of tokens) {
        const index = token.indexOf('=')
        if (index > 0) args[token.slice(0, index)] = token.slice(index + 1)
      }
      return { name: name ?? '', args }
    }
    const doctorConflict = async (): Promise<{
      status: string
      count: number
      examples: Record<string, unknown>[]
      action: string | null
    }> => {
      const report = (await harness.ok('project_doctor')) as {
        checks: {
          id: string
          status: string
          count: number
          examples: Record<string, unknown>[]
          action: string | null
        }[]
      }
      const check = report.checks.find((entry) => entry.id === 'knowledge-conflicts')
      if (check === undefined) throw new Error('knowledge-conflicts check missing')
      return check
    }

    const disputeA = await addFact({
      kind: 'api-fact',
      title: 'dispute conflict A',
      body: 'disputeconflict value A',
      subject: 'dispute-subject',
      attribute: 'state',
      value: 'a',
      environment: 'production',
    })
    const disputeB = await addFact({
      kind: 'api-fact',
      title: 'dispute conflict B',
      body: 'disputeconflict value B',
      subject: 'dispute-subject',
      attribute: 'state',
      value: 'b',
      environment: 'production',
    })
    const initial = await doctorConflict()
    expect(initial.status).toBe('warn')
    const advertisedDispute = String(initial.examples[0]?.action ?? '')
    expect(advertisedDispute).toContain('note=')
    const disputeCall = parseAction(advertisedDispute)
    expect(disputeCall.name).toBe('fact_dispute')
    expect(disputeCall.args.note?.length ?? 0).toBeGreaterThan(0)
    await harness.ok(disputeCall.name, disputeCall.args)
    const disputedFact = ((await harness.ok('fact_get', { ref: disputeA.ref })) as { fact: Fact })
      .fact
    expect(disputedFact.disputed).toBe(true)
    expect(disputedFact.status).toBe('disputed')
    const duringDispute = await doctorConflict()
    expect(duringDispute.status).toBe('warn')
    const taskAttention = (await harness.ok('task_get', { id: 'T0' }).catch(async () => {
      await harness.ok('task_create', { id: 'T0', title: 'attention task', spec: 'AC: attention' })
      return harness.ok('task_get', { id: 'T0' })
    })) as { attention: { items: { code: string; action: string; status?: string }[] } }
    const conflictAttention = taskAttention.attention.items.find(
      (item) => item.code === 'knowledge-conflict',
    )
    expect(conflictAttention?.status).toBe('disputed')
    const resolveAction = String(conflictAttention?.action ?? '')
    expect(resolveAction).toContain('fact_resolve')
    expect(resolveAction).toContain('note=')
    const resolveCall = parseAction(resolveAction)
    await harness.ok(resolveCall.name, resolveCall.args)
    const resolvedFact = (await harness.ok('fact_get', { ref: disputeA.ref })) as {
      fact: Fact
      events: { action: string }[]
    }
    expect(resolvedFact.fact.disputed).toBe(false)
    expect(resolvedFact.fact.qualified).toBe(false)
    expect(resolvedFact.fact.conflict).toBe(true)
    expect(resolvedFact.fact.conflictsWith).toEqual([disputeB.ref])
    expect(resolvedFact.events.map((event) => event.action)).toEqual(['dispute', 'resolve'])
    expect((await doctorConflict()).status).toBe('ok')

    const qualifyA = await addFact({
      kind: 'api-fact',
      title: 'qualify conflict A',
      body: 'qualifyconflict value A',
      subject: 'qualify-subject',
      attribute: 'state',
      value: 'a',
      environment: 'production',
    })
    const qualifyB = await addFact({
      kind: 'api-fact',
      title: 'qualify conflict B',
      body: 'qualifyconflict value B',
      subject: 'qualify-subject',
      attribute: 'state',
      value: 'b',
      environment: 'production',
    })
    const beforeQualify = await doctorConflict()
    expect(beforeQualify.status).toBe('warn')
    await harness.ok('fact_qualify', {
      ref: qualifyA.ref,
      note: 'only applies during migration',
      environment: 'production',
    })
    const qualifiedFact = (await harness.ok('fact_get', { ref: qualifyA.ref })) as {
      fact: Fact
      events: { action: string }[]
    }
    expect(qualifiedFact.fact.qualified).toBe(true)
    expect(qualifiedFact.fact.conflict).toBe(true)
    expect(qualifiedFact.fact.conflictsWith).toEqual([qualifyB.ref])
    expect(qualifiedFact.events.map((event) => event.action)).toEqual(['qualify'])
    expect((await doctorConflict()).status).toBe('ok')
  })
})
