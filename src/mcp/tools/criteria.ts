import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { setTaskCriteria } from '../../application/criteria.js'
import type { HarnessStore } from '../../store.js'
import {
  MAX_CRITERIA_ITEMS,
  MAX_CRITERION_TEXT_LENGTH,
  MAX_REQUIREMENT_TEXT_LENGTH,
} from '../../util.js'
import { asToolResult, DESTRUCTIVE_ANNOTATIONS, guard, READ_ONLY_ANNOTATIONS } from '../support.js'

const taskIdSchema = z
  .string()
  .describe('Task id: a T-number (T0-T9999) or a lowercase slug [a-z][a-z0-9-]; max 48 characters')

export function registerCriteriaTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'requirement_set',
    {
      title: 'Register a plan requirement',
      description:
        'Create or update a stable requirement registry entry (R-ref) linked to requirement text. Refs are stable: updating an existing R-ref changes its text in place without renumbering. Readiness serves entries and structured tasks cite these R-refs, and every cited R-ref must resolve here.',
      inputSchema: {
        ref: z
          .string()
          .optional()
          .describe('Stable R-ref like R1; omit to allocate the next free requirement number'),
        text: z
          .string()
          .describe(`Requirement text; non-empty, max ${MAX_REQUIREMENT_TEXT_LENGTH} chars`),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref?: string; text: string }) => asToolResult(store.requirements.set(args))),
  )

  server.registerTool(
    'requirement_list',
    {
      title: 'List requirements',
      description:
        'List every registered plan requirement (R-ref plus requirement text) in numeric order. Read-only.',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(() => asToolResult({ requirements: store.requirements.list() })),
  )

  server.registerTool(
    'criteria_set',
    {
      title: 'Set structured task criteria',
      description: `Define the structured acceptance criteria for a task as stable AC IDs linked to criterion text (max ${MAX_CRITERIA_ITEMS} entries, each text max ${MAX_CRITERION_TEXT_LENGTH} chars). Existing IDs keep their identity; changed text updates in place, omitted IDs are retired (kept as history so old readiness/review citations still restore and read; only active criteria count as current). Structured tasks record selected criterion IDs in readiness_set instead of a quoted fragment, and editing criteria stales readiness and revokes verification evidence. Tasks without active criteria keep the legacy markdown quote fallback.`,
      inputSchema: {
        taskId: taskIdSchema,
        criteria: z
          .array(
            z.object({
              ref: z.string().describe('Stable per-task criterion id like AC1'),
              text: z.string().describe('Criterion text'),
            }),
          )
          .describe('Criterion entries: stable per-task AC refs with criterion text')
          .min(1),
        claimToken: z
          .string()
          .optional()
          .describe('Owner claim token; required while the task has an active claim lease'),
        token: z.string().optional().describe('Alias for claimToken'),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        taskId: string
        criteria: { ref: string; text: string }[]
        claimToken?: string
        token?: string
      }) =>
        asToolResult(
          setTaskCriteria(store, {
            ...args,
            claimToken: args.claimToken ?? args.token,
          }),
        ),
    ),
  )

  server.registerTool(
    'criteria_get',
    {
      title: 'Get task criteria',
      description:
        'Fetch a task’s active structured acceptance criteria, retired historical criteria (preserved for old readiness/review citations), and criteria hash (empty active criteria means the task uses legacy markdown/quote readiness). Read-only.',
      inputSchema: { taskId: taskIdSchema },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { taskId: string }) => {
      store.tasks.get(args.taskId)
      return asToolResult({
        taskId: args.taskId,
        criteria: store.criteria.listForTask(args.taskId),
        retiredCriteria: store.criteria.listRetired(args.taskId),
        criteriaHash: store.criteria.hashForTask(args.taskId),
      })
    }),
  )
}
