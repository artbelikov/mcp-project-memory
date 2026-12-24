import { Stack, Text, Title } from '@mantine/core'
import { EmptyState } from '../components/EmptyState'

export function PlaceholderPage({ title, description }: { title: string; description: string }) {
  return (
    <Stack gap="md">
      <Title order={2}>{title}</Title>
      <Text c="dimmed">{description}</Text>
      <EmptyState
        title={`${title} view`}
        description="This route is wired into the shell and its data view will render here."
      />
    </Stack>
  )
}
