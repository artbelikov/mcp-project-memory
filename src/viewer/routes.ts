import type { DatabaseSync } from 'node:sqlite'
import { closeDatabase, openDatabase } from '../db/database.js'
import { HarnessError } from '../errors.js'
import { CONTEXT_MAX_BUDGET_BYTES, CONTEXT_MIN_BUDGET_BYTES } from '../repositories/context.js'
import { DECISION_LIST_MAX_LIMIT } from '../repositories/decisions.js'
import { REVIEW_PHASES, type ReviewPhase } from '../repositories/review-policy.js'
import { REVIEW_LIST_MAX_LIMIT } from '../repositories/reviews.js'
import { SESSION_LOG_MAX_LIMIT } from '../repositories/session-log.js'
import {
  SESSION_LIST_MAX_LIMIT,
  SESSION_STATES,
  type SessionState,
} from '../repositories/sessions.js'
import { TASK_LIST_MAX_LIMIT, TASK_STATUSES, type TaskStatus } from '../repositories/tasks.js'
import { createHarnessStore, type HarnessStore } from '../store.js'
import { assertString, MAX_SEARCH_QUERY_LENGTH } from '../util.js'
import type { ViewerSnapshotOptions } from './database.js'
import {
  buildDecisionDetail,
  buildDecisionsPage,
  buildDoctorHealPayload,
  buildDoctorPayload,
  buildFactDetail,
  buildFactSearchPage,
  buildFactsPage,
  buildHandoffPayload,
  buildOverviewPayload,
  buildPlanExportPayload,
  buildPlanListPayload,
  buildPlanSectionPayload,
  buildRequirementsPayload,
  buildResumePayload,
  buildReviewDetail,
  buildReviewsPage,
  buildSearchPayload,
  buildSessionDetail,
  buildSessionLogPage,
  buildSessionsPage,
  buildTaskContextPayload,
  buildTaskDetail,
  buildTasksPage,
  buildViewerHealth,
  type ViewerDecisionListQuery,
  type ViewerFactListQuery,
  type ViewerFactSearchQuery,
  type ViewerReviewListQuery,
  type ViewerSessionListQuery,
  type ViewerSessionLogQuery,
  type ViewerTaskListQuery,
} from './shapes.js'

export const VIEWER_SEARCH_MAX_LIMIT = 50
export const VIEWER_FACT_LIST_MAX_LIMIT = 200
export const VIEWER_SESSION_FILTER_STATES = [...SESSION_STATES, 'open'] as const

export type ViewerRouteSnapshotOpener = (
  dbPath: string,
  options?: ViewerSnapshotOptions,
) => DatabaseSync

export type ViewerApiRequest = {
  path: string
  method: string
  search: URLSearchParams
}

export type ViewerApiResult = { kind: 'json'; body: unknown } | { kind: 'markdown'; body: string }

export type ViewerRouteOptions = {
  dbPath: string
  snapshotOpener: ViewerRouteSnapshotOpener
  busyTimeoutMs?: number
}

function withDatabase<T>(options: ViewerRouteOptions, run: (db: DatabaseSync) => T): T {
  const snapshotOptions =
    options.busyTimeoutMs === undefined ? undefined : { busyTimeoutMs: options.busyTimeoutMs }
  const db = options.snapshotOpener(options.dbPath, snapshotOptions)
  try {
    return run(db)
  } finally {
    db.close()
  }
}

function withStore<T>(options: ViewerRouteOptions, run: (store: HarnessStore) => T): T {
  return withDatabase(options, (db) => run(createHarnessStore(db)))
}

function withWritableStore<T>(options: ViewerRouteOptions, run: (store: HarnessStore) => T): T {
  let db: DatabaseSync
  try {
    db = openDatabase(
      options.dbPath,
      options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs },
    )
  } catch (error) {
    if (error instanceof HarnessError) throw error
    const reason = error instanceof Error ? error.message : String(error)
    throw new HarnessError(
      'invalid',
      `cannot open viewer database "${options.dbPath}" writable for doctor heal: ${reason}`,
    )
  }
  try {
    return run(createHarnessStore(db))
  } finally {
    closeDatabase(db)
  }
}

