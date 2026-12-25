import { describe, expect, it } from 'vitest'
import { createTestHarness } from './support.js'

type ToolSchema = {
  description?: string
  properties?: Record<string, { description?: string; items?: unknown }>
  items?: unknown
  additionalProperties?: unknown
  patternProperties?: Record<string, unknown>
  anyOf?: unknown[]
  oneOf?: unknown[]
  allOf?: unknown[]
}

function collectSchemas(
  schema: unknown,
  path: string,
  out: { path: string; schema: ToolSchema }[],
) {
  if (!schema || typeof schema !== 'object') return
  const typed = schema as ToolSchema
  if (typed.properties && typeof typed.properties === 'object') {
    for (const [key, property] of Object.entries(typed.properties)) {
      const childPath = path ? `${path}.${key}` : key
      out.push({ path: childPath, schema: property as ToolSchema })
      collectSchemas(property, childPath, out)
    }
  }
  if (typed.items) collectSchemas(typed.items, `${path}[]`, out)
  if (typed.additionalProperties && typeof typed.additionalProperties === 'object') {
    collectSchemas(typed.additionalProperties, `${path}{}`, out)
  }
  if (typed.patternProperties && typeof typed.patternProperties === 'object') {
    for (const [pattern, property] of Object.entries(typed.patternProperties)) {
      collectSchemas(property, `${path}{${pattern}}`, out)
    }
  }
  for (const key of ['anyOf', 'oneOf', 'allOf'] as const) {
    if (Array.isArray(typed[key])) {
      for (const branch of typed[key] as unknown[]) collectSchemas(branch, path, out)
    }
  }
}

describe('tool definition health', () => {
  it('declares complete, accurate annotations across the full tool surface', async () => {
    const harness = await createTestHarness()
    try {
      const tools = (await harness.client.listTools()).tools
      expect(tools).toHaveLength(67)
      const readOnly = tools
        .filter((tool) => tool.annotations?.readOnlyHint === true)
        .map((tool) => tool.name)
        .sort()
      const writes = tools
        .filter((tool) => tool.annotations?.readOnlyHint !== true)
        .map((tool) => tool.name)
        .sort()
      expect(readOnly).toEqual(
        [
          'context_for_task',
          'criteria_get',
          'decision_get',
          'decision_list',
          'fact_get',
          'fact_health',
          'fact_history',
          'fact_neighbourhood',
          'fact_search',
          'handoff_get',
          'harness_export',
          'overview',
          'plan_export',
          'plan_get',
          'plan_list',
          'project_doctor',
          'readiness_get',
          'requirement_list',
          'review_get',
          'review_health',
          'review_list',
          'search',
          'session_get',
          'session_list',
          'session_log_list',
          'session_resume',
          'task_get',
          'task_list',
          'task_next',
        ].sort(),
      )
      expect(writes).toHaveLength(38)
      for (const tool of tools) {
        expect(tool.annotations, tool.name).toBeDefined()
        expect(tool.annotations?.openWorldHint, tool.name).toBe(false)
        if (tool.annotations?.readOnlyHint === true) {
          expect(tool.annotations.destructiveHint, tool.name).toBe(false)
          expect(tool.annotations.idempotentHint, tool.name).toBeUndefined()
        } else {
          expect(tool.annotations?.readOnlyHint, tool.name).toBeUndefined()
          expect(typeof tool.annotations?.destructiveHint, tool.name).toBe('boolean')
          expect(typeof tool.annotations?.idempotentHint, tool.name).toBe('boolean')
        }
      }
      expect(
        writes.filter((name) => {
          const tool = tools.find((candidate) => candidate.name === name)
          return tool?.annotations?.idempotentHint === true
        }),
      ).toEqual(['fact_link', 'fact_unlink', 'session_close'].sort())
      expect(
        writes.filter((name) => {
          const tool = tools.find((candidate) => candidate.name === name)
          return tool?.annotations?.destructiveHint === true
        }),
      ).toEqual(
        [
          'criteria_set',
          'decision_append',
          'entity_merge',
          'fact_add',
          'fact_supersede',
          'fact_unlink',
          'handoff_set',
          'harness_import',
          'plan_delete',
          'plan_put',
          'requirement_set',
          'review_close',
          'review_coverage',
          'review_refute',
          'review_resolve',
          'review_start',
          'review_verify_criteria',
          'session_close',
          'task_delete',
          'task_reclaim',
          'task_set_deps',
          'task_update',
        ].sort(),
      )
    } finally {
      await harness.dispose()
    }
  })

  it('documents every input schema property including nested fields', async () => {
    const harness = await createTestHarness()
    try {
      const tools = (await harness.client.listTools()).tools
      const missing: string[] = []
      let properties = 0
      for (const tool of tools) {
        const collected: { path: string; schema: ToolSchema }[] = []
        collectSchemas(tool.inputSchema, '', collected)
        properties += collected.length
        for (const entry of collected) {
          if (!entry.schema.description || entry.schema.description.trim().length === 0) {
            missing.push(`${tool.name}:${entry.path}`)
          }
        }
      }
      expect(missing).toEqual([])
      expect(properties).toBeGreaterThanOrEqual(546)
    } finally {
      await harness.dispose()
    }
  })

  it('states explicit boundaries for overlapping tools', async () => {
    const harness = await createTestHarness()
    try {
      const tools = (await harness.client.listTools()).tools
      const description = (name: string) =>
        tools.find((tool) => tool.name === name)?.description ?? ''
      const pairs: [string, string][] = [
        ['search', 'fact_search'],
        ['fact_search', 'search'],
        ['overview', 'session_resume'],
        ['session_resume', 'overview'],
        ['project_doctor', 'fact_health'],
        ['project_doctor', 'review_health'],
        ['fact_health', 'project_doctor'],
        ['fact_health', 'review_health'],
        ['review_health', 'fact_health'],
        ['review_health', 'project_doctor'],
        ['session_log_add', 'session_close'],
        ['session_close', 'session_log_add'],
      ]
      for (const [name, sibling] of pairs) {
        expect(description(name), `${name} should name ${sibling}`).toContain(`\`${sibling}\``)
      }
    } finally {
      await harness.dispose()
    }
  })

  it('keeps tool descriptions concise while preserving the longest budgets', async () => {
    const harness = await createTestHarness()
    try {
      const tools = (await harness.client.listTools()).tools
      const lengths = tools.map((tool) => (tool.description ?? '').length)
      expect(Math.max(...lengths)).toBeLessThan(1600)
      expect(lengths.reduce((sum, length) => sum + length, 0)).toBeLessThan(36000)
    } finally {
      await harness.dispose()
    }
  })
})
