import { mkdirSync, statSync } from 'node:fs'
import { dirname } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { pathToFileURL } from 'node:url'
import { HarnessError } from '../errors.js'
import { assertSchemaSupported, migrate } from './migrations.js'

export const DEFAULT_BUSY_TIMEOUT_MS = 5000
export const DEFAULT_BUSY_RETRY_ATTEMPTS = 5
export const DEFAULT_BUSY_RETRY_DELAY_MS = 25

export type BusyRetryOptions = {
  attempts?: number
  delayMs?: number
}

export type DatabaseOpenOptions = BusyRetryOptions & {
  busyTimeoutMs?: number
  afterLock?: () => void
  readOnly?: boolean
}

type SqliteErrorShape = Error & {
  code?: unknown
  errcode?: unknown
  errstr?: unknown
}

function isBusyError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  if (error instanceof HarnessError) return false
  const shaped = error as SqliteErrorShape
  const errcode = typeof shaped.errcode === 'number' ? shaped.errcode : undefined
  const primary = errcode === undefined ? undefined : errcode & 0xff
  if (primary === 5 || primary === 6) return true
  if (shaped.code !== 'ERR_SQLITE_ERROR') return false
  const errstr = typeof shaped.errstr === 'string' ? shaped.errstr : ''
  return (
    /(^|\W)(busy|locked)(\W|$)/i.test(errstr) || /(^|\W)(busy|locked)(\W|$)/i.test(error.message)
  )
}

function sleepSync(ms: number): void {
  if (ms <= 0) return
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
}

function busyFailure(error: unknown, attempts: number): HarnessError {
  const failure = new HarnessError(
    'conflict',
    `database is busy after ${attempts} attempts (SQLITE_BUSY); another connection holds the write lock — retry after it finishes or close the competing connection`,
  )
  failure.cause = error
  return failure
}

export function withBusyRetry<T>(run: () => T, options: BusyRetryOptions = {}): T {
  const attempts = Math.max(1, Math.floor(options.attempts ?? DEFAULT_BUSY_RETRY_ATTEMPTS))
  const delayMs = Math.max(0, Math.floor(options.delayMs ?? DEFAULT_BUSY_RETRY_DELAY_MS))
  let lastBusy: unknown
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      return run()
    } catch (error) {
      if (!isBusyError(error)) throw error
      lastBusy = error
      if (attempt < attempts) sleepSync(delayMs * attempt)
    }
  }
  throw busyFailure(lastBusy, attempts)
}

function hasUncheckpointedWal(path: string): boolean {
  try {
    return statSync(`${path}-wal`).size > 0
  } catch {
    return false
  }
}

export function openDatabaseReadOnly(
  path: string,
  options: BusyRetryOptions & { busyTimeoutMs?: number } = {},
): DatabaseSync {
  let fileInfo: ReturnType<typeof statSync>
  try {
    fileInfo = statSync(path)
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String(error.code) : ''
    if (code === 'ENOENT') {
      throw new HarnessError('not-found', `database file "${path}" does not exist`)
    }
    throw new HarnessError(
      'invalid',
      `cannot access database file "${path}" read-only${code.length > 0 ? ` (${code})` : ''}`,
    )
  }
  if (!fileInfo.isFile()) {
    throw new HarnessError('invalid', `diagnostics database path "${path}" is not a file`)
  }
  const walPresent = hasUncheckpointedWal(path)
  const location = walPresent ? path : `${pathToFileURL(path).href}?immutable=1`
  let db: DatabaseSync
  try {
    db = new DatabaseSync(location, { readOnly: true })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new HarnessError(
      'invalid',
      `cannot open database "${path}" read-only (WAL ${walPresent ? 'present' : 'absent'}): ${reason}. Ensure the file and its directory are readable; if the store is in WAL mode inside a read-only directory, copy the database with any -wal/-shm files to a writable location and retry diagnostics.`,
    )
  }
  const retry: BusyRetryOptions = {
    attempts: options.attempts,
    delayMs: options.delayMs,
  }
  try {
    try {
      db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`)
    } catch {
      void 0
    }
    withBusyRetry(() => db.exec('PRAGMA temp_store = MEMORY'), retry)
    withBusyRetry(() => db.exec('PRAGMA foreign_keys = ON'), retry)
    withBusyRetry(() => assertSchemaSupported(db), retry)
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      void 0
    }
    throw error
  }
}

export function openDatabase(path: string, options: DatabaseOpenOptions = {}): DatabaseSync {
  if (options.readOnly === true) return openDatabaseReadOnly(path, options)
  mkdirSync(dirname(path), { recursive: true })
  const db = new DatabaseSync(path)
  const retry: BusyRetryOptions = {
    attempts: options.attempts,
    delayMs: options.delayMs,
  }
  try {
    db.exec(`PRAGMA busy_timeout = ${options.busyTimeoutMs ?? DEFAULT_BUSY_TIMEOUT_MS}`)
    withBusyRetry(() => db.exec('PRAGMA foreign_keys = ON'), retry)
    withBusyRetry(() => assertSchemaSupported(db), retry)
    withBusyRetry(() => db.exec('PRAGMA journal_mode = WAL'), retry)
    withBusyRetry(() => db.exec('PRAGMA synchronous = NORMAL'), retry)
    migrate(db, { ...retry, afterLock: options.afterLock })
    return db
  } catch (error) {
    try {
      db.close()
    } catch {
      void 0
    }
    throw error
  }
}

export function closeDatabase(db: DatabaseSync): void {
  try {
    db.exec('PRAGMA wal_checkpoint(TRUNCATE)')
  } finally {
    db.close()
  }
}

export function withReadTransaction<T>(
  db: DatabaseSync,
  body: () => T,
  options: BusyRetryOptions = {},
): T {
  if (db.isTransaction) {
    throw new HarnessError(
      'invalid',
      'cannot start a nested transaction: a transaction is already active on this connection',
    )
  }
  return withBusyRetry(() => {
    db.exec('BEGIN DEFERRED')
    try {
      const value = body()
      db.exec('COMMIT')
      return value
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK')
        } catch {
          void 0
        }
      }
      throw error
    }
  }, options)
}

export function withTransaction<T>(
  db: DatabaseSync,
  body: () => T,
  options: BusyRetryOptions = {},
): T {
  if (db.isTransaction) {
    throw new HarnessError(
      'invalid',
      'cannot start a nested transaction: a transaction is already active on this connection',
    )
  }
  return withBusyRetry(() => {
    db.exec('BEGIN IMMEDIATE')
    try {
      const value = body()
      db.exec('COMMIT')
      return value
    } catch (error) {
      if (db.isTransaction) {
        try {
          db.exec('ROLLBACK')
        } catch {
          void 0
        }
      }
      throw error
    }
  }, options)
}

export function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && /UNIQUE constraint failed/i.test(error.message)
}

export function withUniqueRetry<T>(run: () => T, attempts = 3): T {
  let lastError: unknown
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      return run()
    } catch (error) {
      if (!isUniqueViolation(error)) throw error
      lastError = error
    }
  }
  throw lastError
}
