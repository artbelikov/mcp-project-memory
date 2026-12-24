import { Box, Group, List, Paper, Stack, Text, Title } from '@mantine/core'
import { ViewerApiError } from '../api/client'
import { useViewerClient } from '../api/clientContext'
import type {
  AttentionReport,
  ContextItem,
  Criterion,
  ReadinessAssessment,
  ReviewSummary,
  TaskClaimSummary,
  TaskContext,
  ViewerTaskDetail,
} from '../api/types'
import { useViewerQuery, type ViewerQueryState } from '../api/useViewerQuery'
import { Link, useRouteParams } from '../app/router'
import {
  DataTable,
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  RefBadge,
  SafeMarkdown,
  StatusBadge,
  TruncatedNotice,
} from '../components'

function TaskNotFound({ id }: { id: string }) {
  return (
    <EmptyState
      title="Task not found"
      description={
        id.length > 0
          ? `No task with id "${id}" exists in this project.`
          : 'No task id was provided.'
      }
      action={<Link to="/tasks">Back to tasks</Link>}
    />
  )
}

function ReadinessList({
  label,
  values,
  empty,
}: {
  label: string
  values: string[] | null
  empty: string
}) {
  const items = values ?? []
  return (
    <Box>
      <Text size="sm" fw={600}>
        {label}
      </Text>
      {items.length === 0 ? (
        <Text size="sm" c="dimmed">
          {empty}
        </Text>
      ) : (
        <List size="sm" spacing={2}>
          {items.map((value) => (
            <List.Item key={`${label}:${value}`}>{value}</List.Item>
          ))}
        </List>
      )}
    </Box>
  )
}

function ReadinessPanel({ readiness }: { readiness: ReadinessAssessment }) {
  const record = readiness.record
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="xs">
        <Title order={3}>Readiness</Title>
        <Text size="sm">Can start: {readiness.canStart ? 'yes' : 'no'}</Text>
        {readiness.blockers.length === 0 ? (
          <Text size="sm" c="dimmed">
            No readiness blockers.
          </Text>
        ) : (
          <Stack gap={4}>
            {readiness.blockers.map((blocker) => (
              <Text key={`${blocker.code}:${blocker.message}`} size="sm">
                {blocker.code}: {blocker.message}
              </Text>
            ))}
          </Stack>
        )}
        {record === null ? (
          <Text size="sm" c="dimmed">
            No readiness drill recorded.
          </Text>
        ) : (
          <Stack gap="xs">
            <Text size="sm">
              <Text span fw={600}>
                Goal:{' '}
              </Text>
              {record.goal}
            </Text>
            <Text size="sm">
              <Text span fw={600}>
                Acceptance:{' '}
              </Text>
              {record.acceptance}
            </Text>
            <ReadinessList
              label="Criteria"
              values={record.criteria}
              empty="No criteria selected."
            />
            <ReadinessList label="Serves" values={record.serves} empty="No served refs." />
            <ReadinessList
              label="Out of scope"
              values={record.outOfScope}
              empty="Nothing excluded."
            />
            <ReadinessList
              label="Commands"
              values={record.commands}
              empty="No commands promised."
            />
            <Text size="xs" c="dimmed">
              Revision: {record.revision} · Created: {record.createdAt}
            </Text>
          </Stack>
        )}
      </Stack>
    </Paper>
  )
}

function ReviewPanel({ review }: { review: ReviewSummary | null }) {
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="xs">
        <Title order={3}>Review summary</Title>
        {review === null ? (
          <Text size="sm" c="dimmed">
            No review yet.
          </Text>
        ) : (
          <Stack gap="xs">
            <Group gap="xs" wrap="wrap" align="center">
              <RefBadge href={`/reviews/${encodeURIComponent(review.ref)}`}>{review.ref}</RefBadge>
              <StatusBadge status={review.phase} />
              <StatusBadge status={review.risk} />
              {review.verdict === null ? null : <StatusBadge status={review.verdict} />}
            </Group>
            <Text size="sm">
              Cycle: {review.cycle} · Round: {review.round}
            </Text>
            <Text size="sm">Verdict: {review.verdict ?? 'none'}</Text>
            <Text size="sm">Open findings: {review.openFindings}</Text>
            <Text size="sm">Can complete: {review.canComplete ? 'yes' : 'no'}</Text>
          </Stack>
        )}
      </Stack>
    </Paper>
  )
}

