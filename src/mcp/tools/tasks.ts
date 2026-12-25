import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { updateTask } from '../../application/tasks.js'
import { HarnessError } from '../../errors.js'
import { buildAttention } from '../../repositories/attention.js'
import { DEFAULT_CLAIM_TTL_MS, MAX_CLAIM_TTL_MS } from '../../repositories/claims.js'
import {
  encodeTaskCursor,
  TASK_LIST_MAX_LIMIT,
  TASK_STATUSES,
  type TaskListItem,
  type TaskStatus,
} from '../../repositories/tasks.js'
import type { HarnessStore } from '../../store.js'
import { MAX_REVIEW_HEAD_LENGTH, MAX_SPEC_LENGTH, MAX_TITLE_LENGTH } from '../../util.js'
import {
  buildBoundedPage,
  enforceBudget,
  previewTaskFields,
  TASK_NEXT_MAX_BYTES,
  TASK_PAGE_MAX_BYTES,
} from '../response.js'
import {
  ADDITIVE_ANNOTATIONS,
  asToolResult,
  DESTRUCTIVE_ANNOTATIONS,
  guard,
  READ_ONLY_ANNOTATIONS,
} from '../support.js'

const idSchema = z
  .string()
  .describe('Task id: a T-number (T0–T9999) or a lowercase slug [a-z][a-z0-9-]; max 48 characters')
const titleSchema = z
  .string()
  .describe(`One-line summary; non-empty, max ${MAX_TITLE_LENGTH} characters`)
const specSchema = z
  .string()
  .describe(
    `Long-form goal/scope/acceptance criteria as markdown; max ${MAX_SPEC_LENGTH} characters`,
  )
const blockedReasonSchema = z
  .string()
  .describe('Required when status is "blocked"; cleared automatically when leaving blocked')
const statusSchema = z
  .enum(TASK_STATUSES)
  .describe('Task status: todo, in-progress, blocked, done or cancelled')
const headShaSchema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: 'must not be empty or whitespace' })
  .describe(
    `Reviewed commit SHA used to prove the review matches the code being completed; max ${MAX_REVIEW_HEAD_LENGTH} characters`,
  )
const diffHashSchema = z
  .string()
  .refine((value) => value.trim().length > 0, { message: 'must not be empty or whitespace' })
  .describe(
    `Reviewed diff fingerprint used to prove the worktree matches the review; max ${MAX_REVIEW_HEAD_LENGTH} characters`,
  )
const ownerSchema = z
  .string()
  .optional()
  .describe('Optional safe owner label (no absolute paths); defaults to "owner"')
const ttlMsSchema = z
  .number()
  .int()
  .min(1)
  .max(MAX_CLAIM_TTL_MS)
  .optional()
  .describe(
    `Optional lease TTL in milliseconds (default ${DEFAULT_CLAIM_TTL_MS}, max ${MAX_CLAIM_TTL_MS})`,
  )
const claimTokenSchema = z
  .string()
  .optional()
  .describe(
    'Owner claim token returned by task_claim/task_renew/task_reclaim; required while the task has an active lease',
  )
const tokenAliasSchema = z.string().optional().describe('Alias for claimToken')

