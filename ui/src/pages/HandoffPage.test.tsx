import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { Handoff } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import { createFetch, renderPage, tokenFromCall } from './corePagesSupport'
import HandoffPage from './HandoffPage'

const handoffFixture: Handoff = {
  sections: [
    {
      name: 'last-completed',
      body: 'Finished **T47**.\n\n- one\n- two',
      length: 31,
      limit: 4000,
      updatedAt: '2026-12-24T10:00:00Z',
      scope: 'global',
      scopeId: 'global',
      revision: 3,
    },
    {
      name: 'next-up',
      body: '<script>alert(1)</script>\n\nDo next',
      length: 40,
      limit: 4000,
      updatedAt: '2026-12-24T11:00:00Z',
      scope: 'global',
      scopeId: 'global',
      revision: 2,
    },
  ],
  updatedAt: '2026-12-24T12:00:00Z',
  scope: { kind: 'global', id: 'global' },
}

describe('HandoffPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/handoff')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders every global section with metadata, safe markdown and copy controls', async () => {
    const { calls, fetchImpl } = createFetch(() => jsonResponse(handoffFixture))
    const { container } = renderPage(<HandoffPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Handoff' })).toBeInTheDocument()
    expect(
      await screen.findByRole('heading', { level: 3, name: 'last-completed' }),
    ).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'next-up' })).toBeInTheDocument()

    expect(screen.getByText('T47')).toBeInTheDocument()
    expect(screen.getByText('one')).toBeInTheDocument()
    expect(screen.getByText('two')).toBeInTheDocument()
    expect(screen.getByText('Do next')).toBeInTheDocument()
    expect(container.querySelector('script')).toBeNull()

    expect(screen.getByText('Updated: 2026-12-24T12:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('Updated: 2026-12-24T10:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('Updated: 2026-12-24T11:00:00Z')).toBeInTheDocument()
    expect(screen.getAllByText(/Scope: global \(global\)/)).toHaveLength(2)
    expect(screen.getByText('Revision: 3')).toBeInTheDocument()
    expect(screen.getByText('Revision: 2')).toBeInTheDocument()
    expect(screen.getByText('Length: 31 / 4000')).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'Copy last-completed' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy next-up' })).toBeInTheDocument()

    expect(calls[0]?.url).toBe('/api/handoff')
    expect(tokenFromCall(calls[0])).toBe('tok')
  })

  it('shows a loading skeleton until the handoff resolves', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetch(() => pending.promise)
    renderPage(<HandoffPage />, fetchImpl)

    expect(screen.getByRole('heading', { level: 2, name: 'Handoff' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading handoff' })).toBeInTheDocument()

    pending.resolve(jsonResponse(handoffFixture))
    expect(
      await screen.findByRole('heading', { level: 3, name: 'last-completed' }),
    ).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading handoff' })).toBeNull()
  })

  it('shows an empty state when there are no handoff sections', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse({ sections: [], updatedAt: null } satisfies Handoff),
    )
    renderPage(<HandoffPage />, fetchImpl)

    expect(await screen.findByText('No handoff sections')).toBeInTheDocument()
    expect(screen.getByText('This project has no handoff sections to show.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Copy/ })).toBeNull()
  })

  it('shows an error banner and retries the handoff request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch(() => {
      if (fail) {
        return jsonResponse(
          { error: { code: 'handoff-failed', message: 'handoff failed' } },
          500,
          'Server Error',
        )
      }
      return jsonResponse(handoffFixture)
    })
    renderPage(<HandoffPage />, fetchImpl)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load handoff')).toBeInTheDocument()
    expect(screen.getByText('handoff failed')).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(
      await screen.findByRole('heading', { level: 3, name: 'last-completed' }),
    ).toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
