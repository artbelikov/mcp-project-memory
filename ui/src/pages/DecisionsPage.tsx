import { Badge, Group, Stack, Switch, Text, Title } from '@mantine/core'
import { useEffect, useState } from 'react'
import { useViewerClient, useViewerQuery } from '../api'
import type { DecisionListItem, DecisionPage } from '../api/types'
import {
  DataTable,
  type DataTableColumn,
  ErrorBanner,
  LoadingSkeleton,
  Pager,
  RefBadge,
  StatusBadge,
  TruncatedNotice,
} from '../components'

const PAGE_SIZE = 25

export default function DecisionsPage() {
  const client = useViewerClient()
  const [history, setHistory] = useState(false)
  const [cursorStack, setCursorStack] = useState<Array<string | undefined>>([undefined])
  const [historySupersedes, setHistorySupersedes] = useState<string[]>([])
  const cursor = cursorStack[cursorStack.length - 1]

  const query = useViewerQuery<DecisionPage>(
    `decisions:${history ? 'history' : 'current'}:${cursor ?? 'first'}`,
    (signal) =>
      client.decisions({ ...(history ? { history: true } : {}), limit: PAGE_SIZE, cursor }, signal),
  )

  const data = query.data
  const decisions = data?.decisions ?? []

  useEffect(() => {
    if (!history || data === null) return
    const pageRefs = data.decisions
      .map((item) => item.supersedes)
      .filter((value): value is string => value !== null)
    if (pageRefs.length === 0) return
    setHistorySupersedes((current) => {
      const merged = new Set(current)
      let changed = false
      for (const ref of pageRefs) {
        if (!merged.has(ref)) {
          merged.add(ref)
          changed = true
        }
      }
      return changed ? Array.from(merged) : current
    })
  }, [history, data])

  const supersededRefs = new Set(historySupersedes)
  for (const item of decisions) {
    if (item.supersedes !== null) supersededRefs.add(item.supersedes)
  }

  const columns: DataTableColumn<DecisionListItem>[] = [
    {
      key: 'ref',
      header: 'Ref',
      render: (row) => (
        <RefBadge href={`/decisions/${encodeURIComponent(row.ref)}`}>{row.ref}</RefBadge>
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
          {history ? (
            <Group gap={4}>
              <Badge variant="light" color="gray" size="xs">
                History
              </Badge>
              {supersededRefs.has(row.ref) ? <StatusBadge status="superseded" /> : null}
            </Group>
          ) : null}
        </Stack>
      ),
    },
    {
      key: 'category',
      header: 'Category',
      render: (row) =>
        row.category === null ? (
          <Text size="sm" c="dimmed">
            —
          </Text>
        ) : (
          <Badge variant="light" size="sm">
            {row.category}
          </Badge>
        ),
    },
    {
      key: 'task',
      header: 'Task',
      render: (row) =>
        row.taskId === null ? (
          <Text size="sm" c="dimmed">
            —
          </Text>
        ) : (
          <RefBadge href={`/tasks/${encodeURIComponent(row.taskId)}`}>{row.taskId}</RefBadge>
        ),
    },
    {
      key: 'supersedes',
      header: 'Supersedes',
      render: (row) =>
        row.supersedes === null ? (
          <Text size="sm" c="dimmed">
            —
          </Text>
        ) : (
          <Group gap={4} wrap="wrap">
            <Text size="xs" c="dimmed">
              supersedes
            </Text>
            <RefBadge href={`/decisions/${encodeURIComponent(row.supersedes)}`}>
              {row.supersedes}
            </RefBadge>
          </Group>
        ),
    },
    {
      key: 'createdAt',
      header: 'Created',
      render: (row) => (
        <Text size="xs" c="dimmed">
          {row.createdAt}
        </Text>
      ),
    },
  ]

  const resetPaging = (): void => {
    setCursorStack([undefined])
    setHistorySupersedes([])
  }
  const onPrevious = (): void =>
    setCursorStack((stack) => (stack.length > 1 ? stack.slice(0, -1) : stack))
  const onNext = (): void => {
    const nextCursor = data?.nextCursor ?? null
    if (nextCursor === null) return
    setCursorStack((stack) => [...stack, nextCursor])
  }

  return (
    <Stack gap="md">
      <Title order={2}>Decisions</Title>
      <Switch
        label="Show history"
        checked={history}
        onChange={(event) => {
          setHistory(event.currentTarget.checked)
          resetPaging()
        }}
      />
      {query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot load decisions" onRetry={query.refresh} />
      ) : query.isLoading || data === null ? (
        <LoadingSkeleton lines={6} label="Loading decisions" />
      ) : (
        <>
          <DataTable
            columns={columns}
            rows={data.decisions}
            rowKey={(row) => row.ref}
            emptyTitle={history ? 'No decision history' : 'No decisions'}
            emptyDescription={
              history
                ? 'No historical decisions are recorded.'
                : 'No current decisions are recorded.'
            }
          />
          {decisions.length > 0 || cursorStack.length > 1 ? (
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
