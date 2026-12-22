import { HarnessError } from '../errors.js'
import type { Handoff } from './handoff.js'
import {
  assertSafeRelativePath,
  assertSafeSessionLabel,
  MAX_SESSION_CAPABILITIES,
  MAX_SESSION_VERSIONS,
  normalizeSessionMetadata,
  type SessionDetail,
  type SessionFileMeta,
  type SessionMetadata,
} from './sessions.js'

export type DriftTaskMeta = {
  id: string
  status: string | null
  archived: boolean | null
}

export type DriftReviewMeta = {
  ref: string
  phase: string | null
  status: string | null
  taskId: string | null
  headSha: string | null
  revoked: boolean | null
}

export type DriftRestartLabels = {
  workspace?: string
  branch?: string
  head?: string
  worktree?: string
}

export type NormalizedDriftMetadata = {
  workspace?: string
  branch?: string
  head?: string
  worktree?: string
  files?: SessionFileMeta[]
  missingFiles?: string[]
  versions?: Record<string, string>
  capabilities?: string[]
  tasks?: DriftTaskMeta[]
  reviews?: DriftReviewMeta[]
  restartExpected?: DriftRestartLabels
  restartAdvice?: DriftRestartLabels
}

export type DriftItem = {
  code: string
  field: string
  severity: 'warn'
  message: string
  expected?: string | null
  actual?: string | null
  section?: string
  ref?: string
  path?: string
}

export type LabelDriftCheck = {
  status: 'ok' | 'drift' | 'unknown'
  recorded?: string | null
  supplied?: string | null
}

export type FileDriftCheck = {
  status: 'ok' | 'drift' | 'unknown'
  missing?: string[]
  unknown?: string[]
  recorded?: string[]
  supplied?: string[] | null
}

export type VersionDriftCheck = {
  status: 'ok' | 'drift' | 'unknown'
  changed?: { name: string; recorded: string; supplied: string }[]
  unknown?: string[]
}

export type CapabilityDriftCheck = {
  status: 'ok' | 'drift' | 'unknown'
  added?: string[]
  removed?: string[]
}

export type RefDriftCheck = {
  status: 'ok' | 'drift' | 'unknown'
  referenced?: string[]
  stale?: string[]
}

export type AdviceDriftCheck = {
  status: 'ok' | 'drift' | 'unknown'
  outdated?: {
    section: string
    field: string
    advice: string
    current: string
  }[]
}

export type DriftSubject = {
  sessionId: string | null
  state: string | null
  fallbackClosed: boolean
}

export type DriftReport = {
  operation: 'session_drift'
  readOnly: true
  status: 'ok' | 'drift' | 'unknown'
  hasDrift: boolean
  items: DriftItem[]
  unknown: string[]
  counts: { drift: number; unknown: number }
  subject?: DriftSubject
  fallbackClosed?: boolean
  checks: {
    workspace: LabelDriftCheck
    branch: LabelDriftCheck
    head: LabelDriftCheck
    worktree: LabelDriftCheck
    files: FileDriftCheck
    versions: VersionDriftCheck
    capabilities: CapabilityDriftCheck
    taskRefs: RefDriftCheck
    reviewRefs: RefDriftCheck
    restartAdvice: AdviceDriftCheck
  }
}

export type DriftTaskLookup = {
  status: string
  archived: boolean
}

export type DriftReviewLookup = {
  taskId: string
  phase: string
  revoked: boolean
  headSha: string | null
}

export type DriftContext = {
  session?: SessionDetail | SessionMetadataCarrier | null
  handoff?: Handoff | null
  reviewedFiles?: readonly string[]
  reviewRefs?: readonly string[]
  lookupTask?: (id: string) => DriftTaskLookup | null
  lookupReview?: (ref: string) => DriftReviewLookup | null
  lookupReviewsForTask?: (taskId: string) => string[]
  subject?: DriftSubject
}

export type SessionMetadataCarrier = {
  id: string
  taskId: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  state: string
  metadata: SessionMetadata
  refs?: readonly { ref: string }[]
  checkpoints?: readonly { progress: string }[]
}

