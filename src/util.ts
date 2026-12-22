import { createHash } from 'node:crypto'
import { HarnessError } from './errors.js'

export function hashSpec(spec: string): string {
  return createHash('sha256').update(spec, 'utf8').digest('hex')
}

export const TASK_REF_PATTERN = /^T(\d{1,4})$/
export const DECISION_REF_PATTERN = /^D(\d{1,4})$/
export const FACT_REF_PATTERN = /^F(\d{1,6})$/
export const REVIEW_REF_PATTERN = /^CR(\d{1,4})$/
export const REQUIREMENT_REF_PATTERN = /^R(\d{1,9})$/
export const CRITERION_REF_PATTERN = /^AC(\d{1,9})$/
export const TASK_ID_PATTERN = /^(T\d{1,4}|[a-z][a-z0-9-]{0,47})$/
export const HANDOFF_SECTION_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9 ./-]{0,47}$/
export const PLAN_SECTION_ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/
export const LOG_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/
export const ENTITY_NAME_PATTERN = /^[a-z0-9][a-z0-9 ._/-]{0,119}$/
export const LINK_REL_PATTERN = /^[a-z][a-z0-9-]{0,39}$/
export const NODE_REF_PATTERN = /^(fact|decision|task|plan|entity):(.+)$/

export const MAX_TITLE_LENGTH = 200
export const MAX_SPEC_LENGTH = 20_000
export const MAX_DECISION_TITLE_LENGTH = 160
export const MAX_DECISION_BODY_LENGTH = 8_000
export const MAX_DECISION_CATEGORY_LENGTH = 40
export const MAX_OUTCOME_LENGTH = 300
export const MAX_SESSION_NAME_LENGTH = 80
export const MAX_HANDOFF_BODY_LENGTH = 4_000
export const MAX_SECTION_ID_LENGTH = 64
export const MAX_SECTION_TITLE_LENGTH = 120
export const MAX_SECTION_CONTENT_LENGTH = 50_000
export const MAX_SEARCH_QUERY_LENGTH = 120
export const MAX_FACT_TITLE_LENGTH = 160
export const MAX_FACT_BODY_LENGTH = 8_000
export const MAX_FACT_NOTE_LENGTH = 200
export const MAX_FACT_CONFLICT_FIELD_LENGTH = 200
export const MAX_ENTITY_NAME_LENGTH = 120
export const MAX_LINK_REL_LENGTH = 40
export const MAX_NEIGHBOURHOOD_DEPTH = 5
export const MAX_NEIGHBOURHOOD_NODES = 200
export const MAX_REVIEW_ORACLE_LENGTH = 20_000
export const MAX_REVIEW_SUMMARY_LENGTH = 4_000
export const MAX_REVIEW_JUSTIFICATION_LENGTH = 2_000
export const MAX_REVIEW_PATH_LENGTH = 500
export const MAX_REVIEW_HEAD_LENGTH = 200
export const MAX_REVIEW_CHANGED_PATHS = 500
export const MAX_FINDING_TITLE_LENGTH = 200
export const MAX_FINDING_CLAIM_LENGTH = 1_000
export const MAX_FINDING_FAILURE_MODE_LENGTH = 2_000
export const MAX_FINDING_EVIDENCE_LENGTH = 4_000
export const MAX_FINDING_CLASS_KEY_LENGTH = 80
export const MAX_FINDING_RESOLUTION_LENGTH = 2_000
export const MAX_FINDING_CLASS_SCAN_LENGTH = 2_000
export const MAX_REFUTATION_REASONING_LENGTH = 4_000
export const MAX_REFUTATION_KILL_STRATEGY_LENGTH = 500
export const MAX_REFUTATION_REPRO_LENGTH = 4_000
export const MAX_CHECK_NAME_LENGTH = 80
export const MAX_CHECK_COMMAND_LENGTH = 1_000
export const MAX_CHECK_OUTPUT_LENGTH = 4_000
export const MAX_CHECK_DIGEST_LENGTH = 200
export const MAX_COVERAGE_FILES_LENGTH = 2_000
export const MAX_READINESS_GOAL_LENGTH = 500
export const MAX_READINESS_ACCEPTANCE_LENGTH = 4_000
export const MAX_READINESS_ITEMS = 20
export const MAX_READINESS_SERVE_LENGTH = 120
export const MAX_READINESS_OUT_OF_SCOPE_LENGTH = 500
export const MAX_READINESS_COMMAND_LENGTH = 500
export const MAX_REQUIREMENT_TEXT_LENGTH = 8_000
export const MAX_CRITERION_TEXT_LENGTH = 4_000
export const MAX_CRITERIA_ITEMS = 50

