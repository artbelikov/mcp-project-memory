import { createHash } from 'node:crypto'
import { SERVER_VERSION } from '../config.js'
import { withTransaction } from '../db/database.js'
import { currentSchemaVersion } from '../db/migrations.js'
import { HarnessError } from '../errors.js'
import { enforceBudget } from '../mcp/response.js'
import { buildAttention } from '../repositories/attention.js'
import { type DriftReport, detectDrift } from '../repositories/drift.js'
import type { HandoffScopeInput } from '../repositories/handoff.js'
import { getProjectIdentity } from '../repositories/project.js'
import {
  assertIdempotencyKey,
  assertSessionId,
  assertSessionOutcome,
  encodeSessionMetaCursor,
  type SessionCheckpoint,
  type SessionDetail,
  type SessionRecord,
  type SessionState,
} from '../repositories/sessions.js'
import { TASK_STATUSES, type Task, type TaskStatus } from '../repositories/tasks.js'
import type { HarnessStore } from '../store.js'
import { assertString, jsonByteLength, previewText } from '../util.js'
import { updateTask } from './tasks.js'

export const RESUME_DEFAULT_BUDGET_BYTES = 6000
export const RESUME_MIN_BUDGET_BYTES = 512
export const RESUME_MAX_BUDGET_BYTES = 20000

export type HandoffChangeInput = {
  name: string
  body?: string
  text?: string
  mode?: 'set' | 'append'
  scope?: unknown
  scopeId?: string
  taskId?: string
  worktree?: string
  projectId?: string
  expectedRevision?: number
  claimToken?: string
  token?: string
}

export type TaskTransitionInput = {
  taskId?: string
  status?: TaskStatus
  blockedReason?: string
  headSha?: string
  diffHash?: string
  claimToken?: string
  token?: string
}

export type SessionCloseInput = {
  sessionId: string
  idempotencyKey: string
  outcome: string
  handoffChanges?: HandoffChangeInput[] | Record<string, unknown>
  handoff?: HandoffChangeInput[] | Record<string, unknown>
  refs?: (string | { ref?: string })[]
  evidenceRefs?: (string | { ref?: string })[]
  evidence?: (string | { ref?: string })[]
  taskTransition?: TaskTransitionInput
  task?: TaskTransitionInput
  transition?: TaskTransitionInput
  taskId?: string
  status?: TaskStatus
  blockedReason?: string
  headSha?: string
  diffHash?: string
  claimToken?: string
  token?: string
}

export type NormalizedHandoffChange = {
  name: string
  body: string
  mode: 'set' | 'append'
  scope?: unknown
  scopeId?: string
  taskId?: string
  worktree?: string
  projectId?: string
  expectedRevision?: number
  claimToken?: string
}

export type NormalizedCloseRequest = {
  outcome: string
  handoffChanges: NormalizedHandoffChange[]
  refs: string[]
  taskTransition: {
    taskId: string
    status: TaskStatus
    blockedReason: string | null
    headSha: string | null
    diffHash: string | null
    claimToken?: string
  } | null
}

export type SessionCloseResult = {
  operation: 'session_close'
  session: SessionRecord
  outcome: string
  closedAt: string
  idempotencyKey: string
  sessionLog: SessionLogResult
  handoff: ReturnType<HarnessStore['handoff']['get']>
  handoffChanges: {
    name: string
    mode: 'set' | 'append'
    scope?: unknown
    scopeId?: string
    revision?: number
  }[]
  refs: string[]
  task: Task | null
  taskTransition: {
    taskId: string
    status: TaskStatus
    headSha: string | null
    diffHash: string | null
  } | null
}

type SessionLogResult = {
  id: number
  date: string
  session: string
  outcome: string
  taskId: string | null
  sessionId: string | null
}

export type SessionResumeInput = {
  sessionId?: string
  budget?: number
  metadata?: unknown
  workspace?: unknown
  branch?: unknown
  head?: unknown
  worktree?: unknown
  files?: unknown
  missingFiles?: unknown
  versions?: unknown
  capabilities?: unknown
  taskRefs?: unknown
  reviewRefs?: unknown
  tasks?: unknown
  reviews?: unknown
  taskMetadata?: unknown
  reviewMetadata?: unknown
  fileMetadata?: unknown
  versionMetadata?: unknown
  capabilityMetadata?: unknown
  [key: string]: unknown
}

export type SessionResumeResult = Record<string, unknown> & {
  operation: 'session_resume'
  project: { id: string; name: string }
  session: Record<string, unknown> | null
  task: Record<string, unknown> | null
  truncated: boolean
}

export function startSession(store: HarnessStore, input: unknown): SessionDetail {
  const record = asRecord(input, 'session_start')
  if (record.claimToken === undefined && typeof record.token === 'string') {
    record.claimToken = record.token
  }
  return store.sessions.start(record as never)
}

export function checkpointSession(
  store: HarnessStore,
  input: unknown,
): SessionCheckpoint & {
  session: SessionRecord
} {
  const record = asRecord(input, 'session_checkpoint')
  if (record.sessionId === undefined) {
    throw new HarnessError('invalid', 'sessionId is required')
  }
  if (record.claimToken === undefined && typeof record.token === 'string') {
    record.claimToken = record.token
  }
  return store.sessions.checkpoint(String(record.sessionId), record as never)
}

export function getSession(store: HarnessStore, sessionId: unknown): SessionDetail {
  return store.sessions.get(String(sessionId))
}

export function listSessions(
  store: HarnessStore,
  filter: { taskId?: string; state?: SessionState | 'open'; limit?: number; cursor?: string } = {},
) {
  const page = store.sessions.listPage(filter)
  const last = page.sessions.at(-1)
  return {
    sessions: page.sessions.map((session) => compactSession(session)),
    total: page.total,
    nextCursor: page.hasMore && last !== undefined ? encodeSessionMetaCursor(last) : null,
    truncated: page.hasMore,
    hasMore: page.hasMore,
  }
}

