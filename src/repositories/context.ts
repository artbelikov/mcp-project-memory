import { HarnessError } from '../errors.js'
import { type HarnessStore, searchAll } from '../store.js'
import { jsonByteLength, previewText, truncate } from '../util.js'
import type { Decision } from './decisions.js'
import type { Fact } from './facts.js'
import type { Link } from './graph.js'
import type { Review, ReviewFindingDetail } from './review-policy.js'
import type { Task } from './tasks.js'

export const CONTEXT_DEFAULT_BUDGET_BYTES = 12000
export const CONTEXT_MIN_BUDGET_BYTES = 256
export const CONTEXT_MAX_BUDGET_BYTES = 200_000

export type ContextReason =
  | 'direct-link'
  | 'dependency'
  | 'task-link'
  | 'readiness-serves'
  | 'review-finding'
  | 'component-match'
  | 'path-match'
  | 'search-match'

export type ContextItem = {
  kind: 'task' | 'fact' | 'decision' | 'plan' | 'entity' | 'review' | 'finding'
  id: string
  ref: string
  title: string
  preview: string
  reason: ContextReason
  reasons: ContextReason[]
  detail: string
  uri?: string
  stale?: boolean
  needsVerification?: boolean
  status?: Fact['status']
  expired?: boolean
  future?: boolean
  superseded?: boolean
  disputed?: boolean
  qualified?: boolean
  conflict?: boolean
  conflictsWith?: string[]
}

export type TaskContext = {
  taskId: string
  task: {
    id: string
    title?: string
    status?: string
    blockedReason?: string | null
    archivedAt?: string | null
    specChars?: number
    specPreview?: string
    dependsOn?: string[]
    dependents?: string[]
    detail?: string
    uri?: string
  }
  budget: number
  totals: Record<string, number>
  items: ContextItem[]
  truncated: boolean
  omitted: number
}

type Candidate = Omit<ContextItem, 'reason' | 'reasons'> & { reason: ContextReason }

const REASON_PRIORITY: Record<ContextReason, number> = {
  'direct-link': 1,
  dependency: 2,
  'task-link': 3,
  'readiness-serves': 3,
  'review-finding': 4,
  'component-match': 5,
  'path-match': 6,
  'search-match': 7,
}

const PREVIEW_CHARS = 180
const TITLE_CHARS = 120

