import { jsonByteLength, previewText } from '../util.js'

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

const PROTECTED_STRING_KEYS = new Set([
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

export function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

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
