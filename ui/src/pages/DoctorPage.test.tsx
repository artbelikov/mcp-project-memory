import { act, fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { ViewerDoctorHealResult, ViewerDoctorReport } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import DoctorPage from './DoctorPage'
import { createFetch, headerToken, renderPage } from './sessionReviewTestUtils'

const healthyReport: ViewerDoctorReport = {
  operation: 'project_doctor',
  readOnly: true,
  healthy: true,
  blockers: 0,
  warnings: 0,
  versions: { server: '0.3.0', schema: 21 },
  profile: 'full',
  policy: { reviewGate: 'warn', readinessGate: 'enforce' },
  project: { id: 'project-123', name: 'Demo Project' },
  catalog: ['db-integrity', 'broken-references'],
  checks: [
    {
      id: 'db-integrity',
      code: 'db-integrity',
      status: 'ok',
      count: 0,
      counts: { issues: 0 },
      examples: [],
      message: 'Database integrity is clean',
      action: 'No action needed',
    },
  ],
  drift: {},
}

const issueReport: ViewerDoctorReport = {
  ...healthyReport,
  healthy: false,
  blockers: 1,
  warnings: 1,
  checks: [
    {
      id: 'broken-references',
      code: 'broken-references',
      status: 'error',
      count: 3,
      counts: { missing: 3, ok: 4 },
      examples: [
        { kind: 'fact', ref: 'F99', detail: 'missing task T404' },
        { kind: 'task', ref: 'T50', detail: 'dangling dependency' },
      ],
      message: '3 broken references found',
      action: 'Run project_doctor to repair broken references.',
    },
    {
      id: 'stale-handoffs',
      code: 'stale-handoffs',
      status: 'warn',
      count: 2,
      counts: { stale: 2 },
      examples: [{ scope: 'global', updatedAt: '2026-01-01' }],
      message: '2 stale handoffs found',
      action: null,
    },
  ],
  drift: { branch: 'main', head: 'abc123' },
}

const emptyReport: ViewerDoctorReport = {
  ...healthyReport,
  catalog: [],
  checks: [],
}

const healResult: ViewerDoctorHealResult = {
  operation: 'project_heal',
  readOnly: false,
  healed: [
    {
      checkId: 'fts-mismatch',
      action: 'rebuild-fts',
      status: 'healed',
      count: 1,
      message: 'Rebuilt the facts FTS index (1 parity issue(s) cleared).',
    },
  ],
  healedCount: 1,
  failedCount: 0,
  report: healthyReport,
}

describe('DoctorPage', () => {
  beforeEach(() => {
    window.history.replaceState(null, '', '/doctor')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders a healthy summary, project metadata, policy defaults and checks', async () => {
    const { calls, fetchImpl } = createFetch(() => jsonResponse(healthyReport))
    renderPage(<DoctorPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Doctor' })).toBeInTheDocument()
    expect(await screen.findByText('healthy')).toBeInTheDocument()
    expect(screen.getByText('No blocking issues')).toBeInTheDocument()
    expect(screen.getByText('Demo Project')).toBeInTheDocument()
    expect(screen.getByText('project-123')).toBeInTheDocument()
    expect(screen.getByText('0.3.0')).toBeInTheDocument()
    expect(screen.getByText('21')).toBeInTheDocument()
    expect(screen.getByText('full')).toBeInTheDocument()
    expect(
      screen.getByText('Policy (viewer defaults): review=warn, readiness=enforce'),
    ).toBeInTheDocument()
    expect(screen.getByText('Check catalog (2)')).toBeInTheDocument()
    expect(screen.getByText('Checks (1)')).toBeInTheDocument()
    expect(screen.getByText('Database integrity is clean')).toBeInTheDocument()
    expect(screen.getAllByText('db-integrity').length).toBeGreaterThan(0)
    expect(screen.getByText('issues:')).toBeInTheDocument()
    expect(screen.getByText('No examples reported.')).toBeInTheDocument()
    expect(screen.getByText('Recovery guidance')).toBeInTheDocument()
    expect(screen.getByText('No action needed')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Heal issues' })).toBeDisabled()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/doctor')
    expect(headerToken(calls[0])).toBe('tok')
  })

  it('renders an issues summary and every check with counts, examples and guidance in order', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(issueReport))
    const { container } = renderPage(<DoctorPage />, fetchImpl)

    expect(await screen.findByText('unhealthy')).toBeInTheDocument()
    expect(screen.getByText('2 issues found')).toBeInTheDocument()
    expect(screen.getByText('Checks (2)')).toBeInTheDocument()
    expect(screen.getAllByText('broken-references').length).toBeGreaterThan(0)
    expect(screen.getAllByText('stale-handoffs').length).toBeGreaterThan(0)
    expect(screen.getByText('error')).toBeInTheDocument()
    expect(screen.getByText('warn')).toBeInTheDocument()
    expect(screen.getByText('3 broken references found')).toBeInTheDocument()
    expect(screen.getByText('2 stale handoffs found')).toBeInTheDocument()
    expect(screen.getByText('missing:')).toBeInTheDocument()
    expect(screen.getByText('ok:')).toBeInTheDocument()
    expect(screen.getByText('stale:')).toBeInTheDocument()
    expect(screen.getByText('4')).toBeInTheDocument()
    expect(screen.getAllByText('3').length).toBeGreaterThan(0)
    expect(screen.getAllByText('2').length).toBeGreaterThan(0)
    expect(screen.getAllByText('Recovery guidance')).toHaveLength(2)
    expect(screen.getByText('Run project_doctor to repair broken references.')).toBeInTheDocument()
    expect(screen.getByText('No recovery guidance.')).toBeInTheDocument()

    const preTexts = Array.from(container.querySelectorAll('pre')).map((node) => node.textContent)
    expect(preTexts.some((text) => text?.includes('F99'))).toBe(true)
    expect(preTexts.some((text) => text?.includes('missing task T404'))).toBe(true)
    expect(preTexts.some((text) => text?.includes('dangling dependency'))).toBe(true)
    expect(preTexts.some((text) => text?.includes('2026-01-01'))).toBe(true)
    expect(preTexts.some((text) => text?.includes('abc123'))).toBe(true)

    const content = container.textContent ?? ''
    expect(content.indexOf('3 broken references found')).toBeLessThan(
      content.indexOf('2 stale handoffs found'),
    )
    expect(screen.getByText('Drift')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Heal issues' })).toBeEnabled()
  })

  it('posts a heal request, shows the healed actions and refreshes the report', async () => {
    let healed = false
    const { calls, fetchImpl } = createFetch((url, init) => {
      if (url === '/api/doctor/heal' && init.method === 'POST') {
        healed = true
        return jsonResponse(healResult)
      }
      return jsonResponse(healed ? healthyReport : issueReport)
    })
    renderPage(<DoctorPage />, fetchImpl)

    const button = await screen.findByRole('button', { name: 'Heal issues' })
    expect(button).toBeEnabled()
    fireEvent.click(button)

    expect(await screen.findByText('Healed 1 issue')).toBeInTheDocument()
    expect(
      screen.getByText('Rebuilt the facts FTS index (1 parity issue(s) cleared).'),
    ).toBeInTheDocument()
    expect(screen.getByText('The doctor report is now healthy.')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('No blocking issues')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: 'Heal issues' })).toBeDisabled()

    const healCall = calls.find((call) => call.url === '/api/doctor/heal')
    expect(healCall?.init.method).toBe('POST')
    expect(headerToken(healCall)).toBe('tok')
    expect(calls.filter((call) => call.url === '/api/doctor')).toHaveLength(2)
  })

  it('reports when no issues are auto-healable and when healing fails', async () => {
    const unattended: ViewerDoctorHealResult = {
      ...healResult,
      healed: [],
      healedCount: 0,
      report: issueReport,
    }
    const first = createFetch((url, init) => {
      if (url === '/api/doctor/heal' && init.method === 'POST') return jsonResponse(unattended)
      return jsonResponse(issueReport)
    })
    const firstRender = renderPage(<DoctorPage />, first.fetchImpl)
    fireEvent.click(await screen.findByRole('button', { name: 'Heal issues' }))
    expect(await screen.findByText('No automatically healable issues')).toBeInTheDocument()
    expect(
      screen.getByText('The doctor did not find any issues it can repair safely.'),
    ).toBeInTheDocument()
    expect(
      screen.getByText('1 blocker(s) and 1 warning(s) remain and require manual recovery.'),
    ).toBeInTheDocument()
    firstRender.unmount()

    const failing = createFetch((url, init) => {
      if (url === '/api/doctor/heal' && init.method === 'POST') {
        return jsonResponse({ error: { code: 'db-busy', message: 'database is busy' } }, 409)
      }
      return jsonResponse(issueReport)
    })
    renderPage(<DoctorPage />, failing.fetchImpl)
    fireEvent.click(await screen.findByRole('button', { name: 'Heal issues' }))
    expect(await screen.findByText('Heal failed')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
  })

  it('shows an explicit empty state when no checks are reported', async () => {
    const { fetchImpl } = createFetch(() => jsonResponse(emptyReport))
    renderPage(<DoctorPage />, fetchImpl)

    expect(await screen.findByText('No diagnostic checks reported')).toBeInTheDocument()
    expect(screen.getByText('The doctor response did not include any checks.')).toBeInTheDocument()
    expect(screen.getByText('No blocking issues')).toBeInTheDocument()
  })

  it('shows loading and error states with retry', async () => {
    const pending = deferred<Response>()
    const loading = createFetch(() => pending.promise)
    const loadingRender = renderPage(<DoctorPage />, loading.fetchImpl)
    expect(screen.getByRole('status', { name: 'Loading doctor report' })).toBeInTheDocument()
    await act(async () => {
      pending.resolve(jsonResponse(healthyReport))
      await Promise.resolve()
    })
    expect(await screen.findByText('No blocking issues')).toBeInTheDocument()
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
      return jsonResponse(healthyReport)
    })
    renderPage(<DoctorPage />, failing.fetchImpl)
    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('database is busy')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('No blocking issues')).toBeInTheDocument()
  })
})
