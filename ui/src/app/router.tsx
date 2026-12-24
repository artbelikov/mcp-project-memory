import {
  type AnchorHTMLAttributes,
  createContext,
  type MouseEvent,
  type ReactNode,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
} from 'react'

export type AppLocation = {
  pathname: string
  search: string
  hash: string
}

export type RouteParams = Record<string, string>

type RouterContextValue = {
  location: AppLocation
  navigate: (to: string, options?: { replace?: boolean }) => void
}

const RouterContext = createContext<RouterContextValue | null>(null)
const RouteParamsContext = createContext<RouteParams>({})

export type ClickModifiers = {
  button: number
  metaKey: boolean
  ctrlKey: boolean
  shiftKey: boolean
  altKey: boolean
}

export function isPlainLeftClick(event: ClickModifiers): boolean {
  return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey
}

export function normalizePath(pathname: string): string {
  if (pathname.length === 0) return '/'
  if (pathname.length > 1 && pathname.endsWith('/')) {
    const stripped = pathname.replace(/\/+$/, '')
    return stripped.length > 0 ? stripped : '/'
  }
  return pathname
}

function readWindowLocation(): AppLocation {
  return {
    pathname: normalizePath(window.location.pathname),
    search: window.location.search,
    hash: window.location.hash,
  }
}

function toLocation(to: string): AppLocation {
  const url = new URL(to, window.location.href)
  return {
    pathname: normalizePath(url.pathname),
    search: url.search,
    hash: url.hash,
  }
}

export function RouterProvider({ children }: { children: ReactNode }) {
  const [location, setLocation] = useState<AppLocation>(() => readWindowLocation())

  useEffect(() => {
    const onPopState = (): void => setLocation(readWindowLocation())
    window.addEventListener('popstate', onPopState)
    return () => window.removeEventListener('popstate', onPopState)
  }, [])

  const navigate = useCallback((to: string, options?: { replace?: boolean }) => {
    const next = toLocation(to)
    const href = `${next.pathname}${next.search}${next.hash}`
    if (options?.replace === true) {
      window.history.replaceState(window.history.state, '', href)
    } else {
      window.history.pushState(null, '', href)
    }
    setLocation(next)
  }, [])

  const value = useMemo(() => ({ location, navigate }), [location, navigate])
  return <RouterContext.Provider value={value}>{children}</RouterContext.Provider>
}

export function useRouter(): RouterContextValue {
  const context = useContext(RouterContext)
  if (context === null) throw new Error('useRouter must be used inside RouterProvider')
  return context
}

export function useLocation(): AppLocation {
  return useRouter().location
}

export function RouteParamsProvider({
  value,
  children,
}: {
  value: RouteParams
  children: ReactNode
}) {
  return <RouteParamsContext.Provider value={value}>{children}</RouteParamsContext.Provider>
}

export function useRouteParams(): RouteParams {
  return useContext(RouteParamsContext)
}

export function Link({
  to,
  onClick,
  children,
  ...rest
}: { to: string } & Omit<AnchorHTMLAttributes<HTMLAnchorElement>, 'href'>) {
  const { navigate } = useRouter()
  const handleClick = (event: MouseEvent<HTMLAnchorElement>): void => {
    onClick?.(event)
    if (event.defaultPrevented || !isPlainLeftClick(event)) return
    if (rest.target !== undefined && rest.target !== '_self') return
    event.preventDefault()
    navigate(to)
  }
  return (
    <a href={to} onClick={handleClick} {...rest}>
      {children}
    </a>
  )
}
