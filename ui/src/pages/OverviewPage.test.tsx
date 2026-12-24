import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { TaskListItem, TaskStatus, ViewerOverview, ViewerResume } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import { createFetch, renderPage, tokenFromCall } from './corePagesSupport'
import OverviewPage from './OverviewPage'

function makeTask(id: string, title: string, status: TaskStatus): TaskListItem {
  return {
    id,
    title,
    status,
    blockedReason: status === 'blocked' ? 'Waiting on T2' : null,
    spec: '',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-24T08:00:00Z',
    archivedAt: null,
  }
}

const overviewFixture: ViewerOverview = {
  project: { id: 'project-123', name: 'Demo Project' },
  profile: 'default',
  versions: { server: '0.3.0', schema: 21 },
  gates: { review: 'enforce', readiness: 'warn' },
  archive: { archived: 1, tombstones: 2, anomalies: { count: 0, samples: [] } },
  tasks: {
    total: 4,
    byStatus: { todo: 1, 'in-progress': 1, blocked: 1, done: 1, cancelled: 0 },
    inProgress: [makeTask('T2', 'Build pages', 'in-progress')],
    blocked: [makeTask('T3', 'Blocked work item', 'blocked')],
    next: {
      next: makeTask('T4', 'Write tests', 'todo'),
      ready: [makeTask('T4', 'Write tests', 'todo')],
      blockedOn: null,
      readyTotal: 1,
      truncated: false,
    },
  },
  handoff: {
    sections: [
      {
        name: 'last-completed',
        body: 'Handoff body text',
        bodyChars: 17,
        bodyTruncated: false,
        length: 17,
        limit: 4000,
        updatedAt: '2026-12-24T10:00:00Z',
        scope: 'global',
        scopeId: 'global',
        revision: 3,
      },
    ],
    updatedAt: '2026-12-24T10:00:00Z',
    truncated: false,
  },
  recentDecisions: [{ ref: 'D1', title: 'Use Mantine' }],
  recentSessionLog: [
    {
      id: 1,
      date: '2026-12-24',
      session: 'core-log',
      outcome: 'Implemented pages',
      taskId: 'T2',
      sessionId: 's-1',
    },
  ],
  sessions: {
    counts: { active: 1, interrupted: 0, closed: 2 },
    active: [],
    interrupted: [],
    truncated: false,
  },
  plan: { sections: 2, updatedAt: '2026-12-23T09:00:00Z' },
  facts: {
    total: 5,
    byKind: { gotcha: 1, 'api-fact': 2, insight: 1, note: 1 },
    recent: [{ ref: 'F1', title: 'SQLite WAL', kind: 'gotcha' }],
    health: { orphanFacts: 1, duplicatePairs: 0, unusedEntities: 2, staleFacts: 1 },
  },
  reviews: {
    open: 2,
    verified: 5,
    escalated: 1,
    findingsOpen: 3,
    waivers: 1,
    doneWithoutReview: 0,
  },
  readiness: {
    inProgress: 2,
    missing: 1,
    stale: 1,
    samples: { missing: ['T4'], stale: ['T2'] },
    gate: 'warn',
  },
  truncated: false,
}

const resumeFixture: ViewerResume = {
  operation: 'session_resume',
  readOnly: true,
  generatedAt: '2026-12-24T12:00:00Z',
  project: { id: 'project-123', name: 'Demo Project' },
  versions: { server: '0.3.0', schema: 21 },
  gates: { review: 'enforce', readiness: 'warn' },
  selection: { source: 'active-task', sessionId: 's-1', taskId: 'T2', priority: 'active-task' },
  boardState: 'ready',
  session: { id: 's-1', name: 'ui-core', state: 'active', taskId: 'T2', branch: 'main' },
  task: { id: 'T2', title: 'Build pages', status: 'in-progress' },
  handoff: {
    sections: [{ name: 'resume-handoff', body: 'Resume handoff note' }],
    truncated: false,
  },
  next: {
    next: { id: 'T4', title: 'Write tests', status: 'todo' },
    ready: [{ id: 'T4', title: 'Write tests', status: 'todo' }],
    blockedOn: null,
    truncated: false,
  },
  blockers: [{ taskId: 'T5', title: 'Waiting for review', blockedReason: 'Review pending' }],
  otherActive: { sessions: [], tasks: [] },
  recentChanges: { sessionLog: [], checkpoints: [], decisions: [] },
  relevantRefs: [],
  obligations: {
    readiness: {
      canStart: false,
      blockers: [{ code: 'readiness-required', message: 'Readiness drill missing' }],
      latest: { revision: 1, goal: 'Ship core pages', commands: ['pnpm test'] },
    },
    review: {
      summary: { ref: 'CR48', phase: 'fixing', verdict: null, openFindings: 2, canComplete: false },
      canComplete: false,
      blockers: [{ code: 'review-open', message: 'Open findings remain' }],
    },
    checks: [{ command: 'pnpm test', status: 'pass', checkId: 1, exitCode: 0 }],
  },
  drift: null,
  handles: { overview: 'overview', next: 'task_next' },
  truncated: false,
}

