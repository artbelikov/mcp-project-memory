import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { resolveConfig, SERVER_VERSION } from '../src/config.js'
import {
  PROFILE_CAPABILITIES,
  PROFILE_NAMES,
  type ProfileName,
  resolveProfile,
} from '../src/profiles.js'
import type { Overview, SearchResults } from '../src/store.js'
import {
  createTestHarness,
  firstText,
  resourceMarkdown,
  resourceText,
  type TestHarness,
} from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

const TOOL_NAMES = [
  'task_next',
  'task_list',
  'task_get',
  'task_create',
  'task_update',
  'task_delete',
  'task_set_deps',
  'task_claim',
  'task_renew',
  'task_release',
  'task_reclaim',
  'readiness_set',
  'readiness_get',
  'requirement_set',
  'requirement_list',
  'criteria_set',
  'criteria_get',
  'session_log_add',
  'session_log_list',
  'session_start',
  'session_checkpoint',
  'session_get',
  'session_list',
  'session_resume',
  'session_close',
  'context_for_task',
  'decision_append',
  'decision_list',
  'decision_get',
  'handoff_get',
  'handoff_set',
  'handoff_append',
  'plan_list',
  'plan_get',
  'plan_put',
  'project_doctor',
  'plan_delete',
  'plan_export',
  'overview',
  'search',
  'fact_add',
  'fact_get',
  'fact_search',
  'fact_dispute',
  'fact_qualify',
  'fact_resolve',
  'fact_supersede',
  'fact_history',
  'fact_link',
  'fact_unlink',
  'fact_neighbourhood',
  'fact_confirm',
  'fact_health',
  'entity_merge',
  'review_start',
  'review_record_findings',
  'review_refute',
  'review_resolve',
  'review_check',
  'review_coverage',
  'review_verify_criteria',
  'review_close',
  'review_get',
  'review_list',
  'review_health',
  'harness_export',
  'harness_import',
] as const

describe('tool catalogue', () => {
  it('exposes the full protocol surface', async () => {
    const { tools } = await harness.client.listTools()
    const names = tools.map((tool) => tool.name).sort()
    expect(names).toEqual([...TOOL_NAMES].sort())
  })

  it('marks read-only tools and leaves mutators unmarked', async () => {
    const { tools } = await harness.client.listTools()
    const byName = new Map(tools.map((tool) => [tool.name, tool]))
    for (const name of [
      'overview',
      'task_next',
      'task_list',
      'readiness_get',
      'plan_export',
      'search',
      'fact_search',
      'fact_get',
      'fact_neighbourhood',
      'fact_health',
      'review_get',
      'review_list',
      'review_health',
      'harness_export',
      'session_get',
      'session_list',
      'session_resume',
    ]) {
      expect(byName.get(name)?.annotations?.readOnlyHint).toBe(true)
    }
    for (const name of [
      'task_create',
      'task_update',
      'readiness_set',
      'decision_append',
      'handoff_set',
      'fact_add',
      'fact_link',
      'fact_confirm',
      'entity_merge',
      'harness_import',
    ]) {
      expect(byName.get(name)?.annotations?.readOnlyHint).toBeUndefined()
    }
  })
})

