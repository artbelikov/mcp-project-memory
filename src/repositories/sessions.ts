import { randomUUID } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import {
  assertSafeRelativePath,
  assertSafeLabel as assertSafeSessionLabel,
  hasControlCharacter,
} from '../safe-label.js'
import {
  assertMaxLength,
  assertString,
  decodeCursor,
  encodeCursor,
  MAX_OUTCOME_LENGTH,
  TASK_ID_PATTERN,
} from '../util.js'
import { type ClaimClock, TaskClaimsRepository } from './claims.js'

export { assertSafeRelativePath, assertSafeSessionLabel }

export const SESSION_STATES = ['active', 'interrupted', 'closed'] as const
export type SessionState = (typeof SESSION_STATES)[number]

export const MAX_SESSION_ID_LENGTH = 64
export const MAX_SESSION_LABEL_LENGTH = 200
export const MAX_SESSION_PROGRESS_LENGTH = 1000
export const MAX_SESSION_REF_LENGTH = 200
export const MAX_SESSION_REFS = 100
export const MAX_SESSION_FILES = 200
export const MAX_SESSION_CAPABILITIES = 100
export const MAX_SESSION_VERSIONS = 50
export const MAX_IDEMPOTENCY_KEY_LENGTH = 200

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/
export type SessionFileMeta = {
  path: string
  exists: boolean | null
}

export type SessionMetadata = {
  versions?: Record<string, string>
  capabilities?: string[]
  files?: SessionFileMeta[]
}

export type SessionRecord = {
  id: string
  name: string
  taskId: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  state: SessionState
  storedState: SessionState
  stateReason: string | null
  interruptedAt: string | null
  runtimeId: string | null
  startedAt: string
  checkpointedAt: string | null
  closedAt: string | null
  outcome: string | null
  metadata: SessionMetadata
  detail: string
}

export type SessionCheckpoint = {
  id: number
  sessionId: string
  progress: string
  note: string
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  metadata: SessionMetadata
  createdAt: string
}

export type SessionRef = {
  sessionId: string
  ref: string
  createdAt: string
}

export type SessionDetail = SessionRecord & {
  checkpoints: SessionCheckpoint[]
  refs: SessionRef[]
}

export type SessionStartInput = {
  sessionId?: string
  id?: string
  name?: string
  session?: string
  taskId?: string
  workspace?: string
  branch?: string
  head?: string
  worktree?: string
  metadata?: unknown
  versions?: unknown
  capabilities?: unknown
  files?: unknown
  claimToken?: string
}

export type SessionCheckpointInput = {
  sessionId?: string
  progress?: string
  note?: string
  summary?: string
  workspace?: string
  branch?: string
  head?: string
  worktree?: string
  metadata?: unknown
  versions?: unknown
  capabilities?: unknown
  files?: unknown
  claimToken?: string
}

export type SessionListFilter = {
  taskId?: string
  state?: SessionState | 'open'
  limit?: number
  cursor?: string
}

export type SessionListPage = {
  sessions: SessionRecord[]
  total: number
  hasMore: boolean
}

export type CloseRequestRecord = {
  sessionId: string
  idempotencyKey: string
  requestHash: string
  responseJson: string
  createdAt: string
}

type SessionRow = {
  id: string
  name: string
  task_id: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  state: string
  runtime_id: string | null
  started_at: string
  checkpointed_at: string | null
  closed_at: string | null
  outcome: string | null
  interrupted_at: string | null
  interrupt_reason: string | null
  metadata: string
}

type CheckpointRow = {
  id: number
  session_id: string
  progress: string
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  metadata: string
  created_at: string
}

type RefRow = {
  session_id: string
  ref: string
  created_at: string
}

export const SESSION_LIST_DEFAULT_LIMIT = 20
export const SESSION_LIST_MAX_LIMIT = 100

export type SessionClock = () => Date

