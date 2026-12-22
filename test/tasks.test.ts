import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, openDatabase, withTransaction } from '../src/db/database.js'
import type { Task, TaskDetail } from '../src/repositories/tasks.js'
import { createHarnessStore } from '../src/store.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

function asTask(value: unknown): Task {
  return value as Task
}

function asDetail(value: unknown): TaskDetail {
  return value as TaskDetail
}

function createTask(id: string, title?: string): Promise<Task> {
  return harness.ok('task_create', { id, title: title ?? `task ${id}` }).then(asTask)
}

function updateTask(id: string, patch: Record<string, unknown>): Promise<Task> {
  return harness.ok('task_update', { id, ...patch }).then(asTask)
}

describe('task_create', () => {
  it('allocates sequential T-numbers and starts todo', async () => {
    const first = asTask(await harness.ok('task_create', { title: 'scaffold + gates' }))
    const second = asTask(await harness.ok('task_create', { title: 'api client + rate queue' }))
    expect(first.id).toBe('T0')
    expect(first.status).toBe('todo')
    expect(first.blockedReason).toBeNull()
    expect(second.id).toBe('T1')
  })

  it('continues past the greatest explicit reference', async () => {
    await createTask('T0')
    await createTask('T99')
    const next = asTask(await harness.ok('task_create', { title: 'tail' }))
    expect(next.id).toBe('T100')
  })

  it('rejects duplicate ids as a conflict', async () => {
    await createTask('T0')
    const text = await harness.err('task_create', { id: 'T0', title: 'again' })
    expect(text).toBe('conflict: task "T0" already exists')
  })

  it('accepts numbered refs and lowercase slugs, rejects the rest', async () => {
    await createTask('T3')
    await createTask('chat-sync-1')
    for (const id of ['UPPER', 'with space', '.leading-dot']) {
      const text = await harness.err('task_create', { id, title: 'x' })
      expect(text.startsWith('invalid:')).toBe(true)
    }
  })

  it('requires a reason for blocked and refuses stray reasons otherwise', async () => {
    const text = await harness.err('task_create', { title: 'x', status: 'blocked' })
    expect(text).toBe('invalid: status "blocked" requires blockedReason')
    const stray = await harness.err('task_create', { title: 'x', blockedReason: 'why' })
    expect(stray).toBe('invalid: blockedReason applies only when status is "blocked"')
    const blocked = asTask(
      await harness.ok('task_create', {
        title: 'parked work',
        status: 'blocked',
        blockedReason: 'waiting for API fixtures',
      }),
    )
    expect(blocked.status).toBe('blocked')
    expect(blocked.blockedReason).toBe('waiting for API fixtures')
  })

  it('keeps a one-line title and the full spec', async () => {
    const task = asTask(
      await harness.ok('task_create', {
        id: 'T0',
        title: '  api client  ',
        spec: '# Goal\nrate-queue with per-method spacing',
      }),
    )
    expect(task.title).toBe('api client')
    const detail = asDetail(await harness.ok('task_get', { id: 'T0' }))
    expect(detail.task.spec).toBe('# Goal\nrate-queue with per-method spacing')
    expect(detail.dependsOn).toEqual([])
    expect(detail.dependents).toEqual([])
  })
})

describe('task_update', () => {
  it('stamps updated_at and runs the whole transition set', async () => {
    const before = await createTask('T0', 'draft title')
    const moved = await updateTask('T0', {
      title: 'api client + rate queue',
      status: 'in-progress',
    })
    expect(moved.title).toBe('api client + rate queue')
    expect(moved.status).toBe('in-progress')
    expect(moved.updatedAt >= before.updatedAt).toBe(true)
    const done = await updateTask('T0', { status: 'done' })
    expect(done.status).toBe('done')
    const reopened = await updateTask('T0', { status: 'todo' })
    expect(reopened.status).toBe('todo')
  })

  it('clears the blocked reason when leaving blocked', async () => {
    await createTask('T0')
    const blocked = await updateTask('T0', { status: 'blocked', blockedReason: 'on hold' })
    expect(blocked.blockedReason).toBe('on hold')
    const resumed = await updateTask('T0', { status: 'todo' })
    expect(resumed.blockedReason).toBeNull()
  })

  it('rejects unknown ids and stray reasons', async () => {
    const unknown = await harness.err('task_update', { id: 'Z9', status: 'done' })
    expect(unknown).toBe('not-found: task "Z9" does not exist')
    await createTask('T0')
    const stray = await harness.err('task_update', {
      id: 'T0',
      status: 'todo',
      blockedReason: 'why',
    })
    expect(stray).toBe('invalid: blockedReason applies only when status is "blocked"')
  })
})

