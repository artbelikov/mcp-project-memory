import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { Fact, FactDetail } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import FactDetailPage from './FactDetailPage'
import { createFetchRecorder, createViewerClient, headerValue, renderPage } from './pageTestUtils'

const baseFact: Fact = {
  ref: 'F1',
  kind: 'api-fact',
  title: 'Detailed fact',
  body: '## Details\n\nImportant **detail** body.',
  origin: 'user',
  confidence: 0.9,
  taskId: 'T5',
  supersedes: 'F0',
  validFrom: '2026-01-01',
  validTo: '2026-12-31',
  subject: 'storage',
  attribute: 'engine',
  value: 'sqlite',
  environment: 'prod',
  createdAt: '2026-03-01T00:00:00Z',
  stale: true,
  needsVerification: true,
  expired: false,
  future: false,
  superseded: true,
  disputed: true,
  qualified: true,
  conflict: true,
  conflictsWith: ['F9'],
  status: 'disputed',
}

const detail: FactDetail = {
  fact: baseFact,
  links: [
    {
      src: 'fact:F1',
      rel: 'affects',
      dst: 'task:T5',
      createdAt: '2026-01-02T00:00:00Z',
    },
    {
      src: 'fact:F1',
      rel: 'about',
      dst: 'entity:storage-layer',
      createdAt: '2026-01-03T00:00:00Z',
    },
    {
      src: 'fact:F1',
      rel: 'relates-to',
      dst: 'decision:D2',
      createdAt: '2026-01-04T00:00:00Z',
    },
    {
      src: 'fact:F1',
      rel: 'linked',
      dst: 'plan:scope',
      createdAt: '2026-01-05T00:00:00Z',
    },
    {
      src: 'fact:F1',
      rel: 'reviewed',
      dst: 'review:CR4',
      createdAt: '2026-01-06T00:00:00Z',
    },
  ],
  confirmations: [
    { confirmedAt: '2026-04-01T00:00:00Z', note: 'Still true' },
    { confirmedAt: '2026-05-01T00:00:00Z', note: null },
  ],
  events: [
    {
      id: 1,
      factRef: 'F1',
      action: 'confirm',
      targetRef: 'fact:F2',
      environment: 'prod',
      note: 'Re-verified',
      origin: 'agent',
      createdAt: '2026-04-02T00:00:00Z',
    },
  ],
  lastConfirmedAt: '2026-05-01T00:00:00Z',
}

const minimalFact: Fact = {
  ...baseFact,
  ref: 'F2',
  kind: 'note',
  title: 'Minimal fact',
  body: 'Plain body',
  origin: 'agent',
  taskId: null,
  supersedes: null,
  validFrom: null,
  validTo: null,
  subject: null,
  attribute: null,
  value: null,
  environment: null,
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
}

const minimalDetail: FactDetail = {
  fact: minimalFact,
  links: [],
  confirmations: [],
  events: [],
  lastConfirmedAt: null,
}

