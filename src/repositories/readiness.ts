import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { GateMode } from '../config.js'
import { withTransaction, withUniqueRetry } from '../db/database.js'
import { HarnessError, type HarnessErrorCode } from '../errors.js'
import {
  assertMaxLength,
  assertString,
  hashSpec,
  MAX_READINESS_ACCEPTANCE_LENGTH,
  MAX_READINESS_COMMAND_LENGTH,
  MAX_READINESS_GOAL_LENGTH,
  MAX_READINESS_ITEMS,
  MAX_READINESS_OUT_OF_SCOPE_LENGTH,
  MAX_READINESS_SERVE_LENGTH,
  nowIso,
} from '../util.js'
import { type ClaimClock, TaskClaimsRepository } from './claims.js'
import { requirementsHash } from './criteria.js'

const READINESS_SERVE_PATTERN = /^(?:[RDFT]\d{1,9}|AC\d{1,9})$/
const READINESS_CRITERION_PATTERN = /^AC\d{1,9}$/
const SPEC_HASH_PATTERN = /^[a-fA-F0-9]{64}$/
const MIN_ACCEPTANCE_QUOTE_LENGTH = 8

export type ReadinessRecord = {
  taskId: string
  revision: number
  goal: string
  acceptance: string
  criteria: string[] | null
  criteriaHash: string | null
  requirementsHash: string | null
  serves: string[]
  outOfScope: string[]
  commands: string[]
  specHash: string
  createdAt: string
}

export type ReadinessInput = {
  taskId: string
  goal: string
  acceptance?: string
  criteria?: string[]
  serves?: string[]
  outOfScope: string[]
  commands: string[]
  claimToken?: string
}

export type ReadinessBlocker = {
  code: HarnessErrorCode
  message: string
}

export type ReadinessAssessment = {
  record: ReadinessRecord | null
  blockers: ReadinessBlocker[]
  canStart: boolean
}

export type ReadinessHealth = {
  inProgress: number
  missing: number
  stale: number
  samples: { missing: string[]; stale: string[] }
}

type ReadinessRow = {
  task_id: string
  revision: number
  goal: string
  acceptance: string
  criteria: string | null
  criteria_hash: string | null
  requirements_hash: string | null
  serves: string
  out_of_scope: string
  commands: string
  spec_hash: string
  created_at: string
}

type TaskRow = {
  id: string
  status: string
  spec: string
  archived_at: string | null
  criteria_hash: string
}

export class ReadinessRepository {
  private readonly insertCheck: StatementSync
  private readonly insertSnapshot: StatementSync
  private readonly selectLatest: StatementSync
  private readonly nextRevision: StatementSync
  private readonly selectTask: StatementSync
  private readonly selectDecision: StatementSync
  private readonly selectFact: StatementSync
  private readonly selectRequirement: StatementSync
  private readonly selectCriterion: StatementSync
  private readonly selectRequirementSnapshots: StatementSync
  private readonly claims: TaskClaimsRepository

