import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { FactSearchHit, SearchResults } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import {
  createFetchRecorder,
  createViewerClient,
  headerValue,
  renderPage,
  searchParamsOf,
} from './pageTestUtils'
import SearchPage from './SearchPage'

const factHit: FactSearchHit = {
  ref: 'F1',
  kind: 'gotcha',
  title: 'Fact hit title',
  body: 'Session log body',
  origin: 'agent',
  confidence: 0.8,
  taskId: null,
  supersedes: null,
  validFrom: null,
  validTo: null,
  subject: null,
  attribute: null,
  value: null,
  environment: null,
  createdAt: '2026-01-01T00:00:00Z',
  stale: false,
  needsVerification: false,
  expired: false,
  future: false,
  superseded: false,
  disputed: false,
  qualified: false,
  conflict: false,
  conflictsWith: [],
  status: 'current',
  bodyChars: 16,
  bodyTruncated: false,
  rank: 2,
  snippet: 'matched fact snippet',
}

const results: SearchResults = {
  query: 'session log',
  tasks: [{ id: 'T3', title: 'Session log task', status: 'in-progress' }],
  decisions: [{ ref: 'D5', title: 'Session log format', category: 'api-facts' }],
  plan: [{ id: 'scope', title: 'Scope section', snippet: 'session log snippet' }],
  facts: [factHit],
  totals: { tasks: 3, decisions: 2, plan: 4, facts: 5 },
  truncated: true,
}

const emptyResults: SearchResults = {
  query: 'missing',
  tasks: [],
  decisions: [],
  plan: [],
  facts: [],
  totals: { tasks: 0, decisions: 0, plan: 0, facts: 0 },
  truncated: false,
}

describe('SearchPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/search')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('runs the search from the URL query and renders grouped linked results', async () => {
    window.history.replaceState(null, '', '/search?q=session%20log')
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(results))
    renderPage(<SearchPage />, createViewerClient(fetchImpl))

    expect(screen.getByRole('heading', { level: 2, name: 'Search' })).toBeInTheDocument()
    expect(screen.getByRole('textbox', { name: 'Search query' })).toHaveValue('session log')
    expect(await screen.findByRole('heading', { level: 3, name: 'Tasks' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Decisions' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Plan' })).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 3, name: 'Facts' })).toBeInTheDocument()

    expect(calls[0]?.url).toBe('/api/search?q=session+log')
    expect(searchParamsOf(calls[0]?.url ?? '').get('q')).toBe('session log')
    expect(headerValue(calls[0], 'X-Viewer-Token')).toBe('tok')

    expect(screen.getByText('Results for "session log"')).toBeInTheDocument()
    expect(screen.getByText('3')).toBeInTheDocument()
    expect(screen.getByText('2')).toBeInTheDocument()
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getByText('5')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'T3' })).toHaveAttribute('href', '/tasks/T3')
    expect(screen.getByRole('link', { name: 'Session log task' })).toHaveAttribute(
      'href',
      '/tasks/T3',
    )
    expect(screen.getByText('in-progress')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'D5' })).toHaveAttribute('href', '/decisions/D5')
    expect(screen.getByText('Session log format')).toBeInTheDocument()
    expect(screen.getByText('api-facts')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'Scope section' })).toHaveAttribute('href', '/plan')
    expect(screen.getByText('session log snippet')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'F1' })).toHaveAttribute('href', '/facts/F1')
    expect(screen.getByText('Fact hit title')).toBeInTheDocument()
    expect(screen.getByText('gotcha')).toBeInTheDocument()
    expect(screen.getByText('current')).toBeInTheDocument()
    expect(screen.getByText('matched fact snippet')).toBeInTheDocument()

    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()
  })

  it('shows an explicit empty prompt without calling the API and reflects submitted queries in the URL', async () => {
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(results))
    renderPage(<SearchPage />, createViewerClient(fetchImpl))

    expect(
      screen.getByText('Enter a query to search tasks, decisions, plan and facts.'),
    ).toBeInTheDocument()
    expect(calls).toHaveLength(0)

    const input = screen.getByRole('textbox', { name: 'Search query' })
    fireEvent.change(input, { target: { value: '  session log  ' } })
    const form = input.closest('form')
    expect(form).not.toBeNull()
    if (form !== null) fireEvent.submit(form)

    await waitFor(() => expect(window.location.pathname).toBe('/search'))
    expect(new URLSearchParams(window.location.search).get('q')).toBe('session log')
    expect(await screen.findByRole('heading', { level: 3, name: 'Tasks' })).toBeInTheDocument()
    expect(calls).toHaveLength(1)
    expect(searchParamsOf(calls[0]?.url ?? '').get('q')).toBe('session log')
    expect(screen.getByRole('textbox', { name: 'Search query' })).toHaveValue('session log')
  })

  it('shows an explicit no-result state that includes the query', async () => {
    window.history.replaceState(null, '', '/search?q=missing')
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(emptyResults))
    renderPage(<SearchPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('No results for "missing"')).toBeInTheDocument()
    expect(screen.queryByRole('heading', { level: 3, name: 'Tasks' })).toBeNull()
    expect(searchParamsOf(calls[0]?.url ?? '').get('q')).toBe('missing')
  })

  it('shows an error banner and retries the search', async () => {
    window.history.replaceState(null, '', '/search?q=boom')
    let attempts = 0
    const { calls, fetchImpl } = createFetchRecorder(() => {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse(
          { error: { code: 'boom', message: 'Search backend failed' } },
          500,
          'Error',
        )
      }
      return jsonResponse({ ...results, query: 'boom' })
    })
    renderPage(<SearchPage />, createViewerClient(fetchImpl))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Search backend failed')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByRole('heading', { level: 3, name: 'Tasks' })).toBeInTheDocument()
    expect(calls).toHaveLength(2)
    expect(searchParamsOf(calls[1]?.url ?? '').get('q')).toBe('boom')
  })

  it('shows a loading state while the search request is pending', async () => {
    window.history.replaceState(null, '', '/search?q=slow')
    const pending = deferred<Response>()
    const { fetchImpl } = createFetchRecorder(() => pending.promise)
    renderPage(<SearchPage />, createViewerClient(fetchImpl))

    expect(screen.getByRole('status', { name: 'Loading search results' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse({ ...results, query: 'slow' }))
    })
    expect(await screen.findByRole('heading', { level: 3, name: 'Tasks' })).toBeInTheDocument()
  })
})
