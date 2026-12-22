import type { DatabaseSync } from 'node:sqlite'
import { withTransaction, withUniqueRetry } from '../db/database.js'
import { HarnessError } from '../errors.js'
import {
  assertMaxLength,
  assertString,
  decodeCursor,
  encodeCursor,
  FACT_REF_PATTERN,
  ftsMatchQuery,
  ftsSearchTerms,
  LOG_DATE_PATTERN,
  MAX_FACT_BODY_LENGTH,
  MAX_FACT_CONFLICT_FIELD_LENGTH,
  MAX_FACT_NOTE_LENGTH,
  MAX_FACT_TITLE_LENGTH,
  MAX_SEARCH_QUERY_LENGTH,
  nextNumberIn,
  nowIso,
  previewText,
  todayIsoDate,
  truncate,
} from '../util.js'
import type { GraphRepository, Link } from './graph.js'
import { factNotSupersededSql, factVisibleSql } from './knowledge-visibility.js'

export const FACT_EVENT_ACTIONS = ['dispute', 'qualify', 'supersede', 'resolve'] as const
export type FactEventAction = (typeof FACT_EVENT_ACTIONS)[number]

export type FactStatus = 'current' | 'stale' | 'disputed' | 'expired' | 'future' | 'superseded'

export type FactEvent = {
  id: number
  factRef: string
  action: FactEventAction
  targetRef: string | null
  environment: string | null
  note: string
  origin: FactOrigin
  createdAt: string
}

export type FactConflictGroup = {
  subject: string
  attribute: string
  environment: string | null
  refs: string[]
  values: string[]
}

export const FACT_KINDS = ['gotcha', 'api-fact', 'insight', 'note'] as const
export type FactKind = (typeof FACT_KINDS)[number]
export const FACT_ORIGINS = ['user', 'agent'] as const
export type FactOrigin = (typeof FACT_ORIGINS)[number]

export type Fact = {
  ref: string
  kind: FactKind
  title: string
  body: string
  origin: FactOrigin
  confidence: number
  taskId: string | null
  supersedes: string | null
  validFrom: string | null
  validTo: string | null
  subject: string | null
  attribute: string | null
  value: string | null
  environment: string | null
  createdAt: string
  stale: boolean
  needsVerification: boolean
  expired: boolean
  future: boolean
  superseded: boolean
  disputed: boolean
  qualified: boolean
  conflict: boolean
  conflictsWith: string[]
  status: FactStatus
}

export type FactProjection = Fact & { bodyChars: number; bodyTruncated: boolean }

export type FactSearchHit = FactProjection & { rank: number; snippet: string }

export type FactPage = {
  facts: FactSearchHit[]
  total: number
  hasMore: boolean
  offset: number
  ranked: boolean
}

export type FactListPage = {
  facts: FactProjection[]
  total: number
  hasMore: boolean
}

export type SimilarFact = { ref: string; title: string; rank: number }

export type FactFilter = {
  query?: string
  kind?: FactKind
  origin?: FactOrigin
  taskId?: string
  entity?: string
  includeSuperseded?: boolean
  includeExpired?: boolean
  includeHistory?: boolean
  limit?: number
  offset?: number
  cursor?: string
}

export type FactAppendInput = {
  kind: FactKind
  title: string
  body: string
  origin?: FactOrigin
  confidence?: number
  taskId?: string
  supersedes?: string
  validFrom?: string
  validTo?: string
  subject?: string
  attribute?: string
  value?: string
  environment?: string
  links?: { rel: string; dst: string }[]
}

export type FactEventArgs = {
  origin?: FactOrigin
  note?: string
  targetRef?: string
  environment?: string
}

export type FactSummary = {
  total: number
  byKind: Record<FactKind, number>
  recent: Pick<Fact, 'ref' | 'title' | 'kind'>[]
}

export type FactConfirmation = { confirmedAt: string; note: string | null }

export type FactDetail = {
  fact: Fact
  links: Link[]
  confirmations: FactConfirmation[]
  events: FactEvent[]
  lastConfirmedAt: string | null
}

export type FactHistory = {
  facts: Fact[]
  events: FactEvent[]
  total: number
}

export type FactHealthCounts = {
  orphanFacts: number
  duplicatePairs: number
  unusedEntities: number
  staleFacts: number
}

export type FactHealth = {
  counts: FactHealthCounts
  orphanFacts: { ref: string; title: string }[]
  duplicatePairs: { a: string; b: string; title: string }[]
  unusedEntities: string[]
  staleFacts: {
    ref: string
    title: string
    daysSince: number
    stale: true
    needsVerification: true
  }[]
}

type FactRow = {
  id: number
  ref: string
  kind: string
  title: string
  body: string
  origin: string
  confidence: number
  task_id: string | null
  supersedes: string | null
  valid_from: string | null
  valid_to: string | null
  subject: string | null
  attribute: string | null
  value: string | null
  environment: string | null
  created_at: string
  last_confirmed_at?: string | null
}

type FactEventRow = {
  id: number
  fact_ref: string
  action: string
  target_ref: string | null
  environment: string | null
  note: string
  origin: string
  created_at: string
}

type FactMetaRow = {
  ref: string
  valid_from: string | null
  valid_to: string | null
  supersedes: string | null
  subject: string | null
  attribute: string | null
  value: string | null
  environment: string | null
}

type FactState = {
  disputed: Set<string>
  qualified: Set<string>
  settledConflicts: Set<string>
  superseded: Set<string>
  conflictRefs: Map<string, string[]>
  conflictGroups: FactConflictGroup[]
  eventsByRef: Map<string, FactEvent[]>
}

const FACT_LAST_CONFIRMED = `(SELECT MAX(c.confirmed_at) FROM fact_confirmations c WHERE c.fact_ref = f.ref) AS last_confirmed_at`
const ORIGIN_BOOST_USER = 1.25
const SNIPPET_TOKENS = 12
const STALE_AFTER_DAYS = 90
const HEALTH_SAMPLE_LIMIT = 100
const DUPLICATE_SCAN_LIMIT = 100
const DUPLICATE_PAIR_LIMIT = 50

export class FactsRepository {
  constructor(
    private readonly db: DatabaseSync,
    private readonly graph: GraphRepository,
  ) {}

