import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import fc from 'fast-check'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { updateTask } from '../src/application/tasks.js'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { currentSchemaVersion, MIGRATIONS } from '../src/db/migrations.js'
import { HarnessError } from '../src/errors.js'
import { exportHarness, importHarness } from '../src/repositories/transfer.js'
import { createHarnessStore, type HarnessStore } from '../src/store.js'
import { ftsMatchQuery } from '../src/util.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

function factCount(): number {
  return (harness.db.prepare('SELECT COUNT(*) AS n FROM facts').get() as { n: number }).n
}

function refsSince(start: number): string[] {
  const rows = harness.db.prepare('SELECT ref FROM facts ORDER BY id').all() as unknown as {
    ref: string
  }[]
  return rows.slice(start).map((row) => row.ref)
}

describe('properties', () => {
  it('builds deterministic Unicode and punctuation-safe FTS queries', () => {
    expect(ftsMatchQuery('搜索')).toBe('"搜索"')
    expect(ftsMatchQuery(' 搜索，API!  ')).toBe('"搜索" OR "API"')
    expect(ftsMatchQuery('搜索 API')).toBe('"搜索" OR "API"')
    expect(ftsMatchQuery('搜索!')).toBe('"搜索"')
    expect(() => ftsMatchQuery('!!! ...')).toThrow(HarnessError)
  })

  it('allocates a gapless, monotonically increasing F-ref sequence', async () => {
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 1, max: 10 }), async (n) => {
        const start = factCount()
        for (let i = 0; i < n; i += 1) {
          await harness.ok('fact_add', {
            kind: 'note',
            title: `sequence ${start}-${i}`,
            body: `body for sequence entry number ${i}`,
          })
        }
        expect(refsSince(start)).toEqual(Array.from({ length: n }, (_, i) => `F${start + 1 + i}`))
      }),
      { numRuns: 12 },
    )
  })

  it('never leaks a raw database error out of search', async () => {
    await fc.assert(
      fc.asyncProperty(fc.string({ maxLength: 80 }), async (query) => {
        try {
          harness.store.facts.search({ query })
        } catch (error) {
          expect(error).toBeInstanceOf(HarnessError)
        }
        try {
          ftsMatchQuery(query)
        } catch (error) {
          expect(error).toBeInstanceOf(HarnessError)
        }
      }),
      { numRuns: 120 },
    )
  })

  it('accepts or rejects arbitrary fact_add input without internal errors', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ maxLength: 300 }),
        fc.string({ maxLength: 200 }),
        async (title, body) => {
          const result = await harness.call('fact_add', { kind: 'note', title, body })
          if (result.isError !== true) return
          const text = result.content?.[0]
          if (text === undefined || text.type !== 'text') throw new Error('error without text')
          expect(text.text).toMatch(/^(invalid|not-found): /)
        },
      ),
      { numRuns: 40 },
    )
  })

  it('returns exactly the BFS-reachable set within depth on arbitrary graphs', async () => {
    const edgeArb = fc.array(fc.tuple(fc.nat({ max: 5 }), fc.nat({ max: 5 }), fc.boolean()), {
      maxLength: 18,
    })
    await fc.assert(
      fc.asyncProperty(
        edgeArb,
        fc.nat({ max: 5 }),
        fc.integer({ min: 1, max: 4 }),
        async (edges, startAt, depth) => {
          const refs: string[] = []
          for (let i = 0; i < 6; i += 1) {
            const result = (await harness.ok('fact_add', {
              kind: 'note',
              title: `graph node ${i}`,
              body: `graph node body ${i}`,
            })) as { fact: { ref: string } }
            refs.push(result.fact.ref)
          }
          const known = new Set<string>()
          const adjacency = new Map<string, Set<string>>()
          const connect = (a: string, b: string): void => {
            known.add(`${a}|relates-to|${b}`)
            const forward = adjacency.get(a) ?? new Set<string>()
            forward.add(b)
            adjacency.set(a, forward)
            const backward = adjacency.get(b) ?? new Set<string>()
            backward.add(a)
            adjacency.set(b, backward)
          }
          for (const [a, b, flipped] of edges) {
            const from = refs[flipped ? b : a]
            const to = refs[flipped ? a : b]
            if (from === undefined || to === undefined || from === to) continue
            await harness.ok('fact_link', {
              src: `fact:${from}`,
              rel: 'relates-to',
              dst: `fact:${to}`,
            })
            connect(from, to)
          }

          const start = refs[startAt]
          if (start === undefined) throw new Error('missing start ref')
          const distance = new Map<string, number>([[start, 0]])
          let frontier = [start]
          for (let step = 1; step <= depth; step += 1) {
            const next: string[] = []
            for (const node of frontier) {
              for (const neighbour of adjacency.get(node) ?? []) {
                if (distance.has(neighbour)) continue
                distance.set(neighbour, step)
                next.push(neighbour)
              }
            }
            frontier = next
          }

          const hood = (await harness.ok('fact_neighbourhood', {
            start: `fact:${start}`,
            depth,
          })) as {
            nodes: { ref: string; depth: number }[]
            edges: { src: string; rel: string; dst: string }[]
          }
          const expected = [...distance.keys()].map((ref) => `fact:${ref}`)
          expect(hood.nodes.map((node) => node.ref).sort()).toEqual(expected.sort())
          for (const node of hood.nodes) {
            const ref = node.ref.replace(/^fact:/, '')
            expect(node.depth).toBe(distance.get(ref))
          }
          const nodeRefs = new Set(hood.nodes.map((node) => node.ref))
          for (const edge of hood.edges) {
            expect(nodeRefs.has(edge.src)).toBe(true)
            expect(nodeRefs.has(edge.dst)).toBe(true)
            expect(
              known.has(
                `${edge.src.replace(/^fact:/, '')}|${edge.rel}|${edge.dst.replace(/^fact:/, '')}`,
              ),
            ).toBe(true)
          }
        },
      ),
      { numRuns: 12 },
    )
  })
})

type ModelStatus = 'todo' | 'in-progress' | 'blocked' | 'done' | 'cancelled'
type ModelPhase =
  | 'hunting'
  | 'refuting'
  | 'fixing'
  | 'verified'
  | 'waived'
  | 'escalated'
  | 'abandoned'
type ModelSeverity = 'nit' | 'minor' | 'major' | 'blocker'
type ModelLens =
  | 'correctness'
  | 'tests'
  | 'security'
  | 'data'
  | 'conventions'
  | 'blast-radius'
  | 'over-engineering'
  | 'spec'
type ModelFindingStatus =
  | 'candidate'
  | 'confirmed'
  | 'refuted'
  | 'plausible'
  | 'fixed'
  | 'waived'
  | 'rejected'
  | 'duplicate'
  | 'pre-existing'

type ModelTask = {
  id: string
  title: string
  spec: string
  status: ModelStatus
  blockedReason: string | null
  archived: boolean
}

type ModelDrill = {
  taskId: string
  revision: number
  goal: string
  acceptance: string
  serves: string[]
  outOfScope: string[]
  commands: string[]
  spec: string
}

type ModelFinding = {
  id: number
  round: number
  seq: number
  lens: string
  severity: ModelSeverity
  status: ModelFindingStatus
  title: string
  file: string
  line: number
  claim: string
  failureMode: string
  evidence: string
  introducedByDiff: boolean
  fixedRound: number | null
  decisionRef: string | null
  refutations: {
    refuter: string
    verdict: 'confirmed' | 'refuted' | 'plausible'
    severity: ModelSeverity
  }[]
}

type ModelCheck = {
  round: number
  name: string
  command: string
  exitCode: number
  headSha: string | null
  diffHash: string | null
}

type ModelCoverage = {
  round: number
  lens: string
  filesExamined: string
  result: 'clean' | 'findings'
  evidence: string
}

type ModelReview = {
  ref: string
  taskId: string
  cycle: number
  round: number
  phase: ModelPhase
  risk: 'low'
  headSha: string | null
  diffHash: string | null
  changedPaths: string[]
  linesChanged: number
  oracle: string
  reviewer: string | null
  freshContext: boolean
  summary: string | null
  verdict: string | null
  decisionRef: string | null
  taskSpecSnapshot: string
  readinessRevision: number | null
  legacy: boolean
  revoked: boolean
  findings: ModelFinding[]
  checks: ModelCheck[]
  coverage: ModelCoverage[]
}

type ModelState = {
  tasks: Map<string, ModelTask>
  drills: Map<string, ModelDrill[]>
  reviews: ModelReview[]
  tombstones: Set<string>
  allocatorLast: number
  nextFindingId: number
  decisions: { ref: string; title: string }[]
}

type ModelAction =
  | {
      kind: 'create'
      id?: string
      title: string
      spec: string
      status: 'todo' | 'blocked'
      blockedReason?: string
    }
  | { kind: 'drill'; taskId: string; goal: string; commands: string[] }
  | {
      kind: 'update'
      taskId: string
      title?: string
      spec?: string
      status?: ModelStatus
      blockedReason?: string
      headSha?: string
      diffHash?: string
    }
  | {
      kind: 'review_start'
      taskId: string
      headSha?: string
      diffHash?: string
      oracle?: string
      reviewer?: string
      freshContext?: boolean
      changedPaths?: string[]
      linesChanged?: number
    }
  | {
      kind: 'finding'
      ref: string
      lens: ModelLens
      title: string
      file: string
      line: number
      claim: string
      failureMode: string
      evidence: string
      introducedByDiff?: boolean
    }
  | {
      kind: 'refute'
      ref: string
      seq: number
      refuter: string
      verdict: 'confirmed' | 'refuted' | 'plausible'
      severity?: ModelSeverity
    }
  | {
      kind: 'resolve'
      ref: string
      seq: number
      status: 'fixed' | 'waived' | 'rejected' | 'duplicate' | 'pre-existing'
      decisionRef?: string
      duplicateOfSeq?: number
      evidence?: string
      reason?: string
    }
  | {
      kind: 'check'
      ref: string
      name: string
      command: string
      exitCode: number
      headSha?: string
      diffHash?: string
    }
  | {
      kind: 'coverage'
      ref: string
      lens: ModelLens
      result: 'clean' | 'findings'
      filesExamined: string
      evidence: string
    }
  | { kind: 'close'; ref: string; headSha?: string; diffHash?: string; summary?: string }
  | { kind: 'decision'; title: string; body: string }
  | { kind: 'archive'; taskId: string; force?: boolean }
  | { kind: 'restore' }

