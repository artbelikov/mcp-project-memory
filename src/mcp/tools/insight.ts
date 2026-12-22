import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { buildOverview, type HarnessStore, searchAll } from '../../store.js'
import { MAX_SEARCH_QUERY_LENGTH } from '../../util.js'
import { asToolResult, guard } from '../support.js'

export function registerInsightTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'overview',
    {
      title: 'Harness overview',
      description:
        'One terse snapshot of the entire harness: durable project identity, profile, server and schema versions, effective review/readiness gates, archive/tombstone/anomaly status, active task counts by status, the in-progress and blocked sets, the task_next resolution, the current handoff, the latest decisions and session-log lines, plan size, and knowledge-base size by kind. session_resume is the bounded startup read; call overview for an explicit dashboard or status summary and before reporting anything about project state. Default output contains no absolute filesystem paths.',
      annotations: { readOnlyHint: true },
    },
    guard(() => asToolResult(buildOverview(store))),
  )

  server.registerTool(
    'search',
    {
      title: 'Search everything',
      description:
        'Search across task titles/specs, all current decision titles/bodies (the full set before limits, excluding decisions superseded by a current successor), and plan section contents, plus ranked full-text search over knowledge facts. Every term must match for tasks/decisions/plan (case-insensitive); facts use FTS5/bm25 with porter stemming, Unicode terms, and provenance weighting. Stemming matches word forms ("polling" vs "polls"), not semantic synonyms; plan snippets are built after whitespace normalization around the first hit. Use for forensics ("where did we record the rate-limit rules?") instead of dumping the whole store; use fact_search for knowledge-only ranked retrieval. query is non-empty and ≤120 chars.',
      inputSchema: {
        query: z
          .string()
          .describe(`Search terms; non-empty, max ${MAX_SEARCH_QUERY_LENGTH} characters`),
        limit: z.number().int().min(1).max(50).optional(),
      },
      annotations: { readOnlyHint: true },
    },
    guard((args: { query: string; limit?: number }) =>
      asToolResult(searchAll(store, args.query, args.limit)),
    ),
  )
}