describe('task_list', () => {
  it('filters by status and sorts naturally', async () => {
    await createTask('T10')
    await createTask('T2')
    await createTask('review-fixes')
    const todo = (await harness.ok('task_list', { status: 'todo' })) as { tasks: Task[] }
    expect(todo.tasks.map((task) => task.id)).toEqual(['T2', 'T10', 'review-fixes'])
    await updateTask('T2', { status: 'in-progress' })
    const stillTodo = (await harness.ok('task_list', { status: 'todo' })) as { tasks: Task[] }
    expect(stillTodo.tasks.map((task) => task.id)).toEqual(['T10', 'review-fixes'])
    const everything = (await harness.ok('task_list')) as { tasks: Task[] }
    expect(everything.tasks).toHaveLength(3)
  })

  it('with a spec excluded and one line per task', async () => {
    await createTask('T0')
    const list = (await harness.ok('task_list')) as { tasks: Task[] }
    for (const task of list.tasks) expect(task.spec).toBe('')
  })

  it('omits 2000-char spec bodies from task_list, task_next and overview but task_get returns them', async () => {
    const spec = `SPEC-BODY ${'x'.repeat(1990)}`
    await harness.ok('task_create', { id: 'T0', title: 'first', spec })
    await harness.ok('task_create', { id: 'T1', title: 'second', spec })
    await updateTask('T1', { status: 'in-progress' })
    const listed = (await harness.ok('task_list')) as {
      tasks: { id: string; spec: string }[]
    }
    expect(listed.tasks).toHaveLength(2)
    for (const task of listed.tasks) {
      expect(task.spec).toBe('')
    }
    const next = (await harness.ok('task_next')) as {
      next: { id: string; spec: string }
      ready: { spec: string }[]
    }
    expect(next.next.id).toBe('T0')
    expect(next.next.spec).toBe('')
    expect(next.ready.every((task) => task.spec === '')).toBe(true)
    const overview = (await harness.ok('overview')) as {
      tasks: { inProgress: { spec: string }[] }
    }
    expect(overview.tasks.inProgress[0]?.spec).toBe('')
    expect(JSON.stringify(listed)).not.toContain('SPEC-BODY')
    expect(JSON.stringify(next)).not.toContain('SPEC-BODY')
    expect(JSON.stringify(overview)).not.toContain('SPEC-BODY')
    const detail = asDetail(await harness.ok('task_get', { id: 'T0' }))
    expect(detail.task.spec).toBe(spec)
  })

  it('pages deterministically with cursor and total without losing or duplicating ids', async () => {
    for (let index = 0; index < 25; index += 1) {
      await createTask(`T${index}`, `task ${index}`)
    }
    const seen: string[] = []
    let cursor: string | null = null
    do {
      const page = (await harness.ok(
        'task_list',
        cursor === null ? { limit: 7 } : { limit: 7, cursor },
      )) as {
        tasks: { id: string; spec: string }[]
        total: number
        nextCursor: string | null
        truncated: boolean
      }
      expect(page.total).toBe(25)
      expect(page.tasks.length).toBeLessThanOrEqual(7)
      expect(page.truncated).toBe(true)
      for (const task of page.tasks) {
        expect(task.spec).toBe('')
        seen.push(task.id)
      }
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(seen).toEqual(Array.from({ length: 25 }, (_, index) => `T${index}`))
    expect(new Set(seen).size).toBe(25)
    expect(await harness.err('task_list', { cursor: 'not-a-cursor' })).toContain('cursor')
  })
})

describe('task_get', () => {
  it('rejects unknown ids', async () => {
    const text = await harness.err('task_get', { id: 'T7' })
    expect(text).toBe('not-found: task "T7" does not exist')
  })
})

describe('task_delete (archive)', () => {
  it('archives instead of deleting, refuses active dependents, and force releases edges', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'root', spec: 'root spec' })
    await createTask('T1')
    await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })
    const guardText = await harness.err('task_delete', { id: 'T0' })
    expect(guardText).toBe(
      'blocked-by-dependents: task "T0" is a dependency of T1 — resolve or re-plan them first, or pass force: true',
    )
    const forced = (await harness.ok('task_delete', { id: 'T0', force: true })) as {
      id: string
      archivedAt: string
      releasedDependents: string[]
    }
    expect(forced.id).toBe('T0')
    expect(forced.archivedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(forced.releasedDependents).toEqual(['T1'])
    const survivor = asDetail(await harness.ok('task_get', { id: 'T1' }))
    expect(survivor.dependsOn).toEqual([])

    const archived = asDetail(await harness.ok('task_get', { id: 'T0' }))
    expect(archived.task.archivedAt).toBe(forced.archivedAt)
    expect(archived.task.spec).toBe('root spec')

    const active = (await harness.ok('task_list')) as { tasks: Task[] }
    expect(active.tasks.map((task) => task.id)).toEqual(['T1'])
    const all = (await harness.ok('task_list', { includeArchived: true })) as { tasks: Task[] }
    expect(all.tasks.map((task) => task.id)).toEqual(['T0', 'T1'])
    const queue = (await harness.ok('task_next')) as { next: Task | null; ready: Task[] }
    expect(queue.next?.id).toBe('T1')
    expect(queue.ready.map((task) => task.id)).toEqual(['T1'])
  })

  it('keeps archived ids and slugs permanently reserved across auto allocation and restart', async () => {
    await createTask('T0')
    await harness.ok('task_create', { id: 'alpha', title: 'slug work' })
    await harness.ok('task_delete', { id: 'T0' })
    await harness.ok('task_delete', { id: 'alpha' })

    const archivedNumeric = await harness.err('task_create', { id: 'T0', title: 'again' })
    expect(archivedNumeric).toBe('conflict: task "T0" was archived; task ids are never reused')
    const archivedSlug = await harness.err('task_create', { id: 'alpha', title: 'again' })
    expect(archivedSlug).toBe('conflict: task "alpha" was archived; task ids are never reused')
    const next = asTask(await harness.ok('task_create', { title: 'auto' }))
    expect(next.id).toBe('T1')
    const again = await harness.err('task_create', { id: 'T1', title: 'duplicate' })
    expect(again).toBe('conflict: task "T1" already exists')

    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-restart-'))
    try {
      const dbPath = path.join(dataDir, 'harness.db')
      const first = openDatabase(dbPath)
      try {
        const store = createHarnessStore(first)
        store.tasks.create({ id: 'T5', title: 'persisted' })
        store.tasks.archive('T5')
      } finally {
        closeDatabase(first)
      }
      const second = openDatabase(dbPath)
      try {
        const store = createHarnessStore(second)
        expect(store.tasks.historyStats().archived).toBe(1)
        expect(() => store.tasks.create({ id: 'T5', title: 'reuse' })).toThrow(
          /task "T5" was archived; task ids are never reused/,
        )
        expect(store.tasks.create({ title: 'after restart' }).id).toBe('T6')
        store.tasks.create({ id: 'beta', title: 'slug' })
        store.tasks.archive('beta')
        expect(() => store.tasks.create({ id: 'beta', title: 'slug reuse' })).toThrow(
          /task "beta" was archived; task ids are never reused/,
        )
      } finally {
        closeDatabase(second)
      }
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })

  it('keeps archived work immutable and retains dependency history', async () => {
    await createTask('T0')
    await createTask('T1')
    await createTask('T2')
    await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T1'] })
    const released = (await harness.ok('task_delete', { id: 'T1', force: true })) as {
      releasedDependents: string[]
    }
    expect(released.releasedDependents).toEqual(['T2'])

    const update = await harness.err('task_update', { id: 'T1', title: 'changed' })
    expect(update).toBe(
      'conflict: task "T1" is archived and immutable; archived work stays as history',
    )
    const deps = await harness.err('task_set_deps', { id: 'T2', dependsOn: ['T1'] })
    expect(deps).toBe('conflict: archived task(s) cannot be added as dependencies: T1')
    const history = harness.db
      .prepare(
        'SELECT task_id, depends_on, reason FROM task_dep_history ORDER BY task_id, depends_on',
      )
      .all() as { task_id: string; depends_on: string; reason: string }[]
    expect(history).toEqual([
      { task_id: 'T2', depends_on: 'T1', reason: 'archived-dependency-release' },
    ])
    const archivedDetail = asDetail(await harness.ok('task_get', { id: 'T1' }))
    expect(archivedDetail.task.archivedAt).not.toBeNull()
    expect(archivedDetail.dependsOn).toEqual(['T0'])
    expect(archivedDetail.dependents).toEqual([])
  })

  it('treats zero-padded numeric ids as one identity and rejects non-canonical new ids', async () => {
    const nonCanonical = await harness.err('task_create', { id: 'T01', title: 'leading zero' })
    expect(nonCanonical).toBe(
      'invalid: task id "T01" is non-canonical; numeric task ids use T0, T1, ... without leading zeros',
    )
    await createTask('T0')
    await harness.ok('task_delete', { id: 'T0' })
    const zeroAlias = await harness.err('task_create', { id: 'T00', title: 'zero alias' })
    expect(zeroAlias).toBe(
      'conflict: task "T00" collides with archived task "T0" (same numeric identity); task ids are never reused',
    )

    await createTask('T1')
    const activeAlias = await harness.err('task_create', { id: 'T01', title: 'alias' })
    expect(activeAlias).toBe(
      'conflict: task "T01" collides with existing task "T1" (same numeric identity)',
    )
    await harness.ok('task_delete', { id: 'T1' })
    const archivedAlias = await harness.err('task_create', { id: 'T01', title: 'alias' })
    expect(archivedAlias).toBe(
      'conflict: task "T01" collides with archived task "T1" (same numeric identity); task ids are never reused',
    )
    const next = asTask(await harness.ok('task_create', { title: 'auto after aliases' }))
    expect(next.id).toBe('T2')

    harness.db
      .prepare('INSERT INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)')
      .run('T07', 'legacy-test', '2026-12-22T00:00:00.000Z')
    const tombstoneAlias = await harness.err('task_create', { id: 'T7', title: 'alias tombstone' })
    expect(tombstoneAlias).toBe(
      'conflict: task "T7" collides with reserved task "T07" (same numeric identity); task ids are never reused',
    )
  })

  it('rejects unknown ids', async () => {
    const text = await harness.err('task_delete', { id: 'ghost' })
    expect(text).toBe('not-found: task "ghost" does not exist')
  })
})

