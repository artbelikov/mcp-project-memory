import { Box, Group, Text } from '@mantine/core'
import { CopyButton } from './CopyButton'

export function CodeBlock({
  code,
  label,
  copyable = true,
}: {
  code: string
  label?: string
  copyable?: boolean
}) {
  return (
    <Box>
      {label === undefined && !copyable ? null : (
        <Group justify="space-between" mb={4}>
          {label === undefined ? (
            <span />
          ) : (
            <Text size="xs" c="dimmed">
              {label}
            </Text>
          )}
          {copyable ? (
            <CopyButton value={code} label={label ? `Copy ${label}` : 'Copy code'} />
          ) : null}
        </Group>
      )}
      <Box
        component="pre"
        style={{
          margin: 0,
          padding: '12px',
          overflowX: 'auto',
          borderRadius: 8,
          background: 'var(--mantine-color-dark-8)',
          color: 'var(--mantine-color-gray-2)',
          fontSize: '12px',
          fontFamily: 'var(--mantine-font-family-monospace)',
        }}
      >
        <code style={{ whiteSpace: 'pre', fontFamily: 'inherit' }}>{code}</code>
      </Box>
    </Box>
  )
}
