import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { Decision } from '../src/repositories/decisions.js'
import type { Handoff } from '../src/repositories/handoff.js'
import type { SessionLogEntry } from '../src/repositories/session-log.js'
import type { Overview } from '../src/store.js'

import { createTestHarness, resourceText, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  vi.useFakeTimers()
  vi.setSystemTime(new Date('2026-11-14T12:00:00.000Z'))
  harness = await createTestHarness()
})

afterEach(async () => {
  vi.useRealTimers()
  await harness.dispose()
})

function asDecision(value: unknown): Decision {
  return value as Decision
}

function asHandoff(value: unknown): Handoff {
  return value as Handoff
}

async function seedTask(id: string): Promise<void> {
  await harness.ok('task_create', { id, title: `task ${id}` })
}

async function appendDecision(input: Record<string, unknown>): Promise<Decision> {
  return asDecision(await harness.ok('decision_append', input))
}

describe('session_log_add', () => {
  it('appends chronologically and defaults the date to today in UTC', async () => {
    await seedTask('T0')
    const first = (await harness.ok('session_log_add', {
      session: 't1-api-client',
      outcome: 'facades + rate queue landed',
      taskId: 'T0',
    })) as SessionLogEntry
    expect(first.id).toBe(1)
    expect(first.date).toBe('2026-11-14')
    const second = (await harness.ok('session_log_add', {
      session: 't1-follow-up',
      outcome: 'mappers hardened',
      taskId: 'T0',
      date: '2026-11-15',
    })) as SessionLogEntry
    expect(second.date).toBe('2026-11-15')
    const list = (await harness.ok('session_log_list')) as { entries: SessionLogEntry[] }
    expect(list.entries.map((entry) => entry.session)).toEqual(['t1-api-client', 't1-follow-up'])
  })

  it('rejects malformed dates and unknown tasks', async () => {
    const badDate = await harness.err('session_log_add', {
      session: 's',
      outcome: 'o',
      date: '11/2026-01',
    })
    expect(badDate).toBe('invalid: date "11/2026-01" must be formatted YYYY-MM-DD')
    const badTask = await harness.err('session_log_add', {
      session: 's',
      outcome: 'o',
      taskId: 'T42',
    })
    expect(badTask).toBe('not-found: task "T42" does not exist')
  })

  it('limits the listed window to the requested tail', async () => {
    for (let index = 0; index < 5; index += 1) {
      await harness.ok('session_log_add', { session: `s${index}`, outcome: 'kept it terse' })
    }
    const tail = (await harness.ok('session_log_list', { limit: 2 })) as {
      entries: SessionLogEntry[]
    }
    expect(tail.entries.map((entry) => entry.session)).toEqual(['s3', 's4'])
  })
})

describe('decision_append', () => {
  it('allocates stable immutable D-refs', async () => {
    await seedTask('T0')
    const first = await appendDecision({
      title: 'Rate limits are hard: history 1 rps',
      body: 'every call rides the per-method RateQueue, never raw fetch',
      category: 'api-facts',
      taskId: 'T0',
    })
    expect(first.ref).toBe('D1')
    expect(first.taskId).toBe('T0')
    const second = await appendDecision({
      title: 'No comments in code',
      body: 'self-documenting names instead',
    })
    expect(second.ref).toBe('D2')
    const fetched = asDecision(await harness.ok('decision_get', { ref: 'D2' }))
    expect(fetched.title).toBe('No comments in code')
  })

  it('lists newest first, filtered by query terms and category', async () => {
    await appendDecision({
      title: 'detail A',
      body: 'stale-window hydration passes abortable',
      category: 'architecture',
    })
    await appendDecision({
      title: 'detail B',
      body: 'preview-attempt state owned by the store',
      category: 'testing',
    })
    await appendDecision({
      title: 'detail C',
      body: 'abortable hydration passes again',
      category: 'architecture',
    })
    const newestFirst = (await harness.ok('decision_list')) as { decisions: Decision[] }
    expect(newestFirst.decisions.map((decision) => decision.ref)).toEqual(['D3', 'D2', 'D1'])
    const byQuery = (await harness.ok('decision_list', { query: 'abortable passes' })) as {
      decisions: Decision[]
    }
    expect(byQuery.decisions.map((decision) => decision.ref)).toEqual(['D3', 'D1'])
    const byCategory = (await harness.ok('decision_list', { category: 'testing' })) as {
      decisions: Decision[]
    }
    expect(byCategory.decisions.map((decision) => decision.ref)).toEqual(['D2'])
  })

  it('validates supersedes and task references', async () => {
    await appendDecision({ title: 'old rule', body: 'superseded soon' })
    const unknownSupersedes = await harness.err('decision_append', {
      title: 'nope',
      body: 'x',
      supersedes: 'D9',
    })
    expect(unknownSupersedes).toBe('not-found: decision "D9" does not exist')
    const chained = await appendDecision({
      title: 'new rule',
      body: 'replaces the old rule',
      supersedes: 'D1',
    })
    expect(chained.supersedes).toBe('D1')
    await seedTask('T5')
    const withTask = await appendDecision({ title: 'tied rule', body: 'b', taskId: 'T5' })
    expect(withTask.taskId).toBe('T5')
    const unknownTask = await harness.err('decision_append', {
      title: 'x',
      body: 'b',
      taskId: 'T9',
    })
    expect(unknownTask).toBe('not-found: task "T9" does not exist')
  })
})

