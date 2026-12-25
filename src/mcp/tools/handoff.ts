import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import type { HandoffScopeInput, HandoffWriteOptions } from '../../repositories/handoff.js'
import type { HarnessStore } from '../../store.js'
import { MAX_HANDOFF_BODY_LENGTH } from '../../util.js'
import {
  ADDITIVE_ANNOTATIONS,
  asToolResult,
  DESTRUCTIVE_ANNOTATIONS,
  guard,
  READ_ONLY_ANNOTATIONS,
} from '../support.js'

const scopeSchema = z
  .union([
    z.enum(['global', 'project', 'task', 'worktree']),
    z.object({
      kind: z
        .enum(['global', 'project', 'task', 'worktree'])
        .optional()
        .describe('Scope kind: global, project, task or worktree'),
      type: z.enum(['global', 'project', 'task', 'worktree']).optional().describe('Alias for kind'),
      scope: z
        .enum(['global', 'project', 'task', 'worktree'])
        .optional()
        .describe('Alias for kind'),
      id: z.string().optional().describe('Alias for scopeId'),
      scopeId: z
        .string()
        .optional()
        .describe('Safe scope label/id: task id for task scope, worktree/project label otherwise'),
      taskId: z.string().optional().describe('Task id shorthand for task scope'),
      worktree: z.string().optional().describe('Safe relative worktree label shorthand'),
      projectId: z.string().optional().describe('Safe project scope label'),
    }),
  ])
  .optional()
  .describe(
    'Optional scope: global (existing default), project, task (taskId/scopeId), or worktree (safe relative label); precedence is global < project < worktree < task',
  )
const scopeFields = {
  scope: scopeSchema,
  scopeId: z
    .string()
    .optional()
    .describe(
      'Safe scope id/label: task id for task scope, safe relative label for worktree/project',
    ),
  taskId: z
    .string()
    .optional()
    .describe('Task id shorthand for task scope (also adds task precedence)'),
  worktree: z.string().optional().describe('Safe relative worktree label shorthand'),
  projectId: z.string().optional().describe('Safe project scope label'),
}
const expectedRevisionSchema = z
  .number()
  .int()
  .min(0)
  .optional()
  .describe(
    'Expected current revision of this scope+name section; zero for a new section. A mismatch fails with the current revision; omit for a serialized last-write-wins write',
  )
const claimTokenSchema = z
  .string()
  .optional()
  .describe('Owner claim token; required when writing task-scoped handoff on a claimed task')
const tokenAliasSchema = z.string().optional().describe('Alias for claimToken')

export function registerHandoffTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'handoff_get',
    {
      title: 'Read handoff',
      description:
        'Read the current handoff block — the authoritative "here is where we are" snapshot the previous working session wrote (last-completed, next-up, blockers, follow-ups…). Without scope it returns existing global sections only; pass scope project/task/worktree (safe labels, no absolute paths) to read effective merged sections with precedence global < project < worktree < task. Each section reports its scope, scopeId, revision, current `length` and the `limit`, so you can size an edit (length + addition) and use expectedRevision before writing. Use session_resume as the single startup read; call handoff_get for the full handoff body or scoped handoff details without duplicating startup calls.',
      inputSchema: { ...scopeFields },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: HandoffScopeInput) => asToolResult(store.handoff.get(args))),
  )

  server.registerTool(
    'handoff_set',
    {
      title: 'Write handoff section',
      description:
        'Atomically write ONE handoff section: `name` upserts a short section key (≤48 chars), `body` is the full replacement text (≤4000 chars; empty body deletes the section). Global scope is the default and preserves existing sections; scope project/task/worktree uses safe labels (no absolute paths) with precedence global < project < worktree < task. Pass expectedRevision from the last read to make concurrent writes conflict on the same revision (one succeeds, the other gets an actionable current-revision error); omit it for a serialized last-write-wins write. Task-scoped writes require a live task and its claimToken while the task is claimed; archived/deleted tasks retire their task-scoped sections. Canonical names: last-completed, next-up, blockers, follow-ups, pushed. The latest session owns the block. On overflow the error reports the actual length and overage. For a small addition to a near-full section, prefer handoff_append instead of resending the whole body.',
      inputSchema: {
        name: z
          .string()
          .describe(
            'Short section key (last-completed, next-up, blockers, follow-ups, pushed); letters/digits/space/./-/ only, max 48 characters',
          ),
        body: z
          .string()
          .describe(
            `Full replacement text; max ${MAX_HANDOFF_BODY_LENGTH} characters; empty body deletes the section`,
          ),
        ...scopeFields,
        expectedRevision: expectedRevisionSchema,
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        name: string
        body: string
        scope?: unknown
        scopeId?: string
        taskId?: string
        worktree?: string
        projectId?: string
        expectedRevision?: number
        claimToken?: string
        token?: string
      }) =>
        asToolResult(
          store.handoff.set(args.name, args.body, {
            scope: args.scope,
            scopeId: args.scopeId,
            taskId: args.taskId,
            worktree: args.worktree,
            projectId: args.projectId,
            expectedRevision: args.expectedRevision,
            claimToken: args.claimToken ?? args.token,
          } satisfies HandoffWriteOptions),
        ),
    ),
  )

  server.registerTool(
    'handoff_append',
    {
      title: 'Append to handoff section',
      description: `Append text to ONE handoff section without resending its body — the fix for editing a near-full section. The text is newline-separated from the existing body (or creates the section if absent); the combined body must stay ≤${MAX_HANDOFF_BODY_LENGTH} characters. Supports the same global/project/task/worktree scopes and precedence as handoff_set. Pass expectedRevision to detect concurrent edits: two appends with the same expected revision yield one success and one actionable conflict, and serialized appends never lose text. On overflow the error reports the resulting length and overage, so you know exactly how much to trim. Empty text is a no-op. Use handoff_set for full replacement; use this for small additions.`,
      inputSchema: {
        name: z
          .string()
          .describe(
            'Short section key (last-completed, next-up, blockers, follow-ups, pushed); letters/digits/space/./-/ only, max 48 characters',
          ),
        text: z
          .string()
          .describe(
            `Text to append; newline-separated from the existing body; the combined body must stay ≤${MAX_HANDOFF_BODY_LENGTH} characters`,
          ),
        ...scopeFields,
        expectedRevision: expectedRevisionSchema,
        claimToken: claimTokenSchema,
        token: tokenAliasSchema,
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        name: string
        text: string
        scope?: unknown
        scopeId?: string
        taskId?: string
        worktree?: string
        projectId?: string
        expectedRevision?: number
        claimToken?: string
        token?: string
      }) =>
        asToolResult(
          store.handoff.append(args.name, args.text, {
            scope: args.scope,
            scopeId: args.scopeId,
            taskId: args.taskId,
            worktree: args.worktree,
            projectId: args.projectId,
            expectedRevision: args.expectedRevision,
            claimToken: args.claimToken ?? args.token,
          } satisfies HandoffWriteOptions),
        ),
    ),
  )
}