function ClaimPanel({ claim }: { claim: TaskClaimSummary | null }) {
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="xs">
        <Title order={3}>Claim</Title>
        {claim === null ? (
          <Text size="sm" c="dimmed">
            No claim recorded.
          </Text>
        ) : (
          <Stack gap="xs">
            <Text size="sm">Owner: {claim.owner}</Text>
            <Text size="sm">State: {claim.state}</Text>
            <Group gap="md" wrap="wrap">
              <Text size="sm">Active: {claim.active ? 'yes' : 'no'}</Text>
              <Text size="sm">Expired: {claim.expired ? 'yes' : 'no'}</Text>
            </Group>
            <Text size="sm">Expires at: {claim.expiresAt}</Text>
            {claim.invalidatedReason === null ? null : (
              <Text size="sm">Invalidated reason: {claim.invalidatedReason}</Text>
            )}
          </Stack>
        )}
      </Stack>
    </Paper>
  )
}

function AttentionPanel({ attention }: { attention: AttentionReport }) {
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="xs">
        <Title order={3}>Attention</Title>
        <Text size="sm">Total attention items: {attention.counts.total}</Text>
        <Group gap="md" wrap="wrap">
          <Text size="xs" c="dimmed">
            Expired claims: {attention.counts.expiredClaims}
          </Text>
          <Text size="xs" c="dimmed">
            Knowledge conflicts: {attention.counts.knowledgeConflicts}
          </Text>
          <Text size="xs" c="dimmed">
            Stale handoffs: {attention.counts.staleHandoffs}
          </Text>
          <Text size="xs" c="dimmed">
            Missing checks: {attention.counts.missingChecks}
          </Text>
          <Text size="xs" c="dimmed">
            Review blockers: {attention.counts.reviewBlockers}
          </Text>
          <Text size="xs" c="dimmed">
            Readiness gaps: {attention.counts.readinessGaps}
          </Text>
        </Group>
        {attention.items.length === 0 ? (
          <Text size="sm" c="dimmed">
            No attention items.
          </Text>
        ) : (
          <Stack gap="sm">
            {attention.items.map((item) => (
              <Box key={`${item.code}:${item.taskId ?? 'none'}:${item.message}:${item.action}`}>
                <Group gap="xs" wrap="wrap" align="center">
                  <Text size="sm" fw={600}>
                    {item.code}
                  </Text>
                  {item.status === undefined ? null : <StatusBadge status={item.status} />}
                  {item.taskId === undefined ? null : (
                    <Link to={`/tasks/${encodeURIComponent(item.taskId)}`}>{item.taskId}</Link>
                  )}
                </Group>
                <Text size="sm">{item.message}</Text>
                <Text size="xs" c="dimmed">
                  Action: {item.action}
                </Text>
                {item.detail.length === 0 ? null : (
                  <Text size="xs" c="dimmed">
                    {item.detail}
                  </Text>
                )}
              </Box>
            ))}
          </Stack>
        )}
        <TruncatedNotice truncated={attention.truncated} />
      </Stack>
    </Paper>
  )
}

