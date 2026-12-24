import { Alert, Button, Group, Paper, SimpleGrid, Stack, Text, Title } from '@mantine/core'
import { useState } from 'react'
import { useViewerClient } from '../api/clientContext'
import type { ViewerDoctorHealResult, ViewerDoctorReport } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import {
  CodeBlock,
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  RefBadge,
  StatusBadge,
} from '../components'
import { asArray, asRecord, asString, displayText, Field, safeJson } from './sessionReviewHelpers'

function CheckCard({ check, index }: { check: unknown; index: number }) {
  const record = asRecord(check)
  const code = displayText(record.code, `check-${index + 1}`)
  const id = displayText(record.id)
  const status = asString(record.status) || 'unknown'
  const count = displayText(record.count)
  const counts = asRecord(record.counts)
  const countEntries = Object.entries(counts)
  const examples = asArray<unknown>(record.examples)
  const message = displayText(record.message)
  const action = asString(record.action)

  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="sm">
        <Group gap="xs" wrap="wrap" align="center">
          <StatusBadge status={status} />
          <Text size="sm" fw={600}>
            {code}
          </Text>
          <Text size="xs" c="dimmed">
            ID: {id}
          </Text>
        </Group>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
          <Field label="Count">{count}</Field>
          <Field label="Message">{message}</Field>
        </SimpleGrid>
        <Stack gap={2}>
          <Text size="sm" fw={600}>
            Counts
          </Text>
          {countEntries.length === 0 ? (
            <Text size="sm" c="dimmed">
              No counts reported.
            </Text>
          ) : (
            <Group gap="xs" wrap="wrap">
              {countEntries.map(([key, value]) => (
                <Text key={key} size="sm">
                  <span style={{ fontWeight: 600 }}>{key}:</span> <span>{displayText(value)}</span>
                </Text>
              ))}
            </Group>
          )}
        </Stack>
        <Stack gap="xs">
          <Text size="sm" fw={600}>
            Examples ({examples.length})
          </Text>
          {examples.length === 0 ? (
            <Text size="sm" c="dimmed">
              No examples reported.
            </Text>
          ) : (
            examples.map((example, exampleIndex) => (
              <CodeBlock
                key={`${code}-${safeJson(example)}`}
                code={safeJson(example)}
                label={`Example ${exampleIndex + 1}`}
                copyable={false}
              />
            ))
          )}
        </Stack>
        <Stack gap={2}>
          <Text size="sm" fw={600}>
            Recovery guidance
          </Text>
          <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
            {action.length > 0 ? action : 'No recovery guidance.'}
          </Text>
        </Stack>
      </Stack>
    </Paper>
  )
}

function HealResultBanner({ result }: { result: ViewerDoctorHealResult }) {
  const report = result.report
  const remaining = report.blockers + report.warnings
  const title =
    result.failedCount > 0 && result.healedCount === 0
      ? 'Heal failed'
      : result.failedCount > 0
        ? `Healed ${result.healedCount} issue${result.healedCount === 1 ? '' : 's'} with failures`
        : result.healedCount > 0
          ? `Healed ${result.healedCount} issue${result.healedCount === 1 ? '' : 's'}`
          : 'No automatically healable issues'
  const color =
    result.failedCount > 0
      ? 'yellow'
      : result.healedCount === 0
        ? 'gray'
        : remaining === 0
          ? 'green'
          : 'blue'
  return (
    <Alert color={color} title={title} role="status">
      <Stack gap="xs">
        {result.healed.length === 0 ? (
          <Text size="sm">The doctor did not find any issues it can repair safely.</Text>
        ) : (
          result.healed.map((action) => (
            <Text key={`${action.checkId}:${action.action}`} size="sm">
              {action.message}
            </Text>
          ))
        )}
        <Text size="sm">
          {remaining === 0
            ? 'The doctor report is now healthy.'
            : `${report.blockers} blocker(s) and ${report.warnings} warning(s) remain and require manual recovery.`}
        </Text>
      </Stack>
    </Alert>
  )
}

