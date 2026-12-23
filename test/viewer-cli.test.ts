import { type ChildProcess, execFile, spawn } from 'node:child_process'
import { copyFile, mkdir, writeFile } from 'node:fs/promises'
import { createServer as createNetServer } from 'node:net'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { currentSchemaVersion } from '../src/db/migrations.js'
import { HarnessError } from '../src/errors.js'
import {
  DEFAULT_VIEWER_ASSET_DIR,
  parseViewerArgs,
  runViewerCli,
  VIEWER_HELP_TEXT,
  type ViewerReadyInfo,
} from '../src/viewer/cli.js'
import {
  createViewerFixture,
  fileDigest,
  sidecarState,
  type ViewerFixture,
} from './viewer-support.js'

const repoRoot = fileURLToPath(new URL('..', import.meta.url))
const builtEntry = path.join(repoRoot, 'dist', 'viewer.js')
const signalHelper = path.join(repoRoot, 'test', 'helpers', 'viewer-signal.mjs')

let fixture: ViewerFixture | undefined

afterEach(async () => {
  await fixture?.cleanup()
  fixture = undefined
})

function mutateDatabase(dbPath: string, run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath)
  try {
    run(db)
  } finally {
    db.close()
  }
}

function listenOnEphemeralPort(): Promise<{ port: number; close: () => Promise<void> }> {
  return new Promise((resolve, reject) => {
    const server = createNetServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        reject(new Error('missing ephemeral address'))
        return
      }
      resolve({
        port: address.port,
        close: () =>
          new Promise<void>((done) => {
            server.close(() => done())
          }),
      })
    })
  })
}

async function runPnpmUiHelp(): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const env = { ...process.env, CI: '1' }
    const callback = (error: Error | null, stdout: string, stderr: string): void => {
      const code = error === null ? 0 : ((error as { code?: unknown }).code as number)
      resolve({ code, stdout, stderr })
    }
    if (process.platform === 'win32') {
      execFile(
        process.env.ComSpec ?? 'cmd.exe',
        ['/d', '/s', '/c', 'pnpm ui --help'],
        { cwd: repoRoot, env, encoding: 'utf8', timeout: 20_000 },
        callback,
      )
      return
    }
    execFile(
      'pnpm',
      ['ui', '--help'],
      { cwd: repoRoot, env, encoding: 'utf8', timeout: 20_000 },
      callback,
    )
  })
}

type BuiltViewerProcess = {
  child: ChildProcess
  ready: Promise<{ port: number; token: string; url: string }>
  stderr: () => string
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>
}

function startBuiltViewer(
  args: readonly string[],
  env: Record<string, string>,
  options: { syntheticSignal?: boolean } = {},
): BuiltViewerProcess {
  const syntheticSignal = options.syntheticSignal !== false
  const nodeArgs = syntheticSignal
    ? ['--import', pathToFileURL(signalHelper).href, builtEntry, ...args]
    : [builtEntry, ...args]
  const child = spawn(process.execPath, nodeArgs, {
    cwd: repoRoot,
    env: { ...process.env, ...env },
    stdio: syntheticSignal
      ? ['ignore', 'pipe', 'pipe', 'ipc']
      : ['ignore', 'pipe', 'pipe', 'ignore'],
  })
  let stdout = ''
  let stderr = ''
  let settled = false
  const ready = new Promise<{ port: number; token: string; url: string }>((resolve, reject) => {
    const timeout = setTimeout(() => {
      if (settled) return
      settled = true
      reject(new Error(`viewer URL timeout; stdout=${stdout} stderr=${stderr}`))
    }, 20_000)
    const check = (): void => {
      const match = /http:\/\/127\.0\.0\.1:(\d+)\/\?t=([A-Za-z0-9_-]+)/.exec(stdout)
      if (match === null || settled) return
      settled = true
      clearTimeout(timeout)
      const port = Number(match[1])
      const token = match[2] as string
      resolve({ port, token, url: match[0] })
    }
    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdout += chunk.toString()
      check()
    })
    child.on('exit', (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(
        new Error(`viewer exited before ready: code=${code} signal=${signal} stderr=${stderr}`),
      )
    })
    child.on('error', (error) => {
      if (settled) return
      settled = true
      clearTimeout(timeout)
      reject(error)
    })
  })
  child.stderr?.on('data', (chunk: Buffer | string) => {
    stderr += chunk.toString()
  })
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.on('exit', (code, signal) => resolve({ code, signal }))
  })
  return { child, ready, stderr: () => stderr, exited }
}

