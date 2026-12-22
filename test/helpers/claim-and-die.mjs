import fs from 'node:fs'
import { tsImport } from 'tsx/esm/api'

const [dbPath, clockIso, owner, ttlRaw] = process.argv.slice(2)
if (dbPath === undefined || clockIso === undefined || owner === undefined) {
  throw new Error('usage: claim-and-die.mjs <dbPath> <clockIso> <owner> [ttlMs]')
}
const database = await tsImport('../../src/db/database.ts', import.meta.url)
const storeModule = await tsImport('../../src/store.ts', import.meta.url)
const clockMs = Date.parse(clockIso)
if (Number.isNaN(clockMs)) throw new Error('invalid clock timestamp')
const db = database.openDatabase(dbPath)
const store = storeModule.createHarnessStore(db, {
  reviewGate: 'off',
  readinessGate: 'off',
  clock: () => new Date(clockMs),
})
const claim = store.claims.claim({
  taskId: 'T0',
  owner,
  ttlMs: ttlRaw === undefined ? 1000 : Number(ttlRaw),
})
fs.writeSync(1, `${JSON.stringify(claim)}\n`)
process.kill(process.pid, 'SIGKILL')
