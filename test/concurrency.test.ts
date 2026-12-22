import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import {
  closeDatabase,
  type DatabaseOpenOptions,
  openDatabase,
  withBusyRetry,
  withTransaction,
} from '../src/db/database.js'
import { MIGRATIONS } from '../src/db/migrations.js'
import { HarnessError } from '../src/errors.js'
import { type Task, type TaskDetail, TasksRepository } from '../src/repositories/tasks.js'
import {
  exportHarness,
  type HarnessDump,
  type ImportResult,
  importHarness,
} from '../src/repositories/transfer.js'
import { createHarnessStore } from '../src/store.js'

const workerUrl = new URL('./helpers/concurrency-worker.mjs', import.meta.url)

type WorkerError = {
  name: string
  message: string
  code?: string
  errcode?: number
}

type WorkerMessage =
  | { type: 'ready' }
  | { type: 'locked' }
  | { type: 'begin-attempt' }
  | {
      type: 'result'
      ok: true
      applied?: number[]
      detail?: TaskDetail
      task?: Task
      imported?: ImportResult
    }
  | { type: 'result'; ok: false; error: WorkerError }

type OpenAction = {
  action: 'open'
  dbPath: string
  options?: Omit<DatabaseOpenOptions, 'afterLock'>
  startGate?: SharedArrayBuffer
  role?: 'first' | 'second'
  releaseGate?: SharedArrayBuffer
}

type SetDepsAction = {
  action: 'set-deps'
  dbPath: string
  id: string
  dependsOn: string[]
  role: 'first' | 'second'
  startGate?: SharedArrayBuffer
  releaseGate?: SharedArrayBuffer
}

type CreateTaskAction = {
  action: 'create-task'
  dbPath: string
  title: string
  id?: string
  role: 'first' | 'second'
  startGate?: SharedArrayBuffer
  releaseGate?: SharedArrayBuffer
}

type ImportAction = {
  action: 'import-harness'
  dbPath: string
  dump: HarnessDump
  options?: { confirmProjectId?: string }
  role: 'first' | 'second'
  startGate?: SharedArrayBuffer
  releaseGate?: SharedArrayBuffer
}

type ExitAction = {
  action: 'exit-without-result'
  startGate?: SharedArrayBuffer
}

type WorkerAction = OpenAction | SetDepsAction | CreateTaskAction | ImportAction | ExitAction

type StartedWorker = {
  waitFor: (type: WorkerMessage['type']) => Promise<WorkerMessage>
  result: () => Promise<Extract<WorkerMessage, { type: 'result' }>>
  dispose: () => Promise<void>
}

function startWorker(data: WorkerAction): StartedWorker {
  const worker = new Worker(workerUrl, {
    execArgv: [],
    workerData: data,
  })
  const queue: WorkerMessage[] = []
  type Waiter = {
    predicate: (message: WorkerMessage) => boolean
    resolve: (message: WorkerMessage) => void
    reject: (error: Error) => void
  }
  const waiters: Waiter[] = []
  let terminalError: Error | null = null
  let resultSeen = false
  let exitCode: number | null = null
  worker.on('message', (raw) => {
    const message = raw as WorkerMessage
    if (message.type === 'result') resultSeen = true
    const index = waiters.findIndex((waiter) => waiter.predicate(message))
    if (index === -1) {
      queue.push(message)
      return
    }
    const [waiter] = waiters.splice(index, 1)
    waiter?.resolve(message)
  })
  const fail = (error: Error): void => {
    terminalError = error
    for (const waiter of waiters.splice(0)) waiter.reject(error)
  }
  worker.on('error', fail)
  worker.on('exit', (code) => {
    exitCode = code
    if (terminalError !== null) return
    if (!resultSeen) {
      fail(new Error(`worker exited with code ${code} without delivering a result`))
      return
    }
    if (waiters.length > 0) {
      fail(new Error(`worker exited with code ${code} before delivering expected messages`))
    }
  })
  const next = (predicate: (message: WorkerMessage) => boolean): Promise<WorkerMessage> => {
    const index = queue.findIndex(predicate)
    if (index !== -1) {
      const message = queue[index]
      if (message !== undefined) {
        queue.splice(index, 1)
        return Promise.resolve(message)
      }
    }
    if (terminalError !== null) return Promise.reject(terminalError)
    if (exitCode !== null) {
      return Promise.reject(
        new Error(`worker exited with code ${exitCode} without delivering expected message`),
      )
    }
    return new Promise((resolve, reject) => waiters.push({ predicate, resolve, reject }))
  }
  return {
    waitFor: (type) => next((message) => message.type === type),
    result: async () => {
      const message = await next((candidate) => candidate.type === 'result')
      if (message.type !== 'result') throw new Error('expected a worker result')
      return message
    },
    dispose: async () => {
      await worker.terminate().catch(() => {})
    },
  }
}