const LIFECYCLE_SPECS = [
  'AC: lifecycle spec alpha preserves evidence',
  'AC: lifecycle spec beta requires a fresh review',
] as const

const LIFECYCLE_COMMANDS = ['pnpm lint', 'pnpm typecheck', 'pnpm test'] as const

function newModel(): ModelState {
  return {
    tasks: new Map(),
    drills: new Map(),
    reviews: [],
    tombstones: new Set(),
    allocatorLast: -1,
    nextFindingId: 1,
    decisions: [],
  }
}

function taskNumberFromId(id: string): number | null {
  const match = /^T(\d{1,4})$/.exec(id)
  return match === null ? null : Number(match[1])
}

function reviewNumberFromRef(ref: string): number {
  const match = /^CR(\d+)$/.exec(ref)
  return match === null ? 0 : Number(match[1])
}

function latestDrill(model: ModelState, taskId: string): ModelDrill | null {
  const list = model.drills.get(taskId) ?? []
  return list.at(-1) ?? null
}

function activeReview(model: ModelState, taskId: string): ModelReview | null {
  for (let index = model.reviews.length - 1; index >= 0; index -= 1) {
    const review = model.reviews[index] as ModelReview
    if (review.taskId === taskId && !review.revoked) return review
  }
  return null
}

function findReview(model: ModelState, ref: string): ModelReview | null {
  return model.reviews.find((review) => review.ref === ref) ?? null
}

function findFinding(review: ModelReview, seq: number): ModelFinding | null {
  return review.findings.find((finding) => finding.seq === seq) ?? null
}

function modelNormalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase()
}

function uniqueTrimmed(values: readonly string[]): string[] {
  const result: string[] = []
  const seen = new Set<string>()
  for (const value of values) {
    const trimmed = value.trim()
    if (trimmed.length === 0 || seen.has(trimmed)) continue
    seen.add(trimmed)
    result.push(trimmed)
  }
  return result
}

function isOpenFinding(status: ModelFindingStatus): boolean {
  return status === 'candidate' || status === 'confirmed' || status === 'plausible'
}

function modelFindingFingerprint(action: { lens: string; file: string; title: string }): string {
  return [action.lens, action.file.trim().toLowerCase(), '', action.title.trim().toLowerCase()]
    .join('|')
    .replace(/\s+/g, ' ')
    .trim()
}

function severityRank(severity: ModelSeverity): number {
  return { nit: 1, minor: 2, major: 3, blocker: 4 }[severity]
}

function higherSeverity(left: ModelSeverity, right: ModelSeverity): ModelSeverity {
  return severityRank(left) >= severityRank(right) ? left : right
}

function modelStaleReason(
  review: ModelReview,
  check: ModelCheck,
  headSha: string | null,
  diffHash: string | null,
): string | null {
  const lastFixRound = review.findings.reduce<number | null>(
    (max, finding) =>
      finding.status === 'fixed' && finding.fixedRound !== null
        ? max === null
          ? finding.fixedRound
          : Math.max(max, finding.fixedRound)
        : max,
    null,
  )
  if (check.round !== review.round) return 'round'
  if (lastFixRound !== null && check.round <= lastFixRound) return 'fix-round'
  if (headSha !== null && (check.headSha === null || check.headSha !== headSha)) return 'head'
  if (diffHash !== null && (check.diffHash === null || check.diffHash !== diffHash)) return 'diff'
  return null
}

function modelEvidenceValid(
  model: ModelState,
  review: ModelReview,
  headSha: string | null,
  diffHash: string | null,
): boolean {
  const latestByCommand = new Map<string, ModelCheck>()
  for (const check of review.checks) {
    latestByCommand.set(modelNormalizeCommand(check.command), check)
  }
  const current = [...latestByCommand.values()].filter((check) => check.round === review.round)
  if (current.length === 0) return false
  const fresh = current.filter(
    (check) => modelStaleReason(review, check, headSha, diffHash) === null,
  )
  if (fresh.length === 0) return false
  if (current.some((check) => modelStaleReason(review, check, headSha, diffHash) !== null))
    return false
  if (fresh.some((check) => check.exitCode !== 0)) return false
  const drill = latestDrill(model, review.taskId)
  const promised = uniqueTrimmed(drill?.commands ?? []).map(modelNormalizeCommand)
  for (const key of new Set(promised)) {
    const check = latestByCommand.get(key)
    if (check === undefined) return false
    if (modelStaleReason(review, check, headSha, diffHash) !== null) return false
    if (check.exitCode !== 0) return false
  }
  if (!review.coverage.some((row) => row.round === review.round && row.lens === 'correctness')) {
    return false
  }
  for (const row of review.coverage) {
    if (row.result !== 'findings') continue
    if (
      !review.findings.some((finding) => finding.lens === row.lens && finding.round === row.round)
    ) {
      return false
    }
  }
  for (const finding of review.findings) {
    if (finding.status === 'waived') {
      if (finding.decisionRef === null) return false
      if (!model.decisions.some((decision) => decision.ref === finding.decisionRef)) return false
    }
    if (
      finding.status === 'rejected' &&
      (finding.severity === 'major' || finding.severity === 'blocker') &&
      finding.decisionRef === null
    ) {
      return false
    }
  }
  return true
}

function canCompleteModel(
  model: ModelState,
  taskId: string,
  nextSpec: string,
  headSha?: string,
  diffHash?: string,
): boolean {
  const review = activeReview(model, taskId)
  if (review === null) return false
  if (review.legacy || review.revoked) return false
  if (review.phase !== 'verified') return false
  if (review.verdict !== 'verified' && review.verdict !== 'verified-with-waivers') return false
  if (review.taskSpecSnapshot !== nextSpec) return false
  const drill = latestDrill(model, taskId)
  if (review.readinessRevision !== (drill?.revision ?? null)) return false
  if (review.headSha === null) return false
  if (headSha !== review.headSha) return false
  if (review.diffHash !== null && diffHash !== review.diffHash) return false
  return modelEvidenceValid(model, review, review.headSha, review.diffHash)
}

