import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const scriptPath = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
  'scripts',
  'fetch-oracle-skill.mjs',
)

type RunResult = { code: number; stdout: string; stderr: string }

function run(args: string[], env: Record<string, string> = {}): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { encoding: 'utf8', env: { ...process.env, ...env } },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
        resolve({ code, stdout, stderr })
      },
    )
  })
}

function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

type Fixture = {
  url: string
  server: Server
  setBody: (value: string) => void
  setStatus: (value: number) => void
  close: () => Promise<void>
}

async function serve(): Promise<Fixture> {
  let body = '# Oracles skill\nUse oracle testing.\n'
  let status = 200
  const server = createServer((request, response) => {
    if (request.url === '/missing') {
      response.writeHead(404)
      response.end('not found')
      return
    }
    response.writeHead(status, { 'content-type': 'text/markdown' })
    response.end(body)
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address === null || typeof address === 'string') {
    throw new Error('test server has no TCP address')
  }
  let closed = false
  return {
    url: `http://127.0.0.1:${address.port}/SKILL.md`,
    server,
    setBody: (value: string) => {
      body = value
    },
    setStatus: (value: number) => {
      status = value
    },
    close: async () => {
      if (closed) return
      closed = true
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error === undefined ? resolve() : reject(error)))
      })
    },
  }
}

let active: Fixture | null = null

afterEach(async () => {
  if (active !== null) {
    await active.close()
    active = null
  }
})

