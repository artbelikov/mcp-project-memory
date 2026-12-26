import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeSession } from '../src/application/sessions.js'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import type { Decision } from '../src/repositories/decisions.js'
import type { Handoff } from '../src/repositories/handoff.js'
import type { SessionLogEntry } from '../src/repositories/session-log.js'
import type { NextReport, Task } from '../src/repositories/tasks.js'
import { createHarnessStore, type Overview, type SearchResults } from '../src/store.js'
import {
  createProductionHarness,
  createTestHarness,
  resourceText,
  type TestHarness,
} from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

describe('the session protocol walk-through', () => {
  it('drives a full working session without touching any file', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'scaffold + gates' })
    await harness.ok('task_create', { id: 'T1', title: 'api client + rate queue + mappers' })
    await harness.ok('task_create', { id: 'T2', title: 'session + connect + bootstrap' })
    await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })
    await harness.ok('task_set_deps', { id: 'T2', dependsOn: ['T1'] })

    const emptyStart = (await harness.ok('handoff_get')) as Handoff
    expect(emptyStart.sections).toEqual([])

    const queue = (await harness.ok('task_next')) as NextReport
    expect(queue.next?.id).toBe('T0')
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })

    const midSession = (await harness.ok('task_next')) as NextReport
    expect(midSession.next).toBeNull()
    expect(midSession.blockedOn).not.toBeNull()
    expect(midSession.blockedOn?.task.id).toBe('T1')
    expect(midSession.blockedOn?.unmet).toEqual([{ id: 'T0', status: 'in-progress' }])

    await harness.ok('task_update', { id: 'T0', status: 'done' })
    const afterDone = (await harness.ok('task_next')) as NextReport
    expect(afterDone.next?.id).toBe('T1')
    expect(afterDone.ready.map((task: Task) => task.id)).toEqual(['T1'])

    const decision = (await harness.ok('decision_append', {
      title: 'gateway kills idle long-polls at ~15 s',
      body: 'the engine polls with a 10 s window; the constant is exported',
      category: 'api-facts',
      taskId: 'T1',
    })) as Decision
    expect(decision.ref).toBe('D1')

    await harness.ok('task_update', {
      id: 'T1',
      status: 'blocked',
      blockedReason: 'live-verified fixtures missing for the Mappers',
    })
    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.tasks.byStatus).toEqual({
      todo: 1,
      'in-progress': 0,
      blocked: 1,
      done: 1,
      cancelled: 0,
    })
    expect(snapshot.tasks.blocked.map((task: Task) => task.id)).toEqual(['T1'])
    expect(snapshot.recentDecisions).toEqual([
      { ref: 'D1', title: 'gateway kills idle long-polls at ~15 s' },
    ])

    await harness.ok('handoff_set', {
      name: 'last-completed',
      body: 'T0 scaffold shipped, gates green.',
    })
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'T1 api client — resume after fixtures land. Parked: none.',
    })
    await harness.ok('handoff_set', {
      name: 'blockers',
      body: 'T1 blocked: live-verified vendor fixtures missing.',
    })
    await harness.ok('session_log_add', {
      session: 't1-api-client',
      outcome: 'RateQueue + facades landed; T1 parked on fixtures (D1)',
      taskId: 'T1',
    })

    const handoff = (await harness.ok('handoff_get')) as Handoff
    expect(handoff.sections.map((section) => section.name)).toEqual([
      'last-completed',
      'next-up',
      'blockers',
    ])
    expect(handoff.updatedAt).not.toBeNull()

    const resumed = (await harness.ok('overview')) as Overview
    expect(resumed.handoff.sections).toHaveLength(3)
    expect(resumed.recentSessionLog).toEqual([
      expect.objectContaining({ session: 't1-api-client', taskId: 'T1' }),
    ])

    const forensic = (await harness.ok('search', { query: 'rate queue' })) as SearchResults
    expect(forensic.tasks.map((task) => task.id)).toEqual(['T1'])
    expect(forensic.decisions).toEqual([])

    await harness.ok('plan_put', {
      id: 'architecture',
      title: 'Architecture',
      content: 'Pure SPA; per-method rate queue.',
    })
    const seeded = (await harness.ok('search', { query: 'rate queue' })) as SearchResults
    expect(seeded.plan.map((section) => section.id)).toEqual(['architecture'])

    const board = (await resourceText(harness, 'harness://tasks')) as { tasks: Task[] }
    expect(board.tasks.map((task: Task) => task.id)).toEqual(['T0', 'T1', 'T2'])
    const log = (await harness.ok('session_log_list')) as { entries: SessionLogEntry[] }
    expect(log.entries.map((entry) => entry.session)).toEqual(['t1-api-client'])
  })

  it('keeps the task graph acyclic so the protocol order stays meaningful', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'root' })
    await harness.ok('task_create', { id: 'T1', title: 'child' })
    await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })
    await harness.err('task_set_deps', { id: 'T0', dependsOn: ['T1'] })
    const queue = (await harness.ok('task_next')) as NextReport
    expect(queue.next?.id).toBe('T0')
  })
})

describe('the production gate modes', () => {
  it('uses review enforce and readiness warn by default without gate overrides', async () => {
    await harness.dispose()
    harness = await createProductionHarness({ HARNESS_PROFILE: 'all' })
    await harness.ok('task_create', {
      id: 'T0',
      title: 'production defaults',
      spec: 'AC: the defaults are enforced',
    })

    const before = (await harness.ok('readiness_get', { taskId: 'T0' })) as {
      gate: string
      canStart: boolean
      blockers: { code: string }[]
    }
    expect(before.gate).toBe('warn')
    expect(before.canStart).toBe(false)
    expect(before.blockers[0]?.code).toBe('readiness-required')

    const started = (await harness.ok('task_update', {
      id: 'T0',
      status: 'in-progress',
    })) as Task
    expect(started.status).toBe('in-progress')

    const missing = (await harness.ok('overview')) as Overview
    expect(missing.readiness.gate).toBe('warn')
    expect(missing.readiness.missing).toBe(1)
    expect(missing.readiness.samples.missing).toEqual(['T0'])

    const refused = await harness.err('task_update', { id: 'T0', status: 'done' })
    expect(refused.startsWith('review-required:')).toBe(true)
  })

  it('refuses starting without a drill and completing without a review when both gates enforce', async () => {
    await harness.dispose()
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    await harness.ok('task_create', {
      id: 'T0',
      title: 'strict gates',
      spec: 'AC: the strict gates refuse both transitions',
    })

    const before = (await harness.ok('readiness_get', { taskId: 'T0' })) as { gate: string }
    expect(before.gate).toBe('enforce')
    const refusedStart = await harness.err('task_update', { id: 'T0', status: 'in-progress' })
    expect(refusedStart.startsWith('readiness-required:')).toBe(true)

    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'prove both strict gates',
      acceptance: 'AC: the strict gates refuse both transitions',
      serves: ['T0'],
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    const started = (await harness.ok('task_update', {
      id: 'T0',
      status: 'in-progress',
    })) as Task
    expect(started.status).toBe('in-progress')

    const refusedDone = await harness.err('task_update', { id: 'T0', status: 'done' })
    expect(refusedDone.startsWith('review-required:')).toBe(true)
  })

  it('reconciles promised checks with review evidence when both gates enforce', async () => {
    await harness.dispose()
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'enforce' })
    const spec = 'AC: promised checks must all pass before completion'
    await harness.ok('task_create', { id: 'T0', title: 'promised checks', spec })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'prove every promised check is reconciled',
      acceptance: spec,
      serves: ['T0'],
      outOfScope: ['none'],
      commands: ['pnpm lint', 'pnpm typecheck', 'pnpm test'],
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'head-1',
      diffHash: 'diff-1',
      oracle: spec,
      reviewer: 'reviewer-1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await harness.ok('review_coverage', {
      ref: 'CR1',
      coverage: [
        { lens: 'correctness', filesExamined: 'src/x.ts', result: 'clean', evidence: 'read' },
      ],
    })
    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [{ name: 'lint', command: 'pnpm lint', exitCode: 0 }],
    })
    const blocked = await harness.err('review_close', {
      ref: 'CR1',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })
    expect(blocked.startsWith('review-checks:')).toBe(true)
    expect(blocked).toContain('pnpm typecheck')
    expect(blocked).toContain('pnpm test')

    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [
        { name: 'typecheck', command: '  PNPM   TYPECHECK ', exitCode: 0 },
        { name: 'test', command: 'pnpm test', exitCode: 0 },
      ],
    })
    await harness.ok('review_close', { ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' })
    const done = (await harness.ok('task_update', {
      id: 'T0',
      status: 'done',
      headSha: 'head-1',
      diffHash: 'diff-1',
    })) as Task
    expect(done.status).toBe('done')
  })

  it('allows starting without a drill and completing without a review when both gates are off', async () => {
    await harness.dispose()
    harness = await createTestHarness({ reviewGate: 'off', readinessGate: 'off' })
    await harness.ok('task_create', {
      id: 'T0',
      title: 'relaxed gates',
      spec: 'AC: the relaxed gates allow both transitions',
    })

    const before = (await harness.ok('readiness_get', { taskId: 'T0' })) as {
      gate: string
      canStart: boolean
    }
    expect(before.gate).toBe('off')
    expect(before.canStart).toBe(false)

    const started = (await harness.ok('task_update', {
      id: 'T0',
      status: 'in-progress',
    })) as Task
    expect(started.status).toBe('in-progress')
    const done = (await harness.ok('task_update', { id: 'T0', status: 'done' })) as Task
    expect(done.status).toBe('done')
  })
})

