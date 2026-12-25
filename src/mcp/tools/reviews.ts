import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  type CheckInput,
  type CloseReviewInput,
  COVERAGE_RESULTS,
  type CoverageInput,
  type CriterionVerifyInput,
  encodeReviewCursor,
  FINDING_SEVERITIES,
  type FindingInput,
  REFUTATION_VERDICTS,
  RESOLUTION_STATUSES,
  REVIEW_LENSES,
  REVIEW_LIST_MAX_LIMIT,
  REVIEW_PHASES,
  REVIEW_RISKS,
  type RefutationInput,
  type ResolutionInput,
  type ReviewListFilter,
} from '../../repositories/reviews.js'
import type { HarnessStore } from '../../store.js'
import {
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
  MAX_REVIEW_HEAD_LENGTH,
  MAX_REVIEW_JUSTIFICATION_LENGTH,
  MAX_REVIEW_ORACLE_LENGTH,
  MAX_REVIEW_PATH_LENGTH,
  MAX_REVIEW_SUMMARY_LENGTH,
} from '../../util.js'
import { buildBoundedPage, LIST_PAGE_MAX_BYTES } from '../response.js'
import {
  ADDITIVE_ANNOTATIONS,
  asToolResult,
  DESTRUCTIVE_ANNOTATIONS,
  guard,
  READ_ONLY_ANNOTATIONS,
} from '../support.js'

const refSchema = z.string().describe('Review ref like CR1')
const claimTokenField = z
  .string()
  .optional()
  .describe('Owner claim token; required while the task has an active claim lease')
const tokenField = z.string().optional().describe('Alias for claimToken')
const claimFields = { claimToken: claimTokenField, token: tokenField }
type ClaimFields = { claimToken?: string; token?: string }
function resolveClaimToken(args: ClaimFields): string | undefined {
  return args.claimToken ?? args.token
}
const lensSchema = z.enum(REVIEW_LENSES).describe(`Review lens: ${REVIEW_LENSES.join(', ')}`)
const severitySchema = z
  .enum(FINDING_SEVERITIES)
  .describe(`Finding severity: ${FINDING_SEVERITIES.join(', ')}`)
const nonBlankString = (description: string) =>
  z
    .string()
    .refine((value) => value.trim().length > 0, { message: 'must not be empty or whitespace' })
    .describe(description)

