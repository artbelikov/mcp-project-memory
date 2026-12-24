import { spawn } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { HarnessError } from '../errors.js'
import { resolveViewerDatabasePath } from './database.js'
import { generateViewerToken } from './security.js'
import { createViewerServer, VIEWER_HOST, type ViewerServerHandle } from './server.js'

export const DEFAULT_VIEWER_ASSET_DIR = fileURLToPath(new URL('../../ui/dist/', import.meta.url))

export const VIEWER_HELP_TEXT = `Project Memory Viewer

Usage:
  pnpm ui [db-or-dir] [--port N] [--no-open]
  node dist/viewer.js [db-or-dir] [--port N] [--no-open]

Arguments:
  db-or-dir          SQLite database file or a directory containing harness.db
                     (default: DATA_DIR, or ./data)

Options:
  --port N           Loopback port to listen on (default: 0, an ephemeral port)
  --no-open          Do not open the default browser
  --help, -h         Show this help

Environment:
  DATA_DIR           Default data directory when db-or-dir is omitted
  VIEWER_ASSET_DIR   Built SPA asset directory (default: <repo>/ui/dist)

The viewer reads the database read-only, binds ${VIEWER_HOST} only, and prints
a one-time URL containing the per-launch access token. The Doctor page's Heal
issues action is the only write and applies safe automatic repairs.`

export type ParsedViewerArgs = {
  help: boolean
  noOpen: boolean
  port: number
  databasePath: string
}

export type ViewerReadyInfo = {
  url: string
  host: string
  port: number
  token: string
  dbPath: string
  assetDir: string
}

export type ViewerCliRunOptions = {
  argv?: readonly string[]
  env?: Record<string, string | undefined>
  cwd?: string
  assetDir?: string
  openBrowser?: (url: string) => void | Promise<void>
  stdout?: (line: string) => void
  stderr?: (line: string) => void
  signal?: AbortSignal
  onReady?: (info: ViewerReadyInfo) => void
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function parsePort(raw: string): number {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) {
    throw new HarnessError('invalid', `--port must be an integer between 0 and 65535; got "${raw}"`)
  }
  const value = Number(trimmed)
  if (!Number.isInteger(value) || value < 0 || value > 65535) {
    throw new HarnessError('invalid', `--port must be an integer between 0 and 65535; got "${raw}"`)
  }
  return value
}

export function parseViewerArgs(
  argv: readonly string[],
  env: Record<string, string | undefined> = process.env,
  cwd: string = process.cwd(),
): ParsedViewerArgs {
  let positional: string | undefined
  let noOpen = false
  let help = false
  let port: number | undefined
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]
    if (arg === undefined) continue
    if (arg === '--help' || arg === '-h') {
      help = true
      continue
    }
    if (arg === '--no-open') {
      noOpen = true
      continue
    }
    if (arg === '--port') {
      const value = argv[index + 1]
      if (value === undefined) {
        throw new HarnessError('invalid', 'option --port requires a port number')
      }
      port = parsePort(value)
      index += 1
      continue
    }
    if (arg.startsWith('--port=')) {
      port = parsePort(arg.slice('--port='.length))
      continue
    }
    if (arg.startsWith('-')) {
      throw new HarnessError('invalid', `unknown option "${arg}"; run "pnpm ui --help" for usage`)
    }
    if (positional !== undefined) {
      throw new HarnessError(
        'invalid',
        `expected at most one database path argument; got "${positional}" and "${arg}"`,
      )
    }
    if (arg.trim().length === 0) {
      throw new HarnessError('invalid', 'database path argument must not be empty')
    }
    positional = arg
  }
  if (help) return { help: true, noOpen, port: port ?? 0, databasePath: '' }
  return {
    help: false,
    noOpen,
    port: port ?? 0,
    databasePath: resolveViewerDatabasePath(positional, env, cwd),
  }
}

