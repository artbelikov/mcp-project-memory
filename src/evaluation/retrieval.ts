import { performance } from 'node:perf_hooks'
import type { FactKind, FactOrigin, FactPage } from '../repositories/facts.js'
import { encodeFactOffsetCursor } from '../repositories/facts.js'
import { factVisibleSql } from '../repositories/knowledge-visibility.js'
import type { HarnessStore } from '../store.js'
import { ftsMatchQuery } from '../util.js'

export type RetrievalCategory =
  | 'exact-id'
  | 'alias'
  | 'paraphrase'
  | 'multilingual'
  | 'stale'
  | 'conflict'
  | 'unrelated'

export type RetrievalSplit = 'tune' | 'heldout'

export type CorpusFact = {
  key: string
  kind: FactKind
  title: string
  body: string
  origin?: FactOrigin
  confidence?: number
  subject?: string
  attribute?: string
  value?: string
  environment?: string
  validFrom?: string
  validTo?: string
  links?: { rel: string; dst: string }[]
  stale?: boolean
}

export type CorpusAlias = {
  alias: string
  canonical: string
}

export type CorpusQuery = {
  id: string
  split: RetrievalSplit
  category: RetrievalCategory
  query: string
  expectedKeys: string[]
  paraphraseKind?: 'alias' | 'lexical'
}

export type RetrievalCorpus = {
  version: number
  description: string
  predeclaredMetrics: {
    recallAt5: string
    mrr: string
    responseBytes: string
    latencyMs: string
  }
  baseline: string
  candidate: string
  t40Recommendation: string
  facts: CorpusFact[]
  aliases: CorpusAlias[]
  queries: CorpusQuery[]
}