const emptyOverview: ViewerOverview = {
  project: { id: 'project-empty', name: 'Empty Project' },
  profile: 'default',
  versions: { server: '0.3.0', schema: 21 },
  gates: { review: 'off', readiness: 'off' },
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
    gate: 'off',
  },
  truncated: false,
}

const emptyResume: ViewerResume = {
  operation: 'session_resume',
  readOnly: true,
  generatedAt: '2026-12-24T12:00:00Z',
  project: { id: 'project-empty', name: 'Empty Project' },
  versions: { server: '0.3.0', schema: 21 },
  gates: { review: 'off', readiness: 'off' },
  selection: { source: 'none', sessionId: null, taskId: null, priority: 'active-task' },
  boardState: 'empty',
  session: null,
  task: null,
  handoff: { sections: [], truncated: false },
  next: { next: null, ready: [], blockedOn: null, truncated: false },
  blockers: [],
  otherActive: { sessions: [], tasks: [] },
  recentChanges: { sessionLog: [], checkpoints: [], decisions: [] },
  relevantRefs: [],
  obligations: { readiness: null, review: null, checks: [] },
  drift: null,
  handles: { overview: 'overview', next: 'task_next' },
  truncated: false,
}

function statValue(label: string): string {
  return screen.getByText(label).parentElement?.textContent ?? ''
}

function okHandler(
  overview: ViewerOverview = overviewFixture,
  resume: ViewerResume = resumeFixture,
) {
  return (url: string) => {
    if (url === '/api/overview') return jsonResponse(overview)
    if (url === '/api/resume') return jsonResponse(resume)
    return jsonResponse({ error: { code: 'not-found', message: `unexpected ${url}` } }, 404)
  }
}

