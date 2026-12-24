import { existsSync, readFileSync } from 'node:fs'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { currentSchemaVersion } from '../src/db/migrations.js'
import { buildHarnessServer } from '../src/mcp/server.js'
import { CONTEXT_DEFAULT_BUDGET_BYTES } from '../src/repositories/context.js'
import { projectDoctor } from '../src/repositories/diagnostics.js'
import { createHarnessStore } from '../src/store.js'
import {
  hasNonEmptyWal,
  openViewerSnapshot,
  type ViewerSnapshotOptions,
} from '../src/viewer/database.js'
import { createViewerServer, type ViewerServerHandle } from '../src/viewer/server.js'
import {
  createPopulatedViewerFixture,
  fileDigest,
  sidecarState,
  type ViewerFixture,
} from './viewer-support.js'

const TOKEN = 'viewer-api-token'

type TestResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: string
  json: <T = unknown>() => T
}

function request(
  port: number,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T>() => JSON.parse(body) as T,
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function auth(): Record<string, string> {
  return { 'X-Viewer-Token': TOKEN }
}

function jsonBody<T>(response: TestResponse): T {
  expect(response.status).toBe(200)
  expect(response.headers['content-type']).toBe('application/json; charset=utf-8')
  return response.json<T>()
}

function expectError(
  response: TestResponse,
  status: number,
  code: string,
): { code: string; message: string } {
  expect(response.status).toBe(status)
  const body = response.json<{ error: { code: string; message: string } }>()
  expect(body.error.code).toBe(code)
  expect(typeof body.error.message).toBe('string')
  return body.error
}

type ParityHarness = {
  client: Client
  dispose: () => Promise<void>
}

async function openParityHarness(dbPath: string): Promise<ParityHarness> {
  const db = openDatabase(dbPath)
  const store = createHarnessStore(db)
  const server = buildHarnessServer(store, { profile: store.profile })
  const client = new Client({ name: 'viewer-parity-client', version: '0.0.0' })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)
  let disposed = false
  return {
    client,
    dispose: async () => {
      if (disposed) return
      disposed = true
      try {
        await client.close()
      } finally {
        try {
          await server.close()
        } finally {
          closeDatabase(db)
        }
      }
    },
  }
}

async function resourceJson(client: Client, uri: string): Promise<unknown> {
  const result = (await client.readResource({ uri })) as { contents: { text?: string }[] }
  const block = result.contents[0]
  if (block === undefined || typeof block.text !== 'string') {
    throw new Error(`resource ${uri} returned no text`)
  }
  return JSON.parse(block.text)
}

async function resourceText(client: Client, uri: string): Promise<string> {
  const result = (await client.readResource({ uri })) as { contents: { text?: string }[] }
  const block = result.contents[0]
  if (block === undefined || typeof block.text !== 'string') {
    throw new Error(`resource ${uri} returned no text`)
  }
  return block.text
}

