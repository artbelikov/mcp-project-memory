import { createContext, type ReactNode, useCallback, useContext, useMemo, useState } from 'react'

type RefreshContextValue = {
  version: number
  refresh: () => void
}

const RefreshContext = createContext<RefreshContextValue>({
  version: 0,
  refresh: () => {},
})

export function RefreshProvider({ children }: { children: ReactNode }) {
  const [version, setVersion] = useState(0)
  const refresh = useCallback(() => setVersion((current) => current + 1), [])
  const value = useMemo(() => ({ version, refresh }), [version, refresh])
  return <RefreshContext.Provider value={value}>{children}</RefreshContext.Provider>
}

export function useRefreshVersion(): number {
  return useContext(RefreshContext).version
}

export function useRefresh(): () => void {
  return useContext(RefreshContext).refresh
}