  constructor(
    private readonly db: DatabaseSync,
    private readonly gateMode: GateMode,
    clock: ClaimClock = () => new Date(),
  ) {
    this.claims = new TaskClaimsRepository(db, clock)
    this.insertCheck = db.prepare(
      `INSERT INTO readiness_checks
        (task_id, revision, goal, acceptance, criteria, criteria_hash, requirements_hash, serves, out_of_scope, commands, spec_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.insertSnapshot = db.prepare(
      `INSERT OR REPLACE INTO readiness_requirement_snapshots
        (task_id, revision, req_ref, req_text, created_at)
       VALUES (?, ?, ?, ?, ?)`,
    )
    this.selectLatest = db.prepare(
      'SELECT * FROM readiness_checks WHERE task_id = ? ORDER BY revision DESC, id DESC LIMIT 1',
    )
    this.nextRevision = db.prepare(
      'SELECT COALESCE(MAX(revision), 0) + 1 AS next FROM readiness_checks WHERE task_id = ?',
    )
    this.selectTask = db.prepare(
      'SELECT id, status, spec, archived_at, criteria_hash FROM tasks WHERE id = ?',
    )
    this.selectDecision = db.prepare('SELECT 1 FROM decisions WHERE ref = ?')
    this.selectFact = db.prepare('SELECT 1 FROM facts WHERE ref = ?')
    this.selectRequirement = db.prepare('SELECT text FROM requirements WHERE ref = ?')
    this.selectRequirementSnapshots = db.prepare(
      'SELECT req_ref, req_text FROM readiness_requirement_snapshots WHERE task_id = ? AND revision = ? ORDER BY req_ref',
    )
    this.selectCriterion = db.prepare(
      'SELECT 1 FROM task_criteria WHERE task_id = ? AND ref = ? AND retired_at IS NULL',
    )
  }

  record(input: ReadinessInput): ReadinessRecord {
    const task = this.task(input.taskId)
    if (task.archived_at !== null) {
      throw new HarnessError(
        'invalid',
        `task "${task.id}" is archived; the readiness drill runs before work starts, not on historical work`,
      )
    }
    if (task.status === 'done' || task.status === 'cancelled') {
      throw new HarnessError(
        'invalid',
        `task "${task.id}" is ${task.status}; the readiness drill runs before work starts, not after it ends`,
      )
    }
    const goal = assertString(input.goal, 'goal', MAX_READINESS_GOAL_LENGTH)
    const structured = this.isStructured(task.id)
    const selectedCriteria = normalizeCriteriaSelection(input.criteria, structured, task.id)
    let acceptance: string
    if (structured) {
      if (selectedCriteria !== null) {
        for (const criterion of selectedCriteria) {
          if (this.selectCriterion.get(task.id, criterion) === undefined) {
            throw new HarnessError(
              'not-found',
              `criterion "${criterion}" does not exist on task "${task.id}"`,
            )
          }
        }
      }
      acceptance = normalizeOptionalAcceptance(input.acceptance)
    } else {
      acceptance = assertString(input.acceptance, 'acceptance', MAX_READINESS_ACCEPTANCE_LENGTH)
      assertAcceptanceQuotesSpec(acceptance, task.spec)
    }
    const serves = normalizeServes(input.serves ?? [])
    for (const ref of serves) this.assertRefExists(task.id, ref)
    const criteriaHash = structured ? task.criteria_hash : null
    const requirementEntries = serves
      .filter((ref) => ref.startsWith('R'))
      .map((ref) => ({
        ref,
        text: (this.selectRequirement.get(ref) as unknown as { text: string }).text,
      }))
    const requirementsDigest =
      requirementEntries.length === 0 ? null : requirementsHash(requirementEntries)
    const outOfScope = normalizeItems(
      input.outOfScope,
      'outOfScope',
      MAX_READINESS_OUT_OF_SCOPE_LENGTH,
    )
    const commands = normalizeItems(input.commands, 'commands', MAX_READINESS_COMMAND_LENGTH)
    withUniqueRetry(() =>
      withTransaction(this.db, () => {
        this.claims.assertCanMutate(task.id, input.claimToken)
        const next = (this.nextRevision.get(task.id) as { next: number }).next
        const at = nowIso()
        this.insertCheck.run(
          task.id,
          next,
          goal,
          acceptance,
          selectedCriteria === null ? null : JSON.stringify(selectedCriteria),
          criteriaHash,
          requirementsDigest,
          JSON.stringify(serves),
          JSON.stringify(outOfScope),
          JSON.stringify(commands),
          hashSpec(task.spec),
          at,
        )
        for (const entry of requirementEntries) {
          this.insertSnapshot.run(task.id, next, entry.ref, entry.text, at)
        }
      }),
    )
    return this.latest(task.id) as ReadinessRecord
  }

  latest(taskId: string): ReadinessRecord | null {
    const row = this.selectLatest.get(taskId)
    return row === undefined ? null : toRecord(row as unknown as ReadinessRow)
  }

  assess(taskId: string, nextSpec?: string): ReadinessAssessment {
    const task = this.task(taskId)
    const record = this.latest(taskId)
    const blockers: ReadinessBlocker[] = []
    if (record === null) {
      blockers.push({
        code: 'readiness-required',
        message: `task "${task.id}" has no readiness drill; record goal, acceptance or criteria, refs, out-of-scope and proving commands with readiness_set before starting`,
      })
    } else if (!drillMatches(record, nextSpec ?? task.spec)) {
      blockers.push({
        code: 'readiness-stale',
        message: `task "${task.id}" readiness drill does not match the current spec; re-record it with readiness_set so the brief-back quotes the work`,
      })
    } else {
      const staleRequirements = this.requirementsStaleness(record)
      if (staleRequirements !== null) {
        blockers.push({ code: 'readiness-stale', message: staleRequirements })
      }
      const staleCriteria = this.criteriaStaleness(task, record)
      if (staleCriteria !== null) {
        blockers.push({ code: 'readiness-stale', message: staleCriteria })
      }
    }
    return { record, blockers, canStart: blockers.length === 0 }
  }

  assertCanStart(taskId: string, nextSpec?: string): ReadinessAssessment {
    const assessment = this.assess(taskId, nextSpec)
    if (this.gateMode !== 'enforce') return assessment
    const first = assessment.blockers[0]
    if (first !== undefined) throw new HarnessError(first.code, first.message)
    return assessment
  }

  health(): ReadinessHealth {
    const staleCondition = `EXISTS (
      SELECT 1 FROM readiness_checks r
      WHERE r.id = (
        SELECT rc.id FROM readiness_checks rc
        WHERE rc.task_id = t.id ORDER BY rc.revision DESC, rc.id DESC LIMIT 1
      ) AND (
        lower(r.spec_hash) <> lower(t.spec_hash)
        OR (r.criteria_hash IS NULL AND t.criteria_hash <> '')
        OR (r.criteria_hash IS NOT NULL AND r.criteria_hash <> t.criteria_hash)
        OR EXISTS (
          SELECT 1 FROM readiness_requirement_snapshots s
          LEFT JOIN requirements req ON req.ref = s.req_ref
          WHERE s.task_id = r.task_id AND s.revision = r.revision
            AND (req.ref IS NULL OR req.text <> s.req_text)
        )
      )
    )`
    const counts = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM tasks t
            WHERE t.status = 'in-progress' AND t.archived_at IS NULL) AS in_progress,
           (SELECT COUNT(*) FROM tasks t
            WHERE t.status = 'in-progress' AND t.archived_at IS NULL
              AND NOT EXISTS (SELECT 1 FROM readiness_checks r WHERE r.task_id = t.id)) AS missing,
           (SELECT COUNT(*) FROM tasks t
            WHERE t.status = 'in-progress' AND t.archived_at IS NULL AND ${staleCondition}) AS stale`,
      )
      .get() as { in_progress: number; missing: number; stale: number }
    const missing = this.db
      .prepare(
        `SELECT t.id AS id FROM tasks t
         WHERE t.status = 'in-progress' AND t.archived_at IS NULL
           AND NOT EXISTS (SELECT 1 FROM readiness_checks r WHERE r.task_id = t.id)
         ORDER BY t.id LIMIT 10`,
      )
      .all() as unknown as { id: string }[]
    const stale = this.db
      .prepare(
        `SELECT t.id AS id FROM tasks t
         WHERE t.status = 'in-progress' AND t.archived_at IS NULL AND ${staleCondition}
         ORDER BY t.id LIMIT 10`,
      )
      .all() as unknown as { id: string }[]
    return {
      inProgress: counts.in_progress,
      missing: counts.missing,
      stale: counts.stale,
      samples: {
        missing: missing.map((row) => row.id),
        stale: stale.map((row) => row.id),
      },
    }
  }