export function encodeCursor(payload: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify({ v: 1, ...payload }), 'utf8').toString('base64url')
}

export function decodeCursor(raw: string, label = 'cursor'): Record<string, unknown> {
  let parsed: unknown
  try {
    parsed = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'))
  } catch {
    throw new HarnessError('invalid', `${label} is malformed; pass a cursor returned by this tool`)
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new HarnessError('invalid', `${label} is malformed; pass a cursor returned by this tool`)
  }
  const record = parsed as Record<string, unknown>
  if (record.v !== 1) {
    throw new HarnessError(
      'invalid',
      `${label} version is not supported; start from the first page and follow returned cursors`,
    )
  }
  return record
}

export function previewText(text: string, maxChars: number): { text: string; truncated: boolean } {
  const characters = Array.from(text)
  if (characters.length <= maxChars) return { text, truncated: false }
  if (maxChars <= 0) return { text: '', truncated: true }
  if (maxChars === 1) return { text: '…', truncated: true }
  return {
    text: `${characters
      .slice(0, maxChars - 1)
      .join('')
      .trimEnd()}…`,
    truncated: true,
  }
}

export function jsonByteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value, null, 2), 'utf8')
}

export function nowIso(): string {
  return new Date().toISOString()
}

export function todayIsoDate(): string {
  return new Date().toISOString().slice(0, 10)
}

export function taskNumberFromId(id: string): number | null {
  const match = TASK_REF_PATTERN.exec(id)
  return match === null ? null : Number(match[1])
}

export function isCanonicalNumericTaskId(id: string): boolean {
  return /^T(0|[1-9]\d{0,3})$/.test(id)
}

export function naturalOrderKey(id: string): number {
  const number = taskNumberFromId(id)
  return number === null ? Number.MAX_SAFE_INTEGER : number
}

export function compareNatural(a: string, b: string): number {
  const rankDelta = naturalOrderKey(a) - naturalOrderKey(b)
  return rankDelta !== 0 ? rankDelta : a.localeCompare(b)
}

export function nextNumberIn(values: readonly string[], pattern: RegExp, floor = 0): number {
  let greatest = floor
  for (const value of values) {
    const match = pattern.exec(value)
    if (match !== null) {
      const number = Number(match[1])
      if (number > greatest) greatest = number
    }
  }
  return greatest + 1
}

export function truncate(text: string, maxLength: number): string {
  const characters = Array.from(text)
  if (characters.length <= maxLength) return text
  if (maxLength <= 0) return ''
  if (maxLength === 1) return '…'
  return `${characters
    .slice(0, maxLength - 1)
    .join('')
    .trimEnd()}…`
}

export function assertMaxLength(value: string, label: string, maxLength: number): void {
  if (value.length > maxLength) {
    throw new HarnessError(
      'invalid',
      `${label} is ${value.length} characters; limit ${maxLength} (over by ${value.length - maxLength})`,
    )
  }
}

export function assertString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HarnessError('invalid', `${label} must be a non-empty string`)
  }
  const trimmed = value.trim()
  assertMaxLength(trimmed, label, maxLength)
  return trimmed
}

export function matchesAll(haystack: string, needles: readonly string[]): boolean {
  const lowered = haystack.toLowerCase()
  return needles.every((needle) => lowered.includes(needle))
}

export function searchTerms(query: string): string[] {
  return query
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter((term) => term.length > 0)
}

const SEARCHABLE_TERM_PATTERN = /[\p{L}\p{N}]/u

export function ftsSearchTerms(query: string): string[] {
  return (query.match(/[\p{L}\p{N}]+/gu) ?? []).filter((term) => SEARCHABLE_TERM_PATTERN.test(term))
}

export function hasSearchableTerms(query: string): boolean {
  return ftsSearchTerms(query).length > 0
}

export function ftsMatchQuery(query: string): string {
  const terms = ftsSearchTerms(query).map((term) => `"${term.replace(/"/g, '""')}"`)
  if (terms.length === 0) {
    throw new HarnessError('invalid', 'query must contain at least one searchable term')
  }
  return terms.join(' OR ')
}
