import type { DatabaseSync } from 'node:sqlite'
import { withReadTransaction, withTransaction } from '../db/database.js'
import { currentSchemaVersion } from '../db/migrations.js'
import { backfillTaskHistory } from '../db/task-history.js'
import { HarnessError } from '../errors.js'
import { assertSafeLabel } from '../safe-label.js'
import {
  CRITERION_REF_PATTERN,
  DECISION_REF_PATTERN,
  ENTITY_NAME_PATTERN,
  FACT_REF_PATTERN,
  HANDOFF_SECTION_PATTERN,
  LINK_REL_PATTERN,
  MAX_FACT_CONFLICT_FIELD_LENGTH,
  MAX_FACT_NOTE_LENGTH,
  MAX_HANDOFF_BODY_LENGTH,
  MAX_OUTCOME_LENGTH,
  nowIso,
  REQUIREMENT_REF_PATTERN,
  REVIEW_REF_PATTERN,
  TASK_ID_PATTERN,
} from '../util.js'
import { normalizeConflictField } from './facts.js'
import {
  assertProjectIdentity,
  getProjectIdentity,
  type ProjectIdentity,
  replaceProjectIdentity,
} from './project.js'
import {
  type ReadinessReferenceLookup,
  validateReadinessRows,
  validateReadinessRowsAgainst,
} from './readiness.js'
import {
  hashReviewSpec,
  REVIEW_PHASES,
  REVIEW_RISKS,
  REVIEW_VERDICTS,
  riskPolicy,
} from './review-policy.js'
import {
  assertIdempotencyKey,
  assertSafeSessionLabel,
  assertSessionId,
  MAX_SESSION_PROGRESS_LENGTH,
  parseStoredSessionMetadata,
  SESSION_STATES,
} from './sessions.js'

export const DUMP_FORMAT = 'mcp-project-memory'

export const DUMP_TABLES = [
  'tasks',
  'task_claims',
  'task_deps',
  'task_dep_history',
  'task_tombstones',
  'task_allocator',
  'task_id_anomalies',
  'readiness_checks',
  'readiness_requirement_snapshots',
  'requirements',
  'task_criteria',
  'sessions',
  'session_checkpoints',
  'session_refs',
  'session_close_requests',
  'decisions',
  'session_log',
  'handoff_sections',
  'plan_sections',
  'facts',
  'fact_confirmations',
  'fact_events',
  'entities',
  'links',
  'reviews',
  'review_findings',
  'review_refutations',
  'review_checks',
  'review_coverage',
  'review_criteria',
] as const

export type DumpTable = (typeof DUMP_TABLES)[number]
export type DumpRow = Record<string, unknown>
type DumpTables = Record<DumpTable, DumpRow[]>

export type HarnessDumpInput = {
  format: typeof DUMP_FORMAT
  schemaVersion: number
  project: ProjectIdentity
} & DumpTables

export type HarnessDump = HarnessDumpInput & { exportedAt: string }

export type ImportMode = 'replace' | 'merge' | 'preview'

export type ImportOptions = {
  confirmProjectId?: string
}

export type ImportConflict = {
  table: string
  key: string
  reason: string
}

export type ImportResult = {
  mode: ImportMode
  inserted: Record<string, number>
  skipped: Record<string, number>
  updated: Record<string, number>
  conflicts: Record<string, number>
  conflictDetails: ImportConflict[]
}

type MergePlan = {
  result: ImportResult
  newRows: Record<DumpTable, DumpRow[]>
  conflicts: ImportConflict[]
  allocatorAdvance: number | null
}

type RowIssues = Map<DumpTable, Map<number, string>>

const DELETE_ORDER: readonly DumpTable[] = [
  'review_criteria',
  'review_refutations',
  'review_coverage',
  'review_checks',
  'review_findings',
  'reviews',
  'task_criteria',
  'readiness_requirement_snapshots',
  'requirements',
  'readiness_checks',
  'session_close_requests',
  'session_refs',
  'session_checkpoints',
  'sessions',
  'links',
  'fact_events',
  'fact_confirmations',
  'facts',
  'entities',
  'task_id_anomalies',
  'task_dep_history',
  'task_tombstones',
  'task_allocator',
  'task_claims',
  'task_deps',
  'plan_sections',
  'handoff_sections',
  'session_log',
  'decisions',
  'tasks',
]

const INSERT_ORDER: readonly DumpTable[] = [
  'tasks',
  'task_claims',
  'task_deps',
  'task_dep_history',
  'task_tombstones',
  'task_allocator',
  'task_id_anomalies',
  'readiness_checks',
  'readiness_requirement_snapshots',
  'requirements',
  'task_criteria',
  'sessions',
  'session_checkpoints',
  'session_refs',
  'session_close_requests',
  'decisions',
  'session_log',
  'handoff_sections',
  'plan_sections',
  'facts',
  'fact_confirmations',
  'fact_events',
  'entities',
  'links',
  'reviews',
  'review_findings',
  'review_refutations',
  'review_checks',
  'review_coverage',
  'review_criteria',
]

const CONTENT_TABLES: readonly DumpTable[] = DUMP_TABLES.filter(
  (table) => table !== 'task_allocator',
)

const COLUMN_PATTERN = /^[a-z_][a-z0-9_]*$/
const NODE_KINDS = ['fact', 'decision', 'task', 'plan', 'entity'] as const
const CONFLICT_SAMPLE_LIMIT = 50

const TABLE_KEYS: Record<DumpTable, readonly (readonly string[])[]> = {
  tasks: [['id']],
  task_claims: [['task_id']],
  task_deps: [['task_id', 'depends_on']],
  task_dep_history: [['task_id', 'depends_on', 'released_at']],
  task_tombstones: [['id']],
  task_allocator: [['id']],
  task_id_anomalies: [['id'], ['task_id', 'source', 'detail']],
  readiness_checks: [['id'], ['task_id', 'revision']],
  readiness_requirement_snapshots: [['task_id', 'revision', 'req_ref']],
  requirements: [['ref']],
  task_criteria: [['task_id', 'ref']],
  sessions: [['id']],
  session_checkpoints: [['id']],
  session_refs: [['session_id', 'ref']],
  session_close_requests: [['session_id', 'idempotency_key']],
  decisions: [['id'], ['ref']],
  session_log: [['id']],
  handoff_sections: [['scope_kind', 'scope_id', 'name']],
  plan_sections: [['id']],
  facts: [['id'], ['ref']],
  fact_confirmations: [['id']],
  fact_events: [['id']],
  entities: [['id'], ['name']],
  links: [['src_kind', 'src_id', 'rel', 'dst_kind', 'dst_id']],
  reviews: [['id'], ['ref'], ['task_id', 'cycle']],
  review_findings: [['id'], ['review_ref', 'fingerprint']],
  review_refutations: [['id'], ['finding_id', 'refuter', 'round']],
  review_checks: [['id']],
  review_coverage: [['id'], ['review_ref', 'round', 'lens']],
  review_criteria: [['id'], ['review_ref', 'criterion_ref']],
}

type TableMeta = {
  columns: string[]
  defaults: Map<string, unknown>
  nullable: Set<string>
}

export { currentSchemaVersion }

export function exportHarness(db: DatabaseSync): HarnessDump {
  return withReadTransaction(db, () => {
    const rows = (sql: string): DumpRow[] => db.prepare(sql).all() as unknown as DumpRow[]
    const project = getProjectIdentity(db)
    return {
      format: DUMP_FORMAT,
      schemaVersion: currentSchemaVersion(),
      exportedAt: nowIso(),
      project: { id: project.id, name: project.name, createdAt: project.createdAt },
      tasks: rows('SELECT * FROM tasks ORDER BY id'),
      task_claims: rows('SELECT * FROM task_claims ORDER BY task_id'),
      task_deps: rows('SELECT * FROM task_deps ORDER BY task_id, depends_on'),
      task_dep_history: rows(
        'SELECT * FROM task_dep_history ORDER BY task_id, depends_on, released_at',
      ),
      task_tombstones: rows('SELECT * FROM task_tombstones ORDER BY id'),
      task_allocator: rows('SELECT * FROM task_allocator ORDER BY id'),
      task_id_anomalies: rows('SELECT * FROM task_id_anomalies ORDER BY id'),
      readiness_checks: rows('SELECT * FROM readiness_checks ORDER BY task_id, revision'),
      readiness_requirement_snapshots: rows(
        'SELECT * FROM readiness_requirement_snapshots ORDER BY task_id, revision, req_ref',
      ),
      requirements: rows(
        'SELECT * FROM requirements ORDER BY CAST(substr(ref, 2) AS INTEGER), ref',
      ),
      task_criteria: rows('SELECT * FROM task_criteria ORDER BY task_id, position, ref'),
      sessions: rows('SELECT * FROM sessions ORDER BY id'),
      session_checkpoints: rows('SELECT * FROM session_checkpoints ORDER BY id'),
      session_refs: rows('SELECT * FROM session_refs ORDER BY session_id, ref'),
      session_close_requests: rows(
        'SELECT * FROM session_close_requests ORDER BY session_id, idempotency_key',
      ),
      decisions: rows('SELECT * FROM decisions ORDER BY id'),
      session_log: rows('SELECT * FROM session_log ORDER BY id'),
      handoff_sections: rows('SELECT * FROM handoff_sections ORDER BY position, name'),
      plan_sections: rows('SELECT * FROM plan_sections ORDER BY position, id'),
      facts: rows('SELECT * FROM facts ORDER BY id'),
      fact_confirmations: rows('SELECT * FROM fact_confirmations ORDER BY id'),
      fact_events: rows('SELECT * FROM fact_events ORDER BY id'),
      entities: rows('SELECT * FROM entities ORDER BY id'),
      links: rows('SELECT * FROM links ORDER BY created_at, src_kind, src_id, rel'),
      reviews: rows('SELECT * FROM reviews ORDER BY id'),
      review_findings: rows('SELECT * FROM review_findings ORDER BY id'),
      review_refutations: rows('SELECT * FROM review_refutations ORDER BY id'),
      review_checks: rows('SELECT * FROM review_checks ORDER BY id'),
      review_coverage: rows('SELECT * FROM review_coverage ORDER BY id'),
      review_criteria: rows('SELECT * FROM review_criteria ORDER BY id'),
    }
  })
}

export function ensureFtsParity(db: DatabaseSync): void {
  const factIds = (
    db.prepare('SELECT id FROM facts ORDER BY id').all() as unknown as { id: number }[]
  ).map((row) => row.id)
  db.exec("INSERT INTO facts_fts (facts_fts) VALUES ('rebuild')")
  const indexedIds = (
    db.prepare('SELECT rowid AS id FROM facts_fts_docsize ORDER BY rowid').all() as unknown as {
      id: number
    }[]
  ).map((row) => row.id)
  if (
    indexedIds.length !== factIds.length ||
    indexedIds.some((id, index) => id !== factIds[index])
  ) {
    throw new HarnessError(
      'invalid',
      `restored FTS index mismatch after rebuild (${indexedIds.length} indexed rows for ${factIds.length} facts); restore the backup again`,
    )
  }
  try {
    db.exec("INSERT INTO facts_fts (facts_fts) VALUES ('integrity-check')")
  } catch {
    throw new HarnessError(
      'invalid',
      'restored FTS index failed its integrity check after rebuild; restore the backup again',
    )
  }
}

function normalizeClaimRowForRestore(row: DumpRow, fallbackAt?: string): DumpRow {
  if (row.state !== 'active') return row
  return {
    ...row,
    state: 'invalidated',
    invalidated_at:
      typeof row.expires_at === 'string' && row.expires_at.length > 0
        ? row.expires_at
        : (fallbackAt ?? null),
    invalidated_reason: 'restored',
  }
}

function normalizeClaimsForRestore(dump: HarnessDumpInput, at: string): HarnessDumpInput {
  if (!Array.isArray(dump.task_claims)) return dump
  return {
    ...dump,
    task_claims: dump.task_claims.map((row) => normalizeClaimRowForRestore(row, at)),
  }
}

function normalizeDumpForRestore(dump: HarnessDumpInput, at: string): HarnessDumpInput {
  const restored = normalizeClaimsForRestore(dump, at)
  return {
    ...restored,
    facts: Array.isArray(restored.facts)
      ? restored.facts.map((row) => normalizeFactRowForImport(row))
      : restored.facts,
    fact_events: Array.isArray(restored.fact_events)
      ? restored.fact_events.map((row) => normalizeFactEventRowForImport(row))
      : restored.fact_events,
  }
}

function normalizeFactRowForImport(row: DumpRow): DumpRow {
  const out: DumpRow = { ...row }
  for (const field of ['subject', 'attribute', 'value', 'environment'] as const) {
    const value = out[field]
    if (typeof value !== 'string') continue
    try {
      out[field] = normalizeConflictField(value, field) ?? null
    } catch {
      out[field] = value
    }
  }
  return out
}

function normalizeFactEventRowForImport(row: DumpRow): DumpRow {
  const out: DumpRow = { ...row }
  if (typeof out.fact_ref === 'string') out.fact_ref = out.fact_ref.trim()
  if (typeof out.action === 'string') out.action = out.action.trim().toLowerCase()
  if (typeof out.target_ref === 'string') {
    const trimmed = out.target_ref.trim()
    out.target_ref = trimmed.length === 0 ? null : trimmed
  }
  if (typeof out.note === 'string') out.note = out.note.trim()
  if (typeof out.origin === 'string') out.origin = out.origin.trim().toLowerCase()
  if (typeof out.created_at === 'string') out.created_at = out.created_at.trim()
  if (typeof out.environment === 'string') {
    const raw = out.environment
    try {
      out.environment = normalizeConflictField(raw, 'environment') ?? null
    } catch {
      out.environment = raw
    }
  }
  return out
}

function invalidateActiveClaims(db: DatabaseSync): void {
  db.prepare(
    `UPDATE task_claims
     SET state = 'invalidated',
         invalidated_at = COALESCE(expires_at, invalidated_at),
         invalidated_reason = 'restored'
     WHERE state = 'active'`,
  ).run()
}

