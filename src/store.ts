import type { DatabaseSync } from 'node:sqlite'
import { ReviewOperations } from './application/reviews.js'
import {
  type GateMode,
  type ReadinessGateMode,
  type ReviewGateMode,
  SERVER_VERSION,
} from './config.js'
import { currentSchemaVersion } from './db/migrations.js'
import { enforceBudget, OVERVIEW_MAX_BYTES, SEARCH_MAX_BYTES } from './mcp/response.js'
import type { ProfileName } from './profiles.js'
import { type ClaimClock, TaskClaimsRepository } from './repositories/claims.js'
import { CriteriaRepository, RequirementsRepository } from './repositories/criteria.js'
import { type Decision, DecisionsRepository } from './repositories/decisions.js'
import {
  type FactHealthCounts,
  type FactSearchHit,
  type FactSummary,
  FactsRepository,
} from './repositories/facts.js'
import { GraphRepository } from './repositories/graph.js'
import { type HandoffPreview, HandoffRepository } from './repositories/handoff.js'
import { PlanRepository, type PlanSectionSummary } from './repositories/plan.js'
import { getProjectIdentity } from './repositories/project.js'
import { type ReadinessHealth, ReadinessRepository } from './repositories/readiness.js'
import type { ReviewOverview } from './repositories/reviews.js'
import { type SessionLogEntry, SessionLogRepository } from './repositories/session-log.js'
import { SessionsRepository } from './repositories/sessions.js'
import {
  type NextReport,
  type Task,
  type TaskListItem,
  type TaskStatus,
  TasksRepository,
} from './repositories/tasks.js'
import {
  assertString,
  hasSearchableTerms,
  MAX_SEARCH_QUERY_LENGTH,
  searchTerms,
  truncate,
} from './util.js'

export type HarnessStore = {
  db: DatabaseSync
  clock: ClaimClock
  claims: TaskClaimsRepository
  tasks: TasksRepository
  requirements: RequirementsRepository
  criteria: CriteriaRepository
  decisions: DecisionsRepository
  sessionLog: SessionLogRepository
  sessions: SessionsRepository
  handoff: HandoffRepository
  plan: PlanRepository
  facts: FactsRepository
  graph: GraphRepository
  reviews: ReviewOperations
  reviewGate: ReviewGateMode
  readiness: ReadinessRepository
  readinessGate: ReadinessGateMode
  profile: ProfileName
}

export function createHarnessStore(
  db: DatabaseSync,
  options: {
    reviewGate?: ReviewGateMode
    readinessGate?: ReadinessGateMode
    profile?: ProfileName
    runtimeId?: string
    clock?: () => Date
  } = {},
): HarnessStore {
  const graph = new GraphRepository(db)
  const clock: ClaimClock = options.clock ?? (() => new Date())
  const reviewGate = options.reviewGate ?? 'enforce'
  const readinessGate = options.readinessGate ?? 'warn'
  return {
    db,
    clock,
    claims: new TaskClaimsRepository(db, clock),
    tasks: new TasksRepository(db, clock),
    requirements: new RequirementsRepository(db),
    criteria: new CriteriaRepository(db),
    decisions: new DecisionsRepository(db),
    sessionLog: new SessionLogRepository(db, clock),
    sessions: new SessionsRepository(db, options.runtimeId, clock),
    handoff: new HandoffRepository(db, clock),
    plan: new PlanRepository(db),
    graph,
    facts: new FactsRepository(db, graph),
    reviews: new ReviewOperations(db, reviewGate, readinessGate, clock),
    reviewGate,
    readiness: new ReadinessRepository(db, readinessGate, clock),
    readinessGate,
    profile: options.profile ?? 'all',
  }
}

