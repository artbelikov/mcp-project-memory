import { act, fireEvent, screen } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { ReviewDetail } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import ReviewDetailPage from './ReviewDetailPage'
import { createFetch, headerToken, renderPage } from './sessionReviewTestUtils'

const reviewDetailFixture: ReviewDetail = {
  review: {
    ref: 'CR44',
    taskId: 'T50',
    cycle: 4,
    round: 5,
    phase: 'verified',
    risk: 'high',
    baseRef: 'main',
    baseSha: 'base-sha',
    headSha: 'head-sha',
    diffHash: 'diff-hash',
    changedPaths: ['ui/src/pages/SessionDetailPage.tsx'],
    oracle: 'oracle text',
    reviewer: 'reviewer-1',
    reviewers: ['reviewer-1', 'reviewer-2'],
    freshContext: true,
    summary: 'Review passed with notes.',
    verdict: 'verified-with-waivers',
    decisionRef: 'D10',
    taskSpecHash: 'spec-hash',
    taskSpecSnapshot: 'spec-snapshot',
    criteriaHash: 'criteria-hash',
    requirementsHash: 'requirements-hash',
    readinessRevision: 4,
    linesChanged: 12,
    riskJustification: null,
    legacy: false,
    verificationOnly: false,
    revokedAt: null,
    revokedReason: null,
    createdAt: '2026-02-01T09:00:00Z',
    updatedAt: '2026-02-01T10:00:00Z',
    closedAt: '2026-02-01T11:00:00Z',
  },
  task: {
    id: 'T50',
    title: 'Implement viewer pages',
    status: 'done',
    archivedAt: null,
    kind: 'active',
    historical: false,
    archived: false,
    tombstone: false,
    tombstoneSource: null,
    tombstoneCreatedAt: null,
  },
  findings: [
    {
      id: 1,
      reviewRef: 'CR44',
      round: 5,
      seq: 1,
      fingerprint: 'fp-1',
      classKey: 'null-deref',
      lens: 'correctness',
      severity: 'major',
      status: 'fixed',
      title: 'Handle missing metadata',
      file: 'ui/src/pages/SessionDetailPage.tsx',
      line: 42,
      claim: 'Missing metadata crashes rendering',
      failureMode: 'null metadata -> throw',
      evidence: 'const versions = metadata.versions',
      introducedByDiff: true,
      confidence: 0.9,
      refuter: 'refuter-a',
      rebuttal: 'fixed in later round',
      votesFor: 3,
      votesAgainst: 0,
      oneFactThatWouldOverturn: 'metadata is always present',
      classScan: 'checked all metadata usage',
      resolution: 'resolved-in-code',
      decisionRef: 'D10',
      fixedRound: 6,
      createdAt: '2026-02-01T09:10:00Z',
      updatedAt: '2026-02-01T09:20:00Z',
      closedAt: '2026-02-01T09:30:00Z',
      ref: 'CR44#1',
      refutations: [
        {
          id: 11,
          reviewRef: 'CR44',
          findingId: 1,
          round: 5,
          refuter: 'skeptic-1',
          verdict: 'confirmed',
          reasoning: 'Crash is reproducible',
          killStrategy: 'none',
          evidence: 'stack trace output',
          severity: 'major',
          oneFactThatWouldOverturn: 'guard present',
          repro: 'pnpm test',
          createdAt: '2026-02-01T09:15:00Z',
        },
      ],
    },
  ],
  checks: [
    {
      id: 101,
      reviewRef: 'CR44',
      round: 5,
      name: 'lint',
      command: 'pnpm lint',
      exitCode: 0,
      outputDigest: 'digest-lint',
      outputExcerpt: 'lint clean output',
      headSha: 'head-sha',
      diffHash: 'diff-hash',
      createdAt: '2026-02-01T09:40:00Z',
    },
    {
      id: 102,
      reviewRef: 'CR44',
      round: 5,
      name: 'test',
      command: 'pnpm test',
      exitCode: 1,
      outputDigest: null,
      outputExcerpt: 'one test failed output',
      headSha: 'head-sha',
      diffHash: 'diff-hash',
      createdAt: '2026-02-01T09:41:00Z',
    },
  ],
  coverage: [
    {
      id: 201,
      reviewRef: 'CR44',
      round: 5,
      lens: 'correctness',
      filesExamined: 'ui/src/pages/*.tsx',
      result: 'clean',
      evidence: 'reviewed all pages',
      createdAt: '2026-02-01T09:45:00Z',
      updatedAt: '2026-02-01T09:46:00Z',
    },
  ],
  criteria: {
    structured: true,
    required: ['AC1', 'AC2'],
    verified: ['AC1'],
    unverified: ['AC2'],
    exceptions: [{ criterionRef: 'AC2', decisionRef: 'D10' }],
    items: [
      {
        criterionRef: 'AC1',
        text: 'Sessions page lists sessions',
        required: true,
        status: 'verified',
        round: 5,
        evidence: 'session tests pass',
        decisionRef: null,
      },
      {
        criterionRef: 'AC2',
        text: 'Unknown id shows not found',
        required: true,
        status: 'unverified',
        round: null,
        evidence: null,
        decisionRef: 'D10',
      },
    ],
    blockers: [{ code: 'criteria-unverified', message: 'AC2 is unverified' }],
    warnings: [{ code: 'criteria-warning', message: 'AC2 has an exception' }],
  },
  requirements: {
    risk: 'high',
    lenses: ['correctness', 'tests'],
    freshContextRequired: true,
    reviewerCount: 2,
    checksRequired: true,
    selfReviewSummary: false,
    blockConfirmations: 2,
    requiresReadiness: true,
    requiresDecisionForExempt: true,
    missing: ['tests lens coverage'],
  },
  reconciliation: {
    mode: 'strict',
    readinessRevision: 4,
    readinessGap: null,
    promised: [
      {
        command: 'pnpm test',
        normalizedCommand: 'pnpm test',
        state: 'failed',
        checkId: 102,
        checkName: 'test',
        round: 5,
        headSha: 'head-sha',
        diffHash: 'diff-hash',
        exitCode: 1,
        reason: 'exit 1',
      },
    ],
    missingChecks: ['pnpm typecheck'],
    failedChecks: ['pnpm test'],
    staleChecks: [],
    coverageFindingsGaps: ['correctness findings gap'],
    decisionGaps: ['D10 waiver note'],
    checkGaps: [],
    coverageGaps: [],
    blockers: [{ code: 'check-failed', message: 'test check failed' }],
    warnings: [{ code: 'decision-gap', message: 'waiver note pending' }],
  },
  gate: {
    canComplete: false,
    blockers: [{ code: 'tests-failed', message: 'Tests must pass' }],
    warnings: [{ code: 'criteria-exception', message: 'AC2 exception must be documented' }],
  },
}