  private task(taskId: string): TaskRow {
    const row = this.selectTask.get(taskId)
    if (row === undefined) {
      throw new HarnessError('not-found', `task "${taskId}" does not exist`)
    }
    return row as unknown as TaskRow
  }

  private isStructured(taskId: string): boolean {
    return (
      this.db
        .prepare(
          'SELECT 1 AS present FROM task_criteria WHERE task_id = ? AND retired_at IS NULL LIMIT 1',
        )
        .get(taskId) !== undefined
    )
  }

  private criteriaStaleness(task: TaskRow, record: ReadinessRecord): string | null {
    if (record.criteria === null) {
      if (task.criteria_hash !== '') {
        return `task "${task.id}" now has structured criteria but its readiness drill is a legacy quote drill; re-record it with readiness_set and the selected criterion IDs`
      }
      return null
    }
    if (record.criteriaHash === null || record.criteriaHash !== task.criteria_hash) {
      return `task "${task.id}" criteria changed after the readiness drill; re-record it with readiness_set so the selected criterion IDs match the current criteria`
    }
    for (const criterion of record.criteria ?? []) {
      if (this.selectCriterion.get(task.id, criterion) === undefined) {
        return `task "${task.id}" readiness drill cites criterion "${criterion}" which is no longer defined; re-record it with readiness_set`
      }
    }
    return null
  }