describe('T23 durable sessions and checkpoints', () => {
  it('persists identity, safe labels, multiple sessions per task and legacy unscoped logs', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'first task', spec: 'AC: first' })
    await harness.ok('task_create', { id: 'T2', title: 'second task', spec: 'AC: second' })
    await harness.ok('session_log_add', { session: 'legacy-row', outcome: 'legacy unscoped row' })
    const first = (await harness.ok('session_start', {
      sessionId: 'sess-a',
      name: 'worker-a',
      taskId: 'T1',
      workspace: 'repo',
      branch: 'feature/x',
      head: 'abc1234',
      worktree: 'wt-1',
      metadata: {
        versions: { node: '22.1.0' },
        capabilities: ['lint', 'test'],
        files: ['src/a.ts'],
      },
    })) as {
      id: string
      name: string
      taskId: string
      state: string
      workspace: string
      branch: string
      head: string
      worktree: string
      startedAt: string
      checkpointedAt: string | null
      closedAt: string | null
      metadata: {
        versions: Record<string, string>
        capabilities: string[]
        files: { path: string; exists: boolean | null }[]
      }
      checkpoints: unknown[]
      refs: unknown[]
    }
    expect(first).toMatchObject({
      id: 'sess-a',
      name: 'worker-a',
      taskId: 'T1',
      state: 'active',
      workspace: 'repo',
      branch: 'feature/x',
      head: 'abc1234',
      worktree: 'wt-1',
      checkpointedAt: null,
      closedAt: null,
    })
    expect(first.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(first.metadata.versions).toEqual({ node: '22.1.0' })
    expect(first.metadata.files).toEqual([{ path: 'src/a.ts', exists: true }])

    const second = (await harness.ok('session_start', {
      sessionId: 'sess-b',
      taskId: 'T1',
      branch: 'main',
      head: 'def5678',
      worktree: 'wt-2',
    })) as { id: string; taskId: string; state: string }
    expect(second.id).toBe('sess-b')
    expect(second.taskId).toBe('T1')
    expect(second.state).toBe('active')

    const c1 = (await harness.ok('session_checkpoint', {
      sessionId: 'sess-a',
      progress: 'halfway through T1',
    })) as {
      id: number
      sessionId: string
      progress: string
      note: string
      createdAt: string
      session: { state: string; checkpointedAt: string }
    }
    expect(c1.sessionId).toBe('sess-a')
    expect(c1.progress).toBe('halfway through T1')
    expect(c1.note).toBe('halfway through T1')
    expect(c1.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
    expect(c1.session.state).toBe('active')
    expect(c1.session.checkpointedAt).toBe(c1.createdAt)

    const c2 = (await harness.ok('session_checkpoint', {
      sessionId: 'sess-a',
      note: 'labels refreshed',
      branch: 'feature/y',
      head: 'abc9999',
      worktree: 'wt-3',
      versions: { node: '22.2.0' },
    })) as {
      progress: string
      branch: string
      head: string
      worktree: string
      session: {
        branch: string
        checkpointedAt: string
        metadata: { versions: Record<string, string> }
      }
    }
    expect(c2.progress).toBe('labels refreshed')
    expect(c2.branch).toBe('feature/y')
    expect(c2.session.branch).toBe('feature/y')
    expect(c2.session.metadata.versions).toEqual({ node: '22.2.0' })

    const got = (await harness.ok('session_get', { sessionId: 'sess-a' })) as {
      state: string
      checkpoints: { progress: string }[]
    }
    expect(got.state).toBe('active')
    expect(got.checkpoints.map((entry) => entry.progress)).toEqual([
      'halfway through T1',
      'labels refreshed',
    ])

    const list = (await harness.ok('session_list', { taskId: 'T1' })) as {
      sessions: { id: string; state: string }[]
      total: number
    }
    expect(list.sessions.map((session) => session.id).sort()).toEqual(['sess-a', 'sess-b'])
    expect(list.total).toBe(2)

    const linked = (await harness.ok('session_log_add', {
      session: 'worker-a',
      outcome: 'progress line',
      sessionId: 'sess-a',
      taskId: 'T1',
    })) as { sessionId: string }
    expect(linked.sessionId).toBe('sess-a')
    const log = (await harness.ok('session_log_list')) as {
      entries: { session: string; sessionId: string | null }[]
    }
    expect(log.entries[0]).toMatchObject({ session: 'legacy-row', sessionId: null })
    expect(log.entries[1]).toMatchObject({ session: 'worker-a', sessionId: 'sess-a' })

    for (const badLabel of [
      '/abs/repo',
      'C:\\repo',
      '..\\escape',
      'feature/../x',
      'file:///x',
      '~/home',
    ]) {
      const error = await harness.err('session_start', {
        sessionId: 'bad-label',
        workspace: badLabel,
      })
      expect(error).toContain('safe relative')
      await harness.err('session_start', { sessionId: 'bad-branch', branch: badLabel })
      await harness.err('session_start', { sessionId: 'bad-head', head: badLabel })
      await harness.err('session_start', { sessionId: 'bad-worktree', worktree: badLabel })
    }
    expect(await harness.err('session_start', { sessionId: 'sess-a' })).toContain('already exists')
    expect(
      await harness.err('session_start', { sessionId: 'missing-task', taskId: 'T999' }),
    ).toContain('does not exist')
    expect(await harness.err('session_start', { sessionId: 'bad id!' })).toContain('sessionId')
    expect(await harness.err('session_checkpoint', { sessionId: 'nope', progress: 'x' })).toContain(
      'does not exist',
    )

    const restarted = createHarnessStore(harness.db, { reviewGate: 'off', readinessGate: 'off' })
    const interrupted = restarted.sessions.get('sess-a')
    expect(interrupted.state).toBe('interrupted')
    expect(interrupted.stateReason).toBe('server-restarted')
    expect(interrupted.interruptedAt).toBe(c2.session.checkpointedAt)
    expect(restarted.sessions.get('sess-b').state).toBe('interrupted')
    const reactivated = restarted.sessions.checkpoint('sess-a', {
      progress: 'recovered after restart',
    })
    expect(reactivated.session.state).toBe('active')
    expect(restarted.sessions.get('sess-a').state).toBe('active')
    expect(restarted.sessions.get('sess-b').state).toBe('interrupted')
  })

  it('round-trips sessions, checkpoints, refs and close idempotency through export/import', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'portable', spec: 'AC: portable' })
    await harness.ok('decision_append', { title: 'D1', body: 'decision body' })
    await harness.ok('session_start', {
      sessionId: 'sess-port',
      taskId: 'T1',
      branch: 'main',
      head: 'abc123',
      worktree: 'wt',
      versions: { node: '22' },
    })
    await harness.ok('session_checkpoint', {
      sessionId: 'sess-port',
      progress: 'checked point',
      files: ['src/a.ts'],
    })
    const closed = (await harness.ok('session_close', {
      sessionId: 'sess-port',
      idempotencyKey: 'close-port',
      outcome: 'portable outcome',
      handoffChanges: [{ name: 'next-up', body: 'continue portable' }],
      refs: ['D1', 'T1'],
      taskTransition: { status: 'in-progress' },
    })) as { session: { state: string }; outcome: string; refs: string[] }
    expect(closed.session.state).toBe('closed')
    const dump = (await harness.ok('harness_export')) as Record<string, unknown> & {
      sessions: Record<string, unknown>[]
      session_checkpoints: Record<string, unknown>[]
      session_refs: Record<string, unknown>[]
      session_close_requests: Record<string, unknown>[]
    }
    expect(dump.sessions).toHaveLength(1)
    expect(dump.session_checkpoints).toHaveLength(1)
    expect(dump.session_refs).toHaveLength(2)
    expect(dump.session_close_requests).toHaveLength(1)
    expect(JSON.stringify(dump.sessions)).not.toMatch(/[A-Za-z]:\\\\|\/abs\//)
    const text = JSON.stringify(dump)
    expect(text).toContain('"idempotency_key":"close-port"')
    await harness.ok('harness_import', { data: dump, mode: 'replace' })
    const got = (await harness.ok('session_get', { sessionId: 'sess-port' })) as {
      state: string
      checkpoints: { progress: string }[]
      refs: { ref: string }[]
      metadata: { versions: Record<string, string> }
    }
    expect(got.state).toBe('closed')
    expect(got.checkpoints[0]?.progress).toBe('checked point')
    expect(got.refs.map((row) => row.ref)).toEqual(['D1', 'T1'])
    expect(got.metadata.versions).toEqual({ node: '22' })
    const retried = (await harness.ok('session_close', {
      sessionId: 'sess-port',
      idempotencyKey: 'close-port',
      outcome: 'portable outcome',
      handoffChanges: [{ name: 'next-up', body: 'continue portable' }],
      refs: ['D1', 'T1'],
      taskTransition: { status: 'in-progress' },
    })) as { outcome: string; session: { state: string } }
    expect(retried.outcome).toBe('portable outcome')
    const log = (await harness.ok('session_log_list')) as { entries: { outcome: string }[] }
    expect(log.entries.filter((entry) => entry.outcome === 'portable outcome')).toHaveLength(1)

    const bad = structuredClone(dump)
    ;(bad.sessions[0] as Record<string, unknown>).workspace = '/abs/path'
    expect(await harness.err('harness_import', { data: bad, mode: 'replace' })).toContain(
      'safe relative',
    )
    const badRef = structuredClone(dump)
    badRef.session_refs = [
      { session_id: 'sess-port', ref: 'D999', created_at: '2026-12-01T00:00:00.000Z' },
    ]
    expect(await harness.err('harness_import', { data: badRef, mode: 'replace' })).toContain(
      'decision "D999"',
    )
    const badMeta = structuredClone(dump)
    ;(badMeta.sessions[0] as Record<string, unknown>).metadata = '{"files":["C:\\\\x"]}'
    expect(await harness.err('harness_import', { data: badMeta, mode: 'replace' })).toContain(
      'relative path',
    )
  })
})

