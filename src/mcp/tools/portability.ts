import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  DUMP_FORMAT,
  exportHarness,
  type ImportMode,
  importHarness,
} from '../../repositories/transfer.js'
import type { HarnessStore } from '../../store.js'
import { asToolResult, DESTRUCTIVE_ANNOTATIONS, guard, READ_ONLY_ANNOTATIONS } from '../support.js'

const dumpRow = z.record(z.string(), z.unknown())

const tableRows = (table: string) => z.array(dumpRow).describe(`Raw ${table} rows from the dump`)

const dumpSchema = z.object({
  format: z.literal(DUMP_FORMAT).describe('Dump format tag; must equal mcp-project-memory'),
  schemaVersion: z
    .number()
    .int()
    .positive()
    .describe('Dump schema version; must match this server'),
  exportedAt: z.string().optional().describe('ISO timestamp when the dump was exported'),
  project: z
    .object({
      id: z.string().describe('Durable UUID identifying the source project store'),
      name: z.string().describe('Project name stored with the identity'),
      createdAt: z.string().describe('ISO timestamp when the project identity was assigned'),
    })
    .describe('Durable project identity row (id, name, createdAt)'),
  tasks: tableRows('tasks'),
  task_claims: tableRows('task_claims'),
  task_deps: tableRows('task_deps'),
  task_dep_history: tableRows('task_dep_history'),
  task_tombstones: tableRows('task_tombstones'),
  task_allocator: tableRows('task_allocator'),
  task_id_anomalies: tableRows('task_id_anomalies'),
  readiness_checks: tableRows('readiness_checks'),
  readiness_requirement_snapshots: tableRows('readiness_requirement_snapshots'),
  requirements: tableRows('requirements'),
  task_criteria: tableRows('task_criteria'),
  sessions: tableRows('sessions'),
  session_checkpoints: tableRows('session_checkpoints'),
  session_refs: tableRows('session_refs'),
  session_close_requests: tableRows('session_close_requests'),
  decisions: tableRows('decisions'),
  session_log: tableRows('session_log'),
  handoff_sections: tableRows('handoff_sections'),
  plan_sections: tableRows('plan_sections'),
  facts: tableRows('facts'),
  fact_confirmations: tableRows('fact_confirmations'),
  fact_events: tableRows('fact_events'),
  entities: tableRows('entities'),
  links: tableRows('links'),
  reviews: tableRows('reviews'),
  review_findings: tableRows('review_findings'),
  review_refutations: tableRows('review_refutations'),
  review_checks: tableRows('review_checks'),
  review_coverage: tableRows('review_coverage'),
  review_criteria: tableRows('review_criteria'),
})

export function registerPortabilityTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'harness_export',
    {
      title: 'Export harness',
      description:
        'Dump the whole store as one consistent read-snapshot JSON payload: format tag, schemaVersion, the durable project identity (id, name, createdAt), and every raw row of tasks, task_claims, task_deps, task_dep_history, task_tombstones, task_allocator, task_id_anomalies, readiness_checks, readiness_requirement_snapshots, requirements, task_criteria, sessions, session_checkpoints, session_refs, session_close_requests, decisions, session_log, handoff_sections (global/project/task/worktree scopes with revisions and tombstones), plan_sections, facts (including subject/attribute/value/environment conflict metadata), fact_confirmations, fact_events (append-only dispute/qualify/supersede/resolve actions), entities, links, reviews, review_findings, review_refutations, review_checks, review_coverage and review_criteria. Read-only — use it for backups, for diffing two projects, or as the input of harness_import after moving the data. Restore/import invalidates every active claim lease (state invalidated, reason restored) so no stale token survives a restore while released/invalidated history round-trips. The schemaVersion must match the importing server; the dump carries no absolute paths.',
      annotations: READ_ONLY_ANNOTATIONS,
    },
    guard(() => asToolResult(exportHarness(store.db))),
  )

  server.registerTool(
    'harness_import',
    {
      title: 'Import harness',
      description:
        'Load a dump produced by harness_export. `mode` is required: `replace` wipes every data table first (destructive; back up first); `merge` adds only missing rows to an empty or compatible same-project store, skipping identical rows and rejecting divergent IDs, unrelated project identities, inconsistent references or cyclic/ambiguous ancestry atomically; `preview` reports per-table inserts, updates and conflicts without writing. Incompatible format/schema versions fail with recovery guidance. Import into an empty store adopts the dump project identity; replacing a non-empty store with a different identity requires confirmProjectId equal to the dump project.id. Active dump claims restore as invalidated/quarantined rows so stale tokens cannot survive, while released/invalidated claim history round-trips. Handoff scope labels, revisions and tombstones are validated; every reference class, conflict, fact/decision link, dependency history and anomaly record is validated before commit, and malformed or duplicate anomaly rows never authorize dangling references. FTS is rebuilt and verified to parity; the whole import is one atomic transaction (BEGIN IMMEDIATE) that applies completely or not at all. Returns per-table inserted/skipped/updated/conflict counts and conflicts.',
      inputSchema: {
        data: dumpSchema.describe(
          'Dump payload produced by harness_export; includes project identity and all raw table rows',
        ),
        mode: z
          .enum(['replace', 'merge', 'preview'])
          .describe(
            'Import mode: replace wipes data tables first, merge adds missing rows to a compatible store, preview reports per-table changes without writing',
          ),
        confirmProjectId: z
          .string()
          .optional()
          .describe(
            'Explicit confirmation for replace into a non-empty store with a different project identity: pass the dump project.id',
          ),
      },
      annotations: DESTRUCTIVE_ANNOTATIONS,
    },
    guard(
      (args: { data: z.output<typeof dumpSchema>; mode: ImportMode; confirmProjectId?: string }) =>
        asToolResult(
          importHarness(store.db, args.data, args.mode, {
            confirmProjectId: args.confirmProjectId,
          }),
        ),
    ),
  )
}
