import { afterEach, describe, expect, it } from 'vitest'
import {
  PROFILE_CAPABILITIES,
  PROFILE_NAMES,
  type ProfileName,
  resolveProfile,
  toolsForProfile,
} from '../src/profiles.js'
import { createTestHarness, type TestHarness } from './support.js'

const ALL_TOOL_NAMES: readonly string[] = PROFILE_CAPABILITIES.admin.tools

const CORE_TOOL_NAMES = [
  'session_resume',
  'handoff_get',
  'handoff_set',
  'handoff_append',
  'decision_append',
  'decision_list',
  'decision_get',
  'fact_add',
  'fact_search',
  'fact_get',
  'plan_list',
  'plan_get',
  'plan_put',
  'search',
  'overview',
  'task_next',
  'task_get',
  'session_log_add',
  'session_get',
  'session_log_list',
] as const

const PROMPT_ARGS: Record<string, Record<string, string>> = {
  'session-start': {},
  'plan-from-requirements': { deliverable: 'fixture deliverable' },
  'plan-review': {},
  'drift-report': {},
  'readiness-brief': { taskId: 'T0' },
  'code-review': { taskId: 'T0' },
  'oracle-review': { taskId: 'T0' },
  'review-refute': { reviewRef: 'CR1', findingId: '1' },
  'review-triage': { reviewRef: 'CR1' },
  'review-recap': { reviewRef: 'CR1' },
  'task-completion': { taskId: 'T0' },
}

const harnesses: TestHarness[] = []

afterEach(async () => {
  for (const harness of harnesses.splice(0)) await harness.dispose()
})

async function seededHarness(profile: ProfileName): Promise<TestHarness> {
  const harness = await createTestHarness({ profile })
  harnesses.push(harness)
  harness.store.tasks.create({
    id: 'T0',
    title: 'profile fixture',
    status: 'in-progress',
    spec: 'AC: fixture behavior stays reachable',
  })
  harness.store.plan.put({ id: 'scope', title: 'Scope', content: 'fixture plan scope' })
  harness.store.facts.append({
    kind: 'note',
    title: 'fixture fact',
    body: 'fixture body',
    origin: 'user',
    links: [{ rel: 'affects', dst: 'entity:fixture' }],
  })
  harness.store.sessionLog.append({ session: 'profile-test', outcome: 'seeded fixture' })
  try {
    harness.store.reviews.start({
      taskId: 'T0',
      headSha: 'head-fixture',
      changedPaths: ['docs/fixture.md'],
      linesChanged: 1,
      risk: 'low',
      oracle: 'AC: fixture behavior stays reachable',
      reviewer: 'fixture-reviewer',
      freshContext: false,
    })
  } catch {
    return harness
  }
  return harness
}