describe('T24 session_resume', () => {
  it('selects caller session, otherwise active task, and exposes other active work and obligations', async () => {
    const spec = 'AC: resume returns bounded pending work'
    await harness.ok('task_create', { id: 'T1', title: 'active one', spec })
    await harness.ok('task_create', { id: 'T2', title: 'active two', spec })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('task_update', { id: 'T2', status: 'in-progress' })
    await harness.ok('session_start', {
      sessionId: 'sess-1',
      taskId: 'T1',
      branch: 'main',
      head: 'aaa111',
    })
    await harness.ok('session_start', {
      sessionId: 'sess-2',
      taskId: 'T2',
      branch: 'other',
      head: 'bbb222',
    })
    await harness.ok('session_checkpoint', { sessionId: 'sess-1', progress: 'half way' })
    await harness.ok('decision_append', { title: 'linked decision', body: 'body', taskId: 'T1' })
    await harness.ok('fact_add', {
      kind: 'insight',
      title: 'linked fact',
      body: 'body',
      taskId: 'T1',
    })
    await harness.ok('readiness_set', {
      taskId: 'T1',
      goal: 'resume T1',
      acceptance: spec,
      serves: ['T1', 'F1'],
      outOfScope: ['nothing'],
      commands: ['pnpm test', 'pnpm lint'],
    })
    await harness.ok('review_start', {
      taskId: 'T1',
      risk: 'low',
      headSha: 'aaa111',
      diffHash: 'diff-a',
      oracle: spec,
      reviewer: 'reviewer-a',
      freshContext: true,
      changedPaths: ['src/a.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await harness.ok('review_check', {
      ref: 'CR1',
      checks: [{ name: 'test', command: 'pnpm test', exitCode: 0 }],
    })
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'Continue T1 on branch main at head aaa111',
    })
    await harness.ok('session_log_add', {
      session: 's1',
      outcome: 'logged progress',
      taskId: 'T1',
      sessionId: 'sess-1',
    })

    const resume = (await harness.ok('session_resume')) as {
      operation: string
      project: { id: string; name: string }
      selection: { source: string; sessionId: string; taskId: string }
      boardState: string
      session: { id: string; state: string; branch: string } | null
      task: { id: string; status: string } | null
      handoff: { sections: { name: string; body: string }[] }
      next: { next: unknown; ready: unknown[]; blockedOn: unknown }
      blockers: unknown[]
      otherActive: { sessions: { id: string }[]; tasks: { id: string }[] }
      recentChanges: { sessionLog: unknown[]; checkpoints: unknown[]; decisions: unknown[] }
      relevantRefs: { ref: string; reason: string }[]
      obligations: {
        readiness: { canStart: boolean; latest: { commands: string[] } } | null
        review: {
          summary: { ref: string; canComplete: boolean } | null
          blockers: unknown[]
        } | null
        checks: { command: string; status: string }[]
      }
      drift: { hasDrift: boolean; status: string; unknown: string[] }
      handles: Record<string, string | null>
      truncated: boolean
    }
    expect(resume.operation).toBe('session_resume')
    expect(resume.project.id).toMatch(/^[0-9a-f-]{36}$/)
    expect(resume.selection.source).toBe('active-task')
    expect(resume.selection.taskId).toBe('T1')
    expect(resume.session?.id).toBe('sess-1')
    expect(resume.session?.branch).toBe('main')
    expect(resume.task?.id).toBe('T1')
    expect(resume.boardState).toBe('active')
    expect(resume.handoff.sections[0]?.body).toContain('Continue T1')
    expect(resume.otherActive.sessions.map((s) => s.id)).toEqual(['sess-2'])
    expect(resume.otherActive.tasks.map((t) => t.id)).toEqual(['T2'])
    expect(resume.recentChanges.sessionLog[0]).toMatchObject({ outcome: 'logged progress' })
    expect(resume.recentChanges.checkpoints[0]).toMatchObject({ progress: 'half way' })
    expect(resume.recentChanges.decisions[0]).toMatchObject({ ref: 'D1' })
    expect(resume.relevantRefs.map((ref) => ref.ref)).toEqual(expect.arrayContaining(['D1', 'F1']))
    expect(resume.obligations.readiness?.latest.commands).toEqual(['pnpm test', 'pnpm lint'])
    expect(resume.obligations.review?.summary?.ref).toBe('CR1')
    expect(resume.obligations.checks).toEqual([
      expect.objectContaining({ command: 'pnpm test', status: 'pass' }),
      expect.objectContaining({ command: 'pnpm lint', status: 'missing' }),
    ])
    expect(resume.drift.hasDrift).toBe(false)
    expect(resume.drift.unknown).toEqual(
      expect.arrayContaining(['branch', 'versions', 'files', 'taskRefs', 'reviewRefs']),
    )
    expect(resume.handles.handoff).toBe('handoff_get')

    const bySession = (await harness.ok('session_resume', { sessionId: 'sess-2' })) as {
      selection: { source: string; sessionId: string; taskId: string }
      task: { id: string }
      otherActive: { sessions: { id: string }[]; tasks: { id: string }[] }
    }
    expect(bySession.selection).toMatchObject({
      source: 'session',
      sessionId: 'sess-2',
      taskId: 'T2',
    })
    expect(bySession.task.id).toBe('T2')
    expect(bySession.otherActive.sessions.map((s) => s.id)).toEqual(['sess-1'])
    expect(bySession.otherActive.tasks.map((t) => t.id)).toEqual(['T1'])
    expect(await harness.err('session_resume', { sessionId: 'missing-session' })).toContain(
      'does not exist',
    )
  })

  it('covers empty, blocked, interrupted and completed boards and stays within the default byte ceiling', async () => {
    const empty = (await harness.ok('session_resume')) as {
      boardState: string
      session: unknown
      task: unknown
      next: { next: unknown }
      blockers: unknown[]
      drift: { hasDrift: boolean; status: string }
    }
    expect(empty.boardState).toBe('empty')
    expect(empty.session).toBeNull()
    expect(empty.task).toBeNull()
    expect(empty.next.next).toBeNull()
    expect(empty.blockers).toEqual([])
    expect(empty.drift.hasDrift).toBe(false)
    expect(empty.drift.status).toBe('unknown')

    await harness.ok('task_create', { id: 'T0', title: 'blocked task', spec: 'AC: blocked' })
    await harness.ok('task_update', {
      id: 'T0',
      status: 'blocked',
      blockedReason: 'waiting on fixture',
    })
    const blocked = (await harness.ok('session_resume')) as {
      boardState: string
      blockers: { taskId: string; blockedReason: string }[]
      next: { next: unknown; blockedOn: unknown }
    }
    expect(blocked.boardState).toBe('blocked')
    expect(blocked.blockers[0]).toMatchObject({ taskId: 'T0', blockedReason: 'waiting on fixture' })
    expect(blocked.next.next).toBeNull()

    await harness.ok('task_update', { id: 'T0', status: 'todo' })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    await harness.ok('session_start', {
      sessionId: 'sess-int',
      taskId: 'T0',
      branch: 'main',
      head: 'h1',
    })
    harness.db
      .prepare("UPDATE sessions SET runtime_id = 'dead-runtime' WHERE id = 'sess-int'")
      .run()
    const interrupted = (await harness.ok('session_resume')) as {
      boardState: string
      session: { id: string; state: string; interruptedAt: string } | null
      selection: { source: string }
    }
    expect(interrupted.session?.id).toBe('sess-int')
    expect(interrupted.session?.state).toBe('interrupted')
    expect(interrupted.session?.interruptedAt).not.toBeNull()
    expect(interrupted.boardState).toBe('interrupted')
    expect(interrupted.selection.source).toBe('active-task')

    await harness.ok('task_update', { id: 'T0', status: 'done' })
    const completed = (await harness.ok('session_resume')) as { boardState: string; task: unknown }
    expect(completed.boardState).toBe('completed')

    for (const index of [1, 2, 3, 4]) {
      await harness.ok('task_create', {
        id: `T${index}0`,
        title: `long ${'x'.repeat(150)} ${index}`,
        spec: 'AC: large',
      })
    }
    await harness.ok('handoff_set', { name: 'next-up', body: 'huge handoff '.repeat(250) })
    await harness.ok('handoff_set', { name: 'blockers', body: 'blocked detail '.repeat(200) })
    const text = await harness.okText('session_resume')
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(6000)
    const bounded = JSON.parse(text) as { truncated: boolean; handles: Record<string, unknown> }
    expect(bounded.handles).toMatchObject({ overview: 'overview', handoff: 'handoff_get' })
  })
})