function validateTaskClaimRows(
  rows: readonly DumpRow[],
  tasks: Map<string, { archived: boolean }>,
  requireTaskRef: (
    value: unknown,
    label: string,
    options?: { nullable?: boolean; actualOnly?: boolean; source?: string },
  ) => string | null,
): void {
  for (const [index, row] of rows.entries()) {
    const where = `task_claims[${index}]`
    const taskId = requireTaskRef(row.task_id, `${where}.task_id`, { actualOnly: true }) as string
    if (!tasks.has(taskId)) {
      throw new HarnessError('not-found', `${where}: task "${taskId}" does not exist`)
    }
    if (typeof row.owner !== 'string') {
      throw new HarnessError('invalid', `${where}: owner must be a non-empty safe label string`)
    }
    assertSafeLabel(row.owner, `${where}.owner`, 200)
    if (typeof row.token !== 'string' || row.token.trim().length === 0 || row.token.length > 200) {
      throw new HarnessError(
        'invalid',
        `${where}: token must be a non-empty string up to 200 chars`,
      )
    }
    if (row.state !== 'active' && row.state !== 'released' && row.state !== 'invalidated') {
      throw new HarnessError('invalid', `${where}: state must be active, released or invalidated`)
    }
    if (
      typeof row.ttl_ms !== 'number' ||
      !Number.isSafeInteger(row.ttl_ms) ||
      row.ttl_ms < 1 ||
      row.ttl_ms > 24 * 60 * 60 * 1000
    ) {
      throw new HarnessError('invalid', `${where}: ttl_ms must be an integer 1-86400000`)
    }
    for (const field of ['claimed_at', 'renewed_at', 'expires_at'] as const) {
      const value = row[field]
      if (typeof value !== 'string' || Number.isNaN(Date.parse(value))) {
        throw new HarnessError('invalid', `${where}: ${field} must be an ISO timestamp`)
      }
    }
    for (const field of ['released_at', 'invalidated_at'] as const) {
      const value = row[field]
      if (
        value !== null &&
        value !== undefined &&
        (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
      ) {
        throw new HarnessError('invalid', `${where}: ${field} must be null or an ISO timestamp`)
      }
    }
    if (
      row.invalidated_reason !== null &&
      row.invalidated_reason !== undefined &&
      (typeof row.invalidated_reason !== 'string' || row.invalidated_reason.trim().length === 0)
    ) {
      throw new HarnessError(
        'invalid',
        `${where}: invalidated_reason must be null or a non-empty string`,
      )
    }
  }
}

function validateHandoffRows(
  rows: readonly DumpRow[],
  tasks: Map<string, { archived: boolean }>,
  tombstoneIds: Set<string>,
): void {
  for (const [index, row] of rows.entries()) {
    const where = `handoff_sections[${index}]`
    const scopeKind = row.scope_kind
    if (
      scopeKind !== 'global' &&
      scopeKind !== 'project' &&
      scopeKind !== 'task' &&
      scopeKind !== 'worktree'
    ) {
      throw new HarnessError(
        'invalid',
        `${where}: scope_kind must be global, project, task or worktree`,
      )
    }
    if (typeof row.scope_id !== 'string') {
      throw new HarnessError('invalid', `${where}: scope_id must be a string`)
    }
    if (scopeKind === 'global' && row.scope_id !== '') {
      throw new HarnessError('invalid', `${where}: global scope_id must be empty`)
    }
    if (scopeKind === 'project' || scopeKind === 'worktree') {
      if (row.scope_id.trim().length === 0) {
        throw new HarnessError('invalid', `${where}: ${scopeKind} scope_id must be non-empty`)
      }
      assertSafeLabel(row.scope_id, `${where}.scope_id`, 200)
    }
    if (scopeKind === 'task') {
      if (typeof row.scope_id !== 'string' || !TASK_ID_PATTERN.test(row.scope_id)) {
        throw new HarnessError(
          'invalid',
          `${where}: task scope_id "${String(row.scope_id)}" is not a valid task id`,
        )
      }
      if (!tasks.has(row.scope_id) && !tombstoneIds.has(row.scope_id)) {
        throw new HarnessError(
          'not-found',
          `task "${row.scope_id}" does not exist — ${where}.scope_id references a missing task; restore the task or remove the scoped handoff row before retrying`,
        )
      }
    }
    if (typeof row.name !== 'string' || !HANDOFF_SECTION_PATTERN.test(row.name)) {
      throw new HarnessError('invalid', `${where}: name is not a valid handoff section name`)
    }
    if (typeof row.body !== 'string') {
      throw new HarnessError('invalid', `${where}: body must be a string`)
    }
    if (row.body.length > MAX_HANDOFF_BODY_LENGTH) {
      throw new HarnessError(
        'invalid',
        `${where}: body is ${row.body.length} characters; limit ${MAX_HANDOFF_BODY_LENGTH}`,
      )
    }
    if (typeof row.position !== 'number' || !Number.isFinite(row.position)) {
      throw new HarnessError('invalid', `${where}: position must be a finite number`)
    }
    if (
      typeof row.revision !== 'number' ||
      !Number.isSafeInteger(row.revision) ||
      row.revision < 1
    ) {
      throw new HarnessError('invalid', `${where}: revision must be a positive integer`)
    }
    if (row.deleted !== 0 && row.deleted !== 1) {
      throw new HarnessError('invalid', `${where}: deleted must be 0 or 1`)
    }
    if (scopeKind === 'task' && row.deleted !== 1) {
      const taskInfo = tasks.get(row.scope_id)
      if (taskInfo === undefined || taskInfo.archived) {
        throw new HarnessError(
          'conflict',
          `${where}: live task-scoped handoff row references archived or missing task "${row.scope_id}"; retire the row (deleted=1) or restore the task before retrying — no changes were written`,
        )
      }
    }
    if (typeof row.updated_at !== 'string' || Number.isNaN(Date.parse(row.updated_at))) {
      throw new HarnessError('invalid', `${where}: updated_at must be an ISO timestamp`)
    }
    if (
      row.deleted_reason !== null &&
      row.deleted_reason !== undefined &&
      (typeof row.deleted_reason !== 'string' || row.deleted_reason.trim().length === 0)
    ) {
      throw new HarnessError(
        'invalid',
        `${where}: deleted_reason must be null or a non-empty string`,
      )
    }
  }
}

export function importHarness(
  db: DatabaseSync,
  dump: HarnessDumpInput,
  mode: ImportMode,
  options: ImportOptions = {},
): ImportResult {
  if (mode !== 'replace' && mode !== 'merge' && mode !== 'preview') {
    throw new HarnessError('invalid', `unknown import mode "${String(mode)}"`)
  }
  if (dump.format !== DUMP_FORMAT) {
    throw new HarnessError(
      'invalid',
      `dump format "${dump.format}" is not ${DUMP_FORMAT}; pass a dump exported by harness_export from this server, or restore from a valid backup — no changes were written`,
    )
  }
  const expected = currentSchemaVersion()
  if (dump.schemaVersion !== expected) {
    const relation = dump.schemaVersion < expected ? 'older than' : 'newer than'
    const recovery =
      dump.schemaVersion < expected
        ? `this server supports schema ${expected}; upgrade the server to a version that supports schema ${expected} after exporting a fresh dump from this server, or restore with a server that supports schema ${dump.schemaVersion}`
        : `this server supports schema ${expected}; upgrade this server to a version that supports schema ${dump.schemaVersion}, or restore with that newer server after keeping a pre-upgrade backup`
    throw new HarnessError(
      'invalid',
      `dump schema version ${dump.schemaVersion} is ${relation} this server (${expected}); ${recovery} — no changes were written`,
    )
  }
  const sourceProject = assertProjectIdentity(dump.project)
  const restoreDump = normalizeDumpForRestore(dump, nowIso())
  if (mode === 'preview') {
    return withReadTransaction(db, () => {
      if (options.confirmProjectId !== undefined && options.confirmProjectId !== sourceProject.id) {
        throw new HarnessError(
          'conflict',
          `confirmProjectId "${options.confirmProjectId}" does not match dump project id "${sourceProject.id}"; no changes were written`,
        )
      }
      const meta = loadTableMeta(db)
      return analyzeMerge(db, restoreDump, sourceProject, meta, 'preview').result
    })
  }
  return withTransaction(db, () => {
    const targetProject = getProjectIdentity(db)
    if (options.confirmProjectId !== undefined && options.confirmProjectId !== sourceProject.id) {
      throw new HarnessError(
        'conflict',
        `confirmProjectId "${options.confirmProjectId}" does not match dump project id "${sourceProject.id}"; no changes were written`,
      )
    }
    const targetNonEmpty = hasExistingContent(db)
    if (mode === 'replace') {
      if (
        targetNonEmpty &&
        targetProject.id !== sourceProject.id &&
        options.confirmProjectId === undefined
      ) {
        throw new HarnessError(
          'conflict',
          `project identity mismatch: target store is project "${targetProject.id}" with existing history (${describeTarget(db)}); dump is project "${sourceProject.id}". Replacing would overwrite the target under a different identity. Pass confirmProjectId: "${sourceProject.id}" to confirm, or restore into an empty DATA_DIR. No changes were written.`,
        )
      }
      validateDumpTables(restoreDump)
      return wipeAndInsert(db, restoreDump, sourceProject, 'replace')
    }
    if (!targetNonEmpty) {
      validateDumpTables(restoreDump)
      return wipeAndInsert(db, restoreDump, sourceProject, 'merge')
    }
    if (targetProject.id !== sourceProject.id) {
      throw new HarnessError(
        'conflict',
        `cannot merge unrelated project histories: target store is project "${targetProject.id}" with existing history (${describeTarget(db)}) and dump is project "${sourceProject.id}". Merge only combines compatible histories with the same project UUID — no changes were written. Use mode "replace" with confirmProjectId: "${sourceProject.id}" to overwrite the target, or restore into an empty DATA_DIR.`,
      )
    }
    const meta = loadTableMeta(db)
    const plan = analyzeMerge(db, restoreDump, sourceProject, meta, 'merge')
    for (const table of INSERT_ORDER) {
      for (const row of plan.newRows[table]) {
        try {
          insertRow(db, table, row)
        } catch (error) {
          if (error instanceof HarnessError) throw error
          throw new HarnessError(
            'invalid',
            `import failed on table "${table}": ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
    if (plan.allocatorAdvance !== null) {
      db.prepare(
        `INSERT INTO task_allocator (id, last_number) VALUES (1, ?)
         ON CONFLICT(id) DO UPDATE SET last_number = MAX(last_number, excluded.last_number)`,
      ).run(plan.allocatorAdvance)
    }
    invalidateActiveClaims(db)
    validateReadinessRows(db, dump.readiness_checks)
    backfillTaskHistory(db)
    ensureFtsParity(db)
    return { ...plan.result, mode: 'merge', conflictDetails: [] }
  })
}

function wipeAndInsert(
  db: DatabaseSync,
  dump: HarnessDumpInput,
  sourceProject: ProjectIdentity,
  mode: 'replace' | 'merge',
): ImportResult {
  const result = emptyResult(mode)
  for (const table of DELETE_ORDER) db.exec(`DELETE FROM ${table}`)
  for (const table of INSERT_ORDER) {
    let ins = 0
    let skip = 0
    for (const row of dump[table]) {
      try {
        if (insertRow(db, table, row) > 0) ins += 1
        else skip += 1
      } catch (error) {
        if (error instanceof HarnessError) throw error
        throw new HarnessError(
          'invalid',
          `import failed on table "${table}": ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    result.inserted[table] = ins
    result.skipped[table] = skip
  }
  replaceProjectIdentity(db, sourceProject)
  validateReadinessRows(db, dump.readiness_checks)
  backfillTaskHistory(db)
  ensureFtsParity(db)
  return result
}

function emptyResult(mode: ImportMode): ImportResult {
  const zeros = (): Record<string, number> =>
    Object.fromEntries(DUMP_TABLES.map((table) => [table, 0]))
  return {
    mode,
    inserted: zeros(),
    skipped: zeros(),
    updated: zeros(),
    conflicts: zeros(),
    conflictDetails: [],
  }
}

function hasExistingContent(db: DatabaseSync): boolean {
  for (const table of CONTENT_TABLES) {
    if (db.prepare(`SELECT 1 FROM ${table} LIMIT 1`).get() !== undefined) return true
  }
  const allocator = db.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get() as
    | { last_number: number }
    | undefined
  return allocator !== undefined && allocator.last_number >= 0
}

function describeTarget(db: DatabaseSync): string {
  const tables = ['tasks', 'facts', 'reviews', 'decisions', 'plan_sections'] as const
  const parts: string[] = []
  for (const table of tables) {
    const count = (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n
    if (count > 0) parts.push(`${table}=${count}`)
  }
  return parts.length === 0 ? 'historical rows present' : parts.join(', ')
}

function loadTableMeta(db: DatabaseSync): Record<DumpTable, TableMeta> {
  const result = {} as Record<DumpTable, TableMeta>
  for (const table of DUMP_TABLES) {
    const info = db.prepare(`PRAGMA table_info(${table})`).all() as unknown as {
      name: string
      notnull: number
      dflt_value: string | null
    }[]
    const defaults = new Map<string, unknown>()
    const nullable = new Set<string>()
    for (const column of info) {
      if (column.dflt_value !== null) {
        const parsed = parseDefault(column.dflt_value)
        if (parsed !== undefined) defaults.set(column.name, parsed)
      }
      if (column.notnull === 0) nullable.add(column.name)
    }
    result[table] = { columns: info.map((column) => column.name), defaults, nullable }
  }
  return result
}

function parseDefault(raw: string): unknown {
  if (/^null$/i.test(raw)) return null
  if (/^'.*'$/.test(raw)) return raw.slice(1, -1).replace(/''/g, "'")
  if (raw === 'true') return 1
  if (raw === 'false') return 0
  const numeric = Number(raw)
  if (raw.trim().length > 0 && !Number.isNaN(numeric)) return numeric
  return undefined
}

function normalizeValue(value: unknown): unknown {
  if (typeof value === 'boolean') return value ? 1 : 0
  if (typeof value === 'bigint') return Number(value)
  return value
}

function canonicalRow(meta: TableMeta, row: DumpRow): DumpRow {
  const values: DumpRow = {}
  for (const column of meta.columns) {
    if (Object.hasOwn(row, column)) {
      values[column] = normalizeValue(row[column])
    } else if (meta.defaults.has(column)) {
      values[column] = normalizeValue(meta.defaults.get(column))
    } else {
      values[column] = meta.nullable.has(column) ? null : undefined
    }
  }
  return values
}

function groupKey(group: readonly string[], row: DumpRow): string {
  return JSON.stringify(
    group.map((column) => {
      const value = row[column]
      return value === undefined ? null : value
    }),
  )
}

function keyGroupLabel(group: readonly string[], row: DumpRow): string {
  return group
    .map((column) => {
      const value = row[column]
      return `${column}=${JSON.stringify(value === undefined ? null : value)}`
    })
    .join(', ')
}

function rowsEqual(meta: TableMeta, left: DumpRow, right: DumpRow): boolean {
  return meta.columns.every((column) => left[column] === right[column])
}

function differingColumns(meta: TableMeta, left: DumpRow, right: DumpRow): string[] {
  return meta.columns.filter((column) => left[column] !== right[column])
}

function readAllTables(db: DatabaseSync): DumpTables {
  const tables = {} as DumpTables
  for (const table of DUMP_TABLES) {
    tables[table] = db.prepare(`SELECT * FROM ${table}`).all() as unknown as DumpRow[]
  }
  return tables
}

function analyzeMerge(
  db: DatabaseSync,
  dump: HarnessDumpInput,
  sourceProject: ProjectIdentity,
  meta: Record<DumpTable, TableMeta>,
  mode: 'merge' | 'preview',
): MergePlan {
  const result = emptyResult(mode)
  const conflicts: ImportConflict[] = []
  const newRows = {} as Record<DumpTable, DumpRow[]>
  for (const table of DUMP_TABLES) newRows[table] = []
  let allocatorAdvance: number | null = null
  const addConflict = (table: string, key: string, reason: string): void => {
    result.conflicts[table] = (result.conflicts[table] ?? 0) + 1
    conflicts.push({ table, key, reason })
  }
  const targetProject = getProjectIdentity(db)
  const targetEmpty = !hasExistingContent(db)
  if (!targetEmpty && targetProject.id !== sourceProject.id) {
    const reason = `unrelated project identity: target store is project "${targetProject.id}" and dump is project "${sourceProject.id}"; merge only combines compatible histories with the same project UUID — no changes were written. Use mode "replace" with confirmProjectId: "${sourceProject.id}" to overwrite the target, or restore into an empty DATA_DIR.`
    if (mode === 'merge') {
      throw new HarnessError('conflict', `cannot merge ${reason}`)
    }
    addConflict('project', 'project.id', reason)
  }
  const previewIssues: RowIssues =
    mode === 'preview' ? collectPreviewRowIssues(dump, previewAnomalyIndex(dump)) : new Map()
  for (const [table, issues] of previewIssues) {
    for (const [index, reason] of issues) {
      addConflict(table, `${table}[${index}]`, reason)
    }
  }
  if (mode === 'merge') {
    validateDumpTables(dump)
  } else if (previewIssues.size === 0) {
    try {
      validateDumpTables(dump)
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      addConflict(
        tableFromValidationError(error.message),
        'dump',
        `${error.code}: ${error.message}`,
      )
    }
  }
  if (targetEmpty) {
    for (const table of DUMP_TABLES) {
      const issues = previewIssues.get(table)
      const rows =
        issues === undefined ? dump[table] : dump[table].filter((_, index) => !issues.has(index))
      result.inserted[table] = rows.length
      newRows[table] = [...rows]
    }
    return finishPlan(result, newRows, conflicts, allocatorAdvance)
  }
  const targetTables = readAllTables(db)
  const targetCanonical = {} as Record<DumpTable, DumpRow[]>
  for (const table of DUMP_TABLES) {
    targetCanonical[table] = targetTables[table].map((row) => {
      const canonical = canonicalRow(meta[table], row)
      return table === 'task_claims' ? normalizeClaimRowForRestore(canonical) : canonical
    })
    const keyGroups = TABLE_KEYS[table]
    const indexes = keyGroups.map((group) => {
      const map = new Map<string, number[]>()
      for (const [index, row] of targetCanonical[table].entries()) {
        const key = groupKey(group, row)
        const list = map.get(key) ?? []
        list.push(index)
        map.set(key, list)
      }
      return map
    })
    const issuesForTable = previewIssues.get(table)
    for (const [index, rawRow] of dump[table].entries()) {
      if (issuesForTable?.has(index) === true) continue
      const row = canonicalRow(meta[table], rawRow)
      const matched = new Set<number>()
      for (const [groupIndex, group] of keyGroups.entries()) {
        const key = groupKey(group, row)
        for (const targetIndex of indexes[groupIndex]?.get(key) ?? []) {
          matched.add(targetIndex)
        }
      }
      if (matched.size === 0) {
        result.inserted[table] = (result.inserted[table] ?? 0) + 1
        newRows[table].push(rawRow)
        continue
      }
      if (table === 'task_allocator') {
        const targetIndex = [...matched][0] as number
        const existing = targetCanonical[table][targetIndex] as DumpRow
        const incomingLast = row.last_number
        const targetLast = existing.last_number
        if (
          typeof incomingLast === 'number' &&
          typeof targetLast === 'number' &&
          incomingLast > targetLast
        ) {
          result.updated[table] = (result.updated[table] ?? 0) + 1
          allocatorAdvance =
            allocatorAdvance === null ? incomingLast : Math.max(allocatorAdvance, incomingLast)
        } else {
          result.skipped[table] = (result.skipped[table] ?? 0) + 1
        }
        continue
      }
      const key = keyGroupLabel(keyGroups[0] ?? ['id'], row)
      if (matched.size > 1) {
        addConflict(
          table,
          key,
          `${table}[${index}] matches multiple target rows by unique keys; the histories have ambiguous identities for this row — reconcile them or restore with mode "replace"`,
        )
        continue
      }
      const targetIndex = [...matched][0] as number
      const existing = targetCanonical[table][targetIndex] as DumpRow
      const keyMismatch = keyGroups.some(
        (group) => groupKey(group, row) !== groupKey(group, existing),
      )
      if (keyMismatch) {
        addConflict(
          table,
          key,
          `${table}[${index}] collides with a target row on one unique key but differs on another (${keyGroupLabel(keyGroups[0] ?? ['id'], existing)} vs ${keyGroupLabel(keyGroups[0] ?? ['id'], row)}); merge cannot prove a single history`,
        )
        continue
      }
      if (rowsEqual(meta[table], row, existing)) {
        result.skipped[table] = (result.skipped[table] ?? 0) + 1
        continue
      }
      const fields = differingColumns(meta[table], row, existing)
      addConflict(
        table,
        key,
        `divergent ${table} row for ${key}: target and dump disagree on ${fields.join(', ')}; merge refuses to overwrite or combine divergent histories — reconcile the histories or restore with mode "replace"`,
      )
    }
  }
  const ancestryIds = new Set<string>()
  for (const row of [...targetTables.tasks, ...dump.tasks]) {
    if (typeof row.id === 'string') ancestryIds.add(row.id)
  }
  for (const row of [...targetTables.task_tombstones, ...dump.task_tombstones]) {
    if (typeof row.id === 'string') ancestryIds.add(row.id)
  }
  const byNumber = new Map<number, Set<string>>()
  for (const id of ancestryIds) {
    const match = /^T(\d{1,4})$/.exec(id)
    if (match === null) continue
    const number = Number(match[1])
    const group = byNumber.get(number) ?? new Set<string>()
    group.add(id)
    byNumber.set(number, group)
  }
  for (const [number, ids] of byNumber) {
    if (ids.size < 2) continue
    const reason = `ambiguous task ancestry: task ids ${[...ids].sort().join(', ')} all represent numeric identity ${number}; merge refuses to guess which historical task is meant — reconcile the aliases or restore with mode "replace"`
    if (mode === 'merge') {
      throw new HarnessError('conflict', reason)
    }
    addConflict('ancestry', `T${number}`, reason)
  }
  if (mode === 'merge' && conflicts.length > 0) {
    const details = conflicts
      .slice(0, 3)
      .map((conflict) => `${conflict.table} ${conflict.key}: ${conflict.reason}`)
      .join(' | ')
    const extra = conflicts.length > 3 ? ` (+${conflicts.length - 3} more)` : ''
    throw new HarnessError(
      'conflict',
      `merge rejected with ${conflicts.length} conflict(s): ${details}${extra}. No changes were written.`,
    )
  }
  if (mode === 'merge') {
    const combined = {} as DumpTables
    for (const table of DUMP_TABLES) {
      combined[table] = [...targetTables[table], ...newRows[table]]
    }
    validateDumpTables(combined)
  } else {
    applyCombinedPreviewChecks(targetTables, newRows, result, addConflict)
  }
  return finishPlan(result, newRows, conflicts, allocatorAdvance)
}

function applyCombinedPreviewChecks(
  targetTables: DumpTables,
  newRows: Record<DumpTable, DumpRow[]>,
  result: ImportResult,
  addConflict: (table: string, key: string, reason: string) => void,
): void {
  const removeIncoming = (
    table: DumpTable,
    predicate: (row: DumpRow) => boolean,
    reason: string,
  ): void => {
    const kept: DumpRow[] = []
    let removed = 0
    for (const row of newRows[table]) {
      if (predicate(row)) {
        removed += 1
        addConflict(table, `merged ${table}`, reason)
      } else {
        kept.push(row)
      }
    }
    if (removed === 0) return
    newRows[table] = kept
    result.inserted[table] = Math.max(0, (result.inserted[table] ?? 0) - removed)
  }
  const combinedRows = (table: DumpTable): DumpRow[] => [...targetTables[table], ...newRows[table]]
  const dependencyEdges = new Map<string, string[]>()
  for (const row of combinedRows('task_deps')) {
    if (typeof row.task_id !== 'string' || typeof row.depends_on !== 'string') continue
    const list = dependencyEdges.get(row.task_id) ?? []
    list.push(row.depends_on)
    dependencyEdges.set(row.task_id, list)
  }
  const dependencyCycles = findCycleNodes(dependencyEdges)
  if (dependencyCycles.size > 0) {
    const path = detectCycle(dependencyEdges)
    const reason = `task_deps cycle${path === null ? '' : `: ${path.join(' → ')}`}; remove one edge before retrying`
    removeIncoming(
      'task_deps',
      (row) => {
        if (typeof row.task_id !== 'string' || typeof row.depends_on !== 'string') return false
        const component = dependencyCycles.get(row.task_id)
        return component !== undefined && component === dependencyCycles.get(row.depends_on)
      },
      reason,
    )
  }
  const factEdges = new Map<string, string[]>()
  for (const row of combinedRows('facts')) {
    if (typeof row.ref !== 'string' || typeof row.supersedes !== 'string') continue
    factEdges.set(row.ref, [row.supersedes])
  }
  const factCycles = findCycleNodes(factEdges)
  if (factCycles.size > 0) {
    const path = detectCycle(factEdges)
    const reason = `facts supersedes cycle${path === null ? '' : `: ${path.join(' → ')}`}; break the supersession cycle before retrying`
    removeIncoming('facts', (row) => typeof row.ref === 'string' && factCycles.has(row.ref), reason)
  }
  const decisionEdges = new Map<string, string[]>()
  for (const row of combinedRows('decisions')) {
    if (typeof row.ref !== 'string' || typeof row.supersedes !== 'string') continue
    decisionEdges.set(row.ref, [row.supersedes])
  }
  const decisionCycles = findCycleNodes(decisionEdges)
  if (decisionCycles.size > 0) {
    const path = detectCycle(decisionEdges)
    const reason = `decisions supersedes cycle${path === null ? '' : `: ${path.join(' → ')}`}; break the supersession cycle before retrying`
    removeIncoming(
      'decisions',
      (row) => typeof row.ref === 'string' && decisionCycles.has(row.ref),
      reason,
    )
  }
  while (true) {
    const combined = {} as DumpTables
    for (const table of DUMP_TABLES) {
      combined[table] = [...targetTables[table], ...newRows[table]]
    }
    try {
      validateDumpTables(combined)
      return
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      const location = combinedErrorLocation(error.message)
      if (location !== null) {
        const targetLength = targetTables[location.table].length
        if (location.index >= targetLength) {
          const incomingIndex = location.index - targetLength
          if (newRows[location.table][incomingIndex] !== undefined) {
            newRows[location.table].splice(incomingIndex, 1)
            result.inserted[location.table] = Math.max(
              0,
              (result.inserted[location.table] ?? 0) - 1,
            )
            addConflict(
              location.table,
              `${location.table}[${incomingIndex}]`,
              `${error.code}: ${error.message}`,
            )
            continue
          }
        }
      }
      addConflict(
        tableFromValidationError(error.message),
        'merged',
        `${error.code}: ${error.message}`,
      )
      return
    }
  }
}

function combinedErrorLocation(message: string): { table: DumpTable; index: number } | null {
  for (const table of [...DUMP_TABLES].sort((left, right) => right.length - left.length)) {
    const marker = `${table}[`
    const position = message.indexOf(marker)
    if (position < 0) continue
    const suffix = message.slice(position + marker.length)
    const match = /^(\d+)\]/.exec(suffix)
    if (match !== null) return { table, index: Number(match[1]) }
  }
  return null
}

function finishPlan(
  result: ImportResult,
  newRows: Record<DumpTable, DumpRow[]>,
  conflicts: ImportConflict[],
  allocatorAdvance: number | null,
): MergePlan {
  if (result.mode === 'preview') {
    result.conflictDetails = conflicts.slice(0, CONFLICT_SAMPLE_LIMIT)
  }
  return { result, newRows, conflicts, allocatorAdvance }
}

export type DumpIssue = {
  table: DumpTable
  index: number
  reason: string
}

export function diagnoseDumpIssues(dump: HarnessDumpInput): DumpIssue[] {
  const tables = dump as unknown as DumpTables
  const issues = collectPreviewRowIssues(tables, previewAnomalyIndex(tables))
  const flat: DumpIssue[] = []
  for (const [table, rows] of issues) {
    for (const [index, reason] of rows) flat.push({ table, index, reason })
  }
  flat.sort((left, right) =>
    left.table < right.table ? -1 : left.table > right.table ? 1 : left.index - right.index,
  )
  return flat
}

function validateDumpTables(tables: DumpTables): void {
  validateRowUniqueness(tables)
  validateAnomalyRows(tables.task_id_anomalies)
  const anomalyIndex = buildAnomalyIndex(tables.task_id_anomalies)
  const anomalyAllows = (source: string, value: unknown): boolean => {
    if (value === null || value === undefined) return false
    const key = typeof value === 'string' ? value : String(value)
    return anomalyIndex.get(source)?.has(key) === true
  }
  validateTombstoneRows(tables.task_tombstones)
  validateAllocatorRows(tables.task_allocator)
  const tasks = new Map<string, { archived: boolean }>()
  for (const [index, row] of tables.tasks.entries()) {
    const where = `tasks[${index}]`
    if (typeof row.id !== 'string' || row.id.trim().length === 0) {
      throw new HarnessError('invalid', `${where}: id must be a non-empty string`)
    }
    if (tasks.has(row.id)) {
      throw new HarnessError('invalid', `${where}: duplicate task id "${row.id}"`)
    }
    const archivedValue = row.archived_at
    if (
      archivedValue !== null &&
      archivedValue !== undefined &&
      (typeof archivedValue !== 'string' || Number.isNaN(Date.parse(archivedValue)))
    ) {
      throw new HarnessError('invalid', `${where}: archived_at must be null or an ISO timestamp`)
    }
    tasks.set(row.id, {
      archived: typeof archivedValue === 'string' && archivedValue.length > 0,
    })
  }
  const tombstoneIds = new Set<string>()
  for (const row of tables.task_tombstones) {
    if (typeof row.id === 'string') tombstoneIds.add(row.id)
  }
  const facts = new Map<string, DumpRow>()
  for (const [index, row] of tables.facts.entries()) {
    const where = `facts[${index}]`
    if (typeof row.ref !== 'string' || row.ref.trim().length === 0) {
      throw new HarnessError('invalid', `${where}: ref must be a non-empty string`)
    }
    if (!FACT_REF_PATTERN.test(row.ref)) {
      throw new HarnessError(
        'invalid',
        `${where}: ref "${row.ref}" is a malformed or ambiguous fact reference; use an F-ref like F12`,
      )
    }
    facts.set(row.ref, row)
  }
  const decisions = new Map<string, DumpRow>()
  for (const [index, row] of tables.decisions.entries()) {
    const where = `decisions[${index}]`
    if (typeof row.ref !== 'string' || row.ref.trim().length === 0) {
      throw new HarnessError('invalid', `${where}: ref must be a non-empty string`)
    }
    if (!DECISION_REF_PATTERN.test(row.ref)) {
      throw new HarnessError(
        'invalid',
        `${where}: ref "${row.ref}" is a malformed or ambiguous decision reference; use a D-ref like D12`,
      )
    }
    decisions.set(row.ref, row)
  }
  const planIds = new Set<string>()
  for (const [index, row] of tables.plan_sections.entries()) {
    if (typeof row.id !== 'string' || row.id.trim().length === 0) {
      throw new HarnessError('invalid', `plan_sections[${index}]: id must be a non-empty string`)
    }
    planIds.add(row.id)
  }
  const entityNames = validateEntityRows(tables.entities)
  const requirementRefs = validateRequirementRows(tables.requirements)
  const taskCriterionRefs = validateTaskCriteriaRows(tables.task_criteria, (id) => tasks.has(id))
  const requireTaskRef = (
    value: unknown,
    label: string,
    options: { nullable?: boolean; actualOnly?: boolean; source?: string } = {},
  ): string | null => {
    if (value === null || value === undefined) {
      if (options.nullable === true) return null
      throw new HarnessError(
        'invalid',
        `${label} must be a non-empty string task reference; fix the dump before retrying`,
      )
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      if (options.source !== undefined && anomalyAllows(options.source, value)) {
        return typeof value === 'string' ? value : null
      }
      throw new HarnessError(
        'invalid',
        `${label} must be a non-empty string task reference; fix the dump before retrying`,
      )
    }
    if (!TASK_ID_PATTERN.test(value)) {
      if (options.source !== undefined && anomalyAllows(options.source, value)) return value
      throw new HarnessError(
        'invalid',
        `${label} "${value}" is a malformed or ambiguous task reference; use a T<n> id or lowercase slug from the dump`,
      )
    }
    const inTasks = tasks.has(value)
    if (options.actualOnly === true) {
      if (!inTasks) {
        if (options.source !== undefined && anomalyAllows(options.source, value)) return value
        if (tombstoneIds.has(value)) {
          throw new HarnessError(
            'not-found',
            `task "${value}" does not exist — ${label} must reference an actual active or archived task row, not a tombstone; restore the missing task or remove the dangling reference before retrying`,
          )
        }
        throw new HarnessError(
          'not-found',
          `task "${value}" does not exist — ${label} references a missing task; restore the missing task or remove the dangling reference before retrying`,
        )
      }
    } else if (!inTasks && !tombstoneIds.has(value)) {
      if (options.source !== undefined && anomalyAllows(options.source, value)) return value
      throw new HarnessError(
        'not-found',
        `task "${value}" does not exist — ${label} references a missing task or historical tombstone; restore the missing task or remove the dangling reference before retrying`,
      )
    }
    return value
  }
  validateTaskClaimRows(tables.task_claims, tasks, requireTaskRef)
  validateHandoffRows(tables.handoff_sections, tasks, tombstoneIds)
  const dependencyEdges = new Map<string, string[]>()
  for (const [index, row] of tables.task_deps.entries()) {
    const taskId = requireTaskRef(row.task_id, `task_deps[${index}].task_id`, {
      actualOnly: true,
    }) as string
    const dependencyId = requireTaskRef(row.depends_on, `task_deps[${index}].depends_on`, {
      actualOnly: true,
    }) as string
    const dependent = tasks.get(taskId)
    const dependency = tasks.get(dependencyId)
    if (
      dependent !== undefined &&
      dependency !== undefined &&
      !dependent.archived &&
      dependency.archived
    ) {
      throw new HarnessError(
        'invalid',
        `task_deps[${index}]: active task "${taskId}" cannot depend on archived task "${dependencyId}"; release the edge or archive the dependent before retrying`,
      )
    }
    const list = dependencyEdges.get(taskId) ?? []
    list.push(dependencyId)
    dependencyEdges.set(taskId, list)
  }
  const dependencyCycle = detectCycle(dependencyEdges)
  if (dependencyCycle !== null) {
    throw new HarnessError(
      'dependency-cycle',
      `task_deps cycle: ${dependencyCycle.join(' → ')}; remove one edge before retrying`,
    )
  }
  for (const [index, row] of tables.task_dep_history.entries()) {
    const where = `task_dep_history[${index}]`
    requireTaskRef(row.task_id, `${where}.task_id`)
    requireTaskRef(row.depends_on, `${where}.depends_on`)
    if (typeof row.released_at !== 'string' || Number.isNaN(Date.parse(row.released_at))) {
      throw new HarnessError('invalid', `${where}: released_at must be an ISO timestamp`)
    }
    if (typeof row.reason !== 'string' || row.reason.trim().length === 0) {
      throw new HarnessError('invalid', `${where}: reason must be a non-empty string`)
    }
  }
  for (const [index, row] of tables.readiness_checks.entries()) {
    requireTaskRef(row.task_id, `readiness_checks[${index}].task_id`, {
      actualOnly: true,
      source: 'readiness',
    })
  }
  const readinessLookup: ReadinessReferenceLookup = {
    taskExists: (id) => tasks.has(id),
    tombstoneExists: (id) => tombstoneIds.has(id),
    decisionExists: (ref) => decisions.has(ref),
    factExists: (ref) => facts.has(ref),
    requirementExists: (ref) => requirementRefs.has(ref),
    criterionExists: (taskId, ref) => taskCriterionRefs.has(`${taskId}:${ref}`),
    taskIdAllowed: (value) => anomalyAllows('readiness', value),
    citationAllowed: (id) => anomalyAllows('readiness.serves', id),
    servesAnomalyAllowed: (taskId) => anomalyAllows('readiness.serves', taskId),
  }
  validateReadinessRowsAgainst(tables.readiness_checks, readinessLookup)
  validateReadinessRequirementSnapshots(
    tables.readiness_requirement_snapshots,
    (id) => tasks.has(id),
    new Set(
      tables.readiness_checks
        .filter((row) => typeof row.task_id === 'string' && typeof row.revision === 'number')
        .map((row) => `${row.task_id as string}:${row.revision as number}`),
    ),
    requirementRefs,
  )
  for (const [index, row] of tables.facts.entries()) {
    const where = `facts[${index}]`
    requireTaskRef(row.task_id, `${where}.task_id`, { nullable: true, source: 'facts' })
    const conflictProblem = factConflictProblem(index, row)
    if (conflictProblem !== null) throw new HarnessError('invalid', conflictProblem)
    const supersedes = row.supersedes
    if (supersedes !== null && supersedes !== undefined) {
      if (typeof supersedes !== 'string' || !FACT_REF_PATTERN.test(supersedes)) {
        throw new HarnessError(
          'invalid',
          `${where}: supersedes "${String(supersedes)}" must be an F-ref like F12`,
        )
      }
      if (supersedes === row.ref) {
        throw new HarnessError('invalid', `${where}: supersedes cannot reference itself`)
      }
      if (!facts.has(supersedes)) {
        throw new HarnessError(
          'not-found',
          `fact "${supersedes}" does not exist — ${where}.supersedes references a missing fact; restore the missing fact or clear supersedes before retrying`,
        )
      }
    }
  }
  for (const [index, row] of tables.decisions.entries()) {
    const where = `decisions[${index}]`
    requireTaskRef(row.task_id, `${where}.task_id`, { nullable: true, source: 'decisions' })
    const supersedes = row.supersedes
    if (supersedes !== null && supersedes !== undefined) {
      if (typeof supersedes !== 'string' || !DECISION_REF_PATTERN.test(supersedes)) {
        throw new HarnessError(
          'invalid',
          `${where}: supersedes "${String(supersedes)}" must be a D-ref like D12`,
        )
      }
      if (supersedes === row.ref) {
        throw new HarnessError('invalid', `${where}: supersedes cannot reference itself`)
      }
      if (!decisions.has(supersedes)) {
        throw new HarnessError(
          'not-found',
          `decision "${supersedes}" does not exist — ${where}.supersedes references a missing decision; restore the missing decision or clear supersedes before retrying`,
        )
      }
    }
  }
  const decisionSupersedes = new Map<string, string[]>()
  for (const row of tables.decisions) {
    if (typeof row.ref === 'string' && typeof row.supersedes === 'string') {
      decisionSupersedes.set(row.ref, [row.supersedes])
    }
  }
  const decisionCycle = detectCycle(decisionSupersedes)
  if (decisionCycle !== null) {
    throw new HarnessError(
      'invalid',
      `decisions supersedes cycle: ${decisionCycle.join(' → ')}; break the supersession cycle before retrying`,
    )
  }
  for (const [index, row] of tables.fact_confirmations.entries()) {
    const where = `fact_confirmations[${index}]`
    if (typeof row.fact_ref !== 'string' || row.fact_ref.trim().length === 0) {
      throw new HarnessError(
        'invalid',
        `${where}: fact_ref must be a non-empty string fact reference`,
      )
    }
    if (!facts.has(row.fact_ref)) {
      throw new HarnessError(
        'not-found',
        `fact "${row.fact_ref}" does not exist — ${where}.fact_ref references a missing fact; restore the missing fact or remove the dangling confirmation before retrying`,
      )
    }
    if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
      throw new HarnessError('invalid', `${where}: id must be an integer`)
    }
    if (typeof row.confirmed_at !== 'string' || Number.isNaN(Date.parse(row.confirmed_at))) {
      throw new HarnessError('invalid', `${where}: confirmed_at must be an ISO timestamp`)
    }
  }
  for (const [index, row] of tables.fact_events.entries()) {
    const problem = factEventRowProblem(index, row, facts)
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
  const factSupersedes = new Map<string, string[]>()
  const addFactEdge = (from: string, to: string): void => {
    const list = factSupersedes.get(from) ?? []
    if (!list.includes(to)) list.push(to)
    factSupersedes.set(from, list)
  }
  for (const row of tables.facts) {
    if (typeof row.ref === 'string' && typeof row.supersedes === 'string') {
      addFactEdge(row.ref, row.supersedes)
    }
  }
  for (const row of tables.fact_events) {
    if (
      row.action === 'supersede' &&
      typeof row.fact_ref === 'string' &&
      typeof row.target_ref === 'string'
    ) {
      addFactEdge(row.target_ref, row.fact_ref)
    }
  }
  const factCycle = detectCycle(factSupersedes)
  if (factCycle !== null) {
    throw new HarnessError(
      'invalid',
      `facts supersedes cycle: ${factCycle.join(' → ')}; break the supersession cycle before retrying`,
    )
  }
  const sessionIds = new Set<string>()
  for (const [index, row] of tables.sessions.entries()) {
    const problem = sessionRowProblem(index, row)
    if (problem !== null) throw new HarnessError('invalid', problem)
    requireTaskRef(row.task_id, `sessions[${index}].task_id`, {
      nullable: true,
      source: 'sessions',
    })
    sessionIds.add(row.id as string)
  }
  for (const [index, row] of tables.session_checkpoints.entries()) {
    const problem = checkpointRowProblem(index, row, sessionIds)
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
  for (const [index, row] of tables.session_close_requests.entries()) {
    const problem = closeRequestRowProblem(index, row, sessionIds)
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
  for (const [index, row] of tables.session_log.entries()) {
    requireTaskRef(row.task_id, `session_log[${index}].task_id`, {
      nullable: true,
      source: 'session_log',
    })
    const sessionId = row.session_id
    if (sessionId !== null && sessionId !== undefined) {
      if (typeof sessionId !== 'string' || !sessionIds.has(sessionId)) {
        throw new HarnessError(
          'not-found',
          `session "${String(sessionId)}" does not exist — session_log[${index}].session_id references a missing session; restore the missing session or clear the reference before retrying`,
        )
      }
    }
  }
  for (const [index, row] of tables.links.entries()) {
    const where = `links[${index}]`
    const srcKind = requireNodeKind(row.src_kind, `${where}.src_kind`)
    const dstKind = requireNodeKind(row.dst_kind, `${where}.dst_kind`)
    if (typeof row.rel !== 'string' || !LINK_REL_PATTERN.test(row.rel)) {
      throw new HarnessError(
        'invalid',
        `${where}: rel "${String(row.rel)}" must be a lowercase slug matching ${LINK_REL_PATTERN}`,
      )
    }
    assertLinkRef(
      srcKind,
      row.src_id,
      `${where}.src_id`,
      requireTaskRef,
      facts,
      decisions,
      planIds,
      entityNames,
    )
    assertLinkRef(
      dstKind,
      row.dst_id,
      `${where}.dst_id`,
      requireTaskRef,
      facts,
      decisions,
      planIds,
      entityNames,
    )
    if (srcKind === dstKind && row.src_id === row.dst_id) {
      throw new HarnessError('invalid', `${where}: a node cannot link to itself`)
    }
  }
  const reviews = new Map<string, DumpRow>()
  const activeReviewTasks = new Set<string>()
  for (const [index, row] of tables.reviews.entries()) {
    const where = `reviews[${index}]`
    const taskId = requireTaskRef(row.task_id, `${where}.task_id`, {
      source: 'reviews',
    }) as string
    if (typeof row.ref !== 'string' || !REVIEW_REF_PATTERN.test(row.ref)) {
      throw new HarnessError(
        'invalid',
        `${where}: ref "${String(row.ref)}" must be a review ref like CR1`,
      )
    }
    if (reviews.has(row.ref)) {
      throw new HarnessError('invalid', `${where}: duplicate review ref "${row.ref}"`)
    }
    const reviewProblem = reviewFieldProblem(row, where, taskId, activeReviewTasks)
    if (reviewProblem !== null) throw new HarnessError('invalid', reviewProblem)
    const reviewDecisionRef = row.decision_ref
    if (reviewDecisionRef !== null && reviewDecisionRef !== undefined) {
      if (typeof reviewDecisionRef !== 'string' || !DECISION_REF_PATTERN.test(reviewDecisionRef)) {
        throw new HarnessError(
          'invalid',
          `${where}: decision_ref "${String(reviewDecisionRef)}" must be a D-ref like D12`,
        )
      }
      if (!decisions.has(reviewDecisionRef)) {
        throw new HarnessError(
          'not-found',
          `decision "${reviewDecisionRef}" does not exist — ${where}.decision_ref references a missing decision; restore the missing decision or clear the reference before retrying`,
        )
      }
    }
    reviews.set(row.ref, row)
  }
  const findings = new Map<number, DumpRow>()
  for (const [index, row] of tables.review_findings.entries()) {
    const where = `review_findings[${index}]`
    assertReviewRef(row.review_ref, `${where}.review_ref`, reviews, 'parent review')
    if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id)) {
      throw new HarnessError('invalid', `${where}: id must be an integer`)
    }
    if (findings.has(row.id)) {
      throw new HarnessError('invalid', `${where}: duplicate finding id ${row.id}`)
    }
    findings.set(row.id, row)
    const decisionRef = row.decision_ref
    if (decisionRef !== null && decisionRef !== undefined) {
      if (typeof decisionRef !== 'string' || !DECISION_REF_PATTERN.test(decisionRef)) {
        throw new HarnessError(
          'invalid',
          `${where}: decision_ref "${String(decisionRef)}" must be a D-ref like D12`,
        )
      }
      if (!decisions.has(decisionRef)) {
        throw new HarnessError(
          'not-found',
          `decision "${decisionRef}" does not exist — ${where}.decision_ref references a missing decision; restore the missing decision or clear the reference before retrying`,
        )
      }
    }
  }
  for (const [index, row] of tables.review_refutations.entries()) {
    const where = `review_refutations[${index}]`
    const reviewRef = assertReviewRef(
      row.review_ref,
      `${where}.review_ref`,
      reviews,
      'parent review',
    )
    if (typeof row.finding_id !== 'number' || !Number.isSafeInteger(row.finding_id)) {
      throw new HarnessError('invalid', `${where}: finding_id must be an integer`)
    }
    const finding = findings.get(row.finding_id)
    if (finding === undefined) {
      throw new HarnessError(
        'not-found',
        `finding "${row.finding_id}" does not exist — ${where}.finding_id references a missing parent finding; restore the missing finding or remove the dangling refutation before retrying`,
      )
    }
    if (finding.review_ref !== reviewRef) {
      throw new HarnessError(
        'invalid',
        `${where}: review_ref "${reviewRef}" does not match finding ${row.finding_id} parent review "${String(finding.review_ref)}"; fix the inconsistent child row before retrying`,
      )
    }
  }
  for (const table of ['review_checks', 'review_coverage'] as const) {
    for (const [index, row] of tables[table].entries()) {
      assertReviewRef(row.review_ref, `${table}[${index}].review_ref`, reviews, 'parent review')
      if (table === 'review_checks') {
        const problem = reviewCheckFieldProblem(index, row)
        if (problem !== null) throw new HarnessError('invalid', problem)
      }
    }
  }
  validateReviewCriteriaRows(tables.review_criteria, reviews, decisions)
  const sessionRefSets = {
    taskIds: new Set(tasks.keys()),
    tombstoneIds,
    factIds: new Set(facts.keys()),
    decisionIds: new Set(decisions.keys()),
    reviewIds: new Set(reviews.keys()),
    planIds,
    entityNames,
  }
  for (const [index, row] of tables.session_refs.entries()) {
    const where = `session_refs[${index}]`
    if (typeof row.session_id !== 'string' || !sessionIds.has(row.session_id)) {
      throw new HarnessError(
        'not-found',
        `session "${String(row.session_id)}" does not exist — ${where}.session_id references a missing session; restore the missing session or remove the dangling ref before retrying`,
      )
    }
    const refProblem = sessionRefExistsProblem(row.ref, `${where}.ref`, sessionRefSets)
    if (refProblem !== null) throw new HarnessError('not-found', refProblem)
    if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
      throw new HarnessError('invalid', `${where}: created_at must be an ISO timestamp`)
    }
  }
}

function reviewCheckFieldProblem(index: number, row: DumpRow): string | null {
  const where = `review_checks[${index}]`
  for (const column of ['head_sha', 'diff_hash'] as const) {
    const value = row[column]
    if (value === null || value === undefined) continue
    if (typeof value !== 'string' || value.trim().length === 0) {
      return `${where}: ${column} must be null or a non-empty string`
    }
  }
  return null
}

function reviewFieldProblem(
  row: DumpRow,
  where: string,
  taskId: string,
  activeTasks: Set<string>,
): string | null {
  const cycle = row.cycle
  if (typeof cycle !== 'number' || !Number.isSafeInteger(cycle) || cycle < 1) {
    return `${where}: cycle must be a positive integer`
  }
  const phase = row.phase
  if (
    typeof phase !== 'string' ||
    !REVIEW_PHASES.includes(phase as (typeof REVIEW_PHASES)[number])
  ) {
    return `${where}: phase "${String(phase)}" must be one of ${REVIEW_PHASES.join(', ')}`
  }
  const risk = row.risk
  if (typeof risk !== 'string' || !REVIEW_RISKS.includes(risk as (typeof REVIEW_RISKS)[number])) {
    return `${where}: risk "${String(risk)}" must be one of ${REVIEW_RISKS.join(', ')}`
  }
  const verdict = row.verdict
  if (
    verdict !== null &&
    verdict !== undefined &&
    (typeof verdict !== 'string' ||
      !REVIEW_VERDICTS.includes(verdict as (typeof REVIEW_VERDICTS)[number]))
  ) {
    return `${where}: verdict "${String(verdict)}" must be null or one of ${REVIEW_VERDICTS.join(', ')}`
  }
  const legacyValue = row.legacy
  const legacy =
    legacyValue === 1 || legacyValue === true
      ? true
      : legacyValue === 0 || legacyValue === false
        ? false
        : null
  if (legacy === null) {
    return `${where}: legacy must be 0 or 1`
  }
  const revokedAt = row.revoked_at
  if (
    revokedAt !== null &&
    revokedAt !== undefined &&
    (typeof revokedAt !== 'string' || revokedAt.length === 0 || Number.isNaN(Date.parse(revokedAt)))
  ) {
    return `${where}: revoked_at must be null or an ISO timestamp`
  }
  const revokedReason = row.revoked_reason
  if (
    revokedReason !== null &&
    revokedReason !== undefined &&
    (typeof revokedReason !== 'string' || revokedReason.trim().length === 0)
  ) {
    return `${where}: revoked_reason must be null or a non-empty string`
  }
  const specHash = row.task_spec_hash
  if (specHash !== null && specHash !== undefined) {
    if (typeof specHash !== 'string' || !/^[a-fA-F0-9]{64}$/.test(specHash)) {
      return `${where}: task_spec_hash must be a 64-char hex sha256`
    }
  }
  const specSnapshot = row.task_spec_snapshot
  if (specSnapshot !== null && specSnapshot !== undefined && typeof specSnapshot !== 'string') {
    return `${where}: task_spec_snapshot must be a string`
  }
  if (
    typeof specHash === 'string' &&
    typeof specSnapshot === 'string' &&
    hashReviewSpec(specSnapshot) !== specHash.toLowerCase()
  ) {
    return `${where}: task_spec_hash does not match task_spec_snapshot`
  }
  const readinessRevision = row.readiness_revision
  if (
    readinessRevision !== null &&
    readinessRevision !== undefined &&
    (typeof readinessRevision !== 'number' ||
      !Number.isSafeInteger(readinessRevision) ||
      readinessRevision < 1)
  ) {
    return `${where}: readiness_revision must be null or a positive integer`
  }
  const linesChanged = row.lines_changed
  if (
    linesChanged !== null &&
    linesChanged !== undefined &&
    (typeof linesChanged !== 'number' || !Number.isSafeInteger(linesChanged) || linesChanged < 0)
  ) {
    return `${where}: lines_changed must be null or a non-negative integer`
  }
  if (!legacy) {
    if (specHash === null || specHash === undefined) {
      return `${where}: non-legacy reviews require task_spec_hash`
    }
    if (specSnapshot === null || specSnapshot === undefined) {
      return `${where}: non-legacy reviews require task_spec_snapshot`
    }
    if (linesChanged === null || linesChanged === undefined) {
      return `${where}: non-legacy reviews require lines_changed`
    }
  }
  const riskJustification = row.risk_justification
  if (
    riskJustification !== null &&
    riskJustification !== undefined &&
    (typeof riskJustification !== 'string' || riskJustification.trim().length === 0)
  ) {
    return `${where}: risk_justification must be null or a non-empty string`
  }
  const criteriaHash = row.criteria_hash
  if (
    criteriaHash !== null &&
    criteriaHash !== undefined &&
    (typeof criteriaHash !== 'string' ||
      (criteriaHash !== '' && !/^[a-fA-F0-9]{64}$/.test(criteriaHash)))
  ) {
    return `${where}: criteria_hash must be null, empty, or a 64-char hex sha256`
  }
  const requirementsHashValue = row.requirements_hash
  if (
    requirementsHashValue !== null &&
    requirementsHashValue !== undefined &&
    (typeof requirementsHashValue !== 'string' || !/^[a-fA-F0-9]{64}$/.test(requirementsHashValue))
  ) {
    return `${where}: requirements_hash must be null or a 64-char hex sha256`
  }
  const reviewers = row.reviewers
  let parsedReviewers: string[] = []
  if (reviewers !== undefined) {
    if (typeof reviewers !== 'string') {
      return `${where}: reviewers must be a JSON string array`
    }
    try {
      const parsed: unknown = JSON.parse(reviewers)
      if (
        !Array.isArray(parsed) ||
        !parsed.every((entry) => typeof entry === 'string' && entry.trim().length > 0)
      ) {
        return `${where}: reviewers must be a JSON string array`
      }
      parsedReviewers = parsed.map((entry) => entry.trim())
    } catch {
      return `${where}: reviewers must be a JSON string array`
    }
  }
  const verificationOnly = row.verification_only
  if (
    verificationOnly !== undefined &&
    verificationOnly !== 0 &&
    verificationOnly !== 1 &&
    verificationOnly !== false &&
    verificationOnly !== true
  ) {
    return `${where}: verification_only must be 0 or 1`
  }
  for (const column of [
    'base_ref',
    'base_sha',
    'head_sha',
    'diff_hash',
    'reviewer',
    'summary',
  ] as const) {
    const value = row[column]
    if (value === null || value === undefined) continue
    if (typeof value !== 'string' || value.trim().length === 0) {
      return `${where}: ${column} must be null or a non-empty string`
    }
  }
  const changedPaths = row.changed_paths
  if (changedPaths !== undefined) {
    if (typeof changedPaths !== 'string') {
      return `${where}: changed_paths must be a JSON string array`
    }
    try {
      const parsed: unknown = JSON.parse(changedPaths)
      if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
        return `${where}: changed_paths must be a JSON string array`
      }
    } catch {
      return `${where}: changed_paths must be a JSON string array`
    }
  }
  const oracle = row.oracle
  if (oracle !== undefined && typeof oracle !== 'string') {
    return `${where}: oracle must be a string`
  }
  if (
    row.fresh_context !== undefined &&
    row.fresh_context !== 0 &&
    row.fresh_context !== 1 &&
    row.fresh_context !== false &&
    row.fresh_context !== true
  ) {
    return `${where}: fresh_context must be 0 or 1`
  }
  const fresh = row.fresh_context === 1 || row.fresh_context === true
  if ((row.verification_only === 1 || row.verification_only === true) && !fresh) {
    return `${where}: verification_only=1 requires fresh_context=1`
  }
  if (!legacy && risk !== 'exempt') {
    const policy = riskPolicy(
      risk as (typeof REVIEW_RISKS)[number] & Exclude<(typeof REVIEW_RISKS)[number], 'exempt'>,
    )
    if (policy.freshContextRequired && !fresh) {
      return `${where}: risk "${risk}" requires fresh_context=1`
    }
    const reviewerIdentity = typeof row.reviewer === 'string' ? row.reviewer.trim() : ''
    const identities = new Set<string>([
      ...(reviewerIdentity.length > 0 ? [reviewerIdentity] : []),
      ...parsedReviewers,
    ])
    if (identities.size < policy.reviewerCount) {
      return `${where}: risk "${risk}" requires ${policy.reviewerCount} distinct independent reviewer identity/identities in reviewer/reviewers`
    }
  }
  if (
    !legacy &&
    phase === 'waived' &&
    verdict === 'exempt' &&
    riskPolicy(risk as (typeof REVIEW_RISKS)[number]).requiresDecisionForExempt &&
    (row.decision_ref === null || row.decision_ref === undefined)
  ) {
    return `${where}: risk "${risk}" exempt close requires a recorded decision_ref`
  }
  const active = revokedAt === null || revokedAt === undefined
  if (active) {
    if (activeTasks.has(taskId)) {
      return `${where}: task "${taskId}" already has an active review; revoke it before starting another cycle`
    }
    activeTasks.add(taskId)
  }
  return null
}

function requireNodeKind(value: unknown, label: string): (typeof NODE_KINDS)[number] {
  if (typeof value !== 'string' || !NODE_KINDS.includes(value as (typeof NODE_KINDS)[number])) {
    throw new HarnessError(
      'invalid',
      `${label}: "${String(value)}" must be one of ${NODE_KINDS.join(', ')}`,
    )
  }
  return value as (typeof NODE_KINDS)[number]
}

function assertLinkRef(
  kind: (typeof NODE_KINDS)[number],
  value: unknown,
  label: string,
  requireTaskRef: (
    value: unknown,
    label: string,
    options?: { nullable?: boolean; actualOnly?: boolean; source?: string },
  ) => string | null,
  facts: Map<string, DumpRow>,
  decisions: Map<string, DumpRow>,
  planIds: Set<string>,
  entityNames: Set<string>,
): void {
  if (kind === 'task') {
    requireTaskRef(value, label, { source: 'links' })
    return
  }
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HarnessError(
      'invalid',
      `${label} must be a non-empty string ${kind} reference; fix the dump before retrying`,
    )
  }
  if (kind === 'fact') {
    if (!facts.has(value)) {
      throw new HarnessError(
        'not-found',
        `fact "${value}" does not exist — ${label} references a missing fact; restore the missing fact or remove the dangling link before retrying`,
      )
    }
    return
  }
  if (kind === 'decision') {
    if (!decisions.has(value)) {
      throw new HarnessError(
        'not-found',
        `decision "${value}" does not exist — ${label} references a missing decision; restore the missing decision or remove the dangling link before retrying`,
      )
    }
    return
  }
  if (kind === 'plan') {
    if (!planIds.has(value)) {
      throw new HarnessError(
        'not-found',
        `plan section "${value}" does not exist — ${label} references a missing plan section; restore the missing section or remove the dangling link before retrying`,
      )
    }
    return
  }
  if (value !== value.trim().toLowerCase()) {
    throw new HarnessError(
      'invalid',
      `${label} "${value}" is a mixed-case or non-normalized entity reference; use a lowercase normalized entity name`,
    )
  }
  if (!ENTITY_NAME_PATTERN.test(value)) {
    throw new HarnessError(
      'invalid',
      `${label} "${value}" is a malformed entity name; use a lowercase name matching ${ENTITY_NAME_PATTERN}`,
    )
  }
  if (!entityNames.has(value)) {
    throw new HarnessError(
      'not-found',
      `entity "${value}" does not exist — ${label} references a missing entity; restore the missing entity row or remove the dangling link before retrying`,
    )
  }
}

function entityRowProblem(index: number, row: DumpRow): string | null {
  const where = `entities[${index}]`
  if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
    return `${where}: id must be an integer`
  }
  if (typeof row.name !== 'string' || row.name.trim().length === 0) {
    return `${where}: name must be a non-empty string`
  }
  if (row.name !== row.name.trim().toLowerCase()) {
    return `${where}: entity name "${row.name}" must be normalized lowercase without surrounding whitespace`
  }
  if (!ENTITY_NAME_PATTERN.test(row.name)) {
    return `${where}: entity name "${row.name}" is malformed; use a lowercase name matching ${ENTITY_NAME_PATTERN}`
  }
  if (typeof row.kind !== 'string' || !LINK_REL_PATTERN.test(row.kind)) {
    return `${where}: kind "${String(row.kind)}" must be a lowercase slug matching ${LINK_REL_PATTERN}`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  return null
}

function validateEntityRows(rows: readonly DumpRow[]): Set<string> {
  const names = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const problem = entityRowProblem(index, row)
    if (problem !== null) throw new HarnessError('invalid', problem)
    names.add(row.name as string)
  }
  return names
}

function sessionRowProblem(index: number, row: DumpRow): string | null {
  const where = `sessions[${index}]`
  try {
    assertSessionId(row.id)
  } catch (error) {
    return `${where}: ${error instanceof Error ? error.message : 'id must be a valid session id'}`
  }
  if (typeof row.name !== 'string' || row.name.trim().length === 0) {
    return `${where}: name must be a non-empty string`
  }
  try {
    assertSafeSessionLabel(row.name, `${where}: name`, 80)
  } catch (error) {
    return error instanceof Error ? error.message : `${where}: name is invalid`
  }
  if (row.task_id !== null && row.task_id !== undefined) {
    if (typeof row.task_id !== 'string' || !TASK_ID_PATTERN.test(row.task_id)) {
      return `${where}: task_id "${String(row.task_id)}" is a malformed task reference; use a T<n> id or lowercase slug`
    }
  }
  for (const column of ['workspace', 'branch', 'head', 'worktree'] as const) {
    const value = row[column]
    if (value === null || value === undefined) continue
    try {
      assertSafeSessionLabel(value, `${where}: ${column}`)
    } catch (error) {
      return error instanceof Error ? error.message : `${where}: ${column} is invalid`
    }
  }
  if (
    typeof row.state !== 'string' ||
    !SESSION_STATES.includes(row.state as (typeof SESSION_STATES)[number])
  ) {
    return `${where}: state "${String(row.state)}" must be one of ${SESSION_STATES.join(', ')}`
  }
  if (typeof row.started_at !== 'string' || Number.isNaN(Date.parse(row.started_at))) {
    return `${where}: started_at must be an ISO timestamp`
  }
  for (const column of ['checkpointed_at', 'closed_at', 'interrupted_at'] as const) {
    const value = row[column]
    if (
      value !== null &&
      value !== undefined &&
      (typeof value !== 'string' || Number.isNaN(Date.parse(value)))
    ) {
      return `${where}: ${column} must be null or an ISO timestamp`
    }
  }
  if (row.state === 'closed' && (row.closed_at === null || row.closed_at === undefined)) {
    return `${where}: closed sessions require closed_at`
  }
  if (row.outcome !== null && row.outcome !== undefined) {
    if (typeof row.outcome !== 'string' || row.outcome.trim().length === 0) {
      return `${where}: outcome must be null or a non-empty string`
    }
    if (row.outcome.length > MAX_OUTCOME_LENGTH) {
      return `${where}: outcome is ${row.outcome.length} characters; limit ${MAX_OUTCOME_LENGTH}`
    }
  }
  if (row.runtime_id !== null && row.runtime_id !== undefined) {
    if (typeof row.runtime_id !== 'string' || row.runtime_id.trim().length === 0) {
      return `${where}: runtime_id must be null or a non-empty string`
    }
  }
  const metadata = row.metadata === undefined || row.metadata === null ? '{}' : row.metadata
  if (typeof metadata !== 'string') {
    return `${where}: metadata must be a JSON object string`
  }
  try {
    parseStoredSessionMetadata(metadata, `${where}: metadata`)
  } catch (error) {
    return error instanceof Error ? error.message : `${where}: metadata is invalid`
  }
  return null
}

function factConflictProblem(index: number, row: DumpRow): string | null {
  const where = `facts[${index}]`
  const dimensions = ['subject', 'attribute', 'value'] as const
  for (const field of [...dimensions, 'environment'] as const) {
    const value = row[field]
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') return `${where}: ${field} must be a string or null`
    if (value.length > MAX_FACT_CONFLICT_FIELD_LENGTH) {
      return `${where}: ${field} is ${value.length} characters; limit ${MAX_FACT_CONFLICT_FIELD_LENGTH}`
    }
  }
  const present = dimensions.filter(
    (field) => typeof row[field] === 'string' && (row[field] as string).trim().length > 0,
  ).length
  if (present > 0 && present < dimensions.length) {
    return `${where}: subject, attribute and value must be present together`
  }
  const environment = row.environment
  if (typeof environment === 'string' && environment.trim().length > 0 && present === 0) {
    return `${where}: environment requires subject, attribute and value conflict metadata`
  }
  return null
}

function factEventRowProblem(
  index: number,
  row: DumpRow,
  facts: Set<string> | Map<string, unknown>,
): string | null {
  const where = `fact_events[${index}]`
  if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
    return `${where}: id must be an integer`
  }
  if (typeof row.fact_ref !== 'string' || !FACT_REF_PATTERN.test(row.fact_ref)) {
    return `${where}: fact_ref must be an F-ref like F12`
  }
  if (!facts.has(row.fact_ref)) {
    return `fact "${row.fact_ref}" does not exist — ${where}.fact_ref references a missing fact; restore the missing fact or remove the dangling event before retrying`
  }
  const actions = ['dispute', 'qualify', 'supersede', 'resolve']
  if (typeof row.action !== 'string' || !actions.includes(row.action)) {
    return `${where}: action must be one of ${actions.join(', ')}`
  }
  if (typeof row.note !== 'string' || row.note.trim().length === 0) {
    return `${where}: note must be a non-empty string`
  }
  if (row.note.length > MAX_FACT_NOTE_LENGTH) {
    return `${where}: note is ${row.note.length} characters; limit ${MAX_FACT_NOTE_LENGTH}`
  }
  if (row.origin !== 'user' && row.origin !== 'agent') {
    return `${where}: origin must be user or agent`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  if (row.environment !== null && row.environment !== undefined) {
    if (typeof row.environment !== 'string') return `${where}: environment must be a string or null`
    if (row.environment.length > MAX_FACT_CONFLICT_FIELD_LENGTH) {
      return `${where}: environment is ${row.environment.length} characters; limit ${MAX_FACT_CONFLICT_FIELD_LENGTH}`
    }
  }
  const targetRef = row.target_ref
  if (targetRef !== null && targetRef !== undefined) {
    if (typeof targetRef !== 'string' || !FACT_REF_PATTERN.test(targetRef)) {
      return `${where}: target_ref must be an F-ref like F12 or null`
    }
    if (targetRef === row.fact_ref) {
      return `${where}: target_ref cannot reference itself`
    }
    if (!facts.has(targetRef)) {
      return `fact "${targetRef}" does not exist — ${where}.target_ref references a missing fact; restore the missing fact or clear target_ref before retrying`
    }
  } else if (row.action === 'supersede') {
    return `${where}: supersede events require target_ref`
  }
  return null
}

function checkpointRowProblem(index: number, row: DumpRow, sessionIds: Set<string>): string | null {
  const where = `session_checkpoints[${index}]`
  if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
    return `${where}: id must be an integer`
  }
  if (typeof row.session_id !== 'string' || !sessionIds.has(row.session_id)) {
    return `session "${String(row.session_id)}" does not exist — ${where}.session_id references a missing session; restore the missing session or remove the dangling checkpoint before retrying`
  }
  if (typeof row.progress !== 'string') {
    return `${where}: progress must be a string`
  }
  if (row.progress.length > MAX_SESSION_PROGRESS_LENGTH) {
    return `${where}: progress is ${row.progress.length} characters; limit ${MAX_SESSION_PROGRESS_LENGTH}`
  }
  for (const column of ['workspace', 'branch', 'head', 'worktree'] as const) {
    const value = row[column]
    if (value === null || value === undefined) continue
    try {
      assertSafeSessionLabel(value, `${where}: ${column}`)
    } catch (error) {
      return error instanceof Error ? error.message : `${where}: ${column} is invalid`
    }
  }
  const metadata = row.metadata === undefined || row.metadata === null ? '{}' : row.metadata
  if (typeof metadata !== 'string') {
    return `${where}: metadata must be a JSON object string`
  }
  try {
    parseStoredSessionMetadata(metadata, `${where}: metadata`)
  } catch (error) {
    return error instanceof Error ? error.message : `${where}: metadata is invalid`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  return null
}

function closeRequestRowProblem(
  index: number,
  row: DumpRow,
  sessionIds: Set<string>,
): string | null {
  const where = `session_close_requests[${index}]`
  if (typeof row.session_id !== 'string' || !sessionIds.has(row.session_id)) {
    return `session "${String(row.session_id)}" does not exist — ${where}.session_id references a missing session; restore the missing session or remove the dangling request before retrying`
  }
  try {
    assertIdempotencyKey(row.idempotency_key)
  } catch (error) {
    return `${where}: ${error instanceof Error ? error.message : 'idempotency_key is invalid'}`
  }
  if (typeof row.request_hash !== 'string' || !/^[a-fA-F0-9]{64}$/.test(row.request_hash)) {
    return `${where}: request_hash must be a 64-char hex sha256`
  }
  if (typeof row.response_json !== 'string') {
    return `${where}: response_json must be a JSON string`
  }
  try {
    const parsed: unknown = JSON.parse(row.response_json)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return `${where}: response_json must contain a JSON object`
    }
  } catch {
    return `${where}: response_json must be a valid JSON object string`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  return null
}

function sessionRefExistsProblem(
  ref: unknown,
  label: string,
  sets: {
    taskIds: Set<string>
    tombstoneIds: Set<string>
    factIds: Set<string>
    decisionIds: Set<string>
    reviewIds: Set<string>
    planIds: Set<string>
    entityNames: Set<string>
  },
): string | null {
  if (typeof ref !== 'string' || ref.trim().length === 0) {
    return `${label} must be a non-empty string reference`
  }
  if (/^D\d{1,4}$/.test(ref)) {
    return sets.decisionIds.has(ref)
      ? null
      : `decision "${ref}" does not exist — ${label} references a missing decision`
  }
  if (/^F\d{1,6}$/.test(ref)) {
    return sets.factIds.has(ref)
      ? null
      : `fact "${ref}" does not exist — ${label} references a missing fact`
  }
  if (/^CR\d{1,4}$/.test(ref)) {
    return sets.reviewIds.has(ref)
      ? null
      : `review "${ref}" does not exist — ${label} references a missing review`
  }
  if (/^R\d{1,9}$/.test(ref)) return null
  if (ref.startsWith('plan:')) {
    const id = ref.slice('plan:'.length)
    return sets.planIds.has(id)
      ? null
      : `plan section "${id}" does not exist — ${label} references a missing plan section`
  }
  if (ref.startsWith('entity:')) {
    const name = ref.slice('entity:'.length).toLowerCase()
    return sets.entityNames.has(name)
      ? null
      : `entity "${name}" does not exist — ${label} references a missing entity`
  }
  if (/^(T\d{1,4}|[a-z][a-z0-9-]{0,47})$/.test(ref)) {
    return sets.taskIds.has(ref) || sets.tombstoneIds.has(ref)
      ? null
      : `task "${ref}" does not exist — ${label} references a missing task or tombstone`
  }
  return `${label} "${ref}" must be an existing T<n>/slug, D<n>, F<n>, CR<n>, R<n>, plan:<id> or entity:<name> reference`
}

function tableFromValidationError(message: string): string {
  for (const table of DUMP_TABLES) {
    if (
      message.includes(`${table}[`) ||
      message.startsWith(`${table} `) ||
      message.includes(`: ${table} `)
    ) {
      return table
    }
  }
  if (message.includes('task_deps cycle')) return 'task_deps'
  if (message.includes('facts supersedes cycle')) return 'facts'
  if (message.includes('decisions supersedes cycle')) return 'decisions'
  if (message.includes('task_allocator')) return 'task_allocator'
  if (message.includes('readiness_checks')) return 'readiness_checks'
  return 'references'
}

function collectPreviewRowIssues(
  tables: DumpTables,
  anomalies: Map<string, Set<string>>,
): RowIssues {
  const issues: RowIssues = new Map()
  const add = (table: DumpTable, index: number, reason: string): void => {
    const map = issues.get(table) ?? new Map<number, string>()
    map.set(index, reason)
    issues.set(table, map)
  }
  for (const table of DUMP_TABLES) {
    for (const group of TABLE_KEYS[table]) {
      const seen = new Map<string, number>()
      for (const [index, row] of tables[table].entries()) {
        if (group.some((column) => row[column] === undefined)) continue
        const key = JSON.stringify(group.map((column) => normalizeValue(row[column])))
        const first = seen.get(key)
        if (first !== undefined) {
          add(
            table,
            index,
            `${table}[${index}] duplicates ${table}[${first}] on (${group.join(', ')}); remove the duplicate row before retrying`,
          )
        } else {
          seen.set(key, index)
        }
      }
    }
  }
  const anomalyAllows = (source: string, value: unknown): boolean => {
    if (value === null || value === undefined) return false
    const key = typeof value === 'string' ? value : String(value)
    return anomalies.get(source)?.has(key) === true
  }
  const taskIds = new Set<string>()
  const archivedTasks = new Map<string, boolean>()
  for (const [index, row] of tables.tasks.entries()) {
    const problem = taskRowProblem(index, row)
    if (problem !== null) add('tasks', index, problem)
    if (typeof row.id !== 'string') continue
    taskIds.add(row.id)
    archivedTasks.set(row.id, typeof row.archived_at === 'string' && row.archived_at.length > 0)
  }
  const tombstoneIds = new Set<string>()
  const seenTombstones = new Set<string>()
  for (const [index, row] of tables.task_tombstones.entries()) {
    const problem = tombstoneRowProblem(index, row, seenTombstones)
    if (problem !== null) add('task_tombstones', index, problem)
    if (typeof row.id === 'string') tombstoneIds.add(row.id)
  }
  for (const problem of allocatorRowProblems(tables.task_allocator)) {
    add('task_allocator', problem.index, problem.reason)
  }
  for (const [index, row] of tables.task_id_anomalies.entries()) {
    const problem = anomalyRowProblem(index, row)
    if (problem !== null) add('task_id_anomalies', index, problem)
  }
  const factIds = new Set<string>()
  for (const [index, row] of tables.facts.entries()) {
    const where = `facts[${index}]`
    if (typeof row.ref !== 'string' || row.ref.trim().length === 0) {
      add('facts', index, `${where}: ref must be a non-empty string`)
      continue
    }
    if (!FACT_REF_PATTERN.test(row.ref)) {
      add(
        'facts',
        index,
        `${where}: ref "${row.ref}" is a malformed or ambiguous fact reference; use an F-ref like F12`,
      )
      continue
    }
    factIds.add(row.ref)
  }
  const decisionIds = new Set<string>()
  for (const [index, row] of tables.decisions.entries()) {
    const where = `decisions[${index}]`
    if (typeof row.ref !== 'string' || row.ref.trim().length === 0) {
      add('decisions', index, `${where}: ref must be a non-empty string`)
      continue
    }
    if (!DECISION_REF_PATTERN.test(row.ref)) {
      add(
        'decisions',
        index,
        `${where}: ref "${row.ref}" is a malformed or ambiguous decision reference; use a D-ref like D12`,
      )
      continue
    }
    decisionIds.add(row.ref)
  }
  const planIds = new Set<string>()
  for (const [index, row] of tables.plan_sections.entries()) {
    if (typeof row.id !== 'string' || row.id.trim().length === 0) {
      add('plan_sections', index, `plan_sections[${index}]: id must be a non-empty string`)
      continue
    }
    planIds.add(row.id)
  }
  const entityNames = new Set<string>()
  for (const [index, row] of tables.entities.entries()) {
    const problem = entityRowProblem(index, row)
    if (problem !== null) {
      add('entities', index, problem)
      continue
    }
    entityNames.add(row.name as string)
  }
  const taskRefProblem = (
    value: unknown,
    label: string,
    options: { nullable?: boolean; actualOnly?: boolean; source?: string } = {},
  ): string | null => {
    if (value === null || value === undefined) {
      return options.nullable === true
        ? null
        : `${label} must be a non-empty string task reference; fix the dump before retrying`
    }
    if (typeof value !== 'string' || value.trim().length === 0) {
      if (options.source !== undefined && anomalyAllows(options.source, value)) return null
      return `${label} must be a non-empty string task reference; fix the dump before retrying`
    }
    if (!TASK_ID_PATTERN.test(value)) {
      if (options.source !== undefined && anomalyAllows(options.source, value)) return null
      return `${label} "${value}" is a malformed or ambiguous task reference; use a T<n> id or lowercase slug from the dump`
    }
    const inTasks = taskIds.has(value)
    if (options.actualOnly === true) {
      if (!inTasks) {
        if (options.source !== undefined && anomalyAllows(options.source, value)) return null
        if (tombstoneIds.has(value)) {
          return `task "${value}" does not exist — ${label} must reference an actual active or archived task row, not a tombstone; restore the missing task or remove the dangling reference before retrying`
        }
        return `task "${value}" does not exist — ${label} references a missing task; restore the missing task or remove the dangling reference before retrying`
      }
    } else if (!inTasks && !tombstoneIds.has(value)) {
      if (options.source !== undefined && anomalyAllows(options.source, value)) return null
      return `task "${value}" does not exist — ${label} references a missing task or historical tombstone; restore the missing task or remove the dangling reference before retrying`
    }
    return null
  }
  const depEdges = new Map<string, string[]>()
  for (const [index, row] of tables.task_deps.entries()) {
    const where = `task_deps[${index}]`
    const taskProblem = taskRefProblem(row.task_id, `${where}.task_id`, { actualOnly: true })
    if (taskProblem !== null) {
      add('task_deps', index, taskProblem)
      continue
    }
    const dependencyProblem = taskRefProblem(row.depends_on, `${where}.depends_on`, {
      actualOnly: true,
    })
    if (dependencyProblem !== null) {
      add('task_deps', index, dependencyProblem)
      continue
    }
    if (
      typeof row.task_id === 'string' &&
      typeof row.depends_on === 'string' &&
      archivedTasks.get(row.task_id) === false &&
      archivedTasks.get(row.depends_on) === true
    ) {
      add(
        'task_deps',
        index,
        `${where}: active task "${row.task_id}" cannot depend on archived task "${row.depends_on}"; release the edge or archive the dependent before retrying`,
      )
      continue
    }
    if (typeof row.task_id === 'string' && typeof row.depends_on === 'string') {
      const list = depEdges.get(row.task_id) ?? []
      list.push(row.depends_on)
      depEdges.set(row.task_id, list)
    }
  }
  const depCycleNodes = findCycleNodes(depEdges)
  if (depCycleNodes.size > 0) {
    const path = detectCycle(depEdges)
    const reason = `task_deps cycle${path === null ? '' : `: ${path.join(' → ')}`}; remove one edge before retrying`
    for (const [index, row] of tables.task_deps.entries()) {
      if (issues.get('task_deps')?.has(index) === true) continue
      if (typeof row.task_id === 'string' && typeof row.depends_on === 'string') {
        const component = depCycleNodes.get(row.task_id)
        if (component !== undefined && component === depCycleNodes.get(row.depends_on)) {
          add('task_deps', index, reason)
        }
      }
    }
  }
  for (const [index, row] of tables.task_dep_history.entries()) {
    const where = `task_dep_history[${index}]`
    const taskProblem = taskRefProblem(row.task_id, `${where}.task_id`)
    if (taskProblem !== null) {
      add('task_dep_history', index, taskProblem)
      continue
    }
    const dependencyProblem = taskRefProblem(row.depends_on, `${where}.depends_on`)
    if (dependencyProblem !== null) {
      add('task_dep_history', index, dependencyProblem)
      continue
    }
    if (typeof row.released_at !== 'string' || Number.isNaN(Date.parse(row.released_at))) {
      add('task_dep_history', index, `${where}: released_at must be an ISO timestamp`)
      continue
    }
    if (typeof row.reason !== 'string' || row.reason.trim().length === 0) {
      add('task_dep_history', index, `${where}: reason must be a non-empty string`)
    }
  }
  const requirementRefs = new Set<string>()
  for (const [index, row] of tables.requirements.entries()) {
    const problem = requirementRowProblem(index, row)
    if (problem !== null) add('requirements', index, problem)
    if (typeof row.ref === 'string' && /^R(0|[1-9]\d{0,8})$/.test(row.ref)) {
      requirementRefs.add(row.ref)
    }
  }
  const taskCriterionRefs = new Set<string>()
  for (const [index, row] of tables.task_criteria.entries()) {
    const problem = taskCriterionRowProblem(index, row, (id) => taskIds.has(id))
    if (problem !== null) add('task_criteria', index, problem)
    if (typeof row.task_id === 'string' && typeof row.ref === 'string') {
      taskCriterionRefs.add(`${row.task_id}:${row.ref}`)
    }
  }
  const readinessLookup: ReadinessReferenceLookup = {
    taskExists: (id) => taskIds.has(id),
    tombstoneExists: (id) => tombstoneIds.has(id),
    decisionExists: (ref) => decisionIds.has(ref),
    factExists: (ref) => factIds.has(ref),
    requirementExists: (ref) => requirementRefs.has(ref),
    criterionExists: (taskId, ref) => taskCriterionRefs.has(`${taskId}:${ref}`),
    taskIdAllowed: (value) => anomalyAllows('readiness', value),
    citationAllowed: (id) => anomalyAllows('readiness.serves', id),
    servesAnomalyAllowed: (taskId) => anomalyAllows('readiness.serves', taskId),
  }
  for (const [index, row] of tables.readiness_checks.entries()) {
    const where = `readiness_checks[${index}]`
    const problem = taskRefProblem(row.task_id, `${where}.task_id`, {
      actualOnly: true,
      source: 'readiness',
    })
    if (problem !== null) {
      add('readiness_checks', index, problem)
      continue
    }
    try {
      validateReadinessRowsAgainst([row], readinessLookup)
    } catch (error) {
      if (!(error instanceof HarnessError)) throw error
      add(
        'readiness_checks',
        index,
        error.message.replace('readiness_checks[0]', `readiness_checks[${index}]`),
      )
    }
  }
  const readinessKeys = new Set<string>()
  for (const row of tables.readiness_checks) {
    if (typeof row.task_id === 'string' && typeof row.revision === 'number') {
      readinessKeys.add(`${row.task_id}:${row.revision}`)
    }
  }
  for (const [index, row] of tables.readiness_requirement_snapshots.entries()) {
    const problem = readinessRequirementSnapshotRowProblem(
      index,
      row,
      (id) => taskIds.has(id),
      readinessKeys,
      requirementRefs,
    )
    if (problem !== null) add('readiness_requirement_snapshots', index, problem)
  }
  const factEdges = new Map<string, string[]>()
  for (const [index, row] of tables.facts.entries()) {
    if (issues.get('facts')?.has(index) === true) continue
    const where = `facts[${index}]`
    const taskProblem = taskRefProblem(row.task_id, `${where}.task_id`, {
      nullable: true,
      source: 'facts',
    })
    if (taskProblem !== null) {
      add('facts', index, taskProblem)
      continue
    }
    const conflictProblem = factConflictProblem(index, row)
    if (conflictProblem !== null) {
      add('facts', index, conflictProblem)
      continue
    }
    const supersedes = row.supersedes
    if (supersedes !== null && supersedes !== undefined) {
      if (typeof supersedes !== 'string' || !FACT_REF_PATTERN.test(supersedes)) {
        add(
          'facts',
          index,
          `${where}: supersedes "${String(supersedes)}" must be an F-ref like F12`,
        )
        continue
      }
      if (supersedes === row.ref) {
        add('facts', index, `${where}: supersedes cannot reference itself`)
        continue
      }
      if (!factIds.has(supersedes)) {
        add(
          'facts',
          index,
          `fact "${supersedes}" does not exist â€” ${where}.supersedes references a missing fact; restore the missing fact or clear supersedes before retrying`,
        )
        continue
      }
      if (typeof row.ref === 'string') {
        const list = factEdges.get(row.ref) ?? []
        list.push(supersedes)
        factEdges.set(row.ref, list)
      }
    }
  }
  const decisionEdges = new Map<string, string[]>()
  for (const [index, row] of tables.decisions.entries()) {
    if (issues.get('decisions')?.has(index) === true) continue
    const where = `decisions[${index}]`
    const taskProblem = taskRefProblem(row.task_id, `${where}.task_id`, {
      nullable: true,
      source: 'decisions',
    })
    if (taskProblem !== null) {
      add('decisions', index, taskProblem)
      continue
    }
    const supersedes = row.supersedes
    if (supersedes !== null && supersedes !== undefined) {
      if (typeof supersedes !== 'string' || !DECISION_REF_PATTERN.test(supersedes)) {
        add(
          'decisions',
          index,
          `${where}: supersedes "${String(supersedes)}" must be a D-ref like D12`,
        )
        continue
      }
      if (supersedes === row.ref) {
        add('decisions', index, `${where}: supersedes cannot reference itself`)
        continue
      }
      if (!decisionIds.has(supersedes)) {
        add(
          'decisions',
          index,
          `decision "${supersedes}" does not exist — ${where}.supersedes references a missing decision; restore the missing decision or clear supersedes before retrying`,
        )
        continue
      }
      if (typeof row.ref === 'string') {
        decisionEdges.set(row.ref, [supersedes])
      }
    }
  }
  const decisionCycleNodes = findCycleNodes(decisionEdges)
  if (decisionCycleNodes.size > 0) {
    const path = detectCycle(decisionEdges)
    const reason = `decisions supersedes cycle${path === null ? '' : `: ${path.join(' → ')}`}; break the supersession cycle before retrying`
    for (const [index, row] of tables.decisions.entries()) {
      if (issues.get('decisions')?.has(index) === true) continue
      if (typeof row.ref === 'string' && decisionCycleNodes.has(row.ref)) {
        add('decisions', index, `decisions[${index}]: ${reason}`)
      }
    }
  }
  const sessionIds = new Set<string>()
  for (const [index, row] of tables.sessions.entries()) {
    const problem = sessionRowProblem(index, row)
    if (problem !== null) {
      add('sessions', index, problem)
      continue
    }
    const taskProblem = taskRefProblem(row.task_id, `sessions[${index}].task_id`, {
      nullable: true,
      source: 'sessions',
    })
    if (taskProblem !== null) {
      add('sessions', index, taskProblem)
      continue
    }
    sessionIds.add(row.id as string)
  }
  for (const [index, row] of tables.session_checkpoints.entries()) {
    const problem = checkpointRowProblem(index, row, sessionIds)
    if (problem !== null) add('session_checkpoints', index, problem)
  }
  for (const [index, row] of tables.session_close_requests.entries()) {
    const problem = closeRequestRowProblem(index, row, sessionIds)
    if (problem !== null) add('session_close_requests', index, problem)
  }
  for (const [index, row] of tables.session_log.entries()) {
    const where = `session_log[${index}]`
    const problem = taskRefProblem(row.task_id, `${where}.task_id`, {
      nullable: true,
      source: 'session_log',
    })
    if (problem !== null) add('session_log', index, problem)
    const sessionId = row.session_id
    if (sessionId !== null && sessionId !== undefined) {
      if (typeof sessionId !== 'string' || !sessionIds.has(sessionId)) {
        add(
          'session_log',
          index,
          `session "${String(sessionId)}" does not exist — ${where}.session_id references a missing session; restore the missing session or clear the reference before retrying`,
        )
      }
    }
  }
  for (const [index, row] of tables.fact_confirmations.entries()) {
    const where = `fact_confirmations[${index}]`
    if (typeof row.fact_ref !== 'string' || row.fact_ref.trim().length === 0) {
      add(
        'fact_confirmations',
        index,
        `${where}: fact_ref must be a non-empty string fact reference`,
      )
      continue
    }
    if (!factIds.has(row.fact_ref)) {
      add(
        'fact_confirmations',
        index,
        `fact "${row.fact_ref}" does not exist — ${where}.fact_ref references a missing fact; restore the missing fact or remove the dangling confirmation before retrying`,
      )
      continue
    }
    if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
      add('fact_confirmations', index, `${where}: id must be an integer`)
      continue
    }
    if (typeof row.confirmed_at !== 'string' || Number.isNaN(Date.parse(row.confirmed_at))) {
      add('fact_confirmations', index, `${where}: confirmed_at must be an ISO timestamp`)
    }
  }
  for (const [index, row] of tables.fact_events.entries()) {
    const problem = factEventRowProblem(index, row, factIds)
    if (problem !== null) {
      add('fact_events', index, problem)
      continue
    }
    if (
      row.action === 'supersede' &&
      typeof row.fact_ref === 'string' &&
      typeof row.target_ref === 'string'
    ) {
      const list = factEdges.get(row.target_ref) ?? []
      if (!list.includes(row.fact_ref)) list.push(row.fact_ref)
      factEdges.set(row.target_ref, list)
    }
  }
  const factCycleNodes = findCycleNodes(factEdges)
  if (factCycleNodes.size > 0) {
    const path = detectCycle(factEdges)
    const reason = `facts supersedes cycle${path === null ? '' : `: ${path.join(' â†’ ')}`}; break the supersession cycle before retrying`
    for (const [index, row] of tables.facts.entries()) {
      if (issues.get('facts')?.has(index) === true) continue
      if (typeof row.ref === 'string' && factCycleNodes.has(row.ref)) {
        add('facts', index, `facts[${index}]: ${reason}`)
      }
    }
    for (const [index, row] of tables.fact_events.entries()) {
      if (issues.get('fact_events')?.has(index) === true) continue
      if (
        (typeof row.fact_ref === 'string' && factCycleNodes.has(row.fact_ref)) ||
        (typeof row.target_ref === 'string' && factCycleNodes.has(row.target_ref))
      ) {
        add('fact_events', index, `fact_events[${index}]: ${reason}`)
      }
    }
  }
  const linkRefProblem = (kind: string, value: unknown, label: string): string | null => {
    if (kind === 'task') return taskRefProblem(value, label, { source: 'links' })
    if (typeof value !== 'string' || value.trim().length === 0) {
      return `${label} must be a non-empty string ${kind} reference; fix the dump before retrying`
    }
    if (kind === 'fact') {
      return factIds.has(value)
        ? null
        : `fact "${value}" does not exist — ${label} references a missing fact; restore the missing fact or remove the dangling link before retrying`
    }
    if (kind === 'decision') {
      return decisionIds.has(value)
        ? null
        : `decision "${value}" does not exist — ${label} references a missing decision; restore the missing decision or remove the dangling link before retrying`
    }
    if (kind === 'plan') {
      return planIds.has(value)
        ? null
        : `plan section "${value}" does not exist — ${label} references a missing plan section; restore the missing section or remove the dangling link before retrying`
    }
    if (kind === 'entity') {
      if (value !== value.trim().toLowerCase()) {
        return `${label} "${value}" is a mixed-case or non-normalized entity reference; use a lowercase normalized entity name`
      }
      if (!ENTITY_NAME_PATTERN.test(value)) {
        return `${label} "${value}" is a malformed entity name; use a lowercase name matching ${ENTITY_NAME_PATTERN}`
      }
      return entityNames.has(value)
        ? null
        : `entity "${value}" does not exist — ${label} references a missing entity; restore the missing entity row or remove the dangling link before retrying`
    }
    return null
  }
  for (const [index, row] of tables.links.entries()) {
    const where = `links[${index}]`
    if (
      typeof row.src_kind !== 'string' ||
      !NODE_KINDS.includes(row.src_kind as (typeof NODE_KINDS)[number])
    ) {
      add(
        'links',
        index,
        `${where}.src_kind: "${String(row.src_kind)}" must be one of ${NODE_KINDS.join(', ')}`,
      )
      continue
    }
    if (
      typeof row.dst_kind !== 'string' ||
      !NODE_KINDS.includes(row.dst_kind as (typeof NODE_KINDS)[number])
    ) {
      add(
        'links',
        index,
        `${where}.dst_kind: "${String(row.dst_kind)}" must be one of ${NODE_KINDS.join(', ')}`,
      )
      continue
    }
    if (typeof row.rel !== 'string' || !LINK_REL_PATTERN.test(row.rel)) {
      add(
        'links',
        index,
        `${where}: rel "${String(row.rel)}" must be a lowercase slug matching ${LINK_REL_PATTERN}`,
      )
      continue
    }
    const srcProblem = linkRefProblem(row.src_kind, row.src_id, `${where}.src_id`)
    if (srcProblem !== null) {
      add('links', index, srcProblem)
      continue
    }
    const dstProblem = linkRefProblem(row.dst_kind, row.dst_id, `${where}.dst_id`)
    if (dstProblem !== null) {
      add('links', index, dstProblem)
      continue
    }
    if (row.src_kind === row.dst_kind && row.src_id === row.dst_id) {
      add('links', index, `${where}: a node cannot link to itself`)
    }
  }
  const reviewIds = new Set<string>()
  const activeReviewTasks = new Set<string>()
  for (const [index, row] of tables.reviews.entries()) {
    const where = `reviews[${index}]`
    const taskProblem = taskRefProblem(row.task_id, `${where}.task_id`, { source: 'reviews' })
    if (taskProblem !== null) {
      add('reviews', index, taskProblem)
      continue
    }
    if (typeof row.ref !== 'string' || !REVIEW_REF_PATTERN.test(row.ref)) {
      add('reviews', index, `${where}: ref "${String(row.ref)}" must be a review ref like CR1`)
      continue
    }
    const reviewProblem = reviewFieldProblem(
      row,
      where,
      typeof row.task_id === 'string' ? row.task_id : String(row.task_id),
      activeReviewTasks,
    )
    if (reviewProblem !== null) {
      add('reviews', index, reviewProblem)
      continue
    }
    if (row.decision_ref !== null && row.decision_ref !== undefined) {
      if (
        typeof row.decision_ref !== 'string' ||
        !DECISION_REF_PATTERN.test(row.decision_ref) ||
        !decisionIds.has(row.decision_ref)
      ) {
        add(
          'reviews',
          index,
          `decision "${String(row.decision_ref)}" is missing or malformed — ${where}.decision_ref references a missing decision; restore the missing decision or clear the reference before retrying`,
        )
        continue
      }
    }
    reviewIds.add(row.ref)
  }
  const findingIds = new Set<number>()
  for (const row of tables.review_findings) {
    if (typeof row.id === 'number' && Number.isSafeInteger(row.id)) findingIds.add(row.id)
  }
  for (const [index, row] of tables.review_findings.entries()) {
    const where = `review_findings[${index}]`
    if (typeof row.review_ref !== 'string' || !reviewIds.has(row.review_ref)) {
      add(
        'review_findings',
        index,
        `review "${String(row.review_ref)}" does not exist — ${where}.review_ref references a missing parent review; restore the missing review or remove the dangling child before retrying`,
      )
      continue
    }
    if (typeof row.id !== 'number' || !Number.isSafeInteger(row.id)) {
      add('review_findings', index, `${where}: id must be an integer`)
      continue
    }
    if (row.decision_ref !== null && row.decision_ref !== undefined) {
      if (
        typeof row.decision_ref !== 'string' ||
        !DECISION_REF_PATTERN.test(row.decision_ref) ||
        !decisionIds.has(row.decision_ref)
      ) {
        add(
          'review_findings',
          index,
          `decision "${String(row.decision_ref)}" is missing or malformed — ${where}.decision_ref references a missing decision; restore the missing decision or clear the reference before retrying`,
        )
      }
    }
  }
  for (const [index, row] of tables.review_refutations.entries()) {
    const where = `review_refutations[${index}]`
    if (typeof row.review_ref !== 'string' || !reviewIds.has(row.review_ref)) {
      add(
        'review_refutations',
        index,
        `review "${String(row.review_ref)}" does not exist — ${where}.review_ref references a missing parent review; restore the missing review or remove the dangling child before retrying`,
      )
      continue
    }
    if (typeof row.finding_id !== 'number') {
      add('review_refutations', index, `${where}: finding_id must be an integer`)
      continue
    }
    if (!findingIds.has(row.finding_id)) {
      add(
        'review_refutations',
        index,
        `finding "${String(row.finding_id)}" does not exist — ${where}.finding_id references a missing parent finding; restore the missing finding or remove the dangling refutation before retrying`,
      )
      continue
    }
    const finding = tables.review_findings.find((candidate) => candidate.id === row.finding_id)
    if (finding !== undefined && finding.review_ref !== row.review_ref) {
      add(
        'review_refutations',
        index,
        `${where}: review_ref "${row.review_ref}" does not match finding ${String(row.finding_id)} parent review "${String(finding.review_ref)}"; fix the inconsistent child row before retrying`,
      )
    }
  }
  for (const table of ['review_checks', 'review_coverage'] as const) {
    for (const [index, row] of tables[table].entries()) {
      if (typeof row.review_ref !== 'string' || !reviewIds.has(row.review_ref)) {
        add(
          table,
          index,
          `review "${String(row.review_ref)}" does not exist — ${table}[${index}].review_ref references a missing parent review; restore the missing review or remove the dangling child before retrying`,
        )
        continue
      }
      if (table === 'review_checks') {
        const problem = reviewCheckFieldProblem(index, row)
        if (problem !== null) add(table, index, problem)
      }
    }
  }
  for (const [index, row] of tables.review_criteria.entries()) {
    const problem = reviewCriterionRowProblem(index, row, reviewIds, decisionIds)
    if (problem !== null) add('review_criteria', index, problem)
  }
  const sessionRefSets = {
    taskIds,
    tombstoneIds,
    factIds,
    decisionIds,
    reviewIds,
    planIds,
    entityNames,
  }
  for (const [index, row] of tables.session_refs.entries()) {
    const where = `session_refs[${index}]`
    if (typeof row.session_id !== 'string' || !sessionIds.has(row.session_id)) {
      add(
        'session_refs',
        index,
        `session "${String(row.session_id)}" does not exist — ${where}.session_id references a missing session; restore the missing session or remove the dangling ref before retrying`,
      )
      continue
    }
    const refProblem = sessionRefExistsProblem(row.ref, `${where}.ref`, sessionRefSets)
    if (refProblem !== null) {
      add('session_refs', index, refProblem)
      continue
    }
    if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
      add('session_refs', index, `${where}: created_at must be an ISO timestamp`)
    }
  }
  for (const [index, row] of tables.handoff_sections.entries()) {
    if (row.scope_kind !== 'task' || row.deleted === 1) continue
    if (typeof row.scope_id !== 'string') continue
    const taskInfo = archivedTasks.get(row.scope_id)
    if (taskInfo === undefined || taskInfo) {
      add(
        'handoff_sections',
        index,
        `handoff_sections[${index}]: live task-scoped handoff row references archived or missing task "${row.scope_id}"; retire the row (deleted=1) or restore the task before retrying`,
      )
    }
  }
  return issues
}