function TaskDetailContent({ detail }: { detail: ViewerTaskDetail }) {
  const { task } = detail
  return (
    <Stack gap="lg">
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Group gap="sm" align="center" wrap="wrap">
            <Text fw={700}>{task.id}</Text>
            <Title order={3}>{task.title}</Title>
            <StatusBadge status={task.status} />
            {task.archivedAt === null ? null : <StatusBadge status="archived" />}
          </Group>
          {task.blockedReason === null ? null : (
            <Text size="sm" c="red">
              Blocked reason: {task.blockedReason}
            </Text>
          )}
          <Text size="xs" c="dimmed">
            Created: {task.createdAt}
          </Text>
          <Text size="xs" c="dimmed">
            Updated: {task.updatedAt}
          </Text>
          <Text size="xs" c="dimmed">
            Archived: {task.archivedAt ?? '—'}
          </Text>
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={3}>Spec</Title>
          {task.spec.trim().length === 0 ? (
            <Text size="sm" c="dimmed">
              No spec provided.
            </Text>
          ) : (
            <SafeMarkdown content={task.spec} />
          )}
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Title order={3}>Dependencies</Title>
          <Stack gap="xs">
            <Text size="sm" fw={600}>
              Depends on
            </Text>
            {detail.dependsOn.length === 0 ? (
              <Text size="sm" c="dimmed">
                No dependencies.
              </Text>
            ) : (
              <Group gap="xs" wrap="wrap">
                {detail.dependsOn.map((dependency) => (
                  <RefBadge key={dependency} href={`/tasks/${encodeURIComponent(dependency)}`}>
                    {dependency}
                  </RefBadge>
                ))}
              </Group>
            )}
          </Stack>
          <Stack gap="xs">
            <Text size="sm" fw={600}>
              Dependents
            </Text>
            {detail.dependents.length === 0 ? (
              <Text size="sm" c="dimmed">
                No dependents.
              </Text>
            ) : (
              <Group gap="xs" wrap="wrap">
                {detail.dependents.map((dependent) => (
                  <RefBadge key={dependent} href={`/tasks/${encodeURIComponent(dependent)}`}>
                    {dependent}
                  </RefBadge>
                ))}
              </Group>
            )}
          </Stack>
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={3}>Criteria</Title>
          <DataTable
            columns={[
              {
                key: 'ref',
                header: 'Ref',
                render: (criterion: Criterion) => <RefBadge>{criterion.ref}</RefBadge>,
              },
              {
                key: 'text',
                header: 'Text',
                render: (criterion: Criterion) => criterion.text,
              },
            ]}
            rows={detail.criteria}
            rowKey={(criterion) => criterion.ref}
            emptyTitle="No criteria"
            emptyDescription="This task has no structured acceptance criteria."
          />
        </Stack>
      </Paper>

      <ReadinessPanel readiness={detail.readiness} />
      <ReviewPanel review={detail.review} />
      <ClaimPanel claim={detail.claim} />
      <AttentionPanel attention={detail.attention} />
    </Stack>
  )
}

function contextHref(kind: ContextItem['kind'], ref: string): string | undefined {
  switch (kind) {
    case 'task':
      return `/tasks/${encodeURIComponent(ref)}`
    case 'decision':
      return `/decisions/${encodeURIComponent(ref)}`
    case 'fact':
      return `/facts/${encodeURIComponent(ref)}`
    case 'review':
      return `/reviews/${encodeURIComponent(ref)}`
    case 'plan':
      return '/plan'
    default:
      return undefined
  }
}

function lifecycleFlags(item: ContextItem): string[] {
  const flags: string[] = []
  if (item.stale === true) flags.push('stale')
  if (item.needsVerification === true) flags.push('needs verification')
  if (item.expired === true) flags.push('expired')
  if (item.future === true) flags.push('future')
  if (item.superseded === true) flags.push('superseded')
  if (item.disputed === true) flags.push('disputed')
  if (item.qualified === true) flags.push('qualified')
  if (item.conflict === true) flags.push('conflict')
  return flags.filter((flag) => flag !== item.status)
}