describe('viewer CLI argument parsing', () => {
  it('parses defaults, files, directories and flags', async () => {
    fixture = await createViewerFixture()
    expect(parseViewerArgs([], {}, fixture.root)).toEqual({
      help: false,
      noOpen: false,
      port: 0,
      databasePath: path.join(fixture.root, 'data', 'harness.db'),
    })
    expect(
      parseViewerArgs([fixture.dbPath, '--no-open', '--port', '4317'], {}, fixture.root),
    ).toEqual({
      help: false,
      noOpen: true,
      port: 4317,
      databasePath: fixture.dbPath,
    })
    expect(
      parseViewerArgs(['--port=4320', '--no-open', fixture.dataDir], {}, fixture.root),
    ).toEqual({
      help: false,
      noOpen: true,
      port: 4320,
      databasePath: fixture.dbPath,
    })
    expect(parseViewerArgs(['--port', '0', '--help'], {}, fixture.root)).toEqual({
      help: true,
      noOpen: false,
      port: 0,
      databasePath: '',
    })
    expect(parseViewerArgs(['-h'], {}, fixture.root).help).toBe(true)
    expect(parseViewerArgs([undefined] as unknown as string[], {}, fixture.root).help).toBe(false)
    expect(path.resolve(DEFAULT_VIEWER_ASSET_DIR)).toBe(path.resolve(repoRoot, 'ui', 'dist'))
    expect(VIEWER_HELP_TEXT).toContain('pnpm ui [db-or-dir] [--port N] [--no-open]')
    expect(VIEWER_HELP_TEXT).toContain('node dist/viewer.js')
  })

  it('rejects malformed flags and too many positional arguments', async () => {
    const cases: [readonly string[], RegExp][] = [
      [['--port'], /option --port requires a port number/],
      [['--port', 'abc'], /--port must be an integer between 0 and 65535; got "abc"/],
      [['--port', '70000'], /--port must be an integer between 0 and 65535; got "70000"/],
      [['--port=-1'], /--port must be an integer between 0 and 65535; got "-1"/],
      [['--port', '--no-open'], /--port must be an integer between 0 and 65535; got "--no-open"/],
      [['--unknown'], /unknown option "--unknown"/],
      [
        ['one.db', 'two.db'],
        /expected at most one database path argument; got "one.db" and "two.db"/,
      ],
      [[''], /database path argument must not be empty/],
    ]
    for (const [argv, pattern] of cases) {
      expect(() => parseViewerArgs(argv, {}, 'C:\\work'), JSON.stringify(argv)).toThrow(pattern)
      try {
        parseViewerArgs(argv, {}, 'C:\\work')
      } catch (error) {
        expect(error).toBeInstanceOf(HarnessError)
      }
    }
  })
})