export function buildTaskContext(
  store: HarnessStore,
  input: { taskId: string; budget?: number },
): TaskContext {
  if (typeof input.taskId !== 'string' || input.taskId.trim().length === 0) {
    throw new HarnessError('invalid', 'taskId must be a non-empty string')
  }
  const taskId = input.taskId.trim()
  const budget = input.budget ?? CONTEXT_DEFAULT_BUDGET_BYTES
  if (
    !Number.isInteger(budget) ||
    budget < CONTEXT_MIN_BUDGET_BYTES ||
    budget > CONTEXT_MAX_BUDGET_BYTES
  ) {
    throw new HarnessError(
      'invalid',
      `budget must be an integer ${CONTEXT_MIN_BUDGET_BYTES}-${CONTEXT_MAX_BUDGET_BYTES} UTF-8 bytes`,
    )
  }
  const detail = store.tasks.detail(taskId)
  const task = detail.task
  const taskRef = `task:${task.id}`
  const taskText = `${task.title}\n${task.spec}`
  const taskTextLower = taskText.toLowerCase()
  const paths = extractPaths(taskText)
  const components = extractComponents(store, taskText, taskTextLower)
  const candidates = new Map<string, ContextItem>()
  const notified = new Set<string>()

  const add = (candidate: Candidate, extraReasons: ContextReason[] = []): void => {
    const reasons = sortReasons([candidate.reason, ...extraReasons])
    const existing = candidates.get(candidate.ref)
    if (existing === undefined) {
      const item: ContextItem = {
        kind: candidate.kind,
        id: candidate.id,
        ref: candidate.ref,
        title: candidate.title,
        preview: candidate.preview,
        reason: reasons[0] ?? candidate.reason,
        reasons,
        detail: candidate.detail,
      }
      if (candidate.uri !== undefined) item.uri = candidate.uri
      applyFactMarkers(item, candidate)
      candidates.set(candidate.ref, item)
      return
    }
    const merged = sortReasons([...existing.reasons, ...reasons])
    existing.reasons = merged
    existing.reason = merged[0] ?? existing.reason
    applyFactMarkers(existing, candidate)
    if (existing.preview.length === 0 && candidate.preview.length > 0) {
      existing.preview = candidate.preview
    }
  }

  const addFact = (
    fact: Fact,
    reason: ContextReason,
    options: { preview?: string; extraReasons?: ContextReason[] } = {},
  ): void => {
    if (!store.facts.isCurrent(fact.ref)) return
    const previewSource = options.preview ?? fact.body
    const preview = previewText(normalize(previewSource), PREVIEW_CHARS).text
    add(
      {
        kind: 'fact',
        id: fact.ref,
        ref: `fact:${fact.ref}`,
        title: truncate(fact.title, TITLE_CHARS),
        preview,
        reason,
        detail: `fact_get ${fact.ref}`,
        uri: `harness://facts/${fact.ref}`,
        stale: fact.stale,
        status: fact.status,
        expired: fact.expired,
        future: fact.future,
        superseded: fact.superseded,
        disputed: fact.disputed,
        qualified: fact.qualified,
        conflict: fact.conflict,
        conflictsWith: fact.conflictsWith,
      },
      options.extraReasons,
    )
  }

  const addDecision = (
    decision: Decision,
    reason: ContextReason,
    extraReasons: ContextReason[] = [],
  ): void => {
    if (!store.decisions.isCurrent(decision.ref)) return
    add(
      {
        kind: 'decision',
        id: decision.ref,
        ref: `decision:${decision.ref}`,
        title: truncate(decision.title, TITLE_CHARS),
        preview: previewText(normalize(decision.body), PREVIEW_CHARS).text,
        reason,
        detail: `decision_get ${decision.ref}`,
      },
      extraReasons,
    )
  }

  const addTask = (id: string, reason: ContextReason): void => {
    if (id === task.id) return
    let found: Task
    try {
      found = store.tasks.get(id)
    } catch {
      return
    }
    add({
      kind: 'task',
      id: found.id,
      ref: `task:${found.id}`,
      title: truncate(found.title, TITLE_CHARS),
      preview: truncate(
        `status=${found.status}${found.blockedReason === null ? '' : ` blocked=${found.blockedReason}`}${found.archivedAt === null ? '' : ' archived'}`,
        PREVIEW_CHARS,
      ),
      reason,
      detail: `task_get ${found.id}`,
      uri: `harness://tasks/${found.id}`,
    })
  }

  const addPlan = (id: string, reason: ContextReason): void => {
    let section: ReturnType<HarnessStore['plan']['get']>
    try {
      section = store.plan.get(id)
    } catch {
      return
    }
    add({
      kind: 'plan',
      id: section.id,
      ref: `plan:${section.id}`,
      title: truncate(section.title, TITLE_CHARS),
      preview: previewText(normalize(section.content), PREVIEW_CHARS).text,
      reason,
      detail: `plan_get ${section.id}`,
      uri: 'harness://plan',
    })
  }

  const addEntity = (name: string, reason: ContextReason): void => {
    const normalized = name.toLowerCase()
    let kind = 'concept'
    try {
      const row = store.db.prepare('SELECT kind FROM entities WHERE name = ?').get(normalized) as
        | { kind: string }
        | undefined
      if (row === undefined) return
      kind = row.kind
    } catch {
      return
    }
    add({
      kind: 'entity',
      id: normalized,
      ref: `entity:${normalized}`,
      title: truncate(normalized, TITLE_CHARS),
      preview: `entity kind=${kind}`,
      reason,
      detail: `fact_neighbourhood entity:${normalized}`,
    })
  }

  const addFinding = (
    finding: ReviewFindingDetail,
    reason: ContextReason,
    extraReasons: ContextReason[] = [],
  ): void => {
    add(
      {
        kind: 'finding',
        id: finding.ref,
        ref: `finding:${finding.ref}`,
        title: truncate(finding.title, TITLE_CHARS),
        preview: previewText(
          normalize(
            `${finding.file}:${finding.line} [${finding.severity}/${finding.status}] ${finding.claim}`,
          ),
          PREVIEW_CHARS,
        ).text,
        reason,
        detail: `review_get ${finding.reviewRef}`,
        uri: `harness://reviews/${finding.reviewRef}`,
      },
      extraReasons,
    )
  }

  const addReview = (review: Review, reason: ContextReason): void => {
    add({
      kind: 'review',
      id: review.ref,
      ref: `review:${review.ref}`,
      title: `review ${review.ref}`,
      preview: previewText(
        normalize(
          `phase=${review.phase} verdict=${review.verdict ?? 'none'} paths=${review.changedPaths.join(', ') || 'none'}`,
        ),
        PREVIEW_CHARS,
      ).text,
      reason,
      detail: `review_get ${review.ref}`,
      uri: `harness://reviews/${review.ref}`,
    })
  }

  const resolveNode = (
    nodeRef: string,
    reason: ContextReason,
    extraReasons: ContextReason[] = [],
  ): void => {
    const separator = nodeRef.indexOf(':')
    if (separator < 1) return
    const kind = nodeRef.slice(0, separator)
    const id = nodeRef.slice(separator + 1)
    if (kind === 'fact') {
      if (!store.facts.isCurrent(id)) return
      try {
        addFact(store.facts.get(id), reason, { extraReasons })
      } catch {
        return
      }
      return
    }
    if (kind === 'decision') {
      if (!store.decisions.isCurrent(id)) return
      try {
        addDecision(store.decisions.get(id), reason, extraReasons)
      } catch {
        return
      }
      return
    }
    if (kind === 'task') {
      addTask(id, reason)
      return
    }
    if (kind === 'plan') {
      addPlan(id, reason)
      return
    }
    if (kind === 'entity') addEntity(id, reason)
  }

  const followEntity = (entityName: string): void => {
    const names = store.graph.aliasGroup(entityName)
    for (const name of names) {
      const ref = `entity:${name.toLowerCase()}`
      if (notified.has(ref)) continue
      notified.add(ref)
      let links: Link[]
      try {
        links = store.graph.linksFor(ref)
      } catch {
        continue
      }
      for (const link of sortLinks(links)) {
        const other = link.src === ref ? link.dst : link.src
        if (other === taskRef || other === ref) continue
        resolveNode(other, 'component-match')
      }
    }
  }

  for (const id of [...detail.dependsOn, ...detail.dependents].sort(compareIds)) {
    addTask(id, 'dependency')
  }

  const directLinks = sortLinks(store.graph.linksFor(taskRef))
  for (const link of directLinks) {
    const other = link.src === taskRef ? link.dst : link.src
    if (other === taskRef) continue
    resolveNode(other, 'direct-link')
    if (other.startsWith('entity:')) followEntity(other.slice('entity:'.length))
  }

  for (const entity of [...components.entities].sort(compareIds)) {
    addEntity(entity, 'component-match')
    followEntity(entity)
  }

  for (const fact of store.facts.list({ taskId: task.id, limit: 200 })) {
    addFact(fact, 'task-link')
  }
  for (const decision of store.decisions.list({
    taskId: task.id,
    includeSuperseded: false,
    limit: 200,
  })) {
    addDecision(decision, 'task-link')
  }

  const readiness = store.readiness.latest(task.id)
  for (const serve of readiness?.serves ?? []) {
    if (/^D\d+$/.test(serve)) {
      if (store.decisions.isCurrent(serve)) {
        try {
          addDecision(store.decisions.get(serve), 'readiness-serves')
        } catch {
          void 0
        }
      }
    } else if (/^F\d+$/.test(serve)) {
      if (store.facts.isCurrent(serve)) {
        try {
          addFact(store.facts.get(serve), 'readiness-serves')
        } catch {
          void 0
        }
      }
    } else if (/^T\d+$/.test(serve)) {
      addTask(serve, 'readiness-serves')
    }
  }

  const reviews = [...store.reviews.reviewsForTask(task.id)].sort((left, right) =>
    compareIds(left.ref, right.ref),
  )
  for (const review of reviews) {
    const reviewMatchesPath = review.changedPaths.some((changed) => pathMatchesPath(paths, changed))
    if (reviewMatchesPath) addReview(review, 'path-match')
    let findings: ReviewFindingDetail[]
    try {
      findings = store.reviews.detail(review.ref).findings
    } catch {
      findings = []
    }
    for (const finding of findings) {
      const matchesPath = paths.some((candidate) => pathMatchesPath([candidate], finding.file))
      addFinding(finding, 'review-finding', matchesPath ? ['path-match'] : [])
      if (finding.decisionRef !== null && store.decisions.isCurrent(finding.decisionRef)) {
        try {
          addDecision(store.decisions.get(finding.decisionRef), 'review-finding')
        } catch {
          void 0
        }
      }
    }
  }

  for (const query of buildSearchQueries(task, paths, components, taskTextLower)) {
    let results: ReturnType<typeof searchAll>
    try {
      results = searchAll(store, query, 10)
    } catch {
      continue
    }
    for (const fact of results.facts) {
      const haystack = `${fact.title} ${fact.body}`.toLowerCase()
      const reason: ContextReason = paths.some((path) => haystack.includes(path.toLowerCase()))
        ? 'path-match'
        : components.all.some((component) => hasComponent(haystack, component))
          ? 'component-match'
          : 'search-match'
      try {
        addFact(store.facts.get(fact.ref), reason, { preview: fact.snippet ?? fact.body })
      } catch {
        void 0
      }
    }
    for (const decision of results.decisions) {
      try {
        const full = store.decisions.get(decision.ref)
        const haystack = `${full.title} ${full.body}`.toLowerCase()
        const reason: ContextReason = paths.some((path) => haystack.includes(path.toLowerCase()))
          ? 'path-match'
          : components.all.some((component) => hasComponent(haystack, component))
            ? 'component-match'
            : 'search-match'
        addDecision(full, reason)
      } catch {
        void 0
      }
    }
    for (const section of results.plan) {
      try {
        const full = store.plan.get(section.id)
        const haystack = `${full.title} ${full.content}`.toLowerCase()
        const reason: ContextReason = paths.some((path) => haystack.includes(path.toLowerCase()))
          ? 'path-match'
          : components.all.some((component) => hasComponent(haystack, component))
            ? 'component-match'
            : 'search-match'
        addPlan(full.id, reason)
      } catch {
        void 0
      }
    }
  }

  const allItems = [...candidates.values()].sort(compareItems)
  const totalItems = allItems.length
  const totals: Record<string, number> = {
    items: totalItems,
    tasks: 0,
    facts: 0,
    decisions: 0,
    findings: 0,
    plan: 0,
    entities: 0,
    reviews: 0,
  }
  const totalKey: Record<ContextItem['kind'], string> = {
    task: 'tasks',
    fact: 'facts',
    decision: 'decisions',
    finding: 'findings',
    plan: 'plan',
    entity: 'entities',
    review: 'reviews',
  }
  for (const item of allItems) {
    const key = totalKey[item.kind]
    totals[key] = (totals[key] ?? 0) + 1
  }
  const taskBase = {
    id: task.id,
    title: truncate(task.title, TITLE_CHARS),
    status: task.status,
    blockedReason: task.blockedReason,
    archivedAt: task.archivedAt,
    specChars: task.spec.length,
    specPreview: previewText(normalize(task.spec), PREVIEW_CHARS).text,
    dependsOn: [...detail.dependsOn].sort(compareIds),
    dependents: [...detail.dependents].sort(compareIds),
    detail: `task_get ${task.id}`,
    uri: `harness://tasks/${task.id}`,
  }
  const previewTruncated =
    task.spec.length > 0 && previewText(normalize(task.spec), PREVIEW_CHARS).truncated

  let kept = [...allItems]
  const compose = (items: ContextItem[], compactLevel: number): TaskContext => {
    const taskView = { ...taskBase }
    if (compactLevel >= 1) taskView.specPreview = truncate(taskView.specPreview, 80)
    if (compactLevel >= 2) taskView.title = truncate(taskView.title, 40)
    if (compactLevel >= 3) {
      taskView.blockedReason = null
      taskView.dependsOn = taskView.dependsOn.slice(0, 5)
      taskView.dependents = taskView.dependents.slice(0, 5)
    }
    const payload: TaskContext = {
      taskId: task.id,
      task: taskView,
      budget,
      totals,
      items,
      truncated: false,
      omitted: totalItems - items.length,
    }
    payload.truncated =
      items.length < totalItems ||
      previewTruncated ||
      items.some((item) => item.preview.endsWith('…'))
    return payload
  }

  let payload = compose(kept, 0)
  while (kept.length > 0 && jsonByteLength(payload) > budget) {
    kept = kept.slice(0, -1)
    payload = compose(kept, 0)
  }
  let compactLevel = 0
  while (jsonByteLength(payload) > budget && compactLevel < 4) {
    compactLevel += 1
    payload = compose(kept, compactLevel)
  }
  if (jsonByteLength(payload) > budget) {
    const omitted = totalItems
    const truncated = totalItems > 0 || previewTruncated
    let fallback: TaskContext = {
      taskId: task.id,
      task: { id: task.id },
      budget,
      totals: { items: totalItems },
      items: [],
      truncated,
      omitted,
    }
    const apply = (next: TaskContext): void => {
      if (jsonByteLength(next) <= budget) fallback = next
    }
    apply({ ...fallback, totals })
    const addTaskField = <K extends keyof TaskContext['task']>(
      key: K,
      value: TaskContext['task'][K],
    ): void => {
      apply({ ...fallback, task: { ...fallback.task, [key]: value } })
    }
    addTaskField('detail', taskBase.detail)
    addTaskField('uri', taskBase.uri)
    addTaskField('title', taskBase.title)
    addTaskField('status', taskBase.status)
    addTaskField('specChars', taskBase.specChars)
    addTaskField('specPreview', taskBase.specPreview)
    addTaskField('blockedReason', taskBase.blockedReason)
    addTaskField('archivedAt', taskBase.archivedAt)
    addTaskField('dependsOn', taskBase.dependsOn)
    addTaskField('dependents', taskBase.dependents)
    payload = fallback
  }
  return payload
}

