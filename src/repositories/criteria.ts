import { createHash } from 'node:crypto'
import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import {
  assertString,
  CRITERION_REF_PATTERN,
  MAX_CRITERIA_ITEMS,
  MAX_CRITERION_TEXT_LENGTH,
  MAX_REQUIREMENT_TEXT_LENGTH,
  nextNumberIn,
  nowIso,
  REQUIREMENT_REF_PATTERN,
} from '../util.js'

export type Requirement = {
  ref: string
  text: string
  createdAt: string
  updatedAt: string
}

export type Criterion = {
  ref: string
  text: string
}

export type CriterionInput = {
  ref: string
  text: string
}

type RequirementRow = {
  ref: string
  text: string
  created_at: string
  updated_at: string
}

type CriterionRow = {
  task_id: string
  ref: string
  text: string
  position: number
}

export type CriteriaSetResult = {
  taskId: string
  criteria: Criterion[]
  criteriaHash: string
}

const CANONICAL_REQUIREMENT_REF = /^R(0|[1-9]\d{0,8})$/
const CANONICAL_CRITERION_REF = /^AC(0|[1-9]\d{0,8})$/

export function normalizeRequirementRef(value: unknown): string {
  const raw = assertString(value, 'requirement ref', 24).toUpperCase()
  if (!REQUIREMENT_REF_PATTERN.test(raw) || !CANONICAL_REQUIREMENT_REF.test(raw)) {
    throw new HarnessError(
      'invalid',
      `requirement ref "${raw}" is malformed or non-canonical; use an R-ref like R1 without leading zeros`,
    )
  }
  return raw
}

export function normalizeCriterionRef(value: unknown): string {
  const raw = assertString(value, 'criterion ref', 24).toUpperCase()
  if (!CRITERION_REF_PATTERN.test(raw) || !CANONICAL_CRITERION_REF.test(raw)) {
    throw new HarnessError(
      'invalid',
      `criterion ref "${raw}" is malformed or non-canonical; use an AC-ref like AC1 without leading zeros`,
    )
  }
  return raw
}

export function normalizeCriteria(inputs: readonly CriterionInput[]): Criterion[] {
  if (!Array.isArray(inputs)) {
    throw new HarnessError('invalid', 'criteria must be an array of { ref, text } entries')
  }
  if (inputs.length === 0) {
    throw new HarnessError('invalid', 'criteria must have at least one entry')
  }
  if (inputs.length > MAX_CRITERIA_ITEMS) {
    throw new HarnessError(
      'invalid',
      `criteria has ${inputs.length} entries; limit ${MAX_CRITERIA_ITEMS}`,
    )
  }
  const seen = new Set<string>()
  const result: Criterion[] = []
  for (const input of inputs) {
    const ref = normalizeCriterionRef(input.ref)
    if (seen.has(ref)) {
      throw new HarnessError('invalid', `criteria contains duplicate ref "${ref}"`)
    }
    seen.add(ref)
    const text = assertString(input.text, `criterion ${ref} text`, MAX_CRITERION_TEXT_LENGTH)
    result.push({ ref, text })
  }
  return result
}

