import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import {
  assertString,
  decodeCursor,
  encodeCursor,
  LOG_DATE_PATTERN,
  MAX_OUTCOME_LENGTH,
  MAX_SESSION_NAME_LENGTH,
  todayIsoDate,
} from '../util.js'
import { type ClaimClock, TaskClaimsRepository } from './claims.js'
import { assertSessionId } from './sessions.js'

export type SessionLogEntry = {
  id: number
  date: string
  session: string
  outcome: string
  taskId: string | null
  sessionId: string | null
}

export type SessionLogFilter = {
  session?: string
  taskId?: string
  sessionId?: string
  limit?: number
  cursor?: string
}

export type SessionLogPage = {
  entries: SessionLogEntry[]
  total: number
  hasMore: boolean
}

export const SESSION_LOG_DEFAULT_LIMIT = 20
export const SESSION_LOG_MAX_LIMIT = 100

type SessionLogRow = {
  id: number
  date: string
  session: string
  outcome: string
  task_id: string | null
  session_id: string | null
}

export class SessionLogRepository {
  private readonly insertEntry: StatementSync
  private readonly selectTaskId: StatementSync
  private readonly selectSessionId: StatementSync
  private readonly selectSessionName: StatementSync
  private readonly claims: TaskClaimsRepository

  constructor(
    private readonly db: DatabaseSync,
    clock: ClaimClock = () => new Date(),
  ) {
    this.claims = new TaskClaimsRepository(db, clock)
    this.insertEntry = db.prepare(
      'INSERT INTO session_log (date, session, outcome, task_id, session_id) VALUES (?, ?, ?, ?, ?)',
    )
    this.selectTaskId = db.prepare('SELECT id FROM tasks WHERE id = ?')
    this.selectSessionId = db.prepare('SELECT id FROM sessions WHERE id = ?')
    this.selectSessionName = db.prepare('SELECT name FROM sessions WHERE id = ?')
  }

  append(input: {
    session?: string
    outcome: string
    taskId?: string
    sessionId?: string
    date?: string
    claimToken?: string
  }): SessionLogEntry {
    const outcome = assertString(input.outcome, 'outcome', MAX_OUTCOME_LENGTH)
    const date = input.date ?? todayIsoDate()
    if (!LOG_DATE_PATTERN.test(date)) {
      throw new HarnessError('invalid', `date "${date}" must be formatted YYYY-MM-DD`)
    }
    if (input.taskId !== undefined && this.selectTaskId.get(input.taskId) === undefined) {
      throw new HarnessError('not-found', `task "${input.taskId}" does not exist`)
    }
    const sessionId = input.sessionId === undefined ? null : assertSessionId(input.sessionId)
    if (sessionId !== null && this.selectSessionId.get(sessionId) === undefined) {
      throw new HarnessError('not-found', `session "${sessionId}" does not exist`)
    }
    let sessionSource = input.session
    if (sessionSource === undefined && sessionId !== null) {
      const row = this.selectSessionName.get(sessionId) as { name: string } | undefined
      sessionSource = row?.name
    }
    const session = assertString(sessionSource, 'session', MAX_SESSION_NAME_LENGTH)
    const run = (): SessionLogEntry => {
      if (input.taskId !== undefined) {
        this.claims.assertCanMutate(input.taskId, input.claimToken)
      }
      const result = this.insertEntry.run(date, session, outcome, input.taskId ?? null, sessionId)
      return {
        id: Number(result.lastInsertRowid),
        date,
        session,
        outcome,
        taskId: input.taskId ?? null,
        sessionId,
      }
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  list(filter: SessionLogFilter = {}): SessionLogEntry[] {
    const limit = filter.limit ?? 20
    if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_LOG_MAX_LIMIT) {
      throw new HarnessError('invalid', `limit must be an integer 1-${SESSION_LOG_MAX_LIMIT}`)
    }
    const { clauses, params } = buildSessionFilter(filter)
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT id, date, session, outcome, task_id, session_id FROM session_log ${where} ORDER BY id DESC LIMIT ?`,
      )
      .all(...params, limit) as unknown as SessionLogRow[]
    return rows.reverse().map(toEntry)
  }

  listPage(filter: SessionLogFilter = {}): SessionLogPage {
    const limit = filter.limit ?? SESSION_LOG_DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_LOG_MAX_LIMIT) {
      throw new HarnessError('invalid', `limit must be an integer 1-${SESSION_LOG_MAX_LIMIT}`)
    }
    const { clauses, params } = buildSessionFilter(filter)
    const baseWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM session_log ${baseWhere}`).get(...params) as {
        n: number
      }
    ).n
    const pageClauses = [...clauses]
    const pageParams: (string | number)[] = [...params]
    if (filter.cursor !== undefined) {
      const cursor = decodeSessionCursor(filter.cursor)
      pageClauses.push('id < ?')
      pageParams.push(cursor.id)
    }
    const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT id, date, session, outcome, task_id, session_id FROM session_log ${pageWhere} ORDER BY id DESC LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as unknown as SessionLogRow[]
    return {
      entries: rows.slice(0, limit).reverse().map(toEntry),
      total,
      hasMore: rows.length > limit,
    }
  }
}

function buildSessionFilter(filter: SessionLogFilter): {
  clauses: string[]
  params: (string | number)[]
} {
  const clauses: string[] = []
  const params: (string | number)[] = []
  if (filter.session !== undefined) {
    clauses.push('instr(lower(session), ?) > 0')
    params.push(filter.session.toLowerCase())
  }
  if (filter.taskId !== undefined) {
    clauses.push('task_id = ?')
    params.push(filter.taskId)
  }
  if (filter.sessionId !== undefined) {
    clauses.push('session_id = ?')
    params.push(filter.sessionId)
  }
  return { clauses, params }
}

export function encodeSessionCursor(id: number): string {
  return encodeCursor({ k: 'session', id })
}

function decodeSessionCursor(raw: string): { id: number } {
  const cursor = decodeCursor(raw, 'cursor')
  if (
    cursor.k !== 'session' ||
    typeof cursor.id !== 'number' ||
    !Number.isInteger(cursor.id) ||
    cursor.id < 0
  ) {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { id: cursor.id }
}

function toEntry(row: SessionLogRow): SessionLogEntry {
  return {
    id: row.id,
    date: row.date,
    session: row.session,
    outcome: row.outcome,
    taskId: row.task_id,
    sessionId: row.session_id ?? null,
  }
}