describe('T25 session_close', () => {
  it('closes atomically with handoff, refs and gated task transition, replays identical retries and rejects conflicts', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'closable', spec: 'AC: close' })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('decision_append', { title: 'D1 close rule', body: 'body' })
    await harness.ok('fact_add', { kind: 'insight', title: 'F1 close fact', body: 'body' })
    await harness.ok('session_start', { sessionId: 'sess-close', taskId: 'T1', name: 'closer' })
    const args = {
      sessionId: 'sess-close',
      idempotencyKey: 'close-1',
      outcome: 'T1 closed atomically with D1 and F1',
      handoffChanges: [
        { name: 'last-completed', body: 'T1 implemented' },
        { name: 'next-up', body: 'follow up', mode: 'append' },
      ],
      refs: ['D1', 'F1', 'T1'],
      taskTransition: { status: 'done', headSha: 'head-1', diffHash: 'diff-1' },
    }
    const closed = (await harness.ok('session_close', args)) as {
      session: { id: string; state: string; closedAt: string; outcome: string }
      outcome: string
      closedAt: string
      idempotencyKey: string
      sessionLog: { id: number; sessionId: string; outcome: string; taskId: string }
      handoff: { sections: { name: string; body: string }[] }
      handoffChanges: { name: string; mode: string }[]
      refs: string[]
      task: { id: string; status: string; headSha: string } | null
      taskTransition: { taskId: string; status: string; headSha: string; diffHash: string } | null
    }
    expect(closed.session.state).toBe('closed')
    expect(closed.session.closedAt).toBe(closed.closedAt)
    expect(closed.session.outcome).toContain('atomically')
    expect(closed.sessionLog).toMatchObject({
      sessionId: 'sess-close',
      outcome: args.outcome,
      taskId: 'T1',
    })
    expect(closed.handoff.sections.map((s) => [s.name, s.body])).toEqual([
      ['last-completed', 'T1 implemented'],
      ['next-up', 'follow up'],
    ])
    expect(closed.refs).toEqual(['D1', 'F1', 'T1'])
    expect(closed.task).toMatchObject({ id: 'T1', status: 'done' })
    expect(closed.taskTransition).toMatchObject({ taskId: 'T1', status: 'done', headSha: 'head-1' })
    const detail = (await harness.ok('session_get', { sessionId: 'sess-close' })) as {
      refs: { ref: string }[]
    }
    expect(detail.refs.map((row) => row.ref)).toEqual(['D1', 'F1', 'T1'])

    const retried = await harness.ok('session_close', args)
    expect(retried).toEqual(closed)
    const log = (await harness.ok('session_log_list')) as { entries: { outcome: string }[] }
    expect(log.entries.filter((entry) => entry.outcome === args.outcome)).toHaveLength(1)

    const conflict = await harness.err('session_close', { ...args, outcome: 'different payload' })
    expect(conflict).toContain('idempotencyKey "close-1"')
    expect(conflict).toContain('different payload')
    expect(await harness.err('session_close', { ...args, idempotencyKey: 'close-2' })).toContain(
      'already closed',
    )
    expect(await harness.err('session_close', { ...args, sessionId: 'missing' })).toContain(
      'does not exist',
    )
    const badRef = await harness.err('session_close', {
      sessionId: 'missing',
      idempotencyKey: 'bad',
      outcome: 'x',
      refs: ['D999'],
    })
    expect(badRef).toContain('does not exist')
  })

  it('closes interrupted and blocked sessions without declaring completion', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'blocked work', spec: 'AC: blocked' })
    await harness.ok('task_update', {
      id: 'T1',
      status: 'blocked',
      blockedReason: 'needs fixtures',
    })
    await harness.ok('session_start', { sessionId: 'sess-blocked', taskId: 'T1' })
    harness.db
      .prepare("UPDATE sessions SET runtime_id = 'dead-runtime' WHERE id = 'sess-blocked'")
      .run()
    const before = (await harness.ok('session_resume', { sessionId: 'sess-blocked' })) as {
      session: { state: string }
    }
    expect(before.session.state).toBe('interrupted')
    const closed = (await harness.ok('session_close', {
      sessionId: 'sess-blocked',
      idempotencyKey: 'blocked-close',
      outcome: 'handed off blocked task without completion',
      handoffChanges: [{ name: 'blockers', body: 'T1 still blocked on fixtures' }],
    })) as { session: { state: string }; task: null; taskTransition: null }
    expect(closed.session.state).toBe('closed')
    expect(closed.task).toBeNull()
    expect(closed.taskTransition).toBeNull()
    const task = (await harness.ok('task_get', { id: 'T1' })) as {
      task: { status: string; blockedReason: string }
    }
    expect(task.task.status).toBe('blocked')
    expect(task.task.blockedReason).toBe('needs fixtures')
  })

  it('rolls back every write on injected failure and allows a clean retry', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'rollback', spec: 'AC: rollback' })
    await harness.ok('decision_append', { title: 'D1 rollback evidence', body: 'body' })
    await harness.ok('session_start', { sessionId: 'sess-rollback', taskId: 'T1' })
    const beforeLog = ((await harness.ok('session_log_list')) as { total: number }).total
    harness.db.exec(
      "CREATE TRIGGER fail_session_log BEFORE INSERT ON session_log BEGIN SELECT RAISE(ABORT, 'injected session close failure'); END",
    )
    const args = {
      sessionId: 'sess-rollback',
      idempotencyKey: 'rollback-1',
      outcome: 'should commit once trigger is gone',
      handoffChanges: [{ name: 'next-up', body: 'atomic retry' }],
      refs: ['D1', 'T1'],
      taskTransition: { status: 'in-progress' },
    }
    const failure = await harness.err('session_close', args)
    expect(failure).toContain('injected session close failure')
    const afterFailure = (await harness.ok('session_get', { sessionId: 'sess-rollback' })) as {
      state: string
      refs: unknown[]
    }
    expect(afterFailure.state).toBe('active')
    expect(afterFailure.refs).toEqual([])
    expect(((await harness.ok('handoff_get')) as { sections: unknown[] }).sections).toEqual([])
    const taskAfterFailure = (await harness.ok('task_get', { id: 'T1' })) as {
      task: { status: string }
    }
    expect(taskAfterFailure.task.status).toBe('todo')
    expect(((await harness.ok('session_log_list')) as { total: number }).total).toBe(beforeLog)
    expect(
      (
        harness.db
          .prepare('SELECT COUNT(*) AS n FROM session_close_requests WHERE session_id = ?')
          .get('sess-rollback') as { n: number }
      ).n,
    ).toBe(0)
    harness.db.exec('DROP TRIGGER fail_session_log')
    const succeeded = (await harness.ok('session_close', args)) as {
      session: { state: string }
      task: { status: string }
      refs: string[]
    }
    expect(succeeded.session.state).toBe('closed')
    expect(succeeded.task.status).toBe('in-progress')
    expect(succeeded.refs).toEqual(['D1', 'T1'])
    expect(((await harness.ok('session_log_list')) as { total: number }).total).toBe(beforeLog + 1)
    expect(
      ((await harness.ok('handoff_get')) as { sections: { name: string }[] }).sections[0]?.name,
    ).toBe('next-up')

    await harness.ok('session_start', { sessionId: 'sess-gate', taskId: 'T1' })
    await harness.dispose()
    harness = await createTestHarness({ reviewGate: 'enforce', readinessGate: 'off' })
    await harness.ok('task_create', { id: 'T2', title: 'gated done', spec: 'AC: gated' })
    await harness.ok('task_update', { id: 'T2', status: 'in-progress' })
    await harness.ok('session_start', { sessionId: 'sess-gated', taskId: 'T2' })
    const gated = await harness.err('session_close', {
      sessionId: 'sess-gated',
      idempotencyKey: 'gate-1',
      outcome: 'tries to complete without review',
      handoffChanges: [{ name: 'next-up', body: 'must roll back' }],
      taskTransition: { status: 'done' },
    })
    expect(gated).toContain('review-required')
    expect(
      ((await harness.ok('session_get', { sessionId: 'sess-gated' })) as { state: string }).state,
    ).toBe('active')
    expect(((await harness.ok('handoff_get')) as { sections: unknown[] }).sections).toEqual([])
    expect(((await harness.ok('session_log_list')) as { total: number }).total).toBe(0)
    const gatedBlocked = (await harness.ok('session_close', {
      sessionId: 'sess-gated',
      idempotencyKey: 'gate-1',
      outcome: 'park as blocked instead',
      taskTransition: { status: 'blocked', blockedReason: 'review gate blocks done' },
    })) as { session: { state: string }; task: { status: string } }
    expect(gatedBlocked.session.state).toBe('closed')
    expect(gatedBlocked.task.status).toBe('blocked')
  })
})