function applyModelAction(model: ModelState, action: ModelAction): boolean {
  switch (action.kind) {
    case 'create': {
      if (action.status !== 'blocked' && action.blockedReason !== undefined) return false
      if (action.status === 'blocked' && (action.blockedReason?.trim() ?? '').length === 0) {
        return false
      }
      let id: string
      if (action.id !== undefined) {
        id = action.id
        if (model.tasks.has(id)) return false
        if (model.tombstones.has(id)) return false
        const number = taskNumberFromId(id)
        if (number !== null) {
          const aliasTask = [...model.tasks.keys()].find(
            (candidate) => candidate !== id && taskNumberFromId(candidate) === number,
          )
          if (aliasTask !== undefined) return false
          const aliasTombstone = [...model.tombstones].find(
            (candidate) => candidate !== id && taskNumberFromId(candidate) === number,
          )
          if (aliasTombstone !== undefined) return false
          if (!/^T(0|[1-9]\d{0,3})$/.test(id)) return false
        }
        model.tombstones.add(id)
        if (number !== null) model.allocatorLast = Math.max(model.allocatorLast, number)
      } else {
        const occupied = new Set<number>()
        for (const known of [...model.tasks.keys(), ...model.tombstones]) {
          const number = taskNumberFromId(known)
          if (number !== null) occupied.add(number)
        }
        let candidate = model.allocatorLast + 1
        while (occupied.has(candidate)) candidate += 1
        if (candidate > 9999) return false
        id = `T${candidate}`
        model.allocatorLast = candidate
        model.tombstones.add(id)
      }
      model.tasks.set(id, {
        id,
        title: action.title.trim(),
        spec: action.spec,
        status: action.status,
        blockedReason: action.status === 'blocked' ? (action.blockedReason as string).trim() : null,
        archived: false,
      })
      return true
    }
    case 'drill': {
      const task = model.tasks.get(action.taskId)
      if (task === undefined) return false
      if (task.archived) return false
      if (task.status === 'done' || task.status === 'cancelled') return false
      if (action.goal.trim().length === 0) return false
      if (task.spec.trim().length < 8) return false
      const list = model.drills.get(action.taskId) ?? []
      const revision = (list.at(-1)?.revision ?? 0) + 1
      list.push({
        taskId: action.taskId,
        revision,
        goal: action.goal.trim(),
        acceptance: task.spec,
        serves: ['R1'],
        outOfScope: ['none'],
        commands: uniqueTrimmed(action.commands),
        spec: task.spec,
      })
      model.drills.set(action.taskId, list)
      return true
    }
    case 'update': {
      const task = model.tasks.get(action.taskId)
      if (task === undefined) return false
      if (task.archived) return false
      const previousSpec = task.spec
      const previousStatus = task.status
      const nextSpec = action.spec ?? previousSpec
      const nextStatus = action.status ?? previousStatus
      const blockedReasonInput = action.blockedReason
      if (
        blockedReasonInput !== undefined &&
        nextStatus !== 'blocked' &&
        blockedReasonInput.trim() !== ''
      ) {
        return false
      }
      const nextBlockedReason =
        nextStatus === 'blocked' ? (blockedReasonInput ?? task.blockedReason ?? '').trim() : null
      if (nextStatus === 'blocked' && (nextBlockedReason?.length ?? 0) === 0) return false
      if (previousStatus === 'done' && nextSpec !== previousSpec && action.status === undefined) {
        return false
      }
      if (action.status === 'in-progress') {
        const drill = latestDrill(model, action.taskId)
        if (drill === null || drill.spec !== nextSpec) return false
      }
      if (
        nextStatus === 'done' &&
        !canCompleteModel(model, action.taskId, nextSpec, action.headSha, action.diffHash)
      ) {
        return false
      }
      task.title = action.title !== undefined ? action.title.trim() : task.title
      task.spec = nextSpec
      task.status = nextStatus
      task.blockedReason = nextBlockedReason
      const shouldRevoke =
        (previousStatus === 'done' && nextStatus !== 'done') ||
        (nextStatus === 'cancelled' && previousStatus !== 'cancelled')
      if (shouldRevoke) {
        const active = activeReview(model, task.id)
        if (active !== null) active.revoked = true
      } else if (nextSpec !== previousSpec) {
        const active = activeReview(model, task.id)
        if (
          active !== null &&
          !active.legacy &&
          (active.phase === 'verified' || active.phase === 'waived')
        ) {
          active.revoked = true
        }
      }
      return true
    }
    case 'review_start': {
      const task = model.tasks.get(action.taskId)
      if (task === undefined || task.archived) return false
      if (task.status !== 'in-progress') return false
      const active = activeReview(model, action.taskId)
      const history = model.reviews.filter((review) => review.taskId === action.taskId)
      const latest = history.at(-1) ?? null
      const baseline = active ?? latest
      const revision = latestDrill(model, action.taskId)?.revision ?? null
      const specChanged = active !== null && !active.legacy && active.taskSpecSnapshot !== task.spec
      const readinessChanged =
        active !== null && !active.legacy && active.readinessRevision !== revision
      const changedPathsChanged =
        active !== null &&
        action.changedPaths !== undefined &&
        [...new Set(active.changedPaths)].sort().join('\u0000') !==
          [...new Set(action.changedPaths)].sort().join('\u0000')
      const newCycle =
        active === null ||
        active.legacy ||
        specChanged ||
        readinessChanged ||
        (changedPathsChanged && (active.phase === 'verified' || active.phase === 'waived'))
      if (newCycle) {
        if (active !== null) active.revoked = true
        const refNumber =
          model.reviews.reduce((max, review) => Math.max(max, reviewNumberFromRef(review.ref)), 0) +
          1
        const cycle = history.reduce((max, review) => Math.max(max, review.cycle), 0) + 1
        const reviewer = action.reviewer ?? active?.reviewer ?? latest?.reviewer ?? null
        const oracle = action.oracle !== undefined ? action.oracle.trim() : task.spec.trim()
        if (reviewer === null || oracle.length === 0) return false
        model.reviews.push({
          ref: `CR${refNumber}`,
          taskId: action.taskId,
          cycle,
          round: 1,
          phase: 'hunting',
          risk: 'low',
          headSha: action.headSha ?? null,
          diffHash: action.diffHash ?? null,
          changedPaths: action.changedPaths ?? baseline?.changedPaths ?? [],
          linesChanged: action.linesChanged ?? baseline?.linesChanged ?? 0,
          oracle,
          reviewer,
          freshContext: action.freshContext ?? false,
          summary: null,
          verdict: null,
          decisionRef: null,
          taskSpecSnapshot: task.spec,
          readinessRevision: revision,
          legacy: false,
          revoked: false,
          findings: [],
          checks: [],
          coverage: [],
        })
        return true
      }
      if (active.phase === 'escalated' || active.phase === 'abandoned') return false
      const candidates = active.findings.filter((finding) => finding.status === 'candidate').length
      const unresolved = active.findings.filter((finding) => isOpenFinding(finding.status)).length
      if ((active.phase === 'hunting' || active.phase === 'refuting') && candidates > 0)
        return false
      if (unresolved > 0) return false
      const hasRoundActivity =
        active.findings.some((finding) => finding.round === active.round) ||
        active.checks.some((check) => check.round === active.round) ||
        active.coverage.some((row) => row.round === active.round)
      const advance = !(active.phase === 'hunting' && !hasRoundActivity)
      const nextRound = advance ? active.round + 1 : active.round
      if (nextRound > 3) return false
      const reviewer = action.reviewer ?? active.reviewer ?? latest?.reviewer ?? null
      const oracle = action.oracle !== undefined ? action.oracle.trim() : active.oracle.trim()
      if (reviewer === null || oracle.length === 0) return false
      active.round = nextRound
      if (advance) {
        active.phase = 'hunting'
        active.summary = null
        active.verdict = null
      }
      active.headSha = action.headSha ?? active.headSha
      active.diffHash = action.diffHash ?? active.diffHash
      active.changedPaths = action.changedPaths ?? active.changedPaths
      active.linesChanged = action.linesChanged ?? active.linesChanged
      active.oracle = oracle
      active.reviewer = reviewer
      active.freshContext = action.freshContext ?? active.freshContext
      return true
    }
    case 'finding': {
      const review = findReview(model, action.ref)
      if (review === null || review.revoked || review.phase !== 'hunting') return false
      if (
        action.title.trim().length === 0 ||
        action.file.trim().length === 0 ||
        action.claim.trim().length === 0 ||
        action.failureMode.trim().length === 0 ||
        action.evidence.trim().length === 0 ||
        !Number.isSafeInteger(action.line) ||
        action.line < 1
      ) {
        return false
      }
      const fingerprint = modelFindingFingerprint(action)
      if (
        review.findings.some(
          (finding) =>
            modelFindingFingerprint({
              lens: finding.lens,
              file: finding.file,
              title: finding.title,
            }) === fingerprint,
        )
      ) {
        return true
      }
      const seq = review.findings.reduce((max, finding) => Math.max(max, finding.seq), 0) + 1
      review.findings.push({
        id: model.nextFindingId,
        round: review.round,
        seq,
        lens: action.lens,
        severity: 'minor',
        status: 'candidate',
        title: action.title.trim(),
        file: action.file.trim(),
        line: action.line,
        claim: action.claim.trim(),
        failureMode: action.failureMode.trim(),
        evidence: action.evidence.trim(),
        introducedByDiff: action.introducedByDiff !== false,
        fixedRound: null,
        decisionRef: null,
        refutations: [],
      })
      model.nextFindingId += 1
      return true
    }
    case 'refute': {
      const review = findReview(model, action.ref)
      if (review === null || review.revoked) return false
      if (review.phase !== 'hunting' && review.phase !== 'refuting') return false
      const finding = findFinding(review, action.seq)
      if (finding === null) return false
      if (
        finding.status !== 'candidate' &&
        finding.status !== 'confirmed' &&
        finding.status !== 'plausible'
      ) {
        return false
      }
      if (action.refuter.trim().length === 0) return false
      const severity = higherSeverity(finding.severity, action.severity ?? finding.severity)
      const existing = finding.refutations.find((vote) => vote.refuter === action.refuter.trim())
      if (existing === undefined) {
        finding.refutations.push({
          refuter: action.refuter.trim(),
          verdict: action.verdict,
          severity,
        })
      } else {
        existing.verdict = action.verdict
        existing.severity = severity
      }
      const confirmed = finding.refutations.filter((vote) => vote.verdict === 'confirmed').length
      const refuted = finding.refutations.filter((vote) => vote.verdict === 'refuted').length
      const required = severity === 'major' || severity === 'blocker' ? 2 : 1
      finding.severity = severity
      finding.status =
        confirmed > refuted && confirmed >= required
          ? 'confirmed'
          : refuted > confirmed
            ? 'refuted'
            : 'plausible'
      if (review.phase === 'hunting') review.phase = 'refuting'
      return true
    }
    case 'resolve': {
      const review = findReview(model, action.ref)
      if (review === null || review.revoked) return false
      if (review.phase !== 'refuting' && review.phase !== 'fixing') return false
      const finding = findFinding(review, action.seq)
      if (finding === null) return false
      if (finding.status !== 'confirmed' && finding.status !== 'plausible') return false
      if (action.status === 'fixed') {
        if ((action.evidence?.trim() ?? '').length === 0) return false
        finding.status = 'fixed'
        finding.fixedRound = review.round
        finding.decisionRef = null
      } else if (action.status === 'waived') {
        const ref =
          action.decisionRef === 'latest'
            ? (model.decisions.at(-1)?.ref ?? null)
            : (action.decisionRef ?? null)
        if (ref === null || !model.decisions.some((decision) => decision.ref === ref)) return false
        finding.status = 'waived'
        finding.fixedRound = null
        finding.decisionRef = ref
      } else if (action.status === 'rejected') {
        if (finding.severity === 'major' || finding.severity === 'blocker') return false
        finding.status = 'rejected'
        finding.fixedRound = null
        finding.decisionRef = null
      } else if (action.status === 'duplicate') {
        const original = findFinding(review, action.duplicateOfSeq ?? -1)
        if (original === null) return false
        finding.status = 'duplicate'
        finding.fixedRound = null
        finding.decisionRef = null
      } else {
        if (finding.introducedByDiff || (action.evidence?.trim() ?? '').length === 0) return false
        finding.status = 'pre-existing'
        finding.fixedRound = null
        finding.decisionRef = null
      }
      if (review.phase === 'refuting') review.phase = 'fixing'
      return true
    }
    case 'check': {
      const review = findReview(model, action.ref)
      if (review === null || review.revoked) return false
      if (!['hunting', 'refuting', 'fixing'].includes(review.phase)) return false
      const name = action.name.trim()
      const command = action.command.trim()
      if (name.length === 0 || command.length === 0) return false
      if (!Number.isSafeInteger(action.exitCode)) return false
      review.checks.push({
        round: review.round,
        name,
        command,
        exitCode: action.exitCode,
        headSha: action.headSha !== undefined ? action.headSha.trim() : review.headSha,
        diffHash: action.diffHash !== undefined ? action.diffHash.trim() : review.diffHash,
      })
      return true
    }
    case 'coverage': {
      const review = findReview(model, action.ref)
      if (review === null || review.revoked) return false
      if (!['hunting', 'refuting', 'fixing'].includes(review.phase)) return false
      if (action.filesExamined.trim().length === 0 || action.evidence.trim().length === 0) {
        return false
      }
      const existing = review.coverage.find(
        (row) => row.round === review.round && row.lens === action.lens,
      )
      if (existing === undefined) {
        review.coverage.push({
          round: review.round,
          lens: action.lens,
          filesExamined: action.filesExamined.trim(),
          result: action.result,
          evidence: action.evidence.trim(),
        })
      } else {
        existing.filesExamined = action.filesExamined.trim()
        existing.result = action.result
        existing.evidence = action.evidence.trim()
      }
      return true
    }
    case 'close': {
      const review = findReview(model, action.ref)
      if (review === null || review.revoked) return false
      const task = model.tasks.get(review.taskId)
      if (task === undefined) return false
      if (review.taskSpecSnapshot !== task.spec) return false
      const revision = latestDrill(model, review.taskId)?.revision ?? null
      if (review.readinessRevision !== revision) return false
      if (!['hunting', 'refuting', 'fixing'].includes(review.phase)) return false
      if (review.oracle.trim().length === 0) return false
      const previous = model.reviews
        .filter((candidate) => candidate.taskId === review.taskId && candidate.cycle < review.cycle)
        .at(-1)
      if (
        review.headSha !== null &&
        action.headSha !== undefined &&
        action.headSha !== review.headSha
      ) {
        return false
      }
      if (
        review.headSha === null &&
        previous !== undefined &&
        previous.headSha !== null &&
        action.headSha !== undefined &&
        action.headSha === previous.headSha
      ) {
        return false
      }
      if (
        review.diffHash === null &&
        previous !== undefined &&
        previous.diffHash !== null &&
        action.diffHash !== undefined &&
        action.diffHash === previous.diffHash
      ) {
        return false
      }
      if (
        review.diffHash === null &&
        previous !== undefined &&
        previous.diffHash !== null &&
        action.diffHash === undefined
      ) {
        return false
      }
      if (
        review.diffHash !== null &&
        action.diffHash !== undefined &&
        action.diffHash !== review.diffHash
      ) {
        return false
      }
      const headSha = action.headSha ?? review.headSha
      const diffHash = action.diffHash ?? review.diffHash
      if (headSha === null) return false
      if (
        previous !== undefined &&
        review.headSha === null &&
        previous.headSha !== null &&
        headSha === previous.headSha
      ) {
        return false
      }
      if (
        previous !== undefined &&
        review.diffHash === null &&
        previous.diffHash !== null &&
        diffHash === previous.diffHash
      ) {
        return false
      }
      if (review.findings.some((finding) => isOpenFinding(finding.status))) return false
      if (
        review.findings.some(
          (finding) =>
            finding.status === 'fixed' &&
            finding.fixedRound !== null &&
            finding.fixedRound >= review.round,
        )
      ) {
        return false
      }
      if (!modelEvidenceValid(model, review, headSha, diffHash)) return false
      review.phase = 'verified'
      review.verdict = review.findings.some((finding) => finding.status === 'waived')
        ? 'verified-with-waivers'
        : 'verified'
      review.headSha = headSha
      review.diffHash = diffHash
      review.summary = action.summary ?? review.summary
      return true
    }
    case 'decision': {
      if (action.title.trim().length === 0 || action.body.trim().length === 0) return false
      const number =
        model.decisions.reduce((max, decision) => {
          const match = /^D(\d+)$/.exec(decision.ref)
          return match === null ? max : Math.max(max, Number(match[1]))
        }, 0) + 1
      model.decisions.push({ ref: `D${number}`, title: action.title.trim() })
      return true
    }
    case 'archive': {
      const task = model.tasks.get(action.taskId)
      if (task === undefined) return false
      if (task.archived) return false
      task.archived = true
      return true
    }
    case 'restore':
      return true
  }
}