export const RETRIEVAL_CORPUS: RetrievalCorpus = {
  version: 1,
  description:
    'Offline synthetic project-memory retrieval corpus with fixed tune/heldout splits covering exact F-refs, entity aliases, paraphrases, multilingual terms, stale and conflicting facts, and unrelated queries.',
  predeclaredMetrics: {
    recallAt5:
      'Mean per-query fraction of expected fact refs present in the top-5 results; an unrelated query with no expected refs scores 1 only when zero facts are returned, otherwise 0.',
    mrr: 'Mean reciprocal rank of the first expected fact ref across the shared top-5 ranked result list used by both baseline and candidate; an unrelated query with no expected refs scores 1 only when zero facts are returned, otherwise 0.',
    responseBytes:
      'Maximum UTF-8 byte length of the serialized fact_search-equivalent page payload (facts, total, nextCursor, truncated); must stay within the 6000-byte list-page ceiling.',
    latencyMs:
      'Per-query wall-clock milliseconds for the candidate fact_search page, reported as median and p95; no wall-clock CI cutoff is enforced.',
  },
  baseline:
    'Lexical-only FTS5/bm25 fact search with existing visibility (no exact-ref resolver and no alias-of graph expansion).',
  candidate:
    'Deterministic lexical + exact F-ref + entity alias-of graph expansion ranking over the same visibility and response bounds.',
  t40Recommendation:
    'Keep the exact-ref resolver and alias-of graph expansion. Defer semantic embeddings/hybrid vector retrieval to T40 after separate go/no-go and only if future held-out paraphrases without an explicit alias link remain missed. T41 foreign-history remapping and T42 read-only viewer remain deferred options.',
  facts: [
    {
      key: 'gw-timeout',
      kind: 'api-fact',
      title: 'API gateway idle timeout',
      body: 'the upstream API gateway terminates idle long polling connections after about fifteen seconds',
      links: [{ rel: 'affects', dst: 'entity:api-gateway' }],
    },
    {
      key: 'wal-checkpoint',
      kind: 'gotcha',
      title: 'WAL checkpoint stalls writers',
      body: 'SQLite WAL checkpoints block concurrent writers during large transactions',
      links: [{ rel: 'affects', dst: 'entity:storage-layer' }],
    },
    {
      key: 'exact-audit',
      kind: 'note',
      title: 'Deployment audit marker alpha',
      body: 'deployment audit runbook marker zephyr-signed',
      links: [{ rel: 'about', dst: 'entity:deploy-pipeline' }],
    },
    {
      key: 'retry-budget',
      kind: 'note',
      title: 'Retry budget policy',
      body: 'the client retries failed requests three times with exponential backoff and jitter',
      links: [{ rel: 'affects', dst: 'entity:retry-policy' }],
    },
    {
      key: 'cache-eviction',
      kind: 'insight',
      title: 'Credential cache eviction',
      body: 'the credential cache evicts entries after five minutes of inactivity',
      links: [{ rel: 'affects', dst: 'entity:credential-cache' }],
    },
    {
      key: 'cjk-search',
      kind: 'note',
      title: '搜索索引行为',
      body: '搜索索引会匹配数据库记录并返回 API 超时说明',
    },
    {
      key: 'cjk-lock',
      kind: 'note',
      title: '数据库锁等待',
      body: '数据库写锁会在长事务期间等待并重试',
    },
    {
      key: 'stale-old',
      kind: 'gotcha',
      title: 'Legacy queue worker limit',
      body: 'legacy queue worker processes only four jobs at once',
      stale: true,
    },
    {
      key: 'queue-current',
      kind: 'note',
      title: 'Queue worker concurrency',
      body: 'queue worker concurrency is configured by QUEUE_WORKERS',
    },
    {
      key: 'conflict-prod-a',
      kind: 'api-fact',
      title: 'Production gateway timeout value',
      body: 'production API gateway timeout is thirty seconds',
      subject: 'gateway',
      attribute: 'timeout',
      value: '30s',
      environment: 'production',
    },
    {
      key: 'conflict-prod-b',
      kind: 'api-fact',
      title: 'Production gateway timeout alternate',
      body: 'production API gateway timeout is forty five seconds',
      subject: 'gateway',
      attribute: 'timeout',
      value: '45s',
      environment: 'production',
    },
    {
      key: 'conflict-staging',
      kind: 'api-fact',
      title: 'Staging gateway timeout value',
      body: 'staging API gateway timeout is ten seconds',
      subject: 'gateway',
      attribute: 'timeout',
      value: '10s',
      environment: 'staging',
    },
    {
      key: 'long-poll-heartbeat',
      kind: 'gotcha',
      title: 'Long poll heartbeat window',
      body: 'clients must heartbeat below the long poll cutoff to keep sockets open',
      links: [{ rel: 'affects', dst: 'entity:long-poll-cutoff' }],
    },
    {
      key: 'sqlite-writer',
      kind: 'gotcha',
      title: 'SQLite single writer queue',
      body: 'database writes serialize through one writer and can back up under load',
      links: [{ rel: 'affects', dst: 'entity:sqlite-writer-contention' }],
    },
    {
      key: 'release-freeze',
      kind: 'note',
      title: 'Release freeze window',
      body: 'production deploys are frozen from Friday noon until Monday morning',
      links: [{ rel: 'affects', dst: 'entity:release-freeze' }],
    },
    {
      key: 'session-token',
      kind: 'note',
      title: 'Session token rotation',
      body: 'expired session tokens rotate on next authenticated request',
      links: [{ rel: 'affects', dst: 'entity:session-ttl' }],
    },
    {
      key: 'metrics-lag',
      kind: 'note',
      title: 'Metrics ingestion delay',
      body: 'metrics dashboards lag behind ingestion by up to two minutes',
      links: [{ rel: 'affects', dst: 'entity:metrics-pipeline' }],
    },
    {
      key: 'backup-cadence',
      kind: 'note',
      title: 'Nightly backup cadence',
      body: 'nightly backups run at 02:00 UTC and retain fourteen copies',
      links: [{ rel: 'affects', dst: 'entity:backup-policy' }],
    },
  ],
  aliases: [
    { alias: 'gw', canonical: 'api-gateway' },
    { alias: 'secret-vault', canonical: 'credential-cache' },
    { alias: 'vault-storage', canonical: 'credential-cache' },
    { alias: 'snapshot-schedule', canonical: 'backup-policy' },
    { alias: 'telemetry-freshness', canonical: 'metrics-pipeline' },
    { alias: 'signin-lifespan', canonical: 'session-ttl' },
    { alias: 'auth-lifespan', canonical: 'session-ttl' },
    { alias: 'connection-drops', canonical: 'long-poll-cutoff' },
    { alias: 'socket-drops', canonical: 'long-poll-cutoff' },
    { alias: 'idle-poll-cutoff', canonical: 'long-poll-cutoff' },
    { alias: 'single-thread-bottleneck', canonical: 'sqlite-writer-contention' },
    { alias: 'shipping-hiatus', canonical: 'release-freeze' },
    { alias: 'deploy-blackout', canonical: 'release-freeze' },
    { alias: 'recovery-cushion', canonical: 'retry-policy' },
  ],
  queries: [
    {
      id: 't01',
      split: 'tune',
      category: 'exact-id',
      query: 'F4',
      expectedKeys: ['retry-budget'],
    },
    {
      id: 't02',
      split: 'tune',
      category: 'exact-id',
      query: 'F15',
      expectedKeys: ['release-freeze'],
    },
    {
      id: 't03',
      split: 'tune',
      category: 'exact-id',
      query: 'f6',
      expectedKeys: ['cjk-search'],
    },
    {
      id: 't04',
      split: 'tune',
      category: 'exact-id',
      query: 'F1',
      expectedKeys: ['gw-timeout'],
    },
    {
      id: 't05',
      split: 'tune',
      category: 'alias',
      query: 'idle poll cutoff',
      expectedKeys: ['long-poll-heartbeat'],
    },
    {
      id: 't06',
      split: 'tune',
      category: 'alias',
      query: 'auth lifespan',
      expectedKeys: ['session-token'],
    },
    {
      id: 't07',
      split: 'tune',
      category: 'alias',
      query: 'vault storage',
      expectedKeys: ['cache-eviction'],
    },
    {
      id: 't08',
      split: 'tune',
      category: 'paraphrase',
      query: 'deploy blackout',
      expectedKeys: ['release-freeze'],
      paraphraseKind: 'alias',
    },
    {
      id: 't09',
      split: 'tune',
      category: 'paraphrase',
      query: 'writer pileup',
      expectedKeys: ['sqlite-writer'],
      paraphraseKind: 'alias',
    },
    {
      id: 't10',
      split: 'tune',
      category: 'paraphrase',
      query: 'backoff jitter retry',
      expectedKeys: ['retry-budget'],
      paraphraseKind: 'lexical',
    },
    {
      id: 't11',
      split: 'tune',
      category: 'multilingual',
      query: '搜索',
      expectedKeys: ['cjk-search'],
    },
    {
      id: 't12',
      split: 'tune',
      category: 'multilingual',
      query: '数据库',
      expectedKeys: ['cjk-search', 'cjk-lock'],
    },
    {
      id: 't13',
      split: 'tune',
      category: 'stale',
      query: 'legacy queue worker',
      expectedKeys: ['stale-old'],
    },
    {
      id: 't14',
      split: 'tune',
      category: 'stale',
      query: 'queue processes four jobs',
      expectedKeys: ['stale-old'],
    },
    {
      id: 't15',
      split: 'tune',
      category: 'conflict',
      query: 'production gateway timeout',
      expectedKeys: ['conflict-prod-a', 'conflict-prod-b'],
    },
    {
      id: 't16',
      split: 'tune',
      category: 'conflict',
      query: 'staging gateway timeout',
      expectedKeys: ['conflict-staging'],
    },
    {
      id: 't17',
      split: 'tune',
      category: 'unrelated',
      query: 'unicorn recipe',
      expectedKeys: [],
    },
    {
      id: 't18',
      split: 'tune',
      category: 'unrelated',
      query: 'banana orbit',
      expectedKeys: [],
    },
    {
      id: 'h01',
      split: 'heldout',
      category: 'exact-id',
      query: 'F3',
      expectedKeys: ['exact-audit'],
    },
    {
      id: 'h02',
      split: 'heldout',
      category: 'exact-id',
      query: 'F12',
      expectedKeys: ['conflict-staging'],
    },
    {
      id: 'h03',
      split: 'heldout',
      category: 'exact-id',
      query: 'F18',
      expectedKeys: ['backup-cadence'],
    },
    {
      id: 'h04',
      split: 'heldout',
      category: 'alias',
      query: 'gw',
      expectedKeys: ['gw-timeout'],
    },
    {
      id: 'h05',
      split: 'heldout',
      category: 'alias',
      query: 'secret vault',
      expectedKeys: ['cache-eviction'],
    },
    {
      id: 'h06',
      split: 'heldout',
      category: 'alias',
      query: 'snapshot schedule',
      expectedKeys: ['backup-cadence'],
    },
    {
      id: 'h07',
      split: 'heldout',
      category: 'alias',
      query: 'telemetry freshness',
      expectedKeys: ['metrics-lag'],
    },
    {
      id: 'h08',
      split: 'heldout',
      category: 'alias',
      query: 'signin lifespan',
      expectedKeys: ['session-token'],
    },
    {
      id: 'h09',
      split: 'heldout',
      category: 'alias',
      query: 'connection drops',
      expectedKeys: ['long-poll-heartbeat'],
    },
    {
      id: 'h10',
      split: 'heldout',
      category: 'alias',
      query: 'socket drops',
      expectedKeys: ['long-poll-heartbeat'],
    },
    {
      id: 'h11',
      split: 'heldout',
      category: 'paraphrase',
      query: 'single thread bottleneck',
      expectedKeys: ['sqlite-writer'],
      paraphraseKind: 'alias',
    },
    {
      id: 'h12',
      split: 'heldout',
      category: 'paraphrase',
      query: 'shipping hiatus',
      expectedKeys: ['release-freeze'],
      paraphraseKind: 'alias',
    },
    {
      id: 'h13',
      split: 'heldout',
      category: 'paraphrase',
      query: 'recovery cushion',
      expectedKeys: ['retry-budget'],
      paraphraseKind: 'alias',
    },
    {
      id: 'h21',
      split: 'heldout',
      category: 'paraphrase',
      query: 'expired login tokens rotate',
      expectedKeys: ['session-token'],
      paraphraseKind: 'lexical',
    },
    {
      id: 'h22',
      split: 'heldout',
      category: 'paraphrase',
      query: 'nightly backups retain copies',
      expectedKeys: ['backup-cadence'],
      paraphraseKind: 'lexical',
    },
    {
      id: 'h14',
      split: 'heldout',
      category: 'multilingual',
      query: '搜索索引',
      expectedKeys: ['cjk-search'],
    },
    {
      id: 'h15',
      split: 'heldout',
      category: 'multilingual',
      query: '数据库锁等待',
      expectedKeys: ['cjk-lock'],
    },
    {
      id: 'h16',
      split: 'heldout',
      category: 'stale',
      query: 'legacy queue worker limit',
      expectedKeys: ['stale-old'],
    },
    {
      id: 'h17',
      split: 'heldout',
      category: 'conflict',
      query: 'gateway timeout production value',
      expectedKeys: ['conflict-prod-a', 'conflict-prod-b'],
    },
    {
      id: 'h18',
      split: 'heldout',
      category: 'conflict',
      query: 'staging timeout value',
      expectedKeys: ['conflict-staging'],
    },
    {
      id: 'h19',
      split: 'heldout',
      category: 'unrelated',
      query: 'kangaroo photograph',
      expectedKeys: [],
    },
    {
      id: 'h20',
      split: 'heldout',
      category: 'unrelated',
      query: 'quantum banana',
      expectedKeys: [],
    },
  ],
}