describe('cursor pagination for decisions and session log', () => {
  it('walks 25 decisions exactly once through resource and tool cursors', async () => {
    for (let index = 0; index < 25; index += 1) {
      await appendDecision({ title: `decision ${index}`, body: `body ${index}` })
    }
    const resource = (await resourceText(harness, 'harness://decisions')) as {
      decisions: { ref: string }[]
      total: number
      nextCursor: string | null
      truncated: boolean
    }
    expect(resource.total).toBe(25)
    expect(resource.decisions).toHaveLength(20)
    expect(resource.decisions[0]?.ref).toBe('D25')
    expect(resource.decisions.at(-1)?.ref).toBe('D6')
    expect(resource.nextCursor).not.toBeNull()
    expect(resource.truncated).toBe(true)
    const resourceTail = (await harness.ok('decision_list', {
      cursor: resource.nextCursor,
    })) as {
      decisions: Decision[]
      total: number
      nextCursor: string | null
    }
    expect(resourceTail.total).toBe(25)
    expect(resourceTail.decisions.map((decision) => decision.ref)).toEqual([
      'D5',
      'D4',
      'D3',
      'D2',
      'D1',
    ])
    expect(resourceTail.nextCursor).toBeNull()
    const fromResource = [
      ...resource.decisions.map((decision) => decision.ref),
      ...resourceTail.decisions.map((decision) => decision.ref),
    ]
    expect(new Set(fromResource).size).toBe(25)

    const walked: string[] = []
    let cursor: string | null = null
    do {
      const page = (await harness.ok(
        'decision_list',
        cursor === null ? { limit: 7 } : { limit: 7, cursor },
      )) as { decisions: Decision[]; total: number; nextCursor: string | null }
      expect(page.total).toBe(25)
      for (const decision of page.decisions) walked.push(decision.ref)
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(walked).toEqual(Array.from({ length: 25 }, (_, index) => `D${25 - index}`))
    expect(new Set(walked).size).toBe(25)
  })

  it('walks 25 session log entries exactly once and keeps latest rows in the resource default', async () => {
    for (let index = 0; index < 25; index += 1) {
      await harness.ok('session_log_add', {
        session: `s-${String(index).padStart(2, '0')}`,
        outcome: `outcome ${index}`,
      })
    }
    const resource = (await resourceText(harness, 'harness://session-log')) as {
      entries: SessionLogEntry[]
      total: number
      nextCursor: string | null
      truncated: boolean
    }
    expect(resource.total).toBe(25)
    expect(resource.entries).toHaveLength(20)
    expect(resource.entries.map((entry) => entry.session)).toEqual(
      Array.from({ length: 20 }, (_, index) => `s-${String(index + 5).padStart(2, '0')}`),
    )
    expect(resource.nextCursor).not.toBeNull()
    expect(resource.truncated).toBe(true)
    const older = (await harness.ok('session_log_list', {
      cursor: resource.nextCursor,
    })) as { entries: SessionLogEntry[]; total: number; nextCursor: string | null }
    expect(older.total).toBe(25)
    expect(older.entries.map((entry) => entry.session)).toEqual([
      's-00',
      's-01',
      's-02',
      's-03',
      's-04',
    ])
    expect(older.nextCursor).toBeNull()
    const fromResource = [
      ...resource.entries.map((entry) => entry.id),
      ...older.entries.map((entry) => entry.id),
    ]
    expect(new Set(fromResource).size).toBe(25)

    const walked: number[] = []
    let cursor: string | null = null
    do {
      const page = (await harness.ok(
        'session_log_list',
        cursor === null ? { limit: 7 } : { limit: 7, cursor },
      )) as { entries: SessionLogEntry[]; total: number; nextCursor: string | null }
      expect(page.total).toBe(25)
      for (const entry of page.entries) walked.push(entry.id)
      cursor = page.nextCursor
    } while (cursor !== null)
    expect(new Set(walked).size).toBe(25)
    expect(walked.sort((left, right) => left - right)).toEqual(
      Array.from({ length: 25 }, (_, index) => index + 1),
    )
  })
})

describe('handoff', () => {
  it('starts empty', async () => {
    const empty = asHandoff(await harness.ok('handoff_get'))
    expect(empty.sections).toEqual([])
    expect(empty.updatedAt).toBeNull()
  })

  it('writes sections atomically and keeps insertion order', async () => {
    await harness.ok('handoff_set', { name: 'last-completed', body: 'T0 merged' })
    await harness.ok('handoff_set', { name: 'next-up', body: 'T1' })
    await harness.ok('handoff_set', { name: 'blockers', body: 'none' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections.map((section) => section.name)).toEqual([
      'last-completed',
      'next-up',
      'blockers',
    ])
    expect(handoff.updatedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/)
  })

  it('replaces a section body without moving it', async () => {
    await harness.ok('handoff_set', { name: 'a', body: 'first' })
    await harness.ok('handoff_set', { name: 'b', body: 'second' })
    await harness.ok('handoff_set', { name: 'a', body: 'rewritten by this session' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections.map((section) => [section.name, section.body])).toEqual([
      ['a', 'rewritten by this session'],
      ['b', 'second'],
    ])
  })

  it('drops a section when the body is empty and rejects bad names', async () => {
    await harness.ok('handoff_set', { name: 'a', body: 'one' })
    await harness.ok('handoff_set', { name: 'b', body: 'two' })
    await harness.ok('handoff_set', { name: 'a', body: '   ' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections.map((section) => section.name)).toEqual(['b'])
    const badName = await harness.err('handoff_set', { name: '!bad', body: 'x' })
    expect(badName.startsWith('invalid:')).toBe(true)
  })

  it('reports the current length and the limit on each section', async () => {
    await harness.ok('handoff_set', { name: 'next-up', body: 'T1' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    const [section] = handoff.sections
    expect(section?.length).toBe(2)
    expect(section?.limit).toBe(4000)
  })

  it('appends newline-separated without resending the body or moving the section', async () => {
    await harness.ok('handoff_set', { name: 'a', body: 'first line' })
    await harness.ok('handoff_set', { name: 'b', body: 'second' })
    await harness.ok('handoff_append', { name: 'a', text: 'appended line' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections.map((section) => [section.name, section.body])).toEqual([
      ['a', 'first line\nappended line'],
      ['b', 'second'],
    ])
  })

  it('creates the section when appending to an absent name', async () => {
    await harness.ok('handoff_append', { name: 'fresh', text: 'hello' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections.map((section) => [section.name, section.body])).toEqual([
      ['fresh', 'hello'],
    ])
  })

  it('reports the combined length and overage when an append overflows', async () => {
    await harness.ok('handoff_set', { name: 'next-up', body: 'h'.repeat(3990) })
    const text = await harness.err('handoff_append', { name: 'next-up', text: 'x'.repeat(20) })
    expect(text).toBe('invalid: section body is 4011 characters; limit 4000 (over by 11)')
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections[0]?.body).toBe('h'.repeat(3990))
  })

  it('treats empty append text as a no-op', async () => {
    await harness.ok('handoff_set', { name: 'a', body: 'one' })
    await harness.ok('handoff_append', { name: 'a', text: '   ' })
    const handoff = asHandoff(await harness.ok('handoff_get'))
    expect(handoff.sections.map((section) => section.body)).toEqual(['one'])
  })
})

describe('overview', () => {
  it('reflects empty state', async () => {
    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.tasks.total).toBe(0)
    expect(snapshot.tasks.byStatus).toEqual({
      todo: 0,
      'in-progress': 0,
      blocked: 0,
      done: 0,
      cancelled: 0,
    })
    expect(snapshot.tasks.next.next).toBeNull()
    expect(snapshot.handoff.updatedAt).toBeNull()
    expect(snapshot.plan.sections).toBe(0)
  })

  it('condenses a populated board into counts and sets', async () => {
    await seedTask('T0')
    await seedTask('T1')
    await seedTask('T2')
    await seedTask('T3')
    await harness.ok('task_update', { id: 'T0', status: 'done' })
    await harness.ok('task_update', { id: 'T1', status: 'in-progress' })
    await harness.ok('task_update', {
      id: 'T2',
      status: 'blocked',
      blockedReason: 'credentials pending',
    })
    await harness.ok('task_set_deps', { id: 'T3', dependsOn: ['T1'] })
    await harness.ok('handoff_set', { name: 'last-completed', body: 'T0 shipped' })
    await appendDecision({ title: 'rule', body: 'binding' })
    await harness.ok('session_log_add', { session: 'log-line', outcome: 'logged' })
    await harness.ok('plan_put', { id: 'scope', title: 'Scope', content: 'MVP-1' })

    const snapshot = (await harness.ok('overview')) as Overview
    expect(snapshot.tasks.total).toBe(4)
    expect(snapshot.tasks.byStatus).toEqual({
      todo: 1,
      'in-progress': 1,
      blocked: 1,
      done: 1,
      cancelled: 0,
    })
    expect(snapshot.tasks.inProgress.map((task) => task.id)).toEqual(['T1'])
    expect(snapshot.tasks.blocked.map((task) => task.id)).toEqual(['T2'])
    expect(snapshot.tasks.blocked.map((task) => task.blockedReason)).toEqual([
      'credentials pending',
    ])
    expect(snapshot.tasks.next.next).toBeNull()
    expect(snapshot.tasks.next.blockedOn).toEqual({
      task: expect.objectContaining({ id: 'T3' }),
      unmet: [{ id: 'T1', status: 'in-progress' }],
    })
    expect(snapshot.handoff.sections).toEqual([expect.objectContaining({ name: 'last-completed' })])
    expect(snapshot.recentDecisions).toEqual([expect.objectContaining({ ref: 'D1' })])
    expect(snapshot.recentSessionLog).toEqual([expect.objectContaining({ session: 'log-line' })])
    expect(snapshot.plan.sections).toBe(1)
  })
})

describe('decision history visibility', () => {
  it('hides decisions superseded by a current successor while preserve history and exact refs', async () => {
    const d1 = await appendDecision({ title: 'old rule token', body: 'historytoken original rule' })
    const d2 = await appendDecision({
      title: 'middle rule token',
      body: 'historytoken middle rule',
      supersedes: d1.ref,
    })
    await appendDecision({
      title: 'current rule token',
      body: 'historytoken current rule',
      supersedes: d2.ref,
    })
    await appendDecision({
      title: 'alternate current token',
      body: 'historytoken alternate rule',
      supersedes: d1.ref,
    })
    const ordinary = (await harness.ok('decision_list')) as {
      decisions: Decision[]
      total: number
    }
    expect(ordinary.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3'])
    expect(ordinary.total).toBe(2)
    const history = (await harness.ok('decision_list', { includeSuperseded: true })) as {
      decisions: Decision[]
      total: number
    }
    expect(history.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3', 'D2', 'D1'])
    expect(history.total).toBe(4)
    const original = asDecision(await harness.ok('decision_get', { ref: 'D1' }))
    expect(original.title).toBe('old rule token')
    const resource = (await resourceText(harness, 'harness://decisions')) as {
      decisions: { ref: string }[]
      total: number
    }
    expect(resource.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3'])
    expect(resource.total).toBe(2)
    const historyResource = (await resourceText(harness, 'harness://decisions/history')) as {
      decisions: { ref: string }[]
      total: number
    }
    expect(historyResource.decisions.map((decision) => decision.ref)).toEqual([
      'D4',
      'D3',
      'D2',
      'D1',
    ])
    expect(historyResource.total).toBe(4)
    const search = (await harness.ok('search', { query: 'historytoken' })) as {
      decisions: { ref: string }[]
      totals: { decisions: number }
    }
    expect(search.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3'])
    expect(search.totals.decisions).toBe(2)
  })
})