describe('task_set_deps', () => {
  it('replaces the dependency set wholesale', async () => {
    await createTask('T0')
    await createTask('T1')
    await createTask('T2')
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T0', 'T1'] })
    const first = asDetail(await harness.ok('task_get', { id: 'T2' }))
    expect(first.dependsOn).toEqual(['T0', 'T1'])
    expect(first.dependents).toEqual([])
    expect(asDetail(await harness.ok('task_get', { id: 'T0' })).dependents).toEqual(['T2'])
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T1'] })
    const second = asDetail(await harness.ok('task_get', { id: 'T2' }))
    expect(second.dependsOn).toEqual(['T1'])
    expect(asDetail(await harness.ok('task_get', { id: 'T0' })).dependents).toEqual([])
  })

  it('rejects self-references and unknown tasks', async () => {
    await createTask('T0')
    const self = await harness.err('task_set_deps', { id: 'T0', dependsOn: ['T0'] })
    expect(self).toBe('invalid: task "T0" cannot depend on itself')
    const unknownDeps = await harness.err('task_set_deps', { id: 'T0', dependsOn: ['T9'] })
    expect(unknownDeps).toBe('not-found: unknown dependencies for "T0": T9')
  })

  it('rejects cycles with the traversed path', async () => {
    await createTask('T1')
    await createTask('T2')
    await createTask('T3')
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T1'] })
    await harness.ok('task_set_deps', { id: 'T3', dependsOn: ['T2'] })
    const text = await harness.err('task_set_deps', { id: 'T1', dependsOn: ['T3'] })
    expect(text).toBe('dependency-cycle: T3 → T2 → T1')
  })

  it('swallows duplicate edges and rewriting existing edges', async () => {
    await createTask('T0')
    await createTask('T1')
    await createTask('T2')
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T0', 'T0', 'T1'] })
    const detail = asDetail(await harness.ok('task_get', { id: 'T2' }))
    expect(detail.dependsOn).toEqual(['T0', 'T1'])
  })

  it('rolls back dependency replacement when a write fails', async () => {
    await createTask('T0')
    await createTask('T1')
    await createTask('T2')
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T0'] })
    harness.db.exec(
      "CREATE TRIGGER fail_dep BEFORE INSERT ON task_deps WHEN NEW.depends_on = 'T1' BEGIN SELECT RAISE(ABORT, 'injected dependency failure'); END",
    )
    expect(() => harness.store.tasks.setDependencies('T2', ['T0', 'T1'])).toThrow(
      /injected dependency failure/,
    )
    expect(harness.db.isTransaction).toBe(false)
    const detail = asDetail(await harness.ok('task_get', { id: 'T2' }))
    expect(detail.dependsOn).toEqual(['T0'])
  })

  it('rejects nested setDependencies calls inside an active transaction', async () => {
    await createTask('T0')
    await createTask('T1')
    expect(() =>
      withTransaction(harness.db, () => {
        harness.store.tasks.setDependencies('T1', ['T0'])
      }),
    ).toThrow(/nested transaction/i)
    expect(harness.db.isTransaction).toBe(false)
    const detail = asDetail(await harness.ok('task_get', { id: 'T1' }))
    expect(detail.dependsOn).toEqual([])
  })
})