export function sessionNowIso(clock: SessionClock): string {
  const date = clock()
  if (!(date instanceof Date) || Number.isNaN(date.getTime())) {
    throw new HarnessError('invalid', 'session clock must return a valid Date')
  }
  return date.toISOString()
}

function assertSafeValue(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid', `${label} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', `${label} must be a non-empty string`)
  }
  assertMaxLength(trimmed, label, maxLength)
  if (hasControlCharacter(trimmed)) {
    throw new HarnessError('invalid', `${label} must not contain control characters`)
  }
  return trimmed
}

export function normalizeFileMetaEntry(value: unknown, label: string): SessionFileMeta {
  if (typeof value === 'string') {
    return { path: assertSafeRelativePath(value, label), exists: true }
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HarnessError(
      'invalid',
      `${label} must be a relative path string or file metadata object`,
    )
  }
  const record = value as Record<string, unknown>
  const path = assertSafeRelativePath(record.path ?? record.file, `${label}.path`)
  let exists: boolean | null = null
  if (record.missing !== undefined) {
    if (record.missing === null) exists = null
    else if (typeof record.missing !== 'boolean') {
      throw new HarnessError('invalid', `${label}.missing must be a boolean or null`)
    } else exists = !record.missing
  } else if (record.exists !== undefined) {
    if (record.exists === null) exists = null
    else if (typeof record.exists !== 'boolean') {
      throw new HarnessError('invalid', `${label}.exists must be a boolean or null`)
    } else exists = record.exists
  } else if (record.present !== undefined) {
    if (record.present === null) exists = null
    else if (typeof record.present !== 'boolean') {
      throw new HarnessError('invalid', `${label}.present must be a boolean or null`)
    } else exists = record.present
  } else if (record.status !== undefined) {
    const status = assertSafeValue(record.status, `${label}.status`, 40).toLowerCase()
    if (status === 'missing' || status === 'absent' || status === 'deleted') exists = false
    else if (status === 'present' || status === 'exists' || status === 'ok') exists = true
    else if (status !== 'unknown') {
      throw new HarnessError('invalid', `${label}.status must be present, missing or unknown`)
    }
  }
  return { path, exists }
}

