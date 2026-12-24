import type { ReactElement } from 'react'
import { ViewerApiClient, type ViewerFetch } from '../api/client'
import { ViewerClientProvider } from '../api/clientContext'
import { RefreshProvider } from '../api/refresh'
import { type RouteParams, RouteParamsProvider, RouterProvider } from '../app/router'
import { renderWithMantine } from '../test/render'

export type FetchCall = { url: string; init: RequestInit }

export function createFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: FetchCall[] = []
  const fetchImpl: ViewerFetch = async (input, init) => {
    const url = String(input)
    const requestInit = init ?? {}
    calls.push({ url, init: requestInit })
    return handler(url, requestInit)
  }
  return { calls, fetchImpl }
}

export function tokenFromCall(call: FetchCall | undefined): string | null {
  const headers = call?.init.headers
  if (headers === undefined) return null
  if (headers instanceof Headers) return headers.get('X-Viewer-Token')
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === 'x-viewer-token')
    return found?.[1] ?? null
  }
  const record = headers as Record<string, string>
  return record['X-Viewer-Token'] ?? record['x-viewer-token'] ?? null
}

export function renderPage(
  ui: ReactElement,
  fetchImpl: ViewerFetch,
  options: { params?: RouteParams; token?: string } = {},
) {
  const client = new ViewerApiClient({ token: options.token ?? 'tok', fetchImpl })
  return renderWithMantine(
    <RouterProvider>
      <RefreshProvider>
        <ViewerClientProvider client={client}>
          <RouteParamsProvider value={options.params ?? {}}>{ui}</RouteParamsProvider>
        </ViewerClientProvider>
      </RefreshProvider>
    </RouterProvider>,
  )
}