  private requirementsStaleness(record: ReadinessRecord): string | null {
    if (record.requirementsHash === null) {
      const snapshots = this.selectRequirementSnapshots.all(record.taskId, record.revision) as
        | { req_ref: string; req_text: string }[]
        | unknown
      const rows = snapshots as { req_ref: string; req_text: string }[]
      if (rows.length === 0) return null
      for (const snapshot of rows) {
        const requirement = this.selectRequirement.get(snapshot.req_ref) as unknown as
          | { text: string }
          | undefined
        if (requirement === undefined) {
          return `task "${record.taskId}" readiness drill cites requirement "${snapshot.req_ref}" which no longer exists; re-record it with readiness_set`
        }
        if (requirement.text !== snapshot.req_text) {
          return `task "${record.taskId}" cited requirement text changed after the readiness drill; re-record it with readiness_set`
        }
      }
      return null
    }
    const current = record.serves
      .filter((ref) => ref.startsWith('R'))
      .map((ref) => {
        const row = this.selectRequirement.get(ref) as unknown as { text: string } | undefined
        return row === undefined ? null : { ref, text: row.text }
      })
    if (current.some((entry) => entry === null)) {
      return `task "${record.taskId}" readiness drill cites a requirement that no longer exists; re-record it with readiness_set`
    }
    const entries = current.filter(
      (entry): entry is { ref: string; text: string } => entry !== null,
    )
    const digest = entries.length === 0 ? null : requirementsHash(entries)
    if (digest !== record.requirementsHash) {
      return `task "${record.taskId}" cited requirement text changed after the readiness drill; re-record it with readiness_set`
    }
    return null
  }

  private assertRefExists(taskId: string, ref: string): void {
    if (ref.startsWith('R')) {
      if (this.selectRequirement.get(ref) === undefined) {
        throw new HarnessError('not-found', `requirement "${ref}" does not exist`)
      }
      return
    }
    if (READINESS_CRITERION_PATTERN.test(ref)) {
      if (this.selectCriterion.get(taskId, ref) === undefined) {
        throw new HarnessError('not-found', `criterion "${ref}" does not exist on task "${taskId}"`)
      }
      return
    }
    if (ref.startsWith('D')) {
      if (this.selectDecision.get(ref) === undefined) {
        throw new HarnessError('not-found', `decision "${ref}" does not exist`)
      }
      return
    }
    if (ref.startsWith('F')) {
      if (this.selectFact.get(ref) === undefined) {
        throw new HarnessError('not-found', `fact "${ref}" does not exist`)
      }
      return
    }
    if (ref.startsWith('T')) {
      if (this.selectTask.get(ref) === undefined) {
        throw new HarnessError('not-found', `task "${ref}" does not exist`)
      }
      return
    }
    throw new HarnessError(
      'invalid',
      `serves entry "${ref}" must be R<n> (plan requirement), D<n> (decision), F<n> (fact) or T<n> (task)`,
    )
  }

  selectedCriteriaForLatest(taskId: string): string[] | null {
    const record = this.latest(taskId)
    return record?.criteria ?? null
  }

