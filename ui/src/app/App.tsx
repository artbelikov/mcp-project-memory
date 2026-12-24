import {
  Alert,
  AppShell,
  Box,
  Burger,
  Button,
  Container,
  Divider,
  Group,
  NavLink,
  ScrollArea,
  Stack,
  Text,
  TextInput,
  Title,
} from '@mantine/core'
import { type FormEvent, useEffect, useState } from 'react'
import { ViewerApiClient, ViewerApiError } from '../api/client'
import { ViewerClientProvider } from '../api/clientContext'
import { RefreshProvider, useRefresh } from '../api/refresh'
import { getViewerToken } from '../api/token'
import type { ViewerHealth } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { EmptyState } from '../components/EmptyState'
import { ErrorBanner } from '../components/ErrorBanner'
import { LoadingSkeleton } from '../components/LoadingSkeleton'
import { ErrorBoundary } from './ErrorBoundary'
import {
  isPlainLeftClick,
  RouteParamsProvider,
  RouterProvider,
  useLocation,
  useRouter,
} from './router'
import { isRouteActive, matchRoute, NAV_ROUTES } from './routes'

export type AppProps = {
  fetchImpl?: typeof fetch
  pollIntervalMs?: number
  token?: string
}

const EMPTY_PARAMS = {}

function MissingTokenView() {
  return (
    <Container size="sm" py="xl">
      <Stack gap="md">
        <Title order={2}>Project Memory Viewer</Title>
        <Alert color="yellow" title="Viewer token required">
          <Text size="sm">
            Open the viewer using the URL printed by the viewer CLI. That URL includes a per-launch
            ?t= token; the app stores it in memory and removes it from the address bar.
          </Text>
        </Alert>
      </Stack>
    </Container>
  )
}

function AccessErrorView({ error, onRetry }: { error: unknown; onRetry: () => void }) {
  return (
    <Container size="sm" py="xl">
      <Stack gap="md">
        <Title order={2}>Project Memory Viewer</Title>
        <ErrorBanner error={error} title="Viewer access denied" onRetry={onRetry} />
      </Stack>
    </Container>
  )
}

function NotFoundView({ onHome }: { onHome: () => void }) {
  return (
    <EmptyState
      title="Page not found"
      description="This route does not exist in the viewer."
      action={
        <Button size="xs" variant="light" onClick={onHome}>
          Back to overview
        </Button>
      }
    />
  )
}

