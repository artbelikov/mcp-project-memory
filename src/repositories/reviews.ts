import type { DatabaseSync, StatementSync } from 'node:sqlite'
import type { ReadinessGateMode, ReviewGateMode } from '../config.js'
import { HarnessError } from '../errors.js'
import {
  assertMaxLength,
  assertString,
  decodeCursor,
  encodeCursor,
  MAX_CHECK_COMMAND_LENGTH,
  MAX_CHECK_DIGEST_LENGTH,
  MAX_CHECK_NAME_LENGTH,
  MAX_CHECK_OUTPUT_LENGTH,
  MAX_COVERAGE_FILES_LENGTH,
  MAX_FINDING_CLAIM_LENGTH,
  MAX_FINDING_CLASS_KEY_LENGTH,
  MAX_FINDING_CLASS_SCAN_LENGTH,
  MAX_FINDING_EVIDENCE_LENGTH,
  MAX_FINDING_FAILURE_MODE_LENGTH,
  MAX_FINDING_RESOLUTION_LENGTH,
  MAX_FINDING_TITLE_LENGTH,
  MAX_REFUTATION_KILL_STRATEGY_LENGTH,
  MAX_REFUTATION_REASONING_LENGTH,
  MAX_REFUTATION_REPRO_LENGTH,
  MAX_REVIEW_CHANGED_PATHS,
  MAX_REVIEW_HEAD_LENGTH,
  MAX_REVIEW_JUSTIFICATION_LENGTH,
  MAX_REVIEW_ORACLE_LENGTH,
  MAX_REVIEW_PATH_LENGTH,
  MAX_REVIEW_SUMMARY_LENGTH,
  nextNumberIn,
  nowIso,
  REVIEW_REF_PATTERN,
} from '../util.js'
import { normalizeCriterionRef, requirementsHash } from './criteria.js'
import {
  assessReviewCriteria,
  assessReviewEvidence,
  assessReviewGate,
  type CoverageResult,
  type CriterionVerificationRecord,
  canRecordFindings,
  canRefuteFindings,
  canResolveFindings,
  computeRefutationOutcome,
  type EvidenceGateMode,
  type FindingSeverity,
  type FindingStatus,
  fingerprintOf,
  hashReviewSpec,
  isFinalPhase,
  isHighSeverity,
  isOpenFindingStatus,
  isOpenPhase,
  isRefutableFindingStatus,
  isResolvableFindingStatus,
  MAX_REVIEW_ROUNDS,
  nextCycleNumber,
  planReviewStartTransition,
  REVIEW_LENSES,
  REVIEW_PHASES,
  REVIEW_RISKS,
  type RefutationVerdict,
  type ResolutionStatus,
  type Review,
  type ReviewAssessment,
  type ReviewCheck,
  type ReviewCoverage,
  type ReviewCriteriaAssessment,
  type ReviewDetail,
  type ReviewEvidenceAssessment,
  type ReviewFinding,
  type ReviewFindingDetail,
  type ReviewGateBlocker,
  type ReviewHealth,
  type ReviewLens,
  type ReviewOverview,
  type ReviewPhase,
  type ReviewRefutation,
  type ReviewRisk,
  type ReviewSummary,
  type ReviewTaskSummary,
  type ReviewVerdict,
  type RiskPolicy,
  reconciliationMode,
  requiresDecisionForExempt,
  resolveReviewRisk,
  reviewNeedsNewCycle,
  reviewPolicyBlockers,
  reviewRequiresVerification,
  reviewSnapshotBlockers,
  reviewVerdictForFindings,
  riskPolicy,
  STALE_REVIEW_DAYS,
  samePathSet,
  validateReviewStartRequirements,
} from './review-policy.js'

export * from './review-policy.js'

export type StartReviewInput = {
  taskId: string
  baseRef?: string
  baseSha?: string
  headSha?: string
  diffHash?: string
  changedPaths?: string[]
  linesChanged?: number
  risk?: ReviewRisk
  riskJustification?: string
  oracle?: string
  reviewer?: string
  reviewers?: string[]
  freshContext?: boolean
}

export type FindingInput = {
  lens: ReviewLens
  title: string
  file: string
  line: number
  claim: string
  failureMode: string
  evidence: string
  classKey?: string
  fingerprint?: string
  severityHint?: FindingSeverity
  introducedByDiff?: boolean
}

export type RefutationInput = {
  findingId: number
  refuter: string
  verdict: RefutationVerdict
  reasoning: string
  killStrategy: string
  evidence: string
  severity?: FindingSeverity
  oneFactThatWouldOverturn?: string
  repro?: string
}

export type ResolutionInput = {
  findingId: number
  status: ResolutionStatus
  reason: string
  evidence?: string
  decisionRef?: string
  classScan?: string
  duplicateOf?: number
}

export type CheckInput = {
  name: string
  command: string
  exitCode: number
  outputDigest?: string
  outputExcerpt?: string
  headSha?: string
  diffHash?: string
}

export type CoverageInput = {
  lens: ReviewLens
  filesExamined: string
  result: CoverageResult
  evidence: string
}

export type CloseReviewInput = {
  verdict?: 'exempt' | 'escalated'
  headSha?: string
  diffHash?: string
  summary?: string
  decisionRef?: string
}

export type CriterionVerifyInput = {
  criterionRef: string
  status: 'verified' | 'unverified'
  evidence: string
  decisionRef?: string
}

export type ReviewListFilter = {
  taskId?: string
  phase?: ReviewPhase
  limit?: number
  cursor?: string
}

export type ReviewListItem = {
  id: number
  ref: string
  taskId: string
  cycle: number
  round: number
  phase: ReviewPhase
  risk: ReviewRisk
  headSha: string | null
  diffHash: string | null
  verdict: ReviewVerdict | null
  legacy: boolean
  verificationOnly: boolean
  revokedAt: string | null
  revokedReason: string | null
  createdAt: string
  updatedAt: string
  closedAt: string | null
}

export type ReviewListPage = {
  reviews: ReviewListItem[]
  total: number
  hasMore: boolean
}

export const REVIEW_LIST_DEFAULT_LIMIT = 20
export const REVIEW_LIST_MAX_LIMIT = 200

type ReviewListRow = {
  id: number
  ref: string
  task_id: string
  cycle: number
  round: number
  phase: string
  risk: string
  head_sha: string | null
  diff_hash: string | null
  verdict: string | null
  legacy: number
  verification_only: number
  revoked_at: string | null
  revoked_reason: string | null
  created_at: string
  updated_at: string
  closed_at: string | null
}

type ReviewRow = {
  id: number
  ref: string
  task_id: string
  cycle: number
  round: number
  phase: string
  risk: string
  base_ref: string | null
  base_sha: string | null
  head_sha: string | null
  diff_hash: string | null
  changed_paths: string
  oracle: string
  reviewer: string | null
  reviewers: string
  fresh_context: number
  summary: string | null
  verdict: string | null
  decision_ref: string | null
  task_spec_hash: string | null
  task_spec_snapshot: string | null
  criteria_hash: string | null
  requirements_hash: string | null
  readiness_revision: number | null
  lines_changed: number | null
  risk_justification: string | null
  legacy: number
  verification_only: number
  revoked_at: string | null
  revoked_reason: string | null
  created_at: string
  updated_at: string
  closed_at: string | null
}

type FindingRow = {
  id: number
  review_ref: string
  round: number
  seq: number
  fingerprint: string
  class_key: string | null
  lens: string
  severity: string
  status: string
  title: string
  file: string
  line: number
  claim: string
  failure_mode: string
  evidence: string
  introduced_by_diff: number
  confidence: number
  refuter: string | null
  rebuttal: string | null
  votes_for: number
  votes_against: number
  one_fact_that_would_overturn: string | null
  class_scan: string | null
  resolution: string | null
  decision_ref: string | null
  fixed_round: number | null
  created_at: string
  updated_at: string
  closed_at: string | null
}

type RefutationRow = {
  id: number
  review_ref: string
  finding_id: number
  round: number
  refuter: string
  verdict: string
  reasoning: string
  kill_strategy: string
  evidence: string
  severity: string | null
  one_fact_that_would_overturn: string | null
  repro: string | null
  created_at: string
}

type CheckRow = {
  id: number
  review_ref: string
  round: number
  name: string
  command: string
  exit_code: number
  output_digest: string | null
  output_excerpt: string | null
  created_at: string
  head_sha: string | null
  diff_hash: string | null
}

type CoverageRow = {
  id: number
  review_ref: string
  round: number
  lens: string
  files_examined: string
  result: string
  evidence: string
  created_at: string
  updated_at: string
}

type TaskRow = {
  id: string
  title: string
  status: string
  spec: string
  archived_at: string | null
  criteria_hash: string
}

type ReviewCriterionRow = {
  id: number
  review_ref: string
  criterion_ref: string
  round: number
  status: string
  evidence: string
  decision_ref: string | null
  created_at: string
  updated_at: string
}

export class ReviewsRepository {
  private readonly selectByRef: StatementSync
  private readonly selectByTask: StatementSync
  private readonly selectLatestByTask: StatementSync
  private readonly selectByTaskAll: StatementSync
  private readonly selectAll: StatementSync
  private readonly insertReview: StatementSync
  private readonly updateReview: StatementSync
  private readonly updateRiskJustification: StatementSync
  private readonly revokeReview: StatementSync
  private readonly selectFindings: StatementSync
  private readonly selectFinding: StatementSync
  private readonly insertFinding: StatementSync
  private readonly updateFinding: StatementSync
  private readonly selectRefutationsByFinding: StatementSync
  private readonly upsertRefutation: StatementSync
  private readonly selectChecks: StatementSync
  private readonly insertCheck: StatementSync
  private readonly selectCoverage: StatementSync
  private readonly upsertCoverage: StatementSync
  private readonly selectTask: StatementSync
  private readonly selectTombstone: StatementSync
  private readonly selectPreviousCycle: StatementSync
  private readonly selectReadinessRevision: StatementSync
  private readonly selectReadinessLatest: StatementSync
  private readonly touchReviewStmt: StatementSync
  private readonly updateStartMeta: StatementSync
  private readonly selectTaskCriteria: StatementSync
  private readonly selectTaskCriterion: StatementSync
  private readonly selectRequirementText: StatementSync
  private readonly selectReadinessSnapshots: StatementSync
  private readonly selectReviewCriteria: StatementSync
  private readonly upsertReviewCriterion: StatementSync