function modelSnapshot(model: ModelState): Record<string, unknown> {
  const taskRows = [...model.tasks.values()]
    .sort((left, right) => (left.id < right.id ? -1 : left.id > right.id ? 1 : 0))
    .map((task) => ({
      id: task.id,
      title: task.title,
      spec: task.spec,
      status: task.status,
      blockedReason: task.blockedReason,
      archived: task.archived,
    }))
  const drillRows = [...model.drills.values()]
    .flatMap((list) => list.map((drill) => ({ ...drill })))
    .sort((left, right) =>
      left.taskId < right.taskId
        ? -1
        : left.taskId > right.taskId
          ? 1
          : left.revision - right.revision,
    )
    .map((drill) => ({
      taskId: drill.taskId,
      revision: drill.revision,
      goal: drill.goal,
      acceptance: drill.acceptance,
      serves: drill.serves,
      outOfScope: drill.outOfScope,
      commands: drill.commands,
    }))
  const reviewRows = model.reviews.map((review) => ({
    ref: review.ref,
    taskId: review.taskId,
    cycle: review.cycle,
    round: review.round,
    phase: review.phase,
    risk: review.risk,
    headSha: review.headSha,
    diffHash: review.diffHash,
    changedPaths: review.changedPaths,
    linesChanged: review.linesChanged,
    oracle: review.oracle,
    reviewer: review.reviewer,
    freshContext: review.freshContext,
    summary: review.summary,
    verdict: review.verdict,
    decisionRef: review.decisionRef,
    taskSpecSnapshot: review.taskSpecSnapshot,
    readinessRevision: review.readinessRevision,
    legacy: review.legacy,
    revoked: review.revoked,
    findings: [...review.findings]
      .sort((left, right) => left.seq - right.seq)
      .map((finding) => ({
        id: finding.id,
        round: finding.round,
        seq: finding.seq,
        lens: finding.lens,
        severity: finding.severity,
        status: finding.status,
        title: finding.title,
        file: finding.file,
        line: finding.line,
        claim: finding.claim,
        failureMode: finding.failureMode,
        evidence: finding.evidence,
        introducedByDiff: finding.introducedByDiff,
        fixedRound: finding.fixedRound,
        decisionRef: finding.decisionRef,
        refutations: [...finding.refutations]
          .sort((left, right) =>
            left.refuter < right.refuter ? -1 : left.refuter > right.refuter ? 1 : 0,
          )
          .map((vote) => `${vote.refuter}:${vote.verdict}`),
      })),
    checks: review.checks.map((check) => ({
      round: check.round,
      name: check.name,
      command: check.command,
      exitCode: check.exitCode,
      headSha: check.headSha,
      diffHash: check.diffHash,
    })),
    coverage: review.coverage.map((row) => ({
      round: row.round,
      lens: row.lens,
      filesExamined: row.filesExamined,
      result: row.result,
      evidence: row.evidence,
    })),
  }))
  return {
    tasks: taskRows,
    drills: drillRows,
    tombstones: [...model.tombstones].sort(),
    allocatorLast: model.allocatorLast,
    decisions: model.decisions.map((decision) => ({ ...decision })),
    reviews: reviewRows,
  }
}

function parseJsonArray(value: unknown): string[] {
  if (typeof value !== 'string') return []
  try {
    const parsed: unknown = JSON.parse(value)
    return Array.isArray(parsed) ? parsed.map(String) : []
  } catch {
    return []
  }
}

function actualSnapshot(db: DatabaseSync): Record<string, unknown> {
  const tasks = (
    db
      .prepare('SELECT id, title, spec, status, blocked_reason, archived_at FROM tasks ORDER BY id')
      .all() as unknown as {
      id: string
      title: string
      spec: string
      status: string
      blocked_reason: string | null
      archived_at: string | null
    }[]
  ).map((row) => ({
    id: row.id,
    title: row.title,
    spec: row.spec,
    status: row.status,
    blockedReason: row.blocked_reason,
    archived: row.archived_at !== null,
  }))
  const drills = (
    db
      .prepare(
        `SELECT task_id, revision, goal, acceptance, serves, out_of_scope, commands
         FROM readiness_checks ORDER BY task_id, revision`,
      )
      .all() as unknown as {
      task_id: string
      revision: number
      goal: string
      acceptance: string
      serves: string
      out_of_scope: string
      commands: string
    }[]
  ).map((row) => ({
    taskId: row.task_id,
    revision: row.revision,
    goal: row.goal,
    acceptance: row.acceptance,
    serves: parseJsonArray(row.serves),
    outOfScope: parseJsonArray(row.out_of_scope),
    commands: parseJsonArray(row.commands),
  }))
  const tombstones = (
    db.prepare('SELECT id FROM task_tombstones ORDER BY id').all() as unknown as { id: string }[]
  ).map((row) => row.id)
  const allocator = db.prepare('SELECT last_number FROM task_allocator WHERE id = 1').get() as
    | { last_number: number }
    | undefined
  const decisions = (
    db.prepare('SELECT ref, title FROM decisions ORDER BY id').all() as unknown as {
      ref: string
      title: string
    }[]
  ).map((row) => ({ ref: row.ref, title: row.title }))
  const reviewRows = db.prepare('SELECT * FROM reviews ORDER BY id').all() as unknown as Record<
    string,
    unknown
  >[]
  const findingRows = db
    .prepare('SELECT * FROM review_findings ORDER BY id')
    .all() as unknown as Record<string, unknown>[]
  const refutationRows = db
    .prepare(
      `SELECT f.review_ref AS review_ref, f.seq AS seq, r.refuter AS refuter, r.verdict AS verdict
       FROM review_refutations r JOIN review_findings f ON f.id = r.finding_id
       ORDER BY f.review_ref, f.seq, r.refuter`,
    )
    .all() as unknown as {
    review_ref: string
    seq: number
    refuter: string
    verdict: string
  }[]
  const checkRows = db
    .prepare('SELECT * FROM review_checks ORDER BY id')
    .all() as unknown as Record<string, unknown>[]
  const coverageRows = db
    .prepare('SELECT * FROM review_coverage ORDER BY id')
    .all() as unknown as Record<string, unknown>[]
  const reviews = reviewRows.map((row) => {
    const ref = String(row.ref)
    const findings = findingRows
      .filter((finding) => finding.review_ref === ref)
      .sort((left, right) => Number(left.seq) - Number(right.seq))
      .map((finding) => ({
        id: Number(finding.id),
        round: Number(finding.round),
        seq: Number(finding.seq),
        lens: String(finding.lens),
        severity: String(finding.severity),
        status: String(finding.status),
        title: String(finding.title),
        file: String(finding.file),
        line: Number(finding.line),
        claim: String(finding.claim),
        failureMode: String(finding.failure_mode),
        evidence: String(finding.evidence),
        introducedByDiff: Number(finding.introduced_by_diff) === 1,
        fixedRound: finding.fixed_round === null ? null : Number(finding.fixed_round),
        decisionRef: finding.decision_ref === null ? null : String(finding.decision_ref),
        refutations: refutationRows
          .filter((vote) => vote.review_ref === ref && Number(vote.seq) === Number(finding.seq))
          .map((vote) => `${vote.refuter}:${vote.verdict}`),
      }))
    const checks = checkRows
      .filter((check) => check.review_ref === ref)
      .map((check) => ({
        round: Number(check.round),
        name: String(check.name),
        command: String(check.command),
        exitCode: Number(check.exit_code),
        headSha:
          check.head_sha === null || check.head_sha === undefined ? null : String(check.head_sha),
        diffHash:
          check.diff_hash === null || check.diff_hash === undefined
            ? null
            : String(check.diff_hash),
      }))
    const coverage = coverageRows
      .filter((row) => row.review_ref === ref)
      .map((row) => ({
        round: Number(row.round),
        lens: String(row.lens),
        filesExamined: String(row.files_examined),
        result: String(row.result),
        evidence: String(row.evidence),
      }))
    return {
      ref,
      taskId: String(row.task_id),
      cycle: Number(row.cycle),
      round: Number(row.round),
      phase: String(row.phase),
      risk: String(row.risk),
      headSha: row.head_sha === null ? null : String(row.head_sha),
      diffHash:
        row.diff_hash === null || row.diff_hash === undefined ? null : String(row.diff_hash),
      changedPaths: parseJsonArray(row.changed_paths),
      linesChanged: Number(row.lines_changed),
      oracle: String(row.oracle),
      reviewer: row.reviewer === null ? null : String(row.reviewer),
      freshContext: Number(row.fresh_context) === 1,
      summary: row.summary === null ? null : String(row.summary),
      verdict: row.verdict === null ? null : String(row.verdict),
      decisionRef: row.decision_ref === null ? null : String(row.decision_ref),
      taskSpecSnapshot: String(row.task_spec_snapshot),
      readinessRevision: row.readiness_revision === null ? null : Number(row.readiness_revision),
      legacy: Number(row.legacy) === 1,
      revoked: row.revoked_at !== null,
      findings,
      checks,
      coverage,
    }
  })
  return {
    tasks,
    drills,
    tombstones,
    allocatorLast: allocator?.last_number ?? -1,
    decisions,
    reviews,
  }
}

