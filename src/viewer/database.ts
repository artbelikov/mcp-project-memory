import { statSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { DEFAULT_BUSY_TIMEOUT_MS } from '../db/database.js'
import { currentSchemaVersion } from '../db/migrations.js'
import { HarnessError } from '../errors.js'

export const VIEWER_REQUIRED_TABLES = [
  'schema_migrations',
  'project_meta',
  'tasks',
  'task_deps',
  'task_dep_history',
  'task_tombstones',
  'task_allocator',
  'task_id_anomalies',
  'decisions',
  'handoff_sections',
  'plan_sections',
  'facts',
  'facts_fts',
  'entities',
  'links',
  'fact_confirmations',
  'fact_events',
  'reviews',
  'review_findings',
  'review_refutations',
  'review_checks',
  'review_coverage',
  'readiness_checks',
  'readiness_requirement_snapshots',
  'requirements',
  'task_criteria',
  'review_criteria',
  'task_claims',
  'sessions',
  'session_checkpoints',
  'session_refs',
  'session_close_requests',
  'session_log',
] as const

export type ViewerSnapshotOptions = {
  busyTimeoutMs?: number
}

export type ViewerDatabaseInfo = {
  path: string
  schemaVersion: number
}

type SqliteErrorShape = Error & {
  code?: unknown
  errcode?: unknown
  errstr?: unknown
}

export function isSqliteBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof HarnessError) return false
  const shaped = error as SqliteErrorShape
  const errcode = typeof shaped.errcode === 'number' ? shaped.errcode : undefined
  const primary = errcode === undefined ? undefined : errcode & 0xff
  if (primary === 5 || primary === 6) return true
  const errstr = typeof shaped.errstr === 'string' ? shaped.errstr : ''
  if (/SQLITE_(BUSY|LOCKED)/i.test(errstr)) return true
  if (/(^|\W)(busy|locked)(\W|$)/i.test(errstr)) return true
  return /SQLITE_(BUSY|LOCKED)|(^|\W)(busy|locked)(\W|$)/i.test(error.message)
}

function busyViewerError(dbPath: string, cause: unknown): HarnessError {
  const failure = new HarnessError(
    'conflict',
    `viewer database path "${dbPath}" is busy or locked (SQLITE_BUSY); another connection holds the database lock — retry after it finishes or close the competing connection`,
  )
  failure.cause = cause
  return failure
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function readOnlyOpenGuidance(dbPath: string, walPresent: boolean, reason: string): string {
  return `cannot open viewer database path "${dbPath}" read-only (WAL ${walPresent ? 'present' : 'absent'}): ${reason}. Ensure the database path and its directory are readable; if the store is in WAL mode inside a read-only directory, copy the database with any -wal/-shm files to a writable location and retry the viewer.`
}

export function hasNonEmptyWal(dbPath: string): boolean {
  try {
    return statSync(`${dbPath}-wal`).size > 0
  } catch {
    return false
  }
}

export function assertViewerDatabaseFile(dbPath: string): void {
  let info: ReturnType<typeof statSync>
  try {
    info = statSync(dbPath)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      throw new HarnessError(
        'not-found',
        `viewer database path "${dbPath}" does not exist; pass a SQLite database file or a directory containing harness.db`,
      )
    }
    throw new HarnessError(
      'invalid',
      `cannot access viewer database path "${dbPath}"${code.length > 0 ? ` (${code})` : ''}`,
    )
  }
  if (!info.isFile()) {
    throw new HarnessError(
      'invalid',
      `viewer database path "${dbPath}" is not a file; pass a SQLite database file or a directory containing harness.db`,
    )
  }
}

export function resolveViewerDatabasePath(
  rawTarget: string | undefined,
  env: Record<string, string | undefined>,
  cwd: string,
): string {
  if (rawTarget === undefined) {
    const rawDir = (env.DATA_DIR ?? 'data').trim()
    const dataDir =
      rawDir.length === 0 ? join(cwd, 'data') : isAbsolute(rawDir) ? rawDir : join(cwd, rawDir)
    return join(dataDir, 'harness.db')
  }
  const absolute = isAbsolute(rawTarget) ? rawTarget : join(cwd, rawTarget)
  let isDirectory = false
  try {
    isDirectory = statSync(absolute).isDirectory()
  } catch {
    isDirectory = false
  }
  if (isDirectory || /[\\/]$/.test(rawTarget)) return join(absolute, 'harness.db')
  return absolute
}