export function normalizeSessionMetadata(input: unknown, label = 'metadata'): SessionMetadata {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new HarnessError('invalid', `${label} must be an object`)
  }
  const record = input as Record<string, unknown>
  const allowed = new Set(['versions', 'capabilities', 'files'])
  for (const key of Object.keys(record)) {
    if (!allowed.has(key)) {
      throw new HarnessError(
        'invalid',
        `${label}.${key} is not supported; metadata accepts versions, capabilities and files`,
      )
    }
  }
  const metadata: SessionMetadata = {}
  if (record.versions !== undefined) {
    if (
      typeof record.versions !== 'object' ||
      record.versions === null ||
      Array.isArray(record.versions)
    ) {
      throw new HarnessError('invalid', `${label}.versions must be an object of string values`)
    }
    const entries = Object.entries(record.versions as Record<string, unknown>)
    if (entries.length > MAX_SESSION_VERSIONS) {
      throw new HarnessError(
        'invalid',
        `${label}.versions has ${entries.length} entries; limit ${MAX_SESSION_VERSIONS}`,
      )
    }
    const versions: Record<string, string> = {}
    for (const [key, raw] of entries.sort(([left], [right]) => left.localeCompare(right))) {
      const name = assertSafeValue(key, `${label}.versions key`, 80)
      versions[name] = assertSafeValue(raw, `${label}.versions.${name}`, 200)
    }
    metadata.versions = versions
  }
  if (record.capabilities !== undefined) {
    if (!Array.isArray(record.capabilities)) {
      throw new HarnessError('invalid', `${label}.capabilities must be an array of strings`)
    }
    if (record.capabilities.length > MAX_SESSION_CAPABILITIES) {
      throw new HarnessError(
        'invalid',
        `${label}.capabilities has ${record.capabilities.length} entries; limit ${MAX_SESSION_CAPABILITIES}`,
      )
    }
    const capabilities: string[] = []
    for (const [index, raw] of record.capabilities.entries()) {
      const capability = assertSafeValue(raw, `${label}.capabilities[${index}]`, 100)
      if (!capabilities.includes(capability)) capabilities.push(capability)
    }
    metadata.capabilities = capabilities
  }
  if (record.files !== undefined) {
    const fileEntries: { value: unknown; label: string }[] = []
    if (Array.isArray(record.files)) {
      if (record.files.length > MAX_SESSION_FILES) {
        throw new HarnessError(
          'invalid',
          `${label}.files has ${record.files.length} entries; limit ${MAX_SESSION_FILES}`,
        )
      }
      for (const [index, raw] of record.files.entries()) {
        fileEntries.push({ value: raw, label: `${label}.files[${index}]` })
      }
    } else if (
      typeof record.files === 'object' &&
      record.files !== null &&
      !Array.isArray(record.files)
    ) {
      const entries = Object.entries(record.files as Record<string, unknown>)
      if (entries.length > MAX_SESSION_FILES) {
        throw new HarnessError(
          'invalid',
          `${label}.files has ${entries.length} entries; limit ${MAX_SESSION_FILES}`,
        )
      }
      for (const [rawPath, rawValue] of entries) {
        const path = assertSafeRelativePath(rawPath, `${label}.files path`)
        if (typeof rawValue === 'boolean') {
          fileEntries.push({ value: { path, exists: rawValue }, label: `${label}.files.${path}` })
        } else if (typeof rawValue === 'string') {
          fileEntries.push({ value: { path, status: rawValue }, label: `${label}.files.${path}` })
        } else if (rawValue === null || rawValue === undefined) {
          fileEntries.push({ value: { path, exists: null }, label: `${label}.files.${path}` })
        } else if (typeof rawValue === 'object' && !Array.isArray(rawValue)) {
          fileEntries.push({
            value: { ...(rawValue as Record<string, unknown>), path },
            label: `${label}.files.${path}`,
          })
        } else {
          throw new HarnessError(
            'invalid',
            `${label}.files.${path} must be a boolean, status string, null or file metadata object`,
          )
        }
      }
    } else {
      throw new HarnessError(
        'invalid',
        `${label}.files must be an array or object map of file metadata`,
      )
    }
    const files: SessionFileMeta[] = []
    const seen = new Set<string>()
    for (const entryInput of fileEntries) {
      const entry = normalizeFileMetaEntry(entryInput.value, entryInput.label)
      if (seen.has(entry.path)) continue
      seen.add(entry.path)
      files.push(entry)
    }
    metadata.files = files
  }
  return metadata
}

export function parseStoredSessionMetadata(
  raw: string,
  label = 'session metadata',
): SessionMetadata {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new HarnessError('invalid', `${label} is not valid JSON`)
  }
  return normalizeSessionMetadata(parsed, label)
}

export function serializeSessionMetadata(metadata: SessionMetadata): string {
  return JSON.stringify(metadata)
}

export function mergeSessionMetadata(
  base: SessionMetadata,
  patch: SessionMetadata,
): SessionMetadata {
  const merged: SessionMetadata = {}
  const versions = { ...(base.versions ?? {}), ...(patch.versions ?? {}) }
  if (Object.keys(versions).length > 0) {
    const sorted: Record<string, string> = {}
    for (const key of Object.keys(versions).sort((left, right) => left.localeCompare(right))) {
      const value = versions[key]
      if (value !== undefined) sorted[key] = value
    }
    merged.versions = sorted
  }
  if (patch.capabilities !== undefined) merged.capabilities = [...patch.capabilities]
  else if (base.capabilities !== undefined) merged.capabilities = [...base.capabilities]
  if (patch.files !== undefined) merged.files = [...patch.files]
  else if (base.files !== undefined) merged.files = [...base.files]
  return merged
}

