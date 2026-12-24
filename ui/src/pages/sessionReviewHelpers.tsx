import { Badge, Group, Stack, Text } from '@mantine/core'
import type { ReactNode } from 'react'
import { CodeBlock, StatusBadge } from '../components'

export function asString(value: unknown): string {
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  return ''
}

export function displayText(value: unknown, fallback = '—'): string {
  const text = asString(value)
  return text.length > 0 ? text : fallback
}

export function asRecord(value: unknown): Record<string, unknown> {
  if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>
  }
  return {}
}

export function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value as T[]) : []
}

export function boolText(value: unknown): string {
  if (value === true) return 'Yes'
  if (value === false) return 'No'
  return '—'
}

export function safeJson(value: unknown): string {
  if (value === undefined) return 'undefined'
  try {
    const seen = new WeakSet<object>()
    const result = JSON.stringify(
      value,
      (_key, current: unknown) => {
        if (typeof current === 'object' && current !== null) {
          if (seen.has(current)) return '[Circular]'
          seen.add(current)
        }
        return current
      },
      2,
    )
    return result ?? String(value)
  } catch {
    return String(value)
  }
}

export function Field({ label, children }: { label: string; children: ReactNode }) {
  return (
    <Text component="div" size="sm" style={{ wordBreak: 'break-word' }}>
      <span style={{ fontWeight: 600 }}>{label}:</span> {children}
    </Text>
  )
}

export function BadgeOrDash({ value }: { value: unknown }) {
  const text = asString(value)
  if (text.length === 0) return <>—</>
  return <StatusBadge status={text} />
}

type LabelSource = {
  workspace?: unknown
  branch?: unknown
  head?: unknown
  worktree?: unknown
}

export function LabelsList({ source }: { source: LabelSource }) {
  const entries: { key: string; value: string }[] = []
  for (const key of ['workspace', 'branch', 'head', 'worktree'] as const) {
    const value = asString(source[key])
    if (value.length > 0) entries.push({ key, value })
  }
  if (entries.length === 0)
    return (
      <Text size="sm" c="dimmed">
        —
      </Text>
    )
  return (
    <Stack gap={2}>
      {entries.map((entry) => (
        <Text key={entry.key} size="xs">
          <span style={{ fontWeight: 600 }}>{entry.key}:</span> <span>{entry.value}</span>
        </Text>
      ))}
    </Stack>
  )
}

export function MetadataBlock({ metadata }: { metadata: unknown }) {
  const record = asRecord(metadata)
  const versions = asRecord(record.versions)
  const versionEntries = Object.entries(versions)
  const capabilities = asArray<unknown>(record.capabilities)
    .map((item) => asString(item))
    .filter((item) => item.length > 0)
  const files = record.files
  return (
    <Stack gap={4}>
      <Text size="xs" fw={600} c="dimmed">
        Metadata
      </Text>
      {versionEntries.length === 0 ? (
        <Text size="xs" c="dimmed">
          Versions: not recorded
        </Text>
      ) : (
        <Stack gap={2}>
          <Text size="xs" fw={600}>
            Versions
          </Text>
          {versionEntries.map(([key, value]) => (
            <Text key={key} size="xs">
              <span style={{ fontWeight: 600 }}>{key}:</span> <span>{displayText(value)}</span>
            </Text>
          ))}
        </Stack>
      )}
      {capabilities.length === 0 ? (
        <Text size="xs" c="dimmed">
          Capabilities: not recorded
        </Text>
      ) : (
        <Stack gap={2}>
          <Text size="xs" fw={600}>
            Capabilities
          </Text>
          <Group gap="xs">
            {capabilities.map((capability) => (
              <Badge key={capability} variant="light" size="xs">
                {capability}
              </Badge>
            ))}
          </Group>
        </Stack>
      )}
      {files === undefined || files === null ? (
        <Text size="xs" c="dimmed">
          Files: not recorded
        </Text>
      ) : (
        <CodeBlock code={safeJson(files)} label="Files metadata" copyable={false} />
      )}
    </Stack>
  )
}
