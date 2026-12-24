import { Alert, Button, Group, Stack, Text } from '@mantine/core'
import { describeViewerError } from '../api/client'

export function ErrorBanner({
  error,
  title = 'Something went wrong',
  onRetry,
  retryLabel = 'Retry',
}: {
  error: unknown
  title?: string
  onRetry?: () => void
  retryLabel?: string
}) {
  const { message, guidance } = describeViewerError(error)
  return (
    <Alert color="red" title={title} role="alert">
      <Stack gap="xs">
        <Text size="sm">{message}</Text>
        {guidance === null ? null : (
          <Text size="sm" fw={500}>
            {guidance}
          </Text>
        )}
        {onRetry === undefined ? null : (
          <Group>
            <Button size="xs" variant="light" color="red" onClick={onRetry}>
              {retryLabel}
            </Button>
          </Group>
        )}
      </Stack>
    </Alert>
  )
}
