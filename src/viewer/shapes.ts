import { basename } from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { resumeSession } from '../application/sessions.js'
import { SERVER_VERSION } from '../config.js'
import {
  type BoundedPage,
  buildBoundedPage,
  buildLatestPage,
  LIST_PAGE_MAX_BYTES,
  previewTaskFields,
} from '../mcp/response.js'
import { type AttentionReport, buildAttention } from '../repositories/attention.js'
import { buildTaskContext, type TaskContext } from '../repositories/context.js'
import type { Requirement } from '../repositories/criteria.js'
import { type Decision, encodeDecisionCursor } from '../repositories/decisions.js'
import { type DoctorReport, projectDoctor } from '../repositories/diagnostics.js'
import {
  encodeFactOffsetCursor,
  encodeFactPageCursor,
  type FactDetail,
} from '../repositories/facts.js'
import type { Handoff } from '../repositories/handoff.js'
import type { PlanSection, PlanSectionSummary } from '../repositories/plan.js'
import { getProjectIdentity } from '../repositories/project.js'
import { healProject, type ProjectHealReport } from '../repositories/repair.js'
import {
  encodeReviewCursor,
  type ReviewDetail,
  type ReviewListFilter,
} from '../repositories/reviews.js'
import { encodeSessionCursor } from '../repositories/session-log.js'
import {
  encodeSessionMetaCursor,
  type SessionDetail,
  type SessionRecord,
  type SessionState,
} from '../repositories/sessions.js'
import { encodeTaskCursor, type TaskStatus } from '../repositories/tasks.js'
import {
  buildOverview,
  type HarnessStore,
  type Overview,
  type SearchResults,
  searchAll,
} from '../store.js'
import { appliedSchemaVersion } from './database.js'

export type ViewerHealth = {
  ok: true
  serverVersion: string
  schemaVersion: number
  dbName: string
  project: { id: string; name: string }
  readOnly: true
}

export type ViewerTaskListQuery = {
  status?: TaskStatus
  includeArchived?: boolean
  limit?: number
  cursor?: string
}

export type ViewerTaskDetail = ReturnType<HarnessStore['tasks']['detail']> & {
  criteria: ReturnType<HarnessStore['criteria']['listForTask']>
  criteriaHash: string
  review: ReturnType<HarnessStore['reviews']['summaryForTask']>
  readiness: ReturnType<HarnessStore['readiness']['assess']>
  claim: ReturnType<HarnessStore['claims']['summary']>
  attention: AttentionReport
}

export type ViewerDecisionDetail = Decision & { supersededBy: string[] }

export type ViewerPlanList = { sections: PlanSectionSummary[] }

export type ViewerDecisionListQuery = {
  history?: boolean
  limit?: number
  cursor?: string
}

export type ViewerFactListQuery = {
  limit?: number
  cursor?: string
  includeHistory?: boolean
}

export type ViewerFactSearchQuery = {
  query: string
  limit?: number
  cursor?: string
  includeHistory?: boolean
}

export type ViewerRequirementList = { requirements: Requirement[] }

export type ViewerSessionListQuery = {
  state?: SessionState | 'open'
  taskId?: string
  limit?: number
  cursor?: string
}

export type ViewerSessionListItem = {
  id: string
  name: string
  taskId: string | null
  state: SessionState
  stateReason: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  startedAt: string
  checkpointedAt: string | null
  closedAt: string | null
  detail: string
}

export type ViewerSessionLogQuery = {
  limit?: number
  cursor?: string
  taskId?: string
  session?: string
}

export type ViewerReviewListQuery = {
  taskId?: string
  phase?: ReviewListFilter['phase']
  limit?: number
  cursor?: string
}

export function buildViewerHealth(dbPath: string, db: DatabaseSync): ViewerHealth {
  const project = getProjectIdentity(db)
  const schemaVersion = appliedSchemaVersion(db)
  return {
    ok: true,
    serverVersion: SERVER_VERSION,
    schemaVersion,
    dbName: basename(dbPath),
    project: { id: project.id, name: project.name },
    readOnly: true,
  }
}

export function buildOverviewPayload(store: HarnessStore): Overview {
  return buildOverview(store)
}

export function buildResumePayload(store: HarnessStore): ReturnType<typeof resumeSession> {
  return resumeSession(store, {})
}

export function buildTasksPage(store: HarnessStore, query: ViewerTaskListQuery = {}): BoundedPage {
  const page = store.tasks.listPage(query)
  let fieldTruncated = false
  const items = page.tasks.map((task) => {
    const preview = previewTaskFields(task)
    if (preview.truncated) fieldTruncated = true
    return preview.task
  })
  return buildBoundedPage({
    key: 'tasks',
    items,
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (task) => encodeTaskCursor(task.id),
    maxBytes: LIST_PAGE_MAX_BYTES,
    fieldTruncated,
  })
}

export function buildTaskDetail(store: HarnessStore, id: string): ViewerTaskDetail {
  const detail = store.tasks.detail(id)
  return {
    ...detail,
    criteria: store.criteria.listForTask(id),
    criteriaHash: store.criteria.hashForTask(id),
    review: store.reviews.summaryForTask(id),
    readiness: store.readiness.assess(id),
    claim: store.claims.summary(id),
    attention: buildAttention(store, { taskId: id }),
  }
}

export function buildTaskContextPayload(
  store: HarnessStore,
  taskId: string,
  budget?: number,
): TaskContext {
  return buildTaskContext(store, {
    taskId,
    ...(budget === undefined ? {} : { budget }),
  })
}

