let viewerToken: string | null = null

type LocationLike = Pick<Location, 'href' | 'pathname' | 'search' | 'hash'>
type HistoryLike = Pick<History, 'state' | 'replaceState'>

export function setViewerToken(token: string | null): void {
  viewerToken = token !== null && token.length > 0 ? token : null
}

export function getViewerToken(): string | null {
  return viewerToken
}

export function captureViewerToken(
  location: LocationLike = window.location,
  history: HistoryLike = window.history,
): string | null {
  const url = new URL(location.href)
  const token = url.searchParams.get('t')
  if (token !== null && token.length > 0) {
    viewerToken = token
    url.searchParams.delete('t')
    history.replaceState(history.state, '', `${url.pathname}${url.search}${url.hash}`)
  }
  return viewerToken
}