  constructor(
    private readonly db: DatabaseSync,
    private readonly gateMode: ReviewGateMode,
    private readonly readinessGate: ReadinessGateMode = 'warn',
  ) {
    this.selectByRef = db.prepare('SELECT * FROM reviews WHERE ref = ?')
    this.selectByTask = db.prepare(
      'SELECT * FROM reviews WHERE task_id = ? AND revoked_at IS NULL ORDER BY id DESC LIMIT 1',
    )
    this.selectLatestByTask = db.prepare(
      'SELECT * FROM reviews WHERE task_id = ? ORDER BY cycle DESC, id DESC LIMIT 1',
    )
    this.selectByTaskAll = db.prepare('SELECT * FROM reviews WHERE task_id = ? ORDER BY id ASC')
    this.selectAll = db.prepare('SELECT * FROM reviews ORDER BY id ASC')
    this.insertReview = db.prepare(
      `INSERT INTO reviews (ref, task_id, cycle, round, phase, risk, base_ref, base_sha, head_sha, diff_hash, changed_paths, oracle, reviewer, reviewers, fresh_context, summary, verdict, decision_ref, task_spec_hash, task_spec_snapshot, criteria_hash, requirements_hash, readiness_revision, lines_changed, risk_justification, legacy, verification_only, revoked_at, revoked_reason, created_at, updated_at, closed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.updateReview = db.prepare(
      `UPDATE reviews SET round = ?, phase = ?, risk = ?, base_ref = ?, base_sha = ?, head_sha = ?, diff_hash = ?, changed_paths = ?, lines_changed = ?, oracle = ?, reviewer = ?, fresh_context = ?, summary = ?, verdict = ?, decision_ref = ?, updated_at = ?, closed_at = ?
       WHERE ref = ?`,
    )
    this.updateStartMeta = db.prepare(
      'UPDATE reviews SET reviewers = ?, verification_only = ? WHERE ref = ?',
    )
    this.selectTaskCriteria = db.prepare(
      'SELECT ref, text, retired_at FROM task_criteria WHERE task_id = ? ORDER BY position ASC, ref ASC',
    )
    this.selectTaskCriterion = db.prepare(
      'SELECT ref, text FROM task_criteria WHERE task_id = ? AND ref = ? AND retired_at IS NULL',
    )
    this.selectReviewCriteria = db.prepare(
      'SELECT * FROM review_criteria WHERE review_ref = ? ORDER BY status DESC, criterion_ref ASC',
    )
    this.upsertReviewCriterion = db.prepare(
      `INSERT INTO review_criteria (review_ref, criterion_ref, round, status, evidence, decision_ref, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(review_ref, criterion_ref) DO UPDATE SET
         round = excluded.round,
         status = excluded.status,
         evidence = excluded.evidence,
         decision_ref = excluded.decision_ref,
         updated_at = excluded.updated_at`,
    )
    this.updateRiskJustification = db.prepare(
      'UPDATE reviews SET risk_justification = ? WHERE ref = ?',
    )
    this.revokeReview = db.prepare(
      'UPDATE reviews SET revoked_at = ?, revoked_reason = ?, updated_at = ? WHERE ref = ? AND revoked_at IS NULL',
    )
    this.selectFindings = db.prepare(
      'SELECT * FROM review_findings WHERE review_ref = ? ORDER BY seq ASC',
    )
    this.selectFinding = db.prepare('SELECT * FROM review_findings WHERE id = ?')
    this.insertFinding = db.prepare(
      `INSERT INTO review_findings (review_ref, round, seq, fingerprint, class_key, lens, severity, status, title, file, line, claim, failure_mode, evidence, introduced_by_diff, confidence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'candidate', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.updateFinding = db.prepare(
      `UPDATE review_findings SET severity = ?, status = ?, refuter = ?, rebuttal = ?, votes_for = ?, votes_against = ?, one_fact_that_would_overturn = ?, confidence = ?, class_scan = ?, resolution = ?, decision_ref = ?, fixed_round = ?, updated_at = ?, closed_at = ?
       WHERE id = ?`,
    )
    this.selectRefutationsByFinding = db.prepare(
      'SELECT * FROM review_refutations WHERE finding_id = ? AND round = ? ORDER BY id ASC',
    )
    this.upsertRefutation = db.prepare(
      `INSERT INTO review_refutations (review_ref, finding_id, round, refuter, verdict, reasoning, kill_strategy, evidence, severity, one_fact_that_would_overturn, repro, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(finding_id, refuter, round) DO UPDATE SET
         verdict = excluded.verdict,
         reasoning = excluded.reasoning,
         kill_strategy = excluded.kill_strategy,
         evidence = excluded.evidence,
         severity = excluded.severity,
         one_fact_that_would_overturn = excluded.one_fact_that_would_overturn,
         repro = excluded.repro,
         created_at = excluded.created_at`,
    )
    this.selectChecks = db.prepare(
      'SELECT * FROM review_checks WHERE review_ref = ? ORDER BY id ASC',
    )
    this.insertCheck = db.prepare(
      `INSERT INTO review_checks (review_ref, round, name, command, exit_code, output_digest, output_excerpt, head_sha, diff_hash, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    this.selectCoverage = db.prepare(
      'SELECT * FROM review_coverage WHERE review_ref = ? ORDER BY id ASC',
    )
    this.upsertCoverage = db.prepare(
      `INSERT INTO review_coverage (review_ref, round, lens, files_examined, result, evidence, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(review_ref, round, lens) DO UPDATE SET
         files_examined = excluded.files_examined,
         result = excluded.result,
         evidence = excluded.evidence,
         updated_at = excluded.updated_at`,
    )
    this.selectTask = db.prepare(
      'SELECT id, title, status, spec, archived_at, criteria_hash FROM tasks WHERE id = ?',
    )
    this.selectTombstone = db.prepare('SELECT source, created_at FROM task_tombstones WHERE id = ?')
    this.selectPreviousCycle = db.prepare(
      'SELECT * FROM reviews WHERE task_id = ? AND cycle < ? ORDER BY cycle DESC, id DESC LIMIT 1',
    )
    this.selectReadinessRevision = db.prepare(
      'SELECT revision FROM readiness_checks WHERE task_id = ? ORDER BY revision DESC, id DESC LIMIT 1',
    )
    this.selectReadinessLatest = db.prepare(
      'SELECT revision, commands, criteria, serves, spec_hash, criteria_hash, requirements_hash FROM readiness_checks WHERE task_id = ? ORDER BY revision DESC, id DESC LIMIT 1',
    )
    this.selectRequirementText = db.prepare('SELECT text FROM requirements WHERE ref = ?')
    this.selectReadinessSnapshots = db.prepare(
      'SELECT req_ref, req_text FROM readiness_requirement_snapshots WHERE task_id = ? AND revision = ? ORDER BY req_ref',
    )
    this.touchReviewStmt = db.prepare('UPDATE reviews SET updated_at = ? WHERE ref = ?')
  }

  start(input: StartReviewInput): Review {
    const task = this.task(input.taskId)
    if (task.archived_at !== null) {
      throw new HarnessError(
        'conflict',
        `task "${input.taskId}" is archived; archived work keeps its historical review and cannot start a new one`,
      )
    }
    if (task.status === 'done' || task.status === 'cancelled') {
      throw new HarnessError(
        'conflict',
        `task "${input.taskId}" is ${task.status}; reopen it before starting a review`,
      )
    }
    const active = this.findByTask(input.taskId)
    const history = this.reviewsForTask(input.taskId)
    const latest = history.at(-1) ?? null
    const fallback = active ?? latest
    const currentSpecHash = hashReviewSpec(task.spec)
    const currentCriteriaHash = task.criteria_hash
    const currentRequirementsDigest = this.currentRequirementsHash(input.taskId)
    const currentReadinessRevision = this.latestReadinessRevision(input.taskId)
    if (input.changedPaths !== undefined) validatePaths(input.changedPaths)
    const specChanged =
      active !== null &&
      !active.legacy &&
      (active.taskSpecHash === null || active.taskSpecHash.toLowerCase() !== currentSpecHash)
    const readinessChanged =
      active !== null && !active.legacy && active.readinessRevision !== currentReadinessRevision
    const criteriaChanged =
      active !== null && !active.legacy && (active.criteriaHash ?? '') !== currentCriteriaHash
    const requirementsChanged =
      active !== null &&
      !active.legacy &&
      active.requirementsHash !== null &&
      active.requirementsHash !== currentRequirementsDigest
    const changedPathsChanged =
      active !== null &&
      input.changedPaths !== undefined &&
      !samePathSet(active.changedPaths, input.changedPaths)
    const cyclePlan =
      active === null
        ? { newCycle: true, reason: 'no-active' as const }
        : reviewNeedsNewCycle({
            existing: { legacy: active.legacy, phase: active.phase },
            specChanged,
            readinessChanged: readinessChanged || criteriaChanged || requirementsChanged,
            changedPathsChanged,
          })
    const sameCycle = active !== null && !cyclePlan.newCycle
    let transition: ReturnType<typeof planReviewStartTransition> | null = null
    if (active !== null && !cyclePlan.newCycle) {
      const existingReview = active
      const candidates =
        existingReview.phase === 'hunting' || existingReview.phase === 'refuting'
          ? this.findings(existingReview.ref).filter((finding) => finding.status === 'candidate')
          : []
      const unresolved = this.findings(existingReview.ref).filter((finding) =>
        isOpenFindingStatus(finding.status),
      )
      const fixesInCurrentRound = this.findings(existingReview.ref).filter(
        (finding) => finding.fixedRound === existingReview.round,
      ).length
      transition = planReviewStartTransition({
        existing: {
          ref: existingReview.ref,
          phase: existingReview.phase,
          round: existingReview.round,
          verificationOnly: existingReview.verificationOnly,
        },
        candidateCount: candidates.length,
        unresolvedCount: unresolved.length,
        hasRoundActivity: this.hasRoundActivity(existingReview.ref, existingReview.round),
        fixesInCurrentRound,
      })
      if (transition.action === 'reject') {
        throw new HarnessError(transition.code, transition.message)
      }
      if (transition.action === 'create-cycle') {
        throw new HarnessError('invalid', 'review cycle state is inconsistent; retry review_start')
      }
    }
    const verificationOnly =
      active?.verificationOnly === true ||
      (transition !== null &&
        transition.action === 'advance-round' &&
        transition.verificationOnly === true)
    const baseRefInput =
      optionalStrictText(input.baseRef, 'baseRef', MAX_REVIEW_HEAD_LENGTH) ?? null
    const baseShaInput =
      optionalStrictText(input.baseSha, 'baseSha', MAX_REVIEW_HEAD_LENGTH) ?? null
    const headShaInput =
      optionalStrictText(input.headSha, 'headSha', MAX_REVIEW_HEAD_LENGTH) ?? null
    const diffHashInput =
      optionalStrictText(input.diffHash, 'diffHash', MAX_REVIEW_HEAD_LENGTH) ?? null
    const justificationInput = optional(
      input.riskJustification,
      'riskJustification',
      MAX_REVIEW_JUSTIFICATION_LENGTH,
    )
    const riskResolution = resolveReviewRisk({
      requestedRisk: input.risk,
      changedPaths: input.changedPaths,
      linesChanged: input.linesChanged,
      baseline:
        fallback === null
          ? null
          : {
              risk: fallback.risk,
              changedPaths: fallback.changedPaths,
              linesChanged: fallback.linesChanged,
              riskJustification: fallback.riskJustification,
            },
      justification: justificationInput,
      sameCycle,
    })
    if (!riskResolution.ok) {
      throw new HarnessError(riskResolution.code, riskResolution.message)
    }
    const { risk, changedPaths, linesChanged, riskJustification } = riskResolution
    if (riskPolicy(risk).requiresReadiness && this.readinessGate === 'enforce') {
      const readinessGap = this.readinessRequirementGapFor({
        task,
        currentSpecHash,
        currentCriteriaHash,
        currentRequirementsDigest,
      })
      if (readinessGap === 'missing') {
        throw new HarnessError(
          'readiness-required',
          `risk "${risk}" requires a readiness drill before review_start; record one with readiness_set`,
        )
      }
      if (readinessGap === 'stale') {
        throw new HarnessError(
          'readiness-stale',
          `risk "${risk}" requires a current readiness drill before review_start; re-record it with readiness_set`,
        )
      }
    }
    const oracleInput =
      input.oracle !== undefined
        ? input.oracle.trim()
        : ((sameCycle ? active?.oracle : null) ?? task.spec).trim()
    const oracle = oracleInput
    const reviewerSelection = resolveReviewers({
      inputReviewer: input.reviewer,
      inputReviewers: input.reviewers,
      sameCycle,
      active,
      latest,
    })
    const reviewer = reviewerSelection.reviewer
    const reviewers = reviewerSelection.reviewers
    const freshContext = verificationOnly
      ? input.freshContext === true
      : (input.freshContext ?? (sameCycle ? (active?.freshContext ?? false) : false))
    const requirement = validateReviewStartRequirements({
      taskStatus: task.status as 'todo' | 'in-progress' | 'blocked' | 'done' | 'cancelled',
      risk,
      oracle,
      reviewer,
      reviewers: reviewerSelection.additionalReviewers,
      freshContext,
      verificationOnly,
    })
    if (!requirement.ok) {
      throw new HarnessError(
        requirement.code,
        requirement.code === 'invalid' && requirement.message.startsWith('task must be')
          ? `task "${input.taskId}" must be in-progress before review_start; it is ${task.status}`
          : requirement.message,
      )
    }
    if (risk !== 'exempt') assertMaxLength(oracle, 'oracle', MAX_REVIEW_ORACLE_LENGTH)
    const at = nowIso()
    if (active === null || cyclePlan.newCycle) {
      if (history.length > 0) {
        const previousReview = history.at(-1) as Review
        if (
          previousReview.verificationOnly &&
          !previousReview.legacy &&
          (cyclePlan.reason === 'scope-change' ||
            cyclePlan.reason === 'paths-changed' ||
            !samePathSet(previousReview.changedPaths, changedPaths) ||
            previousReview.readinessRevision !== currentReadinessRevision ||
            (previousReview.taskSpecHash !== null &&
              previousReview.taskSpecHash.toLowerCase() !== currentSpecHash.toLowerCase()) ||
            (previousReview.criteriaHash ?? '') !== currentCriteriaHash ||
            (previousReview.requirementsHash !== null &&
              previousReview.requirementsHash !== currentRequirementsDigest))
        ) {
          throw new HarnessError(
            'review-round-cap',
            `${previousReview.ref} already used its single verification-only pass and scope changed afterward; escalate with a decision or split the task instead of starting another discovery cycle`,
          )
        }
        if (headShaInput !== null && previousReview.headSha === headShaInput) {
          throw new HarnessError(
            'invalid',
            `new review cycle requires a fresh headSha distinct from the previous cycle (${previousReview.headSha}); supply the new reviewed head`,
          )
        }
        if (diffHashInput !== null && previousReview.diffHash === diffHashInput) {
          throw new HarnessError(
            'invalid',
            `new review cycle requires a fresh diffHash distinct from the previous cycle (${previousReview.diffHash}); supply the new reviewed diff`,
          )
        }
      }
      if (active !== null) {
        const reason =
          cyclePlan.reason === 'legacy'
            ? 'legacy review without a snapshot; superseded by a new review cycle'
            : cyclePlan.reason === 'paths-changed'
              ? 'changed paths after verification; superseded by a new review cycle'
              : 'task spec or readiness changed after the review snapshot; superseded by a new review cycle'
        this.revokeReview.run(at, reason, at, active.ref)
      }
      const ref = this.allocateRef()
      const cycle = nextCycleNumber(history.map((review) => review.cycle))
      this.insertReview.run(
        ref,
        input.taskId,
        cycle,
        1,
        'hunting',
        risk,
        baseRefInput,
        baseShaInput,
        headShaInput,
        diffHashInput,
        JSON.stringify(changedPaths),
        oracle,
        reviewer,
        JSON.stringify(reviewers),
        freshContext ? 1 : 0,
        null,
        null,
        null,
        currentSpecHash,
        task.spec,
        currentCriteriaHash,
        currentRequirementsDigest,
        currentReadinessRevision,
        linesChanged,
        riskJustification,
        0,
        0,
        null,
        null,
        at,
        at,
        null,
      )
      return this.get(ref)
    }
    const existing = active as Review
    const planned = transition
    if (planned === null) {
      throw new HarnessError('invalid', 'review cycle state is inconsistent; retry review_start')
    }
    const round = planned.action === 'advance-round' ? planned.round : existing.round
    this.updateReview.run(
      round,
      planned.action === 'update-current' ? existing.phase : 'hunting',
      risk,
      baseRefInput ?? existing.baseRef,
      baseShaInput ?? existing.baseSha,
      headShaInput ?? existing.headSha,
      diffHashInput ?? existing.diffHash,
      JSON.stringify(changedPaths),
      linesChanged,
      oracle,
      reviewer,
      freshContext ? 1 : 0,
      planned.action === 'update-current' ? existing.summary : null,
      planned.action === 'update-current' ? existing.verdict : null,
      planned.action === 'update-current' ? existing.decisionRef : null,
      at,
      planned.action === 'update-current' ? existing.closedAt : null,
      existing.ref,
    )
    this.updateStartMeta.run(
      JSON.stringify(reviewers),
      existing.verificationOnly || verificationOnly ? 1 : 0,
      existing.ref,
    )
    this.updateRiskJustification.run(riskJustification, existing.ref)
    return this.get(existing.ref)
  }

  revokeActive(
    taskId: string,
    reason = 'task reopened; previous review approval is revoked',
  ): Review | null {
    const active = this.findByTask(taskId)
    if (active === null) return null
    const at = nowIso()
    const trimmed = reason.trim()
    this.revokeReview.run(
      at,
      trimmed.length === 0 ? 'task reopened; previous review approval is revoked' : trimmed,
      at,
      active.ref,
    )
    return this.get(active.ref)
  }

  reopen(taskId: string): Review | null {
    return this.revokeActive(taskId, 'task reopened; previous review approval is revoked')
  }

  recordFindings(
    ref: string,
    inputs: readonly FindingInput[],
  ): {
    reviewRef: string
    recorded: ReviewFindingDetail[]
    duplicates: { fingerprint: string; findingId: number; status: FindingStatus }[]
  } {
    const review = this.get(ref)
    this.assertPhase(review, ['hunting'], 'record findings')
    if (review.verificationOnly) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} round ${review.round} is a verification-only pass; it cannot record new findings — any new material finding requires escalation or splitting the task`,
      )
    }
    if (inputs.length === 0) {
      throw new HarnessError('invalid', 'record at least one finding')
    }
    const existingByFingerprint = new Map(
      this.findings(ref).map((finding) => [finding.fingerprint, finding] as const),
    )
    const recorded: ReviewFindingDetail[] = []
    const duplicates: { fingerprint: string; findingId: number; status: FindingStatus }[] = []
    let seq = this.findings(ref).reduce((max, finding) => Math.max(max, finding.seq), 0)
    const at = nowIso()
    for (const input of inputs) {
      const finding = validateFinding(input)
      const fingerprint = input.fingerprint ?? fingerprintOf(finding)
      assertMaxLength(fingerprint, 'fingerprint', 64)
      const existing = existingByFingerprint.get(fingerprint)
      if (existing !== undefined) {
        duplicates.push({
          fingerprint,
          findingId: existing.id,
          status: existing.status,
        })
        continue
      }
      seq += 1
      this.insertFinding.run(
        ref,
        review.round,
        seq,
        fingerprint,
        finding.classKey ?? null,
        finding.lens,
        finding.severityHint ?? 'minor',
        finding.title,
        finding.file,
        finding.line,
        finding.claim,
        finding.failureMode,
        finding.evidence,
        finding.introducedByDiff === false ? 0 : 1,
        0.5,
        at,
        at,
      )
      const row = this.db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }
      const created = this.finding(row.id)
      existingByFingerprint.set(fingerprint, created)
      recorded.push(this.findingDetail(created))
    }
    this.touchReviewStmt.run(nowIso(), ref)
    return { reviewRef: ref, recorded, duplicates }
  }

  refute(
    ref: string,
    inputs: readonly RefutationInput[],
  ): { reviewRef: string; findings: ReviewFindingDetail[] } {
    const review = this.get(ref)
    this.assertPhase(review, ['hunting', 'refuting'], 'refute findings')
    if (inputs.length === 0) {
      throw new HarnessError('invalid', 'record at least one refutation')
    }
    const touched = new Set<number>()
    const at = nowIso()
    for (const input of inputs) {
      const finding = this.finding(input.findingId)
      if (finding.reviewRef !== ref) {
        throw new HarnessError('not-found', `finding ${input.findingId} does not belong to ${ref}`)
      }
      if (!isRefutableFindingStatus(finding.status)) {
        throw new HarnessError(
          'conflict',
          `finding ${finding.seq} is already ${finding.status}; refutation is closed`,
        )
      }
      const refuter = assertString(input.refuter, 'refuter', 200)
      const reasoning = assertString(input.reasoning, 'reasoning', MAX_REFUTATION_REASONING_LENGTH)
      const killStrategy = assertString(
        input.killStrategy,
        'killStrategy',
        MAX_REFUTATION_KILL_STRATEGY_LENGTH,
      )
      const evidence = assertString(input.evidence, 'evidence', MAX_FINDING_EVIDENCE_LENGTH)
      const severity = input.severity ?? finding.severity
      const oneFact = optional(
        input.oneFactThatWouldOverturn,
        'oneFactThatWouldOverturn',
        MAX_FINDING_CLAIM_LENGTH,
      )
      const repro = optional(input.repro, 'repro', MAX_REFUTATION_REPRO_LENGTH)
      this.upsertRefutation.run(
        ref,
        finding.id,
        finding.round,
        refuter,
        input.verdict,
        reasoning,
        killStrategy,
        evidence,
        severity,
        oneFact,
        repro,
        at,
      )
      this.recomputeFinding(finding.id)
      touched.add(finding.id)
    }
    if (review.phase === 'hunting') {
      this.updateReview.run(
        review.round,
        'refuting',
        review.risk,
        review.baseRef,
        review.baseSha,
        review.headSha,
        review.diffHash,
        JSON.stringify(review.changedPaths),
        review.linesChanged,
        review.oracle,
        review.reviewer,
        review.freshContext ? 1 : 0,
        review.summary,
        review.verdict,
        review.decisionRef,
        nowIso(),
        review.closedAt,
        review.ref,
      )
    }
    this.touchReviewStmt.run(nowIso(), ref)
    return {
      reviewRef: ref,
      findings: [...touched].map((id) => this.findingDetail(this.finding(id))),
    }
  }

  resolve(
    ref: string,
    inputs: readonly ResolutionInput[],
  ): { reviewRef: string; findings: ReviewFindingDetail[] } {
    const review = this.get(ref)
    if (review.verificationOnly && inputs.some((input) => input.status === 'fixed')) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} round ${review.round} is a verification-only pass; it cannot record further fixes — escalate or split the task instead of another discovery pass`,
      )
    }
    this.assertPhase(review, ['refuting', 'fixing'], 'resolve findings')
    if (inputs.length === 0) {
      throw new HarnessError('invalid', 'record at least one resolution')
    }
    const touched = new Set<number>()
    const at = nowIso()
    for (const input of inputs) {
      const finding = this.finding(input.findingId)
      if (finding.reviewRef !== ref) {
        throw new HarnessError('not-found', `finding ${input.findingId} does not belong to ${ref}`)
      }
      if (!isResolvableFindingStatus(finding.status)) {
        throw new HarnessError(
          'conflict',
          `finding ${finding.seq} is ${finding.status}; only confirmed or plausible findings can be resolved`,
        )
      }
      const reason = assertString(input.reason, 'reason', MAX_FINDING_RESOLUTION_LENGTH)
      let resolution = reason
      let decisionRef: string | null = null
      let classScan: string | null = finding.classScan
      let fixedRound: number | null = finding.fixedRound
      if (input.status === 'fixed') {
        const evidence = assertString(input.evidence, 'evidence', MAX_FINDING_EVIDENCE_LENGTH)
        resolution = `${reason} | ${evidence}`
        fixedRound = review.round
        if (isHighSeverity(finding.severity)) {
          classScan = assertString(input.classScan, 'classScan', MAX_FINDING_CLASS_SCAN_LENGTH)
        } else {
          classScan =
            optional(input.classScan, 'classScan', MAX_FINDING_CLASS_SCAN_LENGTH) ?? classScan
        }
      } else if (input.status === 'waived') {
        decisionRef = requireDecision(this.db, input.decisionRef)
        resolution = `${reason} | decision:${decisionRef}`
      } else if (input.status === 'rejected') {
        if (isHighSeverity(finding.severity)) {
          decisionRef = requireDecision(this.db, input.decisionRef)
        }
      } else if (input.status === 'duplicate') {
        if (input.duplicateOf === undefined) {
          throw new HarnessError('invalid', 'duplicate resolutions require duplicateOf')
        }
        const original = this.finding(input.duplicateOf)
        if (original.reviewRef !== ref) {
          throw new HarnessError(
            'invalid',
            `duplicateOf finding ${input.duplicateOf} is not in ${ref}`,
          )
        }
        resolution = `duplicate of #${original.seq}: ${reason}`
      } else if (input.status === 'pre-existing') {
        if (finding.introducedByDiff) {
          throw new HarnessError(
            'invalid',
            `finding ${finding.seq} was marked as introduced by this diff; pre-existing is not a valid resolution`,
          )
        }
        const evidence = assertString(input.evidence, 'evidence', MAX_FINDING_EVIDENCE_LENGTH)
        resolution = `${reason} | ${evidence}`
      }
      this.updateFinding.run(
        finding.severity,
        input.status,
        finding.refuter,
        finding.rebuttal,
        finding.votesFor,
        finding.votesAgainst,
        finding.oneFactThatWouldOverturn,
        finding.confidence,
        classScan,
        resolution,
        decisionRef,
        fixedRound,
        at,
        at,
        finding.id,
      )
      touched.add(finding.id)
    }
    if (review.phase === 'refuting') {
      this.updateReview.run(
        review.round,
        'fixing',
        review.risk,
        review.baseRef,
        review.baseSha,
        review.headSha,
        review.diffHash,
        JSON.stringify(review.changedPaths),
        review.linesChanged,
        review.oracle,
        review.reviewer,
        review.freshContext ? 1 : 0,
        review.summary,
        review.verdict,
        review.decisionRef,
        nowIso(),
        review.closedAt,
        review.ref,
      )
    }
    this.touchReviewStmt.run(nowIso(), ref)
    return {
      reviewRef: ref,
      findings: [...touched].map((id) => this.findingDetail(this.finding(id))),
    }
  }

  recordChecks(ref: string, inputs: readonly CheckInput[]): ReviewCheck[] {
    const review = this.get(ref)
    this.assertOpen(review, 'record checks')
    if (inputs.length === 0) {
      throw new HarnessError('invalid', 'record at least one check')
    }
    const at = nowIso()
    const recorded: ReviewCheck[] = []
    for (const input of inputs) {
      const name = assertString(input.name, 'check name', MAX_CHECK_NAME_LENGTH)
      const command = assertString(input.command, 'check command', MAX_CHECK_COMMAND_LENGTH)
      if (!Number.isSafeInteger(input.exitCode)) {
        throw new HarnessError('invalid', 'check exitCode must be an integer')
      }
      const outputDigest = optional(input.outputDigest, 'outputDigest', MAX_CHECK_DIGEST_LENGTH)
      const outputExcerpt = optional(input.outputExcerpt, 'outputExcerpt', MAX_CHECK_OUTPUT_LENGTH)
      const checkHead = optionalStrictText(input.headSha, 'check headSha', MAX_REVIEW_HEAD_LENGTH)
      const checkDiff = optionalStrictText(input.diffHash, 'check diffHash', MAX_REVIEW_HEAD_LENGTH)
      const headSha = checkHead !== undefined ? checkHead : review.headSha
      const diffHash = checkDiff !== undefined ? checkDiff : review.diffHash
      this.insertCheck.run(
        ref,
        review.round,
        name,
        command,
        input.exitCode,
        outputDigest,
        outputExcerpt,
        headSha,
        diffHash,
        at,
      )
      const row = this.db.prepare('SELECT last_insert_rowid() AS id').get() as { id: number }
      recorded.push(this.check(row.id))
    }
    this.touchReviewStmt.run(nowIso(), ref)
    return recorded
  }

  recordCriteria(
    ref: string,
    inputs: readonly CriterionVerifyInput[],
  ): { reviewRef: string; criteria: ReviewCriteriaAssessment } {
    const review = this.get(ref)
    this.assertOpen(review, 'verify criteria')
    if (inputs.length === 0) {
      throw new HarnessError('invalid', 'record at least one criterion verification')
    }
    const at = nowIso()
    for (const input of inputs) {
      const criterionRef = normalizeCriterionRef(input.criterionRef)
      if (this.selectTaskCriterion.get(review.taskId, criterionRef) === undefined) {
        throw new HarnessError(
          'not-found',
          `criterion "${criterionRef}" does not exist on task "${review.taskId}"`,
        )
      }
      if (input.status !== 'verified' && input.status !== 'unverified') {
        throw new HarnessError('invalid', 'criterion status must be "verified" or "unverified"')
      }
      const evidence = assertString(
        input.evidence,
        'criterion evidence',
        MAX_FINDING_EVIDENCE_LENGTH,
      )
      const decisionRef =
        input.decisionRef === undefined ? null : requireDecision(this.db, input.decisionRef)
      this.upsertReviewCriterion.run(
        ref,
        criterionRef,
        review.round,
        input.status,
        evidence,
        decisionRef,
        at,
        at,
      )
    }
    this.touchReviewStmt.run(nowIso(), ref)
    return { reviewRef: ref, criteria: this.criteriaAssessment(review) }
  }

  recordCoverage(ref: string, inputs: readonly CoverageInput[]): ReviewCoverage[] {
    const review = this.get(ref)
    this.assertOpen(review, 'record coverage')
    if (inputs.length === 0) {
      throw new HarnessError('invalid', 'record at least one coverage row')
    }
    const at = nowIso()
    const recorded: ReviewCoverage[] = []
    for (const input of inputs) {
      const filesExamined = assertString(
        input.filesExamined,
        'filesExamined',
        MAX_COVERAGE_FILES_LENGTH,
      )
      const evidence = assertString(
        input.evidence,
        'coverage evidence',
        MAX_FINDING_EVIDENCE_LENGTH,
      )
      this.upsertCoverage.run(
        ref,
        review.round,
        input.lens,
        filesExamined,
        input.result,
        evidence,
        at,
        at,
      )
      const row = this.db
        .prepare('SELECT * FROM review_coverage WHERE review_ref = ? AND round = ? AND lens = ?')
        .get(ref, review.round, input.lens) as unknown as CoverageRow
      recorded.push(toCoverage(row))
    }
    this.touchReviewStmt.run(nowIso(), ref)
    return recorded
  }

  close(ref: string, input: CloseReviewInput = {}): ReviewDetail {
    const review = this.get(ref)
    const headInput = optionalStrictText(input.headSha, 'headSha', MAX_REVIEW_HEAD_LENGTH)
    const diffInput = optionalStrictText(input.diffHash, 'diffHash', MAX_REVIEW_HEAD_LENGTH)
    const at = nowIso()
    if (review.revokedAt !== null) {
      const reason = review.revokedReason === null ? '' : `: ${review.revokedReason}`
      throw new HarnessError(
        'review-stale',
        `${ref} was revoked${reason}; start a new review cycle with review_start(taskId:"${review.taskId}")`,
      )
    }
    const { row: task, summary: taskSummary } = this.taskInfo(review.taskId)
    const snapshot = reviewSnapshotBlockers({
      review,
      currentTaskId: task?.id,
      currentSpec: task?.spec,
      currentCriteriaHash: task?.criteria_hash,
      currentRequirementsHash: this.currentRequirementsHash(review.taskId),
      currentReadinessRevision: this.latestReadinessRevision(review.taskId),
      requirementsStale: this.requirementSnapshotStale(review),
      historicalTask: taskSummary.historical,
    })
    const firstSnapshot = snapshot[0]
    if (firstSnapshot !== undefined) {
      throw new HarnessError(firstSnapshot.code, firstSnapshot.message)
    }
    if (input.verdict === 'exempt' || review.phase === 'escalated') {
      const firstPolicy = reviewPolicyBlockers(review)[0]
      if (firstPolicy !== undefined) {
        throw new HarnessError(firstPolicy.code, firstPolicy.message)
      }
    }
    if (review.phase === 'escalated') {
      if (input.verdict !== 'exempt') {
        throw new HarnessError(
          'review-open',
          `${ref} is escalated; a decision can close it as exempt, or split the task`,
        )
      }
      const decisionRef = requireDecision(this.db, input.decisionRef)
      const summary =
        optional(input.summary, 'summary', MAX_REVIEW_SUMMARY_LENGTH) ??
        `Escalation waived by ${decisionRef}`
      assertSummaryDecisionConsistency(summary, decisionRef)
      this.updateReview.run(
        review.round,
        'waived',
        review.risk,
        review.baseRef,
        review.baseSha,
        headInput ?? review.headSha,
        diffInput ?? review.diffHash,
        JSON.stringify(review.changedPaths),
        review.linesChanged,
        review.oracle,
        review.reviewer,
        review.freshContext ? 1 : 0,
        summary,
        'exempt',
        decisionRef,
        at,
        at,
        ref,
      )
      return this.detail(ref)
    }
    if (isFinalPhase(review.phase)) {
      throw new HarnessError('conflict', `${ref} is already ${review.phase}`)
    }
    if (input.verdict === 'exempt') {
      const findings = this.findings(ref)
      if (findings.length > 0) {
        throw new HarnessError(
          'invalid',
          'an exempt review cannot carry findings; record the reason as an exemption instead',
        )
      }
      const requiresDecision = requiresDecisionForExempt(review.risk)
      const decisionRef = requiresDecision ? requireDecision(this.db, input.decisionRef) : null
      const reason = assertString(input.summary, 'summary', MAX_REVIEW_SUMMARY_LENGTH)
      assertSummaryDecisionConsistency(reason, decisionRef)
      const summary = decisionRef === null ? reason : `${reason} | decision:${decisionRef}`
      this.updateReview.run(
        review.round,
        'waived',
        review.risk,
        review.baseRef,
        review.baseSha,
        headInput ?? review.headSha,
        diffInput ?? review.diffHash,
        JSON.stringify(review.changedPaths),
        review.linesChanged,
        review.oracle,
        review.reviewer,
        review.freshContext ? 1 : 0,
        summary,
        'exempt',
        decisionRef,
        at,
        at,
        ref,
      )
      return this.detail(ref)
    }
    if (input.verdict === 'escalated') {
      const summary = assertString(input.summary, 'summary', MAX_REVIEW_SUMMARY_LENGTH)
      this.updateReview.run(
        review.round,
        'escalated',
        review.risk,
        review.baseRef,
        review.baseSha,
        headInput ?? review.headSha,
        diffInput ?? review.diffHash,
        JSON.stringify(review.changedPaths),
        review.linesChanged,
        review.oracle,
        review.reviewer,
        review.freshContext ? 1 : 0,
        summary,
        'escalated',
        null,
        at,
        at,
        ref,
      )
      return this.detail(ref)
    }
    if (review.risk === 'exempt') {
      throw new HarnessError(
        'invalid',
        'exempt reviews must close with verdict "exempt" and a summary',
      )
    }
    if (review.oracle.trim().length === 0) {
      throw new HarnessError('invalid', `${ref} has no oracle; restart the review with one`)
    }
    if (
      review.risk === 'trivial' &&
      (optional(input.summary, 'summary', MAX_REVIEW_SUMMARY_LENGTH) ?? review.summary ?? '').trim()
        .length === 0
    ) {
      throw new HarnessError(
        'invalid',
        `${ref} is trivial risk; close with a concise self-review summary in summary`,
      )
    }
    const previous = review.cycle > 1 ? this.previousCycleReview(review) : null
    if (
      review.headSha === null &&
      headInput !== undefined &&
      previous !== null &&
      previous.headSha === headInput
    ) {
      throw new HarnessError(
        'review-stale',
        `${ref} is a new review cycle; headSha "${headInput}" belongs to previous cycle ${previous.ref} — pass a fresh reviewed headSha`,
      )
    }
    if (
      review.diffHash === null &&
      diffInput !== undefined &&
      previous !== null &&
      previous.diffHash === diffInput
    ) {
      throw new HarnessError(
        'review-stale',
        `${ref} is a new review cycle; diffHash "${diffInput}" belongs to previous cycle ${previous.ref} — pass a fresh diffHash`,
      )
    }
    const headSha = headInput ?? review.headSha
    if (review.headSha !== null && headInput !== undefined && headInput !== review.headSha) {
      throw new HarnessError(
        'review-stale',
        `${ref} was reviewed at ${review.headSha}; close reports ${headInput} — restart the review on the new head`,
      )
    }
    if (headSha === null) {
      throw new HarnessError(
        'review-stale',
        `${ref} has no reviewed head; pass headSha to review_start or review_close`,
      )
    }
    if (
      previous !== null &&
      previous.diffHash !== null &&
      review.diffHash === null &&
      diffInput === undefined
    ) {
      throw new HarnessError(
        'review-stale',
        `${ref} is a new review cycle; pass a fresh diffHash for the reviewed delta (previous cycle ${previous.ref} used ${previous.diffHash})`,
      )
    }
    const diffHash = diffInput ?? review.diffHash
    if (review.diffHash !== null && diffInput !== undefined && diffInput !== review.diffHash) {
      throw new HarnessError(
        'review-stale',
        `${ref} was reviewed with diff ${review.diffHash}; close reports ${diffInput}`,
      )
    }
    const findings = this.findings(ref)
    const open = findings.filter((finding) => isOpenFindingStatus(finding.status))
    if (open.length > 0) {
      const sample = open
        .slice(0, 5)
        .map((finding) => `${ref}#${finding.seq} (${finding.severity}, ${finding.status})`)
        .join(', ')
      throw new HarnessError(
        'review-open',
        `${ref} has ${open.length} open finding(s): ${sample}. Fix, waive or reject each before closing`,
      )
    }
    const fixedRound = findings.reduce(
      (max, finding) => (finding.fixedRound === null ? max : Math.max(max, finding.fixedRound)),
      0,
    )
    if (fixedRound >= review.round) {
      throw new HarnessError(
        'review-open',
        `${ref} has fixes recorded in round ${fixedRound}; start a re-review round and verify the delta before closing`,
      )
    }
    const evidence = this.evidenceForReview(review, {
      reviewedHeadSha: headSha,
      reviewedDiffHash: diffHash,
      requiresVerification: true,
    })
    const firstEvidence = evidence.blockers[0]
    if (firstEvidence !== undefined) {
      throw new HarnessError(firstEvidence.code, firstEvidence.message)
    }
    const verdict = reviewVerdictForFindings(findings)
    this.updateReview.run(
      review.round,
      'verified',
      review.risk,
      review.baseRef,
      review.baseSha,
      headSha,
      diffHash,
      JSON.stringify(review.changedPaths),
      review.linesChanged,
      review.oracle,
      review.reviewer,
      review.freshContext ? 1 : 0,
      optional(input.summary, 'summary', MAX_REVIEW_SUMMARY_LENGTH) ?? review.summary,
      verdict,
      null,
      at,
      at,
      ref,
    )
    return this.detail(ref)
  }

  assess(
    taskId: string,
    headSha?: string,
    requireHead = false,
    diffHash?: string,
    nextSpec?: string,
  ): ReviewAssessment {
    const normalizedHead = optionalStrictText(headSha, 'headSha', MAX_REVIEW_HEAD_LENGTH)
    const normalizedDiff = optionalStrictText(diffHash, 'diffHash', MAX_REVIEW_HEAD_LENGTH)
    const review = this.findByTask(taskId) ?? this.findLatestByTask(taskId)
    if (review === null) {
      const task = this.taskSummaryForTaskId(taskId)
      return {
        review: null,
        task,
        blockers: assessReviewGate({
          taskId,
          review: null,
          openFindings: [],
          headSha: normalizedHead,
          diffHash: normalizedDiff,
          requireHead,
          historicalTask: task?.historical,
        }),
      }
    }
    return this.assessReview(review, normalizedHead, requireHead, normalizedDiff, nextSpec)
  }

  assertCanComplete(
    taskId: string,
    headSha?: string,
    diffHash?: string,
    nextSpec?: string,
  ): ReviewAssessment {
    const assessment = this.assess(taskId, headSha, true, diffHash, nextSpec)
    if (this.gateMode !== 'enforce') return assessment
    const first = assessment.blockers[0]
    if (first !== undefined) throw new HarnessError(first.code, first.message)
    return assessment
  }

  summaryForTask(taskId: string): ReviewSummary | null {
    const review = this.findByTask(taskId) ?? this.findLatestByTask(taskId)
    if (review === null) return null
    const openFindings = this.findings(review.ref).filter((finding) =>
      isOpenFindingStatus(finding.status),
    ).length
    const assessment = this.assessReview(
      review,
      review.headSha ?? undefined,
      true,
      review.diffHash ?? undefined,
    )
    return {
      ref: review.ref,
      taskId: review.taskId,
      cycle: review.cycle,
      round: review.round,
      phase: review.phase,
      risk: review.risk,
      verdict: review.verdict,
      openFindings,
      canComplete: this.gateMode === 'off' ? true : assessment.blockers.length === 0,
    }
  }

  summary(): ReviewOverview {
    const row = this.db
      .prepare(
        `SELECT
           (SELECT COUNT(*) FROM reviews
            WHERE revoked_at IS NULL AND phase IN ('hunting', 'refuting', 'fixing')) AS open,
           (SELECT COUNT(*) FROM reviews
            WHERE verdict IN ('verified', 'verified-with-waivers')) AS verified,
           (SELECT COUNT(*) FROM reviews WHERE phase = 'escalated') AS escalated,
           (SELECT COUNT(*) FROM review_findings
            WHERE status IN ('candidate', 'confirmed', 'plausible')) AS findings_open,
           (SELECT COUNT(*) FROM review_findings WHERE status = 'waived') AS waivers,
           (SELECT COUNT(*) FROM tasks t
            WHERE t.status = 'done'
              AND t.archived_at IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM reviews r
                WHERE r.task_id = t.id
                  AND r.revoked_at IS NULL
                  AND r.legacy = 0
                  AND r.verdict IN ('verified', 'verified-with-waivers', 'exempt')
              )) AS done_without_review`,
      )
      .get() as {
      open: number
      verified: number
      escalated: number
      findings_open: number
      waivers: number
      done_without_review: number
    }
    return {
      open: row.open,
      verified: row.verified,
      escalated: row.escalated,
      findingsOpen: row.findings_open,
      waivers: row.waivers,
      doneWithoutReview: row.done_without_review,
    }
  }

  health(): ReviewHealth {
    const overview = this.summary()
    const reviews = this.listAll()
    const open = reviews.filter((review) => review.revokedAt === null && isOpenPhase(review.phase))
    const stale = open.filter((review) => {
      const age = Date.now() - Date.parse(review.updatedAt)
      return Number.isFinite(age) && age > STALE_REVIEW_DAYS * 24 * 60 * 60 * 1000
    })
    const unrefuted = this.db
      .prepare("SELECT COUNT(*) AS n FROM review_findings WHERE status = 'candidate'")
      .get() as { n: number }
    const waiversWithoutDecision = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM review_findings WHERE status = 'waived' AND decision_ref IS NULL",
      )
      .get() as { n: number }
    const roundCapHits = open.filter((review) => review.round >= MAX_REVIEW_ROUNDS).length
    const coverageDetails: string[] = []
    const findingsCoverageDetails: string[] = []
    const decisionDetails: string[] = []
    const checkDetails: string[] = []
    let missingChecks = 0
    let failedChecks = 0
    let staleChecks = 0
    let readinessGaps = 0
    for (const review of reviews) {
      if (review.revokedAt !== null || review.legacy) continue
      if (this.readinessRequirementGap(review) !== null) readinessGaps += 1
      const evidence = this.evidenceForReview(review)
      missingChecks += evidence.missingChecks.length
      failedChecks += evidence.failedChecks.length
      staleChecks += evidence.staleChecks.length
      for (const message of [
        ...evidence.checkGaps.map((gap) => gap.message),
        ...evidence.promised
          .filter((entry) => entry.state !== 'satisfied' && entry.reason !== null)
          .map((entry) => entry.reason as string),
      ]) {
        if (!checkDetails.includes(message)) checkDetails.push(message)
      }
      for (const gap of evidence.coverageGaps) {
        coverageDetails.push(gap.message)
      }
      for (const message of evidence.coverageFindingsGaps) {
        findingsCoverageDetails.push(message)
      }
      for (const message of evidence.decisionGaps) {
        decisionDetails.push(message)
      }
    }
    const openFindingDetails = this.db
      .prepare(
        "SELECT review_ref, seq, severity, status FROM review_findings WHERE status IN ('candidate', 'confirmed', 'plausible') ORDER BY id ASC LIMIT 20",
      )
      .all() as unknown as {
      review_ref: string
      seq: number
      severity: string
      status: string
    }[]
    return {
      ...overview,
      staleReviews: stale.length,
      unrefutedFindings: unrefuted.n,
      waiversWithoutDecision: waiversWithoutDecision.n,
      roundCapHits,
      coverageGaps: coverageDetails.length,
      checkGaps: missingChecks + failedChecks + staleChecks,
      missingChecks,
      failedChecks,
      staleChecks,
      findingsCoverageGaps: findingsCoverageDetails.length,
      exceptionGaps: decisionDetails.length,
      readinessGaps,
      evidenceMode: reconciliationMode(this.gateMode, this.readinessGate),
      samples: {
        staleReviews: stale.slice(0, 20).map((review) => review.ref),
        openFindings: openFindingDetails.map(
          (finding) =>
            `${finding.review_ref}#${finding.seq} (${finding.severity}, ${finding.status})`,
        ),
        coverageGaps: coverageDetails.slice(0, 20),
        checkGaps: checkDetails.slice(0, 20),
        findingsCoverageGaps: findingsCoverageDetails.slice(0, 20),
        exceptionGaps: decisionDetails.slice(0, 20),
      },
    }
  }

  get(ref: string): Review {
    const row = this.selectByRef.get(ref) as unknown as ReviewRow
    if (row === undefined) {
      throw new HarnessError('not-found', `review "${ref}" does not exist`)
    }
    return toReview(row)
  }

  findByTask(taskId: string): Review | null {
    const row = this.selectByTask.get(taskId) as unknown as ReviewRow
    return row === undefined ? null : toReview(row)
  }

  findLatestByTask(taskId: string): Review | null {
    const row = this.selectLatestByTask.get(taskId) as unknown as ReviewRow
    return row === undefined ? null : toReview(row)
  }

  reviewsForTask(taskId: string): Review[] {
    return (this.selectByTaskAll.all(taskId) as unknown as ReviewRow[]).map(toReview)
  }

  list(filter: ReviewListFilter = {}): ReviewListItem[] {
    return this.listPage(filter).reviews
  }

  listPage(filter: ReviewListFilter = {}): ReviewListPage {
    const limit = filter.limit ?? REVIEW_LIST_DEFAULT_LIMIT
    if (!Number.isInteger(limit) || limit < 1 || limit > REVIEW_LIST_MAX_LIMIT) {
      throw new HarnessError('invalid', `limit must be an integer 1-${REVIEW_LIST_MAX_LIMIT}`)
    }
    const clauses: string[] = []
    const params: (string | number)[] = []
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?')
      params.push(filter.taskId)
    }
    if (filter.phase !== undefined) {
      clauses.push('phase = ?')
      params.push(filter.phase)
    }
    const baseWhere = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''
    const total = (
      this.db.prepare(`SELECT COUNT(*) AS n FROM reviews ${baseWhere}`).get(...params) as {
        n: number
      }
    ).n
    const pageClauses = [...clauses]
    const pageParams: (string | number)[] = [...params]
    if (filter.cursor !== undefined) {
      const cursor = decodeReviewCursor(filter.cursor)
      pageClauses.push('id < ?')
      pageParams.push(cursor.id)
    }
    const pageWhere = pageClauses.length > 0 ? `WHERE ${pageClauses.join(' AND ')}` : ''
    const rows = this.db
      .prepare(
        `SELECT id, ref, task_id, cycle, round, phase, risk, head_sha, diff_hash, verdict,
                legacy, verification_only, revoked_at, revoked_reason, created_at, updated_at, closed_at
         FROM reviews ${pageWhere}
         ORDER BY id DESC LIMIT ?`,
      )
      .all(...pageParams, limit + 1) as unknown as ReviewListRow[]
    return {
      reviews: rows.slice(0, limit).map(toReviewListItem),
      total,
      hasMore: rows.length > limit,
    }
  }

  detail(ref: string): ReviewDetail {
    const review = this.get(ref)
    const findings = this.findings(ref).map((finding) => this.findingDetail(finding))
    const gate = this.assessReview(
      review,
      review.headSha ?? undefined,
      true,
      review.diffHash ?? undefined,
    )
    const reconciliation = this.evidenceForReview(review, {
      reviewedHeadSha: review.headSha,
      reviewedDiffHash: review.diffHash,
    })
    return {
      review,
      task: gate.task ?? this.taskInfo(review.taskId).summary,
      findings,
      checks: this.checks(ref),
      coverage: this.coverage(ref),
      criteria: reconciliation.criteria ?? this.criteriaAssessment(review),
      requirements: this.requirementsStatus(review, reconciliation),
      reconciliation,
      gate: {
        canComplete: gate.blockers.length === 0,
        blockers: gate.blockers,
        warnings: reconciliation.warnings,
      },
    }
  }

  private evidenceForReview(
    review: Review,
    options: {
      reviewedHeadSha?: string | null
      reviewedDiffHash?: string | null
      requiresVerification?: boolean
    } = {},
  ): ReviewEvidenceAssessment {
    const readinessRow = this.selectReadinessLatest.get(review.taskId) as
      | {
          revision: number
          commands: string
          criteria: string | null
          serves: string
        }
      | undefined
    const readiness =
      readinessRow === undefined
        ? null
        : { revision: readinessRow.revision, commands: parseStringArray(readinessRow.commands) }
    const decisionRefs = new Set(
      (this.db.prepare('SELECT ref FROM decisions').all() as unknown as { ref: string }[]).map(
        (row) => row.ref,
      ),
    )
    const mode = reconciliationMode(this.gateMode, this.readinessGate)
    const evidence = assessReviewEvidence({
      mode,
      review,
      readiness,
      checks: this.checks(review.ref),
      coverage: this.coverage(review.ref),
      findings: this.findings(review.ref),
      decisionRefs,
      reviewedHeadSha: options.reviewedHeadSha,
      reviewedDiffHash: options.reviewedDiffHash,
      requiresVerification: options.requiresVerification ?? reviewRequiresVerification(review),
    })
    const criteria = this.criteriaAssessment(review, mode, decisionRefs)
    const readinessGap = this.readinessRequirementGap(review)
    const readinessGaps: ReviewGateBlocker[] = []
    const readinessWarnings: ReviewGateBlocker[] = []
    if (readinessGap !== null) {
      const gap: ReviewGateBlocker = {
        code: readinessGap === 'missing' ? 'readiness-required' : 'readiness-stale',
        message:
          readinessGap === 'missing'
            ? `${review.ref} risk "${review.risk}" requires a readiness drill; record one with readiness_set`
            : `${review.ref} risk "${review.risk}" requires a current readiness drill; re-record it with readiness_set`,
      }
      if (mode === 'enforce') readinessGaps.push(gap)
      else if (mode === 'warn') readinessWarnings.push(gap)
    }
    return {
      ...evidence,
      criteria,
      readinessGap,
      blockers: [...evidence.blockers, ...criteria.blockers, ...readinessGaps],
      warnings: [...evidence.warnings, ...criteria.warnings, ...readinessWarnings],
    }
  }

  private readinessRequirementGapFor(input: {
    task: TaskRow
    currentSpecHash: string
    currentCriteriaHash: string
    currentRequirementsDigest: string | null
  }): 'missing' | 'stale' | null {
    const row = this.selectReadinessLatest.get(input.task.id) as
      | {
          revision: number
          commands: string
          criteria: string | null
          serves: string
          spec_hash: string
          criteria_hash: string | null
          requirements_hash: string | null
        }
      | undefined
    if (row === undefined) return 'missing'
    if (row.spec_hash.toLowerCase() !== input.currentSpecHash.toLowerCase()) return 'stale'
    if ((row.criteria_hash ?? '') !== (input.currentCriteriaHash ?? '')) return 'stale'
    if (row.requirements_hash !== null) {
      const refs = parseStringArray(row.serves).filter((ref) => ref.startsWith('R'))
      const entries: { ref: string; text: string }[] = []
      for (const ref of refs) {
        const requirement = this.selectRequirementText.get(ref) as unknown as
          | { text: string }
          | undefined
        if (requirement === undefined) return 'stale'
        entries.push({ ref, text: requirement.text })
      }
      const digest = entries.length === 0 ? null : requirementsHash(entries)
      if (digest !== row.requirements_hash) return 'stale'
    }
    if (row.requirements_hash === null) {
      const snapshots = this.selectReadinessSnapshots.all(
        input.task.id,
        row.revision,
      ) as unknown as {
        req_ref: string
        req_text: string
      }[]
      for (const snapshot of snapshots) {
        const requirement = this.selectRequirementText.get(snapshot.req_ref) as unknown as
          | { text: string }
          | undefined
        if (requirement === undefined || requirement.text !== snapshot.req_text) return 'stale'
      }
    }
    return null
  }

  private readinessRequirementGap(review: Review): 'missing' | 'stale' | null {
    const policy = riskPolicy(review.risk)
    if (
      !policy.requiresReadiness ||
      review.risk === 'exempt' ||
      review.legacy ||
      review.revokedAt !== null
    ) {
      return null
    }
    const task = this.selectTask.get(review.taskId) as unknown as TaskRow | undefined
    if (task === undefined) return null
    return this.readinessRequirementGapFor({
      task,
      currentSpecHash: hashReviewSpec(task.spec),
      currentCriteriaHash: task.criteria_hash,
      currentRequirementsDigest: this.currentRequirementsHash(review.taskId),
    })
  }

  private criteriaAssessment(
    review: Review,
    mode: EvidenceGateMode = reconciliationMode(this.gateMode, this.readinessGate),
    decisionRefs?: ReadonlySet<string>,
  ): ReviewCriteriaAssessment {
    const allCriteria = this.selectTaskCriteria.all(review.taskId) as unknown as {
      ref: string
      text: string
      retired_at: string | null
    }[]
    const taskCriteria = allCriteria.map((row) => ({ ref: row.ref, text: row.text }))
    const activeCriteria = allCriteria
      .filter((row) => row.retired_at === null)
      .map((row) => ({ ref: row.ref, text: row.text }))
    const readinessRow = this.selectReadinessLatest.get(review.taskId) as
      | { criteria: string | null }
      | undefined
    const selectedCriteria =
      readinessRow === undefined || readinessRow.criteria === null
        ? null
        : parseStringArray(readinessRow.criteria)
    const verifications = this.reviewCriteria(review.ref)
    const refs =
      decisionRefs ??
      new Set(
        (this.db.prepare('SELECT ref FROM decisions').all() as unknown as { ref: string }[]).map(
          (row) => row.ref,
        ),
      )
    return assessReviewCriteria({
      review,
      mode,
      taskCriteria,
      activeCriteria,
      selectedCriteria,
      verifications,
      decisionRefs: refs,
    })
  }

  private requirementSnapshotStale(review: Review): boolean {
    if (review.legacy || review.readinessRevision === null) return false
    const snapshots = this.selectReadinessSnapshots.all(
      review.taskId,
      review.readinessRevision,
    ) as unknown as { req_ref: string; req_text: string }[]
    for (const snapshot of snapshots) {
      const requirement = this.selectRequirementText.get(snapshot.req_ref) as unknown as
        | { text: string }
        | undefined
      if (requirement === undefined || requirement.text !== snapshot.req_text) return true
    }
    return false
  }

  private currentRequirementsHash(taskId: string): string | null {
    const row = this.selectReadinessLatest.get(taskId) as unknown as { serves: string } | undefined
    if (row === undefined) return null
    const refs = parseStringArray(row.serves).filter((ref) => ref.startsWith('R'))
    if (refs.length === 0) return null
    const entries: { ref: string; text: string }[] = []
    for (const ref of refs) {
      const requirement = this.selectRequirementText.get(ref) as unknown as
        | { text: string }
        | undefined
      if (requirement === undefined) return null
      entries.push({ ref, text: requirement.text })
    }
    return requirementsHash(entries)
  }

  private reviewCriteria(ref: string): CriterionVerificationRecord[] {
    return (this.selectReviewCriteria.all(ref) as unknown as ReviewCriterionRow[]).map((row) => ({
      criterionRef: row.criterion_ref,
      round: row.round,
      status: row.status as 'verified' | 'unverified',
      evidence: row.evidence,
      decisionRef: row.decision_ref,
    }))
  }

  private requirementsStatus(
    review: Review,
    evidence: ReviewEvidenceAssessment,
  ): RiskPolicy & { missing: string[] } {
    const policy = riskPolicy(review.risk)
    const missing: string[] = []
    if (policy.freshContextRequired && !review.freshContext) missing.push('freshContext')
    if (review.reviewers.length < policy.reviewerCount) {
      missing.push(`reviewers:${policy.reviewerCount}`)
    }
    const covered = new Set(
      this.coverage(review.ref)
        .filter((row) => row.round === review.round)
        .map((row) => row.lens),
    )
    for (const lens of policy.lenses) {
      if (!covered.has(lens)) missing.push(`lens:${lens}`)
    }
    if (policy.checksRequired) {
      const currentChecks = this.checks(review.ref).filter((check) => check.round === review.round)
      if (currentChecks.length === 0) missing.push('checks')
    }
    if (policy.selfReviewSummary && (review.summary ?? '').trim().length === 0) {
      missing.push('summary')
    }
    if (evidence.criteria !== undefined) {
      for (const ref of evidence.criteria.unverified) missing.push(`criterion:${ref}`)
    }
    if (policy.requiresReadiness) {
      const readinessGap = this.readinessRequirementGap(review)
      if (readinessGap !== null) missing.push(`readiness:${readinessGap}`)
    }
    for (const entry of evidence.promised) {
      if (entry.state !== 'satisfied') missing.push(`check:${entry.command}`)
    }
    return { ...policy, missing }
  }

  private assessReview(
    review: Review,
    headSha: string | undefined,
    requireHead: boolean,
    diffHash: string | undefined,
    nextSpec?: string,
  ): ReviewAssessment {
    const { row: task, summary } = this.taskInfo(review.taskId)
    const openFindings = this.findings(review.ref)
      .filter((finding) => isOpenFindingStatus(finding.status))
      .map((finding) => ({
        seq: finding.seq,
        severity: finding.severity,
        status: finding.status,
      }))
    const blockers = assessReviewGate({
      taskId: review.taskId,
      review,
      openFindings,
      headSha,
      diffHash,
      requireHead,
      currentTaskId: task?.id,
      currentSpec: nextSpec ?? task?.spec,
      currentCriteriaHash: task?.criteria_hash,
      currentRequirementsHash: this.currentRequirementsHash(review.taskId),
      currentReadinessRevision: this.latestReadinessRevision(review.taskId),
      requirementsStale: this.requirementSnapshotStale(review),
      historicalTask: summary.historical,
    })
    if (!review.legacy && review.revokedAt === null && !summary.historical) {
      const evidence = this.evidenceForReview(review, {
        reviewedHeadSha: headSha,
        reviewedDiffHash: diffHash,
      })
      for (const blocker of evidence.blockers) {
        if (
          !blockers.some(
            (existing) => existing.code === blocker.code && existing.message === blocker.message,
          )
        ) {
          blockers.push(blocker)
        }
      }
    }
    return { review, task: summary, blockers }
  }

  private listAll(): Review[] {
    return (this.selectAll.all() as unknown as ReviewRow[]).map(toReview)
  }

  private findings(ref: string): ReviewFinding[] {
    return (this.selectFindings.all(ref) as unknown as FindingRow[]).map(toFinding)
  }

  private finding(id: number): ReviewFinding {
    const row = this.selectFinding.get(id) as unknown as FindingRow
    if (row === undefined) {
      throw new HarnessError('not-found', `finding "${id}" does not exist`)
    }
    return toFinding(row)
  }

  private findingDetail(finding: ReviewFinding): ReviewFindingDetail {
    const refutations = (
      this.selectRefutationsByFinding.all(finding.id, finding.round) as unknown as RefutationRow[]
    ).map(toRefutation)
    return { ...finding, ref: `${finding.reviewRef}#${finding.seq}`, refutations }
  }

  private recomputeFinding(id: number): void {
    const finding = this.finding(id)
    const refutations = (
      this.selectRefutationsByFinding.all(id, finding.round) as unknown as RefutationRow[]
    ).map(toRefutation)
    if (refutations.length === 0) return
    const review = this.get(finding.reviewRef)
    const outcome = computeRefutationOutcome(finding, refutations, review.risk)
    this.updateFinding.run(
      outcome.severity,
      outcome.status,
      outcome.refuter,
      outcome.rebuttal,
      outcome.votesFor,
      outcome.votesAgainst,
      outcome.oneFactThatWouldOverturn,
      outcome.confidence,
      finding.classScan,
      finding.resolution,
      finding.decisionRef,
      finding.fixedRound,
      nowIso(),
      outcome.status === 'refuted' ? nowIso() : finding.closedAt,
      finding.id,
    )
  }

  private checks(ref: string): ReviewCheck[] {
    return (this.selectChecks.all(ref) as unknown as CheckRow[]).map(toCheck)
  }

  private check(id: number): ReviewCheck {
    const row = this.db
      .prepare('SELECT * FROM review_checks WHERE id = ?')
      .get(id) as unknown as CheckRow
    return toCheck(row)
  }

  private coverage(ref: string): ReviewCoverage[] {
    return (this.selectCoverage.all(ref) as unknown as CoverageRow[]).map(toCoverage)
  }

  private task(id: string): TaskRow {
    const row = this.selectTask.get(id) as unknown as TaskRow
    if (row === undefined) {
      throw new HarnessError('not-found', `task "${id}" does not exist`)
    }
    return row
  }

  private taskInfo(id: string): { row: TaskRow | null; summary: ReviewTaskSummary } {
    const row = this.selectTask.get(id) as unknown as TaskRow | undefined
    if (row !== undefined) {
      const archived = row.archived_at !== null
      return {
        row,
        summary: {
          id,
          title: row.title,
          status: row.status,
          archivedAt: row.archived_at,
          kind: archived ? 'archived' : 'active',
          historical: false,
          archived,
          tombstone: false,
          tombstoneSource: null,
          tombstoneCreatedAt: null,
        },
      }
    }
    const tombstone = this.selectTombstone.get(id) as
      | { source: string; created_at: string }
      | undefined
    return {
      row: null,
      summary: {
        id,
        title: null,
        status: null,
        archivedAt: null,
        kind: 'historical',
        historical: true,
        archived: false,
        tombstone: tombstone !== undefined,
        tombstoneSource: tombstone?.source ?? null,
        tombstoneCreatedAt: tombstone?.created_at ?? null,
      },
    }
  }

  private taskSummaryForTaskId(id: string): ReviewTaskSummary | null {
    const info = this.taskInfo(id)
    return info.row === null && !info.summary.tombstone ? null : info.summary
  }

  private previousCycleReview(review: Review): Review | null {
    const row = this.selectPreviousCycle.get(review.taskId, review.cycle) as unknown as
      | ReviewRow
      | undefined
    return row === undefined ? null : toReview(row)
  }

  private latestReadinessRevision(taskId: string): number | null {
    const row = this.selectReadinessRevision.get(taskId) as { revision: number } | undefined
    return row === undefined ? null : row.revision
  }

  private hasRoundActivity(ref: string, round: number): boolean {
    if (this.findings(ref).some((finding) => finding.round === round)) return true
    if (this.checks(ref).some((check) => check.round === round)) return true
    return this.coverage(ref).some((row) => row.round === round)
  }

  private assertOpen(review: Review, action: string): void {
    if (review.revokedAt !== null) {
      const reason = review.revokedReason === null ? '' : `: ${review.revokedReason}`
      throw new HarnessError(
        'review-stale',
        `${review.ref} was revoked${reason}; cannot ${action} a revoked review; start a new review cycle with review_start(taskId:"${review.taskId}")`,
      )
    }
    if (isFinalPhase(review.phase)) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} is ${review.phase}; cannot ${action} a closed review`,
      )
    }
  }

  private assertPhase(review: Review, phases: readonly ReviewPhase[], action: string): void {
    this.assertOpen(review, action)
    if (!phases.includes(review.phase)) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} is in phase "${review.phase}"; cannot ${action} now (allowed: ${phases.join(', ')})`,
      )
    }
    if (action === 'record findings' && !canRecordFindings(review.phase)) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} cannot record findings in ${review.phase}`,
      )
    }
    if (action === 'refute findings' && !canRefuteFindings(review.phase)) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} cannot refute findings in ${review.phase}`,
      )
    }
    if (action === 'resolve findings' && !canResolveFindings(review.phase)) {
      throw new HarnessError(
        'review-phase',
        `${review.ref} cannot resolve findings in ${review.phase}`,
      )
    }
  }

  private allocateRef(): string {
    const refs = (this.selectAll.all() as unknown as { ref: string }[]).map((row) => row.ref)
    return `CR${nextNumberIn(refs, REVIEW_REF_PATTERN)}`
  }
}

