import { act, fireEvent, screen, waitFor, within } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { DecisionListItem, DecisionPage } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import DecisionsPage from './DecisionsPage'
import { createFetchRecorder, createViewerClient, headerValue, renderPage } from './pageTestUtils'

const firstItem: DecisionListItem = {
  id: 1,
  ref: 'D1',
  title: 'Use SQLite for storage',
  category: 'architecture',
  taskId: 'T3',
  supersedes: null,
  createdAt: '2026-01-01T00:00:00Z',
  bodyChars: 42,
}

const secondItem: DecisionListItem = {
  id: 2,
  ref: 'D2',
  title: 'Switch to WAL mode',
  category: 'api-facts',
  taskId: null,
  supersedes: 'D1',
  createdAt: '2026-02-01T00:00:00Z',
  bodyChars: 30,
}

const thirdItem: DecisionListItem = {
  id: 3,
  ref: 'D3',
  title: 'Archive old decisions',
  category: null,
  taskId: 'T9',
  supersedes: 'D2',
  createdAt: '2026-03-01T00:00:00Z',
  bodyChars: 18,
}

const currentPage: DecisionPage = {
  decisions: [firstItem, secondItem],
  total: 2,
  nextCursor: null,
  truncated: false,
}

function emptyPage(): DecisionPage {
  return { decisions: [], total: 0, nextCursor: null, truncated: false }
}

describe('DecisionsPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/decisions')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders current decisions with ref, category, task and supersedes links', async () => {
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(currentPage))
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    expect(screen.getByText('Switch to WAL mode')).toBeInTheDocument()
    expect(calls[0]?.url).toBe('/api/decisions?limit=25')
    expect(headerValue(calls[0], 'X-Viewer-Token')).toBe('tok')
    const d1Links = screen.getAllByRole('link', { name: 'D1' })
    expect(d1Links.length).toBeGreaterThan(0)
    for (const link of d1Links) {
      expect(link).toHaveAttribute('href', '/decisions/D1')
    }
    expect(screen.getByRole('link', { name: 'D2' })).toHaveAttribute('href', '/decisions/D2')
    expect(screen.getByText('architecture')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'T3' })).toHaveAttribute('href', '/tasks/T3')
    expect(screen.queryByText('History')).toBeNull()
  })

  it('toggles history, requests history=true and marks superseded rows', async () => {
    const historyPage: DecisionPage = {
      decisions: [firstItem, secondItem],
      total: 2,
      nextCursor: null,
      truncated: false,
    }
    const { calls, fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.includes('history=true') ? historyPage : currentPage),
    )
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    expect(screen.queryByText('History')).toBeNull()

    fireEvent.click(screen.getByRole('switch', { name: 'Show history' }))

    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/decisions?history=true&limit=25')).toBe(true),
    )
    expect(await screen.findAllByText('History')).toHaveLength(2)
    expect(screen.getAllByText('superseded')).toHaveLength(1)
    expect(screen.getAllByRole('link', { name: 'D1' })[0]).toHaveAttribute('href', '/decisions/D1')
  })

  it('pages with cursors and reports truncation', async () => {
    const pageOne: DecisionPage = {
      decisions: [firstItem, secondItem],
      total: 3,
      nextCursor: 'cursor-2',
      truncated: true,
    }
    const pageTwo: DecisionPage = {
      decisions: [thirdItem],
      total: 3,
      nextCursor: null,
      truncated: false,
    }
    const { calls, fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.includes('cursor=cursor-2') ? pageTwo : pageOne),
    )
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    expect(screen.getByText('Page 1 · 3 total')).toBeInTheDocument()
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('Archive old decisions')).toBeInTheDocument()
    expect(calls.some((call) => call.url === '/api/decisions?limit=25&cursor=cursor-2')).toBe(true)
    expect(screen.getByText('Page 2 · 3 total')).toBeInTheDocument()
    expect(screen.queryByText(/Results are truncated/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    await waitFor(() =>
      expect(calls.filter((call) => call.url === '/api/decisions?limit=25')).toHaveLength(2),
    )
  })

  it('keeps superseded markers across history pages and resets cursor when toggling history', async () => {
    const superseder: DecisionListItem = {
      id: 3,
      ref: 'D3',
      title: 'Replace D1 storage choice',
      category: 'architecture',
      taskId: null,
      supersedes: 'D1',
      createdAt: '2026-03-01T00:00:00Z',
      bodyChars: 12,
    }
    const historyPageOne: DecisionPage = {
      decisions: [superseder],
      total: 2,
      nextCursor: 'cursor-2',
      truncated: true,
    }
    const historyPageTwo: DecisionPage = {
      decisions: [firstItem],
      total: 2,
      nextCursor: null,
      truncated: false,
    }
    const currentPageOne: DecisionPage = {
      decisions: [secondItem],
      total: 2,
      nextCursor: 'cursor-2',
      truncated: true,
    }
    const currentPageTwo: DecisionPage = {
      decisions: [firstItem],
      total: 2,
      nextCursor: null,
      truncated: false,
    }
    const { calls, fetchImpl } = createFetchRecorder((url) => {
      if (url.includes('history=true')) {
        return jsonResponse(url.includes('cursor=cursor-2') ? historyPageTwo : historyPageOne)
      }
      return jsonResponse(url.includes('cursor=cursor-2') ? currentPageTwo : currentPageOne)
    })
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Switch to WAL mode')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('switch', { name: 'Show history' }))
    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/decisions?history=true&limit=25')).toBe(true),
    )
    expect(await screen.findByText('Replace D1 storage choice')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    const row = screen.getByText('Use SQLite for storage').closest('tr')
    expect(row).not.toBeNull()
    if (row !== null) {
      expect(within(row).getByText('superseded')).toBeInTheDocument()
    }
    expect(
      calls.some(
        (call) => call.url.includes('history=true') && call.url.includes('cursor=cursor-2'),
      ),
    ).toBe(true)
  })

  it('keeps the pager available when a later page is empty', async () => {
    const pageOne: DecisionPage = {
      decisions: [firstItem],
      total: 1,
      nextCursor: 'cursor-2',
      truncated: true,
    }
    const emptyPageTwo: DecisionPage = {
      decisions: [],
      total: 1,
      nextCursor: null,
      truncated: false,
    }
    const { fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.includes('cursor=cursor-2') ? emptyPageTwo : pageOne),
    )
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('No decisions')).toBeInTheDocument()
    const previous = screen.getByRole('button', { name: 'Previous' })
    expect(previous).toBeEnabled()
    fireEvent.click(previous)
    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
  })

  it('shows distinct empty states for current and history lists', async () => {
    const { fetchImpl } = createFetchRecorder(() => jsonResponse(emptyPage()))
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('No decisions')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'Show history' }))
    expect(await screen.findByText('No decision history')).toBeInTheDocument()
  })

  it('shows an error banner and retries the request', async () => {
    let attempts = 0
    const { calls, fetchImpl } = createFetchRecorder(() => {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse(
          { error: { code: 'db-busy', message: 'Database is busy' } },
          409,
          'Conflict',
        )
      }
      return jsonResponse(currentPage)
    })
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Database is busy')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toBe('/api/decisions?limit=25')
  })

  it('shows a loading state while the request is pending', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetchRecorder(() => pending.promise)
    renderPage(<DecisionsPage />, createViewerClient(fetchImpl))

    expect(screen.getByRole('status', { name: 'Loading decisions' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(currentPage))
    })
    expect(await screen.findByText('Use SQLite for storage')).toBeInTheDocument()
  })
})
