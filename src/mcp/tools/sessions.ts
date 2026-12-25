import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  checkpointSession,
  closeSession,
  getSession,
  listSessions,
  RESUME_DEFAULT_BUDGET_BYTES,
  RESUME_MAX_BUDGET_BYTES,
  RESUME_MIN_BUDGET_BYTES,
  resumeSession,
  startSession,
} from '../../application/sessions.js'
import { TASK_STATUSES } from '../../repositories/tasks.js'
import type { HarnessStore } from '../../store.js'
import { MAX_HANDOFF_BODY_LENGTH, MAX_OUTCOME_LENGTH } from '../../util.js'
import {
  ADDITIVE_ANNOTATIONS,
  asToolResult,
  guard,
  IDEMPOTENT_DESTRUCTIVE_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
} from '../support.js'

const safeLabelDescription =
  'Optional safe relative label (no absolute paths, traversal, drive letters or URLs)'
const sessionIdSchema = z
  .string()
  .describe('Durable session id (letters, digits, dot, underscore, dash; max 64 characters)')
const fileMetaSchema = z.union([
  z.string().describe('Relative file path label treated as present'),
  z.object({
    path: z.string().optional().describe('Relative file path label'),
    file: z.string().optional().describe('Alias for path'),
    exists: z
      .boolean()
      .nullable()
      .optional()
      .describe('Whether the path exists; null when unknown'),
    present: z.boolean().nullable().optional().describe('Alias for exists; null when unknown'),
    missing: z
      .boolean()
      .nullable()
      .optional()
      .describe('Whether the path is missing; null when unknown'),
    status: z.string().optional().describe('Optional client status label for the path'),
  }),
])
const filesSchema = z.union([z.array(fileMetaSchema), z.record(z.string(), z.unknown())])
const metadataSchema = z.object({
  workspace: z.string().optional().describe(`Workspace label; ${safeLabelDescription}`),
  branch: z.string().optional().describe(`Branch label; ${safeLabelDescription}`),
  head: z.string().optional().describe(`Head/revision label; ${safeLabelDescription}`),
  worktree: z.string().optional().describe(`Worktree label; ${safeLabelDescription}`),
  versions: z.record(z.string(), z.string()).optional().describe('Client-supplied version map'),
  capabilities: z.array(z.string()).optional().describe('Client-supplied capability list'),
  files: filesSchema.optional().describe('Client-supplied file metadata'),
  missingFiles: z
    .array(z.string())
    .optional()
    .describe('Client-supplied paths the client believes are missing'),
  tasks: z.array(z.unknown()).optional().describe('Client-supplied task metadata'),
  reviews: z.array(z.unknown()).optional().describe('Client-supplied review metadata'),
  taskRefs: z.array(z.string()).optional().describe('Task refs the client believes are active'),
  reviewRefs: z.array(z.string()).optional().describe('Review refs the client believes are active'),
  current: z.unknown().optional().describe('Client-supplied current state snapshot'),
  restart: z.unknown().optional().describe('Client-supplied restart metadata'),
  restartExpected: z.unknown().optional().describe('Client-supplied expected restart metadata'),
  expectedRestart: z.unknown().optional().describe('Alias for restartExpected'),
  restartAdvice: z.unknown().optional().describe('Client-supplied restart advice'),
  restart_advice: z.unknown().optional().describe('Alias for restartAdvice'),
  handoffRestart: z.unknown().optional().describe('Client-supplied handoff restart metadata'),
})
const sessionMetadataSchema = z.object({
  versions: z.record(z.string(), z.string()).optional().describe('Client-supplied version map'),
  capabilities: z.array(z.string()).optional().describe('Client-supplied capability list'),
  files: filesSchema.optional().describe('Client-supplied file metadata'),
})
const labelMetadataFields = {
  workspace: z.string().optional().describe(`Workspace label; ${safeLabelDescription}`),
  branch: z.string().optional().describe(`Branch label; ${safeLabelDescription}`),
  head: z.string().optional().describe(`Head/revision label; ${safeLabelDescription}`),
  worktree: z.string().optional().describe(`Worktree label; ${safeLabelDescription}`),
  metadata: sessionMetadataSchema
    .optional()
    .describe('Client-supplied versions, capabilities and file metadata (safe relative labels)'),
  versions: z.record(z.string(), z.string()).optional().describe('Client-supplied version map'),
  capabilities: z.array(z.string()).optional().describe('Client-supplied capability list'),
  files: filesSchema.optional().describe('Client-supplied file metadata'),
}
const resumeLabelMetadataFields = {
  workspace: z.string().optional().describe(`Workspace label; ${safeLabelDescription}`),
  branch: z.string().optional().describe(`Branch label; ${safeLabelDescription}`),
  head: z.string().optional().describe(`Head/revision label; ${safeLabelDescription}`),
  worktree: z.string().optional().describe(`Worktree label; ${safeLabelDescription}`),
  metadata: metadataSchema
    .optional()
    .describe(
      'Client-supplied drift metadata (safe labels, files, versions, capabilities, tasks, reviews)',
    ),
  versions: z.record(z.string(), z.string()).optional().describe('Client-supplied version map'),
  capabilities: z.array(z.string()).optional().describe('Client-supplied capability list'),
  files: filesSchema.optional().describe('Client-supplied file metadata'),
}
const taskTransitionSchema = z.object({
  taskId: z.string().optional().describe('Task id to transition (shorthand; alias id)'),
  id: z.string().optional().describe('Alias for taskId'),
  status: z
    .enum(TASK_STATUSES)
    .optional()
    .describe('Target task status: todo, in-progress, blocked, done or cancelled'),
  blockedReason: z
    .string()
    .optional()
    .describe('Required when the target status is blocked; cleared when leaving blocked'),
  headSha: z
    .string()
    .optional()
    .describe('Reviewed commit SHA used for done transitions under the review gate'),
  diffHash: z
    .string()
    .optional()
    .describe('Reviewed diff fingerprint used for done transitions under the review gate'),
  claimToken: z
    .string()
    .optional()
    .describe('Owner claim token; required while the transition target task has an active lease'),
  token: z.string().optional().describe('Alias for claimToken'),
})
const handoffChangeSchema = z.object({
  name: z.string().describe('Handoff section key (max 48 chars)'),
  body: z
    .string()
    .optional()
    .describe(`Replacement or appended text; max ${MAX_HANDOFF_BODY_LENGTH} chars`),
  text: z.string().optional().describe('Alias for body on append'),
  mode: z.enum(['set', 'append']).optional().describe('set (default) replaces; append adds a line'),
  scope: z
    .union([z.enum(['global', 'project', 'task', 'worktree']), z.record(z.string(), z.unknown())])
    .optional()
    .describe('Optional handoff scope (global default; project/task/worktree safe labels)'),
  scopeId: z
    .string()
    .optional()
    .describe('Safe scope label/id (task id for task scope, worktree label)'),
  taskId: z.string().optional().describe('Task scope id shorthand'),
  worktree: z.string().optional().describe('Worktree scope safe label shorthand'),
  projectId: z.string().optional().describe('Project scope safe label'),
  expectedRevision: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe('Expected current section revision; conflict when concurrent updates share it'),
  claimToken: z
    .string()
    .optional()
    .describe('Owner claim token; required when writing task-scoped handoff on a claimed task'),
  token: z.string().optional().describe('Alias for claimToken'),
})
const handoffChangesSchema = z.union([
  z.array(handoffChangeSchema),
  z.record(z.string(), z.unknown()),
])
const refEntrySchema = z.union([
  z.string().describe('Evidence ref string (e.g. fact:F12 or a check name)'),
  z.object({
    ref: z.string().describe('Evidence ref string'),
    kind: z.string().optional().describe('Optional evidence ref kind label'),
  }),
])

