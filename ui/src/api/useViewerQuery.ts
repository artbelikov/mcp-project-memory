import { useCallback, useEffect, useRef, useState } from 'react'
import { isAbortError, RequestVersionGuard } from './guard'
import { useRefreshVersion } from './refresh'

export type ViewerQueryOptions = {
  enabled?: boolean
  pollIntervalMs?: number
}

export type ViewerQueryState<T> = {
  data: T | null
  error: unknown
  isLoading: boolean
  isFetching: boolean
  lastUpdated: Date | null
  refresh: () => void
}

type InternalState<T> = {
  key: string
  data: T | null
  error: unknown
  isLoading: boolean
  isFetching: boolean
  lastUpdated: Date | null
}

export function useViewerQuery<T>(
  queryKey: string,
  queryFn: (signal: AbortSignal) => Promise<T>,
  options: ViewerQueryOptions = {},
): ViewerQueryState<T> {
  const { enabled = true, pollIntervalMs = 3000 } = options
  const refreshVersion = useRefreshVersion()
  const [localVersion, setLocalVersion] = useState(0)
  const queryFnRef = useRef(queryFn)
  queryFnRef.current = queryFn
  const [state, setState] = useState<InternalState<T>>({
    key: queryKey,
    data: null,
    error: null,
    isLoading: enabled,
    isFetching: false,
    lastUpdated: null,
  })
  const refresh = useCallback(() => setLocalVersion((current) => current + 1), [])
  const refreshTrigger = refreshVersion + localVersion

  useEffect(() => {
    void refreshTrigger
    if (!enabled) {
      setState((previous) => ({
        ...previous,
        key: queryKey,
        isLoading: false,
        isFetching: false,
      }))
      return
    }

    const guard = new RequestVersionGuard()
    let active = true
    let inFlight = false
    let controller: AbortController | null = null
    let intervalId: ReturnType<typeof setInterval> | null = null

    const run = async (): Promise<void> => {
      if (!active || inFlight) return
      inFlight = true
      const version = guard.next()
      controller?.abort()
      controller = new AbortController()
      const requestController = controller
      setState((previous) => {
        const sameKey = previous.key === queryKey
        const data = sameKey ? previous.data : null
        return {
          key: queryKey,
          data,
          error: null,
          isLoading: data === null,
          isFetching: true,
          lastUpdated: sameKey ? previous.lastUpdated : null,
        }
      })
      try {
        const data = await queryFnRef.current(requestController.signal)
        if (!active || !guard.isCurrent(version)) return
        setState({
          key: queryKey,
          data,
          error: null,
          isLoading: false,
          isFetching: false,
          lastUpdated: new Date(),
        })
      } catch (error) {
        if (!active || !guard.isCurrent(version) || isAbortError(error)) return
        setState((previous) => ({
          ...previous,
          key: queryKey,
          error,
          isLoading: false,
          isFetching: false,
        }))
      } finally {
        inFlight = false
      }
    }

    const stopPolling = (): void => {
      if (intervalId !== null) {
        clearInterval(intervalId)
        intervalId = null
      }
    }

    const startPolling = (): void => {
      if (intervalId !== null || pollIntervalMs <= 0 || document.hidden) return
      intervalId = setInterval(() => {
        void run()
      }, pollIntervalMs)
    }

    const onVisibilityChange = (): void => {
      if (document.hidden) {
        stopPolling()
        return
      }
      startPolling()
      void run()
    }

    void run()
    startPolling()
    document.addEventListener('visibilitychange', onVisibilityChange)

    return () => {
      active = false
      inFlight = false
      guard.invalidate()
      controller?.abort()
      stopPolling()
      document.removeEventListener('visibilitychange', onVisibilityChange)
    }
  }, [queryKey, enabled, pollIntervalMs, refreshTrigger])

  const sameKey = state.key === queryKey
  return {
    data: sameKey ? state.data : null,
    error: sameKey ? state.error : null,
    isLoading: sameKey ? state.isLoading : enabled,
    isFetching: sameKey ? state.isFetching : false,
    lastUpdated: sameKey ? state.lastUpdated : null,
    refresh,
  }
}
