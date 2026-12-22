import type { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { z } from 'zod'
import { projectDoctor } from '../../repositories/diagnostics.js'
import type { HarnessStore } from '../../store.js'
import { asToolResult, guard } from '../support.js'

export function registerDiagnosticsTools(server: McpServer, store: HarnessStore): void {
  server.registerTool(
    'project_doctor',
    {
      title: 'Project doctor',
      description:
        'Read-only diagnostics for the project store and an optional supplied harness dump. Checks a fixed catalog (broken-references, graph-cycles, dependency-cycles, duplicate-identities, missing-review-evidence, missing-readiness-evidence, expired-claims, knowledge-conflicts, stale-handoffs, session-drift, fts-mismatch, dump-compatibility, effective-policy) and returns per-check status, counts, bounded examples with actionable codes aligned to session_resume/task_get attention items (expired-claim/task_reclaim, knowledge-conflict/fact_dispute, missing-check/review_check, stale-handoff/handoff_set), recovery guidance, active profile and a drift snapshot. Optional client `metadata` (workspace, branch, head, worktree, files, versions, capabilities, tasks, reviews) checks session/handoff drift without any filesystem scan or automatic edits; unknown metadata stays unknown. Never returns raw fact/decision/review/spec/handoff bodies and never writes to the store or supplied dump; incompatible dump format, schema, or references are reported as checks instead of being imported.',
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
        workspace: z.string().optional(),
        branch: z.string().optional(),
        head: z.string().optional(),
        worktree: z.string().optional(),
        files: z.unknown().optional(),
        missingFiles: z.array(z.string()).optional(),
        versions: z.record(z.string(), z.string()).optional(),
        capabilities: z.array(z.string()).optional(),
        taskRefs: z.array(z.string()).optional(),
        reviewRefs: z.array(z.string()).optional(),
        tasks: z.array(z.unknown()).optional(),
        reviews: z.array(z.unknown()).optional(),
        current: z.unknown().optional(),
        restart: z.unknown().optional(),
        restartExpected: z.unknown().optional(),
        expectedRestart: z.unknown().optional(),
        restartAdvice: z.unknown().optional(),
        handoffRestart: z.unknown().optional(),
      },
      annotations: { readOnlyHint: true },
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
