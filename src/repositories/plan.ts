import type { DatabaseSync, StatementSync } from 'node:sqlite'
import { withTransaction } from '../db/database.js'
import { HarnessError } from '../errors.js'
import {
  assertMaxLength,
  assertString,
  MAX_SECTION_CONTENT_LENGTH,
  MAX_SECTION_TITLE_LENGTH,
  nowIso,
  PLAN_SECTION_ID_PATTERN,
} from '../util.js'

export type PlanSectionSummary = {
  id: string
  title: string
  contentChars: number
  updatedAt: string
}

export type PlanSection = PlanSectionSummary & {
  content: string
  position: number
}

export type PlanPutInput = {
  id: string
  title: string
  content: string
  after?: string
}

type PlanRow = {
  id: string
  title: string
  content: string
  position: number
  updated_at: string
}

type PlanOrderRow = {
  id: string
  position: number
}

const MIN_PLAN_GAP = 1e-6

export class PlanRepository {
  private readonly db: DatabaseSync
  private readonly upsertSection: StatementSync
  private readonly upsertSectionPosition: StatementSync
  private readonly selectAll: StatementSync
  private readonly selectAllOrdered: StatementSync
  private readonly selectById: StatementSync
  private readonly selectOrderRowById: StatementSync
  private readonly selectMaxPosition: StatementSync
  private readonly selectNextAfter: StatementSync
  private readonly updatePosition: StatementSync
  private readonly deleteSection: StatementSync

  constructor(db: DatabaseSync) {
    this.db = db
    this.upsertSection = db.prepare(
      `INSERT INTO plan_sections (id, title, content, position, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, content = excluded.content, updated_at = excluded.updated_at`,
    )
    this.upsertSectionPosition = db.prepare(
      `INSERT INTO plan_sections (id, title, content, position, updated_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET title = excluded.title, content = excluded.content, position = excluded.position, updated_at = excluded.updated_at`,
    )
    this.selectAll = db.prepare('SELECT * FROM plan_sections ORDER BY position ASC, id ASC')
    this.selectAllOrdered = db.prepare(
      'SELECT id, position FROM plan_sections ORDER BY position ASC, id ASC',
    )
    this.selectById = db.prepare('SELECT * FROM plan_sections WHERE id = ?')
    this.selectOrderRowById = db.prepare('SELECT id, position FROM plan_sections WHERE id = ?')
    this.selectMaxPosition = db.prepare(
      'SELECT COALESCE(MAX(position), 0) AS max FROM plan_sections',
    )
    this.selectNextAfter = db.prepare(
      `SELECT id, position FROM plan_sections
       WHERE position > ? OR (position = ? AND id > ?)
       ORDER BY position ASC, id ASC LIMIT 1`,
    )
    this.updatePosition = db.prepare('UPDATE plan_sections SET position = ? WHERE id = ?')
    this.deleteSection = db.prepare('DELETE FROM plan_sections WHERE id = ?')
  }

  put(input: PlanPutInput): PlanSection {
    const id = assertSectionId(input.id)
    const title = assertString(input.title, 'title', MAX_SECTION_TITLE_LENGTH)
    assertMaxLength(input.content, 'content', MAX_SECTION_CONTENT_LENGTH)
    const at = nowIso()
    return withTransaction(this.db, () => {
      const existing = this.selectById.get(id)
      if (existing !== undefined) {
        this.upsertSection.run(id, title, input.content, 0, at)
        return this.get(id)
      }
      const position = this.resolvePosition(input.after)
      this.upsertSectionPosition.run(id, title, input.content, position, at)
      return this.get(id)
    })
  }

  get(id: string): PlanSection {
    const row = this.selectById.get(id)
    if (row === undefined) {
      throw new HarnessError('not-found', `plan section "${id}" does not exist`)
    }
    return toSection(row as unknown as PlanRow)
  }

  list(): PlanSectionSummary[] {
    const rows = this.selectAll.all() as unknown as PlanRow[]
    return rows.map((row) => {
      const section = toSection(row)
      return {
        id: section.id,
        title: section.title,
        contentChars: section.content.length,
        updatedAt: section.updatedAt,
      }
    })
  }

  summary(): { sections: number; updatedAt: string | null } {
    const row = this.db
      .prepare('SELECT COUNT(*) AS n, MAX(updated_at) AS updated_at FROM plan_sections')
      .get() as { n: number; updated_at: string | null }
    return { sections: row.n, updatedAt: row.updated_at }
  }

  delete(id: string): { id: string } {
    this.get(id)
    this.deleteSection.run(id)
    return { id }
  }

  export(): string {
    const rows = this.selectAll.all() as unknown as PlanRow[]
    if (rows.length === 0) return '# Plan\n\nNo sections yet.\n'
    const body = rows.map((row) => `## ${row.title}\n\n${row.content.trim()}\n`).join('\n')
    return `# Plan\n\n${body}`
  }

  private resolvePosition(afterId: string | undefined): number {
    if (afterId === undefined) {
      const max = this.selectMaxPosition.get() as { max: number }
      return Number(max.max) + 1
    }
    const anchor = this.selectOrderRowById.get(afterId) as unknown as PlanOrderRow | undefined
    if (anchor === undefined) {
      throw new HarnessError('not-found', `plan section "${afterId}" does not exist`)
    }
    const next = this.selectNextAfter.get(anchor.position, anchor.position, anchor.id) as unknown as
      | PlanOrderRow
      | undefined
    if (next === undefined) return anchor.position + 1
    const gap = next.position - anchor.position
    if (gap <= MIN_PLAN_GAP) {
      this.rebalance()
      return this.resolvePosition(afterId)
    }
    const midpoint = anchor.position + gap / 2
    if (!(midpoint > anchor.position && midpoint < next.position)) {
      this.rebalance()
      return this.resolvePosition(afterId)
    }
    return midpoint
  }

  private rebalance(): void {
    const rows = this.selectAllOrdered.all() as unknown as PlanOrderRow[]
    for (const [index, row] of rows.entries()) {
      const target = index + 1
      if (row.position !== target) this.updatePosition.run(target, row.id)
    }
  }
}

function toSection(row: PlanRow): PlanSection {
  return {
    id: row.id,
    title: row.title,
    content: row.content,
    position: row.position,
    contentChars: row.content.length,
    updatedAt: row.updated_at,
  }
}

function assertSectionId(id: string): string {
  const trimmed = id.trim()
  if (!PLAN_SECTION_ID_PATTERN.test(trimmed)) {
    throw new HarnessError(
      'invalid',
      `plan section id "${trimmed}" must match ${PLAN_SECTION_ID_PATTERN}`,
    )
  }
  return trimmed
}
