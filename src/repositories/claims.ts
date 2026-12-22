import { randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import { assertSafeLabel } from '../safe-label.js'
import { assertString, TASK_ID_PATTERN } from '../util.js'

export const CLAIM_STATES = ['active', 'released', 'invalidated'] as const
export type ClaimState = (typeof CLAIM_STATES)[number]

export const DEFAULT_CLAIM_TTL_MS = 15 * 60 * 1000
export const MAX_CLAIM_TTL_MS = 24 * 60 * 60 * 1000
export const MAX_CLAIM_OWNER_LENGTH = 200
export const MAX_CLAIM_TOKEN_LENGTH = 200

export type ClaimClock = () => Date

export type TaskClaim = {
  taskId: string
  owner: string
  token: string
  claimToken: string
  state: ClaimState
  ttlMs: number
  claimedAt: string
  renewedAt: string
  expiresAt: string
  releasedAt: string | null
  invalidatedAt: string | null
  invalidatedReason: string | null
  expired: boolean
  active: boolean
  detail: string
}

export type TaskClaimSummary = {
  taskId: string
  owner: string
  state: ClaimState
  expiresAt: string
  expired: boolean
  active: boolean
  invalidatedReason: string | null
}

export type ClaimInput = {
  taskId: string
  owner?: string
  ttlMs?: number
}

export type ReclaimInput = ClaimInput & {
  token?: string
  claimToken?: string
}

export type RenewInput = {
  taskId: string
  token?: string
  claimToken?: string
  ttlMs?: number
}

export type ReleaseInput = {
  taskId: string
  token?: string
  claimToken?: string
}

type ClaimRow = {
  task_id: string
  owner: string
  token: string
  state: string
  ttl_ms: number
  claimed_at: string
  renewed_at: string
  expires_at: string
  released_at: string | null
  invalidated_at: string | null
  invalidated_reason: string | null
}

function clockIso(clock: ClaimClock): string {
  const date = clock()
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new HarnessError('invalid', 'claim clock must return a valid Date')
  }
  return date.toISOString()
}

function assertTaskId(value: unknown): string {
  if (typeof value !== 'string' || !TASK_ID_PATTERN.test(value.trim())) {
    throw new HarnessError('invalid', `task id "${String(value)}" is not a valid task id`)
  }
  return value.trim()
}

function assertOwner(value: unknown): string {
  return assertSafeLabel(value, 'owner', MAX_CLAIM_OWNER_LENGTH)
}

function assertTtl(value: unknown, fallback = DEFAULT_CLAIM_TTL_MS): number {
  if (value === undefined) return fallback
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new HarnessError('invalid', 'ttlMs must be an integer number of milliseconds')
  }
  if (value < 1 || value > MAX_CLAIM_TTL_MS) {
    throw new HarnessError('invalid', `ttlMs must be between 1 and ${MAX_CLAIM_TTL_MS}`)
  }
  return value
}

function assertToken(value: unknown, label = 'claimToken'): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid', `${label} must be a non-empty claim token string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', `${label} must be a non-empty claim token string`)
  }
  if (trimmed.length > MAX_CLAIM_TOKEN_LENGTH) {
    throw new HarnessError(
      'invalid',
      `${label} is ${trimmed.length} characters; limit ${MAX_CLAIM_TOKEN_LENGTH}`,
    )
  }
  return trimmed
}

function isExpired(expiresAt: string, now: string): boolean {
  const expiry = Date.parse(expiresAt)
  const current = Date.parse(now)
  if (!Number.isFinite(expiry) || !Number.isFinite(current)) return true
  return expiry <= current
}

function toClaim(row: ClaimRow, now: string): TaskClaim {
  if (!CLAIM_STATES.includes(row.state as ClaimState)) {
    throw new HarnessError('invalid', `task "${row.task_id}" has corrupt claim state`)
  }
  const state = row.state as ClaimState
  const expired = state === 'active' && isExpired(row.expires_at, now)
  return {
    taskId: row.task_id,
    owner: row.owner,
    token: row.token,
    claimToken: row.token,
    state,
    ttlMs: row.ttl_ms,
    claimedAt: row.claimed_at,
    renewedAt: row.renewed_at,
    expiresAt: row.expires_at,
    releasedAt: row.released_at,
    invalidatedAt: row.invalidated_at,
    invalidatedReason: row.invalidated_reason,
    expired,
    active: state === 'active' && !expired,
    detail: `task_get ${row.task_id}`,
  }
}

