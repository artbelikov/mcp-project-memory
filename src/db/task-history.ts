import type { DatabaseSync } from 'node:sqlite'
import { TASK_ID_PATTERN, taskNumberFromId } from '../util.js'

export type TaskHistoryAnomaly = {
  taskId: string
  source: string
  detail: string
}

type AnomalyInput = {
  taskId: string
  source: string
  detail: string
}

function recordAnomaly(db: DatabaseSync, anomaly: AnomalyInput, at: string): void {
  db.prepare(
    `INSERT OR IGNORE INTO task_id_anomalies (task_id, source, detail, created_at)
     VALUES (?, ?, ?, ?)`,
  ).run(anomaly.taskId, anomaly.source, anomaly.detail, at)
}

function reserveTombstone(db: DatabaseSync, id: string, source: string, at: string): void {
  db.prepare(`INSERT OR IGNORE INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)`).run(
    id,
    source,
    at,
  )
}

function inspectReference(
  db: DatabaseSync,
  raw: unknown,
  source: string,
  column: string,
  at: string,
): void {
  if (raw === null || raw === undefined) return
  if (typeof raw !== 'string') {
    recordAnomaly(
      db,
      { taskId: String(raw), source, detail: `${column} contains a non-string task reference` },
      at,
    )
    return
  }
  if (raw.length === 0) {
    recordAnomaly(
      db,
      { taskId: raw, source, detail: `${column} contains an empty task reference` },
      at,
    )
    return
  }
  if (!TASK_ID_PATTERN.test(raw)) {
    recordAnomaly(
      db,
      {
        taskId: raw,
        source,
        detail: `${column} contains an ambiguous or malformed task reference; not guessed`,
      },
      at,
    )
    return
  }
  reserveTombstone(db, raw, source, at)
}

function inspectReadinessServes(
  db: DatabaseSync,
  taskId: string,
  rawServes: unknown,
  at: string,
): void {
  if (typeof rawServes !== 'string') {
    recordAnomaly(
      db,
      {
        taskId,
        source: 'readiness.serves',
        detail: 'serves is not a JSON string; citations not guessed',
      },
      at,
    )
    return
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(rawServes)
  } catch {
    recordAnomaly(
      db,
      {
        taskId,
        source: 'readiness.serves',
        detail: 'serves is not valid JSON; citations not guessed',
      },
      at,
    )
    return
  }
  if (!Array.isArray(parsed)) {
    recordAnomaly(
      db,
      {
        taskId,
        source: 'readiness.serves',
        detail: 'serves is not a JSON array; citations not guessed',
      },
      at,
    )
    return
  }
  for (const item of parsed) {
    if (typeof item !== 'string') {
      recordAnomaly(
        db,
        {
          taskId,
          source: 'readiness.serves',
          detail: 'serves contains a non-string entry; citation not guessed',
        },
        at,
      )
      continue
    }
    if (!/^[Tt]\d+$/.test(item)) continue
    if (!TASK_ID_PATTERN.test(item)) {
      recordAnomaly(
        db,
        {
          taskId: item,
          source: 'readiness.serves',
          detail: 'serves contains an ambiguous or malformed task citation; not guessed',
        },
        at,
      )
      continue
    }
    reserveTombstone(db, item, 'readiness.serves', at)
  }
}

export function reconcileTaskAllocator(db: DatabaseSync): number {
  let greatest = -1
  const observe = (id: unknown): void => {
    if (typeof id !== 'string') return
    const number = taskNumberFromId(id)
    if (number !== null && number > greatest) greatest = number
  }
  const taskRows = db.prepare('SELECT id FROM tasks').all() as unknown as { id: string }[]
  for (const row of taskRows) observe(row.id)
  const tombstoneRows = db.prepare('SELECT id FROM task_tombstones').all() as unknown as {
    id: string
  }[]
  for (const row of tombstoneRows) observe(row.id)
  const current = db.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get() as
    | { last_number: number }
    | undefined
  const next = Math.max(current?.last_number ?? -1, greatest)
  db.prepare(
    `INSERT INTO task_allocator (id, last_number) VALUES (1, ?)
     ON CONFLICT(id) DO UPDATE SET last_number = excluded.last_number`,
  ).run(next)
  return next
}

