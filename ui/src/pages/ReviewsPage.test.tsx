import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { ReviewPage } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import ReviewsPage from './ReviewsPage'
import {
  createFetch,
  headerToken,
  renderPage,
  requestUrl,
  submitFormFor,
} from './sessionReviewTestUtils'

const reviewsPageOne: ReviewPage = {
  reviews: [
    {
      id: 1,
      ref: 'CR44',
      taskId: 'T50',
      cycle: 2,
      round: 3,
      phase: 'verified',
      risk: 'high',
      headSha: 'head-1',
      diffHash: 'diff-1',
      verdict: 'verified',
      legacy: false,
      verificationOnly: false,
      revokedAt: null,
      revokedReason: null,
      createdAt: '2026-02-01T09:00:00Z',
      updatedAt: '2026-02-01T10:00:00Z',
      closedAt: '2026-02-01T11:00:00Z',
    },
    {
      id: 2,
      ref: 'CR45',
      taskId: 'T51',
      cycle: 1,
      round: 1,
      phase: 'escalated',
      risk: 'critical',
      headSha: null,
      diffHash: null,
      verdict: 'escalated',
      legacy: true,
      verificationOnly: true,
      revokedAt: '2026-02-02T10:00:00Z',
      revokedReason: 'stale spec revision',
      createdAt: '2026-02-02T08:00:00Z',
      updatedAt: '2026-02-02T10:00:00Z',
      closedAt: null,
    },
  ],
  total: 3,
  nextCursor: 'review-cursor-2',
  truncated: true,
}

const reviewsPageTwo: ReviewPage = {
  reviews: [
    {
      id: 3,
      ref: 'CR46',
      taskId: 'T52',
      cycle: 1,
      round: 2,
      phase: 'hunting',
      risk: 'low',
      headSha: null,
      diffHash: null,
      verdict: null,
      legacy: false,
      verificationOnly: false,
      revokedAt: null,
      revokedReason: null,
      createdAt: '2026-02-03T08:00:00Z',
      updatedAt: '2026-02-03T09:00:00Z',
      closedAt: null,
    },
  ],
  total: 3,
  nextCursor: null,
  truncated: false,
}

function pagedFetch() {
  return createFetch((url) => {
    const parsed = new URL(url, 'http://localhost')
    if (parsed.searchParams.get('cursor') === 'review-cursor-2') {
      return jsonResponse(reviewsPageTwo)
    }
    return jsonResponse(reviewsPageOne)
  })
}

describe('ReviewsPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/reviews')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders review rows with links, cycle/round, badges and markers', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<ReviewsPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Reviews' })).toBeInTheDocument()
    expect(await screen.findByText('CR44')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'CR44' })).toHaveAttribute('href', '/reviews/CR44')
    expect(screen.getByRole('link', { name: 'CR45' })).toHaveAttribute('href', '/reviews/CR45')
    expect(screen.getByRole('link', { name: 'T50' })).toHaveAttribute('href', '/tasks/T50')
    expect(screen.getAllByText('verified').length).toBeGreaterThan(0)
    expect(screen.getByText('high')).toBeInTheDocument()
    expect(screen.getAllByText('escalated').length).toBeGreaterThan(0)
    expect(screen.getByText('critical')).toBeInTheDocument()
    expect(screen.getByText('legacy')).toBeInTheDocument()
    expect(screen.getByText('verification only')).toBeInTheDocument()
    expect(screen.getByText('revoked')).toBeInTheDocument()
    expect(screen.getByText('stale spec revision')).toBeInTheDocument()
    expect(screen.getByText('2026-02-01T10:00:00Z')).toBeInTheDocument()
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/reviews')
    expect(headerToken(calls[0])).toBe('tok')
  })

  it('applies task and phase filters and resets the cursor', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<ReviewsPage />, fetchImpl)
    await screen.findByText('CR44')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('CR46')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBe('review-cursor-2')

    fireEvent.change(screen.getByLabelText('Phase'), { target: { value: 'verified' } })
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('phase')).toBe('verified')
      expect(url.searchParams.get('cursor')).toBeNull()
    })

    const taskInput = screen.getByLabelText('Task ID')
    fireEvent.change(taskInput, { target: { value: '  T50  ' } })
    submitFormFor(taskInput)
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('taskId')).toBe('T50')
      expect(url.searchParams.get('phase')).toBe('verified')
      expect(url.searchParams.get('cursor')).toBeNull()
    })

    fireEvent.change(screen.getByLabelText('Phase'), { target: { value: '' } })
    await waitFor(() => {
      const url = requestUrl(calls[calls.length - 1])
      expect(url.searchParams.get('phase')).toBeNull()
      expect(url.searchParams.get('taskId')).toBe('T50')
    })
  })

  it('resets the cursor when applying a task filter from page 2', async () => {
    const { calls, fetchImpl } = pagedFetch()
    renderPage(<ReviewsPage />, fetchImpl)
    await screen.findByText('CR44')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('CR46')).toBeInTheDocument()
    expect(requestUrl(calls[calls.length - 1]).searchParams.get('cursor')).toBe('review-cursor-2')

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

  it('pages forward and backward with cursors', async () => {
    const { fetchImpl } = pagedFetch()
    renderPage(<ReviewsPage />, fetchImpl)
    await screen.findByText('CR44')

    expect(screen.getByText('Page 1 · 3 total')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('CR46')).toBeInTheDocument()
    expect(screen.getByText('Page 2 · 3 total')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('CR44')).toBeInTheDocument()
    expect(screen.getByText('Page 1 · 3 total')).toBeInTheDocument()
  })

  it('shows empty, loading and error states', async () => {
    const empty = createFetch(() =>
      jsonResponse({ reviews: [], total: 0, nextCursor: null, truncated: false }),
    )
    const emptyRender = renderPage(<ReviewsPage />, empty.fetchImpl)
    expect(await screen.findByText('No reviews found')).toBeInTheDocument()
    expect(screen.getByText('No reviews match the current filters.')).toBeInTheDocument()
    emptyRender.unmount()

    const pending = deferred<Response>()
    const loading = createFetch(() => pending.promise)
    const loadingRender = renderPage(<ReviewsPage />, loading.fetchImpl)
    expect(screen.getByRole('status', { name: 'Loading reviews' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(reviewsPageOne))
      await Promise.resolve()
    })
    expect(await screen.findByText('CR44')).toBeInTheDocument()
    loadingRender.unmount()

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
      return jsonResponse(reviewsPageOne)
    })
    renderPage(<ReviewsPage />, failing.fetchImpl)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('CR44')).toBeInTheDocument()
  })
})
