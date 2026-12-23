import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openDatabase } from '../src/db/database.js'
import { currentSchemaVersion } from '../src/db/migrations.js'
import { HarnessError } from '../src/errors.js'
import {
  appliedSchemaVersion,
  assertViewerDatabaseFile,
  hasNonEmptyWal,
  isSqliteBusyError,
  openViewerSnapshot,
  resolveViewerDatabasePath,
  VIEWER_REQUIRED_TABLES,
  validateViewerDatabase,
} from '../src/viewer/database.js'
import {
  createViewerFixture,
  fileDigest,
  sidecarState,
  type ViewerFixture,
} from './viewer-support.js'

let fixture: ViewerFixture | undefined
const extraDirs: string[] = []

afterEach(async () => {
  await fixture?.cleanup()
  fixture = undefined
  for (const dir of extraDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

async function createFixture(): Promise<ViewerFixture> {
  const created = await createViewerFixture()
  fixture = created
  return created
}

function mutateDatabase(dbPath: string, run: (db: DatabaseSync) => void): void {
  const db = new DatabaseSync(dbPath)
  try {
    run(db)
  } finally {
    db.close()
  }
}

describe('viewer database path resolution', () => {
  it('resolves explicit files, directories and env defaults', async () => {
    const f = await createFixture()
    expect(resolveViewerDatabasePath(f.dbPath, {}, f.root)).toBe(f.dbPath)
    expect(resolveViewerDatabasePath(f.dataDir, {}, f.root)).toBe(f.dbPath)
    expect(resolveViewerDatabasePath('data', {}, f.root)).toBe(
      path.join(f.root, 'data', 'harness.db'),
    )
    expect(resolveViewerDatabasePath(undefined, {}, f.root)).toBe(
      path.join(f.root, 'data', 'harness.db'),
    )
    expect(resolveViewerDatabasePath(undefined, { DATA_DIR: '' }, f.root)).toBe(
      path.join(f.root, 'data', 'harness.db'),
    )
    expect(resolveViewerDatabasePath(undefined, { DATA_DIR: 'custom' }, f.root)).toBe(
      path.join(f.root, 'custom', 'harness.db'),
    )
    expect(resolveViewerDatabasePath(undefined, { DATA_DIR: f.dataDir }, f.root)).toBe(f.dbPath)
    const missingWithSlash = `${path.join(f.root, 'missing')}${path.sep}`
    expect(resolveViewerDatabasePath(missingWithSlash, {}, f.root)).toBe(
      path.join(f.root, 'missing', 'harness.db'),
    )
    const missingFile = path.join(f.root, 'missing.db')
    expect(resolveViewerDatabasePath(missingFile, {}, f.root)).toBe(missingFile)
  })

  it('reports missing, non-file and nested-under-file paths with viewer wording', async () => {
    const f = await createFixture()
    const missing = path.join(f.root, 'nope.db')
    expect(() => assertViewerDatabaseFile(missing)).toThrow(HarnessError)
    expect(() => assertViewerDatabaseFile(missing)).toThrow(
      /viewer database path .* does not exist; pass a SQLite database file/,
    )
    expect(() => assertViewerDatabaseFile(f.dataDir)).toThrow(
      /viewer database path .* is not a file/,
    )
    expect(() => validateViewerDatabase(path.join(f.dbPath, 'child'))).toThrow(/does not exist/)
  })
})

describe('viewer database validation', () => {
  it('accepts the current schema version and reads project identity', async () => {
    fixture = await createViewerFixture()
    const info = validateViewerDatabase(fixture.dbPath)
    expect(info).toEqual({ path: fixture.dbPath, schemaVersion: currentSchemaVersion() })
    const snapshot = openViewerSnapshot(fixture.dbPath)
    try {
      expect(appliedSchemaVersion(snapshot)).toBe(currentSchemaVersion())
      expect(VIEWER_REQUIRED_TABLES.length).toBeGreaterThan(30)
    } finally {
      snapshot.close()
    }
  })

  it('rejects empty, unrelated and corrupt files with clear viewer errors', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-viewer-db-'))
    extraDirs.push(dir)
    const empty = path.join(dir, 'empty.db')
    await writeFile(empty, '')
    expect(() => validateViewerDatabase(empty)).toThrow(
      /is not a project-memory database: missing schema_migrations table/,
    )
    const unrelated = path.join(dir, 'unrelated.db')
    mutateDatabase(unrelated, (db) => {
      db.exec('CREATE TABLE unrelated (id INTEGER PRIMARY KEY, value TEXT)')
    })
    expect(() => validateViewerDatabase(unrelated)).toThrow(
      /is not a project-memory database: missing schema_migrations table/,
    )
    const corrupt = path.join(dir, 'corrupt.db')
    await writeFile(corrupt, 'this is definitely not a SQLite database file'.repeat(200))
    expect(() => validateViewerDatabase(corrupt)).toThrow(/viewer database path|viewer cannot/)
  })

  it('rejects missing required harness tables', async () => {
    const f = await createFixture()
    mutateDatabase(f.dbPath, (db) => {
      db.exec('DROP TABLE facts_fts')
      db.exec('DROP TABLE session_log')
    })
    expect(() => validateViewerDatabase(f.dbPath)).toThrow(
      /missing required project-memory tables: .*facts_fts.*session_log/,
    )
  })

  it('rejects empty, older and newer schema migrations', async () => {
    const f = await createFixture()
    const current = currentSchemaVersion()
    const olderPath = path.join(f.root, 'older.db')
    const newerPath = path.join(f.root, 'newer.db')
    const emptyPath = path.join(f.root, 'empty-migrations.db')
    mutateDatabase(f.dbPath, (db) => {
      db.exec(`VACUUM INTO '${olderPath.replaceAll("'", "''")}'`)
    })
    mutateDatabase(olderPath, (db) => {
      db.exec('DELETE FROM schema_migrations WHERE id = (SELECT MAX(id) FROM schema_migrations)')
      db.exec('DROP TABLE session_log')
    })
    expect(() => validateViewerDatabase(olderPath)).toThrow(
      new RegExp(
        `uses schema version ${current - 1}, which is older than this viewer supports \\(schema version ${current}\\)`,
      ),
    )
    mutateDatabase(f.dbPath, (db) => {
      db.exec(`VACUUM INTO '${newerPath.replaceAll("'", "''")}'`)
    })
    mutateDatabase(newerPath, (db) => {
      db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
        current + 1,
        '2026-01-01T00:00:00.000Z',
      )
    })
    expect(() => validateViewerDatabase(newerPath)).toThrow(
      new RegExp(
        `uses schema version ${current + 1}, which is newer than this viewer supports \\(schema version ${current}\\)`,
      ),
    )
    mutateDatabase(f.dbPath, (db) => {
      db.exec(`VACUUM INTO '${emptyPath.replaceAll("'", "''")}'`)
    })
    mutateDatabase(emptyPath, (db) => {
      db.exec('DELETE FROM schema_migrations')
    })
    expect(() => validateViewerDatabase(emptyPath)).toThrow(
      new RegExp(
        `has no applied migrations in schema_migrations; expected schema version ${current}`,
      ),
    )
    mutateDatabase(emptyPath, (db) => {
      expect(() => appliedSchemaVersion(db)).toThrow(/has no applied migrations/)
    })
  })
})

describe('viewer read-only snapshots', () => {
  it('opens immutable snapshots when no non-empty WAL exists and rejects writes', async () => {
    const f = await createFixture()
    const beforeDigest = fileDigest(f.dbPath)
    const beforeSidecars = sidecarState(f.dbPath)
    expect(hasNonEmptyWal(f.dbPath)).toBe(false)
    const snapshot = openViewerSnapshot(f.dbPath)
    try {
      const queryOnly = snapshot.prepare('PRAGMA query_only').get() as { query_only: number }
      expect(queryOnly.query_only).toBe(1)
      const rows = snapshot.prepare('SELECT COUNT(*) AS count FROM tasks').get() as {
        count: number
      }
      expect(rows.count).toBe(0)
      expect(() =>
        snapshot.exec(
          "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 's', 'o')",
        ),
      ).toThrow(/readonly|read-only/i)
      expect(() =>
        snapshot.exec('CREATE TABLE viewer_should_not_write (id INTEGER PRIMARY KEY)'),
      ).toThrow(/readonly|read-only/i)
    } finally {
      snapshot.close()
    }
    expect(fileDigest(f.dbPath)).toBe(beforeDigest)
    expect(sidecarState(f.dbPath)).toEqual(beforeSidecars)
  })

  it('opens a WAL-aware read-only snapshot when an uncheckpointed WAL exists', async () => {
    const f = await createFixture()
    const writer = openDatabase(f.dbPath)
    try {
      writer.exec(
        "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 'wal-session', 'visible-in-wal')",
      )
      expect(hasNonEmptyWal(f.dbPath)).toBe(true)
      const walBefore = sidecarState(f.dbPath)
      expect(walBefore.walSize).toBeGreaterThan(0)
      validateViewerDatabase(f.dbPath)
      const snapshot = openViewerSnapshot(f.dbPath)
      try {
        const row = snapshot.prepare('SELECT outcome FROM session_log').get() as { outcome: string }
        expect(row.outcome).toBe('visible-in-wal')
        expect(() =>
          snapshot.exec(
            "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 's', 'x')",
          ),
        ).toThrow(/readonly|read-only/i)
      } finally {
        snapshot.close()
      }
      expect(sidecarState(f.dbPath).walSize).toBeGreaterThan(0)
      const afterWal = sidecarState(f.dbPath)
      expect(afterWal.wal).not.toBeNull()
    } finally {
      writer.close()
    }
    expect(hasNonEmptyWal(f.dbPath)).toBe(false)
    const clean = openViewerSnapshot(f.dbPath)
    try {
      const row = clean.prepare('SELECT outcome FROM session_log').get() as { outcome: string }
      expect(row.outcome).toBe('visible-in-wal')
    } finally {
      clean.close()
    }
  })
})

describe('sqlite busy error detection', () => {
  it('detects raw busy and locked shapes but not HarnessError', () => {
    const primary = Object.assign(new Error('busy'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
    const locked = Object.assign(new Error('locked'), { code: 'ERR_SQLITE_ERROR', errcode: 6 })
    const withErrstr = Object.assign(new Error('failure'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 1,
      errstr: 'database is locked',
    })
    expect(isSqliteBusyError(primary)).toBe(true)
    expect(isSqliteBusyError(locked)).toBe(true)
    expect(isSqliteBusyError(withErrstr)).toBe(true)
    expect(isSqliteBusyError(new Error('database is locked'))).toBe(true)
    expect(isSqliteBusyError(new Error('SQLITE_BUSY: database is busy'))).toBe(true)
    expect(isSqliteBusyError(new HarnessError('conflict', 'busy'))).toBe(false)
    expect(isSqliteBusyError(new Error('unrelated failure'))).toBe(false)
    expect(isSqliteBusyError('not an error')).toBe(false)
  })

  it('leaves no sidecar files after fixture creation', async () => {
    const f = await createFixture()
    expect(sidecarState(f.dbPath)).toEqual({ wal: null, shm: null, walSize: null })
  })
})
