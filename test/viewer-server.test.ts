import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import path from 'node:path'
import type { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { SERVER_VERSION } from '../src/config.js'
import { openDatabase } from '../src/db/database.js'
import { currentSchemaVersion } from '../src/db/migrations.js'
import { HarnessError } from '../src/errors.js'
import { hasNonEmptyWal } from '../src/viewer/database.js'
import {
  createViewerServer,
  mapViewerError,
  type ViewerServerHandle,
} from '../src/viewer/server.js'
import { decodeViewerAssetPath, readViewerAsset, resolveViewerAsset } from '../src/viewer/static.js'
import { createViewerFixture, sidecarState, type ViewerFixture } from './viewer-support.js'

const TOKEN = 'viewer-test-token'

let fixture: ViewerFixture | undefined
const handles: ViewerServerHandle[] = []

afterEach(async () => {
  for (const handle of handles.splice(0)) await handle.close()
  await fixture?.cleanup()
  fixture = undefined
})

type TestResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: string
  json: <T = unknown>() => T
}

function request(
  port: number,
  requestPath: string,
  options: { method?: string; headers?: Record<string, string> } = {},
): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: options.method ?? 'GET',
        headers: options.headers ?? {},
      },
      (res) => {
        const chunks: Buffer[] = []
        res.on('data', (chunk: Buffer) => chunks.push(chunk))
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8')
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body,
            json: <T>() => JSON.parse(body) as T,
          })
        })
      },
    )
    req.on('error', reject)
    req.end()
  })
}

function auth(token = TOKEN): Record<string, string> {
  return { 'X-Viewer-Token': token }
}

function expectViewerCsp(headers: IncomingHttpHeaders): void {
  const csp = headers['content-security-policy']
  expect(typeof csp).toBe('string')
  expect(csp).toContain("default-src 'self'")
  expect(csp).toContain("script-src 'self'")
  expect(csp).toContain("style-src 'self' 'unsafe-inline'")
  expect(csp).toContain("img-src 'self' data:")
  expect(csp).toContain("connect-src 'self'")
  expect(csp).toContain("frame-ancestors 'none'")
}

async function start(
  options: {
    port?: number
    token?: string
    assetDir?: string
    busyTimeoutMs?: number
    snapshotOpener?: (dbPath: string) => DatabaseSync
  } = {},
): Promise<ViewerServerHandle> {
  if (fixture === undefined) fixture = await createViewerFixture()
  const handle = await createViewerServer({
    dbPath: fixture.dbPath,
    assetDir: options.assetDir ?? fixture.assetDir,
    token: options.token ?? TOKEN,
    ...(options.port === undefined ? {} : { port: options.port }),
    ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
    ...(options.snapshotOpener === undefined ? {} : { snapshotOpener: options.snapshotOpener }),
  })
  handles.push(handle)
  return handle
}

