import { Checkbox, Group, NativeSelect, Stack, Title } from '@mantine/core'
import { useState } from 'react'
import { useViewerClient } from '../api/clientContext'
import { TASK_STATUSES, type TaskListItem, type TaskPage, type TaskStatus } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { Link } from '../app/router'
import {
  DataTable,
  type DataTableColumn,
  ErrorBanner,
  Pager,
  RefBadge,
  StatusBadge,
  TruncatedNotice,
} from '../components'

const STATUS_OPTIONS = [
  { value: '', label: 'All statuses' },
  ...TASK_STATUSES.map((status) => ({ value: status, label: status })),
]

const COLUMNS: readonly DataTableColumn<TaskListItem>[] = [
  {
    key: 'id',
    header: 'ID',
    render: (task) => <RefBadge href={`/tasks/${encodeURIComponent(task.id)}`}>{task.id}</RefBadge>,
  },
  {
    key: 'title',
    header: 'Title',
    render: (task) => <Link to={`/tasks/${encodeURIComponent(task.id)}`}>{task.title}</Link>,
  },
  {
    key: 'status',
    header: 'Status',
    render: (task) => <StatusBadge status={task.status} />,
  },
  {
    key: 'blockedReason',
    header: 'Blocked reason',
    render: (task) => task.blockedReason ?? '—',
  },
  {
    key: 'updatedAt',
    header: 'Updated',
    render: (task) => task.updatedAt,
  },
  {
    key: 'archivedAt',
    header: 'Archived',
    render: (task) => task.archivedAt ?? '—',
  },
]

export default function TasksPage() {
  const client = useViewerClient()
  const [status, setStatus] = useState<TaskStatus | ''>('')
  const [includeArchived, setIncludeArchived] = useState(false)
  const [cursorStack, setCursorStack] = useState<string[]>([])
  const cursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : undefined

  const query = useViewerQuery<TaskPage>(
    `tasks:${status}:${includeArchived ? '1' : '0'}:${cursor ?? 'first'}`,
    (signal) =>
      client.tasks(
        {
          ...(status === '' ? {} : { status }),
          ...(includeArchived ? { includeArchived: true } : {}),
          ...(cursor === undefined ? {} : { cursor }),
        },
        signal,
      ),
  )

  const rows = query.data?.tasks ?? []
  const nextCursor = query.data?.nextCursor ?? null

  return (
    <Stack gap="md">
      <Title order={2}>Tasks</Title>
      <Group align="flex-end" gap="md" wrap="wrap">
        <NativeSelect
          label="Status filter"
          data={STATUS_OPTIONS}
          value={status}
          onChange={(event) => {
            const value = event.currentTarget.value
            setStatus(value as TaskStatus | '')
            setCursorStack([])
          }}
        />
        <Checkbox
          label="Show archived"
          checked={includeArchived}
          onChange={(event) => {
            setIncludeArchived(event.currentTarget.checked)
            setCursorStack([])
          }}
        />
      </Group>
      {query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot load tasks" onRetry={query.refresh} />
      ) : query.isLoading ? (
        <DataTable columns={COLUMNS} rows={[]} rowKey={(task) => task.id} isLoading />
      ) : (
        <>
          <DataTable
            columns={COLUMNS}
            rows={rows}
            rowKey={(task) => task.id}
            emptyTitle="No tasks found"
            emptyDescription="Adjust the status filter or include archived tasks to see more."
          />
          <TruncatedNotice truncated={query.data?.truncated ?? false} />
          {query.data !== null ? (
            <Pager
              page={cursorStack.length + 1}
              hasMore={nextCursor !== null}
              total={query.data.total}
              onPrevious={() => setCursorStack((previous) => previous.slice(0, -1))}
              onNext={() => {
                if (nextCursor === null) return
                setCursorStack((previous) => [...previous, nextCursor])
              }}
              disabled={query.isFetching}
            />
          ) : null}
        </>
      )}
    </Stack>
  )
}