function ViewerShell({
  client,
  pollIntervalMs,
}: {
  client: ViewerApiClient
  pollIntervalMs: number
}) {
  const location = useLocation()
  const { navigate } = useRouter()
  const refresh = useRefresh()
  const health = useViewerQuery<ViewerHealth>('health', (signal) => client.health(signal), {
    pollIntervalMs,
  })
  const [navOpened, setNavOpened] = useState(false)
  const [searchText, setSearchText] = useState(() =>
    location.pathname === '/search' ? (new URLSearchParams(location.search).get('q') ?? '') : '',
  )

  useEffect(() => {
    setNavOpened(false)
    if (location.pathname === '/search') {
      setSearchText(new URLSearchParams(location.search).get('q') ?? '')
    }
  }, [location.pathname, location.search])

  if (
    health.error instanceof ViewerApiError &&
    (health.error.status === 401 || health.error.status === 403)
  ) {
    return <AccessErrorView error={health.error} onRetry={health.refresh} />
  }

  const onSearchSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const query = searchText.trim()
    navigate(query.length > 0 ? `/search?q=${encodeURIComponent(query)}` : '/search')
  }

  const match = matchRoute(location.pathname)
  const Page = match?.route.component
  const lastUpdatedLabel =
    health.lastUpdated !== null
      ? health.lastUpdated.toLocaleTimeString()
      : health.isFetching
        ? 'loading…'
        : 'never'

  return (
    <ViewerClientProvider client={client}>
      <AppShell
        header={{ height: 64 }}
        navbar={{ width: 280, breakpoint: 'sm', collapsed: { mobile: !navOpened } }}
        padding="md"
      >
        <AppShell.Header>
          <Group h="100%" px="md" justify="space-between" gap="sm" wrap="wrap">
            <Group gap="sm" align="center">
              <Burger
                hiddenFrom="sm"
                opened={navOpened}
                onClick={() => setNavOpened((current) => !current)}
                aria-label="Toggle navigation"
                size="sm"
              />
              <Title order={4}>Project Memory Viewer</Title>
            </Group>
            <Group gap="sm" align="center">
              <form onSubmit={onSearchSubmit}>
                <Group gap="xs" align="center">
                  <TextInput
                    size="xs"
                    w={220}
                    aria-label="Global search"
                    placeholder="Search tasks, decisions, plan, facts"
                    value={searchText}
                    onChange={(event) => setSearchText(event.currentTarget.value)}
                  />
                  <Button type="submit" size="xs" variant="light">
                    Search
                  </Button>
                </Group>
              </form>
              <Button size="xs" variant="light" onClick={refresh} aria-label="Refresh data">
                Refresh
              </Button>
              <Text size="xs" c="dimmed">
                Last updated: {lastUpdatedLabel}
              </Text>
            </Group>
          </Group>
        </AppShell.Header>
        <AppShell.Navbar p="md">
          <Stack gap="xs" h="100%">
            <Box>
              <Text size="xs" tt="uppercase" c="dimmed" fw={700}>
                Project
              </Text>
              {health.data !== null ? (
                <>
                  <Text fw={600}>{health.data.project.name}</Text>
                  <Text size="xs" c="dimmed">
                    ID: {health.data.project.id}
                  </Text>
                  <Text size="xs" c="dimmed">
                    DB: {health.data.dbName}
                  </Text>
                </>
              ) : health.isLoading ? (
                <LoadingSkeleton lines={2} label="Loading project" />
              ) : (
                <Text size="xs" c="dimmed">
                  Project unavailable
                </Text>
              )}
            </Box>
            <Divider />
            <ScrollArea style={{ flex: 1 }}>
              <Stack gap={2}>
                {NAV_ROUTES.map((route) => {
                  const active = isRouteActive(route, location.pathname)
                  return (
                    <NavLink
                      key={route.path}
                      href={route.path}
                      label={route.label}
                      active={active}
                      aria-current={active ? 'page' : undefined}
                      onClick={(event) => {
                        if (!isPlainLeftClick(event)) return
                        event.preventDefault()
                        navigate(route.path)
                      }}
                    />
                  )
                })}
              </Stack>
            </ScrollArea>
          </Stack>
        </AppShell.Navbar>
        <AppShell.Main>
          <Container size="xl">
            {health.error === null ? null : (
              <Box mb="md">
                <ErrorBanner
                  error={health.error}
                  title="Cannot load viewer health"
                  onRetry={health.refresh}
                />
              </Box>
            )}
            <ErrorBoundary key={`${location.pathname}${location.search}`}>
              <RouteParamsProvider value={match?.params ?? EMPTY_PARAMS}>
                {Page === undefined ? <NotFoundView onHome={() => navigate('/')} /> : <Page />}
              </RouteParamsProvider>
            </ErrorBoundary>
          </Container>
        </AppShell.Main>
      </AppShell>
    </ViewerClientProvider>
  )
}

export function App({ fetchImpl, pollIntervalMs = 3000, token }: AppProps) {
  const activeToken = token ?? getViewerToken()
  if (activeToken === null) return <MissingTokenView />
  const resolvedPoll = pollIntervalMs
  return (
    <RouterProvider>
      <RefreshProvider>
        <ViewerShell
          client={
            new ViewerApiClient({
              token: activeToken,
              ...(fetchImpl === undefined ? {} : { fetchImpl }),
            })
          }
          pollIntervalMs={resolvedPoll}
        />
      </RefreshProvider>
    </RouterProvider>
  )
}
