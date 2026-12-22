import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js'
import { resolveClock, resolveConfig, SERVER_NAME, SERVER_VERSION } from './config.js'
import { closeDatabase, openDatabase } from './db/database.js'
import { currentSchemaVersion } from './db/migrations.js'
import { buildHarnessServer } from './mcp/server.js'
import { getProjectIdentity } from './repositories/project.js'
import { createHarnessStore } from './store.js'

async function main(): Promise<void> {
  const config = resolveConfig(process.env, process.cwd())
  const db = openDatabase(config.databasePath)
  let closed = false
  const shutdown = (): void => {
    if (closed) return
    closed = true
    closeDatabase(db)
  }
  process.once('SIGINT', () => {
    shutdown()
    process.exit(0)
  })
  process.once('SIGTERM', () => {
    shutdown()
    process.exit(0)
  })
  const clock = resolveClock(process.env)
  const server = buildHarnessServer(
    createHarnessStore(db, {
      reviewGate: config.reviewGate,
      readinessGate: config.readinessGate,
      profile: config.profile,
      ...(clock === undefined ? {} : { clock }),
    }),
    { profile: config.profile },
  )
  try {
    await server.connect(new StdioServerTransport())
  } catch (error) {
    process.stderr.write(
      `fatal: failed to start ${SERVER_NAME}: ${error instanceof Error ? error.message : String(error)}\n`,
    )
    shutdown()
    process.exit(1)
  }
  const project = getProjectIdentity(db)
  process.stderr.write(
    `${SERVER_NAME} ready — project ${project.id} (${project.name}), profile=${config.profile}, schema v${currentSchemaVersion()}, review=${config.reviewGate}, readiness=${config.readinessGate}, server v${SERVER_VERSION}\n`,
  )
}

main().catch((error) => {
  process.stderr.write(
    `fatal: ${error instanceof Error ? (error.stack ?? error.message) : String(error)}\n`,
  )
  process.exit(1)
})
