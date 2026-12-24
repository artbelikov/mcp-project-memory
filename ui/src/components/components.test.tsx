import { fireEvent, screen } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { ViewerApiError } from '../api/client'
import { RouterProvider } from '../app/router'
import { renderWithMantine } from '../test/render'
import {
  CodeBlock,
  CopyButton,
  DataTable,
  EmptyState,
  ErrorBanner,
  LoadingSkeleton,
  Pager,
  RefBadge,
  StatusBadge,
  statusColor,
  TruncatedNotice,
} from './index'

describe('StatusBadge', () => {
  it('renders a label and maps known and unknown statuses to tones', () => {
    renderWithMantine(<StatusBadge status="in-progress" />)
    expect(screen.getByText('in-progress')).toBeInTheDocument()
    expect(statusColor('done')).toBe('green')
    expect(statusColor('blocked')).toBe('red')
    expect(statusColor('something-new')).toBe('gray')
  })

  it('supports custom labels', () => {
    renderWithMantine(<StatusBadge status="ok" label="Healthy" />)
    expect(screen.getByText('Healthy')).toBeInTheDocument()
  })
})

describe('RefBadge', () => {
  it('renders a link when href is provided and a plain badge otherwise', () => {
    renderWithMantine(
      <RouterProvider>
        <RefBadge href="/tasks/T47">T47</RefBadge>
        <RefBadge>D10</RefBadge>
      </RouterProvider>,
    )

    const link = screen.getByRole('link', { name: 'T47' })
    expect(link).toHaveAttribute('href', '/tasks/T47')
    expect(screen.getByText('D10')).toBeInTheDocument()
  })
})

describe('DataTable', () => {
  const columns = [
    { key: 'id', header: 'ID', render: (row: { id: string; title: string }) => row.id },
    { key: 'title', header: 'Title', render: (row: { id: string; title: string }) => row.title },
  ]

  it('renders rows and headers', () => {
    renderWithMantine(
      <DataTable
        columns={columns}
        rows={[
          { id: 'T1', title: 'First' },
          { id: 'T2', title: 'Second' },
        ]}
        rowKey={(row) => row.id}
      />,
    )

    expect(screen.getByRole('columnheader', { name: 'ID' })).toBeInTheDocument()
    expect(screen.getByText('First')).toBeInTheDocument()
    expect(screen.getByText('Second')).toBeInTheDocument()
  })

  it('shows loading and empty states', () => {
    const { rerender } = renderWithMantine(
      <DataTable columns={columns} rows={[]} rowKey={(row) => row.id} isLoading />,
    )
    expect(screen.getByRole('status', { name: 'Loading table' })).toBeInTheDocument()

    rerender(
      <DataTable
        columns={columns}
        rows={[]}
        rowKey={(row) => row.id}
        emptyTitle="No tasks"
        emptyDescription="Try another filter"
      />,
    )
    expect(screen.getByText('No tasks')).toBeInTheDocument()
    expect(screen.getByText('Try another filter')).toBeInTheDocument()
  })

  it('reports truncation only when truncated', () => {
    const { rerender } = renderWithMantine(<TruncatedNotice truncated={false} />)
    expect(screen.queryByText(/Results are truncated/)).toBeNull()
    rerender(<TruncatedNotice truncated />)
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()
  })
})

describe('Pager', () => {
  it('enables navigation according to page state and calls handlers', () => {
    const onPrevious = vi.fn()
    const onNext = vi.fn()
    const { rerender } = renderWithMantine(
      <Pager page={1} hasMore total={25} onPrevious={onPrevious} onNext={onNext} />,
    )

    expect(screen.getByText('Page 1 · 25 total')).toBeInTheDocument()
    const previous = screen.getByRole('button', { name: 'Previous' })
    const next = screen.getByRole('button', { name: 'Next' })
    expect(previous).toBeDisabled()
    expect(next).toBeEnabled()

    fireEvent.click(next)
    expect(onNext).toHaveBeenCalledTimes(1)

    rerender(<Pager page={2} hasMore={false} onPrevious={onPrevious} onNext={onNext} />)
    expect(screen.getByRole('button', { name: 'Previous' })).toBeEnabled()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))
    expect(onPrevious).toHaveBeenCalledTimes(1)
  })

  it('disables both controls while disabled', () => {
    renderWithMantine(<Pager page={2} hasMore onPrevious={() => {}} onNext={() => {}} disabled />)
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })
})

describe('EmptyState', () => {
  it('renders title, description and action', () => {
    renderWithMantine(
      <EmptyState
        title="Nothing here"
        description="Add a record first."
        action={<button type="button">Create</button>}
      />,
    )
    expect(screen.getByText('Nothing here')).toBeInTheDocument()
    expect(screen.getByText('Add a record first.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Create' })).toBeInTheDocument()
  })
})

describe('ErrorBanner', () => {
  it('renders API guidance and retries on demand', () => {
    const onRetry = vi.fn()
    renderWithMantine(
      <ErrorBanner
        title="Access denied"
        error={
          new ViewerApiError({
            status: 401,
            code: 'unauthorized',
            message: 'token rejected',
            guidance: 'Reopen from the CLI URL.',
          })
        }
        onRetry={onRetry}
      />,
    )

    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Access denied')).toBeInTheDocument()
    expect(screen.getByText('token rejected')).toBeInTheDocument()
    expect(screen.getByText('Reopen from the CLI URL.')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(onRetry).toHaveBeenCalledTimes(1)
  })

  it('accepts plain string errors', () => {
    renderWithMantine(<ErrorBanner error="network down" />)
    expect(screen.getByText('network down')).toBeInTheDocument()
  })
})

describe('LoadingSkeleton', () => {
  it('announces a loading status', () => {
    renderWithMantine(<LoadingSkeleton lines={2} />)
    expect(screen.getByRole('status', { name: 'Loading' })).toBeInTheDocument()
  })
})

describe('CopyButton', () => {
  it('copies the value to the clipboard and shows feedback', async () => {
    const original = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
    const writeText = vi.fn().mockResolvedValue(undefined)
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    })
    try {
      renderWithMantine(<CopyButton value="copied text" />)
      fireEvent.click(screen.getByRole('button', { name: 'Copy' }))
      expect(await screen.findByRole('button', { name: 'Copied' })).toBeInTheDocument()
      expect(writeText).toHaveBeenCalledWith('copied text')
    } finally {
      if (original === undefined) Reflect.deleteProperty(navigator, 'clipboard')
      else Object.defineProperty(navigator, 'clipboard', original)
    }
  })
})

describe('CodeBlock', () => {
  it('renders code as literal text and offers a copy control', () => {
    const { container } = renderWithMantine(
      <CodeBlock code="<script>alert(1)</script>" label="payload" />,
    )

    expect(screen.getByText('payload')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Copy payload' })).toBeInTheDocument()
    expect(container.querySelector('script')).toBeNull()
    expect(container.querySelector('pre')?.textContent).toBe('<script>alert(1)</script>')
  })
})
