import { Box, Card, Group, List, Paper, SimpleGrid, Stack, Text, Title } from '@mantine/core'
import { useViewerClient } from '../api/clientContext'
import {
  FACT_KINDS,
  TASK_STATUSES,
  type TaskListItem,
  type TaskStatus,
  type ViewerOverview,
  type ViewerResume,
} from '../api/types'
import { useViewerQuery, type ViewerQueryState } from '../api/useViewerQuery'
import { Link } from '../app/router'
import {
  CodeBlock,
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  RefBadge,
  SafeMarkdown,
  StatusBadge,
  TruncatedNotice,
} from '../components'

const STATUS_LABELS: Record<TaskStatus, string> = {
  todo: 'Todo',
  'in-progress': 'In progress',
  blocked: 'Blocked',
  done: 'Done',
  cancelled: 'Cancelled',
}

const RESUME_KNOWN_KEYS = new Set([
  'operation',
  'readOnly',
  'generatedAt',
  'project',
  'versions',
  'gates',
  'selection',
  'boardState',
  'session',
  'task',
  'handoff',
  'next',
  'ready',
  'blockers',
  'obligations',
  'otherActive',
  'recentChanges',
  'relevantRefs',
  'attention',
  'drift',
  'handles',
  'truncated',
])

type ResumeTaskRef = { id: string; title: string | null; status: string | null }

type ResumeHandoffSection = { name: string; body: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null
}

function extractTaskRef(value: unknown): ResumeTaskRef | null {
  if (!isRecord(value)) return null
  const id = asString(value.id)
  if (id === null) return null
  return { id, title: asString(value.title), status: asString(value.status) }
}

function extractTaskList(value: unknown): ResumeTaskRef[] {
  if (!Array.isArray(value)) return []
  const tasks: ResumeTaskRef[] = []
  for (const entry of value) {
    const task = extractTaskRef(entry)
    if (task !== null) tasks.push(task)
  }
  return tasks
}

function extractHandoffSections(value: unknown): ResumeHandoffSection[] {
  if (!isRecord(value) || !Array.isArray(value.sections)) return []
  const sections: ResumeHandoffSection[] = []
  for (const entry of value.sections) {
    if (!isRecord(entry)) continue
    const name = asString(entry.name)
    if (name === null) continue
    sections.push({
      name,
      body: asString(entry.body) ?? asString(entry.preview) ?? '',
    })
  }
  return sections
}

function describeEntry(entry: unknown): string | null {
  if (typeof entry === 'string' && entry.length > 0) return entry
  if (typeof entry === 'number' || typeof entry === 'boolean') return String(entry)
  if (isRecord(entry)) {
    const main =
      asString(entry.message) ??
      asString(entry.title) ??
      asString(entry.command) ??
      asString(entry.code) ??
      asString(entry.id) ??
      asString(entry.name)
    if (main === null) return null
    const blockedReason = asString(entry.blockedReason)
    const action = asString(entry.action) ?? asString(entry.status)
    const suffix = blockedReason ?? action
    return suffix === null ? main : `${main} (${suffix})`
  }
  return null
}

function extractTextList(value: unknown): string[] {
  if (Array.isArray(value)) {
    const result: string[] = []
    for (const entry of value) {
      const text = describeEntry(entry)
      if (text !== null) result.push(text)
    }
    return result
  }
  if (isRecord(value)) {
    const message = asString(value.message) ?? asString(value.title)
    if (message !== null) return [message]
    return Object.entries(value)
      .filter(
        ([, entry]) =>
          (typeof entry === 'string' && entry.length > 0) ||
          typeof entry === 'number' ||
          typeof entry === 'boolean',
      )
      .map(([key, entry]) => `${key}: ${String(entry)}`)
  }
  if (typeof value === 'string' && value.length > 0) return [value]
  return []
}

function hasMeaningfulContent(value: unknown): boolean {
  if (value === undefined || value === null) return false
  if (typeof value === 'string') return value.length > 0
  if (typeof value === 'number' || typeof value === 'boolean') return true
  if (Array.isArray(value)) return value.some((entry) => hasMeaningfulContent(entry))
  if (isRecord(value)) {
    return Object.values(value).some((entry) => hasMeaningfulContent(entry))
  }
  return false
}

