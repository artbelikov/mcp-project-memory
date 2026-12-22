import { createHash } from 'node:crypto'
import type { GateMode } from '../config.js'
import type { HarnessErrorCode } from '../errors.js'

export const REVIEW_PHASES = [
  'hunting',
  'refuting',
  'fixing',
  'verified',
  'waived',
  'escalated',
  'abandoned',
] as const
export type ReviewPhase = (typeof REVIEW_PHASES)[number]

export const REVIEW_RISKS = ['trivial', 'low', 'medium', 'high', 'critical', 'exempt'] as const
export type ReviewRisk = (typeof REVIEW_RISKS)[number]

export const REVIEW_LENSES = [
  'correctness',
  'security',
  'data',
  'tests',
  'conventions',
  'blast-radius',
  'over-engineering',
  'spec',
] as const
export type ReviewLens = (typeof REVIEW_LENSES)[number]

export const FINDING_SEVERITIES = ['blocker', 'major', 'minor', 'nit'] as const
export type FindingSeverity = (typeof FINDING_SEVERITIES)[number]

export const FINDING_STATUSES = [
  'candidate',
  'confirmed',
  'refuted',
  'plausible',
  'fixed',
  'waived',
  'rejected',
  'duplicate',
  'pre-existing',
] as const
export type FindingStatus = (typeof FINDING_STATUSES)[number]

export const REFUTATION_VERDICTS = ['confirmed', 'refuted', 'plausible'] as const
export type RefutationVerdict = (typeof REFUTATION_VERDICTS)[number]

export const COVERAGE_RESULTS = ['clean', 'findings'] as const
export type CoverageResult = (typeof COVERAGE_RESULTS)[number]

export const REVIEW_VERDICTS = ['verified', 'verified-with-waivers', 'exempt', 'escalated'] as const
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number]

export const RESOLUTION_STATUSES = [
  'fixed',
  'waived',
  'rejected',
  'duplicate',
  'pre-existing',
] as const
export type ResolutionStatus = (typeof RESOLUTION_STATUSES)[number]

export const MAX_REVIEW_ROUNDS = 3
export const STALE_REVIEW_DAYS = 7

