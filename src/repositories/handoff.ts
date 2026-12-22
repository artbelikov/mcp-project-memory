import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import { assertSafeLabel } from '../safe-label.js'
import {
  assertMaxLength,
  HANDOFF_SECTION_PATTERN,
  MAX_HANDOFF_BODY_LENGTH,
  TASK_ID_PATTERN,
} from '../util.js'
import { type ClaimClock, TaskClaimsRepository } from './claims.js'
import { getProjectIdentity } from './project.js'

export type HandoffScopeKind = 'global' | 'project' | 'task' | 'worktree'

export type HandoffScope = {
  kind: HandoffScopeKind
  id: string
}

export type HandoffScopeInput = {
  scope?: unknown
  scopeId?: unknown
  taskId?: unknown
  worktree?: unknown
  projectId?: unknown
  claimToken?: unknown
}

export type HandoffWriteOptions = HandoffScopeInput & {
  expectedRevision?: number
  claimToken?: string
}

export type HandoffSection = {
  name: string
  body: string
  length: number
  limit: number
  updatedAt: string
  scope: HandoffScopeKind
  scopeId: string
  revision: number
}

export type Handoff = {
  sections: HandoffSection[]
  updatedAt: string | null
  scope?: HandoffScope
}

export type HandoffPreviewSection = {
  name: string
  body: string
  bodyChars: number
  bodyTruncated: boolean
  length: number
  limit: number
  updatedAt: string
  scope: HandoffScopeKind
  scopeId: string
  revision: number
}

export type HandoffPreview = {
  sections: HandoffPreviewSection[]
  updatedAt: string | null
  truncated: boolean
  scope?: HandoffScope
}

type HandoffRow = {
  scope_kind: string
  scope_id: string
  name: string
  body: string
  position: number
  revision: number
  deleted: number
  updated_at: string
}

type HandoffPreviewRow = {
  scope_kind: string
  scope_id: string
  name: string
  preview: string
  body_chars: number
  position: number
  revision: number
  updated_at: string
}

type ScopeResolution = {
  primary: HandoffScope
  effective: HandoffScope[]
  requested: boolean
  worktreeId: string | null
}

const SCOPE_KINDS: readonly HandoffScopeKind[] = ['global', 'project', 'task', 'worktree']

export class HandoffRepository {
  private readonly selectByKey: StatementSync
  private readonly selectGlobal: StatementSync
  private readonly selectScoped: StatementSync
  private readonly selectPreviewGlobal: StatementSync
  private readonly selectPreviewScoped: StatementSync
  private readonly upsertSection: StatementSync
  private readonly deleteSection: StatementSync
  private readonly selectMaxGlobal: StatementSync
  private readonly selectMaxScoped: StatementSync
  private readonly selectTask: StatementSync
  private readonly claims: TaskClaimsRepository

