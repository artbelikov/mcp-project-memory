import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { getProjectIdentity, type ProjectIdentity } from '../src/repositories/project.js'

export type ViewerFixture = {
  root: string
  dataDir: string
  dbPath: string
  assetDir: string
  project: ProjectIdentity
  cleanup: () => Promise<void>
}

export const FIXTURE_INDEX_HTML = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Viewer Fixture</title>
  </head>
  <body>
    <div id="root">viewer-fixture-spa</div>
    <script type="module" src="/assets/viewer-test.js"></script>
  </body>
</html>
`

export const FIXTURE_ASSET_JS = "console.log('viewer-fixture-asset')\n"
export const FIXTURE_ASSET_CSS = 'body { color: #111; }\n'

export async function writeFixtureAssets(assetDir: string): Promise<void> {
  await mkdir(path.join(assetDir, 'assets'), { recursive: true })
  await writeFile(path.join(assetDir, 'index.html'), FIXTURE_INDEX_HTML, 'utf8')
  await writeFile(path.join(assetDir, 'robots.txt'), 'User-agent: *\n', 'utf8')
  await writeFile(path.join(assetDir, 'assets', 'viewer-test.js'), FIXTURE_ASSET_JS, 'utf8')
  await writeFile(path.join(assetDir, 'assets', 'viewer-test.css'), FIXTURE_ASSET_CSS, 'utf8')
  await writeFile(path.join(assetDir, 'assets', 'noextension'), 'asset-without-extension\n', 'utf8')
}

export async function createViewerFixture(
  options: { assets?: boolean } = {},
): Promise<ViewerFixture> {
  const root = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-viewer-'))
  const dataDir = path.join(root, 'data')
  const assetDir = path.join(root, 'assets')
  await mkdir(dataDir, { recursive: true })
  const dbPath = path.join(dataDir, 'harness.db')
  const db = openDatabase(dbPath)
  let project: ProjectIdentity
  try {
    project = getProjectIdentity(db)
  } finally {
    closeDatabase(db)
  }
  if (options.assets !== false) await writeFixtureAssets(assetDir)
  return {
    root,
    dataDir,
    dbPath,
    assetDir,
    project,
    cleanup: async () => {
      await rm(root, { recursive: true, force: true })
    },
  }
}

export function fileDigest(filePath: string): string | null {
  if (!existsSync(filePath)) return null
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

export function sidecarState(dbPath: string): {
  wal: string | null
  shm: string | null
  walSize: number | null
} {
  const walPath = `${dbPath}-wal`
  const shmPath = `${dbPath}-shm`
  const walExists = existsSync(walPath)
  return {
    wal: fileDigest(walPath),
    shm: fileDigest(shmPath),
    walSize: walExists ? readFileSync(walPath).byteLength : null,
  }
}