function pick<T>(record: Record<string, unknown>, keys: readonly string[]): T | undefined {
  for (const key of keys) {
    if (record[key] !== undefined) return record[key] as T
  }
  return undefined
}

function parseTasks(value: unknown): DriftTaskMeta[] {
  if (!Array.isArray(value)) {
    throw new HarnessError('invalid', 'metadata.tasks must be an array of task metadata entries')
  }
  const tasks: DriftTaskMeta[] = []
  for (const [index, raw] of value.entries()) {
    if (typeof raw === 'string') {
      const id = assertSafeSessionLabel(raw, `metadata.tasks[${index}]`, 64)
      tasks.push({ id, status: null, archived: null })
      continue
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new HarnessError(
        'invalid',
        `metadata.tasks[${index}] must be a task id string or metadata object`,
      )
    }
    const record = raw as Record<string, unknown>
    const rawId = pick<unknown>(record, ['id', 'taskId', 'task_id'])
    if (typeof rawId !== 'string') {
      throw new HarnessError('invalid', `metadata.tasks[${index}].id must be a string`)
    }
    const id = assertSafeSessionLabel(rawId, `metadata.tasks[${index}].id`, 64)
    const rawStatus = pick<unknown>(record, ['status', 'state'])
    const status =
      rawStatus === undefined || rawStatus === null
        ? null
        : assertSafeSessionLabel(rawStatus, `metadata.tasks[${index}].status`, 40).toLowerCase()
    const rawArchived = pick<unknown>(record, ['archived', 'isArchived'])
    if (rawArchived !== undefined && rawArchived !== null && typeof rawArchived !== 'boolean') {
      throw new HarnessError('invalid', `metadata.tasks[${index}].archived must be a boolean`)
    }
    tasks.push({ id, status, archived: (rawArchived as boolean | null | undefined) ?? null })
  }
  return tasks
}

function parseReviews(value: unknown): DriftReviewMeta[] {
  if (!Array.isArray(value)) {
    throw new HarnessError(
      'invalid',
      'metadata.reviews must be an array of review metadata entries',
    )
  }
  const reviews: DriftReviewMeta[] = []
  for (const [index, raw] of value.entries()) {
    if (typeof raw === 'string') {
      const ref = assertSafeSessionLabel(raw, `metadata.reviews[${index}]`, 64)
      reviews.push({
        ref,
        phase: null,
        status: null,
        taskId: null,
        headSha: null,
        revoked: null,
      })
      continue
    }
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
      throw new HarnessError(
        'invalid',
        `metadata.reviews[${index}] must be a review ref string or metadata object`,
      )
    }
    const record = raw as Record<string, unknown>
    const rawRef = pick<unknown>(record, ['ref', 'reviewRef', 'review_ref'])
    if (typeof rawRef !== 'string') {
      throw new HarnessError('invalid', `metadata.reviews[${index}].ref must be a string`)
    }
    const ref = assertSafeSessionLabel(rawRef, `metadata.reviews[${index}].ref`, 64)
    const rawPhase = pick<unknown>(record, ['phase'])
    const rawStatus = pick<unknown>(record, ['status'])
    const rawTaskId = pick<unknown>(record, ['taskId', 'task_id'])
    const rawHeadSha = pick<unknown>(record, ['headSha', 'head_sha', 'head'])
    const rawRevoked = pick<unknown>(record, ['revoked', 'isRevoked', 'is_revoked'])
    if (rawRevoked !== undefined && rawRevoked !== null && typeof rawRevoked !== 'boolean') {
      throw new HarnessError('invalid', `metadata.reviews[${index}].revoked must be a boolean`)
    }
    reviews.push({
      ref,
      revoked: (rawRevoked as boolean | null | undefined) ?? null,
      phase:
        rawPhase === undefined || rawPhase === null
          ? null
          : assertSafeSessionLabel(rawPhase, `metadata.reviews[${index}].phase`, 40).toLowerCase(),
      status:
        rawStatus === undefined || rawStatus === null
          ? null
          : assertSafeSessionLabel(
              rawStatus,
              `metadata.reviews[${index}].status`,
              40,
            ).toLowerCase(),
      taskId:
        rawTaskId === undefined || rawTaskId === null
          ? null
          : assertSafeSessionLabel(rawTaskId, `metadata.reviews[${index}].taskId`, 64),
      headSha:
        rawHeadSha === undefined || rawHeadSha === null
          ? null
          : assertSafeSessionLabel(rawHeadSha, `metadata.reviews[${index}].headSha`, 200),
    })
  }
  return reviews
}

