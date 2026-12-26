#!/usr/bin/env node
import { SERVER_VERSION } from './config.js'
import { InitError, mainHelpText, runInit } from './init.js'

async function main(): Promise<void> {
  const args = process.argv.slice(2)
  if (args.length === 0) {
    await import('./index.js')
    return
  }
  const [command, ...rest] = args
  if (command === 'init') {
    process.exitCode = runInit(rest, { cwd: process.cwd(), env: process.env })
    return
  }
  if (command === '--help' || command === '-h') {
    process.stdout.write(mainHelpText(SERVER_VERSION))
    return
  }
  if (command === 'help' && (rest[0] === undefined || rest[0] === 'init')) {
    if (rest[0] === 'init') {
      process.exitCode = runInit(['--help'], { cwd: process.cwd(), env: process.env })
      return
    }
    process.stdout.write(mainHelpText(SERVER_VERSION))
    return
  }
  if (command === '--version' || command === '-v') {
    process.stdout.write(`${SERVER_VERSION}\n`)
    return
  }
  const message = `[FAIL] unknown command: ${command}\n\n${mainHelpText(SERVER_VERSION)}`
  process.stderr.write(message)
  process.exitCode = 2
}

main().catch((error) => {
  const exitCode = error instanceof InitError ? error.exitCode : 1
  process.stderr.write(`[FAIL] ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = exitCode
})
