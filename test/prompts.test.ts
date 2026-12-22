import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

function promptText(result: { messages: { content: { type: string; text?: string } }[] }): string {
  const block = result.messages.at(0)?.content
  if (block === undefined || block.type !== 'text' || block.text === undefined) {
    throw new Error('prompt returned no text content')
  }
  return block.text
}

describe('prompts', () => {
  it('exposes the session-start, plan, review and drift prompts', async () => {
    const list = await harness.client.listPrompts()
    expect(list.prompts.map((prompt) => prompt.name).sort()).toEqual([
      'code-review',
      'drift-report',
      'oracle-review',
      'plan-from-requirements',
      'plan-review',
      'readiness-brief',
      'review-recap',
      'review-refute',
      'review-triage',
      'session-start',
      'task-completion',
    ])
  })

  it('renders the session-start ritual with the focus area', async () => {
    const result = await harness.client.getPrompt({
      name: 'session-start',
      arguments: { focus: 'storage layer' },
    })
    const text = promptText(result)
    expect(text).toContain('overview')
    expect(text).toContain('handoff_get')
    expect(text).toContain('task_next')
    expect(text).toContain('fact_search')
    expect(text).toContain('storage layer')
    expect(text).toContain('0 fact(s)')
  })

  it('renders the review prompts from stored state', async () => {
    await harness.ok('task_create', {
      id: 'T0',
      title: 'review me',
      spec: 'AC: GET /x returns 200',
    })
    await harness.ok('task_update', { id: 'T0', status: 'in-progress' })
    const review = (await harness.ok('review_start', {
      taskId: 'T0',
      risk: 'low',
      headSha: 'abc123',
      oracle: 'AC: GET /x returns 200',
      reviewer: 'finder-1',
      changedPaths: ['docs/x.md'],
      linesChanged: 1,
    })) as { ref: string }
    const recorded = (await harness.ok('review_record_findings', {
      ref: review.ref,
      findings: [
        {
          lens: 'correctness',
          title: 'wrong status',
          file: 'src/x.ts',
          line: 7,
          claim: 'returns 500 instead of 200',
          failureMode: 'GET /x returns 500',
          evidence: 'res.status(500)',
        },
      ],
    })) as { recorded: { id: number }[] }
    const findingId = recorded.recorded[0]?.id
    expect(findingId).toBeDefined()

    const code = promptText(
      await harness.client.getPrompt({ name: 'code-review', arguments: { taskId: 'T0' } }),
    )
    expect(code).toContain('fresh-context code reviewer')
    expect(code).toContain('AC: GET /x returns 200')
    expect(code).toContain('review_record_findings')

    const refute = promptText(
      await harness.client.getPrompt({
        name: 'review-refute',
        arguments: { reviewRef: review.ref, findingId: String(findingId) },
      }),
    )
    expect(refute).toContain('returns 500 instead of 200')
    expect(refute).toContain('review_refute')
    expect(refute).toContain('Upstream guard')

    const completion = promptText(
      await harness.client.getPrompt({ name: 'task-completion', arguments: { taskId: 'T0' } }),
    )
    expect(completion).toContain('review_close')
    expect(completion).toContain('headSha')
  })

  it('renders recap, triage and refute prompts for a tombstone-only historical review', async () => {
    const at = '2026-12-01T00:00:00.000Z'
    harness.db
      .prepare('INSERT OR IGNORE INTO task_tombstones (id, source, created_at) VALUES (?, ?, ?)')
      .run('T9', 'v5-review', at)
    harness.db
      .prepare(
        `INSERT INTO reviews (ref, task_id, cycle, phase, risk, head_sha, changed_paths, oracle, reviewer, fresh_context, verdict, legacy, created_at, updated_at, closed_at)
         VALUES ('CR1', 'T9', 1, 'verified', 'low', 'head-1', '["src/x.ts"]', 'AC: legacy', 'legacy-reviewer', 1, 'verified', 1, ?, ?, ?)`,
      )
      .run(at, at, at)
    const inserted = harness.db
      .prepare(
        `INSERT INTO review_findings (review_ref, round, seq, fingerprint, lens, severity, status, title, file, line, claim, failure_mode, evidence, introduced_by_diff, confidence, created_at, updated_at)
         VALUES ('CR1', 1, 1, 'fp-historical', 'correctness', 'major', 'confirmed', 'historical finding title', 'src/x.ts', 7, 'historical claim', 'failure mode', 'evidence line', 1, 0.5, ?, ?)`,
      )
      .run(at, at)
    const findingId = Number(inserted.lastInsertRowid)

    const recap = promptText(
      await harness.client.getPrompt({ name: 'review-recap', arguments: { reviewRef: 'CR1' } }),
    )
    expect(recap).toContain('# Review CR1')
    expect(recap).toContain('historical task')
    expect(recap).toContain('tombstone-only history')
    expect(recap).toContain('historical finding title')
    expect(recap).toContain('read-only')
    expect(recap).not.toContain('does not exist')

    const triage = promptText(
      await harness.client.getPrompt({ name: 'review-triage', arguments: { reviewRef: 'CR1' } }),
    )
    expect(triage).toContain('Triage CR1')
    expect(triage).toContain('historical finding title')
    expect(triage).toContain('Historical task:')
    expect(triage).toContain('read-only')
    expect(triage).not.toContain('does not exist')

    const refute = promptText(
      await harness.client.getPrompt({
        name: 'review-refute',
        arguments: { reviewRef: 'CR1', findingId: String(findingId) },
      }),
    )
    expect(refute).toContain('historical claim')
    expect(refute).toContain('review_refute')
    expect(refute).toContain('Historical task:')
    expect(refute).toContain('read-only')
    expect(refute).not.toContain('does not exist')
  })

  it('renders the optional oracle review pass with pinned cached guidance and explicit refresh', async () => {
    await harness.ok('task_create', {
      id: 'T0',
      title: 'oracle me',
      spec: 'AC: the top ten tasks stay sorted by priority then id',
    })
    const text = promptText(
      await harness.client.getPrompt({ name: 'oracle-review', arguments: { taskId: 'T0' } }),
    )
    expect(text).toContain('raw.githubusercontent.com/TanStack/oracles')
    expect(text).toContain('@tanstack/oracles@0.0.8')
    expect(text).toContain('ed7558b630bb97de9950c9e457eaffc1a4da7524900f0f41f54be12db6ac59a2')
    expect(text).toContain('pnpm oracle:fetch')
    expect(text).toContain('--refresh')
    expect(text).toContain('reuses a valid cached copy offline')
    expect(text).toContain('unavailable')
    expect(text).not.toContain('Fetch fresh, every run')
    expect(text).toContain('review_record_findings')
    expect(text).toContain('AC: the top ten tasks stay sorted by priority then id')
  })

  it('renders the planning prompt around the deliverable', async () => {
    const result = await harness.client.getPrompt({
      name: 'plan-from-requirements',
      arguments: { deliverable: 'Ship the export tool' },
    })
    const text = promptText(result)
    expect(text).toContain('Ship the export tool')
    expect(text).toContain('plan_put')
    expect(text).toContain('task_create')
    expect(text).toContain('decision_append')
    expect(text).toContain('criteria_set')
    expect(text).toContain('session_resume')
    expect(text).not.toContain('overview + handoff_get + task_next + fact_search')
  })

  it('requires the deliverable argument', async () => {
    await expect(
      harness.client.getPrompt({ name: 'plan-from-requirements', arguments: {} }),
    ).rejects.toThrow()
  })
})