export function closeSession(store: HarnessStore, input: SessionCloseInput): SessionCloseResult {
  const sessionId = assertSessionId(input.sessionId)
  const idempotencyKey = assertIdempotencyKey(input.idempotencyKey)
  const outcome = assertSessionOutcome(input.outcome)
  const handoffChanges = normalizeHandoffChanges(input)
  const refs = normalizeSessionRefs(input)
  const taskTransition = normalizeTaskTransition(input)
  const requestHash = closeRequestHash(sessionId, idempotencyKey, {
    outcome,
    handoffChanges,
    refs,
    taskTransition,
  })
  const run = (): SessionCloseResult => {
    const existing = store.sessions.findCloseRequest(sessionId, idempotencyKey)
    if (existing !== null) {
      if (existing.requestHash !== requestHash) {
        throw new HarnessError(
          'conflict',
          `idempotencyKey "${idempotencyKey}" was already used for session "${sessionId}" with a different payload; use the identical payload to retry or a new key`,
        )
      }
      try {
        return JSON.parse(existing.responseJson) as SessionCloseResult
      } catch {
        throw new HarnessError(
          'invalid',
          `stored idempotent close response for session "${sessionId}" is corrupt; restore a valid backup`,
        )
      }
    }
    const session = store.sessions.get(sessionId)
    if (session.state === 'closed') {
      throw new HarnessError(
        'conflict',
        `session "${sessionId}" is already closed (outcome: ${session.outcome ?? 'recorded'}); use the original idempotencyKey to replay the same close`,
      )
    }
    const resolvedTransition =
      taskTransition === null
        ? null
        : {
            ...taskTransition,
            taskId:
              taskTransition.taskId.length > 0 ? taskTransition.taskId : (session.taskId ?? ''),
          }
    if (resolvedTransition !== null && resolvedTransition.taskId.length === 0) {
      throw new HarnessError(
        'invalid',
        'taskTransition requires a taskId when the session is not attached to a task',
      )
    }
    const transitionTarget = resolvedTransition?.taskId ?? session.taskId
    const sessionClaimToken =
      input.claimToken ?? (typeof input.token === 'string' ? input.token : undefined)
    const transitionClaimToken = resolvedTransition?.claimToken
    const handoffTransitionToken =
      resolvedTransition === null
        ? undefined
        : handoffChanges.find((change) => handoffChangeTaskId(change) === resolvedTransition.taskId)
            ?.claimToken
    const sessionTokenForTask = (taskId: string): string | undefined => {
      if (taskId === session.taskId) {
        return (
          sessionClaimToken ??
          (resolvedTransition?.taskId === taskId
            ? (transitionClaimToken ?? handoffTransitionToken)
            : undefined)
        )
      }
      if (taskId === resolvedTransition?.taskId) {
        return (
          transitionClaimToken ??
          handoffTransitionToken ??
          (session.taskId === null ? sessionClaimToken : undefined)
        )
      }
      return undefined
    }
    if (session.taskId !== null) {
      store.claims.assertCanMutate(session.taskId, sessionTokenForTask(session.taskId))
    }
    if (
      resolvedTransition !== null &&
      resolvedTransition.taskId.length > 0 &&
      resolvedTransition.taskId !== session.taskId
    ) {
      store.claims.assertCanMutate(
        resolvedTransition.taskId,
        sessionTokenForTask(resolvedTransition.taskId),
      )
    }
    for (const ref of refs) assertEvidenceRef(store, ref)
    const at = store.sessions.nowIso()
    const handoffResults: {
      name: string
      mode: 'set' | 'append'
      scope?: unknown
      scopeId?: string
      revision?: number
    }[] = []
    for (const change of handoffChanges) {
      const scopeTaskId = handoffChangeTaskId(change)
      const changeClaimToken =
        change.claimToken ??
        (scopeTaskId === undefined ? undefined : sessionTokenForTask(scopeTaskId))
      const options = {
        scope: change.scope,
        scopeId: change.scopeId,
        taskId: change.taskId,
        worktree: change.worktree,
        projectId: change.projectId,
        expectedRevision: change.expectedRevision,
        claimToken: changeClaimToken,
      }
      const result =
        change.mode === 'append'
          ? store.handoff.append(change.name, change.body, options)
          : store.handoff.set(change.name, change.body, options)
      const matched = result.sections.find((section) => section.name === change.name)
      handoffResults.push({
        name: change.name,
        mode: change.mode,
        ...(change.scope === undefined ? {} : { scope: change.scope }),
        ...(change.scopeId === undefined ? {} : { scopeId: change.scopeId }),
        ...(change.taskId === undefined ? {} : { scopeId: change.taskId }),
        ...(matched === undefined ? {} : { revision: matched.revision }),
      })
    }
    const logTaskId = transitionTarget ?? session.taskId ?? undefined
    const logEntry = store.sessionLog.append({
      session: session.name,
      outcome,
      taskId: logTaskId,
      sessionId,
      date: at.slice(0, 10),
      claimToken: logTaskId === undefined ? undefined : sessionTokenForTask(logTaskId),
    }) as SessionLogResult
    let task: Task | null = null
    if (resolvedTransition !== null) {
      task = updateTask(store, {
        id: resolvedTransition.taskId,
        status: resolvedTransition.status,
        blockedReason: resolvedTransition.blockedReason ?? undefined,
        headSha: resolvedTransition.headSha ?? undefined,
        diffHash: resolvedTransition.diffHash ?? undefined,
        claimToken: sessionTokenForTask(resolvedTransition.taskId),
      })
    }
    store.sessions.insertRefs(sessionId, refs, at)
    store.sessions.markClosed(sessionId, outcome, at)
    const closed = store.sessions.find(sessionId)
    if (closed === null) {
      throw new HarnessError('not-found', `session "${sessionId}" does not exist`)
    }
    const response: SessionCloseResult = {
      operation: 'session_close',
      session: closed,
      outcome,
      closedAt: at,
      idempotencyKey,
      sessionLog: logEntry,
      handoff: store.handoff.get(closeHandoffScope(closed, resolvedTransition?.taskId ?? null)),
      handoffChanges: handoffResults,
      refs,
      task,
      taskTransition:
        task === null || resolvedTransition === null
          ? null
          : {
              taskId: task.id,
              status: task.status,
              headSha: resolvedTransition.headSha,
              diffHash: resolvedTransition.diffHash,
            },
    }
    store.sessions.insertCloseRequest({
      sessionId,
      idempotencyKey,
      requestHash,
      responseJson: JSON.stringify(response),
      createdAt: at,
    })
    return response
  }
  if (store.db.isTransaction) return run()
  return withTransaction(store.db, run)
}

function handoffChangeTaskId(change: NormalizedHandoffChange): string | undefined {
  if (change.taskId !== undefined) return change.taskId
  const rawScope = change.scope
  let kind: unknown
  let objectTaskId: string | undefined
  let objectId: string | undefined
  if (typeof rawScope === 'string') {
    kind = rawScope
  } else if (typeof rawScope === 'object' && rawScope !== null && !Array.isArray(rawScope)) {
    const record = rawScope as Record<string, unknown>
    kind = record.kind ?? record.type ?? record.scope
    if (typeof record.taskId === 'string') objectTaskId = record.taskId
    if (typeof record.scopeId === 'string') objectId = record.scopeId
    if (typeof record.id === 'string') objectId = record.id
  }
  if (kind !== 'task') return undefined
  return objectTaskId ?? change.scopeId ?? objectId
}

function closeHandoffScope(
  session: { taskId: string | null; worktree: string | null },
  transitionTaskId: string | null,
): HandoffScopeInput {
  const taskId = session.taskId ?? transitionTaskId
  if (taskId !== null) {
    return {
      scope: 'task',
      taskId,
      ...(session.worktree === null ? {} : { worktree: session.worktree }),
    }
  }
  if (session.worktree !== null) return { scope: 'worktree', worktree: session.worktree }
  return { scope: 'project' }
}