describe('resources', () => {
  it('expose the overview, board, handoff, decisions, log and plan', async () => {
    const list = await harness.client.listResources()
    const uris = list.resources.map((resource) => resource.uri).sort()
    expect(uris).toEqual(
      [
        'harness://overview',
        'harness://doctor',
        'harness://tasks',
        'harness://resume',
        'harness://sessions',
        'harness://handoff',
        'harness://decisions',
        'harness://decisions/history',
        'harness://facts',
        'harness://session-log',
        'harness://reviews',
        'harness://plan',
      ].sort(),
    )
    expect(await resourceText(harness, 'harness://tasks')).toEqual({
      tasks: [],
      total: 0,
      nextCursor: null,
      truncated: false,
    })
    expect(await resourceText(harness, 'harness://overview')).toMatchObject({ tasks: { total: 0 } })
    expect(await resourceText(harness, 'harness://handoff')).toEqual({
      sections: [],
      updatedAt: null,
    })
    expect(await resourceText(harness, 'harness://decisions')).toEqual({
      decisions: [],
      total: 0,
      nextCursor: null,
      truncated: false,
    })
    expect(await resourceText(harness, 'harness://facts')).toEqual({
      facts: [],
      total: 0,
      nextCursor: null,
      truncated: false,
    })
    expect(await resourceText(harness, 'harness://session-log')).toEqual({
      entries: [],
      total: 0,
      nextCursor: null,
      truncated: false,
    })
    expect(await resourceText(harness, 'harness://reviews')).toEqual({
      reviews: [],
      total: 0,
      nextCursor: null,
      truncated: false,
    })
    expect(await resourceMarkdown(harness, 'harness://plan')).toBe('# Plan\n\nNo sections yet.\n')
  })

  it('returns project identity, versions, effective gates and archive status without paths', async () => {
    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.project.id).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i,
    )
    expect(snapshot.project.name).toBe('default')
    expect(snapshot.versions).toEqual({ server: SERVER_VERSION, schema: 21 })
    expect(snapshot.gates).toEqual({ review: 'off', readiness: 'off' })
    expect(snapshot.archive).toEqual({
      archived: 0,
      tombstones: 0,
      anomalies: { count: 0, samples: [] },
    })
    const text = JSON.stringify(snapshot)
    expect(text).not.toContain('harness.db')
    expect(text).not.toMatch(/[A-Za-z]:\\\\/)
  })

  it('expand task template reads including the spec and edges', async () => {
    await harness.ok('task_create', { id: 'T0', title: 'root', spec: 'the seed' })
    await harness.ok('task_create', { id: 'T1', title: 'child' })
    await harness.ok('task_set_deps', { id: 'T1', dependsOn: ['T0'] })
    const list = await harness.client.listResources()
    expect(list.resources.map((resource) => resource.uri)).toContain('harness://tasks/T0')
    const detail = (await resourceText(harness, 'harness://tasks/T1')) as {
      task: { id: string }
      dependsOn: string[]
    }
    expect(detail.task.id).toBe('T1')
    expect(detail.dependsOn).toEqual(['T0'])
    const text = await harness.readResource('harness://tasks/nope').then(
      () => null,
      (error: unknown) => error,
    )
    expect(text).toBeInstanceOf(Error)
  })
})

describe('search', () => {
  beforeEach(async () => {
    await harness.ok('task_create', {
      id: 'T1',
      title: 'notification engine',
      spec: 'long-poll loop; backoff 1s to 30s',
    })
    await harness.ok('task_create', {
      id: 'T2',
      title: 'composer + send flow',
      spec: 'pill composer',
    })
    await harness.ok('decision_append', {
      title: 'engine poll window',
      body: 'gateway kills idle long-polls at ~15 s, so the engine polls with a 10 s window',
      category: 'api-facts',
    })
    await harness.ok('plan_put', {
      id: 'architecture',
      title: 'Architecture',
      content: 'notification engine long-polls; rate queue spaces calls',
    })
    await harness.ok('plan_put', { id: 'scope', title: 'Scope', content: 'text only, no media' })
    await harness.ok('plan_put', { id: 'plain', title: 'Engine notes', content: 'plain body' })
  })

  it('falls back to a plain snippet when the hit is only in the title', async () => {
    const results = (await harness.ok('search', { query: 'engine notes' })) as SearchResults
    expect(results.plan.map((section) => section.id)).toEqual(['plain'])
    const [section] = results.plan
    expect(section?.snippet).toBe('plain body')
  })

  it('finds records across collections', async () => {
    const results = (await harness.ok('search', { query: 'long-poll' })) as SearchResults
    expect(results.tasks.map((task) => task.id)).toEqual(['T1'])
    expect(results.decisions).toHaveLength(1)
    const [decision] = results.decisions
    expect(decision?.ref).toBe('D1')
    expect(results.plan.map((section) => section.id)).toEqual(['architecture'])
    const [section] = results.plan
    expect(section?.snippet).toContain('long-polls')
  })

  it('requires every term and searches specs too', async () => {
    const results = (await harness.ok('search', { query: 'engine backoff' })) as SearchResults
    expect(results.tasks.map((task) => task.id)).toEqual(['T1'])
    const noHit = (await harness.ok('search', { query: 'engine media' })) as SearchResults
    expect(noHit.tasks).toEqual([])
    expect(noHit.decisions).toEqual([])
    expect(noHit.plan).toEqual([])
  })

  it('is case-insensitive and rejects empty queries', async () => {
    const results = (await harness.ok('search', { query: '  PILL  Composer ' })) as SearchResults
    expect(results.tasks.map((task) => task.id)).toEqual(['T2'])
    for (const emptyQuery of ['   ', '']) {
      const text = await harness.err('search', { query: emptyQuery })
      expect(text).toBe('invalid: query must be a non-empty string')
    }
    const overLong = await harness.err('search', { query: 'q'.repeat(121) })
    expect(overLong).toBe('invalid: query is 121 characters; limit 120 (over by 1)')
  })

  it('respects the per-collection limit', async () => {
    await harness.ok('plan_put', { id: 'later', title: 'Later', content: 'engine notes' })
    const results = (await harness.ok('search', { query: 'engine', limit: 1 })) as SearchResults
    expect(results.tasks).toHaveLength(1)
    expect(results.plan).toHaveLength(1)
    const [section] = results.plan
    expect(section?.id).toBe('architecture')
  })

  it('feeds the overview from the same store', async () => {
    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.plan.sections).toBe(3)
    expect(snapshot.tasks.total).toBe(2)
    const [latest] = snapshot.recentDecisions
    expect(latest?.ref).toBe('D1')
  })
})