async function toolText(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<string> {
  const result = (await client.callTool({ name, arguments: args })) as {
    isError?: boolean
    content?: { type?: string; text?: string }[]
  }
  const block = result.content?.[0]
  if (block === undefined || block.type !== 'text' || typeof block.text !== 'string') {
    throw new Error(`tool ${name} returned no text`)
  }
  if (result.isError === true) throw new Error(`tool ${name} failed: ${block.text}`)
  return block.text
}

async function toolJson(
  client: Client,
  name: string,
  args: Record<string, unknown> = {},
): Promise<unknown> {
  return JSON.parse(await toolText(client, name, args))
}

function omit(value: Record<string, unknown>, key: string): Record<string, unknown> {
  const copy = { ...value }
  delete copy[key]
  return copy
}

type TasksPage = {
  tasks: { id: string; title: string }[]
  total: number
  nextCursor: string | null
  truncated: boolean
}

type TaskDetailPayload = {
  task: { id: string; title: string; spec: string; status: string }
  dependsOn: string[]
  dependents: string[]
  criteria: { ref: string; text: string }[]
  criteriaHash: string
  review: { ref: string; phase: string; verdict: string | null } | null
  readiness: { record: { goal: string } | null; blockers: { code: string }[]; canStart: boolean }
  claim: { owner: string; active: boolean } | null
  attention: { counts: { total: number }; items: { code: string }[] }
}

type TaskContextPayload = {
  taskId: string
  budget: number
  items: { ref: string }[]
  truncated: boolean
  omitted: number
}

type SearchPayload = {
  query: string
  tasks: { id: string }[]
  decisions: { ref: string }[]
  plan: { id: string }[]
  facts: { ref: string }[]
  totals: { tasks: number; decisions: number; plan: number; facts: number }
  truncated: boolean
}

type DecisionPayload = {
  ref: string
  title: string
  body: string
  category: string | null
  taskId: string | null
  supersedes: string | null
  createdAt: string
  supersededBy: string[]
}

describe('viewer workflow API parity', () => {
  let fixture: ViewerFixture | undefined
  let handle: ViewerServerHandle | undefined
  let parity: ParityHarness | undefined

  beforeEach(async () => {
    fixture = await createPopulatedViewerFixture()
    handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
    })
    parity = await openParityHarness(fixture.dbPath)
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
    await parity?.dispose()
    parity = undefined
    await fixture?.cleanup()
    fixture = undefined
  })

  function port(): number {
    if (handle === undefined) throw new Error('viewer server is not running')
    return handle.port
  }

  function client(): Client {
    if (parity === undefined) throw new Error('parity harness is not running')
    return parity.client
  }

  it('serves health, overview, resume and global handoff with harness shapes', async () => {
    const health = await request(port(), '/api/health', { headers: auth() })
    expect(jsonBody<Record<string, unknown>>(health)).toMatchObject({
      ok: true,
      serverVersion: expect.any(String),
      schemaVersion: currentSchemaVersion(),
      dbName: 'harness.db',
      project: { id: fixture?.project.id, name: fixture?.project.name },
      readOnly: true,
    })

    const overview = jsonBody<Record<string, unknown>>(
      await request(port(), '/api/overview', { headers: auth() }),
    )
    expect(overview).toEqual(await resourceJson(client(), 'harness://overview'))
    expect(overview.profile).toBe('all')
    expect(overview.gates).toEqual({ review: 'enforce', readiness: 'warn' })

    const resume = jsonBody<Record<string, unknown>>(
      await request(port(), '/api/resume', { headers: auth() }),
    )
    const expectedResume = (await resourceJson(client(), 'harness://resume')) as Record<
      string,
      unknown
    >
    expect(resume.generatedAt).toEqual(expect.any(String))
    expect(omit(resume, 'generatedAt')).toEqual(omit(expectedResume, 'generatedAt'))

    const handoff = jsonBody<{
      sections: { name: string; body: string; scope: string }[]
      updatedAt: string | null
    }>(await request(port(), '/api/handoff', { headers: auth() }))
    expect(handoff).toEqual(await resourceJson(client(), 'harness://handoff'))
    expect(handoff.sections.map((section) => section.name)).toEqual(['next-up', 'last-completed'])
    expect(handoff.sections.every((section) => section.scope === 'global')).toBe(true)
  })

  it('matches harness://tasks and task_list for default, filtered, archived and paged requests', async () => {
    const defaultPage = jsonBody<TasksPage>(
      await request(port(), '/api/tasks', { headers: auth() }),
    )
    expect(defaultPage).toEqual(await resourceJson(client(), 'harness://tasks'))
    expect(defaultPage.tasks.map((task) => task.id)).toEqual(['T1', 'T2', 'T3', 'T4', 'T5', 'T7'])
    expect(defaultPage.total).toBe(6)

    const firstPage = jsonBody<TasksPage>(
      await request(port(), '/api/tasks?status=todo&limit=2', { headers: auth() }),
    )
    expect(firstPage).toEqual(await toolJson(client(), 'task_list', { status: 'todo', limit: 2 }))
    expect(firstPage.tasks.map((task) => task.id)).toEqual(['T1', 'T2'])
    expect(firstPage.total).toBe(3)
    expect(firstPage.nextCursor).toEqual(expect.any(String))
    expect(firstPage.truncated).toBe(true)

    const cursor = firstPage.nextCursor
    if (cursor === null) throw new Error('expected a nextCursor from the first page')
    const secondPage = jsonBody<TasksPage>(
      await request(port(), `/api/tasks?status=todo&limit=2&cursor=${encodeURIComponent(cursor)}`, {
        headers: auth(),
      }),
    )
    expect(secondPage).toEqual(
      await toolJson(client(), 'task_list', { status: 'todo', limit: 2, cursor }),
    )
    expect(secondPage.tasks.map((task) => task.id)).toEqual(['T3'])
    expect(secondPage.total).toBe(3)
    expect(secondPage.nextCursor).toBeNull()
    expect([...firstPage.tasks, ...secondPage.tasks].map((task) => task.id)).toEqual([
      'T1',
      'T2',
      'T3',
    ])

    const archivedPage = jsonBody<TasksPage>(
      await request(port(), '/api/tasks?includeArchived=true', { headers: auth() }),
    )
    expect(archivedPage).toEqual(await toolJson(client(), 'task_list', { includeArchived: true }))
    expect(archivedPage.tasks.map((task) => task.id)).toEqual([
      'T1',
      'T2',
      'T3',
      'T4',
      'T5',
      'T6',
      'T7',
    ])
    expect(archivedPage.total).toBe(7)

    const archivedTodoPage = jsonBody<TasksPage>(
      await request(port(), '/api/tasks?status=todo&includeArchived=true', { headers: auth() }),
    )
    expect(archivedTodoPage).toEqual(
      await toolJson(client(), 'task_list', { status: 'todo', includeArchived: true }),
    )
    expect(archivedTodoPage.tasks.map((task) => task.id)).toEqual(['T1', 'T2', 'T3', 'T6'])
    expect(archivedTodoPage.total).toBe(4)
  })

  it('serves task detail and bounded context matching harness resources and tools', async () => {
    const t1 = jsonBody<TaskDetailPayload>(
      await request(port(), '/api/tasks/T1', { headers: auth() }),
    )
    expect(t1).toEqual(await resourceJson(client(), 'harness://tasks/T1'))
    expect(t1.task.spec).toContain('widget')
    expect(t1.dependsOn).toEqual([])
    expect(t1.dependents).toEqual(['T2'])
    expect(t1.criteria.map((criterion) => criterion.ref)).toEqual(['AC1', 'AC2'])
    expect(t1.criteriaHash).toMatch(/^[0-9a-f]{64}$/)
    expect(t1.readiness.record).not.toBeNull()
    expect(t1.readiness.canStart).toBe(true)
    expect(t1.review).toBeNull()
    expect(t1.claim).toBeNull()
    expect(t1.attention.counts.total).toBeGreaterThanOrEqual(0)

    const t4 = jsonBody<TaskDetailPayload>(
      await request(port(), '/api/tasks/T4', { headers: auth() }),
    )
    expect(t4).toEqual(await resourceJson(client(), 'harness://tasks/T4'))
    expect(t4.dependsOn).toEqual(['T2'])
    expect(t4.review?.ref).toBe('CR1')
    expect(t4.readiness.record).toBeNull()
    expect(t4.attention.items.length).toBeGreaterThan(0)

    const t3 = jsonBody<TaskDetailPayload>(
      await request(port(), '/api/tasks/T3', { headers: auth() }),
    )
    expect(t3).toEqual(await resourceJson(client(), 'harness://tasks/T3'))
    expect(t3.claim).toMatchObject({ owner: 'fixture-owner', active: true })

    const context = jsonBody<TaskContextPayload>(
      await request(port(), '/api/tasks/T1/context', { headers: auth() }),
    )
    expect(context).toEqual(await toolJson(client(), 'context_for_task', { taskId: 'T1' }))
    expect(context.taskId).toBe('T1')
    expect(context.budget).toBe(CONTEXT_DEFAULT_BUDGET_BYTES)
    expect(context.items.length).toBeGreaterThan(0)

    const budgeted = jsonBody<TaskContextPayload>(
      await request(port(), '/api/tasks/T1/context?budget=600', { headers: auth() }),
    )
    expect(budgeted).toEqual(
      await toolJson(client(), 'context_for_task', { taskId: 'T1', budget: 600 }),
    )
    expect(budgeted.budget).toBe(600)
    expect(Buffer.byteLength(JSON.stringify(budgeted, null, 2), 'utf8')).toBeLessThanOrEqual(600)
  })

  it('serves plan list, section and markdown export with static-route precedence', async () => {
    const list = jsonBody<{
      sections: { id: string; title: string; contentChars: number; updatedAt: string }[]
    }>(await request(port(), '/api/plan', { headers: auth() }))
    expect(list).toEqual(await toolJson(client(), 'plan_list'))
    expect(list.sections.map((section) => section.id)).toEqual(['overview', 'details'])
    expect(list.sections[0]).not.toHaveProperty('content')

    const section = jsonBody<{ id: string; title: string; content: string; position: number }>(
      await request(port(), '/api/plan/details', { headers: auth() }),
    )
    expect(section).toEqual(await toolJson(client(), 'plan_get', { id: 'details' }))
    expect(section.content).toContain('Plan details')
    expect(section.position).toBe(2)

    const exported = await request(port(), '/api/plan/export', { headers: auth() })
    expect(exported.status).toBe(200)
    expect(exported.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(exported.headers['cache-control']).toBe('no-store')
    expect(exported.body).toBe(await resourceText(client(), 'harness://plan'))
    expect(exported.body).toBe(await toolText(client(), 'plan_export'))
    expect(exported.body).toContain('## Overview')
    expect(exported.body).toContain('## Details')
    expect(exported.body).not.toMatch(/^\s*\{/)

    const head = await request(port(), '/api/plan/export', {
      method: 'HEAD',
      headers: auth(),
    })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers['content-type']).toBe('text/markdown; charset=utf-8')
  })

  it('serves bounded search and decision detail with supersededBy from history', async () => {
    const search = jsonBody<SearchPayload>(
      await request(port(), '/api/search?q=widget', { headers: auth() }),
    )
    expect(search).toEqual(await toolJson(client(), 'search', { query: 'widget' }))
    expect(search.query).toBe('widget')
    expect(search.tasks.map((task) => task.id)).toEqual(['T1', 'T2'])
    expect(search.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3'])
    expect(search.plan.map((section) => section.id)).toEqual(['overview', 'details'])
    expect(search.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
    expect(search.totals).toEqual({ tasks: 2, decisions: 2, plan: 2, facts: 2 })
    expect(search.truncated).toBe(false)

    const limited = jsonBody<SearchPayload>(
      await request(port(), '/api/search?q=widget&limit=1', { headers: auth() }),
    )
    expect(limited).toEqual(await toolJson(client(), 'search', { query: 'widget', limit: 1 }))
    expect(limited.tasks.map((task) => task.id)).toEqual(['T1'])
    expect(limited.decisions.map((decision) => decision.ref)).toEqual(['D4'])
    expect(limited.plan.map((section) => section.id)).toEqual(['overview'])
    expect(limited.facts).toHaveLength(1)
    expect(limited.totals).toEqual({ tasks: 2, decisions: 2, plan: 2, facts: 2 })
    expect(limited.truncated).toBe(true)

    const d1 = jsonBody<DecisionPayload>(
      await request(port(), '/api/decisions/D1', { headers: auth() }),
    )
    const expectedD1 = (await toolJson(client(), 'decision_get', { ref: 'D1' })) as Record<
      string,
      unknown
    >
    const { supersededBy: d1Successors, ...d1Existing } = d1
    expect(d1Existing).toEqual(expectedD1)
    expect(d1Successors).toEqual(['D2', 'D4'])
    expect(d1.body).toContain('snapshots')

    const d2 = jsonBody<DecisionPayload>(
      await request(port(), '/api/decisions/D2', { headers: auth() }),
    )
    expect(d2.supersedes).toBe('D1')
    expect(d2.supersededBy).toEqual(['D3'])

    const d3 = jsonBody<DecisionPayload>(
      await request(port(), '/api/decisions/D3', { headers: auth() }),
    )
    expect(d3.supersedes).toBe('D2')
    expect(d3.supersededBy).toEqual([])

    const d4 = jsonBody<DecisionPayload>(
      await request(port(), '/api/decisions/D4', { headers: auth() }),
    )
    expect(d4.supersedes).toBe('D1')
    expect(d4.supersededBy).toEqual([])
  })
})

describe('viewer workflow API errors and token enforcement', () => {
  let fixture: ViewerFixture | undefined
  let handle: ViewerServerHandle | undefined

  beforeEach(async () => {
    fixture = await createPopulatedViewerFixture()
    handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
    })
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
    await fixture?.cleanup()
    fixture = undefined
  })

  function port(): number {
    if (handle === undefined) throw new Error('viewer server is not running')
    return handle.port
  }

  it('requires the viewer token on every workflow endpoint', async () => {
    const endpoints = [
      '/api/health',
      '/api/overview',
      '/api/resume',
      '/api/tasks',
      '/api/tasks/T1',
      '/api/tasks/T1/context',
      '/api/handoff',
      '/api/plan',
      '/api/plan/export',
      '/api/plan/details',
      '/api/decisions/D1',
      '/api/decisions',
      '/api/decisions?history=true',
      '/api/facts',
      '/api/facts/search?q=widget',
      '/api/facts/F1',
      '/api/requirements',
      '/api/sessions',
      '/api/sessions/s-closed',
      '/api/session-log',
      '/api/reviews',
      '/api/reviews/CR1',
      '/api/doctor',
      '/api/search?q=widget',
    ]
    for (const endpoint of endpoints) {
      const missing = await request(port(), endpoint)
      expect(missing.status, endpoint).toBe(401)
      expect(expectError(missing, 401, 'unauthorized').message, endpoint).toContain(
        'a valid viewer token is required',
      )
      const wrong = await request(port(), endpoint, {
        headers: { 'X-Viewer-Token': 'wrong-token' },
      })
      expect(wrong.status, endpoint).toBe(401)
      expect(wrong.json(), endpoint).toMatchObject({ error: { code: 'unauthorized' } })
      const ok = await request(port(), endpoint, { headers: auth() })
      expect(ok.status, endpoint).toBe(200)
    }
    const queryToken = await request(port(), `/api/overview?t=${TOKEN}`)
    expect(queryToken.status).toBe(200)
  })

  it('rejects invalid query parameters with 400 JSON errors', async () => {
    const cases: [string, RegExp][] = [
      ['/api/tasks?status=bogus', /status must be one of/],
      ['/api/tasks?status=todo&status=bogus', /status must be specified at most once/],
      ['/api/tasks?limit=0', /limit must be an integer 1-100/],
      ['/api/tasks?limit=101', /limit must be an integer 1-100/],
      ['/api/tasks?limit=abc', /limit must be an integer 1-100/],
      ['/api/tasks?limit=1.5', /limit must be an integer 1-100/],
      ['/api/tasks?limit=2&limit=abc', /limit must be specified at most once/],
      ['/api/tasks?includeArchived=yes', /includeArchived must be "true" or "false"/],
      [
        '/api/tasks?includeArchived=true&includeArchived=maybe',
        /includeArchived must be specified at most once/,
      ],
      ['/api/tasks?cursor=not-a-cursor', /cursor is malformed/],
      ['/api/tasks?cursor=x&cursor=y', /cursor must be specified at most once/],
      ['/api/tasks/T1/context?budget=255', /budget must be an integer 256-200000 UTF-8 bytes/],
      ['/api/tasks/T1/context?budget=200001', /budget must be an integer 256-200000 UTF-8 bytes/],
      ['/api/tasks/T1/context?budget=abc', /budget must be an integer 256-200000 UTF-8 bytes/],
      ['/api/tasks/T1/context?budget=256&budget=abc', /budget must be specified at most once/],
      ['/api/search', /query must be a non-empty string/],
      ['/api/search?q=', /query must be a non-empty string/],
      ['/api/search?q=%20%20%20', /query must be a non-empty string/],
      ['/api/search?q=widget&q=other', /q must be specified at most once/],
      [`/api/search?q=${'q'.repeat(121)}`, /limit 120/],
      ['/api/search?q=widget&limit=0', /limit must be an integer 1-50/],
      ['/api/search?q=widget&limit=51', /limit must be an integer 1-50/],
      ['/api/search?q=widget&limit=abc', /limit must be an integer 1-50/],
      ['/api/search?q=widget&limit=1&limit=0', /limit must be specified at most once/],
    ]
    for (const [endpoint, pattern] of cases) {
      const response = await request(port(), endpoint, { headers: auth() })
      const error = expectError(response, 400, 'invalid-request')
      expect(error.message, endpoint).toMatch(pattern)
      expect(response.headers['content-security-policy'], endpoint).toContain("default-src 'self'")
      expect(response.headers['access-control-allow-origin'], endpoint).toBeUndefined()
    }
  })

  it('opens and closes one fresh snapshot per data request and skips validation failures', async () => {
    if (handle === undefined || fixture === undefined) throw new Error('fixture not started')
    await handle.close()
    let opens = 0
    let closes = 0
    handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
      snapshotOpener: (dbPath: string, options?: ViewerSnapshotOptions): DatabaseSync => {
        opens += 1
        const db = openViewerSnapshot(dbPath, options)
        return new Proxy(db, {
          get(target, property, receiver) {
            if (property === 'close') {
              return () => {
                closes += 1
                target.close()
              }
            }
            const value = Reflect.get(target, property, receiver)
            return typeof value === 'function' ? value.bind(target) : value
          },
        }) as DatabaseSync
      },
    })
    const dataRequests = [
      '/api/health',
      '/api/overview',
      '/api/tasks/T999',
      '/api/plan/export',
      '/api/search?q=widget',
    ]
    for (const endpoint of dataRequests) {
      const response = await request(handle.port, endpoint, { headers: auth() })
      expect([200, 404], endpoint).toContain(response.status)
    }
    expect(opens).toBe(dataRequests.length)
    expect(closes).toBe(dataRequests.length)
    const invalid = await request(handle.port, '/api/tasks?status=bogus', { headers: auth() })
    expectError(invalid, 400, 'invalid-request')
    const unknown = await request(handle.port, '/api/nope', { headers: auth() })
    expectError(unknown, 404, 'not-found')
    expect(opens).toBe(dataRequests.length)
    expect(closes).toBe(dataRequests.length)
  })

  it('routes percent-encoded static and parameter segments consistently', async () => {
    const health = await request(port(), '/api/%68ealth', { headers: auth() })
    expect(jsonBody<Record<string, unknown>>(health)).toMatchObject({ ok: true, readOnly: true })
    const encodedPrefix = await request(port(), '/%61pi/health', { headers: auth() })
    expect(jsonBody<Record<string, unknown>>(encodedPrefix)).toMatchObject({
      ok: true,
      readOnly: true,
    })
    const encodedPrefixMissingToken = await request(port(), '/%61pi/health')
    expect(encodedPrefixMissingToken.status).toBe(401)
    const task = await request(port(), '/api/t%61sks/T1', { headers: auth() })
    expect(jsonBody<{ task: { id: string } }>(task).task.id).toBe('T1')
    const taskByEncodedId = await request(port(), '/api/tasks/%54%31', { headers: auth() })
    expect(jsonBody<{ task: { id: string } }>(taskByEncodedId).task.id).toBe('T1')
    const exported = await request(port(), '/api/plan/%65xport', { headers: auth() })
    expect(exported.status).toBe(200)
    expect(exported.headers['content-type']).toBe('text/markdown; charset=utf-8')
    expect(exported.body).toContain('## Overview')
    const encodedSlash = await request(port(), '/api%2Fhealth', { headers: auth() })
    expect(encodedSlash.status).toBe(404)
    expect(encodedSlash.json()).toMatchObject({ error: { code: 'not-found' } })
  })

  it('returns 404 for unknown task, plan section, decision and API paths', async () => {
    const cases: [string, RegExp][] = [
      ['/api/tasks/T999', /task "T999" does not exist/],
      ['/api/tasks/T999/context', /task "T999" does not exist/],
      ['/api/plan/missing', /plan section "missing" does not exist/],
      ['/api/decisions/D999', /decision "D999" does not exist/],
      ['/api/nope', /unknown viewer API endpoint: GET \/api\/nope/],
    ]
    for (const [endpoint, pattern] of cases) {
      const response = await request(port(), endpoint, { headers: auth() })
      const error = expectError(response, 404, 'not-found')
      expect(error.message, endpoint).toMatch(pattern)
    }
    const malformed = await request(port(), '/api/tasks/%E0%A4%A', { headers: auth() })
    expectError(malformed, 400, 'invalid-request')
    expect(malformed.json()).toMatchObject({
      error: { message: 'malformed URL encoding in request path' },
    })
  })
})