function validateFinding(input: FindingInput): FindingInput {
  if (!REVIEW_LENSES.includes(input.lens)) {
    throw new HarnessError('invalid', `unknown review lens "${input.lens}"`)
  }
  if (!Number.isSafeInteger(input.line) || input.line < 1) {
    throw new HarnessError('invalid', 'finding line must be a positive integer')
  }
  return {
    ...input,
    title: assertString(input.title, 'finding title', MAX_FINDING_TITLE_LENGTH),
    file: assertString(input.file, 'finding file', MAX_FINDING_CLAIM_LENGTH),
    claim: assertString(input.claim, 'finding claim', MAX_FINDING_CLAIM_LENGTH),
    failureMode: assertString(
      input.failureMode,
      'finding failureMode',
      MAX_FINDING_FAILURE_MODE_LENGTH,
    ),
    evidence: assertString(input.evidence, 'finding evidence', MAX_FINDING_EVIDENCE_LENGTH),
    classKey: optional(input.classKey, 'classKey', MAX_FINDING_CLASS_KEY_LENGTH) ?? undefined,
  }
}

function validatePaths(paths: readonly string[]): void {
  if (paths.length > MAX_REVIEW_CHANGED_PATHS) {
    throw new HarnessError(
      'invalid',
      `changedPaths has ${paths.length} entries; limit ${MAX_REVIEW_CHANGED_PATHS}`,
    )
  }
  for (const path of paths) {
    assertString(path, 'changed path', MAX_REVIEW_PATH_LENGTH)
  }
}

