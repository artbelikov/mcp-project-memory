import { fireEvent, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { renderWithMantine } from '../test/render'
import { ErrorBoundary } from './ErrorBoundary'

let shouldThrow = true

function Flaky() {
  if (shouldThrow) throw new Error('boom')
  return <div>Recovered content</div>
}

describe('ErrorBoundary', () => {
  afterEach(() => {
    shouldThrow = true
    vi.restoreAllMocks()
  })

  it('renders a fallback and recovers when Retry is clicked', async () => {
    shouldThrow = true
    vi.spyOn(console, 'error').mockImplementation(() => {})

    renderWithMantine(
      <ErrorBoundary fallbackTitle="View crashed">
        <Flaky />
      </ErrorBoundary>,
    )

    expect(await screen.findByText('View crashed')).toBeInTheDocument()
    expect(screen.getByText('boom')).toBeInTheDocument()
    shouldThrow = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))
    expect(await screen.findByText('Recovered content')).toBeInTheDocument()
  })
})
