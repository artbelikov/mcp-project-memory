import { describe, expect, it } from 'vitest'
import {
  assessReviewEvidence,
  assessReviewGate,
  canRecordFindings,
  canRecordReviewEvidence,
  canRefuteFindings,
  canResolveFindings,
  commandsEqual,
  computeRefutationOutcome,
  deriveRisk,
  type FindingSeverity,
  fingerprintOf,
  hashReviewSpec,
  isFinalPhase,
  isHighSeverity,
  isOpenPhase,
  maxSeverity,
  nextCycleNumber,
  normalizeCommand,
  planReviewStartTransition,
  REVIEW_RISKS,
  type RefutationVote,
  type Review,
  type ReviewPhase,
  type ReviewRisk,
  reconciliationMode,
  requiredConfirmations,
  requiredLenses,
  requiresDecisionForExempt,
  resolveReviewRisk,
  reviewNeedsNewCycle,
  reviewSnapshotBlockers,
  reviewVerdictForFindings,
  riskPolicy,
  shouldRevokeOnTaskTransition,
  validateReviewStartRequirements,
} from '../src/repositories/review-policy.js'

function review(overrides: Partial<Review> = {}): Review {
  const spec = 'AC: the behavior is observable'
  return {
    ref: 'CR1',
    taskId: 'T0',
    cycle: 1,
    round: 1,
    phase: 'verified',
    risk: 'low',
    baseRef: null,
    baseSha: null,
    headSha: 'head-1',
    diffHash: 'diff-1',
    changedPaths: ['src/x.ts'],
    oracle: spec,
    reviewer: 'finder-1',
    reviewers: ['finder-1'],
    freshContext: true,
    summary: null,
    verdict: 'verified',
    decisionRef: null,
    taskSpecHash: hashReviewSpec(spec),
    taskSpecSnapshot: spec,
    criteriaHash: null,
    requirementsHash: null,
    readinessRevision: 1,
    linesChanged: 10,
    riskJustification: null,
    legacy: false,
    verificationOnly: false,
    revokedAt: null,
    revokedReason: null,
    createdAt: '2026-12-22T00:00:00.000Z',
    updatedAt: '2026-12-22T00:00:00.000Z',
    closedAt: '2026-12-22T00:00:00.000Z',
    ...overrides,
  }
}

describe('review lens and risk policy', () => {
  it.each<{ risk: ReviewRisk; lenses: string[] }>([
    { risk: 'low', lenses: ['correctness'] },
    { risk: 'medium', lenses: ['correctness', 'tests'] },
    { risk: 'high', lenses: ['correctness', 'tests', 'security'] },
    { risk: 'exempt', lenses: ['correctness', 'tests'] },
  ])('requires $lenses lenses for $risk risk', ({ risk, lenses }) => {
    expect(requiredLenses(risk)).toEqual(lenses)
  })

  it.each<{
    label: string
    paths: string[]
    lines: number
    risk: ReviewRisk
  }>([
    { label: 'empty paths default to medium', paths: [], lines: 0, risk: 'medium' },
    { label: 'docs only is low', paths: ['docs/guide.md', 'README.txt'], lines: 10, risk: 'low' },
    { label: 'mixed source is medium', paths: ['src/x.ts'], lines: 10, risk: 'medium' },
    { label: '800 lines stays medium', paths: ['src/x.ts'], lines: 800, risk: 'medium' },
    { label: '801 lines is high', paths: ['src/x.ts'], lines: 801, risk: 'high' },
    { label: 'auth path is high', paths: ['src/auth/login.ts'], lines: 1, risk: 'high' },
    { label: 'migration path is high', paths: ['db/migrations/001.ts'], lines: 1, risk: 'high' },
    { label: 'Dockerfile is high', paths: ['Dockerfile'], lines: 1, risk: 'high' },
    { label: 'lockfile is high', paths: ['pnpm-lock.yaml'], lines: 1, risk: 'high' },
    {
      label: 'low path plus high path is high',
      paths: ['docs/guide.md', 'src/security.ts'],
      lines: 1,
      risk: 'high',
    },
  ])('derives $risk for $label', ({ paths, lines, risk }) => {
    expect(deriveRisk(paths, lines)).toBe(risk)
  })
})

