import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { projectDoctor } from '../../repositories/diagnostics.js'
import type { HarnessStore } from '../../store.js'
import { asToolResult, guard, READ_ONLY_ANNOTATIONS } from '../support.js'

export function registerDiagnosticsTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'project_doctor',
    {
      title: 'Project doctor',
      description:
        'Read-only diagnostics for the project store and an optional supplied harness dump. Checks a fixed catalog (broken-references, graph-cycles, dependency-cycles, duplicate-identities, missing-review-evidence, missing-readiness-evidence, expired-claims, knowledge-conflicts, stale-handoffs, session-drift, fts-mismatch, dump-compatibility, effective-policy) and returns per-check status, counts, bounded examples with actionable codes aligned to session_resume/task_get attention items (expired-claim/task_reclaim, knowledge-conflict/fact_dispute, missing-check/review_check, stale-handoff/handoff_set), recovery guidance, active profile and a drift snapshot. Optional client `metadata` (workspace, branch, head, worktree, files, versions, capabilities, tasks, reviews) checks session/handoff drift without any filesystem scan or automatic edits; unknown metadata stays unknown. Never returns raw fact/decision/review/spec/handoff bodies and never writes to the store or supplied dump; incompatible dump format, schema, or references are reported as checks instead of being imported. Boundary: use `fact_health` for knowledge-base hygiene only and `review_health` for review-gate hygiene only; project_doctor is the store-wide diagnostic catalog.',
      inputSchema: {
        dump: z
          .unknown()
          .optional()
          .describe(
            'Optional harness_export payload to validate for compatibility without writing',
          ),
        metadata: z
          .unknown()
          .optional()
          .describe(
            'Optional client-supplied drift metadata (safe labels, files, versions, capabilities, tasks/reviews); compared without filesystem access or edits',
          ),
        workspace: z
          .string()
          .optional()
          .describe('Client-supplied workspace label for drift checks'),
        branch: z.string().optional().describe('Client-supplied branch label for drift checks'),
        head: z.string().optional().describe('Client-supplied head/revision label'),
        worktree: z.string().optional().describe('Client-supplied worktree label'),
        files: z
          .unknown()
          .optional()
          .describe('Client-supplied file metadata map/array for drift checks'),
        missingFiles: z
          .array(z.string())
          .optional()
          .describe('Client-supplied paths the client believes are missing'),
        versions: z
          .record(z.string(), z.string())
          .optional()
          .describe('Client-supplied version map'),
        capabilities: z.array(z.string()).optional().describe('Client-supplied capability list'),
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
    guard((args: Record<string, unknown>) => {
      const merged: Record<string, unknown> = {}
      if (args.metadata !== undefined) {
        if (
          typeof args.metadata !== 'object' ||
          args.metadata === null ||
          Array.isArray(args.metadata)
        ) {
          return asToolResult(projectDoctor(store, { dump: args.dump, metadata: args.metadata }))
        }
        Object.assign(merged, args.metadata as Record<string, unknown>)
      }
      for (const key of [
        'workspace',
        'branch',
        'head',
        'worktree',
        'files',
        'missingFiles',
        'versions',
        'capabilities',
        'taskRefs',
        'reviewRefs',
        'tasks',
        'reviews',
        'current',
        'restart',
        'restartExpected',
        'expectedRestart',
        'restartAdvice',
        'handoffRestart',
      ]) {
        if (args[key] !== undefined) merged[key] = args[key]
      }
      const metadata =
        Object.keys(merged).length === 0 && args.metadata === undefined ? undefined : merged
      return asToolResult(projectDoctor(store, { dump: args.dump, metadata }))
    }),
  )
}