const PATH_PATTERN =
  /(?:[A-Za-z0-9_.-]+\/)+[A-Za-z0-9_.-]+|\b[A-Za-z0-9_.-]+\.(?:ts|tsx|js|jsx|mjs|cjs|json|md|sql|yml|yaml|toml|py|go|rs|java|css|html)\b/g

function extractPaths(text: string): string[] {
  const found = new Set<string>()
  for (const match of text.matchAll(PATH_PATTERN)) {
    const normalized = match[0].replace(/[.,;:]+$/, '')
    if (normalized.length >= 3 && normalized.length <= 200) found.add(normalized)
  }
  return [...found].sort(compareIds).slice(0, 12)
}

function extractComponents(
  store: HarnessStore,
  taskText: string,
  taskTextLower: string,
): { entities: string[]; all: string[] } {
  const entities: string[] = []
  const all = new Set<string>()
  const normalizedTaskText = taskTextLower.replace(/[-_/]+/g, ' ').replace(/\s+/g, ' ')
  const rows = store.db.prepare('SELECT name FROM entities ORDER BY name').all() as unknown as {
    name: string
  }[]
  for (const row of rows) {
    const normalizedName = row.name.replace(/[-_/]+/g, ' ').replace(/\s+/g, ' ')
    if (hasComponent(taskTextLower, row.name) || hasComponent(normalizedTaskText, normalizedName)) {
      entities.push(row.name)
      all.add(row.name)
    }
  }
  for (const match of taskText.matchAll(/\b[a-z][a-z0-9]*(?:-[a-z0-9]+)+\b/g)) {
    if (all.size >= 20) break
    all.add(match[0])
  }
  return { entities: entities.slice(0, 20), all: [...all].sort(compareIds).slice(0, 20) }
}

