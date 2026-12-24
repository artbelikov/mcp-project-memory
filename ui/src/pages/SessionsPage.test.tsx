import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { SessionPage } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import SessionsPage from './SessionsPage'
import {
  createFetch,
  headerToken,
  renderPage,
  requestUrl,
  submitFormFor,
} from './sessionReviewTestUtils'

const pageOne: SessionPage = {
  sessions: [
    {
      id: 's-1',
      name: 'alpha-session',
      taskId: 'T50',
      state: 'active',
      stateReason: 'heartbeat fresh',
      workspace: 'repo-root',
      branch: 'main',
      head: 'abc123',
      worktree: 'wt-alpha',
      startedAt: '2026-01-01T10:00:00Z',
      checkpointedAt: '2026-01-01T10:05:00Z',
      closedAt: null,
      detail: 'alpha detail',
    },
    {
      id: 's-2',
      name: 'beta-session',
      taskId: null,
      state: 'interrupted',
      stateReason: 'runtime lost',
      workspace: null,
      branch: null,
      head: null,
      worktree: null,
      startedAt: '2026-01-02T10:00:00Z',
      checkpointedAt: null,
      closedAt: null,
      detail: 'beta detail',
    },
  ],
  total: 2,
  nextCursor: 'cursor-2',
  truncated: true,
}

const pageTwo: SessionPage = {
  sessions: [
    {
      id: 's-3',
      name: 'gamma-session',
      taskId: null,
      state: 'closed',
      stateReason: null,
      workspace: 'repo-root',
      branch: null,
      head: null,
      worktree: null,
      startedAt: '2026-01-03T10:00:00Z',
      checkpointedAt: null,
      closedAt: '2026-01-03T11:00:00Z',
      detail: '',
    },
  ],
  total: 3,
  nextCursor: null,
  truncated: false,
}

function pagedFetch() {
  return createFetch((url) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.searchParams.get('cursor') === 'cursor-2') return jsonResponse(pageTwo)
    return jsonResponse(pageOne)
  })
}

describe('SessionsPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/sessions')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders sessions with effective states, labels, task links and timestamps', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionsPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Sessions' })).toBeInTheDocument()
    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
    expect(screen.getByText('beta-session')).toBeInTheDocument()
    expect(screen.getByText('State reason: heartbeat fresh')).toBeInTheDocument()
    expect(screen.getByText('State reason: runtime lost')).toBeInTheDocument()
    expect(screen.getByText('repo-root')).toBeInTheDocument()
    expect(screen.getByText('wt-alpha')).toBeInTheDocument()
    expect(screen.getByText('2026-01-01T10:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('2026-01-01T10:05:00Z')).toBeInTheDocument()

    const sessionLink = screen.getByRole('link', { name: 's-1' })
    expect(sessionLink).toHaveAttribute('href', '/sessions/s-1')
    const taskLink = screen.getByRole('link', { name: 'T50' })
    expect(taskLink).toHaveAttribute('href', '/tasks/T50')
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/sessions')
    expect(headerToken(calls[0])).toBe('tok')
  })

  it('applies state and task filters and resets the cursor stack', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionsPage />, fetchImpl)
    await screen.findByText('alpha-session')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    await waitFor(() => {
      expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBe('cursor-2')
    })
    expect(await screen.findByText('gamma-session')).toBeInTheDocument()

    fireEvent.change(screen.getByLabelText('State'), { target: { value: 'active' } })
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('state')).toBe('active')
      expect(url.searchParams.get('cursor')).toBeNull()
    })

    const taskInput = screen.getByLabelText('Task ID')
    fireEvent.change(taskInput, { target: { value: '  T50  ' } })
    submitFormFor(taskInput)
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('taskId')).toBe('T50')
      expect(url.searchParams.get('state')).toBe('active')
      expect(url.searchParams.get('cursor')).toBeNull()
    })

    fireEvent.change(taskInput, { target: { value: '   ' } })
    submitFormFor(taskInput)
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('taskId')).toBeNull()
      expect(url.searchParams.get('state')).toBe('active')
    })
  })

  it('resets the cursor when applying a task filter from page 2', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionsPage />, fetchImpl)
    await screen.findByText('alpha-session')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('gamma-session')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBe('cursor-2')

    const taskInput = screen.getByLabelText('Task ID')
    fireEvent.change(taskInput, { target: { value: 'T50' } })
    submitFormFor(taskInput)
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('taskId')).toBe('T50')
      expect(url.searchParams.get('cursor')).toBeNull()
    })
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
  })

  it('pages forward and backward with cursor params', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionsPage />, fetchImpl)
    await screen.findByText('alpha-session')

    expect(screen.getByText('Page 1 · 2 total')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('gamma-session')).toBeInTheDocument()
    expect(screen.getByText('Page 2 · 3 total')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBe('cursor-2')
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBeNull()
    expect(screen.getByText('Page 1 · 2 total')).toBeInTheDocument()
  })

  it('shows a loading state then renders the response', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetch(() => pending.promise)
    renderPage(<SessionsPage />, fetchImpl)

    expect(screen.getByRole('heading', { level: 2, name: 'Sessions' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading sessions' })).toBeInTheDocument()

    await act(async () => {
      pending.resolve(jsonResponse(pageOne))
      await Promise.resolve()
    })
    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
  })

  it('shows an empty state when no sessions match', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse({ sessions: [], total: 0, nextCursor: null, truncated: false }),
    )
    renderPage(<SessionsPage />, fetchImpl)

    expect(await screen.findByText('No sessions found')).toBeInTheDocument()
    expect(screen.getByText('No sessions match the current filters.')).toBeInTheDocument()
  })

  it('shows an error banner and retries on demand', async () => {
    let attempt = 0
    const { calls, fetchImpl } = createFetch(() => {
      attempt += 1
      if (attempt === 1) {
        return jsonResponse(
          { error: { code: 'db-busy', message: 'database is busy' } },
          409,
          'Conflict',
        )
      }
      return jsonResponse(pageOne)
    })
    renderPage(<SessionsPage />, fetchImpl)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    expect(screen.getAllByText('Apply').length).toBeGreaterThan(0)
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
  })
})