function extractObligationLines(value: unknown): string[] {
  if (!isRecord(value)) return extractTextList(value)
  const lines: string[] = []
  const readiness = value.readiness
  if (isRecord(readiness)) {
    const latest = isRecord(readiness.latest) ? readiness.latest : null
    const goal = latest === null ? null : asString(latest.goal)
    const revision = latest === null ? undefined : latest.revision
    const canStart = readiness.canStart === true ? 'can start' : 'cannot start'
    const heading =
      goal === null
        ? `Readiness: ${canStart}`
        : `Readiness: ${goal}${typeof revision === 'number' ? ` (rev ${revision})` : ''} (${canStart})`
    if (latest !== null || readiness.canStart === true || readiness.canStart === false) {
      lines.push(heading)
    }
    for (const blocker of extractTextList(readiness.blockers)) {
      lines.push(`Readiness blocker: ${blocker}`)
    }
  } else if (readiness !== null && readiness !== undefined) {
    lines.push(...extractTextList(readiness).map((line) => `Readiness: ${line}`))
  }
  const review = value.review
  if (isRecord(review)) {
    const summary = isRecord(review.summary) ? review.summary : null
    if (summary !== null) {
      const ref = asString(summary.ref)
      const phase = asString(summary.phase)
      const verdict = asString(summary.verdict)
      const findings =
        typeof summary.openFindings === 'number' ? `${summary.openFindings} open finding(s)` : null
      const parts = [ref, phase, verdict, findings].filter((part): part is string => part !== null)
      if (parts.length > 0) lines.push(`Review: ${parts.join(' · ')}`)
    }
    if (typeof review.canComplete === 'boolean') {
      lines.push(`Review can complete: ${review.canComplete ? 'yes' : 'no'}`)
    }
    for (const blocker of extractTextList(review.blockers)) {
      lines.push(`Review blocker: ${blocker}`)
    }
  } else if (review !== null && review !== undefined) {
    lines.push(...extractTextList(review).map((line) => `Review: ${line}`))
  }
  for (const check of extractTextList(value.checks)) {
    lines.push(`Check: ${check}`)
  }
  if (lines.length > 0) return lines
  return extractTextList(value)
}

function StatCard({
  label,
  value,
  detail,
}: {
  label: string
  value: number | string
  detail?: string
}) {
  return (
    <Card withBorder padding="sm" radius="md">
      <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
        {label}
      </Text>
      <Text size="xl" fw={700}>
        {value}
      </Text>
      {detail === undefined ? null : (
        <Text size="xs" c="dimmed">
          {detail}
        </Text>
      )}
    </Card>
  )
}

function TaskRefRow({ task }: { task: ResumeTaskRef }) {
  return (
    <Group gap="xs" align="center">
      <RefBadge href={`/tasks/${encodeURIComponent(task.id)}`}>{task.id}</RefBadge>
      {task.title === null ? null : <Text size="sm">{task.title}</Text>}
      {task.status === null ? null : <StatusBadge status={task.status} />}
    </Group>
  )
}

