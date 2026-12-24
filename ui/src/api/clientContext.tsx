import { createContext, type ReactNode, useContext } from 'react'
import type { ViewerApiClient } from './client'

const ViewerClientContext = createContext<ViewerApiClient | null>(null)

export function ViewerClientProvider({
  client,
  children,
}: {
  client: ViewerApiClient
  children: ReactNode
}) {
  return <ViewerClientContext.Provider value={client}>{children}</ViewerClientContext.Provider>
}

export function useViewerClient(): ViewerApiClient {
  const client = useContext(ViewerClientContext)
  if (client === null) {
    throw new Error('useViewerClient must be used inside ViewerClientProvider')
  }
  return client
}