export type Review = {
  ref: string
  taskId: string
  cycle: number
  round: number
  phase: ReviewPhase
  risk: ReviewRisk
  baseRef: string | null
  baseSha: string | null
  headSha: string | null
  diffHash: string | null
  changedPaths: string[]
  oracle: string
  reviewer: string | null
  reviewers: string[]
  freshContext: boolean
  summary: string | null
  verdict: ReviewVerdict | null
  decisionRef: string | null
  taskSpecHash: string | null
  taskSpecSnapshot: string | null
  criteriaHash: string | null
  requirementsHash: string | null
  readinessRevision: number | null
  linesChanged: number | null
  riskJustification: string | null
  legacy: boolean
  verificationOnly: boolean
  revokedAt: string | null
  revokedReason: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export type ReviewFinding = {
  id: number
  reviewRef: string
  round: number
  seq: number
  fingerprint: string
  classKey: string | null
  lens: ReviewLens
  severity: FindingSeverity
  status: FindingStatus
  title: string
  file: string
  line: number
  claim: string
  failureMode: string
  evidence: string
  introducedByDiff: boolean
  confidence: number
  refuter: string | null
  rebuttal: string | null
  votesFor: number
  votesAgainst: number
  oneFactThatWouldOverturn: string | null
  classScan: string | null
  resolution: string | null
  decisionRef: string | null
  fixedRound: number | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export type ReviewRefutation = {
  id: number
  reviewRef: string
  findingId: number
  round: number
  refuter: string
  verdict: RefutationVerdict
  reasoning: string
  killStrategy: string
  evidence: string
  severity: FindingSeverity | null
  oneFactThatWouldOverturn: string | null
  repro: string | null
  createdAt: string
}

export type ReviewCheck = {
  id: number
  reviewRef: string
  round: number
  name: string
  command: string
  exitCode: number
  outputDigest: string | null
  outputExcerpt: string | null
  headSha: string | null
  diffHash: string | null
  createdAt: string
}

export type ReviewCoverage = {
  id: number
  reviewRef: string
  round: number
  lens: ReviewLens
  filesExamined: string
  result: CoverageResult
  evidence: string
  createdAt: string
  updatedAt: string
}

export type ReviewFindingDetail = ReviewFinding & {
  ref: string
  refutations: ReviewRefutation[]
}

export type ReviewGateBlocker = {
  code: HarnessErrorCode
  message: string
}

export type ReviewTaskSummary = {
  id: string
  title: string | null
  status: string | null
  archivedAt: string | null
  kind: 'active' | 'archived' | 'historical'
  historical: boolean
  archived: boolean
  tombstone: boolean
  tombstoneSource: string | null
  tombstoneCreatedAt: string | null
}

export type ReviewAssessment = {
  review: Review | null
  task: ReviewTaskSummary | null
  blockers: ReviewGateBlocker[]
}

export type ReviewDetail = {
  review: Review
  task: ReviewTaskSummary
  findings: ReviewFindingDetail[]
  checks: ReviewCheck[]
  coverage: ReviewCoverage[]
  criteria: ReviewCriteriaAssessment
  requirements: RiskPolicy & { missing: string[] }
  reconciliation: ReviewEvidenceAssessment
  gate: { canComplete: boolean; blockers: ReviewGateBlocker[]; warnings: ReviewGateBlocker[] }
}

export type ReviewSummary = {
  ref: string
  taskId: string
  cycle: number
  round: number
  phase: ReviewPhase
  risk: ReviewRisk
  verdict: ReviewVerdict | null
  openFindings: number
  canComplete: boolean
}

export type ReviewOverview = {
  open: number
  verified: number
  escalated: number
  findingsOpen: number
  waivers: number
  doneWithoutReview: number
}

export type ReviewHealth = ReviewOverview & {
  staleReviews: number
  unrefutedFindings: number
  waiversWithoutDecision: number
  roundCapHits: number
  coverageGaps: number
  checkGaps: number
  missingChecks: number
  failedChecks: number
  staleChecks: number
  findingsCoverageGaps: number
  exceptionGaps: number
  readinessGaps: number
  evidenceMode: EvidenceGateMode
  samples: {
    staleReviews: string[]
    openFindings: string[]
    coverageGaps: string[]
    checkGaps: string[]
    findingsCoverageGaps: string[]
    exceptionGaps: string[]
  }
}

const HIGH_RISK_PATH =
  /(^|\/)(auth|authn|authz|security|crypto|secret|billing|payments?|migrations?|schema|infra|deploy|deployment|ci|\.github|docker)(\/|\.|$)/i
const HIGH_RISK_FILE =
  /^(Dockerfile|docker-compose[^/]*|package\.json|pnpm-lock\.yaml|package-lock\.json)$/i
const LOW_RISK_PATH = /\.(md|mdx|txt|rst)$/i

const SEVERITY_ORDER: Record<FindingSeverity, number> = {
  nit: 1,
  minor: 2,
  major: 3,
  blocker: 4,
}

const RISK_ORDER: Record<ReviewRisk, number> = {
  exempt: 0,
  trivial: 1,
  low: 2,
  medium: 3,
  high: 4,
  critical: 5,
}

export type RiskPolicy = {
  risk: ReviewRisk
  lenses: ReviewLens[]
  freshContextRequired: boolean
  reviewerCount: number
  checksRequired: boolean
  selfReviewSummary: boolean
  blockConfirmations: number
  requiresReadiness: boolean
  requiresDecisionForExempt: boolean
}

const RISK_POLICIES: Record<ReviewRisk, RiskPolicy> = {
  exempt: {
    risk: 'exempt',
    lenses: ['correctness', 'tests'],
    freshContextRequired: false,
    reviewerCount: 0,
    checksRequired: false,
    selfReviewSummary: false,
    blockConfirmations: 0,
    requiresReadiness: false,
    requiresDecisionForExempt: false,
  },
  trivial: {
    risk: 'trivial',
    lenses: [],
    freshContextRequired: false,
    reviewerCount: 1,
    checksRequired: true,
    selfReviewSummary: true,
    blockConfirmations: 1,
    requiresReadiness: false,
    requiresDecisionForExempt: false,
  },
  low: {
    risk: 'low',
    lenses: ['correctness'],
    freshContextRequired: false,
    reviewerCount: 1,
    checksRequired: true,
    selfReviewSummary: false,
    blockConfirmations: 1,
    requiresReadiness: false,
    requiresDecisionForExempt: false,
  },
  medium: {
    risk: 'medium',
    lenses: ['correctness', 'tests'],
    freshContextRequired: true,
    reviewerCount: 1,
    checksRequired: true,
    selfReviewSummary: false,
    blockConfirmations: 1,
    requiresReadiness: true,
    requiresDecisionForExempt: true,
  },
  high: {
    risk: 'high',
    lenses: ['correctness', 'tests', 'security'],
    freshContextRequired: true,
    reviewerCount: 1,
    checksRequired: true,
    selfReviewSummary: false,
    blockConfirmations: 2,
    requiresReadiness: true,
    requiresDecisionForExempt: true,
  },
  critical: {
    risk: 'critical',
    lenses: ['correctness', 'tests', 'security', 'data', 'blast-radius'],
    freshContextRequired: true,
    reviewerCount: 2,
    checksRequired: true,
    selfReviewSummary: false,
    blockConfirmations: 2,
    requiresReadiness: true,
    requiresDecisionForExempt: true,
  },
}

export function riskPolicy(risk: ReviewRisk): RiskPolicy {
  return RISK_POLICIES[risk]
}

export function hashReviewSpec(spec: string): string {
  return createHash('sha256').update(spec, 'utf8').digest('hex')
}

export function fingerprintOf(input: {
  lens: string
  file: string
  classKey?: string | null
  title: string
}): string {
  const material = [
    input.lens,
    input.file.toLowerCase(),
    input.classKey ?? '',
    input.title.toLowerCase(),
  ]
    .join('|')
    .replace(/\s+/g, ' ')
    .trim()
  return createHash('sha256').update(material).digest('hex').slice(0, 32)
}

export function requiredLenses(risk: ReviewRisk): ReviewLens[] {
  return [...riskPolicy(risk).lenses]
}

export function deriveRisk(paths: readonly string[], linesChanged: number): ReviewRisk {
  if (linesChanged > 2000) return 'critical'
  if (linesChanged > 800) return 'high'
  if (paths.length === 0) return 'medium'
  if (paths.some((path) => HIGH_RISK_PATH.test(path) || HIGH_RISK_FILE.test(path))) {
    return 'high'
  }
  if (paths.every((path) => LOW_RISK_PATH.test(path) || path.startsWith('docs/'))) return 'low'
  return 'medium'
}

export function riskRank(risk: ReviewRisk): number {
  return RISK_ORDER[risk]
}

export type RiskBaseline = {
  risk: ReviewRisk
  changedPaths: readonly string[]
  linesChanged: number | null
  riskJustification: string | null
}

export type RiskResolution =
  | {
      ok: true
      risk: ReviewRisk
      changedPaths: string[]
      linesChanged: number
      riskJustification: string | null
      lowered: boolean
    }
  | { ok: false; code: 'invalid'; message: string }

export function resolveReviewRisk(input: {
  requestedRisk?: ReviewRisk
  changedPaths?: readonly string[]
  linesChanged?: number
  baseline?: RiskBaseline | null
  justification?: string | null
  sameCycle: boolean
}): RiskResolution {
  const baseline = input.baseline ?? null
  const hasPaths = input.changedPaths !== undefined
  const hasLines = input.linesChanged !== undefined
  const changedPaths =
    input.changedPaths !== undefined ? [...input.changedPaths] : [...(baseline?.changedPaths ?? [])]
  const effectiveLines =
    input.linesChanged !== undefined ? input.linesChanged : (baseline?.linesChanged ?? null)
  const linesChanged = effectiveLines ?? 0
  if (!Number.isSafeInteger(linesChanged) || linesChanged < 0) {
    return { ok: false, code: 'invalid', message: 'linesChanged must be a non-negative integer' }
  }
  const scopeUnknown = changedPaths.length === 0 || effectiveLines === null
  const scopeFullySupplied = hasPaths && hasLines && changedPaths.length > 0
  const derived = deriveRisk(changedPaths, effectiveLines ?? 0)
  const floor: ReviewRisk = scopeUnknown ? 'medium' : 'trivial'
  const baselineFloor = input.sameCycle && baseline !== null ? baseline.risk : 'exempt'
  const requiredRisk = maxRisk(maxRisk(derived, floor), baselineFloor)
  const justification = input.justification?.trim() ?? null
  let risk: ReviewRisk
  let lowered = false
  if (input.requestedRisk === 'exempt') {
    if (baseline !== null && input.sameCycle && riskRank('exempt') < riskRank(baseline.risk)) {
      if (justification === null || justification.length === 0) {
        return {
          ok: false,
          code: 'invalid',
          message: `risk "exempt" is lower than the cycle risk "${baseline.risk}"; pass riskJustification explaining why the exemption is justified`,
        }
      }
      lowered = true
    }
    risk = 'exempt'
  } else if (input.requestedRisk !== undefined) {
    if (riskRank(input.requestedRisk) < riskRank(requiredRisk)) {
      if (!scopeFullySupplied) {
        return {
          ok: false,
          code: 'invalid',
          message: `risk "${input.requestedRisk}" cannot be lower than ${requiredRisk} while scope is unknown or inputs are omitted; supply changedPaths and linesChanged plus riskJustification (unknown scope stays at least medium)`,
        }
      }
      if (justification === null || justification.length === 0) {
        return {
          ok: false,
          code: 'invalid',
          message: `risk "${input.requestedRisk}" is lower than derived/required risk "${requiredRisk}"; pass riskJustification explaining why the lower tier is justified with fully supplied scope`,
        }
      }
      lowered = true
    }
    risk = input.requestedRisk
  } else {
    risk =
      input.requestedRisk === undefined && !hasPaths && !hasLines && baseline !== null
        ? baseline.risk
        : requiredRisk
    if (baseline !== null && input.sameCycle && riskRank(risk) < riskRank(baseline.risk)) {
      risk = baseline.risk
    }
  }
  return {
    ok: true,
    risk,
    changedPaths,
    linesChanged,
    riskJustification:
      justification ?? (input.sameCycle ? (baseline?.riskJustification ?? null) : null),
    lowered,
  }
}

function maxRisk(left: ReviewRisk, right: ReviewRisk): ReviewRisk {
  return riskRank(left) >= riskRank(right) ? left : right
}

export function isHighSeverity(severity: FindingSeverity): boolean {
  return severity === 'blocker' || severity === 'major'
}

export function maxSeverity(a: FindingSeverity, b: FindingSeverity): FindingSeverity {
  return SEVERITY_ORDER[a] >= SEVERITY_ORDER[b] ? a : b
}

export function requiredConfirmations(
  severity: FindingSeverity,
  risk: ReviewRisk = 'high',
): number {
  if (!isHighSeverity(severity)) return 1
  return riskPolicy(risk).blockConfirmations
}

export function isOpenPhase(phase: ReviewPhase): boolean {
  return phase === 'hunting' || phase === 'refuting' || phase === 'fixing'
}

export function isFinalPhase(phase: ReviewPhase): boolean {
  return (
    phase === 'verified' || phase === 'waived' || phase === 'escalated' || phase === 'abandoned'
  )
}

export function canRecordFindings(phase: ReviewPhase): boolean {
  return phase === 'hunting'
}

export function canRefuteFindings(phase: ReviewPhase): boolean {
  return phase === 'hunting' || phase === 'refuting'
}

export function canResolveFindings(phase: ReviewPhase): boolean {
  return phase === 'refuting' || phase === 'fixing'
}

export function canRecordReviewEvidence(phase: ReviewPhase): boolean {
  return !isFinalPhase(phase)
}

export function requiresDecisionForExempt(risk: ReviewRisk): boolean {
  return riskPolicy(risk).requiresDecisionForExempt
}

export function isOpenFindingStatus(status: FindingStatus): boolean {
  return status === 'candidate' || status === 'confirmed' || status === 'plausible'
}

export function isResolvableFindingStatus(status: FindingStatus): boolean {
  return status === 'confirmed' || status === 'plausible'
}

export function isRefutableFindingStatus(status: FindingStatus): boolean {
  return status === 'candidate' || status === 'confirmed' || status === 'plausible'
}

export type RefutationVote = {
  verdict: RefutationVerdict
  severity?: FindingSeverity | null
  refuter: string
  reasoning: string
  oneFactThatWouldOverturn?: string | null
}

export type RefutationOutcome = {
  severity: FindingSeverity
  status: FindingStatus
  refuter: string | null
  rebuttal: string | null
  votesFor: number
  votesAgainst: number
  oneFactThatWouldOverturn: string | null
  confidence: number
}

export function computeRefutationOutcome(
  finding: { severity: FindingSeverity; confidence: number },
  refutations: readonly RefutationVote[],
  risk: ReviewRisk = 'high',
): RefutationOutcome {
  if (refutations.length === 0) {
    return {
      severity: finding.severity,
      status: 'plausible',
      refuter: null,
      rebuttal: null,
      votesFor: 0,
      votesAgainst: 0,
      oneFactThatWouldOverturn: null,
      confidence: finding.confidence,
    }
  }
  const confirmed = refutations.filter((row) => row.verdict === 'confirmed').length
  const refuted = refutations.filter((row) => row.verdict === 'refuted').length
  const severity = refutations.reduce<FindingSeverity>(
    (max, row) => (row.severity == null ? max : maxSeverity(max, row.severity)),
    finding.severity,
  )
  const required = requiredConfirmations(severity, risk)
  let status: FindingStatus = 'plausible'
  if (confirmed > refuted && confirmed >= required) status = 'confirmed'
  else if (refuted > confirmed) status = 'refuted'
  else if (confirmed + refuted === 0) status = 'plausible'
  const latest = refutations.at(-1)
  const refuters = [...new Set(refutations.map((row) => row.refuter))]
  return {
    severity,
    status,
    refuter: refuters.join(', '),
    rebuttal: latest?.reasoning ?? null,
    votesFor: confirmed,
    votesAgainst: refuted,
    oneFactThatWouldOverturn: latest?.oneFactThatWouldOverturn ?? null,
    confidence: confirmed / refutations.length,
  }
}

export function reviewVerdictForFindings(
  findings: readonly { status: FindingStatus }[],
): ReviewVerdict {
  return findings.some((finding) => finding.status === 'waived')
    ? 'verified-with-waivers'
    : 'verified'
}

export type StartRequirementInput = {
  taskStatus: 'todo' | 'in-progress' | 'blocked' | 'done' | 'cancelled'
  risk: ReviewRisk
  oracle: string
  reviewer: string | null
  reviewers?: readonly string[]
  freshContext: boolean
  verificationOnly?: boolean
}

export type StartRequirementResult = { ok: true } | { ok: false; code: 'invalid'; message: string }

export function validateReviewStartRequirements(
  input: StartRequirementInput,
): StartRequirementResult {
  if (input.risk === 'exempt' && input.verificationOnly !== true) return { ok: true }
  if (input.taskStatus !== 'in-progress') {
    return {
      ok: false,
      code: 'invalid',
      message: `task must be in-progress before review_start; it is ${input.taskStatus}`,
    }
  }
  if (input.oracle.length === 0) {
    return {
      ok: false,
      code: 'invalid',
      message:
        'review_start requires an oracle: quote the task acceptance criteria in spec or pass oracle',
    }
  }
  if (input.reviewer === null) {
    return {
      ok: false,
      code: 'invalid',
      message: 'review_start requires a reviewer identity so the review can be audited',
    }
  }
  const policy = riskPolicy(input.risk)
  const requiredReviewers = Math.max(policy.reviewerCount, input.verificationOnly === true ? 1 : 0)
  const rawReviewers = [input.reviewer, ...(input.reviewers ?? [])]
    .map((value) => value?.trim() ?? '')
    .filter((value) => value.length > 0)
  const distinct = new Set(rawReviewers)
  if (
    requiredReviewers > 1 &&
    rawReviewers.length >= requiredReviewers &&
    distinct.size !== rawReviewers.length
  ) {
    return {
      ok: false,
      code: 'invalid',
      message: `risk "${input.risk}" requires ${requiredReviewers} distinct independent reviewers; duplicate reviewer identities do not corroborate`,
    }
  }
  if (distinct.size < requiredReviewers) {
    return {
      ok: false,
      code: 'invalid',
      message:
        requiredReviewers === 2
          ? `risk "${input.risk}" requires ${requiredReviewers} independent reviewers; pass distinct reviewer and reviewers identities`
          : 'review_start requires a reviewer identity so the review can be audited',
    }
  }
  if ((policy.freshContextRequired || input.verificationOnly === true) && !input.freshContext) {
    return {
      ok: false,
      code: 'invalid',
      message:
        input.verificationOnly === true
          ? 'the verification-only pass requires a fresh-context reviewer; pass freshContext: true'
          : `risk "${input.risk}" requires a fresh-context reviewer; pass freshContext: true`,
    }
  }
  return { ok: true }
}

export type ReviewStartTransitionInput = {
  existing: {
    ref: string
    phase: ReviewPhase
    round: number
    verificationOnly?: boolean
  } | null
  candidateCount: number
  unresolvedCount: number
  hasRoundActivity: boolean
  fixesInCurrentRound?: number
  maxRounds?: number
}

export type ReviewStartTransition =
  | { action: 'create-cycle' }
  | { action: 'update-current' }
  | { action: 'advance-round'; round: number; verificationOnly?: boolean }
  | { action: 'reject'; code: HarnessErrorCode; message: string }

export function planReviewStartTransition(
  input: ReviewStartTransitionInput,
): ReviewStartTransition {
  const existing = input.existing
  if (existing === null) return { action: 'create-cycle' }
  if (existing.phase === 'escalated') {
    return {
      action: 'reject',
      code: 'review-open',
      message: `${existing.ref} was escalated; record a decision and close it as exempt, or split the task`,
    }
  }
  if (existing.phase === 'abandoned') {
    return {
      action: 'reject',
      code: 'conflict',
      message: `${existing.ref} was abandoned with its task`,
    }
  }
  if ((existing.phase === 'hunting' || existing.phase === 'refuting') && input.candidateCount > 0) {
    return {
      action: 'reject',
      code: 'review-unrefuted',
      message: `${existing.ref} has ${input.candidateCount} unrefuted candidate(s); refute them before starting a new round`,
    }
  }
  if (input.unresolvedCount > 0) {
    return {
      action: 'reject',
      code: 'review-open',
      message: `${existing.ref} still has ${input.unresolvedCount} unresolved finding(s); fix, waive or reject them before a new round`,
    }
  }
  if (existing.phase === 'hunting' && !input.hasRoundActivity) {
    return { action: 'update-current' }
  }
  const round = existing.round + 1
  const maxRounds = input.maxRounds ?? MAX_REVIEW_ROUNDS
  if (existing.verificationOnly === true) {
    return {
      action: 'reject',
      code: 'review-round-cap',
      message: `${existing.ref} already used its single verification-only pass; any further finding or fix requires escalation or splitting the task, never another discovery pass`,
    }
  }
  if (round > maxRounds) {
    if (existing.round === maxRounds && (input.fixesInCurrentRound ?? 0) > 0) {
      return { action: 'advance-round', round, verificationOnly: true }
    }
    return {
      action: 'reject',
      code: 'review-round-cap',
      message: `${existing.ref} reached ${maxRounds} rounds; ${existing.round === maxRounds ? 'round 3 recorded no fixes, so no verification pass is available' : 'escalate with a decision or split the task instead of re-reviewing again'}`,
    }
  }
  return { action: 'advance-round', round }
}

export function nextCycleNumber(cycles: readonly number[]): number {
  return cycles.reduce((max, cycle) => Math.max(max, cycle), 0) + 1
}

export function samePathSet(left: readonly string[], right: readonly string[]): boolean {
  const a = [...new Set(left)].sort()
  const b = [...new Set(right)].sort()
  return a.length === b.length && a.every((value, index) => value === b[index])
}

export function reviewNeedsNewCycle(input: {
  existing: { legacy: boolean; phase: ReviewPhase } | null
  specChanged: boolean
  readinessChanged: boolean
  changedPathsChanged: boolean
}): {
  newCycle: boolean
  reason: 'no-active' | 'legacy' | 'scope-change' | 'paths-changed' | null
} {
  if (input.existing === null) return { newCycle: true, reason: 'no-active' }
  if (input.existing.legacy) return { newCycle: true, reason: 'legacy' }
  if (input.specChanged || input.readinessChanged) {
    return { newCycle: true, reason: 'scope-change' }
  }
  if (
    input.changedPathsChanged &&
    (input.existing.phase === 'verified' || input.existing.phase === 'waived')
  ) {
    return { newCycle: true, reason: 'paths-changed' }
  }
  return { newCycle: false, reason: null }
}

export function shouldRevokeOnTaskTransition(previousStatus: string, nextStatus: string): boolean {
  return previousStatus === 'done' && nextStatus !== 'done'
}

export function reviewSnapshotBlockers(input: {
  review: Review
  currentTaskId?: string
  currentSpec?: string
  currentCriteriaHash?: string | null
  currentRequirementsHash?: string | null
  currentReadinessRevision?: number | null
  requirementsStale?: boolean
  historicalTask?: boolean
}): ReviewGateBlocker[] {
  const review = input.review
  const blockers: ReviewGateBlocker[] = []
  const historicalBlocker = (): ReviewGateBlocker => ({
    code: 'review-stale',
    message: `${review.ref} belongs to historical task "${review.taskId}", which has no active or archived task row and remains only as tombstone history; this review is read-only and cannot authorize completion`,
  })
  if (review.legacy) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} is a legacy review without a task/spec/readiness snapshot and cannot authorize completion; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
    if (input.historicalTask) blockers.push(historicalBlocker())
    return blockers
  }
  if (review.revokedAt !== null) {
    const reason = review.revokedReason === null ? '' : `: ${review.revokedReason}`
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} was revoked${reason}; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
    if (input.historicalTask) blockers.push(historicalBlocker())
    return blockers
  }
  if (input.historicalTask) {
    blockers.push(historicalBlocker())
    return blockers
  }
  if (input.currentTaskId !== undefined && input.currentTaskId !== review.taskId) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} is bound to task "${review.taskId}", not "${input.currentTaskId}"; start a review for the current task`,
    })
  }
  if (review.taskSpecHash === null || review.taskSpecSnapshot === null) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} has no task spec snapshot; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
  } else if (hashReviewSpec(review.taskSpecSnapshot) !== review.taskSpecHash.toLowerCase()) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} task spec snapshot does not match its recorded hash; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
  } else if (input.currentSpec !== undefined) {
    const currentHash = hashReviewSpec(input.currentSpec)
    if (currentHash !== review.taskSpecHash.toLowerCase()) {
      blockers.push({
        code: 'review-stale',
        message: `${review.ref} was reviewed against task spec ${review.taskSpecHash.slice(0, 12)}, but the task spec changed to ${currentHash.slice(0, 12)}; start a new review cycle with review_start(taskId:"${review.taskId}")`,
      })
    }
  }
  if (
    input.currentCriteriaHash !== undefined &&
    (review.criteriaHash ?? '') !== (input.currentCriteriaHash ?? '')
  ) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} was bound to the task criteria at ${review.criteriaHash === null ? 'none' : review.criteriaHash.slice(0, 12)}, but the criteria changed to ${input.currentCriteriaHash === null || input.currentCriteriaHash === '' ? 'none' : input.currentCriteriaHash.slice(0, 12)}; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
  }
  if (
    input.currentRequirementsHash !== undefined &&
    review.requirementsHash !== null &&
    review.requirementsHash !== (input.currentRequirementsHash ?? null)
  ) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} was bound to cited requirement text that changed after the review snapshot; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
  } else if (review.requirementsHash === null && input.requirementsStale === true) {
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} was bound to cited requirement text that changed after the review snapshot; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
  }
  if (
    input.currentReadinessRevision !== undefined &&
    input.currentReadinessRevision !== review.readinessRevision
  ) {
    const from = review.readinessRevision === null ? 'none' : `revision ${review.readinessRevision}`
    const to =
      input.currentReadinessRevision === null
        ? 'none'
        : `revision ${input.currentReadinessRevision}`
    blockers.push({
      code: 'review-stale',
      message: `${review.ref} was bound to readiness ${from}, but the task now has readiness ${to}; start a new review cycle with review_start(taskId:"${review.taskId}")`,
    })
  }
  return blockers
}

export type EvidenceGateMode = GateMode

export function reconciliationMode(
  reviewGate: GateMode,
  readinessGate: GateMode,
): EvidenceGateMode {
  if (reviewGate === 'off' || readinessGate === 'off') return 'off'
  if (reviewGate === 'enforce' && readinessGate === 'enforce') return 'enforce'
  return 'warn'
}

export function normalizeCommand(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase()
}

export function commandsEqual(left: string, right: string): boolean {
  return normalizeCommand(left) === normalizeCommand(right)
}

export type ReviewCheckEvidence = {
  id: number
  round: number
  name: string
  command: string
  exitCode: number
  headSha: string | null
  diffHash: string | null
  createdAt: string
}

export type ReviewCoverageEvidence = {
  round: number
  lens: ReviewLens
  filesExamined: string
  result: CoverageResult
  evidence: string
}

export type ReviewFindingEvidence = {
  seq: number
  round: number
  lens: ReviewLens
  severity: FindingSeverity
  status: FindingStatus
  fixedRound: number | null
  decisionRef: string | null
  updatedAt: string
}

export type ReviewEvidenceInput = {
  mode: EvidenceGateMode
  review: Pick<
    Review,
    | 'ref'
    | 'taskId'
    | 'round'
    | 'risk'
    | 'phase'
    | 'verdict'
    | 'decisionRef'
    | 'headSha'
    | 'diffHash'
    | 'legacy'
    | 'revokedAt'
    | 'summary'
    | 'reviewer'
    | 'reviewers'
    | 'freshContext'
    | 'verificationOnly'
  >
  readiness: { revision: number; commands: readonly string[] } | null
  checks: readonly ReviewCheckEvidence[]
  coverage: readonly ReviewCoverageEvidence[]
  findings: readonly ReviewFindingEvidence[]
  decisionRefs?: ReadonlySet<string>
  reviewedHeadSha?: string | null
  reviewedDiffHash?: string | null
  requiresVerification?: boolean
}

export type PromisedCheckState = 'satisfied' | 'missing' | 'failed' | 'stale'

export type PromisedCheckStatus = {
  command: string
  normalizedCommand: string
  state: PromisedCheckState
  checkId: number | null
  checkName: string | null
  round: number | null
  headSha: string | null
  diffHash: string | null
  exitCode: number | null
  reason: string | null
}

export type ReviewEvidenceAssessment = {
  mode: EvidenceGateMode
  readinessRevision: number | null
  readinessGap?: 'missing' | 'stale' | null
  criteria?: ReviewCriteriaAssessment
  promised: PromisedCheckStatus[]
  missingChecks: string[]
  failedChecks: string[]
  staleChecks: string[]
  coverageFindingsGaps: string[]
  decisionGaps: string[]
  checkGaps: ReviewGateBlocker[]
  coverageGaps: ReviewGateBlocker[]
  blockers: ReviewGateBlocker[]
  warnings: ReviewGateBlocker[]
}

export function reviewRequiresVerification(
  review: Pick<Review, 'risk' | 'phase' | 'verdict' | 'legacy' | 'revokedAt'>,
): boolean {
  if (review.legacy || review.revokedAt !== null) return false
  if (review.risk === 'exempt') return false
  if (review.verdict === 'exempt') return false
  if (review.phase === 'waived' || review.phase === 'escalated' || review.phase === 'abandoned') {
    return false
  }
  return true
}

export function assessReviewEvidence(input: ReviewEvidenceInput): ReviewEvidenceAssessment {
  const { review, mode } = input
  const requiresVerification = input.requiresVerification ?? reviewRequiresVerification(review)
  const reviewedHead = input.reviewedHeadSha !== undefined ? input.reviewedHeadSha : review.headSha
  const reviewedDiff =
    input.reviewedDiffHash !== undefined ? input.reviewedDiffHash : review.diffHash
  const lastFixRound = input.findings.reduce<number | null>(
    (max, finding) =>
      finding.status === 'fixed' && finding.fixedRound !== null
        ? max === null
          ? finding.fixedRound
          : Math.max(max, finding.fixedRound)
        : max,
    null,
  )
  const normalizedPromised: { command: string; normalized: string }[] = []
  const promisedKeys = new Set<string>()
  for (const command of input.readiness?.commands ?? []) {
    const normalized = normalizeCommand(command)
    if (normalized.length === 0 || promisedKeys.has(normalized)) continue
    promisedKeys.add(normalized)
    normalizedPromised.push({ command, normalized })
  }
  const latestByCommand = new Map<string, ReviewCheckEvidence>()
  for (const check of [...input.checks].sort((left, right) => left.id - right.id)) {
    latestByCommand.set(normalizeCommand(check.command), check)
  }
  const staleReason = (check: ReviewCheckEvidence): string | null => {
    if (check.round !== review.round) {
      return `recorded in round ${check.round}, but the reviewed round is ${review.round}`
    }
    if (lastFixRound !== null && check.round <= lastFixRound) {
      return `recorded in round ${check.round}, before the last fix in round ${lastFixRound}`
    }
    if (reviewedHead !== null && (check.headSha === null || check.headSha !== reviewedHead)) {
      return check.headSha === null
        ? `recorded without a head, but the reviewed head is ${reviewedHead}`
        : `recorded for head ${check.headSha}, but the reviewed head is ${reviewedHead}`
    }
    if (reviewedDiff !== null && (check.diffHash === null || check.diffHash !== reviewedDiff)) {
      return check.diffHash === null
        ? `recorded without a diff, but the reviewed diff is ${reviewedDiff}`
        : `recorded for diff ${check.diffHash}, but the reviewed diff is ${reviewedDiff}`
    }
    return null
  }
  const promised: PromisedCheckStatus[] = normalizedPromised.map(({ command, normalized }) => {
    const check = latestByCommand.get(normalized) ?? null
    if (check === null) {
      return {
        command,
        normalizedCommand: normalized,
        state: 'missing',
        checkId: null,
        checkName: null,
        round: null,
        headSha: null,
        diffHash: null,
        exitCode: null,
        reason: `no review check recorded for promised command "${command}"`,
      }
    }
    const stale = staleReason(check)
    if (stale !== null) {
      return {
        command,
        normalizedCommand: normalized,
        state: 'stale',
        checkId: check.id,
        checkName: check.name,
        round: check.round,
        headSha: check.headSha,
        diffHash: check.diffHash,
        exitCode: check.exitCode,
        reason: `check "${check.name}" for promised command "${command}" is stale: ${stale}`,
      }
    }
    if (check.exitCode !== 0) {
      return {
        command,
        normalizedCommand: normalized,
        state: 'failed',
        checkId: check.id,
        checkName: check.name,
        round: check.round,
        headSha: check.headSha,
        diffHash: check.diffHash,
        exitCode: check.exitCode,
        reason: `check "${check.name}" for promised command "${command}" failed with exit code ${check.exitCode}`,
      }
    }
    return {
      command,
      normalizedCommand: normalized,
      state: 'satisfied',
      checkId: check.id,
      checkName: check.name,
      round: check.round,
      headSha: check.headSha,
      diffHash: check.diffHash,
      exitCode: check.exitCode,
      reason: null,
    }
  })
  const currentChecks = [...latestByCommand.values()].filter(
    (check) => check.round === review.round,
  )
  const currentFresh = currentChecks.filter((check) => staleReason(check) === null)
  const missingChecks = promised
    .filter((entry) => entry.state === 'missing')
    .map((entry) => entry.command)
  const failedChecks = promised
    .filter((entry) => entry.state === 'failed')
    .map((entry) => entry.command)
  const staleChecks = promised
    .filter((entry) => entry.state === 'stale')
    .map((entry) => entry.command)
  const checkGaps: ReviewGateBlocker[] = []
  if (requiresVerification) {
    const staleCurrent = currentChecks.filter((check) => staleReason(check) !== null)
    const failedCurrent = currentFresh.filter((check) => check.exitCode !== 0)
    if (currentChecks.length === 0) {
      checkGaps.push({
        code: 'review-checks',
        message: `${review.ref} has no checks in round ${review.round}; run the project gates and record them with review_check`,
      })
    } else if (currentFresh.length === 0) {
      checkGaps.push({
        code: 'review-checks',
        message: `${review.ref} has no fresh checks in round ${review.round}; stale checks: ${staleCurrent
          .map((check) => `${check.name} (${staleReason(check)})`)
          .join('; ')}`,
      })
    } else if (staleCurrent.length > 0) {
      checkGaps.push({
        code: 'review-checks',
        message: `${review.ref} has stale checks: ${staleCurrent
          .map((check) => `${check.name} (${staleReason(check)})`)
          .join('; ')}`,
      })
    }
    if (failedCurrent.length > 0) {
      checkGaps.push({
        code: 'review-checks',
        message: `${review.ref} has failing checks: ${failedCurrent
          .map((check) => `${check.name} (${check.command}, exit ${check.exitCode})`)
          .join(', ')}`,
      })
    }
    for (const check of staleCurrent) {
      if (!promisedKeys.has(normalizeCommand(check.command))) {
        staleChecks.push(check.command)
      }
    }
    for (const check of failedCurrent) {
      if (!promisedKeys.has(normalizeCommand(check.command))) {
        failedChecks.push(check.command)
      }
    }
    if (currentChecks.length === 0 && promised.length === 0)
      missingChecks.push(`round ${review.round}`)
  }
  const modePromiseGaps: ReviewGateBlocker[] = []
  if (requiresVerification) {
    const missingPromised = promised.filter((entry) => entry.state === 'missing')
    if (missingPromised.length > 0) {
      modePromiseGaps.push({
        code: 'review-checks',
        message: `${review.ref} is missing promised check(s) from readiness: ${missingPromised
          .map((entry) => entry.command)
          .join(', ')}`,
      })
    }
    const stalePromised = promised.filter((entry) => entry.state === 'stale')
    if (stalePromised.length > 0) {
      modePromiseGaps.push({
        code: 'review-checks',
        message: `${review.ref} has stale promised check(s): ${stalePromised
          .map((entry) => entry.reason ?? entry.command)
          .join('; ')}`,
      })
    }
  }
  const coverageGaps: ReviewGateBlocker[] = []
  if (requiresVerification) {
    const covered = new Set(
      input.coverage.filter((row) => row.round === review.round).map((row) => row.lens),
    )
    const missingLenses = requiredLenses(review.risk).filter((lens) => !covered.has(lens))
    if (missingLenses.length > 0) {
      coverageGaps.push({
        code: 'review-lens-missing',
        message: `${review.ref} round ${review.round} has no coverage for ${missingLenses.join(', ')} (required for risk "${review.risk}")`,
      })
    }
  }
  const coverageFindingsGaps: string[] = []
  const findingsByRoundLens = new Map<string, number>()
  for (const finding of input.findings) {
    const key = `${finding.round}:${finding.lens}`
    findingsByRoundLens.set(key, (findingsByRoundLens.get(key) ?? 0) + 1)
  }
  for (const row of input.coverage) {
    if (row.result !== 'findings') continue
    if ((findingsByRoundLens.get(`${row.round}:${row.lens}`) ?? 0) === 0) {
      coverageFindingsGaps.push(
        `${review.ref} coverage for lens "${row.lens}" in round ${row.round} claims findings but no recorded candidate or resolution evidence exists for that lens in that round`,
      )
    }
  }
  if (requiresVerification && coverageFindingsGaps.length > 0) {
    for (const message of coverageFindingsGaps) {
      coverageGaps.push({ code: 'review-lens-missing', message })
    }
  }
  const decisionGaps: string[] = []
  for (const finding of input.findings) {
    if (finding.status === 'waived') {
      if (finding.decisionRef === null) {
        decisionGaps.push(
          `${review.ref}#${finding.seq} is waived without a recorded decisionRef; record a decision and set decisionRef`,
        )
      } else if (input.decisionRefs !== undefined && !input.decisionRefs.has(finding.decisionRef)) {
        decisionGaps.push(
          `${review.ref}#${finding.seq} cites missing decision "${finding.decisionRef}"; restore the decision or resolve the waiver again`,
        )
      }
    }
    if (finding.status === 'rejected' && isHighSeverity(finding.severity)) {
      if (finding.decisionRef === null) {
        decisionGaps.push(
          `${review.ref}#${finding.seq} is a rejected ${finding.severity} finding without a recorded decisionRef`,
        )
      } else if (input.decisionRefs !== undefined && !input.decisionRefs.has(finding.decisionRef)) {
        decisionGaps.push(
          `${review.ref}#${finding.seq} cites missing decision "${finding.decisionRef}" for a rejected ${finding.severity} finding`,
        )
      }
    }
  }
  const isExempt = review.phase === 'waived' && review.verdict === 'exempt'
  const exemptNeedsDecision =
    isExempt &&
    (requiresDecisionForExempt(review.risk) ||
      (review.summary?.startsWith('Escalation waived by ') ?? false))
  if (isExempt) {
    const summaryRefs =
      review.summary === null
        ? []
        : [...review.summary.matchAll(/\bD\d+\b/g)].map((match) => match[0])
    let effectiveDecisionRef = review.decisionRef
    if (effectiveDecisionRef === null && review.legacy && exemptNeedsDecision) {
      effectiveDecisionRef = summaryRefs[0] ?? null
    }
    if (exemptNeedsDecision && effectiveDecisionRef === null) {
      decisionGaps.push(
        `${review.ref} was waived as exempt without a recorded decision; record a decision and close with decisionRef`,
      )
    } else if (
      effectiveDecisionRef !== null &&
      input.decisionRefs !== undefined &&
      !input.decisionRefs.has(effectiveDecisionRef)
    ) {
      decisionGaps.push(
        `${review.ref} cites missing decision "${effectiveDecisionRef}" for its exemption; restore the decision before relying on it`,
      )
    }
    if (effectiveDecisionRef !== null) {
      const hijack = summaryRefs.find((ref) => ref !== effectiveDecisionRef)
      if (hijack !== undefined) {
        decisionGaps.push(
          `${review.ref} summary cites decision "${hijack}" but its recorded decisionRef is "${effectiveDecisionRef}"; keep only the recorded decisionRef`,
        )
      }
    } else {
      const hijack = summaryRefs[0]
      if (hijack !== undefined) {
        decisionGaps.push(
          `${review.ref} summary cites decision "${hijack}" but no decisionRef is recorded; pass decisionRef instead of embedding a decision in summary`,
        )
      }
    }
  }
  const decisionBlockers: ReviewGateBlocker[] = decisionGaps.map((message) => ({
    code: 'review-open',
    message,
  }))
  const policyBlockers = reviewPolicyBlockers(review)
  const blockers: ReviewGateBlocker[] = [
    ...checkGaps,
    ...coverageGaps,
    ...decisionBlockers,
    ...policyBlockers,
    ...(requiresVerification && mode === 'enforce' ? modePromiseGaps : []),
  ]
  const warnings = requiresVerification && mode === 'warn' ? modePromiseGaps : []
  return {
    mode,
    readinessRevision: input.readiness?.revision ?? null,
    promised,
    missingChecks,
    failedChecks,
    staleChecks,
    coverageFindingsGaps,
    decisionGaps,
    checkGaps,
    coverageGaps,
    blockers,
    warnings,
  }
}