function optional(value: string | undefined, label: string, maxLength: number): string | null {
  if (value === undefined) return null
  const trimmed = value.trim()
  if (trimmed.length === 0) return null
  assertMaxLength(trimmed, label, maxLength)
  return trimmed
}

function optionalStrictText(
  value: string | undefined,
  label: string,
  maxLength: number,
): string | undefined {
  if (value === undefined) return undefined
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', `${label} must not be empty or whitespace`)
  }
  assertMaxLength(trimmed, label, maxLength)
  return trimmed
}

function assertSummaryDecisionConsistency(summary: string, decisionRef: string | null): void {
  const refs = [...summary.matchAll(/\bD\d+\b/g)].map((match) => match[0])
  for (const ref of refs) {
    if (ref !== decisionRef) {
      throw new HarnessError(
        'invalid',
        decisionRef === null
          ? `summary cites decision "${ref}" but decisionRef is not recorded; pass the matching decisionRef instead of embedding a decision in summary`
          : `summary cites decision "${ref}" but decisionRef is "${decisionRef}"; keep only the recorded decisionRef`,
      )
    }
  }
}

function requireDecision(db: DatabaseSync, ref: string | undefined): string {
  const decisionRef = assertString(ref, 'decisionRef', 16)
  const row = db.prepare('SELECT ref FROM decisions WHERE ref = ?').get(decisionRef)
  if (row === undefined) {
    throw new HarnessError('not-found', `decision "${decisionRef}" does not exist`)
  }
  return decisionRef
}

