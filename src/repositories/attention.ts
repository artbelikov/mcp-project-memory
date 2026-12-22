import type { HarnessStore } from '../store.js'
import { detectFactConflicts, type FactConflictGroup } from './facts.js'

export const STALE_HANDOFF_DAYS = 30
const PER_CATEGORY_LIMIT = 5

export type AttentionCode =
  | 'expired-claim'
  | 'knowledge-conflict'
  | 'stale-handoff'
  | 'missing-check'
  | 'review-blocker'
  | 'readiness-gap'

export type AttentionItem = {
  code: AttentionCode
  action: string
  detail: string
  taskId?: string
  owner?: string
  expiresAt?: string
  refs?: string[]
  subject?: string
  attribute?: string
  environment?: string | null
  name?: string
  scope?: string
  scopeId?: string | null
  ageDays?: number | null
  reviewRef?: string
  command?: string
  status?: string
  message?: string
}

export type AttentionReport = {
  counts: {
    expiredClaims: number
    knowledgeConflicts: number
    staleHandoffs: number
    missingChecks: number
    reviewBlockers: number
    readinessGaps: number
    total: number
  }
  truncated: boolean
  items: AttentionItem[]
}

export function buildAttention(
  store: HarnessStore,
  options: { taskId?: string; limit?: number } = {},
): AttentionReport {
  const taskId = options.taskId === undefined ? null : options.taskId.trim()
  const limit = Math.max(1, Math.min(50, options.limit ?? 12))
  const categories: AttentionItem[][] = []
  const expiredItems: AttentionItem[] = []
  const expiredClaims = store.claims.list().filter((claim) => {
    if (!claim.expired) return false
    return taskId === null || claim.taskId === taskId
  })
  for (const claim of expiredClaims) {
    expiredItems.push({
      code: 'expired-claim',
      action: `task_reclaim taskId=${claim.taskId}`,
      detail: `task_get ${claim.taskId}`,
      taskId: claim.taskId,
      owner: claim.owner,
      expiresAt: claim.expiresAt,
      status: 'expired',
      message: `expired claim lease for ${claim.taskId} owned by ${claim.owner} (expired ${claim.expiresAt})`,
    })
  }
  categories.push(expiredItems)

  const conflictItems: AttentionItem[] = []
  const conflicts = detectFactConflicts(store.db)
  for (const group of conflicts) {
    conflictItems.push(conflictAttentionItem(store, group))
  }
  categories.push(conflictItems)

  const staleItems: AttentionItem[] = []
  const nowDate = store.clock()
  const now =
    nowDate instanceof Date && Number.isFinite(nowDate.getTime()) ? nowDate.getTime() : Date.now()
  const handoffRows = store.db
    .prepare(
      `SELECT name, scope_kind, scope_id, updated_at FROM handoff_sections
       WHERE deleted = 0 ORDER BY position ASC, name ASC`,
    )
    .all() as unknown as {
    name: string
    scope_kind: string
    scope_id: string
    updated_at: string
  }[]
  for (const row of handoffRows) {
    const timestamp = Date.parse(row.updated_at)
    const ageDays = Number.isFinite(timestamp) ? Math.floor((now - timestamp) / 86_400_000) : null
    if (ageDays !== null && ageDays <= STALE_HANDOFF_DAYS) continue
    const scopeId = row.scope_kind === 'global' ? null : row.scope_id === '' ? null : row.scope_id
    if (taskId !== null && row.scope_kind === 'task' && scopeId !== null && scopeId !== taskId) {
      continue
    }
    const scoped =
      row.scope_kind === 'global'
        ? ''
        : ` scope=${row.scope_kind}${scopeId === null ? '' : ` scopeId=${scopeId}`}`
    staleItems.push({
      code: 'stale-handoff',
      action: `handoff_set name=${row.name}${scoped}`,
      detail: `handoff_get${scoped}`,
      name: row.name,
      scope: row.scope_kind,
      scopeId,
      ageDays,
      status: 'stale',
      message: `handoff section "${row.name}" is stale (${ageDays === null ? 'unknown age' : `${ageDays} days`})`,
    })
  }
  categories.push(staleItems)

  const missingItems: AttentionItem[] = []
  const blockerItems: AttentionItem[] = []
  const readinessItems: AttentionItem[] = []
  if (taskId !== null) {
    const review = store.reviews.findLatestByTask(taskId)
    if (review !== null && !review.legacy && review.revokedAt === null) {
      const detail = store.reviews.detail(review.ref)
      const promisedGaps = detail.reconciliation.promised.filter(
        (entry) => entry.state !== 'satisfied',
      )
      for (const entry of promisedGaps) {
        missingItems.push({
          code: 'missing-check',
          action: `review_check ref=${review.ref}`,
          detail: `review_get ${review.ref}`,
          taskId,
          reviewRef: review.ref,
          command: entry.command,
          status: entry.state,
          message:
            entry.reason ?? `review ${review.ref} check "${entry.command}" is ${entry.state}`,
        })
      }
      if (promisedGaps.length === 0 && detail.reconciliation.checkGaps.length > 0) {
        for (const gap of detail.reconciliation.checkGaps) {
          missingItems.push({
            code: 'missing-check',
            action: `review_check ref=${review.ref}`,
            detail: `review_get ${review.ref}`,
            taskId,
            reviewRef: review.ref,
            status: 'missing',
            message: gap.message,
          })
        }
      }
      for (const blocker of detail.gate.blockers) {
        if (blocker.code === 'review-checks') continue
        blockerItems.push({
          code: 'review-blocker',
          action: `review_get ${review.ref}`,
          detail: `review_get ${review.ref}`,
          taskId,
          reviewRef: review.ref,
          status: blocker.code,
          message: blocker.message,
        })
      }
    }
    const readiness = store.readiness.assess(taskId)
    if (!readiness.canStart) {
      for (const blocker of readiness.blockers) {
        readinessItems.push({
          code: 'readiness-gap',
          action: `readiness_set taskId=${taskId}`,
          detail: `readiness_get ${taskId}`,
          taskId,
          status: blocker.code,
          message: blocker.message,
        })
      }
    }
  }
  categories.push(missingItems, blockerItems, readinessItems)

  const counts = {
    expiredClaims: expiredItems.length,
    knowledgeConflicts: conflictItems.length,
    staleHandoffs: staleItems.length,
    missingChecks: missingItems.length,
    reviewBlockers: blockerItems.length,
    readinessGaps: readinessItems.length,
    total: categories.reduce((sum, items) => sum + items.length, 0),
  }
  const bounded = categories.map((items) => items.slice(0, PER_CATEGORY_LIMIT))
  const selected: AttentionItem[] = []
  let index = 0
  while (selected.length < limit && bounded.some((items) => index < items.length)) {
    for (const items of bounded) {
      if (selected.length >= limit) break
      const item = items[index]
      if (item !== undefined) selected.push(item)
    }
    index += 1
  }
  return {
    counts,
    truncated: counts.total > selected.length,
    items: selected,
  }
}