function parseFiles(value: unknown): SessionFileMeta[] {
  if (value === null || typeof value !== 'object') {
    throw new HarnessError('invalid', 'metadata.files must be an array or map of file metadata')
  }
  return normalizeSessionMetadata({ files: value }, 'metadata').files ?? []
}

function parseRestartLabels(value: unknown, label: string): DriftRestartLabels {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new HarnessError('invalid', `${label} must be an object of safe restart labels`)
  }
  const record = value as Record<string, unknown>
  const labels: DriftRestartLabels = {}
  for (const field of ['workspace', 'branch', 'head', 'worktree'] as const) {
    const aliases =
      field === 'head'
        ? ['head', 'headSha', 'headLabel', 'head_sha']
        : field === 'workspace'
          ? ['workspace', 'workspaceLabel', 'workspace_label']
          : field === 'worktree'
            ? ['worktree', 'worktreeLabel', 'worktree_label']
            : ['branch', 'branchLabel', 'branch_label']
    const raw = pick<unknown>(record, aliases)
    if (raw !== undefined) {
      labels[field] = assertSafeSessionLabel(raw, `${label}.${field}`)
    }
  }
  return labels
}

export function normalizeDriftMetadata(input: unknown): NormalizedDriftMetadata {
  if (input === undefined || input === null) return {}
  if (typeof input !== 'object' || Array.isArray(input)) {
    throw new HarnessError('invalid', 'metadata must be an object')
  }
  const record = input as Record<string, unknown>
  const currentRaw = pick<unknown>(record, ['current', 'currentMetadata', 'clientState'])
  const current =
    typeof currentRaw === 'object' && currentRaw !== null && !Array.isArray(currentRaw)
      ? (currentRaw as Record<string, unknown>)
      : undefined
  const metadata: NormalizedDriftMetadata = {}
  const workspace =
    pick<unknown>(record, ['workspace', 'workspaceLabel', 'workspace_label']) ??
    pick<unknown>(current ?? {}, ['workspace', 'workspaceLabel', 'workspace_label'])
  if (workspace !== undefined) {
    metadata.workspace = assertSafeSessionLabel(workspace, 'metadata.workspace')
  }
  const branch =
    pick<unknown>(record, ['branch', 'branchLabel', 'branch_label']) ??
    pick<unknown>(current ?? {}, ['branch', 'branchLabel', 'branch_label'])
  if (branch !== undefined) {
    metadata.branch = assertSafeSessionLabel(branch, 'metadata.branch')
  }
  const head =
    pick<unknown>(record, ['head', 'headSha', 'headLabel', 'head_sha']) ??
    pick<unknown>(current ?? {}, ['head', 'headSha', 'headLabel', 'head_sha'])
  if (head !== undefined) {
    metadata.head = assertSafeSessionLabel(head, 'metadata.head')
  }
  const worktree =
    pick<unknown>(record, ['worktree', 'worktreeLabel', 'worktree_label']) ??
    pick<unknown>(current ?? {}, ['worktree', 'worktreeLabel', 'worktree_label'])
  if (worktree !== undefined) {
    metadata.worktree = assertSafeSessionLabel(worktree, 'metadata.worktree')
  }
  const restartExpected = pick<unknown>(record, [
    'restart',
    'restartExpected',
    'expectedRestart',
    'restart_expected',
    'expectedRestartMetadata',
  ])
  if (restartExpected !== undefined) {
    metadata.restartExpected = parseRestartLabels(restartExpected, 'metadata.restartExpected')
  }
  const restartAdvice = pick<unknown>(record, [
    'restartAdvice',
    'restart_advice',
    'advisedRestart',
    'handoffRestart',
    'restartAdviceMetadata',
  ])
  if (restartAdvice !== undefined) {
    metadata.restartAdvice = parseRestartLabels(restartAdvice, 'metadata.restartAdvice')
  }
  const files = pick<unknown>(record, ['files', 'fileMetadata', 'file_metadata'])
  if (files !== undefined) metadata.files = parseFiles(files)
  const missingFiles = pick<unknown>(record, ['missingFiles', 'missing_files', 'filesMissing'])
  if (missingFiles !== undefined) {
    if (!Array.isArray(missingFiles)) {
      throw new HarnessError('invalid', 'metadata.missingFiles must be an array of relative paths')
    }
    metadata.missingFiles = missingFiles.map((path, index) =>
      assertSafeRelativePath(path, `metadata.missingFiles[${index}]`),
    )
  }
  const versions = pick<unknown>(record, ['versions', 'versionMetadata', 'version_metadata'])
  if (versions !== undefined) {
    if (typeof versions !== 'object' || versions === null || Array.isArray(versions)) {
      throw new HarnessError('invalid', 'metadata.versions must be an object of string values')
    }
    if (Object.keys(versions).length > MAX_SESSION_VERSIONS) {
      throw new HarnessError(
        'invalid',
        `metadata.versions has ${Object.keys(versions).length} entries; limit ${MAX_SESSION_VERSIONS}`,
      )
    }
    metadata.versions = normalizeSessionMetadata({ versions }, 'metadata').versions
  }
  const capabilities = pick<unknown>(record, [
    'capabilities',
    'capabilityMetadata',
    'capability_metadata',
  ])
  if (capabilities !== undefined) {
    if (!Array.isArray(capabilities) || capabilities.length > MAX_SESSION_CAPABILITIES) {
      throw new HarnessError(
        'invalid',
        `metadata.capabilities must be an array of at most ${MAX_SESSION_CAPABILITIES} strings`,
      )
    }
    metadata.capabilities = normalizeSessionMetadata({ capabilities }, 'metadata').capabilities
  }
  const tasks = pick<unknown>(record, ['tasks', 'taskRefs', 'taskMetadata', 'task_refs'])
  if (tasks !== undefined) metadata.tasks = parseTasks(tasks)
  const reviews = pick<unknown>(record, ['reviews', 'reviewRefs', 'reviewMetadata', 'review_refs'])
  if (reviews !== undefined) metadata.reviews = parseReviews(reviews)
  return metadata
}

