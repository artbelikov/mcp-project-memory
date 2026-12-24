import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { PlanSection, ViewerPlanList } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import { createFetch, renderPage, tokenFromCall } from './corePagesSupport'
import PlanPage from './PlanPage'

const planList: ViewerPlanList = {
  sections: [
    { id: 'scope', title: 'Scope', contentChars: 20, updatedAt: '2026-12-23T09:00:00Z' },
    {
      id: 'architecture',
      title: 'Architecture',
      contentChars: 30,
      updatedAt: '2026-12-24T09:00:00Z',
    },
  ],
}

const sectionScope: PlanSection = {
  id: 'scope',
  title: 'Scope',
  content: 'Scope **markdown** body',
  contentChars: 20,
  updatedAt: '2026-12-23T09:00:00Z',
  position: 0,
}

const sectionArchitecture: PlanSection = {
  id: 'architecture',
  title: 'Architecture',
  content: 'Uses **Mantine** for components.',
  contentChars: 30,
  updatedAt: '2026-12-24T09:00:00Z',
  position: 1,
}

const exportMarkdown = '# Full plan\n\n## Scope\n\nAll sections'

function planHandler(url: string) {
  if (url === '/api/plan') return jsonResponse(planList)
  if (url === '/api/plan/scope') return jsonResponse(sectionScope)
  if (url === '/api/plan/architecture') return jsonResponse(sectionArchitecture)
  if (url === '/api/plan/export') return jsonResponse(exportMarkdown)
  return jsonResponse({ error: { code: 'not-found', message: 'not found' } }, 404)
}

