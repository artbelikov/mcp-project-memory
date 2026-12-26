import { execFile } from 'node:child_process'
import { existsSync, watch } from 'node:fs'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { describe, expect, it } from 'vitest'
import { SERVER_NAME, SERVER_VERSION } from '../src/config.js'
import { SERVER_INSTRUCTIONS } from '../src/mcp/server.js'
import { PROFILE_CAPABILITIES } from '../src/profiles.js'
import type { Task, TaskDetail } from '../src/repositories/tasks.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const builtEntry = path.join(repoRoot, 'dist', 'index.js')

type StdioSession = {
  client: Client
  stderr: () => string
  close: () => Promise<void>
}

async function startStdioServer(
  dataDir: string,
  env: Record<string, string> = {},
): Promise<StdioSession> {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [builtEntry],
    cwd: repoRoot,
    env: { DATA_DIR: dataDir, ...env },
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk: Buffer | string) => {
    stderr += chunk.toString()
  })
  const client = new Client({ name: 'stdio-test-client', version: '0.0.0' })
  try {
    await client.connect(transport)
  } catch (error) {
    await transport.close().catch(() => {})
    throw error
  }
  let closed = false
  return {
    client,
    stderr: () => stderr,
    close: async () => {
      if (closed) return
      closed = true
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    },
  }
}

function textOf(result: CallToolResult): string {
  const block = result.content?.[0]
  if (block === undefined || block.type !== 'text') {
    throw new Error('tool returned no text content')
  }
  return block.text
}

async function call(
  session: StdioSession,
  name: string,
  args: Record<string, unknown>,
): Promise<CallToolResult> {
  return (await session.client.callTool({ name, arguments: args })) as unknown as CallToolResult
}

function waitForBarrierFiles(directory: string, names: readonly string[]): Promise<void> {
  const targets = names.map((name) => path.join(directory, name))
  return new Promise((resolve, reject) => {
    const watcher = watch(directory, () => check())
    const cleanup = (): void => {
      watcher.close()
      watcher.removeAllListeners()
    }
    const check = (): void => {
      if (targets.every((target) => existsSync(target))) {
        cleanup()
        resolve()
      }
    }
    watcher.on('error', (error) => {
      cleanup()
      reject(error)
    })
    check()
  })
}