export function driftMetadataSupplied(metadata: NormalizedDriftMetadata): boolean {
  return Object.keys(metadata).length > 0
}

function compareLabels(
  field: 'workspace' | 'branch' | 'head' | 'worktree',
  recorded: string | null,
  supplied: string | undefined,
  items: DriftItem[],
): LabelDriftCheck {
  if (recorded === null || supplied === undefined) {
    return { status: 'unknown' }
  }
  if (recorded === supplied) return { status: 'ok', recorded, supplied }
  items.push({
    code: `${field}-changed`,
    field,
    severity: 'warn',
    message: `${field} changed: ${recorded} -> ${supplied}`,
  })
  return { status: 'drift', recorded, supplied }
}

function compareVersions(
  recorded: Record<string, string> | undefined,
  supplied: Record<string, string> | undefined,
  items: DriftItem[],
): VersionDriftCheck {
  if (recorded === undefined || supplied === undefined) {
    return { status: 'unknown' }
  }
  const changed: { name: string; recorded: string; supplied: string }[] = []
  const unknown: string[] = []
  const names = new Set([...Object.keys(recorded), ...Object.keys(supplied)])
  for (const name of [...names].sort()) {
    const before = recorded[name]
    const after = supplied[name]
    if (before === undefined || after === undefined) {
      unknown.push(name)
      continue
    }
    if (before !== after) {
      changed.push({ name, recorded: before, supplied: after })
      items.push({
        code: 'version-changed',
        field: 'versions',
        severity: 'warn',
        message: `${name}: ${before} -> ${after}`,
      })
    }
  }
  const status = changed.length > 0 ? 'drift' : unknown.length > 0 ? 'unknown' : 'ok'
  return { status, changed, unknown }
}