export function encodeReviewCursor(id: number): string {
  return encodeCursor({ k: 'review', id })
}

function decodeReviewCursor(raw: string): { id: number } {
  const cursor = decodeCursor(raw, 'cursor')
  if (
    cursor.k !== 'review' ||
    typeof cursor.id !== 'number' ||
    !Number.isInteger(cursor.id) ||
    cursor.id < 0
  ) {
    throw new HarnessError('invalid', 'cursor is malformed; pass a cursor returned by this tool')
  }
  return { id: cursor.id }
}

function toReviewListItem(row: ReviewListRow): ReviewListItem {
  if (!REVIEW_PHASES.includes(row.phase as ReviewPhase)) {
    throw new Error(`corrupt review row: unknown phase "${row.phase}"`)
  }
  if (!REVIEW_RISKS.includes(row.risk as ReviewRisk)) {
    throw new Error(`corrupt review row: unknown risk "${row.risk}"`)
  }
  return {
    id: row.id,
    ref: row.ref,
    taskId: row.task_id,
    cycle: row.cycle,
    round: row.round,
    phase: row.phase as ReviewPhase,
    risk: row.risk as ReviewRisk,
    headSha: row.head_sha,
    diffHash: row.diff_hash,
    verdict: row.verdict as ReviewVerdict | null,
    legacy: row.legacy === 1,
    verificationOnly: row.verification_only === 1,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  }
}