export type Overview = {
  project: { id: string; name: string }
  profile: ProfileName
  versions: { server: string; schema: number }
  gates: { review: ReviewGateMode; readiness: ReadinessGateMode }
  archive: ReturnType<TasksRepository['historyStats']>
  tasks: {
    total: number
    byStatus: Record<TaskStatus, number>
    inProgress: TaskListItem[]
    blocked: TaskListItem[]
    next: NextReport
  }
  handoff: HandoffPreview
  recentDecisions: Pick<Decision, 'ref' | 'title'>[]
  recentSessionLog: SessionLogEntry[]
  sessions: {
    counts: { active: number; interrupted: number; closed: number }
    active: {
      id: string
      name: string
      taskId: string | null
      state: string
      workspace: string | null
      branch: string | null
      head: string | null
      worktree: string | null
      startedAt: string
      checkpointedAt: string | null
      detail: string
    }[]
    interrupted: {
      id: string
      name: string
      taskId: string | null
      state: string
      workspace: string | null
      branch: string | null
      head: string | null
      worktree: string | null
      startedAt: string
      checkpointedAt: string | null
      detail: string
    }[]
    truncated: boolean
  }
  plan: { sections: number; updatedAt: string | null }
  facts: FactSummary & { health: FactHealthCounts }
  reviews: ReviewOverview
  readiness: ReadinessHealth & { gate: GateMode }
  truncated: boolean
}

const OVERVIEW_LIST_LIMIT = 10
const OVERVIEW_HANDOFF_PREVIEW_CHARS = 120

export function buildOverview(store: HarnessStore): Overview {
  const byStatus = store.tasks.statusCounts()
  const total = Object.values(byStatus).reduce((sum, count) => sum + count, 0)
  const inProgress = store.tasks.listSummariesByStatus('in-progress', OVERVIEW_LIST_LIMIT)
  const blocked = store.tasks.listSummariesByStatus('blocked', OVERVIEW_LIST_LIMIT)
  const nextAll = store.tasks.next({
    readyLimit: OVERVIEW_LIST_LIMIT,
    unmetLimit: OVERVIEW_LIST_LIMIT,
  })
  const readyTotal = nextAll.readyTotal ?? nextAll.ready.length
  const next: NextReport = {
    ...nextAll,
    readyTotal,
    truncated: nextAll.truncated === true,
  }
  const handoff = store.handoff.preview(OVERVIEW_HANDOFF_PREVIEW_CHARS)
  const plan = store.plan.summary()
  const project = getProjectIdentity(store.db)
  const allSessions = store.sessions.listAll()
  const activeSessions = allSessions.filter((session) => session.state === 'active')
  const interruptedSessions = allSessions.filter((session) => session.state === 'interrupted')
  const closedSessions = allSessions.filter((session) => session.state === 'closed')
  const compactSession = (session: (typeof allSessions)[number]) => ({
    id: session.id,
    name: session.name,
    taskId: session.taskId,
    state: session.state,
    workspace: session.workspace,
    branch: session.branch,
    head: session.head,
    worktree: session.worktree,
    startedAt: session.startedAt,
    checkpointedAt: session.checkpointedAt,
    detail: session.detail,
  })
  const activeSessionView = activeSessions.slice(0, 5).map(compactSession)
  const interruptedSessionView = interruptedSessions.slice(0, 5).map(compactSession)
  const overview: Overview = {
    project: { id: project.id, name: project.name },
    profile: store.profile,
    versions: { server: SERVER_VERSION, schema: currentSchemaVersion() },
    gates: { review: store.reviewGate, readiness: store.readinessGate },
    archive: store.tasks.historyStats(),
    tasks: {
      total,
      byStatus,
      inProgress,
      blocked,
      next,
    },
    handoff,
    recentDecisions: store.decisions
      .listPage({ limit: 3 })
      .decisions.map((decision) => ({ ref: decision.ref, title: decision.title })),
    recentSessionLog: store.sessionLog.list({ limit: 3 }),
    sessions: {
      counts: {
        active: activeSessions.length,
        interrupted: interruptedSessions.length,
        closed: closedSessions.length,
      },
      active: activeSessionView,
      interrupted: interruptedSessionView,
      truncated:
        activeSessions.length > activeSessionView.length ||
        interruptedSessions.length > interruptedSessionView.length,
    },
    plan,
    facts: { ...store.facts.summary(), health: store.facts.healthCounts() },
    reviews: store.reviews.summary(),
    readiness: { ...store.readiness.health(), gate: store.readinessGate },
    truncated:
      handoff.truncated ||
      byStatus['in-progress'] > inProgress.length ||
      byStatus.blocked > blocked.length ||
      next.truncated === true ||
      next.blockedOn?.truncated === true ||
      activeSessions.length > activeSessionView.length ||
      interruptedSessions.length > interruptedSessionView.length,
  }
  return enforceBudget(overview, OVERVIEW_MAX_BYTES, {
    arrays: [
      ['recentDecisions'],
      ['recentSessionLog'],
      ['sessions', 'interrupted'],
      ['sessions', 'active'],
      ['facts', 'recent'],
      ['tasks', 'next', 'ready'],
      ['tasks', 'inProgress'],
      ['tasks', 'blocked'],
      ['handoff', 'sections'],
    ],
    allowStringTrim: true,
  })
}

