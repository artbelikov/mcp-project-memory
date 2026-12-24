import { HarnessError } from './errors.js'

export const FACT_EVENT_ACTIONS = ['dispute', 'qualify', 'supersede', 'resolve'] as const
export type FactEventAction = (typeof FACT_EVENT_ACTIONS)[number]

export const FACT_KINDS = ['gotcha', 'api-fact', 'insight', 'note'] as const
export type FactKind = (typeof FACT_KINDS)[number]

export const FACT_ORIGINS = ['user', 'agent'] as const
export type FactOrigin = (typeof FACT_ORIGINS)[number]

export const FACT_REF_PATTERN = /^F(\d{1,6})$/
export const LOG_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/

export const MAX_FACT_TITLE_LENGTH = 160
export const MAX_FACT_BODY_LENGTH = 8_000
export const MAX_FACT_NOTE_LENGTH = 200
export const MAX_FACT_CONFLICT_FIELD_LENGTH = 200

export type FactLinkInput = {
  rel: string
  dst: string
}

export type FactAppendInput = {
  kind: FactKind
  title: string
  body: string
  origin?: FactOrigin
  confidence?: number
  taskId?: string
  supersedes?: string
  validFrom?: string
  validTo?: string
  subject?: string
  attribute?: string
  value?: string
  environment?: string
  links?: FactLinkInput[]
}

export type ValidatedFactAppend = {
  kind: FactKind
  title: string
  body: string
  origin: FactOrigin
  confidence: number
  taskId: string | undefined
  supersedes: string | undefined
  validFrom: string | null
  validTo: string | null
  subject: string | null
  attribute: string | null
  value: string | null
  environment: string | null
  links: FactLinkInput[] | undefined
}

export type FactEventInput = {
  action?: FactEventAction
  ref?: string
  note?: string
  origin?: FactOrigin
  targetRef?: string
  environment?: string
}

export type ValidatedFactEvent = {
  note: string
  origin: FactOrigin
  targetRef: string | null
  environment: string | null
}

export type FactRuleError = {
  code: 'invalid'
  field: string
  message: string
}

export type RuleResult<T> = { ok: true; value: T } | { ok: false; error: FactRuleError }

class RuleValidationFailure {
  constructor(
    readonly field: string,
    readonly message: string,
  ) {}
}

function invalid(field: string, message: string): never {
  throw new RuleValidationFailure(field, message)
}

function toHarnessError(error: unknown): HarnessError {
  if (error instanceof RuleValidationFailure) return new HarnessError('invalid', error.message)
  if (error instanceof HarnessError) return error
  return new HarnessError('invalid', error instanceof Error ? error.message : String(error))
}