function TaskContextContent({ context }: { context: TaskContext }) {
  const totals = Object.entries(context.totals)
  return (
    <Stack gap="xs">
      <Text size="sm">Budget: {context.budget}</Text>
      {totals.length === 0 ? null : (
        <Text size="sm" c="dimmed">
          Totals: {totals.map(([key, value]) => `${key}=${value}`).join(', ')}
        </Text>
      )}
      {context.truncated || context.omitted > 0 ? (
        <Text size="xs" c="dimmed">
          Context is bounded{context.truncated ? ' and truncated' : ''}; {context.omitted} item(s)
          omitted.
        </Text>
      ) : null}
      {context.items.length === 0 ? (
        <Text size="sm" c="dimmed">
          No context items.
        </Text>
      ) : (
        <Stack gap="sm">
          {context.items.map((item) => {
            const href = contextHref(item.kind, item.ref)
            const flags = lifecycleFlags(item)
            return (
              <Box key={`${item.kind}:${item.ref}:${item.title}`}>
                <Group gap="xs" wrap="wrap" align="center">
                  <Text size="xs" c="dimmed" tt="uppercase">
                    {item.kind}
                  </Text>
                  <RefBadge href={href}>{item.ref}</RefBadge>
                  <Text size="sm" fw={600}>
                    {item.title}
                  </Text>
                  {item.status === undefined ? null : <StatusBadge status={item.status} />}
                  {flags.map((flag) => (
                    <StatusBadge key={flag} status={flag} label={flag} />
                  ))}
                </Group>
                {item.preview.length === 0 ? null : <Text size="sm">{item.preview}</Text>}
                <Text size="xs" c="dimmed">
                  Reason: {item.reason}
                  {item.reasons.length > 0 ? ` (${item.reasons.join(', ')})` : ''}
                </Text>
                {item.detail.length === 0 ? null : (
                  <Text size="xs" c="dimmed">
                    Detail: {item.detail}
                  </Text>
                )}
                {item.conflictsWith !== undefined && item.conflictsWith.length > 0 ? (
                  <Text size="xs" c="dimmed">
                    Conflicts with: {item.conflictsWith.join(', ')}
                  </Text>
                ) : null}
              </Box>
            )
          })}
        </Stack>
      )}
    </Stack>
  )
}

function TaskContextPanel({ query }: { query: ViewerQueryState<TaskContext> }) {
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="sm">
        <Title order={3}>Bounded context</Title>
        {query.isLoading ? <LoadingSkeleton lines={3} label="Loading task context" /> : null}
        {query.error !== null ? (
          <ErrorBanner
            error={query.error}
            title="Cannot load task context"
            onRetry={query.refresh}
          />
        ) : null}
        {query.data !== null ? <TaskContextContent context={query.data} /> : null}
      </Stack>
    </Paper>
  )
}

export default function TaskDetailPage() {
  const client = useViewerClient()
  const params = useRouteParams()
  const id = params.id ?? ''
  const detail = useViewerQuery<ViewerTaskDetail>(
    `task:${id}`,
    (signal) => client.task(id, signal),
    { enabled: id.length > 0 },
  )
  const context = useViewerQuery<TaskContext>(
    `task-context:${id}`,
    (signal) => client.taskContext(id, undefined, signal),
    { enabled: id.length > 0 },
  )
  const notFound = detail.error instanceof ViewerApiError && detail.error.status === 404

  return (
    <Stack gap="md">
      <Title order={2}>Task detail</Title>
      {id.length === 0 ? (
        <TaskNotFound id={id} />
      ) : detail.isLoading ? (
        <LoadingSkeleton lines={5} label="Loading task detail" />
      ) : notFound ? (
        <TaskNotFound id={id} />
      ) : detail.error !== null ? (
        <ErrorBanner error={detail.error} title="Cannot load task" onRetry={detail.refresh} />
      ) : detail.data !== null ? (
        <>
          <TaskDetailContent detail={detail.data} />
          <TaskContextPanel query={context} />
        </>
      ) : null}
    </Stack>
  )
}