function toReview(row: ReviewRow): Review {
  return {
    ref: row.ref,
    taskId: row.task_id,
    cycle: row.cycle,
    round: row.round,
    phase: row.phase as ReviewPhase,
    risk: row.risk as ReviewRisk,
    baseRef: row.base_ref,
    baseSha: row.base_sha,
    headSha: row.head_sha,
    diffHash: row.diff_hash,
    changedPaths: parsePaths(row.changed_paths),
    oracle: row.oracle,
    reviewer: row.reviewer,
    reviewers: parseReviewers(row.reviewers, row.reviewer),
    freshContext: row.fresh_context === 1,
    summary: row.summary,
    verdict: row.verdict as ReviewVerdict | null,
    decisionRef: row.decision_ref,
    taskSpecHash: row.task_spec_hash,
    taskSpecSnapshot: row.task_spec_snapshot,
    criteriaHash: row.criteria_hash,
    requirementsHash: row.requirements_hash,
    readinessRevision: row.readiness_revision,
    linesChanged: row.lines_changed,
    riskJustification: row.risk_justification,
    legacy: row.legacy === 1,
    verificationOnly: row.verification_only === 1,
    revokedAt: row.revoked_at,
    revokedReason: row.revoked_reason,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  }
}

function toFinding(row: FindingRow): ReviewFinding {
  return {
    id: row.id,
    reviewRef: row.review_ref,
    round: row.round,
    seq: row.seq,
    fingerprint: row.fingerprint,
    classKey: row.class_key,
    lens: row.lens as ReviewLens,
    severity: row.severity as FindingSeverity,
    status: row.status as FindingStatus,
    title: row.title,
    file: row.file,
    line: row.line,
    claim: row.claim,
    failureMode: row.failure_mode,
    evidence: row.evidence,
    introducedByDiff: row.introduced_by_diff === 1,
    confidence: row.confidence,
    refuter: row.refuter,
    rebuttal: row.rebuttal,
    votesFor: row.votes_for,
    votesAgainst: row.votes_against,
    oneFactThatWouldOverturn: row.one_fact_that_would_overturn,
    classScan: row.class_scan,
    resolution: row.resolution,
    decisionRef: row.decision_ref,
    fixedRound: row.fixed_round,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    closedAt: row.closed_at,
  }
}

