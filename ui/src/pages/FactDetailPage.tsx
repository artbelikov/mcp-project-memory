import { Badge, Group, Paper, Stack, Text, Title } from '@mantine/core'
import { useViewerClient, useViewerQuery, ViewerApiError } from '../api'
import type { FactDetail } from '../api/types'
import { Link, useRouteParams } from '../app/router'
import { EmptyState, ErrorBanner, LoadingSkeleton, RefBadge, SafeMarkdown } from '../components'
import { FactLifecycleBadges, RecordRefBadge } from './knowledgeHelpers'

function FactContent({ detail }: { detail: FactDetail }) {
  const { fact, links, confirmations, events, lastConfirmedAt } = detail
  const hasValidity = fact.validFrom !== null || fact.validTo !== null
  const hasConflictMetadata =
    fact.subject !== null ||
    fact.attribute !== null ||
    fact.value !== null ||
    fact.environment !== null

  return (
    <Stack gap="md">
      <Group gap="sm" align="center" wrap="wrap">
        <RefBadge>{fact.ref}</RefBadge>
        <Title order={3}>{fact.title}</Title>
      </Group>
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Kind
            </Text>
            <Badge variant="light" size="sm">
              {fact.kind}
            </Badge>
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Origin
            </Text>
            <Badge variant="outline" size="sm">
              {fact.origin}
            </Badge>
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Confidence
            </Text>
            <Text size="sm">{fact.confidence}</Text>
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Lifecycle
            </Text>
            <FactLifecycleBadges fact={fact} />
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Task
            </Text>
            {fact.taskId === null ? (
              <Text size="sm">None</Text>
            ) : (
              <RefBadge href={`/tasks/${encodeURIComponent(fact.taskId)}`}>{fact.taskId}</RefBadge>
            )}
          </Group>
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Supersedes
            </Text>
            {fact.supersedes === null ? (
              <Text size="sm">None</Text>
            ) : (
              <RefBadge href={`/facts/${encodeURIComponent(fact.supersedes)}`}>
                {fact.supersedes}
              </RefBadge>
            )}
          </Group>
          {hasValidity ? (
            <Group gap="xs">
              <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                Valid
              </Text>
              <Text size="sm">
                {fact.validFrom ?? '—'} to {fact.validTo ?? '—'}
              </Text>
            </Group>
          ) : null}
          {hasConflictMetadata ? (
            <>
              {fact.subject !== null ? (
                <Group gap="xs">
                  <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                    Subject
                  </Text>
                  <Text size="sm">{fact.subject}</Text>
                </Group>
              ) : null}
              {fact.attribute !== null ? (
                <Group gap="xs">
                  <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                    Attribute
                  </Text>
                  <Text size="sm">{fact.attribute}</Text>
                </Group>
              ) : null}
              {fact.value !== null ? (
                <Group gap="xs">
                  <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                    Value
                  </Text>
                  <Text size="sm">{fact.value}</Text>
                </Group>
              ) : null}
              {fact.environment !== null ? (
                <Group gap="xs">
                  <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
                    Environment
                  </Text>
                  <Text size="sm">{fact.environment}</Text>
                </Group>
              ) : null}
            </>
          ) : null}
          <Group gap="xs">
            <Text size="xs" c="dimmed" tt="uppercase" fw={700}>
              Created
            </Text>
            <Text size="sm">{fact.createdAt}</Text>
          </Group>
        </Stack>
      </Paper>
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={4}>Body</Title>
          <SafeMarkdown content={fact.body} />
        </Stack>
      </Paper>
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={4}>Typed links</Title>
          {links.length === 0 ? (
            <Text size="sm" c="dimmed">
              No typed links.
            </Text>
          ) : (
            <Stack gap={6}>
              {links.map((link) => (
                <Group
                  key={`${link.src}-${link.rel}-${link.dst}-${link.createdAt}`}
                  gap="xs"
                  wrap="wrap"
                >
                  <RecordRefBadge value={link.src} />
                  <Badge variant="light" color="gray" size="xs">
                    {link.rel}
                  </Badge>
                  <RecordRefBadge value={link.dst} />
                </Group>
              ))}
            </Stack>
          )}
        </Stack>
      </Paper>
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={4}>Confirmations</Title>
          <Text size="sm" c="dimmed">
            Last confirmed: {lastConfirmedAt ?? 'never'}
          </Text>
          {confirmations.length === 0 ? (
            <Text size="sm" c="dimmed">
              No confirmations recorded.
            </Text>
          ) : (
            <Stack gap="xs">
              {confirmations.map((confirmation) => (
                <Group
                  key={`${confirmation.confirmedAt}-${confirmation.note ?? ''}`}
                  gap="xs"
                  wrap="wrap"
                >
                  <Text size="sm">{confirmation.confirmedAt}</Text>
                  {confirmation.note === null ? null : (
                    <Text size="sm" c="dimmed">
                      {confirmation.note}
                    </Text>
                  )}
                </Group>
              ))}
            </Stack>
          )}
        </Stack>
      </Paper>
      <Paper withBorder p="md" radius="md">
        <Stack gap="xs">
          <Title order={4}>Events</Title>
          {events.length === 0 ? (
            <Text size="sm" c="dimmed">
              No events recorded.
            </Text>
          ) : (
            <Stack gap="xs">
              {events.map((event) => (
                <Paper key={event.id} withBorder p="xs" radius="sm">
                  <Stack gap={2}>
                    <Group gap="xs" wrap="wrap">
                      <Badge variant="light" size="xs">
                        {event.action}
                      </Badge>
                      {event.targetRef === null ? null : <RecordRefBadge value={event.targetRef} />}
                      <Text size="xs" c="dimmed">
                        {event.origin}
                      </Text>
                      <Text size="xs" c="dimmed">
                        {event.createdAt}
                      </Text>
                    </Group>
                    {event.environment === null ? null : (
                      <Text size="xs" c="dimmed">
                        Environment: {event.environment}
                      </Text>
                    )}
                    {event.note.length === 0 ? null : <Text size="sm">{event.note}</Text>}
                  </Stack>
                </Paper>
              ))}
            </Stack>
          )}
        </Stack>
      </Paper>
    </Stack>
  )
}

export default function FactDetailPage() {
  const client = useViewerClient()
  const params = useRouteParams()
  const ref = params.ref ?? ''
  const query = useViewerQuery<FactDetail>(`fact:${ref}`, (signal) => client.fact(ref, signal), {
    enabled: ref.length > 0,
  })
  const notFound =
    ref.length === 0 || (query.error instanceof ViewerApiError && query.error.status === 404)

  return (
    <Stack gap="md">
      <Title order={2}>Fact detail</Title>
      {notFound ? (
        <EmptyState
          title="Fact not found"
          description={`No fact was found for reference "${ref}".`}
          action={<Link to="/facts">Back to facts</Link>}
        />
      ) : query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot load fact" onRetry={query.refresh} />
      ) : query.isLoading || query.data === null ? (
        <LoadingSkeleton lines={6} label="Loading fact" />
      ) : (
        <FactContent detail={query.data} />
      )}
    </Stack>
  )
}
