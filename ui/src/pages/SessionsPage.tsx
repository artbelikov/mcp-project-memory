import { Button, Group, NativeSelect, Stack, Text, TextInput, Title } from '@mantine/core'
import { type FormEvent, useState } from 'react'
import { useViewerClient } from '../api/clientContext'
import {
  SESSION_STATES,
  type SessionListItem,
  type SessionPage,
  type SessionState,
} from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { Link } from '../app/router'
import {
  DataTable,
  type DataTableColumn,
  ErrorBanner,
  LoadingSkeleton,
  Pager,
  StatusBadge,
  TruncatedNotice,
} from '../components'
import { asArray, displayText, LabelsList } from './sessionReviewHelpers'

type StateFilter = '' | SessionState | 'open'

const STATE_OPTIONS = [
  { value: '', label: 'All' },
  ...SESSION_STATES.map((state) => ({ value: state, label: state })),
  { value: 'open', label: 'open' },
]

const columns: DataTableColumn<SessionListItem>[] = [
  {
    key: 'state',
    header: 'State',
    render: (item) => (
      <Stack gap={2}>
        <Group gap={4} wrap="wrap">
          <StatusBadge status={item.state} />
        </Group>
        {item.stateReason ? (
          <Text size="xs" c="dimmed">
            State reason: {item.stateReason}
          </Text>
        ) : null}
      </Stack>
    ),
  },
  {
    key: 'session',
    header: 'Session',
    render: (item) => (
      <Stack gap={2}>
        <Link to={`/sessions/${encodeURIComponent(item.id)}`}>{item.id}</Link>
        <Text size="sm">{item.name}</Text>
      </Stack>
    ),
  },
  {
    key: 'task',
    header: 'Task',
    render: (item) =>
      item.taskId ? (
        <Link to={`/tasks/${encodeURIComponent(item.taskId)}`}>{item.taskId}</Link>
      ) : (
        <Text size="sm" c="dimmed">
          —
        </Text>
      ),
  },
  {
    key: 'labels',
    header: 'Labels',
    render: (item) => <LabelsList source={item} />,
  },
  {
    key: 'started',
    header: 'Started',
    render: (item) => <Text size="sm">{displayText(item.startedAt)}</Text>,
  },
  {
    key: 'checkpointed',
    header: 'Checkpointed',
    render: (item) => <Text size="sm">{displayText(item.checkpointedAt)}</Text>,
  },
  {
    key: 'closed',
    header: 'Closed',
    render: (item) => <Text size="sm">{displayText(item.closedAt)}</Text>,
  },
]

export default function SessionsPage() {
  const client = useViewerClient()
  const [stateFilter, setStateFilter] = useState<StateFilter>('')
  const [taskInput, setTaskInput] = useState('')
  const [taskFilter, setTaskFilter] = useState('')
  const [cursorStack, setCursorStack] = useState<string[]>([])
  const cursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : undefined
  const queryKey = `sessions|${stateFilter}|${taskFilter}|${cursor ?? ''}`
  const query = useViewerQuery<SessionPage>(
    queryKey,
    (signal) =>
      client.sessions(
        {
          state: stateFilter === '' ? undefined : stateFilter,
          taskId: taskFilter === '' ? undefined : taskFilter,
          cursor,
        },
        signal,
      ),
    { pollIntervalMs: 0 },
  )

  const sessions = asArray<SessionListItem>(query.data?.sessions)

  const onApply = (event: FormEvent<HTMLFormElement>): void => {
    event.preventDefault()
    setTaskFilter(taskInput.trim())
    setCursorStack([])
  }

  const onNext = (): void => {
    const nextCursor = query.data?.nextCursor ?? null
    if (nextCursor !== null) setCursorStack((stack) => [...stack, nextCursor])
  }

  return (
    <Stack gap="md">
      <Title order={2}>Sessions</Title>
      <form onSubmit={onApply}>
        <Group align="flex-end" gap="sm" wrap="wrap">
          <NativeSelect
            label="State"
            value={stateFilter}
            data={STATE_OPTIONS}
            onChange={(event) => {
              setStateFilter(event.currentTarget.value as StateFilter)
              setCursorStack([])
            }}
          />
          <TextInput
            label="Task ID"
            placeholder="e.g. T50"
            value={taskInput}
            onChange={(event) => setTaskInput(event.currentTarget.value)}
          />
          <Button type="submit" variant="light">
            Apply
          </Button>
        </Group>
      </form>
      {query.error !== null ? <ErrorBanner error={query.error} onRetry={query.refresh} /> : null}
      {query.isLoading ? <LoadingSkeleton lines={5} label="Loading sessions" /> : null}
      {!query.isLoading && query.error === null && query.data !== null ? (
        <>
          <DataTable
            columns={columns}
            rows={sessions}
            rowKey={(row) => row.id}
            emptyTitle="No sessions found"
            emptyDescription="No sessions match the current filters."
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
