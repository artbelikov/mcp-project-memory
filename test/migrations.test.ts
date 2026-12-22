import { copyFile, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { updateTask } from '../src/application/tasks.js'
import { closeDatabase, openDatabase, withTransaction } from '../src/db/database.js'
import { MIGRATIONS, migrate } from '../src/db/migrations.js'
import { HarnessError } from '../src/errors.js'
import { getProjectIdentity } from '../src/repositories/project.js'
import { TasksRepository } from '../src/repositories/tasks.js'
import { exportHarness, importHarness } from '../src/repositories/transfer.js'
import { createHarnessStore } from '../src/store.js'

function seededV1(): DatabaseSync {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys = ON')
  db.exec(
    'CREATE TABLE IF NOT EXISTS schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
  )
  for (const statement of MIGRATIONS[0]?.statements ?? []) db.exec(statement)
  db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
    1,
    '2026-11-15T00:00:00.000Z',
  )
  const task = db.prepare(
    'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  task.run(
    'T1',
    'seed one',
    'todo',
    'first seed',
    '2026-11-15T00:00:00.000Z',
    '2026-11-15T00:00:00.000Z',
  )
  task.run('T2', 'seed two', 'done', '', '2026-11-15T00:00:00.000Z', '2026-11-15T00:00:00.000Z')
  db.prepare('INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)').run('T2', 'T1')
  db.prepare(
    'INSERT INTO decisions (ref, title, body, category, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run('D1', 'seed decision', 'chosen path', 'architecture', '2026-11-15T00:00:00.000Z')
  db.prepare('INSERT INTO session_log (date, session, outcome) VALUES (?, ?, ?)').run(
    '2026-11-15',
    'seed-session',
    'seeded the store',
  )
  db.prepare(
    'INSERT INTO plan_sections (id, title, content, position, updated_at) VALUES (?, ?, ?, ?, ?)',
  ).run('scope', 'Scope', 'seed plan', 1.0, '2026-11-15T00:00:00.000Z')
  db.prepare(
    'INSERT INTO handoff_sections (name, body, position, updated_at) VALUES (?, ?, ?, ?)',
  ).run('last-completed', 'seeded', 1.0, '2026-11-15T00:00:00.000Z')
  return db
}

function exists(db: DatabaseSync, type: 'table' | 'trigger', name: string): boolean {
  return (
    db.prepare('SELECT 1 FROM sqlite_master WHERE type = ? AND name = ?').get(type, name) !==
    undefined
  )
}

function count(db: DatabaseSync, sql: string): number {
  return (db.prepare(sql).get() as { n: number }).n
}

function seededV5(dbPath: string, seed: (db: DatabaseSync) => void): void {
  const legacy = new DatabaseSync(dbPath)
  try {
    legacy.exec('PRAGMA foreign_keys = ON')
    legacy.exec('CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    for (const migration of MIGRATIONS.filter((entry) => entry.id <= 5)) {
      for (const statement of migration.statements) legacy.exec(statement)
      legacy
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(migration.id, '2026-12-01T00:00:00.000Z')
    }
    seed(legacy)
  } finally {
    legacy.close()
  }
}

function insertLegacyTask(db: DatabaseSync, id: string, title = `legacy ${id}`): void {
  db.prepare(
    'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(id, title, 'todo', `spec ${id}`, '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
}

describe('migrations', () => {
  it('upgrades a populated v1 database without losing data', () => {
    const db = seededV1()
    migrate(db)

    const applied = (
      db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as { id: number }[]
    ).map((row) => row.id)
    expect(applied).toEqual(MIGRATIONS.map((migration) => migration.id))

    for (const table of [
      'facts',
      'facts_fts',
      'entities',
      'links',
      'fact_confirmations',
      'reviews',
      'review_findings',
      'review_refutations',
      'review_checks',
      'review_coverage',
      'readiness_checks',
      'project_meta',
      'task_tombstones',
      'task_allocator',
      'task_dep_history',
      'task_id_anomalies',
      'task_claims',
    ]) {
      expect(exists(db, 'table', table)).toBe(true)
    }
    for (const trigger of [
      'facts_ai',
      'facts_ad',
      'facts_au',
      'tasks_ad_links',
      'plan_sections_ad_links',
      'tasks_ad_facts_task',
      'facts_ins_supersedes_format',
      'facts_upd_supersedes_format',
      'tasks_ad_reviews',
    ]) {
      expect(exists(db, 'trigger', trigger)).toBe(true)
    }

    expect(count(db, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
    expect(count(db, 'SELECT COUNT(*) AS n FROM task_deps')).toBe(1)
    expect(
      (db.prepare('SELECT title FROM decisions WHERE ref = ?').get('D1') as { title: string })
        .title,
    ).toBe('seed decision')
    expect(count(db, 'SELECT COUNT(*) AS n FROM plan_sections')).toBe(1)
    expect(count(db, 'SELECT COUNT(*) AS n FROM handoff_sections')).toBe(1)
    const preservedHandoff = db
      .prepare(
        'SELECT scope_kind, scope_id, name, body, revision, deleted FROM handoff_sections WHERE name = ?',
      )
      .get('last-completed') as {
      scope_kind: string
      scope_id: string
      name: string
      body: string
      revision: number
      deleted: number
    }
    expect(preservedHandoff).toEqual({
      scope_kind: 'global',
      scope_id: '',
      name: 'last-completed',
      body: 'seeded',
      revision: 1,
      deleted: 0,
    })
    expect(count(db, 'SELECT COUNT(*) AS n FROM task_claims')).toBe(0)
    expect(count(db, 'SELECT COUNT(*) AS n FROM session_log')).toBe(1)

    const insertDrill = (revision: number | string): void => {
      db.prepare(
        `INSERT INTO readiness_checks
          (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        'T1',
        revision,
        'g',
        'seed spec',
        '[]',
        '["none"]',
        '["pnpm test"]',
        'a'.repeat(64),
        '2026-01-01T00:00:00.000Z',
      )
    }
    insertDrill(1)
    expect(() => insertDrill(1)).toThrow(/UNIQUE constraint failed/)
    expect(() => insertDrill('not-a-number')).toThrow(/CHECK constraint failed/)
    expect(() => insertDrill(0)).toThrow(/CHECK constraint failed/)

    db.prepare(
      `INSERT INTO facts (ref, kind, title, body, origin, confidence, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      'F1',
      'note',
      'post migration fact',
      'indexed after upgrade',
      'agent',
      1,
      '2026-11-16T00:00:00.000Z',
    )
    const hit = db
      .prepare(
        'SELECT f.ref AS ref FROM facts_fts JOIN facts f ON f.id = facts_fts.rowid WHERE facts_fts MATCH ?',
      )
      .all('post') as { ref: string }[]
    expect(hit.map((row) => row.ref)).toEqual(['F1'])
    db.close()
  })

  it('is idempotent', () => {
    const db = seededV1()
    migrate(db)
    migrate(db)
    expect(count(db, 'SELECT COUNT(*) AS n FROM schema_migrations')).toBe(MIGRATIONS.length)
    expect(count(db, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
    db.close()
  })

  it('rejects malformed supersedes refs at the schema level', () => {
    const db = seededV1()
    migrate(db)
    const insert = (supersedes: string): void => {
      db.prepare(
        `INSERT INTO facts (ref, kind, title, body, origin, confidence, supersedes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        `F${Math.floor(Math.random() * 1_000_000)}`,
        'note',
        't',
        'b',
        'agent',
        1,
        supersedes,
        '2026-11-16T00:00:00.000Z',
      )
    }
    expect(() => insert('X1')).toThrow(/must be an F-ref/)
    expect(() => insert('Fabc')).toThrow(/must be an F-ref/)
    expect(() => insert('F12')).not.toThrow()
    db.close()
  })

  it('rejects unknown future schema versions without modifying the database', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
    db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
      99,
      '2026-12-22T00:00:00.000Z',
    )
    let failure: unknown
    try {
      migrate(db)
    } catch (error) {
      failure = error
    }
    expect(failure).toBeInstanceOf(HarnessError)
    expect((failure as HarnessError).code).toBe('invalid')
    expect((failure as Error).message).toMatch(/version 99 is newer than this server supports/i)
    expect((failure as Error).message).toMatch(/unknown future schema/i)
    expect(applied(db)).toEqual([99])
    expect(exists(db, 'table', 'tasks')).toBe(false)
    expect(db.isTransaction).toBe(false)
    db.close()
  })

  it('rolls back pending migrations when a later migration statement fails', () => {
    const db = seededV1()
    db.exec('CREATE TRIGGER facts_ins_supersedes_format BEFORE INSERT ON tasks BEGIN SELECT 1; END')
    expect(() => migrate(db)).toThrow(/trigger facts_ins_supersedes_format already exists/)
    expect(applied(db)).toEqual([1])
    for (const table of [
      'facts',
      'facts_fts',
      'entities',
      'links',
      'fact_confirmations',
      'reviews',
      'readiness_checks',
    ]) {
      expect(exists(db, 'table', table)).toBe(false)
    }
    for (const trigger of ['facts_ai', 'facts_ad', 'facts_au', 'facts_upd_supersedes_format']) {
      expect(exists(db, 'trigger', trigger)).toBe(false)
    }
    expect(count(db, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
    expect(db.isTransaction).toBe(false)
    db.close()
  })

  it('rejects nested transactions and rolls back the outer transaction', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE probe (value INTEGER)')
    expect(() =>
      withTransaction(db, () => {
        db.exec('INSERT INTO probe (value) VALUES (1)')
        withTransaction(db, () => {
          db.exec('INSERT INTO probe (value) VALUES (2)')
        })
      }),
    ).toThrow(/nested transaction/i)
    expect(count(db, 'SELECT COUNT(*) AS n FROM probe')).toBe(0)
    expect(db.isTransaction).toBe(false)
    db.close()
  })

  it('refuses to migrate inside an active transaction', () => {
    const db = seededV1()
    db.exec('BEGIN IMMEDIATE')
    expect(() => migrate(db)).toThrow(/nested transaction/i)
    db.exec('ROLLBACK')
    expect(applied(db)).toEqual([1])
    expect(db.isTransaction).toBe(false)
    db.close()
  })

  it('gives fresh stores distinct durable project ids', () => {
    const first = new DatabaseSync(':memory:')
    const second = new DatabaseSync(':memory:')
    try {
      migrate(first)
      migrate(second)
      const firstId = getProjectIdentity(first)
      const secondId = getProjectIdentity(second)
      expect(firstId.id).toMatch(
        /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
      )
      expect(firstId.id).not.toBe(secondId.id)
      migrate(first)
      expect(getProjectIdentity(first).id).toBe(firstId.id)
    } finally {
      first.close()
      second.close()
    }
  })

  it('upgrades a populated v5 store preserving rows and identity across reopen, backfilling tombstones and anomalies', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-'))
    const dbPath = path.join(dir, 'harness.db')
    try {
      const legacy = new DatabaseSync(dbPath)
      try {
        legacy.exec('PRAGMA foreign_keys = ON')
        legacy.exec(
          'CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
        )
        for (const migration of MIGRATIONS.filter((entry) => entry.id <= 5)) {
          for (const statement of migration.statements) legacy.exec(statement)
          legacy
            .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
            .run(migration.id, '2026-12-01T00:00:00.000Z')
        }
        const task = legacy.prepare(
          'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        task.run(
          'T1',
          'legacy one',
          'todo',
          'legacy spec one',
          '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z',
        )
        task.run(
          'T2',
          'legacy two',
          'done',
          'legacy spec two',
          '2026-12-01T00:00:00.000Z',
          '2026-12-01T00:00:00.000Z',
        )
        legacy
          .prepare('INSERT INTO reviews (ref, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('CR1', 'T1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare('INSERT INTO reviews (ref, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('CR2', 'T9', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO readiness_checks
              (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'T1',
            1,
            'legacy goal',
            'legacy spec one',
            '["T88","T10000","D1"]',
            '["none"]',
            '["pnpm test"]',
            'a'.repeat(64),
            '2026-12-01T00:00:00.000Z',
          )
        legacy
          .prepare(
            `INSERT INTO facts (ref, kind, title, body, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('F1', 'note', 'legacy fact', 'legacy body', 'T5', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO facts (ref, kind, title, body, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'F2',
            'note',
            'ambiguous fact',
            'bad task ref',
            'bad task',
            '2026-12-01T00:00:00.000Z',
          )
        legacy
          .prepare('INSERT INTO session_log (date, session, outcome, task_id) VALUES (?, ?, ?, ?)')
          .run('2026-12-01', 'legacy-session', 'worked T100', 'T100')
        legacy
          .prepare(
            'INSERT INTO decisions (ref, title, body, task_id, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('D1', 'legacy decision', 'body', 'retired-slug', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare('INSERT INTO entities (name, kind, created_at) VALUES (?, ?, ?)')
          .run('svc', 'concept', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('task', 'T77', 'affects', 'entity', 'svc', '2026-12-01T00:00:00.000Z')
      } finally {
        legacy.close()
      }

      const upgraded = openDatabase(dbPath)
      let identity: ReturnType<typeof getProjectIdentity>
      try {
        identity = getProjectIdentity(upgraded)
        expect(identity.id).toMatch(
          /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
        )
        expect(identity.name).toBe('default')
        expect(applied(upgraded)).toEqual(MIGRATIONS.map((migration) => migration.id))
        expect(
          upgraded.prepare('SELECT title, archived_at FROM tasks WHERE id = ?').get('T1') as {
            title: string
            archived_at: string | null
          },
        ).toEqual({ title: 'legacy one', archived_at: null })
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM reviews')).toBe(2)
        expect(upgraded.prepare('SELECT task_id FROM readiness_checks').get()).toEqual({
          task_id: 'T1',
        })
        expect(upgraded.prepare('SELECT title FROM facts WHERE ref = ?').get('F1')).toEqual({
          title: 'legacy fact',
        })
        const tombstones = (
          upgraded.prepare('SELECT id FROM task_tombstones ORDER BY id').all() as unknown as {
            id: string
          }[]
        ).map((row) => row.id)
        expect(tombstones).toEqual(
          ['T1', 'T100', 'T2', 'T5', 'T77', 'T88', 'T9', 'retired-slug'].sort(),
        )
        expect(
          upgraded.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get(),
        ).toEqual({ last_number: 100 })
        const anomalies = upgraded
          .prepare('SELECT task_id, source FROM task_id_anomalies ORDER BY task_id')
          .all() as unknown as { task_id: string; source: string }[]
        expect(anomalies).toEqual([
          { task_id: 'T10000', source: 'readiness.serves' },
          { task_id: 'bad task', source: 'facts' },
        ])
      } finally {
        closeDatabase(upgraded)
      }

      const reopened = openDatabase(dbPath)
      try {
        expect(getProjectIdentity(reopened).id).toBe(identity.id)
        expect(count(reopened, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
        expect(count(reopened, 'SELECT COUNT(*) AS n FROM task_tombstones')).toBe(8)
      } finally {
        closeDatabase(reopened)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('restores an upgraded v5 store with historical tombstones into an empty target', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-restore-'))
    const sourcePath = path.join(dir, 'source.db')
    const targetPath = path.join(dir, 'target.db')
    try {
      const legacy = new DatabaseSync(sourcePath)
      try {
        legacy.exec('PRAGMA foreign_keys = ON')
        legacy.exec(
          'CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
        )
        for (const migration of MIGRATIONS.filter((entry) => entry.id <= 5)) {
          for (const statement of migration.statements) legacy.exec(statement)
          legacy
            .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
            .run(migration.id, '2026-12-01T00:00:00.000Z')
        }
        legacy
          .prepare(
            'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run(
            'T1',
            'legacy root',
            'todo',
            'legacy spec',
            '2026-12-01T00:00:00.000Z',
            '2026-12-01T00:00:00.000Z',
          )
        legacy
          .prepare(
            `INSERT INTO facts (ref, kind, title, body, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('F1', 'note', 'historical fact', 'body', 'T5', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare('INSERT INTO session_log (date, session, outcome, task_id) VALUES (?, ?, ?, ?)')
          .run('2026-12-01', 'legacy-session', 'worked T100', 'T100')
        legacy
          .prepare(
            'INSERT INTO decisions (ref, title, body, task_id, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('D1', 'legacy decision', 'body', 'retired-slug', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare('INSERT INTO reviews (ref, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('CR1', 'T9', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO readiness_checks
              (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'T1',
            1,
            'legacy goal',
            'legacy spec',
            '["T88"]',
            '["none"]',
            '["pnpm test"]',
            'a'.repeat(64),
            '2026-12-01T00:00:00.000Z',
          )
        legacy
          .prepare('INSERT INTO entities (name, kind, created_at) VALUES (?, ?, ?)')
          .run('svc', 'concept', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('task', 'T77', 'affects', 'entity', 'svc', '2026-12-01T00:00:00.000Z')
      } finally {
        legacy.close()
      }

      const source = openDatabase(sourcePath)
      let dump: ReturnType<typeof exportHarness>
      try {
        dump = exportHarness(source)
      } finally {
        closeDatabase(source)
      }
      const tombstoneIds = dump.task_tombstones.map((row) => row.id).sort()
      expect(tombstoneIds).toEqual(['T1', 'T100', 'T5', 'T77', 'T88', 'T9', 'retired-slug'].sort())

      const target = openDatabase(targetPath)
      try {
        importHarness(target, dump, 'replace')
        const restored = exportHarness(target)
        expect(restored.project).toEqual(dump.project)
        expect({ ...restored, exportedAt: '' }).toEqual({ ...dump, exportedAt: '' })
        expect(restored.facts[0]?.task_id).toBe('T5')
        expect(restored.reviews[0]?.task_id).toBe('T9')
        expect(restored.decisions[0]?.task_id).toBe('retired-slug')
        expect(restored.session_log[0]?.task_id).toBe('T100')
        expect(restored.readiness_checks[0]?.serves).toBe('["T88"]')
        expect(restored.links[0]?.src_id).toBe('T77')
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('restores a v5 verified review for a tombstone-only task and keeps detail and assess readable', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-tombstone-review-'))
    const sourcePath = path.join(dir, 'source.db')
    const targetPath = path.join(dir, 'target.db')
    const at = '2026-12-01T00:00:00.000Z'
    try {
      seededV5(sourcePath, (legacy) => {
        legacy
          .prepare(
            `INSERT INTO reviews (ref, task_id, round, phase, risk, head_sha, changed_paths, oracle, reviewer, fresh_context, summary, verdict, created_at, updated_at, closed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'CR1',
            'T9',
            1,
            'verified',
            'low',
            'head-1',
            '["src/x.ts"]',
            'AC: legacy tombstone task',
            'legacy-reviewer',
            1,
            'legacy verified',
            'verified',
            at,
            at,
            at,
          )
        legacy
          .prepare(
            `INSERT INTO review_findings (review_ref, round, seq, fingerprint, lens, severity, status, title, file, line, claim, failure_mode, evidence, introduced_by_diff, confidence, created_at, updated_at, closed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'CR1',
            1,
            1,
            'fp-tombstone',
            'correctness',
            'minor',
            'refuted',
            'tombstone finding',
            'src/x.ts',
            1,
            'claim',
            'failure',
            'evidence',
            1,
            0,
            at,
            at,
            at,
          )
      })

      const source = openDatabase(sourcePath)
      let dump: ReturnType<typeof exportHarness>
      try {
        dump = exportHarness(source)
      } finally {
        closeDatabase(source)
      }
      expect(dump.task_tombstones.map((row) => row.id)).toContain('T9')
      expect(dump.tasks.map((row) => row.id)).not.toContain('T9')
      expect(dump.reviews).toHaveLength(1)

      const target = openDatabase(targetPath)
      try {
        importHarness(target, dump, 'replace')
        const store = createHarnessStore(target, { reviewGate: 'enforce' })
        const detail = store.reviews.detail('CR1')
        expect(detail.task).toMatchObject({
          id: 'T9',
          title: null,
          status: null,
          kind: 'historical',
          historical: true,
          archived: false,
          tombstone: true,
        })
        expect(detail.review.taskId).toBe('T9')
        expect(detail.findings).toHaveLength(1)
        expect(detail.gate.canComplete).toBe(false)
        expect(detail.gate.blockers[0]?.code).toBe('review-stale')
        const messages = detail.gate.blockers.map((blocker) => blocker.message).join(' | ')
        expect(messages).toContain('legacy review')
        expect(messages).toContain('historical task "T9"')
        expect(messages).toContain('tombstone')

        const assessment = store.reviews.assess('T9', 'head-1')
        expect(assessment.review?.ref).toBe('CR1')
        expect(assessment.task?.historical).toBe(true)
        expect(assessment.blockers[0]?.code).toBe('review-stale')
        expect(store.reviews.summaryForTask('T9')?.canComplete).toBe(false)
        expect(store.reviews.list({ taskId: 'T9' }).map((review) => review.ref)).toEqual(['CR1'])
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('preserves legacy T1/T01 task rows and anomalies through export and empty-target restore', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-aliases-'))
    const sourcePath = path.join(dir, 'source.db')
    const targetPath = path.join(dir, 'target.db')
    try {
      seededV5(sourcePath, (legacy) => {
        insertLegacyTask(legacy, 'T1', 'canonical legacy')
        insertLegacyTask(legacy, 'T01', 'padded legacy')
      })
      const source = openDatabase(sourcePath)
      let dump: ReturnType<typeof exportHarness>
      try {
        dump = exportHarness(source)
      } finally {
        closeDatabase(source)
      }
      expect(dump.tasks.map((row) => row.id)).toEqual(['T01', 'T1'])
      expect(dump.task_tombstones.map((row) => row.id).sort()).toEqual(['T01', 'T1'])
      expect(dump.task_allocator).toEqual([{ id: 1, last_number: 1 }])
      expect(dump.task_id_anomalies).toHaveLength(2)
      const anomalyText = dump.task_id_anomalies
        .map((row) => `${row.task_id} ${row.detail}`)
        .join(' | ')
      expect(anomalyText).toContain('numeric task identity T1 collides with T01')
      expect(anomalyText).toContain('numeric task identity T01 collides with T1')

      const target = openDatabase(targetPath)
      try {
        importHarness(target, dump, 'replace')
        const restored = exportHarness(target)
        expect(restored.project).toEqual(dump.project)
        expect({ ...restored, exportedAt: '' }).toEqual({ ...dump, exportedAt: '' })
        expect(restored.tasks.map((row) => row.id)).toEqual(['T01', 'T1'])
        expect(restored.task_id_anomalies).toHaveLength(2)
        expect(restored.task_allocator).toEqual([{ id: 1, last_number: 1 }])
        const repo = new TasksRepository(target)
        expect(repo.create({ title: 'after restore' }).id).toBe('T2')
        expect(() => repo.create({ id: 'T1', title: 'reuse' })).toThrow(/already exists/)
        expect(() => repo.create({ id: 'T01', title: 'reuse' })).toThrow(/already exists/)
        expect(target.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get()).toEqual(
          { last_number: 2 },
        )
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('reports a legacy task/tombstone numeric collision on upgrade and keeps allocation safe', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-ref-alias-'))
    const dbPath = path.join(dir, 'source.db')
    try {
      seededV5(dbPath, (legacy) => {
        insertLegacyTask(legacy, 'T01', 'padded legacy')
        legacy
          .prepare('INSERT INTO reviews (ref, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('CR1', 'T1', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
      })
      const upgraded = openDatabase(dbPath)
      try {
        const tasks = upgraded.prepare('SELECT id FROM tasks ORDER BY id').all() as unknown as {
          id: string
        }[]
        expect(tasks.map((row) => row.id)).toEqual(['T01'])
        const tombstones = (
          upgraded.prepare('SELECT id FROM task_tombstones ORDER BY id').all() as unknown as {
            id: string
          }[]
        ).map((row) => row.id)
        expect(tombstones).toEqual(['T01', 'T1'])
        const anomalies = upgraded
          .prepare('SELECT task_id, detail FROM task_id_anomalies ORDER BY task_id')
          .all() as unknown as { task_id: string; detail: string }[]
        expect(anomalies).toHaveLength(2)
        expect(anomalies.map((row) => row.task_id)).toEqual(['T01', 'T1'])
        expect(anomalies[0]?.detail).toContain('collides with T1')
        expect(anomalies[1]?.detail).toContain('collides with T01')
        expect(
          upgraded.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get(),
        ).toEqual({ last_number: 1 })
        const repo = new TasksRepository(upgraded)
        expect(repo.create({ title: 'safe allocation' }).id).toBe('T2')
        expect(() => repo.create({ id: 'T1', title: 'reuse' })).toThrow(/never reused/)
      } finally {
        closeDatabase(upgraded)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('upgrades a copied populated v5 database file and restores its upgraded dump', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-copy-'))
    const originalPath = path.join(dir, 'v5-original.db')
    const copiedPath = path.join(dir, 'v5-copy.db')
    const restoredPath = path.join(dir, 'restored.db')
    try {
      seededV5(originalPath, (legacy) => {
        insertLegacyTask(legacy, 'T1', 'legacy root')
        insertLegacyTask(legacy, 'T2', 'legacy child')
        legacy.prepare('INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)').run('T2', 'T1')
        legacy
          .prepare(
            `INSERT INTO facts (ref, kind, title, body, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('F1', 'gotcha', 'legacy fact', 'legacy body', 'T5', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            'INSERT INTO decisions (ref, title, body, task_id, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('D1', 'legacy decision', 'body', 'retired-slug', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare('INSERT INTO reviews (ref, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('CR1', 'T9', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO readiness_checks
              (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'T1',
            1,
            'legacy drill',
            'legacy T1 spec',
            '["T88","D1","F1"]',
            '["none"]',
            '["pnpm test"]',
            'a'.repeat(64),
            '2026-12-01T00:00:00.000Z',
          )
        legacy
          .prepare('INSERT INTO session_log (date, session, outcome, task_id) VALUES (?, ?, ?, ?)')
          .run('2026-12-01', 'legacy-session', 'worked T100', 'T100')
        legacy
          .prepare('INSERT INTO entities (name, kind, created_at) VALUES (?, ?, ?)')
          .run('svc', 'concept', '2026-12-01T00:00:00.000Z')
        legacy
          .prepare(
            `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('task', 'T77', 'affects', 'entity', 'svc', '2026-12-01T00:00:00.000Z')
      })
      await copyFile(originalPath, copiedPath)

      const upgraded = openDatabase(copiedPath)
      let dump: ReturnType<typeof exportHarness>
      let identityId: string
      try {
        identityId = getProjectIdentity(upgraded).id
        expect(applied(upgraded)).toEqual(MIGRATIONS.map((migration) => migration.id))
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM facts')).toBe(1)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM reviews')).toBe(1)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM task_dep_history')).toBe(0)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM task_tombstones')).toBe(8)
        dump = exportHarness(upgraded)
      } finally {
        closeDatabase(upgraded)
      }
      expect(dump.project.id).toBe(identityId)
      const original = new DatabaseSync(originalPath, { readOnly: true })
      try {
        expect(applied(original)).toEqual([1, 2, 3, 4, 5])
        expect(exists(original, 'table', 'project_meta')).toBe(false)
        expect(count(original, 'SELECT COUNT(*) AS n FROM tasks')).toBe(2)
      } finally {
        original.close()
      }

      const target = openDatabase(restoredPath)
      try {
        importHarness(target, dump, 'replace')
        const restored = exportHarness(target)
        expect(restored.project).toEqual(dump.project)
        expect({ ...restored, exportedAt: '' }).toEqual({ ...dump, exportedAt: '' })
        expect(restored.facts[0]?.task_id).toBe('T5')
        expect(restored.reviews[0]?.task_id).toBe('T9')
        expect(restored.decisions[0]?.task_id).toBe('retired-slug')
        expect(restored.session_log[0]?.task_id).toBe('T100')
        expect(restored.readiness_checks[0]?.serves).toBe('["T88","D1","F1"]')
        expect(restored.links[0]?.src_id).toBe('T77')
        expect(() =>
          target.exec(`INSERT INTO facts_fts (facts_fts) VALUES ('integrity-check')`),
        ).not.toThrow()
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('rebuilds v5 reviews as legacy snapshot rows without losing children, triggers or indexes', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-review-rebuild-'))
    const dbPath = path.join(dir, 'source.db')
    const at = '2026-12-01T00:00:00.000Z'
    try {
      seededV5(dbPath, (legacy) => {
        legacy
          .prepare(
            'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
          )
          .run('T0', 'legacy reviewed task', 'in-progress', 'AC: legacy verified spec', at, at)
        legacy
          .prepare(
            `INSERT INTO reviews (ref, task_id, round, phase, risk, head_sha, changed_paths, oracle, reviewer, fresh_context, summary, verdict, created_at, updated_at, closed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'CR1',
            'T0',
            1,
            'verified',
            'low',
            'head-1',
            '["src/x.ts"]',
            'AC: legacy verified spec',
            'legacy-reviewer',
            1,
            'legacy verified',
            'verified',
            at,
            at,
            at,
          )
        legacy
          .prepare(
            `INSERT INTO review_findings (review_ref, round, seq, fingerprint, lens, severity, status, title, file, line, claim, failure_mode, evidence, introduced_by_diff, confidence, created_at, updated_at, closed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'CR1',
            1,
            1,
            'fp-legacy',
            'correctness',
            'minor',
            'refuted',
            'legacy finding',
            'src/x.ts',
            1,
            'claim',
            'failure',
            'evidence',
            1,
            0,
            at,
            at,
            at,
          )
        legacy
          .prepare(
            `INSERT INTO review_refutations (review_ref, finding_id, round, refuter, verdict, reasoning, kill_strategy, evidence, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('CR1', 1, 1, 'skeptic', 'refuted', 'guarded', 'checked upstream', 'src/x.ts:1', at)
        legacy
          .prepare(
            `INSERT INTO review_checks (review_ref, round, name, command, exit_code, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('CR1', 1, 'test', 'pnpm test', 0, at)
        legacy
          .prepare(
            `INSERT INTO review_coverage (review_ref, round, lens, files_examined, result, evidence, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run('CR1', 1, 'correctness', 'src/x.ts', 'clean', 'read paths', at, at)
      })

      const upgraded = openDatabase(dbPath)
      try {
        const columns = (
          upgraded.prepare('PRAGMA table_info(reviews)').all() as unknown as {
            name: string
          }[]
        ).map((row) => row.name)
        expect(columns).toEqual(
          expect.arrayContaining([
            'cycle',
            'task_spec_hash',
            'task_spec_snapshot',
            'readiness_revision',
            'lines_changed',
            'risk_justification',
            'legacy',
            'revoked_at',
            'revoked_reason',
          ]),
        )
        const indexes = (
          upgraded.prepare("PRAGMA index_list('reviews')").all() as unknown as {
            name: string
          }[]
        ).map((row) => row.name)
        expect(indexes).toEqual(
          expect.arrayContaining([
            'idx_reviews_task_id',
            'idx_reviews_task_cycle',
            'idx_reviews_active_task',
          ]),
        )
        expect(exists(upgraded, 'trigger', 'tasks_ad_reviews')).toBe(true)
        expect(upgraded.prepare('PRAGMA foreign_key_check').all()).toEqual([])
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM review_findings')).toBe(1)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM review_refutations')).toBe(1)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM review_checks')).toBe(1)
        expect(count(upgraded, 'SELECT COUNT(*) AS n FROM review_coverage')).toBe(1)
        expect(
          upgraded.prepare('SELECT * FROM reviews WHERE ref = ?').get('CR1') as Record<
            string,
            unknown
          >,
        ).toMatchObject({
          ref: 'CR1',
          task_id: 'T0',
          cycle: 1,
          phase: 'verified',
          verdict: 'verified',
          legacy: 1,
          task_spec_hash: null,
          task_spec_snapshot: null,
          readiness_revision: null,
          lines_changed: null,
          risk_justification: null,
          revoked_at: null,
          revoked_reason: null,
        })
        expect(() =>
          upgraded
            .prepare(
              `INSERT INTO reviews (ref, task_id, cycle, task_spec_hash, task_spec_snapshot, lines_changed, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run('CR9', 'T0', 2, 'a'.repeat(64), 'spec', 0, at, at),
        ).toThrow(/UNIQUE constraint failed/)

        const store = createHarnessStore(upgraded, { reviewGate: 'enforce' })
        const assessment = store.reviews.assess('T0', 'head-1')
        expect(assessment.blockers[0]?.code).toBe('review-stale')
        expect(assessment.blockers[0]?.message).toContain('legacy review')
        expect(() => updateTask(store, { id: 'T0', status: 'done', headSha: 'head-1' })).toThrow(
          /legacy review/,
        )

        const next = store.reviews.start({
          taskId: 'T0',
          risk: 'medium',
          headSha: 'head-2',
          oracle: 'AC: legacy verified spec',
          reviewer: 'new-reviewer',
          freshContext: true,
          changedPaths: ['src/x.ts'],
        })
        expect(next.ref).toBe('CR2')
        expect(next.cycle).toBe(2)
        expect(next.round).toBe(1)
        expect(next.legacy).toBe(false)
        expect(next.taskSpecSnapshot).toBe('AC: legacy verified spec')
        expect(next.taskSpecHash).toMatch(/^[a-f0-9]{64}$/)
        expect(next.linesChanged).toBe(0)
        const legacyRow = store.reviews.get('CR1')
        expect(legacyRow.legacy).toBe(true)
        expect(legacyRow.revokedAt).not.toBeNull()
        expect(legacyRow.verdict).toBe('verified')

        upgraded.prepare("DELETE FROM tasks WHERE id = 'T0'").run()
        expect(store.reviews.get('CR2').phase).toBe('abandoned')
        expect(store.reviews.get('CR1').phase).toBe('verified')
      } finally {
        closeDatabase(upgraded)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('exports and restores upgraded v5 rows with recorded malformed reference anomalies', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-anomalies-'))
    const dbPath = path.join(dir, 'source.db')
    const restoredPath = path.join(dir, 'restored.db')
    const at = '2026-12-01T00:00:00.000Z'
    try {
      seededV5(dbPath, (legacy) => {
        insertLegacyTask(legacy, 'T1', 'legacy root')
        legacy
          .prepare('INSERT INTO entities (name, kind, created_at) VALUES (?, ?, ?)')
          .run('svc', 'concept', at)
        legacy
          .prepare(
            `INSERT INTO facts (ref, kind, title, body, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('F1', 'gotcha', 'legacy fact', 'legacy body', 'bad task', at)
        legacy
          .prepare(
            'INSERT INTO decisions (ref, title, body, task_id, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('D1', 'legacy decision', 'body', 'bad decision', at)
        legacy
          .prepare('INSERT INTO reviews (ref, task_id, created_at, updated_at) VALUES (?, ?, ?, ?)')
          .run('CR1', 'bad review', at, at)
        legacy
          .prepare(
            `INSERT INTO readiness_checks
              (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'T1',
            1,
            'legacy drill',
            'legacy T1 spec',
            '["T10000","D1","F1"]',
            '["none"]',
            '["pnpm test"]',
            'a'.repeat(64),
            at,
          )
        legacy
          .prepare(
            `INSERT INTO readiness_checks
              (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            'T1',
            2,
            'legacy corrupt serves',
            'legacy T1 spec',
            'not-json',
            '["none"]',
            '["pnpm test"]',
            'b'.repeat(64),
            at,
          )
        legacy
          .prepare('INSERT INTO session_log (date, session, outcome, task_id) VALUES (?, ?, ?, ?)')
          .run('2026-12-01', 'legacy-session', 'worked bad session', 'bad session')
        legacy
          .prepare(
            `INSERT INTO links (src_kind, src_id, rel, dst_kind, dst_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('task', 'bad link', 'affects', 'entity', 'svc', at)
      })
      const source = openDatabase(dbPath)
      let dump: ReturnType<typeof exportHarness>
      try {
        dump = exportHarness(source)
      } finally {
        closeDatabase(source)
      }
      const anomalyPairs = dump.task_id_anomalies.map(
        (row) => `${String(row.source)}:${String(row.task_id)}`,
      )
      expect(anomalyPairs).toEqual(
        expect.arrayContaining([
          'facts:bad task',
          'decisions:bad decision',
          'reviews:bad review',
          'readiness.serves:T10000',
          'readiness.serves:T1',
          'session_log:bad session',
          'links:bad link',
        ]),
      )
      const target = openDatabase(restoredPath)
      try {
        importHarness(target, dump, 'replace')
        const restored = exportHarness(target)
        expect({ ...restored, exportedAt: '' }).toEqual({ ...dump, exportedAt: '' })
        expect(restored.facts[0]?.task_id).toBe('bad task')
        expect(restored.decisions[0]?.task_id).toBe('bad decision')
        expect(restored.reviews[0]?.task_id).toBe('bad review')
        expect(restored.session_log[0]?.task_id).toBe('bad session')
        expect(restored.links[0]?.src_id).toBe('bad link')
        expect(restored.readiness_checks.map((row) => row.serves)).toEqual([
          '["T10000","D1","F1"]',
          'not-json',
        ])
        expect(restored.task_id_anomalies).toHaveLength(dump.task_id_anomalies.length)
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('backfills persisted exemption decision_ref when upgrading schema 8 reviews', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v9-decision-'))
    const sourcePath = path.join(dir, 'source.db')
    const restoredPath = path.join(dir, 'restored.db')
    const at = '2026-12-01T00:00:00.000Z'
    try {
      const legacy = new DatabaseSync(sourcePath)
      try {
        legacy.exec('PRAGMA foreign_keys = ON')
        legacy.exec(
          'CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
        )
        for (const migration of MIGRATIONS.filter((entry) => entry.id <= 8)) {
          for (const statement of migration.statements) legacy.exec(statement)
          migration.apply?.(legacy)
          legacy
            .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
            .run(migration.id, at)
        }
        const insertTask = legacy.prepare(
          'INSERT INTO tasks (id, title, status, spec, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        insertTask.run('T0', 'v8 task 0', 'in-progress', 'AC: v8 task', at, at)
        insertTask.run('T1', 'v8 task 1', 'in-progress', 'AC: v8 task', at, at)
        insertTask.run('T2', 'v8 task 2', 'in-progress', 'AC: v8 task', at, at)
        insertTask.run('T3', 'v8 task 3', 'in-progress', 'AC: v8 task', at, at)
        const insertTombstone = legacy.prepare(
          'INSERT INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)',
        )
        insertTombstone.run('T0', 'task', at)
        insertTombstone.run('T1', 'task', at)
        insertTombstone.run('T2', 'task', at)
        insertTombstone.run('T3', 'task', at)
        legacy.prepare('UPDATE task_allocator SET last_number = 3 WHERE id = 1').run()
        legacy
          .prepare(
            'INSERT INTO decisions (ref, title, body, category, created_at) VALUES (?, ?, ?, ?, ?)',
          )
          .run('D1', 'v8 decision', 'preserved decision', 'process', at)
        const insertReview = legacy.prepare(
          `INSERT INTO reviews (ref, task_id, cycle, round, phase, risk, changed_paths, oracle, fresh_context, summary, verdict, legacy, created_at, updated_at, closed_at)
           VALUES (?, ?, 1, 1, 'waived', ?, '["src/x.ts"]', 'AC: v8 task', 1, ?, 'exempt', 1, ?, ?, ?)`,
        )
        insertReview.run('CR1', 'T0', 'medium', 'skip | decision:D1', at, at, at)
        insertReview.run('CR2', 'T1', 'low', 'Escalation waived by D1', at, at, at)
        insertReview.run('CR3', 'T2', 'low', 'documentation only', at, at, at)
        insertReview.run('CR4', 'T3', 'medium', 'skip | decision:D999', at, at, at)
      } finally {
        legacy.close()
      }
      const upgraded = openDatabase(sourcePath)
      let dump: ReturnType<typeof exportHarness>
      try {
        expect(applied(upgraded)).toEqual(MIGRATIONS.map((migration) => migration.id))
        const rows = upgraded
          .prepare('SELECT ref, decision_ref FROM reviews ORDER BY ref')
          .all() as unknown as { ref: string; decision_ref: string | null }[]
        expect(rows).toEqual([
          { ref: 'CR1', decision_ref: 'D1' },
          { ref: 'CR2', decision_ref: 'D1' },
          { ref: 'CR3', decision_ref: null },
          { ref: 'CR4', decision_ref: null },
        ])
        const store = createHarnessStore(upgraded, {
          reviewGate: 'enforce',
          readinessGate: 'enforce',
        })
        expect(
          store.reviews
            .detail('CR4')
            .reconciliation.decisionGaps.some((message) => message.includes('D999')),
        ).toBe(true)
        dump = exportHarness(upgraded)
      } finally {
        closeDatabase(upgraded)
      }
      expect(dump.schemaVersion).toBe(21)
      const target = openDatabase(restoredPath)
      try {
        importHarness(target, dump, 'replace')
        const restored = exportHarness(target)
        expect({ ...restored, exportedAt: '' }).toEqual({ ...dump, exportedAt: '' })
        expect(restored.reviews.map((row) => [row.ref, row.decision_ref])).toEqual([
          ['CR1', 'D1'],
          ['CR2', 'D1'],
          ['CR3', null],
          ['CR4', null],
        ])
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('repairs tied plan and handoff positions deterministically and adds ordering and supersession indexes', () => {
    const db = new DatabaseSync(':memory:')
    try {
      db.exec('PRAGMA foreign_keys = ON')
      db.exec('CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)')
      for (const migration of MIGRATIONS.filter((entry) => entry.id <= 9)) {
        for (const statement of migration.statements) db.exec(statement)
        migration.apply?.(db)
        db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(
          migration.id,
          '2026-12-01T00:00:00.000Z',
        )
      }
      const at = '2026-12-01T00:00:00.000Z'
      const insertPlan = db.prepare(
        'INSERT INTO plan_sections (id, title, content, position, updated_at) VALUES (?, ?, ?, ?, ?)',
      )
      insertPlan.run('b', 'B', 'b', 1, at)
      insertPlan.run('a', 'A', 'a', 1, at)
      insertPlan.run('c', 'C', 'c', 0.5, at)
      const insertHandoff = db.prepare(
        'INSERT INTO handoff_sections (name, body, position, updated_at) VALUES (?, ?, ?, ?)',
      )
      insertHandoff.run('zulu', 'z', 1, at)
      insertHandoff.run('alpha', 'a', 1, at)
      db.prepare(
        `INSERT INTO facts (ref, kind, title, body, origin, confidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      ).run('F1', 'note', 'first fact', 'body one', 'agent', 1, at)
      db.prepare(
        `INSERT INTO facts (ref, kind, title, body, origin, confidence, supersedes, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run('F2', 'note', 'second fact', 'body two', 'agent', 1, 'F1', at)

      migrate(db)
      expect(applied(db)).toEqual(MIGRATIONS.map((migration) => migration.id))
      const planRows = db
        .prepare('SELECT id, position FROM plan_sections ORDER BY position ASC, id ASC')
        .all() as unknown as { id: string; position: number }[]
      expect(planRows.map((row) => [row.id, row.position])).toEqual([
        ['c', 1],
        ['a', 2],
        ['b', 3],
      ])
      const handoffRows = db
        .prepare('SELECT name, position FROM handoff_sections ORDER BY position ASC, name ASC')
        .all() as unknown as { name: string; position: number }[]
      expect(handoffRows.map((row) => [row.name, row.position])).toEqual([
        ['alpha', 1],
        ['zulu', 2],
      ])
      const indexes = (
        db.prepare("SELECT name FROM sqlite_master WHERE type = 'index'").all() as unknown as {
          name: string
        }[]
      ).map((row) => row.name)
      expect(indexes).toEqual(
        expect.arrayContaining([
          'idx_plan_sections_order',
          'idx_handoff_sections_order',
          'idx_facts_supersedes',
        ]),
      )
      const plan = (
        db
          .prepare(
            `EXPLAIN QUERY PLAN SELECT ref FROM facts WHERE ref NOT IN
             (SELECT supersedes FROM facts WHERE supersedes IS NOT NULL)`,
          )
          .all() as unknown as { detail: string }[]
      )
        .map((row) => row.detail)
        .join(' ')
      expect(plan).toContain('idx_facts_supersedes')
    } finally {
      db.close()
    }
  })

  it('adds fact conflict metadata and fact event history to a populated v5 upgrade', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-conflicts-'))
    const dbPath = path.join(dir, 'harness.db')
    try {
      const at = '2026-12-01T00:00:00.000Z'
      seededV5(dbPath, (legacy) => {
        insertLegacyTask(legacy, 'T1', 'legacy conflict task')
        legacy
          .prepare(
            `INSERT INTO facts (ref, kind, title, body, task_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?)`,
          )
          .run('F1', 'note', 'legacy fact', 'legacy body', 'T1', at)
      })
      const upgraded = openDatabase(dbPath)
      try {
        const row = upgraded
          .prepare('SELECT subject, attribute, value, environment FROM facts WHERE ref = ?')
          .get('F1') as {
          subject: string | null
          attribute: string | null
          value: string | null
          environment: string | null
        }
        expect(row).toEqual({ subject: null, attribute: null, value: null, environment: null })
        expect(exists(upgraded, 'table', 'fact_events')).toBe(true)
        const indexes = (
          upgraded
            .prepare(
              "SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name IN ('fact_events', 'facts')",
            )
            .all() as unknown as { name: string }[]
        ).map((entry) => entry.name)
        expect(indexes).toEqual(
          expect.arrayContaining([
            'idx_fact_events_fact',
            'idx_fact_events_action',
            'idx_facts_conflict_key',
          ]),
        )
        const store = createHarnessStore(upgraded, { reviewGate: 'off', readinessGate: 'off' })
        const successor = store.facts.append({
          kind: 'note',
          title: 'legacy fact corrected',
          body: 'corrected body',
          subject: 'subject',
          attribute: 'attribute',
          value: 'corrected',
          environment: 'production',
        })
        const event = store.facts.supersede('F1', successor.fact.ref, { note: 'corrected in v21' })
        expect(event.action).toBe('supersede')
        const detail = store.facts.detail('F1')
        expect(detail.fact.superseded).toBe(true)
        expect(detail.fact.status).toBe('superseded')
        expect(detail.events).toHaveLength(1)
        expect(detail.fact.conflict).toBe(false)
      } finally {
        closeDatabase(upgraded)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

function applied(db: DatabaseSync): number[] {
  return (
    db.prepare('SELECT id FROM schema_migrations ORDER BY id').all() as unknown as { id: number }[]
  ).map((row) => row.id)
}
