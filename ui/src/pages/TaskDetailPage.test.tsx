import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { TaskContext, ViewerTaskDetail } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import { createFetch, renderPage, tokenFromCall } from './corePagesSupport'
import TaskDetailPage from './TaskDetailPage'

const detailFixture: ViewerTaskDetail = {
  task: {
    id: 'T48',
    title: 'Implement core pages',
    status: 'in-progress',
    blockedReason: null,
    spec: '# Spec\n\nRender **safe** markdown.',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-24T11:00:00Z',
    archivedAt: null,
  },
  dependsOn: ['T47'],
  dependents: ['T49'],
  criteria: [
    { ref: 'AC1', text: 'Overview shows data' },
    { ref: 'AC2', text: 'Tasks paging works' },
  ],
  criteriaHash: 'criteria-hash',
  review: {
    ref: 'CR48',
    taskId: 'T48',
    cycle: 1,
    round: 2,
    phase: 'fixing',
    risk: 'medium',
    verdict: null,
    openFindings: 2,
    canComplete: false,
  },
  readiness: {
    record: {
      taskId: 'T48',
      revision: 3,
      goal: 'Ship workflow pages',
      acceptance: 'Pages render from API data',
      criteria: ['AC1', 'AC2'],
      criteriaHash: 'criteria-hash',
      requirementsHash: null,
      serves: ['R1', 'D2'],
      outOfScope: ['No git commits'],
      commands: ['pnpm test'],
      specHash: 'spec-hash',
      createdAt: '2026-12-24T09:00:00Z',
    },
    blockers: [{ code: 'readiness-stale', message: 'Readiness drill is stale' }],
    canStart: false,
  },
  claim: {
    taskId: 'T48',
    owner: 'worker-a',
    state: 'active',
    expiresAt: '2026-12-24T13:00:00Z',
    expired: false,
    active: true,
    invalidatedReason: null,
  },
  attention: {
    counts: {
      expiredClaims: 0,
      knowledgeConflicts: 1,
      staleHandoffs: 0,
      missingChecks: 1,
      reviewBlockers: 1,
      readinessGaps: 1,
      total: 4,
    },
    truncated: false,
    items: [
      {
        code: 'review-blocker',
        action: 'Resolve findings',
        detail: 'Two findings open',
        taskId: 'T48',
        status: 'open',
        message: 'Review has blockers',
      },
    ],
  },
}

const contextFixture: TaskContext = {
  taskId: 'T48',
  task: { id: 'T48', title: 'Implement core pages', status: 'in-progress' },
  budget: 4000,
  totals: { fact: 1, decision: 1, task: 1, plan: 1, review: 1 },
  items: [
    {
      kind: 'task',
      id: 'T47',
      ref: 'T47',
      title: 'Shared components',
      preview: 'StatusBadge, RefBadge',
      reason: 'dependency',
      reasons: ['dependency'],
      detail: 'Depends on shared components',
    },
    {
      kind: 'decision',
      id: 'D2',
      ref: 'D2',
      title: 'Use Mantine',
      preview: 'Decision preview',
      reason: 'direct-link',
      reasons: ['direct-link', 'search-match'],
      detail: 'Decision detail',
    },
    {
      kind: 'fact',
      id: 'F1',
      ref: 'F1',
      title: 'Stale fact',
      preview: 'Fact preview',
      reason: 'component-match',
      reasons: ['component-match'],
      detail: 'Fact detail',
      stale: true,
      needsVerification: true,
      status: 'stale',
      conflictsWith: ['F2'],
    },
    {
      kind: 'plan',
      id: 'scope',
      ref: 'scope',
      title: 'Plan scope',
      preview: 'Scope preview',
      reason: 'readiness-serves',
      reasons: ['readiness-serves'],
      detail: 'Plan detail',
    },
    {
      kind: 'review',
      id: 'CR47',
      ref: 'CR47',
      title: 'Component review',
      preview: 'Review preview',
      reason: 'task-link',
      reasons: ['task-link'],
      detail: 'Review detail',
    },
  ],
  truncated: true,
  omitted: 2,
}

const minimalDetail: ViewerTaskDetail = {
  task: {
    id: 'T10',
    title: 'Minimal task',
    status: 'todo',
    blockedReason: null,
    spec: '',
    createdAt: '2026-12-20T08:00:00Z',
    updatedAt: '2026-12-20T08:00:00Z',
    archivedAt: null,
  },
  dependsOn: [],
  dependents: [],
  criteria: [],
  criteriaHash: 'empty',
  review: null,
  readiness: { record: null, blockers: [], canStart: true },
  claim: null,
  attention: {
    counts: {
      expiredClaims: 0,
      knowledgeConflicts: 0,
      staleHandoffs: 0,
      missingChecks: 0,
      reviewBlockers: 0,
      readinessGaps: 0,
      total: 0,
    },
    truncated: false,
    items: [],
  },
}

