import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction, withUniqueRetry } from '../db/database.js'
import { HarnessError } from '../errors.js'
import {
  assertMaxLength,
  assertString,
  DECISION_REF_PATTERN,
  decodeCursor,
  encodeCursor,
  MAX_DECISION_BODY_LENGTH,
  MAX_DECISION_CATEGORY_LENGTH,
  MAX_DECISION_TITLE_LENGTH,
  nextNumberIn,
  nowIso,
  searchTerms,
} from '../util.js'
import { decisionVisibleSql, hiddenDecisionRefs } from './knowledge-visibility.js'

export type Decision = {
  ref: string
  title: string
  body: string
  category: string | null
  taskId: string | null
  supersedes: string | null
  createdAt: string
}

export type DecisionFilter = {
  query?: string
  category?: string
  taskId?: string
  includeSuperseded?: boolean
  limit?: number
  cursor?: string
}

export type DecisionListItem = Pick<
  Decision,
  'ref' | 'title' | 'category' | 'taskId' | 'supersedes' | 'createdAt'
> & { id: number; bodyChars: number }

export type DecisionPage = {
  decisions: DecisionListItem[]
  total: number
  hasMore: boolean
}

export type DecisionFullPage = {
  decisions: Decision[]
  total: number
  hasMore: boolean
}

type DecisionFullRow = DecisionRow & { id: number }

type DecisionListRow = {
  id: number
  ref: string
  title: string
  category: string | null
  task_id: string | null
  supersedes: string | null
  created_at: string
  body_chars: number
}

export const DECISION_LIST_DEFAULT_LIMIT = 20
export const DECISION_LIST_MAX_LIMIT = 100

type DecisionRow = {
  ref: string
  title: string
  body: string
  category: string | null
  task_id: string | null
  supersedes: string | null
  created_at: string
}

export class DecisionsRepository {
  private readonly db: DatabaseSync
  private readonly insertDecision: StatementSync
  private readonly selectAll: StatementSync
  private readonly selectTaskId: StatementSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.insertDecision = db.prepare(
      'INSERT INTO decisions (ref, title, body, category, task_id, supersedes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    )
    this.selectAll = db.prepare('SELECT * FROM decisions ORDER BY id ASC')
    this.selectTaskId = db.prepare('SELECT id FROM tasks WHERE id = ?')
  }

  append(input: {
    title: string
    body: string
    category?: string
    taskId?: string
    supersedes?: string
  }): Decision {
    const title = assertString(input.title, 'title', MAX_DECISION_TITLE_LENGTH)
    const body = assertString(input.body, 'body', MAX_DECISION_BODY_LENGTH)
    const category = emptyToNull(input.category, 'category', MAX_DECISION_CATEGORY_LENGTH)
    if (input.taskId !== undefined && this.selectTaskId.get(input.taskId) === undefined) {
      throw new HarnessError('not-found', `task "${input.taskId}" does not exist`)
    }
    if (input.supersedes !== undefined && this.findRef(input.supersedes) === null) {
      throw new HarnessError('not-found', `decision "${input.supersedes}" does not exist`)
    }
    const at = nowIso()
    return withUniqueRetry(() =>
      withTransaction(this.db, () => {
        const ref = this.allocateRef()
        this.insertDecision.run(
          ref,
          title,
          body,
          category,
          input.taskId ?? null,
          input.supersedes ?? null,
          at,
        )
        const created = this.findRef(ref)
        if (created === null) throw new HarnessError('invalid', 'decision persistence failed')
        return created
      }),
    )
  }

  list(filter: DecisionFilter = {}): Decision[] {
    const terms = searchTerms(filter.query ?? '')
    const hidden =
      filter.includeSuperseded === true ? new Set<string>() : hiddenDecisionRefs(this.db)
    const all = (this.selectAll.all() as unknown as DecisionRow[]).map(toDecision)
    const matching = all.filter((decision) => {
      if (hidden.has(decision.ref)) return false
      if (filter.category !== undefined && decision.category !== filter.category) return false
      if (filter.taskId !== undefined && decision.taskId !== filter.taskId) return false
      if (terms.length > 0) {
        const haystack = `${decision.title} ${decision.body}`.toLowerCase()
        if (!terms.every((term) => haystack.includes(term))) return false
      }
      return true
    })
    const limit = filter.limit ?? 20
    return matching.slice(-limit).reverse()
  }

  search(query: string, includeSuperseded = false): Decision[] {
    const terms = searchTerms(query)
    const hidden = includeSuperseded ? new Set<string>() : hiddenDecisionRefs(this.db)
    return (this.selectAll.all() as unknown as DecisionRow[])
      .map(toDecision)
      .filter((decision) => {
        if (hidden.has(decision.ref)) return false
        const haystack = `${decision.title} ${decision.body}`.toLowerCase()
        return terms.every((term) => haystack.includes(term))
      })
      .reverse()
  }

