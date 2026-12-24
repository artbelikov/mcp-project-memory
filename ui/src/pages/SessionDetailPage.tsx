import { Group, Paper, SimpleGrid, Stack, Text, Title } from '@mantine/core'
import { ViewerApiError } from '../api/client'
import { useViewerClient } from '../api/clientContext'
import type { SessionDetail } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { Link, useRouteParams } from '../app/router'
import { EmptyState, ErrorBanner, LoadingSkeleton, RefBadge, StatusBadge } from '../components'
import {
  asArray,
  asRecord,
  asString,
  displayText,
  Field,
  LabelsList,
  MetadataBlock,
} from './sessionReviewHelpers'

function SessionDetailView({ detail }: { detail: SessionDetail }) {
  const record = asRecord(detail)
  const checkpoints = asArray<unknown>(record.checkpoints)
  const refs = asArray<unknown>(record.refs)
  const id = displayText(record.id)
  const name = displayText(record.name)
  const taskId = asString(record.taskId)
  const state = asString(record.state) || 'unknown'
  const detailText = asString(record.detail)

  return (
    <Stack gap="md">
      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Group gap="sm" wrap="wrap" align="center">
            <Title order={3}>{id}</Title>
            <Text size="sm">{name}</Text>
            <Text size="sm">
              <span style={{ fontWeight: 600 }}>Task:</span>{' '}
              {taskId.length > 0 ? (
                <Link to={`/tasks/${encodeURIComponent(taskId)}`}>{taskId}</Link>
              ) : (
                '—'
              )}
            </Text>
          </Group>
          <Group gap="xs" wrap="wrap">
            <StatusBadge status={state} />
          </Group>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
            <Field label="Stored state">{displayText(record.storedState)}</Field>
            <Field label="State reason">{displayText(record.stateReason)}</Field>
            <Field label="Interrupted at">{displayText(record.interruptedAt)}</Field>
            <Field label="Runtime ID">{displayText(record.runtimeId)}</Field>
            <Field label="Started at">{displayText(record.startedAt)}</Field>
            <Field label="Checkpointed at">{displayText(record.checkpointedAt)}</Field>
            <Field label="Closed at">{displayText(record.closedAt)}</Field>
            <Field label="Outcome">{displayText(record.outcome)}</Field>
          </SimpleGrid>
          <Stack gap={2}>
            <Text size="sm" fw={600}>
              Labels
            </Text>
            <LabelsList source={record} />
          </Stack>
          <MetadataBlock metadata={record.metadata} />
          {detailText.length > 0 ? (
            <Stack gap={2}>
              <Text size="sm" fw={600}>
                Detail
              </Text>
              <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                {detailText}
              </Text>
            </Stack>
          ) : null}
        </Stack>
      </Paper>

      <Stack gap="sm">
        <Title order={3}>Checkpoints ({checkpoints.length})</Title>
        {checkpoints.length === 0 ? (
          <Text size="sm" c="dimmed">
            No checkpoints recorded.
          </Text>
        ) : (
          checkpoints.map((rawCheckpoint, index) => {
            const checkpoint = asRecord(rawCheckpoint)
            const key = asString(checkpoint.id) || String(index)
            return (
              <Paper key={key} withBorder p="sm" radius="md">
                <Stack gap={4}>
                  <Group gap="xs" wrap="wrap">
                    <Text size="sm" fw={600}>
                      Checkpoint #{displayText(checkpoint.id)}
                    </Text>
                    <Text size="xs" c="dimmed">
                      {displayText(checkpoint.createdAt)}
                    </Text>
                  </Group>
                  <Field label="Progress">{displayText(checkpoint.progress)}</Field>
                  <Field label="Note">{displayText(checkpoint.note)}</Field>
                  <Field label="Session ID">{displayText(checkpoint.sessionId)}</Field>
                  <LabelsList source={checkpoint} />
                  <MetadataBlock metadata={checkpoint.metadata} />
                </Stack>
              </Paper>
            )
          })
        )}
      </Stack>

      <Stack gap="xs">
        <Title order={3}>Evidence refs ({refs.length})</Title>
        {refs.length === 0 ? (
          <Text size="sm" c="dimmed">
            No evidence refs recorded.
          </Text>
        ) : (
          refs.map((rawRef) => {
            const item = asRecord(rawRef)
            const ref = displayText(item.ref)
            const refKey = `${ref}-${asString(item.sessionId)}-${asString(item.createdAt)}`
            return (
              <Group key={refKey} gap="xs" wrap="wrap" align="center">
                <RefBadge>{ref}</RefBadge>
                <Text size="xs" c="dimmed">
                  Session: {displayText(item.sessionId)}
                </Text>
                <Text size="xs" c="dimmed">
                  Created: {displayText(item.createdAt)}
                </Text>
              </Group>
            )
          })
        )}
      </Stack>
    </Stack>
  )
}

export default function SessionDetailPage() {
  const client = useViewerClient()
  const params = useRouteParams()
  const id = params.id ?? ''
  const query = useViewerQuery<SessionDetail>(
    `session|${id}`,
    (signal) => client.session(id, signal),
    { enabled: id.length > 0, pollIntervalMs: 0 },
  )
  const notFound =
    id.length === 0 || (query.error instanceof ViewerApiError && query.error.status === 404)

  return (
    <Stack gap="md">
      <Title order={2}>Session detail</Title>
      {notFound ? (
        <EmptyState
          title="Session not found"
          description={`No session matches "${id}".`}
          action={<Link to="/sessions">Back to sessions</Link>}
        />
      ) : query.error !== null ? (
        <ErrorBanner error={query.error} onRetry={query.refresh} />
      ) : query.isLoading ? (
        <LoadingSkeleton lines={6} label="Loading session" />
      ) : query.data !== null ? (
        <SessionDetailView detail={query.data} />
      ) : null}
    </Stack>
  )
}
