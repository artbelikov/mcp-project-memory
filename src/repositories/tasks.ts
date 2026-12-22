import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { taskHistoryStats } from '../db/task-history.js'
import { HarnessError } from '../errors.js'
import {
  assertMaxLength,
  assertString,
  compareNatural,
  decodeCursor,
  encodeCursor,
  hashSpec,
  isCanonicalNumericTaskId,
  MAX_SPEC_LENGTH,
  MAX_TITLE_LENGTH,
  naturalOrderKey,
  nowIso,
  TASK_ID_PATTERN,
  taskNumberFromId,
} from '../util.js'
import { type ClaimClock, TaskClaimsRepository } from './claims.js'

export const TASK_STATUSES = ['todo', 'in-progress', 'blocked', 'done', 'cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export type Task = {
  id: string
  title: string
  status: TaskStatus
  blockedReason: string | null
  spec: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

export type TaskListItem = Omit<Task, 'spec'> & {
  spec: string
}

export type TaskDetail = {
  task: Task
  dependsOn: string[]
  dependents: string[]
}

export type CreateTaskInput = {
  id?: string
  title: string
  spec?: string
  status?: TaskStatus
  blockedReason?: string
}

export type TaskPatch = {
  title?: string
  spec?: string
  status?: TaskStatus
  blockedReason?: string
}

export type UnmetDependency = {
  id: string
  status: TaskStatus
}

export type NextReport = {
  next: TaskListItem | null
  ready: TaskListItem[]
  blockedOn: {
    task: TaskListItem
    unmet: UnmetDependency[]
    unmetTotal?: number
    truncated?: boolean
  } | null
  readyTotal?: number
  truncated?: boolean
}

export type NextOptions = {
  readyLimit?: number
  unmetLimit?: number
}

export type ArchiveResult = {
  id: string
  archivedAt: string
  releasedDependents: string[]
  handoffSectionsRemoved: number
}

export type TaskListOptions = {
  includeArchived?: boolean
}

export type TaskPageOptions = {
  status?: TaskStatus
  includeArchived?: boolean
  limit?: number
  cursor?: string
}

export type TaskPage = {
  tasks: TaskListItem[]
  total: number
  hasMore: boolean
}

type TaskRow = {
  id: string
  title: string
  status: string
  blocked_reason: string | null
  spec: string
  created_at: string
  updated_at: string
  archived_at: string | null
}

type TaskSummaryRow = {
  id: string
  title: string
  status: string
  blocked_reason: string | null
  created_at: string
  updated_at: string
  archived_at: string | null
}

type UnmetRow = {
  id: string
  status: string
  total: number
}

export const TASK_LIST_DEFAULT_LIMIT = 20
export const TASK_LIST_MAX_LIMIT = 100
export const TASK_NEXT_DEFAULT_READY_LIMIT = 50
export const TASK_NEXT_DEFAULT_UNMET_LIMIT = 20

const SUMMARY_COLUMNS = `id, title, status, blocked_reason, created_at, updated_at, archived_at`

function naturalKeySql(idExpression = 'id'): string {
  return `CASE
    WHEN ${idExpression} GLOB 'T[0-9]*' AND substr(${idExpression}, 2) NOT GLOB '*[^0-9]*' AND length(${idExpression}) <= 5
    THEN CAST(substr(${idExpression}, 2) AS INTEGER)
    ELSE 9007199254740991
  END`
}

const NATURAL_KEY_SQL = naturalKeySql()
const NATURAL_ORDER_SQL = `${NATURAL_KEY_SQL} ASC, id ASC`

function readyTaskCondition(alias: string): string {
  return `${alias}.archived_at IS NULL AND ${alias}.status = 'todo' AND NOT EXISTS (
    SELECT 1 FROM task_deps d
    LEFT JOIN tasks dt ON dt.id = d.depends_on AND dt.archived_at IS NULL
    WHERE d.task_id = ${alias}.id AND (dt.status IS NULL OR dt.status NOT IN ('done', 'cancelled'))
  )`
}

function isUniqueViolation(error: unknown): boolean {
  return error instanceof Error && error.message.includes('UNIQUE constraint failed')
}

export class TasksRepository {
  private readonly db: DatabaseSync
  private readonly insertTask: StatementSync
  private readonly selectTaskById: StatementSync
  private readonly selectAllTasks: StatementSync
  private readonly selectAllActiveTasks: StatementSync
  private readonly selectActiveTasksByStatus: StatementSync
  private readonly selectTasksByStatus: StatementSync
  private readonly archiveTask: StatementSync
  private readonly updateTask: StatementSync
  private readonly selectDependsOn: StatementSync
  private readonly selectDependents: StatementSync
  private readonly selectActiveDependents: StatementSync
  private readonly selectAllDeps: StatementSync
  private readonly deleteDepsForTask: StatementSync
  private readonly insertDep: StatementSync
  private readonly insertTombstone: StatementSync
  private readonly selectTombstone: StatementSync
  private readonly selectAllTombstones: StatementSync
  private readonly selectAllocator: StatementSync
  private readonly upsertAllocator: StatementSync
  private readonly insertDepHistory: StatementSync
  private readonly deleteReleasedDep: StatementSync
  private readonly claims: TaskClaimsRepository

  constructor(db: DatabaseSync, clock: ClaimClock = () => new Date()) {
    this.db = db
    this.claims = new TaskClaimsRepository(db, clock)
    this.insertTask = db.prepare(
      `INSERT INTO tasks (id, title, status, blocked_reason, spec, spec_hash, created_at, updated_at, archived_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL)`,
    )
    this.selectTaskById = db.prepare('SELECT * FROM tasks WHERE id = ?')
    this.selectAllTasks = db.prepare('SELECT * FROM tasks')
    this.selectAllActiveTasks = db.prepare('SELECT * FROM tasks WHERE archived_at IS NULL')
    this.selectActiveTasksByStatus = db.prepare(
      'SELECT * FROM tasks WHERE archived_at IS NULL AND status = ?',
    )
    this.selectTasksByStatus = db.prepare('SELECT * FROM tasks WHERE status = ?')
    this.archiveTask = db.prepare(
      'UPDATE tasks SET archived_at = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL',
    )
    this.updateTask = db.prepare(
      'UPDATE tasks SET title = ?, status = ?, blocked_reason = ?, spec = ?, spec_hash = ?, updated_at = ? WHERE id = ? AND archived_at IS NULL',
    )
    this.selectDependsOn = db.prepare('SELECT depends_on FROM task_deps WHERE task_id = ?')
    this.selectDependents = db.prepare('SELECT task_id FROM task_deps WHERE depends_on = ?')
    this.selectActiveDependents = db.prepare(
      `SELECT d.task_id AS task_id
       FROM task_deps d JOIN tasks t ON t.id = d.task_id
       WHERE d.depends_on = ? AND t.archived_at IS NULL`,
    )
    this.selectAllDeps = db.prepare('SELECT task_id, depends_on FROM task_deps')
    this.deleteDepsForTask = db.prepare('DELETE FROM task_deps WHERE task_id = ?')
    this.insertDep = db.prepare('INSERT INTO task_deps (task_id, depends_on) VALUES (?, ?)')
    this.insertTombstone = db.prepare(
      'INSERT OR IGNORE INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)',
    )
    this.selectTombstone = db.prepare('SELECT 1 FROM task_tombstones WHERE id = ?')
    this.selectAllTombstones = db.prepare('SELECT id FROM task_tombstones')
    this.selectAllocator = db.prepare('SELECT last_number FROM task_allocator WHERE id = 1')
    this.upsertAllocator = db.prepare(
      `INSERT INTO task_allocator (id, last_number) VALUES (1, ?)
       ON CONFLICT(id) DO UPDATE SET last_number = excluded.last_number`,
    )
    this.insertDepHistory = db.prepare(
      `INSERT OR IGNORE INTO task_dep_history (task_id, depends_on, released_at, reason)
       VALUES (?, ?, ?, ?)`,
    )
    this.deleteReleasedDep = db.prepare(
      'DELETE FROM task_deps WHERE task_id = ? AND depends_on = ?',
    )
  }

  create(input: CreateTaskInput): Task {
    const title = assertString(input.title, 'title', MAX_TITLE_LENGTH)
    const spec = input.spec ?? ''
    assertMaxLength(spec, 'spec', MAX_SPEC_LENGTH)
    const status = input.status ?? 'todo'
    if (status !== 'blocked' && input.blockedReason !== undefined) {
      throw new HarnessError('invalid', 'blockedReason applies only when status is "blocked"')
    }
    const blockedReason = normalizeBlockedReason(status, input.blockedReason)
    const requestedId = input.id
    if (requestedId !== undefined && !TASK_ID_PATTERN.test(requestedId)) {
      throw new HarnessError(
        'invalid',
        `task id "${requestedId}" must match pattern T\\d+ or a lowercase slug`,
      )
    }
    const at = nowIso()
    return withTransaction(this.db, () => {
      const id =
        requestedId === undefined
          ? this.allocateTaskId(at)
          : this.reserveExplicitTaskId(requestedId, at)
      try {
        this.insertTask.run(id, title, status, blockedReason, spec, hashSpec(spec), at, at)
      } catch (error) {
        if (isUniqueViolation(error)) {
          throw new HarnessError('conflict', `task "${id}" already exists`)
        }
        throw error
      }
      return this.get(id)
    })
  }

  get(id: string): Task {
    const row = this.selectTaskById.get(id)
    if (row === undefined) {
      throw new HarnessError('not-found', `task "${id}" does not exist`)
    }
    return toTask(row as unknown as TaskRow)
  }

  list(status?: TaskStatus, options: TaskListOptions = {}): Task[] {
    const includeArchived = options.includeArchived === true
    const rows = (includeArchived
      ? status === undefined
        ? this.selectAllTasks.all()
        : this.selectTasksByStatus.all(status)
      : status === undefined
        ? this.selectAllActiveTasks.all()
        : this.selectActiveTasksByStatus.all(status)) as unknown as TaskRow[]
    return rows.map(toTask).sort((a, b) => compareNatural(a.id, b.id))
  }

  listPage(options: TaskPageOptions = {}): TaskPage {
    const limit = clampTaskLimit(options.limit)
    const includeArchived = options.includeArchived === true
    const conditions: string[] = []
    const params: (string | number)[] = []
    if (!includeArchived) conditions.push('archived_at IS NULL')
    if (options.status !== undefined) {
      conditions.push('status = ?')
      params.push(options.status)
    }
    const where = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM tasks ${where}`).get(...params) as { n: number }
    ).n
    const pageConditions = [...conditions]
    const pageParams: (string | number)[] = [...params]
    if (options.cursor !== undefined) {
      const cursor = decodeTaskCursor(options.cursor)
      pageConditions.push(`((${NATURAL_KEY_SQL}) > ? OR ((${NATURAL_KEY_SQL}) = ? AND id > ?))`)
      pageParams.push(cursor.n, cursor.n, cursor.id)
    }
    const pageWhere = pageConditions.length > 0 ? `WHERE ${pageConditions.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM tasks ${pageWhere}
         ORDER BY ${NATURAL_ORDER_SQL} LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as unknown as TaskSummaryRow[]
    const hasMore = rows.length > limit
    return {
      tasks: rows.slice(0, limit).map(toTaskListItem),
      total,
      hasMore,
    }
  }

  statusCounts(): Record<TaskStatus, number> {
    const counts = Object.fromEntries(TASK_STATUSES.map((status) => [status, 0])) as Record<
      TaskStatus,
      number
    >
    const rows = this.db
      .prepare('SELECT status, COUNT(*) AS n FROM tasks WHERE archived_at IS NULL GROUP BY status')
      .all() as unknown as { status: string; n: number }[]
    for (const row of rows) {
      if (isTaskStatus(row.status)) counts[row.status] = row.n
    }
    return counts
  }

  listSummariesByStatus(status: TaskStatus, limit: number): TaskListItem[] {
    const rows = this.db
      .prepare(
        `SELECT ${SUMMARY_COLUMNS} FROM tasks
         WHERE archived_at IS NULL AND status = ?
         ORDER BY ${NATURAL_ORDER_SQL} LIMIT ?`,
      )
      .all(status, Math.max(0, limit)) as unknown as TaskSummaryRow[]
    return rows.map(toTaskListItem)
  }

  detail(id: string): TaskDetail {
    const dependsOn = (this.selectDependsOn.all(id) as unknown as { depends_on: string }[]).map(
      (row) => row.depends_on,
    )
    const dependents = (this.selectDependents.all(id) as unknown as { task_id: string }[]).map(
      (row) => row.task_id,
    )
    return {
      task: this.get(id),
      dependsOn: [...dependsOn].sort(compareNatural),
      dependents: [...dependents].sort(compareNatural),
    }
  }

  update(id: string, patch: TaskPatch, claimToken?: string): Task {
    const run = (): Task => {
      const existing = this.requireActive(id)
      this.claims.assertCanMutate(id, claimToken)
      const title =
        patch.title !== undefined
          ? assertString(patch.title, 'title', MAX_TITLE_LENGTH)
          : existing.title
      const spec = patch.spec !== undefined ? patch.spec : existing.spec
      assertMaxLength(spec, 'spec', MAX_SPEC_LENGTH)
      const status = patch.status ?? existing.status
      const patchReason = patch.blockedReason
      if (patchReason !== undefined && status !== 'blocked' && patchReason.trim() !== '') {
        throw new HarnessError('invalid', 'blockedReason applies only when status is "blocked"')
      }
      const blockedReason = normalizeBlockedReason(
        status,
        patchReason ?? existing.blockedReason ?? undefined,
      )
      this.updateTask.run(title, status, blockedReason, spec, hashSpec(spec), nowIso(), id)
      if (status === 'done' || status === 'cancelled') {
        this.claims.invalidateTask(id, `task-${status}`)
      }
      return this.get(id)
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  archive(id: string, force = false, claimToken?: string): ArchiveResult {
    return withTransaction(this.db, () => {
      const existing = this.get(id)
      if (existing.archivedAt !== null) {
        throw new HarnessError('conflict', `task "${id}" is already archived`)
      }
      this.claims.assertCanMutate(id, claimToken)
      const activeDependents = [
        ...(
          this.selectActiveDependents.all(id) as unknown as {
            task_id: string
          }[]
        ).map((row) => row.task_id),
      ].sort(compareNatural)
      if (activeDependents.length > 0 && !force) {
        throw new HarnessError(
          'blocked-by-dependents',
          `task "${id}" is a dependency of ${activeDependents.join(', ')} — resolve or re-plan them first, or pass force: true`,
        )
      }
      const at = nowIso()
      for (const dependent of activeDependents) {
        this.insertDepHistory.run(dependent, id, at, 'archived-dependency-release')
        this.deleteReleasedDep.run(dependent, id)
      }
      const updated = this.archiveTask.run(at, at, id)
      if (Number(updated.changes) === 0) {
        throw new HarnessError('conflict', `task "${id}" is already archived`)
      }
      this.insertTombstone.run(id, 'archive', at)
      this.claims.invalidateTask(id, 'task-archived', at)
      const removedHandoff = this.db
        .prepare(
          `UPDATE handoff_sections
           SET body = '', deleted = 1, deleted_reason = 'task-archived',
               revision = revision + 1, updated_at = ?
           WHERE scope_kind = 'task' AND scope_id = ? AND deleted = 0`,
        )
        .run(at, id)
      return {
        id: existing.id,
        archivedAt: at,
        releasedDependents: activeDependents,
        handoffSectionsRemoved: Number(removedHandoff.changes),
      }
    })
  }

  setDependencies(id: string, dependsOn: readonly string[], claimToken?: string): TaskDetail {
    return withTransaction(this.db, () => {
      this.requireActive(id)
      this.claims.assertCanMutate(id, claimToken)
      const unique = [...new Set(dependsOn)]
      const selfReference = unique.indexOf(id)
      if (selfReference !== -1) {
        throw new HarnessError('invalid', `task "${id}" cannot depend on itself`)
      }
      const missing: string[] = []
      const archivedDependencies: string[] = []
      for (const dep of unique) {
        const row = this.selectTaskById.get(dep)
        if (row === undefined) {
          missing.push(dep)
          continue
        }
        if ((row as unknown as TaskRow).archived_at !== null) archivedDependencies.push(dep)
      }
      if (missing.length > 0) {
        throw new HarnessError(
          'not-found',
          `unknown dependencies for "${id}": ${missing.join(', ')}`,
        )
      }
      if (archivedDependencies.length > 0) {
        throw new HarnessError(
          'conflict',
          `archived task(s) cannot be added as dependencies: ${archivedDependencies.join(', ')}`,
        )
      }
      const edges = new Map<string, string[]>()
      const originalEdges = this.selectAllDeps.all() as unknown as {
        task_id: string
        depends_on: string
      }[]
      for (const edge of originalEdges) {
        if (edge.task_id === id) continue
        const acc = edges.get(edge.task_id) ?? []
        acc.push(edge.depends_on)
        edges.set(edge.task_id, acc)
      }
      if (unique.length > 0) edges.set(id, [...unique])
      const cycle = findCycle(id, edges)
      if (cycle !== null) {
        throw new HarnessError('dependency-cycle', cycle.join(' → '))
      }
      this.deleteDepsForTask.run(id)
      for (const dep of unique) this.insertDep.run(id, dep)
      return this.detail(id)
    })
  }

  next(options: NextOptions = {}): NextReport {
    const readyLimit = clampNextLimit(
      options.readyLimit ?? TASK_NEXT_DEFAULT_READY_LIMIT,
      'readyLimit',
    )
    const unmetLimit = clampNextLimit(
      options.unmetLimit ?? TASK_NEXT_DEFAULT_UNMET_LIMIT,
      'unmetLimit',
    )
    const readyTotal = (
      this.db
        .prepare(`SELECT COUNT(*) AS n FROM tasks t WHERE ${readyTaskCondition('t')}`)
        .get() as { n: number }
    ).n
    const readyRows = this.db
      .prepare(
        `SELECT t.id AS id, t.title AS title, t.status AS status,
                t.blocked_reason AS blocked_reason,
                t.created_at AS created_at, t.updated_at AS updated_at,
                t.archived_at AS archived_at
         FROM tasks t
         WHERE ${readyTaskCondition('t')}
         ORDER BY ${naturalKeySql('t.id')} ASC, t.id ASC LIMIT ?`,
      )
      .all(readyLimit) as unknown as TaskSummaryRow[]
    const ready = readyRows.map(toTaskListItem)
    const next = ready[0] ?? null
    let blockedOn: NextReport['blockedOn'] = null
    if (readyTotal === 0) {
      const waitingRow = this.db
        .prepare(
          `SELECT t.id AS id, t.title AS title, t.status AS status,
                  t.blocked_reason AS blocked_reason,
                  t.created_at AS created_at, t.updated_at AS updated_at,
                  t.archived_at AS archived_at
           FROM tasks t
           WHERE t.archived_at IS NULL AND t.status = 'todo'
           ORDER BY ${naturalKeySql('t.id')} ASC, t.id ASC LIMIT 1`,
        )
        .get() as unknown as TaskSummaryRow | undefined
      if (waitingRow !== undefined) {
        const waiting = toTaskListItem(waitingRow)
        const unmetRows = this.db
          .prepare(
            `SELECT d.depends_on AS id,
                    CASE WHEN dt.archived_at IS NULL AND dt.status IS NOT NULL
                         THEN dt.status ELSE 'todo' END AS status,
                    COUNT(*) OVER () AS total
             FROM task_deps d
             LEFT JOIN tasks dt ON dt.id = d.depends_on AND dt.archived_at IS NULL
             WHERE d.task_id = ?
               AND (dt.status IS NULL OR dt.status NOT IN ('done', 'cancelled'))
             ORDER BY ${naturalKeySql('d.depends_on')} ASC, d.depends_on ASC
             LIMIT ?`,
          )
          .all(waiting.id, unmetLimit) as unknown as UnmetRow[]
        const unmetTotal = unmetRows[0]?.total ?? 0
        const unmet: UnmetDependency[] = unmetRows.slice(0, unmetLimit).map((row) => ({
          id: row.id,
          status: isTaskStatus(row.status) ? row.status : 'todo',
        }))
        blockedOn =
          unmetTotal > unmet.length
            ? { task: waiting, unmet, unmetTotal, truncated: true }
            : { task: waiting, unmet }
      }
    }
    return {
      next,
      ready,
      blockedOn,
      readyTotal,
      truncated: readyTotal > ready.length || blockedOn?.truncated === true,
    }
  }

  historyStats(): ReturnType<typeof taskHistoryStats> {
    return taskHistoryStats(this.db)
  }

  private requireActive(id: string): Task {
    const task = this.get(id)
    if (task.archivedAt !== null) {
      throw new HarnessError(
        'conflict',
        `task "${id}" is archived and immutable; archived work stays as history`,
      )
    }
    return task
  }

  private reserveExplicitTaskId(id: string, at: string): string {
    const existing = this.selectTaskById.get(id) as unknown as TaskRow | undefined
    if (existing !== undefined) {
      if (existing.archived_at !== null) {
        throw new HarnessError('conflict', `task "${id}" was archived; task ids are never reused`)
      }
      throw new HarnessError('conflict', `task "${id}" already exists`)
    }
    if (this.selectTombstone.get(id) !== undefined) {
      throw new HarnessError(
        'conflict',
        `task "${id}" is reserved by history; task ids are never reused`,
      )
    }
    const number = taskNumberFromId(id)
    if (number !== null) {
      const aliasTask = (this.selectAllTasks.all() as unknown as TaskRow[]).find(
        (row) => row.id !== id && taskNumberFromId(row.id) === number,
      )
      if (aliasTask !== undefined) {
        if (aliasTask.archived_at !== null) {
          throw new HarnessError(
            'conflict',
            `task "${id}" collides with archived task "${aliasTask.id}" (same numeric identity); task ids are never reused`,
          )
        }
        throw new HarnessError(
          'conflict',
          `task "${id}" collides with existing task "${aliasTask.id}" (same numeric identity)`,
        )
      }
      const aliasTombstone = (this.selectAllTombstones.all() as unknown as { id: string }[]).find(
        (row) => row.id !== id && taskNumberFromId(row.id) === number,
      )
      if (aliasTombstone !== undefined) {
        throw new HarnessError(
          'conflict',
          `task "${id}" collides with reserved task "${aliasTombstone.id}" (same numeric identity); task ids are never reused`,
        )
      }
      if (!isCanonicalNumericTaskId(id)) {
        throw new HarnessError(
          'invalid',
          `task id "${id}" is non-canonical; numeric task ids use T0, T1, ... without leading zeros`,
        )
      }
    }
    this.insertTombstone.run(id, 'task', at)
    this.advanceAllocatorFor(id)
    return id
  }

  private allocateTaskId(at: string): string {
    const occupiedNumbers = new Set<number>()
    const observe = (id: string): void => {
      const number = taskNumberFromId(id)
      if (number !== null) occupiedNumbers.add(number)
    }
    for (const row of this.selectAllTasks.all() as unknown as TaskRow[]) observe(row.id)
    for (const row of this.selectAllTombstones.all() as unknown as { id: string }[]) {
      observe(row.id)
    }
    const row = this.selectAllocator.get() as { last_number: number } | undefined
    let candidate = (row?.last_number ?? -1) + 1
    while (candidate <= 9999) {
      if (!occupiedNumbers.has(candidate)) {
        const id = `T${candidate}`
        this.upsertAllocator.run(candidate)
        this.insertTombstone.run(id, 'task', at)
        return id
      }
      candidate += 1
    }
    throw new HarnessError(
      'conflict',
      'task id space is exhausted; no T-number remains available to allocate',
    )
  }

  private advanceAllocatorFor(id: string): void {
    const number = taskNumberFromId(id)
    if (number === null) return
    const row = this.selectAllocator.get() as { last_number: number } | undefined
    const current = row?.last_number ?? -1
    if (number > current) this.upsertAllocator.run(number)
  }
}

function clampNextLimit(value: number, label: string): number {
  if (!Number.isInteger(value) || value < 1 || value > 1000) {
    throw new HarnessError('invalid', `${label} must be an integer 1-1000`)
  }
  return value
}

function clampTaskLimit(limit: number | undefined): number {
  const value = limit ?? TASK_LIST_DEFAULT_LIMIT
  if (!Number.isInteger(value) || value < 1 || value > TASK_LIST_MAX_LIMIT) {
    throw new HarnessError('invalid', `limit must be an integer 1-${TASK_LIST_MAX_LIMIT}`)
  }
  return value
}

function decodeTaskCursor(raw: string): { n: number; id: string } {
  const cursor = decodeCursor(raw, 'cursor')
  if (typeof cursor.n !== 'number' || typeof cursor.id !== 'string') {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { n: cursor.n, id: cursor.id }
}

export function encodeTaskCursor(id: string): string {
  return encodeCursor({ n: naturalOrderKey(id), id })
}

function normalizeBlockedReason(status: TaskStatus, reason?: string): string | null {
  if (status !== 'blocked') return null
  const trimmed = reason?.trim() ?? ''
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', 'status "blocked" requires blockedReason')
  }
  return trimmed
}

function toTask(row: TaskRow): Task {
  if (!isTaskStatus(row.status)) {
    throw new Error(`corrupt task row: unknown status "${row.status}"`)
  }
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    blockedReason: row.blocked_reason,
    spec: row.spec,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  }
}

function toTaskListItem(row: TaskSummaryRow): TaskListItem {
  if (!isTaskStatus(row.status)) {
    throw new Error(`corrupt task row: unknown status "${row.status}"`)
  }
  return {
    id: row.id,
    title: row.title,
    status: row.status,
    blockedReason: row.blocked_reason,
    spec: '',
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    archivedAt: row.archived_at,
  }
}

function isTaskStatus(value: string): value is TaskStatus {
  return TASK_STATUSES.includes(value as TaskStatus)
}

function findCycle(start: string, edges: Map<string, string[]>): string[] | null {
  const stack: { node: string; path: string[] }[] = [{ node: start, path: [] }]
  const visited = new Set<string>()
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined) break
    for (const dep of edges.get(current.node) ?? []) {
      if (dep === start) return [...current.path, dep]
      if (visited.has(dep)) continue
      visited.add(dep)
      stack.push({ node: dep, path: [...current.path, dep] })
    }
  }
  return null
}