describe('T26 metadata drift', () => {
  it('flags supplied drift, outdated restart advice, missing files and stale refs without edits, and keeps unknown unknown', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'drift task', spec: 'AC: drift' })
    await harness.ok('task_create', { id: 'T2', title: 'other task', spec: 'AC: other' })
    await harness.ok('fact_add', { kind: 'insight', title: 'baseline fact', body: 'body' })
    await harness.ok('session_start', {
      sessionId: 'sess-drift',
      taskId: 'T1',
      workspace: 'project-a',
      branch: 'main',
      head: 'aaa1111',
      worktree: 'wt-1',
      versions: { node: '22.1.0' },
      capabilities: ['lint', 'test'],
      files: ['src/a.ts'],
    })
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'Restart on branch main at head aaa1111 in worktree wt-1; continue CR1 for T1.',
    })
    const beforeHandoff = await harness.ok('handoff_get')
    const beforeFacts = await harness.ok('search', { query: 'baseline fact' })
    const unknown = (await harness.ok('session_resume', { sessionId: 'sess-drift' })) as {
      drift: { hasDrift: boolean; status: string; unknown: string[]; items: unknown[] }
    }
    expect(unknown.drift.hasDrift).toBe(false)
    expect(unknown.drift.items).toEqual([])
    expect(unknown.drift.status).toBe('unknown')
    expect(unknown.drift.unknown).toEqual(
      expect.arrayContaining([
        'branch',
        'head',
        'worktree',
        'workspace',
        'files',
        'versions',
        'capabilities',
        'taskRefs',
        'reviewRefs',
      ]),
    )

    const metadata = {
      workspace: 'project-b',
      branch: 'feature/x',
      head: 'bbb2222',
      worktree: 'wt-2',
      files: [{ path: 'src/a.ts', exists: false }],
      missingFiles: ['src/b.ts'],
      versions: { node: '22.2.0' },
      capabilities: ['lint'],
      tasks: ['T2'],
      reviews: ['CR2'],
    }
    const drifted = (await harness.ok('session_resume', { sessionId: 'sess-drift', metadata })) as {
      drift: {
        hasDrift: boolean
        status: string
        readOnly: boolean
        items: { code: string; field: string; section?: string; path?: string; ref?: string }[]
        checks: Record<string, { status: string }>
      }
    }
    expect(drifted.drift.hasDrift).toBe(true)
    expect(drifted.drift.status).toBe('drift')
    expect(drifted.drift.readOnly).toBe(true)
    const codes = drifted.drift.items.map((item) => item.code)
    expect(codes).toEqual(
      expect.arrayContaining([
        'workspace-changed',
        'branch-changed',
        'head-changed',
        'worktree-changed',
        'missing-file',
        'version-changed',
        'capability-changed',
        'outdated-restart-advice',
        'stale-task-ref',
        'stale-review-ref',
      ]),
    )
    expect(
      drifted.drift.items.some(
        (item) => item.code === 'outdated-restart-advice' && item.section === 'next-up',
      ),
    ).toBe(true)
    expect(
      drifted.drift.items
        .filter((item) => item.code === 'missing-file')
        .map((item) => item.path)
        .sort(),
    ).toEqual(['src/a.ts', 'src/b.ts'])
    expect(drifted.drift.items.find((item) => item.code === 'stale-task-ref')?.ref).toBe('T1')
    expect(drifted.drift.items.find((item) => item.code === 'stale-review-ref')?.ref).toBe('CR1')
    expect(await harness.ok('handoff_get')).toEqual(beforeHandoff)
    expect(await harness.ok('search', { query: 'baseline fact' })).toEqual(beforeFacts)

    const topLevel = (await harness.ok('session_resume', {
      sessionId: 'sess-drift',
      branch: 'feature/x',
    })) as {
      drift: {
        items: { code: string }[]
        checks: { branch: { status: string }; head: { status: string } }
      }
    }
    expect(topLevel.drift.items.map((item) => item.code)).toEqual(
      expect.arrayContaining(['branch-changed', 'outdated-restart-advice']),
    )
    expect(topLevel.drift.checks.branch.status).toBe('drift')
    expect(topLevel.drift.checks.head.status).toBe('unknown')

    const doctor = (await harness.ok('project_doctor', { metadata })) as {
      checks: { id: string; status: string; count: number }[]
      drift: { hasDrift: boolean; items: unknown[] }
      healthy: boolean
    }
    expect(doctor.drift.hasDrift).toBe(true)
    expect(doctor.drift.items.length).toBeGreaterThan(0)
    expect(doctor.checks.find((check) => check.id === 'session-drift')).toMatchObject({
      status: 'warn',
      count: doctor.drift.items.length,
    })
    const doctorNoMeta = (await harness.ok('project_doctor')) as {
      checks: { id: string; status: string }[]
      drift: { hasDrift: boolean; items: unknown[]; unknown: string[] }
    }
    expect(doctorNoMeta.drift.hasDrift).toBe(false)
    expect(doctorNoMeta.drift.items).toEqual([])
    expect(doctorNoMeta.checks.find((check) => check.id === 'session-drift')?.status).toBe('ok')
    expect(
      await harness.err('session_resume', { sessionId: 'sess-drift', branch: '/abs/branch' }),
    ).toContain('safe relative')
    expect(await harness.err('project_doctor', { metadata: { files: ['../escape'] } })).toContain(
      'relative path',
    )
  })
})

type RaceWorkerMessage =
  | { type: 'ready' }
  | { type: 'locked' }
  | { type: 'begin-attempt' }
  | { type: 'result'; ok: true; [key: string]: unknown }
  | { type: 'result'; ok: false; error: { name: string; message: string } }

function startRaceWorker(data: Record<string, unknown>): {
  waitFor: (type: RaceWorkerMessage['type']) => Promise<RaceWorkerMessage>
  result: () => Promise<Extract<RaceWorkerMessage, { type: 'result' }>>
  dispose: () => Promise<void>
} {
  const worker = new Worker(new URL('./helpers/concurrency-worker.mjs', import.meta.url), {
    execArgv: [],
    workerData: data,
  })
  const queue: RaceWorkerMessage[] = []
  const waiters: {
    predicate: (message: RaceWorkerMessage) => boolean
    resolve: (message: RaceWorkerMessage) => void
    reject: (error: Error) => void
  }[] = []
  let failure: Error | null = null
  let exited = false
  worker.on('message', (raw) => {
    const message = raw as RaceWorkerMessage
    const index = waiters.findIndex((waiter) => waiter.predicate(message))
    if (index === -1) {
      queue.push(message)
      return
    }
    const [waiter] = waiters.splice(index, 1)
    waiter?.resolve(message)
  })
  worker.on('error', (error) => {
    failure = error
    for (const waiter of waiters.splice(0)) waiter.reject(error)
  })
  worker.on('exit', () => {
    exited = true
  })
  const next = (predicate: (message: RaceWorkerMessage) => boolean): Promise<RaceWorkerMessage> => {
    const index = queue.findIndex(predicate)
    if (index !== -1) {
      const [message] = queue.splice(index, 1)
      if (message !== undefined) return Promise.resolve(message)
    }
    if (failure !== null) return Promise.reject(failure)
    if (exited) return Promise.reject(new Error('race worker exited before message'))
    return new Promise((resolve, reject) => waiters.push({ predicate, resolve, reject }))
  }
  return {
    waitFor: (type) => next((message) => message.type === type),
    result: async () => {
      const message = await next((candidate) => candidate.type === 'result')
      if (message.type !== 'result') throw new Error('expected result')
      return message
    },
    dispose: async () => {
      await worker.terminate().catch(() => undefined)
    },
  }
}

function releaseRaceGate(buffer: SharedArrayBuffer): void {
  const view = new Int32Array(buffer)
  Atomics.store(view, 0, 1)
  Atomics.notify(view, 0, 4)
}

