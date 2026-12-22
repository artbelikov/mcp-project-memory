import { DatabaseSync } from 'node:sqlite'
import { parentPort, workerData } from 'node:worker_threads'
import { tsImport } from 'tsx/esm/api'

const database = await tsImport('../../src/db/database.ts', import.meta.url)
const tasks = await tsImport('../../src/repositories/tasks.ts', import.meta.url)
const transfer = await tsImport('../../src/repositories/transfer.ts', import.meta.url)
const sessions = await tsImport('../../src/repositories/sessions.ts', import.meta.url)
const applicationSessions = await tsImport('../../src/application/sessions.ts', import.meta.url)
const storeModule = await tsImport('../../src/store.ts', import.meta.url)
const { closeDatabase, openDatabase } = database
const { TasksRepository } = tasks
const { importHarness } = transfer
const { SessionsRepository } = sessions
const { closeSession } = applicationSessions
const { createHarnessStore } = storeModule
const data = workerData

if (parentPort === null) throw new Error('concurrency worker requires parentPort')
const port = parentPort

function post(message) {
  port.postMessage(message)
}

function waitGate(buffer) {
  if (buffer === undefined) return
  const view = new Int32Array(buffer)
  if (Atomics.load(view, 0) !== 0) return
  const status = Atomics.wait(view, 0, 0, 30_000)
  if (status === 'timed-out') throw new Error('timed out waiting for interleaving gate')
}

function serializeError(error) {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message,
      ...(typeof error.code === 'string' ? { code: error.code } : {}),
      ...(typeof error.errcode === 'number' ? { errcode: error.errcode } : {}),
    }
  }
  return { name: 'Error', message: String(error) }
}

function readApplied(db) {
  return db
    .prepare('SELECT id FROM schema_migrations ORDER BY id')
    .all()
    .map((row) => row.id)
}

function runOpen(action) {
  if (action.role === 'second') {
    const originalExec = DatabaseSync.prototype.exec
    DatabaseSync.prototype.exec = function (sql) {
      if (sql === 'BEGIN IMMEDIATE') post({ type: 'begin-attempt' })
      return originalExec.call(this, sql)
    }
  }
  const options = { ...action.options }
  if (action.role === 'first') {
    options.afterLock = () => {
      post({ type: 'locked' })
      waitGate(action.releaseGate)
    }
  }
  post({ type: 'ready' })
  waitGate(action.startGate)
  let result
  try {
    const db = openDatabase(action.dbPath, options)
    try {
      result = { type: 'result', ok: true, applied: readApplied(db) }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

function runSetDeps(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      const repository = new TasksRepository(db)
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const detail = repository.setDependencies(action.id, action.dependsOn)
      result = { type: 'result', ok: true, detail }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

function runCreateTask(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      const repository = new TasksRepository(db)
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const task = repository.create({
        title: action.title,
        ...(action.id === undefined ? {} : { id: action.id }),
      })
      result = { type: 'result', ok: true, task }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

function runImport(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const imported = importHarness(db, action.dump, 'replace', action.options ?? {})
      result = { type: 'result', ok: true, imported }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

function runSessionCheckpoint(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      const repository = new SessionsRepository(db, action.runtimeId ?? undefined)
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const checkpoint = repository.checkpoint(action.sessionId, { progress: action.progress })
      result = { type: 'result', ok: true, checkpoint }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

function runSessionClose(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      const store = createHarnessStore(db, {
        reviewGate: 'off',
        readinessGate: 'off',
        ...(action.runtimeId === undefined ? {} : { runtimeId: action.runtimeId }),
      })
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const closed = closeSession(store, action.args)
      result = { type: 'result', ok: true, closed }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

function runExitWithoutResult(action) {
  post({ type: 'ready' })
  waitGate(action.startGate)
  process.exit(0)
}

function workerClock(action) {
  if (action.clockBuffer === undefined) return undefined
  const view = new Float64Array(action.clockBuffer)
  return () => new Date(view[0])
}

function runClaim(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      const store = createHarnessStore(db, {
        reviewGate: 'off',
        readinessGate: 'off',
        ...(workerClock(action) === undefined ? {} : { clock: workerClock(action) }),
      })
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const claim = store.claims.claim({
        taskId: action.taskId,
        owner: action.owner,
        ttlMs: action.ttlMs,
      })
      if (action.exitWithoutResult === true) {
        process.exit(1)
      }
      result = { type: 'result', ok: true, claim }
      post(result)
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
    post(result)
  }
}

function runHandoffWrite(action) {
  let result
  let ready = false
  try {
    const db = openDatabase(action.dbPath)
    try {
      const originalExec = db.exec.bind(db)
      db.exec = (sql) => {
        const begin = sql === 'BEGIN IMMEDIATE'
        if (begin && action.role === 'second') post({ type: 'begin-attempt' })
        originalExec(sql)
        if (begin && action.role === 'first') {
          post({ type: 'locked' })
          waitGate(action.releaseGate)
        }
      }
      const store = createHarnessStore(db, {
        reviewGate: 'off',
        readinessGate: 'off',
        ...(workerClock(action) === undefined ? {} : { clock: workerClock(action) }),
      })
      post({ type: 'ready' })
      ready = true
      waitGate(action.startGate)
      const handoff =
        action.mode === 'append'
          ? store.handoff.append(action.name, action.value, action.options ?? {})
          : store.handoff.set(action.name, action.value, action.options ?? {})
      result = { type: 'result', ok: true, handoff }
    } finally {
      closeDatabase(db)
    }
  } catch (error) {
    if (!ready) post({ type: 'ready' })
    result = { type: 'result', ok: false, error: serializeError(error) }
  }
  post(result)
}

if (data.action === 'open') runOpen(data)
else if (data.action === 'exit-without-result') runExitWithoutResult(data)
else if (data.action === 'create-task') runCreateTask(data)
else if (data.action === 'import-harness') runImport(data)
else if (data.action === 'session-checkpoint') runSessionCheckpoint(data)
else if (data.action === 'session-close') runSessionClose(data)
else if (data.action === 'claim') runClaim(data)
else if (data.action === 'handoff-write') runHandoffWrite(data)
else runSetDeps(data)