export function metadataFromInput(input: {
  metadata?: unknown
  versions?: unknown
  capabilities?: unknown
  files?: unknown
}): SessionMetadata {
  const base = normalizeSessionMetadata(input.metadata, 'metadata')
  const patchRaw: Record<string, unknown> = {}
  if (input.versions !== undefined) patchRaw.versions = input.versions
  if (input.capabilities !== undefined) patchRaw.capabilities = input.capabilities
  if (input.files !== undefined) patchRaw.files = input.files
  const patch = normalizeSessionMetadata(
    Object.keys(patchRaw).length > 0 ? patchRaw : undefined,
    'metadata',
  )
  return mergeSessionMetadata(base, patch)
}

export function assertSessionId(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid', 'sessionId must be a non-empty safe identifier')
  }
  const trimmed = value.trim()
  if (!SESSION_ID_PATTERN.test(trimmed)) {
    throw new HarnessError(
      'invalid',
      `sessionId "${trimmed}" must match ${SESSION_ID_PATTERN} (letters, digits, dot, underscore, dash; max ${MAX_SESSION_ID_LENGTH} characters)`,
    )
  }
  return trimmed
}

export function assertIdempotencyKey(value: unknown): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid', 'idempotencyKey must be a non-empty string')
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', 'idempotencyKey must be a non-empty string')
  }
  assertMaxLength(trimmed, 'idempotencyKey', MAX_IDEMPOTENCY_KEY_LENGTH)
  if (hasControlCharacter(trimmed)) {
    throw new HarnessError('invalid', 'idempotencyKey must not contain control characters')
  }
  return trimmed
}

export function assertSessionOutcome(value: unknown): string {
  return assertString(value, 'outcome', MAX_OUTCOME_LENGTH)
}

function isSessionState(value: string): value is SessionState {
  return SESSION_STATES.includes(value as SessionState)
}

function transactional<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run()
  return withTransaction(db, run)
}

export class SessionsRepository {
  private readonly insertSession: StatementSync
  private readonly selectById: StatementSync
  private readonly selectAll: StatementSync
  private readonly selectByTask: StatementSync
  private readonly updateCheckpoint: StatementSync
  private readonly insertCheckpoint: StatementSync
  private readonly selectCheckpoints: StatementSync
  private readonly insertRef: StatementSync
  private readonly selectRefs: StatementSync
  private readonly selectTask: StatementSync
  private readonly selectCloseRequest: StatementSync
  private readonly insertCloseRequestStmt: StatementSync
  private readonly updateClosed: StatementSync
  private readonly claims: TaskClaimsRepository