type DecisionsPage = {
  decisions: {
    ref: string
    title: string
    category: string | null
    taskId: string | null
    supersedes: string | null
    createdAt: string
    id: number
    bodyChars: number
  }[]
  total: number
  nextCursor: string | null
  truncated: boolean
}

type FactRow = {
  ref: string
  kind: string
  title: string
  body: string
  origin: string
  supersedes: string | null
  status: string
  stale: boolean
  needsVerification: boolean
  expired: boolean
  future: boolean
  superseded: boolean
  disputed: boolean
  qualified: boolean
  conflict: boolean
  conflictsWith: string[]
  bodyChars: number
  bodyTruncated: boolean
}

type FactsPage = {
  facts: FactRow[]
  total: number
  nextCursor: string | null
  truncated: boolean
}

type FactDetailPayload = {
  fact: FactRow
  links: { src: string; rel: string; dst: string; createdAt: string }[]
  confirmations: { confirmedAt: string; note: string | null }[]
  events: { id: number; action: string; note: string }[]
  lastConfirmedAt: string | null
}

type SessionItem = {
  id: string
  name: string
  taskId: string | null
  state: string
  stateReason: string | null
  workspace: string | null
  branch: string | null
  head: string | null
  worktree: string | null
  startedAt: string
  checkpointedAt: string | null
  closedAt: string | null
  detail: string
}

type SessionsPage = {
  sessions: SessionItem[]
  total: number
  nextCursor: string | null
  truncated: boolean
}

type SessionDetailPayload = SessionItem & {
  storedState: string
  interruptedAt: string | null
  runtimeId: string | null
  outcome: string | null
  metadata: Record<string, unknown>
  checkpoints: {
    id: number
    sessionId: string
    progress: string
    head: string | null
    metadata: Record<string, unknown>
    createdAt: string
  }[]
  refs: { sessionId: string; ref: string; createdAt: string }[]
}

type SessionLogPayload = {
  entries: {
    id: number
    date: string
    session: string
    outcome: string
    taskId: string | null
    sessionId: string | null
  }[]
  total: number
  nextCursor: string | null
  truncated: boolean
}

type ReviewRow = {
  ref: string
  taskId: string
  cycle: number
  round: number
  phase: string
  risk: string
  verdict: string | null
}

type ReviewsPage = {
  reviews: ReviewRow[]
  total: number
  nextCursor: string | null
  truncated: boolean
}

type ReviewDetailPayload = {
  review: ReviewRow
  findings: {
    id: number
    ref: string
    title: string
    status: string
    refutations: { refuter: string; verdict: string }[]
  }[]
  checks: { name: string; command: string; exitCode: number }[]
  coverage: { lens: string; filesExamined: string; result: string }[]
  criteria: {
    structured: boolean
    verified: string[]
    unverified: string[]
    items: { criterionRef: string; status: string; evidence: string | null }[]
  }
  gate: { canComplete: boolean; blockers: unknown[]; warnings: unknown[] }
}

type DoctorPayload = {
  operation: string
  readOnly: boolean
  healthy: boolean
  catalog: string[]
  checks: { id: string; status: string; counts: Record<string, number> }[]
  policy: { reviewGate: string; readinessGate: string }
}

type HealPayload = {
  operation: string
  readOnly: boolean
  healed: {
    checkId: string
    action: string
    status: string
    count: number
    message: string
  }[]
  healedCount: number
  failedCount: number
  report: DoctorPayload
}

