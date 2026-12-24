export const TASK_STATUSES = ['todo', 'in-progress', 'blocked', 'done', 'cancelled'] as const
export type TaskStatus = (typeof TASK_STATUSES)[number]

export const SESSION_STATES = ['active', 'interrupted', 'closed'] as const
export type SessionState = (typeof SESSION_STATES)[number]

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

export const REVIEW_VERDICTS = ['verified', 'verified-with-waivers', 'exempt', 'escalated'] as const
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number]

export const FACT_KINDS = ['gotcha', 'api-fact', 'insight', 'note'] as const
export type FactKind = (typeof FACT_KINDS)[number]

export const FACT_ORIGINS = ['user', 'agent'] as const
export type FactOrigin = (typeof FACT_ORIGINS)[number]

export type FactStatus = 'current' | 'stale' | 'disputed' | 'expired' | 'future' | 'superseded'

export type GateMode = 'off' | 'warn' | 'enforce'

export type ViewerHealth = {
  ok: true
  serverVersion: string
  schemaVersion: number
  dbName: string
  project: { id: string; name: string }
  readOnly: true
}

export type Task = {
  id: string
  title: string
  status: TaskStatus
  blockedReason: string | null
  spec: string
  createdAt: string
  updatedAt: string
  archivedAt: string | null
}

export type TaskListItem = Omit<Task, 'spec'> & { spec: string }

export type UnmetDependency = { id: string; status: TaskStatus }

export type NextReport = {
  next: TaskListItem | null
  ready: TaskListItem[]
  blockedOn: {
    task: TaskListItem
    unmet: UnmetDependency[]
    unmetTotal?: number
    truncated?: boolean
  } | null
  readyTotal?: number
  truncated?: boolean
}

export type TaskDetail = {
  task: Task
  dependsOn: string[]
  dependents: string[]
}

export type TaskHistoryAnomaly = { taskId: string; source: string; detail: string }

export type ArchiveStats = {
  archived: number
  tombstones: number
  anomalies: { count: number; samples: TaskHistoryAnomaly[] }
}

export type HandoffScopeKind = 'global' | 'project' | 'task' | 'worktree'

export type HandoffSection = {
  name: string
  body: string
  length: number
  limit: number
  updatedAt: string
  scope: HandoffScopeKind
  scopeId: string
  revision: number
}

export type Handoff = {
  sections: HandoffSection[]
  updatedAt: string | null
  scope?: { kind: HandoffScopeKind; id: string }
}

export type HandoffPreviewSection = {
  name: string
  body: string
  bodyChars: number
  bodyTruncated: boolean
  length: number
  limit: number
  updatedAt: string
  scope: HandoffScopeKind
  scopeId: string
  revision: number
}

export type HandoffPreview = {
  sections: HandoffPreviewSection[]
  updatedAt: string | null
  truncated: boolean
  scope?: { kind: HandoffScopeKind; id: string }
}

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

export type Decision = {
  ref: string
  title: string
  body: string
  category: string | null
  taskId: string | null
  supersedes: string | null
  createdAt: string
}

export type DecisionListItem = Pick<
  Decision,
  'ref' | 'title' | 'category' | 'taskId' | 'supersedes' | 'createdAt'
> & { id: number; bodyChars: number }

export type ViewerDecisionDetail = Decision & { supersededBy: string[] }

export type Fact = {
  ref: string
  kind: FactKind
  title: string
  body: string
  origin: FactOrigin
  confidence: number
  taskId: string | null
  supersedes: string | null
  validFrom: string | null
  validTo: string | null
  subject: string | null
  attribute: string | null
  value: string | null
  environment: string | null
  createdAt: string
  stale: boolean
  needsVerification: boolean
  expired: boolean
  future: boolean
  superseded: boolean
  disputed: boolean
  qualified: boolean
  conflict: boolean
  conflictsWith: string[]
  status: FactStatus
}

export type FactProjection = Fact & { bodyChars: number; bodyTruncated: boolean }
export type FactSearchHit = FactProjection & { rank: number; snippet: string }

export type FactEvent = {
  id: number
  factRef: string
  action: string
  targetRef: string | null
  environment: string | null
  note: string
  origin: FactOrigin
  createdAt: string
}

export type FactConfirmation = { confirmedAt: string; note: string | null }

export type FactLink = {
  src: string
  rel: string
  dst: string
  createdAt: string
}

export type FactDetail = {
  fact: Fact
  links: FactLink[]
  confirmations: FactConfirmation[]
  events: FactEvent[]
  lastConfirmedAt: string | null
}

