import { Skeleton, Stack } from '@mantine/core'

const LINE_KEYS = 'abcdefghijklmnopqrstuvwxyz'.split('')

export function LoadingSkeleton({
  lines = 3,
  label = 'Loading',
}: {
  lines?: number
  label?: string
}) {
  const keys = LINE_KEYS.slice(0, Math.max(1, Math.min(lines, LINE_KEYS.length)))
  return (
    <Stack gap="xs" role="status" aria-label={label} aria-live="polite">
      {keys.map((key, index) => (
        <Skeleton key={key} height={12} radius="sm" width={`${100 - index * 8}%`} />
      ))}
    </Stack>
  )
}