function createGate(): SharedArrayBuffer {
  return new SharedArrayBuffer(4)
}

function releaseGate(buffer: SharedArrayBuffer, waiters = 1): void {
  const view = new Int32Array(buffer)
  Atomics.store(view, 0, 1)
  Atomics.notify(view, 0, waiters)
}

async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-concurrency-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function createSeededV1(dbPath: string): void {
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA foreign_keys = ON')
    db.exec(
      'CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
    )
    for (const statement of MIGRATIONS[0]?.statements ?? []) db.exec(statement)
    db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
      1,
      '2026-11-15T00:00:00.000Z',
    )
    db.prepare(
      'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).run('T1', 'seeded task', 'todo', '', '2026-11-15T00:00:00.000Z', '2026-11-15T00:00:00.000Z')
  } finally {
    db.close()
  }
}

function appliedIds(db: DatabaseSync): number[] {
  return (
    db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as unknown as { id: number }[]
  ).map((row) => row.id)
}

function runOpenWorkers(
  dbPath: string,
): Promise<[WorkerMessage & { type: 'result' }, WorkerMessage & { type: 'result' }]> {
  const startGate = createGate()
  const action = (options?: OpenAction['options']): OpenAction => ({
    action: 'open',
    dbPath,
    options,
    startGate,
  })
  const first = startWorker(action())
  const second = startWorker(action())
  return (async () => {
    try {
      await Promise.all([first.waitFor('ready'), second.waitFor('ready')])
      releaseGate(startGate, 2)
      return await Promise.all([first.result(), second.result()])
    } finally {
      await Promise.all([first.dispose(), second.dispose()])
    }
  })()
}