function assertSnapshotMatches(
  expected: Record<string, unknown>,
  actual: Record<string, unknown>,
  context: { seed: number; path: string; label?: string },
): void {
  try {
    assert.deepStrictEqual(actual, expected)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    throw new Error(
      `lifecycle model mismatch${context.label === undefined ? '' : ` (${context.label})`} at seed=${context.seed}, path=${context.path}: ${message}`,
      { cause: error },
    )
  }
}

function normalizedDump(dump: ReturnType<typeof exportHarness>): Record<string, unknown> {
  const copy = structuredClone(dump) as unknown as Record<string, unknown>
  delete copy.exportedAt
  for (const [key, value] of Object.entries(copy)) {
    if (!Array.isArray(value)) continue
    copy[key] = [...value].sort((left, right) => {
      const leftText = JSON.stringify(left)
      const rightText = JSON.stringify(right)
      return leftText < rightText ? -1 : leftText > rightText ? 1 : 0
    })
  }
  return copy
}

type LifecycleContext = {
  dir: string
  db: DatabaseSync
  store: HarnessStore
  seed: number
  path: string
  restores: number
}

async function applyActualAction(context: LifecycleContext, action: ModelAction): Promise<boolean> {
  const { store } = context
  try {
    switch (action.kind) {
      case 'create':
        store.tasks.create({
          ...(action.id === undefined ? {} : { id: action.id }),
          title: action.title,
          spec: action.spec,
          status: action.status,
          ...(action.blockedReason === undefined ? {} : { blockedReason: action.blockedReason }),
        })
        break
      case 'drill': {
        const task = store.tasks.get(action.taskId)
        store.readiness.record({
          taskId: action.taskId,
          goal: action.goal,
          acceptance: task.spec,
          serves: ['R1'],
          outOfScope: ['none'],
          commands: action.commands,
        })
        break
      }
      case 'update':
        updateTask(store, {
          id: action.taskId,
          ...(action.title === undefined ? {} : { title: action.title }),
          ...(action.spec === undefined ? {} : { spec: action.spec }),
          ...(action.status === undefined ? {} : { status: action.status }),
          ...(action.blockedReason === undefined ? {} : { blockedReason: action.blockedReason }),
          ...(action.headSha === undefined ? {} : { headSha: action.headSha }),
          ...(action.diffHash === undefined ? {} : { diffHash: action.diffHash }),
        })
        break
      case 'review_start':
        store.reviews.start({
          taskId: action.taskId,
          risk: 'low',
          riskJustification: 'generated low-risk fixture',
          ...(action.headSha === undefined ? {} : { headSha: action.headSha }),
          ...(action.diffHash === undefined ? {} : { diffHash: action.diffHash }),
          ...(action.oracle === undefined ? {} : { oracle: action.oracle }),
          ...(action.reviewer === undefined ? {} : { reviewer: action.reviewer }),
          ...(action.freshContext === undefined ? {} : { freshContext: action.freshContext }),
          ...(action.changedPaths === undefined ? {} : { changedPaths: action.changedPaths }),
          ...(action.linesChanged === undefined ? {} : { linesChanged: action.linesChanged }),
        })
        break
      case 'finding':
        store.reviews.recordFindings(action.ref, [
          {
            lens: action.lens,
            title: action.title,
            file: action.file,
            line: action.line,
            claim: action.claim,
            failureMode: action.failureMode,
            evidence: action.evidence,
            ...(action.introducedByDiff === undefined
              ? {}
              : { introducedByDiff: action.introducedByDiff }),
          },
        ])
        break
      case 'refute': {
        const model = contextModel(context)
        const review = findReview(model, action.ref)
        const finding = review === null ? null : findFinding(review, action.seq)
        store.reviews.refute(action.ref, [
          {
            findingId: finding?.id ?? 999999,
            refuter: action.refuter,
            verdict: action.verdict,
            reasoning: 'checked the claim',
            killStrategy: 'checked upstream guard',
            evidence: 'src/x.ts:1',
            ...(action.severity === undefined ? {} : { severity: action.severity }),
          },
        ])
        break
      }
      case 'resolve': {
        const model = contextModel(context)
        const review = findReview(model, action.ref)
        const finding = review === null ? null : findFinding(review, action.seq)
        const findingId = finding?.id ?? 999999
        const decisionRef =
          action.status === 'waived'
            ? action.decisionRef === 'latest'
              ? (model.decisions.at(-1)?.ref ?? 'D999')
              : action.decisionRef
            : undefined
        const duplicateOriginal =
          action.status === 'duplicate' && review !== null && action.duplicateOfSeq !== undefined
            ? findFinding(review, action.duplicateOfSeq)
            : null
        store.reviews.resolve(action.ref, [
          {
            findingId,
            status: action.status,
            reason: action.reason ?? 'resolution',
            ...(action.evidence === undefined ? {} : { evidence: action.evidence }),
            ...(decisionRef === undefined ? {} : { decisionRef }),
            ...(action.status === 'duplicate'
              ? { duplicateOf: duplicateOriginal?.id ?? 999999 }
              : {}),
          },
        ])
        break
      }
      case 'check':
        store.reviews.recordChecks(action.ref, [
          {
            name: action.name,
            command: action.command,
            exitCode: action.exitCode,
            ...(action.headSha === undefined ? {} : { headSha: action.headSha }),
            ...(action.diffHash === undefined ? {} : { diffHash: action.diffHash }),
          },
        ])
        break
      case 'coverage':
        store.reviews.recordCoverage(action.ref, [
          {
            lens: action.lens,
            result: action.result,
            filesExamined: action.filesExamined,
            evidence: action.evidence,
          },
        ])
        break
      case 'close':
        store.reviews.close(action.ref, {
          ...(action.headSha === undefined ? {} : { headSha: action.headSha }),
          ...(action.diffHash === undefined ? {} : { diffHash: action.diffHash }),
          ...(action.summary === undefined ? {} : { summary: action.summary }),
        })
        break
      case 'decision':
        store.decisions.append({
          title: action.title,
          body: action.body,
          category: 'process',
        })
        break
      case 'archive':
        store.tasks.archive(action.taskId, action.force ?? false)
        break
      case 'restore': {
        context.restores += 1
        const dump = exportHarness(context.db)
        const restoredPath = path.join(context.dir, `restored-${context.restores}.db`)
        const restoredDb = openDatabase(restoredPath)
        try {
          importHarness(restoredDb, dump, 'replace')
          const restoredDump = exportHarness(restoredDb)
          if (restoredDump.project.id !== dump.project.id) {
            throw new Error('restore changed project identity')
          }
          assertSnapshotMatches(normalizedDump(dump), normalizedDump(restoredDump), {
            seed: context.seed,
            path: context.path,
            label: 'normalized dump round trip (exportedAt and row order excluded)',
          })
        } catch (error) {
          closeDatabase(restoredDb)
          throw error
        }
        closeDatabase(context.db)
        context.db = restoredDb
        context.store = createHarnessStore(restoredDb, {
          reviewGate: 'enforce',
          readinessGate: 'enforce',
        })
        break
      }
    }
    return true
  } catch (error) {
    if (error instanceof HarnessError) return false
    throw error
  }
}

const modelStoreMap = new WeakMap<HarnessStore, ModelState>()
const modelByContext = new WeakMap<LifecycleContext, ModelState>()

function contextModel(context: LifecycleContext): ModelState {
  const model = modelByContext.get(context)
  if (model === undefined) throw new Error('lifecycle model context missing')
  return model
}

async function replayLifecycle(
  actions: readonly ModelAction[],
  options: { seed: number; path: string; label?: string },
): Promise<void> {
  const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-lifecycle-'))
  const dbPath = path.join(dir, 'main.db')
  const db = openDatabase(dbPath)
  const store = createHarnessStore(db, { reviewGate: 'enforce', readinessGate: 'enforce' })
  store.requirements.set({ ref: 'R1', text: 'lifecycle requirement R1' })
  const model = newModel()
  const context: LifecycleContext = {
    dir,
    db,
    store,
    seed: options.seed,
    path: options.path,
    restores: 0,
  }
  modelByContext.set(context, model)
  modelStoreMap.set(store, model)
  try {
    for (const [index, action] of actions.entries()) {
      const stepContext = {
        seed: options.seed,
        path: `${options.path}:${index}`,
        label: options.label,
      }
      const modelOk = applyModelAction(model, action)
      const actualOk = await applyActualAction(context, action)
      if (actualOk !== modelOk) {
        throw new Error(
          `lifecycle action outcome mismatch (${options.label ?? 'lifecycle'}) at seed=${options.seed}, path=${options.path}:${index}: ${JSON.stringify(action)} model=${modelOk ? 'ok' : 'error'} actual=${actualOk ? 'ok' : 'error'}`,
        )
      }
      assertSnapshotMatches(modelSnapshot(model), actualSnapshot(context.db), stepContext)
      modelStoreMap.set(context.store, model)
    }
  } finally {
    modelByContext.delete(context)
    closeDatabase(context.db)
    await rm(dir, { recursive: true, force: true })
  }
}

