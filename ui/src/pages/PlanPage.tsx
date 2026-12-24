import { Button, Group, Paper, Stack, Text, Title } from '@mantine/core'
import { useState } from 'react'
import { useViewerClient } from '../api/clientContext'
import type { PlanSection, ViewerPlanList } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { CopyButton, EmptyState, ErrorBanner, LoadingSkeleton, SafeMarkdown } from '../components'

export default function PlanPage() {
  const client = useViewerClient()
  const [selectedOverride, setSelectedOverride] = useState<string | null>(null)
  const [showExport, setShowExport] = useState(false)
  const plan = useViewerQuery<ViewerPlanList>('plan', (signal) => client.plan(signal))
  const sections = plan.data?.sections ?? []
  const selectedId =
    selectedOverride !== null && sections.some((section) => section.id === selectedOverride)
      ? selectedOverride
      : (sections[0]?.id ?? null)
  const section = useViewerQuery<PlanSection>(
    `plan-section:${selectedId ?? ''}`,
    (signal) => client.planSection(selectedId ?? '', signal),
    { enabled: selectedId !== null },
  )
  const exported = useViewerQuery<string>('plan-export', (signal) => client.planExport(signal), {
    enabled: showExport,
  })

  return (
    <Stack gap="md">
      <Title order={2}>Plan</Title>
      {plan.isLoading ? <LoadingSkeleton lines={4} label="Loading plan" /> : null}
      {plan.error !== null ? (
        <ErrorBanner error={plan.error} title="Cannot load plan" onRetry={plan.refresh} />
      ) : null}
      {plan.data !== null ? (
        sections.length === 0 ? (
          <EmptyState
            title="No plan sections"
            description="This project has no plan sections yet."
          />
        ) : (
          <Stack gap="md">
            <Group justify="space-between" gap="sm" wrap="wrap">
              <Text size="sm" c="dimmed">
                {sections.length} section(s)
              </Text>
              <Button
                variant="light"
                size="xs"
                onClick={() => setShowExport((current) => !current)}
              >
                {showExport ? 'Back to sections' : 'Export full plan'}
              </Button>
            </Group>
            {showExport ? (
              <Paper withBorder p="md" radius="md">
                <Stack gap="xs">
                  <Title order={3}>Full plan export</Title>
                  {exported.isLoading ? (
                    <LoadingSkeleton lines={5} label="Loading plan export" />
                  ) : null}
                  {exported.error !== null ? (
                    <ErrorBanner
                      error={exported.error}
                      title="Cannot load plan export"
                      onRetry={exported.refresh}
                    />
                  ) : null}
                  {exported.data !== null ? (
                    <>
                      <Group justify="flex-end">
                        <CopyButton value={exported.data} label="Copy plan export" />
                      </Group>
                      {exported.data.length === 0 ? (
                        <Text size="sm" c="dimmed">
                          Plan export is empty.
                        </Text>
                      ) : (
                        <SafeMarkdown content={exported.data} />
                      )}
                    </>
                  ) : null}
                </Stack>
              </Paper>
            ) : (
              <Stack gap="md">
                <Stack gap="xs">
                  {sections.map((item) => {
                    const selected = item.id === selectedId
                    return (
                      <Group key={item.id} justify="space-between" gap="sm" wrap="wrap">
                        <Button
                          variant={selected ? 'light' : 'default'}
                          size="sm"
                          aria-pressed={selected}
                          onClick={() => setSelectedOverride(item.id)}
                        >
                          {item.title}
                        </Button>
                        <Text size="xs" c="dimmed">
                          {item.contentChars} chars · {item.updatedAt}
                        </Text>
                      </Group>
                    )
                  })}
                </Stack>
                <Paper withBorder p="md" radius="md">
                  <Stack gap="xs">
                    {section.isLoading ? (
                      <LoadingSkeleton lines={4} label="Loading plan section" />
                    ) : null}
                    {section.error !== null ? (
                      <ErrorBanner
                        error={section.error}
                        title="Cannot load plan section"
                        onRetry={section.refresh}
                      />
                    ) : null}
                    {section.data !== null &&
                    selectedId !== null &&
                    section.data.id === selectedId ? (
                      <>
                        <Title order={3}>{section.data.title}</Title>
                        <Text size="xs" c="dimmed">
                          Position: {section.data.position} · {section.data.contentChars} chars ·
                          Updated: {section.data.updatedAt}
                        </Text>
                        {section.data.content.trim().length === 0 ? (
                          <Text size="sm" c="dimmed">
                            This section has no content.
                          </Text>
                        ) : (
                          <SafeMarkdown content={section.data.content} />
                        )}
                      </>
                    ) : null}
                  </Stack>
                </Paper>
              </Stack>
            )}
          </Stack>
        )
      ) : null}
    </Stack>
  )
}
