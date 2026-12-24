import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { closeDatabase, openDatabase } from '../src/db/database.js'
import { getProjectIdentity, type ProjectIdentity } from '../src/repositories/project.js'
import { createHarnessStore } from '../src/store.js'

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

type FixturePaths = {
  root: string
  dataDir: string
  dbPath: string
  assetDir: string
}

async function prepareFixturePaths(options: { assets?: boolean }): Promise<FixturePaths> {
  const root = await mkdtemp(path.join(tmpdir(), 'mcp-project-memory-viewer-'))
  const dataDir = path.join(root, 'data')
  const assetDir = path.join(root, 'assets')
  await mkdir(dataDir, { recursive: true })
  const dbPath = path.join(dataDir, 'harness.db')
  if (options.assets !== false) await writeFixtureAssets(assetDir)
  return { root, dataDir, dbPath, assetDir }
}

function fixtureResult(paths: FixturePaths, project: ProjectIdentity): ViewerFixture {
  return {
    ...paths,
    project,
    cleanup: async () => {
      await rm(paths.root, { recursive: true, force: true })
    },
  }
}

export async function createViewerFixture(
  options: { assets?: boolean } = {},
): Promise<ViewerFixture> {
  const paths = await prepareFixturePaths(options)
  const db = openDatabase(paths.dbPath)
  let project: ProjectIdentity
  try {
    project = getProjectIdentity(db)
  } finally {
    closeDatabase(db)
  }
  return fixtureResult(paths, project)
}