describe('real stdio server', () => {
  it('serves production gate defaults, persists a task and recovers it after restart', async () => {
    const packageJson = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
    }
    expect(SERVER_VERSION).toBe(packageJson.version)

    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-'))
    let first: StdioSession | undefined
    let second: StdioSession | undefined
    try {
      first = await startStdioServer(dataDir, { HARNESS_PROFILE: 'all' })
      expect(first.client.getServerVersion()).toMatchObject({
        name: SERVER_NAME,
        version: packageJson.version,
      })

      const created = await call(first, 'task_create', {
        id: 'T0',
        title: 'first task over stdio',
        spec: 'AC: the task survives a server restart',
      })
      expect(created.isError).not.toBe(true)
      expect((JSON.parse(textOf(created)) as Task).id).toBe('T0')

      const started = await call(first, 'task_update', { id: 'T0', status: 'in-progress' })
      expect(started.isError).not.toBe(true)

      const readiness = await call(first, 'readiness_get', { taskId: 'T0' })
      expect(readiness.isError).not.toBe(true)
      const readinessBody = JSON.parse(textOf(readiness)) as {
        gate: string
        canStart: boolean
        blockers: { code: string }[]
      }
      expect(readinessBody.gate).toBe('warn')
      expect(readinessBody.canStart).toBe(false)
      expect(readinessBody.blockers[0]?.code).toBe('readiness-required')

      const refused = await call(first, 'task_update', { id: 'T0', status: 'done' })
      expect(refused.isError).toBe(true)
      expect(textOf(refused).startsWith('review-required:')).toBe(true)

      await first.close()
      first = undefined

      second = await startStdioServer(dataDir, { HARNESS_PROFILE: 'all' })
      expect(second.client.getServerVersion()).toMatchObject({
        name: SERVER_NAME,
        version: packageJson.version,
      })
      expect(second.stderr()).toContain(`${SERVER_NAME} ready`)
      expect(second.stderr()).not.toContain(dataDir)
      expect(second.stderr()).not.toContain('harness.db')
      expect(second.stderr()).toContain('schema v21')

      const overview = await call(second, 'overview', {})
      expect(overview.isError).not.toBe(true)
      const overviewText = textOf(overview)
      expect(overviewText).not.toContain(dataDir)
      expect(overviewText).not.toContain('harness.db')
      const overviewBody = JSON.parse(overviewText) as {
        project: { id: string }
        versions: { server: string; schema: number }
        gates: { review: string; readiness: string }
      }
      expect(overviewBody.project.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )
      expect(overviewBody.versions).toEqual({ server: SERVER_VERSION, schema: 21 })
      expect(overviewBody.gates).toEqual({ review: 'enforce', readiness: 'warn' })

      const recovered = await call(second, 'task_get', { id: 'T0' })
      expect(recovered.isError).not.toBe(true)
      const recoveredBody = JSON.parse(textOf(recovered)) as TaskDetail
      expect(recoveredBody.task).toMatchObject({
        id: 'T0',
        title: 'first task over stdio',
        status: 'in-progress',
        spec: 'AC: the task survives a server restart',
      })
    } finally {
      await first?.close()
      await second?.close()
      await rm(dataDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('resumes an interrupted session after restart, retries a failed close and reports one outcome', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-'))
    let first: StdioSession | undefined
    let second: StdioSession | undefined
    let third: StdioSession | undefined
    let control: DatabaseSync | undefined
    try {
      first = await startStdioServer(dataDir, { HARNESS_PROFILE: 'development' })
      expect(
        (
          await call(first, 'task_create', {
            id: 'T0',
            title: 'checkpointed work',
            spec: 'AC: checkpoint survives restart',
          })
        ).isError,
      ).not.toBe(true)
      expect(
        (await call(first, 'task_update', { id: 'T0', status: 'in-progress' })).isError,
      ).not.toBe(true)
      expect(
        (
          await call(first, 'handoff_set', {
            name: 'next-up',
            body: 'Continue T0 on branch main at head aaa1111',
          })
        ).isError,
      ).not.toBe(true)
      const started = await call(first, 'session_start', {
        sessionId: 'sess-e2e',
        taskId: 'T0',
        branch: 'main',
        head: 'aaa1111',
        worktree: 'wt-1',
        versions: { node: '22.1.0' },
        files: ['src/a.ts'],
      })
      expect(started.isError).not.toBe(true)
      const checkpoint = await call(first, 'session_checkpoint', {
        sessionId: 'sess-e2e',
        progress: 'checkpoint before restart',
      })
      expect(checkpoint.isError).not.toBe(true)
      await first.close()
      first = undefined

      second = await startStdioServer(dataDir, { HARNESS_PROFILE: 'development' })
      const resumed = await call(second, 'session_resume', {})
      expect(resumed.isError).not.toBe(true)
      const resumeText = textOf(resumed)
      expect(Buffer.byteLength(resumeText, 'utf8')).toBeLessThanOrEqual(6000)
      const resumeBody = JSON.parse(resumeText) as {
        boardState: string
        session: { id: string; state: string; interruptedAt?: string } | null
        task: { id: string } | null
        recentChanges: { checkpoints: { progress: string }[] }
        drift: { hasDrift: boolean; status: string }
      }
      expect(resumeBody.session?.id).toBe('sess-e2e')
      expect(resumeBody.session?.state).toBe('interrupted')
      expect(resumeBody.session?.interruptedAt).toBeDefined()
      expect(resumeBody.task?.id).toBe('T0')
      expect(resumeBody.boardState).toBe('interrupted')
      expect(resumeBody.recentChanges.checkpoints[0]?.progress).toBe('checkpoint before restart')
      expect(resumeBody.drift.hasDrift).toBe(false)

      control = new DatabaseSync(path.join(dataDir, 'harness.db'))
      control.exec(
        "CREATE TRIGGER fail_close_log BEFORE INSERT ON session_log BEGIN SELECT RAISE(ABORT, 'injected stdio close failure'); END",
      )
      const closeArgs = {
        sessionId: 'sess-e2e',
        idempotencyKey: 'e2e-close-1',
        outcome: 'closed after restart with one outcome',
        handoffChanges: [{ name: 'last-completed', body: 'checkpointed work handed off' }],
        refs: ['T0'],
        taskTransition: { status: 'blocked', blockedReason: 'waiting after handoff' },
      }
      const failed = await call(second, 'session_close', closeArgs)
      expect(failed.isError).toBe(true)
      expect(textOf(failed)).toContain('injected stdio close failure')
      control.exec('DROP TRIGGER fail_close_log')
      control.close()
      control = undefined
      expect((await call(second, 'session_get', { sessionId: 'sess-e2e' })).isError).not.toBe(true)
      const afterFailure = JSON.parse(
        textOf(await call(second, 'session_get', { sessionId: 'sess-e2e' })),
      ) as {
        state: string
        refs: unknown[]
      }
      expect(afterFailure.state).toBe('interrupted')
      expect(afterFailure.refs).toEqual([])

      const closed = await call(second, 'session_close', closeArgs)
      expect(closed.isError).not.toBe(true)
      const closedBody = JSON.parse(textOf(closed)) as {
        session: { state: string }
        outcome: string
        sessionLog: { sessionId: string; outcome: string; taskId: string }
        task: { status: string }
      }
      expect(closedBody.session.state).toBe('closed')
      expect(closedBody.sessionLog).toMatchObject({
        sessionId: 'sess-e2e',
        outcome: closeArgs.outcome,
        taskId: 'T0',
      })
      expect(closedBody.task.status).toBe('blocked')
      const retried = await call(second, 'session_close', closeArgs)
      expect(retried.isError).not.toBe(true)
      expect(JSON.parse(textOf(retried))).toEqual(closedBody)
      await second.close()
      second = undefined

      third = await startStdioServer(dataDir, { HARNESS_PROFILE: 'development' })
      const finalResume = await call(third, 'session_resume', { sessionId: 'sess-e2e' })
      expect(finalResume.isError).not.toBe(true)
      const finalBody = JSON.parse(textOf(finalResume)) as {
        session: { state: string; outcome?: string }
        task: { status: string } | null
        handoff: { sections: { name: string; body: string }[] }
      }
      expect(finalBody.session.state).toBe('closed')
      expect(finalBody.session.outcome).toBe(closeArgs.outcome)
      expect(finalBody.task?.status).toBe('blocked')
      expect(finalBody.handoff.sections).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ name: 'last-completed', body: 'checkpointed work handed off' }),
        ]),
      )
      const logResult = await call(third, 'session_log_list', {})
      expect(logResult.isError).not.toBe(true)
      const logBody = JSON.parse(textOf(logResult)) as {
        entries: { outcome: string; sessionId: string }[]
      }
      expect(logBody.entries.filter((entry) => entry.outcome === closeArgs.outcome)).toHaveLength(1)
      expect((await call(third, 'session_close', closeArgs)).isError).not.toBe(true)
    } finally {
      control?.close()
      await first?.close()
      await second?.close()
      await third?.close()
      await rm(dataDir, { recursive: true, force: true })
    }
  }, 60_000)
})