function ResumeDetails({ data }: { data: ViewerResume }) {
  const sessionRecord = isRecord(data.session) ? data.session : null
  const taskRecord = isRecord(data.task) ? data.task : null
  const taskRef = extractTaskRef(data.task)
  const handoffSections = extractHandoffSections(data.handoff)
  const nextSource = isRecord(data.next) ? data.next : null
  const nextTask =
    nextSource === null
      ? null
      : extractTaskRef(isRecord(nextSource.next) ? nextSource.next : nextSource)
  const readyTasks = extractTaskList(
    Array.isArray(data.ready) ? data.ready : nextSource !== null ? nextSource.ready : undefined,
  )
  const blockers = extractTextList(data.blockers)
  const obligations = extractObligationLines(data.obligations)
  const hasRawBlockers = hasMeaningfulContent(data.blockers) && blockers.length === 0
  const hasRawObligations = hasMeaningfulContent(data.obligations) && obligations.length === 0

  const renderedKnown =
    sessionRecord !== null ||
    taskRecord !== null ||
    handoffSections.length > 0 ||
    nextTask !== null ||
    readyTasks.length > 0 ||
    blockers.length > 0 ||
    obligations.length > 0 ||
    hasRawBlockers ||
    hasRawObligations ||
    data.truncated === true

  if (!renderedKnown) {
    const unknownKeys = Object.keys(data).filter((key) => !RESUME_KNOWN_KEYS.has(key))
    if (unknownKeys.length > 0) {
      return <CodeBlock code={JSON.stringify(data, null, 2)} label="Resume payload" />
    }
    return (
      <EmptyState
        title="No resume activity"
        description="No active session, task, handoff preview, ready tasks or blockers were reported."
      />
    )
  }

  const sessionName = asString(sessionRecord?.name) ?? asString(sessionRecord?.id)
  const sessionState = asString(sessionRecord?.state)
  const sessionTaskId = asString(sessionRecord?.taskId)
  const sessionWorkspace = asString(sessionRecord?.workspace)
  const sessionBranch = asString(sessionRecord?.branch)
  const sessionHead = asString(sessionRecord?.head)
  const sessionHasKnownFields =
    sessionName !== null ||
    sessionState !== null ||
    sessionTaskId !== null ||
    sessionWorkspace !== null ||
    sessionBranch !== null ||
    sessionHead !== null
  const sessionSummary = [sessionName, sessionState, sessionWorkspace, sessionBranch, sessionHead]
    .filter((value): value is string => value !== null)
    .join(' · ')

  return (
    <Stack gap="xs">
      {sessionRecord === null ? null : sessionHasKnownFields ? (
        <Text size="sm">
          <Text span fw={600}>
            Session:{' '}
          </Text>
          {sessionSummary}
          {sessionTaskId === null ? null : (
            <>
              {' · task '}
              <Link to={`/tasks/${encodeURIComponent(sessionTaskId)}`}>{sessionTaskId}</Link>
            </>
          )}
        </Text>
      ) : (
        <CodeBlock code={JSON.stringify(sessionRecord, null, 2)} label="Session" />
      )}
      {taskRecord === null ? null : taskRef === null ? (
        <CodeBlock code={JSON.stringify(taskRecord, null, 2)} label="Task" />
      ) : (
        <Group gap="xs" align="center">
          <Text size="sm" fw={600}>
            Task:
          </Text>
          <TaskRefRow task={taskRef} />
        </Group>
      )}
      {handoffSections.length > 0 ? (
        <Box>
          <Text size="sm" fw={600}>
            Handoff
          </Text>
          <List size="sm" spacing={4}>
            {handoffSections.map((section) => (
              <List.Item key={section.name}>
                <Text size="sm" fw={600}>
                  {section.name}
                </Text>
                {section.body.length === 0 ? null : (
                  <Text size="sm" c="dimmed">
                    {section.body.length > 240 ? `${section.body.slice(0, 240)}…` : section.body}
                  </Text>
                )}
              </List.Item>
            ))}
          </List>
        </Box>
      ) : null}
      {nextTask === null ? null : (
        <Group gap="xs" align="center">
          <Text size="sm" fw={600}>
            Next:
          </Text>
          <TaskRefRow task={nextTask} />
        </Group>
      )}
      {readyTasks.length > 0 ? (
        <Box>
          <Text size="sm" fw={600}>
            Ready tasks
          </Text>
          <Stack gap={4} mt={4}>
            {readyTasks.map((task) => (
              <TaskRefRow key={task.id} task={task} />
            ))}
          </Stack>
        </Box>
      ) : null}
      {blockers.length > 0 ? (
        <Box>
          <Text size="sm" fw={600}>
            Blockers
          </Text>
          <List size="sm" spacing={2}>
            {blockers.map((blocker) => (
              <List.Item key={blocker}>{blocker}</List.Item>
            ))}
          </List>
        </Box>
      ) : null}
      {obligations.length > 0 ? (
        <Box>
          <Text size="sm" fw={600}>
            Obligations
          </Text>
          <List size="sm" spacing={2}>
            {obligations.map((obligation) => (
              <List.Item key={obligation}>{obligation}</List.Item>
            ))}
          </List>
        </Box>
      ) : null}
      {hasRawBlockers ? (
        <CodeBlock code={JSON.stringify(data.blockers, null, 2)} label="Blockers" />
      ) : null}
      {hasRawObligations ? (
        <CodeBlock code={JSON.stringify(data.obligations, null, 2)} label="Obligations" />
      ) : null}
      {data.truncated ? <TruncatedNotice truncated /> : null}
    </Stack>
  )
}