  constructor(
    private readonly db: DatabaseSync,
    readonly runtimeId: string = randomUUID(),
    readonly clock: SessionClock = () => new Date(),
  ) {
    this.claims = new TaskClaimsRepository(db, clock as ClaimClock)
    this.insertSession = db.prepare(
      `INSERT INTO sessions
        (id, name, task_id, workspace, branch, head, worktree, state, runtime_id,
         started_at, checkpointed_at, closed_at, outcome, interrupted_at, interrupt_reason, metadata)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?)`,
    )
    this.selectById = db.prepare('SELECT * FROM sessions WHERE id = ?')
    this.selectAll = db.prepare('SELECT * FROM sessions ORDER BY started_at DESC, id DESC')
    this.selectByTask = db.prepare(
      'SELECT * FROM sessions WHERE task_id = ? ORDER BY started_at DESC, id DESC',
    )
    this.updateCheckpoint = db.prepare(
      `UPDATE sessions
       SET workspace = ?, branch = ?, head = ?, worktree = ?, metadata = ?,
           checkpointed_at = ?, state = 'active', runtime_id = ?,
           interrupted_at = NULL, interrupt_reason = NULL
       WHERE id = ? AND state != 'closed'`,
    )
    this.insertCheckpoint = db.prepare(
      `INSERT INTO session_checkpoints
        (session_id, progress, workspace, branch, head, worktree, metadata, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.selectCheckpoints = db.prepare(
      'SELECT * FROM session_checkpoints WHERE session_id = ? ORDER BY id DESC',
    )
    this.insertRef = db.prepare(
      `INSERT INTO session_refs (session_id, ref, created_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id, ref) DO NOTHING`,
    )
    this.selectRefs = db.prepare(
      'SELECT session_id, ref, created_at FROM session_refs WHERE session_id = ? ORDER BY ref ASC',
    )
    this.selectTask = db.prepare('SELECT id, archived_at FROM tasks WHERE id = ?')
    this.selectCloseRequest = db.prepare(
      'SELECT session_id, idempotency_key, request_hash, response_json, created_at FROM session_close_requests WHERE session_id = ? AND idempotency_key = ?',
    )
    this.insertCloseRequestStmt = db.prepare(
      `INSERT INTO session_close_requests
        (session_id, idempotency_key, request_hash, response_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    this.updateClosed = db.prepare(
      `UPDATE sessions
       SET state = 'closed', closed_at = ?, outcome = ?, runtime_id = NULL,
           interrupted_at = NULL, interrupt_reason = NULL
       WHERE id = ?`,
    )
  }

  nowIso(): string {
    return sessionNowIso(this.clock)
  }

  nowDate(): string {
    return this.nowIso().slice(0, 10)
  }

  private effective(row: SessionRow): SessionRecord {
    if (!isSessionState(row.state)) {
      throw new HarnessError('invalid', `session "${row.id}" has corrupt state "${row.state}"`)
    }
    let state = row.state
    let stateReason = row.interrupt_reason
    let interruptedAt = row.interrupted_at
    if (row.state === 'active' && row.runtime_id !== null && row.runtime_id !== this.runtimeId) {
      state = 'interrupted'
      stateReason = stateReason ?? 'server-restarted'
      interruptedAt = interruptedAt ?? row.checkpointed_at ?? row.started_at
    }
    return {
      id: row.id,
      name: row.name,
      taskId: row.task_id,
      workspace: row.workspace,
      branch: row.branch,
      head: row.head,
      worktree: row.worktree,
      state,
      storedState: row.state,
      stateReason,
      interruptedAt,
      runtimeId: row.runtime_id,
      startedAt: row.started_at,
      checkpointedAt: row.checkpointed_at,
      closedAt: row.closed_at,
      outcome: row.outcome,
      metadata: parseStoredSessionMetadata(row.metadata, `sessions[${row.id}].metadata`),
      detail: `session_get ${row.id}`,
    }
  }

  private toCheckpoint(row: CheckpointRow): SessionCheckpoint {
    return {
      id: row.id,
      sessionId: row.session_id,
      progress: row.progress,
      note: row.progress,
      workspace: row.workspace,
      branch: row.branch,
      head: row.head,
      worktree: row.worktree,
      metadata: parseStoredSessionMetadata(row.metadata, `session_checkpoints[${row.id}].metadata`),
      createdAt: row.created_at,
    }
  }

  start(input: SessionStartInput): SessionDetail {
    const requestedId = input.sessionId ?? input.id
    const id = requestedId === undefined ? randomUUID() : assertSessionId(requestedId)
    const name =
      input.name !== undefined
        ? assertSafeSessionLabel(input.name, 'session name', 80)
        : input.session !== undefined
          ? assertSafeSessionLabel(input.session, 'session name', 80)
          : id
    const taskId = input.taskId
    if (taskId !== undefined) {
      if (typeof taskId !== 'string' || !TASK_ID_PATTERN.test(taskId)) {
        throw new HarnessError('invalid', `taskId "${String(taskId)}" is not a valid task id`)
      }
      const task = this.selectTask.get(taskId) as
        | { id: string; archived_at: string | null }
        | undefined
      if (task === undefined) {
        throw new HarnessError('not-found', `task "${taskId}" does not exist`)
      }
      if (task.archived_at !== null) {
        throw new HarnessError(
          'conflict',
          `task "${taskId}" is archived; sessions attach to active or historical work, start one on an active task or no task`,
        )
      }
    }
    const workspace =
      input.workspace === undefined ? null : assertSafeSessionLabel(input.workspace, 'workspace')
    const branch =
      input.branch === undefined ? null : assertSafeSessionLabel(input.branch, 'branch')
    const head = input.head === undefined ? null : assertSafeSessionLabel(input.head, 'head')
    const worktree =
      input.worktree === undefined ? null : assertSafeSessionLabel(input.worktree, 'worktree')
    const metadata = metadataFromInput(input)
    const at = this.nowIso()
    return transactional(this.db, () => {
      if (taskId !== undefined) this.claims.assertCanMutate(taskId, input.claimToken)
      try {
        this.insertSession.run(
          id,
          name,
          taskId ?? null,
          workspace,
          branch,
          head,
          worktree,
          'active',
          this.runtimeId,
          at,
          serializeSessionMetadata(metadata),
        )
      } catch (error) {
        if (error instanceof Error && /UNIQUE constraint failed/i.test(error.message)) {
          throw new HarnessError('conflict', `session "${id}" already exists`)
        }
        throw error
      }
      return this.get(id)
    })
  }

  checkpoint(
    sessionId: string,
    input: SessionCheckpointInput,
  ): SessionCheckpoint & {
    session: SessionRecord
  } {
    const id = assertSessionId(sessionId)
    const rawProgress = input.progress ?? input.note ?? input.summary ?? ''
    const trimmedProgress = rawProgress.trim()
    if (trimmedProgress.length > 0) {
      assertMaxLength(trimmedProgress, 'progress', MAX_SESSION_PROGRESS_LENGTH)
    }
    const progress = trimmedProgress
    return transactional(this.db, () => {
      const row = this.row(id)
      const current = this.effective(row)
      if (row.state === 'closed' || current.state === 'closed') {
        throw new HarnessError(
          'conflict',
          `session "${id}" is closed; cannot checkpoint a closed session`,
        )
      }
      if (current.taskId !== null) {
        this.claims.assertCanMutate(current.taskId, input.claimToken)
      }
      const workspace =
        input.workspace === undefined
          ? current.workspace
          : assertSafeSessionLabel(input.workspace, 'workspace')
      const branch =
        input.branch === undefined ? current.branch : assertSafeSessionLabel(input.branch, 'branch')
      const head =
        input.head === undefined ? current.head : assertSafeSessionLabel(input.head, 'head')
      const worktree =
        input.worktree === undefined
          ? current.worktree
          : assertSafeSessionLabel(input.worktree, 'worktree')
      const metadata = mergeSessionMetadata(current.metadata, metadataFromInput(input))
      const at = this.nowIso()
      const update = this.updateCheckpoint.run(
        workspace,
        branch,
        head,
        worktree,
        serializeSessionMetadata(metadata),
        at,
        this.runtimeId,
        id,
      )
      if (Number(update.changes) !== 1) {
        throw new HarnessError(
          'conflict',
          `session "${id}" is closed; cannot checkpoint a closed session`,
        )
      }
      const result = this.insertCheckpoint.run(
        id,
        progress,
        workspace,
        branch,
        head,
        worktree,
        serializeSessionMetadata(metadata),
        at,
      )
      const checkpointRow = this.db
        .prepare('SELECT * FROM session_checkpoints WHERE id = ?')
        .get(Number(result.lastInsertRowid)) as unknown as CheckpointRow
      return {
        ...this.toCheckpoint(checkpointRow),
        session: this.effective(this.row(id)),
      }
    })
  }

  get(sessionId: string): SessionDetail {
    const id = assertSessionId(sessionId)
    const record = this.effective(this.row(id))
    const checkpoints = (this.selectCheckpoints.all(id) as unknown as CheckpointRow[])
      .map((row) => this.toCheckpoint(row))
      .reverse()
    const refs = (this.selectRefs.all(id) as unknown as RefRow[]).map((row) => ({
      sessionId: row.session_id,
      ref: row.ref,
      createdAt: row.created_at,
    }))
    return { ...record, checkpoints, refs }
  }

  find(sessionId: string): SessionRecord | null {
    const row = this.selectById.get(sessionId) as unknown as SessionRow | undefined
    return row === undefined ? null : this.effective(row)
  }

  findByTask(taskId: string): SessionRecord[] {
    return (this.selectByTask.all(taskId) as unknown as SessionRow[])
      .map((row) => this.effective(row))
      .sort((left, right) =>
        left.startedAt === right.startedAt
          ? left.id.localeCompare(right.id)
          : left.startedAt < right.startedAt
            ? 1
            : -1,
      )
  }

  listAll(): SessionRecord[] {
    return (this.selectAll.all() as unknown as SessionRow[]).map((row) => this.effective(row))
  }

  listPage(filter: SessionListFilter = {}): SessionListPage {
    const limit = filter.limit ?? SESSION_LIST_DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > SESSION_LIST_MAX_LIMIT) {
      throw new HarnessError('invalid', `limit must be an integer 1-${SESSION_LIST_MAX_LIMIT}`)
    }
    let rows = this.listAll()
    const totalBeforeCursor = rows.filter((session) => matchesSessionFilter(session, filter)).length
    if (filter.cursor !== undefined) {
      const cursor = decodeSessionCursor(filter.cursor)
      rows = rows.filter(
        (session) =>
          session.startedAt < cursor.startedAt ||
          (session.startedAt === cursor.startedAt && session.id < cursor.id),
      )
    }
    const matched = rows.filter((session) => matchesSessionFilter(session, filter))
    return {
      sessions: matched.slice(0, limit),
      total: totalBeforeCursor,
      hasMore: matched.length > limit,
    }
  }

  findCloseRequest(sessionId: string, idempotencyKey: string): CloseRequestRecord | null {
    const row = this.selectCloseRequest.get(sessionId, idempotencyKey) as unknown as
      | {
          session_id: string
          idempotency_key: string
          request_hash: string
          response_json: string
          created_at: string
        }
      | undefined
    if (row === undefined) return null
    return {
      sessionId: row.session_id,
      idempotencyKey: row.idempotency_key,
      requestHash: row.request_hash,
      responseJson: row.response_json,
      createdAt: row.created_at,
    }
  }

  insertRefs(sessionId: string, refs: readonly string[], at: string): void {
    for (const ref of refs) this.insertRef.run(sessionId, ref, at)
  }

  insertCloseRequest(input: CloseRequestRecord): void {
    this.insertCloseRequestStmt.run(
      input.sessionId,
      input.idempotencyKey,
      input.requestHash,
      input.responseJson,
      input.createdAt,
    )
  }

  markClosed(sessionId: string, outcome: string, at: string): void {
    const result = this.updateClosed.run(at, outcome, sessionId)
    if (Number(result.changes) === 0) {
      throw new HarnessError('not-found', `session "${sessionId}" does not exist`)
    }
  }

  private row(sessionId: string): SessionRow {
    const row = this.selectById.get(sessionId) as unknown as SessionRow | undefined
    if (row === undefined) {
      throw new HarnessError('not-found', `session "${sessionId}" does not exist`)
    }
    return row
  }
}

function matchesSessionFilter(session: SessionRecord, filter: SessionListFilter): boolean {
  if (filter.taskId !== undefined && session.taskId !== filter.taskId) return false
  if (filter.state === 'open') return session.state !== 'closed'
  if (filter.state !== undefined && session.state !== filter.state) return false
  return true
}

export function encodeSessionMetaCursor(session: SessionRecord): string {
  return encodeCursor({ k: 'session-meta', startedAt: session.startedAt, id: session.id })
}

function decodeSessionCursor(raw: string): { startedAt: string; id: string } {
  const cursor = decodeCursor(raw, 'cursor')
  if (
    cursor.k !== 'session-meta' ||
    typeof cursor.startedAt !== 'string' ||
    typeof cursor.id !== 'string'
  ) {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { startedAt: cursor.startedAt, id: cursor.id }
}
