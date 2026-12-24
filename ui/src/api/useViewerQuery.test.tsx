import { act, renderHook, waitFor } from '@testing-library/react'
import type { ReactNode } from 'react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { RefreshProvider, useRefresh } from './refresh'
import { useViewerQuery } from './useViewerQuery'

const ownHiddenDescriptor = Object.getOwnPropertyDescriptor(document, 'hidden')

function setDocumentHidden(value: boolean): void {
  Object.defineProperty(document, 'hidden', {
    configurable: true,
    get: () => value,
  })
}

async function flushMicrotasks(): Promise<void> {
  await act(async () => {
    await Promise.resolve()
  })
}

describe('useViewerQuery', () => {
  beforeEach(() => {
    setDocumentHidden(false)
  })

  afterEach(() => {
    vi.useRealTimers()
    if (ownHiddenDescriptor === undefined) {
      Reflect.deleteProperty(document, 'hidden')
    } else {
      Object.defineProperty(document, 'hidden', ownHiddenDescriptor)
    }
  })

  it('polls only while visible and stops on unmount', async () => {
    vi.useFakeTimers()
    let runs = 0
    const queryFn = vi.fn(async () => {
      runs += 1
      return { run: runs }
    })

    const { result, unmount } = renderHook(() =>
      useViewerQuery('poll', queryFn, { pollIntervalMs: 3000 }),
    )
    await flushMicrotasks()
    expect(queryFn).toHaveBeenCalledTimes(1)
    expect(result.current.data).toEqual({ run: 1 })

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(queryFn).toHaveBeenCalledTimes(2)
    expect(result.current.data).toEqual({ run: 2 })

    act(() => {
      setDocumentHidden(true)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })
    expect(queryFn).toHaveBeenCalledTimes(2)

    act(() => {
      setDocumentHidden(false)
      document.dispatchEvent(new Event('visibilitychange'))
    })
    await flushMicrotasks()
    expect(queryFn).toHaveBeenCalledTimes(3)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(queryFn).toHaveBeenCalledTimes(4)

    unmount()
    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })
    expect(queryFn).toHaveBeenCalledTimes(4)
  })

  it('does not poll while mounted in a hidden document', async () => {
    vi.useFakeTimers()
    setDocumentHidden(true)
    const queryFn = vi.fn(async () => 'value')

    renderHook(() => useViewerQuery('hidden', queryFn, { pollIntervalMs: 3000 }))
    await flushMicrotasks()
    expect(queryFn).toHaveBeenCalledTimes(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(12000)
    })
    expect(queryFn).toHaveBeenCalledTimes(1)
  })

  it('aborts the in-flight request on unmount', async () => {
    let signal: AbortSignal | undefined
    const queryFn = vi.fn((requestSignal: AbortSignal) => {
      signal = requestSignal
      return new Promise<string>(() => {})
    })

    const { unmount } = renderHook(() => useViewerQuery('abort', queryFn, { pollIntervalMs: 0 }))
    await flushMicrotasks()
    expect(signal?.aborted).toBe(false)

    unmount()
    expect(signal?.aborted).toBe(true)
  })

  it('ignores a slower stale response after refresh', async () => {
    const requests: { resolve: (value: string) => void; signal: AbortSignal }[] = []
    const queryFn = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          requests.push({ resolve, signal })
        }),
    )

    const { result } = renderHook(() =>
      useViewerQuery('stale-refresh', queryFn, { pollIntervalMs: 0 }),
    )
    await flushMicrotasks()
    expect(requests).toHaveLength(1)

    act(() => {
      result.current.refresh()
    })
    await flushMicrotasks()
    expect(requests).toHaveLength(2)
    expect(requests[0]?.signal.aborted).toBe(true)

    await act(async () => {
      requests[1]?.resolve('newer')
      await Promise.resolve()
    })
    expect(result.current.data).toBe('newer')

    await act(async () => {
      requests[0]?.resolve('older')
      await Promise.resolve()
    })
    expect(result.current.data).toBe('newer')
  })

  it('keeps one poll request in flight and lets a slow response finish', async () => {
    vi.useFakeTimers()
    const requests: { resolve: (value: string) => void; signal: AbortSignal }[] = []
    const queryFn = vi.fn(
      (signal: AbortSignal) =>
        new Promise<string>((resolve) => {
          requests.push({ resolve, signal })
        }),
    )

    const { result } = renderHook(() =>
      useViewerQuery('slow-poll', queryFn, { pollIntervalMs: 3000 }),
    )
    await flushMicrotasks()
    expect(requests).toHaveLength(1)

    await act(async () => {
      await vi.advanceTimersByTimeAsync(9000)
    })
    expect(requests).toHaveLength(1)
    expect(requests[0]?.signal.aborted).toBe(false)

    await act(async () => {
      requests[0]?.resolve('slow')
      await Promise.resolve()
    })
    expect(result.current.data).toBe('slow')

    await act(async () => {
      await vi.advanceTimersByTimeAsync(3000)
    })
    expect(requests).toHaveLength(2)
    expect(requests[1]?.signal.aborted).toBe(false)
  })

  it('re-runs the active query when the shared Refresh action fires', async () => {
    const queryFn = vi.fn(async () => 'fresh')
    const wrapper = ({ children }: { children: ReactNode }) => (
      <RefreshProvider>{children}</RefreshProvider>
    )

    const { result } = renderHook(
      () => {
        const query = useViewerQuery('shared-refresh', queryFn, { pollIntervalMs: 0 })
        const refresh = useRefresh()
        return { query, refresh }
      },
      { wrapper },
    )
    await waitFor(() => expect(result.current.query.data).toBe('fresh'))
    expect(queryFn).toHaveBeenCalledTimes(1)

    act(() => {
      result.current.refresh()
    })
    await waitFor(() => expect(queryFn).toHaveBeenCalledTimes(2))
  })
})