function buildAnomalyIndex(rows: readonly DumpRow[]): Map<string, Set<string>> {
  const index = new Map<string, Set<string>>()
  for (const row of rows) {
    if (typeof row.task_id !== 'string' || typeof row.source !== 'string') continue
    const group = index.get(row.source) ?? new Set<string>()
    group.add(row.task_id)
    index.set(row.source, group)
  }
  return index
}

function previewAnomalyIndex(tables: DumpTables): Map<string, Set<string>> {
  const rows = tables.task_id_anomalies
  for (const [index, row] of rows.entries()) {
    if (anomalyRowProblem(index, row) !== null) return new Map()
  }
  for (const group of TABLE_KEYS.task_id_anomalies) {
    const seen = new Set<string>()
    for (const row of rows) {
      if (group.some((column) => row[column] === undefined)) continue
      const key = JSON.stringify(group.map((column) => normalizeValue(row[column])))
      if (seen.has(key)) return new Map()
      seen.add(key)
    }
  }
  return buildAnomalyIndex(rows)
}

function assertReviewRef(
  value: unknown,
  label: string,
  reviews: Map<string, DumpRow>,
  parentLabel: string,
): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HarnessError(
      'invalid',
      `${label} must be a non-empty string review reference; fix the dump before retrying`,
    )
  }
  if (!reviews.has(value)) {
    throw new HarnessError(
      'not-found',
      `review "${value}" does not exist — ${label} references a missing ${parentLabel}; restore the missing review or remove the dangling child before retrying`,
    )
  }
  return value
}

