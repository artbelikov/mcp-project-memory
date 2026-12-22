import type { DatabaseSync } from 'node:sqlite'
import { MAX_PROJECT_NAME_LENGTH } from '../config.js'
import { HarnessError } from '../errors.js'

export type ProjectIdentity = {
  id: string
  name: string
  createdAt: string
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i

type ProjectRow = {
  project_id: string
  name: string
  created_at: string
}

export function assertProjectIdentity(value: unknown): ProjectIdentity {
  if (typeof value !== 'object' || value === null) {
    throw new HarnessError('invalid', 'dump project identity is required')
  }
  const candidate = value as Record<string, unknown>
  const id = candidate.id
  const name = candidate.name
  const createdAt = candidate.createdAt
  if (typeof id !== 'string' || !UUID_PATTERN.test(id)) {
    throw new HarnessError(
      'invalid',
      'dump project.id must be a durable UUID assigned to the source store',
    )
  }
  if (typeof name !== 'string' || name.trim().length === 0) {
    throw new HarnessError('invalid', 'dump project.name must be a non-empty string')
  }
  if (name.length > MAX_PROJECT_NAME_LENGTH) {
    throw new HarnessError(
      'invalid',
      `dump project.name must be at most ${MAX_PROJECT_NAME_LENGTH} characters; got ${name.length}`,
    )
  }
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    throw new HarnessError('invalid', 'dump project.createdAt must be an ISO timestamp')
  }
  return { id, name, createdAt }
}

export function getProjectIdentity(db: DatabaseSync): ProjectIdentity {
  const row = db
    .prepare('SELECT project_id, name, created_at FROM project_meta WHERE id = 1')
    .get() as unknown as ProjectRow | undefined
  if (row === undefined) {
    throw new HarnessError(
      'invalid',
      'project identity is missing from project_meta; reopen the store with the current server or restore a valid dump',
    )
  }
  return { id: row.project_id, name: row.name, createdAt: row.created_at }
}

export function replaceProjectIdentity(db: DatabaseSync, identity: ProjectIdentity): void {
  const updated = db
    .prepare('UPDATE project_meta SET project_id = ?, name = ?, created_at = ? WHERE id = 1')
    .run(identity.id, identity.name, identity.createdAt)
  if (Number(updated.changes) === 0) {
    db.prepare(
      'INSERT INTO project_meta (id, project_id, name, created_at) VALUES (1, ?, ?, ?)',
    ).run(identity.id, identity.name, identity.createdAt)
  }
}