describe('profiles over stdio', () => {
  it('defaults to core with 20 tools and restores the full surface with HARNESS_PROFILE=all', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-'))
    let core: StdioSession | undefined
    let all: StdioSession | undefined
    try {
      core = await startStdioServer(dataDir)
      expect(core.stderr()).toContain('profile=core')
      expect(core.client.getInstructions()).toBe(SERVER_INSTRUCTIONS)
      expect(SERVER_INSTRUCTIONS.length).toBeGreaterThanOrEqual(350)
      expect(SERVER_INSTRUCTIONS.length).toBeLessThanOrEqual(550)
      const coreTools = await core.client.listTools()
      expect(coreTools.tools).toHaveLength(20)
      expect(coreTools.tools.map((tool) => tool.name).sort()).toEqual(
        [...PROFILE_CAPABILITIES.core.tools].sort(),
      )
      const refused = await call(core, 'task_create', { title: 'not advertised' })
      expect(refused.isError).toBe(true)
      expect(textOf(refused)).toMatch(/not found/i)
      const refusedClose = await call(core, 'session_close', {})
      expect(refusedClose.isError).toBe(true)
      expect(textOf(refusedClose)).toMatch(/not found/i)
      await core.close()
      core = undefined

      all = await startStdioServer(dataDir, { HARNESS_PROFILE: 'all' })
      expect(all.stderr()).toContain('profile=all')
      expect(all.client.getInstructions()).toBe(SERVER_INSTRUCTIONS)
      const allTools = await all.client.listTools()
      expect(allTools.tools).toHaveLength(67)
      expect(allTools.tools.map((tool) => tool.name).sort()).toEqual(
        [...PROFILE_CAPABILITIES.all.tools].sort(),
      )
    } finally {
      await core?.close()
      await all?.close()
      await rm(dataDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('advertises only the selected profile and refuses direct calls outside it', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-'))
    let memory: StdioSession | undefined
    let strict: StdioSession | undefined
    try {
      memory = await startStdioServer(dataDir, { HARNESS_PROFILE: 'memory' })
      expect(memory.stderr()).toContain('profile=memory')
      const tools = await memory.client.listTools()
      expect(tools.tools.map((tool) => tool.name).sort()).toEqual(
        [...PROFILE_CAPABILITIES.memory.tools].sort(),
      )
      const prompts = await memory.client.listPrompts()
      expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(
        [...PROFILE_CAPABILITIES.memory.prompts].sort(),
      )
      const resources = await memory.client.listResources()
      expect(resources.resources.map((resource) => resource.uri)).not.toContain('harness://doctor')
      expect(resources.resources.map((resource) => resource.uri)).not.toContain('harness://reviews')
      const refused = await call(memory, 'task_create', { title: 'not advertised' })
      expect(refused.isError).toBe(true)
      expect(textOf(refused)).toMatch(/not found/i)
      const reviewPrompt = await memory.client
        .getPrompt({ name: 'code-review', arguments: { taskId: 'T0' } })
        .then(
          () => null,
          (error: unknown) => error,
        )
      expect(reviewPrompt).toBeInstanceOf(Error)
      await memory.close()
      memory = undefined

      strict = await startStdioServer(dataDir, {
        HARNESS_PROFILE: 'strict',
        HARNESS_REVIEW_GATE: 'off',
        HARNESS_READINESS_GATE: 'off',
      })
      expect(strict.stderr()).toContain('profile=strict')
      expect(strict.stderr()).toContain('review=enforce')
      expect(strict.stderr()).toContain('readiness=enforce')
      const strictTools = await strict.client.listTools()
      expect(strictTools.tools.map((tool) => tool.name)).toContain('project_doctor')
      expect(strictTools.tools.map((tool) => tool.name)).not.toContain('harness_import')
      const overview = await call(strict, 'overview', {})
      expect(overview.isError).not.toBe(true)
      const overviewBody = JSON.parse(textOf(overview)) as {
        gates: { review: string; readiness: string }
      }
      expect(overviewBody.gates).toEqual({ review: 'enforce', readiness: 'enforce' })
    } finally {
      await memory?.close()
      await strict?.close()
      await rm(dataDir, { recursive: true, force: true })
    }
  }, 30_000)

  it('coordinates competing stdio processes with a deterministic clock file, process death, reclaim and restore across workspace labels', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-claims-'))
    const restoredDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-restore-'))
    const barrierDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-barrier-'))
    const clockFile = path.join(dataDir, 'clock.txt')
    const barrierModule = pathToFileURL(
      path.join(repoRoot, 'test', 'helpers', 'stdio-barrier.mjs'),
    ).href
    const preloadOption = `--import=${barrierModule}`
    const t0 = '2026-12-22T00:00:00.000Z'
    const t1 = '2026-12-22T00:00:02.000Z'
    await writeFile(clockFile, t0, 'utf8')
    let a: StdioSession | undefined
    let b: StdioSession | undefined
    let c: StdioSession | undefined
    let d: StdioSession | undefined
    try {
      const env = { HARNESS_CLOCK_FILE: clockFile, HARNESS_PROFILE: 'all' }
      const barrierEnv = {
        ...env,
        NODE_OPTIONS: preloadOption,
        HARNESS_TEST_BARRIER_DIR: barrierDir,
      }
      a = await startStdioServer(dataDir, {
        ...barrierEnv,
        HARNESS_TEST_BARRIER_ID: 'proc-a',
      })
      b = await startStdioServer(dataDir, {
        ...barrierEnv,
        HARNESS_TEST_BARRIER_ID: 'proc-b',
      })
      expect(
        (
          await call(a, 'task_create', {
            id: 'T0',
            title: 'contended task',
            spec: 'AC: only one owner across processes',
          })
        ).isError,
      ).not.toBe(true)
      expect(
        (
          await call(a, 'task_create', {
            id: 'T1',
            title: 'session task',
            spec: 'AC: one close outcome',
          })
        ).isError,
      ).not.toBe(true)

      await writeFile(path.join(barrierDir, 'token'), 'claim', 'utf8')
      const claimAPromise = call(a, 'task_claim', { taskId: 'T0', owner: 'ws-a', ttlMs: 1000 })
      const claimBPromise = call(b, 'task_claim', { taskId: 'T0', owner: 'ws-b', ttlMs: 1000 })
      await waitForBarrierFiles(barrierDir, ['proc-a.claim.arrived', 'proc-b.claim.arrived'])
      await writeFile(path.join(barrierDir, 'release.claim'), '1', 'utf8')
      const [claimA, claimB] = await Promise.all([claimAPromise, claimBPromise])
      const wins = [claimA, claimB].filter((result) => result.isError !== true)
      const losses = [claimA, claimB].filter((result) => result.isError === true)
      expect(wins).toHaveLength(1)
      expect(losses).toHaveLength(1)
      expect(textOf(losses[0] as CallToolResult)).toContain('already claimed')
      const winner = JSON.parse(textOf(wins[0] as CallToolResult)) as {
        token: string
        owner: string
        expiresAt: string
      }
      expect(winner.expiresAt).toBe('2026-12-22T00:00:01.000Z')
      const checkDb = new DatabaseSync(path.join(dataDir, 'harness.db'))
      try {
        const claims = checkDb.prepare('SELECT task_id, owner, state FROM task_claims').all() as {
          task_id: string
          owner: string
          state: string
        }[]
        expect(claims).toEqual([{ task_id: 'T0', owner: winner.owner, state: 'active' }])
      } finally {
        checkDb.close()
      }

      expect(
        (await call(a, 'session_start', { sessionId: 'sess-multi', taskId: 'T1' })).isError,
      ).not.toBe(true)
      const closeArgs = {
        sessionId: 'sess-multi',
        idempotencyKey: 'multi-close-1',
        outcome: 'closed once across processes',
        handoffChanges: [{ name: 'next-up', body: 'one outcome across processes' }],
      }
      await writeFile(path.join(barrierDir, 'token'), 'close', 'utf8')
      const closeAPromise = call(a, 'session_close', closeArgs)
      const closeBPromise = call(b, 'session_close', closeArgs)
      await waitForBarrierFiles(barrierDir, ['proc-a.close.arrived', 'proc-b.close.arrived'])
      await writeFile(path.join(barrierDir, 'release.close'), '1', 'utf8')
      const [closeA, closeB] = await Promise.all([closeAPromise, closeBPromise])
      expect(closeA.isError).not.toBe(true)
      expect(closeB.isError).not.toBe(true)
      expect(JSON.parse(textOf(closeA))).toEqual(JSON.parse(textOf(closeB)))
      const closeDb = new DatabaseSync(path.join(dataDir, 'harness.db'))
      try {
        const logs = closeDb
          .prepare(
            "SELECT COUNT(*) AS n FROM session_log WHERE outcome = 'closed once across processes'",
          )
          .get() as { n: number }
        expect(logs.n).toBe(1)
      } finally {
        closeDb.close()
      }

      await a.close()
      a = undefined
      await b.close()
      b = undefined

      await writeFile(clockFile, t1, 'utf8')
      c = await startStdioServer(dataDir, env)
      const expiredClaim = await call(c, 'task_claim', { taskId: 'T0', owner: 'ws-c' })
      expect(expiredClaim.isError).toBe(true)
      expect(textOf(expiredClaim)).toContain('task_reclaim')
      const reclaimed = await call(c, 'task_reclaim', {
        taskId: 'T0',
        owner: 'ws-c',
        ttlMs: 5000,
      })
      expect(reclaimed.isError).not.toBe(true)
      const reclaimBody = JSON.parse(textOf(reclaimed)) as { token: string; owner: string }
      expect(reclaimBody.owner).toBe('ws-c')
      expect(reclaimBody.token).not.toBe(winner.token)
      const staleUpdate = await call(c, 'task_update', {
        id: 'T0',
        title: 'stale write must fail',
        claimToken: winner.token,
      })
      expect(staleUpdate.isError).toBe(true)
      expect(textOf(staleUpdate)).toContain('stale or does not match')
      expect(
        (
          await call(c, 'task_update', {
            id: 'T0',
            title: 'owned after reclaim',
            claimToken: reclaimBody.token,
          })
        ).isError,
      ).not.toBe(true)

      expect(
        (
          await call(c, 'session_start', {
            sessionId: 'sess-ws-a',
            taskId: 'T1',
            workspace: 'ws-a',
            worktree: 'wt-a',
          })
        ).isError,
      ).not.toBe(true)
      expect(
        (
          await call(c, 'session_start', {
            sessionId: 'sess-ws-b',
            taskId: 'T1',
            workspace: 'ws-b',
            worktree: 'wt-b',
          })
        ).isError,
      ).not.toBe(true)
      expect(
        (
          await call(c, 'handoff_set', {
            name: 'next-up',
            body: 'worktree a work',
            scope: 'worktree',
            worktree: 'wt-a',
          })
        ).isError,
      ).not.toBe(true)
      expect(
        (
          await call(c, 'handoff_set', {
            name: 'next-up',
            body: 'worktree b work',
            scope: 'worktree',
            worktree: 'wt-b',
          })
        ).isError,
      ).not.toBe(true)
      const exported = await call(c, 'harness_export', {})
      expect(exported.isError).not.toBe(true)
      const dump = JSON.parse(textOf(exported)) as Record<string, unknown>
      await c.close()
      c = undefined

      d = await startStdioServer(restoredDir, env)
      expect((await call(d, 'harness_import', { data: dump, mode: 'replace' })).isError).not.toBe(
        true,
      )
      const handoffA = JSON.parse(
        textOf(await call(d, 'handoff_get', { scope: 'worktree', worktree: 'wt-a' })),
      ) as { sections: { name: string; body: string }[] }
      expect(handoffA.sections.find((section) => section.name === 'next-up')?.body).toBe(
        'worktree a work',
      )
      const handoffB = JSON.parse(
        textOf(await call(d, 'handoff_get', { scope: 'worktree', worktree: 'wt-b' })),
      ) as { sections: { name: string; body: string }[] }
      expect(handoffB.sections.find((section) => section.name === 'next-up')?.body).toBe(
        'worktree b work',
      )
      const restoredDb = new DatabaseSync(path.join(restoredDir, 'harness.db'))
      try {
        const sessions = restoredDb
          .prepare('SELECT id, workspace, worktree FROM sessions ORDER BY id')
          .all() as { id: string; workspace: string; worktree: string }[]
        expect(sessions).toEqual([
          { id: 'sess-multi', workspace: null, worktree: null },
          { id: 'sess-ws-a', workspace: 'ws-a', worktree: 'wt-a' },
          { id: 'sess-ws-b', workspace: 'ws-b', worktree: 'wt-b' },
        ])
        const restoredClaim = restoredDb
          .prepare('SELECT state FROM task_claims WHERE task_id = ?')
          .get('T0') as { state: string }
        expect(restoredClaim.state).toBe('invalidated')
      } finally {
        restoredDb.close()
      }
    } finally {
      await a?.close()
      await b?.close()
      await c?.close()
      await d?.close()
      await rm(dataDir, { recursive: true, force: true })
      await rm(restoredDir, { recursive: true, force: true })
      await rm(barrierDir, { recursive: true, force: true })
    }
  }, 45_000)

  it('fails closed on an unknown profile before serving', async () => {
    const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-stdio-'))
    try {
      const result = await new Promise<{ code: number; stderr: string }>((resolve) => {
        execFile(
          process.execPath,
          [builtEntry],
          {
            cwd: repoRoot,
            env: { ...process.env, DATA_DIR: dataDir, HARNESS_PROFILE: 'unknown-profile' },
            encoding: 'utf8',
            timeout: 15_000,
          },
          (error, _stdout, stderr) => {
            const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
            resolve({ code, stderr })
          },
        )
      })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('HARNESS_PROFILE')
      expect(result.stderr).toContain('unknown-profile')
    } finally {
      await rm(dataDir, { recursive: true, force: true })
    }
  })
})
