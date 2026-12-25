import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { buildOverview, type HarnessStore, searchAll } from '../../store.js'
import { MAX_SEARCH_QUERY_LENGTH } from '../../util.js'
import { asToolResult, guard, READ_ONLY_ANNOTATIONS } from '../support.js'

export function registerInsightTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'overview',
    {
      title: 'Harness overview',
      description:
        'One terse snapshot of the entire harness: durable project identity, profile, server and schema versions, effective review/readiness gates, archive/tombstone/anomaly status, active task counts by status, the in-progress and blocked sets, the task_next resolution, the current handoff, the latest decisions and session-log lines, plan size, and knowledge-base size by kind. Default output contains no absolute filesystem paths. Boundary: use `session_resume` for the bounded one-call startup read that selects active work and returns handoff/next/review obligations; use `overview` for an explicit dashboard or status summary and before reporting anything about project state.',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(() => asToolResult(buildOverview(store))),
  )

  server.registerTool(
    'search',
    {
      title: 'Search everything',
      description:
        'Search across task titles/specs, current decision titles/bodies (excluding superseded decisions) and plan section contents, plus ranked full-text search over knowledge facts. Every term must match for tasks/decisions/plan (case-insensitive); facts use FTS5/bm25 with porter stemming, Unicode terms and provenance weighting. Use for forensics ("where did we record the rate-limit rules?") instead of dumping the whole store. Boundary: use `search` for cross-record lookup across tasks, decisions, plan sections and facts; use `fact_search` for fact-only ranked search with kind/origin/entity filters and history/expiry flags.',
      inputSchema: {
        query: z
          .string()
          .describe(`Search terms; non-empty, max ${MAX_SEARCH_QUERY_LENGTH} characters`),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Maximum matches to return per result group (max 50)'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { query: string; limit?: number }) =>
      asToolResult(searchAll(store, args.query, args.limit)),
    ),
  )
}