describe('T23/T25 review fixes', () => {
  it('prevents a racing checkpoint from reopening a closed session and keeps close idempotent', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'kilo-session-race-'))
    const dbPath = path.join(dir, 'harness.db')
    try {
      const db = openDatabase(dbPath)
      try {
        const store = createHarnessStore(db, {
          reviewGate: 'off',
          readinessGate: 'off',
          runtimeId: 'main-runtime',
        })
        store.tasks.create({ id: 'T1', title: 'race task', spec: 'AC: race' })
        store.sessions.start({ sessionId: 'sess-race', taskId: 'T1' })
      } finally {
        closeDatabase(db)
      }
      const closeRelease = new SharedArrayBuffer(4)
      const checkpointStart = new SharedArrayBuffer(4)
      const closeArgs = {
        sessionId: 'sess-race',
        idempotencyKey: 'race-close-1',
        outcome: 'race close outcome',
      }
      const checkpointWorker = startRaceWorker({
        action: 'session-checkpoint',
        dbPath,
        role: 'second',
        sessionId: 'sess-race',
        progress: 'late checkpoint must not reopen',
        startGate: checkpointStart,
      })
      await checkpointWorker.waitFor('ready')
      const closeWorker = startRaceWorker({
        action: 'session-close',
        dbPath,
        role: 'first',
        releaseGate: closeRelease,
        args: closeArgs,
      })
      await closeWorker.waitFor('ready')
      await closeWorker.waitFor('locked')
      releaseRaceGate(checkpointStart)
      await checkpointWorker.waitFor('begin-attempt')
      releaseRaceGate(closeRelease)
      const closeResult = await closeWorker.result()
      expect(closeResult.ok).toBe(true)
      const checkpointResult = await checkpointWorker.result()
      expect(checkpointResult.ok).toBe(false)
      if (checkpointResult.ok === false) {
        expect(checkpointResult.error.message).toContain(
          'closed; cannot checkpoint a closed session',
        )
      }
      await closeWorker.dispose()
      await checkpointWorker.dispose()

      const verifyDb = openDatabase(dbPath)
      try {
        const store = createHarnessStore(verifyDb, {
          reviewGate: 'off',
          readinessGate: 'off',
          runtimeId: 'verify-runtime',
        })
        const closed = store.sessions.get('sess-race')
        expect(closed.state).toBe('closed')
        expect(closed.checkpoints).toHaveLength(0)
        expect(closed.checkpointedAt).toBeNull()
        expect(closed.outcome).toBe('race close outcome')
        expect(() => store.sessions.checkpoint('sess-race', { progress: 'still closed' })).toThrow(
          /closed; cannot checkpoint a closed session/,
        )
        const replayed = store.sessions.findCloseRequest('sess-race', 'race-close-1')
        expect(replayed).not.toBeNull()
        const replay = closeSession(store, closeArgs)
        expect(replay.session.state).toBe('closed')
        expect(replay.outcome).toBe('race close outcome')
        expect(replay.idempotencyKey).toBe('race-close-1')
        expect(() => closeSession(store, { ...closeArgs, outcome: 'conflicting outcome' })).toThrow(
          /already used for session "sess-race" with a different payload/,
        )
        const logCount = (
          verifyDb
            .prepare('SELECT COUNT(*) AS n FROM session_log WHERE session_id = ?')
            .get('sess-race') as { n: number }
        ).n
        expect(logCount).toBe(1)
      } finally {
        closeDatabase(verifyDb)
      }
      const replayDb = openDatabase(dbPath)
      try {
        const store = createHarnessStore(replayDb, {
          reviewGate: 'off',
          readinessGate: 'off',
          runtimeId: 'replay-runtime',
        })
        const replay = store.sessions.findCloseRequest('sess-race', 'race-close-1')
        expect(replay?.responseJson).toContain('race close outcome')
        const logCount = (
          replayDb
            .prepare('SELECT COUNT(*) AS n FROM session_log WHERE session_id = ?')
            .get('sess-race') as { n: number }
        ).n
        expect(logCount).toBe(1)
      } finally {
        closeDatabase(replayDb)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  }, 30_000)

  it('validates session names and file labels identically on start and import, supports file maps, and canonicalizes entity refs', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'labels', spec: 'AC: labels' })
    await harness.ok('fact_add', {
      kind: 'note',
      title: 'storage fact',
      body: 'storage layer detail',
      links: [{ rel: 'affects', dst: 'entity:Storage-Layer' }],
    })
    for (const bad of ['C:\\repo', 'foo\\bar', '../escape', '/abs/repo', '~/home']) {
      expect(await harness.err('session_start', { sessionId: 'bad-name', name: bad })).toContain(
        'safe relative',
      )
    }
    expect(
      await harness.err('session_start', {
        sessionId: 'bad-files',
        files: { '../escape.ts': true },
      }),
    ).toContain('relative path')
    const started = (await harness.ok('session_start', {
      sessionId: 'sess-labels',
      name: 'worker one',
      taskId: 'T1',
      workspace: 'project-a',
      branch: 'feature/safe',
      head: 'abc1234',
      worktree: 'wt-safe',
      files: {
        'src/a.ts': true,
        'src/b.ts': 'missing',
        'src/c.ts': 'unknown',
      },
    })) as {
      name: string
      metadata: { files: { path: string; exists: boolean | null }[] }
    }
    expect(started.name).toBe('worker one')
    expect(started.metadata.files).toEqual([
      { path: 'src/a.ts', exists: true },
      { path: 'src/b.ts', exists: false },
      { path: 'src/c.ts', exists: null },
    ])
    const checkpoint = (await harness.ok('session_checkpoint', {
      sessionId: 'sess-labels',
      progress: 'file map checkpoint',
      files: { 'src/d.ts': true, 'src/e.ts': 'unknown' },
    })) as { session: { metadata: { files: { path: string; exists: boolean | null }[] } } }
    expect(checkpoint.session.metadata.files).toEqual([
      { path: 'src/d.ts', exists: true },
      { path: 'src/e.ts', exists: null },
    ])
    const closed = (await harness.ok('session_close', {
      sessionId: 'sess-labels',
      idempotencyKey: 'labels-close',
      outcome: 'closed with entity ref',
      refs: ['entity:Storage-Layer', 'T1'],
      handoffChanges: { 'next-up': 'continue safe labels' },
      taskTransition: { status: 'blocked', blockedReason: 'parked' },
    })) as { refs: string[]; session: { name: string } }
    expect(closed.refs).toEqual(['entity:storage-layer', 'T1'])
    expect(closed.session.name).toBe('worker one')
    const dump = (await harness.ok('harness_export')) as Record<string, unknown>
    await harness.ok('harness_import', { data: dump, mode: 'replace' })
    const got = (await harness.ok('session_get', { sessionId: 'sess-labels' })) as {
      name: string
      refs: { ref: string }[]
      metadata: { files: { path: string; exists: boolean | null }[] }
      checkpoints: { metadata: { files: { path: string; exists: boolean | null }[] } }[]
    }
    expect(got.name).toBe('worker one')
    expect(got.refs.map((row) => row.ref).sort()).toEqual(['T1', 'entity:storage-layer'])
    expect(got.metadata.files).toEqual([
      { path: 'src/d.ts', exists: true },
      { path: 'src/e.ts', exists: null },
    ])
    const badDump = structuredClone(dump) as Record<string, unknown> & {
      sessions: Record<string, unknown>[]
    }
    badDump.sessions[0] = { ...badDump.sessions[0], name: 'C:\\repo' }
    expect(await harness.err('harness_import', { data: badDump, mode: 'replace' })).toContain(
      'safe relative',
    )
  })
})