describe('fingerprint, severity and votes', () => {
  it('normalizes whitespace and case into a stable 32-char fingerprint', () => {
    const a = fingerprintOf({
      lens: 'correctness',
      file: 'SRC/X.ts',
      title: 'Same  Bug ',
    })
    const b = fingerprintOf({
      lens: 'correctness',
      file: 'src/x.ts',
      title: 'same bug',
    })
    expect(a).toBe(b)
    expect(a).toMatch(/^[a-f0-9]{32}$/)
    expect(fingerprintOf({ lens: 'security', file: 'src/x.ts', title: 'same bug' })).not.toBe(a)
    expect(
      fingerprintOf({ lens: 'correctness', file: 'src/x.ts', classKey: 'k', title: 'same bug' }),
    ).not.toBe(a)
  })

  it.each<{
    a: FindingSeverity
    b: FindingSeverity
    max: FindingSeverity
    high: boolean
    confirmations: number
  }>([
    { a: 'nit', b: 'minor', max: 'minor', high: false, confirmations: 1 },
    { a: 'minor', b: 'major', max: 'major', high: true, confirmations: 2 },
    { a: 'major', b: 'blocker', max: 'blocker', high: true, confirmations: 2 },
    { a: 'blocker', b: 'nit', max: 'blocker', high: true, confirmations: 2 },
  ])('orders $a and $b as $max', ({ a, b, max, high, confirmations }) => {
    expect(maxSeverity(a, b)).toBe(max)
    expect(maxSeverity(b, a)).toBe(max)
    expect(isHighSeverity(max)).toBe(high)
    expect(requiredConfirmations(max)).toBe(confirmations)
  })

  const vote = (
    verdict: RefutationVote['verdict'],
    refuter = 'skeptic-1',
    severity: FindingSeverity | null = null,
    reasoning = `${verdict} reasoning`,
  ): RefutationVote => ({
    verdict,
    refuter,
    severity,
    reasoning,
    oneFactThatWouldOverturn: `${refuter} fact`,
  })

  it.each<{
    label: string
    finding: { severity: FindingSeverity; confidence: number }
    votes: RefutationVote[]
    status: string
    severity: FindingSeverity
    votesFor: number
    votesAgainst: number
    confidence: number
  }>([
    {
      label: 'no votes leaves finding untouched',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [],
      status: 'plausible',
      severity: 'minor',
      votesFor: 0,
      votesAgainst: 0,
      confidence: 0.5,
    },
    {
      label: 'one minor confirmation confirms',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [vote('confirmed')],
      status: 'confirmed',
      severity: 'minor',
      votesFor: 1,
      votesAgainst: 0,
      confidence: 1,
    },
    {
      label: 'one major confirmation is only plausible',
      finding: { severity: 'major', confidence: 0.5 },
      votes: [vote('confirmed')],
      status: 'plausible',
      severity: 'major',
      votesFor: 1,
      votesAgainst: 0,
      confidence: 1,
    },
    {
      label: 'two major confirmations confirm',
      finding: { severity: 'major', confidence: 0.5 },
      votes: [vote('confirmed'), vote('confirmed', 'skeptic-2')],
      status: 'confirmed',
      severity: 'major',
      votesFor: 2,
      votesAgainst: 0,
      confidence: 1,
    },
    {
      label: 'refutation severity raises the threshold',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [vote('confirmed', 'skeptic-1', 'blocker')],
      status: 'plausible',
      severity: 'blocker',
      votesFor: 1,
      votesAgainst: 0,
      confidence: 1,
    },
    {
      label: 'two confirmations clear blocker threshold',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [vote('confirmed', 'skeptic-1', 'blocker'), vote('confirmed', 'skeptic-2', 'blocker')],
      status: 'confirmed',
      severity: 'blocker',
      votesFor: 2,
      votesAgainst: 0,
      confidence: 1,
    },
    {
      label: 'one against refutes',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [vote('refuted')],
      status: 'refuted',
      severity: 'minor',
      votesFor: 0,
      votesAgainst: 1,
      confidence: 0,
    },
    {
      label: 'tied votes stay plausible',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [vote('confirmed'), vote('refuted', 'skeptic-2')],
      status: 'plausible',
      severity: 'minor',
      votesFor: 1,
      votesAgainst: 1,
      confidence: 0.5,
    },
    {
      label: 'plausible-only votes stay plausible',
      finding: { severity: 'minor', confidence: 0.5 },
      votes: [vote('plausible')],
      status: 'plausible',
      severity: 'minor',
      votesFor: 0,
      votesAgainst: 0,
      confidence: 0,
    },
  ])(
    'computes $label',
    ({ finding, votes, status, severity, votesFor, votesAgainst, confidence }) => {
      const outcome = computeRefutationOutcome(finding, votes)
      expect(outcome.status).toBe(status)
      expect(outcome.severity).toBe(severity)
      expect(outcome.votesFor).toBe(votesFor)
      expect(outcome.votesAgainst).toBe(votesAgainst)
      expect(outcome.confidence).toBe(confidence)
    },
  )

  it('collects unique refuters and the latest rebuttal', () => {
    const outcome = computeRefutationOutcome({ severity: 'minor', confidence: 0.5 }, [
      vote('confirmed', 's1', null, 'first'),
      vote('confirmed', 's2', null, 'second'),
    ])
    expect(outcome.refuter).toBe('s1, s2')
    expect(outcome.rebuttal).toBe('second')
    expect(outcome.oneFactThatWouldOverturn).toBe('s2 fact')
  })
})

describe('phase predicates and exemptions', () => {
  it.each<{
    phase: ReviewPhase
    open: boolean
    final: boolean
    findings: boolean
    refute: boolean
    resolve: boolean
    evidence: boolean
  }>([
    {
      phase: 'hunting',
      open: true,
      final: false,
      findings: true,
      refute: true,
      resolve: false,
      evidence: true,
    },
    {
      phase: 'refuting',
      open: true,
      final: false,
      findings: false,
      refute: true,
      resolve: true,
      evidence: true,
    },
    {
      phase: 'fixing',
      open: true,
      final: false,
      findings: false,
      refute: false,
      resolve: true,
      evidence: true,
    },
    {
      phase: 'verified',
      open: false,
      final: true,
      findings: false,
      refute: false,
      resolve: false,
      evidence: false,
    },
    {
      phase: 'waived',
      open: false,
      final: true,
      findings: false,
      refute: false,
      resolve: false,
      evidence: false,
    },
    {
      phase: 'escalated',
      open: false,
      final: true,
      findings: false,
      refute: false,
      resolve: false,
      evidence: false,
    },
    {
      phase: 'abandoned',
      open: false,
      final: true,
      findings: false,
      refute: false,
      resolve: false,
      evidence: false,
    },
  ])('classifies $phase', ({ phase, open, final, findings, refute, resolve, evidence }) => {
    expect(isOpenPhase(phase)).toBe(open)
    expect(isFinalPhase(phase)).toBe(final)
    expect(canRecordFindings(phase)).toBe(findings)
    expect(canRefuteFindings(phase)).toBe(refute)
    expect(canResolveFindings(phase)).toBe(resolve)
    expect(canRecordReviewEvidence(phase)).toBe(evidence)
  })

  it.each<{ risk: ReviewRisk; decision: boolean }>([
    { risk: 'low', decision: false },
    { risk: 'medium', decision: true },
    { risk: 'high', decision: true },
    { risk: 'exempt', decision: false },
  ])('exemption requires decision for $risk = $decision', ({ risk, decision }) => {
    expect(requiresDecisionForExempt(risk)).toBe(decision)
  })

  it.each<{ statuses: ('fixed' | 'waived' | 'refuted')[]; verdict: string }>([
    { statuses: ['fixed', 'refuted'], verdict: 'verified' },
    { statuses: ['waived'], verdict: 'verified-with-waivers' },
    { statuses: ['fixed', 'waived'], verdict: 'verified-with-waivers' },
  ])('derives $verdict verdict from findings', ({ statuses, verdict }) => {
    expect(reviewVerdictForFindings(statuses.map((status) => ({ status })))).toBe(verdict)
  })
})

