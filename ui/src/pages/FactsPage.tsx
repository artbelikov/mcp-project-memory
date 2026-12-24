import { Badge, Button, Group, Stack, Switch, Text, TextInput, Title } from '@mantine/core'
import { type FormEvent, useState } from 'react'
import { useViewerClient, useViewerQuery } from '../api'
import type { BoundedPage, FactProjection, FactSearchHit } from '../api/types'
import {
  DataTable,
  type DataTableColumn,
  ErrorBanner,
  LoadingSkeleton,
  Pager,
  RefBadge,
  TruncatedNotice,
} from '../components'
import { FactLifecycleBadges } from './knowledgeHelpers'

const PAGE_SIZE = 25

type FactRowsPage = BoundedPage<'facts', FactProjection | FactSearchHit>

export default function FactsPage() {
  const client = useViewerClient()
  const [input, setInput] = useState('')
  const [submittedQuery, setSubmittedQuery] = useState('')
  const [includeHistory, setIncludeHistory] = useState(false)
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined])
  const cursor = cursorStack[cursorStack.length - 1]
  const hasSearch = submittedQuery.length > 0

  const query = useViewerQuery<FactRowsPage>(
    `facts:${hasSearch ? `search:${submittedQuery}` : 'list'}:${includeHistory ? 'history' : 'current'}:${cursor ?? 'first'}`,
    (signal) => {
      const options = {
        limit: PAGE_SIZE,
        cursor,
        ...(includeHistory ? { includeHistory: true } : {}),
      }
      return hasSearch
        ? client.searchFacts({ q: submittedQuery, ...options }, signal)
        : client.facts(options, signal)
    },
  )

  const data = query.data
  const rows = data?.facts ?? []

  const columns: DataTableColumn<FactProjection | FactSearchHit>[] = [
    {
      key: 'ref',
      header: 'Ref',
      render: (row) => (
        <RefBadge href={`/facts/${encodeURIComponent(row.ref)}`}>{row.ref}</RefBadge>
      ),
    },
    {
      key: 'title',
      header: 'Title',
      render: (row) => (
        <Stack gap={2}>
          <Text size="sm" fw={500}>
            {row.title}
          </Text>
          {'snippet' in row && row.snippet.length > 0 ? (
            <Text size="xs" c="dimmed">
              {row.snippet}
            </Text>
          ) : null}
        </Stack>
      ),
    },
    {
      key: 'kind',
      header: 'Kind',
      render: (row) => (
        <Badge variant="light" size="sm">
          {row.kind}
        </Badge>
      ),
    },
    {
      key: 'origin',
      header: 'Origin',
      render: (row) => (
        <Badge variant="outline" size="sm">
          {row.origin}
        </Badge>
      ),
    },
    {
      key: 'lifecycle',
      header: 'Lifecycle',
      render: (row) => <FactLifecycleBadges fact={row} />,
    },
  ]

  const resetPaging = (): void => setCursorStack([undefined])
  const onSubmit = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setSubmittedQuery(input.trim())
    resetPaging()
  }
  const onClear = (): void => {
    setInput('')
    setSubmittedQuery('')
    resetPaging()
  }
  const onPrevious = (): void =>
    setCursorStack((stack) => (stack.length > 1 ? stack.slice(0, -1) : stack))
  const onNext = (): void => {
    const nextCursor = data?.nextCursor ?? null
    if (nextCursor === null) return
    setCursorStack((stack) => [...stack, nextCursor])
  }

  const emptyTitle = hasSearch ? `No facts match "${submittedQuery}"` : 'No facts'
  const emptyDescription = hasSearch
    ? 'Try a different search term or include history.'
    : includeHistory
      ? 'No facts are recorded.'
      : 'No current facts are recorded. Enable Include history to see superseded or expired facts.'

  return (
    <Stack gap="md">
      <Title order={2}>Facts</Title>
      <form onSubmit={onSubmit}>
        <Group gap="xs" align="flex-end">
          <TextInput
            aria-label="Search facts"
            placeholder="Search facts"
            value={input}
            onChange={(event) => setInput(event.currentTarget.value)}
            style={{ flex: 1 }}
          />
          <Button type="submit" variant="light">
            Search
          </Button>
          {input.length > 0 || hasSearch ? (
            <Button type="button" variant="default" onClick={onClear}>
              Clear
            </Button>
          ) : null}
        </Group>
      </form>
      <Group justify="space-between" align="center" wrap="wrap">
        <Switch
          label="Include history"
          checked={includeHistory}
          onChange={(event) => {
            setIncludeHistory(event.currentTarget.checked)
            resetPaging()
          }}
        />
        {hasSearch ? (
          <Text size="sm" c="dimmed">
            Search results for "{submittedQuery}"
          </Text>
        ) : null}
      </Group>
      {query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot load facts" onRetry={query.refresh} />
      ) : query.isLoading || data === null ? (
        <LoadingSkeleton lines={6} label="Loading facts" />
      ) : (
        <>
          <DataTable
            columns={columns}
            rows={rows}
            rowKey={(row) => row.ref}
            emptyTitle={emptyTitle}
            emptyDescription={emptyDescription}
          />
          {rows.length > 0 || cursorStack.length > 1 ? (
            <Pager
              page={cursorStack.length}
              hasMore={data.nextCursor !== null}
              total={data.total}
              onPrevious={onPrevious}
              onNext={onNext}
              disabled={query.isFetching}
            />
          ) : null}
          <TruncatedNotice truncated={data.truncated} />
        </>
      )}
    </Stack>
  )
}