describe('T24/T26 review fixes', () => {
  it('keeps resume within hard 6000 and 512 byte budgets with max metadata', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'max metadata', spec: 'AC: budget' })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    const versions: Record<string, string> = {}
    for (let index = 0; index < 50; index++) {
      versions[`tool-version-${index}`] = `v${index}-${'v'.repeat(90)}`
    }
    const capabilities = Array.from({ length: 100 }, (_, index) => `cap-${index}-${'c'.repeat(60)}`)
    const files = Array.from({ length: 200 }, (_, index) => ({
      path: `src/dir/file-${index}-${'f'.repeat(40)}.ts`,
      exists: index % 3 === 0 ? false : index % 3 === 1 ? true : null,
    }))
    await harness.ok('session_start', {
      sessionId: 'sess-max-meta',
      taskId: 'T1',
      workspace: 'project',
      branch: 'feature/x',
      head: 'a'.repeat(40),
      worktree: 'wt-1',
      metadata: { versions, capabilities, files },
    })
    await harness.ok('session_checkpoint', {
      sessionId: 'sess-max-meta',
      progress: 'max metadata checkpoint',
      metadata: { versions, capabilities, files },
    })
    for (const budget of [6000, 512]) {
      const text = await harness.okText('session_resume', { sessionId: 'sess-max-meta', budget })
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(budget)
      const parsed = JSON.parse(text) as {
        operation: string
        project: { id: string }
        selection: { source: string }
        session: { id: string; state: string; metadata?: Record<string, unknown> } | null
        handles: Record<string, string>
        truncated: boolean
      }
      expect(parsed.operation).toBe('session_resume')
      expect(parsed.project.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(parsed.selection.source).toBe('session')
      expect(parsed.session?.id).toBe('sess-max-meta')
      expect(parsed.session?.state).toBe('active')
      expect(parsed.handles.overview).toBe('overview')
      if (budget === 6000) {
        expect(parsed.session?.metadata?.versionsTruncated).toBe(true)
        expect(parsed.session?.metadata?.capabilitiesTruncated).toBe(true)
        expect(parsed.session?.metadata?.filesTruncated).toBe(true)
        const summary = parsed.session?.metadata as {
          versions: Record<string, string>
          capabilities: string[]
          files: unknown[]
        }
        expect(Object.keys(summary.versions).length).toBeLessThanOrEqual(5)
        expect(summary.capabilities.length).toBeLessThanOrEqual(5)
        expect(summary.files.length).toBeLessThanOrEqual(5)
      } else {
        expect(parsed.truncated).toBe(true)
      }
    }
    const generated = (await harness.ok('session_start', {
      taskId: 'T1',
      metadata: { versions, capabilities, files },
    })) as { id: string }
    const text = await harness.okText('session_resume', { sessionId: generated.id, budget: 512 })
    expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(512)
    expect(JSON.parse(text).handles).toBeTypeOf('object')
  })

  it('flags stale task/review metadata for any referenced ref and status/phase/taskId mismatch', async () => {
    const spec = 'AC: drift refs'
    await harness.ok('task_create', { id: 'T1', title: 'primary', spec })
    await harness.ok('task_create', { id: 'T2', title: 'secondary', spec })
    await harness.ok('task_create', { id: 'T3', title: 'archived target', spec })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('review_start', {
      taskId: 'T1',
      risk: 'low',
      headSha: 'head-1',
      diffHash: 'diff-1',
      oracle: spec,
      reviewer: 'reviewer',
      freshContext: true,
      changedPaths: ['src/a.ts'],
      linesChanged: 10,
      riskJustification: 'test fixture: scoped low-risk review',
    })
    await harness.ok('session_start', {
      sessionId: 'sess-refs',
      taskId: 'T1',
      branch: 'main',
      head: 'head-1',
    })
    await harness.ok('handoff_set', { name: 'next-up', body: 'Continue T2, T3 and CR1 next.' })
    await harness.ok('task_delete', { id: 'T3' })

    const staleTask = (await harness.ok('session_resume', {
      sessionId: 'sess-refs',
      metadata: {
        tasks: [
          { id: 'T1', status: 'in-progress', archived: false },
          { id: 'T2', status: 'done' },
          { id: 'T3', archived: false, status: 'todo' },
        ],
      },
    })) as { drift: { items: { code: string; ref?: string; message: string }[] } }
    const staleTaskItems = staleTask.drift.items.filter((item) => item.code === 'stale-task-ref')
    expect(staleTaskItems.map((item) => item.ref).sort()).toEqual(['T2', 'T3'])
    expect(staleTaskItems.find((item) => item.ref === 'T2')?.message).toContain('done')
    expect(staleTaskItems.find((item) => item.ref === 'T3')?.message).toContain('archived')

    const statusMismatch = (await harness.ok('session_resume', {
      sessionId: 'sess-refs',
      metadata: {
        tasks: [{ id: 'T2', status: 'in-progress' }],
      },
    })) as { drift: { items: { code: string; ref?: string; message: string }[] } }
    expect(statusMismatch.drift.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'stale-task-ref',
          ref: 'T2',
          message: expect.stringContaining('status mismatch'),
        }),
      ]),
    )

    for (const reviewMeta of [
      { ref: 'CR1', status: 'revoked' },
      { ref: 'CR1', phase: 'abandoned' },
      { ref: 'CR1', revoked: true },
      { ref: 'CR1', taskId: 'T2' },
      { ref: 'CR1', phase: 'hunting', taskId: 'T1', headSha: 'head-1', status: 'verified' },
    ]) {
      const result = (await harness.ok('session_resume', {
        sessionId: 'sess-refs',
        metadata: { reviews: [reviewMeta] },
      })) as { drift: { items: { code: string; ref?: string; message: string }[] } }
      expect(result.drift.items).toEqual(
        expect.arrayContaining([expect.objectContaining({ code: 'stale-review-ref', ref: 'CR1' })]),
      )
    }
    const headStale = (await harness.ok('session_resume', {
      sessionId: 'sess-refs',
      metadata: { head: 'head-2', reviews: [{ ref: 'CR1', taskId: 'T1' }] },
    })) as { drift: { items: { code: string; ref?: string; message: string }[] } }
    expect(headStale.drift.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'stale-review-ref',
          ref: 'CR1',
          message: expect.stringContaining('stale head'),
        }),
      ]),
    )
  })

  it('keeps file metadata unknown unless supplied exists:false and tests partial file metadata', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'files drift', spec: 'AC: files' })
    await harness.ok('session_start', {
      sessionId: 'sess-files',
      taskId: 'T1',
      files: ['src/a.ts', 'src/b.ts'],
    })
    const unknown = (await harness.ok('session_resume', {
      sessionId: 'sess-files',
      metadata: {
        files: [
          { path: 'src/a.ts', exists: null },
          { path: 'src/b.ts', exists: true },
        ],
      },
    })) as {
      drift: {
        items: { code: string; path?: string }[]
        checks: { files: { status: string; missing?: string[]; unknown?: string[] } }
      }
    }
    expect(unknown.drift.items).toEqual([])
    expect(unknown.drift.checks.files.status).toBe('unknown')
    expect(unknown.drift.checks.files.missing).toBeUndefined()
    expect(unknown.drift.checks.files.unknown).toEqual(['src/a.ts'])

    const partial = (await harness.ok('session_resume', {
      sessionId: 'sess-files',
      metadata: { files: [{ path: 'src/a.ts', exists: false }] },
    })) as {
      drift: {
        items: { code: string; path?: string }[]
        checks: { files: { status: string; missing?: string[]; unknown?: string[] } }
      }
    }
    expect(partial.drift.items.map((item) => [item.code, item.path])).toEqual([
      ['missing-file', 'src/a.ts'],
    ])
    expect(partial.drift.checks.files.missing).toEqual(['src/a.ts'])
    expect(partial.drift.checks.files.unknown).toEqual(['src/b.ts'])

    const partialPresent = (await harness.ok('session_resume', {
      sessionId: 'sess-files',
      metadata: { files: [{ path: 'src/a.ts', exists: true }] },
    })) as {
      drift: {
        items: { code: string }[]
        checks: { files: { status: string; missing?: string[]; unknown?: string[] } }
      }
    }
    expect(partialPresent.drift.items.some((item) => item.code === 'missing-file')).toBe(false)
    expect(partialPresent.drift.checks.files.status).toBe('unknown')
    expect(partialPresent.drift.checks.files.missing).toBeUndefined()
    expect(partialPresent.drift.checks.files.unknown).toEqual(['src/b.ts'])

    const mapUnknown = (await harness.ok('session_resume', {
      sessionId: 'sess-files',
      metadata: {
        files: { 'src/a.ts': 'unknown', 'src/b.ts': 'present' },
        missingFiles: ['src/c.ts'],
      },
    })) as {
      drift: {
        items: { code: string; path?: string }[]
        checks: { files: { status: string; missing?: string[]; unknown?: string[] } }
      }
    }
    expect(mapUnknown.drift.items.map((item) => [item.code, item.path])).toEqual([
      ['missing-file', 'src/c.ts'],
    ])
    expect(mapUnknown.drift.checks.files.missing).toEqual(['src/c.ts'])
    expect(mapUnknown.drift.checks.files.unknown).toEqual(['src/a.ts'])
  })

  it('compares restart advice only against supplied structured metadata or explicit restart metadata', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'advice drift', spec: 'AC: advice' })
    await harness.ok('session_start', {
      sessionId: 'sess-advice',
      taskId: 'T1',
      branch: 'main',
      head: 'aaa1111',
      worktree: 'wt-1',
    })
    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'We should branch soon; head count looks fine and worktree strategy is open.',
    })
    const genericNoMeta = (await harness.ok('session_resume', { sessionId: 'sess-advice' })) as {
      drift: { items: { code: string }[]; checks: { restartAdvice: { status: string } } }
    }
    expect(genericNoMeta.drift.items.some((item) => item.code === 'outdated-restart-advice')).toBe(
      false,
    )
    expect(genericNoMeta.drift.checks.restartAdvice.status).toBe('unknown')
    const genericWithMeta = (await harness.ok('session_resume', {
      sessionId: 'sess-advice',
      metadata: { branch: 'feature/x' },
    })) as { drift: { items: { code: string }[] } }
    expect(
      genericWithMeta.drift.items.some((item) => item.code === 'outdated-restart-advice'),
    ).toBe(false)

    await harness.ok('handoff_set', {
      name: 'next-up',
      body: 'Restart on branch main at head aaa1111 in worktree wt-1.',
    })
    const noMeta = (await harness.ok('session_resume', { sessionId: 'sess-advice' })) as {
      drift: { items: { code: string }[]; checks: { restartAdvice: { status: string } } }
    }
    expect(noMeta.drift.items.some((item) => item.code === 'outdated-restart-advice')).toBe(false)
    expect(noMeta.drift.checks.restartAdvice.status).toBe('unknown')

    const unknownBranch = (await harness.ok('session_resume', {
      sessionId: 'sess-advice',
      metadata: { head: 'bbb2222' },
    })) as {
      drift: { items: { code: string; field?: string }[] }
    }
    const adviceItems = unknownBranch.drift.items.filter(
      (item) => item.code === 'outdated-restart-advice',
    )
    expect(adviceItems.map((item) => item.field)).toEqual(['head'])
    expect(adviceItems.some((item) => item.field === 'branch')).toBe(false)

    const supplied = (await harness.ok('session_resume', {
      sessionId: 'sess-advice',
      metadata: { branch: 'feature/x', head: 'bbb2222', worktree: 'wt-2' },
    })) as { drift: { items: { code: string; field?: string }[] } }
    expect(
      supplied.drift.items
        .filter((item) => item.code === 'outdated-restart-advice')
        .map((item) => item.field)
        .sort(),
    ).toEqual(['branch', 'head', 'worktree'])

    const explicit = (await harness.ok('session_resume', {
      sessionId: 'sess-advice',
      metadata: {
        branch: 'feature/x',
        head: 'bbb2222',
        restartAdvice: { branch: 'main', head: 'aaa1111' },
      },
    })) as {
      drift: {
        items: { code: string; field?: string; section?: string }[]
        checks: { restartAdvice: { status: string; outdated?: { section: string }[] } }
      }
    }
    expect(explicit.drift.checks.restartAdvice.status).toBe('drift')
    expect(explicit.drift.items.filter((item) => item.code === 'outdated-restart-advice')).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: 'branch', section: 'restartAdvice' }),
        expect.objectContaining({ field: 'head', section: 'restartAdvice' }),
      ]),
    )
    const expected = (await harness.ok('session_resume', {
      sessionId: 'sess-advice',
      metadata: { restart: { branch: 'feature/x', head: 'bbb2222' } },
    })) as { drift: { items: { code: string; field?: string }[] } }
    expect(
      expected.drift.items
        .filter((item) => item.code === 'outdated-restart-advice')
        .map((item) => item.field)
        .sort(),
    ).toEqual(['branch', 'head'])
  })

  it('doctor drift prefers newest non-closed session and marks closed fallback', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'doctor active', spec: 'AC: doctor' })
    await harness.ok('task_create', { id: 'T2', title: 'doctor closed', spec: 'AC: doctor' })
    await harness.ok('session_start', {
      sessionId: 'sess-old-active',
      taskId: 'T1',
      branch: 'main',
      head: 'head-1',
    })
    harness.db
      .prepare(
        "UPDATE sessions SET started_at = '2026-01-01T00:00:00.000Z' WHERE id = 'sess-old-active'",
      )
      .run()
    await harness.ok('session_start', {
      sessionId: 'sess-new-closed',
      taskId: 'T2',
      branch: 'other',
      head: 'head-2',
    })
    await harness.ok('session_close', {
      sessionId: 'sess-new-closed',
      idempotencyKey: 'doctor-close',
      outcome: 'closed newer session',
    })
    const activeDoctor = (await harness.ok('project_doctor', {
      metadata: { branch: 'feature/x' },
    })) as {
      drift: {
        subject?: { sessionId: string | null; state: string | null; fallbackClosed: boolean }
        fallbackClosed?: boolean
        items: { code: string }[]
      }
      checks: { id: string; counts?: Record<string, number>; message?: string }[]
    }
    expect(activeDoctor.drift.subject).toMatchObject({
      sessionId: 'sess-old-active',
      state: 'active',
      fallbackClosed: false,
    })
    expect(activeDoctor.drift.fallbackClosed).toBe(false)
    expect(
      activeDoctor.checks.find((check) => check.id === 'session-drift')?.counts?.fallbackClosed,
    ).toBe(0)

    await harness.ok('session_close', {
      sessionId: 'sess-old-active',
      idempotencyKey: 'doctor-close-active',
      outcome: 'closed older active too',
    })
    const closedDoctor = (await harness.ok('project_doctor', {
      metadata: { branch: 'feature/x' },
    })) as {
      drift: {
        subject?: { sessionId: string | null; state: string | null; fallbackClosed: boolean }
        fallbackClosed?: boolean
      }
      checks: { id: string; counts?: Record<string, number>; message?: string }[]
    }
    expect(closedDoctor.drift.subject?.fallbackClosed).toBe(true)
    expect(closedDoctor.drift.subject?.state).toBe('closed')
    expect(closedDoctor.drift.fallbackClosed).toBe(true)
    const driftCheck = closedDoctor.checks.find((check) => check.id === 'session-drift')
    expect(driftCheck?.counts?.fallbackClosed).toBe(1)
    expect(driftCheck?.message).toContain('closed-session fallback')
  })
})

