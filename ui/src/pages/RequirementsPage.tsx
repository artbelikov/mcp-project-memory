import { Stack, Text, Title } from '@mantine/core'
import { useViewerClient, useViewerQuery } from '../api'
import type { Requirement, ViewerRequirementList } from '../api/types'
import {
  DataTable,
  type DataTableColumn,
  ErrorBanner,
  LoadingSkeleton,
  RefBadge,
} from '../components'

const columns: DataTableColumn<Requirement>[] = [
  {
    key: 'ref',
    header: 'Ref',
    render: (row) => <RefBadge>{row.ref}</RefBadge>,
  },
  {
    key: 'text',
    header: 'Requirement',
    render: (row) => (
      <Text size="sm" style={{ whiteSpace: 'pre-wrap' }}>
        {row.text}
      </Text>
    ),
  },
]

export default function RequirementsPage() {
  const client = useViewerClient()
  const query = useViewerQuery<ViewerRequirementList>('requirements', (signal) =>
    client.requirements(signal),
  )

  return (
    <Stack gap="md">
      <Title order={2}>Requirements</Title>
      {query.error !== null ? (
        <ErrorBanner error={query.error} title="Cannot load requirements" onRetry={query.refresh} />
      ) : query.isLoading || query.data === null ? (
        <LoadingSkeleton lines={6} label="Loading requirements" />
      ) : (
        <DataTable
          columns={columns}
          rows={query.data.requirements}
          rowKey={(row) => row.ref}
          emptyTitle="No requirements"
          emptyDescription="No requirement references are registered."
        />
      )}
    </Stack>
  )
}