function compareCapabilities(
  recorded: string[] | undefined,
  supplied: string[] | undefined,
  items: DriftItem[],
): CapabilityDriftCheck {
  if (recorded === undefined || supplied === undefined) {
    return { status: 'unknown' }
  }
  const before = new Set(recorded)
  const after = new Set(supplied)
  const added = [...after].filter((entry) => !before.has(entry)).sort()
  const removed = [...before].filter((entry) => !after.has(entry)).sort()
  if (added.length > 0 || removed.length > 0) {
    items.push({
      code: 'capability-changed',
      field: 'capabilities',
      severity: 'warn',
      message: `capabilities +${added.length}/-${removed.length}`,
    })
    return { status: 'drift', added, removed }
  }
  return { status: 'ok', added, removed }
}

function compareFiles(
  recorded: readonly SessionFileMeta[] | undefined,
  supplied: readonly SessionFileMeta[] | undefined,
  missingFiles: readonly string[] | undefined,
  items: DriftItem[],
): FileDriftCheck {
  const recordedPaths = (recorded ?? []).map((entry) => entry.path)
  if (supplied === undefined && missingFiles === undefined) {
    return { status: 'unknown' }
  }
  const suppliedPaths = supplied?.map((entry) => entry.path) ?? []
  const suppliedSet = new Set(suppliedPaths)
  const missing = new Set<string>()
  const unknown = new Set<string>()
  for (const entry of supplied ?? []) {
    if (entry.exists === false) missing.add(entry.path)
    else if (entry.exists === null) unknown.add(entry.path)
  }
  for (const path of missingFiles ?? []) missing.add(path)
  if (supplied !== undefined) {
    for (const path of recordedPaths) {
      if (!suppliedSet.has(path) && !missing.has(path)) unknown.add(path)
    }
  }
  for (const path of [...missing].sort()) {
    items.push({
      code: 'missing-file',
      field: 'files',
      path,
      severity: 'warn',
      message: `missing file: ${path}`,
    })
  }
  const status = missing.size > 0 ? 'drift' : unknown.size > 0 ? 'unknown' : 'ok'
  return {
    status,
    ...(missing.size === 0 ? {} : { missing: [...missing].sort() }),
    ...(unknown.size === 0 ? {} : { unknown: [...unknown].sort() }),
    ...(recordedPaths.length === 0 ? {} : { recorded: recordedPaths }),
    supplied: supplied === undefined ? null : suppliedPaths,
  }
}

function extractTaskRefs(text: string): string[] {
  const refs = new Set<string>()
  for (const match of text.matchAll(/\bT\d{1,4}\b/g)) refs.add(match[0])
  return [...refs].sort()
}

function extractReviewRefs(text: string): string[] {
  const refs = new Set<string>()
  for (const match of text.matchAll(/\bCR\d{1,4}\b/g)) refs.add(match[0])
  return [...refs].sort()
}

function collectText(session: DriftContext['session'], handoff: Handoff | undefined): string[] {
  const texts: string[] = []
  if (handoff !== undefined) {
    for (const section of handoff.sections) texts.push(section.body)
  }
  for (const checkpoint of session?.checkpoints ?? []) {
    if (checkpoint.progress.trim().length > 0) texts.push(checkpoint.progress)
  }
  return texts
}

const TERMINAL_TASK_STATUSES = new Set([
  'done',
  'cancelled',
  'canceled',
  'archived',
  'completed',
  'deleted',
  'abandoned',
])

const STALE_REVIEW_STATES = new Set([
  'revoked',
  'abandoned',
  'stale',
  'withdrawn',
  'cancelled',
  'canceled',
  'superseded',
])

const GENERIC_REVIEW_STATUSES = new Set(['active', 'open', 'in-progress', 'pending', 'current'])