describe('viewer knowledge, activity and diagnostics API parity', () => {
  let fixture: ViewerFixture | undefined
  let handle: ViewerServerHandle | undefined
  let parity: ParityHarness | undefined

  beforeEach(async () => {
    fixture = await createPopulatedViewerFixture()
    handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
    })
    parity = await openParityHarness(fixture.dbPath)
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
    await parity?.dispose()
    parity = undefined
    await fixture?.cleanup()
    fixture = undefined
  })

  function port(): number {
    if (handle === undefined) throw new Error('viewer server is not running')
    return handle.port
  }

  function client(): Client {
    if (parity === undefined) throw new Error('parity harness is not running')
    return parity.client
  }

  async function getJson<T>(requestPath: string): Promise<T> {
    return jsonBody<T>(await request(port(), requestPath, { headers: auth() }))
  }

  it('serves decision pages with history flag, cursor paging and requirement list', async () => {
    const current = await getJson<DecisionsPage>('/api/decisions')
    expect(current).toEqual(await resourceJson(client(), 'harness://decisions'))
    expect(current.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3'])
    expect(current.total).toBe(2)
    expect(current.nextCursor).toBeNull()
    expect(current.truncated).toBe(false)
    expect(current.decisions.every((decision) => typeof decision.bodyChars === 'number')).toBe(true)
    expect(current.decisions[0]).not.toHaveProperty('body')

    const explicitCurrent = await getJson<DecisionsPage>('/api/decisions?history=false')
    expect(explicitCurrent).toEqual(current)

    const history = await getJson<DecisionsPage>('/api/decisions?history=true')
    expect(history).toEqual(await resourceJson(client(), 'harness://decisions/history'))
    expect(history.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3', 'D2', 'D1'])
    expect(history.total).toBe(4)
    expect(history.decisions.find((decision) => decision.ref === 'D1')?.supersedes).toBeNull()

    const first = await getJson<DecisionsPage>('/api/decisions?history=true&limit=2')
    expect(first.decisions.map((decision) => decision.ref)).toEqual(['D4', 'D3'])
    expect(first.total).toBe(4)
    expect(first.nextCursor).toEqual(expect.any(String))
    expect(first.truncated).toBe(true)
    const toolFirst = (await toolJson(client(), 'decision_list', {
      includeSuperseded: true,
      limit: 2,
    })) as { decisions: { ref: string }[]; total: number; nextCursor: string | null }
    expect(first.decisions.map((decision) => decision.ref)).toEqual(
      toolFirst.decisions.map((decision) => decision.ref),
    )
    expect(first.total).toBe(toolFirst.total)
    expect(first.nextCursor).toBe(toolFirst.nextCursor)

    const cursor = first.nextCursor
    if (cursor === null) throw new Error('expected a decision nextCursor')
    const second = await getJson<DecisionsPage>(
      `/api/decisions?history=true&limit=2&cursor=${encodeURIComponent(cursor)}`,
    )
    expect(second.decisions.map((decision) => decision.ref)).toEqual(['D2', 'D1'])
    expect(second.total).toBe(4)
    expect(second.nextCursor).toBeNull()

    const requirements = await getJson<{ requirements: { ref: string; text: string }[] }>(
      '/api/requirements',
    )
    expect(requirements).toEqual(await toolJson(client(), 'requirement_list'))
    expect(requirements.requirements.map((requirement) => requirement.ref)).toEqual(['R1', 'R2'])
    expect(requirements.requirements[0]?.text).toBe('The viewer exposes workflow data read-only')
    expect(requirements.requirements[1]?.text).toBe('The viewer keeps pagination bounded')
  })

  it('serves fact pages, detail lifecycle data and ranked search with history markers', async () => {
    const facts = await getJson<FactsPage>('/api/facts')
    expect(facts).toEqual(await resourceJson(client(), 'harness://facts'))
    expect(facts.facts.map((fact) => fact.ref)).toEqual(['F9', 'F8', 'F7', 'F4', 'F2', 'F1'])
    expect(facts.total).toBe(6)
    const currentByRef = new Map(facts.facts.map((fact) => [fact.ref, fact]))
    expect(currentByRef.get('F9')).toMatchObject({ disputed: true, status: 'disputed' })
    expect(currentByRef.get('F8')).toMatchObject({
      conflict: true,
      conflictsWith: ['F7'],
      status: 'current',
    })
    expect(currentByRef.get('F7')).toMatchObject({ conflict: true, conflictsWith: ['F8'] })
    expect(currentByRef.get('F4')).toMatchObject({ qualified: true, status: 'current' })
    expect(currentByRef.has('F3')).toBe(false)
    expect(currentByRef.has('F5')).toBe(false)
    expect(currentByRef.has('F6')).toBe(false)

    const explicitCurrent = await getJson<FactsPage>('/api/facts?includeHistory=false')
    expect(explicitCurrent).toEqual(facts)

    const history = await getJson<FactsPage>('/api/facts?includeHistory=true')
    expect(history.facts.map((fact) => fact.ref)).toEqual([
      'F9',
      'F8',
      'F7',
      'F6',
      'F5',
      'F4',
      'F3',
    ])
    expect(history.total).toBe(9)
    expect(history.truncated).toBe(true)
    expect(history.nextCursor).toEqual(expect.any(String))
    const historyByRef = new Map(history.facts.map((fact) => [fact.ref, fact]))
    expect(historyByRef.get('F3')).toMatchObject({ superseded: true, status: 'superseded' })
    expect(historyByRef.get('F5')).toMatchObject({ expired: true, status: 'expired' })
    expect(historyByRef.get('F6')).toMatchObject({ future: true, status: 'future' })
    expect(historyByRef.get('F6')?.expired).toBe(false)
    const historyCursor = history.nextCursor
    if (historyCursor === null) throw new Error('expected a fact history nextCursor')
    const historyRest = await getJson<FactsPage>(
      `/api/facts?includeHistory=true&cursor=${encodeURIComponent(historyCursor)}`,
    )
    expect(historyRest.facts.map((fact) => fact.ref)).toEqual(['F2', 'F1'])
    expect(historyRest.total).toBe(9)
    expect(historyRest.nextCursor).toBeNull()

    const firstFacts = await getJson<FactsPage>('/api/facts?limit=2')
    const toolFacts = (await toolJson(client(), 'fact_search', { limit: 2 })) as {
      facts: { ref: string }[]
      total: number
      nextCursor: string | null
    }
    expect(firstFacts.facts.map((fact) => fact.ref)).toEqual(['F9', 'F8'])
    expect(firstFacts.facts.map((fact) => fact.ref)).toEqual(
      toolFacts.facts.map((fact) => fact.ref),
    )
    expect(firstFacts.total).toBe(toolFacts.total)
    expect(firstFacts.nextCursor).toBe(toolFacts.nextCursor)
    expect(firstFacts.truncated).toBe(true)
    const factsCursor = firstFacts.nextCursor
    if (factsCursor === null) throw new Error('expected a facts nextCursor')
    const secondFacts = await getJson<FactsPage>(
      `/api/facts?limit=2&cursor=${encodeURIComponent(factsCursor)}`,
    )
    expect(secondFacts.facts.map((fact) => fact.ref)).toEqual(['F7', 'F4'])
    expect(secondFacts.total).toBe(6)

    const firstHistoryFacts = await getJson<FactsPage>('/api/facts?includeHistory=true&limit=2')
    const toolHistoryFacts = (await toolJson(client(), 'fact_search', {
      includeHistory: true,
      limit: 2,
    })) as { facts: { ref: string }[]; total: number; nextCursor: string | null }
    expect(firstHistoryFacts.facts.map((fact) => fact.ref)).toEqual(['F9', 'F8'])
    expect(firstHistoryFacts.total).toBe(toolHistoryFacts.total)
    expect(firstHistoryFacts.nextCursor).toBe(toolHistoryFacts.nextCursor)

    const f1 = await getJson<FactDetailPayload>('/api/facts/F1')
    expect(f1).toEqual(await resourceJson(client(), 'harness://facts/F1'))
    expect(f1).toEqual(await toolJson(client(), 'fact_get', { ref: 'F1' }))
    expect(f1.fact.body).toContain('Widget')
    expect(f1.links).toEqual([
      expect.objectContaining({ src: 'fact:F1', rel: 'about', dst: 'entity:viewer-fixture' }),
    ])
    expect(f1.confirmations).toHaveLength(1)
    expect(f1.confirmations[0]).toMatchObject({ note: 'Confirmed during fixture setup' })
    expect(f1.lastConfirmedAt).toBe(f1.confirmations[0]?.confirmedAt)
    expect(f1.events).toEqual([])

    const f9 = await getJson<FactDetailPayload>('/api/facts/F9')
    expect(f9).toEqual(await resourceJson(client(), 'harness://facts/F9'))
    expect(f9.fact).toMatchObject({ disputed: true, status: 'disputed' })
    expect(f9.events.map((event) => event.action)).toEqual(['dispute'])
    expect(f9.events[0]?.note).toBe('Dispute fixture note')

    const f4 = await getJson<FactDetailPayload>('/api/facts/F4')
    expect(f4.fact).toMatchObject({ qualified: true, status: 'current' })
    expect(f4.events.map((event) => event.action)).toEqual(['qualify'])

    const f3 = await getJson<FactDetailPayload>('/api/facts/F3')
    expect(f3.fact).toMatchObject({ superseded: true, status: 'superseded' })
    expect(f3.fact.supersedes).toBeNull()

    const search = await getJson<FactsPage>('/api/facts/search?q=widget')
    expect(search).toEqual(await toolJson(client(), 'fact_search', { query: 'widget' }))
    expect(search.facts.map((fact) => fact.ref).sort()).toEqual(['F1', 'F2'])
    expect(search.total).toBe(2)

    const searchFirst = await getJson<FactsPage>('/api/facts/search?q=widget&limit=1')
    expect(searchFirst).toEqual(
      await toolJson(client(), 'fact_search', { query: 'widget', limit: 1 }),
    )
    expect(searchFirst.facts).toHaveLength(1)
    expect(searchFirst.total).toBe(2)
    expect(searchFirst.truncated).toBe(true)
    const searchCursor = searchFirst.nextCursor
    if (searchCursor === null) throw new Error('expected a fact search nextCursor')
    const searchSecond = await getJson<FactsPage>(
      `/api/facts/search?q=widget&limit=1&cursor=${encodeURIComponent(searchCursor)}`,
    )
    expect(searchSecond).toEqual(
      await toolJson(client(), 'fact_search', {
        query: 'widget',
        limit: 1,
        cursor: searchCursor,
      }),
    )
    expect([...searchFirst.facts, ...searchSecond.facts].map((fact) => fact.ref).sort()).toEqual([
      'F1',
      'F2',
    ])
    expect(searchSecond.nextCursor).toBeNull()

    const hidden = await getJson<FactsPage>('/api/facts/search?q=F3')
    expect(hidden).toEqual(await toolJson(client(), 'fact_search', { query: 'F3' }))
    expect(hidden.facts).toEqual([])
    expect(hidden.total).toBe(0)
    const revealed = await getJson<FactsPage>('/api/facts/search?q=F3&includeHistory=true')
    expect(revealed).toEqual(
      await toolJson(client(), 'fact_search', { query: 'F3', includeHistory: true }),
    )
    expect(revealed.facts[0]).toMatchObject({ ref: 'F3', status: 'superseded', superseded: true })

    const conflict = await getJson<FactsPage>('/api/facts/search?q=F7')
    expect(conflict.facts[0]).toMatchObject({
      ref: 'F7',
      conflict: true,
      conflictsWith: ['F8'],
    })
    const expired = await getJson<FactsPage>('/api/facts/search?q=F5&includeHistory=true')
    expect(expired.facts[0]).toMatchObject({ ref: 'F5', status: 'expired', expired: true })
    const disputed = await getJson<FactsPage>('/api/facts/search?q=F9')
    expect(disputed.facts[0]).toMatchObject({ ref: 'F9', status: 'disputed', disputed: true })

    const encodedSearch = await getJson<FactsPage>('/api/facts/%73earch?q=widget')
    expect(encodedSearch).toEqual(search)
    const refLikeQuery = await getJson<FactsPage>('/api/facts/search?q=F1')
    expect(refLikeQuery).toEqual(await toolJson(client(), 'fact_search', { query: 'F1' }))
    expect(refLikeQuery.facts[0]?.ref).toBe('F1')
    expect(refLikeQuery).not.toHaveProperty('fact')
    expect(search.facts.length).toBeGreaterThan(0)
    expect(search.nextCursor).toBeNull()
  })

  it('serves session pages, detail and session log with filters and cursor paging', async () => {
    const sessions = await getJson<SessionsPage>('/api/sessions')
    expect(sessions).toEqual(await resourceJson(client(), 'harness://sessions'))
    expect(sessions.sessions.map((session) => session.id)).toEqual([
      's-open',
      's-fixture',
      's-closed',
    ])
    expect(sessions.sessions.map((session) => session.state)).toEqual([
      'interrupted',
      'interrupted',
      'closed',
    ])
    expect(sessions.sessions.map((session) => session.stateReason)).toEqual([
      'server-restarted',
      'server-restarted',
      null,
    ])
    expect(sessions.total).toBe(3)
    expect(sessions.nextCursor).toBeNull()
    expect(sessions.truncated).toBe(false)

    const closedSessions = await getJson<SessionsPage>('/api/sessions?state=closed')
    expect(closedSessions.sessions.map((session) => session.id)).toEqual(['s-closed'])
    expect(closedSessions.total).toBe(1)
    const openSessions = await getJson<SessionsPage>('/api/sessions?state=open')
    expect(openSessions.sessions.map((session) => session.id)).toEqual(['s-open', 's-fixture'])
    expect(openSessions.total).toBe(2)
    const interruptedSessions = await getJson<SessionsPage>('/api/sessions?state=interrupted')
    expect(interruptedSessions.sessions.map((session) => session.id)).toEqual([
      's-open',
      's-fixture',
    ])
    const activeSessions = await getJson<SessionsPage>('/api/sessions?state=active')
    expect(activeSessions.sessions).toEqual([])
    expect(activeSessions.total).toBe(0)
    const taskSessions = await getJson<SessionsPage>('/api/sessions?taskId=T4')
    expect(taskSessions.sessions.map((session) => session.id)).toEqual(['s-fixture'])
    expect(taskSessions.total).toBe(1)
    const task2Sessions = await getJson<SessionsPage>('/api/sessions?taskId=T2')
    expect(task2Sessions.sessions.map((session) => session.id)).toEqual(['s-closed'])
    const task1Sessions = await getJson<SessionsPage>('/api/sessions?taskId=T1')
    expect(task1Sessions.sessions.map((session) => session.id)).toEqual(['s-open'])

    const first = await getJson<SessionsPage>('/api/sessions?limit=1')
    expect(first.sessions.map((session) => session.id)).toEqual(['s-open'])
    expect(first.total).toBe(3)
    expect(first.nextCursor).toEqual(expect.any(String))
    expect(first.truncated).toBe(true)
    const toolFirst = (await toolJson(client(), 'session_list', { limit: 1 })) as {
      sessions: { id: string }[]
      total: number
      nextCursor: string | null
    }
    expect(first.sessions.map((session) => session.id)).toEqual(
      toolFirst.sessions.map((session) => session.id),
    )
    expect(first.total).toBe(toolFirst.total)
    expect(first.nextCursor).toBe(toolFirst.nextCursor)
    const firstCursor = first.nextCursor
    if (firstCursor === null) throw new Error('expected a session nextCursor')
    const second = await getJson<SessionsPage>(
      `/api/sessions?limit=1&cursor=${encodeURIComponent(firstCursor)}`,
    )
    expect(second.sessions.map((session) => session.id)).toEqual(['s-fixture'])
    expect(second.nextCursor).toEqual(expect.any(String))
    const toolSecond = (await toolJson(client(), 'session_list', {
      limit: 1,
      cursor: firstCursor,
    })) as { sessions: { id: string }[]; nextCursor: string | null }
    expect(second.sessions.map((session) => session.id)).toEqual(
      toolSecond.sessions.map((session) => session.id),
    )
    expect(second.nextCursor).toBe(toolSecond.nextCursor)
    const secondCursor = second.nextCursor
    if (secondCursor === null) throw new Error('expected a second session nextCursor')
    const third = await getJson<SessionsPage>(
      `/api/sessions?limit=1&cursor=${encodeURIComponent(secondCursor)}`,
    )
    expect(third.sessions.map((session) => session.id)).toEqual(['s-closed'])
    expect(third.nextCursor).toBeNull()
    expect(third.total).toBe(3)

    const filteredFirst = await getJson<SessionsPage>('/api/sessions?state=open&limit=1')
    expect(filteredFirst.sessions.map((session) => session.id)).toEqual(['s-open'])
    expect(filteredFirst.total).toBe(2)
    expect(filteredFirst.nextCursor).toEqual(expect.any(String))
    const filteredCursor = filteredFirst.nextCursor
    if (filteredCursor === null) throw new Error('expected a filtered session nextCursor')
    const filteredSecond = await getJson<SessionsPage>(
      `/api/sessions?state=open&limit=1&cursor=${encodeURIComponent(filteredCursor)}`,
    )
    expect(filteredSecond.sessions.map((session) => session.id)).toEqual(['s-fixture'])
    expect(filteredSecond.nextCursor).toBeNull()
    expect(filteredSecond.total).toBe(2)

    const closedDetail = await getJson<SessionDetailPayload>('/api/sessions/s-closed')
    expect(closedDetail).toEqual(await resourceJson(client(), 'harness://sessions/s-closed'))
    expect(closedDetail).toEqual(await toolJson(client(), 'session_get', { sessionId: 's-closed' }))
    expect(closedDetail.state).toBe('closed')
    expect(closedDetail.checkpoints).toHaveLength(1)
    expect(closedDetail.checkpoints[0]).toMatchObject({
      progress: 'Closed fixture progress',
      head: 'abc123',
      metadata: { versions: { node: '22' }, capabilities: ['viewer'] },
    })
    expect(closedDetail.refs).toEqual([
      expect.objectContaining({ sessionId: 's-closed', ref: 'CR1' }),
    ])
    expect(closedDetail.metadata).toEqual({
      versions: { node: '22' },
      capabilities: ['viewer'],
    })

    const openDetail = await getJson<SessionDetailPayload>('/api/sessions/s-open')
    expect(openDetail).toEqual(await resourceJson(client(), 'harness://sessions/s-open'))
    expect(openDetail.state).toBe('interrupted')
    expect(openDetail.stateReason).toBe('server-restarted')
    expect(openDetail.checkpoints).toEqual([])
    expect(openDetail.refs).toEqual([])

    const log = await getJson<SessionLogPayload>('/api/session-log')
    expect(log).toEqual(await resourceJson(client(), 'harness://session-log'))
    expect(log).toEqual(await toolJson(client(), 'session_log_list', {}))
    expect(log.entries.map((entry) => entry.outcome)).toEqual([
      'Loaded fixture data',
      'Closed fixture entry',
      'Second fixture entry',
    ])
    expect(log.total).toBe(3)
    expect(log.nextCursor).toBeNull()
    expect(log.truncated).toBe(false)

    const taskLog = await getJson<SessionLogPayload>('/api/session-log?taskId=T4')
    expect(taskLog).toEqual(await toolJson(client(), 'session_log_list', { taskId: 'T4' }))
    expect(taskLog.entries.map((entry) => entry.outcome)).toEqual([
      'Loaded fixture data',
      'Second fixture entry',
    ])
    expect(taskLog.total).toBe(2)
    const sessionLog = await getJson<SessionLogPayload>('/api/session-log?session=closed')
    expect(sessionLog).toEqual(await toolJson(client(), 'session_log_list', { session: 'closed' }))
    expect(sessionLog.entries.map((entry) => entry.outcome)).toEqual(['Closed fixture entry'])
    expect(sessionLog.total).toBe(1)

    const logFirst = await getJson<SessionLogPayload>('/api/session-log?limit=1')
    expect(logFirst).toEqual(await toolJson(client(), 'session_log_list', { limit: 1 }))
    expect(logFirst.entries.map((entry) => entry.outcome)).toEqual(['Second fixture entry'])
    expect(logFirst.total).toBe(3)
    expect(logFirst.truncated).toBe(true)
    const logCursor = logFirst.nextCursor
    if (logCursor === null) throw new Error('expected a session log nextCursor')
    const logSecond = await getJson<SessionLogPayload>(
      `/api/session-log?limit=1&cursor=${encodeURIComponent(logCursor)}`,
    )
    expect(logSecond).toEqual(
      await toolJson(client(), 'session_log_list', { limit: 1, cursor: logCursor }),
    )
    expect(logSecond.entries.map((entry) => entry.outcome)).toEqual(['Closed fixture entry'])
    const logSecondCursor = logSecond.nextCursor
    if (logSecondCursor === null) throw new Error('expected a second session log nextCursor')
    const logThird = await getJson<SessionLogPayload>(
      `/api/session-log?limit=1&cursor=${encodeURIComponent(logSecondCursor)}`,
    )
    expect(logThird).toEqual(
      await toolJson(client(), 'session_log_list', { limit: 1, cursor: logSecondCursor }),
    )
    expect(logThird.entries.map((entry) => entry.outcome)).toEqual(['Loaded fixture data'])
    expect(logThird.nextCursor).toBeNull()
  })

  it('serves review pages, review detail evidence and doctor diagnostics', async () => {
    const reviews = await getJson<ReviewsPage>('/api/reviews')
    expect(reviews).toEqual(await resourceJson(client(), 'harness://reviews'))
    expect(reviews).toEqual(await toolJson(client(), 'review_list', {}))
    expect(reviews.reviews.map((review) => review.ref)).toEqual(['CR2', 'CR1'])
    expect(reviews.reviews.map((review) => review.phase)).toEqual(['hunting', 'fixing'])
    expect(reviews.total).toBe(2)

    const hunting = await getJson<ReviewsPage>('/api/reviews?phase=hunting')
    expect(hunting).toEqual(await toolJson(client(), 'review_list', { phase: 'hunting' }))
    expect(hunting.reviews.map((review) => review.ref)).toEqual(['CR2'])
    expect(hunting.total).toBe(1)
    const fixing = await getJson<ReviewsPage>('/api/reviews?phase=fixing')
    expect(fixing).toEqual(await toolJson(client(), 'review_list', { phase: 'fixing' }))
    expect(fixing.reviews.map((review) => review.ref)).toEqual(['CR1'])
    const verified = await getJson<ReviewsPage>('/api/reviews?phase=verified')
    expect(verified.reviews).toEqual([])
    expect(verified.total).toBe(0)

    const taskReviews = await getJson<ReviewsPage>('/api/reviews?taskId=T4')
    expect(taskReviews).toEqual(await toolJson(client(), 'review_list', { taskId: 'T4' }))
    expect(taskReviews.reviews.map((review) => review.ref)).toEqual(['CR1'])
    const task7Reviews = await getJson<ReviewsPage>('/api/reviews?taskId=T7')
    expect(task7Reviews.reviews.map((review) => review.ref)).toEqual(['CR2'])
    const emptyTaskReviews = await getJson<ReviewsPage>('/api/reviews?taskId=T2')
    expect(emptyTaskReviews.reviews).toEqual([])
    expect(emptyTaskReviews.total).toBe(0)

    const first = await getJson<ReviewsPage>('/api/reviews?limit=1')
    expect(first).toEqual(await toolJson(client(), 'review_list', { limit: 1 }))
    expect(first.reviews.map((review) => review.ref)).toEqual(['CR2'])
    expect(first.total).toBe(2)
    expect(first.truncated).toBe(true)
    const cursor = first.nextCursor
    if (cursor === null) throw new Error('expected a review nextCursor')
    const second = await getJson<ReviewsPage>(
      `/api/reviews?limit=1&cursor=${encodeURIComponent(cursor)}`,
    )
    expect(second).toEqual(await toolJson(client(), 'review_list', { limit: 1, cursor }))
    expect(second.reviews.map((review) => review.ref)).toEqual(['CR1'])
    expect(second.nextCursor).toBeNull()

    const detail = await getJson<ReviewDetailPayload>('/api/reviews/CR1')
    expect(detail).toEqual(await resourceJson(client(), 'harness://reviews/CR1'))
    expect(detail).toEqual(await toolJson(client(), 'review_get', { ref: 'CR1' }))
    expect(detail.review).toMatchObject({
      ref: 'CR1',
      taskId: 'T4',
      phase: 'fixing',
      round: 1,
      cycle: 1,
    })
    expect(detail.findings).toHaveLength(1)
    expect(detail.findings[0]).toMatchObject({
      ref: 'CR1#1',
      title: 'Fixture candidate finding',
      status: 'fixed',
    })
    expect(detail.findings[0]?.refutations).toHaveLength(1)
    expect(detail.findings[0]?.refutations[0]).toMatchObject({
      refuter: 'skeptic-fixture',
      verdict: 'confirmed',
    })
    expect(detail.checks).toEqual([
      expect.objectContaining({ name: 'fixture-check', command: 'pnpm test', exitCode: 0 }),
    ])
    expect(detail.coverage).toEqual([
      expect.objectContaining({
        lens: 'correctness',
        filesExamined: 'src/viewer/routes.ts',
        result: 'findings',
      }),
    ])
    expect(detail.criteria.structured).toBe(true)
    expect(detail.criteria.items.find((item) => item.criterionRef === 'AC1')).toMatchObject({
      criterionRef: 'AC1',
      status: 'verified',
      evidence: 'Fixture criterion verified.',
    })
    expect(typeof detail.gate.canComplete).toBe('boolean')
    expect(Array.isArray(detail.gate.blockers)).toBe(true)
    expect(Array.isArray(detail.gate.warnings)).toBe(true)

    const doctor = await getJson<DoctorPayload>('/api/doctor')
    expect(doctor).toEqual(await resourceJson(client(), 'harness://doctor'))
    expect(doctor).toEqual(await toolJson(client(), 'project_doctor', {}))
    expect(doctor.operation).toBe('project_doctor')
    expect(doctor.readOnly).toBe(true)
    expect(doctor.catalog).toContain('broken-references')
    expect(doctor.checks).toHaveLength(doctor.catalog.length)
    expect(doctor.policy).toEqual({ reviewGate: 'enforce', readinessGate: 'warn' })
  })
})

