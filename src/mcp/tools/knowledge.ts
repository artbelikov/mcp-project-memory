import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  encodeFactOffsetCursor,
  encodeFactPageCursor,
  FACT_KINDS,
  FACT_ORIGINS,
  type FactKind,
  type FactOrigin,
} from '../../repositories/facts.js'
import { TRAVERSAL_DIRECTIONS, type TraversalDirection } from '../../repositories/graph.js'
import type { HarnessStore } from '../../store.js'
import {
  MAX_FACT_BODY_LENGTH,
  MAX_FACT_CONFLICT_FIELD_LENGTH,
  MAX_FACT_NOTE_LENGTH,
  MAX_FACT_TITLE_LENGTH,
  MAX_LINK_REL_LENGTH,
  MAX_SEARCH_QUERY_LENGTH,
} from '../../util.js'
import { buildBoundedPage, LIST_PAGE_MAX_BYTES } from '../response.js'
import {
  ADDITIVE_ANNOTATIONS,
  asToolResult,
  DESTRUCTIVE_ANNOTATIONS,
  guard,
  IDEMPOTENT_ADDITIVE_ANNOTATIONS,
  IDEMPOTENT_DESTRUCTIVE_ANNOTATIONS,
  READ_ONLY_ANNOTATIONS,
} from '../support.js'