function populateFixtureStore(db: ReturnType<typeof openDatabase>): void {
  const fixtureNow = new Date()
  const store = createHarnessStore(db, {
    reviewGate: 'off',
    readinessGate: 'off',
    clock: () => new Date(fixtureNow),
  })
  store.requirements.set({ ref: 'R1', text: 'The viewer exposes workflow data read-only' })
  store.requirements.set({ ref: 'R2', text: 'The viewer keeps pagination bounded' })
  store.tasks.create({
    id: 'T1',
    title: 'First viewer task',
    spec: 'First task spec mentions widget.',
    status: 'todo',
  })
  store.tasks.create({
    id: 'T2',
    title: 'Second viewer task',
    spec: 'Second task spec mentions widget.',
    status: 'todo',
  })
  store.tasks.create({
    id: 'T3',
    title: 'Third viewer task',
    spec: 'Third task spec.',
    status: 'todo',
  })
  store.tasks.create({
    id: 'T4',
    title: 'Fourth viewer task',
    spec: 'Fourth task spec touches src/viewer/routes.ts.',
    status: 'in-progress',
  })
  store.tasks.create({
    id: 'T5',
    title: 'Blocked viewer task',
    spec: 'Blocked task spec.',
    status: 'blocked',
    blockedReason: 'waiting on upstream',
  })
  store.tasks.create({
    id: 'T6',
    title: 'Archived viewer task',
    spec: 'Archived task spec.',
    status: 'todo',
  })
  store.tasks.create({
    id: 'T7',
    title: 'Second review task',
    spec: 'Second review task spec.',
    status: 'in-progress',
  })
  store.tasks.setDependencies('T2', ['T1'])
  store.tasks.setDependencies('T4', ['T2'])
  store.criteria.set('T1', [
    { ref: 'AC1', text: 'Task list returns bounded pages' },
    { ref: 'AC2', text: 'Cursor follows without gaps' },
  ])
  store.criteria.set('T4', [{ ref: 'AC1', text: 'Review fixture criterion for task four' }])
  store.readiness.record({
    taskId: 'T1',
    goal: 'Expose the viewer workflow endpoints',
    criteria: ['AC1', 'AC2'],
    serves: ['R1'],
    outOfScope: ['SPA pages'],
    commands: ['pnpm test'],
  })
  store.claims.claim({ taskId: 'T3', owner: 'fixture-owner' })
  store.plan.put({
    id: 'overview',
    title: 'Overview',
    content: 'Plan overview mentions widget.',
  })
  store.plan.put({
    id: 'details',
    title: 'Details',
    content: 'Plan details describe widget endpoints.',
  })
  store.handoff.set('next-up', 'Continue the viewer API')
  store.handoff.set('last-completed', 'T44 viewer shell')
  store.handoff.set('task-note', 'Task scoped section', { taskId: 'T1' })
  const firstDecision = store.decisions.append({
    title: 'Initial snapshot rule',
    body: 'Use read-only snapshots for viewer reads.',
    category: 'architecture',
    taskId: 'T1',
  })
  const secondDecision = store.decisions.append({
    title: 'Refined snapshot rule',
    body: 'Open a fresh snapshot per viewer request.',
    category: 'architecture',
    supersedes: firstDecision.ref,
  })
  store.decisions.append({
    title: 'Final widget rule',
    body: 'Final decision uses widget endpoints for task search.',
    category: 'api-facts',
    supersedes: secondDecision.ref,
  })
  store.decisions.append({
    title: 'Widget rollout decision',
    body: 'Widget endpoints are rolled out for current readers.',
    category: 'api-facts',
    supersedes: firstDecision.ref,
  })
  const widgetFact = store.facts.append({
    kind: 'insight',
    title: 'Widget fact',
    body: 'Widget fact details support global search.',
    origin: 'user',
    taskId: 'T1',
  })
  store.facts.append({
    kind: 'note',
    title: 'Widget rollout fact',
    body: 'Another widget fact bounds search results.',
  })
  const retiredFact = store.facts.append({
    kind: 'note',
    title: 'Retired fact',
    body: 'Retired knowledge entry.',
    taskId: 'T1',
  })
  const replacementFact = store.facts.append({
    kind: 'insight',
    title: 'Replacement fact',
    body: 'Replacement knowledge entry.',
    supersedes: retiredFact.fact.ref,
    taskId: 'T1',
  })
  store.facts.append({
    kind: 'note',
    title: 'Expired fact',
    body: 'Expired knowledge entry.',
    validFrom: '2020-01-01',
    validTo: '2020-12-31',
  })
  store.facts.append({
    kind: 'note',
    title: 'Future fact',
    body: 'Future knowledge entry.',
    validFrom: '2999-01-01',
  })
  store.facts.append({
    kind: 'api-fact',
    title: 'Prod cache ttl sixty',
    body: 'Prod cache lifetime is sixty seconds.',
    subject: 'Cache',
    attribute: 'ttl',
    value: '60s',
    environment: 'prod',
  })
  store.facts.append({
    kind: 'api-fact',
    title: 'Prod cache ttl hundred',
    body: 'Prod cache lifetime is one hundred seconds.',
    subject: 'Cache',
    attribute: 'ttl',
    value: '100s',
    environment: 'prod',
  })
  const disputedFact = store.facts.append({
    kind: 'gotcha',
    title: 'Disputed fact',
    body: 'Disputed knowledge entry.',
  })
  store.facts.dispute(disputedFact.fact.ref, 'Dispute fixture note')
  store.facts.qualify(replacementFact.fact.ref, 'Qualified fixture note')
  store.facts.confirm(widgetFact.fact.ref, 'Confirmed during fixture setup')
  store.graph.link(`fact:${widgetFact.fact.ref}`, 'about', 'entity:viewer-fixture')
  store.sessions.start({
    id: 's-fixture',
    name: 'fixture-session',
    taskId: 'T4',
    branch: 'main',
    workspace: 'repo',
  })
  store.sessions.start({
    id: 's-closed',
    name: 'closed-session',
    taskId: 'T2',
    branch: 'main',
    workspace: 'repo',
  })
  store.sessions.checkpoint('s-closed', {
    progress: 'Closed fixture progress',
    head: 'abc123',
    metadata: { versions: { node: '22' }, capabilities: ['viewer'] },
  })
  store.sessions.insertRefs('s-closed', ['CR1'], store.sessions.nowIso())
  store.sessions.markClosed('s-closed', 'Closed fixture outcome', store.sessions.nowIso())
  store.sessions.start({
    id: 's-open',
    name: 'open-session',
    taskId: 'T1',
    workspace: 'repo',
  })
  store.sessionLog.append({
    session: 'fixture-session',
    outcome: 'Loaded fixture data',
    taskId: 'T4',
    sessionId: 's-fixture',
  })
  store.sessionLog.append({
    session: 'closed-session',
    outcome: 'Closed fixture entry',
    taskId: 'T2',
    sessionId: 's-closed',
  })
  store.sessionLog.append({
    session: 'fixture-session',
    outcome: 'Second fixture entry',
    taskId: 'T4',
    sessionId: 's-fixture',
  })
  const firstReview = store.reviews.start({
    taskId: 'T4',
    reviewer: 'fixture-reviewer',
    freshContext: true,
  })
  const recorded = store.reviews.recordFindings(firstReview.ref, [
    {
      lens: 'correctness',
      title: 'Fixture candidate finding',
      file: 'src/viewer/routes.ts',
      line: 42,
      claim: 'Fixture finding claim.',
      failureMode: 'Fixture failure mode.',
      evidence: 'Fixture evidence line.',
      severityHint: 'minor',
    },
  ])
  const findingId = recorded.recorded[0]?.id
  if (findingId === undefined) throw new Error('fixture review finding was not recorded')
  store.reviews.refute(firstReview.ref, [
    {
      findingId,
      refuter: 'skeptic-fixture',
      verdict: 'confirmed',
      reasoning: 'Fixture reasoning confirms the candidate.',
      killStrategy: 'none',
      evidence: 'Fixture refutation evidence.',
    },
  ])
  store.reviews.resolve(firstReview.ref, [
    {
      findingId,
      status: 'fixed',
      reason: 'Fixture fix applied.',
      evidence: 'src/viewer/routes.ts:42 fixed',
    },
  ])
  store.reviews.recordChecks(firstReview.ref, [
    { name: 'fixture-check', command: 'pnpm test', exitCode: 0 },
  ])
  store.reviews.recordCoverage(firstReview.ref, [
    {
      lens: 'correctness',
      filesExamined: 'src/viewer/routes.ts',
      result: 'findings',
      evidence: 'Fixture coverage read the routes file.',
    },
  ])
  store.reviews.recordCriteria(firstReview.ref, [
    { criterionRef: 'AC1', status: 'verified', evidence: 'Fixture criterion verified.' },
  ])
  store.reviews.start({
    taskId: 'T7',
    reviewer: 'second-reviewer',
    freshContext: true,
  })
  store.tasks.archive('T6', true)
}

export async function createPopulatedViewerFixture(
  options: { assets?: boolean } = {},
): Promise<ViewerFixture> {
  const paths = await prepareFixturePaths(options)
  const db = openDatabase(paths.dbPath)
  let project: ProjectIdentity
  try {
    populateFixtureStore(db)
    project = getProjectIdentity(db)
  } finally {
    closeDatabase(db)
  }
  return fixtureResult(paths, project)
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