function compareTaskRefs(
  session: DriftContext['session'],
  handoff: Handoff | undefined,
  supplied: DriftTaskMeta[] | undefined,
  lookupTask: DriftContext['lookupTask'],
  items: DriftItem[],
): RefDriftCheck {
  const refs = new Set<string>()
  if (session?.taskId !== null && session?.taskId !== undefined) refs.add(session.taskId)
  for (const ref of session?.refs ?? []) {
    if (/^T\d{1,4}$/.test(ref.ref)) refs.add(ref.ref)
  }
  for (const text of collectText(session, handoff)) {
    for (const ref of extractTaskRefs(text)) refs.add(ref)
  }
  const referenced = [...refs].sort()
  if (supplied === undefined) {
    return {
      status: 'unknown',
      ...(referenced.length === 0 ? {} : { referenced }),
    }
  }
  const byId = new Map(supplied.map((task) => [task.id, task]))
  const stale = new Set<string>()
  const flag = (ref: string, message: string): void => {
    if (stale.has(ref)) return
    stale.add(ref)
    items.push({
      code: 'stale-task-ref',
      field: 'taskRefs',
      ref,
      severity: 'warn',
      message,
    })
  }
  for (const ref of referenced) {
    const meta = byId.get(ref)
    if (meta === undefined) {
      flag(ref, `stale task ref: ${ref}`)
      continue
    }
    const current = lookupTask?.(ref) ?? null
    if (meta.archived === true) {
      flag(ref, `task ${ref} metadata is archived`)
      continue
    }
    if (meta.status !== null && TERMINAL_TASK_STATUSES.has(meta.status)) {
      flag(ref, `task ${ref} metadata is ${meta.status}`)
      continue
    }
    if (current !== null) {
      if (meta.status !== null && meta.status !== current.status) {
        flag(ref, `task ${ref} status mismatch: ${meta.status} -> ${current.status}`)
        continue
      }
      if (meta.archived !== null && meta.archived !== current.archived) {
        flag(
          ref,
          `task ${ref} archived mismatch: ${meta.archived ? 'archived' : 'active'} -> ${current.archived ? 'archived' : 'active'}`,
        )
        continue
      }
      if (current.archived && meta.status !== null && !TERMINAL_TASK_STATUSES.has(meta.status)) {
        flag(ref, `task ${ref} is archived while supplied metadata says ${meta.status}`)
      }
    } else if (lookupTask !== undefined) {
      flag(ref, `task ${ref} is absent from store`)
    }
  }
  return {
    status: stale.size > 0 ? 'drift' : 'ok',
    referenced,
    ...(stale.size === 0 ? {} : { stale: [...stale].sort() }),
  }
}

