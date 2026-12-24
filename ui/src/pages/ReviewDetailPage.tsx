import { Group, Paper, SimpleGrid, Stack, Table, Text, Title } from '@mantine/core'
import { ViewerApiError } from '../api/client'
import { useViewerClient } from '../api/clientContext'
import type { ReviewDetail } from '../api/types'
import { useViewerQuery } from '../api/useViewerQuery'
import { Link, useRouteParams } from '../app/router'
import {
  CodeBlock,
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  RefBadge,
  StatusBadge,
} from '../components'
import {
  asArray,
  asRecord,
  asString,
  BadgeOrDash,
  boolText,
  displayText,
  Field,
} from './sessionReviewHelpers'

function BlockerList({ title, items }: { title: string; items: unknown[] }) {
  return (
    <Stack gap={2}>
      <Text size="sm" fw={600}>
        {title} ({items.length})
      </Text>
      {items.length === 0 ? (
        <Text size="sm" c="dimmed">
          None.
        </Text>
      ) : (
        items.map((rawBlocker) => {
          const blocker = asRecord(rawBlocker)
          const code = displayText(blocker.code)
          const message = displayText(blocker.message)
          return (
            <Text key={`${code}-${message}`} size="sm" style={{ wordBreak: 'break-word' }}>
              <span style={{ fontWeight: 600 }}>{code}</span>: <span>{message}</span>
            </Text>
          )
        })
      )}
    </Stack>
  )
}

function FindingCard({ finding, index }: { finding: unknown; index: number }) {
  const record = asRecord(finding)
  const refText = displayText(record.ref, `#${displayText(record.seq, String(index + 1))}`)
  const refutations = asArray<unknown>(record.refutations)
  const evidence = asString(record.evidence)
  const key = asString(record.id) || refText || String(index)

  return (
    <Paper withBorder p="md" radius="md">
      <Stack gap="sm">
        <Group gap="xs" wrap="wrap">
          <RefBadge>{refText}</RefBadge>
          <BadgeOrDash value={record.severity} />
          <BadgeOrDash value={record.status} />
          <BadgeOrDash value={record.lens} />
          <Text size="xs" c="dimmed">
            Round {displayText(record.round)}
          </Text>
        </Group>
        <Title order={4}>{displayText(record.title)}</Title>
        <Field label="Location">{`${displayText(record.file)}:${displayText(record.line)}`}</Field>
        <Field label="Claim">{displayText(record.claim)}</Field>
        <Field label="Failure mode">{displayText(record.failureMode)}</Field>
        <Stack gap={2}>
          <Text size="sm" fw={600}>
            Evidence
          </Text>
          {evidence.length > 0 ? (
            <CodeBlock code={evidence} label="Finding evidence" copyable={false} />
          ) : (
            <Text size="sm" c="dimmed">
              —
            </Text>
          )}
        </Stack>
        <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
          <Field label="Votes for">{displayText(record.votesFor)}</Field>
          <Field label="Votes against">{displayText(record.votesAgainst)}</Field>
          <Field label="Refuter">{displayText(record.refuter)}</Field>
          <Field label="Rebuttal">{displayText(record.rebuttal)}</Field>
          <Field label="Class key">{displayText(record.classKey)}</Field>
          <Field label="Resolution">{displayText(record.resolution)}</Field>
          <Field label="Decision ref">{displayText(record.decisionRef)}</Field>
          <Field label="Fixed round">{displayText(record.fixedRound)}</Field>
          <Field label="Created at">{displayText(record.createdAt)}</Field>
          <Field label="Updated at">{displayText(record.updatedAt)}</Field>
          <Field label="Closed at">{displayText(record.closedAt)}</Field>
        </SimpleGrid>
        <Stack gap="xs">
          <Text size="sm" fw={600}>
            Refutations ({refutations.length})
          </Text>
          {refutations.length === 0 ? (
            <Text size="sm" c="dimmed">
              No refutations recorded.
            </Text>
          ) : (
            refutations.map((rawRefutation, refIndex) => {
              const refutation = asRecord(rawRefutation)
              const refKey = asString(refutation.id) || String(refIndex)
              return (
                <Paper key={`${key}-${refKey}`} withBorder p="sm" radius="sm">
                  <Stack gap={4}>
                    <Group gap="xs" wrap="wrap">
                      <Text size="sm" fw={600}>
                        {displayText(refutation.refuter)}
                      </Text>
                      <BadgeOrDash value={refutation.verdict} />
                      {asString(refutation.severity).length > 0 ? (
                        <BadgeOrDash value={refutation.severity} />
                      ) : null}
                      <Text size="xs" c="dimmed">
                        {displayText(refutation.createdAt)}
                      </Text>
                    </Group>
                    <Field label="Reasoning">{displayText(refutation.reasoning)}</Field>
                    <Field label="Kill strategy">{displayText(refutation.killStrategy)}</Field>
                    <Field label="Refutation evidence">{displayText(refutation.evidence)}</Field>
                    <Field label="One fact that would overturn">
                      {displayText(refutation.oneFactThatWouldOverturn)}
                    </Field>
                    <Field label="Repro">{displayText(refutation.repro)}</Field>
                  </Stack>
                </Paper>
              )
            })
          )}
        </Stack>
      </Stack>
    </Paper>
  )
}