describe('review start requirements', () => {
  it.each<{
    label: string
    input: Parameters<typeof validateReviewStartRequirements>[0]
    error: string | null
  }>([
    {
      label: 'exempt review bypasses in-progress, oracle and reviewer',
      input: {
        taskStatus: 'todo',
        risk: 'exempt',
        oracle: '',
        reviewer: null,
        freshContext: false,
      },
      error: null,
    },
    {
      label: 'non-exempt needs in-progress',
      input: {
        taskStatus: 'todo',
        risk: 'low',
        oracle: 'AC: x',
        reviewer: 'r',
        freshContext: true,
      },
      error: 'in-progress before review_start; it is todo',
    },
    {
      label: 'needs oracle',
      input: {
        taskStatus: 'in-progress',
        risk: 'low',
        oracle: '',
        reviewer: 'r',
        freshContext: true,
      },
      error: 'requires an oracle',
    },
    {
      label: 'needs reviewer',
      input: {
        taskStatus: 'in-progress',
        risk: 'low',
        oracle: 'AC: x',
        reviewer: null,
        freshContext: true,
      },
      error: 'requires a reviewer identity',
    },
    {
      label: 'medium needs fresh context',
      input: {
        taskStatus: 'in-progress',
        risk: 'medium',
        oracle: 'AC: x',
        reviewer: 'r',
        freshContext: false,
      },
      error: 'requires a fresh-context reviewer',
    },
    {
      label: 'high needs fresh context',
      input: {
        taskStatus: 'in-progress',
        risk: 'high',
        oracle: 'AC: x',
        reviewer: 'r',
        freshContext: false,
      },
      error: 'requires a fresh-context reviewer',
    },
    {
      label: 'medium with fresh context passes',
      input: {
        taskStatus: 'in-progress',
        risk: 'medium',
        oracle: 'AC: x',
        reviewer: 'r',
        freshContext: true,
      },
      error: null,
    },
  ])('$label', ({ input, error }) => {
    const result = validateReviewStartRequirements(input)
    if (error === null) {
      expect(result).toEqual({ ok: true })
    } else if (result.ok) {
      throw new Error('expected validation failure')
    } else {
      expect(result.message).toContain(error)
    }
  })
})