export function reviewPolicyBlockers(
  review: Pick<
    Review,
    | 'ref'
    | 'risk'
    | 'freshContext'
    | 'reviewer'
    | 'reviewers'
    | 'legacy'
    | 'revokedAt'
    | 'verificationOnly'
  >,
): ReviewGateBlocker[] {
  if (review.legacy || review.revokedAt !== null) return []
  const blockers: ReviewGateBlocker[] = []
  if (review.verificationOnly && !review.freshContext) {
    blockers.push({
      code: 'review-policy',
      message: `${review.ref} verification-only pass requires a fresh-context reviewer (freshContext:true)`,
    })
  }
  if (review.risk === 'exempt') return blockers
  const policy = riskPolicy(review.risk)
  if (policy.freshContextRequired && !review.freshContext) {
    blockers.push({
      code: 'review-policy',
      message: `${review.ref} risk "${review.risk}" requires a fresh-context reviewer (freshContext:true)`,
    })
  }
  const identities = new Set(
    [...(review.reviewers ?? []), review.reviewer ?? '']
      .map((value) => value.trim())
      .filter((value) => value.length > 0),
  )
  if (identities.size < policy.reviewerCount) {
    blockers.push({
      code: 'review-policy',
      message: `${review.ref} risk "${review.risk}" requires ${policy.reviewerCount} distinct independent reviewer identities; found ${identities.size}`,
    })
  }
  return blockers
}