describe('profile prompt filtering', () => {
  it('hides review/readiness prompts from memory and exposes them in development', async () => {
    const memory = await createTestHarness({ profile: 'memory' })
    try {
      const prompts = await memory.client.listPrompts()
      expect(prompts.prompts.map((prompt) => prompt.name).sort()).toEqual(
        ['drift-report', 'plan-from-requirements', 'plan-review', 'session-start'].sort(),
      )
      await expect(
        memory.client.getPrompt({ name: 'code-review', arguments: { taskId: 'T0' } }),
      ).rejects.toThrow()
    } finally {
      await memory.dispose()
    }
    const development = await createTestHarness({ profile: 'development' })
    try {
      const prompts = await development.client.listPrompts()
      const names = prompts.prompts.map((prompt) => prompt.name)
      expect(names).toContain('readiness-brief')
      expect(names).toContain('code-review')
      expect(names).toContain('task-completion')
    } finally {
      await development.dispose()
    }
  })
})

describe('plan-review prompt', () => {
  it('renders the whole plan for a reviewer with no conversation history', async () => {
    await harness.ok('plan_put', { id: 'scope', title: 'Scope', content: 'MVP-1 demo flow' })
    await harness.ok('plan_put', {
      id: 'risks',
      title: 'Risks',
      content: 'migration reversibility',
      after: 'scope',
    })
    const result = await harness.client.getPrompt({ name: 'plan-review', arguments: {} })
    const text = promptText(result)
    expect(text).toContain('NO prior conversation')
    expect(text).toContain('the whole plan')
    expect(text).toContain('MVP-1 demo flow')
    expect(text).toContain('migration reversibility')
    expect(text).toContain('blocker | major | minor')
    expect(text).toContain('approve, approve-with-changes, or reject')
  })

  it('scopes to one section and falls back when the section is unknown', async () => {
    await harness.ok('plan_put', { id: 'scope', title: 'Scope', content: 'MVP-1 demo flow' })
    await harness.ok('plan_put', { id: 'risks', title: 'Risks', content: 'the risk table' })
    const scoped = await harness.client.getPrompt({
      name: 'plan-review',
      arguments: { section: 'risks' },
    })
    const scopedText = promptText(scoped)
    expect(scopedText).toContain('only the "risks" section')
    expect(scopedText).toContain('the risk table')
    expect(scopedText).not.toContain('MVP-1 demo flow')

    const fallback = await harness.client.getPrompt({
      name: 'plan-review',
      arguments: { section: 'nope' },
    })
    const fallbackText = promptText(fallback)
    expect(fallbackText).toContain('the requested section was not found')
    expect(fallbackText).toContain('MVP-1 demo flow')
  })
})

