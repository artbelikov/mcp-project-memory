import { MantineProvider } from '@mantine/core'
import { type RenderOptions, render } from '@testing-library/react'
import type { ReactElement } from 'react'

export function renderWithMantine(ui: ReactElement, options?: RenderOptions) {
  const result = render(<MantineProvider>{ui}</MantineProvider>, options)
  const rerender = (nextUi: ReactElement) => {
    result.rerender(<MantineProvider>{nextUi}</MantineProvider>)
  }
  return { ...result, rerender }
}

export function jsonResponse(body: unknown, status = 200, statusText = 'OK'): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText,
    json: async () => body,
    text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
  } as Response
}

export function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason?: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}
