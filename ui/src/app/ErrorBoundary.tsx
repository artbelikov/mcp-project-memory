import { Button, Stack, Text, Title } from '@mantine/core'
import { Component, Fragment, type ReactNode } from 'react'

type ErrorBoundaryProps = {
  children: ReactNode
  fallbackTitle?: string
}

type ErrorBoundaryState = {
  error: Error | null
  retryKey: number
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: null, retryKey: 0 }

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { error: error instanceof Error ? error : new Error(String(error)) }
  }

  private readonly handleRetry = (): void => {
    this.setState((previous) => ({ error: null, retryKey: previous.retryKey + 1 }))
  }

  override render(): ReactNode {
    if (this.state.error !== null) {
      return (
        <Stack align="flex-start" gap="sm" role="alert">
          <Title order={3}>{this.props.fallbackTitle ?? 'This view failed to render'}</Title>
          <Text size="sm">{this.state.error.message}</Text>
          <Button size="xs" variant="light" onClick={this.handleRetry}>
            Retry
          </Button>
        </Stack>
      )
    }
    return <Fragment key={this.state.retryKey}>{this.props.children}</Fragment>
  }
}
