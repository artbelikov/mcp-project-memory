import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker } from 'node:worker_threads'
import { describe, expect, it } from 'vitest'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { createHarnessStore } from '../src/store.js'
import { createTestHarness } from './support.js'

const workerUrl = new URL('./helpers/concurrency-worker.mjs', import.meta.url)
const claimAndDiePath = fileURLToPath(new URL('./helpers/claim-and-die.mjs', import.meta.url))

type WorkerResult = {
  type: 'result'
  ok: boolean
  error?: { name: string; message: string; code?: string; errcode?: number }
  claim?: Record<string, unknown>
  handoff?: Record<string, unknown>
  [key: string]: unknown
}

type WorkerMessage =
  | { type: 'ready' }
  | { type: 'locked' }
  | { type: 'begin-attempt' }
  | WorkerResult

type ClaimAction = {
  action: 'claim'
  dbPath: string
  taskId: string
  owner?: string
  ttlMs?: number
  clockBuffer?: SharedArrayBuffer
  role?: 'first' | 'second'
  startGate?: SharedArrayBuffer
  releaseGate?: SharedArrayBuffer
  exitWithoutResult?: boolean
}

type HandoffAction = {
  action: 'handoff-write'
  dbPath: string
  mode: 'set' | 'append'
  name: string
  value: string
  options?: Record<string, unknown>
  clockBuffer?: SharedArrayBuffer
  role?: 'first' | 'second'
  startGate?: SharedArrayBuffer
  releaseGate?: SharedArrayBuffer
}

type WorkerAction = ClaimAction | HandoffAction

function startWorker(data: WorkerAction) {
  const worker = new Worker(workerUrl, { execArgv: [], workerData: data })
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
    if (waiters.length > 0) fail(new Error(`worker exited with code ${code} early`))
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
    if (exitCode !== null) return Promise.reject(new Error(`worker exited with code ${exitCode}`))
    return new Promise((resolve, reject) => waiters.push({ predicate, resolve, reject }))
  }
  return {
    waitFor: (type: WorkerMessage['type']) => next((message) => message.type === type),
    result: async (): Promise<WorkerResult> => {
      const message = await next((candidate) => candidate.type === 'result')
      if (message.type !== 'result') throw new Error('expected result')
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
  const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-claims-'))
  try {
    return await run(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

function seedTask(dbPath: string, id = 'T0'): void {
  const db = openDatabase(dbPath)
  try {
    const store = createHarnessStore(db, { reviewGate: 'off', readinessGate: 'off' })
    store.tasks.create({
      id,
      title: 'claim fixture',
      spec: 'Goal: exercise claims\nAC: the behavior is observable',
    })
  } finally {
    closeDatabase(db)
  }
}

async function runLockedRace<A extends WorkerAction>(
  firstAction: A,
  secondAction: A,
): Promise<[WorkerResult, WorkerResult]> {
  const startFirst = createGate()
  const startSecond = createGate()
  const releaseFirst = createGate()
  const first = startWorker({
    ...firstAction,
    role: 'first',
    startGate: startFirst,
    releaseGate: releaseFirst,
  })
  const second = startWorker({
    ...secondAction,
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
    return await Promise.all([first.result(), second.result()])
  } finally {
    await Promise.all([first.dispose(), second.dispose()])
  }
}

function runAbruptClaimProcess(
  dbPath: string,
  clockIso: string,
  owner: string,
  ttlMs = 1000,
): Promise<{ code: number | null; signal: NodeJS.Signals | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      [claimAndDiePath, dbPath, clockIso, owner, String(ttlMs)],
      { cwd: fileURLToPath(new URL('..', import.meta.url)), stdio: ['ignore', 'pipe', 'pipe'] },
    )
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
    })
    child.stderr?.on('data', (chunk: Buffer | string) => {
      stderr += chunk.toString()
    })
    child.on('error', reject)
    child.on('close', (code, signal) => resolve({ code, signal, stdout, stderr }))
  })
}

function drivenClock(startIso: string) {
  let current = new Date(startIso).getTime()
  return {
    clock: () => new Date(current),
    advance(ms: number) {
      current += ms
    },
  }
}