export function registerTaskTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'task_next',
    {
      title: 'Next task to work on',
      description:
        'Resolve the work queue: `next` is the recommended task (first todo task whose dependencies are done or cancelled), `ready` lists unblocked todo tasks (bounded; `readyTotal` reports the full count and `truncated` marks any budget/queue cut), and `blockedOn` exposes the highest-ranked todo task that still waits on dependencies with a bounded unmet summary (`unmetTotal`/`truncated` when cut; statuses stay valid enum values). Projections omit spec bodies; use task_get for full specs, claim/attention details and review obligations. Use after session_resume when resolving the queue or picking the next task, and implement exactly the resumed/selected task unless the handoff overrides it.',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(() => {
      const raw = store.tasks.next()
      const readyTotal = raw.readyTotal ?? raw.ready.length
      const rawUnmet = raw.blockedOn?.unmet ?? []
      const rawUnmetLength = rawUnmet.length
      const rawUnmetTotal = raw.blockedOn?.unmetTotal ?? rawUnmetLength
      const report = {
        ...raw,
        readyTotal,
        truncated:
          raw.truncated === true ||
          raw.blockedOn?.truncated === true ||
          rawUnmetTotal > rawUnmet.length,
      }
      let bounded = enforceBudget(report, TASK_NEXT_MAX_BYTES, {
        arrays: [['ready'], { path: ['blockedOn', 'unmet'], min: rawUnmetLength > 0 ? 1 : 0 }],
        allowStringTrim: true,
      })
      if (
        bounded.blockedOn !== null &&
        bounded.blockedOn !== undefined &&
        bounded.blockedOn.unmet.length < rawUnmetLength
      ) {
        bounded.blockedOn.unmetTotal = rawUnmetTotal
        bounded.blockedOn.truncated = true
        bounded.truncated = true
        bounded = enforceBudget(bounded, TASK_NEXT_MAX_BYTES, {
          arrays: [['ready'], { path: ['blockedOn', 'unmet'], min: rawUnmetLength > 0 ? 1 : 0 }],
          allowStringTrim: true,
        })
      }
      return asToolResult(bounded)
    }),
  )

  server.registerTool(
    'task_list',
    {
      title: 'List tasks',
      description:
        'List active tasks on the board as bounded projections, optionally filtered by status, naturally sorted (T0, T1, T10…). Archived tasks are excluded by default; pass includeArchived: true to include historical work. One row per task with title/status/blockedReason/archivedAt and timestamps; spec bodies are excluded (use task_get for the spec). Deterministic keyset pagination: pass `limit` and follow `nextCursor`; `total` counts every match and `truncated` marks a shortened projection.',
      inputSchema: {
        status: statusSchema.optional(),
        includeArchived: z
          .boolean()
          .optional()
          .describe('Include archived tasks (excluded by default from active lists)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(TASK_LIST_MAX_LIMIT)
          .optional()
          .describe(`Page size (default 20, max ${TASK_LIST_MAX_LIMIT})`),
        cursor: z
          .string()
          .optional()
          .describe('Opaque continuation cursor from a previous task_list nextCursor'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(
      (args: {
        status?: TaskStatus
        includeArchived?: boolean
        limit?: number
        cursor?: string
      }) => {
        const page = store.tasks.listPage(args)
        let fieldTruncated = false
        const items: TaskListItem[] = page.tasks.map((task) => {
          const preview = previewTaskFields(task)
          if (preview.truncated) fieldTruncated = true
          return preview.task
        })
        return asToolResult(
          buildBoundedPage({
            key: 'tasks',
            items,
            total: page.total,
            hasMore: page.hasMore,
            cursorOf: (task) => encodeTaskCursor(task.id),
            maxBytes: TASK_PAGE_MAX_BYTES,
            fieldTruncated,
          }),
        )
      },
    ),
  )

  server.registerTool(
    'task_get',
    {
      title: 'Get task',
      description:
        'Fetch a single task (active or archived): the full record including its long-form spec (goal/scope/acceptance criteria as markdown), archivedAt when historical, plus both dependency directions (`dependsOn`, `dependents`), criteria, review/readiness summaries, claim lease and `attention` items (expired claim, knowledge conflicts, stale handoff, missing review checks, review/readiness gaps) with the same actionable codes/commands as project_doctor and session_resume. Archived tasks remain addressable here and retain their readiness drill and review evidence.',
      inputSchema: { id: idSchema },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { id: string }) => {
      const detail = store.tasks.detail(args.id)
      return asToolResult({
        ...detail,
        criteria: store.criteria.listForTask(args.id),
        criteriaHash: store.criteria.hashForTask(args.id),
        review: store.reviews.summaryForTask(args.id),
        readiness: store.readiness.assess(args.id),
        claim: store.claims.summary(args.id),
        attention: buildAttention(store, { taskId: args.id }),
      })
    }),
  )

  server.registerTool(
    'task_claim',
    {
      title: 'Claim a dependency-ready task',
      description:
        'Atomically claim a todo task whose dependencies are done or cancelled. One owner per task: the claim stores an owner label, a secret claim token and a lease TTL (default 15 minutes) evaluated against the server clock. While the lease is active, protected task/readiness/review/session/handoff mutations for this task require the exact claimToken; a stale, replaced or expired token cannot mutate or complete the work. Use task_renew to extend, task_release to give it up, and task_reclaim only after the lease expires. Unclaimed legacy tasks remain usable normally; resume never creates a claim.',
      inputSchema: {
        taskId: idSchema,
        owner: ownerSchema,
        ttlMs: ttlMsSchema,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { taskId: string; owner?: string; ttlMs?: number }) =>
      asToolResult(store.claims.claim(args)),
    ),
  )

  server.registerTool(
    'task_renew',
    {
      title: 'Renew a task claim lease',
      description:
        'Extend an active lease for a claimed task using its current claim token and optional ttlMs. Expired leases cannot be renewed by the old owner; call task_reclaim instead.',
      inputSchema: {
        taskId: idSchema,
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
        ttlMs: ttlMsSchema,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { taskId: string; claimToken?: string; token?: string; ttlMs?: number }) =>
      asToolResult(
        store.claims.renew({
          taskId: args.taskId,
          token: args.claimToken ?? args.token,
          ttlMs: args.ttlMs,
        }),
      ),
    ),
  )

  server.registerTool(
    'task_release',
    {
      title: 'Release a task claim',
      description:
        'Release an active claim with its current claim token, returning the task to the unclaimed pool so another worker can claim it. Stale or expired tokens cannot release the lease.',
      inputSchema: {
        taskId: idSchema,
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { taskId: string; claimToken?: string; token?: string }) =>
      asToolResult(
        store.claims.release({
          taskId: args.taskId,
          token: args.claimToken ?? args.token,
        }),
      ),
    ),
  )

  server.registerTool(
    'task_reclaim',
    {
      title: 'Reclaim an expired task lease',
      description:
        'Safely take over a task whose active claim lease has expired. Recoverable states are todo plus in-progress/blocked tasks left by an expired owner: the task is reset to todo, and if its dependencies are ready a fresh owner/token/TTL is issued; if dependencies are unfinished the expired claim is invalidated/released and the error reports the reset todo task so it is never deadlocked. Stale owner tokens cannot mutate the task; an active non-expired lease cannot be reclaimed. task_claim still only accepts dependency-ready todo tasks.',
      inputSchema: {
        taskId: idSchema,
        owner: ownerSchema,
        ttlMs: ttlMsSchema,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { taskId: string; owner?: string; ttlMs?: number }) =>
      asToolResult(store.claims.reclaim(args)),
    ),
  )

  server.registerTool(
    'task_create',
    {
      title: 'Create task',
      description:
        'Append a task to the board. Auto-allocates the next T-number from a durable high-water mark unless `id` is given; task ids and slugs are permanent and never reused, including after archive or restore (explicit reuse is rejected). Keep `title` a one-line summary (≤200 chars); put the detailed goal/scope/acceptance criteria into `spec` as markdown (≤20000 chars). New tasks start as todo, or as blocked (then `blockedReason` is required). Run task_next first when unsure where this task belongs.',
      inputSchema: {
        title: titleSchema,
        id: idSchema.optional(),
        spec: specSchema.optional(),
        status: statusSchema.optional(),
        blockedReason: blockedReasonSchema.optional(),
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        title: string
        id?: string
        spec?: string
        status?: TaskStatus
        blockedReason?: string
      }) => {
        if (args.status === 'done' && store.reviewGate === 'enforce') {
          throw new HarnessError(
            'review-required',
            'new tasks cannot be created as done under the review gate; create it as todo or in-progress, run the review, then complete it',
          )
        }
        if (args.status === 'in-progress' && store.readinessGate === 'enforce') {
          throw new HarnessError(
            'readiness-required',
            'new tasks cannot be created as in-progress under the readiness gate; create it as todo, record the drill with readiness_set, then start it',
          )
        }
        return asToolResult(store.tasks.create(args))
      },
    ),
  )

  server.registerTool(
    'task_update',
    {
      title: 'Update task',
      description:
        'Update a task partially. Status transitions are free: todo → in-progress → done, anything → blocked (then `blockedReason` is required and cleared automatically when leaving blocked); done/cancelled can be reopened. Reopening a done task or leaving done for cancelled revokes the active review approval while preserving the historical row, and the next review_start allocates a distinct review cycle/ref bound to a fresh task/spec/readiness snapshot. A spec edit invalidates a verified approval and requires a new review cycle; changing the spec in the same call as done cannot reuse the old approval. updated_at is stamped for you. Under the readiness gate, setting or re-asserting in-progress requires a valid readiness drill (`readiness_set`) for the current spec; a spec edit marks the drill stale, so the next in-progress write is refused until it is re-recorded. Under the review gate, `done` also requires the reviewed `headSha` (and `diffHash` when the review recorded one) plus a current non-legacy snapshot. Flip status here at every state change during the session, then finish with session_log_add and handoff_set before ending.',
      inputSchema: {
        id: idSchema,
        title: titleSchema.optional(),
        spec: specSchema.optional(),
        status: statusSchema.optional(),
        blockedReason: blockedReasonSchema.optional(),
        headSha: headShaSchema.optional(),
        diffHash: diffHashSchema.optional(),
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        id: string
        title?: string
        spec?: string
        status?: TaskStatus
        blockedReason?: string
        headSha?: string
        diffHash?: string
        claimToken?: string
        token?: string
      }) =>
        asToolResult(
          updateTask(store, {
            ...args,
            claimToken: args.claimToken ?? args.token,
          }),
        ),
    ),
  )

  server.registerTool(
    'task_delete',
    {
      title: 'Archive task',
      description:
        'Archive a task instead of deleting it (the task_delete name is kept for compatibility). The task row, spec, dependency history, readiness drills, reviews and citations remain stored, and archived tasks leave task_next, default task_list and overview active counts while remaining readable with task_get. The task number and slug are never reused. Non-force refuses while active tasks still depend on it; force releases those active dependency edges and reports releasedDependents. Document the plan change with decision_append.',
      inputSchema: {
        id: idSchema,
        force: z
          .boolean()
          .optional()
          .describe(
            "Release active dependents' dependency edges when true; refuses while active dependents remain when omitted or false",
          ),
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { id: string; force?: boolean; claimToken?: string; token?: string }) =>
      asToolResult(
        store.tasks.archive(args.id, args.force ?? false, args.claimToken ?? args.token),
      ),
    ),
  )

  server.registerTool(
    'task_set_deps',
    {
      title: 'Set task dependencies',
      description:
        'Replace the complete dependency set of a task (empty array clears every edge). Accepts an error pointing at unknown tasks, archived tasks, self-references, and dependency cycles. Keep the graph accurate so task_next stays honest.',
      inputSchema: {
        id: idSchema,
        dependsOn: z
          .array(idSchema)
          .describe('Complete dependency set of task ids; empty array clears all edges'),
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { id: string; dependsOn: string[]; claimToken?: string; token?: string }) =>
      asToolResult(
        store.tasks.setDependencies(args.id, args.dependsOn, args.claimToken ?? args.token),
      ),
    ),
  )
}