function json(body: unknown): ViewerApiResult {
  return { kind: 'json', body }
}

function parseTaskStatus(raw: string): TaskStatus {
  if (!(TASK_STATUSES as readonly string[]).includes(raw)) {
    throw new HarnessError(
      'invalid',
      `status must be one of ${TASK_STATUSES.join(', ')}; got "${raw}"`,
    )
  }
  return raw as TaskStatus
}

function getSingleParam(search: URLSearchParams, name: string): string | null {
  const values = search.getAll(name)
  if (values.length > 1) {
    throw new HarnessError('invalid', `${name} must be specified at most once`)
  }
  return values[0] ?? null
}

function parseBooleanParam(search: URLSearchParams, name: string): boolean | undefined {
  const raw = getSingleParam(search, name)
  if (raw === null) return undefined
  if (raw === 'true') return true
  if (raw === 'false') return false
  throw new HarnessError('invalid', `${name} must be "true" or "false"`)
}

function parseIntegerParam(
  raw: string,
  label: string,
  min: number,
  max: number,
  unit = '',
): number {
  const message = `${label} must be an integer ${min}-${max}${unit}`
  if (!/^\d+$/.test(raw)) throw new HarnessError('invalid', message)
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || value < min || value > max) {
    throw new HarnessError('invalid', message)
  }
  return value
}

function parseTaskListQuery(search: URLSearchParams): ViewerTaskListQuery {
  const query: ViewerTaskListQuery = {}
  const status = getSingleParam(search, 'status')
  if (status !== null) query.status = parseTaskStatus(status)
  const includeArchived = parseBooleanParam(search, 'includeArchived')
  if (includeArchived !== undefined) query.includeArchived = includeArchived
  const limit = getSingleParam(search, 'limit')
  if (limit !== null) {
    query.limit = parseIntegerParam(limit, 'limit', 1, TASK_LIST_MAX_LIMIT)
  }
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) query.cursor = cursor
  return query
}

function parseSearchQuery(search: URLSearchParams): { query: string; limit?: number } {
  const query = assertString(getSingleParam(search, 'q') ?? '', 'query', MAX_SEARCH_QUERY_LENGTH)
  const rawLimit = getSingleParam(search, 'limit')
  const limit =
    rawLimit === null ? undefined : parseIntegerParam(rawLimit, 'limit', 1, VIEWER_SEARCH_MAX_LIMIT)
  return { query, ...(limit === undefined ? {} : { limit }) }
}

function parseBudget(search: URLSearchParams): number | undefined {
  const raw = getSingleParam(search, 'budget')
  if (raw === null) return undefined
  return parseIntegerParam(
    raw,
    'budget',
    CONTEXT_MIN_BUDGET_BYTES,
    CONTEXT_MAX_BUDGET_BYTES,
    ' UTF-8 bytes',
  )
}

function parseOptionalLimit(search: URLSearchParams, max: number): number | undefined {
  const raw = getSingleParam(search, 'limit')
  return raw === null ? undefined : parseIntegerParam(raw, 'limit', 1, max)
}

function parseOptionalFilter(
  search: URLSearchParams,
  name: string,
  maxLength: number,
): string | undefined {
  const raw = getSingleParam(search, name)
  if (raw === null) return undefined
  if (raw.trim().length === 0) {
    throw new HarnessError('invalid', `${name} must be a non-empty string`)
  }
  if (raw.length > maxLength) {
    throw new HarnessError('invalid', `${name} must be at most ${maxLength} characters`)
  }
  return raw
}

function parseSessionState(raw: string): SessionState | 'open' {
  if (!(VIEWER_SESSION_FILTER_STATES as readonly string[]).includes(raw)) {
    throw new HarnessError(
      'invalid',
      `state must be one of ${VIEWER_SESSION_FILTER_STATES.join(', ')}; got "${raw}"`,
    )
  }
  return raw as SessionState | 'open'
}

function parseReviewPhase(raw: string): ReviewPhase {
  if (!(REVIEW_PHASES as readonly string[]).includes(raw)) {
    throw new HarnessError(
      'invalid',
      `phase must be one of ${REVIEW_PHASES.join(', ')}; got "${raw}"`,
    )
  }
  return raw as ReviewPhase
}