export function openViewerSnapshot(
  dbPath: string,
  options: ViewerSnapshotOptions = {},
): DatabaseSync {
  assertViewerDatabaseFile(dbPath)
  const walPresent = hasNonEmptyWal(dbPath)
  const location = walPresent ? dbPath : `${pathToFileURL(dbPath).href}?immutable=1`
  let db: DatabaseSync
  try {
    db = new DatabaseSync(location, { readOnly: true })
  } catch (error) {
    if (isSqliteBusyError(error)) throw busyViewerError(dbPath, error)
    throw new HarnessError('invalid', readOnlyOpenGuidance(dbPath, walPresent, errorMessage(error)))
  }
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`)
    } catch {
      void 0
    }
    try {
      db.exec('PRAGMA query_only = ON')
    } catch {
      void 0
    }
    try {
      db.exec('PRAGMA temp_store = MEMORY')
    } catch {
      void 0
    }
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      void 0
    }
    if (isSqliteBusyError(error)) throw busyViewerError(dbPath, error)
    const reason = errorMessage(error)
    throw new HarnessError(
      'invalid',
      `failed to prepare read-only viewer snapshot for database path "${dbPath}": ${reason}. Ensure the database path and its directory are readable; if the store is in WAL mode inside a read-only directory, copy the database with any -wal/-shm files to a writable location and retry the viewer.`,
    )
  }
}

export function appliedSchemaVersion(db: DatabaseSync): number {
  const row = db.prepare('SELECT MAX(id) AS maxId FROM schema_migrations').get() as
    | { maxId: number | null }
    | undefined
  if (row === undefined || row.maxId === null) {
    throw new HarnessError(
      'invalid',
      'viewer database schema_migrations has no applied migrations; expected a project-memory database',
    )
  }
  return row.maxId
}

export function validateViewerDatabase(
  dbPath: string,
  options: ViewerSnapshotOptions = {},
): ViewerDatabaseInfo {
  assertViewerDatabaseFile(dbPath)
  const db = openViewerSnapshot(dbPath, options)
  try {
    const tableRows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as unknown as { name: string }[]
    const tables = new Set(tableRows.map((row) => row.name))
    if (!tables.has('schema_migrations')) {
      throw new HarnessError(
        'invalid',
        `viewer database path "${dbPath}" is not a project-memory database: missing schema_migrations table (empty or unrelated SQLite file)`,
      )
    }
    const expected = currentSchemaVersion()
    const versionRow = db.prepare('SELECT MAX(id) AS maxId FROM schema_migrations').get() as
      | { maxId: number | null }
      | undefined
    const applied = versionRow?.maxId ?? null
    if (applied === null) {
      throw new HarnessError(
        'invalid',
        `viewer database path "${dbPath}" has no applied migrations in schema_migrations; expected schema version ${expected}`,
      )
    }
    if (applied < expected) {
      throw new HarnessError(
        'invalid',
        `viewer database path "${dbPath}" uses schema version ${applied}, which is older than this viewer supports (schema version ${expected}); run the current server against this database to migrate it before opening the viewer`,
      )
    }
    if (applied > expected) {
      throw new HarnessError(
        'invalid',
        `viewer database path "${dbPath}" uses schema version ${applied}, which is newer than this viewer supports (schema version ${expected}); upgrade the viewer or restore a pre-upgrade backup`,
      )
    }
    const missing = VIEWER_REQUIRED_TABLES.filter((table) => !tables.has(table))
    if (missing.length > 0) {
      throw new HarnessError(
        'invalid',
        `viewer database path "${dbPath}" is missing required project-memory tables: ${missing.join(', ')}; it may be an unrelated or partially migrated database`,
      )
    }
    return { path: dbPath, schemaVersion: applied }
  } catch (error) {
    if (error instanceof HarnessError) throw error
    if (isSqliteBusyError(error)) throw busyViewerError(dbPath, error)
    const reason = errorMessage(error)
    throw new HarnessError(
      'invalid',
      `cannot read viewer database path "${dbPath}" as a project-memory SQLite database: ${reason}. Ensure the path points to a readable harness.db file; if the store is in WAL mode inside a read-only directory, copy the database with any -wal/-shm files to a writable location and retry the viewer.`,
    )
  } finally {
    db.close()
  }
}