describe('bounded resource projections', () => {
  it('keeps spec and body text out of list resources and overview while detail handles keep full content', async () => {
    const spec = `RESOURCE-SPEC ${'s'.repeat(1980)}`
    await harness.ok('task_create', { id: 'T0', title: 'bounded task', spec })
    await harness.ok('handoff_set', { name: 'last-completed', body: '大'.repeat(4000) })
    await harness.ok('fact_add', {
      kind: 'note',
      title: 'bounded fact',
      body: `FACT-BODY ${'要'.repeat(1990)}`,
      origin: 'user',
    })
    await harness.ok('decision_append', {
      title: 'bounded decision',
      body: `DECISION-BODY ${'规'.repeat(1990)}`,
    })
    await harness.ok('session_log_add', { session: 'bounded-log', outcome: 'logged' })
    const tasks = (await resourceText(harness, 'harness://tasks')) as {
      tasks: { id: string; spec: string }[]
      total: number
      nextCursor: string | null
      truncated: boolean
    }
    expect(tasks.total).toBe(1)
    expect(tasks.tasks[0]?.spec).toBe('')
    expect(JSON.stringify(tasks)).not.toContain('RESOURCE-SPEC')
    expect(tasks.nextCursor).toBeNull()
    expect(tasks.truncated).toBe(false)
    const facts = (await resourceText(harness, 'harness://facts')) as {
      facts: { ref: string; body: string; bodyChars: number; bodyTruncated: boolean }[]
      total: number
      truncated: boolean
    }
    expect(facts.total).toBe(1)
    expect(facts.facts[0]?.bodyChars).toBe(2000)
    expect(facts.facts[0]?.bodyTruncated).toBe(true)
    expect(facts.facts[0]?.body.length ?? 0).toBeLessThanOrEqual(200)
    expect(facts.truncated).toBe(true)
    const decisions = (await resourceText(harness, 'harness://decisions')) as {
      decisions: Record<string, unknown>[]
      total: number
    }
    expect(decisions.total).toBe(1)
    expect(decisions.decisions[0]).not.toHaveProperty('body')
    expect(decisions.decisions[0]?.bodyChars).toBe(`DECISION-BODY ${'规'.repeat(1990)}`.length)
    const log = (await resourceText(harness, 'harness://session-log')) as {
      entries: { session: string }[]
      total: number
      nextCursor: string | null
      truncated: boolean
    }
    expect(log.total).toBe(1)
    expect(log.entries[0]?.session).toBe('bounded-log')
    expect(log.nextCursor).toBeNull()
    expect(log.truncated).toBe(false)
    const overview = (await resourceText(harness, 'harness://overview')) as Overview & {
      handoff: { sections: { name: string; body: string; bodyTruncated: boolean }[] }
    }
    expect(JSON.stringify(overview)).not.toContain('RESOURCE-SPEC')
    expect(JSON.stringify(overview)).not.toContain('大'.repeat(500))
    expect(overview.handoff.sections[0]?.bodyTruncated).toBe(true)
    expect(overview.truncated).toBe(true)
    const taskDetail = (await resourceText(harness, 'harness://tasks/T0')) as {
      task: { spec: string }
    }
    expect(taskDetail.task.spec).toBe(spec)
    const factDetail = (await resourceText(harness, 'harness://facts/F1')) as {
      fact: { body: string }
    }
    expect(factDetail.fact.body).toContain('FACT-BODY')
    expect(factDetail.fact.body.length).toBe(2000)
  })
})