export type RetrievalSeed = {
  refByKey: Record<string, string>
  keyByRef: Record<string, string>
}

export type RetrievalQueryOutcome = {
  id: string
  split: RetrievalSplit
  category: RetrievalCategory
  query: string
  expected: string[]
  retrieved: string[]
  recallAt5: number
  reciprocalRank: number
  responseBytes: number
  latencyMs: number
  miss: boolean
  missing: string[]
}

export type RetrievalMetrics = {
  queryCount: number
  recallAt5: number
  mrr: number
  maxResponseBytes: number
  medianLatencyMs: number
  p95LatencyMs: number
}

export type RetrievalSplitMetrics = {
  overall: RetrievalMetrics
  byCategory: Partial<Record<RetrievalCategory, RetrievalMetrics>>
  aliasParaphrase: RetrievalMetrics
}

export type RetrievalEvaluation = {
  corpusVersion: number
  baseline: RetrievalSplitMetrics & { tune: RetrievalMetrics; heldout: RetrievalMetrics }
  candidate: RetrievalSplitMetrics & { tune: RetrievalMetrics; heldout: RetrievalMetrics }
  outcomes: RetrievalQueryOutcome[]
  misses: {
    id: string
    split: RetrievalSplit
    category: RetrievalCategory
    query: string
    missing: string[]
  }[]
  gates: {
    exactIdNoRegression: boolean
    heldoutAliasParaphraseRecallGain: number
    heldoutAliasParaphraseMrrGain: number
    responseBytesWithinCeiling: boolean
    unrelatedQuiet: boolean
    keptOnlyGains: boolean
  }
  t40Recommendation: string
}