function toRuleResult<T>(run: () => T, fallbackField: string): RuleResult<T> {
  try {
    return { ok: true, value: run() }
  } catch (error) {
    if (error instanceof RuleValidationFailure) {
      return {
        ok: false,
        error: { code: 'invalid', field: error.field, message: error.message },
      }
    }
    return {
      ok: false,
      error: {
        code: 'invalid',
        field: fallbackField,
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }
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

export function isFactKind(value: unknown): value is FactKind {
  return typeof value === 'string' && FACT_KINDS.includes(value as FactKind)
}

export function isFactOrigin(value: unknown): value is FactOrigin {
  return typeof value === 'string' && FACT_ORIGINS.includes(value as FactOrigin)
}

export function validateFactKind(value: unknown): FactKind {
  if (isFactKind(value)) return value
  throw new HarnessError('invalid', `kind must be one of ${FACT_KINDS.join(', ')}`)
}

export function validateFactOrigin(value: unknown): FactOrigin {
  if (isFactOrigin(value)) return value
  throw new HarnessError('invalid', `origin must be one of ${FACT_ORIGINS.join(', ')}`)
}

export function validateFactRef(ref: unknown, label = 'ref'): string {
  try {
    return parseFactRef(ref, label)
  } catch (error) {
    throw toHarnessError(error)
  }
}

export function checkFactRef(ref: unknown, label = 'ref'): RuleResult<string> {
  return toRuleResult(() => parseFactRef(ref, label), label)
}

function parseFactRef(ref: unknown, label: string): string {
  if (typeof ref !== 'string') invalid(label, `${label} must be an F-ref like F12`)
  const trimmed = ref.trim()
  if (trimmed.length === 0 || !FACT_REF_PATTERN.test(trimmed)) {
    invalid(label, `${label} must be an F-ref like F12`)
  }
  return trimmed
}

export function normalizeConflictField(value: string | undefined, label: string): string | null {
  try {
    return parseConflictField(value, label)
  } catch (error) {
    throw toHarnessError(error)
  }
}

export function validateFactAppendInput(input: unknown): ValidatedFactAppend {
  try {
    return parseFactAppend(input)
  } catch (error) {
    throw toHarnessError(error)
  }
}

export function checkFactAppendInput(input: unknown): RuleResult<ValidatedFactAppend> {
  return toRuleResult(() => parseFactAppend(input), 'input')
}

export function validateFactEventInput(input: unknown): ValidatedFactEvent {
  try {
    return parseFactEvent(input)
  } catch (error) {
    throw toHarnessError(error)
  }
}

export function checkFactEventInput(input: unknown): RuleResult<ValidatedFactEvent> {
  return toRuleResult(() => parseFactEvent(input), 'input')
}

function asRecord(input: unknown): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    invalid('input', 'input must be an object')
  }
  return input as Record<string, unknown>
}

function parseKind(value: unknown): FactKind {
  if (!isFactKind(value)) invalid('kind', `kind must be one of ${FACT_KINDS.join(', ')}`)
  return value
}

function parseOrigin(value: unknown): FactOrigin {
  if (!isFactOrigin(value)) invalid('origin', `origin must be one of ${FACT_ORIGINS.join(', ')}`)
  return value
}

function parseConfidence(value: unknown): number {
  if (typeof value !== 'number' || Number.isNaN(value) || value < 0 || value > 1) {
    invalid('confidence', 'confidence must be a number between 0 and 1')
  }
  return value
}

function parseString(value: unknown, label: string, maxLength: number): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    invalid(label, `${label} must be a non-empty string`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLength) {
    invalid(
      label,
      `${label} is ${trimmed.length} characters; limit ${maxLength} (over by ${trimmed.length - maxLength})`,
    )
  }
  return trimmed
}

function parseOptionalDate(value: unknown, label: string): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string') invalid(label, `${label} must be an ISO date (YYYY-MM-DD)`)
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (!LOG_DATE_PATTERN.test(trimmed)) invalid(label, `${label} must be an ISO date (YYYY-MM-DD)`)
  return trimmed
}

function parseConflictField(value: unknown, label: string): string | null {
  if (value === undefined) return null
  if (typeof value !== 'string') invalid(label, `${label} must be a string`)
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  if (trimmed.length > MAX_FACT_CONFLICT_FIELD_LENGTH) {
    invalid(
      label,
      `${label} is ${trimmed.length} characters; limit ${MAX_FACT_CONFLICT_FIELD_LENGTH} (over by ${trimmed.length - MAX_FACT_CONFLICT_FIELD_LENGTH})`,
    )
  }
  const normalized = trimmed.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ')
  return normalized.length === 0 ? null : normalized
}

function parseRequiredNote(value: unknown): string {
  if (value === undefined) invalid('note', 'note is required')
  if (typeof value !== 'string') invalid('note', 'note must be non-empty')
  const trimmed = value.trim()
  if (trimmed.length === 0) invalid('note', 'note must be non-empty')
  if (trimmed.length > MAX_FACT_NOTE_LENGTH) {
    invalid(
      'note',
      `note is ${trimmed.length} characters; limit ${MAX_FACT_NOTE_LENGTH} (over by ${trimmed.length - MAX_FACT_NOTE_LENGTH})`,
    )
  }
  return trimmed
}

