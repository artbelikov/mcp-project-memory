import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import {
  DUMP_FORMAT,
  exportHarness,
  type ImportMode,
  importHarness,
} from '../../repositories/transfer.js'
import type { HarnessStore } from '../../store.js'
import { asToolResult, guard } from '../support.js'

const dumpRow = z.record(z.string(), z.unknown())

const dumpSchema = z.object({
  format: z.literal(DUMP_FORMAT),
  schemaVersion: z.number().int().positive(),
  exportedAt: z.string().optional(),
  project: z.object({
    id: z.string().describe('Durable UUID identifying the source project store'),
    name: z.string().describe('Project name stored with the identity'),
    createdAt: z.string().describe('ISO timestamp when the project identity was assigned'),
  }),
  tasks: z.array(dumpRow),
  task_claims: z.array(dumpRow),
  task_deps: z.array(dumpRow),
  task_dep_history: z.array(dumpRow),
  task_tombstones: z.array(dumpRow),
  task_allocator: z.array(dumpRow),
  task_id_anomalies: z.array(dumpRow),
  readiness_checks: z.array(dumpRow),
  readiness_requirement_snapshots: z.array(dumpRow),
  requirements: z.array(dumpRow),
  task_criteria: z.array(dumpRow),
  sessions: z.array(dumpRow),
  session_checkpoints: z.array(dumpRow),
  session_refs: z.array(dumpRow),
  session_close_requests: z.array(dumpRow),
  decisions: z.array(dumpRow),
  session_log: z.array(dumpRow),
  handoff_sections: z.array(dumpRow),
  plan_sections: z.array(dumpRow),
  facts: z.array(dumpRow),
  fact_confirmations: z.array(dumpRow),
  fact_events: z.array(dumpRow),
  entities: z.array(dumpRow),
  links: z.array(dumpRow),
  reviews: z.array(dumpRow),
  review_findings: z.array(dumpRow),
  review_refutations: z.array(dumpRow),
  review_checks: z.array(dumpRow),
  review_coverage: z.array(dumpRow),
  review_criteria: z.array(dumpRow),
})

export function registerPortabilityTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'harness_export',
    {
      title: 'Export harness',
      description:
        'Dump the whole store as one consistent read-snapshot JSON payload: format tag, schemaVersion, the durable project identity (id, name, createdAt), and every raw row of tasks, task_claims, task_deps, task_dep_history, task_tombstones, task_allocator, task_id_anomalies, readiness_checks, readiness_requirement_snapshots, requirements, task_criteria, sessions, session_checkpoints, session_refs, session_close_requests, decisions, session_log, handoff_sections (global/project/task/worktree scopes with revisions and tombstones), plan_sections, facts (including subject/attribute/value/environment conflict metadata), fact_confirmations, fact_events (append-only dispute/qualify/supersede/resolve actions), entities, links, reviews, review_findings, review_refutations, review_checks, review_coverage and review_criteria. Read-only — use it for backups, for diffing two projects, or as the input of harness_import after moving the data. Restore/import invalidates every active claim lease (state invalidated, reason restored) so no stale token survives a restore while released/invalidated history round-trips. The schemaVersion must match the importing server; the dump carries no absolute paths.',
      annotations: { readOnlyHint: true },
    },
    guard(() => asToolResult(exportHarness(store.db))),
  )

  server.registerTool(
    'harness_import',
    {
      title: 'Import harness',
      description:
        "Load a dump produced by harness_export. `mode` is required: `replace` wipes every data table first (destructive, use with a backup/restore); `merge` adds only missing rows when the target is an empty store or a compatible same-project history (identical rows are skipped, a monotonic task-allocator advance is counted as updated, and unrelated project UUIDs, divergent same-ID rows, inconsistent child references and ambiguous task ancestry are rejected atomically with recovery guidance); `preview` reports per-table rows that would be inserted, identical rows skipped, rows updated and conflicts without writing anything, counting invalid/dangling/duplicate/cycle/structural rows in their actual table across every validated reference class for both empty and non-empty targets, including all cyclic SCC edges and cycles formed across target and incoming histories; malformed/duplicate anomaly rows never authorize dangling refs. Incompatible format or schema versions fail with backup/upgrade/schema/server recovery guidance and write nothing. Import into an empty store adopts the dump's project identity. Replacing a non-empty store with a different project identity is rejected until you pass confirmProjectId equal to the dump's project.id (the error previews both identities and writes nothing). Active claim leases in a dump are restored as invalidated/quarantined rows (invalidated_reason restored) so restored tasks can be claimed fresh and old tokens never remain valid; released/invalidated claim history rounds-trips. Handoff scope labels/revisions/tombstone rows are validated (safe relative labels, task scope refs, section names and body limits). The dump format tag and schemaVersion must match this server, every reference class is validated before commit (task claims, task dependencies and cycles, tombstones, readiness serves, sessions and checkpoints, session evidence refs, session close idempotency records, links and entity rows, review children, facts/decisions task_id and supersedes, conflict metadata, fact confirmations and fact events, session log and legacy unscoped rows, dependency history and task anomalies, with explicit anomaly records preserved), the FTS index is rebuilt and verified to parity, and the whole import runs in one transaction with revalidation inside BEGIN IMMEDIATE — it either applies completely or not at all. Returns per-table inserted/skipped/updated/conflict counts and conflict details.",
      inputSchema: {
        data: dumpSchema,
        mode: z.enum(['replace', 'merge', 'preview']),
        confirmProjectId: z
          .string()
          .optional()
          .describe(
            'Explicit confirmation for replace into a non-empty store with a different project identity: pass the dump project.id',
          ),
      },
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