function promptText(result: {
  messages: { content: { type: string; text?: string } | { type: string; text?: string }[] }[]
}): string {
  const parts: string[] = []
  for (const message of result.messages) {
    const blocks = Array.isArray(message.content) ? message.content : [message.content]
    for (const block of blocks) {
      if (block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
    }
  }
  return parts.join('\n')
}

function mentionedTools(text: string): string[] {
  return ALL_TOOL_NAMES.filter((name) => new RegExp(`\\b${name}\\b`).test(text))
}

describe('core profile defaults', () => {
  it('resolves missing and empty profiles to core while full profiles stay opt-in', () => {
    expect(resolveProfile(undefined)).toBe('core')
    expect(resolveProfile('')).toBe('core')
    expect(resolveProfile('   ')).toBe('core')
    expect(resolveProfile('all')).toBe('all')
    expect(resolveProfile('CORE')).toBe('core')
    expect(() => resolveProfile('unknown-profile')).toThrow(/HARNESS_PROFILE/)
  })

  it('exposes exactly the 20 curated core tools without lifecycle mutations', () => {
    expect(PROFILE_CAPABILITIES.core.tools).toEqual(CORE_TOOL_NAMES)
    expect(toolsForProfile('core')).toHaveLength(20)
    for (const excluded of [
      'task_create',
      'task_update',
      'task_delete',
      'task_list',
      'task_set_deps',
      'task_claim',
      'task_renew',
      'task_release',
      'task_reclaim',
      'requirement_set',
      'criteria_set',
      'readiness_set',
      'readiness_get',
      'review_start',
      'review_close',
      'session_start',
      'session_checkpoint',
      'session_close',
      'project_doctor',
      'harness_export',
      'harness_import',
      'entity_merge',
      'context_for_task',
    ]) {
      expect(PROFILE_CAPABILITIES.core.tools).not.toContain(excluded)
    }
    expect(PROFILE_CAPABILITIES.core.prompts).toEqual(['plan-review'])
    expect(PROFILE_CAPABILITIES.core.resources).toContain('session-log')
    expect(PROFILE_CAPABILITIES.core.resources).not.toContain('sessions')
    expect(PROFILE_CAPABILITIES.core.resources).not.toContain('facts')
  })

  it('advertises every tool named by core session_resume handles on a fresh store', async () => {
    const harness = await createTestHarness({ profile: 'core' })
    harnesses.push(harness)
    const result = (await harness.ok('session_resume', {})) as {
      handles?: Record<string, unknown>
    }
    const advertised = new Set(PROFILE_CAPABILITIES.core.tools)
    const mentioned = new Set<string>()
    for (const [key, value] of Object.entries(result.handles ?? {})) {
      if (typeof value !== 'string') continue
      const toolName = value.trim().split(/\s+/)[0] ?? ''
      expect(toolName, `handles.${key}`).not.toBe('')
      mentioned.add(toolName)
      expect(advertised.has(toolName), `handles.${key} -> ${value}`).toBe(true)
    }
    expect(mentioned.has('overview')).toBe(true)
    expect(mentioned.has('handoff_get')).toBe(true)
    expect(mentioned.has('task_next')).toBe(true)
    expect(mentioned.has('session_log_list')).toBe(true)
    const text = await harness.okText('session_resume', {})
    const foreign = ALL_TOOL_NAMES.filter(
      (name) => !advertised.has(name) && new RegExp(`\\b${name}\\b`).test(text),
    )
    expect(foreign).toEqual([])
  })

  it('keeps the other profile tool counts unchanged and all equal to the full surface', () => {
    expect(PROFILE_CAPABILITIES.memory.tools).toHaveLength(36)
    expect(PROFILE_CAPABILITIES.development.tools).toHaveLength(62)
    expect(PROFILE_CAPABILITIES.strict.tools).toHaveLength(63)
    expect(PROFILE_CAPABILITIES.admin.tools).toHaveLength(67)
    expect(PROFILE_CAPABILITIES.all.tools).toHaveLength(67)
    expect([...PROFILE_CAPABILITIES.all.tools].sort()).toEqual(
      [...PROFILE_CAPABILITIES.admin.tools].sort(),
    )
    expect(PROFILE_NAMES).toEqual(['all', 'memory', 'development', 'strict', 'admin', 'core'])
  })
})

describe('profile prompt and resource consistency', () => {
  it('only advertises prompts and resources whose instructions stay inside the profile tool set', async () => {
    for (const profile of PROFILE_NAMES) {
      const harness = await seededHarness(profile)
      const allowed = new Set(PROFILE_CAPABILITIES[profile].tools)

      const prompts = await harness.client.listPrompts()
      expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(
        [...PROFILE_CAPABILITIES[profile].prompts].sort(),
      )
      for (const prompt of prompts.prompts) {
        const args = PROMPT_ARGS[prompt.name]
        expect(args, `missing fixture args for ${prompt.name}`).toBeDefined()
        if (args === undefined) continue
        const result = await harness.client.getPrompt({
          name: prompt.name,
          arguments: args,
        })
        const rendered = promptText(result)
        expect(rendered.length).toBeGreaterThan(0)
        const foreign = mentionedTools(`${prompt.description ?? ''}\n${rendered}`).filter(
          (name) => !allowed.has(name),
        )
        expect(foreign, `${profile} prompt ${prompt.name}`).toEqual([])
      }

      const resources = await harness.client.listResources()
      for (const resource of resources.resources) {
        const foreignDescription = mentionedTools(resource.description ?? '').filter(
          (name) => !allowed.has(name),
        )
        expect(foreignDescription, `${profile} resource ${resource.uri} description`).toEqual([])
        const result = await harness.client.readResource({ uri: resource.uri })
        expect(result.contents.length, `${profile} resource ${resource.uri}`).toBeGreaterThan(0)
      }
    }
  }, 30_000)

  it('validates profile discovery parity and serialized schema byte budgets', async () => {
    const ceilings: Record<ProfileName, number> = {
      all: 125_000,
      memory: 52_000,
      development: 110_000,
      strict: 115_000,
      admin: 125_000,
      core: 38_000,
    }
    for (const profile of PROFILE_NAMES) {
      const harness = await createTestHarness({ profile })
      harnesses.push(harness)
      const tools = await harness.client.listTools()
      const names = tools.tools.map((tool) => tool.name)
      const expected = [...PROFILE_CAPABILITIES[profile].tools]
      expect(names.slice().sort(), `${profile} tool discovery`).toEqual(expected.sort())
      expect(new Set(names).size, `${profile} unique tools`).toBe(names.length)
      const schemaBytes = Buffer.byteLength(JSON.stringify(tools.tools), 'utf8')
      expect(schemaBytes, `${profile} schema bytes`).toBeLessThanOrEqual(ceilings[profile])
      const prompts = await harness.client.listPrompts()
      expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(
        [...PROFILE_CAPABILITIES[profile].prompts].sort(),
      )
      const overview = (await harness.ok('overview')) as { profile: string }
      expect(overview.profile).toBe(profile)
      if (profile === 'strict' || profile === 'admin') {
        const doctor = (await harness.ok('project_doctor')) as { profile: string }
        expect(doctor.profile).toBe(profile)
      }
    }
  })

  it('renders memory prompts with knowledge/plan/decision tools instead of hidden task or review tools', async () => {
    const harness = await seededHarness('memory')
    const start = promptText(
      await harness.client.getPrompt({ name: 'session-start', arguments: {} }),
    )
    expect(start).toContain('memory profile')
    expect(start).toContain('session_resume')
    expect(start).toContain('fact_search')
    expect(start).not.toMatch(/\btask_create\b|\btask_update\b|\bsession_close\b/)
    const plan = promptText(
      await harness.client.getPrompt({
        name: 'plan-from-requirements',
        arguments: { deliverable: 'memory plan' },
      }),
    )
    expect(plan).toContain('plan_put')
    expect(plan).toContain('development or strict profile')
    expect(plan).not.toMatch(/\btask_create\b|\brequirement_set\b|\bcriteria_set\b/)
    const drift = promptText(
      await harness.client.getPrompt({ name: 'drift-report', arguments: {} }),
    )
    expect(drift).toContain('fact_confirm')
    expect(drift).toContain('session_log_add')
    expect(drift).not.toMatch(/\bproject_doctor\b|\bsession_close\b/)
  })
})
