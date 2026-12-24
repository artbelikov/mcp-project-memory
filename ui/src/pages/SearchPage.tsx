import { Badge, Button, Group, Paper, Stack, Text, TextInput, Title } from '@mantine/core'
import { type FormEvent, type ReactNode, useEffect, useState } from 'react'
import { useViewerClient, useViewerQuery } from '../api'
import type { SearchResults } from '../api/types'
import { Link, useLocation, useRouter } from '../app/router'
import {
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  RefBadge,
  StatusBadge,
  TruncatedNotice,
} from '../components'
import { FactLifecycleBadges } from './knowledgeHelpers'

function SearchSection({
  title,
  total,
  emptyLabel,
  children,
}: {
  title: string
  total: number
  emptyLabel: string
  children: ReactNode
}) {
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="xs">
        <Group gap="xs">
          <Title order={3}>{title}</Title>
          <Badge variant="light" size="sm">
            {total}
          </Badge>
        </Group>
        {total === 0 ? (
          <Text size="sm" c="dimmed">
            {emptyLabel}
          </Text>
        ) : (
          children
        )}
      </Stack>
    </Paper>
  )
}

function SearchResultsView({ results, query }: { results: SearchResults; query: string }) {
  const shownQuery = results.query.length > 0 ? results.query : query
  const hasResults =
    results.tasks.length + results.decisions.length + results.plan.length + results.facts.length > 0
  if (!hasResults) {
    return (
      <EmptyState
        title={`No results for "${shownQuery}"`}
        description="Try a different query or check the spelling."
      />
    )
  }
  return (
    <Stack gap="md">
      <Text size="sm" c="dimmed">
        Results for "{shownQuery}"
      </Text>
      <SearchSection title="Tasks" total={results.totals.tasks} emptyLabel="No matching tasks.">
        <Stack gap={6}>
          {results.tasks.map((task) => (
            <Group key={task.id} gap="xs" wrap="wrap">
              <RefBadge href={`/tasks/${encodeURIComponent(task.id)}`}>{task.id}</RefBadge>
              <Link to={`/tasks/${encodeURIComponent(task.id)}`}>{task.title}</Link>
              <StatusBadge status={task.status} />
            </Group>
          ))}
        </Stack>
      </SearchSection>
      <SearchSection
        title="Decisions"
        total={results.totals.decisions}
        emptyLabel="No matching decisions."
      >
        <Stack gap={6}>
          {results.decisions.map((decision) => (
            <Group key={decision.ref} gap="xs" wrap="wrap">
              <RefBadge href={`/decisions/${encodeURIComponent(decision.ref)}`}>
                {decision.ref}
              </RefBadge>
              <Text size="sm">{decision.title}</Text>
              {decision.category === null ? null : (
                <Badge variant="light" size="sm">
                  {decision.category}
                </Badge>
              )}
            </Group>
          ))}
        </Stack>
      </SearchSection>
      <SearchSection
        title="Plan"
        total={results.totals.plan}
        emptyLabel="No matching plan sections."
      >
        <Stack gap={6}>
          {results.plan.map((section) => (
            <Stack key={section.id} gap={2}>
              <Link to="/plan">{section.title}</Link>
              {section.snippet.length > 0 ? (
                <Text size="xs" c="dimmed">
                  {section.snippet}
                </Text>
              ) : null}
            </Stack>
          ))}
        </Stack>
      </SearchSection>
      <SearchSection title="Facts" total={results.totals.facts} emptyLabel="No matching facts.">
        <Stack gap={6}>
          {results.facts.map((fact) => (
            <Stack key={fact.ref} gap={2}>
              <Group gap="xs" wrap="wrap">
                <RefBadge href={`/facts/${encodeURIComponent(fact.ref)}`}>{fact.ref}</RefBadge>
                <Text size="sm">{fact.title}</Text>
                <Badge variant="light" size="sm">
                  {fact.kind}
                </Badge>
                <FactLifecycleBadges fact={fact} />
              </Group>
              {fact.snippet.length > 0 ? (
                <Text size="xs" c="dimmed">
                  {fact.snippet}
                </Text>
              ) : null}
            </Stack>
          ))}
        </Stack>
      </SearchSection>
      <TruncatedNotice truncated={results.truncated} />
    </Stack>
  )
}

export default function SearchPage() {
  const client = useViewerClient()
  const location = useLocation()
  const { navigate } = useRouter()
  const urlQuery = new URLSearchParams(location.search).get('q') ?? ''
  const queryText = urlQuery.trim()
  const [input, setInput] = useState(urlQuery)

  useEffect(() => {
    setInput(urlQuery)
  }, [urlQuery])

  const query = useViewerQuery<SearchResults>(
    `search:${queryText}`,
    (signal) => client.search({ q: queryText }, signal),
    { enabled: queryText.length > 0 },
  )

  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    const trimmed = input.trim()
    navigate(trimmed.length > 0 ? `/search?q=${encodeURIComponent(trimmed)}` : '/search')
  }

  return (
    <Stack gap="md">
      <Title order={2}>Search</Title>
      <form onSubmit={onSubmit}>
        <Group gap="xs" align="flex-end">
          <TextInput
            aria-label="Search query"
            placeholder="Search tasks, decisions, plan and facts"
            value={input}
            onChange={(event) => setInput(event.currentTarget.value)}
            style={{ flex: 1 }}
          />
          <Button type="submit" variant="light">
            Search
          </Button>
          {input.length > 0 ? (
            <Button
              type="button"
              variant="default"
              onClick={() => {
                setInput('')
                navigate('/search')
              }}
            >
              Clear
            </Button>
          ) : null}
        </Group>
      </form>
      {queryText.length === 0 ? (
        <EmptyState
          title="Search the project"
          description="Enter a query to search tasks, decisions, plan and facts."
        />
      ) : query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot run search" onRetry={query.refresh} />
      ) : query.isLoading || query.data === null ? (
        <LoadingSkeleton lines={6} label="Loading search results" />
      ) : (
        <SearchResultsView results={query.data} query={queryText} />
      )}
    </Stack>
  )
}