export type CriterionVerificationRecord = {
  criterionRef: string
  round: number
  status: 'verified' | 'unverified'
  evidence: string
  decisionRef: string | null
}

export type ReviewCriterionItem = {
  criterionRef: string
  text: string
  required: boolean
  status: 'verified' | 'unverified' | 'missing' | 'exception'
  round: number | null
  evidence: string | null
  decisionRef: string | null
}

export type ReviewCriteriaAssessment = {
  structured: boolean
  required: string[]
  verified: string[]
  unverified: string[]
  exceptions: { criterionRef: string; decisionRef: string }[]
  items: ReviewCriterionItem[]
  blockers: ReviewGateBlocker[]
  warnings: ReviewGateBlocker[]
}

export function assessReviewCriteria(input: {
  review: Pick<Review, 'ref' | 'taskId' | 'round' | 'phase' | 'verdict' | 'legacy' | 'revokedAt'>
  mode: EvidenceGateMode
  taskCriteria: readonly { ref: string; text: string }[]
  activeCriteria?: readonly { ref: string; text: string }[]
  selectedCriteria: readonly string[] | null
  verifications: readonly CriterionVerificationRecord[]
  decisionRefs?: ReadonlySet<string>
}): ReviewCriteriaAssessment {
  const { review } = input
  const activeCriteria = input.activeCriteria ?? input.taskCriteria
  const structured = activeCriteria.length > 0 || (input.selectedCriteria?.length ?? 0) > 0
  if (!structured) {
    return {
      structured: false,
      required: [],
      verified: [],
      unverified: [],
      exceptions: [],
      items: [],
      blockers: [],
      warnings: [],
    }
  }
  const byRef = new Map(input.taskCriteria.map((row) => [row.ref, row.text] as const))
  const required =
    input.selectedCriteria !== null && input.selectedCriteria.length > 0
      ? [...input.selectedCriteria]
      : activeCriteria.map((row) => row.ref)
  const verificationByRef = new Map(
    input.verifications.map((row) => [row.criterionRef, row] as const),
  )
  const items: ReviewCriterionItem[] = []
  const verified: string[] = []
  const unverified: string[] = []
  const exceptions: { criterionRef: string; decisionRef: string }[] = []
  for (const ref of required) {
    const verification = verificationByRef.get(ref) ?? null
    const current = verification !== null && verification.round === review.round
    const text = byRef.get(ref) ?? ''
    if (current && verification.status === 'verified') {
      verified.push(ref)
      items.push({
        criterionRef: ref,
        text,
        required: true,
        status: 'verified',
        round: verification.round,
        evidence: verification.evidence,
        decisionRef: null,
      })
      continue
    }
    if (
      current &&
      verification.status === 'unverified' &&
      verification.decisionRef !== null &&
      (input.decisionRefs === undefined || input.decisionRefs.has(verification.decisionRef))
    ) {
      exceptions.push({ criterionRef: ref, decisionRef: verification.decisionRef })
      items.push({
        criterionRef: ref,
        text,
        required: true,
        status: 'exception',
        round: verification.round,
        evidence: verification.evidence,
        decisionRef: verification.decisionRef,
      })
      continue
    }
    unverified.push(ref)
    items.push({
      criterionRef: ref,
      text,
      required: true,
      status: current ? 'unverified' : 'missing',
      round: current ? verification.round : null,
      evidence: current ? verification.evidence : null,
      decisionRef: current ? verification.decisionRef : null,
    })
  }
  const blockers: ReviewGateBlocker[] = []
  const warnings: ReviewGateBlocker[] = []
  const skip =
    review.legacy ||
    review.revokedAt !== null ||
    review.verdict === 'exempt' ||
    review.phase === 'waived' ||
    review.phase === 'abandoned' ||
    review.phase === 'escalated'
  if (!skip && unverified.length > 0) {
    const gap: ReviewGateBlocker = {
      code: 'review-criteria',
      message: `${review.ref} round ${review.round} has unverified criterion/criteria: ${unverified.join(', ')}; record verification with review_verify_criteria or a recorded exception decision`,
    }
    if (input.mode === 'enforce') blockers.push(gap)
    else if (input.mode === 'warn') warnings.push(gap)
  }
  return {
    structured: true,
    required,
    verified,
    unverified,
    exceptions,
    items,
    blockers,
    warnings,
  }
}

