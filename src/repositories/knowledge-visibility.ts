import type { DatabaseSync } from 'node:sqlite'
import { todayIsoDate } from '../util.js'

const DECISION_SUPPRESSED_SUBQUERY = `(
  WITH RECURSIVE suppressed(ref) AS (
    SELECT supersedes FROM decisions WHERE supersedes IS NOT NULL
    UNION
    SELECT d.supersedes FROM decisions d
    JOIN suppressed s ON d.ref = s.ref
    WHERE d.supersedes IS NOT NULL
  )
  SELECT ref FROM suppressed
)`

export function decisionVisibleSql(alias = ''): string {
  return `${alias}ref NOT IN ${DECISION_SUPPRESSED_SUBQUERY}`
}

export function hiddenDecisionRefs(db: DatabaseSync): Set<string> {
  const rows = db
    .prepare(
      `WITH RECURSIVE suppressed(ref) AS (
         SELECT supersedes FROM decisions WHERE supersedes IS NOT NULL
         UNION
         SELECT d.supersedes FROM decisions d
         JOIN suppressed s ON d.ref = s.ref
         WHERE d.supersedes IS NOT NULL
       )
       SELECT ref FROM suppressed`,
    )
    .all() as unknown as { ref: string }[]
  return new Set(rows.map((row) => row.ref))
}

export function factNotSupersededSql(
  alias = 'f',
  today = todayIsoDate(),
): { sql: string; params: string[] } {
  const prefix = alias.length > 0 ? `${alias}.` : ''
  return {
    sql: `${prefix}ref NOT IN (
      SELECT s.supersedes FROM facts s
      WHERE s.supersedes IS NOT NULL
        AND (s.valid_from IS NULL OR s.valid_from <= ?)
        AND (s.valid_to IS NULL OR s.valid_to >= ?)
    )
    AND NOT EXISTS (
      SELECT 1 FROM fact_events fe
      JOIN facts target ON target.ref = fe.target_ref
      WHERE fe.action = 'supersede' AND fe.fact_ref = ${prefix}ref
        AND (target.valid_from IS NULL OR target.valid_from <= ?)
        AND (target.valid_to IS NULL OR target.valid_to >= ?)
    )`,
    params: [today, today, today, today],
  }
}

export function factVisibleSql(
  alias = 'f',
  today = todayIsoDate(),
): { sql: string; params: string[] } {
  const prefix = alias.length > 0 ? `${alias}.` : ''
  const notSuperseded = factNotSupersededSql(alias, today)
  return {
    sql: `${notSuperseded.sql}
    AND (${prefix}valid_from IS NULL OR ${prefix}valid_from <= ?)
    AND (${prefix}valid_to IS NULL OR ${prefix}valid_to >= ?)`,
    params: [...notSuperseded.params, today, today],
  }
}