describe('FactDetailPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/facts/F1')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders body, metadata, typed links, confirmations and events', async () => {
    const { calls, fetchImpl } = createFetchRecorder(() => jsonResponse(detail))
    renderPage(<FactDetailPage />, createViewerClient(fetchImpl), { ref: 'F1' })

    expect(screen.getByRole('heading', { level: 2, name: 'Fact detail' })).toBeInTheDocument()
    expect(await screen.findByText('Detailed fact')).toBeInTheDocument()
    expect(calls[0]?.url).toBe('/api/facts/F1')
    expect(headerValue(calls[0], 'X-Viewer-Token')).toBe('tok')

    expect(screen.getByText('Details')).toBeInTheDocument()
    expect(screen.getByText('detail')).toBeInTheDocument()
    expect(screen.getByText(/body\./)).toBeInTheDocument()

    expect(screen.getByText('api-fact')).toBeInTheDocument()
    expect(screen.getByText('user')).toBeInTheDocument()
    expect(screen.getByText('0.9')).toBeInTheDocument()
    expect(screen.getByText('disputed')).toBeInTheDocument()
    expect(screen.getByText('Stale')).toBeInTheDocument()
    expect(screen.getByText('Needs verification')).toBeInTheDocument()
    expect(screen.getByText('Conflict')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'F9' })).toHaveAttribute('href', '/facts/F9')
    expect(screen.getByText('Disputed')).toBeInTheDocument()
    expect(screen.getByText('Qualified')).toBeInTheDocument()
    expect(screen.getByText('Superseded')).toBeInTheDocument()

    expect(screen.getByRole('link', { name: 'T5' })).toHaveAttribute('href', '/tasks/T5')
    expect(screen.getByRole('link', { name: 'F0' })).toHaveAttribute('href', '/facts/F0')
    expect(screen.getByText(/2026-01-01 to 2026-12-31/)).toBeInTheDocument()
    expect(screen.getByText('storage')).toBeInTheDocument()
    expect(screen.getByText('engine')).toBeInTheDocument()
    expect(screen.getByText('sqlite')).toBeInTheDocument()
    expect(screen.getByText('prod')).toBeInTheDocument()
    expect(screen.getByText('2026-03-01T00:00:00Z')).toBeInTheDocument()

    const srcLinks = screen.getAllByRole('link', { name: 'fact:F1' })
    expect(srcLinks).toHaveLength(5)
    for (const link of srcLinks) {
      expect(link).toHaveAttribute('href', '/facts/F1')
    }
    expect(screen.getByText('affects')).toBeInTheDocument()
    expect(screen.getByText('about')).toBeInTheDocument()
    expect(screen.getByText('relates-to')).toBeInTheDocument()
    expect(screen.getByText('linked')).toBeInTheDocument()
    expect(screen.getByText('reviewed')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'task:T5' })).toHaveAttribute('href', '/tasks/T5')
    expect(screen.getByRole('link', { name: 'decision:D2' })).toHaveAttribute(
      'href',
      '/decisions/D2',
    )
    expect(screen.getByRole('link', { name: 'plan:scope' })).toHaveAttribute('href', '/plan')
    expect(screen.getByRole('link', { name: 'review:CR4' })).toHaveAttribute('href', '/reviews/CR4')
    expect(screen.getByText('entity:storage-layer')).toBeInTheDocument()
    expect(screen.queryByRole('link', { name: 'entity:storage-layer' })).toBeNull()

    expect(screen.getByText(/Last confirmed: 2026-05-01T00:00:00Z/)).toBeInTheDocument()
    expect(screen.getByText('2026-04-01T00:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('Still true')).toBeInTheDocument()
    expect(screen.getByText('confirm')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'fact:F2' })).toHaveAttribute('href', '/facts/F2')
    expect(screen.getByText('Environment: prod')).toBeInTheDocument()
    expect(screen.getByText('Re-verified')).toBeInTheDocument()
    expect(screen.getByText('agent')).toBeInTheDocument()
    expect(screen.getByText('2026-04-02T00:00:00Z')).toBeInTheDocument()
  })

  it('renders empty messages for links, confirmations and events', async () => {
    const { fetchImpl } = createFetchRecorder(() => jsonResponse(minimalDetail))
    renderPage(<FactDetailPage />, createViewerClient(fetchImpl), { ref: 'F2' })

    expect(await screen.findByText('Minimal fact')).toBeInTheDocument()
    expect(screen.getByText('No typed links.')).toBeInTheDocument()
    expect(screen.getByText(/Last confirmed: never/)).toBeInTheDocument()
    expect(screen.getByText('No confirmations recorded.')).toBeInTheDocument()
    expect(screen.getByText('No events recorded.')).toBeInTheDocument()
    expect(screen.queryByRole('link')).toBeNull()
  })

  it('renders a not-found state with a link back for 404 responses', async () => {
    const { fetchImpl } = createFetchRecorder(() =>
      jsonResponse(
        { error: { code: 'not-found', message: 'Fact F404 was not found' } },
        404,
        'Not Found',
      ),
    )
    renderPage(<FactDetailPage />, createViewerClient(fetchImpl), { ref: 'F404' })

    expect(await screen.findByText('Fact not found')).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    const back = screen.getByRole('link', { name: 'Back to facts' })
    expect(back).toHaveAttribute('href', '/facts')
    fireEvent.click(back)
    expect(window.location.pathname).toBe('/facts')
  })

  it('shows an error banner for other failures and retries', async () => {
    let attempts = 0
    const { calls, fetchImpl } = createFetchRecorder(() => {
      attempts += 1
      if (attempts === 1) {
        return jsonResponse({ error: { code: 'boom', message: 'Fact unavailable' } }, 500, 'Error')
      }
      return jsonResponse(minimalDetail)
    })
    renderPage(<FactDetailPage />, createViewerClient(fetchImpl), { ref: 'F2' })

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Fact unavailable')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('Minimal fact')).toBeInTheDocument()
    expect(calls).toHaveLength(2)
    expect(calls[1]?.url).toBe('/api/facts/F2')
  })

  it('shows a loading state while the request is pending', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetchRecorder(() => pending.promise)
    renderPage(<FactDetailPage />, createViewerClient(fetchImpl), { ref: 'F1' })

    expect(screen.getByRole('status', { name: 'Loading fact' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(detail))
    })
    expect(await screen.findByText('Detailed fact')).toBeInTheDocument()
  })
})