function hasComponent(haystackLower: string, component: string): boolean {
  const needle = component.toLowerCase()
  if (needle.length === 0) return false
  if (!/^[a-z0-9._-]+$/.test(needle)) return haystackLower.includes(needle)
  const escaped = needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return new RegExp(`(^|[^a-z0-9._-])${escaped}($|[^a-z0-9._-])`).test(haystackLower)
}

function pathMatchesPath(paths: readonly string[], candidate: string): boolean {
  const normalized = candidate.toLowerCase()
  return paths.some((path) => {
    const lowered = path.toLowerCase()
    return (
      normalized === lowered ||
      normalized.endsWith(`/${lowered}`) ||
      lowered.endsWith(`/${normalized}`)
    )
  })
}

function buildSearchQueries(
  task: Task,
  paths: readonly string[],
  components: { entities: string[]; all: string[] },
  taskTextLower: string,
): string[] {
  const queries: string[] = []
  const seen = new Set<string>()
  const push = (value: string): void => {
    const query = value.trim().slice(0, 120)
    if (query.length === 0 || seen.has(query)) return
    seen.add(query)
    queries.push(query)
  }
  for (const path of paths.slice(0, 5)) push(path)
  for (const component of components.all.slice(0, 5)) push(component)
  const stop = new Set([
    'the',
    'and',
    'for',
    'with',
    'that',
    'this',
    'from',
    'into',
    'when',
    'where',
    'must',
    'should',
    'have',
    'will',
    'not',
    'are',
    'was',
    'were',
    'can',
    'its',
    'use',
    'using',
    'via',
    'per',
    'all',
    'any',
    'but',
    'also',
    'only',
    'then',
    'than',
    'task',
    'spec',
    'test',
    'tests',
    'code',
    'work',
    'make',
    'add',
    'new',
    'old',
  ])
  const words = taskTextLower.match(/[\p{L}\p{N}_]{2,}/gu) ?? []
  const keywords = [...new Set(words.filter((word) => !stop.has(word)))].slice(0, 4)
  for (const keyword of keywords) push(keyword)
  if (queries.length === 0 && task.title.trim().length > 0) push(task.title)
  return queries
}