describe('review start transitions', () => {
  it.each<{
    label: string
    input: Parameters<typeof planReviewStartTransition>[0]
    expected:
      | { action: 'create-cycle' }
      | { action: 'update-current' }
      | { action: 'advance-round'; round: number }
      | { action: 'reject'; code: string }
  }>([
    {
      label: 'no existing review creates a cycle',
      input: {
        existing: null,
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'create-cycle' },
    },
    {
      label: 'inactive hunting round is updated in place',
      input: {
        existing: { ref: 'CR1', phase: 'hunting', round: 1 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'update-current' },
    },
    {
      label: 'hunting with activity advances the round',
      input: {
        existing: { ref: 'CR1', phase: 'hunting', round: 1 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: true,
      },
      expected: { action: 'advance-round', round: 2 },
    },
    {
      label: 'refuting advances the round',
      input: {
        existing: { ref: 'CR1', phase: 'refuting', round: 1 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'advance-round', round: 2 },
    },
    {
      label: 'verified advances the round',
      input: {
        existing: { ref: 'CR1', phase: 'verified', round: 1 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'advance-round', round: 2 },
    },
    {
      label: 'escalated rejects',
      input: {
        existing: { ref: 'CR1', phase: 'escalated', round: 2 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'reject', code: 'review-open' },
    },
    {
      label: 'abandoned rejects',
      input: {
        existing: { ref: 'CR1', phase: 'abandoned', round: 1 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'reject', code: 'conflict' },
    },
    {
      label: 'unrefuted candidates reject before unresolved',
      input: {
        existing: { ref: 'CR1', phase: 'hunting', round: 1 },
        candidateCount: 2,
        unresolvedCount: 2,
        hasRoundActivity: true,
      },
      expected: { action: 'reject', code: 'review-unrefuted' },
    },
    {
      label: 'unresolved findings reject',
      input: {
        existing: { ref: 'CR1', phase: 'fixing', round: 2 },
        candidateCount: 0,
        unresolvedCount: 1,
        hasRoundActivity: true,
      },
      expected: { action: 'reject', code: 'review-open' },
    },
    {
      label: 'round three advances to four only when below cap',
      input: {
        existing: { ref: 'CR1', phase: 'verified', round: 2 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'advance-round', round: 3 },
    },
    {
      label: 'round three rejects a fourth round',
      input: {
        existing: { ref: 'CR1', phase: 'verified', round: 3 },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
      },
      expected: { action: 'reject', code: 'review-round-cap' },
    },
  ])('$label', ({ input, expected }) => {
    const transition = planReviewStartTransition(input)
    if (expected.action === 'reject') {
      expect(transition.action).toBe('reject')
      if (transition.action === 'reject') expect(transition.code).toBe(expected.code)
    } else {
      expect(transition).toEqual(expected)
    }
  })

  it.each<{ cycles: number[]; next: number }>([
    { cycles: [], next: 1 },
    { cycles: [1], next: 2 },
    { cycles: [1, 3, 2], next: 4 },
  ])('allocates next cycle from $cycles', ({ cycles, next }) => {
    expect(nextCycleNumber(cycles)).toBe(next)
  })

  it.each<{
    label: string
    input: Parameters<typeof reviewNeedsNewCycle>[0]
    newCycle: boolean
    reason: string | null
  }>([
    {
      label: 'no active review',
      input: {
        existing: null,
        specChanged: false,
        readinessChanged: false,
        changedPathsChanged: false,
      },
      newCycle: true,
      reason: 'no-active',
    },
    {
      label: 'legacy row',
      input: {
        existing: { legacy: true, phase: 'verified' },
        specChanged: false,
        readinessChanged: false,
        changedPathsChanged: false,
      },
      newCycle: true,
      reason: 'legacy',
    },
    {
      label: 'spec change',
      input: {
        existing: { legacy: false, phase: 'verified' },
        specChanged: true,
        readinessChanged: false,
        changedPathsChanged: false,
      },
      newCycle: true,
      reason: 'scope-change',
    },
    {
      label: 'readiness change',
      input: {
        existing: { legacy: false, phase: 'hunting' },
        specChanged: false,
        readinessChanged: true,
        changedPathsChanged: false,
      },
      newCycle: true,
      reason: 'scope-change',
    },
    {
      label: 'paths change after verification',
      input: {
        existing: { legacy: false, phase: 'verified' },
        specChanged: false,
        readinessChanged: false,
        changedPathsChanged: true,
      },
      newCycle: true,
      reason: 'paths-changed',
    },
    {
      label: 'paths change before verification stays in cycle',
      input: {
        existing: { legacy: false, phase: 'hunting' },
        specChanged: false,
        readinessChanged: false,
        changedPathsChanged: true,
      },
      newCycle: false,
      reason: null,
    },
  ])('decides new cycle for $label', ({ input, newCycle, reason }) => {
    expect(reviewNeedsNewCycle(input)).toEqual({ newCycle, reason })
  })

  it.each<{ from: string; to: string; revoke: boolean }>([
    { from: 'done', to: 'in-progress', revoke: true },
    { from: 'done', to: 'cancelled', revoke: true },
    { from: 'done', to: 'todo', revoke: true },
    { from: 'done', to: 'done', revoke: false },
    { from: 'in-progress', to: 'done', revoke: false },
    { from: 'cancelled', to: 'in-progress', revoke: false },
  ])('task $from -> $to revoke=$revoke', ({ from, to, revoke }) => {
    expect(shouldRevokeOnTaskTransition(from, to)).toBe(revoke)
  })
})

describe('risk resolution policy', () => {
  type RiskInput = Omit<Parameters<typeof resolveReviewRisk>[0], 'sameCycle'> & {
    sameCycle?: boolean
  }
  const baseline = (
    overrides: Partial<NonNullable<Parameters<typeof resolveReviewRisk>[0]['baseline']>> = {},
  ) => ({
    risk: 'high' as ReviewRisk,
    changedPaths: ['src/x.ts'],
    linesChanged: 900,
    riskJustification: null,
    ...overrides,
  })

  it.each<{
    label: string
    input: RiskInput
    result:
      | {
          ok: true
          risk: ReviewRisk
          linesChanged: number
          lowered: boolean
          justification: string | null
        }
      | { ok: false; error: string }
  }>([
    {
      label: 'empty inputs default to medium',
      input: {},
      result: { ok: true, risk: 'medium', linesChanged: 0, lowered: false, justification: null },
    },
    {
      label: 'docs only derives low',
      input: { changedPaths: ['docs/x.md'], linesChanged: 10 },
      result: { ok: true, risk: 'low', linesChanged: 10, lowered: false, justification: null },
    },
    {
      label: 'explicit higher risk wins',
      input: { requestedRisk: 'high', changedPaths: ['docs/x.md'] },
      result: { ok: true, risk: 'high', linesChanged: 0, lowered: false, justification: null },
    },
    {
      label: 'omitted values keep baseline risk and lines',
      input: { baseline: baseline(), sameCycle: true },
      result: { ok: true, risk: 'high', linesChanged: 900, lowered: false, justification: null },
    },
    {
      label: 'provided low path with omitted lines cannot lower high risk',
      input: { baseline: baseline(), changedPaths: ['src/x.ts'], sameCycle: true },
      result: { ok: true, risk: 'high', linesChanged: 900, lowered: false, justification: null },
    },
    {
      label: 'explicit lower risk in cycle needs justification',
      input: { baseline: baseline(), requestedRisk: 'medium', sameCycle: true },
      result: { ok: false, error: 'riskJustification' },
    },
    {
      label: 'explicit lower risk with justification is recorded',
      input: {
        baseline: baseline(),
        requestedRisk: 'medium',
        sameCycle: true,
        changedPaths: ['src/x.ts'],
        linesChanged: 900,
        justification: 'small diff after review',
      },
      result: {
        ok: true,
        risk: 'medium',
        linesChanged: 900,
        lowered: true,
        justification: 'small diff after review',
      },
    },
    {
      label: 'justified same-cycle lowering with omitted inputs is rejected',
      input: {
        baseline: baseline(),
        requestedRisk: 'medium',
        sameCycle: true,
        justification: 'trying to lower without supplying scope',
      },
      result: { ok: false, error: 'omitted' },
    },
    {
      label: 'new cycle explicit lower tier needs justification',
      input: { baseline: baseline(), requestedRisk: 'medium', sameCycle: false },
      result: { ok: false, error: 'riskJustification' },
    },
    {
      label: 'new cycle explicit lower tier with supplied scope and justification is accepted',
      input: {
        baseline: baseline(),
        requestedRisk: 'medium',
        sameCycle: false,
        changedPaths: ['src/x.ts'],
        linesChanged: 100,
        justification: 'new cycle scope narrowed to a focused guard',
      },
      result: {
        ok: true,
        risk: 'medium',
        linesChanged: 100,
        lowered: false,
        justification: 'new cycle scope narrowed to a focused guard',
      },
    },
    {
      label: 'trivial without paths or lines is rejected by the unknown-scope floor',
      input: { requestedRisk: 'trivial' },
      result: { ok: false, error: 'unknown' },
    },
    {
      label: 'trivial with justification still cannot lower unknown scope below medium',
      input: {
        requestedRisk: 'trivial',
        justification: 'tiny change',
      },
      result: { ok: false, error: 'unknown' },
    },
    {
      label: 'lines over 2000 derive critical even with empty paths',
      input: { linesChanged: 5000 },
      result: {
        ok: true,
        risk: 'critical',
        linesChanged: 5000,
        lowered: false,
        justification: null,
      },
    },
    {
      label: 'low on migrations with 5000 lines is rejected without justification',
      input: {
        requestedRisk: 'low',
        changedPaths: ['migrations/001_init.sql'],
        linesChanged: 5000,
      },
      result: { ok: false, error: 'riskJustification' },
    },
    {
      label: 'low on migrations with fully supplied scope and justification is recorded lower',
      input: {
        requestedRisk: 'low',
        changedPaths: ['migrations/001_init.sql'],
        linesChanged: 5000,
        justification: 'generated migration reviewed line by line',
      },
      result: {
        ok: true,
        risk: 'low',
        linesChanged: 5000,
        lowered: true,
        justification: 'generated migration reviewed line by line',
      },
    },
    {
      label: 'low on ordinary code requires justification below derived medium risk',
      input: { requestedRisk: 'low', changedPaths: ['src/x.ts'], linesChanged: 10 },
      result: { ok: false, error: 'riskJustification' },
    },
    {
      label: 'omitted inputs keep baseline low risk',
      input: {
        baseline: baseline({ risk: 'low', changedPaths: ['docs/x.md'], linesChanged: 1 }),
        sameCycle: true,
      },
      result: { ok: true, risk: 'low', linesChanged: 1, lowered: false, justification: null },
    },
    {
      label: 'new cycle omitted values keep baseline floor',
      input: { baseline: baseline(), sameCycle: false },
      result: { ok: true, risk: 'high', linesChanged: 900, lowered: false, justification: null },
    },
    {
      label: 'empty paths in cycle default at least medium',
      input: {
        baseline: baseline({ risk: 'low', changedPaths: ['docs/x.md'], linesChanged: 1 }),
        changedPaths: [],
        sameCycle: true,
      },
      result: { ok: true, risk: 'medium', linesChanged: 1, lowered: false, justification: null },
    },
    {
      label: 'negative lines rejected',
      input: { linesChanged: -1 },
      result: { ok: false, error: 'linesChanged' },
    },
  ])('$label', ({ input, result }) => {
    const resolution = resolveReviewRisk({ ...input, sameCycle: input.sameCycle ?? false })
    if (result.ok) {
      expect(resolution.ok).toBe(true)
      if (!resolution.ok) return
      expect(resolution.risk).toBe(result.risk)
      expect(resolution.linesChanged).toBe(result.linesChanged)
      expect(resolution.riskJustification).toBe(result.justification)
      expect(resolution.lowered).toBe(result.lowered)
    } else if (resolution.ok) {
      throw new Error('expected risk resolution failure')
    } else {
      expect(resolution.message).toContain(result.error)
    }
  })
})

describe('review gate assessment', () => {
  const openFindings = [
    { seq: 1, severity: 'minor' as const, status: 'confirmed' as const },
    { seq: 2, severity: 'major' as const, status: 'candidate' as const },
  ]

  it.each<{
    label: string
    input: Parameters<typeof assessReviewGate>[0]
    code: string | null
    message?: string
  }>([
    {
      label: 'missing review',
      input: { taskId: 'T0', review: null, openFindings: [], requireHead: false },
      code: 'review-required',
    },
    {
      label: 'legacy review',
      input: {
        taskId: 'T0',
        review: review({
          legacy: true,
          taskSpecHash: null,
          taskSpecSnapshot: null,
          readinessRevision: null,
          linesChanged: null,
        }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
        currentSpec: 'AC: the behavior is observable',
        currentReadinessRevision: null,
      },
      code: 'review-stale',
      message: 'legacy review',
    },
    {
      label: 'revoked review',
      input: {
        taskId: 'T0',
        review: review({ revokedAt: '2026-12-22T01:00:00.000Z', revokedReason: 'reopened' }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: 'review-stale',
      message: 'revoked',
    },
    {
      label: 'spec changed after snapshot',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
        currentSpec: 'AC: the behavior changed',
        currentReadinessRevision: 1,
      },
      code: 'review-stale',
      message: 'task spec changed',
    },
    {
      label: 'readiness changed after snapshot',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
        currentSpec: 'AC: the behavior is observable',
        currentReadinessRevision: 2,
      },
      code: 'review-stale',
      message: 'readiness',
    },
    {
      label: 'corrupt spec snapshot',
      input: {
        taskId: 'T0',
        review: review({ taskSpecSnapshot: 'different spec' }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
        currentSpec: 'AC: the behavior is observable',
        currentReadinessRevision: 1,
      },
      code: 'review-stale',
      message: 'does not match its recorded hash',
    },
    {
      label: 'verified without verdict',
      input: {
        taskId: 'T0',
        review: review({ verdict: null }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: 'review-open',
      message: 'without a verified verdict',
    },
    {
      label: 'verified without head',
      input: {
        taskId: 'T0',
        review: review({ headSha: null }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: 'review-stale',
      message: 'no recorded reviewed head',
    },
    {
      label: 'verified head mismatch',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
        headSha: 'head-2',
        diffHash: 'diff-1',
      },
      code: 'review-stale',
      message: 'was verified at head-1',
    },
    {
      label: 'require head but completion omits it',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
      },
      code: 'review-stale',
      message: 'without headSha',
    },
    {
      label: 'verified diff mismatch',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-2',
      },
      code: 'review-stale',
      message: 'was verified with diff diff-1',
    },
    {
      label: 'require diff but completion omits it',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
      },
      code: 'review-stale',
      message: 'without diffHash',
    },
    {
      label: 'verified clean at matching head and diff',
      input: {
        taskId: 'T0',
        review: review(),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: null,
    },
    {
      label: 'waived exempt review',
      input: {
        taskId: 'T0',
        review: review({ phase: 'waived', verdict: 'exempt' }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: null,
    },
    {
      label: 'escalated review',
      input: {
        taskId: 'T0',
        review: review({
          phase: 'escalated',
          verdict: 'escalated',
          summary: 'round cap',
        }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: 'review-open',
      message: 'is escalated',
    },
    {
      label: 'abandoned review',
      input: {
        taskId: 'T0',
        review: review({ phase: 'abandoned', verdict: null }),
        openFindings: [],
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: 'review-open',
      message: 'abandoned',
    },
    {
      label: 'open review with findings',
      input: {
        taskId: 'T0',
        review: review({ phase: 'hunting', verdict: null, closedAt: null }),
        openFindings,
        requireHead: true,
        headSha: 'head-1',
        diffHash: 'diff-1',
      },
      code: 'review-open',
      message: 'CR1#2 (major, candidate)',
    },
  ])('$label', ({ input, code, message }) => {
    const blockers = assessReviewGate(input)
    if (code === null) {
      expect(blockers).toEqual([])
    } else {
      expect(blockers[0]?.code).toBe(code)
      if (message !== undefined) expect(blockers[0]?.message).toContain(message)
    }
  })

  it('derives snapshot blockers directly for identity and readiness mismatches', () => {
    const blockers = reviewSnapshotBlockers({
      review: review(),
      currentTaskId: 'T1',
      currentSpec: 'AC: changed',
      currentReadinessRevision: 2,
    })
    expect(blockers.every((blocker) => blocker.code === 'review-stale')).toBe(true)
    expect(blockers.map((blocker) => blocker.message).join(' | ')).toContain('bound to task "T0"')
    expect(blockers.map((blocker) => blocker.message).join(' | ')).toContain('task spec changed')
    expect(blockers.map((blocker) => blocker.message).join(' | ')).toContain('readiness')
  })

  it('blocks historical tombstone-only task reviews while keeping legacy and revoked blockers', () => {
    const historical = reviewSnapshotBlockers({
      review: review(),
      historicalTask: true,
    })
    expect(historical[0]?.code).toBe('review-stale')
    expect(historical[0]?.message).toContain('historical task "T0"')
    expect(historical[0]?.message).toContain('tombstone')
    expect(historical[0]?.message).toContain('cannot authorize completion')

    const legacyHistorical = reviewSnapshotBlockers({
      review: review({
        legacy: true,
        taskSpecHash: null,
        taskSpecSnapshot: null,
        readinessRevision: null,
        linesChanged: null,
      }),
      historicalTask: true,
    })
    expect(legacyHistorical).toHaveLength(2)
    expect(legacyHistorical[0]?.message).toContain('legacy review')
    expect(legacyHistorical[1]?.message).toContain('historical task')

    const revokedHistorical = reviewSnapshotBlockers({
      review: review({ revokedAt: '2026-12-22T01:00:00.000Z', revokedReason: 'reopened' }),
      historicalTask: true,
    })
    expect(revokedHistorical).toHaveLength(2)
    expect(revokedHistorical[0]?.message).toContain('revoked')
    expect(revokedHistorical[1]?.message).toContain('historical task')
  })
})

describe('D15 risk-tier matrix (T28)', () => {
  it('exposes trivial/low/medium/high/critical plus exempt', () => {
    expect([...REVIEW_RISKS]).toEqual(['trivial', 'low', 'medium', 'high', 'critical', 'exempt'])
  })

  it.each<{
    risk: ReviewRisk
    lenses: string[]
    fresh: boolean
    reviewers: number
    confirmations: number
  }>([
    { risk: 'trivial', lenses: [], fresh: false, reviewers: 1, confirmations: 1 },
    { risk: 'low', lenses: ['correctness'], fresh: false, reviewers: 1, confirmations: 1 },
    {
      risk: 'medium',
      lenses: ['correctness', 'tests'],
      fresh: true,
      reviewers: 1,
      confirmations: 1,
    },
    {
      risk: 'high',
      lenses: ['correctness', 'tests', 'security'],
      fresh: true,
      reviewers: 1,
      confirmations: 2,
    },
    {
      risk: 'critical',
      lenses: ['correctness', 'tests', 'security', 'data', 'blast-radius'],
      fresh: true,
      reviewers: 2,
      confirmations: 2,
    },
  ])(
    '$risk requires its lenses, context, reviewers and confirmations',
    ({ risk, lenses, fresh, reviewers, confirmations }) => {
      const policy = riskPolicy(risk)
      expect(policy.lenses).toEqual(lenses)
      expect(policy.freshContextRequired).toBe(fresh)
      expect(policy.reviewerCount).toBe(reviewers)
      expect(policy.blockConfirmations).toBe(confirmations)
      expect(requiredLenses(risk)).toEqual(lenses)
      expect(requiredConfirmations('blocker', risk)).toBe(confirmations)
      expect(requiredConfirmations('major', risk)).toBe(confirmations)
      expect(requiredConfirmations('minor', risk)).toBe(1)
    },
  )

  it('requires two distinct independent reviewers for critical risk', () => {
    const base = {
      taskStatus: 'in-progress' as const,
      risk: 'critical' as const,
      oracle: 'AC: x',
      freshContext: true,
    }
    expect(validateReviewStartRequirements({ ...base, reviewer: 'r1', reviewers: ['r2'] })).toEqual(
      { ok: true },
    )
    expect(validateReviewStartRequirements({ ...base, reviewer: 'r1' })).toMatchObject({
      ok: false,
      code: 'invalid',
    })
    expect(
      validateReviewStartRequirements({
        ...base,
        reviewer: 'r1',
        reviewers: ['r1'],
      }),
    ).toMatchObject({ ok: false, code: 'invalid' })
  })

  it('missing inputs never lower derived risk below medium', () => {
    expect(deriveRisk(['docs/x.md'], 0)).toBe('low')
    const omittedLines = resolveReviewRisk({
      changedPaths: ['docs/x.md'],
      sameCycle: false,
    })
    expect(omittedLines.ok).toBe(true)
    if (omittedLines.ok) expect(omittedLines.risk).toBe('medium')
    const omittedPaths = resolveReviewRisk({
      linesChanged: 3,
      sameCycle: false,
    })
    expect(omittedPaths.ok).toBe(true)
    if (omittedPaths.ok) expect(omittedPaths.risk).toBe('medium')
  })
})

describe('T29 verification-only transition', () => {
  it('allows exactly one verification-only round after round 3 fixes', () => {
    const transition = planReviewStartTransition({
      existing: { ref: 'CR1', phase: 'fixing', round: 3, verificationOnly: false },
      candidateCount: 0,
      unresolvedCount: 0,
      hasRoundActivity: true,
      fixesInCurrentRound: 1,
    })
    expect(transition).toEqual({ action: 'advance-round', round: 4, verificationOnly: true })
    expect(
      planReviewStartTransition({
        existing: { ref: 'CR1', phase: 'verified', round: 4, verificationOnly: true },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: true,
        fixesInCurrentRound: 0,
      }),
    ).toMatchObject({ action: 'reject', code: 'review-round-cap' })
  })

  it('rejects a round-three verification pass when round three recorded no fixes', () => {
    expect(
      planReviewStartTransition({
        existing: { ref: 'CR1', phase: 'verified', round: 3, verificationOnly: false },
        candidateCount: 0,
        unresolvedCount: 0,
        hasRoundActivity: false,
        fixesInCurrentRound: 0,
      }),
    ).toMatchObject({ action: 'reject', code: 'review-round-cap' })
  })
})

describe('promised check reconciliation policy', () => {
  const evidenceBase = (
    overrides: Partial<Parameters<typeof assessReviewEvidence>[0]> = {},
  ): Parameters<typeof assessReviewEvidence>[0] => ({
    mode: 'enforce',
    review: review({ phase: 'fixing', verdict: null, summary: null, closedAt: null }),
    readiness: { revision: 1, commands: ['pnpm lint', 'pnpm typecheck', 'pnpm test'] },
    checks: [
      {
        id: 1,
        round: 1,
        name: 'lint',
        command: 'pnpm lint',
        exitCode: 0,
        headSha: 'head-1',
        diffHash: 'diff-1',
        createdAt: '2026-12-22T00:00:00.000Z',
      },
    ],
    coverage: [
      {
        round: 1,
        lens: 'correctness',
        filesExamined: 'src/x.ts',
        result: 'clean',
        evidence: 'read',
      },
    ],
    findings: [],
    decisionRefs: new Set<string>(),
    ...overrides,
  })

  it('normalizes whitespace and case deterministically for command equality', () => {
    expect(normalizeCommand('  PNPM   Test  ')).toBe('pnpm test')
    expect(commandsEqual('pnpm   TEST', 'pnpm test')).toBe(true)
    expect(commandsEqual('pnpm test && pnpm lint', 'pnpm test')).toBe(false)
  })

  it.each<{
    review: 'off' | 'warn' | 'enforce'
    readiness: 'off' | 'warn' | 'enforce'
    mode: string
  }>([
    { review: 'off', readiness: 'off', mode: 'off' },
    { review: 'warn', readiness: 'warn', mode: 'warn' },
    { review: 'enforce', readiness: 'warn', mode: 'warn' },
    { review: 'warn', readiness: 'enforce', mode: 'warn' },
    { review: 'enforce', readiness: 'enforce', mode: 'enforce' },
    { review: 'off', readiness: 'enforce', mode: 'off' },
    { review: 'enforce', readiness: 'off', mode: 'off' },
  ])(
    'maps review=$review readiness=$readiness to $mode',
    ({ review: reviewGate, readiness: readinessGate, mode }) => {
      expect(reconciliationMode(reviewGate, readinessGate)).toBe(mode)
    },
  )

  it('reports missing promised checks and blocks only under strict enforce', () => {
    const strict = assessReviewEvidence(evidenceBase())
    expect(strict.promised.map((entry) => [entry.command, entry.state])).toEqual([
      ['pnpm lint', 'satisfied'],
      ['pnpm typecheck', 'missing'],
      ['pnpm test', 'missing'],
    ])
    expect(strict.missingChecks).toEqual(['pnpm typecheck', 'pnpm test'])
    expect(strict.blockers).toHaveLength(1)
    expect(strict.blockers[0]?.code).toBe('review-checks')
    expect(strict.blockers[0]?.message).toContain('pnpm typecheck, pnpm test')
    expect(strict.warnings).toEqual([])

    const warn = assessReviewEvidence(evidenceBase({ mode: 'warn' }))
    expect(warn.blockers).toEqual([])
    expect(warn.warnings).toHaveLength(1)
    expect(warn.warnings[0]?.message).toContain('pnpm test')

    const off = assessReviewEvidence(evidenceBase({ mode: 'off' }))
    expect(off.mode).toBe('off')
    expect(off.blockers).toEqual([])
    expect(off.warnings).toEqual([])
  })

  it('accepts the latest run per command and rejects stale head, round or post-fix evidence', () => {
    const latestGreen = assessReviewEvidence(
      evidenceBase({
        readiness: { revision: 1, commands: ['pnpm test'] },
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 1,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
          {
            id: 2,
            round: 1,
            name: 'test',
            command: 'pnpm   TEST',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(latestGreen.promised[0]?.state).toBe('satisfied')
    expect(latestGreen.failedChecks).toEqual([])

    const latestRed = assessReviewEvidence(
      evidenceBase({
        readiness: { revision: 1, commands: ['pnpm test'] },
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
          {
            id: 2,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 2,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(latestRed.promised[0]?.state).toBe('failed')
    expect(latestRed.blockers[0]?.code).toBe('review-checks')

    const wrongHead = assessReviewEvidence(
      evidenceBase({
        readiness: { revision: 1, commands: ['pnpm test'] },
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-0',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(wrongHead.promised[0]?.state).toBe('stale')
    expect(wrongHead.staleChecks).toEqual(['pnpm test'])
    expect(wrongHead.blockers[0]?.message).toContain('stale')

    const oldRound = assessReviewEvidence(
      evidenceBase({
        review: review({ phase: 'fixing', verdict: null, round: 2, summary: null, closedAt: null }),
        readiness: { revision: 1, commands: ['pnpm test'] },
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(oldRound.promised[0]?.state).toBe('stale')
    expect(oldRound.staleChecks).toContain('pnpm test')

    const beforeFix = assessReviewEvidence(
      evidenceBase({
        findings: [
          {
            seq: 1,
            round: 1,
            lens: 'correctness',
            severity: 'minor',
            status: 'fixed',
            fixedRound: 1,
            decisionRef: null,
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        ],
        readiness: { revision: 1, commands: ['pnpm test'] },
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(beforeFix.promised[0]?.state).toBe('stale')
    expect(beforeFix.staleChecks).toContain('pnpm test')
  })

  it('requires recorded candidates for findings coverage rows and decisions for exceptions', () => {
    const findingsCoverage = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        coverage: [
          {
            round: 1,
            lens: 'correctness',
            filesExamined: 'src/x.ts',
            result: 'findings',
            evidence: 'found a parser crash',
          },
        ],
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(findingsCoverage.coverageFindingsGaps).toHaveLength(1)
    expect(findingsCoverage.blockers[0]?.code).toBe('review-lens-missing')
    expect(findingsCoverage.blockers[0]?.message).toContain('no recorded candidate')

    const supported = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        coverage: [
          {
            round: 1,
            lens: 'correctness',
            filesExamined: 'src/x.ts',
            result: 'findings',
            evidence: 'found a parser crash',
          },
        ],
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
        findings: [
          {
            seq: 1,
            round: 1,
            lens: 'correctness',
            severity: 'minor',
            status: 'refuted',
            fixedRound: null,
            decisionRef: null,
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(supported.coverageFindingsGaps).toEqual([])
    expect(supported.blockers).toEqual([])

    const missingDecision = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        coverage: [
          {
            round: 1,
            lens: 'correctness',
            filesExamined: 'src/x.ts',
            result: 'clean',
            evidence: 'read',
          },
        ],
        checks: [
          {
            id: 1,
            round: 1,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
        findings: [
          {
            seq: 1,
            round: 1,
            lens: 'correctness',
            severity: 'minor',
            status: 'waived',
            fixedRound: null,
            decisionRef: null,
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(missingDecision.decisionGaps).toHaveLength(1)
    expect(missingDecision.blockers[0]?.code).toBe('review-open')
    expect(missingDecision.blockers[0]?.message).toContain('waived without a recorded decisionRef')
  })

  it('uses the stored decisionRef column and only falls back to summary text for legacy rows', () => {
    const stored = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        review: review({
          phase: 'waived',
          verdict: 'exempt',
          risk: 'medium',
          decisionRef: 'D1',
          summary: 'custom summary with no decision token',
        }),
        coverage: [],
        checks: [],
        decisionRefs: new Set(['D1']),
      }),
    )
    expect(stored.decisionGaps).toEqual([])

    const hijacked = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        review: review({
          phase: 'waived',
          verdict: 'exempt',
          risk: 'medium',
          decisionRef: 'D1',
          summary: 'approved by D2',
        }),
        coverage: [],
        checks: [],
        decisionRefs: new Set(['D1', 'D2']),
      }),
    )
    expect(hijacked.decisionGaps).toEqual([
      expect.stringContaining('summary cites decision "D2" but its recorded decisionRef is "D1"'),
    ])

    const nonLegacyWithoutColumn = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        review: review({
          phase: 'waived',
          verdict: 'exempt',
          risk: 'medium',
          decisionRef: null,
          summary: 'skip it | decision:D1',
        }),
        coverage: [],
        checks: [],
        decisionRefs: new Set(['D1']),
      }),
    )
    expect(
      nonLegacyWithoutColumn.decisionGaps.some((message) =>
        message.includes('without a recorded decision'),
      ),
    ).toBe(true)
    expect(
      nonLegacyWithoutColumn.decisionGaps.some((message) =>
        message.includes('summary cites decision "D1"'),
      ),
    ).toBe(true)

    const legacyFallback = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        review: review({
          phase: 'waived',
          verdict: 'exempt',
          risk: 'medium',
          legacy: true,
          decisionRef: null,
          summary: 'legacy skip | decision:D1',
        }),
        coverage: [],
        checks: [],
        decisionRefs: new Set(['D1']),
      }),
    )
    expect(legacyFallback.decisionGaps).toEqual([])
  })

  it('scopes findings coverage rows to their own round', () => {
    const previousRoundFinding = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        review: review({ phase: 'fixing', verdict: null, round: 2, summary: null, closedAt: null }),
        coverage: [
          {
            round: 2,
            lens: 'correctness',
            filesExamined: 'src/x.ts',
            result: 'findings',
            evidence: 'found issue',
          },
        ],
        checks: [
          {
            id: 1,
            round: 2,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
        findings: [
          {
            seq: 1,
            round: 1,
            lens: 'correctness',
            severity: 'minor',
            status: 'refuted',
            fixedRound: null,
            decisionRef: null,
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(previousRoundFinding.coverageFindingsGaps).toHaveLength(1)
    expect(previousRoundFinding.coverageFindingsGaps[0]).toContain('in that round')

    const sameRoundFinding = assessReviewEvidence(
      evidenceBase({
        readiness: null,
        review: review({ phase: 'fixing', verdict: null, round: 2, summary: null, closedAt: null }),
        coverage: [
          {
            round: 2,
            lens: 'correctness',
            filesExamined: 'src/x.ts',
            result: 'findings',
            evidence: 'found issue',
          },
        ],
        checks: [
          {
            id: 1,
            round: 2,
            name: 'test',
            command: 'pnpm test',
            exitCode: 0,
            headSha: 'head-1',
            diffHash: 'diff-1',
            createdAt: '2026-12-22T00:00:00.000Z',
          },
        ],
        findings: [
          {
            seq: 1,
            round: 2,
            lens: 'correctness',
            severity: 'minor',
            status: 'refuted',
            fixedRound: null,
            decisionRef: null,
            updatedAt: '2026-12-22T00:00:00.000Z',
          },
        ],
      }),
    )
    expect(sameRoundFinding.coverageFindingsGaps).toEqual([])
  })
})
