import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { Fact, FactProjection, FactSearchHit } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import FactsPage from './FactsPage'
import {
  createFetchRecorder,
  createViewerClient,
  headerValue,
  renderPage,
  searchParamsOf,
} from './pageTestUtils'

function makeFact(overrides: Partial<Fact> = {}): Fact {
  return {
    ref: 'F1',
    kind: 'gotcha',
    title: 'Fact title',
    body: 'Fact body',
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
    ...overrides,
  }
}

function toProjection(fact: Fact): FactProjection {
  return { ...fact, bodyChars: fact.body.length, bodyTruncated: false }
}

function toHit(fact: Fact, snippet: string): FactSearchHit {
  return { ...toProjection(fact), rank: 1.5, snippet }
}

const currentFacts = [
  makeFact({
    ref: 'F1',
    kind: 'gotcha',
    title: 'Cache can go stale',
    stale: true,
    needsVerification: true,
    conflict: true,
    conflictsWith: ['F9'],
    status: 'current',
  }),
  makeFact({
    ref: 'F2',
    kind: 'api-fact',
    title: 'Disputed fact',
    origin: 'user',
    disputed: true,
    qualified: true,
    status: 'disputed',
  }),
  makeFact({
    ref: 'F3',
    kind: 'insight',
    title: 'Expired fact',
    expired: true,
    status: 'expired',
  }),
  makeFact({
    ref: 'F4',
    kind: 'note',
    title: 'Future fact',
    origin: 'user',
    future: true,
    status: 'future',
  }),
  makeFact({
    ref: 'F5',
    kind: 'api-fact',
    title: 'Superseded fact',
    superseded: true,
    status: 'superseded',
  }),
]

function factPage(
  facts: Fact[],
  extra: { total?: number; nextCursor?: string | null; truncated?: boolean } = {},
) {
  return {
    facts: facts.map(toProjection),
    total: extra.total ?? facts.length,
    nextCursor: extra.nextCursor ?? null,
    truncated: extra.truncated ?? false,
  }
}