async function assertGeneratedProperty<T>(
  property: fc.Arbitrary<T>,
  run: (value: T) => Promise<void>,
  options: { name: string; seed: number; path: string; numRuns: number },
): Promise<void> {
  try {
    await fc.assert(
      fc.asyncProperty(property, async (value) => {
        try {
          await run(value)
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          throw new Error(
            `[${options.name}] failed at seed=${options.seed}, path=${options.path}: ${message}`,
            { cause: error },
          )
        }
      }),
      { seed: options.seed, path: options.path, numRuns: options.numRuns },
    )
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (message.includes(`seed=${options.seed}`)) throw error
    throw new Error(
      `[${options.name}] failed at seed=${options.seed}, path=${options.path}: ${message}`,
      { cause: error },
    )
  }
}

function lifecycleActionArb(): fc.Arbitrary<ModelAction> {
  const taskId = fc.constantFrom('T0', 'T1', 'T2', 'T3', 'slug-a')
  const reviewRef = fc.constantFrom('CR1', 'CR2', 'CR3')
  const create = fc.record({
    kind: fc.constant('create' as const),
    id: fc.oneof(fc.constant(undefined), fc.constantFrom('T0', 'T1', 'T2', 'T3', 'T01', 'slug-a')),
    title: fc.constantFrom('lifecycle task a', 'lifecycle task b', 'lifecycle task c'),
    spec: fc.constantFrom(...LIFECYCLE_SPECS),
    status: fc.constantFrom('todo' as const, 'blocked' as const),
    blockedReason: fc.constantFrom(undefined, 'waiting on fixture'),
  })
  const drill = fc.record({
    kind: fc.constant('drill' as const),
    taskId,
    goal: fc.constantFrom('prove lifecycle', 'refresh drill evidence'),
    commands: fc.constantFrom(
      ['pnpm test'] as string[],
      ['pnpm lint', 'pnpm test'] as string[],
      ['pnpm lint', 'pnpm typecheck', 'pnpm test'] as string[],
      ['PNPM   TEST', 'pnpm lint'] as string[],
    ),
  })
  const update = fc.record({
    kind: fc.constant('update' as const),
    taskId,
    title: fc.constantFrom(undefined, 'renamed lifecycle task'),
    spec: fc.constantFrom(undefined, ...LIFECYCLE_SPECS),
    status: fc.constantFrom<ModelStatus | undefined>(
      undefined,
      'todo',
      'in-progress',
      'blocked',
      'cancelled',
      'done',
    ),
    blockedReason: fc.constantFrom(undefined, 'blocked on review'),
    headSha: fc.constantFrom(undefined, 'head-1', 'head-2'),
    diffHash: fc.constantFrom(undefined, 'diff-1', 'diff-2'),
  })
  const reviewStart = fc.record({
    kind: fc.constant('review_start' as const),
    taskId,
    headSha: fc.constantFrom('head-1', 'head-2'),
    diffHash: fc.constantFrom('diff-1', 'diff-2'),
    reviewer: fc.constantFrom('reviewer-1', 'reviewer-2'),
    freshContext: fc.constantFrom(true, false),
    changedPaths: fc.constantFrom(
      ['src/x.ts'] as string[],
      ['src/x.ts', 'test/x.test.ts'] as string[],
    ),
    linesChanged: fc.constantFrom(5, 25, 220),
  })
  const finding = fc.record({
    kind: fc.constant('finding' as const),
    ref: reviewRef,
    lens: fc.constantFrom('correctness', 'tests'),
    title: fc.nat({ max: 999 }).map((value) => `finding ${value}`),
    file: fc.constantFrom('src/x.ts', 'src/y.ts'),
    line: fc.integer({ min: 1, max: 400 }),
    claim: fc.constant('a claim supported by evidence'),
    failureMode: fc.constant('input causes a wrong outcome'),
    evidence: fc.constant('src/x.ts:1'),
    introducedByDiff: fc.constantFrom(true, false),
  })
  const refute = fc.record({
    kind: fc.constant('refute' as const),
    ref: reviewRef,
    seq: fc.integer({ min: 1, max: 4 }),
    refuter: fc.nat({ max: 20 }).map((value) => `skeptic-${value}`),
    verdict: fc.constantFrom('confirmed' as const, 'refuted' as const, 'plausible' as const),
    severity: fc.constantFrom<ModelSeverity | undefined>(undefined, 'nit', 'minor'),
  })
  const resolve = fc.record({
    kind: fc.constant('resolve' as const),
    ref: reviewRef,
    seq: fc.integer({ min: 1, max: 4 }),
    status: fc.constantFrom(
      'fixed' as const,
      'waived' as const,
      'rejected' as const,
      'duplicate' as const,
      'pre-existing' as const,
    ),
    decisionRef: fc.constantFrom(undefined, 'latest', 'D1'),
    duplicateOfSeq: fc.integer({ min: 1, max: 4 }),
    evidence: fc.constantFrom(undefined, 'src/x.ts:1'),
    reason: fc.constant('resolved in lifecycle'),
  })
  const check = fc.record({
    kind: fc.constant('check' as const),
    ref: reviewRef,
    name: fc.constantFrom('lint', 'typecheck', 'test'),
    command: fc.constantFrom(...LIFECYCLE_COMMANDS, 'pnpm   TEST'),
    exitCode: fc.constantFrom(0, 0, 0, 1),
    headSha: fc.constantFrom<undefined | string>(undefined, 'head-1', 'head-2'),
    diffHash: fc.constantFrom<undefined | string>(undefined, 'diff-1', 'diff-2'),
  })
  const coverage = fc.record({
    kind: fc.constant('coverage' as const),
    ref: reviewRef,
    lens: fc.constantFrom('correctness', 'tests'),
    result: fc.constantFrom('clean' as const, 'findings' as const),
    filesExamined: fc.constantFrom('src/x.ts', 'src/x.ts, src/y.ts'),
    evidence: fc.constantFrom('read the paths', 'ran the oracle'),
  })
  const close = fc.record({
    kind: fc.constant('close' as const),
    ref: reviewRef,
    headSha: fc.constantFrom<undefined | string>(undefined, 'head-1', 'head-2'),
    diffHash: fc.constantFrom<undefined | string>(undefined, 'diff-1', 'diff-2'),
    summary: fc.constantFrom(undefined, 'generated close summary'),
  })
  const decision = fc.record({
    kind: fc.constant('decision' as const),
    title: fc.nat({ max: 99 }).map((value) => `decision ${value}`),
    body: fc.constant('binding lifecycle decision'),
  })
  const archive = fc.record({
    kind: fc.constant('archive' as const),
    taskId,
    force: fc.constantFrom(true, false),
  })
  const restore = fc.constant({ kind: 'restore' as const })
  return fc.oneof(
    { weight: 3, arbitrary: create },
    { weight: 3, arbitrary: drill },
    { weight: 4, arbitrary: update },
    { weight: 3, arbitrary: reviewStart },
    { weight: 3, arbitrary: finding },
    { weight: 3, arbitrary: refute },
    { weight: 3, arbitrary: resolve },
    { weight: 3, arbitrary: check },
    { weight: 3, arbitrary: coverage },
    { weight: 3, arbitrary: close },
    { weight: 1, arbitrary: decision },
    { weight: 2, arbitrary: archive },
    { weight: 1, arbitrary: restore },
  )
}

function generatedCompletionHistory(variant: {
  taskId: string
  commands: string[]
  verify: boolean
  finding: 'none' | 'fixed' | 'waived' | 'rejected' | 'pre-existing'
  outcome: 'done' | 'cancelled' | 'archive'
  restore: boolean
  headSha: string
  diffHash: string
}): ModelAction[] {
  const spec = LIFECYCLE_SPECS[variant.headSha.endsWith('2') ? 1 : 0]
  const actions: ModelAction[] = [
    { kind: 'create', id: variant.taskId, title: 'completion history', spec, status: 'todo' },
    {
      kind: 'drill',
      taskId: variant.taskId,
      goal: 'drill before completion',
      commands: variant.commands,
    },
    { kind: 'update', taskId: variant.taskId, status: 'in-progress' },
    {
      kind: 'review_start',
      taskId: variant.taskId,
      headSha: variant.headSha,
      diffHash: variant.diffHash,
      reviewer: 'reviewer-1',
      freshContext: true,
      changedPaths: ['src/x.ts'],
      linesChanged: 12,
    },
  ]
  if (variant.finding !== 'none') {
    actions.push({
      kind: 'finding',
      ref: 'CR1',
      lens: 'correctness',
      title: `generated ${variant.finding} finding`,
      file: 'src/x.ts',
      line: 7,
      claim: 'generated claim',
      failureMode: 'generated failure',
      evidence: 'src/x.ts:7',
      introducedByDiff: variant.finding !== 'pre-existing',
    })
    if (variant.finding === 'waived') {
      actions.push({
        kind: 'decision',
        title: 'accept generated risk',
        body: 'recorded waiver reason',
      })
    }
    actions.push({
      kind: 'refute',
      ref: 'CR1',
      seq: 1,
      refuter: 'skeptic-1',
      verdict: 'confirmed',
    })
    actions.push({
      kind: 'resolve',
      ref: 'CR1',
      seq: 1,
      status: variant.finding,
      ...(variant.finding === 'waived' ? { decisionRef: 'latest' } : {}),
      ...(variant.finding === 'fixed' || variant.finding === 'pre-existing'
        ? { evidence: 'src/x.ts:7' }
        : {}),
    })
    if (variant.finding === 'fixed') {
      actions.push({
        kind: 'review_start',
        taskId: variant.taskId,
        headSha: variant.headSha,
        diffHash: variant.diffHash,
        reviewer: 'reviewer-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 12,
      })
    }
  }
  const round = variant.finding === 'fixed' ? 2 : 1
  actions.push({
    kind: 'coverage',
    ref: 'CR1',
    lens: 'correctness',
    result: 'clean',
    filesExamined: 'src/x.ts',
    evidence: 'read and reasoned',
  })
  if (variant.verify) {
    for (const command of variant.commands) {
      const name = modelNormalizeCommand(command).split(' ').at(-1) ?? 'check'
      actions.push({ kind: 'check', ref: 'CR1', name, command, exitCode: 0 })
    }
  } else {
    actions.push({ kind: 'check', ref: 'CR1', name: 'lint', command: 'pnpm lint', exitCode: 0 })
  }
  if (variant.restore) actions.push({ kind: 'restore' })
  actions.push({
    kind: 'close',
    ref: 'CR1',
    headSha: variant.headSha,
    diffHash: variant.diffHash,
    summary: `verified in round ${round}`,
  })
  if (variant.outcome === 'done') {
    actions.push({
      kind: 'update',
      taskId: variant.taskId,
      status: 'done',
      headSha: variant.headSha,
      diffHash: variant.diffHash,
    })
  } else if (variant.outcome === 'cancelled') {
    actions.push({ kind: 'update', taskId: variant.taskId, status: 'cancelled' })
  } else {
    actions.push({ kind: 'archive', taskId: variant.taskId, force: true })
  }
  actions.push({ kind: 'restore' })
  return actions
}

