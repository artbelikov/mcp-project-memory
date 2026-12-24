import { Button, Group, Stack, Text, TextInput, Title } from '@mantine/core'
import { type FormEvent, useState } from 'react'
import { useViewerClient } from '../api/clientContext'
import type { SessionLogEntry, SessionLogPage as SessionLogPageData } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { Link } from '../app/router'
import {
  DataTable,
  type DataTableColumn,
  ErrorBanner,
  LoadingSkeleton,
  Pager,
  TruncatedNotice,
} from '../components'
import { asArray, displayText } from './sessionReviewHelpers'

const columns: DataTableColumn<SessionLogEntry>[] = [
  {
    key: 'date',
    header: 'Date',
    render: (entry) => <Text size="sm">{displayText(entry.date)}</Text>,
  },
  {
    key: 'session',
    header: 'Session',
    render: (entry) => <Text size="sm">{displayText(entry.session)}</Text>,
  },
  {
    key: 'task',
    header: 'Task',
    render: (entry) =>
      entry.taskId ? (
        <Link to={`/tasks/${encodeURIComponent(entry.taskId)}`}>{entry.taskId}</Link>
      ) : (
        <Text size="sm" c="dimmed">
          —
        </Text>
      ),
  },
  {
    key: 'outcome',
    header: 'Outcome',
    render: (entry) => (
      <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
        {displayText(entry.outcome)}
      </Text>
    ),
  },
]

export default function SessionLogPage() {
  const client = useViewerClient()
  const [taskInput, setTaskInput] = useState('')
  const [sessionInput, setSessionInput] = useState('')
  const [taskFilter, setTaskFilter] = useState('')
  const [sessionFilter, setSessionFilter] = useState('')
  const [cursorStack, setCursorStack] = useState<string[]>([])
  const cursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : undefined
  const queryKey = `session-log|${taskFilter}|${sessionFilter}|${cursor ?? ''}`
  const query = useViewerQuery<SessionLogPageData>(
    queryKey,
    (signal) =>
      client.sessionLog(
        {
          taskId: taskFilter === '' ? undefined : taskFilter,
          session: sessionFilter === '' ? undefined : sessionFilter,
          cursor,
        },
        signal,
      ),
    { pollIntervalMs: 0 },
  )
  const entries = asArray<SessionLogEntry>(query.data?.entries)

  const onApply = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setTaskFilter(taskInput.trim())
    setSessionFilter(sessionInput.trim())
    setCursorStack([])
  }

  const onNext = (): void => {
    const nextCursor = query.data?.nextCursor ?? null
    if (nextCursor !== null) setCursorStack((stack) => [...stack, nextCursor])
  }

  return (
    <Stack gap="md">
      <Title order={2}>Session log</Title>
      <form onSubmit={onApply}>
        <Group align="flex-end" gap="sm" wrap="wrap">
          <TextInput
            label="Task ID"
            placeholder="e.g. T50"
            value={taskInput}
            onChange={(event) => setTaskInput(event.currentTarget.value)}
          />
          <TextInput
            label="Session"
            placeholder="Session name"
            value={sessionInput}
            onChange={(event) => setSessionInput(event.currentTarget.value)}
          />
          <Button type="submit" variant="light">
            Apply
          </Button>
        </Group>
      </form>
      {query.error !== null ? <ErrorBanner error={query.error} onRetry={query.refresh} /> : null}
      {query.isLoading ? <LoadingSkeleton lines={5} label="Loading session log" /> : null}
      {!query.isLoading && query.error === null && query.data !== null ? (
        <>
          <DataTable
            columns={columns}
            rows={entries}
            rowKey={(entry) => String(entry.id)}
            emptyTitle="No session log entries"
            emptyDescription="The session log is empty or no entries match the current filters."
          />
          <TruncatedNotice truncated={query.data.truncated === true} />
          <Pager
            page={cursorStack.length + 1}
            hasMore={query.data.nextCursor !== null && query.data.nextCursor !== undefined}
            total={typeof query.data.total === 'number' ? query.data.total : undefined}
            onPrevious={() => setCursorStack((stack) => stack.slice(0, -1))}
            onNext={onNext}
            disabled={query.isFetching}
          />
        </>
      ) : null}
    </Stack>
  )
}