function parseFactAppend(input: unknown): ValidatedFactAppend {
  const record = asRecord(input)
  const kind = parseKind(record.kind)
  const title = parseString(record.title, 'title', MAX_FACT_TITLE_LENGTH)
  const body = parseString(record.body, 'body', MAX_FACT_BODY_LENGTH)
  const origin = parseOrigin(record.origin === undefined ? 'agent' : record.origin)
  const confidence = parseConfidence(record.confidence === undefined ? 1 : record.confidence)
  const validFrom = parseOptionalDate(record.validFrom, 'validFrom')
  const validTo = parseOptionalDate(record.validTo, 'validTo')
  if (validFrom !== null && validTo !== null && validFrom > validTo) {
    invalid('validFrom', 'validFrom must not be after validTo')
  }
  const subject = parseConflictField(record.subject, 'subject')
  const attribute = parseConflictField(record.attribute, 'attribute')
  const value = parseConflictField(record.value, 'value')
  const environment = parseConflictField(record.environment, 'environment')
  if (
    (subject === null || attribute === null || value === null) &&
    (subject !== null || attribute !== null || value !== null)
  ) {
    const missing = subject === null ? 'subject' : attribute === null ? 'attribute' : 'value'
    invalid(
      missing,
      'subject, attribute and value must be provided together to define conflict metadata',
    )
  }
  if (environment !== null && subject === null) {
    invalid('environment', 'environment requires subject, attribute and value conflict metadata')
  }
  let taskId: string | undefined
  if (record.taskId !== undefined) {
    if (typeof record.taskId !== 'string') invalid('taskId', 'taskId must be a string')
    taskId = record.taskId
  }
  let supersedes: string | undefined
  if (record.supersedes !== undefined) {
    supersedes = parseFactRef(record.supersedes, 'supersedes')
  }
  let links: FactLinkInput[] | undefined
  if (record.links !== undefined) {
    if (!Array.isArray(record.links)) invalid('links', 'links must be an array')
    links = record.links.map((entry, index) => parseFactLink(entry, index))
  }
  return {
    kind,
    title,
    body,
    origin,
    confidence,
    taskId,
    supersedes,
    validFrom,
    validTo,
    subject,
    attribute,
    value,
    environment,
    links,
  }
}

function parseFactLink(entry: unknown, index: number): FactLinkInput {
  const record = asRecordEntry(entry, `links[${index}]`)
  const rel = record.rel
  const dst = record.dst
  if (typeof rel !== 'string' || rel.trim().length === 0) {
    invalid('links', `links[${index}].rel must be a non-empty string`)
  }
  if (typeof dst !== 'string' || dst.trim().length === 0) {
    invalid('links', `links[${index}].dst must be a non-empty string`)
  }
  return { rel, dst }
}

function asRecordEntry(input: unknown, label: string): Record<string, unknown> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    invalid('links', `${label} must be an object`)
  }
  return input as Record<string, unknown>
}

