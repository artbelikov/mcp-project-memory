import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  baselineLexicalSearch,
  evaluateRetrieval,
  RETRIEVAL_CORPUS,
  RETRIEVAL_RESULT_LIMIT,
  seedRetrievalCorpus,
} from '../src/evaluation/retrieval.js'
import type { FactSearchHit } from '../src/repositories/facts.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

describe('T37 offline retrieval evaluation', () => {
  it('freezes a balanced labeled corpus with predeclared metrics and tune/heldout splits', () => {
    const queries = RETRIEVAL_CORPUS.queries
    const tune = queries.filter((query) => query.split === 'tune')
    const heldout = queries.filter((query) => query.split === 'heldout')
    expect(queries.length).toBeGreaterThanOrEqual(30)
    expect(heldout.length).toBeGreaterThanOrEqual(15)
    expect(tune.length).toBeGreaterThanOrEqual(15)
    expect(new Set(queries.map((query) => query.id)).size).toBe(queries.length)
    for (const category of [
      'exact-id',
      'alias',
      'paraphrase',
      'multilingual',
      'stale',
      'conflict',
      'unrelated',
    ] as const) {
      expect(queries.some((query) => query.category === category)).toBe(true)
      expect(heldout.some((query) => query.category === category)).toBe(true)
    }
    expect(RETRIEVAL_CORPUS.predeclaredMetrics.recallAt5).toContain('top-5')
    expect(RETRIEVAL_CORPUS.predeclaredMetrics.mrr.toLowerCase()).toContain('reciprocal rank')
    expect(RETRIEVAL_CORPUS.predeclaredMetrics.mrr).toContain('top-5')
    expect(RETRIEVAL_CORPUS.predeclaredMetrics.responseBytes).toContain('6000')
    expect(RETRIEVAL_CORPUS.predeclaredMetrics.latencyMs).toContain('median')
    expect(RETRIEVAL_CORPUS.facts.length).toBeGreaterThanOrEqual(18)
    expect(RETRIEVAL_CORPUS.aliases.length).toBeGreaterThanOrEqual(10)
    const heldoutParaphrases = heldout.filter((query) => query.category === 'paraphrase')
    expect(heldoutParaphrases.some((query) => query.paraphraseKind === 'alias')).toBe(true)
    const lexicalParaphrases = heldoutParaphrases.filter(
      (query) => query.paraphraseKind === 'lexical',
    )
    expect(lexicalParaphrases.length).toBeGreaterThanOrEqual(2)
    for (const query of lexicalParaphrases) {
      expect(
        RETRIEVAL_CORPUS.aliases.some((alias) =>
          query.query.toLowerCase().includes(alias.alias.replace(/-/g, ' ')),
        ),
      ).toBe(false)
    }
    const exactQueries = queries.filter((query) => query.category === 'exact-id')
    const maxRef = Math.max(
      ...exactQueries.map((query) => Number(/^F(\d+)$/i.exec(query.query)?.[1] ?? 0)),
    )
    expect(maxRef).toBeLessThanOrEqual(RETRIEVAL_CORPUS.facts.length)
  })

  it('evaluates baseline and candidate with held-out alias/paraphrase recall gain and no exact-ID regression', async () => {
    const seed = seedRetrievalCorpus(harness.store)
    const evaluation = evaluateRetrieval(harness.store, RETRIEVAL_CORPUS, seed)
    expect(evaluation.gates.exactIdNoRegression).toBe(true)
    expect(evaluation.gates.heldoutAliasParaphraseRecallGain).toBeGreaterThan(0)
    expect(evaluation.gates.heldoutAliasParaphraseMrrGain).toBeGreaterThan(0)
    expect(evaluation.gates.responseBytesWithinCeiling).toBe(true)
    expect(evaluation.gates.unrelatedQuiet).toBe(true)
    expect(evaluation.gates.keptOnlyGains).toBe(true)
    expect(evaluation.candidate.overall.recallAt5).toBeGreaterThanOrEqual(
      evaluation.baseline.overall.recallAt5,
    )
    expect(evaluation.candidate.heldout.recallAt5).toBeGreaterThan(
      evaluation.baseline.heldout.recallAt5,
    )
    expect(evaluation.candidate.overall.recallAt5).toBeGreaterThanOrEqual(0.85)
    expect(evaluation.t40Recommendation).toContain('T40')
    expect(evaluation.t40Recommendation).toContain(`queries=${RETRIEVAL_CORPUS.queries.length}`)
    expect(evaluation.t40Recommendation).toContain(
      `recall@5 gain=${evaluation.gates.heldoutAliasParaphraseRecallGain.toFixed(3)}`,
    )
    expect(evaluation.t40Recommendation).toContain(
      `MRR gain=${evaluation.gates.heldoutAliasParaphraseMrrGain.toFixed(3)}`,
    )
    expect(evaluation.t40Recommendation).toContain(`misses=${evaluation.misses.length}`)
    for (const outcome of evaluation.outcomes) {
      expect(Number.isFinite(outcome.latencyMs)).toBe(true)
      expect(outcome.latencyMs).toBeGreaterThanOrEqual(0)
      expect(outcome.responseBytes).toBeLessThanOrEqual(6000)
      expect(outcome.retrieved.length).toBeLessThanOrEqual(RETRIEVAL_RESULT_LIMIT)
    }
    expect(baselineLexicalSearch(harness.store, 'gateway').refs.length).toBeLessThanOrEqual(
      RETRIEVAL_RESULT_LIMIT,
    )
    expect(Array.isArray(evaluation.misses)).toBe(true)
    for (const outcome of evaluation.outcomes.filter((entry) => entry.category === 'unrelated')) {
      expect(outcome.retrieved).toEqual([])
      expect(outcome.recallAt5).toBe(1)
      expect(outcome.miss).toBe(false)
    }
    const exactOutcomes = evaluation.outcomes.filter((entry) => entry.category === 'exact-id')
    expect(exactOutcomes.every((entry) => entry.retrieved[0] === entry.expected[0])).toBe(true)
    console.log(
      `[retrieval] corpus=${RETRIEVAL_CORPUS.queries.length} tune=${evaluation.candidate.tune.queryCount} heldout=${evaluation.candidate.heldout.queryCount} ` +
        `baseline recall@5=${evaluation.baseline.overall.recallAt5.toFixed(3)} mrr=${evaluation.baseline.overall.mrr.toFixed(3)} ` +
        `candidate recall@5=${evaluation.candidate.overall.recallAt5.toFixed(3)} mrr=${evaluation.candidate.overall.mrr.toFixed(3)} ` +
        `heldout alias/paraphrase recall gain=${evaluation.gates.heldoutAliasParaphraseRecallGain.toFixed(3)} ` +
        `misses=${evaluation.misses.length} maxBytes=${evaluation.candidate.overall.maxResponseBytes}`,
    )
  })

  it('keeps exact-ID, alias, stale, conflict and visibility behavior aligned across fact_search and search', async () => {
    const seed = seedRetrievalCorpus(harness.store)
    const exact = (await harness.ok('fact_search', { query: 'F3' })) as { facts: FactSearchHit[] }
    expect(exact.facts[0]?.ref).toBe(seed.refByKey['exact-audit'])
    expect(exact.facts[0]?.createdAt).toBeDefined()
    const alias = (await harness.ok('fact_search', { query: 'secret vault' })) as {
      facts: FactSearchHit[]
    }
    expect(alias.facts.map((fact) => fact.ref)).toContain(seed.refByKey['cache-eviction'])
    const baselineAlias = baselineLexicalSearch(harness.store, 'secret vault')
    expect(baselineAlias.refs).not.toContain(seed.refByKey['cache-eviction'])
    const unified = (await harness.ok('search', { query: 'gw' })) as {
      facts: { ref: string }[]
    }
    expect(unified.facts.map((fact) => fact.ref)).toContain(seed.refByKey['gw-timeout'])
    const entityFilter = (await harness.ok('fact_search', {
      entity: 'connection-drops',
      query: 'heartbeat',
    })) as { facts: FactSearchHit[] }
    expect(entityFilter.facts.map((fact) => fact.ref)).toContain(
      seed.refByKey['long-poll-heartbeat'],
    )

    const stale = (await harness.ok('fact_search', { query: 'legacy queue worker' })) as {
      facts: FactSearchHit[]
    }
    const staleHit = stale.facts.find((fact) => fact.ref === seed.refByKey['stale-old'])
    expect(staleHit?.stale).toBe(true)
    expect(staleHit?.needsVerification).toBe(true)
    expect(staleHit?.status).toBe('stale')

    const conflicts = (await harness.ok('fact_search', {
      query: 'production gateway timeout',
    })) as { facts: FactSearchHit[] }
    const a = conflicts.facts.find((fact) => fact.ref === seed.refByKey['conflict-prod-a'])
    const b = conflicts.facts.find((fact) => fact.ref === seed.refByKey['conflict-prod-b'])
    expect(a?.conflict).toBe(true)
    expect(b?.conflict).toBe(true)
    expect(a?.conflictsWith).toContain(seed.refByKey['conflict-prod-b'])
    expect(b?.conflictsWith).toContain(seed.refByKey['conflict-prod-a'])
    expect(conflicts.facts.some((fact) => fact.ref === seed.refByKey['conflict-staging'])).toBe(
      true,
    )

    const unrelated = (await harness.ok('fact_search', { query: 'kangaroo photograph' })) as {
      facts: FactSearchHit[]
    }
    expect(unrelated.facts).toEqual([])

    const expired = harness.store.facts.append({
      kind: 'note',
      title: 'expired retrieval fact',
      body: 'expiredvisibilitytoken old note',
      validFrom: '2020-01-01',
      validTo: '2020-12-31',
    })
    const hidden = (await harness.ok('fact_search', { query: 'expiredvisibilitytoken' })) as {
      facts: FactSearchHit[]
    }
    expect(hidden.facts).toEqual([])
    const shown = (await harness.ok('fact_search', {
      query: 'expiredvisibilitytoken',
      includeExpired: true,
    })) as { facts: FactSearchHit[] }
    expect(shown.facts.map((fact) => fact.ref)).toEqual([expired.fact.ref])
    expect(shown.facts[0]?.status).toBe('expired')
  })

  it('uses alias-of links in task context and resume relevant refs', async () => {
    const seed = seedRetrievalCorpus(harness.store)
    const targetRef = seed.refByKey['long-poll-heartbeat']
    await harness.ok('task_create', {
      id: 'T1',
      title: 'investigate connection drops',
      spec: 'AC: connection drops are explained from the knowledge base',
    })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('fact_link', {
      src: 'task:T1',
      rel: 'affects',
      dst: 'entity:connection-drops',
    })
    const context = (await harness.ok('context_for_task', { taskId: 'T1' })) as {
      items: { ref: string; reason: string }[]
    }
    expect(context.items.some((item) => item.ref === `fact:${targetRef}`)).toBe(true)
    const resumed = (await harness.ok('session_resume', {})) as {
      task: { id: string } | null
      relevantRefs: { ref: string; reason: string }[]
    }
    expect(resumed.task?.id).toBe('T1')
    expect(
      resumed.relevantRefs.some(
        (entry) => entry.ref === targetRef && entry.reason === 'alias-link',
      ),
    ).toBe(true)
  })

  it('omits hidden or superseded facts from resume relevantRefs like context_for_task', async () => {
    const oldFact = harness.store.facts.append({
      kind: 'note',
      title: 'superseded resume fact',
      body: 'supersededresumetoken old fact',
    })
    const successor = harness.store.facts.append({
      kind: 'note',
      title: 'successor resume fact',
      body: 'supersededresumetoken new fact',
      supersedes: oldFact.fact.ref,
    })
    const expired = harness.store.facts.append({
      kind: 'note',
      title: 'expired resume fact',
      body: 'expiredresumetoken old fact',
      validFrom: '2020-01-01',
      validTo: '2020-12-31',
    })
    await harness.ok('task_create', {
      id: 'T1',
      title: 'resume visibility task',
      spec: 'AC: hidden refs omitted from resume',
    })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('fact_link', {
      src: 'task:T1',
      rel: 'affects',
      dst: `fact:${oldFact.fact.ref}`,
    })
    await harness.ok('fact_link', {
      src: 'task:T1',
      rel: 'affects',
      dst: `fact:${expired.fact.ref}`,
    })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'resume visibility',
      acceptance: 'AC: hidden refs omitted from resume',
      serves: ['T1', oldFact.fact.ref, successor.fact.ref],
      outOfScope: ['none'],
      commands: ['node --version'],
    })
    const context = (await harness.ok('context_for_task', { taskId: 'T1' })) as {
      items: { ref: string }[]
    }
    expect(context.items.some((item) => item.ref === `fact:${oldFact.fact.ref}`)).toBe(false)
    expect(context.items.some((item) => item.ref === `fact:${expired.fact.ref}`)).toBe(false)
    const resumed = (await harness.ok('session_resume', {})) as {
      task: { id: string } | null
      relevantRefs: { ref: string; reason: string }[]
    }
    expect(resumed.task?.id).toBe('T1')
    expect(resumed.relevantRefs.some((entry) => entry.ref === oldFact.fact.ref)).toBe(false)
    expect(resumed.relevantRefs.some((entry) => entry.ref === expired.fact.ref)).toBe(false)
    expect(resumed.relevantRefs.some((entry) => entry.ref === successor.fact.ref)).toBe(true)
  })
})
