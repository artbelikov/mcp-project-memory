import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js'
import type { CallToolResult, ReadResourceResult } from '@modelcontextprotocol/sdk/types.js'
import {
  type GateMode,
  type HarnessConfig,
  type ReviewGateMode,
  resolveConfig,
} from '../src/config.js'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { buildHarnessServer } from '../src/mcp/server.js'
import { applyProfileGates, type ProfileName } from '../src/profiles.js'
import { createHarnessStore, type HarnessStore } from '../src/store.js'

export type TracedQuery = {
  sql: string
  op: 'all' | 'get' | 'run'
  rows: number
}

export type TestHarness = {
  db: DatabaseSync
  store: HarnessStore
  client: Client
  call: (name: string, args?: Record<string, unknown>) => Promise<CallToolResult>
  ok: (name: string, args?: Record<string, unknown>) => Promise<unknown>
  okText: (name: string, args?: Record<string, unknown>) => Promise<string>
  err: (name: string, args?: Record<string, unknown>) => Promise<string>
  readResource: (uri: string) => Promise<ReadResourceResult>
  trace: TracedQuery[]
  dispose: () => Promise<void>
}

export type TestHarnessOptions = {
  profile?: ProfileName
  reviewGate?: ReviewGateMode
  readinessGate?: GateMode
  trace?: boolean
  clock?: () => Date
}

export async function createTestHarness(options: TestHarnessOptions = {}): Promise<TestHarness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-'))
  const profile = options.profile ?? 'all'
  const gates = applyProfileGates(profile, {
    reviewGate: options.reviewGate ?? 'off',
    readinessGate: options.readinessGate ?? 'off',
  })
  return buildTestHarness(
    {
      dataDir,
      databasePath: path.join(dataDir, 'harness.db'),
      profile,
      reviewGate: gates.reviewGate,
      readinessGate: gates.readinessGate,
    },
    options.trace === true,
    options.clock,
  )
}

export async function createProductionHarness(
  env: Record<string, string | undefined> = {},
): Promise<TestHarness> {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-'))
  return buildTestHarness(resolveConfig({ ...env, DATA_DIR: dataDir }, process.cwd()), false)
}

function instrumentDatabase(db: DatabaseSync, trace: TracedQuery[]): void {
  const original = db.prepare.bind(db)
  const wrapped = (sql: string) => {
    const statement = original(sql)
    const all = statement.all.bind(statement)
    const get = statement.get.bind(statement)
    const run = statement.run.bind(statement)
    const wrapAll = (...params: unknown[]) => {
      const rows = all(...(params as never[]))
      trace.push({ sql, op: 'all', rows: Array.isArray(rows) ? rows.length : 0 })
      return rows
    }
    const wrapGet = (...params: unknown[]) => {
      const row = get(...(params as never[]))
      trace.push({ sql, op: 'get', rows: row === undefined ? 0 : 1 })
      return row
    }
    const wrapRun = (...params: unknown[]) => {
      const result = run(...(params as never[]))
      trace.push({ sql, op: 'run', rows: 0 })
      return result
    }
    statement.all = wrapAll as typeof statement.all
    statement.get = wrapGet as typeof statement.get
    statement.run = wrapRun as typeof statement.run
    return statement
  }
  db.prepare = wrapped as typeof db.prepare
}

async function buildTestHarness(
  config: HarnessConfig,
  traceEnabled: boolean,
  clock?: () => Date,
): Promise<TestHarness> {
  const { dataDir } = config
  const db: DatabaseSync = openDatabase(config.databasePath)
  const trace: TracedQuery[] = []
  if (traceEnabled) instrumentDatabase(db, trace)
  const store = createHarnessStore(db, {
    reviewGate: config.reviewGate,
    readinessGate: config.readinessGate,
    profile: config.profile,
    ...(clock === undefined ? {} : { clock }),
  })
  const server = buildHarnessServer(store, { profile: config.profile })
  const client = new Client({ name: 'test-client', version: '0.0.0' })
  const [serverTransport, clientTransport] = InMemoryTransport.createLinkedPair()
  await server.connect(serverTransport)
  await client.connect(clientTransport)

  const call: TestHarness['call'] = (name, args = {}) =>
    client.callTool({ name, arguments: args }) as unknown as Promise<CallToolResult>

  let disposed = false
  return {
    db,
    store,
    client,
    trace,
    call,
    ok: async (name, args = {}) => {
      const result = await call(name, args)
      if (result.isError === true) throw new Error(`unexpected tool error: ${firstText(result)}`)
      return textJson(result)
    },
    okText: async (name, args = {}) => {
      const result = await call(name, args)
      if (result.isError === true) throw new Error(`unexpected tool error: ${firstText(result)}`)
      return firstText(result)
    },
    err: async (name, args = {}) => {
      const result = await call(name, args)
      if (result.isError !== true)
        throw new Error(`expected an error result, got: ${firstText(result)}`)
      return firstText(result)
    },
    readResource: async (uri) =>
      client.readResource({ uri }) as unknown as Promise<ReadResourceResult>,
    dispose: async () => {
      if (disposed) return
      try {
        await client.close()
      } finally {
        await server.close()
      }
      closeDatabase(db)
      await rm(dataDir, { recursive: true, force: true })
      disposed = true
    },
  }
}

export function firstText(result: CallToolResult): string {
  const block = result.content?.[0]
  if (block === undefined || block.type !== 'text') {
    throw new Error('tool returned no text content')
  }
  return block.text
}

export function textJson(result: CallToolResult): unknown {
  return JSON.parse(firstText(result))
}

export async function resourceText(harness: TestHarness, uri: string): Promise<unknown> {
  const result = await harness.readResource(uri)
  const block: { uri: string; text?: string } | undefined = result.contents.at(0)
  if (block === undefined || block.text === undefined) {
    throw new Error(`resource ${uri} returned no text`)
  }
  return JSON.parse(block.text)
}

export async function resourceMarkdown(harness: TestHarness, uri: string): Promise<string> {
  const result = await harness.readResource(uri)
  const block: { uri: string; text?: string } | undefined = result.contents.at(0)
  if (block === undefined || block.text === undefined) {
    throw new Error(`resource ${uri} returned no text`)
  }
  return block.text
}
