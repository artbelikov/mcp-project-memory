import { Group, Paper, Stack, Text, Title } from '@mantine/core'
import { useViewerClient } from '../api/clientContext'
import type { Handoff } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { CopyButton, EmptyState, ErrorBanner, LoadingSkeleton, SafeMarkdown } from '../components'

function HandoffContent({ handoff }: { handoff: Handoff }) {
  if (handoff.sections.length === 0) {
    return (
      <EmptyState
        title="No handoff sections"
        description="This project has no handoff sections to show."
      />
    )
  }
  return (
    <Stack gap="md">
      {handoff.updatedAt === null ? null : (
        <Text size="sm" c="dimmed">
          Updated: {handoff.updatedAt}
        </Text>
      )}
      {handoff.sections.map((section) => (
        <Paper
          key={`${section.scope}:${section.scopeId}:${section.name}`}
          withBorder
          p="md"
          radius="md"
        >
          <Stack gap="xs">
            <Group justify="space-between" align="flex-start" gap="sm" wrap="wrap">
              <Title order={3}>{section.name}</Title>
              <CopyButton value={section.body} label={`Copy ${section.name}`} />
            </Group>
            <Group gap="md" wrap="wrap">
              <Text size="xs" c="dimmed">
                Scope: {section.scope}
                {section.scopeId.length > 0 ? ` (${section.scopeId})` : ''}
              </Text>
              <Text size="xs" c="dimmed">
                Revision: {section.revision}
              </Text>
              <Text size="xs" c="dimmed">
                Updated: {section.updatedAt}
              </Text>
              <Text size="xs" c="dimmed">
                Length: {section.length} / {section.limit}
              </Text>
            </Group>
            {section.body.length === 0 ? (
              <Text size="sm" c="dimmed">
                This section body is empty.
              </Text>
            ) : (
              <SafeMarkdown content={section.body} />
            )}
          </Stack>
        </Paper>
      ))}
    </Stack>
  )
}

export default function HandoffPage() {
  const client = useViewerClient()
  const handoff = useViewerQuery<Handoff>('handoff', (signal) => client.handoff(signal))
  return (
    <Stack gap="md">
      <Title order={2}>Handoff</Title>
      {handoff.isLoading ? <LoadingSkeleton lines={4} label="Loading handoff" /> : null}
      {handoff.error !== null ? (
        <ErrorBanner error={handoff.error} title="Cannot load handoff" onRetry={handoff.refresh} />
      ) : null}
      {handoff.data !== null ? <HandoffContent handoff={handoff.data} /> : null}
    </Stack>
  )
}