describe('T33 task claims and leases', () => {
  it('claims only dependency-ready tasks and guards task, readiness, review, session and handoff paths', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    const harness = await createTestHarness({
      clock: driven.clock,
      reviewGate: 'enforce',
      readinessGate: 'enforce',
    })
    try {
      await harness.ok('task_create', {
        id: 'T0',
        title: 'root work',
        spec: 'Goal: root\nAC: the root behavior is observable',
      })
      await harness.ok('task_create', {
        id: 'T1',
        title: 'dependent work',
        spec: 'Goal: dependent\nAC: the dependent behavior is observable',
      })
      await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })

      expect(await harness.err('task_claim', { taskId: 'T1', owner: 'agent-b' })).toContain(
        'not dependency-ready',
      )
      const claimed = (await harness.ok('task_claim', {
        taskId: 'T0',
        owner: 'agent-a',
        ttlMs: 60_000,
      })) as { token: string; owner: string; state: string; expiresAt: string }
      expect(claimed.owner).toBe('agent-a')
      expect(claimed.state).toBe('active')
      expect(claimed.token.length).toBeGreaterThan(10)
      expect(await harness.err('task_claim', { taskId: 'T0', owner: 'agent-b' })).toContain(
        'already claimed',
      )

      const token = claimed.token
      expect(
        await harness.err('criteria_set', {
          taskId: 'T0',
          criteria: [{ ref: 'AC1', text: 'root behavior' }],
        }),
      ).toContain('claimed by owner')
      await harness.ok('criteria_set', {
        taskId: 'T0',
        claimToken: token,
        criteria: [{ ref: 'AC1', text: 'root behavior' }],
      })

      const drill = {
        taskId: 'T0',
        goal: 'root',
        criteria: ['AC1'],
        serves: ['T0'],
        outOfScope: ['none'],
        commands: ['pnpm test'],
      }
      expect(await harness.err('readiness_set', drill)).toContain('claimed by owner')
      await harness.ok('readiness_set', { ...drill, claimToken: token })

      expect(
        await harness.err('task_update', {
          id: 'T0',
          status: 'in-progress',
          claimToken: 'wrong-token',
        }),
      ).toContain('stale or does not match')
      expect(await harness.err('task_update', { id: 'T0', status: 'in-progress' })).toContain(
        'claimed by owner',
      )
      await harness.ok('task_update', { id: 'T0', status: 'in-progress', claimToken: token })

      expect(await harness.err('session_start', { sessionId: 'sess-a', taskId: 'T0' })).toContain(
        'claimed by owner',
      )
      await harness.ok('session_start', {
        sessionId: 'sess-a',
        taskId: 'T0',
        claimToken: token,
      })
      expect(
        await harness.err('session_checkpoint', { sessionId: 'sess-a', progress: 'no token' }),
      ).toContain('claimed by owner')
      await harness.ok('session_checkpoint', {
        sessionId: 'sess-a',
        progress: 'owned progress',
        claimToken: token,
      })

      expect(
        await harness.err('handoff_set', {
          name: 'next-up',
          body: 'task scoped',
          scope: 'task',
          taskId: 'T0',
        }),
      ).toContain('claimed by owner')
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'task scoped',
        scope: 'task',
        taskId: 'T0',
        claimToken: token,
      })

      const review = (await harness.ok('review_start', {
        taskId: 'T0',
        risk: 'low',
        headSha: 'head-1',
        oracle: 'AC1: root behavior',
        reviewer: 'finder-1',
        freshContext: true,
        changedPaths: ['src/root.ts'],
        linesChanged: 5,
        riskJustification: 'scoped low-risk fixture',
        claimToken: token,
      })) as { ref: string }
      expect(
        await harness.err('review_close', {
          ref: review.ref,
          verdict: 'exempt',
          summary: 'no executable change',
        }),
      ).toContain('claimed by owner')
      expect(
        await harness.err('review_check', {
          ref: review.ref,
          checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
        }),
      ).toContain('claimed by owner')
      await harness.ok('review_check', {
        ref: review.ref,
        claimToken: token,
        checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
      })

      expect(
        await harness.err('session_log_add', {
          session: 'sess-a',
          outcome: 'unowned log',
          taskId: 'T0',
        }),
      ).toContain('claimed by owner')
      await harness.ok('session_log_add', {
        session: 'sess-a',
        outcome: 'owned log',
        taskId: 'T0',
        claimToken: token,
      })

      expect(
        await harness.err('session_close', {
          sessionId: 'sess-a',
          idempotencyKey: 'close-a',
          outcome: 'unowned close',
        }),
      ).toContain('claimed by owner')
      await harness.ok('session_close', {
        sessionId: 'sess-a',
        idempotencyKey: 'close-a',
        outcome: 'owned close',
        claimToken: token,
      })

      await harness.ok('task_create', {
        id: 'T2',
        title: 'legacy unclaimed',
        spec: 'Goal: legacy\nAC: legacy stays usable',
      })
      await harness.ok('task_update', { id: 'T2', title: 'legacy unclaimed edit' })
      await harness.ok('session_start', { sessionId: 'sess-legacy', taskId: 'T2' })
      await harness.ok('session_resume', { sessionId: 'sess-legacy' })
      expect(harness.store.claims.summary('T2')).toBeNull()
    } finally {
      await harness.dispose()
    }
  })

  it('renews, expires, quarantines, reclaims and rejects stale tokens on the injected clock', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    const harness = await createTestHarness({ clock: driven.clock, reviewGate: 'off' })
    try {
      await harness.ok('task_create', { id: 'T0', title: 'lease fixture', spec: 'AC: lease works' })
      const claim = (await harness.ok('task_claim', {
        taskId: 'T0',
        owner: 'agent-a',
        ttlMs: 1_000,
      })) as { token: string; expiresAt: string }
      expect(claim.expiresAt).toBe('2026-12-22T00:00:01.000Z')

      driven.advance(500)
      const renewed = (await harness.ok('task_renew', {
        taskId: 'T0',
        claimToken: claim.token,
        ttlMs: 2_000,
      })) as { expiresAt: string; renewedAt: string }
      expect(renewed.expiresAt).toBe('2026-12-22T00:00:02.500Z')
      expect(await harness.err('task_renew', { taskId: 'T0', claimToken: 'stale' })).toContain(
        'stale or does not match',
      )

      driven.advance(2_000)
      expect(
        await harness.err('task_update', {
          id: 'T0',
          status: 'in-progress',
          claimToken: claim.token,
        }),
      ).toContain('expired')
      expect(await harness.err('task_update', { id: 'T0', status: 'in-progress' })).toContain(
        'expired',
      )
      expect(await harness.err('task_claim', { taskId: 'T0', owner: 'agent-b' })).toContain(
        'task_reclaim',
      )
      expect(await harness.err('task_renew', { taskId: 'T0', claimToken: claim.token })).toContain(
        'expired',
      )
      const reclaimed = (await harness.ok('task_reclaim', {
        taskId: 'T0',
        owner: 'agent-b',
        ttlMs: 5_000,
      })) as { token: string; owner: string }
      expect(reclaimed.owner).toBe('agent-b')
      expect(reclaimed.token).not.toBe(claim.token)
      expect(
        await harness.err('task_update', {
          id: 'T0',
          status: 'in-progress',
          claimToken: claim.token,
        }),
      ).toContain('stale or does not match')
      await harness.ok('task_update', {
        id: 'T0',
        title: 'owned update',
        claimToken: reclaimed.token,
      })

      expect(await harness.err('task_release', { taskId: 'T0', claimToken: 'stale' })).toContain(
        'stale or does not match',
      )
      await harness.ok('task_release', { taskId: 'T0', claimToken: reclaimed.token })
      expect(
        await harness.err('task_update', {
          id: 'T0',
          title: 'released task stays unclaimed',
          claimToken: reclaimed.token,
        }),
      ).toContain('not active')
      await harness.ok('task_update', { id: 'T0', title: 'unclaimed legacy write' })
      const fresh = (await harness.ok('task_claim', {
        taskId: 'T0',
        owner: 'agent-c',
        ttlMs: 5_000,
      })) as { token: string }
      expect(fresh.token).not.toBe(reclaimed.token)

      await harness.ok('task_create', { id: 'T1', title: 'archive claim', spec: 'AC: archive' })
      const archClaim = (await harness.ok('task_claim', {
        taskId: 'T1',
        owner: 'agent-a',
        ttlMs: 5_000,
      })) as { token: string }
      const archived = (await harness.ok('task_delete', {
        id: 'T1',
        claimToken: archClaim.token,
      })) as { handoffSectionsRemoved: number }
      expect(archived.handoffSectionsRemoved).toBe(0)
      expect(harness.store.claims.summary('T1')?.state).toBe('invalidated')
      expect(
        await harness.err('task_update', {
          id: 'T1',
          title: 'after archive',
          claimToken: archClaim.token,
        }),
      ).toContain('archived')
    } finally {
      await harness.dispose()
    }
  })

  it('invalidates active claims on restore/import and requeues tasks', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    const source = await createTestHarness({ clock: driven.clock, reviewGate: 'off' })
    const target = await createTestHarness({ clock: driven.clock, reviewGate: 'off' })
    try {
      await source.ok('task_create', { id: 'T0', title: 'import fixture', spec: 'AC: restore' })
      const claim = (await source.ok('task_claim', {
        taskId: 'T0',
        owner: 'source-agent',
        ttlMs: 60_000,
      })) as { token: string }
      const dump = await source.ok('harness_export')
      await target.ok('harness_import', { data: dump, mode: 'replace' })
      const restored = target.store.claims.get('T0')
      expect(restored?.state).toBe('invalidated')
      expect(restored?.invalidatedReason).toBe('restored')
      expect(
        await target.err('task_update', {
          id: 'T0',
          status: 'in-progress',
          claimToken: claim.token,
        }),
      ).toContain('stale or not active')
      const fresh = (await target.ok('task_claim', {
        taskId: 'T0',
        owner: 'target-agent',
        ttlMs: 60_000,
      })) as { state: string; owner: string }
      expect(fresh.state).toBe('active')
      expect(fresh.owner).toBe('target-agent')
    } finally {
      await Promise.all([source.dispose(), target.dispose()])
    }
  })
})

