import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  buildTaskContext,
  CONTEXT_DEFAULT_BUDGET_BYTES,
  CONTEXT_MAX_BUDGET_BYTES,
  CONTEXT_MIN_BUDGET_BYTES,
} from '../../repositories/context.js'
import type { HarnessStore } from '../../store.js'
import { asToolResult, guard, READ_ONLY_ANNOTATIONS } from '../support.js'

export function registerContextTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'context_for_task',
    {
      title: 'Bounded task context',
      description:
        'Assemble bounded context for one task from existing graph, search, task, review and knowledge evidence (no embeddings). Returns direct links, dependencies, task-linked facts/decisions, readiness-served refs, past review findings, and component/path/keyword matches with source refs, deterministic selection reasons (direct-link, dependency, task-link, readiness-serves, review-finding, component-match, path-match, search-match), deduplication, current visibility and natural ref tie-breaks. Items carry tool/URI detail handles for full evidence; large bodies are previewed. Serialized JSON stays within budget (default 12000 UTF-8 bytes; caller may pass a smaller budget), dropping trailing lowest-priority items and marking truncated/omitted.',
      inputSchema: {
        taskId: z.string().describe('Task id to assemble context for'),
        budget: z
          .number()
          .int()
          .min(CONTEXT_MIN_BUDGET_BYTES)
          .max(CONTEXT_MAX_BUDGET_BYTES)
          .optional()
          .describe(
            `Maximum serialized UTF-8 JSON bytes (default ${CONTEXT_DEFAULT_BUDGET_BYTES})`,
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { taskId: string; budget?: number }) =>
      asToolResult(buildTaskContext(store, args)),
    ),
  )
}
