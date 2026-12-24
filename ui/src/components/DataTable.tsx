import { Table, Text } from '@mantine/core'
import type { ReactNode } from 'react'
import { EmptyState } from './EmptyState'
import { LoadingSkeleton } from './LoadingSkeleton'

export type DataTableColumn<T> = {
  key: string
  header: ReactNode
  render: (row: T) => ReactNode
}

export function DataTable<T>({
  columns,
  rows,
  rowKey,
  isLoading = false,
  emptyTitle = 'Nothing to show',
  emptyDescription,
  caption,
}: {
  columns: readonly DataTableColumn<T>[]
  rows: readonly T[]
  rowKey: (row: T) => string
  isLoading?: boolean
  emptyTitle?: string
  emptyDescription?: ReactNode
  caption?: string
}) {
  if (isLoading) return <LoadingSkeleton lines={5} label="Loading table" />
  if (rows.length === 0) {
    return <EmptyState title={emptyTitle} description={emptyDescription} />
  }
  return (
    <div style={{ overflowX: 'auto' }}>
      <Table striped highlightOnHover withTableBorder verticalSpacing="xs">
        {caption === undefined ? null : <caption>{caption}</caption>}
        <Table.Thead>
          <Table.Tr>
            {columns.map((column) => (
              <Table.Th key={column.key}>{column.header}</Table.Th>
            ))}
          </Table.Tr>
        </Table.Thead>
        <Table.Tbody>
          {rows.map((row) => (
            <Table.Tr key={rowKey(row)}>
              {columns.map((column) => (
                <Table.Td key={column.key}>{column.render(row)}</Table.Td>
              ))}
            </Table.Tr>
          ))}
        </Table.Tbody>
      </Table>
    </div>
  )
}

export function TruncatedNotice({ truncated }: { truncated: boolean }) {
  if (!truncated) return null
  return (
    <Text size="xs" c="dimmed" mt="xs">
      Results are truncated; use the pager or filters to see more.
    </Text>
  )
}