describe('T34 scoped handoff revisions and atomic session close', () => {
  it('merges global/project/worktree/task precedence, rejects unsafe labels, preserves global and tracks revisions', async () => {
    const harness = await createTestHarness()
    try {
      await harness.ok('task_create', { id: 'T0', title: 'handoff task', spec: 'AC: handoff' })
      await harness.ok('handoff_set', { name: 'next-up', body: 'global next' })
      await harness.ok('handoff_set', { name: 'last-completed', body: 'global done' })
      const project = (await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'project next',
        scope: 'project',
        expectedRevision: 0,
      })) as { sections: { name: string; revision: number }[] }
      expect(project.sections.find((section) => section.name === 'next-up')?.revision).toBe(1)
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'worktree next',
        scope: 'worktree',
        worktree: 'ws/one',
      })
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'task next',
        scope: 'task',
        taskId: 'T0',
        expectedRevision: 0,
      })

      const global = (await harness.ok('handoff_get', {})) as {
        sections: { name: string; body: string; scope: string }[]
        scope?: unknown
      }
      expect(global.scope).toBeUndefined()
      expect(global.sections.map((section) => [section.name, section.body])).toEqual([
        ['next-up', 'global next'],
        ['last-completed', 'global done'],
      ])
      const worktree = (await harness.ok('handoff_get', {
        scope: 'worktree',
        worktree: 'ws/one',
      })) as { sections: { name: string; body: string; scope: string }[] }
      expect(worktree.sections.find((section) => section.name === 'next-up')?.body).toBe(
        'worktree next',
      )
      const task = (await harness.ok('handoff_get', {
        scope: 'task',
        taskId: 'T0',
        worktree: 'ws/one',
      })) as { sections: { name: string; body: string; scope: string }[] }
      expect(task.sections.find((section) => section.name === 'next-up')?.body).toBe('task next')
      expect(task.sections.find((section) => section.name === 'last-completed')?.body).toBe(
        'global done',
      )

      for (const bad of ['/abs/path', 'C:\\worktree', '../escape', 'file://ws']) {
        expect(
          await harness.err('handoff_set', {
            name: 'next-up',
            body: 'bad',
            scope: 'worktree',
            worktree: bad,
          }),
        ).toContain('safe relative')
      }
      expect(
        await harness.err('handoff_set', {
          name: 'next-up',
          body: 'x',
          scope: 'task',
          taskId: 'T9',
        }),
      ).toContain('does not exist')

      const updated = (await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'global next v2',
        expectedRevision: 1,
      })) as { sections: { name: string; revision: number; body: string }[] }
      expect(updated.sections.find((section) => section.name === 'next-up')).toMatchObject({
        body: 'global next v2',
        revision: 2,
      })
      const stale = await harness.err('handoff_set', {
        name: 'next-up',
        body: 'stale overwrite',
        expectedRevision: 1,
      })
      expect(stale).toContain('revision 2')
      expect(stale).toContain('expectedRevision: 2')

      const appended = (await harness.ok('handoff_append', {
        name: 'next-up',
        text: 'appended line',
        expectedRevision: 2,
      })) as { sections: { name: string; revision: number; body: string }[] }
      expect(appended.sections.find((section) => section.name === 'next-up')).toMatchObject({
        body: 'global next v2\nappended line',
        revision: 3,
      })
      expect(
        await harness.err('handoff_append', {
          name: 'next-up',
          text: 'lost append',
          expectedRevision: 2,
        }),
      ).toContain('revision 3')
      await harness.ok('handoff_set', { name: 'next-up', body: '', expectedRevision: 3 })
      const afterDelete = (await harness.ok('handoff_get', {})) as {
        sections: { name: string }[]
      }
      expect(afterDelete.sections.map((section) => section.name)).toEqual(['last-completed'])
      expect(
        await harness.err('handoff_set', { name: 'next-up', body: 'revive', expectedRevision: 3 }),
      ).toContain('revision 4')
      await harness.ok('handoff_set', { name: 'next-up', body: 'revived', expectedRevision: 4 })
    } finally {
      await harness.dispose()
    }
  })

  it('rolls back stale session_close log/transition and retires task scope on archive', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    const harness = await createTestHarness({ clock: driven.clock, reviewGate: 'off' })
    try {
      await harness.ok('task_create', {
        id: 'T0',
        title: 'scoped close',
        spec: 'Goal: close\nAC: close is atomic',
      })
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'initial task next',
        scope: 'task',
        taskId: 'T0',
        expectedRevision: 0,
      })
      await harness.ok('handoff_set', { name: 'last-completed', body: 'global preserved' })
      await harness.ok('session_start', { sessionId: 'sess-close', taskId: 'T0' })
      const conflict = await harness.err('session_close', {
        sessionId: 'sess-close',
        idempotencyKey: 'close-1',
        outcome: 'must roll back',
        handoffChanges: [
          {
            name: 'next-up',
            body: 'stale scoped write',
            scope: 'task',
            taskId: 'T0',
            expectedRevision: 0,
          },
        ],
        taskTransition: { status: 'in-progress' },
      })
      expect(conflict).toContain('revision 1')
      const session = (await harness.ok('session_get', { sessionId: 'sess-close' })) as {
        state: string
      }
      expect(session.state).toBe('active')
      const claimedTask = (await harness.ok('task_get', { id: 'T0' })) as {
        task: { status: string }
      }
      expect(claimedTask.task.status).toBe('todo')
      const logs = harness.db
        .prepare("SELECT COUNT(*) AS n FROM session_log WHERE outcome = 'must roll back'")
        .get() as { n: number }
      expect(logs.n).toBe(0)
      const handoff = (await harness.ok('handoff_get', {
        scope: 'task',
        taskId: 'T0',
      })) as { sections: { name: string; body: string; revision: number }[] }
      expect(handoff.sections.find((section) => section.name === 'next-up')).toMatchObject({
        body: 'initial task next',
        revision: 1,
      })

      const closed = (await harness.ok('session_close', {
        sessionId: 'sess-close',
        idempotencyKey: 'close-1',
        outcome: 'atomic close',
        handoffChanges: [
          {
            name: 'next-up',
            body: 'fresh scoped write',
            scope: 'task',
            taskId: 'T0',
            expectedRevision: 1,
          },
        ],
        taskTransition: { status: 'in-progress' },
      })) as { session: { state: string }; task: { status: string } | null }
      expect(closed.session.state).toBe('closed')
      expect(closed.task?.status).toBe('in-progress')

      const archived = (await harness.ok('task_delete', { id: 'T0' })) as {
        handoffSectionsRemoved: number
      }
      expect(archived.handoffSectionsRemoved).toBe(1)
      expect(
        await harness.err('handoff_set', {
          name: 'next-up',
          body: 'after archive',
          scope: 'task',
          taskId: 'T0',
        }),
      ).toContain('archived')
      const afterArchive = (await harness.ok('handoff_get', {
        scope: 'task',
        taskId: 'T0',
      })) as { sections: { name: string; body: string }[] }
      expect(afterArchive.sections.map((section) => [section.name, section.body])).toEqual([
        ['last-completed', 'global preserved'],
      ])
    } finally {
      await harness.dispose()
    }
  })

  it('keeps scoped handoff and workspace labels coherent across restore', async () => {
    const source = await createTestHarness()
    const target = await createTestHarness()
    try {
      await source.ok('task_create', { id: 'T0', title: 'workspace task', spec: 'AC: workspaces' })
      await source.ok('session_start', {
        sessionId: 'sess-ws-a',
        taskId: 'T0',
        workspace: 'ws-a',
        worktree: 'wt-a',
      })
      await source.ok('session_start', {
        sessionId: 'sess-ws-b',
        workspace: 'ws-b',
        worktree: 'wt-b',
      })
      await source.ok('handoff_set', { name: 'next-up', body: 'global baseline' })
      await source.ok('handoff_set', {
        name: 'next-up',
        body: 'worktree a next',
        scope: 'worktree',
        worktree: 'wt-a',
      })
      await source.ok('handoff_set', {
        name: 'next-up',
        body: 'worktree b next',
        scope: 'worktree',
        worktree: 'wt-b',
      })
      await source.ok('handoff_set', {
        name: 'next-up',
        body: 'task overlay next',
        scope: 'task',
        taskId: 'T0',
        worktree: 'wt-a',
      })
      const dump = await source.ok('harness_export')
      await target.ok('harness_import', { data: dump, mode: 'replace' })
      const a = (await target.ok('handoff_get', {
        scope: 'task',
        taskId: 'T0',
        worktree: 'wt-a',
      })) as { sections: { name: string; body: string }[] }
      expect(a.sections.find((section) => section.name === 'next-up')?.body).toBe(
        'task overlay next',
      )
      const b = (await target.ok('handoff_get', {
        scope: 'worktree',
        worktree: 'wt-b',
      })) as { sections: { name: string; body: string }[] }
      expect(b.sections.find((section) => section.name === 'next-up')?.body).toBe('worktree b next')
      const sessions = target.db
        .prepare('SELECT id, workspace, worktree FROM sessions ORDER BY id')
        .all() as { id: string; workspace: string; worktree: string }[]
      expect(sessions).toEqual([
        { id: 'sess-ws-a', workspace: 'ws-a', worktree: 'wt-a' },
        { id: 'sess-ws-b', workspace: 'ws-b', worktree: 'wt-b' },
      ])
    } finally {
      await Promise.all([source.dispose(), target.dispose()])
    }
  })
})