function WhereWeAre({ query }: { query: ViewerQueryState<ViewerResume> }) {
  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="sm">
        <Title order={3}>Where we are</Title>
        {query.isLoading ? <LoadingSkeleton lines={3} label="Loading where we are" /> : null}
        {query.error !== null ? (
          <ErrorBanner
            error={query.error}
            title="Cannot load resume summary"
            onRetry={query.refresh}
          />
        ) : null}
        {query.data !== null ? <ResumeDetails data={query.data} /> : null}
      </Stack>
    </Paper>
  )
}

function TaskRow({ task }: { task: TaskListItem }) {
  return (
    <Group gap="xs" align="center">
      <RefBadge href={`/tasks/${encodeURIComponent(task.id)}`}>{task.id}</RefBadge>
      <Text size="sm">{task.title}</Text>
      {task.blockedReason === null ? null : (
        <Text size="xs" c="dimmed">
          {task.blockedReason}
        </Text>
      )}
    </Group>
  )
}

function OverviewContent({ data }: { data: ViewerOverview }) {
  const { project, tasks, facts, reviews, readiness, sessions, plan, handoff } = data
  const readyTotal = tasks.next.readyTotal ?? tasks.next.ready.length
  const health = facts.health
  const nextTask = tasks.next.next

  return (
    <Stack gap="lg">
      <Stack gap="xs">
        <Title order={3}>{project.name}</Title>
        <Text size="sm" c="dimmed">
          Project ID: {project.id}
        </Text>
        <Text size="sm">Profile (viewer default): {data.profile}</Text>
        <Text size="sm">
          Gates (viewer defaults): review={data.gates.review}, readiness={data.gates.readiness}
        </Text>
        <Text size="xs" c="dimmed">
          Server {data.versions.server} · schema {data.versions.schema} · archived{' '}
          {data.archive.archived} · tombstones {data.archive.tombstones}
        </Text>
        <TruncatedNotice truncated={data.truncated} />
      </Stack>

      <SimpleGrid cols={{ base: 2, sm: 3, md: 4 }} spacing="sm">
        <StatCard label="Total tasks" value={tasks.total} />
        {TASK_STATUSES.map((status) => (
          <StatCard key={status} label={STATUS_LABELS[status]} value={tasks.byStatus[status]} />
        ))}
        <StatCard label="Ready" value={readyTotal} />
        <StatCard
          label="Blocked count"
          value={tasks.byStatus.blocked}
          detail={`${tasks.blocked.length} blocked task(s) listed`}
        />
        <StatCard
          label="Open reviews"
          value={reviews.open}
          detail={`${reviews.findingsOpen} open finding(s)`}
        />
        <StatCard
          label="Fact health"
          value={facts.total}
          detail={`${health.orphanFacts} orphan · ${health.duplicatePairs} duplicate · ${health.unusedEntities} unused · ${health.staleFacts} stale`}
        />
        <StatCard
          label="Plan sections"
          value={plan.sections}
          detail={plan.updatedAt === null ? 'no updates yet' : plan.updatedAt}
        />
        <StatCard
          label="Active sessions"
          value={sessions.counts.active}
          detail={`${sessions.counts.interrupted} interrupted · ${sessions.counts.closed} closed`}
        />
      </SimpleGrid>

      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={3}>Reviews and readiness</Title>
          <Group gap="md" wrap="wrap">
            <Text size="sm">Verified reviews: {reviews.verified}</Text>
            <Text size="sm">Escalated reviews: {reviews.escalated}</Text>
            <Text size="sm">Open findings: {reviews.findingsOpen}</Text>
            <Text size="sm">Waivers: {reviews.waivers}</Text>
            <Text size="sm">Done without review: {reviews.doneWithoutReview}</Text>
          </Group>
          <Group gap="md" wrap="wrap">
            <Text size="sm">Readiness in progress: {readiness.inProgress}</Text>
            <Text size="sm">Readiness missing: {readiness.missing}</Text>
            <Text size="sm">Readiness stale: {readiness.stale}</Text>
            <Text size="sm">Readiness gate: {readiness.gate}</Text>
          </Group>
          {readiness.samples.missing.length > 0 ? (
            <Text size="xs" c="dimmed">
              Missing readiness samples: {readiness.samples.missing.join(', ')}
            </Text>
          ) : null}
          {readiness.samples.stale.length > 0 ? (
            <Text size="xs" c="dimmed">
              Stale readiness samples: {readiness.samples.stale.join(', ')}
            </Text>
          ) : null}
        </Stack>
      </Paper>

      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Group justify="space-between" gap="sm" wrap="wrap">
              <Title order={3}>Ready tasks</Title>
              <Link to="/tasks">View all tasks</Link>
            </Group>
            {nextTask === null ? null : (
              <Group gap="xs" align="center">
                <Text size="sm" fw={600}>
                  Next up:
                </Text>
                <RefBadge href={`/tasks/${encodeURIComponent(nextTask.id)}`}>
                  {nextTask.id}
                </RefBadge>
                <Text size="sm">{nextTask.title}</Text>
                <StatusBadge status={nextTask.status} />
              </Group>
            )}
            {tasks.next.ready.length === 0 ? (
              <Text size="sm" c="dimmed">
                No ready tasks.
              </Text>
            ) : (
              <Stack gap={4}>
                {tasks.next.ready.map((task) => (
                  <TaskRow key={task.id} task={task} />
                ))}
              </Stack>
            )}
            <TruncatedNotice truncated={tasks.next.truncated ?? false} />
          </Stack>
        </Paper>
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Title order={3}>Blocked tasks</Title>
            {tasks.blocked.length === 0 ? (
              <Text size="sm" c="dimmed">
                No blocked tasks.
              </Text>
            ) : (
              <Stack gap={4}>
                {tasks.blocked.map((task) => (
                  <TaskRow key={task.id} task={task} />
                ))}
              </Stack>
            )}
            {tasks.next.blockedOn === null ? null : (
              <Text size="sm" c="dimmed">
                Top blocked: {tasks.next.blockedOn.task.id} waiting on{' '}
                {tasks.next.blockedOn.unmet.map((dependency) => dependency.id).join(', ') ||
                  'nothing'}
              </Text>
            )}
          </Stack>
        </Paper>
      </SimpleGrid>

      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Group justify="space-between" gap="sm" wrap="wrap">
            <Title order={3}>Handoff preview</Title>
            <Link to="/handoff">Open handoff</Link>
          </Group>
          {handoff.updatedAt === null ? null : (
            <Text size="xs" c="dimmed">
              Updated: {handoff.updatedAt}
            </Text>
          )}
          {handoff.sections.length === 0 ? (
            <Text size="sm" c="dimmed">
              No handoff sections yet.
            </Text>
          ) : (
            <Stack gap="sm">
              {handoff.sections.map((section) => (
                <Paper
                  key={`${section.scope}:${section.scopeId}:${section.name}`}
                  withBorder
                  p="sm"
                  radius="sm"
                >
                  <Group justify="space-between" gap="xs" wrap="wrap">
                    <Text fw={600}>{section.name}</Text>
                    <Text size="xs" c="dimmed">
                      rev {section.revision} · {section.length}/{section.limit} chars
                    </Text>
                  </Group>
                  <Text size="xs" c="dimmed">
                    Updated: {section.updatedAt}
                  </Text>
                  {section.body.length === 0 ? null : <SafeMarkdown content={section.body} />}
                  {section.bodyTruncated ? (
                    <Text size="xs" c="dimmed">
                      Preview truncated
                    </Text>
                  ) : null}
                </Paper>
              ))}
            </Stack>
          )}
          <TruncatedNotice truncated={handoff.truncated} />
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Group justify="space-between" gap="sm" wrap="wrap">
            <Title order={3}>Plan summary</Title>
            <Link to="/plan">Open plan</Link>
          </Group>
          {plan.sections === 0 ? (
            <Text size="sm" c="dimmed">
              No plan sections yet.
            </Text>
          ) : (
            <Text size="sm">Sections: {plan.sections}</Text>
          )}
          <Text size="sm" c="dimmed">
            Updated: {plan.updatedAt ?? 'never'}
          </Text>
        </Stack>
      </Paper>

      <SimpleGrid cols={{ base: 1, md: 2 }} spacing="md">
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Group justify="space-between" gap="sm" wrap="wrap">
              <Title order={3}>Facts and health</Title>
              <Link to="/facts">Open facts</Link>
            </Group>
            <Text size="sm">Total facts: {facts.total}</Text>
            <Group gap="md" wrap="wrap">
              <Text size="sm">Orphan facts: {health.orphanFacts}</Text>
              <Text size="sm">Duplicate pairs: {health.duplicatePairs}</Text>
              <Text size="sm">Unused entities: {health.unusedEntities}</Text>
              <Text size="sm">Stale facts: {health.staleFacts}</Text>
            </Group>
            <Group gap="xs" wrap="wrap">
              {FACT_KINDS.map((kind) => (
                <Text key={kind} size="xs" c="dimmed">
                  {kind}: {facts.byKind[kind]}
                </Text>
              ))}
            </Group>
            {facts.recent.length === 0 ? (
              <Text size="sm" c="dimmed">
                No facts yet.
              </Text>
            ) : (
              <Stack gap={4}>
                {facts.recent.map((fact) => (
                  <Group key={fact.ref} gap="xs" align="center">
                    <RefBadge href={`/facts/${encodeURIComponent(fact.ref)}`}>{fact.ref}</RefBadge>
                    <Text size="sm">{fact.title}</Text>
                    <Text size="xs" c="dimmed">
                      {fact.kind}
                    </Text>
                  </Group>
                ))}
              </Stack>
            )}
          </Stack>
        </Paper>
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Group justify="space-between" gap="sm" wrap="wrap">
              <Title order={3}>Recent decisions</Title>
              <Link to="/decisions">Open decisions</Link>
            </Group>
            {data.recentDecisions.length === 0 ? (
              <Text size="sm" c="dimmed">
                No decisions recorded yet.
              </Text>
            ) : (
              <Stack gap={4}>
                {data.recentDecisions.map((decision) => (
                  <Group key={decision.ref} gap="xs" align="center">
                    <RefBadge href={`/decisions/${encodeURIComponent(decision.ref)}`}>
                      {decision.ref}
                    </RefBadge>
                    <Text size="sm">{decision.title}</Text>
                  </Group>
                ))}
              </Stack>
            )}
          </Stack>
        </Paper>
      </SimpleGrid>

      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Group justify="space-between" gap="sm" wrap="wrap">
            <Title order={3}>Recent session log</Title>
            <Link to="/session-log">Open session log</Link>
          </Group>
          {data.recentSessionLog.length === 0 ? (
            <Text size="sm" c="dimmed">
              No session log entries yet.
            </Text>
          ) : (
            <Stack gap="xs">
              {data.recentSessionLog.map((entry) => (
                <Box key={entry.id}>
                  <Group gap="xs" wrap="wrap" align="center">
                    <Text size="xs" c="dimmed">
                      {entry.date}
                    </Text>
                    <Text size="sm" fw={600}>
                      {entry.session}
                    </Text>
                    {entry.taskId === null ? null : (
                      <RefBadge href={`/tasks/${encodeURIComponent(entry.taskId)}`}>
                        {entry.taskId}
                      </RefBadge>
                    )}
                  </Group>
                  <Text size="sm">{entry.outcome}</Text>
                </Box>
              ))}
            </Stack>
          )}
        </Stack>
      </Paper>
    </Stack>
  )
}

export default function OverviewPage() {
  const client = useViewerClient()
  const overview = useViewerQuery<ViewerOverview>('overview', (signal) => client.overview(signal))
  const resume = useViewerQuery<ViewerResume>('resume', (signal) => client.resume(signal))

  return (
    <Stack gap="md">
      <Title order={2}>Overview</Title>
      {overview.isLoading ? (
        <LoadingSkeleton lines={5} label="Loading overview" />
      ) : overview.error !== null ? (
        <ErrorBanner
          error={overview.error}
          title="Cannot load overview"
          onRetry={overview.refresh}
        />
      ) : overview.data !== null ? (
        <OverviewContent data={overview.data} />
      ) : null}
      <WhereWeAre query={resume} />
    </Stack>
  )
}