  constructor(
    private readonly db: DatabaseSync,
    clock: ClaimClock = () => new Date(),
  ) {
    this.claims = new TaskClaimsRepository(db, clock)
    this.selectByKey = db.prepare(
      'SELECT * FROM handoff_sections WHERE scope_kind = ? AND scope_id = ? AND name = ?',
    )
    this.selectGlobal = db.prepare(
      `SELECT * FROM handoff_sections
       WHERE scope_kind = 'global' AND scope_id = '' AND deleted = 0
       ORDER BY position ASC, name ASC`,
    )
    this.selectScoped = db.prepare(
      `SELECT * FROM handoff_sections
       WHERE scope_kind = ? AND scope_id = ? AND deleted = 0
       ORDER BY position ASC, name ASC`,
    )
    this.selectPreviewGlobal = db.prepare(
      `SELECT scope_kind, scope_id, name, substr(body, 1, ?) AS preview,
              length(body) AS body_chars, position, revision, updated_at
       FROM handoff_sections
       WHERE scope_kind = 'global' AND scope_id = '' AND deleted = 0
       ORDER BY position ASC, name ASC`,
    )
    this.selectPreviewScoped = db.prepare(
      `SELECT scope_kind, scope_id, name, substr(body, 1, ?) AS preview,
              length(body) AS body_chars, position, revision, updated_at
       FROM handoff_sections
       WHERE scope_kind = ? AND scope_id = ? AND deleted = 0
       ORDER BY position ASC, name ASC`,
    )
    this.upsertSection = db.prepare(
      `INSERT INTO handoff_sections
        (scope_kind, scope_id, name, body, position, revision, deleted, deleted_reason, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?)
       ON CONFLICT(scope_kind, scope_id, name) DO UPDATE SET
         body = excluded.body,
         position = excluded.position,
         revision = excluded.revision,
         deleted = 0,
         deleted_reason = NULL,
         updated_at = excluded.updated_at`,
    )
    this.deleteSection = db.prepare(
      `UPDATE handoff_sections
       SET body = '', deleted = 1, deleted_reason = 'deleted',
           revision = ?, updated_at = ?
       WHERE scope_kind = ? AND scope_id = ? AND name = ?`,
    )
    this.selectMaxGlobal = db.prepare(
      `SELECT COALESCE(MAX(position), 0) AS max FROM handoff_sections
       WHERE scope_kind = 'global' AND scope_id = ''`,
    )
    this.selectMaxScoped = db.prepare(
      `SELECT COALESCE(MAX(position), 0) AS max FROM handoff_sections
       WHERE scope_kind = ? AND scope_id = ?`,
    )
    this.selectTask = db.prepare('SELECT id, archived_at FROM tasks WHERE id = ?')
  }

  get(input: HandoffScopeInput = {}): Handoff {
    const resolution = this.resolveScope(input)
    if (!resolution.requested) return this.getGlobal()
    const rows = this.effectiveRows(resolution.effective)
    if (rows.length === 0) {
      return { sections: [], updatedAt: null, scope: resolution.primary }
    }
    let updatedAt: string | null = null
    for (const row of rows) {
      if (updatedAt === null || row.updated_at > updatedAt) updatedAt = row.updated_at
    }
    return {
      sections: rows.map(toSection),
      updatedAt,
      scope: resolution.primary,
    }
  }

  preview(maxChars = 120, input: HandoffScopeInput = {}): HandoffPreview {
    const resolution = this.resolveScope(input)
    if (!resolution.requested) {
      const rows = this.selectPreviewGlobal.all(maxChars + 1) as unknown as HandoffPreviewRow[]
      return this.buildPreview(rows, maxChars, rows.length, undefined)
    }
    const rows = this.effectivePreviewRows(resolution.effective, maxChars)
    const preview = this.buildPreview(rows, maxChars, rows.length, resolution.primary)
    return preview
  }

  private buildPreview(
    rows: HandoffPreviewRow[],
    maxChars: number,
    totalRows: number,
    scope: HandoffScope | undefined,
  ): HandoffPreview {
    if (rows.length === 0) {
      return {
        sections: [],
        updatedAt: null,
        truncated: false,
        ...(scope === undefined ? {} : { scope }),
      }
    }
    let updatedAt: string | null = null
    let truncated = totalRows > rows.length
    const sections = rows.map((row) => {
      if (updatedAt === null || row.updated_at > updatedAt) updatedAt = row.updated_at
      const bodyTruncated = row.body_chars > maxChars
      if (bodyTruncated) truncated = true
      const kind = row.scope_kind as HandoffScopeKind
      return {
        name: row.name,
        body: bodyTruncated ? `${row.preview.trimEnd()}…` : row.preview,
        bodyChars: row.body_chars,
        bodyTruncated,
        length: row.body_chars,
        limit: MAX_HANDOFF_BODY_LENGTH,
        updatedAt: row.updated_at,
        scope: kind,
        scopeId: row.scope_id,
        revision: row.revision,
      }
    })
    return {
      sections,
      updatedAt,
      truncated,
      ...(scope === undefined ? {} : { scope }),
    }
  }