describe('viewer server health endpoint', () => {
  it('serves project identity, applied schema version and readOnly on /api/health', async () => {
    const handle = await start()
    expect(handle.host).toBe('127.0.0.1')
    expect(handle.port).toBeGreaterThan(0)
    expect(handle.url).toBe(`http://127.0.0.1:${handle.port}/?t=${TOKEN}`)
    const address = handle.server.address()
    expect(typeof address).toBe('object')
    expect(address).toMatchObject({ address: '127.0.0.1', family: 'IPv4', port: handle.port })

    const response = await request(handle.port, '/api/health', { headers: auth() })
    expect(response.status).toBe(200)
    expect(response.headers['content-type']).toBe('application/json; charset=utf-8')
    expectViewerCsp(response.headers)
    expect(response.headers['x-content-type-options']).toBe('nosniff')
    expect(response.headers['x-frame-options']).toBe('DENY')
    expect(response.headers['referrer-policy']).toBe('no-referrer')
    expect(response.headers['access-control-allow-origin']).toBeUndefined()
    expect(response.headers['cache-control']).toBe('no-store')
    expect(response.json()).toEqual({
      ok: true,
      serverVersion: SERVER_VERSION,
      schemaVersion: currentSchemaVersion(),
      dbName: 'harness.db',
      project: { id: fixture?.project.id, name: fixture?.project.name },
      readOnly: true,
    })

    const queryToken = await request(handle.port, `/api/health?t=${TOKEN}`)
    expect(queryToken.status).toBe(200)

    const head = await request(handle.port, '/api/health', {
      method: 'HEAD',
      headers: auth(),
    })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers['content-type']).toBe('application/json; charset=utf-8')
  })

  it('requires the per-launch token for /api requests', async () => {
    const handle = await start()
    const missing = await request(handle.port, '/api/health')
    expect(missing.status).toBe(401)
    expect(missing.json()).toEqual({
      error: {
        code: 'unauthorized',
        message:
          'a valid viewer token is required for /api requests; open the URL printed by the viewer CLI',
      },
    })
    expectViewerCsp(missing.headers)
    expect(missing.headers['access-control-allow-origin']).toBeUndefined()

    const wrong = await request(handle.port, '/api/health', { headers: auth('wrong-token') })
    expect(wrong.status).toBe(401)
    expect(wrong.json()).toMatchObject({ error: { code: 'unauthorized' } })

    const wrongQuery = await request(handle.port, '/api/health?t=wrong')
    expect(wrongQuery.status).toBe(401)

    const unknownWithoutToken = await request(handle.port, '/api/nope')
    expect(unknownWithoutToken.status).toBe(401)

    const unknownWithToken = await request(handle.port, '/api/nope', { headers: auth() })
    expect(unknownWithToken.status).toBe(404)
    expect(unknownWithToken.json()).toEqual({
      error: {
        code: 'not-found',
        message: 'unknown viewer API endpoint: GET /api/nope',
      },
    })
    const unknownHead = await request(handle.port, '/api', {
      method: 'HEAD',
      headers: auth(),
    })
    expect(unknownHead.status).toBe(404)
    expect(unknownHead.body).toBe('')
    const healthSlash = await request(handle.port, '/api/health/', { headers: auth() })
    expect(healthSlash.status).toBe(404)
  })

  it('closes health snapshots and passes busyTimeout options to the opener', async () => {
    let closed = false
    let receivedOptions: unknown
    const handle = await start({
      busyTimeoutMs: 250,
      snapshotOpener: ((_dbPath: string, options?: unknown) => {
        receivedOptions = options
        return {
          prepare(sql: string) {
            if (sql.includes('project_meta')) {
              return {
                get: () => ({
                  project_id: '00000000-0000-4000-8000-000000000000',
                  name: 'fake-project',
                  created_at: '2026-01-01T00:00:00.000Z',
                }),
              }
            }
            return { get: () => ({ maxId: currentSchemaVersion() }) }
          },
          close: () => {
            closed = true
          },
        } as unknown as DatabaseSync
      }) as (dbPath: string) => DatabaseSync,
    })
    const response = await request(handle.port, '/api/health', { headers: auth() })
    expect(response.status).toBe(200)
    expect(receivedOptions).toEqual({ busyTimeoutMs: 250 })
    expect(closed).toBe(true)
    expect(response.json()).toMatchObject({
      project: { id: '00000000-0000-4000-8000-000000000000', name: 'fake-project' },
      schemaVersion: currentSchemaVersion(),
    })
  })
})