function ReviewDetailView({ detail }: { detail: ReviewDetail }) {
  const root = asRecord(detail)
  const review = asRecord(root.review)
  if (Object.keys(review).length === 0) {
    return (
      <EmptyState
        title="Review unavailable"
        description="The review response did not include review metadata."
      />
    )
  }
  const task = asRecord(root.task)
  const findings = asArray<unknown>(root.findings)
  const checks = asArray<unknown>(root.checks)
  const coverage = asArray<unknown>(root.coverage)
  const criteria = asRecord(root.criteria)
  const requirements = asRecord(root.requirements)
  const reconciliation = asRecord(root.reconciliation)
  const gate = asRecord(root.gate)

  const reviewRef = displayText(review.ref)
  const taskId = asString(review.taskId) || asString(task.id)
  const phase = asString(review.phase)
  const risk = asString(review.risk)
  const verdict = asString(review.verdict)
  const reviewers = asArray<unknown>(review.reviewers)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const summary = asString(review.summary)
  const legacy = review.legacy === true
  const verificationOnly = review.verificationOnly === true
  const revokedAt = asString(review.revokedAt)

  const lenses = asArray<unknown>(requirements.lenses)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const missingRequirements = asArray<unknown>(requirements.missing)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)

  const criteriaItems = asArray<unknown>(criteria.items)
  const criteriaBlockers = asArray<unknown>(criteria.blockers)
  const criteriaWarnings = asArray<unknown>(criteria.warnings)
  const requiredCriteria = asArray<unknown>(criteria.required)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const verifiedCriteria = asArray<unknown>(criteria.verified)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const unverifiedCriteria = asArray<unknown>(criteria.unverified)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const exceptionEntries = asArray<unknown>(criteria.exceptions).map((item) => {
    const entry = asRecord(item)
    return `${displayText(entry.criterionRef)} (${displayText(entry.decisionRef)})`
  })
  const exceptionsText = exceptionEntries.length > 0 ? exceptionEntries.join(', ') : '—'

  const gateBlockers = asArray<unknown>(gate.blockers)
  const gateWarnings = asArray<unknown>(gate.warnings)
  const canComplete = gate.canComplete === true

  const missingChecks = asArray<unknown>(reconciliation.missingChecks)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const failedChecks = asArray<unknown>(reconciliation.failedChecks)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const staleChecks = asArray<unknown>(reconciliation.staleChecks)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const coverageGaps = asArray<unknown>(reconciliation.coverageFindingsGaps)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const decisionGaps = asArray<unknown>(reconciliation.decisionGaps)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const reconciliationBlockers = asArray<unknown>(reconciliation.blockers)
  const reconciliationWarnings = asArray<unknown>(reconciliation.warnings)

  return (
    <Stack gap="md">
      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Group gap="xs" wrap="wrap" align="center">
            <Title order={3}>{reviewRef}</Title>
            <BadgeOrDash value={phase} />
            <BadgeOrDash value={risk} />
            {verdict.length > 0 ? <StatusBadge status={verdict} /> : null}
            {legacy ? (
              <Text size="xs" c="dimmed">
                legacy
              </Text>
            ) : null}
            {verificationOnly ? (
              <Text size="xs" c="dimmed">
                verification only
              </Text>
            ) : null}
            {revokedAt.length > 0 ? (
              <Text size="xs" c="red">
                revoked
              </Text>
            ) : null}
          </Group>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
            <Field label="Task">
              {taskId.length > 0 ? (
                <Link to={`/tasks/${encodeURIComponent(taskId)}`}>{taskId}</Link>
              ) : (
                '—'
              )}
            </Field>
            <Field label="Task title">{displayText(task.title)}</Field>
            <Field label="Task status">
              <BadgeOrDash value={task.status} />
            </Field>
            <Field label="Task kind">{displayText(task.kind)}</Field>
            <Field label="Task archived">{boolText(task.archived)}</Field>
            <Field label="Task historical">{boolText(task.historical)}</Field>
            {task.tombstone === true ? <Field label="Task tombstone">Yes</Field> : null}
            <Field label="Cycle">{displayText(review.cycle)}</Field>
            <Field label="Round">{displayText(review.round)}</Field>
            <Field label="Reviewer">{displayText(review.reviewer)}</Field>
            <Field label="Reviewers">{reviewers.length > 0 ? reviewers.join(', ') : '—'}</Field>
            <Field label="Fresh context">{boolText(review.freshContext)}</Field>
            <Field label="Legacy">{boolText(review.legacy)}</Field>
            <Field label="Verification only">{boolText(review.verificationOnly)}</Field>
            <Field label="Created at">{displayText(review.createdAt)}</Field>
            <Field label="Updated at">{displayText(review.updatedAt)}</Field>
            <Field label="Closed at">{displayText(review.closedAt)}</Field>
            <Field label="Revoked at">{displayText(review.revokedAt)}</Field>
            <Field label="Revoked reason">{displayText(review.revokedReason)}</Field>
          </SimpleGrid>
          {summary.length > 0 ? (
            <Stack gap={2}>
              <Text size="sm" fw={600}>
                Summary
              </Text>
              <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
                {summary}
              </Text>
            </Stack>
          ) : null}
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Title order={3}>Risk policy</Title>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
            <Field label="Risk">
              <BadgeOrDash value={requirements.risk} />
            </Field>
            <Field label="Lenses">{lenses.length > 0 ? lenses.join(', ') : '—'}</Field>
            <Field label="Fresh context required">
              {boolText(requirements.freshContextRequired)}
            </Field>
            <Field label="Reviewer count">{displayText(requirements.reviewerCount)}</Field>
            <Field label="Checks required">{boolText(requirements.checksRequired)}</Field>
            <Field label="Self-review summary">{boolText(requirements.selfReviewSummary)}</Field>
            <Field label="Block confirmations">
              {displayText(requirements.blockConfirmations)}
            </Field>
            <Field label="Requires readiness">{boolText(requirements.requiresReadiness)}</Field>
            <Field label="Requires decision for exempt">
              {boolText(requirements.requiresDecisionForExempt)}
            </Field>
          </SimpleGrid>
          <Stack gap={2}>
            <Text size="sm" fw={600}>
              Missing requirements ({missingRequirements.length})
            </Text>
            {missingRequirements.length === 0 ? (
              <Text size="sm" c="dimmed">
                None.
              </Text>
            ) : (
              missingRequirements.map((item) => (
                <Text key={item} size="sm">
                  {item}
                </Text>
              ))
            )}
          </Stack>
        </Stack>
      </Paper>

      <Stack gap="sm">
        <Title order={3}>Findings ({findings.length})</Title>
        {findings.length === 0 ? (
          <EmptyState title="No findings recorded" description="This review has no findings." />
        ) : (
          findings.map((rawFinding, index) => {
            const finding = asRecord(rawFinding)
            const findingKey =
              asString(finding.id) ||
              asString(finding.ref) ||
              `${asString(finding.title)}-${asString(finding.createdAt)}`
            return <FindingCard key={findingKey} finding={rawFinding} index={index} />
          })
        )}
      </Stack>

      <Stack gap="sm">
        <Title order={3}>Checks ({checks.length})</Title>
        {checks.length === 0 ? (
          <Text size="sm" c="dimmed">
            No checks recorded.
          </Text>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <Table striped highlightOnHover withTableBorder verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Round</Table.Th>
                  <Table.Th>Name</Table.Th>
                  <Table.Th>Command</Table.Th>
                  <Table.Th>Exit code</Table.Th>
                  <Table.Th>Status</Table.Th>
                  <Table.Th>Output excerpt</Table.Th>
                  <Table.Th>Created at</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {checks.map((rawCheck) => {
                  const check = asRecord(rawCheck)
                  const exitCode = typeof check.exitCode === 'number' ? check.exitCode : null
                  const passed = exitCode === 0
                  const excerpt = asString(check.outputExcerpt)
                  const checkKey =
                    asString(check.id) ||
                    `${asString(check.name)}-${asString(check.createdAt)}-${asString(check.command)}`
                  return (
                    <Table.Tr key={checkKey}>
                      <Table.Td>{displayText(check.round)}</Table.Td>
                      <Table.Td>{displayText(check.name)}</Table.Td>
                      <Table.Td>
                        <Text
                          size="xs"
                          style={{ fontFamily: 'var(--mantine-font-family-monospace)' }}
                        >
                          {displayText(check.command)}
                        </Text>
                      </Table.Td>
                      <Table.Td>{displayText(check.exitCode)}</Table.Td>
                      <Table.Td>
                        {exitCode === null ? (
                          '—'
                        ) : (
                          <StatusBadge
                            status={passed ? 'ok' : 'error'}
                            label={passed ? 'pass' : 'fail'}
                          />
                        )}
                      </Table.Td>
                      <Table.Td>
                        {excerpt.length > 0 ? <CodeBlock code={excerpt} copyable={false} /> : '—'}
                      </Table.Td>
                      <Table.Td>{displayText(check.createdAt)}</Table.Td>
                    </Table.Tr>
                  )
                })}
              </Table.Tbody>
            </Table>
          </div>
        )}
      </Stack>

      <Stack gap="sm">
        <Title order={3}>Coverage ({coverage.length})</Title>
        {coverage.length === 0 ? (
          <Text size="sm" c="dimmed">
            No coverage rows recorded.
          </Text>
        ) : (
          <div style={{ overflowX: 'auto' }}>
            <Table striped highlightOnHover withTableBorder verticalSpacing="xs">
              <Table.Thead>
                <Table.Tr>
                  <Table.Th>Round</Table.Th>
                  <Table.Th>Lens</Table.Th>
                  <Table.Th>Files examined</Table.Th>
                  <Table.Th>Result</Table.Th>
                  <Table.Th>Evidence</Table.Th>
                  <Table.Th>Updated at</Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {coverage.map((rawCoverage) => {
                  const row = asRecord(rawCoverage)
                  const coverageKey =
                    asString(row.id) ||
                    `${asString(row.lens)}-${asString(row.round)}-${asString(row.updatedAt)}`
                  return (
                    <Table.Tr key={coverageKey}>
                      <Table.Td>{displayText(row.round)}</Table.Td>
                      <Table.Td>{displayText(row.lens)}</Table.Td>
                      <Table.Td>{displayText(row.filesExamined)}</Table.Td>
                      <Table.Td>
                        <BadgeOrDash value={row.result} />
                      </Table.Td>
                      <Table.Td>{displayText(row.evidence)}</Table.Td>
                      <Table.Td>{displayText(row.updatedAt)}</Table.Td>
                    </Table.Tr>
                  )
                })}
              </Table.Tbody>
            </Table>
          </div>
        )}
      </Stack>

      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Title order={3}>Criteria verification</Title>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
            <Field label="Structured">{boolText(criteria.structured)}</Field>
            <Field label="Required criteria">
              {requiredCriteria.length > 0 ? requiredCriteria.join(', ') : '—'}
            </Field>
            <Field label="Verified criteria">
              {verifiedCriteria.length > 0 ? verifiedCriteria.join(', ') : '—'}
            </Field>
            <Field label="Unverified criteria">
              {unverifiedCriteria.length > 0 ? unverifiedCriteria.join(', ') : '—'}
            </Field>
            <Field label="Exceptions">{exceptionsText}</Field>
          </SimpleGrid>
          <Title order={4}>Criteria items ({criteriaItems.length})</Title>
          {criteriaItems.length === 0 ? (
            <Text size="sm" c="dimmed">
              No criteria items recorded.
            </Text>
          ) : (
            <Stack gap="xs">
              {criteriaItems.map((rawItem) => {
                const item = asRecord(rawItem)
                const key = `${asString(item.criterionRef)}-${asString(item.text)}`
                return (
                  <Paper key={key} withBorder p="sm" radius="sm">
                    <Stack gap={2}>
                      <Group gap="xs" wrap="wrap" align="center">
                        <RefBadge>{displayText(item.criterionRef)}</RefBadge>
                        <BadgeOrDash value={item.status} />
                        <Text size="xs" c="dimmed">
                          Required: {boolText(item.required)}
                        </Text>
                        <Text size="xs" c="dimmed">
                          Round: {displayText(item.round)}
                        </Text>
                      </Group>
                      <Text size="sm">{displayText(item.text)}</Text>
                      <Field label="Evidence">{displayText(item.evidence)}</Field>
                      <Field label="Decision ref">{displayText(item.decisionRef)}</Field>
                    </Stack>
                  </Paper>
                )
              })}
            </Stack>
          )}
          <BlockerList title="Criteria blockers" items={criteriaBlockers} />
          <BlockerList title="Criteria warnings" items={criteriaWarnings} />
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Title order={3}>Completion gate</Title>
          <Group gap="xs" wrap="wrap" align="center">
            <StatusBadge
              status={canComplete ? 'ok' : 'error'}
              label={canComplete ? 'Can complete' : 'Cannot complete'}
            />
            <Text size="sm">
              {canComplete ? 'All completion checks passed.' : 'Completion is blocked.'}
            </Text>
          </Group>
          <Field label="Can complete">{canComplete ? 'Yes' : 'No'}</Field>
          <BlockerList title="Gate blockers" items={gateBlockers} />
          <BlockerList title="Gate warnings" items={gateWarnings} />
        </Stack>
      </Paper>

      <Paper withBorder p="md" radius="md">
        <Stack gap="sm">
          <Title order={3}>Evidence reconciliation</Title>
          <SimpleGrid cols={{ base: 1, sm: 2 }} spacing="xs" verticalSpacing={4}>
            <Field label="Mode">{displayText(reconciliation.mode)}</Field>
            <Field label="Readiness revision">
              {displayText(reconciliation.readinessRevision)}
            </Field>
            <Field label="Readiness gap">{displayText(reconciliation.readinessGap)}</Field>
            <Field label="Missing checks">
              {missingChecks.length > 0 ? missingChecks.join(', ') : '—'}
            </Field>
            <Field label="Failed checks">
              {failedChecks.length > 0 ? failedChecks.join(', ') : '—'}
            </Field>
            <Field label="Stale checks">
              {staleChecks.length > 0 ? staleChecks.join(', ') : '—'}
            </Field>
            <Field label="Coverage gaps">
              {coverageGaps.length > 0 ? coverageGaps.join(', ') : '—'}
            </Field>
            <Field label="Decision gaps">
              {decisionGaps.length > 0 ? decisionGaps.join(', ') : '—'}
            </Field>
          </SimpleGrid>
          <BlockerList title="Reconciliation blockers" items={reconciliationBlockers} />
          <BlockerList title="Reconciliation warnings" items={reconciliationWarnings} />
        </Stack>
      </Paper>
    </Stack>
  )
}

export default function ReviewDetailPage() {
  const client = useViewerClient()
  const params = useRouteParams()
  const ref = params.ref ?? ''
  const query = useViewerQuery<ReviewDetail>(
    `review|${ref}`,
    (signal) => client.review(ref, signal),
    { enabled: ref.length > 0, pollIntervalMs: 0 },
  )
  const notFound =
    ref.length === 0 || (query.error instanceof ViewerApiError && query.error.status === 404)

  return (
    <Stack gap="md">
      <Title order={2}>Review detail</Title>
      {notFound ? (
        <EmptyState
          title="Review not found"
          description={`No review matches "${ref}".`}
          action={<Link to="/reviews">Back to reviews</Link>}
        />
      ) : query.error !== null ? (
        <ErrorBanner error={query.error} onRetry={query.refresh} />
      ) : query.isLoading ? (
        <LoadingSkeleton lines={6} label="Loading review" />
      ) : query.data !== null ? (
        <ReviewDetailView detail={query.data} />
      ) : null}
    </Stack>
  )
}