describe('final verification majors', () => {
  it('enforces the resume byte ceiling for max-length session and task ids even when interrupted', async () => {
    const slug = `a${'b'.repeat(47)}`
    const sessionId = 's'.repeat(64)
    await harness.ok('task_create', { id: slug, title: 'long slug task', spec: 'AC: long slug' })
    await harness.ok('task_update', { id: slug, status: 'in-progress' })
    await harness.ok('session_start', {
      sessionId,
      taskId: slug,
      workspace: 'project',
      branch: 'feature/x',
      head: 'h'.repeat(40),
      worktree: 'wt-1',
      versions: { node: '22.1.0' },
      capabilities: ['lint', 'test'],
      files: ['src/a.ts'],
    })
    harness.db
      .prepare("UPDATE sessions SET runtime_id = 'dead-runtime' WHERE id = ?")
      .run(sessionId)
    for (const budget of [512, 512, 6000]) {
      const text = await harness.okText('session_resume', { sessionId, budget })
      expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(budget)
      const parsed = JSON.parse(text) as {
        operation: string
        project: { id: string }
        selection: { source: string }
        session: { id: string; state: string } | null
        task: { id: string; status?: string } | null
        handles: Record<string, unknown>
        truncated: boolean
      }
      expect(parsed.operation).toBe('session_resume')
      expect(parsed.project.id).toMatch(/^[0-9a-f-]{36}$/)
      expect(parsed.selection.source).toBe('session')
      expect(parsed.session?.id).toBe(sessionId)
      expect(parsed.session?.state).toBe('interrupted')
      expect(parsed.task?.id).toBe(slug)
      expect(parsed.handles).toBeTypeOf('object')
      expect(parsed.handles.overview).toBe('overview')
      if (budget === 512) expect(parsed.truncated).toBe(true)
    }
    const activeTaskText = await harness.okText('session_resume', { budget: 512 })
    expect(Buffer.byteLength(activeTaskText, 'utf8')).toBeLessThanOrEqual(512)
    const activeTaskParsed = JSON.parse(activeTaskText) as {
      operation: string
      selection: { source: string }
      session: { id: string; state: string } | null
      task: { id: string } | null
      truncated: boolean
    }
    expect(activeTaskParsed.operation).toBe('session_resume')
    expect(activeTaskParsed.selection.source).toBe('active-task')
    expect(activeTaskParsed.session?.id).toBe(sessionId)
    expect(activeTaskParsed.session?.state).toBe('interrupted')
    expect(activeTaskParsed.task?.id).toBe(slug)
    expect(activeTaskParsed.truncated).toBe(true)
  })

  it('flags absent-store referenced task and review metadata while absent metadata stays unknown', async () => {
    await harness.ok('task_create', { id: 'T1', title: 'present task', spec: 'AC: present' })
    await harness.ok('session_start', {
      sessionId: 'sess-absent-refs',
      taskId: 'T1',
      branch: 'main',
      head: 'head-1',
    })
    await harness.ok('handoff_set', { name: 'next-up', body: 'Continue T999 and CR999 next.' })
    const withoutMetadata = (await harness.ok('session_resume', {
      sessionId: 'sess-absent-refs',
    })) as {
      drift: {
        hasDrift: boolean
        status: string
        items: { code: string }[]
        checks: { taskRefs: { status: string }; reviewRefs: { status: string } }
      }
    }
    expect(withoutMetadata.drift.hasDrift).toBe(false)
    expect(withoutMetadata.drift.items).toEqual([])
    expect(withoutMetadata.drift.checks.taskRefs.status).toBe('unknown')
    expect(withoutMetadata.drift.checks.reviewRefs.status).toBe('unknown')
    expect(withoutMetadata.drift.status).toBe('unknown')

    const metadata = {
      branch: 'main',
      head: 'head-1',
      tasks: [
        { id: 'T1', status: 'todo', archived: false },
        { id: 'T999', status: 'in-progress', archived: false },
      ],
      reviews: [
        { ref: 'CR999', phase: 'hunting', status: 'active', taskId: 'T1', headSha: 'head-1' },
      ],
    }
    const withMetadata = (await harness.ok('session_resume', {
      sessionId: 'sess-absent-refs',
      metadata,
    })) as {
      drift: {
        hasDrift: boolean
        status: string
        items: { code: string; ref?: string; message: string }[]
        checks: { taskRefs: { status: string }; reviewRefs: { status: string } }
      }
    }
    expect(withMetadata.drift.hasDrift).toBe(true)
    expect(withMetadata.drift.status).toBe('drift')
    expect(withMetadata.drift.checks.taskRefs.status).toBe('drift')
    expect(withMetadata.drift.checks.reviewRefs.status).toBe('drift')
    expect(withMetadata.drift.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          code: 'stale-task-ref',
          ref: 'T999',
          message: expect.stringContaining('absent from store'),
        }),
        expect.objectContaining({
          code: 'stale-review-ref',
          ref: 'CR999',
          message: expect.stringContaining('absent from store'),
        }),
      ]),
    )
    const doctor = (await harness.ok('project_doctor', { metadata })) as {
      drift: { hasDrift: boolean; items: { code: string; ref?: string }[] }
      checks: { id: string; status: string }[]
    }
    expect(doctor.drift.hasDrift).toBe(true)
    expect(doctor.drift.items).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ code: 'stale-task-ref', ref: 'T999' }),
        expect.objectContaining({ code: 'stale-review-ref', ref: 'CR999' }),
      ]),
    )
    expect(doctor.checks.find((check) => check.id === 'session-drift')?.status).toBe('warn')
  })
})