describe('drift-report prompt', () => {
  it('renders an empty-state message when nothing is stale', async () => {
    const result = await harness.client.getPrompt({ name: 'drift-report', arguments: {} })
    const text = promptText(result)
    expect(text).toContain('none: every fact was re-confirmed')
    expect(text).toContain('fact_confirm')
    expect(text).toContain('supersedes')
    expect(text).toContain('verified-facts')
  })

  it('lists stale facts with their age and supports a focus scope', async () => {
    await harness.ok('fact_add', {
      kind: 'api-fact',
      title: 'gateway kills idle long-polls',
      body: 'the gateway drops idle connections at 15 seconds',
      links: [{ rel: 'affects', dst: 'entity:storage-layer' }],
    })
    harness.db.exec(`UPDATE facts SET created_at = '2020-01-01T00:00:00.000Z' WHERE ref = 'F1'`)
    const result = await harness.client.getPrompt({
      name: 'drift-report',
      arguments: { focus: 'storage-layer' },
    })
    const text = promptText(result)
    expect(text).toContain('F1 (')
    expect(text).toContain('gateway kills idle long-polls')
    expect(text).toContain('entity:storage-layer')
    expect(text).toContain('out of scope')
    expect(text).not.toContain('none: every fact')
  })
})

describe('readiness-brief prompt', () => {
  it('renders the task spec, requirement refs and the four sanity questions', async () => {
    await harness.ok('task_create', {
      id: 'T0',
      title: 'health endpoint',
      spec: 'AC1: GET /health returns 200',
    })
    await harness.ok('plan_put', {
      id: 'requirements',
      title: 'Requirements',
      content: 'R1: the load balancer can poll /health',
    })
    await harness.ok('decision_append', { title: 'health route is public', body: 'no auth' })
    await harness.ok('decision_append', { title: 'health route is cached', body: 'cache it' })
    const result = await harness.client.getPrompt({
      name: 'readiness-brief',
      arguments: { taskId: 'T0' },
    })
    const text = promptText(result)
    expect(text).toContain('AC1: GET /health returns 200')
    expect(text).toContain('R1: the load balancer can poll /health')
    expect(text).toContain('D1')
    expect(text).toContain('- D2')
    expect(text.indexOf('- D1')).toBeGreaterThan(text.indexOf('- D2'))
    expect(text).toContain('What are we doing?')
    expect(text).toContain('Is that ok?')
    expect(text).toContain('Is that what we have to do?')
    expect(text).toContain('Is this the way we do it?')
    expect(text).toContain('readiness_set')
    expect(text).toContain('not ready to start')
  })

  it('explains an unknown task instead of rendering a spec', async () => {
    const result = await harness.client.getPrompt({
      name: 'readiness-brief',
      arguments: { taskId: 'Z9' },
    })
    expect(promptText(result)).toContain('does not exist')
  })
})

describe('readiness-brief drill state', () => {
  it('renders the valid and stale drill states', async () => {
    await harness.ok('task_create', {
      id: 'T0',
      title: 'health',
      spec: 'AC1: GET /health returns 200',
    })
    await harness.ok('readiness_set', {
      taskId: 'T0',
      goal: 'serve health',
      acceptance: 'AC1: GET /health returns 200',
      outOfScope: ['none'],
      commands: ['pnpm test'],
    })
    const valid = promptText(
      await harness.client.getPrompt({ name: 'readiness-brief', arguments: { taskId: 'T0' } }),
    )
    expect(valid).toContain('It matches the current spec.')

    await harness.ok('task_update', {
      id: 'T0',
      spec: 'AC1: GET /health returns 200\nAC2: HEAD returns 200',
    })
    const stale = promptText(
      await harness.client.getPrompt({ name: 'readiness-brief', arguments: { taskId: 'T0' } }),
    )
    expect(stale).toContain('does not match the current spec')
  })
})