describe('viewer CLI help and failures', () => {
  it('prints help and exits 0 without opening a browser', async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const openBrowser = vi.fn()
    const code = await runViewerCli({
      argv: ['--help'],
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      openBrowser,
    })
    expect(code).toBe(0)
    expect(stdout.join('\n')).toBe(VIEWER_HELP_TEXT)
    expect(stderr).toEqual([])
    expect(openBrowser).not.toHaveBeenCalled()
  })

  it('uses process streams by default', async () => {
    const stdoutSpy = vi.spyOn(process.stdout, 'write').mockReturnValue(true)
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockReturnValue(true)
    try {
      expect(await runViewerCli({ argv: ['--help'] })).toBe(0)
      expect(await runViewerCli({ argv: ['--unknown'] })).toBe(1)
      expect(stdoutSpy).toHaveBeenCalledWith(`${VIEWER_HELP_TEXT}\n`)
      expect(stderrSpy).toHaveBeenCalledWith(
        expect.stringContaining('viewer: unknown option "--unknown"'),
      )
    } finally {
      stdoutSpy.mockRestore()
      stderrSpy.mockRestore()
    }
  })

  it('fails with clear messages for missing, non-file, empty, unrelated, older and newer databases', async () => {
    fixture = await createViewerFixture()
    const run = async (
      argv: readonly string[],
      options: { assetDir?: string } = {},
    ): Promise<{
      code: number
      stdout: string[]
      stderr: string[]
      openBrowser: ReturnType<typeof vi.fn>
    }> => {
      const stdout: string[] = []
      const stderr: string[] = []
      const openBrowser = vi.fn()
      const code = await runViewerCli({
        argv,
        assetDir: options.assetDir ?? fixture?.assetDir,
        openBrowser,
        stdout: (line) => stdout.push(line),
        stderr: (line) => stderr.push(line),
      })
      return { code, stdout, stderr, openBrowser }
    }

    const missing = await run([path.join(fixture.root, 'missing.db'), '--no-open'])
    expect(missing.code).not.toBe(0)
    expect(missing.stderr.join('\n')).toMatch(/viewer: viewer database path .* does not exist/)
    expect(missing.openBrowser).not.toHaveBeenCalled()

    const dirWithDirDb = path.join(fixture.root, 'dir-with-dir-db')
    await mkdir(path.join(dirWithDirDb, 'harness.db'), { recursive: true })
    const nonFile = await run([dirWithDirDb, '--no-open'])
    expect(nonFile.code).not.toBe(0)
    expect(nonFile.stderr.join('\n')).toMatch(/viewer database path .* is not a file/)

    const emptyPath = path.join(fixture.root, 'empty.db')
    await writeFile(emptyPath, '')
    const empty = await run([emptyPath, '--no-open'])
    expect(empty.code).not.toBe(0)
    expect(empty.stderr.join('\n')).toMatch(
      /is not a project-memory database: missing schema_migrations/,
    )

    const unrelatedPath = path.join(fixture.root, 'unrelated.db')
    mutateDatabase(unrelatedPath, (db) => {
      db.exec('CREATE TABLE something_else (id INTEGER PRIMARY KEY)')
    })
    const unrelated = await run([unrelatedPath, '--no-open'])
    expect(unrelated.code).not.toBe(0)
    expect(unrelated.stderr.join('\n')).toMatch(/is not a project-memory database/)

    const olderPath = path.join(fixture.root, 'older.db')
    await copyFile(fixture.dbPath, olderPath)
    mutateDatabase(olderPath, (db) => {
      db.exec('DELETE FROM schema_migrations WHERE id = (SELECT MAX(id) FROM schema_migrations)')
    })
    const older = await run([olderPath, '--no-open'])
    expect(older.code).not.toBe(0)
    expect(older.stderr.join('\n')).toMatch(/is older than this viewer supports/)

    const newerPath = path.join(fixture.root, 'newer.db')
    await copyFile(fixture.dbPath, newerPath)
    mutateDatabase(newerPath, (db) => {
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        currentSchemaVersion() + 1,
        '2026-01-01T00:00:00.000Z',
      )
    })
    const newer = await run([newerPath, '--no-open'])
    expect(newer.code).not.toBe(0)
    expect(newer.stderr.join('\n')).toMatch(/is newer than this viewer supports/)

    const missingAssets = await run([fixture.dbPath, '--no-open'], {
      assetDir: path.join(fixture.root, 'missing-assets'),
    })
    expect(missingAssets.code).not.toBe(0)
    expect(missingAssets.stderr.join('\n')).toMatch(/viewer SPA assets are missing .*pnpm ui:build/)

    const occupied = await listenOnEphemeralPort()
    try {
      const occupiedResult = await run([
        fixture.dbPath,
        '--no-open',
        '--port',
        String(occupied.port),
      ])
      expect(occupiedResult.code).not.toBe(0)
      expect(occupiedResult.stderr.join('\n')).toMatch(/port is already in use/i)
      expect(occupiedResult.stderr.join('\n')).toContain(String(occupied.port))
    } finally {
      await occupied.close()
    }
  })
})