describe('ReviewDetailPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/reviews/CR44')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders review metadata, task info and risk policy', async () => {
    const { calls, fetchImpl } = createFetch(() => jsonResponse(reviewDetailFixture))
    renderPage(<ReviewDetailPage />, fetchImpl, { ref: 'CR44' })

    expect(
      await screen.findByRole('heading', { level: 2, name: 'Review detail' }),
    ).toBeInTheDocument()
    expect(await screen.findByText('CR44')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'T50' })).toHaveAttribute('href', '/tasks/T50')
    expect(screen.getByText('Implement viewer pages')).toBeInTheDocument()
    expect(screen.getByText('done')).toBeInTheDocument()
    expect(screen.getByText('active')).toBeInTheDocument()
    expect(screen.getAllByText('high').length).toBeGreaterThan(0)
    expect(screen.getByText('verified-with-waivers')).toBeInTheDocument()
    expect(screen.getByText('reviewer-1')).toBeInTheDocument()
    expect(screen.getByText('reviewer-1, reviewer-2')).toBeInTheDocument()
    expect(screen.getByText('Review passed with notes.')).toBeInTheDocument()
    expect(screen.getByText('2026-02-01T09:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('2026-02-01T10:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('2026-02-01T11:00:00Z')).toBeInTheDocument()
    expect(screen.getByText('correctness, tests')).toBeInTheDocument()
    expect(screen.getByText('tests lens coverage')).toBeInTheDocument()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/reviews/CR44')
    expect(headerToken(calls[0])).toBe('tok')
  })

  it('renders findings with their refutations', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(reviewDetailFixture))
    const { container } = renderPage(<ReviewDetailPage />, fetchImpl, { ref: 'CR44' })
    await screen.findByText('Handle missing metadata')

    expect(screen.getByText('CR44#1')).toBeInTheDocument()
    expect(screen.getAllByText('major').length).toBeGreaterThan(0)
    expect(screen.getByText('fixed')).toBeInTheDocument()
    expect(screen.getByText('ui/src/pages/SessionDetailPage.tsx:42')).toBeInTheDocument()
    expect(screen.getByText('Missing metadata crashes rendering')).toBeInTheDocument()
    expect(screen.getByText('null metadata -> throw')).toBeInTheDocument()
    expect(screen.getByText('fixed in later round')).toBeInTheDocument()
    expect(screen.getByText('null-deref')).toBeInTheDocument()
    expect(screen.getByText('resolved-in-code')).toBeInTheDocument()
    expect(screen.getByText('Refutations (1)')).toBeInTheDocument()
    expect(screen.getByText('skeptic-1')).toBeInTheDocument()
    expect(screen.getByText('confirmed')).toBeInTheDocument()
    expect(screen.getByText('Crash is reproducible')).toBeInTheDocument()
    expect(screen.getByText('none')).toBeInTheDocument()
    expect(screen.getByText('stack trace output')).toBeInTheDocument()
    expect(screen.getByText('guard present')).toBeInTheDocument()
    expect(screen.getAllByText('pnpm test').length).toBeGreaterThan(0)

    const preTexts = Array.from(container.querySelectorAll('pre')).map((node) => node.textContent)
    expect(preTexts.some((text) => text?.includes('const versions = metadata.versions'))).toBe(true)
  })

  it('renders checks, coverage, criteria verification and the completion gate', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(reviewDetailFixture))
    const { container } = renderPage(<ReviewDetailPage />, fetchImpl, { ref: 'CR44' })
    await screen.findByText('Checks (2)')

    expect(screen.getByText('pnpm lint')).toBeInTheDocument()
    expect(screen.getByText('pass')).toBeInTheDocument()
    expect(screen.getByText('fail')).toBeInTheDocument()
    expect(screen.getByText('lint clean output')).toBeInTheDocument()
    expect(screen.getByText('ui/src/pages/*.tsx')).toBeInTheDocument()
    expect(screen.getByText('clean')).toBeInTheDocument()
    expect(screen.getByText('reviewed all pages')).toBeInTheDocument()
    expect(screen.getByText('Sessions page lists sessions')).toBeInTheDocument()
    expect(screen.getByText('Unknown id shows not found')).toBeInTheDocument()
    expect(screen.getByText('AC1, AC2')).toBeInTheDocument()
    expect(screen.getByText('AC2 (D10)')).toBeInTheDocument()
    expect(screen.getByText('criteria-unverified')).toBeInTheDocument()
    expect(screen.getByText('AC2 is unverified')).toBeInTheDocument()
    expect(screen.getByText('criteria-warning')).toBeInTheDocument()
    expect(screen.getByText('AC2 has an exception')).toBeInTheDocument()
    expect(screen.getByText('Cannot complete')).toBeInTheDocument()
    expect(screen.getByText('Completion is blocked.')).toBeInTheDocument()
    expect(screen.getByText('tests-failed')).toBeInTheDocument()
    expect(screen.getByText('Tests must pass')).toBeInTheDocument()
    expect(screen.getByText('criteria-exception')).toBeInTheDocument()
    expect(screen.getByText('pnpm typecheck')).toBeInTheDocument()
    expect(screen.getByText('test check failed')).toBeInTheDocument()
    expect(screen.getByText('waiver note pending')).toBeInTheDocument()
    const preTexts = Array.from(container.querySelectorAll('pre')).map((node) => node.textContent)
    expect(preTexts.some((text) => text?.includes('lint clean output'))).toBe(true)
    expect(preTexts.some((text) => text?.includes('one test failed output'))).toBe(true)
  })

  it('handles empty findings, checks, coverage and criteria safely', async () => {
    const sparse = {
      ...reviewDetailFixture,
      findings: [],
      checks: [],
      coverage: [],
      criteria: {
        structured: false,
        required: [],
        verified: [],
        unverified: [],
        exceptions: [],
        items: [],
        blockers: [],
        warnings: [],
      },
      gate: { canComplete: true, blockers: [], warnings: [] },
    }
    const { fetchImpl } = createFetch(() => jsonResponse(sparse))
    renderPage(<ReviewDetailPage />, fetchImpl, { ref: 'CR44' })

    expect(await screen.findByText('No findings recorded')).toBeInTheDocument()
    expect(screen.getByText('No checks recorded.')).toBeInTheDocument()
    expect(screen.getByText('No coverage rows recorded.')).toBeInTheDocument()
    expect(screen.getByText('No criteria items recorded.')).toBeInTheDocument()
    expect(screen.getByText('Can complete')).toBeInTheDocument()
    expect(screen.getByText('All completion checks passed.')).toBeInTheDocument()
  })

  it('shows a not-found state for unknown review refs', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse({ error: { code: 'not-found', message: 'review not found' } }, 404, 'Not Found'),
    )
    renderPage(<ReviewDetailPage />, fetchImpl, { ref: 'CR404' })

    expect(await screen.findByText('Review not found')).toBeInTheDocument()
    expect(screen.getByText('No review matches "CR404".')).toBeInTheDocument()
    expect(screen.getByRole('link', { name: 'Back to reviews' })).toHaveAttribute(
      'href',
      '/reviews',
    )
  })

  it('shows loading and error states with retry', async () => {
    const pending = deferred<Response>()
    const loading = createFetch(() => pending.promise)
    const loadingRender = renderPage(<ReviewDetailPage />, loading.fetchImpl, { ref: 'CR44' })
    expect(screen.getByRole('status', { name: 'Loading review' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(reviewDetailFixture))
      await Promise.resolve()
    })
    expect(await screen.findByText('Handle missing metadata')).toBeInTheDocument()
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
      return jsonResponse(reviewDetailFixture)
    })
    renderPage(<ReviewDetailPage />, failing.fetchImpl, { ref: 'CR44' })
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Handle missing metadata')).toBeInTheDocument()
  })
})