function DoctorReportView({
  report,
  healing,
  healResult,
  healError,
  onHeal,
}: {
  report: ViewerDoctorReport
  healing: boolean
  healResult: ViewerDoctorHealResult | null
  healError: unknown
  onHeal: () => void
}) {
  const root = asRecord(report)
  const healthy = root.healthy === true
  const blockers = typeof root.blockers === 'number' ? root.blockers : 0
  const warnings = typeof root.warnings === 'number' ? root.warnings : 0
  const issues = blockers + warnings
  const summaryMessage = healthy
    ? 'No blocking issues'
    : issues > 0
      ? `${issues} issues found`
      : 'Issues reported'
  const versions = asRecord(root.versions)
  const policy = asRecord(root.policy)
  const project = asRecord(root.project)
  const catalog = asArray<unknown>(root.catalog)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const checks = asArray<unknown>(root.checks)
  const drift = asRecord(root.drift)
  const driftEntries = Object.keys(drift)

  return (
    <Stack gap="md">
      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Group gap="xs" wrap="wrap" align="center" justify="space-between">
            <Group gap="xs" wrap="wrap" align="center">
              <StatusBadge status={healthy ? 'healthy' : 'unhealthy'} />
              <Text size="sm" fw={600}>
                {summaryMessage}
              </Text>
            </Group>
            <Button
              size="xs"
              variant="light"
              color="teal"
              loading={healing}
              disabled={healthy || healing}
              onClick={onHeal}
            >
              Heal issues
            </Button>
          </Group>
          {healError === null ? null : <ErrorBanner error={healError} title="Heal failed" />}
          {healResult === null ? null : <HealResultBanner result={healResult} />}
          <Field label="Blockers">{blockers}</Field>
          <Field label="Warnings">{warnings}</Field>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
            <Field label="Project">{displayText(project.name)}</Field>
            <Field label="Project ID">{displayText(project.id)}</Field>
            <Field label="Server version">{displayText(versions.server)}</Field>
            <Field label="Schema version">{displayText(versions.schema)}</Field>
            <Field label="Profile">{displayText(root.profile)}</Field>
          </SimpleGrid>
          <Text size="sm" fw={600}>
            {`Policy (viewer defaults): review=${displayText(policy.reviewGate)}, readiness=${displayText(policy.readinessGate)}`}
          </Text>
        </Stack>
      </Paper>

      {catalog.length > 0 ? (
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Title order={3}>Check catalog ({catalog.length})</Title>
            <Group gap="xs" wrap="wrap">
              {catalog.map((code) => (
                <RefBadge key={code}>{code}</RefBadge>
              ))}
            </Group>
          </Stack>
        </Paper>
      ) : null}

      <Stack gap="sm">
        <Title order={3}>Checks ({checks.length})</Title>
        {checks.length === 0 ? (
          <EmptyState
            title="No diagnostic checks reported"
            description="The doctor response did not include any checks."
          />
        ) : (
          checks.map((check, index) => {
            const record = asRecord(check)
            const checkKey =
              asString(record.id) ||
              asString(record.code) ||
              `${asString(record.message)}-${asString(record.status)}`
            return <CheckCard key={checkKey} check={check} index={index} />
          })
        )}
      </Stack>

      {driftEntries.length > 0 ? (
        <Paper withBorder p="md" radius="md">
          <Stack gap="xs">
            <Title order={3}>Drift</Title>
            <CodeBlock code={safeJson(drift)} label="Drift snapshot" copyable={false} />
          </Stack>
        </Paper>
      ) : null}
    </Stack>
  )
}

export default function DoctorPage() {
  const client = useViewerClient()
  const query = useViewerQuery<ViewerDoctorReport>('doctor', (signal) => client.doctor(signal), {
    pollIntervalMs: 0,
  })
  const [healing, setHealing] = useState(false)
  const [healResult, setHealResult] = useState<ViewerDoctorHealResult | null>(null)
  const [healError, setHealError] = useState<unknown>(null)

  const runHeal = async (): Promise<void> => {
    if (healing) return
    setHealing(true)
    setHealError(null)
    try {
      const result = await client.healDoctor()
      setHealResult(result)
      query.refresh()
    } catch (error) {
      setHealError(error)
    } finally {
      setHealing(false)
    }
  }

  return (
    <Stack gap="md">
      <Title order={2}>Doctor</Title>
      {query.error !== null ? <ErrorBanner error={query.error} onRetry={query.refresh} /> : null}
      {query.isLoading ? <LoadingSkeleton lines={6} label="Loading doctor report" /> : null}
      {!query.isLoading && query.error === null && query.data !== null ? (
        <DoctorReportView
          report={query.data}
          healing={healing}
          healResult={healResult}
          healError={healError}
          onHeal={() => {
            void runHeal()
          }}
        />
      ) : null}
    </Stack>
  )
}
