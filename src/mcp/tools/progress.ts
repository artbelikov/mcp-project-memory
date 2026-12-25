import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { DECISION_LIST_MAX_LIMIT, encodeDecisionCursor } from '../../repositories/decisions.js'
import { encodeSessionCursor } from '../../repositories/session-log.js'
import type { HarnessStore } from '../../store.js'
import {
  MAX_DECISION_BODY_LENGTH,
  MAX_DECISION_TITLE_LENGTH,
  MAX_OUTCOME_LENGTH,
  MAX_SESSION_NAME_LENGTH,
} from '../../util.js'
import { buildBoundedPage, buildLatestPage, LIST_PAGE_MAX_BYTES } from '../response.js'
import {
  ADDITIVE_ANNOTATIONS,
  asToolResult,
  DESTRUCTIVE_ANNOTATIONS,
  guard,
  READ_ONLY_ANNOTATIONS,
} from '../support.js'

export function registerProgressTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'session_log_add',
    {
      title: 'Append session log line',
      description:
        'Append ONE condensed line to the append-only, cross-session log — never rewritten, never deleted, newest entries land at the bottom. Do this before ending any working session: `session` is a short kebab-style session name (≤80 chars), `outcome` ONE line stating what was done and the resulting state (≤300 chars — keep it terse, this is the most common limit agents hit). date defaults to today in UTC (YYYY-MM-DD) and may be backfilled for past sessions. Optional `sessionId` links the row to a durable session; legacy unscoped rows stay valid with null sessionId. Boundary: use `session_log_add` for standalone lines; use `session_close` to close a session atomically with its outcome, handoff changes, evidence refs, optional task transition and exactly one log line.',
      inputSchema: {
        session: z
          .string()
          .optional()
          .describe(
            `Short kebab-style session name; non-empty, max ${MAX_SESSION_NAME_LENGTH} characters; defaults to the durable session name when sessionId is supplied`,
          ),
        outcome: z
          .string()
          .describe(
            `One condensed line: what was done + resulting state; non-empty, max ${MAX_OUTCOME_LENGTH} characters`,
          ),
        taskId: z.string().optional().describe('Optional task id this session worked on (e.g. T3)'),
        sessionId: z
          .string()
          .optional()
          .describe('Optional durable session id from session_start to scope this log row'),
        date: z.string().optional().describe('UTC day as YYYY-MM-DD; defaults to today'),
        claimToken: z
          .string()
          .optional()
          .describe('Owner claim token; required when taskId has an active claim lease'),
        token: z.string().optional().describe('Alias for claimToken'),
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        session?: string
        outcome: string
        taskId?: string
        sessionId?: string
        date?: string
        claimToken?: string
        token?: string
      }) =>
        asToolResult(
          store.sessionLog.append({
            ...args,
            claimToken: args.claimToken ?? args.token,
          }),
        ),
    ),
  )

  server.registerTool(
    'session_log_list',
    {
      title: 'List session log',
      description:
        'Read the append-only session log: the default page is the newest `limit` entries (default 20) in chronological order, optionally filtered by `session` name substring or `taskId`. Follow `nextCursor` (also accepted from `harness://session-log`) to walk older entries under a stable snapshot; `total` counts matches and `truncated` marks a shortened page. Orient yourself on past work here instead of asking the user.',
      inputSchema: {
        limit: z
          .number()
          .int()
          .min(1)
          .max(100)
          .optional()
          .describe('Page size: newest entries to return (default 20, max 100)'),
        session: z.string().optional().describe('Filter by session name substring'),
        taskId: z.string().optional().describe('Filter by task id (e.g. T3)'),
        sessionId: z
          .string()
          .optional()
          .describe('Filter to rows linked to this durable session id'),
        cursor: z
          .string()
          .optional()
          .describe('Opaque older-page cursor from session_log_list or harness://session-log'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(
      (args: {
        limit?: number
        session?: string
        taskId?: string
        sessionId?: string
        cursor?: string
      }) => {
        const page = store.sessionLog.listPage(args)
        return asToolResult(
          buildLatestPage({
            key: 'entries',
            items: page.entries,
            total: page.total,
            hasMore: page.hasMore,
            cursorOf: (entry) => encodeSessionCursor(entry.id),
            maxBytes: LIST_PAGE_MAX_BYTES,
          }),
        )
      },
    ),
  )

  server.registerTool(
    'decision_append',
    {
      title: 'Record decision',
      description:
        'Record a durable decision or gotcha. A stable D-number is auto-assigned once (from D1) and is IMMUTABLE — this log is append-only and never renumbered. One record per fact; titles name the behavior concretely ("gateway kills idle long-polls at ~15 s", ≤160 chars), bodies state the binding rule and any accepted trade-off (≤8000 chars). `supersedes` retires an older decision from default retrieval by referencing it instead of editing history; `category` is an open short slug (api-facts, process, architecture, testing…, ≤40 chars). Unknown taskId/supersedes values are rejected.',
      inputSchema: {
        title: z
          .string()
          .describe(
            `Concrete behavior name; non-empty, max ${MAX_DECISION_TITLE_LENGTH} characters`,
          ),
        body: z
          .string()
          .describe(
            `Binding rule + rationale/trade-off; non-empty, max ${MAX_DECISION_BODY_LENGTH} characters`,
          ),
        category: z
          .string()
          .optional()
          .describe(
            'Open short slug (api-facts, process, architecture, testing…); max 40 characters',
          ),
        taskId: z
          .string()
          .optional()
          .describe('Optional task id this decision relates to (e.g. T3)'),
        supersedes: z
          .string()
          .optional()
          .describe('D-number of the decision this retires (e.g. D5)'),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        title: string
        body: string
        category?: string
        taskId?: string
        supersedes?: string
      }) => asToolResult(store.decisions.append(args)),
    ),
  )

  server.registerTool(
    'decision_list',
    {
      title: 'List decisions',
      description:
        'Search and list recorded decisions newest first; optional query (every term must appear in title or body), category, taskId, limit (default 20, max 100) and opaque cursor (also accepted from harness://decisions). Ordinary retrieval excludes decisions superseded by a current successor; pass includeSuperseded: true for the full history. Returns total, nextCursor and truncated with deterministic snapshot pagination; use decision_get for a single full rule body, including superseded originals.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe('Search terms; every term must appear in title or body (case-insensitive)'),
        category: z.string().optional().describe('Filter by category slug'),
        taskId: z.string().optional().describe('Filter by related task id'),
        includeSuperseded: z
          .boolean()
          .optional()
          .describe('Include decisions superseded by a current successor (history view)'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(DECISION_LIST_MAX_LIMIT)
          .optional()
          .describe(`Page size (default 20, max ${DECISION_LIST_MAX_LIMIT})`),
        cursor: z
          .string()
          .optional()
          .describe('Opaque continuation cursor from decision_list or harness://decisions'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(
      (args: {
        query?: string
        category?: string
        taskId?: string
        includeSuperseded?: boolean
        limit?: number
        cursor?: string
      }) => {
        const page = store.decisions.listFullPage(args)
        return asToolResult(
          buildBoundedPage({
            key: 'decisions',
            items: page.decisions,
            total: page.total,
            hasMore: page.hasMore,
            cursorOf: (decision) => encodeDecisionCursor(decision.ref),
            maxBytes: LIST_PAGE_MAX_BYTES,
          }),
        )
      },
    ),
  )

  server.registerTool(
    'decision_get',
    {
      title: 'Get decision',
      description:
        'Fetch one decision by its exact D-number (for example D79), including body, category, task link and what it supersedes. Exact refs always preserve superseded originals even though ordinary decision_list/search hide them.',
      inputSchema: {
        ref: z.string().describe('Exact decision ref like D79'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { ref: string }) => asToolResult(store.decisions.get(args.ref))),
  )
}