export class TaskClaimsRepository {
  private readonly selectByTask: StatementSync
  private readonly selectTask: StatementSync
  private readonly selectReady: StatementSync
  private readonly insertClaim: StatementSync
  private readonly updateClaim: StatementSync
  private readonly releaseClaim: StatementSync
  private readonly invalidateTaskStmt: StatementSync

  constructor(
    private readonly db: DatabaseSync,
    readonly clock: ClaimClock = () => new Date(),
  ) {
    this.selectByTask = db.prepare('SELECT * FROM task_claims WHERE task_id = ?')
    this.selectTask = db.prepare('SELECT id, status, archived_at FROM tasks WHERE id = ?')
    this.selectReady = db.prepare(
      `SELECT 1 AS ready FROM tasks t
       WHERE t.id = ? AND t.archived_at IS NULL AND t.status = 'todo'
         AND NOT EXISTS (
           SELECT 1 FROM task_deps d
           LEFT JOIN tasks dt ON dt.id = d.depends_on AND dt.archived_at IS NULL
           WHERE d.task_id = t.id AND (dt.status IS NULL OR dt.status NOT IN ('done', 'cancelled'))
         )`,
    )
    this.insertClaim = db.prepare(
      `INSERT INTO task_claims
        (task_id, owner, token, state, ttl_ms, claimed_at, renewed_at, expires_at, released_at, invalidated_at, invalidated_reason)
       VALUES (?, ?, ?, 'active', ?, ?, ?, ?, NULL, NULL, NULL)`,
    )
    this.updateClaim = db.prepare(
      `UPDATE task_claims
       SET owner = ?, token = ?, state = 'active', ttl_ms = ?, claimed_at = ?, renewed_at = ?, expires_at = ?,
           released_at = NULL, invalidated_at = NULL, invalidated_reason = NULL
       WHERE task_id = ?`,
    )
    this.releaseClaim = db.prepare(
      `UPDATE task_claims
       SET state = ?, released_at = ?, invalidated_at = ?, invalidated_reason = ?
       WHERE task_id = ?`,
    )
    this.invalidateTaskStmt = db.prepare(
      `UPDATE task_claims
       SET state = 'invalidated', invalidated_at = ?, invalidated_reason = ?
       WHERE task_id = ? AND state = 'active'`,
    )
  }

  nowIso(): string {
    return clockIso(this.clock)
  }

  get(taskIdInput: string): TaskClaim | null {
    const taskId = assertTaskId(taskIdInput)
    const row = this.selectByTask.get(taskId) as unknown as ClaimRow | undefined
    return row === undefined ? null : toClaim(row, this.nowIso())
  }

  summary(taskIdInput: string): TaskClaimSummary | null {
    const claim = this.get(taskIdInput)
    if (claim === null) return null
    return {
      taskId: claim.taskId,
      owner: claim.owner,
      state: claim.state,
      expiresAt: claim.expiresAt,
      expired: claim.expired,
      active: claim.active,
      invalidatedReason: claim.invalidatedReason,
    }
  }

  list(): TaskClaim[] {
    const now = this.nowIso()
    const rows = this.db
      .prepare('SELECT * FROM task_claims ORDER BY task_id')
      .all() as unknown as ClaimRow[]
    return rows.map((row) => toClaim(row, now))
  }