export function seedRetrievalCorpus(
  store: HarnessStore,
  corpus: RetrievalCorpus = RETRIEVAL_CORPUS,
): RetrievalSeed {
  const refByKey: Record<string, string> = {}
  const keyByRef: Record<string, string> = {}
  for (const fact of corpus.facts) {
    const result = store.facts.append({
      kind: fact.kind,
      title: fact.title,
      body: fact.body,
      ...(fact.origin === undefined ? {} : { origin: fact.origin }),
      ...(fact.confidence === undefined ? {} : { confidence: fact.confidence }),
      ...(fact.subject === undefined ? {} : { subject: fact.subject }),
      ...(fact.attribute === undefined ? {} : { attribute: fact.attribute }),
      ...(fact.value === undefined ? {} : { value: fact.value }),
      ...(fact.environment === undefined ? {} : { environment: fact.environment }),
      ...(fact.validFrom === undefined ? {} : { validFrom: fact.validFrom }),
      ...(fact.validTo === undefined ? {} : { validTo: fact.validTo }),
      ...(fact.links === undefined ? {} : { links: fact.links }),
    })
    refByKey[fact.key] = result.fact.ref
    keyByRef[result.fact.ref] = fact.key
    if (fact.stale === true) {
      store.db
        .prepare('UPDATE facts SET created_at = ? WHERE ref = ?')
        .run('2020-01-01T00:00:00.000Z', result.fact.ref)
    }
  }
  for (const alias of corpus.aliases) {
    store.graph.link(`entity:${alias.alias}`, 'alias-of', `entity:${alias.canonical}`)
  }
  return { refByKey, keyByRef }
}