function toRefutation(row: RefutationRow): ReviewRefutation {
  return {
    id: row.id,
    reviewRef: row.review_ref,
    findingId: row.finding_id,
    round: row.round,
    refuter: row.refuter,
    verdict: row.verdict as RefutationVerdict,
    reasoning: row.reasoning,
    killStrategy: row.kill_strategy,
    evidence: row.evidence,
    severity: row.severity as FindingSeverity | null,
    oneFactThatWouldOverturn: row.one_fact_that_would_overturn,
    repro: row.repro,
    createdAt: row.created_at,
  }
}

function toCheck(row: CheckRow): ReviewCheck {
  return {
    id: row.id,
    reviewRef: row.review_ref,
    round: row.round,
    name: row.name,
    command: row.command,
    exitCode: row.exit_code,
    outputDigest: row.output_digest,
    outputExcerpt: row.output_excerpt,
    headSha: row.head_sha,
    diffHash: row.diff_hash,
    createdAt: row.created_at,
  }
}

function toCoverage(row: CoverageRow): ReviewCoverage {
  return {
    id: row.id,
    reviewRef: row.review_ref,
    round: row.round,
    lens: row.lens as ReviewLens,
    filesExamined: row.files_examined,
    result: row.result as CoverageResult,
    evidence: row.evidence,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }
}