describe('viewer read API validation and errors', () => {
  let fixture: ViewerFixture | undefined
  let handle: ViewerServerHandle | undefined

  beforeEach(async () => {
    fixture = await createPopulatedViewerFixture()
    handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
    })
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
    await fixture?.cleanup()
    fixture = undefined
  })

  function port(): number {
    if (handle === undefined) throw new Error('viewer server is not running')
    return handle.port
  }

  it('rejects invalid filters, limits and cursors across knowledge and activity endpoints', async () => {
    const cases: [string, RegExp][] = [
      ['/api/decisions?history=yes', /history must be "true" or "false"/],
      ['/api/decisions?history=true&history=false', /history must be specified at most once/],
      ['/api/decisions?limit=0', /limit must be an integer 1-100/],
      ['/api/decisions?limit=101', /limit must be an integer 1-100/],
      ['/api/decisions?limit=abc', /limit must be an integer 1-100/],
      ['/api/decisions?limit=1&limit=2', /limit must be specified at most once/],
      ['/api/decisions?cursor=not-a-cursor', /cursor is malformed/],
      ['/api/decisions?cursor=x&cursor=y', /cursor must be specified at most once/],
      ['/api/facts?limit=0', /limit must be an integer 1-200/],
      ['/api/facts?limit=201', /limit must be an integer 1-200/],
      ['/api/facts?limit=abc', /limit must be an integer 1-200/],
      ['/api/facts?limit=1&limit=2', /limit must be specified at most once/],
      ['/api/facts?includeHistory=yes', /includeHistory must be "true" or "false"/],
      [
        '/api/facts?includeHistory=true&includeHistory=false',
        /includeHistory must be specified at most once/,
      ],
      ['/api/facts?cursor=not-a-cursor', /cursor is malformed/],
      ['/api/facts?cursor=x&cursor=y', /cursor must be specified at most once/],
      ['/api/facts/search', /query must be a non-empty string/],
      ['/api/facts/search?q=', /query must be a non-empty string/],
      ['/api/facts/search?q=%20%20', /query must be a non-empty string/],
      ['/api/facts/search?q=widget&q=other', /q must be specified at most once/],
      [`/api/facts/search?q=${'q'.repeat(121)}`, /limit 120/],
      ['/api/facts/search?q=widget&limit=0', /limit must be an integer 1-50/],
      ['/api/facts/search?q=widget&limit=51', /limit must be an integer 1-50/],
      ['/api/facts/search?q=widget&limit=abc', /limit must be an integer 1-50/],
      ['/api/facts/search?q=widget&limit=1&limit=0', /limit must be specified at most once/],
      ['/api/facts/search?q=widget&includeHistory=yes', /includeHistory must be "true" or "false"/],
      ['/api/facts/search?q=widget&cursor=not-a-cursor', /cursor is malformed/],
      ['/api/sessions?state=bogus', /state must be one of active, interrupted, closed, open/],
      ['/api/sessions?state=open&state=closed', /state must be specified at most once/],
      ['/api/sessions?limit=0', /limit must be an integer 1-100/],
      ['/api/sessions?limit=101', /limit must be an integer 1-100/],
      ['/api/sessions?limit=abc', /limit must be an integer 1-100/],
      ['/api/sessions?limit=1&limit=2', /limit must be specified at most once/],
      ['/api/sessions?cursor=not-a-cursor', /cursor is malformed/],
      ['/api/sessions?taskId=', /taskId must be a non-empty string/],
      ['/api/session-log?limit=0', /limit must be an integer 1-100/],
      ['/api/session-log?limit=101', /limit must be an integer 1-100/],
      ['/api/session-log?limit=abc', /limit must be an integer 1-100/],
      ['/api/session-log?limit=1&limit=2', /limit must be specified at most once/],
      ['/api/session-log?cursor=not-a-cursor', /cursor is malformed/],
      ['/api/session-log?taskId=', /taskId must be a non-empty string/],
      ['/api/session-log?session=', /session must be a non-empty string/],
      ['/api/reviews?phase=bogus', /phase must be one of/],
      ['/api/reviews?phase=hunting&phase=fixing', /phase must be specified at most once/],
      ['/api/reviews?limit=0', /limit must be an integer 1-200/],
      ['/api/reviews?limit=201', /limit must be an integer 1-200/],
      ['/api/reviews?limit=abc', /limit must be an integer 1-200/],
      ['/api/reviews?limit=1&limit=2', /limit must be specified at most once/],
      ['/api/reviews?cursor=not-a-cursor', /cursor is malformed/],
      ['/api/reviews?taskId=', /taskId must be a non-empty string/],
    ]
    for (const [endpoint, pattern] of cases) {
      const response = await request(port(), endpoint, { headers: auth() })
      const error = expectError(response, 400, 'invalid-request')
      expect(error.message, endpoint).toMatch(pattern)
    }
    const malformedSession = await request(port(), '/api/sessions/bad%20id', { headers: auth() })
    const malformedError = expectError(malformedSession, 400, 'invalid-request')
    expect(malformedError.message).toMatch(/sessionId "bad id" must match/)
  })

  it('returns 404 for unknown fact, session and review records', async () => {
    const cases: [string, RegExp][] = [
      ['/api/facts/F999', /fact "F999" does not exist/],
      ['/api/sessions/s-missing', /session "s-missing" does not exist/],
      ['/api/reviews/CR999', /review "CR999" does not exist/],
    ]
    for (const [endpoint, pattern] of cases) {
      const response = await request(port(), endpoint, { headers: auth() })
      const error = expectError(response, 404, 'not-found')
      expect(error.message, endpoint).toMatch(pattern)
    }
  })

  it('rejects writes on viewer snapshots before and after doctor diagnostics', async () => {
    const fixture = await createPopulatedViewerFixture()
    try {
      const snapshot = openViewerSnapshot(fixture.dbPath)
      try {
        const before = snapshot.prepare('PRAGMA query_only').get() as { query_only: number }
        expect(before.query_only).toBe(1)
        expect(() => snapshot.exec("UPDATE tasks SET title = 'mutated' WHERE id = 'T1'")).toThrow(
          /readonly|read-only/i,
        )
        const report = projectDoctor(createHarnessStore(snapshot))
        expect(report.readOnly).toBe(true)
        expect(report.checks).toHaveLength(report.catalog.length)
        expect(report.checks.find((check) => check.id === 'fts-mismatch')?.status).toBe('ok')
        const after = snapshot.prepare('PRAGMA query_only').get() as { query_only: number }
        expect(after.query_only).toBe(1)
        expect(() => snapshot.exec("DELETE FROM facts WHERE ref = 'F1'")).toThrow(
          /readonly|read-only/i,
        )
      } finally {
        snapshot.close()
      }
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('viewer workflow API read-only proof', () => {
  it('leaves database bytes and sidecars unchanged across startup, every read, refresh and shutdown', async () => {
    const fixture = await createPopulatedViewerFixture()
    try {
      const beforeBytes = readFileSync(fixture.dbPath)
      const beforeDigest = fileDigest(fixture.dbPath)
      const beforeSidecars = sidecarState(fixture.dbPath)
      expect(beforeSidecars).toEqual({ wal: null, shm: null, walSize: null })
      expect(existsSync(`${fixture.dbPath}-wal`)).toBe(false)
      expect(existsSync(`${fixture.dbPath}-shm`)).toBe(false)
      const writeAttempts: { queryOnly: number; error: unknown }[] = []
      let opens = 0
      const handle = await createViewerServer({
        dbPath: fixture.dbPath,
        assetDir: fixture.assetDir,
        token: TOKEN,
        snapshotOpener: (dbPath: string, options?: ViewerSnapshotOptions): DatabaseSync => {
          const db = openViewerSnapshot(dbPath, options)
          opens += 1
          const queryOnly = db.prepare('PRAGMA query_only').get() as { query_only: number }
          const statements = [
            "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 'viewer-proof', 'should-not-write')",
            "UPDATE tasks SET title = 'mutated' WHERE id = 'T1'",
            "DELETE FROM facts WHERE ref = 'F1'",
          ]
          for (const statement of statements) {
            try {
              db.exec(statement)
              writeAttempts.push({ queryOnly: queryOnly.query_only, error: null })
            } catch (error) {
              writeAttempts.push({ queryOnly: queryOnly.query_only, error })
            }
          }
          return db
        },
      })
      const apiEndpoints = [
        '/api/health',
        '/api/overview',
        '/api/resume',
        '/api/tasks',
        '/api/tasks?status=todo&limit=2',
        '/api/tasks/T1',
        '/api/tasks/T1/context',
        '/api/tasks/T1/context?budget=600',
        '/api/handoff',
        '/api/plan',
        '/api/plan/export',
        '/api/plan/details',
        '/api/decisions',
        '/api/decisions?history=true&limit=2',
        '/api/decisions/D1',
        '/api/facts',
        '/api/facts?limit=2',
        '/api/facts?includeHistory=true',
        '/api/facts/search?q=widget',
        '/api/facts/search?q=F3&includeHistory=true',
        '/api/facts/F1',
        '/api/facts/F9',
        '/api/requirements',
        '/api/sessions',
        '/api/sessions?state=closed',
        '/api/sessions?limit=1',
        '/api/sessions/s-closed',
        '/api/session-log',
        '/api/session-log?taskId=T4&limit=1',
        '/api/reviews',
        '/api/reviews?phase=hunting',
        '/api/reviews?limit=1',
        '/api/reviews/CR1',
        '/api/doctor',
        '/api/search?q=widget',
      ]
      const staticPaths = ['/', '/assets/viewer-test.js']
      try {
        for (const pass of [1, 2]) {
          for (const endpoint of apiEndpoints) {
            const response = await request(handle.port, endpoint, { headers: auth() })
            expect(response.status, `${endpoint} (pass ${pass})`).toBe(200)
          }
          for (const staticPath of staticPaths) {
            const response = await request(handle.port, staticPath)
            expect(response.status, `${staticPath} (pass ${pass})`).toBe(200)
          }
        }
      } finally {
        await handle.close()
      }
      expect(opens).toBe(apiEndpoints.length * 2)
      expect(writeAttempts).toHaveLength(opens * 3)
      for (const attempt of writeAttempts) {
        expect(attempt.queryOnly).toBe(1)
        expect(attempt.error).toBeInstanceOf(Error)
        expect((attempt.error as Error).message).toMatch(/readonly|read-only/i)
      }
      expect(fileDigest(fixture.dbPath)).toBe(beforeDigest)
      expect(readFileSync(fixture.dbPath).equals(beforeBytes)).toBe(true)
      expect(sidecarState(fixture.dbPath)).toEqual(beforeSidecars)
      expect(existsSync(`${fixture.dbPath}-wal`)).toBe(false)
      expect(existsSync(`${fixture.dbPath}-shm`)).toBe(false)
      const checkpoints = openViewerSnapshot(fixture.dbPath)
      try {
        expect(() =>
          checkpoints.exec(
            "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 'after-shutdown', 'should-not-write')",
          ),
        ).toThrow(/readonly|read-only/i)
      } finally {
        checkpoints.close()
      }
      expect(fileDigest(fixture.dbPath)).toBe(beforeDigest)
      expect(sidecarState(fixture.dbPath)).toEqual(beforeSidecars)
    } finally {
      await fixture.cleanup()
    }
  })
})

describe('viewer WAL-aware read-only proof', () => {
  it('serves the full new endpoint surface and doctor on a live WAL without checkpointing or writes', async () => {
    const fixture = await createPopulatedViewerFixture()
    let writer: ReturnType<typeof openDatabase> | undefined
    try {
      writer = openDatabase(fixture.dbPath)
      const writerStore = createHarnessStore(writer)
      writerStore.tasks.update('T1', { title: 'WAL-visible task' })
      writerStore.facts.append({
        kind: 'note',
        title: 'WAL fact',
        body: 'WAL fact body mentions walprobe.',
      })
      expect(hasNonEmptyWal(fixture.dbPath)).toBe(true)
      const beforeMain = fileDigest(fixture.dbPath)
      const beforeWal = sidecarState(fixture.dbPath)
      expect(beforeWal.wal).not.toBeNull()
      expect(beforeWal.shm).not.toBeNull()
      expect(beforeWal.walSize).toBeGreaterThan(0)
      const writeAttempts: { queryOnly: number; error: unknown }[] = []
      const closeQueryOnly: number[] = []
      const handle = await createViewerServer({
        dbPath: fixture.dbPath,
        assetDir: fixture.assetDir,
        token: TOKEN,
        snapshotOpener: (dbPath: string, options?: ViewerSnapshotOptions): DatabaseSync => {
          const db = openViewerSnapshot(dbPath, options)
          const queryOnly = db.prepare('PRAGMA query_only').get() as { query_only: number }
          try {
            db.exec(
              "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 'wal-proof', 'should-not-write')",
            )
            writeAttempts.push({ queryOnly: queryOnly.query_only, error: null })
          } catch (error) {
            writeAttempts.push({ queryOnly: queryOnly.query_only, error })
          }
          return new Proxy(db, {
            get(target, property) {
              if (property === 'close') {
                return () => {
                  const state = target.prepare('PRAGMA query_only').get() as { query_only: number }
                  closeQueryOnly.push(state.query_only)
                  target.close()
                }
              }
              const value = Reflect.get(target, property, target)
              return typeof value === 'function' ? value.bind(target) : value
            },
          }) as DatabaseSync
        },
      })
      const endpoints = [
        '/api/facts?includeHistory=true',
        '/api/facts/search?q=walprobe',
        '/api/decisions?history=true&limit=2',
        '/api/sessions?limit=1',
        '/api/sessions/s-closed',
        '/api/session-log?limit=1',
        '/api/reviews?limit=1',
        '/api/reviews/CR1',
        '/api/requirements',
        '/api/tasks/T1',
        '/api/doctor',
      ]
      try {
        for (const pass of [1, 2]) {
          for (const endpoint of endpoints) {
            const response = await request(handle.port, endpoint, { headers: auth() })
            expect(response.status, `${endpoint} (pass ${pass})`).toBe(200)
          }
        }
        const task = jsonBody<{ task: { title: string } }>(
          await request(handle.port, '/api/tasks/T1', { headers: auth() }),
        )
        expect(task.task.title).toBe('WAL-visible task')
        const facts = jsonBody<FactsPage>(
          await request(handle.port, '/api/facts/search?q=walprobe', { headers: auth() }),
        )
        expect(facts.facts.map((fact) => fact.title)).toEqual(['WAL fact'])
        const doctor = jsonBody<DoctorPayload>(
          await request(handle.port, '/api/doctor', { headers: auth() }),
        )
        expect(doctor.readOnly).toBe(true)
        expect(doctor.checks.find((check) => check.id === 'fts-mismatch')?.status).toBe('ok')
      } finally {
        await handle.close()
      }
      expect(writeAttempts).toHaveLength(endpoints.length * 2 + 3)
      for (const attempt of writeAttempts) {
        expect(attempt.queryOnly).toBe(1)
        expect(attempt.error).toBeInstanceOf(Error)
        expect((attempt.error as Error).message).toMatch(/readonly|read-only/i)
      }
      expect(closeQueryOnly).toHaveLength(writeAttempts.length)
      expect(closeQueryOnly.every((state) => state === 1)).toBe(true)
      expect(hasNonEmptyWal(fixture.dbPath)).toBe(true)
      const afterWal = sidecarState(fixture.dbPath)
      expect(afterWal.walSize).toBe(beforeWal.walSize)
      expect(afterWal.wal).toBe(beforeWal.wal)
      expect(afterWal.shm).not.toBeNull()
      expect(fileDigest(fixture.dbPath)).toBe(beforeMain)
      const row = writer.prepare("SELECT title FROM facts WHERE title = 'WAL fact'").get() as {
        title: string
      }
      expect(row.title).toBe('WAL fact')
    } finally {
      if (writer !== undefined) writer.close()
      await fixture.cleanup()
    }
  })
})

describe('viewer doctor heal endpoint', () => {
  let fixture: ViewerFixture | undefined
  let handle: ViewerServerHandle | undefined

  beforeEach(async () => {
    fixture = await createPopulatedViewerFixture()
    const db = openDatabase(fixture.dbPath)
    try {
      db.exec("UPDATE task_claims SET expires_at = '2020-01-01T00:00:00.000Z' WHERE task_id = 'T3'")
      db.exec("INSERT INTO facts_fts (rowid, title, body) VALUES (999, 'ghost', 'ghost body')")
      db.exec('UPDATE task_allocator SET last_number = -1 WHERE id = 1')
    } finally {
      closeDatabase(db)
    }
    handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
    })
  })

  afterEach(async () => {
    await handle?.close()
    handle = undefined
    await fixture?.cleanup()
    fixture = undefined
  })

  function port(): number {
    if (handle === undefined) throw new Error('viewer server is not running')
    return handle.port
  }

  function check(report: DoctorPayload, id: string) {
    const found = report.checks.find((entry) => entry.id === id)
    if (found === undefined) throw new Error(`missing doctor check ${id}`)
    return found
  }

  it('requires auth, limits POST to the heal path and repairs auto-healable issues', async () => {
    const unauthorized = await request(port(), '/api/doctor/heal', { method: 'POST' })
    expectError(unauthorized, 401, 'unauthorized')

    const wrongMethod = await request(port(), '/api/doctor/heal', { headers: auth() })
    expect(wrongMethod.status).toBe(405)
    expect(wrongMethod.headers.allow).toBe('POST')
    expect(wrongMethod.json()).toMatchObject({ error: { code: 'method-not-allowed' } })

    const postHealth = await request(port(), '/api/health', {
      method: 'POST',
      headers: auth(),
    })
    expect(postHealth.status).toBe(405)
    expect(postHealth.headers.allow).toBe('GET, HEAD')

    const forbidden = await request(port(), '/api/doctor/heal', {
      method: 'POST',
      headers: { ...auth(), Host: 'evil.example' },
    })
    expect(forbidden.status).toBe(403)

    const before = jsonBody<DoctorPayload>(
      await request(port(), '/api/doctor', { headers: auth() }),
    )
    expect(check(before, 'expired-claims').status).toBe('warn')
    expect(check(before, 'fts-mismatch').status).toBe('error')
    expect(check(before, 'duplicate-identities').counts.allocatorBehind).toBe(1)

    const healed = jsonBody<HealPayload>(
      await request(port(), '/api/doctor/heal', { method: 'POST', headers: auth() }),
    )
    expect(healed.operation).toBe('project_heal')
    expect(healed.readOnly).toBe(false)
    expect(healed.healedCount).toBe(3)
    expect(healed.failedCount).toBe(0)
    expect(healed.healed.map((action) => [action.checkId, action.action, action.status])).toEqual([
      ['expired-claims', 'clear-expired-claims', 'healed'],
      ['fts-mismatch', 'rebuild-fts', 'healed'],
      ['duplicate-identities', 'advance-task-allocator', 'healed'],
    ])
    expect(check(healed.report, 'expired-claims').status).toBe('ok')
    expect(check(healed.report, 'fts-mismatch').status).toBe('ok')
    expect(check(healed.report, 'duplicate-identities').counts.allocatorBehind).toBe(0)

    const after = jsonBody<DoctorPayload>(await request(port(), '/api/doctor', { headers: auth() }))
    expect(after).toEqual(healed.report)

    const snapshot = openViewerSnapshot(fixture?.dbPath ?? '')
    try {
      const claim = snapshot
        .prepare("SELECT state, invalidated_reason AS reason FROM task_claims WHERE task_id = 'T3'")
        .get() as { state: string; reason: string | null }
      expect(claim.state).toBe('invalidated')
      expect(claim.reason).toContain('doctor heal')
      const allocator = snapshot
        .prepare('SELECT last_number AS value FROM task_allocator WHERE id = 1')
        .get() as { value: number }
      expect(allocator.value).toBe(7)
      const ghost = snapshot
        .prepare("SELECT rowid FROM facts_fts WHERE facts_fts MATCH 'ghost'")
        .all()
      expect(ghost).toEqual([])
      const counts = snapshot
        .prepare(
          'SELECT (SELECT COUNT(*) FROM facts) AS facts, (SELECT COUNT(*) FROM facts_fts_docsize) AS indexed',
        )
        .get() as { facts: number; indexed: number }
      expect(counts.indexed).toBe(counts.facts)
    } finally {
      snapshot.close()
    }

    const second = jsonBody<HealPayload>(
      await request(port(), '/api/doctor/heal', { method: 'POST', headers: auth() }),
    )
    expect(second.healed).toEqual([])
    expect(second.healedCount).toBe(0)
    expect(second.failedCount).toBe(0)
  })
})