function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HarnessError('invalid', `${label} arguments must be an object`)
  }
  return value as Record<string, unknown>
}

function expandHandoffChanges(
  value: HandoffChangeInput[] | Record<string, unknown> | undefined,
  label: string,
): HandoffChangeInput[] {
  if (value === undefined) return []
  if (Array.isArray(value)) return value
  if (typeof value !== 'object' || value === null) {
    throw new HarnessError('invalid', `${label} must be an array or object map of section updates`)
  }
  return Object.entries(value).map(([name, entry]) => {
    if (typeof entry === 'string') return { name, body: entry }
    if (typeof entry === 'object' && entry !== null && !Array.isArray(entry)) {
      const record = entry as Record<string, unknown>
      return {
        name,
        body:
          typeof record.body === 'string'
            ? record.body
            : typeof record.text === 'string'
              ? record.text
              : undefined,
        mode: record.mode as 'set' | 'append' | undefined,
        scope: record.scope,
        scopeId: record.scopeId as string | undefined,
        taskId: record.taskId as string | undefined,
        worktree: record.worktree as string | undefined,
        projectId: record.projectId as string | undefined,
        expectedRevision: record.expectedRevision as number | undefined,
        claimToken: (record.claimToken ?? record.token) as string | undefined,
      }
    }
    throw new HarnessError('invalid', `${label}.${name} must be a string or section update object`)
  })
}

function normalizeHandoffChanges(input: SessionCloseInput): NormalizedHandoffChange[] {
  const raw: HandoffChangeInput[] = []
  raw.push(...expandHandoffChanges(input.handoffChanges, 'handoffChanges'))
  raw.push(...expandHandoffChanges(input.handoff, 'handoff'))
  if (raw.length > 50) {
    throw new HarnessError('invalid', `handoffChanges has ${raw.length} entries; limit 50`)
  }
  return raw.map((entry, index) => {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new HarnessError(
        'invalid',
        `handoffChanges[${index}] must be an object with name and body`,
      )
    }
    const record = entry as Record<string, unknown>
    if (typeof record.name !== 'string' || record.name.trim().length === 0) {
      throw new HarnessError('invalid', `handoffChanges[${index}].name must be a non-empty string`)
    }
    const bodyRaw = record.body ?? record.text ?? ''
    if (typeof bodyRaw !== 'string') {
      throw new HarnessError('invalid', `handoffChanges[${index}].body must be a string`)
    }
    const modeRaw = record.mode ?? 'set'
    if (modeRaw !== 'set' && modeRaw !== 'append') {
      throw new HarnessError('invalid', `handoffChanges[${index}].mode must be "set" or "append"`)
    }
    const optionalText = (value: unknown, label: string): string | undefined => {
      if (value === undefined) return undefined
      if (typeof value !== 'string' || value.trim().length === 0) {
        throw new HarnessError(
          'invalid',
          `handoffChanges[${index}].${label} must be a non-empty string`,
        )
      }
      return value
    }
    const expectedRevision = record.expectedRevision
    if (
      expectedRevision !== undefined &&
      (typeof expectedRevision !== 'number' ||
        !Number.isSafeInteger(expectedRevision) ||
        expectedRevision < 0)
    ) {
      throw new HarnessError(
        'invalid',
        `handoffChanges[${index}].expectedRevision must be a non-negative integer`,
      )
    }
    const scopeId = optionalText(record.scopeId, 'scopeId')
    const taskId = optionalText(record.taskId, 'taskId')
    const worktree = optionalText(record.worktree, 'worktree')
    const projectId = optionalText(record.projectId, 'projectId')
    const claimToken = optionalText(record.claimToken ?? record.token, 'claimToken')
    return {
      name: record.name,
      body: bodyRaw,
      mode: modeRaw,
      ...(record.scope === undefined ? {} : { scope: record.scope }),
      ...(scopeId === undefined ? {} : { scopeId }),
      ...(taskId === undefined ? {} : { taskId }),
      ...(worktree === undefined ? {} : { worktree }),
      ...(projectId === undefined ? {} : { projectId }),
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      ...(claimToken === undefined ? {} : { claimToken }),
    }
  })
}

function normalizeSessionRefs(input: SessionCloseInput): string[] {
  const raw: unknown[] = []
  for (const [label, value] of [
    ['refs', input.refs],
    ['evidenceRefs', input.evidenceRefs],
    ['evidence', input.evidence],
  ] as const) {
    if (value === undefined) continue
    if (!Array.isArray(value)) {
      throw new HarnessError('invalid', `${label} must be an array of reference strings`)
    }
    raw.push(...value)
  }
  if (raw.length > 100) {
    throw new HarnessError('invalid', `refs has ${raw.length} entries; limit 100`)
  }
  const refs: string[] = []
  for (const [index, entry] of raw.entries()) {
    const value =
      typeof entry === 'object' && entry !== null && !Array.isArray(entry)
        ? (entry as Record<string, unknown>).ref
        : entry
    if (typeof value !== 'string' || value.trim().length === 0) {
      throw new HarnessError('invalid', `refs[${index}] must be a non-empty reference string`)
    }
    const rawRef = value.trim()
    const ref = rawRef.startsWith('entity:')
      ? `entity:${rawRef.slice('entity:'.length).toLowerCase()}`
      : rawRef
    if (ref.length > 200) {
      throw new HarnessError('invalid', `refs[${index}] is ${ref.length} characters; limit 200`)
    }
    if (!refs.includes(ref)) refs.push(ref)
  }
  return refs
}