  servedBy(taskId: string): string[] {
    const rows = this.db
      .prepare(
        'SELECT task_id, serves FROM readiness_checks ORDER BY task_id, revision DESC, id DESC',
      )
      .all() as unknown as { task_id: string; serves: string }[]
    const seen = new Set<string>()
    const citedBy: string[] = []
    for (const row of rows) {
      if (row.task_id === taskId || seen.has(row.task_id)) continue
      seen.add(row.task_id)
      if (parseList(row.serves, 'serves').includes(taskId)) citedBy.push(row.task_id)
    }
    return citedBy.sort()
  }
}

function normalizeServes(values: readonly string[]): string[] {
  if (!Array.isArray(values)) {
    throw new HarnessError('invalid', 'serves must be an array of refs')
  }
  if (values.length > MAX_READINESS_ITEMS) {
    throw new HarnessError(
      'invalid',
      `serves has ${values.length} entries; limit ${MAX_READINESS_ITEMS}`,
    )
  }
  const unique: string[] = []
  for (const value of values) {
    const ref = assertString(value, 'serves', MAX_READINESS_SERVE_LENGTH).toUpperCase()
    if (!READINESS_SERVE_PATTERN.test(ref)) {
      throw new HarnessError(
        'invalid',
        `serves entry "${ref}" must be R<n> (requirement), D<n> (decision), F<n> (fact), T<n> (task) or AC<n> (criterion)`,
      )
    }
    if (!unique.includes(ref)) unique.push(ref)
  }
  return unique
}

function normalizeItems(values: readonly string[], label: string, maxLength: number): string[] {
  if (!Array.isArray(values)) {
    throw new HarnessError('invalid', `${label} must be an array of strings`)
  }
  if (values.length === 0) {
    throw new HarnessError('invalid', `${label} must have at least one entry`)
  }
  if (values.length > MAX_READINESS_ITEMS) {
    throw new HarnessError(
      'invalid',
      `${label} has ${values.length} entries; limit ${MAX_READINESS_ITEMS}`,
    )
  }
  const unique: string[] = []
  for (const value of values) {
    const text = assertString(value, label, maxLength)
    if (!unique.includes(text)) unique.push(text)
  }
  return unique
}

function assertAcceptanceQuotesSpec(acceptance: string, spec: string): void {
  const quoted = normalizeWhitespace(acceptance)
  if (quoted.length < MIN_ACCEPTANCE_QUOTE_LENGTH) {
    throw new HarnessError(
      'invalid',
      `acceptance must be at least ${MIN_ACCEPTANCE_QUOTE_LENGTH} characters and quote the task spec, not paraphrase it`,
    )
  }
  if (spec.trim().length === 0) {
    throw new HarnessError(
      'invalid',
      'task spec is empty; write testable acceptance criteria into the task spec before running the readiness drill',
    )
  }
  if (!normalizeWhitespace(spec).includes(quoted)) {
    throw new HarnessError(
      'invalid',
      'acceptance must quote the task spec verbatim (whitespace-insensitive); quote one or more acceptance criteria from the spec',
    )
  }
}

function quotesSpec(acceptance: string, spec: string): boolean {
  const quoted = normalizeWhitespace(acceptance)
  return (
    quoted.length >= MIN_ACCEPTANCE_QUOTE_LENGTH &&
    spec.trim().length > 0 &&
    normalizeWhitespace(spec).includes(quoted)
  )
}

function drillMatches(record: ReadinessRecord, spec: string): boolean {
  if (record.specHash.toLowerCase() !== hashSpec(spec)) return false
  if (record.criteria !== null) return true
  return quotesSpec(record.acceptance, spec)
}