function parseDecisionListQuery(search: URLSearchParams): ViewerDecisionListQuery {
  const query: ViewerDecisionListQuery = {}
  const history = parseBooleanParam(search, 'history')
  if (history !== undefined) query.history = history
  const limit = parseOptionalLimit(search, DECISION_LIST_MAX_LIMIT)
  if (limit !== undefined) query.limit = limit
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) query.cursor = cursor
  return query
}

function parseFactListQuery(search: URLSearchParams): ViewerFactListQuery {
  const query: ViewerFactListQuery = {}
  const limit = parseOptionalLimit(search, VIEWER_FACT_LIST_MAX_LIMIT)
  if (limit !== undefined) query.limit = limit
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) query.cursor = cursor
  const includeHistory = parseBooleanParam(search, 'includeHistory')
  if (includeHistory !== undefined) query.includeHistory = includeHistory
  return query
}

function parseFactSearchQuery(search: URLSearchParams): ViewerFactSearchQuery {
  const query = assertString(getSingleParam(search, 'q') ?? '', 'query', MAX_SEARCH_QUERY_LENGTH)
  const parsed: ViewerFactSearchQuery = { query }
  const limit = parseOptionalLimit(search, VIEWER_SEARCH_MAX_LIMIT)
  if (limit !== undefined) parsed.limit = limit
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) parsed.cursor = cursor
  const includeHistory = parseBooleanParam(search, 'includeHistory')
  if (includeHistory !== undefined) parsed.includeHistory = includeHistory
  return parsed
}

function parseSessionListQuery(search: URLSearchParams): ViewerSessionListQuery {
  const query: ViewerSessionListQuery = {}
  const state = getSingleParam(search, 'state')
  if (state !== null) query.state = parseSessionState(state)
  const taskId = parseOptionalFilter(search, 'taskId', 48)
  if (taskId !== undefined) query.taskId = taskId
  const limit = parseOptionalLimit(search, SESSION_LIST_MAX_LIMIT)
  if (limit !== undefined) query.limit = limit
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) query.cursor = cursor
  return query
}

function parseSessionLogQuery(search: URLSearchParams): ViewerSessionLogQuery {
  const query: ViewerSessionLogQuery = {}
  const limit = parseOptionalLimit(search, SESSION_LOG_MAX_LIMIT)
  if (limit !== undefined) query.limit = limit
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) query.cursor = cursor
  const taskId = parseOptionalFilter(search, 'taskId', 48)
  if (taskId !== undefined) query.taskId = taskId
  const session = parseOptionalFilter(search, 'session', 200)
  if (session !== undefined) query.session = session
  return query
}

function parseReviewListQuery(search: URLSearchParams): ViewerReviewListQuery {
  const query: ViewerReviewListQuery = {}
  const taskId = parseOptionalFilter(search, 'taskId', 48)
  if (taskId !== undefined) query.taskId = taskId
  const phase = getSingleParam(search, 'phase')
  if (phase !== null) query.phase = parseReviewPhase(phase)
  const limit = parseOptionalLimit(search, REVIEW_LIST_MAX_LIMIT)
  if (limit !== undefined) query.limit = limit
  const cursor = getSingleParam(search, 'cursor')
  if (cursor !== null) query.cursor = cursor
  return query
}

function decodeSegment(segment: string): string {
  try {
    return decodeURIComponent(segment)
  } catch {
    throw new HarnessError('invalid', 'malformed URL encoding in request path')
  }
}

export function isViewerApiPath(rawPath: string): boolean {
  if (rawPath === '/api' || rawPath.startsWith('/api/')) return true
  try {
    const segments = rawPath.split('/').map((segment) => decodeURIComponent(segment))
    return segments.length >= 2 && segments[0] === '' && segments[1] === 'api'
  } catch {
    return false
  }
}

export function isViewerHealPath(rawPath: string): boolean {
  try {
    const segments = rawPath.split('/').map((segment) => decodeURIComponent(segment))
    return (
      segments.length === 4 &&
      segments[0] === '' &&
      segments[1] === 'api' &&
      segments[2] === 'doctor' &&
      segments[3] === 'heal'
    )
  } catch {
    return false
  }
}