describe('T35 multi-worker contention with explicit barriers and deterministic clock', () => {
  it('gives exactly one owner when two workers race to claim the same task', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'harness.db')
      seedTask(dbPath, 'T0')
      const clockBuffer = new SharedArrayBuffer(8)
      new Float64Array(clockBuffer)[0] = Date.parse('2026-12-22T00:00:00.000Z')
      const [first, second] = await runLockedRace<ClaimAction>(
        {
          action: 'claim',
          dbPath,
          taskId: 'T0',
          owner: 'worker-a',
          ttlMs: 60_000,
          clockBuffer,
        },
        {
          action: 'claim',
          dbPath,
          taskId: 'T0',
          owner: 'worker-b',
          ttlMs: 60_000,
          clockBuffer,
        },
      )
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(false)
      if (second.ok === false) {
        expect(second.error?.code).toBe('conflict')
        expect(second.error?.message).toContain('already claimed')
      }
      const db = openDatabase(dbPath)
      try {
        const rows = db.prepare('SELECT task_id, owner, state FROM task_claims').all() as {
          task_id: string
          owner: string
          state: string
        }[]
        expect(rows).toEqual([{ task_id: 'T0', owner: 'worker-a', state: 'active' }])
      } finally {
        closeDatabase(db)
      }
    })
  })

  it('serializes concurrent handoff edits: same expected revision conflicts, unversioned appends lose no text', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'harness.db')
      const seed = openDatabase(dbPath)
      try {
        const store = createHarnessStore(seed, { reviewGate: 'off' })
        store.handoff.set('next-up', 'initial')
      } finally {
        closeDatabase(seed)
      }
      const [first, second] = await runLockedRace<HandoffAction>(
        {
          action: 'handoff-write',
          dbPath,
          mode: 'set',
          name: 'next-up',
          value: 'first writer',
          options: { expectedRevision: 1 },
        },
        {
          action: 'handoff-write',
          dbPath,
          mode: 'set',
          name: 'next-up',
          value: 'second writer',
          options: { expectedRevision: 1 },
        },
      )
      expect(first.ok).toBe(true)
      expect(second.ok).toBe(false)
      if (second.ok === false) {
        expect(second.error?.code).toBe('conflict')
        expect(second.error?.message).toContain('revision 2')
      }

      const [appendFirst, appendSecond] = await runLockedRace<HandoffAction>(
        {
          action: 'handoff-write',
          dbPath,
          mode: 'append',
          name: 'notes',
          value: 'alpha',
        },
        {
          action: 'handoff-write',
          dbPath,
          mode: 'append',
          name: 'notes',
          value: 'beta',
        },
      )
      expect(appendFirst.ok).toBe(true)
      expect(appendSecond.ok).toBe(true)
      const db = openDatabase(dbPath)
      try {
        const store = createHarnessStore(db, { reviewGate: 'off' })
        const notes = store.handoff.get().sections.find((section) => section.name === 'notes')
        expect(notes?.body.split('\n').sort()).toEqual(['alpha', 'beta'])
        expect(notes?.revision).toBe(2)
        expect(
          store.handoff.get().sections.find((section) => section.name === 'next-up')?.body,
        ).toBe('first writer')
      } finally {
        closeDatabase(db)
      }
    })
  })

  it('aborts a child process without graceful DB close, proves the stale lease, expires and reclaims it deterministically', async () => {
    await withTempDir(async (dir) => {
      const dbPath = path.join(dir, 'harness.db')
      seedTask(dbPath, 'T0')
      const t0 = '2026-12-22T00:00:00.000Z'
      const child = await runAbruptClaimProcess(dbPath, t0, 'dead-worker', 1000)
      expect(child.code === 0 && child.signal === null).toBe(false)
      expect(child.stderr).not.toContain('Error')
      const printed = JSON.parse(child.stdout.trim()) as { token: string; owner: string }
      expect(printed.owner).toBe('dead-worker')
      const db = openDatabase(dbPath)
      try {
        let now = Date.parse(t0)
        const store = createHarnessStore(db, {
          reviewGate: 'off',
          clock: () => new Date(now),
        })
        const dead = store.claims.get('T0')
        expect(dead?.owner).toBe('dead-worker')
        expect(dead?.token).toBe(printed.token)
        expect(dead?.active).toBe(true)
        now = Date.parse('2026-12-22T00:00:02.000Z')
        expect(store.claims.get('T0')?.expired).toBe(true)
        expect(() =>
          store.tasks.update('T0', { status: 'in-progress' }, dead?.token ?? ''),
        ).toThrow(/expired/)
        const reclaimed = store.claims.reclaim({ taskId: 'T0', owner: 'new-worker', ttlMs: 5000 })
        expect(reclaimed.owner).toBe('new-worker')
        expect(reclaimed.token).not.toBe(dead?.token)
        expect(() =>
          store.tasks.update('T0', { status: 'in-progress' }, dead?.token ?? ''),
        ).toThrow(/stale or does not match/)
        const updated = store.tasks.update('T0', { status: 'in-progress' }, reclaimed.token)
        expect(updated.status).toBe('in-progress')
      } finally {
        closeDatabase(db)
      }
    })
  })
})