export function registerSessionTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'session_start',
    {
      title: 'Start durable session',
      description:
        'Create a durable session identity with optional task binding, safe workspace/branch/head/worktree labels and client metadata (versions, capabilities, files). No Git or filesystem inspection is performed. Multiple sessions may attach to one task; state starts active and timestamps come from the server clock until a checkpoint, interruption after restart or close. Legacy unscoped session_log rows remain separate.',
      inputSchema: {
        sessionId: sessionIdSchema.optional(),
        id: sessionIdSchema.optional(),
        name: z.string().optional().describe('Short session name; defaults to the session id'),
        taskId: z.string().optional().describe('Optional task id this session works on (e.g. T23)'),
        claimToken: z
          .string()
          .optional()
          .describe(
            'Owner claim token; required when binding to a task with an active claim lease',
          ),
        token: z.string().optional().describe('Alias for claimToken'),
        ...labelMetadataFields,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: Record<string, unknown>) => asToolResult(startSession(store, args))),
  )

  server.registerTool(
    'session_checkpoint',
    {
      title: 'Record session checkpoint',
      description:
        'Append a progress checkpoint to an open session and update its last checkpoint timestamp, optional safe labels and client metadata. Progress is recorded independently of task completion; a checkpoint from a restarted server re-attaches the session as active. Closed sessions reject checkpoints.',
      inputSchema: {
        sessionId: sessionIdSchema,
        progress: z.string().optional().describe('One bounded progress note'),
        note: z.string().optional().describe('Alias for progress'),
        summary: z.string().optional().describe('Alias for progress'),
        claimToken: z
          .string()
          .optional()
          .describe('Owner claim token; required when the session task has an active claim lease'),
        token: z.string().optional().describe('Alias for claimToken'),
        ...labelMetadataFields,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: Record<string, unknown>) => asToolResult(checkpointSession(store, args))),
  )

  server.registerTool(
    'session_get',
    {
      title: 'Get session',
      description:
        'Read one durable session with effective state (active, interrupted after a server restart, or closed), timestamps, safe labels, metadata, checkpoint history and evidence refs. Read-only.',
      inputSchema: { sessionId: sessionIdSchema },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { sessionId: string }) => asToolResult(getSession(store, args.sessionId))),
  )

  server.registerTool(
    'session_list',
    {
      title: 'List sessions',
      description:
        'List durable sessions, newest first, optionally filtered by taskId or effective state (active, interrupted, closed, or open for active+interrupted). Bounded keyset pagination with nextCursor and total; read-only.',
      inputSchema: {
        taskId: z.string().optional().describe('Filter by task id'),
        state: z
          .enum(['active', 'interrupted', 'closed', 'open'])
          .optional()
          .describe('Filter by effective state (open = active + interrupted)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Page size (default 20, max 100)'),
        cursor: z
          .string()
          .optional()
          .describe('Opaque continuation cursor from a previous session_list nextCursor'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(
      (args: {
        taskId?: string
        state?: 'active' | 'interrupted' | 'closed' | 'open'
        limit?: number
        cursor?: string
      }) => asToolResult(listSessions(store, args)),
    ),
  )

  server.registerTool(
    'session_resume',
    {
      title: 'Resume work in one call',
      description:
        'Bounded single-read resume: selects the caller-supplied session first, otherwise the active task (in-progress work), before suggesting new work; other active sessions/tasks stay visible without ownership. Returns project identity, versions/gates, handoff previews, next/blockers, recent changes, relevant refs with detail handles, remaining readiness checks and review obligations, and drift against optional client-supplied workspace/branch/head/worktree/file/version/capability/task/review metadata. No filesystem scan, no automatic edits, and unknown supplied metadata stays unknown. Default serialized UTF-8 JSON ceiling 6000 bytes with truncated marker and handles. Boundary: use `overview` for an explicit dashboard or status summary; session_resume is the bounded one-call startup read.',
      inputSchema: {
        sessionId: sessionIdSchema.optional(),
        budget: z
          .number()
          .int()
          .min(RESUME_MIN_BUDGET_BYTES)
          .max(RESUME_MAX_BUDGET_BYTES)
          .optional()
          .describe(`Maximum serialized UTF-8 JSON bytes (default ${RESUME_DEFAULT_BUDGET_BYTES})`),
        ...resumeLabelMetadataFields,
        missingFiles: z
          .array(z.string())
          .optional()
          .describe('Client-supplied paths the client believes are missing'),
        taskRefs: z
          .array(z.string())
          .optional()
          .describe('Task refs the client believes are active'),
        reviewRefs: z
          .array(z.string())
          .optional()
          .describe('Review refs the client believes are active'),
        tasks: z.array(z.unknown()).optional().describe('Client-supplied task metadata'),
        reviews: z.array(z.unknown()).optional().describe('Client-supplied review metadata'),
        taskMetadata: z.array(z.unknown()).optional().describe('Client-supplied task metadata'),
        reviewMetadata: z.array(z.unknown()).optional().describe('Client-supplied review metadata'),
        fileMetadata: z.unknown().optional().describe('Client-supplied file metadata'),
        versionMetadata: z
          .record(z.string(), z.string())
          .optional()
          .describe('Client-supplied version map'),
        capabilityMetadata: z
          .array(z.string())
          .optional()
          .describe('Client-supplied capability list'),
        current: z.unknown().optional().describe('Client-supplied current state snapshot'),
        restart: z.unknown().optional().describe('Client-supplied restart metadata'),
        restartExpected: z
          .unknown()
          .optional()
          .describe('Client-supplied expected restart metadata'),
        expectedRestart: z.unknown().optional().describe('Alias for restartExpected'),
        restartAdvice: z.unknown().optional().describe('Client-supplied restart advice'),
        handoffRestart: z.unknown().optional().describe('Client-supplied handoff restart metadata'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: Record<string, unknown>) => asToolResult(resumeSession(store, args))),
  )

  server.registerTool(
    'session_close',
    {
      title: 'Close session atomically',
      description:
        'Close a session in one transaction keyed by sessionId + idempotencyKey. Persists the outcome, handoff changes (set/append sections), validated evidence refs and an optional gated task transition (status, blockedReason, headSha, diffHash; readiness/review gates apply) together with exactly one session-log outcome line. Identical retries return the stored close result with no duplicate log; a conflicting payload fails. Interrupted or blocked sessions can close without declaring completion. Any injected failure rolls back every part. Boundary: use `session_log_add` for standalone log lines; session_close is the atomic end-of-session close.',
      inputSchema: {
        sessionId: sessionIdSchema,
        idempotencyKey: z
          .string()
          .describe(
            'Caller-supplied idempotency key; identical payload replays return the same result',
          ),
        outcome: z
          .string()
          .describe(`One condensed outcome line; max ${MAX_OUTCOME_LENGTH} characters`),
        handoffChanges: handoffChangesSchema
          .optional()
          .describe(
            'Optional handoff section changes (set/append) applied in the same transaction',
          ),
        handoff: handoffChangesSchema.optional().describe('Alias for handoffChanges'),
        refs: z.array(refEntrySchema).optional().describe('Evidence refs to validate and persist'),
        evidenceRefs: z.array(refEntrySchema).optional().describe('Alias for refs'),
        evidence: z.array(refEntrySchema).optional().describe('Alias for refs'),
        taskTransition: taskTransitionSchema
          .optional()
          .describe('Optional gated task transition applied in the same transaction'),
        task: taskTransitionSchema.optional().describe('Alias for taskTransition'),
        transition: taskTransitionSchema.optional().describe('Alias for taskTransition'),
        taskId: z.string().optional().describe('Shorthand for taskTransition.taskId'),
        status: z.enum(TASK_STATUSES).optional().describe('Shorthand for taskTransition.status'),
        blockedReason: z.string().optional().describe('Shorthand for taskTransition.blockedReason'),
        headSha: z.string().optional().describe('Shorthand for taskTransition.headSha'),
        diffHash: z.string().optional().describe('Shorthand for taskTransition.diffHash'),
        claimToken: z
          .string()
          .optional()
          .describe(
            'Owner claim token; required when the session/task or task-scoped handoff is protected by an active lease',
          ),
        token: z.string().optional().describe('Alias for claimToken'),
      },
      annotations: IDEMPOTENT_DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: Record<string, unknown>) => asToolResult(closeSession(store, args as never))),
  )
}