export function dispatchViewerApi(
  request: ViewerApiRequest,
  options: ViewerRouteOptions,
): ViewerApiResult | null {
  const { path, method, search } = request
  const segments = path.split('/').map((segment) => decodeSegment(segment))
  if (segments.length < 2 || segments[0] !== '' || segments[1] !== 'api') return null
  const apiSegments = segments.slice(2)
  const single = apiSegments.length === 1 ? apiSegments[0] : undefined
  if (single === 'health') {
    return json(withDatabase(options, (db) => buildViewerHealth(options.dbPath, db)))
  }
  if (single === 'overview') {
    return json(withStore(options, buildOverviewPayload))
  }
  if (single === 'resume') {
    return json(withStore(options, buildResumePayload))
  }
  if (single === 'tasks') {
    const query = parseTaskListQuery(search)
    return json(withStore(options, (store) => buildTasksPage(store, query)))
  }
  if (single === 'handoff') {
    return json(withStore(options, buildHandoffPayload))
  }
  if (single === 'plan') {
    return json(withStore(options, buildPlanListPayload))
  }
  if (single === 'search') {
    const { query, limit } = parseSearchQuery(search)
    return json(withStore(options, (store) => buildSearchPayload(store, query, limit)))
  }
  if (single === 'decisions') {
    const query = parseDecisionListQuery(search)
    return json(withStore(options, (store) => buildDecisionsPage(store, query)))
  }
  if (single === 'facts') {
    const query = parseFactListQuery(search)
    return json(withStore(options, (store) => buildFactsPage(store, query)))
  }
  if (single === 'requirements') {
    return json(withStore(options, buildRequirementsPayload))
  }
  if (single === 'sessions') {
    const query = parseSessionListQuery(search)
    return json(withStore(options, (store) => buildSessionsPage(store, query)))
  }
  if (single === 'session-log') {
    const query = parseSessionLogQuery(search)
    return json(withStore(options, (store) => buildSessionLogPage(store, query)))
  }
  if (single === 'reviews') {
    const query = parseReviewListQuery(search)
    return json(withStore(options, (store) => buildReviewsPage(store, query)))
  }
  if (single === 'doctor') {
    return json(withStore(options, buildDoctorPayload))
  }
  if (apiSegments.length === 2 && apiSegments[0] === 'doctor' && apiSegments[1] === 'heal') {
    if (method !== 'POST') return null
    return json(withWritableStore(options, buildDoctorHealPayload))
  }
  if (apiSegments.length === 2 && apiSegments[0] === 'plan' && apiSegments[1] === 'export') {
    return { kind: 'markdown', body: withStore(options, buildPlanExportPayload) }
  }
  if (apiSegments.length === 2 && apiSegments[0] === 'facts' && apiSegments[1] === 'search') {
    const query = parseFactSearchQuery(search)
    return json(withStore(options, (store) => buildFactSearchPage(store, query)))
  }
  if (apiSegments.length === 3 && apiSegments[0] === 'tasks' && apiSegments[2] === 'context') {
    const budget = parseBudget(search)
    const taskId = apiSegments[1] ?? ''
    return json(withStore(options, (store) => buildTaskContextPayload(store, taskId, budget)))
  }
  if (apiSegments.length === 2) {
    const [collection, id] = apiSegments
    if (collection === 'tasks') {
      return json(withStore(options, (store) => buildTaskDetail(store, id ?? '')))
    }
    if (collection === 'decisions') {
      return json(withStore(options, (store) => buildDecisionDetail(store, id ?? '')))
    }
    if (collection === 'plan') {
      return json(withStore(options, (store) => buildPlanSectionPayload(store, id ?? '')))
    }
    if (collection === 'facts') {
      return json(withStore(options, (store) => buildFactDetail(store, id ?? '')))
    }
    if (collection === 'sessions') {
      return json(withStore(options, (store) => buildSessionDetail(store, id ?? '')))
    }
    if (collection === 'reviews') {
      return json(withStore(options, (store) => buildReviewDetail(store, id ?? '')))
    }
  }
  return null
}
