import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { Requirement } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import { createFetchRecorder, createViewerClient, headerValue, renderPage } from './pageTestUtils'
import RequirementsPage from './RequirementsPage'

const requirements: Requirement[] = [
  {
    ref: 'R1',
    text: 'The viewer must only accept loopback Host headers.',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-02T00:00:00Z',
  },
  {
    ref: 'R2',
    text: 'Every decision list supports cursor paging and full history.',
    createdAt: '2026-01-03T00:00:00Z',
    updatedAt: '2026-01-04T00:00:00Z',
  },
  {
    ref: 'R3',
    text: 'Facts expose typed links such as T9 and D4 as plain text only.',
    createdAt: '2026-01-05T00:00:00Z',
    updatedAt: '2026-01-06T00:00:00Z',
  },
]

describe('RequirementsPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/requirements')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders every requirement in API order with its full text and no task links', async () => {
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse({ requirements }))
    renderPage(<RequirementsPage />, createViewerClient(fetchImpl))

    expect(screen.getByRole('heading', { level: 2, name: 'Requirements' })).toBeInTheDocument()
    expect(await screen.findByText('R1')).toBeInTheDocument()
    expect(calls[0]?.url).toBe('/api/requirements')
    expect(headerValue(calls[0], 'X-Viewer-Token')).toBe('tok')

    const refs = screen.getAllByText(/^R\d+$/).map((element) => element.textContent)
    expect(refs).toEqual(['R1', 'R2', 'R3'])
    for (const requirement of requirements) {
      expect(screen.getByText(requirement.text)).toBeInTheDocument()
    }
    expect(screen.queryByRole('link')).toBeNull()
    expect(screen.queryByRole('link', { name: 'T9' })).toBeNull()
  })

  it('shows an empty state when there are no requirements', async () => {
    const { fetchImpl } = createFetchRecorder(() => jsonResponse({ requirements: [] }))
    renderPage(<RequirementsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('No requirements')).toBeInTheDocument()
    expect(screen.getByText('No requirement references are registered.')).toBeInTheDocument()
  })

  it('shows an error banner and retries', async () => {
    let attempts = 0
    const { calls, fetchImpl } = createFetchRecorder(() => {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse(
          { error: { code: 'boom', message: 'Requirements unavailable' } },
          500,
          'Error',
        )
      }
      return jsonResponse({ requirements })
    })
    renderPage(<RequirementsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Requirements unavailable')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('R1')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toBe('/api/requirements')
  })

  it('shows a loading state while the request is pending', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetchRecorder(() => pending.promise)
    renderPage(<RequirementsPage />, createViewerClient(fetchImpl))

    expect(screen.getByRole('status', { name: 'Loading requirements' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse({ requirements }))
    })
    expect(await screen.findByText('R1')).toBeInTheDocument()
  })
})