function applyFactMarkers(
  item: ContextItem,
  candidate: Partial<Omit<ContextItem, 'reason' | 'reasons'>>,
): void {
  if (candidate.stale === true) {
    item.stale = true
    item.needsVerification = true
  }
  if (candidate.status !== undefined) item.status = candidate.status
  if (candidate.expired === true) item.expired = true
  if (candidate.future === true) item.future = true
  if (candidate.superseded === true) item.superseded = true
  if (candidate.disputed === true) item.disputed = true
  if (candidate.qualified === true) item.qualified = true
  if (candidate.conflict === true) item.conflict = true
  if (candidate.conflictsWith !== undefined && candidate.conflictsWith.length > 0) {
    const merged = new Set([...(item.conflictsWith ?? []), ...candidate.conflictsWith])
    item.conflictsWith = [...merged].sort()
  }
}

function normalize(text: string): string {
  return text.replace(/\s+/g, ' ').trim()
}

function sortReasons(reasons: readonly ContextReason[]): ContextReason[] {
  return [...new Set(reasons)].sort(
    (left, right) =>
      REASON_PRIORITY[left] - REASON_PRIORITY[right] || (left < right ? -1 : left > right ? 1 : 0),
  )
}

function compareItems(left: ContextItem, right: ContextItem): number {
  const priority = REASON_PRIORITY[left.reason] - REASON_PRIORITY[right.reason]
  if (priority !== 0) return priority
  return compareRefStrings(left.ref, right.ref)
}