function compareReviewRefs(
  session: DriftContext['session'],
  handoff: Handoff | undefined,
  supplied: DriftReviewMeta[] | undefined,
  suppliedHead: string | undefined,
  taskReviewRefs: readonly string[] | undefined,
  referencedTaskIds: readonly string[],
  lookupReview: DriftContext['lookupReview'],
  lookupReviewsForTask: DriftContext['lookupReviewsForTask'],
  items: DriftItem[],
): RefDriftCheck {
  const refs = new Set<string>()
  for (const ref of taskReviewRefs ?? []) refs.add(ref)
  for (const taskId of referencedTaskIds) {
    for (const ref of lookupReviewsForTask?.(taskId) ?? []) refs.add(ref)
  }
  for (const ref of session?.refs ?? []) {
    if (/^CR\d{1,4}$/.test(ref.ref)) refs.add(ref.ref)
  }
  for (const text of collectText(session, handoff)) {
    for (const ref of extractReviewRefs(text)) refs.add(ref)
  }
  for (const meta of supplied ?? []) {
    if (meta.taskId !== null && referencedTaskIds.includes(meta.taskId)) refs.add(meta.ref)
  }
  const referenced = [...refs].sort()
  if (supplied === undefined) {
    return {
      status: 'unknown',
      ...(referenced.length === 0 ? {} : { referenced }),
    }
  }
  const byRef = new Map(supplied.map((review) => [review.ref, review]))
  const stale = new Set<string>()
  const flag = (ref: string, message: string): void => {
    if (stale.has(ref)) return
    stale.add(ref)
    items.push({
      code: 'stale-review-ref',
      field: 'reviewRefs',
      ref,
      severity: 'warn',
      message,
    })
  }
  for (const ref of referenced) {
    const meta = byRef.get(ref)
    if (meta === undefined) {
      flag(ref, `stale review ref: ${ref}`)
      continue
    }
    const staleLabel = [meta.phase, meta.status].find(
      (value): value is string => value !== null && STALE_REVIEW_STATES.has(value),
    )
    if (meta.revoked === true || staleLabel !== undefined) {
      flag(ref, `review ${ref} metadata is ${staleLabel ?? 'revoked'}`)
      continue
    }
    const current = lookupReview?.(ref) ?? null
    if (current !== null) {
      if (current.revoked) {
        flag(ref, `review ${ref} is revoked in store`)
        continue
      }
      if (meta.taskId !== null && meta.taskId !== current.taskId) {
        flag(ref, `review ${ref} task mismatch: ${meta.taskId} -> ${current.taskId}`)
        continue
      }
      if (meta.phase !== null && meta.phase !== current.phase) {
        flag(ref, `review ${ref} phase mismatch: ${meta.phase} -> ${current.phase}`)
        continue
      }
      if (
        meta.status !== null &&
        !GENERIC_REVIEW_STATUSES.has(meta.status) &&
        meta.status !== current.phase
      ) {
        flag(ref, `review ${ref} status mismatch: ${meta.status} -> ${current.phase}`)
        continue
      }
      if (meta.headSha !== null && current.headSha !== null && meta.headSha !== current.headSha) {
        flag(ref, `review ${ref} head mismatch: ${meta.headSha} -> ${current.headSha}`)
        continue
      }
      if (meta.headSha !== null && suppliedHead !== undefined && meta.headSha !== suppliedHead) {
        flag(ref, `review ${ref} head ${meta.headSha} != ${suppliedHead}`)
        continue
      }
      if (
        suppliedHead !== undefined &&
        current.headSha !== null &&
        current.headSha !== suppliedHead
      ) {
        flag(ref, `review ${ref} stale head: ${current.headSha} != ${suppliedHead}`)
      }
    } else if (lookupReview !== undefined) {
      flag(ref, `review ${ref} is absent from store`)
    } else if (
      meta.headSha !== null &&
      suppliedHead !== undefined &&
      meta.headSha !== suppliedHead
    ) {
      flag(ref, `review ${ref} head ${meta.headSha} != ${suppliedHead}`)
    }
  }
  return {
    status: stale.size > 0 ? 'drift' : 'ok',
    referenced,
    ...(stale.size === 0 ? {} : { stale: [...stale].sort() }),
  }
}

