import { Badge, Button, Group, NativeSelect, Stack, Text, TextInput, Title } from '@mantine/core'
import { type FormEvent, useState } from 'react'
import { useViewerClient } from '../api/clientContext'
import { REVIEW_PHASES, type ReviewListItem, type ReviewPage, type ReviewPhase } from '../api/types'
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
import { asArray, BadgeOrDash, displayText } from './sessionReviewHelpers'

type PhaseFilter = '' | ReviewPhase

const PHASE_OPTIONS = [
  { value: '', label: 'All' },
  ...REVIEW_PHASES.map((phase) => ({ value: phase, label: phase })),
]

const columns: DataTableColumn<ReviewListItem>[] = [
  {
    key: 'ref',
    header: 'Ref',
    render: (item) => <Link to={`/reviews/${encodeURIComponent(item.ref)}`}>{item.ref}</Link>,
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
    key: 'cycle',
    header: 'Cycle',
    render: (item) => <Text size="sm">{displayText(item.cycle)}</Text>,
  },
  {
    key: 'round',
    header: 'Round',
    render: (item) => <Text size="sm">{displayText(item.round)}</Text>,
  },
  {
    key: 'phase',
    header: 'Phase',
    render: (item) => <BadgeOrDash value={item.phase} />,
  },
  {
    key: 'risk',
    header: 'Risk',
    render: (item) => <BadgeOrDash value={item.risk} />,
  },
  {
    key: 'verdict',
    header: 'Verdict',
    render: (item) => <BadgeOrDash value={item.verdict} />,
  },
  {
    key: 'markers',
    header: 'Markers',
    render: (item) => (
      <Stack gap={2}>
        <Group gap={4} wrap="wrap">
          {item.legacy ? (
            <Badge size="xs" variant="light" color="gray">
              legacy
            </Badge>
          ) : null}
          {item.verificationOnly ? (
            <Badge size="xs" variant="light" color="gray">
              verification only
            </Badge>
          ) : null}
          {item.revokedAt ? (
            <Badge size="xs" variant="light" color="red">
              revoked
            </Badge>
          ) : null}
          {!item.legacy && !item.verificationOnly && !item.revokedAt ? (
            <Text size="xs" c="dimmed">
              —
            </Text>
          ) : null}
        </Group>
        {item.revokedAt && item.revokedReason ? (
          <Text size="xs" c="dimmed">
            {item.revokedReason}
          </Text>
        ) : null}
      </Stack>
    ),
  },
  {
    key: 'updated',
    header: 'Updated',
    render: (item) => <Text size="sm">{displayText(item.updatedAt)}</Text>,
  },
]

export default function ReviewsPage() {
  const client = useViewerClient()
  const [taskInput, setTaskInput] = useState('')
  const [taskFilter, setTaskFilter] = useState('')
  const [phaseFilter, setPhaseFilter] = useState<PhaseFilter>('')
  const [cursorStack, setCursorStack] = useState<string[]>([])
  const cursor = cursorStack.length > 0 ? cursorStack[cursorStack.length - 1] : undefined
  const queryKey = `reviews|${taskFilter}|${phaseFilter}|${cursor ?? ''}`
  const query = useViewerQuery<ReviewPage>(
    queryKey,
    (signal) =>
      client.reviews(
        {
          taskId: taskFilter === '' ? undefined : taskFilter,
          phase: phaseFilter === '' ? undefined : phaseFilter,
          cursor,
        },
        signal,
      ),
    { pollIntervalMs: 0 },
  )
  const reviews = asArray<ReviewListItem>(query.data?.reviews)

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
      <Title order={2}>Reviews</Title>
      <form onSubmit={onApply}>
        <Group align="flex-end" gap="sm" wrap="wrap">
          <TextInput
            label="Task ID"
            placeholder="e.g. T50"
            value={taskInput}
            onChange={(event) => setTaskInput(event.currentTarget.value)}
          />
          <NativeSelect
            label="Phase"
            value={phaseFilter}
            data={PHASE_OPTIONS}
            onChange={(event) => {
              setPhaseFilter(event.currentTarget.value as PhaseFilter)
              setCursorStack([])
            }}
          />
          <Button type="submit" variant="light">
            Apply
          </Button>
        </Group>
      </form>
      {query.error !== null ? <ErrorBanner error={query.error} onRetry={query.refresh} /> : null}
      {query.isLoading ? <LoadingSkeleton lines={5} label="Loading reviews" /> : null}
      {!query.isLoading && query.error === null && query.data !== null ? (
        <>
          <DataTable
            columns={columns}
            rows={reviews}
            rowKey={(row) => `${row.ref}-${row.id}`}
            emptyTitle="No reviews found"
            emptyDescription="No reviews match the current filters."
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