export function registerKnowledgeTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'fact_add',
    {
      title: 'Record knowledge fact',
      description:
        'Record a durable piece of project knowledge when you discover it — a gotcha, an observed API behavior, an insight or a note (title ≤160 chars, body ≤8000 chars). A stable F-number is auto-assigned and immutable; the log is append-only. Use `decision_append` for binding rules/choices with rationale; facts are observations and quirks that link to the things they are about. Schema fields document kind, origin, confidence, task link, links, supersession and validity dates. Explicit subject/attribute/value conflict metadata follows one subject+attribute+environment rule: overlapping validity with different values flags a conflict, never merges; different environments or periods stay distinct. The result includes `similar` existing facts — check them and supersede rather than duplicating.',
      inputSchema: {
        kind: z.enum(FACT_KINDS).describe(`Fact kind: ${FACT_KINDS.join(', ')}`),
        title: z
          .string()
          .describe(`Short fact headline; non-empty, max ${MAX_FACT_TITLE_LENGTH} characters`),
        body: z
          .string()
          .describe(`The observation itself; non-empty, max ${MAX_FACT_BODY_LENGTH} characters`),
        origin: z
          .enum(FACT_ORIGINS)
          .optional()
          .describe(`Provenance: ${FACT_ORIGINS.join(' or ')} (user facts rank higher)`),
        confidence: z
          .number()
          .min(0)
          .max(1)
          .optional()
          .describe('Confidence score 0..1; lower values down-rank uncertain inferences'),
        taskId: z.string().optional().describe('Optional task id this fact relates to (e.g. T3)'),
        supersedes: z
          .string()
          .optional()
          .describe(
            'Optional older fact ref (F-number) that this new fact supersedes; the predecessor becomes hidden from default search/context but remains in history',
          ),
        validFrom: z
          .string()
          .optional()
          .describe('ISO date YYYY-MM-DD when the fact becomes valid'),
        validTo: z
          .string()
          .optional()
          .describe('ISO date YYYY-MM-DD when the fact stops being valid'),
        subject: z
          .string()
          .optional()
          .describe(
            `Conflict subject; max ${MAX_FACT_CONFLICT_FIELD_LENGTH} chars (requires attribute and value)`,
          ),
        attribute: z
          .string()
          .optional()
          .describe(
            `Conflict attribute; max ${MAX_FACT_CONFLICT_FIELD_LENGTH} chars (requires subject and value)`,
          ),
        value: z
          .string()
          .optional()
          .describe(
            `Conflict value; max ${MAX_FACT_CONFLICT_FIELD_LENGTH} chars (requires subject and attribute)`,
          ),
        environment: z
          .string()
          .optional()
          .describe(`Conflict environment scope; max ${MAX_FACT_CONFLICT_FIELD_LENGTH} chars`),
        links: z
          .array(
            z.object({
              rel: z
                .string()
                .describe(`Lowercase-hyphen relation slug; max ${MAX_LINK_REL_LENGTH} characters`),
              dst: z
                .string()
                .describe('Typed ref: fact:F1 | decision:D5 | task:T3 | plan:scope | entity:name'),
            }),
          )
          .describe('Optional typed graph links to attach in the same call')
          .optional(),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: {
        kind: FactKind
        title: string
        body: string
        origin?: FactOrigin
        confidence?: number
        taskId?: string
        supersedes?: string
        validFrom?: string
        validTo?: string
        subject?: string
        attribute?: string
        value?: string
        environment?: string
        links?: { rel: string; dst: string }[]
      }) => asToolResult(store.facts.append(args)),
    ),
  )

  server.registerTool(
    'fact_get',
    {
      title: 'Get fact',
      description:
        'Fetch one fact by its exact F-number, including its body, provenance, validity window, explicit conflict metadata and `conflictsWith` refs, lifecycle markers (`status`, `expired`, `future`, `superseded`, `disputed`, `qualified`), what it supersedes, every typed link touching it, its append-only event history (dispute/qualify/supersede/resolve), and its confirmation history (all `fact_confirm` re-verifications with `lastConfirmedAt`).',
      inputSchema: { ref: z.string().describe('Exact F-number of the fact (e.g. F12)') },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { ref: string }) => asToolResult(store.facts.detail(args.ref))),
  )

  server.registerTool(
    'fact_confirm',
    {
      title: 'Re-confirm fact',
      description:
        'Re-stamp a fact as still true when you re-observe it, without editing its content (facts stay append-only). Appends a confirmation with today’s timestamp and an optional `note` (≤200 chars); `fact_get` and the knowledge health report use the latest confirmation to decide staleness — a fact confirmed recently is never stale. Confirm a fact whenever a search or a live probe re-validates it.',
      inputSchema: {
        ref: z.string().describe('Exact F-number of the fact (e.g. F12)'),
        note: z
          .string()
          .optional()
          .describe(
            `Optional evidence for the re-confirmation; max ${MAX_FACT_NOTE_LENGTH} characters`,
          ),
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; note?: string }) =>
      asToolResult(store.facts.confirm(args.ref, args.note)),
    ),
  )

  server.registerTool(
    'fact_health',
    {
      title: 'Knowledge health',
      description:
        'Report knowledge-base hygiene: `orphanFacts` (nothing links to them and they touch no task or supersede chain), `duplicatePairs` (facts whose titles match each other both ways — supersede instead of keeping both; scanned across the 100 newest facts, max 50 pairs), `unusedEntities` (entities with no edges), and `staleFacts` (not re-confirmed for 90+ days — re-confirm or supersede them). Lists are capped at 100 samples; counts are exact except duplicates. Run it when the base feels noisy or before a big recording session. Scope: knowledge-base hygiene only. Boundary: for store-wide diagnostics use `project_doctor`; for review-gate hygiene use `review_health`.',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(() => asToolResult(store.facts.health())),
  )

  server.registerTool(
    'entity_merge',
    {
      title: 'Merge entities',
      description:
        'Merge two entity nodes (`entity:from` → `entity:to`): every link pointing at or from `from` is moved to `to` (duplicates collapse, self-loops drop), then `from` is deleted. Both entities must already exist. Use it to fold aliases (`storage-layer` vs `storage layer`) that auto-creation split apart. The merge is atomic.',
      inputSchema: {
        from: z.string().describe('Entity name to merge from (deleted after its links are moved)'),
        to: z.string().describe('Entity name to merge into (must already exist)'),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { from: string; to: string }) =>
      asToolResult(store.graph.mergeEntities(args.from, args.to)),
    ),
  )

  server.registerTool(
    'fact_search',
    {
      title: 'Search knowledge',
      description:
        'Ranked full-text search over the knowledge base (FTS5 + bm25, porter-stemmed; Unicode terms and non-Latin substrings match). Exact F-number queries resolve first; entity alias links and alias phrases expand recall. Results are bounded projections with body preview (≤200 chars), snippet, rank, conflict metadata and lifecycle markers; use fact_get for full body, links, events and confirmations. Conflicting facts with the same subject+attribute+environment and overlapping validity are flagged separately, never merged; different environments or periods stay distinct; user-stated and high-confidence facts rank above uncertain inferences. Superseded and expired facts are hidden by default; includeSuperseded keeps date-valid history, includeExpired adds expired/future facts, includeHistory returns every row with status flags. Filter by kind, origin, taskId or entity. Deterministic pagination: pass limit and follow nextCursor (legacy offset still works); total counts matches and truncated marks a shortened response. Omit query to list recent facts; query ≤120 chars. Consult this before touching a component or repeating an investigation — the answer may already be recorded. Boundary: use fact_search for fact-only ranked retrieval with history/expiry filters; use `search` for cross-record lookup across tasks, decisions, plan sections and facts.',
      inputSchema: {
        query: z
          .string()
          .optional()
          .describe(`Search terms; max ${MAX_SEARCH_QUERY_LENGTH} characters when present`),
        kind: z
          .enum(FACT_KINDS)
          .optional()
          .describe(`Filter by fact kind: ${FACT_KINDS.join(', ')}`),
        origin: z
          .enum(FACT_ORIGINS)
          .optional()
          .describe(`Filter by fact origin: ${FACT_ORIGINS.join(' or ')}`),
        taskId: z.string().optional().describe('Filter facts linked to this task id (e.g. T3)'),
        entity: z
          .string()
          .optional()
          .describe('Filter by entity name; aliases resolve through alias-of links'),
        includeSuperseded: z
          .boolean()
          .optional()
          .describe('Include facts superseded by a currently valid successor (date-valid history)'),
        includeExpired: z.boolean().optional().describe('Include expired or future-dated facts'),
        includeHistory: z
          .boolean()
          .optional()
          .describe('Return every row including superseded, expired and future with status flags'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(50)
          .optional()
          .describe('Page size (default 10, max 50)'),
        offset: z
          .number()
          .int()
          .min(0)
          .optional()
          .describe('Legacy zero-based offset; prefer nextCursor pagination'),
        cursor: z
          .string()
          .optional()
          .describe('Opaque continuation cursor from a previous fact_search nextCursor'),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(
      (args: {
        query?: string
        kind?: FactKind
        origin?: FactOrigin
        taskId?: string
        entity?: string
        includeSuperseded?: boolean
        includeExpired?: boolean
        includeHistory?: boolean
        limit?: number
        offset?: number
        cursor?: string
      }) => {
        const page = store.facts.searchPage(args)
        return asToolResult(
          buildBoundedPage({
            key: 'facts',
            items: page.facts,
            total: page.total,
            hasMore: page.hasMore,
            cursorOf: (fact, index) =>
              page.ranked
                ? encodeFactOffsetCursor(page.offset + index + 1)
                : encodeFactPageCursor(fact.ref),
            maxBytes: LIST_PAGE_MAX_BYTES,
            fieldTruncated: page.facts.some((fact) => fact.bodyTruncated),
          }),
        )
      },
    ),
  )

  server.registerTool(
    'fact_dispute',
    {
      title: 'Dispute a fact',
      description:
        'Append a dispute event for an existing fact without editing it. Records provenance (`origin`, `note`, optional conflicting `targetRef`) and marks the fact `disputed: true` / `status: "disputed"` across search, context and history while preserving the original fact. Resolve with `fact_resolve`; supersede with `fact_supersede` when one value wins.',
      inputSchema: {
        ref: z.string().describe('Exact F-number of the fact (e.g. F12)'),
        note: z
          .string()
          .describe(`Why the fact is disputed; max ${MAX_FACT_NOTE_LENGTH} characters`),
        origin: z
          .enum(FACT_ORIGINS)
          .optional()
          .describe(`Provenance of the dispute: ${FACT_ORIGINS.join(' or ')}`),
        targetRef: z.string().optional().describe('Optional conflicting fact ref'),
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; note: string; origin?: FactOrigin; targetRef?: string }) =>
      asToolResult(store.facts.dispute(args.ref, args.note, args)),
    ),
  )

  server.registerTool(
    'fact_qualify',
    {
      title: 'Qualify a fact',
      description:
        'Append a qualification event (scope caveat, environment note, exception) for an existing fact without editing it. Preserves `origin`, `note`, optional `environment` and event history; the fact is marked `qualified: true`.',
      inputSchema: {
        ref: z.string().describe('Exact F-number of the fact (e.g. F12)'),
        note: z
          .string()
          .describe(`Qualification or caveat; max ${MAX_FACT_NOTE_LENGTH} characters`),
        origin: z
          .enum(FACT_ORIGINS)
          .optional()
          .describe(`Provenance of the qualification: ${FACT_ORIGINS.join(' or ')}`),
        environment: z
          .string()
          .optional()
          .describe('Optional environment the qualification applies to'),
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; note: string; origin?: FactOrigin; environment?: string }) =>
      asToolResult(store.facts.qualify(args.ref, args.note, args)),
    ),
  )

  server.registerTool(
    'fact_resolve',
    {
      title: 'Resolve a disputed fact',
      description:
        'Append a resolution event for a disputed fact. Clears the active `disputed` marker while preserving the full dispute/resolution event history and provenance.',
      inputSchema: {
        ref: z.string().describe('Exact F-number of the fact (e.g. F12)'),
        note: z
          .string()
          .describe(`Why the dispute is resolved; max ${MAX_FACT_NOTE_LENGTH} characters`),
        origin: z
          .enum(FACT_ORIGINS)
          .optional()
          .describe(`Provenance of the resolution: ${FACT_ORIGINS.join(' or ')}`),
      },
      annotations: ADDITIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; note: string; origin?: FactOrigin }) =>
      asToolResult(store.facts.resolve(args.ref, args.note, args)),
    ),
  )

  server.registerTool(
    'fact_supersede',
    {
      title: 'Supersede a fact explicitly',
      description:
        'Append an explicit supersede event linking an existing fact to its currently valid successor fact (`supersededBy`). The predecessor becomes hidden from default search/context but remains visible with `superseded: true` / `status: "superseded"` in history and exact refs; the event history preserves provenance.',
      inputSchema: {
        ref: z.string().describe('Predecessor fact ref (F-number)'),
        supersededBy: z.string().describe('Successor fact ref (F-number)'),
        note: z
          .string()
          .optional()
          .describe(`Optional supersession note; max ${MAX_FACT_NOTE_LENGTH} characters`),
        origin: z
          .enum(FACT_ORIGINS)
          .optional()
          .describe(`Provenance of the supersession: ${FACT_ORIGINS.join(' or ')}`),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { ref: string; supersededBy: string; note?: string; origin?: FactOrigin }) =>
      asToolResult(store.facts.supersede(args.ref, args.supersededBy, args)),
    ),
  )

  server.registerTool(
    'fact_history',
    {
      title: 'Fact history',
      description:
        'Read fact history including expired, future, superseded, disputed and qualified records with distinct status flags. Optionally scope to one `ref` to get its events; otherwise returns bounded newest facts and append-only events (dispute/qualify/supersede/resolve).',
      inputSchema: {
        ref: z.string().optional().describe('Optional exact F-number to scope the history'),
        limit: z
          .number()
          .int()
          .min(1)
          .max(200)
          .optional()
          .describe(
            'Maximum rows per list (facts and events separately) when no ref is given; ignored when ref scopes one fact (max 200)',
          ),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { ref?: string; limit?: number }) => asToolResult(store.facts.history(args))),
  )

  server.registerTool(
    'fact_link',
    {
      title: 'Link knowledge',
      description:
        'Add a typed relation between two nodes: `src` and `dst` are kind:id refs (fact:F1, decision:D5, task:T3, plan:scope, entity:storage-layer). `rel` is a short lowercase-hyphen slug (affects, discovered-in, uses, about, implements, relates-to…). Entity nodes are auto-created; other nodes must exist. Idempotent — linking the same triple twice is a no-op. Use this to weave facts into the project graph so retrieval can walk from a component to everything known about it.',
      inputSchema: {
        src: z
          .string()
          .describe('Typed ref: fact:F1 | decision:D5 | task:T3 | plan:scope | entity:name'),
        rel: z
          .string()
          .describe(
            `Lowercase-hyphen relation slug (affects, uses, about…); max ${MAX_LINK_REL_LENGTH} characters`,
          ),
        dst: z
          .string()
          .describe('Typed ref: fact:F1 | decision:D5 | task:T3 | plan:scope | entity:name'),
      },
      annotations: IDEMPOTENT_ADDITIVE_ANNOTATIONS,
    },
    guard((args: { src: string; rel: string; dst: string }) =>
      asToolResult(store.graph.link(args.src, args.rel, args.dst)),
    ),
  )

  server.registerTool(
    'fact_unlink',
    {
      title: 'Unlink knowledge',
      description:
        'Remove a typed relation (same src/rel/dst triple as fact_link). Links are associations, not history, so removing a wrong edge is allowed; facts and decisions themselves are never deleted.',
      inputSchema: {
        src: z
          .string()
          .describe('Typed ref: fact:F1 | decision:D5 | task:T3 | plan:scope | entity:name'),
        rel: z
          .string()
          .describe(
            `Lowercase-hyphen relation slug (affects, uses, about…); max ${MAX_LINK_REL_LENGTH} characters`,
          ),
        dst: z
          .string()
          .describe('Typed ref: fact:F1 | decision:D5 | task:T3 | plan:scope | entity:name'),
      },
      annotations: IDEMPOTENT_DESTRUCTIVE_ANNOTATIONS,
    },
    guard((args: { src: string; rel: string; dst: string }) =>
      asToolResult(store.graph.unlink(args.src, args.rel, args.dst)),
    ),
  )

  server.registerTool(
    'fact_neighbourhood',
    {
      title: 'Knowledge neighbourhood',
      description:
        'Walk the project knowledge graph from a start node (kind:id) up to `depth` hops (1-5, default 2) in `direction` both|out|in. Returns the reachable nodes with labels and the edges among them — e.g. start at entity:storage-layer to see every fact, decision and task that touches it, or start at fact:F1 to see what it relates to. Use for impact questions ("what do we know about this component?") instead of grepping.',
      inputSchema: {
        start: z.string().describe('Start node as kind:id (e.g. entity:storage-layer or fact:F1)'),
        depth: z
          .number()
          .int()
          .min(1)
          .max(5)
          .optional()
          .describe('Maximum traversal hops 1-5 (default 2)'),
        direction: z
          .enum(TRAVERSAL_DIRECTIONS)
          .optional()
          .describe(`Traversal direction: ${TRAVERSAL_DIRECTIONS.join(', ')}`),
      },
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard((args: { start: string; depth?: number; direction?: TraversalDirection }) =>
      asToolResult(store.graph.neighbourhood(args.start, args.depth, args.direction)),
    ),
  )
}
