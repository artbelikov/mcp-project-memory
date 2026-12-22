import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const directory = process.env.HARNESS_TEST_BARRIER_DIR
const processId = process.env.HARNESS_TEST_BARRIER_ID
const installed = globalThis.__mcpProjectMemoryStdioBarrierInstalled
if (directory && processId && installed !== true) {
  globalThis.__mcpProjectMemoryStdioBarrierInstalled = true
  const originalExec = DatabaseSync.prototype.exec
  const seenTokens = new Set()
  DatabaseSync.prototype.exec = function execWithBarrier(sql) {
    if (sql === 'BEGIN IMMEDIATE') {
      const tokenFile = path.join(directory, 'token')
      if (existsSync(tokenFile)) {
        const token = readFileSync(tokenFile, 'utf8').trim()
        if (token.length > 0 && !seenTokens.has(token)) {
          seenTokens.add(token)
          writeFileSync(path.join(directory, `${processId}.${token}.arrived`), String(process.pid))
          const releaseFile = path.join(directory, `release.${token}`)
          const waitView = new Int32Array(new SharedArrayBuffer(4))
          const deadline = Date.now() + 30_000
          while (!existsSync(releaseFile)) {
            if (Date.now() > deadline) {
              throw new Error(`stdio barrier timeout for ${processId}/${token}`)
            }
            Atomics.wait(waitView, 0, 0, 5)
          }
        }
      }
    }
    return originalExec.call(this, sql)
  }
}
