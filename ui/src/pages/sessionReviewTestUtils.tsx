import { fireEvent } from '@testing-library/react'
import type { ReactElement } from 'react'
import { ViewerApiClient, type ViewerFetch } from '../api/client'
import { ViewerClientProvider } from '../api/clientContext'
import { RouteParamsProvider, RouterProvider } from '../app/router'
import { renderWithMantine } from '../test/render'

export type RecordedCall = { url: string; init: RequestInit }

export function createFetch(
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
) {
  const calls: RecordedCall[] = []
  const fetchImpl: ViewerFetch = async (input, init) => {
    const url = String(input)
    const requestInit = init ?? {}
    calls.push({ url, init: requestInit })
    return handler(url, requestInit)
  }
  return { calls, fetchImpl }
}

export function renderPage(
  ui: ReactElement,
  fetchImpl: ViewerFetch,
  params: Record<string, string> = {},
) {
  const client = new ViewerApiClient({ token: 'tok', fetchImpl })
  return renderWithMantine(
    <RouterProvider>
      <ViewerClientProvider client={client}>
        <RouteParamsProvider value={params}>{ui}</RouteParamsProvider>
      </ViewerClientProvider>
    </RouterProvider>,
  )
}

export function requestUrl(call: RecordedCall | undefined): URL {
  if (call === undefined) throw new Error('No request recorded')
  return new URL(call.url, 'http://localhost')
}

export function headerToken(call: RecordedCall | undefined): string | undefined {
  if (call === undefined) return undefined
  const headers = call.init.headers
  if (headers === undefined) return undefined
  if (Array.isArray(headers)) {
    const found = headers.find(([key]) => key.toLowerCase() === 'x-viewer-token')
    return found?.[1]
  }
  if (headers instanceof Headers) return headers.get('X-Viewer-Token') ?? undefined
  const record = headers as Record<string, string>
  return record['X-Viewer-Token']
}

export function submitFormFor(input: HTMLElement): void {
  const form = input.closest('form')
  if (form === null) throw new Error('Expected input inside a form')
  fireEvent.submit(form)
}
