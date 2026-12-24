import { request as httpRequest, type IncomingHttpHeaders } from 'node:http'
import { describe, expect, it } from 'vitest'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { createHarnessStore } from '../src/store.js'
import { hasNonEmptyWal } from '../src/viewer/database.js'
import { createViewerServer } from '../src/viewer/server.js'
import { createPopulatedViewerFixture } from './viewer-support.js'

const TOKEN = 'viewer-live-token'

type TestResponse = {
  status: number
  headers: IncomingHttpHeaders
  body: string
  json: <T = unknown>() => T
}

function request(port: number, requestPath: string): Promise<TestResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path: requestPath,
        method: 'GET',
        headers: { 'X-Viewer-Token': TOKEN },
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

describe('viewer live snapshots with an external writer', () => {
  it('sees commits from a second normal connection on the next request without restart', async () => {
    const fixture = await createPopulatedViewerFixture()
    const handle = await createViewerServer({
      dbPath: fixture.dbPath,
      assetDir: fixture.assetDir,
      token: TOKEN,
    })
    let writer: ReturnType<typeof openDatabase> | undefined
    try {
      const beforeTask = await request(handle.port, '/api/tasks/T1')
      expect(beforeTask.status).toBe(200)
      expect(beforeTask.json<{ task: { title: string } }>().task.title).toBe('First viewer task')
      const beforeHandoff = await request(handle.port, '/api/handoff')
      expect(beforeHandoff.status).toBe(200)
      expect(
        beforeHandoff
          .json<{ sections: { name: string; body: string }[] }>()
          .sections.find((section) => section.name === 'next-up')?.body,
      ).toBe('Continue the viewer API')

      writer = openDatabase(fixture.dbPath)
      const writerStore = createHarnessStore(writer)
      writerStore.tasks.update('T1', { title: 'Externally updated task' })
      writerStore.handoff.set('next-up', 'Externally updated handoff')
      writerStore.decisions.append({
        title: 'External decision',
        body: 'Committed by the second normal connection.',
        category: 'process',
      })
      expect(hasNonEmptyWal(fixture.dbPath)).toBe(true)

      const afterTask = await request(handle.port, '/api/tasks/T1')
      expect(afterTask.status).toBe(200)
      expect(afterTask.json<{ task: { title: string } }>().task.title).toBe(
        'Externally updated task',
      )
      const afterHandoff = await request(handle.port, '/api/handoff')
      expect(afterHandoff.status).toBe(200)
      expect(
        afterHandoff
          .json<{ sections: { name: string; body: string }[] }>()
          .sections.find((section) => section.name === 'next-up')?.body,
      ).toBe('Externally updated handoff')
      const afterDecision = await request(handle.port, '/api/decisions/D5')
      expect(afterDecision.status).toBe(200)
      expect(afterDecision.json<{ title: string; supersededBy: string[] }>()).toMatchObject({
        title: 'External decision',
        supersededBy: [],
      })
      expect(handle.port).toBeGreaterThan(0)
    } finally {
      if (writer !== undefined) closeDatabase(writer)
      await handle.close()
      await fixture.cleanup()
    }
  })
})
