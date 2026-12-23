import { AppShell, Container, Group, Text, Title } from '@mantine/core'

export function App() {
  return (
    <AppShell header={{ height: 56 }} padding="md">
      <AppShell.Header>
        <Group h="100%" px="md" gap="sm">
          <Title order={4}>Project Memory Viewer</Title>
          <Text size="sm" c="dimmed">
            Local read-only viewer
          </Text>
        </Group>
      </AppShell.Header>
      <AppShell.Main>
        <Container size="lg">
          <Text>The viewer workspace is ready.</Text>
        </Container>
      </AppShell.Main>
    </AppShell>
  )
}