  set(name: string, body: string, options: HandoffWriteOptions = {}): Handoff {
    const sectionName = assertSectionName(name)
    const run = (): Handoff => {
      const scope = this.resolveWriteScope(options)
      const trimmed = body.trim()
      const current = this.selectByKey.get(scope.kind, scope.id, sectionName) as unknown as
        | HandoffRow
        | undefined
      const currentRevision = current?.revision ?? 0
      assertExpectedRevision(options.expectedRevision, currentRevision, sectionName, scope)
      if (trimmed === '') {
        if (current !== undefined && current.deleted === 0) {
          this.deleteSection.run(
            currentRevision + 1,
            this.nowIso(),
            scope.kind,
            scope.id,
            sectionName,
          )
        }
        return this.get(scopeInputFor(scope))
      }
      assertMaxLength(trimmed, 'section body', MAX_HANDOFF_BODY_LENGTH)
      const position =
        current !== undefined && current.deleted === 0 ? current.position : this.nextPosition(scope)
      this.upsertSection.run(
        scope.kind,
        scope.id,
        sectionName,
        trimmed,
        position,
        currentRevision + 1,
        this.nowIso(),
      )
      return this.get(scopeInputFor(scope))
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  append(name: string, text: string, options: HandoffWriteOptions = {}): Handoff {
    const sectionName = assertSectionName(name)
    const run = (): Handoff => {
      const scope = this.resolveWriteScope(options)
      const current = this.selectByKey.get(scope.kind, scope.id, sectionName) as unknown as
        | HandoffRow
        | undefined
      const currentRevision = current?.revision ?? 0
      assertExpectedRevision(options.expectedRevision, currentRevision, sectionName, scope)
      const addition = text.trim()
      if (addition === '') return this.get(scopeInputFor(scope))
      const active = current !== undefined && current.deleted === 0 ? current : undefined
      const combined = active === undefined ? addition : `${active.body}\n${addition}`
      assertMaxLength(combined, 'section body', MAX_HANDOFF_BODY_LENGTH)
      const position = active === undefined ? this.nextPosition(scope) : active.position
      this.upsertSection.run(
        scope.kind,
        scope.id,
        sectionName,
        combined,
        position,
        currentRevision + 1,
        this.nowIso(),
      )
      return this.get(scopeInputFor(scope))
    }
    return this.db.isTransaction ? run() : withTransaction(this.db, run)
  }

  private getGlobal(): Handoff {
    const rows = this.selectGlobal.all() as unknown as HandoffRow[]
    if (rows.length === 0) return { sections: [], updatedAt: null }
    let updatedAt: string | null = null
    for (const row of rows) {
      if (updatedAt === null || row.updated_at > updatedAt) updatedAt = row.updated_at
    }
    return { sections: rows.map(toSection), updatedAt }
  }

  private effectiveRows(scopes: readonly HandoffScope[]): HandoffRow[] {
    const merged = new Map<string, HandoffRow>()
    for (const scope of scopes) {
      const rows =
        scope.kind === 'global'
          ? (this.selectGlobal.all() as unknown as HandoffRow[])
          : (this.selectScoped.all(scope.kind, scope.id) as unknown as HandoffRow[])
      for (const row of rows) merged.set(row.name, row)
    }
    return [...merged.values()].sort((left, right) =>
      left.position === right.position
        ? left.name.localeCompare(right.name)
        : left.position - right.position,
    )
  }

  private effectivePreviewRows(
    scopes: readonly HandoffScope[],
    maxChars: number,
  ): HandoffPreviewRow[] {
    const merged = new Map<string, HandoffPreviewRow>()
    for (const scope of scopes) {
      const rows =
        scope.kind === 'global'
          ? (this.selectPreviewGlobal.all(maxChars + 1) as unknown as HandoffPreviewRow[])
          : (this.selectPreviewScoped.all(
              maxChars + 1,
              scope.kind,
              scope.id,
            ) as unknown as HandoffPreviewRow[])
      for (const row of rows) merged.set(row.name, row)
    }
    return [...merged.values()].sort((left, right) =>
      left.position === right.position
        ? left.name.localeCompare(right.name)
        : left.position - right.position,
    )
  }

  private nextPosition(scope: HandoffScope): number {
    const row =
      scope.kind === 'global'
        ? (this.selectMaxGlobal.get() as { max: number } | undefined)
        : (this.selectMaxScoped.get(scope.kind, scope.id) as { max: number } | undefined)
    return Number(row?.max ?? 0) + 1
  }

  private resolveWriteScope(options: HandoffWriteOptions): HandoffScope {
    const resolution = this.resolveScope(options)
    const scope = resolution.primary
    if (scope.kind === 'task') {
      const task = this.selectTask.get(scope.id) as
        | { id: string; archived_at: string | null }
        | undefined
      if (task === undefined) {
        throw new HarnessError('not-found', `task "${scope.id}" does not exist`)
      }
      if (task.archived_at !== null) {
        throw new HarnessError(
          'conflict',
          `task "${scope.id}" is archived; task-scoped handoff sections were retired on archive/delete and cannot be written`,
        )
      }
      this.claims.assertCanMutate(scope.id, options.claimToken)
    }
    return scope
  }

  private resolveScope(input: HandoffScopeInput): ScopeResolution {
    const rawScope = input.scope
    let kind: HandoffScopeKind | null = null
    let objectId: string | undefined
    let objectTaskId: string | undefined
    let objectWorktree: string | undefined
    let objectProjectId: string | undefined
    if (typeof rawScope === 'string') {
      const candidate = rawScope.trim().toLowerCase()
      if (!SCOPE_KINDS.includes(candidate as HandoffScopeKind)) {
        throw new HarnessError(
          'invalid',
          `handoff scope must be one of ${SCOPE_KINDS.join(', ')}; got "${rawScope}"`,
        )
      }
      kind = candidate as HandoffScopeKind
    } else if (typeof rawScope === 'object' && rawScope !== null && !Array.isArray(rawScope)) {
      const record = rawScope as Record<string, unknown>
      const rawKind = record.kind ?? record.type ?? record.scope
      if (typeof rawKind === 'string') {
        const candidate = rawKind.trim().toLowerCase()
        if (!SCOPE_KINDS.includes(candidate as HandoffScopeKind)) {
          throw new HarnessError(
            'invalid',
            `handoff scope must be one of ${SCOPE_KINDS.join(', ')}; got "${rawKind}"`,
          )
        }
        kind = candidate as HandoffScopeKind
      } else if (rawKind !== undefined) {
        throw new HarnessError('invalid', 'handoff scope.kind must be a string')
      }
      if (typeof record.id === 'string') objectId = record.id
      if (typeof record.scopeId === 'string') objectId = record.scopeId
      if (typeof record.taskId === 'string') objectTaskId = record.taskId
      if (typeof record.worktree === 'string') objectWorktree = record.worktree
      if (typeof record.projectId === 'string') objectProjectId = record.projectId
    } else if (rawScope !== undefined) {
      throw new HarnessError('invalid', 'handoff scope must be a scope name or { kind, id } object')
    }
    const taskInput = stringField(input.taskId) ?? objectTaskId
    const worktreeInput = stringField(input.worktree) ?? objectWorktree
    const projectInput = stringField(input.projectId) ?? objectProjectId
    const scopeIdInput = stringField(input.scopeId) ?? objectId
    if (kind === null) {
      if (taskInput !== undefined) kind = 'task'
      else if (worktreeInput !== undefined) kind = 'worktree'
      else if (scopeIdInput !== undefined || projectInput !== undefined) kind = 'project'
      else kind = 'global'
    }
    if (kind === 'global') {
      if (
        scopeIdInput !== undefined ||
        taskInput !== undefined ||
        worktreeInput !== undefined ||
        projectInput !== undefined
      ) {
        throw new HarnessError(
          'invalid',
          'global handoff scope takes no scopeId, taskId, worktree or projectId',
        )
      }
      const global: HandoffScope = { kind: 'global', id: '' }
      return {
        primary: global,
        effective: [global],
        requested: rawScope !== undefined,
        worktreeId: null,
      }
    }
    const requested = true
    if (kind === 'project') {
      const label = scopeIdInput ?? projectInput
      const id =
        label === undefined
          ? getProjectIdentity(this.db).id
          : assertSafeLabel(label, 'project scope label', 200)
      const primary: HandoffScope = { kind: 'project', id }
      return {
        primary,
        effective: [{ kind: 'global', id: '' }, primary],
        requested,
        worktreeId: null,
      }
    }
    const effectiveProjectId =
      projectInput === undefined
        ? getProjectIdentity(this.db).id
        : assertSafeLabel(projectInput, 'project scope label', 200)
    if (kind === 'worktree') {
      const raw = scopeIdInput ?? worktreeInput
      if (raw === undefined) {
        throw new HarnessError('invalid', 'worktree handoff scope requires a safe worktree scopeId')
      }
      const id = assertSafeLabel(raw, 'worktree scope label', 200)
      const primary: HandoffScope = { kind: 'worktree', id }
      return {
        primary,
        effective: [
          { kind: 'global', id: '' },
          { kind: 'project', id: effectiveProjectId },
          primary,
        ],
        requested,
        worktreeId: id,
      }
    }
    const rawTask = scopeIdInput ?? taskInput
    if (rawTask === undefined) {
      throw new HarnessError('invalid', 'task handoff scope requires a taskId or scopeId')
    }
    const taskId = rawTask.trim()
    if (!TASK_ID_PATTERN.test(taskId)) {
      throw new HarnessError('invalid', `task scope id "${taskId}" is not a valid task id`)
    }
    if (this.selectTask.get(taskId) === undefined) {
      throw new HarnessError('not-found', `task "${taskId}" does not exist`)
    }
    const worktreeId =
      worktreeInput === undefined
        ? null
        : assertSafeLabel(worktreeInput, 'worktree scope label', 200)
    const effective: HandoffScope[] = [
      { kind: 'global', id: '' },
      { kind: 'project', id: effectiveProjectId },
    ]
    if (worktreeId !== null) effective.push({ kind: 'worktree', id: worktreeId })
    const primary: HandoffScope = { kind: 'task', id: taskId }
    effective.push(primary)
    return { primary, effective, requested, worktreeId }
  }

  private nowIso(): string {
    return this.claims.nowIso()
  }
}

function stringField(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

function scopeInputFor(scope: HandoffScope): HandoffScopeInput {
  if (scope.kind === 'global') return { scope: 'global' }
  return { scope: scope.kind, scopeId: scope.id }
}

function toSection(row: HandoffRow): HandoffSection {
  const kind = SCOPE_KINDS.includes(row.scope_kind as HandoffScopeKind)
    ? (row.scope_kind as HandoffScopeKind)
    : 'global'
  return {
    name: row.name,
    body: row.body,
    length: row.body.length,
    limit: MAX_HANDOFF_BODY_LENGTH,
    updatedAt: row.updated_at,
    scope: kind,
    scopeId: row.scope_id,
    revision: row.revision,
  }
}

function assertExpectedRevision(
  expected: unknown,
  current: number,
  name: string,
  scope: HandoffScope,
): void {
  if (expected === undefined) return
  if (typeof expected !== 'number' || !Number.isSafeInteger(expected) || expected < 0) {
    throw new HarnessError('invalid', 'expectedRevision must be a non-negative integer')
  }
  if (expected === current) return
  const label = scope.kind === 'global' ? 'global' : `${scope.kind}:${scope.id}`
  throw new HarnessError(
    'conflict',
    `handoff section "${name}" in scope ${label} is at revision ${current}, not expected revision ${expected}; refresh with handoff_get and retry with expectedRevision: ${current} (or omit expectedRevision for a serialized last-write-wins write)`,
  )
}

function assertSectionName(name: string): string {
  const trimmed = name.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', 'section name must be a non-empty string')
  }
  if (!HANDOFF_SECTION_PATTERN.test(trimmed)) {
    throw new HarnessError(
      'invalid',
      `section name "${trimmed}" must match ${HANDOFF_SECTION_PATTERN}`,
    )
  }
  return trimmed
}