export type FactHealthCounts = {
  orphanFacts: number
  duplicatePairs: number
  unusedEntities: number
  staleFacts: number
}

export type FactSummary = {
  total: number
  byKind: Record<FactKind, number>
  recent: Pick<Fact, 'ref' | 'title' | 'kind'>[]
}

export type Requirement = {
  ref: string
  text: string
  createdAt: string
  updatedAt: string
}

export type SessionLogEntry = {
  id: number
  date: string
  session: string
  outcome: string
  taskId: string | null
  sessionId: string | null
}

export type SessionMetadata = {
  versions?: Record<string, string>
  capabilities?: string[]
  files?: unknown
}

export type SessionRecord = {
  id: string
  name: string
  taskId: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  state: SessionState
  storedState: SessionState
  stateReason: string | null
  interruptedAt: string | null
  runtimeId: string | null
  startedAt: string
  checkpointedAt: string | null
  closedAt: string | null
  outcome: string | null
  metadata: SessionMetadata
  detail: string
}

export type SessionListItem = {
  id: string
  name: string
  taskId: string | null
  state: SessionState
  stateReason: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  startedAt: string
  checkpointedAt: string | null
  closedAt: string | null
  detail: string
}

export type SessionCheckpoint = {
  id: number
  sessionId: string
  progress: string
  note: string
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  metadata: SessionMetadata
  createdAt: string
}

export type SessionRef = {
  sessionId: string
  ref: string
  createdAt: string
}

export type SessionDetail = SessionRecord & {
  checkpoints: SessionCheckpoint[]
  refs: SessionRef[]
}

export type ReviewOverview = {
  open: number
  verified: number
  escalated: number
  findingsOpen: number
  waivers: number
  doneWithoutReview: number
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
  lens: string
  severity: string
  status: string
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
  verdict: string
  reasoning: string
  killStrategy: string
  evidence: string
  severity: string | null
  oneFactThatWouldOverturn: string | null
  repro: string | null
  createdAt: string
}

export type ReviewFindingDetail = ReviewFinding & {
  ref: string
  refutations: ReviewRefutation[]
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
  lens: string
  filesExamined: string
  result: 'clean' | 'findings'
  evidence: string
  createdAt: string
  updatedAt: string
}

export type ReviewGateBlocker = { code: string; message: string }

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

export type RiskPolicy = {
  risk: ReviewRisk
  lenses: string[]
  freshContextRequired: boolean
  reviewerCount: number
  checksRequired: boolean
  selfReviewSummary: boolean
  blockConfirmations: number
  requiresReadiness: boolean
  requiresDecisionForExempt: boolean
}

export type PromisedCheckStatus = {
  command: string
  normalizedCommand: string
  state: string
  checkId: number | null
  checkName: string | null
  round: number | null
  headSha: string | null
  diffHash: string | null
  exitCode: number | null
  reason: string | null
}