describe('fetch-oracle-skill', () => {
  it('pins the upstream source/tag and known digest as defaults', async () => {
    const module = (await import(pathToFileURL(scriptPath).href)) as {
      ORACLE_SKILL_VERSION: string
      ORACLE_SKILL_URL: string
      ORACLE_SKILL_SHA256: string
    }
    expect(module.ORACLE_SKILL_VERSION).toBe('@tanstack/oracles@0.0.8')
    expect(module.ORACLE_SKILL_URL).toContain('@tanstack/oracles@0.0.8')
    expect(module.ORACLE_SKILL_URL).not.toContain('/main/')
    expect(module.ORACLE_SKILL_SHA256).toMatch(/^[0-9a-f]{64}$/)
  })

  it('verifies the known digest, records provenance and reuses a valid cache offline', async () => {
    active = await serve()
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const body = '# Oracles skill\nUse oracle testing.\n'
      const args = [
        '--url',
        active.url,
        '--tag',
        '@tanstack/oracles@0.0.8',
        '--sha256',
        sha256(body),
        '--out',
        outDir,
      ]
      const first = await run(args)
      expect(first.code).toBe(0)
      expect(first.stdout).toContain('[OK]')
      expect(first.stdout).toContain('@tanstack/oracles@0.0.8')
      expect(first.stdout).toContain('sha256')
      expect(first.stdout).toContain('provenance')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toBe(body)
      const provenance = JSON.parse(
        await readFile(path.join(outDir, 'provenance.json'), 'utf8'),
      ) as {
        version: string
        tag: string
        url: string
        sha256: string
        bytes: number
        fetchedAt: string
      }
      expect(provenance).toMatchObject({
        version: '@tanstack/oracles@0.0.8',
        tag: '@tanstack/oracles@0.0.8',
        url: active.url,
        sha256: sha256(body),
        bytes: Buffer.byteLength(body, 'utf8'),
      })
      expect(Number.isNaN(Date.parse(provenance.fetchedAt))).toBe(false)

      await active.close()
      active = null
      const cached = await run(args)
      expect(cached.code).toBe(0)
      expect(cached.stdout).toContain('from cache')
      expect(cached.stdout).toContain('offline-capable')
      expect(cached.stdout).toContain('provenance')
      expect(cached.stdout).toContain(provenance.fetchedAt)
      expect(cached.stdout).not.toContain('fetched from')
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('refreshes explicitly and never replaces a last good copy with a bad or mismatched download', async () => {
    active = await serve()
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const firstBody = '# Oracles skill\nUse oracle testing.\n'
      const firstArgs = [
        '--url',
        active.url,
        '--tag',
        '@tanstack/oracles@0.0.8',
        '--sha256',
        sha256(firstBody),
        '--out',
        outDir,
      ]
      expect((await run(firstArgs)).code).toBe(0)
      const originalProvenance = await readFile(path.join(outDir, 'provenance.json'), 'utf8')

      active.setBody('   \n')
      const emptyRefresh = await run([...firstArgs, '--refresh'])
      expect(emptyRefresh.code).not.toBe(0)
      expect(emptyRefresh.stderr).toContain('empty body')
      expect(emptyRefresh.stderr).toContain('existing cached copy preserved')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toBe(firstBody)
      expect(await readFile(path.join(outDir, 'provenance.json'), 'utf8')).toBe(originalProvenance)

      const secondBody = '# Oracles skill\nChanged body that does not match the pinned digest.\n'
      active.setBody(secondBody)
      const mismatchRefresh = await run([...firstArgs, '--refresh'])
      expect(mismatchRefresh.code).not.toBe(0)
      expect(mismatchRefresh.stderr).toContain('digest mismatch')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toBe(firstBody)

      active.setStatus(500)
      const httpFailure = await run([...firstArgs, '--refresh'])
      expect(httpFailure.code).not.toBe(0)
      expect(httpFailure.stderr).toContain('HTTP 500')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toBe(firstBody)
      expect((await readdir(outDir)).sort()).toEqual(['SKILL.md', 'provenance.json'])

      active.setStatus(200)
      active.setBody('# Oracles skill\nUpdated behavior after explicit refresh.\n')
      const thirdBody = '# Oracles skill\nUpdated behavior after explicit refresh.\n'
      const refreshed = await run([
        '--url',
        active.url,
        '--tag',
        '@tanstack/oracles@0.0.8',
        '--sha256',
        sha256(thirdBody),
        '--out',
        outDir,
        '--refresh',
      ])
      expect(refreshed.code).toBe(0)
      expect(refreshed.stdout).toContain('fetched from')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toBe(thirdBody)
      const updatedProvenance = JSON.parse(
        await readFile(path.join(outDir, 'provenance.json'), 'utf8'),
      ) as { sha256: string }
      expect(updatedProvenance.sha256).toBe(sha256(thirdBody))
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('commits the cache as a pair and rolls back both files when the second rename fails', async () => {
    active = await serve()
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const firstBody = '# Oracles skill\nUse oracle testing.\n'
      const firstArgs = [
        '--url',
        active.url,
        '--tag',
        '@tanstack/oracles@0.0.8',
        '--sha256',
        sha256(firstBody),
        '--out',
        outDir,
      ]
      expect((await run(firstArgs)).code).toBe(0)
      const originalSkill = await readFile(path.join(outDir, 'SKILL.md'), 'utf8')
      const originalProvenance = await readFile(path.join(outDir, 'provenance.json'), 'utf8')

      const nextBody = '# Oracles skill\nNext behavior that must not be half committed.\n'
      active.setBody(nextBody)
      const failedCommit = await run(
        [
          '--url',
          active.url,
          '--tag',
          '@tanstack/oracles@0.0.8',
          '--sha256',
          sha256(nextBody),
          '--out',
          outDir,
          '--refresh',
        ],
        { ORACLE_SKILL_TEST_FAIL_RENAME: 'provenance' },
      )
      expect(failedCommit.code).not.toBe(0)
      expect(failedCommit.stderr).toContain('injected rename failure for provenance')
      expect(failedCommit.stderr).toContain('previous cached pair restored')
      expect(failedCommit.stderr).toContain('no mixed pair left')
      expect(await readFile(path.join(outDir, 'SKILL.md'), 'utf8')).toBe(originalSkill)
      expect(await readFile(path.join(outDir, 'provenance.json'), 'utf8')).toBe(originalProvenance)
      expect((await readdir(outDir)).sort()).toEqual(['SKILL.md', 'provenance.json'])

      await active.close()
      active = null
      const offlineCached = await run([...firstArgs, '--offline', '--print'])
      expect(offlineCached.code).toBe(0)
      expect(offlineCached.stdout).toContain('from cache')
      expect(offlineCached.stdout).toContain('offline-capable')
      expect(offlineCached.stdout).toContain('Use oracle testing.')
      expect(offlineCached.stdout).not.toContain('Next behavior that must not be half committed')
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('fails without writing when the download is not OK or returns an empty/non-oracle body', async () => {
    active = await serve()
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const missing = await run([
        '--url',
        active.url.replace('/SKILL.md', '/missing'),
        '--out',
        outDir,
      ])
      expect(missing.code).not.toBe(0)
      expect(missing.stderr).toContain('HTTP 404')
      await expect(readFile(path.join(outDir, 'SKILL.md'), 'utf8')).rejects.toThrow()

      active.setBody('   \n')
      const empty = await run(['--url', active.url, '--out', outDir])
      expect(empty.code).not.toBe(0)
      expect(empty.stderr).toContain('empty body')
      await expect(readFile(path.join(outDir, 'SKILL.md'), 'utf8')).rejects.toThrow()

      active.setBody('# Not the skill\nno matching word here\n')
      const wrong = await run(['--url', active.url, '--out', outDir, '--sha256', sha256('other')])
      expect(wrong.code).not.toBe(0)
      expect(wrong.stderr).toContain('does not look like the Oracles skill')
      await expect(readFile(path.join(outDir, 'SKILL.md'), 'utf8')).rejects.toThrow()
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })

  it('reports unavailable guidance clearly when offline without a valid cache', async () => {
    const outDir = await mkdtemp(path.join(tmpdir(), 'oracle-skill-'))
    try {
      const result = await run(['--out', outDir, '--offline'])
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('[UNAVAILABLE]')
      expect(result.stderr).toContain('oracle skill')
      expect(result.stderr).toContain('no valid cached copy')
      expect(await readdir(outDir)).toEqual([])

      await writeFile(path.join(outDir, 'SKILL.md'), '# Oracles skill\ncorrupt cache\n', 'utf8')
      const corrupted = await run(['--out', outDir, '--offline'])
      expect(corrupted.code).not.toBe(0)
      expect(corrupted.stderr).toContain('[UNAVAILABLE]')
    } finally {
      await rm(outDir, { recursive: true, force: true })
    }
  })
})
