import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { ViewerFetch } from '../api/client'
import { captureViewerToken, getViewerToken, setViewerToken } from '../api/token'
import type { ViewerHealth } from '../api/types'
import { jsonResponse, renderWithMantine } from '../test/render'
import { App } from './App'
import { NAV_ROUTES } from './routes'

const healthFixture: ViewerHealth = {
  ok: true,
  serverVersion: '0.3.0',
  schemaVersion: 21,
  dbName: 'harness.db',
  project: { id: 'project-123', name: 'Demo Project' },
  readOnly: true,
}

const emptyOverviewFixture = {
  project: { id: 'project-123', name: 'Demo Project' },
  profile: 'default',
  versions: { server: '0.3.0', schema: 21 },
  gates: { review: 'enforce', readiness: 'warn' },
  archive: { archived: 0, tombstones: 0, anomalies: { count: 0, samples: [] } },
  tasks: {
    total: 0,
    byStatus: { todo: 0, 'in-progress': 0, blocked: 0, done: 0, cancelled: 0 },
    inProgress: [],
    blocked: [],
    next: { next: null, ready: [], blockedOn: null, readyTotal: 0, truncated: false },
  },
  handoff: { sections: [], updatedAt: null, truncated: false },
  recentDecisions: [],
  recentSessionLog: [],
  sessions: {
    counts: { active: 0, interrupted: 0, closed: 0 },
    active: [],
    interrupted: [],
    truncated: false,
  },
  plan: { sections: 0, updatedAt: null },
  facts: {
    total: 0,
    byKind: { gotcha: 0, 'api-fact': 0, insight: 0, note: 0 },
    recent: [],
    health: { orphanFacts: 0, duplicatePairs: 0, unusedEntities: 0, staleFacts: 0 },
  },
  reviews: {
    open: 0,
    verified: 0,
    escalated: 0,
    findingsOpen: 0,
    waivers: 0,
    doneWithoutReview: 0,
  },
  readiness: {
    inProgress: 0,
    missing: 0,
    stale: 0,
    samples: { missing: [], stale: [] },
    gate: 'warn',
  },
  truncated: false,
}

const resumeFixture = {
  operation: 'session_resume',
  project: { id: 'project-123', name: 'Demo Project' },
  session: null,
  task: null,
  truncated: false,
}

