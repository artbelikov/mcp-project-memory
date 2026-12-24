import { Badge, Group, Paper, Stack, Text, Title } from '@mantine/core'
import { useViewerClient, useViewerQuery, ViewerApiError } from '../api'
import type { ViewerDecisionDetail } from '../api/types'
import { Link, useRouteParams } from '../app/router'
import { EmptyState, ErrorBanner, LoadingSkeleton, RefBadge, SafeMarkdown } from '../components'

function DecisionContent({ decision }: { decision: ViewerDecisionDetail }) {
  const hasSupersession = decision.supersedes !== null || decision.supersededBy.length > 0
  return (
    <Stack gap="md">
      <Group gap="sm" align="center" wrap="wrap">
        <RefBadge>{decision.ref}</RefBadge>
        <Title order={3}>{decision.title}</Title>
      </Group>
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Category
            </Text>
            {decision.category === null ? (
              <Text size="sm">None</Text>
            ) : (
              <Badge variant="light" size="sm">
                {decision.category}
              </Badge>
            )}
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Task
            </Text>
            {decision.taskId === null ? (
              <Text size="sm">None</Text>
            ) : (
              <RefBadge href={`/tasks/${encodeURIComponent(decision.taskId)}`}>
                {decision.taskId}
              </RefBadge>
            )}
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Created
            </Text>
            <Text size="sm">{decision.createdAt}</Text>
          </Group>
        </Stack>
      </Paper>
      {hasSupersession ? (
        <>
          {decision.supersedes !== null ? (
            <Paper withBorder p="md" radius="md">
              <Stack gap="xs">
                <Title order={4}>Supersedes</Title>
                <Group gap="xs">
                  <RefBadge href={`/decisions/${encodeURIComponent(decision.supersedes)}`}>
                    {decision.supersedes}
                  </RefBadge>
                </Group>
              </Stack>
            </Paper>
          ) : null}
          {decision.supersededBy.length > 0 ? (
            <Paper withBorder p="md" radius="md">
              <Stack gap="xs">
                <Title order={4}>Superseded by</Title>
                <Group gap="xs">
                  {decision.supersededBy.map((ref) => (
                    <RefBadge key={ref} href={`/decisions/${encodeURIComponent(ref)}`}>
                      {ref}
                    </RefBadge>
                  ))}
                </Group>
              </Stack>
            </Paper>
          ) : null}
        </>
      ) : (
        <Text c="dimmed" size="sm">
          No supersession references.
        </Text>
      )}
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={4}>Body</Title>
          <SafeMarkdown content={decision.body} />
        </Stack>
      </Paper>
    </Stack>
  )
}

export default function DecisionDetailPage() {
  const client = useViewerClient()
  const params = useRouteParams()
  const ref = params.ref ?? ''
  const query = useViewerQuery<ViewerDecisionDetail>(
    `decision:${ref}`,
    (signal) => client.decision(ref, signal),
    { enabled: ref.length > 0 },
  )
  const notFound =
    ref.length === 0 || (query.error instanceof ViewerApiError && query.error.status === 404)

  return (
    <Stack gap="md">
      <Title order={2}>Decision detail</Title>
      {notFound ? (
        <EmptyState
          title="Decision not found"
          description={`No decision was found for reference "${ref}".`}
          action={<Link to="/decisions">Back to decisions</Link>}
        />
      ) : query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot load decision" onRetry={query.refresh} />
      ) : query.isLoading || query.data === null ? (
        <LoadingSkeleton lines={6} label="Loading decision" />
      ) : (
        <DecisionContent decision={query.data} />
      )}
    </Stack>
  )
}
