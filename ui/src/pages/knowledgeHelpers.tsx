import { Badge, Group } from '@mantine/core'
import type { Fact } from '../api/types'
import { RefBadge } from '../components/RefBadge'
import { StatusBadge } from '../components/StatusBadge'

export type FactLifecycleFields = Pick<
  Fact,
  | 'status'
  | 'stale'
  | 'needsVerification'
  | 'conflict'
  | 'conflictsWith'
  | 'disputed'
  | 'qualified'
  | 'expired'
  | 'future'
  | 'superseded'
>

export function FactLifecycleBadges({ fact }: { fact: FactLifecycleFields }) {
  return (
    <Group gap={4} wrap="wrap">
      <StatusBadge status={fact.status} />
      {fact.stale ? (
        <Badge color="yellow" variant="light" size="sm">
          Stale
        </Badge>
      ) : null}
      {fact.needsVerification ? (
        <Badge color="orange" variant="light" size="sm">
          Needs verification
        </Badge>
      ) : null}
      {fact.conflict ? (
        <Badge color="red" variant="light" size="sm">
          Conflict
        </Badge>
      ) : null}
      {fact.conflictsWith.map((ref) => (
        <RefBadge key={ref} href={`/facts/${encodeURIComponent(ref)}`} title="Conflicting fact">
          {ref}
        </RefBadge>
      ))}
      {fact.disputed ? (
        <Badge color="red" variant="light" size="sm">
          Disputed
        </Badge>
      ) : null}
      {fact.qualified ? (
        <Badge color="cyan" variant="light" size="sm">
          Qualified
        </Badge>
      ) : null}
      {fact.expired ? (
        <Badge color="gray" variant="light" size="sm">
          Expired
        </Badge>
      ) : null}
      {fact.future ? (
        <Badge color="blue" variant="light" size="sm">
          Future
        </Badge>
      ) : null}
      {fact.superseded ? (
        <Badge color="gray" variant="light" size="sm">
          Superseded
        </Badge>
      ) : null}
    </Group>
  )
}

export function typedRefHref(ref: string): string | null {
  if (ref.startsWith('fact:')) {
    const id = ref.slice('fact:'.length)
    return id.length > 0 ? `/facts/${encodeURIComponent(id)}` : null
  }
  if (ref.startsWith('task:')) {
    const id = ref.slice('task:'.length)
    return id.length > 0 ? `/tasks/${encodeURIComponent(id)}` : null
  }
  if (ref.startsWith('decision:')) {
    const id = ref.slice('decision:'.length)
    return id.length > 0 ? `/decisions/${encodeURIComponent(id)}` : null
  }
  if (ref.startsWith('review:')) {
    const id = ref.slice('review:'.length)
    return id.length > 0 ? `/reviews/${encodeURIComponent(id)}` : null
  }
  if (ref === 'plan' || ref.startsWith('plan:')) return '/plan'
  if (/^F\d+$/.test(ref)) return `/facts/${encodeURIComponent(ref)}`
  if (/^T\d+$/.test(ref)) return `/tasks/${encodeURIComponent(ref)}`
  if (/^D\d+$/.test(ref)) return `/decisions/${encodeURIComponent(ref)}`
  if (/^CR\d+$/.test(ref)) return `/reviews/${encodeURIComponent(ref)}`
  return null
}

export function RecordRefBadge({ value }: { value: string }) {
  const href = typedRefHref(value)
  return href === null ? <RefBadge>{value}</RefBadge> : <RefBadge href={href}>{value}</RefBadge>
}