function compareRefStrings(left: string, right: string): number {
  const [leftKind, leftId] = splitRef(left)
  const [rightKind, rightId] = splitRef(right)
  if (leftKind !== rightKind) return leftKind < rightKind ? -1 : 1
  return compareIds(leftId, rightId)
}

function splitRef(ref: string): [string, string] {
  const separator = ref.indexOf(':')
  return separator < 0 ? ['', ref] : [ref.slice(0, separator), ref.slice(separator + 1)]
}

function compareIds(left: string, right: string): number {
  const leftMatch = /^(.*?)(\d+)$/.exec(left)
  const rightMatch = /^(.*?)(\d+)$/.exec(right)
  if (leftMatch !== null && rightMatch !== null) {
    const leftPrefix = leftMatch[1] ?? ''
    const rightPrefix = rightMatch[1] ?? ''
    if (leftPrefix !== rightPrefix) return leftPrefix < rightPrefix ? -1 : 1
    const diff = Number(leftMatch[2] ?? 0) - Number(rightMatch[2] ?? 0)
    if (diff !== 0) return diff
  }
  return left < right ? -1 : left > right ? 1 : 0
}

function sortLinks<T extends { src: string; rel: string; dst: string }>(links: readonly T[]): T[] {
  return [...links].sort((left, right) => {
    const a = `${left.src}|${left.rel}|${left.dst}`
    const b = `${right.src}|${right.rel}|${right.dst}`
    return a < b ? -1 : a > b ? 1 : 0
  })
}
