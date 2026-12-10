import { execFile } from 'node:child_process'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'scripts',
  'fetch-oracle-skill.mjs',
)

type RunResult = { code: number; stdout: string; stderr: string }

function run(args: string[]): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { encoding: 'utf8' },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
        resolve({ code, stdout, stderr })
      },
    )
  })
}

type Fixture = { url: string; server: Server; setBody: (value: string) => void }

async function serve(): Promise<Fixture> {
  let body = '# Oracles skill\nUse oracle testing.\n'
  const server = createServer((request, response) => {
    if (request.url === '/missing') {
      response.writeHead(404)
      response.end('not found')
      return
    }
    response.writeHead(200, { 'content-type': 'text/markdown' })
    response.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('test server has no TCP address')
  }
  return {
    url: `http://127.0.0.1:${address.port}/SKILL.md`,
    server,
    setBody: (value: string) => {
      body = value
    },
  }
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => (error === undefined ? resolve() : reject(error)))
  })
}

let active: Fixture | null = null

afterEach(async () => {
  if (active !== null) {
    await close(active.server)
    active = null
  }
})

describe('fetch-oracle-skill', () => {
  it('downloads the latest skill on every run and overwrites the previous copy', async () => {
    active = await serve()
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const first = await run(['--url', active.url, '--out', outDir])
      expect(first.code).toBe(0)
      expect(first.stdout).toContain('[OK]')
      expect(first.stdout).toContain('sha256')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toContain('Use oracle testing.')

      active.setBody('# Oracles skill\nUpdated behavior after the last run.\n')
      const second = await run(['--url', active.url, '--out', outDir])
      expect(second.code).toBe(0)
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toContain(
        'Updated behavior after the last run.',
      )
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('fails without writing when the download is not OK', async () => {
    active = await serve()
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const result = await run([
        '--url',
        active.url.replace('/SKILL.md', '/missing'),
        '--out',
        outDir,
      ])
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('HTTP 404')
      await expect(readFile(path.join(outDir, 'SKILL.md'), 'utf8')).rejects.toThrow()
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('rejects an empty body', async () => {
    active = await serve()
    active.setBody('   \n')
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const result = await run(['--url', active.url, '--out', outDir])
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('empty body')
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })
})