describe('viewer server request security', () => {
  it('rejects non-loopback Host headers with 403', async () => {
    const handle = await start()
    const bad = await request(handle.port, '/api/health', {
      headers: { ...auth(), Host: 'evil.example' },
    })
    expect(bad.status).toBe(403)
    expect(bad.json()).toMatchObject({ error: { code: 'forbidden' } })
    expectViewerCsp(bad.headers)
    expect(bad.headers['access-control-allow-origin']).toBeUndefined()

    const badStatic = await request(handle.port, '/', { headers: { Host: '127.0.0.1.evil' } })
    expect(badStatic.status).toBe(403)

    const localhost = await request(handle.port, '/api/health', {
      headers: { ...auth(), Host: `localhost:${handle.port}` },
    })
    expect(localhost.status).toBe(200)
    const ipv6 = await request(handle.port, '/api/health', {
      headers: { ...auth(), Host: `[::1]:${handle.port}` },
    })
    expect(ipv6.status).toBe(200)
  })

  it('allows GET and HEAD only, answering 405 with Allow for other methods', async () => {
    const handle = await start()
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS']) {
      const response = await request(handle.port, '/api/health', {
        method,
        headers: auth(),
      })
      expect(response.status).toBe(405)
      expect(response.headers.allow).toBe('GET, HEAD')
      expect(response.headers['access-control-allow-origin']).toBeUndefined()
      expect(response.json()).toMatchObject({ error: { code: 'method-not-allowed' } })
    }
    const staticPost = await request(handle.port, '/', { method: 'POST' })
    expect(staticPost.status).toBe(405)
    expect(staticPost.headers.allow).toBe('GET, HEAD')
  })

  it('maps HarnessError conflict and raw sqlite busy errors to 409 db-busy', async () => {
    const rawBusy = Object.assign(new Error('database is locked'), {
      code: 'ERR_SQLITE_ERROR',
      errcode: 5,
      errstr: 'database is locked',
    })
    const rawHandle = await start({
      snapshotOpener: (() => {
        throw rawBusy
      }) as (dbPath: string) => DatabaseSync,
    })
    const raw = await request(rawHandle.port, '/api/health', { headers: auth() })
    expect(raw.status).toBe(409)
    expectViewerCsp(raw.headers)
    expect(raw.headers['access-control-allow-origin']).toBeUndefined()
    expect(raw.json()).toMatchObject({ error: { code: 'db-busy' } })
    expect((raw.json() as { error: { message: string } }).error.message).toContain('SQLITE_BUSY')

    const conflictHandle = await start({
      snapshotOpener: (() => {
        throw new HarnessError('conflict', 'database is busy (SQLITE_BUSY)')
      }) as (dbPath: string) => DatabaseSync,
    })
    const conflict = await request(conflictHandle.port, '/api/health', { headers: auth() })
    expect(conflict.status).toBe(409)
    expect(conflict.json()).toEqual({
      error: { code: 'db-busy', message: 'database is busy (SQLITE_BUSY)' },
    })

    const notFoundHandle = await start({
      snapshotOpener: (() => {
        throw new HarnessError('not-found', 'viewer database path gone')
      }) as (dbPath: string) => DatabaseSync,
    })
    const notFound = await request(notFoundHandle.port, '/api/health', { headers: auth() })
    expect(notFound.status).toBe(404)
    expect(notFound.json()).toEqual({
      error: { code: 'not-found', message: 'viewer database path gone' },
    })

    const invalidHandle = await start({
      snapshotOpener: (() => {
        throw new HarnessError('invalid', 'bad viewer request')
      }) as (dbPath: string) => DatabaseSync,
    })
    const invalid = await request(invalidHandle.port, '/api/health', { headers: auth() })
    expect(invalid.status).toBe(400)
    expect(invalid.json()).toEqual({
      error: { code: 'invalid-request', message: 'bad viewer request' },
    })

    const failingHandle = await start({
      snapshotOpener: (() => {
        throw new Error('unexpected boom')
      }) as (dbPath: string) => DatabaseSync,
    })
    const failed = await request(failingHandle.port, '/api/health', { headers: auth() })
    expect(failed.status).toBe(500)
    expect(failed.json()).toEqual({
      error: { code: 'internal-error', message: 'unexpected boom' },
    })

    const stringHandle = await start({
      snapshotOpener: (() => {
        throw 'string failure'
      }) as unknown as (dbPath: string) => DatabaseSync,
    })
    const stringFailed = await request(stringHandle.port, '/api/health', { headers: auth() })
    expect(stringFailed.status).toBe(500)
    expect(stringFailed.json()).toEqual({
      error: { code: 'internal-error', message: 'string failure' },
    })
  })

  it('maps error classes directly through mapViewerError', () => {
    expect(mapViewerError(new HarnessError('review-required', 'blocked'))).toEqual({
      status: 500,
      code: 'internal-error',
      message: 'blocked',
    })
    expect(mapViewerError(new Error('SQLITE_BUSY'))).toEqual({
      status: 409,
      code: 'db-busy',
      message: expect.stringContaining('SQLITE_BUSY'),
    })
    expect(mapViewerError('plain')).toEqual({
      status: 500,
      code: 'internal-error',
      message: 'plain',
    })
  })
})