function defaultOpenBrowser(url: string, onError: (error: unknown) => void): void {
  const platform = process.platform
  const command = platform === 'win32' ? 'cmd' : platform === 'darwin' ? 'open' : 'xdg-open'
  const args = platform === 'win32' ? ['/c', 'start', '', url] : [url]
  try {
    const child = spawn(command, args, { stdio: 'ignore', detached: true, windowsHide: true })
    child.on('error', onError)
    child.unref()
  } catch (error) {
    onError(error)
  }
}

function resolveAssetDir(env: Record<string, string | undefined>, cwd: string): string {
  const override = env.VIEWER_ASSET_DIR?.trim()
  if (override !== undefined && override.length > 0) {
    return path.isAbsolute(override) ? override : path.resolve(cwd, override)
  }
  return DEFAULT_VIEWER_ASSET_DIR
}

export async function runViewerCli(options: ViewerCliRunOptions = {}): Promise<number> {
  const argv = options.argv ?? process.argv.slice(2)
  const env = options.env ?? process.env
  const cwd = options.cwd ?? process.cwd()
  const stdout = options.stdout ?? ((line: string) => process.stdout.write(`${line}\n`))
  const stderr = options.stderr ?? ((line: string) => process.stderr.write(`${line}\n`))
  const reportOpenFailure =
    (url: string) =>
    (error: unknown): void => {
      stderr(
        `viewer: could not open a browser automatically (${errorMessage(error)}); open ${url} manually`,
      )
    }
  const openBrowser =
    options.openBrowser ??
    ((url: string) => {
      defaultOpenBrowser(url, reportOpenFailure(url))
    })

  let parsed: ParsedViewerArgs
  try {
    parsed = parseViewerArgs(argv, env, cwd)
  } catch (error) {
    stderr(`viewer: ${errorMessage(error)}`)
    return 1
  }
  if (parsed.help) {
    stdout(VIEWER_HELP_TEXT)
    return 0
  }
  const assetDir = options.assetDir ?? resolveAssetDir(env, cwd)
  let handle: ViewerServerHandle
  try {
    const token = generateViewerToken()
    handle = await createViewerServer({
      dbPath: parsed.databasePath,
      assetDir,
      token,
      port: parsed.port,
      onServerError: (error) => {
        stderr(`viewer: server error: ${errorMessage(error)}`)
      },
    })
  } catch (error) {
    stderr(`viewer: ${errorMessage(error)}`)
    return 1
  }
  const ready: ViewerReadyInfo = {
    url: handle.url,
    host: handle.host,
    port: handle.port,
    token: handle.token,
    dbPath: parsed.databasePath,
    assetDir,
  }

  const externalSignal = options.signal
  let resolveStop: () => void = () => {}
  const stopped = new Promise<void>((resolve) => {
    resolveStop = resolve
  })
  const stop = (): void => resolveStop()
  const onSigint = (): void => stop()
  const onSigterm = (): void => stop()
  let addedAbortListener = false
  if (externalSignal !== undefined) {
    if (externalSignal.aborted) stop()
    else {
      externalSignal.addEventListener('abort', stop, { once: true })
      addedAbortListener = true
    }
  } else {
    process.once('SIGINT', onSigint)
    process.once('SIGTERM', onSigterm)
  }
  try {
    stdout(handle.url)
    if (!parsed.noOpen) {
      try {
        const opened = openBrowser(handle.url)
        void Promise.resolve(opened).catch(reportOpenFailure(handle.url))
      } catch (error) {
        reportOpenFailure(handle.url)(error)
      }
    }
    options.onReady?.(ready)
    await stopped
    return 0
  } finally {
    if (externalSignal !== undefined) {
      if (addedAbortListener) externalSignal.removeEventListener('abort', stop)
    } else {
      process.off('SIGINT', onSigint)
      process.off('SIGTERM', onSigterm)
    }
    await handle.close()
  }
}