function conflictAttentionItem(store: HarnessStore, group: FactConflictGroup): AttentionItem {
  const disputedRef = group.refs.find((ref) => {
    try {
      return store.facts.get(ref).disputed
    } catch {
      return false
    }
  })
  if (disputedRef !== undefined) {
    return {
      code: 'knowledge-conflict',
      action: `fact_resolve ref=${disputedRef} note=resolve-disputed-conflict`,
      detail: `fact_get ${disputedRef}`,
      refs: group.refs,
      subject: group.subject,
      attribute: group.attribute,
      environment: group.environment,
      status: 'disputed',
      message: `disputed conflict for ${group.subject}.${group.attribute}${group.environment === null ? '' : ` in ${group.environment}`}: ${group.refs.join(', ')}`,
    }
  }
  const primary = group.refs[0] ?? ''
  const secondary = group.refs[1]
  return {
    code: 'knowledge-conflict',
    action: `fact_dispute ref=${primary}${secondary === undefined ? '' : ` targetRef=${secondary}`} note=conflicting-values-require-review`,
    detail: `fact_get ${primary}`,
    refs: group.refs,
    subject: group.subject,
    attribute: group.attribute,
    environment: group.environment,
    status: 'unresolved',
    message: `conflicting values for ${group.subject}.${group.attribute}${group.environment === null ? '' : ` in ${group.environment}`}: ${group.refs.join(', ')}`,
  }
}