export type SearchResults = {
  query: string
  tasks: Pick<Task, 'id' | 'title' | 'status'>[]
  decisions: Pick<Decision, 'ref' | 'title' | 'category'>[]
  plan: { id: string; title: string; snippet: string }[]
  facts: FactSearchHit[]
  totals: { tasks: number; decisions: number; plan: number; facts: number }
  truncated: boolean
}

export const SEARCH_DEFAULT_LIMIT = 10

export function searchAll(
  store: HarnessStore,
  rawQuery: string,
  limit = SEARCH_DEFAULT_LIMIT,
): SearchResults {
  const query = assertString(rawQuery, 'query', MAX_SEARCH_QUERY_LENGTH)
  const terms = searchTerms(query)
  const matches = (text: string) => {
    const lowered = text.toLowerCase()
    return terms.every((term) => lowered.includes(term))
  }
  const taskMatches = store.tasks.list().filter((task) => matches(`${task.title} ${task.spec}`))
  const tasks = taskMatches
    .slice(0, limit)
    .map((task) => ({ id: task.id, title: task.title, status: task.status }))
  const decisionMatches = store.decisions.search(query)
  const decisions = decisionMatches
    .slice(0, limit)
    .map((decision) => ({ ref: decision.ref, title: decision.title, category: decision.category }))
  const planMatches = store.plan
    .list()
    .map((section: PlanSectionSummary) => ({
      summary: section,
      content: store.plan.get(section.id).content,
    }))
    .filter(({ summary, content }) => matches(`${summary.title} ${content}`))
  const plan = planMatches.slice(0, limit).map(({ summary, content }) => ({
    id: summary.id,
    title: summary.title,
    snippet: snippet(content, terms),
  }))
  const factsPage = hasSearchableTerms(query)
    ? store.facts.searchPage({ query, limit })
    : { facts: [], total: 0 }
  const facts = factsPage.facts
  const totals = {
    tasks: taskMatches.length,
    decisions: decisionMatches.length,
    plan: planMatches.length,
    facts: factsPage.total,
  }
  const result: SearchResults = {
    query,
    tasks,
    decisions,
    plan,
    facts,
    totals,
    truncated:
      totals.tasks > tasks.length ||
      totals.decisions > decisions.length ||
      totals.plan > plan.length ||
      totals.facts > facts.length,
  }
  return enforceBudget(result, SEARCH_MAX_BYTES, {
    arrays: [{ path: ['facts'], min: 1 }, ['plan'], ['decisions'], ['tasks']],
    allowStringTrim: true,
  })
}

function snippet(content: string, terms: readonly string[]): string {
  const normalized = content.replace(/\s+/g, ' ').trim()
  const lowered = normalized.toLowerCase()
  const firstIndexOf = terms
    .map((term) => lowered.indexOf(term.replace(/\s+/g, ' ')))
    .filter((index) => index >= 0)
    .reduce((min, index) => Math.min(min, index), Number.MAX_SAFE_INTEGER)
  if (firstIndexOf === Number.MAX_SAFE_INTEGER) return truncate(normalized, 80)
  return truncate(normalized.slice(firstIndexOf), 80)
}
