import { Badge } from '@mantine/core'
import type { ReactNode } from 'react'

type BadgeTone =
  | 'gray'
  | 'blue'
  | 'green'
  | 'red'
  | 'yellow'
  | 'orange'
  | 'violet'
  | 'cyan'
  | 'teal'
  | 'pink'
  | 'indigo'

const STATUS_TONES: Record<string, BadgeTone> = {
  todo: 'gray',
  'in-progress': 'blue',
  blocked: 'red',
  done: 'green',
  cancelled: 'gray',
  archived: 'gray',
  active: 'green',
  interrupted: 'yellow',
  closed: 'gray',
  open: 'blue',
  hunting: 'blue',
  refuting: 'violet',
  fixing: 'orange',
  verified: 'green',
  waived: 'yellow',
  escalated: 'red',
  abandoned: 'gray',
  ok: 'green',
  warn: 'yellow',
  error: 'red',
  healthy: 'green',
  unhealthy: 'red',
  current: 'green',
  stale: 'yellow',
  disputed: 'red',
  expired: 'gray',
  future: 'blue',
  superseded: 'gray',
  qualified: 'cyan',
  candidate: 'gray',
  confirmed: 'red',
  refuted: 'green',
  plausible: 'yellow',
  fixed: 'green',
  rejected: 'gray',
  duplicate: 'gray',
  'pre-existing': 'gray',
  trivial: 'gray',
  low: 'green',
  medium: 'yellow',
  high: 'orange',
  critical: 'red',
  exempt: 'gray',
  clean: 'green',
  findings: 'yellow',
}

export function statusColor(status: string): BadgeTone {
  return STATUS_TONES[status.toLowerCase()] ?? 'gray'
}

export function StatusBadge({
  status,
  label,
  title,
}: {
  status: string
  label?: ReactNode
  title?: string
}) {
  return (
    <Badge color={statusColor(status)} variant="light" size="sm" title={title ?? status}>
      {label ?? status}
    </Badge>
  )
}