describe('MCP profiles', () => {
  it('selects profiles from config, defaults to core and fails closed on unknown names', () => {
    expect(resolveConfig({}, path.resolve('E:/repo')).profile).toBe('core')
    expect(resolveConfig({ HARNESS_PROFILE: '' }, path.resolve('E:/repo')).profile).toBe('core')
    expect(resolveConfig({ HARNESS_PROFILE: '  ' }, path.resolve('E:/repo')).profile).toBe('core')
    expect(resolveProfile(undefined)).toBe('core')
    for (const profile of PROFILE_NAMES) {
      expect(resolveConfig({ HARNESS_PROFILE: profile }, path.resolve('E:/repo')).profile).toBe(
        profile,
      )
      expect(resolveProfile(profile.toUpperCase())).toBe(profile)
    }
    expect(() => resolveConfig({ HARNESS_PROFILE: 'superuser' }, path.resolve('E:/repo'))).toThrow(
      /HARNESS_PROFILE/,
    )
    expect(() => resolveProfile('nope')).toThrow(/all, memory, development, strict, admin, core/)
  })

  it('applies strict policy floors without silently lowering configured gates', () => {
    const cwd = path.resolve('E:/repo')
    const strict = resolveConfig(
      { HARNESS_PROFILE: 'strict', HARNESS_REVIEW_GATE: 'off', HARNESS_READINESS_GATE: 'off' },
      cwd,
    )
    expect(strict).toMatchObject({
      profile: 'strict',
      reviewGate: 'enforce',
      readinessGate: 'enforce',
    })
    for (const profile of ['all', 'memory', 'development', 'admin', 'core'] as ProfileName[]) {
      const lower = resolveConfig(
        { HARNESS_PROFILE: profile, HARNESS_REVIEW_GATE: 'off', HARNESS_READINESS_GATE: 'off' },
        cwd,
      )
      expect(lower.reviewGate).toBe('off')
      expect(lower.readinessGate).toBe('off')
    }
    expect(
      resolveConfig(
        {
          HARNESS_PROFILE: 'memory',
          HARNESS_REVIEW_GATE: 'enforce',
          HARNESS_READINESS_GATE: 'enforce',
        },
        cwd,
      ),
    ).toMatchObject({ reviewGate: 'enforce', readinessGate: 'enforce' })
    expect(
      resolveConfig(
        {
          HARNESS_PROFILE: 'development',
          HARNESS_REVIEW_GATE: 'warn',
          HARNESS_READINESS_GATE: 'warn',
        },
        cwd,
      ),
    ).toMatchObject({ reviewGate: 'warn', readinessGate: 'warn' })
  })

  it('advertises exactly the profile surface and refuses direct calls outside it', async () => {
    for (const profile of PROFILE_NAMES) {
      const harness = await createTestHarness({ profile })
      try {
        const expected = PROFILE_CAPABILITIES[profile]
        const tools = await harness.client.listTools()
        expect(tools.tools.map((tool) => tool.name).sort()).toEqual([...expected.tools].sort())
        const resources = await harness.client.listResources()
        const templates = await harness.client.listResourceTemplates()
        expect(
          [
            ...resources.resources.map((resource) => resource.name),
            ...templates.resourceTemplates.map((template) => template.name),
          ].sort(),
        ).toEqual([...expected.resources].sort())
        const prompts = await harness.client.listPrompts()
        expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(
          [...expected.prompts].sort(),
        )
      } finally {
        await harness.dispose()
      }
    }

    const core = await createTestHarness({ profile: 'core' })
    try {
      const names = (await core.client.listTools()).tools.map((tool) => tool.name)
      expect(names).toHaveLength(20)
      expect(names.sort()).toEqual([...PROFILE_CAPABILITIES.core.tools].sort())
      const refusedCoreCreate = await core.call('task_create', { title: 'refused' })
      expect(refusedCoreCreate.isError).toBe(true)
      expect(firstText(refusedCoreCreate)).toMatch(/not found/i)
      const refusedCoreClose = await core.call('session_close', {})
      expect(refusedCoreClose.isError).toBe(true)
      expect(firstText(refusedCoreClose)).toMatch(/not found/i)
      const refusedCoreTaskList = await core.call('task_list', {})
      expect(refusedCoreTaskList.isError).toBe(true)
      expect(firstText(refusedCoreTaskList)).toMatch(/not found/i)
      const refusedCoreContext = await core.call('context_for_task', {})
      expect(refusedCoreContext.isError).toBe(true)
      expect(firstText(refusedCoreContext)).toMatch(/not found/i)
      expect((await core.call('session_log_list', {})).isError).not.toBe(true)
    } finally {
      await core.dispose()
    }

    const memory = await createTestHarness({ profile: 'memory' })
    try {
      const names = (await memory.client.listTools()).tools.map((tool) => tool.name)
      for (const excluded of [
        'task_create',
        'task_update',
        'task_delete',
        'task_set_deps',
        'review_start',
        'review_close',
        'harness_import',
        'harness_export',
        'project_doctor',
        'entity_merge',
        'fact_unlink',
      ]) {
        expect(names).not.toContain(excluded)
      }
      for (const included of [
        'fact_add',
        'fact_search',
        'handoff_set',
        'plan_put',
        'decision_append',
        'overview',
        'search',
        'session_resume',
        'context_for_task',
        'requirement_list',
        'criteria_get',
        'session_get',
        'session_list',
      ]) {
        expect(names).toContain(included)
      }
      const refusedCreate = await memory.call('task_create', { title: 'refused' })
      expect(refusedCreate.isError).toBe(true)
      expect(firstText(refusedCreate)).toMatch(/not found/i)
      await expect(
        memory.client.getPrompt({ name: 'code-review', arguments: { taskId: 'T0' } }),
      ).rejects.toThrow(/not found/i)
      await expect(memory.readResource('harness://reviews')).rejects.toThrow(/not found/i)
    } finally {
      await memory.dispose()
    }

    const development = await createTestHarness({ profile: 'development' })
    try {
      const names = (await development.client.listTools()).tools.map((tool) => tool.name)
      for (const excluded of [
        'harness_export',
        'harness_import',
        'project_doctor',
        'entity_merge',
        'fact_unlink',
      ]) {
        expect(names).not.toContain(excluded)
      }
      for (const included of [
        'task_create',
        'task_update',
        'task_set_deps',
        'readiness_set',
        'review_start',
        'session_start',
        'session_close',
      ]) {
        expect(names).toContain(included)
      }
      const refusedExport = await development.call('harness_export', {})
      expect(refusedExport.isError).toBe(true)
      expect(firstText(refusedExport)).toMatch(/not found/i)
      expect(
        (await development.client.listPrompts()).prompts.map((prompt) => prompt.name),
      ).toContain('oracle-review')
      await expect(development.readResource('harness://doctor')).rejects.toThrow(/not found/i)
    } finally {
      await development.dispose()
    }

    const strict = await createTestHarness({ profile: 'strict' })
    try {
      expect((await strict.client.listTools()).tools.map((tool) => tool.name)).toContain(
        'project_doctor',
      )
      expect(strict.store.reviewGate).toBe('enforce')
      expect(strict.store.readinessGate).toBe('enforce')
      expect(firstText(await strict.call('project_doctor', {}))).toContain('checks')
    } finally {
      await strict.dispose()
    }
  })
})
