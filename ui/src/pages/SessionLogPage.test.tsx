import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { SessionLogPage as SessionLogPageData } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import SessionLogPage from './SessionLogPage'
import {
  createFetch,
  headerToken,
  renderPage,
  requestUrl,
  submitFormFor,
} from './sessionReviewTestUtils'

const logPageOne: SessionLogPageData = {
  entries: [
    {
      id: 11,
      date: '2026-03-01',
      session: 'session-alpha',
      outcome: 'Implemented sessions page',
      taskId: 'T50',
      sessionId: 's-1',
    },
    {
      id: 10,
      date: '2026-02-28',
      session: 'session-beta',
      outcome: 'Investigated doctor route',
      taskId: null,
      sessionId: 's-2',
    },
  ],
  total: 3,
  nextCursor: 'log-cursor-2',
  truncated: true,
}

const logPageTwo: SessionLogPageData = {
  entries: [
    {
      id: 9,
      date: '2026-02-27',
      session: 'session-gamma',
      outcome: 'Reviewed findings',
      taskId: 'T49',
      sessionId: 's-3',
    },
  ],
  total: 3,
  nextCursor: null,
  truncated: false,
}

function pagedFetch() {
  return createFetch((url) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.searchParams.get('cursor') === 'log-cursor-2') return jsonResponse(logPageTwo)
    return jsonResponse(logPageOne)
  })
}

describe('SessionLogPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/session-log')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders newest entries with date, session, task and outcome', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionLogPage />, fetchImpl)

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Session log' }),
    ).toBeInTheDocument()
    expect(await screen.findByText('Implemented sessions page')).toBeInTheDocument()
    expect(screen.getByText('2026-03-01')).toBeInTheDocument()
    expect(screen.getByText('session-alpha')).toBeInTheDocument()
    expect(screen.getByText('Investigated doctor route')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'T50' })).toHaveAttribute('href', '/tasks/T50')
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/session-log')
    expect(headerToken(calls[0])).toBe('tok')
  })

  it('applies taskId and session filters and resets the cursor', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionLogPage />, fetchImpl)
    await screen.findByText('Implemented sessions page')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Reviewed findings')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBe('log-cursor-2')

    const taskInput = screen.getByLabelText('Task ID')
    const sessionInput = screen.getByLabelText('Session')
    fireEvent.change(taskInput, { target: { value: ' T50 ' } })
    fireEvent.change(sessionInput, { target: { value: ' session-alpha ' } })
    submitFormFor(taskInput)

    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('taskId')).toBe('T50')
      expect(url.searchParams.get('session')).toBe('session-alpha')
      expect(url.searchParams.get('cursor')).toBeNull()
    })
  })

  it('pages forward and backward with cursors', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<SessionLogPage />, fetchImpl)
    await screen.findByText('Implemented sessions page')

    expect(screen.getByText('Page 1 · 3 total')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Reviewed findings')).toBeInTheDocument()
    expect(screen.getByText('Page 2 · 3 total')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('Implemented sessions page')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBeNull()
  })

  it('handles an empty log', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse({ entries: [], total: 0, nextCursor: null, truncated: false }),
    )
    renderPage(<SessionLogPage />, fetchImpl)

    expect(await screen.findByText('No session log entries')).toBeInTheDocument()
    expect(
      screen.getByText('The session log is empty or no entries match the current filters.'),
    ).toBeInTheDocument()
  })

  it('shows loading and error states', async () => {
    const pending = deferred<Response>()
    const loading = createFetch(() => pending.promise)
    const { unmount } = renderPage(<SessionLogPage />, loading.fetchImpl)
    expect(screen.getByRole('status', { name: 'Loading session log' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(logPageOne))
      await Promise.resolve()
    })
    expect(await screen.findByText('Implemented sessions page')).toBeInTheDocument()
    unmount()

    let attempt = 0
    const failing = createFetch(() => {
      attempt += 1
      if (attempt === 1) {
        return jsonResponse(
          { error: { code: 'db-busy', message: 'database is busy' } },
          409,
          'Conflict',
        )
      }
      return jsonResponse(logPageOne)
    })
    renderPage(<SessionLogPage />, failing.fetchImpl)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Implemented sessions page')).toBeInTheDocument()
  })
})