  isCurrent(ref: string): boolean {
    const exists = this.db.prepare('SELECT 1 FROM decisions WHERE ref = ?').get(ref)
    if (exists === undefined) return false
    return !hiddenDecisionRefs(this.db).has(ref)
  }

  listPage(filter: DecisionFilter = {}): DecisionPage {
    const limit = decisionLimit(filter.limit)
    const { clauses, params } = buildDecisionFilter(filter)
    const total = this.countDecisions(clauses, params)
    const { pageClauses, pageParams } = this.pageFilter(filter, clauses, params)
    const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT id, ref, title, category, task_id, supersedes, created_at, length(body) AS body_chars
         FROM decisions ${pageWhere} ORDER BY id DESC LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as unknown as DecisionListRow[]
    return {
      decisions: rows.slice(0, limit).map(toDecisionListItem),
      total,
      hasMore: rows.length > limit,
    }
  }

  listFullPage(filter: DecisionFilter = {}): DecisionFullPage {
    const limit = decisionLimit(filter.limit)
    const { clauses, params } = buildDecisionFilter(filter)
    const total = this.countDecisions(clauses, params)
    const { pageClauses, pageParams } = this.pageFilter(filter, clauses, params)
    const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT id, ref, title, body, category, task_id, supersedes, created_at
         FROM decisions ${pageWhere} ORDER BY id DESC LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as unknown as DecisionFullRow[]
    return {
      decisions: rows.slice(0, limit).map(toDecision),
      total,
      hasMore: rows.length > limit,
    }
  }

  private countDecisions(clauses: string[], params: (string | number)[]): number {
    const baseWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    return (
      this.db.prepare(`SELECT COUNT(*) AS n FROM decisions ${baseWhere}`).get(...params) as {
        n: number
      }
    ).n
  }

  private pageFilter(
    filter: DecisionFilter,
    clauses: string[],
    params: (string | number)[],
  ): { pageClauses: string[]; pageParams: (string | number)[] } {
    const pageClauses = [...clauses]
    const pageParams: (string | number)[] = [...params]
    if (filter.cursor !== undefined) {
      const cursor = decodeDecisionCursor(filter.cursor)
      pageClauses.push('id < (SELECT id FROM decisions WHERE ref = ?)')
      pageParams.push(cursor.ref)
    }
    return { pageClauses, pageParams }
  }

  get(ref: string): Decision {
    const decision = this.findRef(ref)
    if (decision === null) {
      throw new HarnessError('not-found', `decision "${ref}" does not exist`)
    }
    return decision
  }

  private findRef(ref: string): Decision | null {
    const rows = this.selectAll.all() as unknown as DecisionRow[]
    const found = rows.find((row) => row.ref === ref)
    return found === undefined ? null : toDecision(found)
  }

  private allocateRef(): string {
    const refs = (this.selectAll.all() as unknown as { ref: string }[]).map((row) => row.ref)
    return `D${nextNumberIn(refs, DECISION_REF_PATTERN)}`
  }
}

export function encodeDecisionCursor(ref: string): string {
  return encodeCursor({ k: 'decision', ref })
}

function decodeDecisionCursor(raw: string): { ref: string } {
  const cursor = decodeCursor(raw, 'cursor')
  if (cursor.k !== 'decision' || typeof cursor.ref !== 'string' || cursor.ref.length === 0) {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { ref: cursor.ref }
}

function decisionLimit(limit: number | undefined): number {
  const value = limit ?? DECISION_LIST_DEFAULT_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > DECISION_LIST_MAX_LIMIT) {
    throw new HarnessError('invalid', `limit must be an integer 1-${DECISION_LIST_MAX_LIMIT}`)
  }
  return value
}

function buildDecisionFilter(filter: DecisionFilter): {
  clauses: string[]
  params: (string | number)[]
} {
  const clauses: string[] = []
  const params: (string | number)[] = []
  if (filter.includeSuperseded !== true) clauses.push(decisionVisibleSql())
  for (const term of searchTerms(filter.query ?? '')) {
    clauses.push('(instr(lower(title), ?) > 0 OR instr(lower(body), ?) > 0)')
    params.push(term, term)
  }
  if (filter.category !== undefined) {
    clauses.push('category = ?')
    params.push(filter.category)
  }
  if (filter.taskId !== undefined) {
    clauses.push('task_id = ?')
    params.push(filter.taskId)
  }
  return { clauses, params }
}

function toDecisionListItem(row: DecisionListRow): DecisionListItem {
  return {
    id: row.id,
    ref: row.ref,
    title: row.title,
    category: row.category,
    taskId: row.task_id,
    supersedes: row.supersedes,
    createdAt: row.created_at,
    bodyChars: row.body_chars,
  }
}

function toDecision(row: DecisionRow): Decision {
  return {
    ref: row.ref,
    title: row.title,
    body: row.body,
    category: row.category,
    taskId: row.task_id,
    supersedes: row.supersedes,
    createdAt: row.created_at,
  }
}

function emptyToNull(value: string | undefined, label: string, maxLength: number): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  assertMaxLength(trimmed, label, maxLength)
  return trimmed
}