const ADVICE_PATTERNS: Record<'workspace' | 'branch' | 'head' | 'worktree', RegExp> = {
  workspace: /\bworkspace\s*[:=]\s*['"`]?([A-Za-z0-9][A-Za-z0-9._/-]*)/gi,
  branch: /(?:\bon\s+branch\s+|\bbranch\s*[:=]\s*['"`]?)([A-Za-z0-9][A-Za-z0-9._/-]*)/gi,
  head: /(?:\bat\s+head\s+|\b(?:head|sha)\s*[:=]\s*['"`]?)([A-Za-z0-9][A-Za-z0-9._/-]{3,})/gi,
  worktree: /(?:\bin\s+worktree\s+|\bworktree\s*[:=]\s*['"`]?)([A-Za-z0-9][A-Za-z0-9._/-]*)/gi,
}

function compareRestartAdvice(
  handoff: Handoff | undefined,
  supplied: NormalizedDriftMetadata,
  items: DriftItem[],
): AdviceDriftCheck {
  const current = {
    workspace: supplied.restartExpected?.workspace ?? supplied.workspace ?? null,
    branch: supplied.restartExpected?.branch ?? supplied.branch ?? null,
    head: supplied.restartExpected?.head ?? supplied.head ?? null,
    worktree: supplied.restartExpected?.worktree ?? supplied.worktree ?? null,
  }
  const explicit = supplied.restartAdvice ?? null
  const hasCurrent =
    current.workspace !== null ||
    current.branch !== null ||
    current.head !== null ||
    current.worktree !== null
  if (!hasCurrent) return { status: 'unknown' }
  const outdated: NonNullable<AdviceDriftCheck['outdated']> = []
  const seen = new Set<string>()
  let comparable = false
  const addOutdated = (
    section: string,
    field: string,
    advice: string,
    currentValue: string,
  ): void => {
    const key = `${section}|${field}|${advice}`
    if (seen.has(key)) return
    seen.add(key)
    outdated.push({ section, field, advice, current: currentValue })
    items.push({
      code: 'outdated-restart-advice',
      field,
      section,
      severity: 'warn',
      message: `${section} ${field}: ${advice} -> ${currentValue}`,
    })
  }
  if (explicit !== null) {
    for (const field of ['workspace', 'branch', 'head', 'worktree'] as const) {
      const advice = explicit[field]
      const currentValue = current[field]
      if (advice === undefined || currentValue === null) continue
      comparable = true
      if (advice !== currentValue) addOutdated('restartAdvice', field, advice, currentValue)
    }
  }
  const sections = handoff?.sections ?? []
  if (sections.length > 0) comparable = true
  for (const section of sections) {
    for (const field of ['workspace', 'branch', 'head', 'worktree'] as const) {
      const currentValue = current[field]
      if (currentValue === null) continue
      const pattern = new RegExp(ADVICE_PATTERNS[field].source, ADVICE_PATTERNS[field].flags)
      for (const match of section.body.matchAll(pattern)) {
        const advice = (match[1] ?? '').replace(/[.,;:)]+$/, '')
        if (advice.length === 0 || advice === currentValue) continue
        addOutdated(section.name, field, advice, currentValue)
      }
    }
  }
  if (outdated.length > 0) return { status: 'drift', outdated }
  return { status: comparable ? 'ok' : 'unknown' }
}

export function detectDrift(metadataInput: unknown, context: DriftContext = {}): DriftReport {
  const supplied = normalizeDriftMetadata(metadataInput)
  const session = context.session ?? null
  const handoff = context.handoff ?? undefined
  const items: DriftItem[] = []
  const recordedMetadata = session?.metadata ?? {}
  const workspace = compareLabels(
    'workspace',
    session?.workspace ?? null,
    supplied.workspace,
    items,
  )
  const branch = compareLabels('branch', session?.branch ?? null, supplied.branch, items)
  const head = compareLabels('head', session?.head ?? null, supplied.head, items)
  const worktree = compareLabels('worktree', session?.worktree ?? null, supplied.worktree, items)
  const recordedFiles: SessionFileMeta[] | undefined =
    recordedMetadata.files !== undefined
      ? [
          ...recordedMetadata.files,
          ...(context.reviewedFiles ?? [])
            .filter((path) => !(recordedMetadata.files ?? []).some((entry) => entry.path === path))
            .map((path) => ({ path, exists: true })),
        ]
      : context.reviewedFiles === undefined
        ? undefined
        : context.reviewedFiles.map((path) => ({ path, exists: true }))
  const files = compareFiles(recordedFiles, supplied.files, supplied.missingFiles, items)
  const versions = compareVersions(recordedMetadata.versions, supplied.versions, items)
  const capabilities = compareCapabilities(
    recordedMetadata.capabilities,
    supplied.capabilities,
    items,
  )
  const taskRefs = compareTaskRefs(session, handoff, supplied.tasks, context.lookupTask, items)
  const reviewRefs = compareReviewRefs(
    session,
    handoff,
    supplied.reviews,
    supplied.head,
    context.reviewRefs,
    taskRefs.referenced ?? [],
    context.lookupReview,
    context.lookupReviewsForTask,
    items,
  )
  const restartAdvice = compareRestartAdvice(handoff, supplied, items)
  const checks = {
    workspace,
    branch,
    head,
    worktree,
    files,
    versions,
    capabilities,
    taskRefs,
    reviewRefs,
    restartAdvice,
  }
  const unknown = Object.entries(checks)
    .filter(([, check]) => check.status === 'unknown')
    .map(([name]) => name)
    .sort()
  const status =
    items.length > 0
      ? 'drift'
      : unknown.length === Object.values(checks).length
        ? 'unknown'
        : unknown.length > 0
          ? 'unknown'
          : 'ok'
  return {
    operation: 'session_drift',
    readOnly: true,
    status,
    hasDrift: items.length > 0,
    items,
    unknown,
    counts: { drift: items.length, unknown: unknown.length },
    ...(context.subject === undefined
      ? {}
      : { subject: context.subject, fallbackClosed: context.subject.fallbackClosed }),
    checks,
  }
}