export function criteriaHash(criteria: readonly Pick<Criterion, 'ref' | 'text'>[]): string {
  if (criteria.length === 0) return ''
  const canonical = [...criteria]
    .sort((left, right) => left.ref.localeCompare(right.ref))
    .map((criterion) => [criterion.ref, criterion.text])
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

export function requirementsHash(entries: readonly { ref: string; text: string }[]): string {
  if (entries.length === 0) return ''
  const canonical = [...entries]
    .sort((left, right) => left.ref.localeCompare(right.ref))
    .map((entry) => [entry.ref, entry.text])
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex')
}

export class RequirementsRepository {
  private readonly upsert: StatementSync
  private readonly selectByRef: StatementSync
  private readonly selectAll: StatementSync

  constructor(private readonly db: DatabaseSync) {
    this.upsert = db.prepare(
      `INSERT INTO requirements (ref, text, created_at, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(ref) DO UPDATE SET text = excluded.text, updated_at = excluded.updated_at`,
    )
    this.selectByRef = db.prepare('SELECT * FROM requirements WHERE ref = ?')
    this.selectAll = db.prepare(
      'SELECT * FROM requirements ORDER BY CAST(substr(ref, 2) AS INTEGER), ref',
    )
  }

  set(input: { ref?: string; text: string }): Requirement {
    const text = assertString(input.text, 'requirement text', MAX_REQUIREMENT_TEXT_LENGTH)
    return withTransaction(this.db, () => {
      const ref = input.ref === undefined ? this.allocateRef() : normalizeRequirementRef(input.ref)
      const existing = this.selectByRef.get(ref) as unknown as RequirementRow | undefined
      const at = nowIso()
      this.upsert.run(ref, text, existing?.created_at ?? at, at)
      return this.get(ref)
    })
  }

  get(ref: string): Requirement {
    const normalized = normalizeRequirementRef(ref)
    const row = this.selectByRef.get(normalized) as unknown as RequirementRow | undefined
    if (row === undefined) {
      throw new HarnessError('not-found', `requirement "${normalized}" does not exist`)
    }
    return toRequirement(row)
  }

  exists(ref: string): boolean {
    const normalized = ref.trim().toUpperCase()
    if (!CANONICAL_REQUIREMENT_REF.test(normalized)) return false
    return this.selectByRef.get(normalized) !== undefined
  }

  list(): Requirement[] {
    return (this.selectAll.all() as unknown as RequirementRow[]).map(toRequirement)
  }

  private allocateRef(): string {
    const refs = (this.selectAll.all() as unknown as { ref: string }[]).map((row) => row.ref)
    return `R${nextNumberIn(refs, REQUIREMENT_REF_PATTERN)}`
  }
}

export class CriteriaRepository {
  private readonly selectTask: StatementSync
  private readonly selectByTask: StatementSync
  private readonly selectByTaskRef: StatementSync
  private readonly selectTaskHash: StatementSync
  private readonly upsert: StatementSync
  private readonly retireRow: StatementSync
  private readonly selectRetired: StatementSync
  private readonly updateTaskHash: StatementSync

  constructor(private readonly db: DatabaseSync) {
    this.selectTask = db.prepare('SELECT id, status, archived_at FROM tasks WHERE id = ?')
    this.selectByTask = db.prepare(
      'SELECT task_id, ref, text, position FROM task_criteria WHERE task_id = ? AND retired_at IS NULL ORDER BY position ASC, ref ASC',
    )
    this.selectRetired = db.prepare(
      'SELECT task_id, ref, text, position FROM task_criteria WHERE task_id = ? AND retired_at IS NOT NULL ORDER BY position ASC, ref ASC',
    )
    this.selectByTaskRef = db.prepare(
      'SELECT task_id, ref, text, position FROM task_criteria WHERE task_id = ? AND ref = ? AND retired_at IS NULL',
    )
    this.selectTaskHash = db.prepare('SELECT criteria_hash FROM tasks WHERE id = ?')
    this.upsert = db.prepare(
      `INSERT INTO task_criteria (task_id, ref, text, position, retired_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, NULL, ?, ?)
       ON CONFLICT(task_id, ref) DO UPDATE SET
         text = excluded.text,
         position = excluded.position,
         retired_at = NULL,
         updated_at = excluded.updated_at`,
    )
    this.retireRow = db.prepare(
      'UPDATE task_criteria SET retired_at = ?, updated_at = ? WHERE task_id = ? AND ref = ? AND retired_at IS NULL',
    )
    this.updateTaskHash = db.prepare(
      'UPDATE tasks SET criteria_hash = ?, updated_at = ? WHERE id = ?',
    )
  }

  set(taskId: string, inputs: readonly CriterionInput[]): CriteriaSetResult {
    const task = this.selectTask.get(taskId) as unknown as
      | { id: string; status: string; archived_at: string | null }
      | undefined
    if (task === undefined) {
      throw new HarnessError('not-found', `task "${taskId}" does not exist`)
    }
    if (task.archived_at !== null) {
      throw new HarnessError(
        'conflict',
        `task "${taskId}" is archived and immutable; archived work keeps its criteria as history`,
      )
    }
    if (task.status === 'done' || task.status === 'cancelled') {
      throw new HarnessError(
        'conflict',
        `task "${taskId}" is ${task.status}; reopen it before editing its criteria so completion evidence is not rewritten`,
      )
    }
    const criteria = normalizeCriteria(inputs)
    const at = nowIso()
    const existing = this.listForTask(taskId)
    const keep = new Set(criteria.map((criterion) => criterion.ref))
    for (const row of existing) {
      if (!keep.has(row.ref)) this.retireRow.run(at, at, taskId, row.ref)
    }
    for (const [index, criterion] of criteria.entries()) {
      this.upsert.run(taskId, criterion.ref, criterion.text, index + 1, at, at)
    }
    const stored = this.listForTask(taskId)
    const hash = criteriaHash(stored)
    this.updateTaskHash.run(hash, at, taskId)
    return { taskId, criteria: stored, criteriaHash: hash }
  }

  listForTask(taskId: string): Criterion[] {
    return (this.selectByTask.all(taskId) as unknown as CriterionRow[]).map(toCriterion)
  }

  listRetired(taskId: string): Criterion[] {
    return (this.selectRetired.all(taskId) as unknown as CriterionRow[]).map(toCriterion)
  }

  get(taskId: string, ref: string): Criterion | null {
    const normalized = ref.trim().toUpperCase()
    const row = this.selectByTaskRef.get(taskId, normalized) as unknown as CriterionRow | undefined
    return row === undefined ? null : toCriterion(row)
  }

  exists(taskId: string, ref: string): boolean {
    return this.get(taskId, ref) !== null
  }

  hashForTask(taskId: string): string {
    const row = this.selectTaskHash.get(taskId) as unknown as { criteria_hash: string } | undefined
    return row?.criteria_hash ?? ''
  }

  isStructured(taskId: string): boolean {
    const row = this.db
      .prepare(
        'SELECT 1 AS present FROM task_criteria WHERE task_id = ? AND retired_at IS NULL LIMIT 1',
      )
      .get(taskId)
    return row !== undefined
  }
}

function toRequirement(row: RequirementRow): Requirement {
  return {
    ref: row.ref,
    text: row.text,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function toCriterion(row: CriterionRow): Criterion {
  return { ref: row.ref, text: row.text }
}
