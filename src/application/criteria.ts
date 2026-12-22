import { withTransaction } from '../db/database.js'
import type { CriteriaSetResult } from '../repositories/criteria.js'
import type { HarnessStore } from '../store.js'

export function setTaskCriteria(
  store: HarnessStore,
  args: { taskId: string; criteria: { ref: string; text: string }[]; claimToken?: string },
): CriteriaSetResult {
  const run = (): CriteriaSetResult => {
    store.claims.assertCanMutate(args.taskId, args.claimToken)
    const previousHash = store.criteria.hashForTask(args.taskId)
    const result = store.criteria.set(args.taskId, args.criteria)
    if (result.criteriaHash !== previousHash) {
      const active = store.reviews.findByTask(args.taskId)
      if (
        active !== null &&
        !active.legacy &&
        (active.phase === 'verified' || active.phase === 'waived')
      ) {
        store.reviews.revokeActive(
          args.taskId,
          'task criteria changed after verification; previous review approval is revoked',
        )
      }
    }
    return result
  }
  return store.db.isTransaction ? run() : withTransaction(store.db, run)
}