describe('generated lifecycle integrity model (F5-F7)', () => {
  it('replays generated create/drill/update/review/close/cancel/archive/restore histories against an independent model', async () => {
    const seed = 20261222
    const pathValue = '0'
    await assertGeneratedProperty(
      fc.array(lifecycleActionArb(), { minLength: 8, maxLength: 18 }),
      async (actions) => {
        await replayLifecycle(actions, { seed, path: pathValue, label: 'random lifecycle' })
      },
      { name: 'random lifecycle', seed, path: pathValue, numRuns: 20 },
    )
  })

  it('replays generated completion histories with preserved IDs, evidence and normalized round trips', async () => {
    const seed = 20261223
    const pathValue = '1'
    const variantArb = fc.record({
      taskId: fc.constantFrom('T0', 'T2', 'alpha'),
      commands: fc.constantFrom(
        ['pnpm lint', 'pnpm typecheck', 'pnpm test'] as string[],
        ['pnpm lint', 'pnpm test'] as string[],
        ['pnpm test'] as string[],
      ),
      verify: fc.constant(true),
      finding: fc.constantFrom(
        'none' as const,
        'fixed' as const,
        'waived' as const,
        'rejected' as const,
        'pre-existing' as const,
      ),
      outcome: fc.constantFrom('done' as const, 'cancelled' as const, 'archive' as const),
      restore: fc.constant(true),
      headSha: fc.constantFrom('head-1', 'head-2'),
      diffHash: fc.constantFrom('diff-1', 'diff-2'),
    })
    await assertGeneratedProperty(
      variantArb,
      async (variant) => {
        const actions = generatedCompletionHistory(variant)
        await replayLifecycle(actions, { seed, path: pathValue, label: 'completion history' })
      },
      { name: 'completion history', seed, path: pathValue, numRuns: 18 },
    )
  })

  it('detects a perturbed expected snapshot in a deterministic scratch copy with seed and path', () => {
    const model = newModel()
    applyModelAction(model, {
      kind: 'create',
      id: 'T0',
      title: 'scratch task',
      spec: LIFECYCLE_SPECS[0],
      status: 'todo',
    })
    applyModelAction(model, {
      kind: 'drill',
      taskId: 'T0',
      goal: 'scratch drill',
      commands: ['pnpm test'],
    })
    const expected = modelSnapshot(model)
    const scratchCopy = structuredClone(expected) as {
      tasks: { status: string }[]
      drills: { commands: string[] }[]
    }
    const firstTask = scratchCopy.tasks[0]
    const firstDrill = scratchCopy.drills[0]
    expect(firstTask).toBeDefined()
    expect(firstDrill).toBeDefined()
    if (firstTask === undefined || firstDrill === undefined) return
    firstTask.status = 'done'
    firstDrill.commands = ['pnpm lint']
    expect(() =>
      assertSnapshotMatches(expected, scratchCopy as unknown as Record<string, unknown>, {
        seed: 99123,
        path: '0:1/scratch',
        label: 'perturbed scratch copy',
      }),
    ).toThrow(/seed=99123, path=0:1\/scratch/)
  })
})

