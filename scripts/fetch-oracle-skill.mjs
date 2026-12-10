import { createHash } from 'node:crypto'
import { mkdir, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'

const DEFAULT_URL =
  'https://raw.githubusercontent.com/TanStack/oracles/main/packages/oracles/skills/oracles-explore/SKILL.md'

const args = process.argv.slice(2)

function argument(name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

const url = argument('--url') ?? DEFAULT_URL
const outDir = argument('--out') ?? path.join(tmpdir(), 'mcp-project-memory', 'oracles')
const print = args.includes('--print')

if (
  url === undefined ||
  outDir === undefined ||
  !/^https?:\/\//.test(url) ||
  outDir.trim().length === 0
) {
  console.error('usage: node scripts/fetch-oracle-skill.mjs [--url <url>] [--out <dir>] [--print]')
  process.exit(2)
}

let response
try {
  response = await fetch(url, {
    redirect: 'follow',
    headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
  })
} catch (error) {
  console.error(
    `[FAIL] could not download ${url}: ${error instanceof Error ? error.message : error}`,
  )
  process.exit(1)
}

if (!response.ok) {
  console.error(`[FAIL] ${url} returned HTTP ${response.status}`)
  process.exit(1)
}

const text = await response.text()
if (text.trim().length === 0) {
  console.error(`[FAIL] ${url} returned an empty body`)
  process.exit(1)
}
if (!/oracle/i.test(text)) {
  console.error(`[FAIL] ${url} does not look like the Oracles skill (no "oracle" in the body)`)
  process.exit(1)
}

await mkdir(outDir, { recursive: true })
const destination = path.join(outDir, 'SKILL.md')
await writeFile(destination, text, 'utf8')

const digest = createHash('sha256').update(text).digest('hex')
console.log(`[OK] ${url}`)
console.log(`     -> ${destination} (${Buffer.byteLength(text, 'utf8')} bytes, sha256 ${digest})`)
console.log(`     fetched ${new Date().toISOString()} (fresh download, no cache)`)

if (print) {
  process.stdout.write(text)
  if (!text.endsWith('\n')) process.stdout.write('\n')
}