function normalizeCriteriaSelection(
  value: unknown,
  structured: boolean,
  taskId: string,
): string[] | null {
  if (value === undefined) {
    if (structured) {
      throw new HarnessError(
        'invalid',
        `task "${taskId}" uses structured criteria; pass criteria with the selected criterion IDs instead of an acceptance quote`,
      )
    }
    return null
  }
  if (!structured) {
    throw new HarnessError(
      'invalid',
      `task "${taskId}" has no structured criteria; define them with criteria_set or use the legacy acceptance quote`,
    )
  }
  if (!Array.isArray(value) || value.length === 0) {
    throw new HarnessError('invalid', 'criteria must be a non-empty array of criterion IDs')
  }
  if (value.length > MAX_READINESS_ITEMS) {
    throw new HarnessError(
      'invalid',
      `criteria has ${value.length} entries; limit ${MAX_READINESS_ITEMS}`,
    )
  }
  const unique: string[] = []
  for (const entry of value) {
    const ref = assertString(entry, 'criteria', MAX_READINESS_SERVE_LENGTH).toUpperCase()
    if (!READINESS_CRITERION_PATTERN.test(ref)) {
      throw new HarnessError('invalid', `criteria entry "${ref}" must be an AC-ref like AC1`)
    }
    if (!unique.includes(ref)) unique.push(ref)
  }
  return unique
}

function normalizeOptionalAcceptance(value: string | undefined): string {
  if (value === undefined) return ''
  const trimmed = value.trim()
  assertMaxLength(trimmed, 'acceptance', MAX_READINESS_ACCEPTANCE_LENGTH)
  return trimmed
}

export type ReadinessReferenceLookup = {
  taskExists: (id: string) => boolean
  tombstoneExists: (id: string) => boolean
  decisionExists: (ref: string) => boolean
  factExists: (ref: string) => boolean
  requirementExists?: (ref: string) => boolean
  criterionExists?: (taskId: string, ref: string) => boolean
  taskIdAllowed?: (value: unknown) => boolean
  citationAllowed?: (id: string) => boolean
  servesAnomalyAllowed?: (taskId: unknown) => boolean
}

export function validateReadinessRows(
  db: DatabaseSync,
  rows: readonly Record<string, unknown>[],
): void {
  const selectTask = db.prepare('SELECT 1 FROM tasks WHERE id = ?')
  const selectTombstone = db.prepare('SELECT 1 FROM task_tombstones WHERE id = ?')
  const selectDecision = db.prepare('SELECT 1 FROM decisions WHERE ref = ?')
  const selectFact = db.prepare('SELECT 1 FROM facts WHERE ref = ?')
  const selectRequirement = db.prepare('SELECT 1 FROM requirements WHERE ref = ?')
  const selectCriterion = db.prepare('SELECT 1 FROM task_criteria WHERE task_id = ? AND ref = ?')
  const selectAnomaly = db.prepare(
    'SELECT 1 FROM task_id_anomalies WHERE task_id = ? AND source = ?',
  )
  const anomalyAllows = (source: string, value: unknown): boolean =>
    selectAnomaly.get(typeof value === 'string' ? value : String(value), source) !== undefined
  validateReadinessRowsAgainst(rows, {
    taskExists: (id) => selectTask.get(id) !== undefined,
    tombstoneExists: (id) => selectTombstone.get(id) !== undefined,
    decisionExists: (ref) => selectDecision.get(ref) !== undefined,
    factExists: (ref) => selectFact.get(ref) !== undefined,
    requirementExists: (ref) => selectRequirement.get(ref) !== undefined,
    criterionExists: (taskId, ref) => selectCriterion.get(taskId, ref) !== undefined,
    taskIdAllowed: (value) => anomalyAllows('readiness', value),
    citationAllowed: (id) => anomalyAllows('readiness.serves', id),
    servesAnomalyAllowed: (taskId) => anomalyAllows('readiness.serves', taskId),
  })
}