describe('viewer server static assets', () => {
  it('serves the SPA shell, built assets, root files and SPA fallback', async () => {
    const handle = await start()
    const index = await request(handle.port, '/')
    expect(index.status).toBe(200)
    expect(index.headers['content-type']).toBe('text/html; charset=utf-8')
    expect(index.headers['cache-control']).toBe('no-cache')
    expectViewerCsp(index.headers)
    expect(index.headers['access-control-allow-origin']).toBeUndefined()
    expect(index.body).toContain('viewer-fixture-spa')

    const script = await request(handle.port, '/assets/viewer-test.js')
    expect(script.status).toBe(200)
    expect(script.headers['content-type']).toBe('text/javascript; charset=utf-8')
    expect(script.headers['cache-control']).toBe('public, max-age=31536000, immutable')
    expect(script.body).toContain('viewer-fixture-asset')

    const style = await request(handle.port, '/assets/viewer-test.css')
    expect(style.status).toBe(200)
    expect(style.headers['content-type']).toBe('text/css; charset=utf-8')

    const noExtension = await request(handle.port, '/assets/noextension')
    expect(noExtension.status).toBe(200)
    expect(noExtension.headers['content-type']).toBe('application/octet-stream')

    const robots = await request(handle.port, '/robots.txt')
    expect(robots.status).toBe(200)
    expect(robots.headers['content-type']).toBe('text/plain; charset=utf-8')
    expect(robots.headers['cache-control']).toBe('no-cache')

    const spaRoute = await request(handle.port, '/tasks/T1')
    expect(spaRoute.status).toBe(200)
    expect(spaRoute.body).toContain('viewer-fixture-spa')

    const head = await request(handle.port, '/assets/viewer-test.js', { method: 'HEAD' })
    expect(head.status).toBe(200)
    expect(head.body).toBe('')
    expect(head.headers['content-type']).toBe('text/javascript; charset=utf-8')

    const missingAsset = await request(handle.port, '/assets/missing.js')
    expect(missingAsset.status).toBe(404)
    expect(missingAsset.json()).toEqual({
      error: { code: 'not-found', message: 'asset not found' },
    })
  })

  it('rejects plain and encoded traversal attempts with 404', async () => {
    const handle = await start()
    const variants = [
      '/assets/../data/harness.db',
      '/assets/../../data/harness.db',
      '/assets/%2e%2e/data/harness.db',
      '/assets/%2E%2E%2Fdata%2Fharness.db',
      '/..%2fdata%2fharness.db',
      '/assets/..%5cdata%5charness.db',
      '/assets/%2e%2e/%2e%2e/etc/passwd',
      '/%2e%2e/secret',
      '/assets/%00viewer-test.js',
      '/%E0%A4%A',
      '/assets/./viewer-test.js',
      '/assets/%2e/viewer-test.js',
    ]
    for (const variant of variants) {
      const response = await request(handle.port, variant)
      expect(response.status, variant).toBe(404)
      expect(response.json(), variant).toEqual({
        error: { code: 'not-found', message: 'asset not found' },
      })
    }
  })

  it('does not serve files through symlinks in the asset directory', async () => {
    fixture = await createViewerFixture()
    const handle = await start()
    const outside = path.join(fixture.root, 'outside-secret.txt')
    await writeFile(outside, 'outside-secret', 'utf8')
    const linkPath = path.join(fixture.assetDir, 'assets', 'leak.txt')
    let linked = true
    try {
      await symlink(outside, linkPath)
    } catch {
      linked = false
    }
    if (linked) {
      const leak = await request(handle.port, '/assets/leak.txt')
      expect(leak.status).toBe(404)
      expect(leak.body).not.toContain('outside-secret')
    }

    const outsideDir = path.join(fixture.root, 'outside-dir')
    await mkdir(outsideDir, { recursive: true })
    await writeFile(path.join(outsideDir, 'secret.txt'), 'outside-dir-secret', 'utf8')
    const dirLinkPath = path.join(fixture.assetDir, 'assets', 'linkdir')
    await symlink(outsideDir, dirLinkPath, process.platform === 'win32' ? 'junction' : 'dir')
    const dirLeak = await request(handle.port, '/assets/linkdir/secret.txt')
    expect(dirLeak.status).toBe(404)
    expect(dirLeak.body).not.toContain('outside-dir-secret')
  })

  it('reports actionable errors when the SPA index is missing', async () => {
    fixture = await createViewerFixture()
    const missingDir = path.join(fixture.root, 'no-assets')
    await expect(
      createViewerServer({ dbPath: fixture.dbPath, assetDir: missingDir, token: TOKEN }),
    ).rejects.toThrow(/viewer SPA assets are missing .*pnpm ui:build/)
    await expect(readViewerAsset(missingDir, '/')).resolves.toMatchObject({
      ok: false,
      status: 500,
      code: 'assets-missing',
    })
    await expect(resolveViewerAsset(missingDir, '/')).resolves.toMatchObject({
      kind: 'error',
      status: 500,
      code: 'assets-missing',
    })

    const handle = await start()
    await rm(path.join(fixture.assetDir, 'index.html'))
    const response = await request(handle.port, '/')
    expect(response.status).toBe(500)
    expect(response.json()).toMatchObject({ error: { code: 'assets-missing' } })
    expect((response.json() as { error: { message: string } }).error.message).toContain(
      'pnpm ui:build',
    )
    const asset = await request(handle.port, '/assets/viewer-test.js')
    expect(asset.status).toBe(200)
  })

  it('decodes asset paths safely in isolation', () => {
    expect(decodeViewerAssetPath('/assets/app.js')).toBe('/assets/app.js')
    expect(decodeViewerAssetPath('/')).toBe('/')
    expect(decodeViewerAssetPath('relative/path')).toBeNull()
    expect(decodeViewerAssetPath('/assets/\0')).toBeNull()
    expect(decodeViewerAssetPath('/assets/%00x')).toBeNull()
    expect(decodeViewerAssetPath('/assets/%2fetc')).toBeNull()
    expect(decodeViewerAssetPath('/assets/%5cetc')).toBeNull()
    expect(decodeViewerAssetPath('/assets/%E0%A4%A')).toBeNull()
    expect(decodeViewerAssetPath('/assets/%5C..%5Cetc')).toBeNull()
    expect(decodeViewerAssetPath('/assets/../etc')).toBeNull()
    expect(decodeViewerAssetPath('/assets/./etc')).toBeNull()
  })
})