export const RETRIEVAL_RESULT_LIMIT = 5

export function baselineLexicalSearch(
  store: HarnessStore,
  query: string,
  limit = RETRIEVAL_RESULT_LIMIT,
): { refs: string[]; responseBytes: number } {
  const match = ftsMatchQuery(query)
  const visible = factVisibleSql('f')
  const rows = store.db
    .prepare(
      `SELECT f.ref, f.body
       FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
       WHERE facts_fts MATCH ? AND ${visible.sql}
       ORDER BY bm25(facts_fts, 5.0, 1.0) * (CASE f.origin WHEN 'user' THEN 1.25 ELSE 1.0 END)
                * (0.75 + 0.25 * f.confidence) ASC, f.id DESC
       LIMIT ?`,
    )
    .all(match, ...visible.params, limit) as unknown as { ref: string; body: string }[]
  const refs = rows.map((row) => row.ref)
  return { refs, responseBytes: Buffer.byteLength(JSON.stringify({ facts: refs }), 'utf8') }
}

export function evaluateRetrieval(
  store: HarnessStore,
  corpus: RetrievalCorpus = RETRIEVAL_CORPUS,
  seeded?: RetrievalSeed,
): RetrievalEvaluation {
  const seed = seeded ?? seedRetrievalCorpus(store, corpus)
  const outcomes: RetrievalQueryOutcome[] = []
  const baselineOutcomes: RetrievalQueryOutcome[] = []
  for (const entry of corpus.queries) {
    const expected = entry.expectedKeys
      .map((key) => seed.refByKey[key])
      .filter((ref): ref is string => ref !== undefined)
    const start = performance.now()
    const page = store.facts.searchPage({ query: entry.query, limit: RETRIEVAL_RESULT_LIMIT })
    const latencyMs = performance.now() - start
    const retrieved = page.facts.map((fact) => fact.ref)
    const responseBytes = serializedPageBytes(page)
    outcomes.push(makeOutcome(entry, expected, retrieved, responseBytes, latencyMs))
    const baseStart = performance.now()
    const base = baselineLexicalSearch(store, entry.query, RETRIEVAL_RESULT_LIMIT)
    const baseLatency = performance.now() - baseStart
    baselineOutcomes.push(
      makeOutcome(entry, expected, base.refs, base.responseBytes, baseLatency, base.refs),
    )
  }
  const candidate = metricsFor(outcomes)
  const baseline = metricsFor(baselineOutcomes)
  const misses = outcomes
    .filter((outcome) => outcome.miss)
    .map((outcome) => ({
      id: outcome.id,
      split: outcome.split,
      category: outcome.category,
      query: outcome.query,
      missing: outcome.missing,
    }))
  const exactCandidate = exactIdRecall(outcomes)
  const exactBaseline = exactIdRecall(baselineOutcomes)
  const heldoutAliasParaphraseCandidate = aliasParaphraseRecall(outcomes)
  const heldoutAliasParaphraseBaseline = aliasParaphraseRecall(baselineOutcomes)
  const candidateAliasMrr = aliasParaphraseMrr(outcomes)
  const baselineAliasMrr = aliasParaphraseMrr(baselineOutcomes)
  const maxResponseBytes = candidate.overall.maxResponseBytes
  const unrelatedQuiet = outcomes
    .filter((outcome) => outcome.category === 'unrelated')
    .every((outcome) => outcome.retrieved.length === 0)
  const recallGain = heldoutAliasParaphraseCandidate - heldoutAliasParaphraseBaseline
  const mrrGain = candidateAliasMrr - baselineAliasMrr
  return {
    corpusVersion: corpus.version,
    baseline,
    candidate,
    outcomes,
    misses,
    gates: {
      exactIdNoRegression: exactCandidate >= exactBaseline && exactCandidate === 1,
      heldoutAliasParaphraseRecallGain: recallGain,
      heldoutAliasParaphraseMrrGain: mrrGain,
      responseBytesWithinCeiling: maxResponseBytes <= 6000,
      unrelatedQuiet,
      keptOnlyGains: recallGain > 0 && exactCandidate >= exactBaseline,
    },
    t40Recommendation: `${corpus.t40Recommendation} Measured on this run: queries=${corpus.queries.length}, held-out alias/paraphrase recall@5 gain=${recallGain.toFixed(3)}, MRR gain=${mrrGain.toFixed(3)}, misses=${misses.length}.`,
  }
}