export function backfillTaskHistory(db: DatabaseSync, at = new Date().toISOString()): void {
  const tasks = db.prepare('SELECT id FROM tasks').all() as unknown as { id: string }[]
  for (const row of tasks) {
    if (!TASK_ID_PATTERN.test(row.id)) {
      recordAnomaly(
        db,
        {
          taskId: row.id,
          source: 'tasks.id',
          detail: 'tasks.id is ambiguous or malformed; tombstone not guessed',
        },
        at,
      )
      continue
    }
    reserveTombstone(db, row.id, 'task', at)
  }

  const reviews = db.prepare('SELECT task_id FROM reviews').all() as unknown as {
    task_id: string | null
  }[]
  for (const row of reviews) inspectReference(db, row.task_id, 'reviews', 'reviews.task_id', at)

  const readiness = db.prepare('SELECT task_id, serves FROM readiness_checks').all() as unknown as {
    task_id: string
    serves: unknown
  }[]
  for (const row of readiness) {
    inspectReference(db, row.task_id, 'readiness', 'readiness_checks.task_id', at)
    inspectReadinessServes(db, row.task_id, row.serves, at)
  }

  const facts = db.prepare('SELECT task_id FROM facts').all() as unknown as {
    task_id: string | null
  }[]
  for (const row of facts) inspectReference(db, row.task_id, 'facts', 'facts.task_id', at)

  const sessionLog = db.prepare('SELECT task_id FROM session_log').all() as unknown as {
    task_id: string | null
  }[]
  for (const row of sessionLog) {
    inspectReference(db, row.task_id, 'session_log', 'session_log.task_id', at)
  }

  const decisions = db.prepare('SELECT task_id FROM decisions').all() as unknown as {
    task_id: string | null
  }[]
  for (const row of decisions) {
    inspectReference(db, row.task_id, 'decisions', 'decisions.task_id', at)
  }

  const links = db
    .prepare(
      `SELECT src_kind, src_id, dst_kind, dst_id FROM links
       WHERE src_kind = 'task' OR dst_kind = 'task'`,
    )
    .all() as unknown as {
    src_kind: string
    src_id: string
    dst_kind: string
    dst_id: string
  }[]
  for (const row of links) {
    if (row.src_kind === 'task') inspectReference(db, row.src_id, 'links', 'links.src_id', at)
    if (row.dst_kind === 'task') inspectReference(db, row.dst_id, 'links', 'links.dst_id', at)
  }

  detectNumericIdentityCollisions(db, at)
  reconcileTaskAllocator(db)
}

function detectNumericIdentityCollisions(db: DatabaseSync, at: string): void {
  const byValue = new Map<number, Set<string>>()
  const observe = (id: unknown): void => {
    if (typeof id !== 'string') return
    const number = taskNumberFromId(id)
    if (number === null) return
    const group = byValue.get(number) ?? new Set<string>()
    group.add(id)
    byValue.set(number, group)
  }
  const taskRows = db.prepare('SELECT id FROM tasks ORDER BY id').all() as unknown as {
    id: string
  }[]
  for (const row of taskRows) observe(row.id)
  const tombstoneRows = db
    .prepare('SELECT id FROM task_tombstones ORDER BY id')
    .all() as unknown as { id: string }[]
  for (const row of tombstoneRows) observe(row.id)
  const numbers = [...byValue.keys()].sort((a, b) => a - b)
  for (const number of numbers) {
    const ids = [...(byValue.get(number) ?? new Set<string>())].sort()
    if (ids.length < 2) continue
    for (const id of ids) {
      const others = ids.filter((candidate) => candidate !== id)
      recordAnomaly(
        db,
        {
          taskId: id,
          source: 'numeric-identity',
          detail: `numeric task identity ${id} collides with ${others.join(', ')} (same numeric value ${number}); representations kept as ambiguous history`,
        },
        at,
      )
    }
  }
}

export function taskHistoryStats(db: DatabaseSync): {
  archived: number
  tombstones: number
  anomalies: { count: number; samples: TaskHistoryAnomaly[] }
} {
  const archived = (
    db.prepare('SELECT COUNT(*) AS n FROM tasks WHERE archived_at IS NOT NULL').get() as {
      n: number
    }
  ).n
  const tombstones = (
    db.prepare('SELECT COUNT(*) AS n FROM task_tombstones').get() as { n: number }
  ).n
  const anomalyCount = (
    db.prepare('SELECT COUNT(*) AS n FROM task_id_anomalies').get() as { n: number }
  ).n
  const samples = db
    .prepare(
      `SELECT task_id AS taskId, source, detail FROM task_id_anomalies ORDER BY id ASC LIMIT 5`,
    )
    .all() as unknown as TaskHistoryAnomaly[]
  return {
    archived,
    tombstones,
    anomalies: {
      count: anomalyCount,
      samples: samples.map((row) => ({
        taskId: row.taskId,
        source: row.source,
        detail: row.detail,
      })),
    },
  }
}