describe('concurrent migrations and transactions', () => {
  it('applies every migration exactly once when two workers first open a fresh database', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'fresh.db')
      const [first, second] = await runOpenWorkers(dbPath)
      const expected = MIGRATIONS.map((migration) => migration.id)
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(true)
      if (first.ok) expect(first.applied).toEqual(expected)
      if (second.ok) expect(second.applied).toEqual(expected)
      const db = new DatabaseSync(dbPath)
      try {
        expect(appliedIds(db)).toEqual(expected)
        expect(
          (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n,
        ).toBe(expected.length)
      } finally {
        db.close()
      }
    })
  }, 30_000)

  it('applies pending migrations once when two workers upgrade a populated v1 database', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'upgrade.db')
      createSeededV1(dbPath)
      const [first, second] = await runOpenWorkers(dbPath)
      const expected = MIGRATIONS.map((migration) => migration.id)
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(true)
      if (first.ok) expect(first.applied).toEqual(expected)
      if (second.ok) expect(second.applied).toEqual(expected)
      const db = new DatabaseSync(dbPath)
      try {
        expect(appliedIds(db)).toEqual(expected)
        expect((db.prepare('SELECT COUNT(*) AS n FROM tasks').get() as { n: number }).n).toBe(1)
        expect(
          (db.prepare('SELECT title FROM tasks WHERE id = ?').get('T1') as { title: string }).title,
        ).toBe('seeded task')
      } finally {
        db.close()
      }
    })
  }, 30_000)

  it('rejects unknown future schemas without changing journal mode or schema', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'future.db')
      const futureVersion = Math.max(...MIGRATIONS.map((migration) => migration.id)) + 1
      const seed = new DatabaseSync(dbPath)
      try {
        seed.exec('PRAGMA journal_mode = DELETE')
        expect(
          (seed.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode,
        ).toBe('delete')
        seed.exec(
          'CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
        )
        seed
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run(futureVersion, '2026-12-22T00:00:00.000Z')
      } finally {
        seed.close()
      }
      let failure: unknown
      try {
        openDatabase(dbPath)
      } catch (error) {
        failure = error
      }
      expect(failure).toBeInstanceOf(HarnessError)
      expect((failure as HarnessError).code).toBe('invalid')
      expect((failure as Error).message).toMatch(
        new RegExp(`version ${futureVersion} is newer than this server supports`, 'i'),
      )
      expect((failure as Error).message).toMatch(/unknown future schema/i)
      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        expect(appliedIds(db)).toEqual([futureVersion])
        expect(
          (db.prepare('PRAGMA journal_mode').get() as { journal_mode: string }).journal_mode,
        ).toBe('delete')
        const tables = (
          db
            .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
            .all() as unknown as { name: string }[]
        ).map((row) => row.name)
        expect(tables).toEqual(['schema_migrations'])
      } finally {
        db.close()
      }
    })
  })

  it('rechecks pending migrations inside the write lock with a lock-step hook', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'lockstep.db')
      const startFirst = createGate()
      const startSecond = createGate()
      const releaseFirst = createGate()
      const firstAction: OpenAction = {
        action: 'open',
        dbPath,
        startGate: startFirst,
        role: 'first',
        releaseGate: releaseFirst,
      }
      const secondAction: OpenAction = {
        action: 'open',
        dbPath,
        startGate: startSecond,
        role: 'second',
      }
      const first = startWorker(firstAction)
      const second = startWorker(secondAction)
      try {
        await Promise.all([first.waitFor('ready'), second.waitFor('ready')])
        releaseGate(startFirst)
        await first.waitFor('locked')
        releaseGate(startSecond)
        await second.waitFor('begin-attempt')
        releaseGate(releaseFirst)
        const [firstResult, secondResult] = await Promise.all([first.result(), second.result()])
        const expected = MIGRATIONS.map((migration) => migration.id)
        expect(firstResult.ok).toBe(true)
        expect(secondResult.ok).toBe(true)
        if (firstResult.ok) expect(firstResult.applied).toEqual(expected)
        if (secondResult.ok) expect(secondResult.applied).toEqual(expected)
      } finally {
        await Promise.all([first.dispose(), second.dispose()])
      }
      const db = new DatabaseSync(dbPath)
      try {
        expect(appliedIds(db)).toEqual(MIGRATIONS.map((migration) => migration.id))
        expect(
          (db.prepare('SELECT COUNT(*) AS n FROM schema_migrations').get() as { n: number }).n,
        ).toBe(MIGRATIONS.length)
      } finally {
        db.close()
      }
    })
  }, 30_000)

  it('keeps opposing dependency edges acyclic under a lock-step two-worker race', async () => {
    await withTempDir(async (dir) => {
      for (let iteration = 0; iteration < 2; iteration += 1) {
        const dbPath = path.join(dir, `edges-${iteration}.db`)
        const setup = openDatabase(dbPath)
        try {
          const repository = new TasksRepository(setup)
          repository.create({ id: 'T1', title: 'one' })
          repository.create({ id: 'T2', title: 'two' })
        } finally {
          closeDatabase(setup)
        }
        const firstId = iteration === 0 ? 'T1' : 'T2'
        const secondId = iteration === 0 ? 'T2' : 'T1'
        const startFirst = createGate()
        const startSecond = createGate()
        const releaseFirst = createGate()
        const firstAction: SetDepsAction = {
          action: 'set-deps',
          dbPath,
          id: firstId,
          dependsOn: [secondId],
          role: 'first',
          startGate: startFirst,
          releaseGate: releaseFirst,
        }
        const secondAction: SetDepsAction = {
          action: 'set-deps',
          dbPath,
          id: secondId,
          dependsOn: [firstId],
          role: 'second',
          startGate: startSecond,
        }
        const first = startWorker(firstAction)
        const second = startWorker(secondAction)
        try {
          await Promise.all([first.waitFor('ready'), second.waitFor('ready')])
          releaseGate(startFirst)
          await first.waitFor('locked')
          releaseGate(startSecond)
          await second.waitFor('begin-attempt')
          releaseGate(releaseFirst)
          const [firstResult, secondResult] = await Promise.all([first.result(), second.result()])
          expect(firstResult.ok).toBe(true)
          expect(secondResult.ok).toBe(false)
          if (secondResult.ok === false) {
            expect(secondResult.error.code).toBe('dependency-cycle')
            expect(secondResult.error.message).toBe(`${firstId} → ${secondId}`)
          }
        } finally {
          await Promise.all([first.dispose(), second.dispose()])
        }
        const db = openDatabase(dbPath)
        try {
          const edges = db
            .prepare('SELECT task_id, depends_on FROM task_deps ORDER BY task_id, depends_on')
            .all() as unknown as { task_id: string; depends_on: string }[]
          expect(edges).toEqual([{ task_id: firstId, depends_on: secondId }])
        } finally {
          closeDatabase(db)
        }
      }
    })
  }, 30_000)

  it('allocates distinct durable auto task ids under two competing writers', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'alloc.db')
      const setup = openDatabase(dbPath)
      closeDatabase(setup)
      const startFirst = createGate()
      const startSecond = createGate()
      const releaseFirst = createGate()
      const first = startWorker({
        action: 'create-task',
        dbPath,
        title: 'first writer',
        role: 'first',
        startGate: startFirst,
        releaseGate: releaseFirst,
      })
      const second = startWorker({
        action: 'create-task',
        dbPath,
        title: 'second writer',
        role: 'second',
        startGate: startSecond,
      })
      try {
        await Promise.all([first.waitFor('ready'), second.waitFor('ready')])
        releaseGate(startFirst)
        await first.waitFor('locked')
        releaseGate(startSecond)
        await second.waitFor('begin-attempt')
        releaseGate(releaseFirst)
        const [firstResult, secondResult] = await Promise.all([first.result(), second.result()])
        expect(firstResult.ok).toBe(true)
        expect(secondResult.ok).toBe(true)
        if (firstResult.ok) expect(firstResult.task?.id).toBe('T0')
        if (secondResult.ok) expect(secondResult.task?.id).toBe('T1')
      } finally {
        await Promise.all([first.dispose(), second.dispose()])
      }
      const db = openDatabase(dbPath)
      try {
        const ids = (
          db.prepare('SELECT id FROM tasks ORDER BY id').all() as unknown as { id: string }[]
        ).map((row) => row.id)
        expect(ids).toEqual(['T0', 'T1'])
        expect(db.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get()).toEqual({
          last_number: 1,
        })
        const tombstones = (
          db.prepare('SELECT id FROM task_tombstones ORDER BY id').all() as unknown as {
            id: string
          }[]
        ).map((row) => row.id)
        expect(tombstones).toEqual(['T0', 'T1'])
      } finally {
        closeDatabase(db)
      }
    })
  }, 30_000)

  it('serializes project identity and emptiness checks with the import write lock', async () => {
    await withTempDir(async (dir) => {
      const makeSource = async (name: string, title: string): Promise<HarnessDump> => {
        const sourcePath = path.join(dir, name)
        const db = openDatabase(sourcePath)
        try {
          createHarnessStore(db).tasks.create({ title })
          return exportHarness(db)
        } finally {
          closeDatabase(db)
        }
      }
      const sourceA = await makeSource('source-a.db', 'project A')
      const sourceB = await makeSource('source-b.db', 'project B')
      const targetPath = path.join(dir, 'target.db')
      closeDatabase(openDatabase(targetPath))
      const startFirst = createGate()
      const startSecond = createGate()
      const releaseFirst = createGate()
      const first = startWorker({
        action: 'import-harness',
        dbPath: targetPath,
        dump: sourceA,
        role: 'first',
        startGate: startFirst,
        releaseGate: releaseFirst,
      })
      const second = startWorker({
        action: 'import-harness',
        dbPath: targetPath,
        dump: sourceB,
        role: 'second',
        startGate: startSecond,
      })
      try {
        await Promise.all([first.waitFor('ready'), second.waitFor('ready')])
        releaseGate(startFirst)
        await first.waitFor('locked')
        releaseGate(startSecond)
        await second.waitFor('begin-attempt')
        releaseGate(releaseFirst)
        const [firstResult, secondResult] = await Promise.all([first.result(), second.result()])
        expect(firstResult.ok).toBe(true)
        expect(secondResult.ok).toBe(false)
        if (secondResult.ok === false) {
          expect(secondResult.error.code).toBe('conflict')
          expect(secondResult.error.message).toContain('project identity mismatch')
          expect(secondResult.error.message).toContain(sourceA.project.id)
          expect(secondResult.error.message).toContain(sourceB.project.id)
        }
      } finally {
        await Promise.all([first.dispose(), second.dispose()])
      }
      const target = openDatabase(targetPath)
      try {
        const restored = exportHarness(target)
        expect(restored.project.id).toBe(sourceA.project.id)
        expect(restored.tasks.map((row) => row.title)).toEqual(['project A'])
      } finally {
        closeDatabase(target)
      }
    })
  }, 30_000)

  it('exports every table from one consistent read snapshot while another connection writes', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'snapshot.db')
      const db = openDatabase(dbPath)
      try {
        const store = createHarnessStore(db)
        store.tasks.create({ id: 'T1', title: 'before export' })
        let injected = false
        const injectWrite = (): void => {
          if (injected) return
          injected = true
          const writer = new DatabaseSync(dbPath)
          try {
            writer.exec('PRAGMA busy_timeout = 5000')
            writer.exec('PRAGMA foreign_keys = ON')
            writer
              .prepare(
                `INSERT INTO tasks (id, title, status, blocked_reason, spec, created_at, updated_at, archived_at)
                 VALUES (?, ?, 'todo', NULL, '', ?, ?, NULL)`,
              )
              .run('T2', 'concurrent write', '2026-12-22T00:00:00.000Z', '2026-12-22T00:00:00.000Z')
            writer
              .prepare(
                `INSERT INTO facts
                  (ref, kind, title, body, origin, confidence, task_id, supersedes, valid_from, valid_to, created_at)
                 VALUES (?, 'note', ?, ?, 'agent', 1, NULL, NULL, NULL, NULL, ?)`,
              )
              .run('F1', 'concurrent fact', 'written during export', '2026-12-22T00:00:00.000Z')
          } finally {
            writer.close()
          }
        }
        const wrapper = {
          get isTransaction() {
            return db.isTransaction
          },
          exec(sql: string) {
            db.exec(sql)
          },
          prepare(sql: string) {
            const statement = db.prepare(sql)
            return {
              all: () => {
                const rows = statement.all()
                if (/FROM tasks\b/.test(sql)) injectWrite()
                return rows
              },
              get: () => {
                const row = statement.get()
                if (/FROM tasks\b/.test(sql)) injectWrite()
                return row
              },
            }
          },
        } as unknown as DatabaseSync
        const snapshot = exportHarness(wrapper)
        expect(injected).toBe(true)
        expect(snapshot.tasks.map((row) => row.id)).toEqual(['T1'])
        expect(snapshot.facts).toEqual([])
        expect(snapshot.task_tombstones.map((row) => row.id)).toEqual(['T1'])
        const current = exportHarness(db)
        expect(current.tasks.map((row) => row.id)).toEqual(['T1', 'T2'])
        expect(current.facts.map((row) => row.ref)).toEqual(['F1'])
      } finally {
        closeDatabase(db)
      }
    })
  }, 30_000)

  it('revalidates merge conflicts inside BEGIN IMMEDIATE against a competing writer', async () => {
    await withTempDir(async (dir) => {
      const targetPath = path.join(dir, 'target.db')
      const sourcePath = path.join(dir, 'source.db')
      const target = openDatabase(targetPath)
      let base: HarnessDump
      try {
        createHarnessStore(target).tasks.create({ id: 'T1', title: 'shared root' })
        base = exportHarness(target)
      } finally {
        closeDatabase(target)
      }
      const source = openDatabase(sourcePath)
      let incoming: HarnessDump
      try {
        importHarness(source, base, 'replace')
        createHarnessStore(source).facts.append({
          kind: 'note',
          title: 'incoming fact',
          body: 'from the compatible source branch',
        })
        incoming = exportHarness(source)
      } finally {
        closeDatabase(source)
      }
      const db = openDatabase(targetPath)
      try {
        let competitorInserted = false
        const wrapper = {
          get isTransaction() {
            return db.isTransaction
          },
          exec(sql: string) {
            if (!competitorInserted && sql === 'BEGIN IMMEDIATE') {
              competitorInserted = true
              const competitor = new DatabaseSync(targetPath)
              try {
                competitor.exec('PRAGMA busy_timeout = 5000')
                competitor.exec('PRAGMA foreign_keys = ON')
                competitor
                  .prepare(
                    `INSERT INTO facts
                      (ref, kind, title, body, origin, confidence, task_id, supersedes, valid_from, valid_to, created_at)
                     VALUES (?, 'note', ?, ?, 'agent', 1, NULL, NULL, NULL, NULL, ?)`,
                  )
                  .run(
                    'F1',
                    'competing fact',
                    'committed before the merge lock',
                    '2026-12-22T00:00:00.000Z',
                  )
              } finally {
                competitor.close()
              }
            }
            db.exec(sql)
          },
          prepare(sql: string) {
            return db.prepare(sql)
          },
        } as unknown as DatabaseSync
        let failure: unknown
        try {
          importHarness(wrapper, incoming, 'merge')
        } catch (error) {
          failure = error
        }
        expect(competitorInserted).toBe(true)
        expect(failure).toBeInstanceOf(HarnessError)
        expect((failure as HarnessError).code).toBe('conflict')
        expect((failure as Error).message).toContain('divergent facts row')
        expect((failure as Error).message).toContain('No changes were written')
      } finally {
        closeDatabase(db)
      }
      const reopened = openDatabase(targetPath)
      try {
        const restored = exportHarness(reopened)
        expect(restored.tasks.map((row) => row.id)).toEqual(['T1'])
        expect(restored.facts).toHaveLength(1)
        expect(restored.facts[0]?.title).toBe('competing fact')
      } finally {
        closeDatabase(reopened)
      }
    })
  }, 30_000)

  it('fails with a bounded actionable error when a writer holds the lock persistently', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'busy.db')
      const holder = openDatabase(dbPath)
      try {
        holder.exec('BEGIN IMMEDIATE')
        holder
          .prepare('INSERT INTO session_log (date, session, outcome) VALUES (?, ?, ?)')
          .run('2026-12-22', 'holder', 'locking writer')
        const worker = startWorker({
          action: 'open',
          dbPath,
          options: { busyTimeoutMs: 0, attempts: 3, delayMs: 1 },
        })
        try {
          await worker.waitFor('ready')
          const result = await worker.result()
          expect(result.ok).toBe(false)
          if (result.ok === false) {
            expect(result.error.code).toBe('conflict')
            expect(result.error.message).toContain('database is busy after 3 attempts')
            expect(result.error.message).toMatch(/retry/i)
            expect(result.error.message).not.toBe('database is locked')
          }
        } finally {
          await worker.dispose()
        }
      } finally {
        if (holder.isTransaction) holder.exec('ROLLBACK')
        closeDatabase(holder)
      }
      const reopened = openDatabase(dbPath)
      closeDatabase(reopened)
    })
  }, 30_000)

  it('retries busy failures a bounded number of times before succeeding', () => {
    let calls = 0
    const value = withBusyRetry(
      () => {
        calls += 1
        if (calls < 3) {
          throw Object.assign(new Error('database is locked'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 5,
          })
        }
        return 'ok'
      },
      { attempts: 5, delayMs: 0 },
    )
    expect(value).toBe('ok')
    expect(calls).toBe(3)
    let failures = 0
    expect(() =>
      withBusyRetry(
        () => {
          failures += 1
          throw Object.assign(new Error('database is locked'), {
            code: 'ERR_SQLITE_ERROR',
            errcode: 5,
          })
        },
        { attempts: 2, delayMs: 0 },
      ),
    ).toThrow(/database is busy after 2 attempts.*retry/i)
    expect(failures).toBe(2)
  })

  it('preserves validation and non-busy SQLite errors without retry or conflict wrapping', () => {
    let validationCalls = 0
    expect(() =>
      withBusyRetry(
        () => {
          validationCalls += 1
          throw new HarnessError('not-found', 'decision "SQLITE_BUSY" does not exist')
        },
        { attempts: 5, delayMs: 0 },
      ),
    ).toThrow(HarnessError)
    expect(validationCalls).toBe(1)
    let sqliteCalls = 0
    const sqliteError = Object.assign(new Error('no such column: sqlite_busy'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 1,
      errstr: 'SQL logic error',
    })
    let caught: unknown
    try {
      withBusyRetry(
        () => {
          sqliteCalls += 1
          throw sqliteError
        },
        { attempts: 5, delayMs: 0 },
      )
    } catch (error) {
      caught = error
    }
    expect(caught).toBe(sqliteError)
    expect(sqliteCalls).toBe(1)
    let transactionCalls = 0
    expect(() =>
      withTransaction(
        new DatabaseSync(':memory:'),
        () => {
          transactionCalls += 1
          throw new HarnessError('invalid', 'rejected input SQLITE_BUSY')
        },
        { attempts: 5, delayMs: 0 },
      ),
    ).toThrow(/rejected input SQLITE_BUSY/)
    expect(transactionCalls).toBe(1)
  })

  it('rejects worker waiters when a worker exits without delivering a result', async () => {
    const startGate = createGate()
    const worker = startWorker({ action: 'exit-without-result', startGate })
    try {
      await worker.waitFor('ready')
      releaseGate(startGate)
      await expect(worker.result()).rejects.toThrow(/without delivering a result/i)
    } finally {
      await worker.dispose()
    }
  })
})
