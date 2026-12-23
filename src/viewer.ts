import { runViewerCli } from './viewer/cli.js'

runViewerCli().then(
  (code) => {
    process.exitCode = code
  },
  (error: unknown) => {
    process.stderr.write(`viewer: ${error instanceof Error ? error.message : String(error)}\n`)
    process.exitCode = 1
  },
)