describe('viewer server lifecycle', () => {
  it('validates the database during server startup', async () => {
    fixture = await createViewerFixture()
    const emptyPath = path.join(fixture.root, 'empty.db')
    await writeFile(emptyPath, '')
    await expect(
      createViewerServer({
        dbPath: emptyPath,
        assetDir: fixture.assetDir,
        token: TOKEN,
      }),
    ).rejects.toThrow(/is not a project-memory database: missing schema_migrations/)
    await expect(
      createViewerServer({
        dbPath: path.join(fixture.root, 'missing.db'),
        assetDir: fixture.assetDir,
        token: TOKEN,
      }),
    ).rejects.toThrow(/does not exist/)
  })

  it('validates port values and rejects an occupied port', async () => {
    fixture = await createViewerFixture()
    await expect(
      createViewerServer({
        dbPath: fixture.dbPath,
        assetDir: fixture.assetDir,
        token: TOKEN,
        port: 70000,
      }),
    ).rejects.toThrow(/viewer port must be an integer between 0 and 65535; got 70000/)
    await expect(
      createViewerServer({
        dbPath: fixture.dbPath,
        assetDir: fixture.assetDir,
        token: TOKEN,
        port: 1.5,
      }),
    ).rejects.toThrow(/viewer port must be an integer between 0 and 65535; got 1.5/)

    const first = await start()
    await expect(
      createViewerServer({
        dbPath: fixture.dbPath,
        assetDir: fixture.assetDir,
        token: TOKEN,
        port: first.port,
      }),
    ).rejects.toThrow(
      new RegExp(`viewer cannot listen on 127\\.0\\.0\\.1:${first.port}: port is already in use`),
    )
  })

  it('serves a live WAL without checkpointing on shutdown', async () => {
    fixture = await createViewerFixture()
    const writer = openDatabase(fixture.dbPath)
    try {
      writer.exec(
        "INSERT INTO session_log (date, session, outcome) VALUES ('2026-01-01', 'live-writer', 'uncheckpointed')",
      )
      expect(hasNonEmptyWal(fixture.dbPath)).toBe(true)
      const walBefore = sidecarState(fixture.dbPath)
      expect(walBefore.walSize).toBeGreaterThan(0)
      const handle = await start()
      const health = await request(handle.port, '/api/health', { headers: auth() })
      expect(health.status).toBe(200)
      const index = await request(handle.port, '/')
      expect(index.status).toBe(200)
      await handle.close()
      expect(hasNonEmptyWal(fixture.dbPath)).toBe(true)
      expect(sidecarState(fixture.dbPath).walSize).toBeGreaterThan(0)
      const row = writer.prepare('SELECT outcome FROM session_log').get() as { outcome: string }
      expect(row.outcome).toBe('uncheckpointed')
    } finally {
      writer.close()
    }
  })

  it('closes idempotently', async () => {
    const handle = await start()
    await handle.close()
    await handle.close()
    await expect(request(handle.port, '/')).rejects.toThrow()
  })
})