describe('OverviewPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders project status, resume summary, handoff preview, plan, facts and recents', async () => {
    const { calls, fetchImpl } = createFetch(okHandler())
    renderPage(<OverviewPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Overview' })).toBeInTheDocument()
    expect(
      await screen.findByRole('heading', { level: 3, name: 'Demo Project' }),
    ).toBeInTheDocument()
    expect(screen.getByText('Project ID: project-123')).toBeInTheDocument()
    expect(screen.getByText('Profile (viewer default): default')).toBeInTheDocument()
    expect(
      screen.getByText('Gates (viewer defaults): review=enforce, readiness=warn'),
    ).toBeInTheDocument()

    expect(statValue('Total tasks')).toContain('4')
    expect(statValue('Ready')).toContain('1')
    expect(statValue('Blocked count')).toContain('1')
    expect(statValue('Open reviews')).toContain('2')
    expect(statValue('Fact health')).toContain('5')
    expect(statValue('Plan sections')).toContain('2')
    expect(statValue('Active sessions')).toContain('1')

    expect(screen.getByText('Orphan facts: 1')).toBeInTheDocument()
    expect(screen.getByText('Duplicate pairs: 0')).toBeInTheDocument()
    expect(screen.getByText('Unused entities: 2')).toBeInTheDocument()
    expect(screen.getByText('Stale facts: 1')).toBeInTheDocument()
    expect(screen.getByText('Open findings: 3')).toBeInTheDocument()
    expect(screen.getByText('Readiness missing: 1')).toBeInTheDocument()
    expect(screen.getByText('Sections: 2')).toBeInTheDocument()

    const factLink = screen.getByRole('link', { name: 'F1' })
    expect(factLink).toHaveAttribute('href', '/facts/F1')
    expect(screen.getByText('SQLite WAL')).toBeInTheDocument()

    const decisionLink = screen.getByRole('link', { name: 'D1' })
    expect(decisionLink).toHaveAttribute('href', '/decisions/D1')
    expect(screen.getByText('Use Mantine')).toBeInTheDocument()
    expect(screen.getByText('Implemented pages')).toBeInTheDocument()

    expect(screen.getByText('Handoff body text')).toBeInTheDocument()
    expect(screen.getByText(/rev 3 · 17\/4000 chars/)).toBeInTheDocument()
    expect(screen.getByText('Blocked work item')).toBeInTheDocument()
    const readyLinks = screen.getAllByRole('link', { name: 'T4' })
    expect(readyLinks.length).toBeGreaterThan(0)
    expect(readyLinks[0]).toHaveAttribute('href', '/tasks/T4')

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Where we are' }),
    ).toBeInTheDocument()
    expect(await screen.findByText(/ui-core · active · main/)).toBeInTheDocument()
    expect(screen.getByText('Build pages')).toBeInTheDocument()
    expect(screen.getByText('Resume handoff note')).toBeInTheDocument()
    expect(screen.getByText('Waiting for review (Review pending)')).toBeInTheDocument()
    expect(
      screen.getByText('Readiness: Ship core pages (rev 1) (cannot start)'),
    ).toBeInTheDocument()
    expect(screen.getByText('Readiness blocker: Readiness drill missing')).toBeInTheDocument()
    expect(screen.getByText('Review: CR48 · fixing · 2 open finding(s)')).toBeInTheDocument()
    expect(screen.getByText('Review can complete: no')).toBeInTheDocument()
    expect(screen.getByText('Review blocker: Open findings remain')).toBeInTheDocument()
    expect(screen.getByText('Check: pnpm test (pass)')).toBeInTheDocument()

    const overviewCall = calls.find((call) => call.url === '/api/overview')
    const resumeCall = calls.find((call) => call.url === '/api/resume')
    expect(overviewCall).toBeDefined()
    expect(resumeCall).toBeDefined()
    expect(tokenFromCall(overviewCall)).toBe('tok')
    expect(tokenFromCall(resumeCall)).toBe('tok')
  })

  it('shows loading skeletons until both overview and resume resolve', async () => {
    const overviewDeferred = deferred<Response>()
    const resumeDeferred = deferred<Response>()
    const { fetchImpl } = createFetch((url) =>
      url === '/api/overview' ? overviewDeferred.promise : resumeDeferred.promise,
    )
    renderPage(<OverviewPage />, fetchImpl)

    expect(screen.getByRole('status', { name: 'Loading overview' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading where we are' })).toBeInTheDocument()

    overviewDeferred.resolve(jsonResponse(overviewFixture))
    resumeDeferred.resolve(jsonResponse(resumeFixture))

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Demo Project' }),
    ).toBeInTheDocument()
    expect(await screen.findByText(/ui-core · active · main/)).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading overview' })).toBeNull()
  })

  it('renders sensible empty states for an empty database', async () => {
    const { fetchImpl } = createFetch(okHandler(emptyOverview, emptyResume))
    renderPage(<OverviewPage />, fetchImpl)

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Empty Project' }),
    ).toBeInTheDocument()
    expect(statValue('Total tasks')).toContain('0')
    expect(screen.getByText('No ready tasks.')).toBeInTheDocument()
    expect(screen.getByText('No blocked tasks.')).toBeInTheDocument()
    expect(screen.getByText('No handoff sections yet.')).toBeInTheDocument()
    expect(screen.getByText('No plan sections yet.')).toBeInTheDocument()
    expect(screen.getByText('No facts yet.')).toBeInTheDocument()
    expect(screen.getByText('No decisions recorded yet.')).toBeInTheDocument()
    expect(screen.getByText('No session log entries yet.')).toBeInTheDocument()
    expect(await screen.findByText('No resume activity')).toBeInTheDocument()
    expect(screen.queryByText('Resume payload')).toBeNull()
    expect(screen.queryByText('Blockers')).toBeNull()
    expect(screen.queryByText('Obligations')).toBeNull()
  })

  it('shows an error banner and retries the resume request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/overview') return jsonResponse(overviewFixture)
      if (url === '/api/resume') {
        if (fail) {
          return jsonResponse({ error: { code: 'boom', message: 'resume exploded' } }, 500, 'Error')
        }
        return jsonResponse(resumeFixture)
      }
      return jsonResponse({ error: { code: 'not-found', message: 'unexpected' } }, 404)
    })
    renderPage(<OverviewPage />, fetchImpl)

    expect(await screen.findByText('Cannot load resume summary')).toBeInTheDocument()
    expect(screen.getByText('resume exploded')).toBeInTheDocument()
    expect(screen.queryByText('Resume handoff note')).toBeNull()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Resume handoff note')).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/resume')).toHaveLength(2)
    })
    expect(screen.queryByText('Cannot load resume summary')).toBeNull()
  })

  it('shows an error banner and retries the overview request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/overview') {
        if (fail) {
          return jsonResponse(
            { error: { code: 'db-busy', message: 'database is busy' } },
            409,
            'Conflict',
          )
        }
        return jsonResponse(overviewFixture)
      }
      return jsonResponse(resumeFixture)
    })
    renderPage(<OverviewPage />, fetchImpl)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    expect(screen.getByText(/The database is busy or locked/)).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 3, name: 'Demo Project' })).toBeNull()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Demo Project' }),
    ).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/overview')).toHaveLength(2)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('falls back to a JSON code block when the resume shape is unknown', async () => {
    const unknownResume: ViewerResume = {
      operation: 'session_resume',
      project: { id: 'project-123', name: 'Demo Project' },
      session: null,
      task: null,
      truncated: false,
      mystery: { note: 'mystery' },
    }
    const { fetchImpl } = createFetch(okHandler(overviewFixture, unknownResume))
    renderPage(<OverviewPage />, fetchImpl)

    expect(await screen.findByText('Resume payload')).toBeInTheDocument()
    expect(screen.getByText(/"mystery":/)).toBeInTheDocument()
  })
})