export function buildHandoffPayload(store: HarnessStore): Handoff {
  return store.handoff.get()
}

export function buildPlanListPayload(store: HarnessStore): ViewerPlanList {
  return { sections: store.plan.list() }
}

export function buildPlanSectionPayload(store: HarnessStore, id: string): PlanSection {
  return store.plan.get(id)
}

export function buildPlanExportPayload(store: HarnessStore): string {
  return store.plan.export()
}

export function buildDecisionDetail(store: HarnessStore, ref: string): ViewerDecisionDetail {
  const decision = store.decisions.get(ref)
  const successors = store.db
    .prepare('SELECT ref FROM decisions WHERE supersedes = ? ORDER BY id ASC')
    .all(ref) as unknown as { ref: string }[]
  return {
    ...decision,
    supersededBy: successors.map((row) => row.ref),
  }
}

export function buildSearchPayload(
  store: HarnessStore,
  query: string,
  limit?: number,
): SearchResults {
  return searchAll(store, query, limit)
}

export function buildDecisionsPage(
  store: HarnessStore,
  query: ViewerDecisionListQuery = {},
): BoundedPage {
  const page = store.decisions.listPage({
    includeSuperseded: query.history === true,
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
  })
  return buildBoundedPage({
    key: 'decisions',
    items: page.decisions,
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (decision) => encodeDecisionCursor(decision.ref),
    maxBytes: LIST_PAGE_MAX_BYTES,
  })
}

export function buildFactsPage(store: HarnessStore, query: ViewerFactListQuery = {}): BoundedPage {
  const page = store.facts.listBoardPage({
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    ...(query.includeHistory === undefined ? {} : { includeHistory: query.includeHistory }),
  })
  return buildBoundedPage({
    key: 'facts',
    items: page.facts,
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (fact) => encodeFactPageCursor(fact.ref),
    maxBytes: LIST_PAGE_MAX_BYTES,
    fieldTruncated: page.facts.some((fact) => fact.bodyTruncated),
  })
}

export function buildFactSearchPage(
  store: HarnessStore,
  query: ViewerFactSearchQuery,
): BoundedPage {
  const page = store.facts.searchPage({
    query: query.query,
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    ...(query.includeHistory === undefined ? {} : { includeHistory: query.includeHistory }),
  })
  return buildBoundedPage({
    key: 'facts',
    items: page.facts,
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (fact, index) =>
      page.ranked
        ? encodeFactOffsetCursor(page.offset + index + 1)
        : encodeFactPageCursor(fact.ref),
    maxBytes: LIST_PAGE_MAX_BYTES,
    fieldTruncated: page.facts.some((fact) => fact.bodyTruncated),
  })
}

export function buildFactDetail(store: HarnessStore, ref: string): FactDetail {
  return store.facts.detail(ref)
}

export function buildRequirementsPayload(store: HarnessStore): ViewerRequirementList {
  return { requirements: store.requirements.list() }
}

function toSessionListItem(session: SessionRecord): ViewerSessionListItem {
  return {
    id: session.id,
    name: session.name,
    taskId: session.taskId,
    state: session.state,
    stateReason: session.stateReason,
    workspace: session.workspace,
    branch: session.branch,
    head: session.head,
    worktree: session.worktree,
    startedAt: session.startedAt,
    checkpointedAt: session.checkpointedAt,
    closedAt: session.closedAt,
    detail: session.detail,
  }
}

export function buildSessionsPage(
  store: HarnessStore,
  query: ViewerSessionListQuery = {},
): BoundedPage {
  const page = store.sessions.listPage({
    ...(query.state === undefined ? {} : { state: query.state }),
    ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
  })
  return buildBoundedPage({
    key: 'sessions',
    items: page.sessions.map(toSessionListItem),
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (session) => encodeSessionMetaCursor(session as never),
    maxBytes: LIST_PAGE_MAX_BYTES,
  })
}

export function buildSessionDetail(store: HarnessStore, id: string): SessionDetail {
  return store.sessions.get(id)
}

export function buildSessionLogPage(
  store: HarnessStore,
  query: ViewerSessionLogQuery = {},
): BoundedPage {
  const page = store.sessionLog.listPage({
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
    ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
    ...(query.session === undefined ? {} : { session: query.session }),
  })
  return buildLatestPage({
    key: 'entries',
    items: page.entries,
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (entry) => encodeSessionCursor(entry.id),
    maxBytes: LIST_PAGE_MAX_BYTES,
  })
}

export function buildReviewsPage(
  store: HarnessStore,
  query: ViewerReviewListQuery = {},
): BoundedPage {
  const page = store.reviews.listPage({
    ...(query.taskId === undefined ? {} : { taskId: query.taskId }),
    ...(query.phase === undefined ? {} : { phase: query.phase }),
    ...(query.limit === undefined ? {} : { limit: query.limit }),
    ...(query.cursor === undefined ? {} : { cursor: query.cursor }),
  })
  return buildBoundedPage({
    key: 'reviews',
    items: page.reviews,
    total: page.total,
    hasMore: page.hasMore,
    cursorOf: (review) => encodeReviewCursor(review.id),
    maxBytes: LIST_PAGE_MAX_BYTES,
  })
}

export function buildReviewDetail(store: HarnessStore, ref: string): ReviewDetail {
  return store.reviews.detail(ref)
}

export function buildDoctorPayload(store: HarnessStore): DoctorReport {
  return projectDoctor(store)
}

export function buildDoctorHealPayload(store: HarnessStore): ProjectHealReport {
  return healProject(store)
}