describe('PlanPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/plan')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders sections in API order and shows the first section markdown', async () => {
    const { calls, fetchImpl } = createFetch(planHandler)
    renderPage(<PlanPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Plan' })).toBeInTheDocument()
    expect(await screen.findByRole('heading', { level: 3, name: 'Scope' })).toBeInTheDocument()
    expect(screen.getByText('markdown')).toBeInTheDocument()

    const scopeButton = screen.getByRole('button', { name: 'Scope' })
    const architectureButton = screen.getByRole('button', { name: 'Architecture' })
    expect(scopeButton).toHaveAttribute('aria-pressed', 'true')
    expect(architectureButton).toHaveAttribute('aria-pressed', 'false')
    expect(
      scopeButton.compareDocumentPosition(architectureButton) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy()

    expect(screen.getByText('20 chars · 2026-12-23T09:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('30 chars · 2026-12-24T09:00:00Z')).toBeInTheDocument()
    expect(
      screen.getByText('Position: 0 · 20 chars · Updated: 2026-12-23T09:00:00Z'),
    ).toBeInTheDocument()

    expect(calls.some((call) => call.url === '/api/plan')).toBe(true)
    expect(calls.some((call) => call.url === '/api/plan/scope')).toBe(true)
    expect(tokenFromCall(calls[0])).toBe('tok')
  })

  it('fetches and renders the newly selected section markdown', async () => {
    const { calls, fetchImpl } = createFetch(planHandler)
    renderPage(<PlanPage />, fetchImpl)
    await screen.findByRole('heading', { level: 3, name: 'Scope' })

    fireEvent.click(screen.getByRole('button', { name: 'Architecture' }))

    expect(await screen.findByText('Mantine')).toBeInTheDocument()
    expect(
      await screen.findByRole('heading', { level: 3, name: 'Architecture' }),
    ).toBeInTheDocument()
    expect(calls.some((call) => call.url === '/api/plan/architecture')).toBe(true)
    expect(screen.queryByText('markdown')).toBeNull()
    expect(screen.getByRole('button', { name: 'Architecture' })).toHaveAttribute(
      'aria-pressed',
      'true',
    )
    expect(screen.getByRole('button', { name: 'Scope' })).toHaveAttribute('aria-pressed', 'false')
  })

  it('loads and renders the full plan export view with a copy control', async () => {
    const exportDeferred = deferred<Response>()
    const { calls, fetchImpl } = createFetch((url) =>
      url === '/api/plan/export' ? exportDeferred.promise : planHandler(url),
    )
    renderPage(<PlanPage />, fetchImpl)
    await screen.findByRole('heading', { level: 3, name: 'Scope' })

    fireEvent.click(screen.getByRole('button', { name: 'Export full plan' }))

    expect(
      await screen.findByRole('heading', { level: 3, name: 'Full plan export' }),
    ).toBeInTheDocument()
    expect(await screen.findByRole('status', { name: 'Loading plan export' })).toBeInTheDocument()

    exportDeferred.resolve(jsonResponse(exportMarkdown))

    expect(await screen.findByText('All sections')).toBeInTheDocument()
    expect(screen.getByRole('heading', { name: 'Full plan' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy plan export' })).toBeInTheDocument()
    const exportCall = calls.find((call) => call.url === '/api/plan/export')
    expect(tokenFromCall(exportCall)).toBe('tok')
    const headers = exportCall?.init.headers as Record<string, string>
    expect(headers.Accept).toBe('text/markdown')

    fireEvent.click(screen.getByRole('button', { name: 'Back to sections' }))
    expect(screen.getByRole('button', { name: 'Export full plan' })).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 3, name: 'Full plan export' })).toBeNull()
  })

  it('shows loading skeletons while the plan and selected section resolve', async () => {
    const planDeferred = deferred<Response>()
    const sectionDeferred = deferred<Response>()
    const { fetchImpl } = createFetch((url) =>
      url === '/api/plan' ? planDeferred.promise : sectionDeferred.promise,
    )
    renderPage(<PlanPage />, fetchImpl)

    expect(screen.getByRole('heading', { level: 2, name: 'Plan' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading plan' })).toBeInTheDocument()

    planDeferred.resolve(jsonResponse(planList))
    expect(await screen.findByRole('status', { name: 'Loading plan section' })).toBeInTheDocument()

    sectionDeferred.resolve(jsonResponse(sectionScope))
    expect(await screen.findByText('markdown')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading plan section' })).toBeNull()
  })

  it('shows an empty state when the plan has no sections', async () => {
    const { calls, fetchImpl } = createFetch((url) =>
      url === '/api/plan'
        ? jsonResponse({ sections: [] } satisfies ViewerPlanList)
        : planHandler(url),
    )
    renderPage(<PlanPage />, fetchImpl)

    expect(await screen.findByText('No plan sections')).toBeInTheDocument()
    expect(screen.getByText('This project has no plan sections yet.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Export full plan' })).toBeNull()
    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/plan')
  })

  it('shows an error banner and retries the plan request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/plan') {
        if (fail) {
          return jsonResponse(
            { error: { code: 'plan-failed', message: 'plan failed' } },
            500,
            'Server Error',
          )
        }
        return jsonResponse(planList)
      }
      return planHandler(url)
    })
    renderPage(<PlanPage />, fetchImpl)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load plan')).toBeInTheDocument()
    expect(screen.getByText('plan failed')).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { level: 3, name: 'Scope' })).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/plan')).toHaveLength(2)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows an error banner and retries a failed section request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/plan/scope') {
        if (fail) {
          return jsonResponse(
            { error: { code: 'section-failed', message: 'section failed' } },
            500,
            'Server Error',
          )
        }
        return jsonResponse(sectionScope)
      }
      return planHandler(url)
    })
    renderPage(<PlanPage />, fetchImpl)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load plan section')).toBeInTheDocument()
    expect(screen.getByText('section failed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Scope' })).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { level: 3, name: 'Scope' })).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/plan/scope')).toHaveLength(2)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('shows an error banner and retries a failed export request', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch((url) => {
      if (url === '/api/plan/export') {
        if (fail) {
          return jsonResponse(
            { error: { code: 'export-failed', message: 'export failed' } },
            500,
            'Server Error',
          )
        }
        return jsonResponse(exportMarkdown)
      }
      return planHandler(url)
    })
    renderPage(<PlanPage />, fetchImpl)
    await screen.findByRole('heading', { level: 3, name: 'Scope' })

    fireEvent.click(screen.getByRole('button', { name: 'Export full plan' }))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load plan export')).toBeInTheDocument()
    expect(screen.getByText('export failed')).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('All sections')).toBeInTheDocument()
    await waitFor(() => {
      expect(calls.filter((call) => call.url === '/api/plan/export')).toHaveLength(2)
    })
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