  claim(input: ClaimInput): TaskClaim {
    const taskId = assertTaskId(input.taskId)
    const owner = assertOwner(input.owner ?? 'owner')
    const ttlMs = assertTtl(input.ttlMs)
    const run = (): TaskClaim => {
      const now = this.nowIso()
      const task = this.selectTask.get(taskId) as
        | { id: string; status: string; archived_at: string | null }
        | undefined
      if (task === undefined) {
        throw new HarnessError('not-found', `task "${taskId}" does not exist`)
      }
      if (task.archived_at !== null) {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is archived; archived work cannot be claimed`,
        )
      }
      if (task.status !== 'todo') {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is ${task.status}; only todo tasks with satisfied dependencies can be claimed`,
        )
      }
      if (this.selectReady.get(taskId) === undefined) {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is not dependency-ready; finish or cancel its unfinished dependencies before claiming it`,
        )
      }
      const existing = this.selectByTask.get(taskId) as unknown as ClaimRow | undefined
      if (existing !== undefined && existing.state === 'active') {
        if (isExpired(existing.expires_at, now)) {
          throw new HarnessError(
            'conflict',
            `task "${taskId}" has an expired claim lease from owner "${existing.owner}" (expired ${existing.expires_at}); call task_reclaim to take it over safely`,
          )
        }
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is already claimed by owner "${existing.owner}" until ${existing.expires_at}; wait for release/expiry or call task_reclaim after expiry`,
        )
      }
      const token = randomUUID()
      const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString()
      if (existing === undefined) {
        this.insertClaim.run(taskId, owner, token, ttlMs, now, now, expiresAt)
      } else {
        this.updateClaim.run(owner, token, ttlMs, now, now, expiresAt, taskId)
      }
      return this.get(taskId) as TaskClaim
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  renew(input: RenewInput): TaskClaim {
    const taskId = assertTaskId(input.taskId)
    const token = assertToken(input.token ?? input.claimToken)
    const run = (): TaskClaim => {
      const now = this.nowIso()
      const row = this.selectByTask.get(taskId) as unknown as ClaimRow | undefined
      if (row === undefined || row.state !== 'active') {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" has no active claim to renew; claim it with task_claim first`,
        )
      }
      if (isExpired(row.expires_at, now)) {
        throw new HarnessError(
          'conflict',
          `claim lease for task "${taskId}" expired at ${row.expires_at}; call task_reclaim to take it over`,
        )
      }
      if (row.token !== token) {
        throw new HarnessError(
          'conflict',
          `claim token for task "${taskId}" is stale or does not match the current owner; call task_claim or task_reclaim for a fresh token`,
        )
      }
      const ttlMs = assertTtl(input.ttlMs, row.ttl_ms)
      const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString()
      this.db
        .prepare(
          `UPDATE task_claims SET renewed_at = ?, expires_at = ?, ttl_ms = ? WHERE task_id = ? AND token = ? AND state = 'active'`,
        )
        .run(now, expiresAt, ttlMs, taskId, token)
      return this.get(taskId) as TaskClaim
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  release(input: ReleaseInput): TaskClaim {
    const taskId = assertTaskId(input.taskId)
    const token = assertToken(input.token ?? input.claimToken)
    const run = (): TaskClaim => {
      const now = this.nowIso()
      const row = this.selectByTask.get(taskId) as unknown as ClaimRow | undefined
      if (row === undefined || row.state !== 'active') {
        throw new HarnessError('conflict', `task "${taskId}" has no active claim to release`)
      }
      if (isExpired(row.expires_at, now)) {
        throw new HarnessError(
          'conflict',
          `claim lease for task "${taskId}" expired at ${row.expires_at}; a stale owner cannot release it — call task_reclaim to take it over`,
        )
      }
      if (row.token !== token) {
        throw new HarnessError(
          'conflict',
          `claim token for task "${taskId}" is stale or does not match the current owner; cannot release`,
        )
      }
      this.releaseClaim.run('released', now, null, null, taskId)
      return this.get(taskId) as TaskClaim
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  reclaim(input: ReclaimInput): TaskClaim {
    const taskId = assertTaskId(input.taskId)
    const owner = assertOwner(input.owner ?? 'owner')
    const ttlMs = assertTtl(input.ttlMs)
    let deferredError: HarnessError | null = null
    const execute = (): TaskClaim | null => {
      const now = this.nowIso()
      const task = this.selectTask.get(taskId) as
        | { id: string; status: string; archived_at: string | null }
        | undefined
      if (task === undefined) {
        throw new HarnessError('not-found', `task "${taskId}" does not exist`)
      }
      if (task.archived_at !== null) {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is archived; archived work cannot be reclaimed`,
        )
      }
      if (task.status !== 'todo' && task.status !== 'in-progress' && task.status !== 'blocked') {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is ${task.status}; only todo, in-progress or blocked tasks with an expired claim can be reclaimed`,
        )
      }
      const row = this.selectByTask.get(taskId) as unknown as ClaimRow | undefined
      if (row === undefined || row.state !== 'active') {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" has no active claim lease to reclaim; use task_claim`,
        )
      }
      if (!isExpired(row.expires_at, now)) {
        throw new HarnessError(
          'conflict',
          `claim lease for task "${taskId}" is still active until ${row.expires_at}; wait for expiry or have owner "${row.owner}" release it`,
        )
      }
      if (task.status !== 'todo') {
        this.db
          .prepare("UPDATE tasks SET status = 'todo', blocked_reason = NULL WHERE id = ?")
          .run(taskId)
      }
      if (this.selectReady.get(taskId) === undefined) {
        this.releaseClaim.run(
          'invalidated',
          null,
          now,
          'expired claim released on reclaim while task is not dependency-ready',
          taskId,
        )
        deferredError = new HarnessError(
          'conflict',
          `task "${taskId}" is not dependency-ready; its expired claim was released and status reset to todo. Finish or cancel unfinished dependencies, then task_claim the task once ready`,
        )
        return null
      }
      const token = randomUUID()
      const expiresAt = new Date(Date.parse(now) + ttlMs).toISOString()
      this.updateClaim.run(owner, token, ttlMs, now, now, expiresAt, taskId)
      return this.get(taskId) as TaskClaim
    }
    const result = this.db.isTransaction ? execute() : withTransaction(this.db, execute)
    if (deferredError !== null) throw deferredError
    if (result === null)
      throw new HarnessError('conflict', `task "${taskId}" could not be reclaimed`)
    return result
  }

  invalidateTask(taskIdInput: string, reason: string, at?: string): number {
    const taskId = assertTaskId(taskIdInput)
    const timestamp = at ?? this.nowIso()
    const result = this.invalidateTaskStmt.run(timestamp, reason, taskId)
    return Number(result.changes)
  }

  invalidateAllActive(reason: string, at?: string): number {
    const timestamp = at ?? this.nowIso()
    const result = this.db
      .prepare(
        `UPDATE task_claims SET state = 'invalidated', invalidated_at = ?, invalidated_reason = ? WHERE state = 'active'`,
      )
      .run(timestamp, reason)
    return Number(result.changes)
  }

  assertCanMutate(taskIdInput: string, rawToken?: unknown): void {
    const taskId = assertTaskId(taskIdInput)
    const token =
      rawToken === undefined || rawToken === null || rawToken === ''
        ? undefined
        : assertToken(rawToken)
    const row = this.selectByTask.get(taskId) as unknown as ClaimRow | undefined
    if (row === undefined) {
      if (token !== undefined) {
        throw new HarnessError(
          'conflict',
          `claim token for task "${taskId}" is stale or not active; task is currently unclaimed`,
        )
      }
      return
    }
    if (row.state !== 'active') {
      if (token !== undefined) {
        throw new HarnessError(
          'conflict',
          `claim token for task "${taskId}" is stale or not active; task was ${row.state}`,
        )
      }
      return
    }
    const now = this.nowIso()
    if (isExpired(row.expires_at, now)) {
      throw new HarnessError(
        'conflict',
        `claim lease for task "${taskId}" expired at ${row.expires_at}; the expired owner cannot mutate protected work — call task_reclaim to take it over`,
      )
    }
    if (token === undefined) {
      throw new HarnessError(
        'conflict',
        `task "${taskId}" is claimed by owner "${row.owner}" until ${row.expires_at}; pass claimToken from task_claim or task_renew`,
      )
    }
    if (row.token !== token) {
      throw new HarnessError(
        'conflict',
        `claim token for task "${taskId}" is stale or does not match the current owner; call task_claim or task_reclaim for a fresh token`,
      )
    }
  }
}

export function assertClaimText(value: unknown, label: string): string {
  return assertString(value, label, MAX_CLAIM_TOKEN_LENGTH)
}