const taskDetailFixture = {
  task: {
    id: 'T47',
    title: 'Shell task',
    status: 'done',
    blockedReason: null,
    spec: 'Task spec',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-24T00:00:00Z',
    archivedAt: null,
  },
  dependsOn: [],
  dependents: [],
  criteria: [],
  criteriaHash: 'criteria-hash',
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

const taskContextFixture = {
  taskId: 'T47',
  task: { id: 'T47', title: 'Shell task' },
  budget: 4000,
  totals: {},
  items: [],
  truncated: false,
  omitted: 0,
}

const decisionFixture = {
  ref: 'D10',
  title: 'Demo decision',
  body: 'Decision body',
  category: null,
  taskId: null,
  supersedes: null,
  createdAt: '2026-12-20T00:00:00Z',
  supersededBy: [],
}

const factFixture = {
  fact: {
    ref: 'F10',
    kind: 'note',
    title: 'Demo fact',
    body: 'Fact body',
    origin: 'agent',
    confidence: 1,
    taskId: null,
    supersedes: null,
    validFrom: null,
    validTo: null,
    subject: null,
    attribute: null,
    value: null,
    environment: null,
    createdAt: '2026-12-20T00:00:00Z',
    stale: false,
    needsVerification: false,
    expired: false,
    future: false,
    superseded: false,
    disputed: false,
    qualified: false,
    conflict: false,
    conflictsWith: [],
    status: 'current',
  },
  links: [],
  confirmations: [],
  events: [],
  lastConfirmedAt: null,
}

const sessionDetailFixture = {
  id: 's-1',
  name: 'demo-session',
  taskId: null,
  workspace: null,
  branch: null,
  head: null,
  worktree: null,
  state: 'closed',
  storedState: 'closed',
  stateReason: null,
  interruptedAt: null,
  runtimeId: null,
  startedAt: '2026-12-20T00:00:00Z',
  checkpointedAt: null,
  closedAt: '2026-12-20T01:00:00Z',
  outcome: 'done',
  metadata: {},
  detail: 'Session detail',
  checkpoints: [],
  refs: [],
}

const reviewDetailFixture = {
  review: {
    ref: 'CR44',
    taskId: 'T47',
    cycle: 1,
    round: 1,
    phase: 'verified',
    risk: 'low',
    baseRef: 'main',
    baseSha: 'base-sha',
    headSha: 'head-sha',
    diffHash: 'diff-hash',
    changedPaths: [],
    oracle: 'oracle',
    reviewer: 'reviewer',
    reviewers: ['reviewer'],
    freshContext: true,
    summary: 'Verified',
    verdict: 'verified',
    decisionRef: null,
    taskSpecHash: null,
    taskSpecSnapshot: null,
    criteriaHash: null,
    requirementsHash: null,
    readinessRevision: null,
    linesChanged: 1,
    riskJustification: null,
    legacy: false,
    verificationOnly: false,
    revokedAt: null,
    revokedReason: null,
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-20T00:00:00Z',
    closedAt: '2026-12-20T00:00:00Z',
  },
  task: {
    id: 'T47',
    title: 'Shell task',
    status: 'done',
    archivedAt: null,
    kind: 'active',
    historical: false,
    archived: false,
    tombstone: false,
    tombstoneSource: null,
    tombstoneCreatedAt: null,
  },
  findings: [],
  checks: [],
  coverage: [],
  criteria: {
    structured: false,
    required: [],
    verified: [],
    unverified: [],
    exceptions: [],
    items: [],
    blockers: [],
    warnings: [],
  },
  requirements: {
    risk: 'low',
    lenses: [],
    freshContextRequired: false,
    reviewerCount: 1,
    checksRequired: false,
    selfReviewSummary: false,
    blockConfirmations: 1,
    requiresReadiness: false,
    requiresDecisionForExempt: false,
    missing: [],
  },
  reconciliation: {
    mode: 'warn',
    readinessRevision: null,
    promised: [],
    missingChecks: [],
    failedChecks: [],
    staleChecks: [],
    coverageFindingsGaps: [],
    decisionGaps: [],
    checkGaps: [],
    coverageGaps: [],
    blockers: [],
    warnings: [],
  },
  gate: { canComplete: true, blockers: [], warnings: [] },
}

const doctorFixture = {
  operation: 'project_doctor',
  readOnly: true,
  healthy: true,
  blockers: 0,
  warnings: 0,
  versions: { server: '0.3.0', schema: 21 },
  profile: 'default',
  policy: { reviewGate: 'enforce', readinessGate: 'warn' },
  project: { id: 'project-123', name: 'Demo Project' },
  catalog: ['effective-policy'],
  checks: [],
  drift: {},
}

function emptyPage(key: string): Response {
  return jsonResponse({ [key]: [], total: 0, nextCursor: null, truncated: false })
}

function routeFetch(url: string): Response {
  const parsed = new URL(url, 'http://localhost')
  const path = parsed.pathname
  if (path === '/api/health') return jsonResponse(healthFixture)
  if (path === '/api/overview') return jsonResponse(emptyOverviewFixture)
  if (path === '/api/resume') return jsonResponse(resumeFixture)
  if (path === '/api/tasks') return emptyPage('tasks')
  if (path === '/api/tasks/T47/context') return jsonResponse(taskContextFixture)
  if (path === '/api/tasks/T47') return jsonResponse(taskDetailFixture)
  if (path === '/api/handoff') return jsonResponse({ sections: [], updatedAt: null })
  if (path === '/api/plan') return jsonResponse({ sections: [] })
  if (path === '/api/plan/export') return jsonResponse('# Plan')
  if (path === '/api/decisions') return emptyPage('decisions')
  if (path === '/api/decisions/D10') return jsonResponse(decisionFixture)
  if (path === '/api/facts') return emptyPage('facts')
  if (path === '/api/facts/search') return emptyPage('facts')
  if (path === '/api/facts/F10') return jsonResponse(factFixture)
  if (path === '/api/sessions') return emptyPage('sessions')
  if (path === '/api/sessions/s-1') return jsonResponse(sessionDetailFixture)
  if (path === '/api/session-log') return emptyPage('entries')
  if (path === '/api/reviews') return emptyPage('reviews')
  if (path === '/api/reviews/CR44') return jsonResponse(reviewDetailFixture)
  if (path === '/api/requirements') return jsonResponse({ requirements: [] })
  if (path === '/api/doctor') return jsonResponse(doctorFixture)
  if (path === '/api/search') {
    return jsonResponse({
      query: parsed.searchParams.get('q') ?? '',
      tasks: [],
      decisions: [],
      plan: [],
      facts: [],
      totals: { tasks: 0, decisions: 0, plan: 0, facts: 0 },
      truncated: false,
    })
  }
  return jsonResponse(
    { error: { code: 'not-found', message: `Unknown route ${path}` } },
    404,
    'Not Found',
  )
}

function createFetch(handler: (url: string) => Response | Promise<Response> = routeFetch) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl: ViewerFetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    return handler(url)
  }
  return { calls, fetchImpl: fetchImpl as unknown as typeof fetch }
}

