import { MantineProvider } from '@mantine/core'
import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import { App } from './App'

describe('App', () => {
  it('renders the viewer scaffold shell', () => {
    render(
      <MantineProvider>
        <App />
      </MantineProvider>,
    )

    expect(screen.getByRole('heading', { name: 'Project Memory Viewer' })).toBeInTheDocument()
    expect(screen.getByText('The viewer workspace is ready.')).toBeInTheDocument()
  })
})