function serializedPageBytes(page: FactPage): number {
  const nextCursor = page.hasMore ? encodeFactOffsetCursor(page.offset + page.facts.length) : null
  const payload = {
    facts: page.facts,
    total: page.total,
    nextCursor,
    truncated: page.hasMore,
  }
  return Buffer.byteLength(JSON.stringify(payload), 'utf8')
}

function makeOutcome(
  entry: CorpusQuery,
  expected: string[],
  retrieved: string[],
  responseBytes: number,
  latencyMs: number,
  rankedRefs: string[] = retrieved,
): RetrievalQueryOutcome {
  if (expected.length === 0) {
    const quiet = retrieved.length === 0
    return {
      id: entry.id,
      split: entry.split,
      category: entry.category,
      query: entry.query,
      expected,
      retrieved,
      recallAt5: quiet ? 1 : 0,
      reciprocalRank: quiet ? 1 : 0,
      responseBytes,
      latencyMs,
      miss: !quiet,
      missing: [],
    }
  }
  const top5 = new Set(retrieved.slice(0, 5))
  const found = expected.filter((ref) => top5.has(ref))
  const firstIndex = rankedRefs.findIndex((ref) => expected.includes(ref))
  const reciprocalRank = firstIndex >= 0 ? 1 / (firstIndex + 1) : 0
  const missing = expected.filter((ref) => !found.includes(ref))
  return {
    id: entry.id,
    split: entry.split,
    category: entry.category,
    query: entry.query,
    expected,
    retrieved,
    recallAt5: found.length / expected.length,
    reciprocalRank,
    responseBytes,
    latencyMs,
    miss: found.length < expected.length,
    missing,
  }
}