export type ReviewEvidenceAssessment = {
  mode: string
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

export type AttentionCounts = {
  expiredClaims: number
  knowledgeConflicts: number
  staleHandoffs: number
  missingChecks: number
  reviewBlockers: number
  readinessGaps: number
  total: number
}

export type AttentionItem = {
  code: string
  action: string
  detail: string
  taskId?: string
  status?: string
  message: string
}

export type AttentionReport = {
  counts: AttentionCounts
  truncated: boolean
  items: AttentionItem[]
}

export type ReadinessRecord = {
  taskId: string
  revision: number
  goal: string
  acceptance: string
  criteria: string[] | null
  criteriaHash: string | null
  requirementsHash: string | null
  serves: string[]
  outOfScope: string[]
  commands: string[]
  specHash: string
  createdAt: string
}

export type ReadinessBlocker = { code: string; message: string }

export type ReadinessAssessment = {
  record: ReadinessRecord | null
  blockers: ReadinessBlocker[]
  canStart: boolean
}

export type TaskClaimSummary = {
  taskId: string
  owner: string
  state: string
  expiresAt: string
  expired: boolean
  active: boolean
  invalidatedReason: string | null
}

export type Criterion = { ref: string; text: string }

export type ViewerTaskDetail = TaskDetail & {
  criteria: Criterion[]
  criteriaHash: string
  review: ReviewSummary | null
  readiness: ReadinessAssessment
  claim: TaskClaimSummary | null
  attention: AttentionReport
}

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
  status?: FactStatus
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

export type BoundedPage<K extends string, T> = {
  [P in K]: T[]
} & {
  total: number
  nextCursor: string | null
  truncated: boolean
}

export type TaskPage = BoundedPage<'tasks', TaskListItem>
export type DecisionPage = BoundedPage<'decisions', DecisionListItem>
export type FactListPage = BoundedPage<'facts', FactProjection>
export type FactSearchPage = BoundedPage<'facts', FactSearchHit>
export type SessionPage = BoundedPage<'sessions', SessionListItem>
export type SessionLogPage = BoundedPage<'entries', SessionLogEntry>
export type ReviewPage = BoundedPage<'reviews', ReviewListItem>

export type ViewerPlanList = { sections: PlanSectionSummary[] }
export type ViewerRequirementList = { requirements: Requirement[] }

export type ViewerOverview = {
  project: { id: string; name: string }
  profile: string
  versions: { server: string; schema: number }
  gates: { review: GateMode; readiness: GateMode }
  archive: ArchiveStats
  tasks: {
    total: number
    byStatus: Record<TaskStatus, number>
    inProgress: TaskListItem[]
    blocked: TaskListItem[]
    next: NextReport
  }
  handoff: HandoffPreview
  recentDecisions: Pick<Decision, 'ref' | 'title'>[]
  recentSessionLog: SessionLogEntry[]
  sessions: {
    counts: { active: number; interrupted: number; closed: number }
    active: {
      id: string
      name: string
      taskId: string | null
      state: string
      workspace: string | null
      branch: string | null
      head: string | null
      worktree: string | null
      startedAt: string
      checkpointedAt: string | null
      detail: string
    }[]
    interrupted: {
      id: string
      name: string
      taskId: string | null
      state: string
      workspace: string | null
      branch: string | null
      head: string | null
      worktree: string | null
      startedAt: string
      checkpointedAt: string | null
      detail: string
    }[]
    truncated: boolean
  }
  plan: { sections: number; updatedAt: string | null }
  facts: FactSummary & { health: FactHealthCounts }
  reviews: ReviewOverview
  readiness: {
    inProgress: number
    missing: number
    stale: number
    samples: { missing: string[]; stale: string[] }
    gate: GateMode
  }
  truncated: boolean
}

export type ViewerResume = {
  operation: 'session_resume'
  project: { id: string; name: string }
  session: Record<string, unknown> | null
  task: Record<string, unknown> | null
  truncated: boolean
  [key: string]: unknown
}

export type DoctorStatus = 'ok' | 'warn' | 'error'

export type DoctorCheck = {
  id: string
  code: string
  status: DoctorStatus
  count: number
  counts: Record<string, number>
  examples: Record<string, unknown>[]
  message: string
  action: string | null
}

export type ViewerDoctorReport = {
  operation: 'project_doctor'
  readOnly: true
  healthy: boolean
  blockers: number
  warnings: number
  versions: { server: string; schema: number }
  profile: string
  policy: { reviewGate: GateMode; readinessGate: GateMode }
  project: { id: string; name: string }
  catalog: readonly string[]
  checks: DoctorCheck[]
  drift: Record<string, unknown>
}

export type DoctorHealActionStatus = 'healed' | 'failed'

export type DoctorHealAction = {
  checkId: string
  action: string
  status: DoctorHealActionStatus
  count: number
  message: string
}

export type ViewerDoctorHealResult = {
  operation: 'project_heal'
  readOnly: false
  healed: DoctorHealAction[]
  healedCount: number
  failedCount: number
  report: ViewerDoctorReport
}

export type SearchResults = {
  query: string
  tasks: Pick<Task, 'id' | 'title' | 'status'>[]
  decisions: Pick<Decision, 'ref' | 'title' | 'category'>[]
  plan: { id: string; title: string; snippet: string }[]
  facts: FactSearchHit[]
  totals: { tasks: number; decisions: number; plan: number; facts: number }
  truncated: boolean
}

export type TaskListQuery = {
  status?: TaskStatus
  includeArchived?: boolean
  limit?: number
  cursor?: string
}

export type DecisionListQuery = {
  history?: boolean
  limit?: number
  cursor?: string
}

export type FactListQuery = {
  limit?: number
  cursor?: string
  includeHistory?: boolean
}

export type FactSearchQuery = {
  q: string
  limit?: number
  cursor?: string
  includeHistory?: boolean
}

export type SessionListQuery = {
  state?: SessionState | 'open'
  taskId?: string
  limit?: number
  cursor?: string
}

export type SessionLogQuery = {
  limit?: number
  cursor?: string
  taskId?: string
  session?: string
}

export type ReviewListQuery = {
  taskId?: string
  phase?: ReviewPhase
  limit?: number
  cursor?: string
}

export type SearchQuery = {
  q: string
  limit?: number
}
