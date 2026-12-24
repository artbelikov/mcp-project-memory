import { describe, expect, it, vi } from 'vitest'
import { jsonResponse } from '../test/render'
import {
  describeViewerError,
  RequestVersionGuard,
  ViewerApiClient,
  ViewerApiError,
  type ViewerFetch,
} from './index'

function recordingFetch(response: () => Response) {
  const calls: { url: string; init: RequestInit }[] = []
  const fetchImpl: ViewerFetch = async (input, init) => {
    calls.push({ url: String(input), init: init ?? {} })
    return response()
  }
  return { calls, fetchImpl }
}

describe('ViewerApiClient', () => {
  it('sends X-Viewer-Token and Accept headers on API calls', async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      jsonResponse({ ok: true, dbName: 'harness.db' }),
    )
    const client = new ViewerApiClient({ token: 'tok-1', fetchImpl })

    await client.health()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/health')
    expect(calls[0]?.init.method).toBe('GET')
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers['X-Viewer-Token']).toBe('tok-1')
    expect(headers.Accept).toBe('application/json')
  })

  it('encodes query parameters and skips empty values', async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      jsonResponse({ tasks: [], total: 0, nextCursor: null, truncated: false }),
    )
    const client = new ViewerApiClient({ token: 'tok-1', fetchImpl })

    await client.tasks({
      status: 'blocked',
      includeArchived: true,
      limit: 5,
      cursor: 'next',
    })
    await client.facts({ limit: undefined, cursor: '', includeHistory: false })

    expect(calls[0]?.url).toBe('/api/tasks?status=blocked&includeArchived=true&limit=5&cursor=next')
    expect(calls[1]?.url).toBe('/api/facts?includeHistory=false')
  })

  it('encodes record identifiers as path segments', async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      jsonResponse({ task: {}, dependsOn: [], dependents: [] }),
    )
    const client = new ViewerApiClient({ token: 'tok-1', fetchImpl })

    await client.task('T/1 2')

    expect(calls[0]?.url).toBe('/api/tasks/T%2F1%202')
  })

  it('posts doctor heal requests with the token header', async () => {
    const { calls, fetchImpl } = recordingFetch(() =>
      jsonResponse({ operation: 'project_heal', readOnly: false, healed: [] }),
    )
    const client = new ViewerApiClient({ token: 'tok-1', fetchImpl })

    await client.healDoctor()

    expect(calls).toHaveLength(1)
    expect(calls[0]?.url).toBe('/api/doctor/heal')
    expect(calls[0]?.init.method).toBe('POST')
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers['X-Viewer-Token']).toBe('tok-1')
    expect(headers.Accept).toBe('application/json')
  })

  it('requests markdown export as text with the token header', async () => {
    const { calls, fetchImpl } = recordingFetch(() => jsonResponse('# Plan\n', 200))
    const client = new ViewerApiClient({ token: 'tok-1', fetchImpl })

    const markdown = await client.planExport()

    expect(markdown).toBe('# Plan\n')
    const headers = calls[0]?.init.headers as Record<string, string>
    expect(headers.Accept).toBe('text/markdown')
    expect(headers['X-Viewer-Token']).toBe('tok-1')
  })

  it('turns an error envelope into ViewerApiError with 401 guidance', async () => {
    const { fetchImpl } = recordingFetch(() =>
      jsonResponse(
        { error: { code: 'unauthorized', message: 'valid token required' } },
        401,
        'Unauthorized',
      ),
    )
    const client = new ViewerApiClient({ token: 'bad', fetchImpl })

    const error = await client.health().catch((caught: unknown) => caught)

    expect(error).toBeInstanceOf(ViewerApiError)
    const apiError = error as ViewerApiError
    expect(apiError.status).toBe(401)
    expect(apiError.code).toBe('unauthorized')
    expect(apiError.message).toBe('valid token required')
    expect(apiError.guidance).toContain('Reopen the viewer using the URL printed by the viewer CLI')
    expect(describeViewerError(apiError).guidance).toBe(apiError.guidance)
  })

  it('gives 403 and 409 actionable guidance and handles non-JSON errors', async () => {
    const forbidden = new ViewerApiClient({
      token: 'tok',
      fetchImpl: async () => jsonResponse({ error: { code: 'forbidden', message: 'Host' } }, 403),
    })
    const busy = new ViewerApiClient({
      token: 'tok',
      fetchImpl: async () => jsonResponse({ error: { code: 'db-busy', message: 'locked' } }, 409),
    })
    const broken = new ViewerApiClient({
      token: 'tok',
      fetchImpl: async () =>
        ({
          ok: false,
          status: 500,
          statusText: 'Internal Server Error',
          json: async () => {
            throw new SyntaxError('not json')
          },
        }) as unknown as Response,
    })

    await expect(forbidden.health()).rejects.toMatchObject({
      status: 403,
      guidance: expect.stringContaining('loopback Host headers'),
    })
    await expect(busy.health()).rejects.toMatchObject({
      status: 409,
      guidance: expect.stringContaining('retry'),
    })
    await expect(broken.health()).rejects.toMatchObject({
      status: 500,
      code: 'http-500',
      message: 'Internal Server Error',
    })
  })

  it('rejects an empty token without calling fetch', async () => {
    const fetchImpl = vi.fn()
    const client = new ViewerApiClient({
      token: '',
      fetchImpl: fetchImpl as unknown as ViewerFetch,
    })

    await expect(client.health()).rejects.toMatchObject({
      status: null,
      code: 'missing-token',
    })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('forwards abort signals so callers can cancel requests', async () => {
    const fetchImpl: ViewerFetch = (_input, init) =>
      new Promise((_resolve, reject) => {
        const signal = init?.signal
        const abort = (): void => reject(new DOMException('aborted', 'AbortError'))
        if (signal?.aborted === true) abort()
        else signal?.addEventListener('abort', abort, { once: true })
      })
    const client = new ViewerApiClient({ token: 'tok', fetchImpl })
    const controller = new AbortController()

    const pending = client.health(controller.signal)
    controller.abort()

    await expect(pending).rejects.toMatchObject({ name: 'AbortError' })
  })
})

describe('RequestVersionGuard', () => {
  it('only treats the newest version as current and invalidates on demand', () => {
    const guard = new RequestVersionGuard()
    const first = guard.next()
    const second = guard.next()

    expect(guard.isCurrent(first)).toBe(false)
    expect(guard.isCurrent(second)).toBe(true)

    guard.invalidate()
    expect(guard.isCurrent(second)).toBe(false)
  })
})
