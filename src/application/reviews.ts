import type { DatabaseSync } from 'node:sqlite'
import type { ReadinessGateMode, ReviewGateMode } from '../config.js'
import { withTransaction, withUniqueRetry } from '../db/database.js'
import { type ClaimClock, TaskClaimsRepository } from '../repositories/claims.js'
import {
  type CheckInput,
  type CloseReviewInput,
  type CoverageInput,
  type CriterionVerifyInput,
  type FindingInput,
  type FindingStatus,
  type RefutationInput,
  type ResolutionInput,
  type Review,
  type ReviewAssessment,
  type ReviewCheck,
  type ReviewCoverage,
  type ReviewCriteriaAssessment,
  type ReviewDetail,
  type ReviewFindingDetail,
  type ReviewHealth,
  type ReviewListFilter,
  type ReviewListItem,
  type ReviewListPage,
  type ReviewOverview,
  type ReviewSummary,
  ReviewsRepository,
  type StartReviewInput,
} from '../repositories/reviews.js'

function transactional<T>(db: DatabaseSync, run: () => T): T {
  if (db.isTransaction) return run()
  return withTransaction(db, run)
}

export class ReviewOperations {
  private readonly repository: ReviewsRepository
  private readonly claims: TaskClaimsRepository

  constructor(
    private readonly db: DatabaseSync,
    gateMode: ReviewGateMode,
    readinessGate: ReadinessGateMode = 'warn',
    clock: ClaimClock = () => new Date(),
  ) {
    this.repository = new ReviewsRepository(db, gateMode, readinessGate)
    this.claims = new TaskClaimsRepository(db, clock)
  }

  private assertReviewMutation(ref: string, claimToken?: string): void {
    this.claims.assertCanMutate(this.repository.get(ref).taskId, claimToken)
  }

  start(input: StartReviewInput & { claimToken?: string }): Review {
    const run = (): Review => {
      this.claims.assertCanMutate(input.taskId, input.claimToken)
      return this.repository.start(input)
    }
    if (this.db.isTransaction) return run()
    return withUniqueRetry(() => withTransaction(this.db, run))
  }

  revokeActive(taskId: string, reason?: string): Review | null {
    return transactional(this.db, () => this.repository.revokeActive(taskId, reason))
  }

  reopen(taskId: string): Review | null {
    return transactional(this.db, () => this.repository.reopen(taskId))
  }

  recordFindings(
    ref: string,
    inputs: readonly FindingInput[],
    claimToken?: string,
  ): {
    reviewRef: string
    recorded: ReviewFindingDetail[]
    duplicates: { fingerprint: string; findingId: number; status: FindingStatus }[]
  } {
    return transactional(this.db, () => {
      this.assertReviewMutation(ref, claimToken)
      return this.repository.recordFindings(ref, inputs)
    })
  }

  refute(
    ref: string,
    inputs: readonly RefutationInput[],
    claimToken?: string,
  ): { reviewRef: string; findings: ReviewFindingDetail[] } {
    return transactional(this.db, () => {
      this.assertReviewMutation(ref, claimToken)
      return this.repository.refute(ref, inputs)
    })
  }

  resolve(
    ref: string,
    inputs: readonly ResolutionInput[],
    claimToken?: string,
  ): { reviewRef: string; findings: ReviewFindingDetail[] } {
    return transactional(this.db, () => {
      this.assertReviewMutation(ref, claimToken)
      return this.repository.resolve(ref, inputs)
    })
  }

  recordChecks(ref: string, inputs: readonly CheckInput[], claimToken?: string): ReviewCheck[] {
    return transactional(this.db, () => {
      this.assertReviewMutation(ref, claimToken)
      return this.repository.recordChecks(ref, inputs)
    })
  }

  recordCoverage(
    ref: string,
    inputs: readonly CoverageInput[],
    claimToken?: string,
  ): ReviewCoverage[] {
    return transactional(this.db, () => {
      this.assertReviewMutation(ref, claimToken)
      return this.repository.recordCoverage(ref, inputs)
    })
  }

  recordCriteria(
    ref: string,
    inputs: readonly CriterionVerifyInput[],
    claimToken?: string,
  ): { reviewRef: string; criteria: ReviewCriteriaAssessment } {
    return transactional(this.db, () => {
      this.assertReviewMutation(ref, claimToken)
      return this.repository.recordCriteria(ref, inputs)
    })
  }

  close(ref: string, input: CloseReviewInput & { claimToken?: string } = {}): ReviewDetail {
    return transactional(this.db, () => {
      const { claimToken, ...closeInput } = input
      this.assertReviewMutation(ref, claimToken)
      return this.repository.close(ref, closeInput)
    })
  }

  assess(
    taskId: string,
    headSha?: string,
    requireHead = false,
    diffHash?: string,
    nextSpec?: string,
  ): ReviewAssessment {
    return this.repository.assess(taskId, headSha, requireHead, diffHash, nextSpec)
  }

  assertCanComplete(
    taskId: string,
    headSha?: string,
    diffHash?: string,
    nextSpec?: string,
  ): ReviewAssessment {
    return this.repository.assertCanComplete(taskId, headSha, diffHash, nextSpec)
  }

  summaryForTask(taskId: string): ReviewSummary | null {
    return this.repository.summaryForTask(taskId)
  }

  summary(): ReviewOverview {
    return this.repository.summary()
  }

  health(): ReviewHealth {
    return this.repository.health()
  }

  get(ref: string): Review {
    return this.repository.get(ref)
  }

  findByTask(taskId: string): Review | null {
    return this.repository.findByTask(taskId)
  }

  findLatestByTask(taskId: string): Review | null {
    return this.repository.findLatestByTask(taskId)
  }

  reviewsForTask(taskId: string): Review[] {
    return this.repository.reviewsForTask(taskId)
  }

  list(filter: ReviewListFilter = {}): ReviewListItem[] {
    return this.repository.list(filter)
  }

  listPage(filter: ReviewListFilter = {}): ReviewListPage {
    return this.repository.listPage(filter)
  }

  detail(ref: string): ReviewDetail {
    return this.repository.detail(ref)
  }
}
