import { type McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js'
import { ErrorCode, McpError, type ReadResourceResult } from '@modelcontextprotocol/sdk/types.js'
import { resumeSession } from '../application/sessions.js'
import { HarnessError } from '../errors.js'
import { buildAttention } from '../repositories/attention.js'
import { encodeDecisionCursor } from '../repositories/decisions.js'
import { projectDoctor } from '../repositories/diagnostics.js'
import { encodeFactPageCursor } from '../repositories/facts.js'
import { encodeReviewCursor, REVIEW_LIST_MAX_LIMIT } from '../repositories/reviews.js'
import { encodeSessionCursor } from '../repositories/session-log.js'
import { encodeSessionMetaCursor } from '../repositories/sessions.js'
import { encodeTaskCursor, TASK_LIST_MAX_LIMIT } from '../repositories/tasks.js'
import { buildOverview, type HarnessStore } from '../store.js'
import {
  buildBoundedPage,
  buildLatestPage,
  LIST_PAGE_MAX_BYTES,
  previewTaskFields,
} from './response.js'

export function registerHarnessResources(server: McpServer, store: HarnessStore): void {
  server.registerResource(
    'overview',
    'harness://overview',
    {
      title: 'Harness overview',
      description: 'The full overview snapshot (same payload as the overview tool).',
      mimeType: 'application/json',
    },
    (uri) => asResource(uri.toString(), 'application/json', buildOverview(store)),
  )

  server.registerResource(
    'doctor',
    'harness://doctor',
    {
      title: 'Project doctor',
      description:
        'Read-only diagnostics snapshot (same payload as project_doctor): fixed check catalog with status, counts, bounded examples and actionable codes; never includes raw fact/decision/review/spec/handoff bodies and never writes.',
      mimeType: 'application/json',
    },
    (uri) => asResource(uri.toString(), 'application/json', projectDoctor(store)),
  )

  server.registerResource(
    'tasks',
    'harness://tasks',
    {
      title: 'Task board',
      description:
        'Bounded active task page (default 20, no spec bodies): id, title, status, blockedReason, archivedAt, timestamps (empty `spec`), total, nextCursor and truncated. Archived tasks and full specs remain addressable by id.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.tasks.listPage()
      let fieldTruncated = false
      const items = page.tasks.map((task) => {
        const preview = previewTaskFields(task)
        if (preview.truncated) fieldTruncated = true
        return preview.task
      })
      return asResource(
        uri.toString(),
        'application/json',
        buildBoundedPage({
          key: 'tasks',
          items,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (task) => encodeTaskCursor(task.id),
          maxBytes: LIST_PAGE_MAX_BYTES,
          fieldTruncated,
        }),
      )
    },
  )

  server.registerResource(
    'task',
    new ResourceTemplate('harness://tasks/{id}', {
      list: () => ({
        resources: store.tasks.listPage({ limit: TASK_LIST_MAX_LIMIT }).tasks.map((task) => ({
          uri: `harness://tasks/${task.id}`,
          name: task.title,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'Task',
      description:
        'One task in full (active or archived): fields, spec, archivedAt, both dependency directions, review/readiness summaries, claim and attention items aligned with doctor diagnostics and session_resume.',
      mimeType: 'application/json',
    },
    (uri) => {
      const match = /harness:\/\/tasks\/(.+)$/.exec(uri.toString())
      if (match === null) {
        throw new McpError(ErrorCode.InvalidRequest, `malformed task uri: ${uri.toString()}`)
      }
      const id = decodeURIComponent(match[1] ?? '')
      try {
        return asResource(uri.toString(), 'application/json', {
          ...store.tasks.detail(id),
          criteria: store.criteria.listForTask(id),
          criteriaHash: store.criteria.hashForTask(id),
          review: store.reviews.summaryForTask(id),
          readiness: store.readiness.assess(id),
          claim: store.claims.summary(id),
          attention: buildAttention(store, { taskId: id }),
        })
      } catch (error) {
        throw wrapError(error)
      }
    },
  )

  server.registerResource(
    'resume',
    'harness://resume',
    {
      title: 'Session resume',
      description:
        'Bounded single-read resume payload (same as session_resume with default arguments): selected active/interrupted session or active task, project identity, handoff previews, next/blockers, recent changes, relevant refs, attention items, remaining checks/review obligations and unknown drift; default ceiling 6000 UTF-8 bytes with detail handles.',
      mimeType: 'application/json',
    },
    (uri) => asResource(uri.toString(), 'application/json', resumeSession(store, {})),
  )

  server.registerResource(
    'sessions',
    'harness://sessions',
    {
      title: 'Sessions',
      description:
        'Bounded durable-session page, newest first: id, name, taskId, effective state (active, interrupted, closed), safe workspace/branch/head/worktree labels, timestamps, metadata and detail handle; total, nextCursor and truncated. Use session_list for filters and older pages.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.sessions.listPage()
      return asResource(
        uri.toString(),
        'application/json',
        buildBoundedPage({
          key: 'sessions',
          items: page.sessions.map((session) => ({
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
          })),
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (session) => encodeSessionMetaCursor(session as never),
          maxBytes: LIST_PAGE_MAX_BYTES,
        }),
      )
    },
  )

  server.registerResource(
    'session',
    new ResourceTemplate('harness://sessions/{id}', {
      list: () => ({
        resources: store.sessions
          .listAll()
          .slice(0, 100)
          .map((session) => ({
            uri: `harness://sessions/${session.id}`,
            name: session.name,
            mimeType: 'application/json',
          })),
      }),
    }),
    {
      title: 'Session detail',
      description:
        'One durable session in full: effective state, timestamps, labels, client metadata, checkpoint history and evidence refs.',
      mimeType: 'application/json',
    },
    (uri, variables) => {
      const id = String(variables.id ?? '')
      try {
        return asResource(uri.toString(), 'application/json', store.sessions.get(id))
      } catch (error) {
        throw wrapError(error)
      }
    },
  )

  server.registerResource(
    'handoff',
    'harness://handoff',
    {
      title: 'Current handoff',
      description: 'The authoritative cross-session handoff sections (full bodies).',
      mimeType: 'application/json',
    },
    (uri) => asResource(uri.toString(), 'application/json', store.handoff.get()),
  )

  server.registerResource(
    'decisions',
    'harness://decisions',
    {
      title: 'Decisions',
      description:
        'Bounded current decisions page, newest first (default 20, no bodies — use decision_get for full text): ref, title, category, taskId, supersedes, createdAt, bodyChars, total, nextCursor and truncated. Decisions superseded by a current successor are excluded; use harness://decisions/history or decision_list includeSuperseded for history.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.decisions.listPage()
      return asResource(
        uri.toString(),
        'application/json',
        buildBoundedPage({
          key: 'decisions',
          items: page.decisions,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (decision) => encodeDecisionCursor(decision.ref),
          maxBytes: LIST_PAGE_MAX_BYTES,
        }),
      )
    },
  )

  server.registerResource(
    'decisions-history',
    'harness://decisions/history',
    {
      title: 'Decision history',
      description:
        'Bounded decision history page including decisions superseded by a current successor, newest first (default 20, no bodies): ref, title, category, taskId, supersedes, createdAt, bodyChars, total, nextCursor and truncated. Continue through decision_list with includeSuperseded: true.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.decisions.listPage({ includeSuperseded: true })
      return asResource(
        uri.toString(),
        'application/json',
        buildBoundedPage({
          key: 'decisions',
          items: page.decisions,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (decision) => encodeDecisionCursor(decision.ref),
          maxBytes: LIST_PAGE_MAX_BYTES,
        }),
      )
    },
  )

  server.registerResource(
    'facts',
    'harness://facts',
    {
      title: 'Knowledge facts',
      description:
        'Bounded current knowledge page, newest first (default 20, body previews only — use fact_get for full bodies): facts superseded by a currently valid successor and expired/future facts are hidden by default; stale, disputed and conflicting facts stay visible with distinct markers and `conflictsWith` refs; use fact_search includeHistory or fact_history for expired/superseded history; with total, nextCursor and truncated.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.facts.listBoardPage()
      return asResource(
        uri.toString(),
        'application/json',
        buildBoundedPage({
          key: 'facts',
          items: page.facts,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (fact) => encodeFactPageCursor(fact.ref),
          maxBytes: LIST_PAGE_MAX_BYTES,
          fieldTruncated: page.facts.some((fact) => fact.bodyTruncated),
        }),
      )
    },
  )

  server.registerResource(
    'fact',
    new ResourceTemplate('harness://facts/{ref}', {
      list: () => ({
        resources: store.facts.listBoardPage({ limit: 200 }).facts.map((fact) => ({
          uri: `harness://facts/${fact.ref}`,
          name: fact.title,
          mimeType: 'application/json',
        })),
      }),
    }),
    {
      title: 'Fact',
      description:
        'One knowledge fact in full: fields, lifecycle/conflict markers, typed links, append-only event history and confirmation history.',
      mimeType: 'application/json',
    },
    (uri, variables) => {
      const ref = String(variables.ref ?? '')
      try {
        return asResource(uri.toString(), 'application/json', store.facts.detail(ref))
      } catch (error) {
        throw wrapError(error)
      }
    },
  )

  server.registerResource(
    'session-log',
    'harness://session-log',
    {
      title: 'Session log',
      description:
        'Bounded session log page: newest entries in chronological order (default 20, total, nextCursor, truncated). This resource has no cursor input; pass nextCursor to session_log_list with `cursor` to page older entries.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.sessionLog.listPage()
      return asResource(
        uri.toString(),
        'application/json',
        buildLatestPage({
          key: 'entries',
          items: page.entries,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (entry) => encodeSessionCursor(entry.id),
          maxBytes: LIST_PAGE_MAX_BYTES,
        }),
      )
    },
  )

  server.registerResource(
    'reviews',
    'harness://reviews',
    {
      title: 'Code reviews',
      description:
        'Bounded review-row page, newest first (default 20): ref, task, cycle, round, phase, risk, verdict, head, total, nextCursor and truncated. Full evidence stays in harness://reviews/{ref} and review_get.',
      mimeType: 'application/json',
    },
    (uri) => {
      const page = store.reviews.listPage()
      return asResource(
        uri.toString(),
        'application/json',
        buildBoundedPage({
          key: 'reviews',
          items: page.reviews,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (review) => encodeReviewCursor(review.id),
          maxBytes: LIST_PAGE_MAX_BYTES,
        }),
      )
    },
  )

  server.registerResource(
    'review',
    new ResourceTemplate('harness://reviews/{ref}', {
      list: () => ({
        resources: store.reviews
          .listPage({ limit: REVIEW_LIST_MAX_LIMIT })
          .reviews.map((review) => ({
            uri: `harness://reviews/${review.ref}`,
            name: `${review.ref} — ${review.taskId}`,
            mimeType: 'application/json',
          })),
      }),
    }),
    {
      title: 'Code review',
      description:
        'One review in full: task summary (active, archived or historical tombstone-only), findings with refutations, checks, coverage and the completion gate.',
      mimeType: 'application/json',
    },
    (uri, variables) => {
      const ref = String(variables.ref ?? '')
      try {
        return asResource(uri.toString(), 'application/json', store.reviews.detail(ref))
      } catch (error) {
        throw wrapError(error)
      }
    },
  )

  server.registerResource(
    'plan',
    'harness://plan',
    {
      title: 'Plan (markdown)',
      description: 'The whole plan exported as one markdown document.',
      mimeType: 'text/markdown',
    },
    (uri) => ({
      contents: [{ uri: uri.toString(), mimeType: 'text/markdown', text: store.plan.export() }],
    }),
  )
}

function asResource(uri: string, mimeType: string, value: unknown): ReadResourceResult {
  return { contents: [{ uri, mimeType, text: JSON.stringify(value, null, 2) }] }
}

function wrapError(error: unknown): unknown {
  if (error instanceof HarnessError) {
    return new McpError(ErrorCode.InvalidRequest, `${error.code}: ${error.message}`)
  }
  return error
}