export function registerReviewTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'review_start',
    {
      title: 'Start or advance a code review',
      description:
        'Open the adversarial review gate for a task, or advance the active review cycle to a new round after fixes. Each cycle binds immutable task identity, task spec hash/snapshot and readiness revision; paths, lines, risk, head and diff live on the cycle row, and same-cycle rounds may advance them (risk stays monotonic; explicit lowering needs riskJustification). Changed spec/readiness or verified-scope changes revoke the old approval and start a new cycle with a new CR ref; new cycles do not inherit prior base/head/diff, so supply fresh head/diff inputs and close at fresh values. Rounds are capped at 3 discovery/fix rounds; after round-3 fixes exactly one verification-only round 4 (fresh context, checks, required lenses; no new findings or fixes) may verify before escalation or splitting. Reopening completed work starts a new cycle. Non-exempt reviews require the task in-progress, an oracle (quoted acceptance criteria; defaults to task spec) and reviewer identity; medium/high/critical risk also need a current readiness drill (enforced at start when HARNESS_READINESS_GATE=enforce; reported/gated by the combined off/warn/enforce mode), freshContext:true, and critical adds two distinct independent reviewers. Returns the active review row; use the code-review prompt for the finder brief. A new round is refused while candidates are unrefuted or findings are unresolved.',
      inputSchema: {
        taskId: z.string().describe('Task id to review'),
        baseRef: nonBlankString(
          `Base branch/ref the diff is measured from; max ${MAX_REVIEW_HEAD_LENGTH} chars`,
        ).optional(),
        baseSha: nonBlankString('Base commit SHA').optional(),
        headSha: nonBlankString('Head commit SHA under review').optional(),
        diffHash: nonBlankString('Stable fingerprint of the reviewed diff').optional(),
        changedPaths: z
          .array(z.string())
          .optional()
          .describe(`Changed file paths; each max ${MAX_REVIEW_PATH_LENGTH} chars`),
        linesChanged: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Total added + removed lines, used to derive the risk tier'),
        risk: z
          .enum(REVIEW_RISKS)
          .optional()
          .describe('Risk tier; derived from changedPaths when omitted'),
        riskJustification: z
          .string()
          .optional()
          .describe(
            `Justification required to lower risk below max(derived, unknown-scope floor, same-cycle baseline) with fully known scope; max ${MAX_REVIEW_JUSTIFICATION_LENGTH} chars`,
          ),
        oracle: z
          .string()
          .optional()
          .describe(
            `Quoted acceptance criteria/invariants read before the code; max ${MAX_REVIEW_ORACLE_LENGTH} chars`,
          ),
        reviewer: z
          .string()
          .optional()
          .describe('Reviewer identity: subagent id, model, or session label'),
        reviewers: z
          .array(z.string())
          .optional()
          .describe(
            'Additional independent reviewer identities; critical risk requires two distinct reviewers',
          ),
        freshContext: z
          .boolean()
          .optional()
          .describe(
            'True when the reviewer has no conversation history; required for medium/high/critical risk and the verification-only pass',
          ),
        ...claimFields,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        taskId: string
        baseRef?: string
        baseSha?: string
        headSha?: string
        diffHash?: string
        changedPaths?: string[]
        linesChanged?: number
        risk?: (typeof REVIEW_RISKS)[number]
        riskJustification?: string
        oracle?: string
        reviewer?: string
        reviewers?: string[]
        freshContext?: boolean
        claimToken?: string
        token?: string
      }) => asToolResult(store.reviews.start({ ...args, claimToken: resolveClaimToken(args) })),
    ),
  )

  server.registerTool(
    'review_record_findings',
    {
      title: 'Record review candidates',
      description:
        'Append hunter candidates to an open review. Every candidate needs a lens, file:line, a one-sentence claim, a concrete failure mode (state + input → wrong outcome) and quoted evidence. Do not assign final severity, propose fixes, or filter plausibility here — the refutation pass does that. Duplicates are detected by fingerprint across rounds and returned in `duplicates` instead of reopening a closed finding. Only allowed in the hunting phase.',
      inputSchema: {
        ref: refSchema,
        findings: z
          .array(
            z.object({
              lens: lensSchema,
              title: z
                .string()
                .describe(`Short finding title; max ${MAX_FINDING_TITLE_LENGTH} chars`),
              file: z.string().describe('File path'),
              line: z.number().int().min(1).describe('1-based line number'),
              claim: z
                .string()
                .describe(`What is wrong, one sentence; max ${MAX_FINDING_CLAIM_LENGTH} chars`),
              failureMode: z
                .string()
                .describe(
                  `Concrete state + input → wrong outcome; max ${MAX_FINDING_FAILURE_MODE_LENGTH} chars`,
                ),
              evidence: z
                .string()
                .describe(
                  `Quoted code or command output; max ${MAX_FINDING_EVIDENCE_LENGTH} chars`,
                ),
              classKey: z
                .string()
                .optional()
                .describe(
                  `Bug class shared by other instances; max ${MAX_FINDING_CLASS_KEY_LENGTH} chars`,
                ),
              fingerprint: z
                .string()
                .optional()
                .describe('Stable dedupe key; computed from lens/file/class/title when omitted'),
              severityHint: severitySchema
                .optional()
                .describe('Initial severity hint, refined after refutation'),
              introducedByDiff: z
                .boolean()
                .optional()
                .describe('False when the defect already exists on the base branch'),
            }),
          )
          .describe(
            'One or more candidate findings to append; each needs lens, file, line, claim, failureMode and evidence',
          )
          .min(1),
        ...claimFields,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; findings: FindingInput[] } & ClaimFields) =>
      asToolResult(store.reviews.recordFindings(args.ref, args.findings, resolveClaimToken(args))),
    ),
  )

  server.registerTool(
    'review_refute',
    {
      title: 'Refute review candidates',
      description:
        'Record skeptic verdicts; re-submitting the same finding, refuter and round replaces the prior verdict, reasoning and evidence. Each refuter sees the claim and evidence only, and must try to kill it: upstream guard, unreachable path, existing test, misread line, or the author’s best rebuttal. Framework/ORM claims must be settled by running code, not reading the library. A blocker/major needs two confirming refuters before it becomes confirmed; one confirmation leaves it plausible so the fix can still proceed. Refuting an all-clear is also valid. Only allowed before resolution.',
      inputSchema: {
        ref: refSchema,
        verdicts: z
          .array(
            z.object({
              findingId: z
                .number()
                .int()
                .positive()
                .describe('Numeric finding id to refute (from review_get)'),
              refuter: z.string().describe('Skeptic identity; distinct refuters build a vote'),
              verdict: z
                .enum(REFUTATION_VERDICTS)
                .describe(`Refutation verdict: ${REFUTATION_VERDICTS.join(', ')}`),
              reasoning: z
                .string()
                .describe(
                  `What you tried and why the verdict follows; max ${MAX_REFUTATION_REASONING_LENGTH} chars`,
                ),
              killStrategy: z
                .string()
                .describe(
                  `Which kill strategy applied (or why none did); max ${MAX_REFUTATION_KILL_STRATEGY_LENGTH} chars`,
                ),
              evidence: z
                .string()
                .describe(
                  `file:line, trace, test or command output; max ${MAX_FINDING_EVIDENCE_LENGTH} chars`,
                ),
              severity: severitySchema.optional().describe('Severity after refutation'),
              oneFactThatWouldOverturn: z
                .string()
                .optional()
                .describe('The single fact that would reverse this verdict'),
              repro: z
                .string()
                .optional()
                .describe(`Repro command or trace; max ${MAX_REFUTATION_REPRO_LENGTH} chars`),
            }),
          )
          .describe('One or more skeptic verdicts to append')
          .min(1),
        ...claimFields,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; verdicts: RefutationInput[] } & ClaimFields) =>
      asToolResult(store.reviews.refute(args.ref, args.verdicts, resolveClaimToken(args))),
    ),
  )

  server.registerTool(
    'review_resolve',
    {
      title: 'Resolve surviving findings',
      description:
        'Close confirmed/plausible findings. `fixed` requires evidence and, for blocker/major, a classScan proving the whole bug class was swept; fixed findings must be verified by a later re-review round before close. `waived` requires a decisionRef (record it with decision_append); `rejected` requires a reason and, for blocker/major, a decisionRef; `duplicate` requires duplicateOf; `pre-existing` requires the finding to be marked introducedByDiff:false plus evidence. Re-resolving a finding replaces its prior resolution fields. Only allowed after refutation.',
      inputSchema: {
        ref: refSchema,
        resolutions: z
          .array(
            z.object({
              findingId: z
                .number()
                .int()
                .positive()
                .describe('Numeric finding id to resolve (from review_get)'),
              status: z
                .enum(RESOLUTION_STATUSES)
                .describe(`Resolution status: ${RESOLUTION_STATUSES.join(', ')}`),
              reason: z
                .string()
                .describe(
                  `Why this resolution is correct; max ${MAX_FINDING_RESOLUTION_LENGTH} chars`,
                ),
              evidence: z
                .string()
                .optional()
                .describe(
                  `Fix proof (file:line or check name) or pre-existing proof; max ${MAX_FINDING_EVIDENCE_LENGTH} chars`,
                ),
              decisionRef: z
                .string()
                .optional()
                .describe('D-number authorizing a waiver or a high-severity rejection'),
              classScan: z
                .string()
                .optional()
                .describe(
                  `How every other instance of the class was found/cleared; max ${MAX_FINDING_CLASS_SCAN_LENGTH} chars`,
                ),
              duplicateOf: z.number().int().positive().optional().describe('Original finding id'),
            }),
          )
          .describe('One or more finding resolutions to close')
          .min(1),
        ...claimFields,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; resolutions: ResolutionInput[] } & ClaimFields) =>
      asToolResult(store.reviews.resolve(args.ref, args.resolutions, resolveClaimToken(args))),
    ),
  )

  server.registerTool(
    'review_check',
    {
      title: 'Record review checks',
      description:
        'Record executable evidence for the current review round: lint, typecheck, test, build, security or a custom gate. Store the exact command and exit code. Commands compare to readiness promises after whitespace normalization and case folding; only the latest run per command counts, bound to the reviewed round, head and diff and recorded after the last fix. review_close requires fresh checks in the current round with green latest runs; under strict review+readiness gates every promise from the latest readiness drill and every structured task criterion must be verified. Record red runs too — a later green run of the same command supersedes them.',
      inputSchema: {
        ref: refSchema,
        checks: z
          .array(
            z.object({
              name: z.string().describe(`Check name; max ${MAX_CHECK_NAME_LENGTH} chars`),
              command: z.string().describe(`Exact command; max ${MAX_CHECK_COMMAND_LENGTH} chars`),
              exitCode: z.number().int().describe('Process exit code; 0 means green'),
              outputDigest: z
                .string()
                .optional()
                .describe(`Hash of the full output; max ${MAX_CHECK_DIGEST_LENGTH} chars`),
              outputExcerpt: z
                .string()
                .optional()
                .describe(`Short tail of the output; max ${MAX_CHECK_OUTPUT_LENGTH} chars`),
              headSha: nonBlankString(
                'Head commit this check ran at; defaults to the review head',
              ).optional(),
              diffHash: nonBlankString(
                'Diff fingerprint this check ran against; defaults to the review diff',
              ).optional(),
            }),
          )
          .describe(
            'One or more checks recorded in this round; each needs a name, exact command and exitCode',
          )
          .min(1),
        ...claimFields,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; checks: CheckInput[] } & ClaimFields) =>
      asToolResult(store.reviews.recordChecks(args.ref, args.checks, resolveClaimToken(args))),
    ),
  )

  server.registerTool(
    'review_coverage',
    {
      title: 'Record review coverage',
      description:
        'Record which files a lens actually examined and whether it came back clean or with findings; re-recording the same review, round and lens replaces the prior coverage row. review_close requires a coverage row in the current round for every required lens by risk tier: none for trivial, correctness for low, correctness + tests for medium, + security for high, + data + blast-radius for critical. Silence never implies coverage.',
      inputSchema: {
        ref: refSchema,
        coverage: z
          .array(
            z.object({
              lens: lensSchema,
              filesExamined: z
                .string()
                .describe(`Files/directories examined; max ${MAX_COVERAGE_FILES_LENGTH} chars`),
              result: z
                .enum(COVERAGE_RESULTS)
                .describe(`Coverage result: ${COVERAGE_RESULTS.join(', ')}`),
              evidence: z
                .string()
                .describe(`How coverage was established; max ${MAX_FINDING_EVIDENCE_LENGTH} chars`),
            }),
          )
          .describe('Coverage rows for the lenses examined in this round')
          .min(1),
        ...claimFields,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; coverage: CoverageInput[] } & ClaimFields) =>
      asToolResult(store.reviews.recordCoverage(args.ref, args.coverage, resolveClaimToken(args))),
    ),
  )

  server.registerTool(
    'review_verify_criteria',
    {
      title: 'Verify task criteria in a review',
      description:
        'Record criterion verification for the current review round: for each structured task criterion selected in readiness (or all task criteria), record status "verified" with evidence, or "unverified" with an optional recorded decisionRef exception. Review detail and completion report which criteria are verified and unverified; unverified criteria without a recorded exception decision block strict (review+readiness enforce) completion and warnings report gaps in warn mode. Verification is round-scoped and must be repeated after a later fix round; re-recording a criterion replaces its prior verification row.',
      inputSchema: {
        ref: refSchema,
        criteria: z
          .array(
            z.object({
              criterionRef: z.string().describe('Task criterion id like AC1'),
              status: z
                .enum(['verified', 'unverified'])
                .describe('Verification status: verified or unverified'),
              evidence: z
                .string()
                .describe(`Proof or reason; max ${MAX_FINDING_EVIDENCE_LENGTH} chars`),
              decisionRef: z
                .string()
                .optional()
                .describe('D-number authorizing an unverified criterion exception'),
            }),
          )
          .describe('Criterion verification rows for this review round')
          .min(1),
        ...claimFields,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; criteria: CriterionVerifyInput[] } & ClaimFields) =>
      asToolResult(store.reviews.recordCriteria(args.ref, args.criteria, resolveClaimToken(args))),
    ),
  )

  server.registerTool(
    'review_close',
    {
      title: 'Close the review gate',
      description:
        'Close the review. Omit verdict to verify: every candidate must be refuted or resolved, fixes must have a later re-review round, the current round needs fresh green checks and required lens coverage, a coverage row claiming findings needs a recorded candidate or resolution evidence in that lens, exceptions need recorded decisionRefs, and the reviewed head must match. Promised readiness commands must all be satisfied when both gates are enforce; warnings report gaps under warn and off reports its mode explicitly. Pass verdict:"exempt" with a summary for a non-code task (no findings allowed; medium/high/critical risk also needs a decisionRef), or verdict:"escalated" with a summary after the round cap; an escalated review does not satisfy task completion. A decisionRef is required to close an escalated review as exempt. Closing updates the review’s final phase, verdict and summary.',
      inputSchema: {
        ref: refSchema,
        verdict: z
          .enum(['exempt', 'escalated'])
          .optional()
          .describe(
            'Omit to verify; "exempt" closes a non-code task with summary; "escalated" closes after the round cap with summary',
          ),
        headSha: nonBlankString(
          `Final reviewed commit SHA; max ${MAX_REVIEW_HEAD_LENGTH} chars`,
        ).optional(),
        diffHash: nonBlankString('Final reviewed diff fingerprint').optional(),
        summary: z
          .string()
          .optional()
          .describe(
            `Verdict summary, required for exempt/escalated; max ${MAX_REVIEW_SUMMARY_LENGTH} chars`,
          ),
        decisionRef: z
          .string()
          .optional()
          .describe('Decision that authorizes closing an escalated review as exempt'),
        ...claimFields,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref: string } & CloseReviewInput & ClaimFields) => {
      const { ref, ...input } = args
      return asToolResult(
        store.reviews.close(ref, { ...input, claimToken: resolveClaimToken(args) }),
      )
    }),
  )

  server.registerTool(
    'review_get',
    {
      title: 'Get a review',
      description:
        'Fetch one review in full: the review row, its task summary (active, archived or historical tombstone-only work), every finding with its refutations, checks, coverage, structured criterion verification report, risk requirement status (required vs missing evidence), reconciliation of promised commands/coverage findings/decisions and the current completion gate (canComplete + blockers + warnings). Historical tombstone-only reviews remain readable but are read-only history that cannot authorize completion. Each finding carries a stable `ref` like CR1#3.',
      inputSchema: { ref: refSchema },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { ref: string }) => asToolResult(store.reviews.detail(args.ref))),
  )

  server.registerTool(
    'review_list',
    {
      title: 'List reviews',
      description:
        'List bounded review-row projections newest first, optionally filtered by task or phase. Rows omit oracle/spec snapshots and finding bodies; use review_get or harness://reviews/{ref} for full evidence. Deterministic keyset pagination: pass `limit` and follow `nextCursor`; `total` counts every match and `truncated` marks a shortened projection.',
      inputSchema: {
        taskId: z.string().optional().describe('Filter by task id'),
        phase: z
          .enum(REVIEW_PHASES)
          .optional()
          .describe(`Filter by review phase: ${REVIEW_PHASES.join(', ')}`),
        limit: z
          .number()
          .int()
          .min(1)
          .max(REVIEW_LIST_MAX_LIMIT)
          .optional()
          .describe(`Page size (max ${REVIEW_LIST_MAX_LIMIT})`),
        cursor: z
          .string()
          .optional()
          .describe('Opaque continuation cursor from a previous review_list nextCursor'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: ReviewListFilter) => {
      const page = store.reviews.listPage(args)
      return asToolResult(
        buildBoundedPage({
          key: 'reviews',
          items: page.reviews,
          total: page.total,
          hasMore: page.hasMore,
          cursorOf: (review) => encodeReviewCursor(review.id),
          maxBytes: LIST_PAGE_MAX_BYTES,
        }),
      )
    }),
  )

  server.registerTool(
    'review_health',
    {
      title: 'Review gate health',
      description:
        'Hygiene report for the review gate: open/verified/escalated reviews, open and unrefuted findings, waivers without a decision, tasks done without a verified review, reviews stale for 7+ days, round-cap hits, coverage gaps (including findings rows without recorded candidates), missing/failed/stale checks, exception decisions, the effective evidence mode and sample refs. Scope: review-gate hygiene only. Boundary: for knowledge-base hygiene use `fact_health`; for store-wide diagnostics use `project_doctor`.',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(() => asToolResult(store.reviews.health())),
  )
}
