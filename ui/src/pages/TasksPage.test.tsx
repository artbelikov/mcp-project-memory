import { fireEvent, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { setViewerToken } from '../api/token'
import type { TaskListItem, TaskPage, TaskStatus } from '../api/types'
import { deferred, jsonResponse } from '../test/render'
import { createFetch, renderPage, tokenFromCall } from './corePagesSupport'
import TasksPage from './TasksPage'

function makeTask(
  id: string,
  title: string,
  status: TaskStatus,
  overrides: Partial<TaskListItem> = {},
): TaskListItem {
  return {
    id,
    title,
    status,
    blockedReason: status === 'blocked' ? 'Waiting on T1' : null,
    spec: 'Task spec',
    createdAt: '2026-12-20T00:00:00Z',
    updatedAt: '2026-12-24T08:00:00Z',
    archivedAt: null,
    ...overrides,
  }
}

const pageOne: TaskPage = {
  tasks: [makeTask('T1', 'First task', 'todo'), makeTask('T2', 'Second task', 'in-progress')],
  total: 3,
  nextCursor: 'cursor-2',
  truncated: true,
}

const pageTwo: TaskPage = {
  tasks: [makeTask('T3', 'Third task', 'blocked')],
  total: 3,
  nextCursor: null,
  truncated: false,
}

const blockedPage: TaskPage = {
  tasks: [makeTask('T3', 'Third task', 'blocked')],
  total: 1,
  nextCursor: null,
  truncated: false,
}

const archivedPage: TaskPage = {
  tasks: [
    makeTask('T9', 'Archived task', 'done', {
      archivedAt: '2026-12-01T00:00:00Z',
      updatedAt: '2026-12-02T00:00:00Z',
    }),
  ],
  total: 1,
  nextCursor: null,
  truncated: false,
}

function listHandler(url: string) {
  const parsed = new URL(url, 'http://localhost')
  if (parsed.pathname !== '/api/tasks') {
    return jsonResponse({ error: { code: 'not-found', message: 'not found' } }, 404)
  }
  const cursor = parsed.searchParams.get('cursor')
  const status = parsed.searchParams.get('status')
  const includeArchived = parsed.searchParams.get('includeArchived')
  if (cursor === 'cursor-2') return jsonResponse(pageTwo)
  if (status === 'blocked') return jsonResponse(blockedPage)
  if (includeArchived === 'true') return jsonResponse(archivedPage)
  return jsonResponse(pageOne)
}

describe('TasksPage', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/tasks')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
    vi.restoreAllMocks()
  })

  it('renders task rows, links to task detail and reports truncation', async () => {
    const { calls, fetchImpl } = createFetch(listHandler)
    renderPage(<TasksPage />, fetchImpl)

    expect(await screen.findByRole('heading', { level: 2, name: 'Tasks' })).toBeInTheDocument()
    expect(await screen.findByText('First task')).toBeInTheDocument()
    expect(screen.getByText('Second task')).toBeInTheDocument()
    expect(screen.getByText(/Results are truncated/)).toBeInTheDocument()
    expect(screen.getByText(/Page 1/)).toBeInTheDocument()
    expect(calls[0]?.url).toBe('/api/tasks')
    expect(tokenFromCall(calls[0])).toBe('tok')

    const titleLink = screen.getByRole('link', { name: 'First task' })
    expect(titleLink).toHaveAttribute('href', '/tasks/T1')
    const idLink = screen.getByRole('link', { name: 'T1' })
    expect(idLink).toHaveAttribute('href', '/tasks/T1')

    fireEvent.click(titleLink)
    expect(window.location.pathname).toBe('/tasks/T1')
  })

  it('filters by status with the exact status query parameter', async () => {
    const { calls, fetchImpl } = createFetch(listHandler)
    renderPage(<TasksPage />, fetchImpl)
    await screen.findByText('First task')

    fireEvent.change(screen.getByLabelText('Status filter'), { target: { value: 'blocked' } })

    expect(await screen.findByText('Third task')).toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]?.url).toBe('/api/tasks?status=blocked')
    expect(screen.queryByText('First task')).toBeNull()
  })

  it('includes archived tasks only when the toggle is on', async () => {
    const { calls, fetchImpl } = createFetch(listHandler)
    renderPage(<TasksPage />, fetchImpl)
    await screen.findByText('First task')

    fireEvent.click(screen.getByRole('checkbox', { name: 'Show archived' }))

    expect(await screen.findByText('Archived task')).toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(calls[1]?.url).toBe('/api/tasks?includeArchived=true')
    expect(screen.getByText('2026-12-01T00:00:00Z')).toBeInTheDocument()
  })

  it('pages forward with nextCursor and back to the previous cursor', async () => {
    const { calls, fetchImpl } = createFetch(listHandler)
    renderPage(<TasksPage />, fetchImpl)
    await screen.findByText('First task')

    fireEvent.click(screen.getByRole('button', { name: 'Next' }))

    expect(await screen.findByText('Third task')).toBeInTheDocument()
    expect(calls[calls.length - 1]?.url).toBe('/api/tasks?cursor=cursor-2')
    expect(screen.getByText(/Page 2/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
    expect(screen.queryByText(/Results are truncated/)).toBeNull()

    fireEvent.click(screen.getByRole('button', { name: 'Previous' }))

    expect(await screen.findByText('First task')).toBeInTheDocument()
    expect(calls[calls.length - 1]?.url).toBe('/api/tasks')
    expect(screen.getByText(/Page 1/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeEnabled()
  })

  it('shows a loading table while the first page is pending', async () => {
    const pending = deferred<Response>()
    const { fetchImpl } = createFetch(() => pending.promise)
    renderPage(<TasksPage />, fetchImpl)

    expect(screen.getByRole('heading', { level: 2, name: 'Tasks' })).toBeInTheDocument()
    expect(screen.getByRole('status', { name: 'Loading table' })).toBeInTheDocument()

    pending.resolve(jsonResponse(pageOne))
    expect(await screen.findByText('First task')).toBeInTheDocument()
    expect(screen.queryByRole('status', { name: 'Loading table' })).toBeNull()
  })

  it('shows an empty state when no tasks match', async () => {
    const { fetchImpl } = createFetch(() =>
      jsonResponse({ tasks: [], total: 0, nextCursor: null, truncated: false } satisfies TaskPage),
    )
    renderPage(<TasksPage />, fetchImpl)

    expect(await screen.findByText('No tasks found')).toBeInTheDocument()
    expect(screen.getByText(/Adjust the status filter/)).toBeInTheDocument()
    expect(screen.getByText(/Page 1/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled()
  })

  it('shows an error banner and retries the task list', async () => {
    let fail = true
    const { calls, fetchImpl } = createFetch(() => {
      if (fail) {
        return jsonResponse(
          { error: { code: 'tasks-failed', message: 'tasks unavailable' } },
          500,
          'Server Error',
        )
      }
      return jsonResponse(pageOne)
    })
    renderPage(<TasksPage />, fetchImpl)

    expect(await screen.findByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('Cannot load tasks')).toBeInTheDocument()
    expect(screen.getByText('tasks unavailable')).toBeInTheDocument()

    fail = false
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }))

    expect(await screen.findByText('First task')).toBeInTheDocument()
    await waitFor(() => expect(calls).toHaveLength(2))
    expect(screen.queryByRole('alert')).toBeNull()
  })
})