function parseStringArray(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === 'string')
  } catch {
    return []
  }
}

function parseReviewers(value: string | null | undefined, fallback: string | null): string[] {
  if (value === null || value === undefined) return fallback === null ? [] : [fallback]
  try {
    const parsed: unknown = JSON.parse(value)
    if (Array.isArray(parsed)) {
      const list = parsed.filter((entry): entry is string => typeof entry === 'string')
      if (list.length > 0) return list
    }
  } catch {
    void 0
  }
  return fallback === null ? [] : [fallback]
}

function normalizeReviewerList(values: readonly string[] | undefined, label: string): string[] {
  if (values === undefined) return []
  if (!Array.isArray(values)) {
    throw new HarnessError('invalid', `${label} must be an array of reviewer identities`)
  }
  if (values.length > 20) {
    throw new HarnessError('invalid', `${label} has ${values.length} entries; limit 20`)
  }
  return values.map((value) => assertString(value, 'reviewer', 200))
}

function resolveReviewers(input: {
  inputReviewer: string | undefined
  inputReviewers: readonly string[] | undefined
  sameCycle: boolean
  active: Review | null
  latest: Review | null
}): { reviewer: string | null; reviewers: string[]; additionalReviewers: string[] } {
  const primary = optional(input.inputReviewer, 'reviewer', 200)
  const extrasRaw = normalizeReviewerList(input.inputReviewers, 'reviewers')
  const inherited =
    input.active !== null
      ? input.active.reviewers.length > 0
        ? input.active.reviewers
        : input.active.reviewer === null
          ? []
          : [input.active.reviewer]
      : input.latest !== null
        ? input.latest.reviewers.length > 0
          ? input.latest.reviewers
          : input.latest.reviewer === null
            ? []
            : [input.latest.reviewer]
        : []
  if (primary !== null || input.inputReviewers !== undefined) {
    const providedRaw = [...(primary === null ? [] : [primary]), ...extrasRaw]
    const reviewer = providedRaw[0] ?? null
    let additionalReviewers = providedRaw.slice(1)
    if (input.inputReviewers === undefined && input.sameCycle) {
      additionalReviewers = [
        ...additionalReviewers,
        ...inherited.filter((name) => name !== reviewer),
      ]
    }
    const reviewers: string[] = []
    const add = (name: string | null): void => {
      if (name === null) return
      if (!reviewers.includes(name)) reviewers.push(name)
    }
    add(reviewer)
    for (const name of additionalReviewers) add(name)
    return { reviewer, reviewers, additionalReviewers }
  }
  const inheritedReviewer = inherited[0] ?? null
  const additionalReviewers = inherited.slice(1)
  const reviewers: string[] = []
  for (const name of inherited) {
    if (!reviewers.includes(name)) reviewers.push(name)
  }
  return {
    reviewer: inheritedReviewer ?? input.active?.reviewer ?? input.latest?.reviewer ?? null,
    reviewers,
    additionalReviewers:
      input.active?.reviewer !== undefined &&
      input.active?.reviewer !== null &&
      input.active.reviewer !== inheritedReviewer
        ? [input.active.reviewer, ...additionalReviewers]
        : additionalReviewers,
  }
}

function parsePaths(value: string): string[] {
  try {
    const parsed: unknown = JSON.parse(value)
    if (!Array.isArray(parsed)) return []
    return parsed.filter((entry): entry is string => typeof entry === 'string')
  } catch {
    return []
  }
}