export type ReviewGateInput = {
  taskId: string
  review: Review | null
  openFindings: readonly {
    seq: number
    severity: FindingSeverity
    status: FindingStatus
  }[]
  headSha?: string
  diffHash?: string
  requireHead: boolean
  currentTaskId?: string
  currentSpec?: string
  currentCriteriaHash?: string | null
  currentRequirementsHash?: string | null
  currentReadinessRevision?: number | null
  requirementsStale?: boolean
  historicalTask?: boolean
}

export function assessReviewGate(input: ReviewGateInput): ReviewGateBlocker[] {
  const review = input.review
  if (review === null) {
    return [
      {
        code: 'review-required',
        message: `task "${input.taskId}" cannot be marked done — no code review on record. Call review_start(taskId:"${input.taskId}"), run the brief, then review_close.`,
      },
    ]
  }
  const blockers = reviewSnapshotBlockers({
    review,
    currentTaskId: input.currentTaskId,
    currentSpec: input.currentSpec,
    currentCriteriaHash: input.currentCriteriaHash,
    currentRequirementsHash: input.currentRequirementsHash,
    currentReadinessRevision: input.currentReadinessRevision,
    requirementsStale: input.requirementsStale,
    historicalTask: input.historicalTask,
  })
  if (review.legacy || review.revokedAt !== null) return blockers
  if (review.phase === 'verified') {
    if (review.verdict !== 'verified' && review.verdict !== 'verified-with-waivers') {
      blockers.push({
        code: 'review-open',
        message: `${review.ref} is verified without a verified verdict`,
      })
    }
    if (review.headSha === null) {
      blockers.push({
        code: 'review-stale',
        message: `${review.ref} has no recorded reviewed head; close the review with headSha`,
      })
    } else if (input.headSha !== undefined && review.headSha !== input.headSha) {
      blockers.push({
        code: 'review-stale',
        message: `${review.ref} was verified at ${review.headSha}, but completion reports ${input.headSha}. Re-review the delta.`,
      })
    } else if (input.requireHead && input.headSha === undefined) {
      blockers.push({
        code: 'review-stale',
        message: `task "${input.taskId}" cannot be marked done without headSha; ${review.ref} was verified at ${review.headSha}`,
      })
    }
    if (review.diffHash !== null) {
      if (input.diffHash !== undefined && input.diffHash !== review.diffHash) {
        blockers.push({
          code: 'review-stale',
          message: `${review.ref} was verified with diff ${review.diffHash}, but completion reports ${input.diffHash}. Re-review the delta.`,
        })
      } else if (input.requireHead && input.diffHash === undefined) {
        blockers.push({
          code: 'review-stale',
          message: `task "${input.taskId}" cannot be marked done without diffHash; ${review.ref} was verified with ${review.diffHash}`,
        })
      }
    }
  } else if (review.phase === 'waived' && review.verdict === 'exempt') {
    void 0
  } else if (review.phase === 'escalated') {
    blockers.push({
      code: 'review-open',
      message: `${review.ref} is escalated${review.summary === null ? '' : `: ${review.summary}`}. Record a decision and close it as exempt, or split the task.`,
    })
  } else if (review.phase === 'abandoned') {
    blockers.push({
      code: 'review-open',
      message: `${review.ref} was abandoned with its task`,
    })
  } else {
    const sample =
      input.openFindings.length === 0
        ? ''
        : `: ${input.openFindings
            .slice(0, 5)
            .map(
              (finding) => `${review.ref}#${finding.seq} (${finding.severity}, ${finding.status})`,
            )
            .join(', ')}`
    blockers.push({
      code: 'review-open',
      message: `${review.ref} is in phase "${review.phase}" with ${input.openFindings.length} open finding(s)${sample}. Close the review first.`,
    })
  }
  return blockers
}
