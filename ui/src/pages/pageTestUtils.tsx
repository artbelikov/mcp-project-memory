import type { ReactElement } from 'react'
import { ViewerApiClient, type ViewerFetch } from '../api/client'
import { ViewerClientProvider } from '../api/clientContext'
import { type RouteParams, RouteParamsProvider, RouterProvider } from '../app/router'
import { renderWithMantine } from '../test/render'

export type FetchCall = { url: string; init: RequestInit }

export function createFetchRecorder(
  handler: (url: string, init?: RequestInit) => Response | Promise<Response>,
): { calls: FetchCall[]; fetchImpl: ViewerFetch } {
  const calls: FetchCall[] = []
  const fetchImpl: ViewerFetch = async (input, init) => {
    const url = String(input)
    calls.push({ url, init: init ?? {} })
    return handler(url, init)
  }
  return { calls, fetchImpl }
}

export function createViewerClient(fetchImpl: ViewerFetch): ViewerApiClient {
  return new ViewerApiClient({ token: 'tok', fetchImpl })
}

export function renderPage(
  ui: ReactElement,
  client: ViewerApiClient,
  params: RouteParams = {},
): ReturnType<typeof renderWithMantine> {
  return renderWithMantine(
    <RouterProvider>
      <ViewerClientProvider client={client}>
        <RouteParamsProvider value={params}>{ui}</RouteParamsProvider>
      </ViewerClientProvider>
    </RouterProvider>,
  )
}

export function headerValue(call: FetchCall | undefined, name: string): string | undefined {
  const headers = call?.init.headers as Record<string, string> | undefined
  return headers?.[name]
}

export function searchParamsOf(url: string): URLSearchParams {
  return new URL(url, 'http://localhost').searchParams
}