const emptyContext: TaskContext = {
  taskId: 'T10',
  task: { id: 'T10', title: 'Minimal task', status: 'todo' },
  budget: 4000,
  totals: {},
  items: [],
  truncated: false,
  omitted: 0,
}

function detailHandler(url: string) {
  if (url === '/api/tasks/T48') return jsonResponse(detailFixture)
  if (url === '/api/tasks/T48/context') return jsonResponse(contextFixture)
  if (url === '/api/tasks/T10') return jsonResponse(minimalDetail)
  if (url === '/api/tasks/T10/context') return jsonResponse(emptyContext)
  return jsonResponse({ error: { code: 'not-found', message: 'Task not found' } }, 404, 'Not Found')
}

describe('TaskDetailPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/tasks/T48')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders task header, spec, dependencies, criteria, readiness, review, claim and attention', async () => {
    const { calls, fetchImpl } = createFetch(detailHandler)
    const { container } = renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'T48' } })

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Task detail' }),
    ).toBeInTheDocument()
    expect(
      await screen.findByRole('heading', { level: 3, name: 'Implement core pages' }),
    ).toBeInTheDocument()
    expect(container.querySelector('strong')?.textContent).toBe('safe')
    expect(screen.getByText('Created: 2026-12-20T08:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('Updated: 2026-12-24T11:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('Archived: —')).toBeInTheDocument()

    const dependencyLinks = screen.getAllByRole('link', { name: 'T47' })
    expect(dependencyLinks.length).toBeGreaterThan(0)
    expect(dependencyLinks[0]).toHaveAttribute('href', '/tasks/T47')
    expect(screen.getByRole('link', { name: 'T49' })).toHaveAttribute('href', '/tasks/T49')

    expect(screen.getByText('Overview shows data')).toBeInTheDocument()
    expect(screen.getByText('Tasks paging works')).toBeInTheDocument()

    expect(screen.getByText('Can start: no')).toBeInTheDocument()
    expect(screen.getByText(/Readiness drill is stale/)).toBeInTheDocument()
    expect(screen.getByText(/Ship workflow pages/)).toBeInTheDocument()
    expect(screen.getByText(/Pages render from API data/)).toBeInTheDocument()
    expect(screen.getByText('No git commits')).toBeInTheDocument()
    expect(screen.getByText('pnpm test')).toBeInTheDocument()
    expect(screen.getByText('Revision: 3 · Created: 2026-12-24T09:00:00Z')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'CR48' })).toHaveAttribute('href', '/reviews/CR48')
    expect(screen.getByText('Cycle: 1 · Round: 2')).toBeInTheDocument()
    expect(screen.getByText('Verdict: none')).toBeInTheDocument()
    expect(screen.getByText('Open findings: 2')).toBeInTheDocument()
    expect(screen.getByText('Can complete: no')).toBeInTheDocument()

    expect(screen.getByText('Owner: worker-a')).toBeInTheDocument()
    expect(screen.getByText('State: active')).toBeInTheDocument()
    expect(screen.getByText('Active: yes')).toBeInTheDocument()
    expect(screen.getByText('Expired: no')).toBeInTheDocument()
    expect(screen.getByText('Expires at: 2026-12-24T13:00:00Z')).toBeInTheDocument()

    expect(screen.getByText('Total attention items: 4')).toBeInTheDocument()
    expect(screen.getByText('review-blocker')).toBeInTheDocument()
    expect(screen.getByText('Review has blockers')).toBeInTheDocument()
    expect(screen.getByText('Action: Resolve findings')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'T48' })).toHaveAttribute('href', '/tasks/T48')

    const detailCall = calls.find((call) => call.url === '/api/tasks/T48')
    const contextCall = calls.find((call) => call.url === '/api/tasks/T48/context')
    expect(tokenFromCall(detailCall)).toBe('tok')
    expect(tokenFromCall(contextCall)).toBe('tok')

    fireEvent.click(dependencyLinks[0] as HTMLElement)
    expect(window.location.pathname).toBe('/tasks/T47')
  })

  it('renders the bounded context panel with links, flags and truncation', async () => {
    const { fetchImpl } = createFetch(detailHandler)
    renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'T48' } })

    expect(await screen.findByText('Budget: 4000')).toBeInTheDocument()
    expect(screen.getByText(/Totals: fact=1/)).toBeInTheDocument()
    expect(screen.getByText(/2 item\(s\) omitted/)).toBeInTheDocument()
    expect(screen.getByText('Shared components')).toBeInTheDocument()
    expect(screen.getByText('StatusBadge, RefBadge')).toBeInTheDocument()
    expect(
      screen.getByText(/Reason: direct-link \(direct-link, search-match\)/),
    ).toBeInTheDocument()
    expect(screen.getByText('Detail: Decision detail')).toBeInTheDocument()
    expect(screen.getByText('needs verification')).toBeInTheDocument()
    expect(screen.getByText('Conflicts with: F2')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'D2' })).toHaveAttribute('href', '/decisions/D2')
    expect(screen.getByRole('link', { name: 'F1' })).toHaveAttribute('href', '/facts/F1')
    expect(screen.getByRole('link', { name: 'CR47' })).toHaveAttribute('href', '/reviews/CR47')
    expect(screen.getByRole('link', { name: 'scope' })).toHaveAttribute('href', '/plan')
  })

  it('shows loading states while detail and context resolve', async () => {
    const detailDeferred = deferred<Response>()
    const contextDeferred = deferred<Response>()
    const { fetchImpl } = createFetch((url) =>
      url === '/api/tasks/T48' ? detailDeferred.promise : contextDeferred.promise,
    )
    renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'T48' } })

    expect(screen.getByRole('status', { name: 'Loading task detail' })).toBeInTheDocument()

    detailDeferred.resolve(jsonResponse(detailFixture))
    expect(
      await screen.findByRole('heading', { level: 3, name: 'Implement core pages' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading task context' })).toBeInTheDocument()

    contextDeferred.resolve(jsonResponse(contextFixture))
    expect(await screen.findByText('Budget: 4000')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading task context' })).toBeNull()
  })

  it('renders empty section states for a task with no related data', async () => {
    const { fetchImpl } = createFetch(detailHandler)
    renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'T10' } })

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Minimal task' }),
    ).toBeInTheDocument()
    expect(screen.getByText('No spec provided.')).toBeInTheDocument()
    expect(screen.getByText('No dependencies.')).toBeInTheDocument()
    expect(screen.getByText('No dependents.')).toBeInTheDocument()
    expect(screen.getByText('No criteria')).toBeInTheDocument()
    expect(screen.getByText('Can start: yes')).toBeInTheDocument()
    expect(screen.getByText('No readiness blockers.')).toBeInTheDocument()
    expect(screen.getByText('No readiness drill recorded.')).toBeInTheDocument()
    expect(screen.getByText('No review yet.')).toBeInTheDocument()
    expect(screen.getByText('No claim recorded.')).toBeInTheDocument()
    expect(screen.getByText('No attention items.')).toBeInTheDocument()
    expect(await screen.findByText('Budget: 4000')).toBeInTheDocument()
    expect(screen.getByText('No context items.')).toBeInTheDocument()
  })

  it('shows a not-found state with a link back for an unknown task id', async () => {
    const { fetchImpl } = createFetch(detailHandler)
    renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'missing' } })

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Task detail' }),
    ).toBeInTheDocument()
    expect(await screen.findByText('Task not found')).toBeInTheDocument()
    expect(screen.getByText(/No task with id "missing"/)).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()

    const backLink = screen.getByRole('link', { name: 'Back to tasks' })
    expect(backLink).toHaveAttribute('href', '/tasks')
    fireEvent.click(backLink)
    expect(window.location.pathname).toBe('/tasks')
  })

  it('shows an error banner and retries a failed task request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/tasks/T48') {
        if (fail) {
          return jsonResponse(
            { error: { code: 'task-failed', message: 'task failed' } },
            500,
            'Server Error',
          )
        }
        return jsonResponse(detailFixture)
      }
      return jsonResponse(contextFixture)
    })
    renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'T48' } })

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load task')).toBeInTheDocument()
    expect(screen.getByText('task failed')).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Implement core pages' }),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/tasks/T48')).toHaveLength(2)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows an error banner and retries a failed context request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/tasks/T48/context') {
        if (fail) {
          return jsonResponse(
            { error: { code: 'context-failed', message: 'context failed' } },
            500,
            'Server Error',
          )
        }
        return jsonResponse(contextFixture)
      }
      return jsonResponse(detailFixture)
    })
    renderPage(<TaskDetailPage />, fetchImpl, { params: { id: 'T48' } })

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Implement core pages' }),
    ).toBeInTheDocument()
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load task context')).toBeInTheDocument()
    expect(screen.getByText('context failed')).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Budget: 4000')).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/tasks/T48/context')).toHaveLength(2)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
