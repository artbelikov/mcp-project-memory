import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import { shouldRevokeOnTaskTransition } from '../repositories/review-policy.js'
import type { Task, TaskPatch } from '../repositories/tasks.js'
import type { HarnessStore } from '../store.js'

export type UpdateTaskInput = TaskPatch & {
  id: string
  headSha?: string
  diffHash?: string
  claimToken?: string
}

export function updateTask(store: HarnessStore, args: UpdateTaskInput): Task {
  const run = (): Task => {
    const { id, headSha, diffHash, claimToken, ...patch } = args
    const existing = store.tasks.get(id)
    if (existing.archivedAt !== null) {
      throw new HarnessError(
        'conflict',
        `task "${id}" is archived and immutable; archived work stays as history`,
      )
    }
    store.claims.assertCanMutate(id, claimToken)
    const nextStatus = patch.status ?? existing.status
    const nextSpec = patch.spec !== undefined ? patch.spec : existing.spec
    if (patch.status === 'in-progress') {
      store.readiness.assertCanStart(id, patch.spec)
    }
    const specChanged = nextSpec !== existing.spec
    if (existing.status === 'done' && specChanged && patch.status === undefined) {
      throw new HarnessError(
        'conflict',
        `task "${id}" is done; changing its spec would invalidate its completion evidence — reopen it with status "in-progress", "todo" or "cancelled" in the same update, or keep the spec unchanged`,
      )
    }
    if (patch.status === 'done') {
      store.reviews.assertCanComplete(id, headSha, diffHash, nextSpec)
    }
    const updated = store.tasks.update(id, patch, claimToken)
    if (
      shouldRevokeOnTaskTransition(existing.status, nextStatus) ||
      (nextStatus === 'cancelled' && existing.status !== 'cancelled')
    ) {
      store.reviews.revokeActive(
        id,
        `task changed from "${existing.status}" to "${nextStatus}"; previous review approval is revoked`,
      )
    } else if (specChanged) {
      const active = store.reviews.findByTask(id)
      if (
        active !== null &&
        !active.legacy &&
        (active.phase === 'verified' || active.phase === 'waived')
      ) {
        store.reviews.revokeActive(
          id,
          'task spec changed after verification; previous review approval is revoked',
        )
      }
    }
    return updated
  }
  return store.db.isTransaction ? run() : withTransaction(store.db, run)
}