function parseFactEvent(input: unknown): ValidatedFactEvent {
  const record = asRecord(input)
  const note = parseRequiredNote(record.note)
  const origin = parseOrigin(record.origin === undefined ? 'agent' : record.origin)
  let targetRef: string | null = null
  if (record.targetRef !== undefined) {
    if (typeof record.targetRef !== 'string') {
      invalid('targetRef', 'targetRef must be a non-empty fact ref')
    }
    const trimmed = record.targetRef.trim()
    if (trimmed.length === 0) invalid('targetRef', 'targetRef must be a non-empty fact ref')
    if (!FACT_REF_PATTERN.test(trimmed)) invalid('targetRef', 'targetRef must be an F-ref like F12')
    targetRef = trimmed
    if (typeof record.ref === 'string' && record.ref.trim() === targetRef) {
      invalid('targetRef', 'an event target cannot be the fact itself')
    }
  }
  if (record.action === 'supersede' && targetRef === null) {
    invalid('targetRef', 'supersede events require a successor targetRef')
  }
  const environment = parseConflictField(record.environment, 'environment')
  return { note, origin, targetRef, environment }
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

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

export function jsonByteLength(value: unknown): number {
  return utf8Bytes(JSON.stringify(value, null, 2))
}

export const OVERVIEW_MAX_BYTES = 6000
export const TASK_PAGE_MAX_BYTES = 6000
export const TASK_NEXT_MAX_BYTES = 2000
export const SEARCH_MAX_BYTES = 8000
export const LIST_PAGE_MAX_BYTES = 6000

export type BoundedPage = Record<string, unknown> & {
  total: number
  nextCursor: string | null
  truncated: boolean
}

export function buildBoundedPage<T>(options: {
  key: string
  items: T[]
  total: number
  hasMore: boolean
  cursorOf: (item: T, index: number) => string
  maxBytes: number
  fieldTruncated?: boolean
  extra?: Record<string, unknown>
}): BoundedPage {
  const { key, items, total, hasMore, cursorOf, maxBytes } = options
  let count = items.length
  const assemble = (n: number): BoundedPage => {
    const kept = items.slice(0, n)
    const needsCursor = n > 0 && (hasMore || n < items.length)
    const last = kept.at(-1)
    const cursor = needsCursor && last !== undefined ? cursorOf(last, n - 1) : null
    return {
      ...(options.extra ?? {}),
      [key]: kept,
      total,
      nextCursor: cursor,
      truncated: options.fieldTruncated === true || hasMore || n < items.length || n < total,
    }
  }
  let result = assemble(count)
  while (count > 1 && jsonByteLength(result) > maxBytes) {
    count -= 1
    result = assemble(count)
  }
  if (count > 0 && jsonByteLength(result) > maxBytes) {
    result = enforceBudget(result, maxBytes, { allowStringTrim: true })
  }
  return result
}

export function buildLatestPage<T>(options: {
  key: string
  items: T[]
  total: number
  hasMore: boolean
  cursorOf: (oldestKept: T) => string
  maxBytes: number
  fieldTruncated?: boolean
}): BoundedPage {
  const { key, items, total, hasMore, cursorOf, maxBytes } = options
  let drop = 0
  const assemble = (dropped: number): BoundedPage => {
    const kept = items.slice(dropped)
    const needsCursor = kept.length > 0 && (hasMore || dropped > 0)
    const oldest = kept[0]
    return {
      [key]: kept,
      total,
      nextCursor: needsCursor && oldest !== undefined ? cursorOf(oldest) : null,
      truncated: options.fieldTruncated === true || hasMore || dropped > 0 || kept.length < total,
    }
  }
  let result = assemble(drop)
  while (items.length - drop > 1 && jsonByteLength(result) > maxBytes) {
    drop += 1
    result = assemble(drop)
  }
  if (items.length - drop > 0 && jsonByteLength(result) > maxBytes) {
    result = enforceBudget(result, maxBytes, { allowStringTrim: true })
  }
  return result
}

export function previewTaskFields<T extends { title: string; blockedReason: string | null }>(
  task: T,
  maxChars = 200,
): { task: T; truncated: boolean } {
  const title = summarizePreview(task.title, maxChars)
  const blockedReason =
    task.blockedReason === null ? null : summarizePreview(task.blockedReason, maxChars)
  const truncated = title.truncated || blockedReason?.truncated === true
  if (!truncated) return { task, truncated: false }
  return {
    task: {
      ...task,
      title: title.text,
      blockedReason: blockedReason === null ? null : blockedReason.text,
    },
    truncated,
  }
}

export function summarizePreview(
  text: string,
  maxChars: number,
): { text: string; truncated: boolean } {
  return previewText(text, maxChars)
}

export type BudgetArrayPlan = string[] | { path: string[]; min?: number }

export type BudgetTrimPlan = {
  arrays?: BudgetArrayPlan[]
  dropPaths?: string[][]
  allowStringTrim?: boolean
}

export const PROTECTED_STRING_KEYS: ReadonlySet<string> = new Set([
  'id',
  'ref',
  'taskId',
  'operation',
  'detail',
  'action',
  'command',
  'scope',
  'scopeId',
  'code',
  'field',
  'section',
  'path',
  'expected',
  'actual',
  'nextCursor',
  'cursor',
  'status',
  'kind',
  'origin',
  'phase',
  'risk',
  'verdict',
  'legacy',
  'category',
  'role',
  'type',
  'session',
  'sessionId',
  'state',
  'date',
  'spec',
  'result',
  'lens',
  'severity',
  'review',
  'readiness',
  'overview',
  'handoff',
  'next',
  'task',
  'log',
  'source',
  'boardState',
])

export function truncateUtf8(text: string, maxBytes: number, suffix = '…'): string {
  if (utf8Bytes(text) <= maxBytes) return text
  if (maxBytes <= 0) return ''
  const suffixBytes = utf8Bytes(suffix)
  const base = text.endsWith(suffix) ? text.slice(0, -suffix.length) : text
  if (maxBytes < suffixBytes) {
    const characters = Array.from(suffix)
    let result = ''
    let used = 0
    for (const character of characters) {
      const size = utf8Bytes(character)
      if (used + size > maxBytes) break
      result += character
      used += size
    }
    return result
  }
  const budget = maxBytes - suffixBytes
  let result = ''
  let used = 0
  for (const character of Array.from(base)) {
    const size = utf8Bytes(character)
    if (used + size > budget) break
    result += character
    used += size
  }
  return result.length > 0 ? `${result}${suffix}` : suffix
}

export function enforceBudget<T>(value: T, maxBytes: number, plan: BudgetTrimPlan = {}): T {
  if (typeof value !== 'object' || value === null) return value
  if (jsonByteLength(value) <= maxBytes) return value
  const root = value as Record<string, unknown>
  const arrayPlans = (plan.arrays ?? []).map((entry) =>
    Array.isArray(entry) ? { path: entry, min: 0 } : { path: entry.path, min: entry.min ?? 0 },
  )
  const dropPaths = plan.dropPaths ?? []
  let changed = false
  let guard = 0
  while (jsonByteLength(value) > maxBytes && guard < 10_000) {
    guard += 1
    const overBy = jsonByteLength(value) - maxBytes
    let progress = false
    if (plan.allowStringTrim === true) {
      const strings = collectStrings(root).filter(
        (entry) => entry.value.length > 0 && !PROTECTED_STRING_KEYS.has(entry.key),
      )
      strings.sort(
        (left, right) => utf8Bytes(right.value) - utf8Bytes(left.value) || left.path - right.path,
      )
      const target = strings[0]
      if (target !== undefined && shrinkString(target, overBy)) {
        changed = true
        progress = true
      }
    }
    if (!progress) {
      for (const arrayPlan of arrayPlans) {
        const array = resolveArray(root, arrayPlan.path)
        if (array !== undefined && array.length > arrayPlan.min) {
          array.pop()
          changed = true
          progress = true
          break
        }
      }
    }
    if (!progress) {
      for (const path of dropPaths) {
        if (deletePath(root, path)) {
          changed = true
          progress = true
          break
        }
      }
    }
    if (!progress) break
  }
  if (changed) root.truncated = true
  return value
}

function shrinkString(entry: StringLeaf, overBy: number): boolean {
  const current = entry.value
  const currentBytes = utf8Bytes(current)
  if (currentBytes === 0) return false
  const base = current.endsWith('…') ? current.slice(0, -1) : current
  const baseChars = Array.from(base)
  if (baseChars.length === 0) {
    if (current === '') return false
    entry.parent[entry.key] = ''
    return true
  }
  const targetBytes = Math.max(3, currentBytes - Math.max(1, overBy))
  let next = truncateUtf8(base, targetBytes)
  if (next === current || utf8Bytes(next) >= currentBytes) {
    next = baseChars.length > 1 ? `${baseChars.slice(0, baseChars.length - 1).join('')}…` : '…'
  }
  if (next === current) {
    if (current === '') return false
    entry.parent[entry.key] = ''
    return true
  }
  entry.parent[entry.key] = next
  return true
}

function resolveArray(root: Record<string, unknown>, path: string[]): unknown[] | undefined {
  let current: unknown = root
  for (const segment of path) {
    if (typeof current !== 'object' || current === null) return undefined
    current = (current as Record<string, unknown>)[segment]
  }
  return Array.isArray(current) ? current : undefined
}

function deletePath(root: Record<string, unknown>, path: string[]): boolean {
  if (path.length === 0) return false
  let current: unknown = root
  for (const segment of path.slice(0, -1)) {
    if (typeof current !== 'object' || current === null || Array.isArray(current)) return false
    current = (current as Record<string, unknown>)[segment]
  }
  if (typeof current !== 'object' || current === null || Array.isArray(current)) return false
  const key = path[path.length - 1]
  if (key === undefined || !Object.hasOwn(current, key)) return false
  delete (current as Record<string, unknown>)[key]
  return true
}

type StringLeaf = {
  parent: Record<string, unknown>
  key: string
  value: string
  path: number
}

function collectStrings(value: unknown, out: StringLeaf[] = [], order = { next: 0 }): StringLeaf[] {
  if (typeof value === 'object' && value !== null) {
    if (Array.isArray(value)) {
      for (const item of value) collectStrings(item, out, order)
    } else {
      const record = value as Record<string, unknown>
      for (const key of Object.keys(record)) {
        const child = record[key]
        if (typeof child === 'string') {
          if (!PROTECTED_STRING_KEYS.has(key)) {
            out.push({ parent: record, key, value: child, path: order.next++ })
          }
        } else {
          collectStrings(child, out, order)
        }
      }
    }
  }
  return out
}