describe('F5-F7 deterministic model replay', () => {
  it('replays F5 archived IDs, new-cycle review isolation and restore against the model', async () => {
    const actions: ModelAction[] = [
      { kind: 'create', id: 'T0', title: 'f5 reviewed', spec: LIFECYCLE_SPECS[0], status: 'todo' },
      { kind: 'drill', taskId: 'T0', goal: 'f5 drill', commands: ['pnpm test'] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      {
        kind: 'review_start',
        taskId: 'T0',
        headSha: 'head-1',
        diffHash: 'diff-1',
        reviewer: 'reviewer-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 5,
      },
      {
        kind: 'coverage',
        ref: 'CR1',
        lens: 'correctness',
        result: 'clean',
        filesExamined: 'src/x.ts',
        evidence: 'read',
      },
      { kind: 'check', ref: 'CR1', name: 'test', command: 'pnpm test', exitCode: 0 },
      { kind: 'close', ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'update', taskId: 'T0', status: 'done', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'archive', taskId: 'T0', force: true },
      { kind: 'create', title: 'f5 successor', spec: LIFECYCLE_SPECS[0], status: 'todo' },
      { kind: 'update', taskId: 'T1', status: 'in-progress' },
      { kind: 'drill', taskId: 'T1', goal: 'f5 successor drill', commands: ['pnpm test'] },
      { kind: 'update', taskId: 'T1', status: 'in-progress' },
      {
        kind: 'review_start',
        taskId: 'T1',
        headSha: 'head-1',
        diffHash: 'diff-1',
        reviewer: 'reviewer-2',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 5,
      },
      { kind: 'restore' },
      {
        kind: 'coverage',
        ref: 'CR2',
        lens: 'correctness',
        result: 'clean',
        filesExamined: 'src/x.ts',
        evidence: 'read',
      },
      { kind: 'check', ref: 'CR2', name: 'test', command: 'pnpm test', exitCode: 0 },
      { kind: 'close', ref: 'CR2', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'update', taskId: 'T1', status: 'done', headSha: 'head-1', diffHash: 'diff-1' },
    ]
    await replayLifecycle(actions, { seed: 20261225, path: '0:f5', label: 'F5 replay' })
  })

  it('replays F6 independent project histories refusing merge and preserving both stores', async () => {
    await harness.ok('fact_add', {
      kind: 'gotcha',
      title: 'android store fact',
      body: 'evidence from store A',
    })
    const other = await createTestHarness()
    try {
      await other.ok('fact_add', {
        kind: 'gotcha',
        title: 'ios store fact',
        body: 'evidence from store B',
      })
      const before = (await harness.ok('harness_export')) as ReturnType<typeof exportHarness>
      const otherDump = (await other.ok('harness_export')) as ReturnType<typeof exportHarness>
      const error = await harness.err('harness_import', { data: otherDump, mode: 'merge' })
      expect(error).toContain('cannot merge unrelated project histories')
      expect(error).toContain('no changes were written')
      const after = (await harness.ok('harness_export')) as ReturnType<typeof exportHarness>
      assertSnapshotMatches(normalizedDump(before), normalizedDump(after), {
        seed: 20261226,
        path: '0:f6',
        label: 'F6 merge refusal preserves target',
      })
      expect(normalizedDump(before).facts).toHaveLength(1)
      expect(normalizedDump(otherDump).facts).toHaveLength(1)
    } finally {
      await other.dispose()
    }
  })

  it('replays F7 fixed findings needing a later round, stale checks and reopened approvals', async () => {
    const actions: ModelAction[] = [
      { kind: 'create', id: 'T0', title: 'f7 review', spec: LIFECYCLE_SPECS[0], status: 'todo' },
      { kind: 'drill', taskId: 'T0', goal: 'f7 drill', commands: ['pnpm lint', 'pnpm test'] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      {
        kind: 'review_start',
        taskId: 'T0',
        headSha: 'head-1',
        diffHash: 'diff-1',
        reviewer: 'reviewer-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 10,
      },
      {
        kind: 'finding',
        ref: 'CR1',
        lens: 'correctness',
        title: 'f7 finding',
        file: 'src/x.ts',
        line: 1,
        claim: 'claim',
        failureMode: 'failure',
        evidence: 'src/x.ts:1',
      },
      { kind: 'refute', ref: 'CR1', seq: 1, refuter: 'skeptic-1', verdict: 'confirmed' },
      { kind: 'resolve', ref: 'CR1', seq: 1, status: 'fixed', evidence: 'src/x.ts:1' },
      {
        kind: 'coverage',
        ref: 'CR1',
        lens: 'correctness',
        result: 'clean',
        filesExamined: 'src/x.ts',
        evidence: 'read',
      },
      { kind: 'check', ref: 'CR1', name: 'lint', command: 'pnpm lint', exitCode: 0 },
      { kind: 'check', ref: 'CR1', name: 'test', command: 'pnpm test', exitCode: 0 },
      {
        kind: 'review_start',
        taskId: 'T0',
        headSha: 'head-2',
        diffHash: 'diff-2',
        reviewer: 'reviewer-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 10,
      },
      { kind: 'close', ref: 'CR1', headSha: 'head-2', diffHash: 'diff-2' },
      {
        kind: 'coverage',
        ref: 'CR1',
        lens: 'correctness',
        result: 'clean',
        filesExamined: 'src/x.ts',
        evidence: 're-read',
      },
      { kind: 'check', ref: 'CR1', name: 'lint', command: 'pnpm lint', exitCode: 0 },
      { kind: 'check', ref: 'CR1', name: 'test', command: 'pnpm test', exitCode: 0 },
      { kind: 'close', ref: 'CR1', headSha: 'head-2', diffHash: 'diff-2' },
      { kind: 'update', taskId: 'T0', status: 'done', headSha: 'head-2', diffHash: 'diff-2' },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      { kind: 'update', taskId: 'T0', status: 'done', headSha: 'head-2', diffHash: 'diff-2' },
      { kind: 'restore' },
    ]
    await replayLifecycle(actions, { seed: 20261227, path: '0:f7', label: 'F7 replay' })
  })
})

describe('spec-edit regression replay', () => {
  it('allows spec-only edits on in-progress tasks and requires a fresh drill before going in-progress again', async () => {
    const actions: ModelAction[] = [
      {
        kind: 'create',
        id: 'T0',
        title: 'spec edit task',
        spec: LIFECYCLE_SPECS[0],
        status: 'todo',
      },
      { kind: 'drill', taskId: 'T0', goal: 'initial drill', commands: ['pnpm test'] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      { kind: 'update', taskId: 'T0', spec: LIFECYCLE_SPECS[1] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      { kind: 'drill', taskId: 'T0', goal: 're-drill for changed spec', commands: ['pnpm test'] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      {
        kind: 'review_start',
        taskId: 'T0',
        headSha: 'head-1',
        diffHash: 'diff-1',
        reviewer: 'reviewer-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 8,
      },
      {
        kind: 'coverage',
        ref: 'CR1',
        lens: 'correctness',
        result: 'clean',
        filesExamined: 'src/x.ts',
        evidence: 'read changed spec',
      },
      { kind: 'check', ref: 'CR1', name: 'test', command: 'pnpm test', exitCode: 0 },
      { kind: 'close', ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'update', taskId: 'T0', status: 'done', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'restore' },
    ]
    await replayLifecycle(actions, {
      seed: 20261228,
      path: '0:spec-in-progress',
      label: 'spec-only edit on in-progress',
    })
  })

  it('rejects spec-only edits on done tasks while preserving explicit reopen flows', async () => {
    const actions: ModelAction[] = [
      {
        kind: 'create',
        id: 'T0',
        title: 'done spec edit task',
        spec: LIFECYCLE_SPECS[0],
        status: 'todo',
      },
      { kind: 'drill', taskId: 'T0', goal: 'initial drill', commands: ['pnpm test'] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      {
        kind: 'review_start',
        taskId: 'T0',
        headSha: 'head-1',
        diffHash: 'diff-1',
        reviewer: 'reviewer-1',
        freshContext: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 8,
      },
      {
        kind: 'coverage',
        ref: 'CR1',
        lens: 'correctness',
        result: 'clean',
        filesExamined: 'src/x.ts',
        evidence: 'read',
      },
      { kind: 'check', ref: 'CR1', name: 'test', command: 'pnpm test', exitCode: 0 },
      { kind: 'close', ref: 'CR1', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'update', taskId: 'T0', status: 'done', headSha: 'head-1', diffHash: 'diff-1' },
      { kind: 'update', taskId: 'T0', spec: LIFECYCLE_SPECS[1] },
      {
        kind: 'update',
        taskId: 'T0',
        status: 'done',
        spec: LIFECYCLE_SPECS[1],
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      { kind: 'update', taskId: 'T0', status: 'todo', spec: LIFECYCLE_SPECS[1] },
      { kind: 'drill', taskId: 'T0', goal: 'drill after reopen', commands: ['pnpm test'] },
      { kind: 'update', taskId: 'T0', status: 'in-progress' },
      { kind: 'restore' },
    ]
    await replayLifecycle(actions, {
      seed: 20261229,
      path: '0:spec-done',
      label: 'spec-only edit on done',
    })
  })
})

describe('v5 migration and import under the integrity model', () => {
  it('migrates a seeded v5 store, adds check freshness columns and round-trips normalized history', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-v5-model-'))
    const sourcePath = path.join(dir, 'source.db')
    const restoredPath = path.join(dir, 'restored.db')
    const at = '2026-12-01T00:00:00.000Z'
    const { DatabaseSync } = await import('node:sqlite')
    const legacy = new DatabaseSync(sourcePath)
    try {
      legacy.exec(
        'CREATE TABLE schema_migrations (id INTEGER PRIMARY KEY, applied_at TEXT NOT NULL)',
      )
      const insertMigration = legacy.prepare(
        'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
      )
      for (const migration of MIGRATIONS.filter((entry) => entry.id <= 5)) {
        for (const statement of migration.statements) legacy.exec(statement)
        insertMigration.run(migration.id, at)
      }
      legacy
        .prepare(
          `INSERT INTO tasks (id, title, status, spec, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('T0', 'v5 task', 'in-progress', 'AC: v5 seed history', at, at)
      legacy
        .prepare(
          `INSERT INTO tasks (id, title, status, spec, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('T1', 'v5 legacy task', 'in-progress', 'AC: legacy v5 task', at, at)
      legacy
        .prepare(
          `INSERT INTO readiness_checks
            (task_id, revision, goal, acceptance, serves, out_of_scope, commands, spec_hash, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'T0',
          1,
          'v5 drill',
          'AC: v5 seed history',
          '["T1"]',
          '["none"]',
          '["pnpm test"]',
          'a'.repeat(64),
          at,
        )
      legacy
        .prepare(
          `INSERT INTO reviews (ref, task_id, round, phase, risk, head_sha, changed_paths, oracle, reviewer, fresh_context, summary, verdict, created_at, updated_at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'CR1',
          'T0',
          1,
          'verified',
          'low',
          'head-v5',
          '["src/x.ts"]',
          'AC: v5 seed history',
          'legacy-reviewer',
          1,
          'legacy verified',
          'verified',
          at,
          at,
          at,
        )
      legacy
        .prepare(
          `INSERT INTO review_findings
            (review_ref, round, seq, fingerprint, lens, severity, status, title, file, line, claim, failure_mode, evidence, introduced_by_diff, confidence, created_at, updated_at, closed_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          'CR1',
          1,
          1,
          'fp-v5',
          'correctness',
          'minor',
          'refuted',
          'legacy finding',
          'src/x.ts',
          3,
          'claim',
          'failure',
          'evidence',
          1,
          0,
          at,
          at,
          at,
        )
      legacy
        .prepare(
          `INSERT INTO review_refutations
            (review_ref, finding_id, round, refuter, verdict, reasoning, kill_strategy, evidence, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('CR1', 1, 1, 'v5-skeptic', 'refuted', 'guarded', 'checked upstream', 'src/x.ts:3', at)
      legacy
        .prepare(
          `INSERT INTO review_checks (review_ref, round, name, command, exit_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run('CR1', 1, 'test', 'pnpm test', 0, at)
      legacy
        .prepare(
          `INSERT INTO review_coverage (review_ref, round, lens, files_examined, result, evidence, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run('CR1', 1, 'correctness', 'src/x.ts', 'clean', 'read path', at, at)
      legacy
        .prepare('INSERT INTO facts (ref, kind, title, body, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('F1', 'note', 'v5 fact', 'preserved body', at)
      legacy
        .prepare('INSERT INTO decisions (ref, title, body, created_at) VALUES (?, ?, ?, ?)')
        .run('D1', 'v5 decision', 'preserved rule', at)
    } finally {
      legacy.close()
    }
    let dump: ReturnType<typeof exportHarness>
    try {
      const upgraded = openDatabase(sourcePath)
      try {
        expect(currentSchemaVersion()).toBe(MIGRATIONS.length)
        const columns = (
          upgraded.prepare('PRAGMA table_info(review_checks)').all() as unknown as {
            name: string
          }[]
        ).map((row) => row.name)
        expect(columns).toEqual(expect.arrayContaining(['head_sha', 'diff_hash']))
        const store = createHarnessStore(upgraded, {
          reviewGate: 'enforce',
          readinessGate: 'enforce',
        })
        const detail = store.reviews.detail('CR1')
        expect(detail.task.historical).toBe(false)
        expect(detail.checks[0]).toMatchObject({
          command: 'pnpm test',
          headSha: null,
          diffHash: null,
        })
        expect(detail.gate.blockers[0]?.code).toBe('review-stale')
        dump = exportHarness(upgraded)
        expect(dump.schemaVersion).toBe(MIGRATIONS.length)
        expect(dump.review_checks[0]).toMatchObject({ head_sha: null, diff_hash: null })
      } finally {
        closeDatabase(upgraded)
      }
      const target = openDatabase(restoredPath)
      try {
        importHarness(target, dump, 'replace')
        const restored = exportHarness(target)
        assertSnapshotMatches(normalizedDump(dump), normalizedDump(restored), {
          seed: 20261224,
          path: '0:v5',
          label: 'v5 normalized round trip',
        })
        expect(restored.facts[0]?.body).toBe('preserved body')
        expect(restored.decisions[0]?.body).toBe('preserved rule')
        const store = createHarnessStore(target, {
          reviewGate: 'enforce',
          readinessGate: 'enforce',
        })
        expect(store.reviews.detail('CR1').checks[0]?.command).toBe('pnpm test')
        expect(store.tasks.create({ title: 'after v5 restore' }).id).toBe('T2')
      } finally {
        closeDatabase(target)
      }
    } finally {
      await rm(dir, { recursive: true, force: true })
    }
  })
})

describe('plan ordering properties', () => {
  const ids = ['a', 'b', 'c', 'd', 'e', 'f'] as const
  const actions = fc.array(
    fc.record({
      kind: fc.constantFrom('put', 'put', 'delete'),
      id: fc.constantFrom(...ids),
      after: fc.option(fc.constantFrom(...ids), { nil: undefined }),
      title: fc.constantFrom('Alpha', 'Beta', 'Gamma'),
    }),
    { maxLength: 25 },
  )

  it('keeps positions unique, strictly ordered, append-at-end, insert-after-anchor and update-in-place', async () => {
    await fc.assert(
      fc.asyncProperty(actions, async (steps) => {
        for (const section of harness.store.plan.list()) {
          harness.store.plan.delete(section.id)
        }
        for (const step of steps) {
          const before = harness.store.plan.list()
          const existing = before.find((section) => section.id === step.id)
          if (step.kind === 'delete') {
            if (before.some((section) => section.id === step.id)) {
              harness.store.plan.delete(step.id)
            }
            continue
          }
          if (
            existing === undefined &&
            step.after !== undefined &&
            (step.after === step.id || !before.some((section) => section.id === step.after))
          ) {
            continue
          }
          if (existing !== undefined) {
            const previous = harness.store.plan.get(step.id).position
            const updated = harness.store.plan.put({
              id: step.id,
              title: step.title,
              content: 'content',
              after: step.after,
            })
            expect(updated.position).toBe(previous)
            continue
          }
          const created = harness.store.plan.put({
            id: step.id,
            title: step.title,
            content: 'content',
            ...(step.after === undefined ? {} : { after: step.after }),
          })
          expect(created.id).toBe(step.id)
          const after = harness.store.plan.list()
          const order = after.map((section) => section.id)
          expect(order[order.indexOf(step.id)]).toBe(step.id)
          if (step.after === undefined) {
            expect(order.at(-1)).toBe(step.id)
          } else {
            expect(order[order.indexOf(step.after) + 1]).toBe(step.id)
          }
          const positions = after.map((section) => harness.store.plan.get(section.id).position)
          expect(new Set(positions).size).toBe(positions.length)
          for (let index = 1; index < positions.length; index += 1) {
            expect(positions[index] ?? 0).toBeGreaterThan(positions[index - 1] ?? 0)
          }
        }
      }),
      { numRuns: 30 },
    )
  })
})
