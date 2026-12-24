import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { ViewerDecisionDetail } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import DecisionDetailPage from './DecisionDetailPage'
import { createFetchRecorder, createViewerClient, headerValue, renderPage } from './pageTestUtils'

const detail: ViewerDecisionDetail = {
  ref: 'D10',
  title: 'Store the harness state in SQLite',
  body: '## Rationale\n\nUse **SQLite** for storage.',
  category: 'architecture',
  taskId: 'T47',
  supersedes: 'D9',
  createdAt: '2026-03-01T00:00:00Z',
  supersededBy: ['D11', 'D12'],
}

describe('DecisionDetailPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/decisions/D10')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders body, metadata and navigable supersession links', async () => {
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(detail))
    renderPage(<DecisionDetailPage />, createViewerClient(fetchImpl), { ref: 'D10' })

    expect(screen.getByRole('heading', { level: 2, name: 'Decision detail' })).toBeInTheDocument()
    expect(await screen.findByText('Store the harness state in SQLite')).toBeInTheDocument()
    expect(calls[0]?.url).toBe('/api/decisions/D10')
    expect(headerValue(calls[0], 'X-Viewer-Token')).toBe('tok')

    expect(screen.getByText('Rationale')).toBeInTheDocument()
    expect(screen.getByText('SQLite')).toBeInTheDocument()
    expect(screen.getByText(/for storage\./)).toBeInTheDocument()

    expect(screen.getByText('architecture')).toBeInTheDocument()
    expect(screen.getByText('2026-03-01T00:00:00Z')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'T47' })).toHaveAttribute('href', '/tasks/T47')

    const supersedesLink = screen.getByRole('link', { name: 'D9' })
    expect(supersedesLink).toHaveAttribute('href', '/decisions/D9')
    expect(screen.getByRole('link', { name: 'D11' })).toHaveAttribute('href', '/decisions/D11')
    expect(screen.getByRole('link', { name: 'D12' })).toHaveAttribute('href', '/decisions/D12')

    fireEvent.click(supersedesLink)
    expect(window.location.pathname).toBe('/decisions/D9')
  })

  it('shows an empty message when a decision has no supersession references', async () => {
    const standalone: ViewerDecisionDetail = {
      ...detail,
      supersedes: null,
      supersededBy: [],
    }
    const { fetchImpl } = createFetchRecorder(() => jsonResponse(standalone))
    renderPage(<DecisionDetailPage />, createViewerClient(fetchImpl), { ref: 'D10' })

    expect(await screen.findByText('No supersession references.')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'D9' })).toBeNull()
  })

  it('renders a not-found state with a link back for 404 responses', async () => {
    const { fetchImpl } = createFetchRecorder(() =>
      jsonResponse(
        { error: { code: 'not-found', message: 'Decision D99 was not found' } },
        404,
        'Not Found',
      ),
    )
    renderPage(<DecisionDetailPage />, createViewerClient(fetchImpl), { ref: 'D99' })

    expect(await screen.findByText('Decision not found')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    const back = screen.getByRole('link', { name: 'Back to decisions' })
    expect(back).toHaveAttribute('href', '/decisions')
    fireEvent.click(back)
    expect(window.location.pathname).toBe('/decisions')
  })

  it('shows an error banner for other failures and retries', async () => {
    let attempts = 0
    const { calls, fetchImpl } = createFetchRecorder(() => {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse({ error: { code: 'boom', message: 'Server exploded' } }, 500, 'Error')
      }
      return jsonResponse(detail)
    })
    renderPage(<DecisionDetailPage />, createViewerClient(fetchImpl), { ref: 'D10' })

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Server exploded')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Store the harness state in SQLite')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toBe('/api/decisions/D10')
  })

  it('shows a loading state while the request is pending', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetchRecorder(() => pending.promise)
    renderPage(<DecisionDetailPage />, createViewerClient(fetchImpl), { ref: 'D10' })

    expect(screen.getByRole('status', { name: 'Loading decision' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(detail))
    })
    expect(await screen.findByText('Store the harness state in SQLite')).toBeInTheDocument()
  })
})
