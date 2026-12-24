import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { SessionDetail } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import SessionDetailPage from './SessionDetailPage'
import { createFetch, headerToken, renderPage } from './sessionReviewTestUtils'

const detailFixture: SessionDetail = {
  id: 's-1',
  name: 'alpha-session',
  taskId: 'T50',
  workspace: 'repo-root',
  branch: 'feature/sessions',
  head: 'abc123',
  worktree: 'wt-alpha',
  state: 'interrupted',
  storedState: 'active',
  stateReason: 'heartbeat stale',
  interruptedAt: '2026-01-01T11:00:00Z',
  runtimeId: 'runtime-9',
  startedAt: '2026-01-01T10:00:00Z',
  checkpointedAt: '2026-01-01T10:30:00Z',
  closedAt: null,
  outcome: 'partial completion',
  metadata: {
    versions: { node: '22.1.0', ui: '0.1.0' },
    capabilities: ['streaming', 'reviews'],
    files: { 'package.json': 'sha256:abc' },
  },
  detail: 'Session detail body text',
  checkpoints: [
    {
      id: 1,
      sessionId: 's-1',
      progress: 'halfway through',
      note: 'first checkpoint note',
      workspace: 'cp-workspace',
      branch: 'cp-branch',
      head: 'cp-head',
      worktree: 'cp-worktree',
      metadata: {
        versions: { node: '20.0.0' },
        capabilities: ['checkpoint-cap'],
        files: ['ui/src/pages/SessionsPage.tsx'],
      },
      createdAt: '2026-01-01T10:15:00Z',
    },
  ],
  refs: [{ sessionId: 's-1', ref: 'F12', createdAt: '2026-01-01T10:20:00Z' }],
}

describe('SessionDetailPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/sessions/s-1')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders timestamps, metadata, checkpoints and evidence refs', async () => {
    const { calls, fetchImpl } = createFetch(() => jsonResponse(detailFixture))
    const { container } = renderPage(<SessionDetailPage />, fetchImpl, { id: 's-1' })

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Session detail' }),
    ).toBeInTheDocument()
    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 's-1' })).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'T50' })).toHaveAttribute('href', '/tasks/T50')
    expect(screen.getByText('interrupted')).toBeInTheDocument()
    expect(screen.getByText('active')).toBeInTheDocument()
    expect(screen.getByText('heartbeat stale')).toBeInTheDocument()
    expect(screen.getByText('2026-01-01T11:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('runtime-9')).toBeInTheDocument()
    expect(screen.getByText('2026-01-01T10:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('2026-01-01T10:30:00Z')).toBeInTheDocument()
    expect(screen.getByText('partial completion')).toBeInTheDocument()
    expect(screen.getByText('repo-root')).toBeInTheDocument()
    expect(screen.getByText('feature/sessions')).toBeInTheDocument()
    expect(screen.getByText('wt-alpha')).toBeInTheDocument()
    expect(screen.getByText('22.1.0')).toBeInTheDocument()
    expect(screen.getByText('0.1.0')).toBeInTheDocument()
    expect(screen.getByText('streaming')).toBeInTheDocument()
    expect(screen.getByText('reviews')).toBeInTheDocument()
    const preTexts = Array.from(container.querySelectorAll('pre')).map((node) => node.textContent)
    expect(preTexts.some((text) => text?.includes('package.json'))).toBe(true)

    expect(screen.getByText('halfway through')).toBeInTheDocument()
    expect(screen.getByText('first checkpoint note')).toBeInTheDocument()
    expect(screen.getByText('cp-workspace')).toBeInTheDocument()
    expect(screen.getByText('20.0.0')).toBeInTheDocument()
    expect(screen.getByText('checkpoint-cap')).toBeInTheDocument()
    expect(screen.getByText('2026-01-01T10:15:00Z')).toBeInTheDocument()
    expect(screen.getByText('F12')).toBeInTheDocument()
    expect(screen.getByText('Session: s-1')).toBeInTheDocument()
    expect(screen.getByText('Created: 2026-01-01T10:20:00Z')).toBeInTheDocument()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/sessions/s-1')
    expect(headerToken(calls[0])).toBe('tok')
  })

  it('handles missing metadata, checkpoints and refs safely', async () => {
    const sparse = {
      id: 's-sparse',
      name: 'sparse-session',
      state: 'closed',
      storedState: 'closed',
      startedAt: '2026-01-04T10:00:00Z',
    }
    const { fetchImpl } = createFetch(() => jsonResponse(sparse))
    renderPage(<SessionDetailPage />, fetchImpl, { id: 's-sparse' })

    expect(await screen.findByText('sparse-session')).toBeInTheDocument()
    expect(screen.getByText('No checkpoints recorded.')).toBeInTheDocument()
    expect(screen.getByText('No evidence refs recorded.')).toBeInTheDocument()
    expect(screen.getByText('Versions: not recorded')).toBeInTheDocument()
    expect(screen.getByText('Capabilities: not recorded')).toBeInTheDocument()
    expect(screen.getByText('Files: not recorded')).toBeInTheDocument()
  })

  it('shows a not-found state for unknown session ids', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse(
        { error: { code: 'not-found', message: 'session not found' } },
        404,
        'Not Found',
      ),
    )
    renderPage(<SessionDetailPage />, fetchImpl, { id: 'missing' })

    expect(await screen.findByText('Session not found')).toBeInTheDocument()
    expect(screen.getByText('No session matches "missing".')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to sessions' })).toHaveAttribute(
      'href',
      '/sessions',
    )
    expect(screen.getByRole('heading', { level: 2, name: 'Session detail' })).toBeInTheDocument()
  })

  it('shows an error banner and retries for other failures', async () => {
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
      return jsonResponse(detailFixture)
    })
    renderPage(<SessionDetailPage />, fetchImpl, { id: 's-1' })

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
  })

  it('shows a loading skeleton before data arrives', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetch(() => pending.promise)
    renderPage(<SessionDetailPage />, fetchImpl, { id: 's-1' })

    expect(screen.getByRole('status', { name: 'Loading session' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(detailFixture))
      await Promise.resolve()
    })
    expect(await screen.findByText('alpha-session')).toBeInTheDocument()
  })
})