describe('viewer CLI runtime', () => {
  it('prints the token URL, serves health and static assets, and stops cleanly on abort', async () => {
    fixture = await createViewerFixture()
    const stdout: string[] = []
    const stderr: string[] = []
    const openBrowser = vi.fn()
    const controller = new AbortController()
    let resolveReady: (info: ViewerReadyInfo) => void = () => {}
    const readyPromise = new Promise<ViewerReadyInfo>((resolve) => {
      resolveReady = resolve
    })
    const running = runViewerCli({
      argv: [fixture.dbPath, '--no-open'],
      env: { VIEWER_ASSET_DIR: fixture.assetDir },
      openBrowser,
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line),
      signal: controller.signal,
      onReady: resolveReady,
    })
    const ready = await readyPromise
    expect(ready.host).toBe('127.0.0.1')
    expect(ready.port).toBeGreaterThan(0)
    expect(ready.url).toBe(`http://127.0.0.1:${ready.port}/?t=${ready.token}`)
    expect(ready.dbPath).toBe(fixture.dbPath)
    expect(ready.assetDir).toBe(fixture.assetDir)
    expect(stdout).toEqual([ready.url])
    expect(openBrowser).not.toHaveBeenCalled()

    const indexResponse = await fetch(`http://127.0.0.1:${ready.port}/`)
    expect(indexResponse.status).toBe(200)
    expect(await indexResponse.text()).toContain('viewer-fixture-spa')
    const healthResponse = await fetch(`http://127.0.0.1:${ready.port}/api/health`, {
      headers: { 'X-Viewer-Token': ready.token },
    })
    expect(healthResponse.status).toBe(200)
    expect(await healthResponse.json()).toMatchObject({
      ok: true,
      schemaVersion: currentSchemaVersion(),
      readOnly: true,
      project: { id: fixture.project.id, name: fixture.project.name },
    })
    const unauthorized = await fetch(`http://127.0.0.1:${ready.port}/api/health`)
    expect(unauthorized.status).toBe(401)

    controller.abort()
    expect(await running).toBe(0)
    expect(stderr).toEqual([])
    await expect(fetch(`http://127.0.0.1:${ready.port}/`)).rejects.toThrow()
  })

  it('opens the injected browser once with the token URL unless --no-open is set', async () => {
    fixture = await createViewerFixture()
    const openBrowser = vi.fn()
    const controller = new AbortController()
    let resolveReady: (info: ViewerReadyInfo) => void = () => {}
    const readyPromise = new Promise<ViewerReadyInfo>((resolve) => {
      resolveReady = resolve
    })
    const running = runViewerCli({
      argv: [fixture.dbPath],
      env: { VIEWER_ASSET_DIR: fixture.assetDir },
      openBrowser,
      stdout: () => {},
      stderr: () => {},
      signal: controller.signal,
      onReady: resolveReady,
    })
    const ready = await readyPromise
    expect(openBrowser).toHaveBeenCalledTimes(1)
    expect(openBrowser).toHaveBeenCalledWith(ready.url)
    controller.abort()
    expect(await running).toBe(0)
  })

  it('reports an opener failure without stopping the viewer', async () => {
    fixture = await createViewerFixture()
    const stderr: string[] = []
    const controller = new AbortController()
    let resolveReady: (info: ViewerReadyInfo) => void = () => {}
    const readyPromise = new Promise<ViewerReadyInfo>((resolve) => {
      resolveReady = resolve
    })
    const running = runViewerCli({
      argv: [fixture.dbPath],
      env: { VIEWER_ASSET_DIR: fixture.assetDir },
      openBrowser: () => {
        throw new Error('no browser here')
      },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
      signal: controller.signal,
      onReady: resolveReady,
    })
    const ready = await readyPromise
    expect(stderr.join('\n')).toMatch(/could not open a browser automatically \(no browser here\)/)
    expect(stderr.join('\n')).toContain(ready.url)
    controller.abort()
    expect(await running).toBe(0)
  })

  it('reports an asynchronous opener rejection without stopping the viewer', async () => {
    fixture = await createViewerFixture()
    const stderr: string[] = []
    const controller = new AbortController()
    let resolveReady: (info: ViewerReadyInfo) => void = () => {}
    const readyPromise = new Promise<ViewerReadyInfo>((resolve) => {
      resolveReady = resolve
    })
    const running = runViewerCli({
      argv: [fixture.dbPath],
      env: { VIEWER_ASSET_DIR: fixture.assetDir },
      openBrowser: async () => {
        throw new Error('async browser failure')
      },
      stdout: () => {},
      stderr: (line) => stderr.push(line),
      signal: controller.signal,
      onReady: resolveReady,
    })
    const ready = await readyPromise
    await vi.waitFor(() => {
      expect(stderr.join('\n')).toMatch(
        /could not open a browser automatically \(async browser failure\)/,
      )
    })
    expect(stderr.join('\n')).toContain(ready.url)
    controller.abort()
    expect(await running).toBe(0)
  })

  it('honours an explicit --port and an already-aborted signal', async () => {
    fixture = await createViewerFixture()
    const portInfo = await listenOnEphemeralPort()
    const chosenPort = portInfo.port
    await portInfo.close()
    const controller = new AbortController()
    let resolveReady: (info: ViewerReadyInfo) => void = () => {}
    const readyPromise = new Promise<ViewerReadyInfo>((resolve) => {
      resolveReady = resolve
    })
    const running = runViewerCli({
      argv: [fixture.dbPath, '--no-open', '--port', String(chosenPort)],
      assetDir: fixture.assetDir,
      stdout: () => {},
      stderr: () => {},
      signal: controller.signal,
      onReady: resolveReady,
    })
    const ready = await readyPromise
    expect(ready.port).toBe(chosenPort)
    controller.abort()
    expect(await running).toBe(0)

    const aborted = new AbortController()
    aborted.abort()
    let resolveReadyAgain: (info: ViewerReadyInfo) => void = () => {}
    const readyAgain = new Promise<ViewerReadyInfo>((resolve) => {
      resolveReadyAgain = resolve
    })
    const immediate = runViewerCli({
      argv: [fixture.dbPath, '--no-open'],
      assetDir: fixture.assetDir,
      stdout: () => {},
      stderr: () => {},
      signal: aborted.signal,
      onReady: resolveReadyAgain,
    })
    const readyImmediate = await readyAgain
    expect(readyImmediate.port).toBeGreaterThan(0)
    expect(await immediate).toBe(0)
  })
})