export function validateReadinessRowsAgainst(
  rows: readonly Record<string, unknown>[],
  lookup: ReadinessReferenceLookup,
): void {
  const citedTaskExists = (id: string): boolean =>
    lookup.taskExists(id) || lookup.tombstoneExists(id) || lookup.citationAllowed?.(id) === true
  for (const [index, row] of rows.entries()) {
    const where = `readiness_checks[${index}]`
    const taskId = row.task_id
    const taskIdAllowed = lookup.taskIdAllowed?.(taskId) === true
    if (
      !taskIdAllowed &&
      (typeof taskId !== 'string' || taskId.trim().length === 0 || !lookup.taskExists(taskId))
    ) {
      throw new HarnessError(
        'invalid',
        `${where}: task_id must reference an existing active or archived task row (not a tombstone) — restore the missing task or remove the dangling readiness row before retrying`,
      )
    }
    const revision = row.revision
    if (typeof revision !== 'number' || !Number.isSafeInteger(revision) || revision < 1) {
      throw new HarnessError('invalid', `${where}: revision must be a positive integer`)
    }
    const goal = row.goal
    if (typeof goal !== 'string' || goal.trim().length === 0) {
      throw new HarnessError('invalid', `${where}: goal must be a non-empty string`)
    }
    assertMaxLength(goal, `${where}: goal`, MAX_READINESS_GOAL_LENGTH)
    const criteriaValue = row.criteria
    let criteria: string[] | null = null
    if (criteriaValue !== null && criteriaValue !== undefined) {
      if (typeof criteriaValue !== 'string') {
        throw new HarnessError('invalid', `${where}: criteria must be null or a JSON string array`)
      }
      let parsed: unknown
      try {
        parsed = JSON.parse(criteriaValue)
      } catch {
        throw new HarnessError('invalid', `${where}: criteria is not valid JSON`)
      }
      if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
        throw new HarnessError('invalid', `${where}: criteria must be a JSON string array`)
      }
      if (parsed.length === 0 || parsed.length > MAX_READINESS_ITEMS) {
        throw new HarnessError(
          'invalid',
          `${where}: criteria must have 1-${MAX_READINESS_ITEMS} entries`,
        )
      }
      criteria = []
      for (const item of parsed) {
        const ref = item.toUpperCase()
        if (!READINESS_CRITERION_PATTERN.test(ref)) {
          throw new HarnessError('invalid', `${where}: criteria entry "${item}" must be AC<n>`)
        }
        if (criteria.includes(ref)) {
          throw new HarnessError('invalid', `${where}: criteria contains duplicate "${ref}"`)
        }
        if (
          lookup.criterionExists !== undefined &&
          !lookup.criterionExists(taskId as string, ref)
        ) {
          throw new HarnessError(
            'not-found',
            `criterion "${ref}" does not exist on task "${String(taskId)}"`,
          )
        }
        criteria.push(ref)
      }
      const criteriaHash = row.criteria_hash
      if (typeof criteriaHash !== 'string' || !SPEC_HASH_PATTERN.test(criteriaHash)) {
        throw new HarnessError(
          'invalid',
          `${where}: criteria_hash must be a 64-char hex sha256 when criteria is set`,
        )
      }
    } else if (row.criteria_hash !== null && row.criteria_hash !== undefined) {
      if (typeof row.criteria_hash !== 'string' || !SPEC_HASH_PATTERN.test(row.criteria_hash)) {
        throw new HarnessError(
          'invalid',
          `${where}: criteria_hash must be null or a 64-char hex sha256`,
        )
      }
    }
    if (
      row.requirements_hash !== null &&
      row.requirements_hash !== undefined &&
      (typeof row.requirements_hash !== 'string' || !SPEC_HASH_PATTERN.test(row.requirements_hash))
    ) {
      throw new HarnessError(
        'invalid',
        `${where}: requirements_hash must be null or a 64-char hex sha256`,
      )
    }
    const acceptance = row.acceptance
    if (typeof acceptance !== 'string') {
      throw new HarnessError('invalid', `${where}: acceptance must be a string`)
    }
    if (criteria === null && acceptance.trim().length === 0) {
      throw new HarnessError('invalid', `${where}: acceptance must be a non-empty string`)
    }
    assertMaxLength(acceptance, `${where}: acceptance`, MAX_READINESS_ACCEPTANCE_LENGTH)
    const specHash = row.spec_hash
    if (typeof specHash !== 'string' || !SPEC_HASH_PATTERN.test(specHash)) {
      throw new HarnessError('invalid', `${where}: spec_hash must be a 64-char hex sha256`)
    }
    for (const column of ['serves', 'out_of_scope', 'commands'] as const) {
      if (column === 'serves' && lookup.servesAnomalyAllowed?.(taskId) === true) continue
      const value = row[column]
      if (typeof value !== 'string') {
        throw new HarnessError('invalid', `${where}: ${column} must be a JSON string array`)
      }
      const list = parseList(value, `${where}.${column}`)
      if (column !== 'serves' && list.length === 0) {
        throw new HarnessError('invalid', `${where}: ${column} must have at least one entry`)
      }
      if (list.length > MAX_READINESS_ITEMS) {
        throw new HarnessError(
          'invalid',
          `${where}: ${column} has ${list.length} entries; limit ${MAX_READINESS_ITEMS}`,
        )
      }
      for (const item of list) {
        if (column === 'serves') {
          assertMaxLength(item, `${where}: serves entry`, MAX_READINESS_SERVE_LENGTH)
          if (lookup.citationAllowed?.(item) === true && /^[Tt]\d+$/.test(item)) continue
          if (!READINESS_SERVE_PATTERN.test(item)) {
            throw new HarnessError(
              'invalid',
              `${where}: serves entry "${item}" must be R<n>, D<n>, F<n>, T<n> or AC<n>`,
            )
          }
          if (item.startsWith('R') && lookup.requirementExists !== undefined) {
            if (!lookup.requirementExists(item)) {
              throw new HarnessError('not-found', `requirement "${item}" does not exist`)
            }
          }
          if (item.startsWith('D') && !lookup.decisionExists(item)) {
            throw new HarnessError('not-found', `decision "${item}" does not exist`)
          }
          if (item.startsWith('F') && !lookup.factExists(item)) {
            throw new HarnessError('not-found', `fact "${item}" does not exist`)
          }
          if (item.startsWith('AC')) {
            if (item !== item.toUpperCase()) {
              throw new HarnessError(
                'invalid',
                `${where}: serves criterion "${item}" must be uppercase`,
              )
            }
            if (
              lookup.criterionExists !== undefined &&
              !lookup.criterionExists(taskId as string, item)
            ) {
              throw new HarnessError(
                'not-found',
                `criterion "${item}" does not exist on task "${String(taskId)}"`,
              )
            }
          }
          if (item.startsWith('T') && !citedTaskExists(item)) {
            throw new HarnessError(
              'not-found',
              `task "${item}" does not exist — ${where} cites a missing task or historical tombstone; restore the missing task or remove the dangling citation before retrying`,
            )
          }
          continue
        }
        if (item.trim().length === 0) {
          throw new HarnessError('invalid', `${where}: ${column} entry must be non-empty`)
        }
        assertMaxLength(
          item,
          `${where}: ${column} entry`,
          column === 'out_of_scope'
            ? MAX_READINESS_OUT_OF_SCOPE_LENGTH
            : MAX_READINESS_COMMAND_LENGTH,
        )
      }
    }
    const createdAt = row.created_at
    if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
      throw new HarnessError('invalid', `${where}: created_at must be an ISO timestamp`)
    }
  }
}

function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function toRecord(row: ReadinessRow): ReadinessRecord {
  return {
    taskId: row.task_id,
    revision: row.revision,
    goal: row.goal,
    acceptance: row.acceptance,
    criteria: row.criteria === null ? null : parseList(row.criteria, 'criteria'),
    criteriaHash: row.criteria_hash,
    requirementsHash: row.requirements_hash ?? null,
    serves: parseList(row.serves, 'serves'),
    outOfScope: parseList(row.out_of_scope, 'out_of_scope'),
    commands: parseList(row.commands, 'commands'),
    specHash: row.spec_hash,
    createdAt: row.created_at,
  }
}

function parseList(text: string, label: string): string[] {
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    throw new HarnessError('invalid', `corrupt readiness row: ${label} is not valid JSON`)
  }
  if (!Array.isArray(parsed) || !parsed.every((item) => typeof item === 'string')) {
    throw new HarnessError('invalid', `corrupt readiness row: ${label} is not a string array`)
  }
  return parsed
}