function metricsFor(outcomes: readonly RetrievalQueryOutcome[]): RetrievalSplitMetrics & {
  tune: RetrievalMetrics
  heldout: RetrievalMetrics
} {
  const categories: Partial<Record<RetrievalCategory, RetrievalMetrics>> = {}
  for (const category of [
    'exact-id',
    'alias',
    'paraphrase',
    'multilingual',
    'stale',
    'conflict',
    'unrelated',
  ] as const) {
    const subset = outcomes.filter((outcome) => outcome.category === category)
    if (subset.length > 0) categories[category] = aggregate(subset)
  }
  const aliasParaphrase = outcomes.filter(
    (outcome) => outcome.category === 'alias' || outcome.category === 'paraphrase',
  )
  return {
    overall: aggregate(outcomes),
    byCategory: categories,
    aliasParaphrase: aggregate(aliasParaphrase),
    tune: aggregate(outcomes.filter((outcome) => outcome.split === 'tune')),
    heldout: aggregate(outcomes.filter((outcome) => outcome.split === 'heldout')),
  }
}

function aggregate(outcomes: readonly RetrievalQueryOutcome[]): RetrievalMetrics {
  if (outcomes.length === 0) {
    return {
      queryCount: 0,
      recallAt5: 0,
      mrr: 0,
      maxResponseBytes: 0,
      medianLatencyMs: 0,
      p95LatencyMs: 0,
    }
  }
  const recall = outcomes.reduce((sum, outcome) => sum + outcome.recallAt5, 0) / outcomes.length
  const mrr = outcomes.reduce((sum, outcome) => sum + outcome.reciprocalRank, 0) / outcomes.length
  const latencies = outcomes.map((outcome) => outcome.latencyMs).sort((left, right) => left - right)
  const middle = Math.floor(latencies.length / 2)
  const p95Index = Math.min(latencies.length - 1, Math.ceil(latencies.length * 0.95) - 1)
  return {
    queryCount: outcomes.length,
    recallAt5: recall,
    mrr,
    maxResponseBytes: Math.max(...outcomes.map((outcome) => outcome.responseBytes)),
    medianLatencyMs: latencies[middle] ?? 0,
    p95LatencyMs: latencies[p95Index] ?? 0,
  }
}

function exactIdRecall(outcomes: readonly RetrievalQueryOutcome[]): number {
  const subset = outcomes.filter((outcome) => outcome.category === 'exact-id')
  if (subset.length === 0) return 0
  return subset.reduce((sum, outcome) => sum + outcome.recallAt5, 0) / subset.length
}

function aliasParaphraseOutcomes(
  outcomes: readonly RetrievalQueryOutcome[],
): RetrievalQueryOutcome[] {
  return outcomes.filter(
    (outcome) =>
      outcome.split === 'heldout' &&
      (outcome.category === 'alias' || outcome.category === 'paraphrase'),
  )
}

function aliasParaphraseRecall(outcomes: readonly RetrievalQueryOutcome[]): number {
  const subset = aliasParaphraseOutcomes(outcomes)
  if (subset.length === 0) return 0
  return subset.reduce((sum, outcome) => sum + outcome.recallAt5, 0) / subset.length
}

function aliasParaphraseMrr(outcomes: readonly RetrievalQueryOutcome[]): number {
  const subset = aliasParaphraseOutcomes(outcomes)
  if (subset.length === 0) return 0
  return subset.reduce((sum, outcome) => sum + outcome.reciprocalRank, 0) / subset.length
}
