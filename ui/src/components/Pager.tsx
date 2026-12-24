import { Button, Group, Text } from '@mantine/core'

export function Pager({
  page,
  hasMore,
  total,
  canPrevious = page > 1,
  onPrevious,
  onNext,
  disabled = false,
}: {
  page: number
  hasMore: boolean
  total?: number
  canPrevious?: boolean
  onPrevious: () => void
  onNext: () => void
  disabled?: boolean
}) {
  return (
    <Group justify="space-between" mt="sm">
      <Text size="sm" c="dimmed">
        {total === undefined ? `Page ${page}` : `Page ${page} · ${total} total`}
      </Text>
      <Group gap="xs">
        <Button
          variant="default"
          size="xs"
          disabled={disabled || !canPrevious}
          onClick={onPrevious}
        >
          Previous
        </Button>
        <Button variant="default" size="xs" disabled={disabled || !hasMore} onClick={onNext}>
          Next
        </Button>
      </Group>
    </Group>
  )
}