describe('App shell', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('bootstraps ?t= from the URL, strips it and sends X-Viewer-Token on API calls', async () => {
    window.history.replaceState(null, '', '/?t=secret-token&x=1')
    expect(captureViewerToken()).toBe('secret-token')
    expect(getViewerToken()).toBe('secret-token')
    expect(window.location.search).toBe('?x=1')

    const { calls, fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(await screen.findByText('ID: project-123')).toBeInTheDocument()
    const healthCall = calls.find((call) => call.url === '/api/health')
    expect(healthCall).toBeDefined()
    const headers = healthCall?.init.headers as Record<string, string>
    expect(headers['X-Viewer-Token']).toBe('secret-token')
    expect(window.location.search).not.toContain('t=')
    expect(window.location.search).not.toContain('secret-token')
  })

  it('shows an actionable message when opened without a token', () => {
    const { calls, fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(
      screen.getByText(/Open the viewer using the URL printed by the viewer CLI/),
    ).toBeInTheDocument()
    expect(calls).toHaveLength(0)
  })

  it.each([
    [401, 'unauthorized', /Reopen the viewer using the URL printed by the viewer CLI/],
    [403, 'forbidden', /loopback Host headers/],
  ])('shows actionable guidance when health returns %i', async (status, code, guidance) => {
    setViewerToken('tok')
    const { fetchImpl } = createFetch(() =>
      jsonResponse({ error: { code, message: `status ${status}` } }, status, 'Denied'),
    )
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(await screen.findByText('Viewer access denied')).toBeInTheDocument()
    expect(screen.getByText(guidance)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument()
  })

  it('shows project identity, DB basename and navigates every sidebar route', async () => {
    setViewerToken('tok')
    const { fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(await screen.findByText('ID: project-123')).toBeInTheDocument()
    expect(screen.getByText('DB: harness.db')).toBeInTheDocument()
    expect(document.querySelector('button[aria-label="Toggle navigation"]')).not.toBeNull()

    for (const route of NAV_ROUTES) {
      const link = screen.getByRole('link', { name: route.label })
      fireEvent.click(link)
      expect(
        await screen.findByRole('heading', { level: 2, name: route.label }),
      ).toBeInTheDocument()
      expect(screen.getByRole('link', { name: route.label })).toHaveAttribute(
        'aria-current',
        'page',
      )
    }
  })

  it.each([
    ['/tasks/T47', 'Task detail'],
    ['/decisions/D10', 'Decision detail'],
    ['/facts/F10', 'Fact detail'],
    ['/sessions/s-1', 'Session detail'],
    ['/reviews/CR44', 'Review detail'],
  ])('renders detail route %s inside the shell', async (path, heading) => {
    setViewerToken('tok')
    window.history.replaceState(null, '', path)
    const { fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(await screen.findByRole('heading', { level: 2, name: heading })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Overview' })).toBeInTheDocument()
  })

  it('re-runs the active health request on manual Refresh', async () => {
    setViewerToken('tok')
    const { calls, fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(await screen.findByText('ID: project-123')).toBeInTheDocument()
    const healthCalls = () => calls.filter((call) => call.url === '/api/health')
    expect(healthCalls()).toHaveLength(1)
    expect(screen.getByText(/Last updated:/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Refresh data' }))
    await waitFor(() => expect(healthCalls()).toHaveLength(2))
  })

  it('updates the URL and reloads the search query from the global search box', async () => {
    setViewerToken('tok')
    const { fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)
    await screen.findByText('ID: project-123')

    const input = screen.getByRole('textbox', { name: 'Global search' })
    fireEvent.change(input, { target: { value: 'session log' } })
    const form = input.closest('form')
    expect(form).not.toBeNull()
    if (form !== null) fireEvent.submit(form)

    expect(await screen.findByRole('heading', { level: 2, name: 'Search' })).toBeInTheDocument()
    expect(window.location.pathname).toBe('/search')
    expect(new URLSearchParams(window.location.search).get('q')).toBe('session log')
    expect(screen.getByRole('textbox', { name: 'Global search' })).toHaveValue('session log')
  })

  it('renders a not-found state with a way back for unknown routes', async () => {
    setViewerToken('tok')
    window.history.replaceState(null, '', '/unknown-route')
    const { fetchImpl } = createFetch()
    renderWithMantine(<App fetchImpl={fetchImpl} pollIntervalMs={0} />)

    expect(await screen.findByText('Page not found')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Back to overview' }))
    expect(await screen.findByRole('heading', { level: 2, name: 'Overview' })).toBeInTheDocument()
  })
})