describe('built viewer CLI process', () => {
  it('runs dist/viewer.js, serves the fixture SPA and health, and exits 0 on SIGINT without changing the DB', async () => {
    fixture = await createViewerFixture()
    const beforeDigest = fileDigest(fixture.dbPath)
    const beforeSidecars = sidecarState(fixture.dbPath)
    const viewer = startBuiltViewer([fixture.dbPath, '--no-open'], {
      VIEWER_ASSET_DIR: fixture.assetDir,
    })
    try {
      const ready = await viewer.ready
      expect(ready.url).toBe(`http://127.0.0.1:${ready.port}/?t=${ready.token}`)
      const index = await fetch(`http://127.0.0.1:${ready.port}/`)
      expect(index.status).toBe(200)
      expect(await index.text()).toContain('viewer-fixture-spa')
      const health = await fetch(`http://127.0.0.1:${ready.port}/api/health`, {
        headers: { 'X-Viewer-Token': ready.token },
      })
      expect(health.status).toBe(200)
      expect(await health.json()).toMatchObject({
        ok: true,
        schemaVersion: currentSchemaVersion(),
        readOnly: true,
        project: { id: fixture.project.id, name: fixture.project.name },
      })
      viewer.child.send('SIGINT')
      const exit = await viewer.exited
      expect(exit.code).toBe(0)
      expect(exit.signal).toBeNull()
    } finally {
      if (viewer.child.exitCode === null && viewer.child.signalCode === null) {
        viewer.child.kill()
      }
    }
    expect(fileDigest(fixture.dbPath)).toBe(beforeDigest)
    expect(sidecarState(fixture.dbPath)).toEqual(beforeSidecars)
  }, 30_000)

  it('wires pnpm ui to the built viewer entry', async () => {
    const result = await runPnpmUiHelp()
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('Project Memory Viewer')
    expect(result.stdout).toContain('node dist/viewer.js')
  }, 30_000)

  it.skipIf(process.platform === 'win32')(
    'reports default opener spawn errors with manual-open guidance',
    async () => {
      fixture = await createViewerFixture()
      const viewer = startBuiltViewer([fixture.dbPath], {
        VIEWER_ASSET_DIR: fixture.assetDir,
        PATH: '',
      })
      try {
        const ready = await viewer.ready
        await vi.waitFor(
          () => {
            expect(viewer.stderr()).toMatch(/could not open a browser automatically/)
          },
          { timeout: 10_000 },
        )
        expect(viewer.stderr()).toContain(ready.url)
        viewer.child.send('SIGINT')
        const exit = await viewer.exited
        expect(exit.code).toBe(0)
        expect(exit.signal).toBeNull()
      } finally {
        if (viewer.child.exitCode === null && viewer.child.signalCode === null) {
          viewer.child.kill()
        }
      }
    },
    30_000,
  )

  it('exits 0 on SIGTERM', async () => {
    fixture = await createViewerFixture()
    const viewer = startBuiltViewer([fixture.dbPath, '--no-open'], {
      VIEWER_ASSET_DIR: fixture.assetDir,
    })
    try {
      const ready = await viewer.ready
      expect(ready.port).toBeGreaterThan(0)
      viewer.child.send('SIGTERM')
      const exit = await viewer.exited
      expect(exit.code).toBe(0)
      expect(exit.signal).toBeNull()
    } finally {
      if (viewer.child.exitCode === null && viewer.child.signalCode === null) {
        viewer.child.kill()
      }
    }
  }, 30_000)

  it.skipIf(process.platform === 'win32')(
    'exits 0 on a real SIGINT signal',
    async () => {
      fixture = await createViewerFixture()
      const viewer = startBuiltViewer(
        [fixture.dbPath, '--no-open'],
        { VIEWER_ASSET_DIR: fixture.assetDir },
        { syntheticSignal: false },
      )
      try {
        const ready = await viewer.ready
        expect(ready.port).toBeGreaterThan(0)
        expect(viewer.child.kill('SIGINT')).toBe(true)
        const exit = await viewer.exited
        expect(exit.code).toBe(0)
        expect(exit.signal).toBeNull()
      } finally {
        if (viewer.child.exitCode === null && viewer.child.signalCode === null) {
          viewer.child.kill()
        }
      }
    },
    30_000,
  )
})
