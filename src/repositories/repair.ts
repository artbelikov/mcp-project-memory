import { withTransaction } from '../db/database.js'
import type { HarnessStore } from '../store.js'
import { taskNumberFromId } from '../util.js'
import { type DoctorCheck, type DoctorReport, projectDoctor } from './diagnostics.js'
import { ensureFtsParity } from './transfer.js'

export type HealActionStatus = 'healed' | 'failed'

export type HealAction = {
  checkId: string
  action: string
  status: HealActionStatus
  count: number
  message: string
}

export type ProjectHealReport = {
  operation: 'project_heal'
  readOnly: false
  healed: HealAction[]
  healedCount: number
  failedCount: number
  report: DoctorReport
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function findCheck(report: DoctorReport, id: string): DoctorCheck | undefined {
  return report.checks.find((check) => check.id === id)
}

function healExpiredClaims(store: HarnessStore, check: DoctorCheck | undefined): HealAction | null {
  if (check === undefined || check.status === 'ok') return null
  const expired = store.claims.list().filter((claim) => claim.expired)
  if (expired.length === 0) return null
  const now = store.claims.nowIso()
  const changes = withTransaction(store.db, () => {
    const statement = store.db.prepare(
      `UPDATE task_claims
       SET state = 'invalidated', invalidated_at = ?, invalidated_reason = ?
       WHERE task_id = ? AND state = 'active' AND expires_at <= ?`,
    )
    let total = 0
    for (const claim of expired) {
      const result = statement.run(
        now,
        'expired claim lease cleared by doctor heal',
        claim.taskId,
        now,
      )
      total += Number(result.changes)
    }
    return total
  })
  if (changes === 0) return null
  return {
    checkId: 'expired-claims',
    action: 'clear-expired-claims',
    status: 'healed',
    count: changes,
    message: `Cleared ${changes} expired task claim lease(s).`,
  }
}

function healFtsMismatch(store: HarnessStore, check: DoctorCheck | undefined): HealAction | null {
  if (check === undefined || check.status === 'ok') return null
  try {
    withTransaction(store.db, () => ensureFtsParity(store.db))
    const count = Math.max(1, check.count)
    return {
      checkId: 'fts-mismatch',
      action: 'rebuild-fts',
      status: 'healed',
      count,
      message: `Rebuilt the facts FTS index (${count} parity issue(s) cleared).`,
    }
  } catch (error) {
    return {
      checkId: 'fts-mismatch',
      action: 'rebuild-fts',
      status: 'failed',
      count: check.count,
      message: `Could not rebuild the facts FTS index: ${errorMessage(error)}`,
    }
  }
}

function highestReservedTaskNumber(store: HarnessStore): number {
  const rows = store.db
    .prepare(
      `SELECT id FROM tasks
       UNION ALL
       SELECT id FROM task_tombstones`,
    )
    .all() as unknown as { id: string }[]
  let highest = -1
  for (const row of rows) {
    const number = taskNumberFromId(row.id)
    if (number !== null && number > highest) highest = number
  }
  return highest
}

function healAllocator(store: HarnessStore, check: DoctorCheck | undefined): HealAction | null {
  if (check === undefined || check.counts.allocatorBehind !== 1) return null
  const highest = highestReservedTaskNumber(store)
  const row = store.db.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get() as
    | { last_number: number }
    | undefined
  if (row === undefined || typeof row.last_number !== 'number') return null
  if (row.last_number >= highest) return null
  const updated = withTransaction(store.db, () => {
    const result = store.db
      .prepare('UPDATE task_allocator SET last_number = ? WHERE id = 1 AND last_number < ?')
      .run(highest, highest)
    return Number(result.changes)
  })
  if (updated === 0) return null
  return {
    checkId: 'duplicate-identities',
    action: 'advance-task-allocator',
    status: 'healed',
    count: 1,
    message: `Advanced task_allocator from ${row.last_number} to ${highest}.`,
  }
}

export function healProject(store: HarnessStore): ProjectHealReport {
  const before = projectDoctor(store)
  const actions: HealAction[] = []
  for (const action of [
    healExpiredClaims(store, findCheck(before, 'expired-claims')),
    healFtsMismatch(store, findCheck(before, 'fts-mismatch')),
    healAllocator(store, findCheck(before, 'duplicate-identities')),
  ]) {
    if (action !== null) actions.push(action)
  }
  const report = projectDoctor(store)
  return {
    operation: 'project_heal',
    readOnly: false,
    healed: actions,
    healedCount: actions.filter((action) => action.status === 'healed').length,
    failedCount: actions.filter((action) => action.status === 'failed').length,
    report,
  }
}