function normalizeTaskTransition(
  input: SessionCloseInput,
): NormalizedCloseRequest['taskTransition'] {
  const raw: Record<string, unknown> = {}
  for (const [label, value] of [
    ['transition', input.transition],
    ['task', input.task],
    ['taskTransition', input.taskTransition],
  ] as const) {
    if (value === undefined) continue
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      throw new HarnessError('invalid', `${label} must be an object`)
    }
    for (const [key, entry] of Object.entries(value as Record<string, unknown>)) {
      if (raw[key] !== undefined && raw[key] !== entry) {
        throw new HarnessError(
          'invalid',
          `${label}.${key} conflicts with another task transition value; pass one value`,
        )
      }
      raw[key] = entry
    }
  }
  for (const key of ['taskId', 'status', 'blockedReason', 'headSha', 'diffHash'] as const) {
    const value = input[key]
    if (value !== undefined) {
      if (raw[key] !== undefined && raw[key] !== value) {
        throw new HarnessError(
          'invalid',
          `taskTransition.${key} conflicts with top-level ${key}; pass one value`,
        )
      }
      raw[key] = value
    }
  }
  if (raw.id !== undefined && raw.taskId === undefined) raw.taskId = raw.id
  const hasAny = ['taskId', 'status', 'blockedReason', 'headSha', 'diffHash'].some(
    (key) => raw[key] !== undefined,
  )
  if (!hasAny) return null
  const taskIdRaw = raw.taskId
  let taskId: string | null = null
  if (taskIdRaw !== undefined) {
    if (typeof taskIdRaw !== 'string' || taskIdRaw.trim().length === 0) {
      throw new HarnessError('invalid', 'taskTransition.taskId must be a non-empty task id')
    }
    taskId = taskIdRaw.trim()
  }
  const statusRaw = raw.status
  if (statusRaw === undefined) {
    throw new HarnessError(
      'invalid',
      'taskTransition requires a status (todo, in-progress, blocked, done or cancelled)',
    )
  }
  if (typeof statusRaw !== 'string' || !TASK_STATUSES.includes(statusRaw as TaskStatus)) {
    throw new HarnessError(
      'invalid',
      `taskTransition.status must be one of ${TASK_STATUSES.join(', ')}`,
    )
  }
  const status = statusRaw as TaskStatus
  const blockedReason =
    raw.blockedReason === undefined ? null : assertString(raw.blockedReason, 'blockedReason', 2000)
  const headSha = raw.headSha === undefined ? null : assertString(raw.headSha, 'headSha', 200)
  const diffHash = raw.diffHash === undefined ? null : assertString(raw.diffHash, 'diffHash', 200)
  const claimTokenRaw = raw.claimToken ?? raw.token
  const claimToken =
    claimTokenRaw === undefined ? undefined : assertString(claimTokenRaw, 'claimToken', 200)
  return {
    taskId: taskId ?? '',
    status,
    blockedReason,
    headSha,
    diffHash,
    ...(claimToken === undefined ? {} : { claimToken }),
  }
}

function sortedJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(sortedJson).join(',')}]`
  const record = value as Record<string, unknown>
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${sortedJson(record[key])}`)
    .join(',')}}`
}

function closeRequestHash(
  sessionId: string,
  idempotencyKey: string,
  request: Omit<NormalizedCloseRequest, 'taskTransition'> & {
    taskTransition: NormalizedCloseRequest['taskTransition']
  },
): string {
  const normalizedTransition =
    request.taskTransition === null
      ? null
      : {
          ...request.taskTransition,
          taskId: request.taskTransition.taskId === '' ? null : request.taskTransition.taskId,
        }
  return createHash('sha256')
    .update(
      sortedJson({
        sessionId,
        idempotencyKey,
        outcome: request.outcome,
        handoffChanges: request.handoffChanges.map(({ claimToken: _claim, ...rest }) => rest),
        refs: request.refs,
        taskTransition:
          normalizedTransition === null
            ? null
            : (({ claimToken: _claim, ...rest }) => rest)(normalizedTransition),
      }),
      'utf8',
    )
    .digest('hex')
}

function assertEvidenceRef(store: HarnessStore, ref: string): void {
  if (/^D\d{1,4}$/.test(ref)) {
    if (store.db.prepare('SELECT 1 FROM decisions WHERE ref = ?').get(ref) === undefined) {
      throw new HarnessError('not-found', `decision "${ref}" does not exist`)
    }
    return
  }
  if (/^F\d{1,6}$/.test(ref)) {
    if (store.db.prepare('SELECT 1 FROM facts WHERE ref = ?').get(ref) === undefined) {
      throw new HarnessError('not-found', `fact "${ref}" does not exist`)
    }
    return
  }
  if (/^CR\d{1,4}$/.test(ref)) {
    if (store.db.prepare('SELECT 1 FROM reviews WHERE ref = ?').get(ref) === undefined) {
      throw new HarnessError('not-found', `review "${ref}" does not exist`)
    }
    return
  }
  if (/^R\d{1,9}$/.test(ref)) return
  if (/^plan:/.test(ref)) {
    const id = ref.slice('plan:'.length)
    if (store.db.prepare('SELECT 1 FROM plan_sections WHERE id = ?').get(id) === undefined) {
      throw new HarnessError('not-found', `plan section "${id}" does not exist`)
    }
    return
  }
  if (/^entity:/.test(ref)) {
    const name = ref.slice('entity:'.length).toLowerCase()
    if (store.db.prepare('SELECT 1 FROM entities WHERE name = ?').get(name) === undefined) {
      throw new HarnessError('not-found', `entity "${name}" does not exist`)
    }
    return
  }
  if (/^(T\d{1,4}|[a-z][a-z0-9-]{0,47})$/.test(ref)) {
    const row = store.db.prepare('SELECT 1 FROM tasks WHERE id = ?').get(ref)
    const tombstone = store.db.prepare('SELECT 1 FROM task_tombstones WHERE id = ?').get(ref)
    if (row === undefined && tombstone === undefined) {
      throw new HarnessError('not-found', `task "${ref}" does not exist`)
    }
    return
  }
  throw new HarnessError(
    'invalid',
    `ref "${ref}" must be an existing T<n>/slug, D<n>, F<n>, CR<n>, R<n>, plan:<id> or entity:<name> reference`,
  )
}

export function normalizeResumeDriftInput(input: SessionResumeInput): unknown {
  const merged: Record<string, unknown> = {}
  if (input.metadata !== undefined) {
    if (
      typeof input.metadata !== 'object' ||
      input.metadata === null ||
      Array.isArray(input.metadata)
    ) {
      throw new HarnessError('invalid', 'metadata must be an object')
    }
    Object.assign(merged, input.metadata as Record<string, unknown>)
  }
  for (const key of [
    'workspace',
    'branch',
    'head',
    'worktree',
    'files',
    'missingFiles',
    'versions',
    'capabilities',
    'taskRefs',
    'reviewRefs',
    'tasks',
    'reviews',
    'taskMetadata',
    'reviewMetadata',
    'fileMetadata',
    'versionMetadata',
    'capabilityMetadata',
    'current',
    'restart',
    'restartExpected',
    'expectedRestart',
    'restartAdvice',
    'restart_advice',
    'handoffRestart',
  ] as const) {
    if (input[key] !== undefined) merged[key] = input[key]
  }
  return merged
}

type ResumeRef = {
  kind: string
  ref: string
  title: string
  reason: string
  detail: string
}

export function resumeSession(
  store: HarnessStore,
  input: SessionResumeInput = {},
): SessionResumeResult {
  const budget = input.budget ?? RESUME_DEFAULT_BUDGET_BYTES
  if (
    !Number.isInteger(budget) ||
    budget < RESUME_MIN_BUDGET_BYTES ||
    budget > RESUME_MAX_BUDGET_BYTES
  ) {
    throw new HarnessError(
      'invalid',
      `budget must be an integer ${RESUME_MIN_BUDGET_BYTES}-${RESUME_MAX_BUDGET_BYTES} UTF-8 bytes`,
    )
  }
  const requestedSessionId = input.sessionId === undefined ? null : assertSessionId(input.sessionId)
  let selectedDetail: SessionDetail | null = null
  let selectionSource:
    | 'session'
    | 'active-task'
    | 'interrupted-session'
    | 'latest-closed-session'
    | 'none' = 'none'
  let selectedTaskId: string | null = null
  const inProgress = store.tasks.list('in-progress')
  if (requestedSessionId !== null) {
    selectedDetail = store.sessions.get(requestedSessionId)
    selectionSource = 'session'
    selectedTaskId = selectedDetail.taskId
  } else {
    const firstActive = inProgress[0]
    if (firstActive !== undefined) {
      selectedTaskId = firstActive.id
      selectionSource = 'active-task'
      const sessions = store.sessions.findByTask(firstActive.id)
      const open =
        sessions.find((session) => session.state === 'active') ??
        sessions.find((session) => session.state === 'interrupted')
      if (open !== undefined) selectedDetail = store.sessions.get(open.id)
    } else {
      const sessions = store.sessions.listAll()
      const open =
        sessions.find((session) => session.state === 'active') ??
        sessions.find((session) => session.state === 'interrupted')
      if (open !== undefined) {
        selectedDetail = store.sessions.get(open.id)
        selectedTaskId = open.taskId
        selectionSource = 'interrupted-session'
      } else if (sessions.length > 0) {
        const closed = sessions[0]
        if (closed !== undefined) {
          selectedDetail = store.sessions.get(closed.id)
          selectedTaskId = closed.taskId
          selectionSource = 'latest-closed-session'
        }
      }
    }
  }
  let selectedTask: Task | null = null
  if (selectedTaskId !== null) {
    try {
      selectedTask = store.tasks.get(selectedTaskId)
    } catch {
      selectedTask = null
    }
  }
  const project = getProjectIdentity(store.db)
  const handoffScope: HandoffScopeInput =
    selectedTask !== null
      ? {
          scope: 'task',
          taskId: selectedTask.id,
          ...(selectedDetail?.worktree === null || selectedDetail?.worktree === undefined
            ? {}
            : { worktree: selectedDetail.worktree }),
        }
      : selectedDetail?.worktree !== null && selectedDetail?.worktree !== undefined
        ? { scope: 'worktree', worktree: selectedDetail.worktree }
        : { scope: 'project' }
  const allSessions = store.sessions.listAll()
  const otherSessions = allSessions
    .filter((session) => session.id !== selectedDetail?.id && session.state !== 'closed')
    .slice(0, 8)
    .map((session) => compactSession(session, false, true))
  const otherTasks = inProgress
    .filter((task) => task.id !== selectedTask?.id)
    .slice(0, 8)
    .map((task) => ({
      id: task.id,
      title: task.title,
      status: task.status,
      ...(task.blockedReason === null ? {} : { blockedReason: task.blockedReason }),
      detail: `task_get ${task.id}`,
    }))
  const nextRaw = store.tasks.next({ readyLimit: 5, unmetLimit: 5 })
  const blockedTasks = store.tasks.list('blocked').slice(0, 5)
  const blockers = blockedTasks.map((task) => ({
    taskId: task.id,
    title: task.title,
    blockedReason: task.blockedReason,
    detail: `task_get ${task.id}`,
  }))
  if (
    selectedTask !== null &&
    selectedTask.status === 'blocked' &&
    !blockers.some((entry) => entry.taskId === selectedTask?.id)
  ) {
    blockers.unshift({
      taskId: selectedTask.id,
      title: selectedTask.title,
      blockedReason: selectedTask.blockedReason,
      detail: `task_get ${selectedTask.id}`,
    })
  }
  const readiness =
    selectedTask === null ? null : safeCall(() => store.readiness.assess(selectedTask.id))
  const reviewSummary = selectedTask === null ? null : store.reviews.summaryForTask(selectedTask.id)
  const reviewDetail =
    reviewSummary === null ? null : safeCall(() => store.reviews.detail(reviewSummary.ref))
  const relevantRefs =
    selectedTask === null && selectedDetail === null
      ? []
      : collectRelevantRefs(store, selectedTask, selectedDetail)
  const remainingChecks = buildRemainingChecks(
    readiness?.record?.commands ?? [],
    reviewDetail,
    reviewSummary,
  )
  const attention = buildAttention(store, {
    ...(selectedTask === null ? {} : { taskId: selectedTask.id }),
    limit: 8,
  })
  const attentionAddsDetail =
    attention.counts.expiredClaims +
      attention.counts.knowledgeConflicts +
      attention.counts.staleHandoffs >
    0
  const data = {
    operation: 'session_resume',
    readOnly: true,
    generatedAt: store.sessions.nowIso(),
    project: { id: project.id, name: project.name },
    versions: { server: SERVER_VERSION, schema: currentSchemaVersion() },
    gates: { review: store.reviewGate, readiness: store.readinessGate },
    selection: {
      source: selectionSource,
      sessionId: selectedDetail?.id ?? null,
      taskId: selectedTask?.id ?? selectedTaskId ?? null,
      priority: requestedSessionId !== null ? 'caller-session' : 'active-task',
    },
    boardState: boardStateFor(store, selectedDetail, inProgress, blockedTasks.length > 0),
    session: selectedDetail === null ? null : compactSession(selectedDetail, true),
    task:
      selectedTask === null
        ? null
        : (() => {
            const detail = safeCall(() => store.tasks.detail(selectedTask.id))
            return {
              id: selectedTask.id,
              title: selectedTask.title,
              status: selectedTask.status,
              ...(selectedTask.blockedReason === null
                ? {}
                : { blockedReason: selectedTask.blockedReason }),
              ...(selectedTask.archivedAt === null ? {} : { archivedAt: selectedTask.archivedAt }),
              ...(detail !== null && detail.dependsOn.length > 0
                ? { dependsOn: detail.dependsOn }
                : {}),
              ...(detail !== null && detail.dependents.length > 0
                ? { dependents: detail.dependents }
                : {}),
              detail: `task_get ${selectedTask.id}`,
            }
          })(),
    handoff: summarizeHandoff(store, handoffScope),
    next: {
      next:
        nextRaw.next === null
          ? null
          : {
              id: nextRaw.next.id,
              title: nextRaw.next.title,
              status: nextRaw.next.status,
              detail: `task_get ${nextRaw.next.id}`,
            },
      ready: nextRaw.ready.slice(0, 5).map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        detail: `task_get ${task.id}`,
      })),
      readyTotal: nextRaw.readyTotal ?? nextRaw.ready.length,
      blockedOn:
        nextRaw.blockedOn === null
          ? null
          : {
              task: {
                id: nextRaw.blockedOn.task.id,
                title: nextRaw.blockedOn.task.title,
                status: nextRaw.blockedOn.task.status,
              },
              unmet: nextRaw.blockedOn.unmet.slice(0, 5),
            },
      truncated: nextRaw.truncated === true,
      detail: 'task_next',
    },
    blockers,
    otherActive: { sessions: otherSessions, tasks: otherTasks },
    recentChanges: {
      sessionLog: store.sessionLog.list({ limit: 5 }).map((entry) => ({
        id: entry.id,
        date: entry.date,
        session: entry.session,
        sessionId: entry.sessionId,
        taskId: entry.taskId,
        outcome: entry.outcome,
      })),
      checkpoints:
        selectedDetail === null
          ? []
          : selectedDetail.checkpoints.slice(-5).map((checkpoint) => ({
              id: checkpoint.id,
              progress: checkpoint.progress,
              createdAt: checkpoint.createdAt,
            })),
      decisions: store.decisions.list({ limit: 5, includeSuperseded: false }).map((decision) => ({
        ref: decision.ref,
        title: decision.title,
        detail: `decision_get ${decision.ref}`,
      })),
    },
    relevantRefs: relevantRefs.slice(0, 12),
    ...(attentionAddsDetail ? { attention } : {}),
    obligations: {
      readiness:
        readiness === null || selectedTask === null
          ? null
          : {
              canStart: readiness.canStart,
              blockers: readiness.blockers,
              latest:
                readiness.record === null
                  ? null
                  : {
                      revision: readiness.record.revision,
                      goal: readiness.record.goal,
                      commands: readiness.record.commands,
                    },
              detail: `readiness_get ${selectedTask.id}`,
            },
      review:
        selectedTask === null
          ? null
          : {
              summary:
                reviewSummary === null
                  ? null
                  : {
                      ref: reviewSummary.ref,
                      phase: reviewSummary.phase,
                      verdict: reviewSummary.verdict,
                      openFindings: reviewSummary.openFindings,
                      canComplete: reviewSummary.canComplete,
                    },
              canComplete: reviewDetail?.gate.canComplete ?? false,
              blockers: reviewDetail?.gate.blockers.slice(0, 8) ?? [],
              detail: reviewSummary === null ? null : `review_get ${reviewSummary.ref}`,
            },
      checks: remainingChecks,
    },
    drift: null as DriftReport | null,
    handles: {
      overview: 'overview',
      handoff: 'handoff_get',
      task: selectedTask === null ? null : `task_get ${selectedTask.id}`,
      session: selectedDetail === null ? null : `session_get ${selectedDetail.id}`,
      next: 'task_next',
      log: 'session_log_list',
    },
    truncated: false,
  }
  const reviewedFiles = collectReviewedFiles(store, selectedTask)
  const drift = detectDrift(normalizeResumeDriftInput(input), {
    session: selectedDetail,
    handoff: store.handoff.get(handoffScope),
    reviewedFiles,
    reviewRefs:
      selectedTask === null
        ? undefined
        : store.reviews.reviewsForTask(selectedTask.id).map((review) => review.ref),
    lookupTask: (id) => {
      const row = store.db.prepare('SELECT status, archived_at FROM tasks WHERE id = ?').get(id) as
        | { status: string; archived_at: string | null }
        | undefined
      return row === undefined ? null : { status: row.status, archived: row.archived_at !== null }
    },
    lookupReview: (ref) => {
      const row = store.db
        .prepare('SELECT task_id, phase, revoked_at, head_sha FROM reviews WHERE ref = ?')
        .get(ref) as
        | { task_id: string; phase: string; revoked_at: string | null; head_sha: string | null }
        | undefined
      return row === undefined
        ? null
        : {
            taskId: row.task_id,
            phase: row.phase,
            revoked: row.revoked_at !== null,
            headSha: row.head_sha,
          }
    },
    lookupReviewsForTask: (taskId) =>
      (
        store.db
          .prepare('SELECT ref FROM reviews WHERE task_id = ? ORDER BY id')
          .all(taskId) as unknown as { ref: string }[]
      ).map((row) => row.ref),
  })
  data.drift = drift
  const bounded = enforceBudget(data, budget, {
    arrays: [
      ['recentChanges', 'decisions'],
      ['recentChanges', 'sessionLog'],
      ['recentChanges', 'checkpoints'],
      ['relevantRefs'],
      ['attention', 'items'],
      ['obligations', 'review', 'blockers'],
      ['obligations', 'readiness', 'blockers'],
      ['obligations', 'checks'],
      ['otherActive', 'sessions'],
      ['otherActive', 'tasks'],
      ['handoff', 'sections'],
      ['blockers'],
      ['next', 'ready'],
      ['next', 'blockedOn', 'unmet'],
      ['drift', 'items'],
      ['drift', 'unknown'],
      ['session', 'metadata', 'capabilities'],
      ['session', 'metadata', 'files'],
    ],
    dropPaths: [
      ['otherActive'],
      ['recentChanges'],
      ['relevantRefs'],
      ['obligations'],
      ['attention'],
      ['drift'],
      ['handoff'],
      ['next'],
      ['blockers'],
      ['session', 'metadata'],
      ['session', 'name'],
      ['session', 'stateReason'],
      ['session', 'interruptedAt'],
      ['session', 'outcome'],
      ['session', 'closedAt'],
      ['session', 'checkpointedAt'],
      ['session', 'startedAt'],
      ['session', 'workspace'],
      ['session', 'branch'],
      ['session', 'head'],
      ['session', 'worktree'],
      ['session', 'detail'],
      ['session', 'taskId'],
      ['task', 'title'],
      ['task', 'blockedReason'],
      ['task', 'archivedAt'],
      ['task', 'dependsOn'],
      ['task', 'dependents'],
      ['task', 'detail'],
      ['handles', 'log'],
      ['handles', 'next'],
      ['handles', 'task'],
      ['versions'],
      ['gates'],
      ['generatedAt'],
      ['readOnly'],
      ['selection', 'priority'],
      ['project', 'name'],
      ['handles', 'session'],
      ['selection', 'sessionId'],
      ['handles', 'handoff'],
      ['selection', 'taskId'],
    ],
    allowStringTrim: true,
  })
  if (jsonByteLength(bounded) > budget) {
    return minimalResumePayload(bounded as Record<string, unknown>, budget)
  }
  return bounded as SessionResumeResult
}

function minimalResumePayload(
  source: Record<string, unknown>,
  budget: number,
): SessionResumeResult {
  const project = source.project as Record<string, unknown> | undefined
  const selection = source.selection as Record<string, unknown> | undefined
  const session = source.session as Record<string, unknown> | null | undefined
  const task = source.task as Record<string, unknown> | null | undefined
  const handles = source.handles as Record<string, unknown> | undefined
  const minimal: Record<string, unknown> = {
    operation: source.operation ?? 'session_resume',
    project: typeof project?.id === 'string' ? { id: project.id } : {},
    selection: typeof selection?.source === 'string' ? { source: selection.source } : {},
    boardState: typeof source.boardState === 'string' ? source.boardState : 'unknown',
    session:
      session === null || session === undefined
        ? null
        : {
            ...(typeof session.id === 'string' ? { id: session.id } : {}),
            ...(typeof session.state === 'string' ? { state: session.state } : {}),
          },
    task:
      task === null || task === undefined
        ? null
        : {
            ...(typeof task.id === 'string' ? { id: task.id } : {}),
            ...(typeof task.status === 'string' ? { status: task.status } : {}),
          },
    handles: {
      overview: typeof handles?.overview === 'string' ? handles.overview : 'overview',
    },
    truncated: true,
  }
  const drops: (() => void)[] = [
    () => {
      const taskRecord = minimal.task as Record<string, unknown> | null
      if (taskRecord !== null && typeof taskRecord?.status === 'string') delete taskRecord.status
    },
    () => {
      delete minimal.boardState
    },
    () => {
      delete minimal.selection
    },
    () => {
      delete minimal.handles
    },
    () => {
      delete minimal.project
    },
    () => {
      delete minimal.task
    },
    () => {
      const sessionRecord = minimal.session as Record<string, unknown> | null
      if (sessionRecord !== null && typeof sessionRecord?.state === 'string') {
        delete sessionRecord.state
      }
    },
  ]
  for (const drop of drops) {
    if (jsonByteLength(minimal) <= budget) break
    drop()
  }
  return minimal as SessionResumeResult
}

function safeCall<T>(run: () => T): T | null {
  try {
    return run()
  } catch {
    return null
  }
}

function compactSession(
  session: SessionRecord,
  detailed = false,
  slim = false,
): Record<string, unknown> {
  const metadata = summarizeMetadata(session.metadata)
  const base: Record<string, unknown> = slim
    ? {
        id: session.id,
        taskId: session.taskId,
        state: session.state,
        branch: session.branch,
        head: session.head,
        worktree: session.worktree,
        ...(session.checkpointedAt === null ? {} : { checkpointedAt: session.checkpointedAt }),
        detail: `session_get ${session.id}`,
      }
    : {
        id: session.id,
        name: session.name,
        taskId: session.taskId,
        state: session.state,
        ...(session.stateReason === null ? {} : { stateReason: session.stateReason }),
        ...(session.interruptedAt === null ? {} : { interruptedAt: session.interruptedAt }),
        workspace: session.workspace,
        branch: session.branch,
        head: session.head,
        worktree: session.worktree,
        startedAt: session.startedAt,
        ...(session.checkpointedAt === null ? {} : { checkpointedAt: session.checkpointedAt }),
        ...(session.closedAt === null ? {} : { closedAt: session.closedAt }),
        ...(session.outcome === null ? {} : { outcome: session.outcome }),
        ...(Object.keys(metadata).length === 0 ? {} : { metadata }),
        detail: `session_get ${session.id}`,
      }
  void detailed
  return base
}

const RESUMED_METADATA_VERSIONS = 5
const RESUMED_METADATA_CAPABILITIES = 5
const RESUMED_METADATA_FILES = 5
const RESUMED_METADATA_VALUE_CHARS = 80
const RESUMED_METADATA_PATH_CHARS = 120

function clipSummary(value: string, maxChars: number): string {
  return previewText(value, maxChars).text
}

function summarizeMetadata(metadata: SessionDetail['metadata']): Record<string, unknown> {
  const result: Record<string, unknown> = {}
  if (metadata.versions !== undefined) {
    const entries = Object.entries(metadata.versions).slice(0, RESUMED_METADATA_VERSIONS)
    result.versions = Object.fromEntries(
      entries.map(([name, value]) => [
        clipSummary(name, 40),
        clipSummary(value, RESUMED_METADATA_VALUE_CHARS),
      ]),
    )
    if (Object.keys(metadata.versions).length > entries.length) result.versionsTruncated = true
  }
  if (metadata.capabilities !== undefined) {
    result.capabilities = metadata.capabilities
      .slice(0, RESUMED_METADATA_CAPABILITIES)
      .map((capability) => clipSummary(capability, RESUMED_METADATA_VALUE_CHARS))
    if (metadata.capabilities.length > RESUMED_METADATA_CAPABILITIES) {
      result.capabilitiesTruncated = true
    }
  }
  if (metadata.files !== undefined) {
    result.files = metadata.files.slice(0, RESUMED_METADATA_FILES).map((file) => ({
      path: clipSummary(file.path, RESUMED_METADATA_PATH_CHARS),
      exists: file.exists,
    }))
    if (metadata.files.length > RESUMED_METADATA_FILES) result.filesTruncated = true
  }
  return result
}

function summarizeHandoff(
  store: HarnessStore,
  scope: HandoffScopeInput = {},
): Record<string, unknown> {
  const preview = store.handoff.preview(160, scope)
  return {
    sections: preview.sections.map((section) => ({
      name: section.name,
      body: section.body,
      updatedAt: section.updatedAt,
      scope: section.scope,
      scopeId: section.scopeId,
      revision: section.revision,
    })),
    updatedAt: preview.updatedAt,
    ...(preview.scope === undefined ? {} : { scope: preview.scope }),
    truncated: preview.truncated,
    detail: 'handoff_get',
  }
}

function boardStateFor(
  store: HarnessStore,
  selectedSession: SessionDetail | null,
  inProgress: readonly Task[],
  hasBlocked: boolean,
): string {
  const counts = store.tasks.statusCounts()
  const total = Object.values(counts).reduce((sum, count) => sum + count, 0)
  if (total === 0) return 'empty'
  if (counts.done + counts.cancelled === total) return 'completed'
  if (selectedSession?.state === 'interrupted') return 'interrupted'
  if (inProgress.length > 0) return 'active'
  if (hasBlocked || counts.blocked > 0) return 'blocked'
  if (counts.todo > 0) return 'ready'
  return 'idle'
}

function collectReviewedFiles(store: HarnessStore, task: Task | null): string[] | undefined {
  if (task === null) return undefined
  const reviews = store.reviews.reviewsForTask(task.id)
  if (reviews.length === 0) return undefined
  const latest = reviews.at(-1)
  if (latest === undefined) return undefined
  return latest.changedPaths.slice(0, 50)
}

function collectRelevantRefs(
  store: HarnessStore,
  task: Task | null,
  session: SessionDetail | null,
): ResumeRef[] {
  const refs = new Map<string, ResumeRef>()
  const add = (entry: ResumeRef): void => {
    if (refs.size >= 40) return
    const key = `${entry.kind}:${entry.ref}`
    if (!refs.has(key)) refs.set(key, entry)
  }
  const addRef = (rawRef: string, reason: string): void => {
    if (/^F\d{1,6}$/.test(rawRef) && safeCall(() => store.facts.isCurrent(rawRef)) !== true) {
      return
    }
    if (/^D\d{1,4}$/.test(rawRef) && safeCall(() => store.decisions.isCurrent(rawRef)) !== true) {
      return
    }
    const resolved = resolveRef(store, rawRef)
    if (resolved !== null) add({ ...resolved, reason })
  }
  if (session !== null) {
    for (const entry of session.refs) addRef(entry.ref, 'session-ref')
  }
  if (task !== null) {
    const readiness = safeCall(() => store.readiness.latest(task.id))
    for (const serve of readiness?.serves ?? []) {
      if (serve.startsWith('R')) continue
      addRef(serve, 'readiness-serves')
    }
    for (const decision of store.decisions.list({
      taskId: task.id,
      includeSuperseded: false,
      limit: 10,
    })) {
      add({
        kind: 'decision',
        ref: decision.ref,
        title: decision.title,
        reason: 'task-link',
        detail: `decision_get ${decision.ref}`,
      })
    }
    for (const fact of store.facts.list({ taskId: task.id, limit: 10 })) {
      add({
        kind: 'fact',
        ref: fact.ref,
        title: fact.title,
        reason: 'task-link',
        detail: `fact_get ${fact.ref}`,
      })
    }
    const links = store.db
      .prepare(
        `SELECT src_kind, src_id, dst_kind, dst_id FROM links
         WHERE (src_kind = 'task' AND src_id = ?) OR (dst_kind = 'task' AND dst_id = ?)
         ORDER BY src_kind, src_id, rel, dst_kind, dst_id LIMIT 20`,
      )
      .all(task.id, task.id) as unknown as {
      src_kind: string
      src_id: string
      dst_kind: string
      dst_id: string
    }[]
    for (const link of links) {
      const other =
        link.src_kind === 'task' && link.src_id === task.id
          ? nodeRef(link.dst_kind, link.dst_id)
          : nodeRef(link.src_kind, link.src_id)
      addRef(other, 'direct-link')
      if (other.startsWith('entity:')) {
        const names = safeCall(() => store.graph.aliasGroup(other.slice('entity:'.length))) ?? []
        for (const name of names) {
          const entityRef = `entity:${name}`
          if (entityRef !== other) addRef(entityRef, 'alias-link')
          const facts = store.db
            .prepare(
              `SELECT ref FROM (
                 SELECT src_id AS ref FROM links
                 WHERE src_kind = 'fact' AND dst_kind = 'entity' AND dst_id = ?
                 UNION
                 SELECT dst_id AS ref FROM links
                 WHERE dst_kind = 'fact' AND src_kind = 'entity' AND src_id = ?
               ) ORDER BY ref LIMIT 10`,
            )
            .all(name, name) as unknown as { ref: string }[]
          for (const fact of facts) {
            if (safeCall(() => store.facts.isCurrent(fact.ref)) === true) {
              addRef(fact.ref, 'alias-link')
            }
          }
        }
      }
    }
  }
  return [...refs.values()]
}

function nodeRef(kind: string, id: string): string {
  if (kind === 'fact') return id
  if (kind === 'decision') return id
  if (kind === 'task') return id
  if (kind === 'plan') return `plan:${id}`
  if (kind === 'entity') return `entity:${id}`
  return `${kind}:${id}`
}

function resolveRef(store: HarnessStore, raw: string): Omit<ResumeRef, 'reason'> | null {
  if (/^D\d{1,4}$/.test(raw)) {
    const found = safeCall(() => store.decisions.get(raw))
    return found === null
      ? null
      : {
          kind: 'decision',
          ref: raw,
          title: found.title,
          detail: `decision_get ${raw}`,
        }
  }
  if (/^F\d{1,6}$/.test(raw)) {
    const found = safeCall(() => store.facts.get(raw))
    return found === null
      ? null
      : {
          kind: 'fact',
          ref: raw,
          title: found.title,
          detail: `fact_get ${raw}`,
        }
  }
  if (/^CR\d{1,4}$/.test(raw)) {
    const found = safeCall(() => store.reviews.get(raw))
    return found === null
      ? null
      : {
          kind: 'review',
          ref: raw,
          title: `review ${raw} (${found.phase})`,
          detail: `review_get ${raw}`,
        }
  }
  if (/^T\d{1,4}$/.test(raw) || /^[a-z][a-z0-9-]{0,47}$/.test(raw)) {
    const found = safeCall(() => store.tasks.get(raw))
    return found === null
      ? null
      : {
          kind: 'task',
          ref: raw,
          title: found.title,
          detail: `task_get ${raw}`,
        }
  }
  if (raw.startsWith('plan:')) {
    const id = raw.slice('plan:'.length)
    const found = safeCall(() => store.plan.get(id))
    return found === null
      ? null
      : {
          kind: 'plan',
          ref: raw,
          title: found.title,
          detail: `plan_get ${id}`,
        }
  }
  if (raw.startsWith('entity:')) {
    const name = raw.slice('entity:'.length).toLowerCase()
    const row = store.db.prepare('SELECT kind FROM entities WHERE name = ?').get(name) as
      | { kind: string }
      | undefined
    return row === undefined
      ? null
      : {
          kind: 'entity',
          ref: raw,
          title: `${name} (${row.kind})`,
          detail: `fact_neighbourhood ${raw}`,
        }
  }
  return null
}

function normalizeCommand(command: string): string {
  return command.trim().toLowerCase().replace(/\s+/g, ' ')
}

function buildRemainingChecks(
  commands: readonly string[],
  reviewDetail: ReturnType<HarnessStore['reviews']['detail']> | null,
  summary: ReturnType<HarnessStore['reviews']['summaryForTask']>,
): {
  command: string
  status: 'pass' | 'failed' | 'missing' | 'stale'
  checkId: number | null
  exitCode: number | null
  detail: string | null
}[] {
  if (commands.length === 0) return []
  const checks = reviewDetail?.checks ?? []
  const review = reviewDetail?.review ?? null
  return commands.map((command) => {
    const normalized = normalizeCommand(command)
    const matching = checks.filter(
      (check) =>
        normalizeCommand(check.command) === normalized ||
        normalizeCommand(check.name) === normalized,
    )
    const latest = matching.at(-1)
    if (latest === undefined) {
      return {
        command,
        status: 'missing' as const,
        checkId: null,
        exitCode: null,
        detail: summary === null ? null : `review_get ${summary.ref}`,
      }
    }
    if (latest.exitCode !== 0) {
      return {
        command,
        status: 'failed' as const,
        checkId: latest.id,
        exitCode: latest.exitCode,
        detail: summary === null ? null : `review_get ${summary.ref}`,
      }
    }
    const headMismatch =
      review !== null &&
      latest.headSha !== null &&
      review.headSha !== null &&
      latest.headSha !== review.headSha
    const diffMismatch =
      review !== null &&
      latest.diffHash !== null &&
      review.diffHash !== null &&
      latest.diffHash !== review.diffHash
    const roundStale = review !== null && latest.round < review.round
    if (headMismatch || diffMismatch || roundStale) {
      return {
        command,
        status: 'stale' as const,
        checkId: latest.id,
        exitCode: latest.exitCode,
        detail: summary === null ? null : `review_get ${summary.ref}`,
      }
    }
    return {
      command,
      status: 'pass' as const,
      checkId: latest.id,
      exitCode: latest.exitCode,
      detail: summary === null ? null : `review_get ${summary.ref}`,
    }
  })
}