describe('FactsPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/facts')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('lists current facts with kind, origin, lifecycle, conflict and stale markers', async () => {
    const page = factPage(currentFacts)
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(page))
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Cache can go stale')).toBeInTheDocument()
    expect(calls[0]?.url).toBe('/api/facts?limit=25')
    expect(headerValue(calls[0], 'X-Viewer-Token')).toBe('tok')

    expect(screen.getByRole('link', { name: 'F1' })).toHaveAttribute('href', '/facts/F1')
    expect(screen.getByText('current')).toBeInTheDocument()
    expect(screen.getByText('Stale')).toBeInTheDocument()
    expect(screen.getByText('Needs verification')).toBeInTheDocument()
    expect(screen.getByText('Conflict')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'F9' })).toHaveAttribute('href', '/facts/F9')

    expect(screen.getByText('disputed')).toBeInTheDocument()
    expect(screen.getByText('Disputed')).toBeInTheDocument()
    expect(screen.getByText('Qualified')).toBeInTheDocument()
    expect(screen.getByText('expired')).toBeInTheDocument()
    expect(screen.getByText('Expired')).toBeInTheDocument()
    expect(screen.getByText('future')).toBeInTheDocument()
    expect(screen.getByText('Future')).toBeInTheDocument()
    expect(screen.getByText('superseded')).toBeInTheDocument()
    expect(screen.getByText('Superseded')).toBeInTheDocument()

    expect(screen.getAllByText('gotcha').length).toBeGreaterThan(0)
    expect(screen.getAllByText('api-fact').length).toBeGreaterThan(0)
    expect(screen.getAllByText('insight').length).toBeGreaterThan(0)
    expect(screen.getAllByText('note').length).toBeGreaterThan(0)
    expect(screen.getAllByText('agent').length).toBeGreaterThan(0)
    expect(screen.getByText('Disputed fact')).toBeInTheDocument()
  })

  it('toggles include history and requests includeHistory=true', async () => {
    const historyFact = makeFact({
      ref: 'F6',
      title: 'Historical fact',
      superseded: true,
      status: 'superseded',
    })
    const { calls, fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(
        url.includes('includeHistory=true')
          ? factPage([...currentFacts, historyFact])
          : factPage(currentFacts),
      ),
    )
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Cache can go stale')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('switch', { name: 'Include history' }))

    await waitFor(() =>
      expect(calls.some((call) => call.url === '/api/facts?limit=25&includeHistory=true')).toBe(
        true,
      ),
    )
    expect(await screen.findByText('Historical fact')).toBeInTheDocument()
  })

  it('pages through facts with cursors and shows truncation', async () => {
    const firstFact = makeFact({ ref: 'F1', title: 'First fact' })
    const secondFact = makeFact({ ref: 'F2', title: 'Second fact' })
    const pageOne = factPage([firstFact], { total: 2, nextCursor: 'next-1', truncated: true })
    const pageTwo = factPage([secondFact], { total: 2, nextCursor: null, truncated: false })
    const { calls, fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.includes('cursor=next-1') ? pageTwo : pageOne),
    )
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('First fact')).toBeInTheDocument()
    expect(screen.getByText('Page 1 · 2 total')).toBeInTheDocument()
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('Second fact')).toBeInTheDocument()
    expect(calls.some((call) => call.url === '/api/facts?limit=25&cursor=next-1')).toBe(true)
    expect(screen.getByText('Page 2 · 2 total')).toBeInTheDocument()
    expect(screen.queryByText(/Results are truncated/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(await screen.findByText('First fact')).toBeInTheDocument()
  })

  it('keeps the pager available when a later facts page is empty', async () => {
    const firstFact = makeFact({ ref: 'F1', title: 'First fact' })
    const pageOne = factPage([firstFact], { total: 1, nextCursor: 'next-1', truncated: true })
    const emptyPageTwo = factPage([], { total: 1, nextCursor: null, truncated: false })
    const { fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.includes('cursor=next-1') ? emptyPageTwo : pageOne),
    )
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('First fact')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Next' }))
    expect(await screen.findByText('No facts')).toBeInTheDocument()
    const previous = screen.getByRole('button', { name: 'Previous' })
    expect(previous).toBeEnabled()
    fireEvent.click(previous)
    expect(await screen.findByText('First fact')).toBeInTheDocument()
  })

  it('searches via /api/facts/search with the submitted query and renders snippets', async () => {
    const hitFact = makeFact({ ref: 'F7', title: 'Matching fact', kind: 'insight' })
    const searchPage = {
      facts: [toHit(hitFact, 'matched snippet text')],
      total: 1,
      nextCursor: null,
      truncated: false,
    }
    const { calls, fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.startsWith('/api/facts/search') ? searchPage : factPage(currentFacts)),
    )
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('Cache can go stale')).toBeInTheDocument()
    const searchInput = screen.getByRole('textbox', { name: 'Search facts' })
    fireEvent.change(searchInput, { target: { value: 'two words' } })
    const form = searchInput.closest('form')
    expect(form).not.toBeNull()
    if (form !== null) fireEvent.submit(form)

    expect(await screen.findByText('Matching fact')).toBeInTheDocument()
    expect(screen.getByText('matched snippet text')).toBeInTheDocument()
    const searchCall = calls.find((call) => call.url.startsWith('/api/facts/search'))
    expect(searchCall).toBeDefined()
    const params = searchParamsOf(searchCall?.url ?? '')
    expect(params.get('q')).toBe('two words')
    expect(params.get('limit')).toBe('25')
    expect(searchCall?.url).not.toContain('includeHistory')

    const clear = await screen.findByRole('button', { name: 'Clear' })
    fireEvent.click(clear)
    expect(await screen.findByText('Cache can go stale')).toBeInTheDocument()
    await waitFor(() =>
      expect(calls.filter((call) => call.url === '/api/facts?limit=25')).toHaveLength(2),
    )
  })

  it('shows explicit empty states for empty lists and empty searches', async () => {
    const empty = factPage([])
    const { fetchImpl } = createFetchRecorder((url) =>
      jsonResponse(url.startsWith('/api/facts/search') ? empty : factPage([])),
    )
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByText('No facts')).toBeInTheDocument()
    const searchInput = screen.getByRole('textbox', { name: 'Search facts' })
    fireEvent.change(searchInput, { target: { value: 'zzz' } })
    const form = searchInput.closest('form')
    if (form !== null) fireEvent.submit(form)

    expect(await screen.findByText('No facts match "zzz"')).toBeInTheDocument()
  })

  it('shows an error banner and retries', async () => {
    let attempts = 0
    const { calls, fetchImpl } = createFetchRecorder(() => {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse({ error: { code: 'boom', message: 'Facts unavailable' } }, 500, 'Error')
      }
      return jsonResponse(factPage(currentFacts))
    })
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Facts unavailable')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Cache can go stale')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toBe('/api/facts?limit=25')
  })

  it('shows a loading state while the request is pending', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetchRecorder(() => pending.promise)
    renderPage(<FactsPage />, createViewerClient(fetchImpl))

    expect(screen.getByRole('status', { name: 'Loading facts' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(factPage(currentFacts)))
    })
    expect(await screen.findByText('Cache can go stale')).toBeInTheDocument()
  })
})