function validateRowUniqueness(tables: DumpTables): void {
  for (const table of DUMP_TABLES) {
    for (const group of TABLE_KEYS[table]) {
      const seen = new Map<string, number>()
      for (const [index, row] of tables[table].entries()) {
        if (group.some((column) => row[column] === undefined)) continue
        const key = JSON.stringify(group.map((column) => normalizeValue(row[column])))
        const first = seen.get(key)
        if (first !== undefined) {
          throw new HarnessError(
            'invalid',
            `${table}[${index}] duplicates ${table}[${first}] on (${group.join(', ')}); remove the duplicate row before retrying`,
          )
        }
        seen.set(key, index)
      }
    }
  }
}

function anomalyRowProblem(index: number, row: DumpRow): string | null {
  const where = `task_id_anomalies[${index}]`
  if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
    return `${where}: id must be an integer`
  }
  if (typeof row.task_id !== 'string' || row.task_id.trim().length === 0) {
    return `${where}: task_id must be a non-empty string`
  }
  if (typeof row.source !== 'string' || row.source.trim().length === 0) {
    return `${where}: source must be a non-empty string`
  }
  if (typeof row.detail !== 'string' || row.detail.trim().length === 0) {
    return `${where}: detail must be a non-empty string`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  return null
}

function validateAnomalyRows(rows: readonly DumpRow[]): void {
  for (const [index, row] of rows.entries()) {
    const problem = anomalyRowProblem(index, row)
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
}

function detectCycle(edges: Map<string, readonly string[]>): string[] | null {
  const state = new Map<string, number>()
  for (const start of [...edges.keys()].sort()) {
    if ((state.get(start) ?? 0) !== 0) continue
    const path: string[] = []
    const stack: { node: string; deps: readonly string[]; index: number }[] = []
    const push = (node: string): void => {
      state.set(node, 1)
      path.push(node)
      stack.push({ node, deps: edges.get(node) ?? [], index: 0 })
    }
    push(start)
    while (stack.length > 0) {
      const frame = stack.at(-1)
      if (frame === undefined) break
      if (frame.index >= frame.deps.length) {
        stack.pop()
        path.pop()
        state.set(frame.node, 2)
        continue
      }
      const dep = frame.deps[frame.index] as string
      frame.index += 1
      const dependencyState = state.get(dep) ?? 0
      if (dependencyState === 1) {
        const startIndex = path.indexOf(dep)
        return [...path.slice(startIndex), dep]
      }
      if (dependencyState === 0) push(dep)
    }
  }
  return null
}

function tombstoneRowProblem(index: number, row: DumpRow, seen: Set<string>): string | null {
  const where = `task_tombstones[${index}]`
  if (typeof row.id !== 'string' || row.id.length === 0) {
    return `${where}: id must be a non-empty task id; fix the dump or restore from a valid backup`
  }
  if (!TASK_ID_PATTERN.test(row.id)) {
    return `${where}: id "${row.id}" is a malformed or ambiguous task id; use a T<n> id or lowercase slug`
  }
  if (seen.has(row.id)) {
    return `${where}: duplicate tombstone id "${row.id}"`
  }
  seen.add(row.id)
  if (typeof row.source !== 'string' || row.source.length === 0) {
    return `${where}: source must be a non-empty string`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  return null
}

function validateTombstoneRows(rows: readonly DumpRow[]): void {
  const seen = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const problem = tombstoneRowProblem(index, row, seen)
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
}

function allocatorRowProblems(rows: readonly DumpRow[]): { index: number; reason: string }[] {
  if (rows.length > 1) {
    return rows.map((_, index) => ({
      index,
      reason: 'task_allocator must contain at most one row',
    }))
  }
  const problems: { index: number; reason: string }[] = []
  for (const [index, row] of rows.entries()) {
    const where = `task_allocator[${index}]`
    if (row.id !== 1) {
      problems.push({ index, reason: `${where}: id must be 1` })
      continue
    }
    if (
      typeof row.last_number !== 'number' ||
      !Number.isSafeInteger(row.last_number) ||
      row.last_number < -1
    ) {
      problems.push({
        index,
        reason: `${where}: last_number must be an integer greater than or equal to -1`,
      })
    }
  }
  return problems
}

function validateAllocatorRows(rows: readonly DumpRow[]): void {
  const problem = allocatorRowProblems(rows)[0]
  if (problem !== undefined) throw new HarnessError('invalid', problem.reason)
}

function requirementRowProblem(index: number, row: DumpRow): string | null {
  const where = `requirements[${index}]`
  if (
    typeof row.ref !== 'string' ||
    !REQUIREMENT_REF_PATTERN.test(row.ref) ||
    !/^R(0|[1-9]\d{0,8})$/.test(row.ref)
  ) {
    return `${where}: ref "${String(row.ref)}" must be a canonical R-ref like R1`
  }
  if (typeof row.text !== 'string' || row.text.trim().length === 0) {
    return `${where}: text must be a non-empty string`
  }
  for (const column of ['created_at', 'updated_at'] as const) {
    if (typeof row[column] !== 'string' || Number.isNaN(Date.parse(row[column] as string))) {
      return `${where}: ${column} must be an ISO timestamp`
    }
  }
  return null
}

function validateRequirementRows(rows: readonly DumpRow[]): Set<string> {
  const refs = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const problem = requirementRowProblem(index, row)
    if (problem !== null) throw new HarnessError('invalid', problem)
    refs.add(row.ref as string)
  }
  return refs
}

function taskCriterionRowProblem(
  index: number,
  row: DumpRow,
  taskExists: (id: string) => boolean,
): string | null {
  const where = `task_criteria[${index}]`
  if (typeof row.task_id !== 'string' || !taskExists(row.task_id)) {
    return `task "${String(row.task_id)}" does not exist — ${where}.task_id references a missing task; restore the missing task or remove the dangling criterion before retrying`
  }
  if (
    typeof row.ref !== 'string' ||
    !CRITERION_REF_PATTERN.test(row.ref) ||
    !/^AC(0|[1-9]\d{0,8})$/.test(row.ref)
  ) {
    return `${where}: ref "${String(row.ref)}" must be a canonical AC-ref like AC1`
  }
  if (typeof row.text !== 'string' || row.text.trim().length === 0) {
    return `${where}: text must be a non-empty string`
  }
  if (typeof row.position !== 'number' || !Number.isSafeInteger(row.position) || row.position < 1) {
    return `${where}: position must be a positive integer`
  }
  const retiredAt = row.retired_at
  if (
    retiredAt !== null &&
    retiredAt !== undefined &&
    (typeof retiredAt !== 'string' || retiredAt.length === 0 || Number.isNaN(Date.parse(retiredAt)))
  ) {
    return `${where}: retired_at must be null or an ISO timestamp`
  }
  for (const column of ['created_at', 'updated_at'] as const) {
    if (typeof row[column] !== 'string' || Number.isNaN(Date.parse(row[column] as string))) {
      return `${where}: ${column} must be an ISO timestamp`
    }
  }
  return null
}

function validateTaskCriteriaRows(
  rows: readonly DumpRow[],
  taskExists: (id: string) => boolean,
): Set<string> {
  const keys = new Set<string>()
  for (const [index, row] of rows.entries()) {
    const problem = taskCriterionRowProblem(index, row, taskExists)
    if (problem !== null) throw new HarnessError('invalid', problem)
    keys.add(`${row.task_id as string}:${row.ref as string}`)
  }
  return keys
}

function reviewCriterionRowProblem(
  index: number,
  row: DumpRow,
  reviewRefs: ReadonlySet<string>,
  decisionRefs: ReadonlySet<string>,
): string | null {
  const where = `review_criteria[${index}]`
  if (row.id !== undefined && (typeof row.id !== 'number' || !Number.isSafeInteger(row.id))) {
    return `${where}: id must be an integer`
  }
  if (typeof row.review_ref !== 'string' || !reviewRefs.has(row.review_ref)) {
    return `review "${String(row.review_ref)}" does not exist — ${where}.review_ref references a missing parent review; restore the missing review or remove the dangling criterion result before retrying`
  }
  if (
    typeof row.criterion_ref !== 'string' ||
    !CRITERION_REF_PATTERN.test(row.criterion_ref) ||
    !/^AC(0|[1-9]\d{0,8})$/.test(row.criterion_ref)
  ) {
    return `${where}: criterion_ref "${String(row.criterion_ref)}" must be a canonical AC-ref like AC1`
  }
  if (typeof row.round !== 'number' || !Number.isSafeInteger(row.round) || row.round < 1) {
    return `${where}: round must be a positive integer`
  }
  if (row.status !== 'verified' && row.status !== 'unverified') {
    return `${where}: status must be "verified" or "unverified"`
  }
  if (typeof row.evidence !== 'string' || row.evidence.trim().length === 0) {
    return `${where}: evidence must be a non-empty string`
  }
  if (row.decision_ref !== null && row.decision_ref !== undefined) {
    if (
      typeof row.decision_ref !== 'string' ||
      !DECISION_REF_PATTERN.test(row.decision_ref) ||
      !decisionRefs.has(row.decision_ref)
    ) {
      return `decision "${String(row.decision_ref)}" does not exist — ${where}.decision_ref references a missing decision; restore the missing decision or clear the reference before retrying`
    }
  }
  for (const column of ['created_at', 'updated_at'] as const) {
    if (typeof row[column] !== 'string' || Number.isNaN(Date.parse(row[column] as string))) {
      return `${where}: ${column} must be an ISO timestamp`
    }
  }
  return null
}

function readinessRequirementSnapshotRowProblem(
  index: number,
  row: DumpRow,
  taskExists: (id: string) => boolean,
  readinessKeys: ReadonlySet<string>,
  requirementRefs: ReadonlySet<string>,
): string | null {
  const where = `readiness_requirement_snapshots[${index}]`
  if (typeof row.task_id !== 'string' || !taskExists(row.task_id)) {
    return `task "${String(row.task_id)}" does not exist — ${where}.task_id references a missing task; restore the missing task or remove the dangling snapshot before retrying`
  }
  if (typeof row.revision !== 'number' || !Number.isSafeInteger(row.revision) || row.revision < 1) {
    return `${where}: revision must be a positive integer`
  }
  if (!readinessKeys.has(`${row.task_id}:${row.revision}`)) {
    return `readiness drill (${row.task_id}, revision ${row.revision}) does not exist — ${where} references a missing readiness revision; restore the drill or remove the dangling snapshot before retrying`
  }
  if (
    typeof row.req_ref !== 'string' ||
    !REQUIREMENT_REF_PATTERN.test(row.req_ref) ||
    !/^R(0|[1-9]\d{0,8})$/.test(row.req_ref)
  ) {
    return `${where}: req_ref "${String(row.req_ref)}" must be a canonical R-ref like R1`
  }
  if (!requirementRefs.has(row.req_ref)) {
    return `requirement "${row.req_ref}" does not exist — ${where}.req_ref references a missing requirement; restore the requirement or remove the dangling snapshot before retrying`
  }
  if (typeof row.req_text !== 'string' || row.req_text.trim().length === 0) {
    return `${where}: req_text must be a non-empty string`
  }
  if (typeof row.created_at !== 'string' || Number.isNaN(Date.parse(row.created_at))) {
    return `${where}: created_at must be an ISO timestamp`
  }
  return null
}

function validateReadinessRequirementSnapshots(
  rows: readonly DumpRow[],
  taskExists: (id: string) => boolean,
  readinessKeys: ReadonlySet<string>,
  requirementRefs: ReadonlySet<string>,
): void {
  for (const [index, row] of rows.entries()) {
    const problem = readinessRequirementSnapshotRowProblem(
      index,
      row,
      taskExists,
      readinessKeys,
      requirementRefs,
    )
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
}

function validateReviewCriteriaRows(
  rows: readonly DumpRow[],
  reviews: ReadonlyMap<string, DumpRow>,
  decisions: ReadonlyMap<string, DumpRow>,
): void {
  const reviewRefs = new Set(reviews.keys())
  const decisionRefs = new Set(decisions.keys())
  for (const [index, row] of rows.entries()) {
    const problem = reviewCriterionRowProblem(index, row, reviewRefs, decisionRefs)
    if (problem !== null) throw new HarnessError('invalid', problem)
  }
}

function taskRowProblem(index: number, row: DumpRow): string | null {
  const where = `tasks[${index}]`
  if (typeof row.id !== 'string' || row.id.trim().length === 0) {
    return `${where}: id must be a non-empty string`
  }
  const archivedValue = row.archived_at
  if (
    archivedValue !== null &&
    archivedValue !== undefined &&
    (typeof archivedValue !== 'string' || Number.isNaN(Date.parse(archivedValue)))
  ) {
    return `${where}: archived_at must be null or an ISO timestamp`
  }
  return null
}

function findCycleNodes(edges: Map<string, readonly string[]>): Map<string, number> {
  const nodes = new Set<string>()
  for (const [source, deps] of edges) {
    nodes.add(source)
    for (const dep of deps) nodes.add(dep)
  }
  const adjacency = new Map<string, string[]>()
  const reverse = new Map<string, string[]>()
  for (const node of nodes) {
    adjacency.set(node, [])
    reverse.set(node, [])
  }
  for (const [source, deps] of edges) {
    for (const dep of deps) {
      adjacency.get(source)?.push(dep)
      reverse.get(dep)?.push(source)
    }
  }
  const visited = new Set<string>()
  const order: string[] = []
  for (const start of [...nodes].sort()) {
    if (visited.has(start)) continue
    visited.add(start)
    const stack: { node: string; next: number }[] = [{ node: start, next: 0 }]
    while (stack.length > 0) {
      const frame = stack.at(-1)
      if (frame === undefined) break
      const neighbors = adjacency.get(frame.node) ?? []
      if (frame.next < neighbors.length) {
        const neighbor = neighbors[frame.next] as string
        frame.next += 1
        if (!visited.has(neighbor)) {
          visited.add(neighbor)
          stack.push({ node: neighbor, next: 0 })
        }
      } else {
        order.push(frame.node)
        stack.pop()
      }
    }
  }
  const assigned = new Set<string>()
  const cycleNodes = new Map<string, number>()
  let componentId = 0
  for (let index = order.length - 1; index >= 0; index -= 1) {
    const start = order[index] as string
    if (assigned.has(start)) continue
    const component: string[] = []
    assigned.add(start)
    const stack = [start]
    while (stack.length > 0) {
      const node = stack.pop() as string
      component.push(node)
      for (const neighbor of reverse.get(node) ?? []) {
        if (assigned.has(neighbor)) continue
        assigned.add(neighbor)
        stack.push(neighbor)
      }
    }
    if (component.length > 1) {
      for (const node of component) cycleNodes.set(node, componentId)
      componentId += 1
      continue
    }
    const node = component[0] as string
    if ((adjacency.get(node) ?? []).includes(node)) {
      cycleNodes.set(node, componentId)
      componentId += 1
    }
  }
  return cycleNodes
}

function insertRow(db: DatabaseSync, table: string, row: DumpRow): number {
  const columns = Object.keys(row)
  if (columns.length === 0) return 0
  for (const column of columns) {
    if (!COLUMN_PATTERN.test(column)) {
      throw new HarnessError('invalid', `invalid column "${column}" in table "${table}"`)
    }
  }
  const statement = db.prepare(
    `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`,
  )
  const values = columns.map((column) => bindableValue(table, column, row[column]))
  return Number(statement.run(...values).changes)
}

function bindableValue(table: string, column: string, value: unknown): string | number | null {
  if (value === null || typeof value === 'string' || typeof value === 'number') return value
  if (typeof value === 'boolean') return value ? 1 : 0
  throw new HarnessError(
    'invalid',
    `column "${column}" of table "${table}" must be a string, number or null`,
  )
}