describe('reviewer findings T33-T35', () => {
  it('requires a live matching claim token to archive active or quarantined claimed tasks', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    const harness = await createTestHarness({
      clock: driven.clock,
      reviewGate: 'off',
      readinessGate: 'off',
    })
    try {
      await harness.ok('task_create', { id: 'T0', title: 'claimed archive', spec: 'AC: archive' })
      await harness.ok('task_create', { id: 'T1', title: 'unclaimed archive', spec: 'AC: archive' })
      await harness.ok('task_create', {
        id: 'T2',
        title: 'quarantined archive',
        spec: 'AC: archive',
      })
      const claim = (await harness.ok('task_claim', {
        taskId: 'T0',
        owner: 'agent-a',
        ttlMs: 1000,
      })) as { token: string }
      expect(await harness.err('task_delete', { id: 'T0' })).toContain('claimed by owner')
      expect(await harness.err('task_delete', { id: 'T0', claimToken: 'wrong-token' })).toContain(
        'stale or does not match',
      )
      driven.advance(2000)
      expect(await harness.err('task_delete', { id: 'T0' })).toContain('expired')
      expect(await harness.err('task_delete', { id: 'T0', claimToken: claim.token })).toContain(
        'expired',
      )
      const reclaimed = (await harness.ok('task_reclaim', {
        taskId: 'T0',
        owner: 'agent-b',
        ttlMs: 5000,
      })) as { token: string }
      expect(await harness.err('task_delete', { id: 'T0', claimToken: claim.token })).toContain(
        'stale or does not match',
      )
      await harness.ok('task_delete', { id: 'T0', claimToken: reclaimed.token })
      await harness.ok('task_delete', { id: 'T1' })

      const quarantined = (await harness.ok('task_claim', {
        taskId: 'T2',
        owner: 'agent-a',
        ttlMs: 1000,
      })) as { token: string }
      driven.advance(2000)
      expect(await harness.err('task_delete', { id: 'T2' })).toContain('expired')
      expect(
        await harness.err('task_delete', { id: 'T2', claimToken: quarantined.token }),
      ).toContain('expired')
    } finally {
      await harness.dispose()
    }
  })

  it('reclaims expired in-progress/blocked leases, resets to todo and releases unready claims without deadlock', async () => {
    const driven = drivenClock('2026-12-22T00:00:00.000Z')
    const harness = await createTestHarness({
      clock: driven.clock,
      reviewGate: 'off',
      readinessGate: 'off',
    })
    try {
      await harness.ok('task_create', { id: 'T0', title: 'in progress ready', spec: 'AC: reclaim' })
      await harness.ok('task_create', { id: 'T1', title: 'todo unready', spec: 'AC: reclaim' })
      await harness.ok('task_create', { id: 'T2', title: 'dependency', spec: 'AC: reclaim' })
      await harness.ok('task_create', { id: 'T3', title: 'blocked ready', spec: 'AC: reclaim' })
      await harness.ok('task_create', {
        id: 'T4',
        title: 'in progress unready',
        spec: 'AC: reclaim',
      })
      await harness.ok('task_create', {
        id: 'T5',
        title: 'unready dependency',
        spec: 'AC: reclaim',
      })
      const started = (await harness.ok('task_claim', {
        taskId: 'T0',
        owner: 'agent-a',
        ttlMs: 1000,
      })) as { token: string }
      await harness.ok('task_update', {
        id: 'T0',
        status: 'in-progress',
        claimToken: started.token,
      })
      const unlocked = (await harness.ok('task_claim', {
        taskId: 'T1',
        owner: 'agent-a',
        ttlMs: 1000,
      })) as { token: string }
      await harness.ok('task_set_deps', {
        id: 'T1',
        dependsOn: ['T2'],
        claimToken: unlocked.token,
      })
      const blocked = (await harness.ok('task_claim', {
        taskId: 'T3',
        owner: 'agent-a',
        ttlMs: 1000,
      })) as { token: string }
      await harness.ok('task_update', {
        id: 'T3',
        status: 'blocked',
        blockedReason: 'waiting',
        claimToken: blocked.token,
      })
      const unready = (await harness.ok('task_claim', {
        taskId: 'T4',
        owner: 'agent-a',
        ttlMs: 1000,
      })) as { token: string }
      await harness.ok('task_set_deps', {
        id: 'T4',
        dependsOn: ['T5'],
        claimToken: unready.token,
      })
      await harness.ok('task_update', {
        id: 'T4',
        status: 'in-progress',
        claimToken: unready.token,
      })
      driven.advance(2000)
      const reclaimedT0 = (await harness.ok('task_reclaim', {
        taskId: 'T0',
        owner: 'agent-b',
      })) as { token: string; owner: string }
      expect(reclaimedT0.owner).toBe('agent-b')
      expect(reclaimedT0.token).not.toBe(started.token)
      const detailT0 = (await harness.ok('task_get', { id: 'T0' })) as {
        task: { status: string }
      }
      expect(detailT0.task.status).toBe('todo')
      await harness.ok('task_update', {
        id: 'T0',
        status: 'in-progress',
        claimToken: reclaimedT0.token,
      })
      expect(await harness.err('task_reclaim', { taskId: 'T1', owner: 'agent-b' })).toContain(
        'not dependency-ready',
      )
      const released = (await harness.ok('task_get', { id: 'T1' })) as {
        task: { status: string }
        claim: { state: string; active: boolean }
      }
      expect(released.task.status).toBe('todo')
      expect(released.claim.state).toBe('invalidated')
      expect(released.claim.active).toBe(false)
      await harness.ok('task_update', { id: 'T2', status: 'done' })
      const claimedT1 = (await harness.ok('task_claim', {
        taskId: 'T1',
        owner: 'agent-c',
      })) as { owner: string }
      expect(claimedT1.owner).toBe('agent-c')
      const reclaimedT3 = (await harness.ok('task_reclaim', {
        taskId: 'T3',
        owner: 'agent-b',
      })) as { owner: string }
      expect(reclaimedT3.owner).toBe('agent-b')
      const detailT3 = (await harness.ok('task_get', { id: 'T3' })) as {
        task: { status: string }
      }
      expect(detailT3.task.status).toBe('todo')
      expect(await harness.err('task_reclaim', { taskId: 'T4', owner: 'agent-b' })).toContain(
        'not dependency-ready',
      )
      const releasedT4 = (await harness.ok('task_get', { id: 'T4' })) as {
        task: { status: string }
        claim: { state: string; active: boolean }
      }
      expect(releasedT4.task.status).toBe('todo')
      expect(releasedT4.claim.state).toBe('invalidated')
      expect(releasedT4.claim.active).toBe(false)
      await harness.ok('task_update', { id: 'T5', status: 'done' })
      const claimedT4 = (await harness.ok('task_claim', {
        taskId: 'T4',
        owner: 'agent-d',
      })) as { owner: string }
      expect(claimedT4.owner).toBe('agent-d')
    } finally {
      await harness.dispose()
    }
  })

  it('normalizes active claims on both sides for preview, merge and replace idempotently', async () => {
    const source = await createTestHarness({ reviewGate: 'off', readinessGate: 'off' })
    const target = await createTestHarness({ reviewGate: 'off', readinessGate: 'off' })
    try {
      await source.ok('task_create', { id: 'T0', title: 'claim restore', spec: 'AC: restore' })
      await source.ok('task_claim', { taskId: 'T0', owner: 'agent-a', ttlMs: 60_000 })
      const activeDump = await source.ok('harness_export')

      const emptyPreview = (await target.ok('harness_import', {
        data: activeDump,
        mode: 'preview',
      })) as { inserted: Record<string, number>; conflicts: Record<string, number> }
      expect(emptyPreview.inserted.task_claims).toBe(1)
      expect(emptyPreview.conflicts.task_claims ?? 0).toBe(0)

      await target.ok('harness_import', { data: activeDump, mode: 'replace' })
      const invalidated = target.store.claims.get('T0')
      expect(invalidated?.state).toBe('invalidated')
      expect(invalidated?.invalidatedReason).toBe('restored')
      const restoredDump = await target.ok('harness_export')

      const previewActive = (await target.ok('harness_import', {
        data: activeDump,
        mode: 'preview',
      })) as {
        inserted: Record<string, number>
        skipped: Record<string, number>
        conflicts: Record<string, number>
      }
      expect(previewActive.conflicts.task_claims ?? 0).toBe(0)
      expect(previewActive.skipped.task_claims).toBe(1)
      expect(previewActive.inserted.task_claims ?? 0).toBe(0)
      const mergedActive = (await target.ok('harness_import', {
        data: activeDump,
        mode: 'merge',
      })) as {
        skipped: Record<string, number>
        conflicts: Record<string, number>
      }
      expect(mergedActive.conflicts.task_claims ?? 0).toBe(0)
      expect(mergedActive.skipped.task_claims).toBe(1)
      expect(target.store.claims.get('T0')?.state).toBe('invalidated')

      const previewRestored = (await target.ok('harness_import', {
        data: restoredDump,
        mode: 'preview',
      })) as { skipped: Record<string, number>; conflicts: Record<string, number> }
      expect(previewRestored.conflicts.task_claims ?? 0).toBe(0)
      expect(previewRestored.skipped.task_claims).toBe(1)
      const mergedRestored = (await target.ok('harness_import', {
        data: restoredDump,
        mode: 'merge',
      })) as { skipped: Record<string, number>; conflicts: Record<string, number> }
      expect(mergedRestored.conflicts.task_claims ?? 0).toBe(0)
      expect(mergedRestored.skipped.task_claims).toBe(1)
    } finally {
      await Promise.all([source.dispose(), target.dispose()])
    }
  })

  it('returns effective scoped handoff in session_close and identical idempotent replay', async () => {
    const harness = await createTestHarness({ reviewGate: 'off', readinessGate: 'off' })
    try {
      await harness.ok('task_create', { id: 'T0', title: 'scoped close task', spec: 'AC: close' })
      await harness.ok('handoff_set', { name: 'next-up', body: 'global next' })
      await harness.ok('handoff_set', { name: 'last-completed', body: 'global done' })
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'project next',
        scope: 'project',
      })
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'worktree next',
        scope: 'worktree',
        worktree: 'wt-scope',
      })
      await harness.ok('handoff_set', {
        name: 'blockers',
        body: 'worktree blocker',
        scope: 'worktree',
        worktree: 'wt-scope',
      })
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'task next',
        scope: 'task',
        taskId: 'T0',
      })
      await harness.ok('session_start', {
        sessionId: 'sess-scoped',
        taskId: 'T0',
        worktree: 'wt-scope',
      })
      const args = {
        sessionId: 'sess-scoped',
        idempotencyKey: 'scoped-close-1',
        outcome: 'closed with scoped handoff',
        handoffChanges: [{ name: 'follow-ups', body: 'task follow', scope: 'task', taskId: 'T0' }],
      }
      const closed = (await harness.ok('session_close', args)) as {
        handoff: {
          scope?: { kind: string; id: string }
          sections: { name: string; body: string }[]
        }
      }
      const bodyOf = (name: string) =>
        closed.handoff.sections.find((section) => section.name === name)?.body
      expect(closed.handoff.scope).toMatchObject({ kind: 'task', id: 'T0' })
      expect(bodyOf('next-up')).toBe('task next')
      expect(bodyOf('blockers')).toBe('worktree blocker')
      expect(bodyOf('last-completed')).toBe('global done')
      expect(bodyOf('follow-ups')).toBe('task follow')
      const replay = await harness.ok('session_close', args)
      expect(replay).toEqual(closed)
    } finally {
      await harness.dispose()
    }
  })

  it('keeps session claim tokens scoped to the session task and supports distinct target tokens', async () => {
    const harness = await createTestHarness({
      clock: drivenClock('2026-12-22T00:00:00.000Z').clock,
      reviewGate: 'off',
      readinessGate: 'off',
    })
    try {
      for (const id of ['T0', 'T1', 'T2', 'T3']) {
        await harness.ok('task_create', { id, title: `task ${id}`, spec: `AC: close ${id}` })
      }
      const tokenT0 = (
        (await harness.ok('task_claim', {
          taskId: 'T0',
          owner: 'owner-a',
          ttlMs: 60_000,
        })) as { token: string }
      ).token
      await harness.ok('session_start', {
        sessionId: 'sess-cross-a',
        taskId: 'T0',
        claimToken: tokenT0,
      })
      await harness.ok('session_close', {
        sessionId: 'sess-cross-a',
        idempotencyKey: 'cross-a',
        outcome: 'T0 closes into unclaimed T1',
        claimToken: tokenT0,
        handoffChanges: [
          { name: 'next-up', body: 'T1 scoped handoff', scope: 'task', taskId: 'T1' },
        ],
        taskTransition: { taskId: 'T1', status: 'in-progress' },
      })
      const t1 = (await harness.ok('task_get', { id: 'T1' })) as { task: { status: string } }
      expect(t1.task.status).toBe('in-progress')
      const t1Handoff = (await harness.ok('handoff_get', {
        scope: 'task',
        taskId: 'T1',
      })) as { sections: { name: string; body: string }[] }
      expect(t1Handoff.sections.find((section) => section.name === 'next-up')?.body).toBe(
        'T1 scoped handoff',
      )
      expect(harness.store.claims.get('T0')?.active).toBe(true)

      const tokenT2 = (
        (await harness.ok('task_claim', {
          taskId: 'T2',
          owner: 'owner-a',
          ttlMs: 60_000,
        })) as { token: string }
      ).token
      const tokenT3 = (
        (await harness.ok('task_claim', {
          taskId: 'T3',
          owner: 'owner-b',
          ttlMs: 60_000,
        })) as { token: string }
      ).token
      await harness.ok('session_start', {
        sessionId: 'sess-cross-b',
        taskId: 'T2',
        claimToken: tokenT2,
      })
      expect(
        await harness.err('session_close', {
          sessionId: 'sess-cross-b',
          idempotencyKey: 'cross-b-missing',
          outcome: 'missing target token',
          claimToken: tokenT2,
          taskTransition: { taskId: 'T3', status: 'in-progress' },
        }),
      ).toContain('claimed by owner')
      expect(
        await harness.err('session_close', {
          sessionId: 'sess-cross-b',
          idempotencyKey: 'cross-b-wrong',
          outcome: 'wrong target token',
          claimToken: tokenT2,
          taskTransition: { taskId: 'T3', status: 'in-progress', claimToken: 'wrong' },
        }),
      ).toContain('stale or does not match')
      await harness.ok('session_close', {
        sessionId: 'sess-cross-b',
        idempotencyKey: 'cross-b',
        outcome: 'distinct tokens close',
        claimToken: tokenT2,
        handoffChanges: [
          {
            name: 'next-up',
            body: 'T3 scoped handoff',
            scope: 'task',
            taskId: 'T3',
            claimToken: tokenT3,
          },
        ],
        taskTransition: { taskId: 'T3', status: 'in-progress', claimToken: tokenT3 },
      })
      const t3 = (await harness.ok('task_get', { id: 'T3' })) as { task: { status: string } }
      expect(t3.task.status).toBe('in-progress')
      expect(harness.store.claims.get('T2')?.active).toBe(true)
      expect(harness.store.claims.get('T3')?.active).toBe(true)
    } finally {
      await harness.dispose()
    }
  })

  it('rejects live task-scoped handoff rows for archived tasks in replace, merge and preview', async () => {
    const harness = await createTestHarness({ reviewGate: 'off', readinessGate: 'off' })
    try {
      await harness.ok('task_create', { id: 'T0', title: 'archived handoff', spec: 'AC: import' })
      await harness.ok('handoff_set', {
        name: 'next-up',
        body: 'task scoped live',
        scope: 'task',
        taskId: 'T0',
      })
      await harness.ok('task_delete', { id: 'T0' })
      const base = (await harness.ok('harness_export')) as {
        exportedAt: string
        handoff_sections: Record<string, unknown>[]
        [key: string]: unknown
      }
      const before = await harness.ok('harness_export')
      const crafted = structuredClone(base) as typeof base
      const row = crafted.handoff_sections.find(
        (candidate) => candidate.scope_kind === 'task' && candidate.scope_id === 'T0',
      )
      expect(row?.deleted).toBe(1)
      if (row !== undefined) {
        row.deleted = 0
        row.deleted_reason = null
        row.body = 'live stale handoff'
      }
      const replaceError = await harness.err('harness_import', {
        data: crafted,
        mode: 'replace',
      })
      expect(replaceError).toContain('live task-scoped handoff row')
      expect(replaceError).toContain('T0')
      const mergeError = await harness.err('harness_import', { data: crafted, mode: 'merge' })
      expect(mergeError).toContain('live task-scoped handoff row')
      const preview = (await harness.ok('harness_import', {
        data: crafted,
        mode: 'preview',
      })) as {
        conflicts: Record<string, number>
        conflictDetails: { reason: string }[]
      }
      expect(preview.conflicts.handoff_sections).toBeGreaterThanOrEqual(1)
      expect(
        preview.conflictDetails.some((detail) =>
          detail.reason.includes('live task-scoped handoff row'),
        ),
      ).toBe(true)
      const after = (await harness.ok('harness_export')) as { exportedAt: string }
      const strip = (value: { exportedAt: string }) => {
        const { exportedAt: _ignored, ...rest } = value
        return rest
      }
      expect(strip(after)).toEqual(strip(before as { exportedAt: string }))
    } finally {
      await harness.dispose()
    }
  })
})