  append(input: FactAppendInput): { fact: Fact; similar: SimilarFact[] } {
    const kind = assertKind(input.kind)
    const title = assertString(input.title, 'title', MAX_FACT_TITLE_LENGTH)
    const body = assertString(input.body, 'body', MAX_FACT_BODY_LENGTH)
    const origin = assertOrigin(input.origin ?? 'agent')
    const confidence = assertConfidence(input.confidence ?? 1)
    const validFrom = assertDate(input.validFrom, 'validFrom')
    const validTo = assertDate(input.validTo, 'validTo')
    if (validFrom !== null && validTo !== null && validFrom > validTo) {
      throw new HarnessError('invalid', 'validFrom must not be after validTo')
    }
    const subject = normalizeConflictField(input.subject, 'subject')
    const attribute = normalizeConflictField(input.attribute, 'attribute')
    const value = normalizeConflictField(input.value, 'value')
    const environment = normalizeConflictField(input.environment, 'environment')
    if (
      (subject === null || attribute === null || value === null) &&
      (subject !== null || attribute !== null || value !== null)
    ) {
      throw new HarnessError(
        'invalid',
        'subject, attribute and value must be provided together to define conflict metadata',
      )
    }
    if (environment !== null && subject === null) {
      throw new HarnessError(
        'invalid',
        'environment requires subject, attribute and value conflict metadata',
      )
    }
    if (input.taskId !== undefined && !this.taskExists(input.taskId)) {
      throw new HarnessError('not-found', `task "${input.taskId}" does not exist`)
    }
    if (input.supersedes !== undefined && this.findRef(input.supersedes) === null) {
      throw new HarnessError('not-found', `fact "${input.supersedes}" does not exist`)
    }
    const similar = this.findSimilar(title)
    const at = nowIso()
    const fact = withUniqueRetry(() =>
      withTransaction(this.db, () => {
        const ref = this.allocateRef()
        this.db
          .prepare(
            `INSERT INTO facts
             (ref, kind, title, body, origin, confidence, task_id, supersedes, valid_from, valid_to,
              subject, attribute, value, environment, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            ref,
            kind,
            title,
            body,
            origin,
            confidence,
            input.taskId ?? null,
            input.supersedes ?? null,
            validFrom,
            validTo,
            subject,
            attribute,
            value,
            environment,
            at,
          )
        for (const link of input.links ?? []) {
          this.graph.link(`fact:${ref}`, link.rel, link.dst)
        }
        const created = this.findRef(ref)
        if (created === null) throw new HarnessError('invalid', 'fact persistence failed')
        return created
      }),
    )
    return { fact, similar }
  }

  isCurrent(ref: string): boolean {
    const visible = factVisibleSql('f')
    const row = this.db
      .prepare(`SELECT 1 FROM facts f WHERE f.ref = ? AND ${visible.sql}`)
      .get(ref, ...visible.params)
    return row !== undefined
  }

  get(ref: string): Fact {
    const fact = this.findRef(ref)
    if (fact === null) throw new HarnessError('not-found', `fact "${ref}" does not exist`)
    return fact
  }

  search(filter: FactFilter = {}): FactSearchHit[] {
    const limit = clampLimit(filter.limit)
    const offset = clampOffset(filter.offset)
    const today = todayIsoDate()
    if (filter.query !== undefined && filter.query.trim().length > 0) {
      return this.rankedHits(filter, today).slice(offset, offset + limit)
    }
    const { clauses, params } = this.buildFilters(filter, today)
    const rows = this.db
      .prepare(
        `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f ${whereClause(clauses)} ORDER BY f.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as FactRow[]
    const state = loadFactState(this.db, today)
    return rows.map((row) => ({
      ...toFactProjection(row, state),
      rank: 0,
      snippet: truncate(row.body, 80),
    }))
  }

  searchPage(filter: FactFilter = {}): FactPage {
    const limit = clampLimit(filter.limit)
    const today = todayIsoDate()
    if (filter.query !== undefined && filter.query.trim().length > 0) {
      const offset =
        filter.cursor === undefined
          ? clampOffset(filter.offset)
          : decodeFactOffsetCursor(filter.cursor).offset
      const all = this.rankedHits(filter, today)
      const rows = all.slice(offset, offset + limit + 1)
      return {
        facts: rows.slice(0, limit),
        total: all.length,
        hasMore: rows.length > limit,
        offset,
        ranked: true,
      }
    }
    const { clauses, params } = this.buildFilters(filter, today)
    const baseWhere = whereClause(clauses)
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM facts f ${baseWhere}`).get(...params) as {
        n: number
      }
    ).n
    let rows: FactRow[]
    let offset = 0
    if (filter.cursor !== undefined) {
      const cursor = decodeFactRefCursor(filter.cursor)
      rows = this.db
        .prepare(
          `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f WHERE ${clauses.length > 0 ? `${clauses.join(' AND ')} AND ` : ''}f.id < (SELECT id FROM facts WHERE ref = ?)
           ORDER BY f.id DESC LIMIT ?`,
        )
        .all(...params, cursor.ref, limit + 1) as unknown as FactRow[]
    } else {
      offset = clampOffset(filter.offset)
      rows = this.db
        .prepare(
          `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f ${baseWhere} ORDER BY f.id DESC LIMIT ? OFFSET ?`,
        )
        .all(...params, limit + 1, offset) as unknown as FactRow[]
    }
    const state = loadFactState(this.db, today)
    return {
      facts: rows.slice(0, limit).map((row) => ({
        ...toFactProjection(row, state),
        rank: 0,
        snippet: truncate(row.body, 80),
      })),
      total,
      hasMore: rows.length > limit,
      offset,
      ranked: false,
    }
  }

  listBoardPage(filter: FactFilter = {}): FactListPage {
    const limit = clampLimit(filter.limit ?? 20, 200)
    const page = this.searchPage({ ...filter, query: undefined, limit, offset: undefined })
    return {
      facts: page.facts.map((hit) => toFactProjectionFromProjection(hit)),
      total: page.total,
      hasMore: page.hasMore,
    }
  }

  list(filter: FactFilter = {}): Fact[] {
    const limit = clampLimit(filter.limit ?? 200, 200)
    const offset = clampOffset(filter.offset)
    const today = todayIsoDate()
    const { clauses, params } = this.buildFilters(filter, today)
    const rows = this.db
      .prepare(
        `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f ${whereClause(clauses)} ORDER BY f.id DESC LIMIT ? OFFSET ?`,
      )
      .all(...params, limit, offset) as unknown as FactRow[]
    const state = loadFactState(this.db, today)
    return rows.map((row) => toFact(row, state))
  }

  summary(): FactSummary {
    const today = todayIsoDate()
    const visible = factVisibleSql('f', today)
    const counts = this.db
      .prepare(
        `SELECT COUNT(*) AS total,
                COALESCE(SUM(CASE WHEN kind = 'gotcha' THEN 1 ELSE 0 END), 0) AS gotcha,
                COALESCE(SUM(CASE WHEN kind = 'api-fact' THEN 1 ELSE 0 END), 0) AS api_fact,
                COALESCE(SUM(CASE WHEN kind = 'insight' THEN 1 ELSE 0 END), 0) AS insight,
                COALESCE(SUM(CASE WHEN kind = 'note' THEN 1 ELSE 0 END), 0) AS note
         FROM facts f WHERE ${visible.sql}`,
      )
      .get(...visible.params) as {
      total: number
      gotcha: number
      api_fact: number
      insight: number
      note: number
    }
    const byKind: Record<FactKind, number> = {
      gotcha: counts.gotcha,
      'api-fact': counts.api_fact,
      insight: counts.insight,
      note: counts.note,
    }
    const recent = this.db
      .prepare(
        `SELECT f.ref, f.title, f.kind FROM facts f WHERE ${visible.sql} ORDER BY f.id DESC LIMIT 3`,
      )
      .all(...visible.params) as unknown as Pick<Fact, 'ref' | 'title' | 'kind'>[]
    return { total: counts.total, byKind, recent }
  }

  confirm(
    ref: string,
    note?: string,
  ): { ref: string; confirmedAt: string; note: string | null; confirmations: number } {
    if (this.findRef(ref) === null) {
      throw new HarnessError('not-found', `fact "${ref}" does not exist`)
    }
    const cleaned = assertOptionalNote(note)
    const at = nowIso()
    this.db
      .prepare('INSERT INTO fact_confirmations (fact_ref, confirmed_at, note) VALUES (?, ?, ?)')
      .run(ref, at, cleaned)
    const count = (
      this.db
        .prepare('SELECT COUNT(*) AS n FROM fact_confirmations WHERE fact_ref = ?')
        .get(ref) as { n: number }
    ).n
    return { ref, confirmedAt: at, note: cleaned, confirmations: count }
  }

  confirmationsFor(ref: string): FactConfirmation[] {
    const rows = this.db
      .prepare(
        'SELECT confirmed_at, note FROM fact_confirmations WHERE fact_ref = ? ORDER BY confirmed_at ASC, id ASC',
      )
      .all(ref) as unknown as { confirmed_at: string; note: string | null }[]
    return rows.map((row) => ({ confirmedAt: row.confirmed_at, note: row.note }))
  }

  detail(ref: string): FactDetail {
    const fact = this.get(ref)
    const confirmations = this.confirmationsFor(ref)
    const state = loadFactState(this.db)
    return {
      fact,
      links: this.graph.linksFor(`fact:${ref}`),
      confirmations,
      events: state.eventsByRef.get(ref) ?? [],
      lastConfirmedAt: confirmations.at(-1)?.confirmedAt ?? null,
    }
  }

  eventsFor(ref: string): FactEvent[] {
    this.get(ref)
    return loadFactState(this.db).eventsByRef.get(ref) ?? []
  }

  dispute(ref: string, note: string, args: FactEventArgs = {}): FactEvent {
    return this.appendEvent('dispute', ref, {
      ...args,
      note,
      targetRef: args.targetRef,
    })
  }

  qualify(ref: string, note: string, args: FactEventArgs = {}): FactEvent {
    return this.appendEvent('qualify', ref, { ...args, note })
  }

  resolve(ref: string, note: string, args: FactEventArgs = {}): FactEvent {
    return this.appendEvent('resolve', ref, { ...args, note })
  }

  supersede(ref: string, supersededBy: string, args: FactEventArgs = {}): FactEvent {
    const target = supersededBy.trim()
    if (target === ref) {
      throw new HarnessError('invalid', 'a fact cannot supersede itself')
    }
    if (this.findRef(target) === null) {
      throw new HarnessError('not-found', `fact "${target}" does not exist`)
    }
    this.assertSupersessionAcyclic(ref, target)
    if (!this.isCurrent(target)) {
      throw new HarnessError(
        'invalid',
        `successor fact "${target}" must be currently valid; future, expired or superseded facts cannot supersede another fact`,
      )
    }
    return this.appendEvent('supersede', ref, {
      ...args,
      targetRef: target,
      note: args.note ?? `${ref} superseded by ${target}`,
    })
  }

  private assertSupersessionAcyclic(predecessor: string, successor: string): void {
    const factRows = this.db
      .prepare('SELECT ref, supersedes FROM facts WHERE supersedes IS NOT NULL ORDER BY ref')
      .all() as unknown as { ref: string; supersedes: string }[]
    const eventRows = this.db
      .prepare(
        `SELECT fact_ref, target_ref FROM fact_events
         WHERE action = 'supersede' AND target_ref IS NOT NULL ORDER BY id`,
      )
      .all() as unknown as { fact_ref: string; target_ref: string }[]
    const adjacency = new Map<string, Set<string>>()
    const addEdge = (from: string, to: string): void => {
      const set = adjacency.get(from) ?? new Set<string>()
      set.add(to)
      adjacency.set(from, set)
    }
    for (const row of factRows) addEdge(row.ref, row.supersedes)
    for (const row of eventRows) addEdge(row.target_ref, row.fact_ref)
    addEdge(successor, predecessor)
    const seen = new Set<string>()
    const stack = [successor]
    while (stack.length > 0) {
      const current = stack.pop() as string
      if (seen.has(current)) continue
      seen.add(current)
      for (const next of adjacency.get(current) ?? []) {
        if (next === successor) {
          throw new HarnessError(
            'invalid',
            `fact supersession cycle: ${successor} and ${predecessor} would supersede each other directly or transitively`,
          )
        }
        if (!seen.has(next)) stack.push(next)
      }
    }
  }

  history(options: { ref?: string; limit?: number } = {}): FactHistory {
    const today = todayIsoDate()
    if (options.ref !== undefined) {
      const fact = this.get(options.ref)
      const state = loadFactState(this.db, today)
      return {
        facts: [fact],
        events: state.eventsByRef.get(fact.ref) ?? [],
        total: 1,
      }
    }
    const limit = clampLimit(options.limit ?? 200, 200)
    const rows = this.db
      .prepare(`SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f ORDER BY f.id DESC LIMIT ?`)
      .all(limit) as unknown as FactRow[]
    const total = (this.db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number }).n
    const state = loadFactState(this.db, today)
    const events = this.db
      .prepare(
        `SELECT id, fact_ref, action, target_ref, environment, note, origin, created_at
         FROM fact_events ORDER BY id ASC LIMIT ?`,
      )
      .all(limit) as unknown as FactEventRow[]
    return {
      facts: rows.map((row) => toFact(row, state)),
      events: events.map(toFactEvent),
      total,
    }
  }

  conflicts(): FactConflictGroup[] {
    return loadFactState(this.db, todayIsoDate()).conflictGroups
  }

  private appendEvent(action: FactEventAction, ref: string, args: FactEventArgs): FactEvent {
    this.get(ref)
    const note = assertRequiredNote(args.note, 'note')
    const origin = assertOrigin(args.origin ?? 'agent')
    const targetRef = args.targetRef === undefined ? null : args.targetRef.trim()
    if (targetRef !== null) {
      if (targetRef.length === 0) {
        throw new HarnessError('invalid', 'targetRef must be a non-empty fact ref')
      }
      if (targetRef === ref) {
        throw new HarnessError('invalid', 'an event target cannot be the fact itself')
      }
      if (this.findRef(targetRef) === null) {
        throw new HarnessError('not-found', `fact "${targetRef}" does not exist`)
      }
    }
    if (action === 'supersede' && targetRef === null) {
      throw new HarnessError('invalid', 'supersede events require a successor targetRef')
    }
    const environment = normalizeConflictField(args.environment, 'environment')
    const at = nowIso()
    const result = this.db
      .prepare(
        `INSERT INTO fact_events
          (fact_ref, action, target_ref, environment, note, origin, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(ref, action, targetRef, environment, note, origin, at)
    const id = Number(result.lastInsertRowid)
    const row = this.db
      .prepare(
        `SELECT id, fact_ref, action, target_ref, environment, note, origin, created_at
         FROM fact_events WHERE id = ?`,
      )
      .get(id) as unknown as FactEventRow
    return toFactEvent(row)
  }

  health(): FactHealth {
    const today = todayIsoDate()
    const orphans = this.orphanReport(today)
    const duplicatePairs = this.duplicatePairs(today)
    const unused = this.unusedEntityReport()
    const stale = this.staleReport(today)
    return {
      counts: {
        orphanFacts: orphans.total,
        duplicatePairs: duplicatePairs.length,
        unusedEntities: unused.total,
        staleFacts: stale.total,
      },
      orphanFacts: orphans.samples,
      duplicatePairs,
      unusedEntities: unused.samples,
      staleFacts: stale.samples,
    }
  }

  healthCounts(): FactHealthCounts {
    const today = todayIsoDate()
    const visible = factVisibleSql('f', today)
    const orphanFacts = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM facts f WHERE ${visible.sql} AND ${ORPHAN_BASE_CLAUSE}`)
        .get(...visible.params) as { n: number }
    ).n
    const unusedEntities = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM entities e WHERE ${UNUSED_ENTITY_CLAUSE}`)
        .get() as { n: number }
    ).n
    const stale = staleSelect(today, new Date().toISOString())
    const staleFacts = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM (${stale.sql}) WHERE days >= ${STALE_AFTER_DAYS}`)
        .get(...stale.params) as { n: number }
    ).n
    return {
      orphanFacts,
      duplicatePairs: this.duplicatePairs(today).length,
      unusedEntities,
      staleFacts,
    }
  }

  private orphanReport(today: string): {
    total: number
    samples: { ref: string; title: string }[]
  } {
    const visible = factVisibleSql('f', today)
    const rows = this.db
      .prepare(
        `SELECT f.ref AS ref, f.title AS title, COUNT(*) OVER () AS total FROM facts f
         WHERE ${visible.sql} AND ${ORPHAN_BASE_CLAUSE}
         ORDER BY f.id DESC LIMIT ?`,
      )
      .all(...visible.params, HEALTH_SAMPLE_LIMIT) as unknown as {
      ref: string
      title: string
      total: number
    }[]
    return {
      total: rows[0]?.total ?? 0,
      samples: rows.map((row) => ({ ref: row.ref, title: row.title })),
    }
  }

  private unusedEntityReport(): { total: number; samples: string[] } {
    const rows = this.db
      .prepare(
        `SELECT e.name AS name, COUNT(*) OVER () AS total FROM entities e
         WHERE ${UNUSED_ENTITY_CLAUSE} ORDER BY e.name LIMIT ?`,
      )
      .all(HEALTH_SAMPLE_LIMIT) as unknown as { name: string; total: number }[]
    return {
      total: rows[0]?.total ?? 0,
      samples: rows.map((row) => row.name),
    }
  }

  private staleReport(today: string): {
    total: number
    samples: {
      ref: string
      title: string
      daysSince: number
      stale: true
      needsVerification: true
    }[]
  } {
    const stale = staleSelect(today, new Date().toISOString())
    const rows = this.db
      .prepare(
        `SELECT ref, title, days AS daysSince, COUNT(*) OVER () AS total
         FROM (${stale.sql}) WHERE days >= ${STALE_AFTER_DAYS}
         ORDER BY days DESC, ref ASC LIMIT ?`,
      )
      .all(...stale.params, HEALTH_SAMPLE_LIMIT) as unknown as {
      ref: string
      title: string
      daysSince: number
      total: number
    }[]
    return {
      total: rows[0]?.total ?? 0,
      samples: rows.map((row) => ({
        ref: row.ref,
        title: row.title,
        daysSince: row.daysSince,
        stale: true as const,
        needsVerification: true as const,
      })),
    }
  }

  private duplicatePairs(today: string): { a: string; b: string; title: string }[] {
    const visible = factVisibleSql('f', today)
    const rows = this.db
      .prepare(
        `SELECT f.ref AS ref, f.title AS title FROM facts f
         WHERE ${visible.sql}
         ORDER BY f.id DESC LIMIT ?`,
      )
      .all(...visible.params, DUPLICATE_SCAN_LIMIT) as unknown as { ref: string; title: string }[]
    const signatures = rows.map((row) => ({ ...row, signature: titleSignature(row.title) }))
    const similar = new Map<string, Set<string>>()
    for (const row of signatures) {
      const ranked = signatures
        .filter((other) => other.ref !== row.ref)
        .map((other) => ({
          ref: other.ref,
          score: duplicateTitleScore(row.signature, other.signature),
        }))
        .filter((entry) => entry.score > 0)
        .sort((left, right) => right.score - left.score || left.ref.localeCompare(right.ref))
        .slice(0, 3)
      similar.set(row.ref, new Set(ranked.map((entry) => entry.ref)))
    }
    const seen = new Set<string>()
    const pairs: { a: string; b: string; title: string }[] = []
    for (const row of signatures) {
      for (const other of similar.get(row.ref) ?? []) {
        if (!similar.get(other)?.has(row.ref)) continue
        const key = `${row.ref}|${other}`
        const reverseKey = `${other}|${row.ref}`
        if (seen.has(key) || seen.has(reverseKey)) continue
        seen.add(key)
        pairs.push({ a: row.ref, b: other, title: row.title })
        if (pairs.length >= DUPLICATE_PAIR_LIMIT) return pairs
      }
    }
    return pairs
  }

  private rankedHits(filter: FactFilter, today: string): FactSearchHit[] {
    const query = filter.query ?? ''
    assertMaxLength(query, 'query', MAX_SEARCH_QUERY_LENGTH)
    const match = ftsMatchQuery(query)
    const { clauses, params } = this.buildFilters(filter, today)
    const extra = clauses.length > 0 ? `AND ${clauses.join(' AND ')}` : ''
    const nonAscii = nonAsciiTerms(query)
    const state = loadFactState(this.db, today)
    const hits = new Map<string, FactSearchHit>()
    const ids = new Map<string, number>()
    const putRow = (row: FactRow, rank: number, snippet: string): FactSearchHit => {
      const hit: FactSearchHit = {
        ...toFactProjection(row, state),
        rank,
        snippet,
      }
      hits.set(row.ref, hit)
      ids.set(row.ref, row.id)
      return hit
    }
    const ftsRows = this.db
      .prepare(
        `SELECT f.*, ${FACT_LAST_CONFIRMED}, bm25(facts_fts, 5.0, 1.0) AS bm,
                snippet(facts_fts, 1, '[', ']', '…', ${SNIPPET_TOKENS}) AS snip
         FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
         WHERE facts_fts MATCH ? ${extra}
         ORDER BY bm * (CASE f.origin WHEN 'user' THEN ${ORIGIN_BOOST_USER} ELSE 1.0 END)
                 * (0.75 + 0.25 * f.confidence) ASC, f.id DESC
         LIMIT 5000`,
      )
      .all(match, ...params) as unknown as (FactRow & { bm: number; snip: string })[]
    for (const row of ftsRows) {
      putRow(
        row,
        row.bm * (row.origin === 'user' ? ORIGIN_BOOST_USER : 1) * (0.75 + 0.25 * row.confidence),
        row.snip,
      )
    }
    if (nonAscii.length > 0) {
      const like = likeClause('f', nonAscii)
      const likeRows = this.db
        .prepare(
          `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f
           WHERE ${like.sql} ${extra}
           ORDER BY f.id DESC LIMIT 5000`,
        )
        .all(...like.params, ...params) as unknown as FactRow[]
      for (const row of likeRows) {
        if (hits.has(row.ref)) continue
        putRow(row, 1_000_000, substringSnippet(row.body, nonAscii))
      }
    }

    const exactRef = query.trim().toUpperCase()
    if (FACT_REF_PATTERN.test(exactRef)) {
      const rows = this.db
        .prepare(
          `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f
           WHERE f.ref = ? ${extra ? `${extra}` : ''}
           LIMIT 1`,
        )
        .all(exactRef, ...params) as unknown as FactRow[]
      const row = rows[0]
      if (row !== undefined) {
        const existing = hits.get(row.ref)
        const rank = -1_000_000_000
        if (existing !== undefined) {
          existing.rank = rank
        } else {
          putRow(row, rank, truncate(row.body, 80))
        }
      }
    }

    const aliasEntities = this.queryAliasEntities(query)
    if (aliasEntities.length > 0) {
      const placeholders = aliasEntities.map(() => '?').join(', ')
      const refRows = this.db
        .prepare(
          `SELECT DISTINCT ref FROM (
             SELECT src_id AS ref FROM links
             WHERE src_kind = 'fact' AND dst_kind = 'entity' AND dst_id IN (${placeholders})
             UNION
             SELECT dst_id AS ref FROM links
             WHERE dst_kind = 'fact' AND src_kind = 'entity' AND src_id IN (${placeholders})
           ) ORDER BY ref`,
        )
        .all(...aliasEntities, ...aliasEntities) as unknown as { ref: string }[]
      const refs = refRows.map((row) => row.ref)
      if (refs.length > 0) {
        const refPlaceholders = refs.map(() => '?').join(', ')
        const graphRows = this.db
          .prepare(
            `SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f
             WHERE f.ref IN (${refPlaceholders}) ${extra}`,
          )
          .all(...refs, ...params) as unknown as FactRow[]
        for (const row of graphRows) {
          const existing = hits.get(row.ref)
          if (existing !== undefined) {
            existing.rank = existing.rank < 0 ? existing.rank * 1.2 : -1.5
          } else {
            putRow(row, -1.5, truncate(row.body, 80))
          }
        }
      }
    }

    return [...hits.values()].sort(
      (left, right) =>
        left.rank - right.rank ||
        (ids.get(right.ref) ?? 0) - (ids.get(left.ref) ?? 0) ||
        left.ref.localeCompare(right.ref),
    )
  }

  private queryAliasEntities(query: string): string[] {
    const normalizedQuery = normalizeSearchPhrase(query)
    if (normalizedQuery.length === 0) return []
    const components = this.graph.aliasComponents()
    const matched = new Set<string>()
    for (const group of components.values()) {
      const first = group[0]
      if (first === undefined) continue
      if (matched.has(first)) continue
      const hit = group.some((name) => {
        const phrase = normalizeSearchPhrase(name)
        return phrase.length > 0 && containsSearchPhrase(normalizedQuery, phrase)
      })
      if (hit) {
        for (const name of group) matched.add(name)
      }
    }
    return [...matched].sort()
  }

  private buildFilters(
    filter: FactFilter,
    today: string,
  ): { clauses: string[]; params: (string | number)[] } {
    const clauses: string[] = []
    const params: (string | number)[] = []
    const visible = factVisibleSql('f', today)
    if (filter.includeHistory !== true) {
      if (filter.includeSuperseded === true) {
        clauses.push('(f.valid_from IS NULL OR f.valid_from <= ?)')
        params.push(today)
        clauses.push('(f.valid_to IS NULL OR f.valid_to >= ?)')
        params.push(today)
      } else if (filter.includeExpired === true) {
        const notSuperseded = factNotSupersededSql('f', today)
        clauses.push(notSuperseded.sql)
        params.push(...notSuperseded.params)
      } else {
        clauses.push(visible.sql)
        params.push(...visible.params)
      }
    }
    if (filter.kind !== undefined) {
      clauses.push('kind = ?')
      params.push(assertKind(filter.kind))
    }
    if (filter.origin !== undefined) {
      clauses.push('origin = ?')
      params.push(assertOrigin(filter.origin))
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?')
      params.push(filter.taskId)
    }
    if (filter.entity !== undefined) {
      const names = this.graph.aliasGroup(filter.entity)
      if (names.length === 0) {
        clauses.push('1 = 0')
      } else {
        const placeholders = names.map(() => '?').join(', ')
        clauses.push(
          `(ref IN (SELECT src_id FROM links WHERE src_kind = 'fact' AND dst_kind = 'entity' AND dst_id IN (${placeholders}))
            OR ref IN (SELECT dst_id FROM links WHERE dst_kind = 'fact' AND src_kind = 'entity' AND src_id IN (${placeholders})))`,
        )
        params.push(...names, ...names)
      }
    }
    return { clauses, params }
  }

  private findSimilar(title: string): SimilarFact[] {
    let match: string
    try {
      match = ftsMatchQuery(title)
    } catch {
      return []
    }
    const visible = factVisibleSql('f')
    const rows = this.db
      .prepare(
        `SELECT f.ref, f.title, bm25(facts_fts, 5.0, 1.0) AS bm
         FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid
         WHERE facts_fts MATCH ?
           AND ${visible.sql}
         ORDER BY bm ASC LIMIT 3`,
      )
      .all(match, ...visible.params) as unknown as { ref: string; title: string; bm: number }[]
    return rows.map((row) => ({ ref: row.ref, title: row.title, rank: row.bm }))
  }

  private findRef(ref: string): Fact | null {
    const row = this.db
      .prepare(`SELECT f.*, ${FACT_LAST_CONFIRMED} FROM facts f WHERE f.ref = ?`)
      .get(ref) as FactRow | undefined
    return row === undefined ? null : toFact(row, loadFactState(this.db))
  }

  private taskExists(id: string): boolean {
    return this.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(id) !== undefined
  }

  private allocateRef(): string {
    const refs = (
      this.db.prepare('SELECT ref FROM facts').all() as unknown as { ref: string }[]
    ).map((row) => row.ref)
    return `F${nextNumberIn(refs, FACT_REF_PATTERN)}`
  }
}

const BODY_PREVIEW_CHARS = 200

function toFactProjection(row: FactRow, state: FactState): FactProjection {
  const fact = toFact(row, state)
  const preview = previewText(fact.body, BODY_PREVIEW_CHARS)
  return {
    ...fact,
    body: preview.text,
    bodyChars: fact.body.length,
    bodyTruncated: preview.truncated,
  }
}

function toFactProjectionFromProjection(hit: FactSearchHit): FactProjection {
  return {
    ref: hit.ref,
    kind: hit.kind,
    title: hit.title,
    body: hit.body,
    origin: hit.origin,
    confidence: hit.confidence,
    taskId: hit.taskId,
    supersedes: hit.supersedes,
    validFrom: hit.validFrom,
    validTo: hit.validTo,
    subject: hit.subject,
    attribute: hit.attribute,
    value: hit.value,
    environment: hit.environment,
    createdAt: hit.createdAt,
    stale: hit.stale,
    needsVerification: hit.needsVerification,
    expired: hit.expired,
    future: hit.future,
    superseded: hit.superseded,
    disputed: hit.disputed,
    qualified: hit.qualified,
    conflict: hit.conflict,
    conflictsWith: hit.conflictsWith,
    status: hit.status,
    bodyChars: hit.bodyChars,
    bodyTruncated: hit.bodyTruncated,
  }
}

export function encodeFactPageCursor(ref: string): string {
  return encodeCursor({ k: 'fact-ref', ref })
}

export function encodeFactOffsetCursor(offset: number): string {
  return encodeCursor({ k: 'fact-offset', offset })
}

function decodeFactRefCursor(raw: string): { ref: string } {
  const cursor = decodeCursor(raw, 'cursor')
  if (cursor.k !== 'fact-ref' || typeof cursor.ref !== 'string') {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { ref: cursor.ref }
}

function decodeFactOffsetCursor(raw: string): { offset: number } {
  const cursor = decodeCursor(raw, 'cursor')
  if (
    cursor.k !== 'fact-offset' ||
    typeof cursor.offset !== 'number' ||
    !Number.isInteger(cursor.offset) ||
    cursor.offset < 0
  ) {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { offset: cursor.offset }
}

function toFact(row: FactRow, state?: FactState): Fact {
  if (!isFactKind(row.kind)) throw new Error(`corrupt fact row: unknown kind "${row.kind}"`)
  if (!isFactOrigin(row.origin)) throw new Error(`corrupt fact row: unknown origin "${row.origin}"`)
  const clock = row.last_confirmed_at ?? row.created_at
  const ageDays = (Date.now() - Date.parse(clock)) / 86_400_000
  const stale = Number.isFinite(ageDays) && ageDays >= STALE_AFTER_DAYS
  const today = todayIsoDate()
  const expired = row.valid_to !== null && row.valid_to < today
  const future = row.valid_from !== null && row.valid_from > today
  const superseded = state?.superseded.has(row.ref) === true
  const disputed = state?.disputed.has(row.ref) === true
  const qualified = state?.qualified.has(row.ref) === true
  const conflictsWith = state?.conflictRefs.get(row.ref) ?? []
  const status: FactStatus = superseded
    ? 'superseded'
    : expired
      ? 'expired'
      : future
        ? 'future'
        : disputed
          ? 'disputed'
          : stale
            ? 'stale'
            : 'current'
  return {
    ref: row.ref,
    kind: row.kind,
    title: row.title,
    body: row.body,
    origin: row.origin,
    confidence: row.confidence,
    taskId: row.task_id,
    supersedes: row.supersedes,
    validFrom: row.valid_from,
    validTo: row.valid_to,
    subject: row.subject ?? null,
    attribute: row.attribute ?? null,
    value: row.value ?? null,
    environment: row.environment ?? null,
    createdAt: row.created_at,
    stale,
    needsVerification: stale,
    expired,
    future,
    superseded,
    disputed,
    qualified,
    conflict: conflictsWith.length > 0,
    conflictsWith,
    status,
  }
}

function toFactEvent(row: FactEventRow): FactEvent {
  if (!FACT_EVENT_ACTIONS.includes(row.action as FactEventAction)) {
    throw new Error(`corrupt fact event: unknown action "${row.action}"`)
  }
  if (!isFactOrigin(row.origin))
    throw new Error(`corrupt fact event: unknown origin "${row.origin}"`)
  return {
    id: row.id,
    factRef: row.fact_ref,
    action: row.action as FactEventAction,
    targetRef: row.target_ref,
    environment: row.environment,
    note: row.note,
    origin: row.origin,
    createdAt: row.created_at,
  }
}

export function detectFactConflicts(db: DatabaseSync, today = todayIsoDate()): FactConflictGroup[] {
  return loadFactState(db, today).conflictGroups
}

function loadFactState(db: DatabaseSync, today = todayIsoDate()): FactState {
  const metas = db
    .prepare(
      `SELECT ref, valid_from, valid_to, supersedes, subject, attribute, value, environment
       FROM facts ORDER BY id ASC`,
    )
    .all() as unknown as FactMetaRow[]
  const eventRows = db
    .prepare(
      `SELECT id, fact_ref, action, target_ref, environment, note, origin, created_at
       FROM fact_events ORDER BY id ASC`,
    )
    .all() as unknown as FactEventRow[]
  const disputed = new Set<string>()
  const qualified = new Set<string>()
  const settledConflicts = new Set<string>()
  const eventsByRef = new Map<string, FactEvent[]>()
  for (const row of eventRows) {
    const event = toFactEvent(row)
    const list = eventsByRef.get(event.factRef) ?? []
    list.push(event)
    eventsByRef.set(event.factRef, list)
    if (event.action === 'dispute') {
      disputed.add(event.factRef)
      settledConflicts.delete(event.factRef)
    } else if (event.action === 'resolve') {
      disputed.delete(event.factRef)
      settledConflicts.add(event.factRef)
    } else if (event.action === 'qualify') {
      qualified.add(event.factRef)
      settledConflicts.add(event.factRef)
    }
  }
  const byRef = new Map(metas.map((meta) => [meta.ref, meta]))
  const dateValid = (meta: FactMetaRow): boolean =>
    (meta.valid_from === null || meta.valid_from <= today) &&
    (meta.valid_to === null || meta.valid_to >= today)
  const superseded = new Set<string>()
  for (const meta of metas) {
    if (meta.supersedes !== null && dateValid(meta)) superseded.add(meta.supersedes)
  }
  for (const event of eventsByRef.values()) {
    for (const entry of event) {
      if (entry.action !== 'supersede' || entry.targetRef === null) continue
      const target = byRef.get(entry.targetRef)
      if (target !== undefined && dateValid(target)) superseded.add(entry.factRef)
    }
  }
  const groups = new Map<string, FactMetaRow[]>()
  for (const meta of metas) {
    if (superseded.has(meta.ref)) continue
    if (meta.subject === null || meta.attribute === null || meta.value === null) continue
    const key = `${meta.subject}\u0000${meta.attribute}\u0000${meta.environment ?? ''}`
    const list = groups.get(key) ?? []
    list.push(meta)
    groups.set(key, list)
  }
  const conflictRefs = new Map<string, Set<string>>()
  const conflictGroups: FactConflictGroup[] = []
  for (const entries of groups.values()) {
    if (entries.length < 2) continue
    const flagged = new Set<string>()
    const unresolved = new Set<string>()
    for (let left = 0; left < entries.length; left += 1) {
      for (let right = left + 1; right < entries.length; right += 1) {
        const a = entries[left] as FactMetaRow
        const b = entries[right] as FactMetaRow
        if (a.value === b.value) continue
        if (!intervalsOverlap(a, b)) continue
        flagged.add(a.ref)
        flagged.add(b.ref)
        const leftSet = conflictRefs.get(a.ref) ?? new Set<string>()
        leftSet.add(b.ref)
        conflictRefs.set(a.ref, leftSet)
        const rightSet = conflictRefs.get(b.ref) ?? new Set<string>()
        rightSet.add(a.ref)
        conflictRefs.set(b.ref, rightSet)
        if (!settledConflicts.has(a.ref) && !settledConflicts.has(b.ref)) {
          unresolved.add(a.ref)
          unresolved.add(b.ref)
        }
      }
    }
    if (flagged.size === 0 || unresolved.size === 0) continue
    const refs = [...unresolved].sort((left, right) => left.localeCompare(right))
    const sample = entries[0] as FactMetaRow
    conflictGroups.push({
      subject: sample.subject as string,
      attribute: sample.attribute as string,
      environment: sample.environment,
      refs,
      values: [
        ...new Set(
          entries
            .filter((entry) => unresolved.has(entry.ref))
            .map((entry) => entry.value as string),
        ),
      ].sort(),
    })
  }
  conflictGroups.sort(
    (left, right) =>
      left.subject.localeCompare(right.subject) ||
      left.attribute.localeCompare(right.attribute) ||
      (left.environment ?? '').localeCompare(right.environment ?? ''),
  )
  const sortedConflictRefs = new Map<string, string[]>()
  for (const [ref, set] of conflictRefs) {
    sortedConflictRefs.set(
      ref,
      [...set].sort((left, right) => left.localeCompare(right)),
    )
  }
  return {
    disputed,
    qualified,
    settledConflicts,
    superseded,
    conflictRefs: sortedConflictRefs,
    conflictGroups,
    eventsByRef,
  }
}

function intervalsOverlap(left: FactMetaRow, right: FactMetaRow): boolean {
  const leftBeforeRightEnd =
    left.valid_from === null || right.valid_to === null || left.valid_from <= right.valid_to
  const rightBeforeLeftEnd =
    right.valid_from === null || left.valid_to === null || right.valid_from <= left.valid_to
  return leftBeforeRightEnd && rightBeforeLeftEnd
}

export function normalizeConflictField(value: string | undefined, label: string): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  assertMaxLength(trimmed, label, MAX_FACT_CONFLICT_FIELD_LENGTH)
  const normalized = trimmed.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  if (normalized.length === 0) return null
  return normalized
}

function assertRequiredNote(value: string | undefined, label: string): string {
  if (value === undefined) throw new HarnessError('invalid', `${label} is required`)
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new HarnessError('invalid', `${label} must be non-empty`)
  assertMaxLength(trimmed, label, MAX_FACT_NOTE_LENGTH)
  return trimmed
}

function isFactKind(value: string): value is FactKind {
  return FACT_KINDS.includes(value as FactKind)
}

function isFactOrigin(value: string): value is FactOrigin {
  return FACT_ORIGINS.includes(value as FactOrigin)
}

function assertKind(value: string): FactKind {
  if (!isFactKind(value)) {
    throw new HarnessError('invalid', `kind must be one of ${FACT_KINDS.join(', ')}`)
  }
  return value
}

function assertOrigin(value: string): FactOrigin {
  if (!isFactOrigin(value)) {
    throw new HarnessError('invalid', `origin must be one of ${FACT_ORIGINS.join(', ')}`)
  }
  return value
}

function assertConfidence(value: number): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0 || value > 1) {
    throw new HarnessError('invalid', 'confidence must be a number between 0 and 1')
  }
  return value
}

function assertDate(value: string | undefined, label: string): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (!LOG_DATE_PATTERN.test(trimmed)) {
    throw new HarnessError('invalid', `${label} must be an ISO date (YYYY-MM-DD)`)
  }
  return trimmed
}

function clampLimit(limit: number | undefined, max = 200): number {
  const value = limit ?? Math.min(10, max)
  if (!Number.isInteger(value) || value < 1 || value > max) {
    throw new HarnessError('invalid', `limit must be an integer 1-${max}`)
  }
  return value
}

function whereClause(clauses: readonly string[]): string {
  return clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
}

function clampOffset(offset: number | undefined): number {
  const value = offset ?? 0
  if (!Number.isInteger(value) || value < 0) {
    throw new HarnessError('invalid', 'offset must be a non-negative integer')
  }
  return value
}

function assertOptionalNote(value: string | undefined): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  assertMaxLength(trimmed, 'note', MAX_FACT_NOTE_LENGTH)
  return trimmed
}

const ORPHAN_BASE_CLAUSE = `f.task_id IS NULL
  AND NOT EXISTS (
    SELECT 1 FROM links
    WHERE (src_kind = 'fact' AND src_id = f.ref) OR (dst_kind = 'fact' AND dst_id = f.ref)
  )`

const UNUSED_ENTITY_CLAUSE = `NOT EXISTS (
  SELECT 1 FROM links
  WHERE (src_kind = 'entity' AND src_id = e.name) OR (dst_kind = 'entity' AND dst_id = e.name)
)`

type TitleSignature = {
  normalized: string
  tokens: Set<string>
  coreTokens: Set<string>
  numberTokens: Set<string>
}

function titleSignature(title: string): TitleSignature {
  const normalized = title.normalize('NFKC').toLowerCase().trim().replace(/\s+/g, ' ')
  const tokens = new Set<string>()
  const coreTokens = new Set<string>()
  const numberTokens = new Set<string>()
  const add = (token: string): void => {
    tokens.add(token)
    if (token.startsWith('n:')) numberTokens.add(token)
    else coreTokens.add(token)
  }
  const words = normalized.match(/[\p{L}\p{N}]+/gu) ?? []
  for (const word of words) {
    if (/^[0-9]+$/.test(word)) {
      add(`n:${word}`)
      continue
    }
    if (/^[a-z0-9]+$/.test(word)) {
      add(`w:${stemToken(word)}`)
      continue
    }
    const characters = Array.from(word)
    for (let index = 0; index < characters.length; index += 1) {
      add(`u:${characters[index]}`)
      if (index + 1 < characters.length) {
        add(`g:${characters[index]}${characters[index + 1]}`)
      }
    }
  }
  if (tokens.size === 0 && normalized.length > 0) add(`r:${normalized}`)
  return { normalized, tokens, coreTokens, numberTokens }
}

function setsEqual(left: Set<string>, right: Set<string>): boolean {
  if (left.size !== right.size) return false
  for (const value of left) {
    if (!right.has(value)) return false
  }
  return true
}

function duplicateTitleScore(left: TitleSignature, right: TitleSignature): number {
  if (left.normalized.length > 0 && left.normalized === right.normalized) return 1
  if (left.tokens.size === 0 || right.tokens.size === 0) return 0
  if (
    left.coreTokens.size > 0 &&
    setsEqual(left.coreTokens, right.coreTokens) &&
    !setsEqual(left.numberTokens, right.numberTokens)
  ) {
    return 0
  }
  const shared = intersectionSize(left.tokens, right.tokens)
  if (shared === 0) return 0
  if (shared === left.tokens.size && shared === right.tokens.size) return 1
  if (shared < 2) return 0
  const union = left.tokens.size + right.tokens.size - shared
  const score = shared / union
  return score >= 0.5 ? score : 0
}

function stemToken(token: string): string {
  let stem = token
  if (stem.length > 4 && stem.endsWith('ies')) stem = `${stem.slice(0, -3)}y`
  else if (stem.length > 3 && stem.endsWith('s')) stem = stem.slice(0, -1)
  if (stem.length > 5 && stem.endsWith('ing')) stem = stem.slice(0, -3)
  else if (stem.length > 4 && stem.endsWith('ed')) stem = stem.slice(0, -2)
  return stem
}

function intersectionSize(left: Set<string>, right: Set<string>): number {
  let count = 0
  for (const token of left) {
    if (right.has(token)) count += 1
  }
  return count
}

function staleSelect(today: string, now: string): { sql: string; params: string[] } {
  const visible = factVisibleSql('f', today)
  return {
    sql: `SELECT f.ref AS ref, f.title AS title,
      CAST(julianday(?) - julianday(COALESCE(
        (SELECT MAX(c.confirmed_at) FROM fact_confirmations c WHERE c.fact_ref = f.ref),
        f.created_at)) AS INTEGER) AS days
    FROM facts f
    WHERE ${visible.sql}`,
    params: [now, ...visible.params],
  }
}

function normalizeSearchPhrase(value: string): string {
  return value
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[-_/]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

function containsSearchPhrase(haystack: string, needle: string): boolean {
  if (needle.length === 0 || haystack.length < needle.length) return false
  if (!/^[a-z0-9 .]+$/.test(needle)) return haystack.includes(needle)
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9])${escaped}($|[^a-z0-9])`).test(haystack)
}

function nonAsciiTerms(query: string): string[] {
  return ftsSearchTerms(query).filter((term) =>
    Array.from(term).some((character) => (character.codePointAt(0) ?? 0) > 0x7f),
  )
}

function likeClause(alias: string, terms: readonly string[]): { sql: string; params: string[] } {
  const clauses: string[] = []
  const params: string[] = []
  for (const term of terms) {
    clauses.push(`(instr(lower(${alias}.title), ?) > 0 OR instr(lower(${alias}.body), ?) > 0)`)
    const lowered = term.toLowerCase()
    params.push(lowered, lowered)
  }
  return { sql: clauses.join(' OR '), params }
}

function substringSnippet(text: string, terms: readonly string[]): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  const lowered = normalized.toLowerCase()
  const indexes = terms
    .map((term) => lowered.indexOf(term.toLowerCase()))
    .filter((index) => index >= 0)
  const first = indexes.length === 0 ? 0 : Math.min(...indexes)
  return truncate(normalized.slice(Math.max(0, first - 30)), 80)
}
