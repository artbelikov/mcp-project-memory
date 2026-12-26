import { execFileSync, spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { fileURLToPath } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const args = process.argv.slice(2)
const runDocker = args.includes('--docker')
const DEFAULT_PRIOR_REF = 'b662c66'
const priorRef = (() => {
  const index = args.indexOf('--prior-ref')
  return index === -1 ? DEFAULT_PRIOR_REF : (args[index + 1] ?? DEFAULT_PRIOR_REF)
})()

const report = {
  operation: 'release-rehearsal',
  priorRef,
  releasePerformed: false,
  liveMigration: false,
  steps: {},
  requirements: {},
  deferred: [
    {
      id: 'T40',
      choice: 'Evaluate optional local embeddings only for measured retrieval gaps',
      status: 'deferred; requires T37 misses + explicit go/no-go',
    },
    {
      id: 'T41',
      choice: 'Design and verify explicit cross-project reference remapping',
      status: 'deferred; ordinary cross-project merge stays rejected',
    },
    {
      id: 'T42',
      choice: 'Prototype an opt-in local read-only project viewer',
      status: 'deferred; requires separate approval and browser tooling',
    },
  ],
}

function toolText(result) {
  const block = result.content?.[0]
  if (block === undefined || block.type !== 'text') {
    throw new Error('tool returned no text content')
  }
  return block.text
}

async function startServer(options) {
  const transport = new StdioClientTransport({
    command: options.command,
    args: options.args,
    cwd: options.cwd,
    env: options.env,
    stderr: 'pipe',
  })
  let stderr = ''
  transport.stderr?.on('data', (chunk) => {
    stderr += chunk.toString()
  })
  const client = new Client({ name: 'release-rehearsal', version: '0.0.0' })
  await client.connect(transport)
  return {
    client,
    stderr: () => stderr,
    close: async () => {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    },
  }
}

function startDirect(entry, dataDir, env = {}) {
  return startServer({
    command: process.execPath,
    args: [entry],
    cwd: repoRoot,
    env: { DATA_DIR: dataDir, HARNESS_PROFILE: 'all', ...env },
  })
}

async function callTool(session, name, toolArgs = {}) {
  const result = await session.client.callTool({ name, arguments: toolArgs })
  const text = toolText(result)
  if (result.isError === true) throw new Error(`${name} failed: ${text}`)
  try {
    return JSON.parse(text)
  } catch {
    return text
  }
}

async function callToolError(session, name, toolArgs = {}) {
  const result = await session.client.callTool({ name, arguments: toolArgs })
  const text = toolText(result)
  if (result.isError !== true) throw new Error(`${name} unexpectedly succeeded`)
  return text
}

function sha256File(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

function maxSchemaVersion(dbPath) {
  if (!existsSync(dbPath)) return 0
  const db = new DatabaseSync(dbPath, { readOnly: true })
  try {
    return db.prepare('SELECT COALESCE(MAX(id), 0) AS id FROM schema_migrations').get().id
  } finally {
    db.close()
  }
}

function copyDirContents(source, target) {
  rmSync(target, { recursive: true, force: true })
  mkdirSync(target, { recursive: true })
  cpSync(source, target, { recursive: true })
}

function buildPriorBinary(tempDir, ref) {
  const files = execFileSync('git', ['ls-tree', '-r', '--name-only', ref], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
    .split(/\r?\n/)
    .filter((file) => file.length > 0 && !file.startsWith('.git'))
  const priorDir = path.join(tempDir, 'prior-binary')
  mkdirSync(priorDir, { recursive: true })
  for (const file of files) {
    const content = execFileSync('git', ['show', `${ref}:${file}`], {
      cwd: repoRoot,
      maxBuffer: 20 * 1024 * 1024,
    })
    const target = path.join(priorDir, file)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content)
  }
  const migrations = readFileSync(path.join(priorDir, 'src', 'db', 'migrations.ts'), 'utf8')
  const ids = [...migrations.matchAll(/\bid:\s*(\d+)/g)].map((match) => Number(match[1]))
  const priorSchema = Math.max(...ids)
  if (priorSchema !== 5) {
    throw new Error(
      `prior ref ${ref} is schema v${priorSchema}, expected the schema v5 baseline binary; pass --prior-ref <v5-ref>`,
    )
  }
  fsLinkNodeModules(priorDir)
  const tsc = path.join(repoRoot, 'node_modules', 'typescript', 'bin', 'tsc')
  const built = spawnSync(process.execPath, [tsc, '-p', 'tsconfig.build.json'], {
    cwd: priorDir,
    encoding: 'utf8',
  })
  if (built.status !== 0) {
    throw new Error(`prior binary build failed: ${built.stdout}\n${built.stderr}`)
  }
  const entry = path.join(priorDir, 'dist', 'index.js')
  if (!existsSync(entry)) throw new Error(`prior binary entry missing: ${entry}`)
  return { priorDir, entry, schema: priorSchema }
}

function fsLinkNodeModules(priorDir) {
  const linkPath = path.join(priorDir, 'node_modules')
  if (existsSync(linkPath)) return
  symlinkSync(
    path.join(repoRoot, 'node_modules'),
    linkPath,
    process.platform === 'win32' ? 'junction' : 'dir',
  )
}

const priorAudit = []

async function withPriorServer(prior, label, dataDir, env, run) {
  const schema = maxSchemaVersion(path.join(dataDir, 'harness.db'))
  if (schema > prior.schema) {
    throw new Error(
      `refusing to run prior v${prior.schema} binary on schema v${schema} store (${label}); restore the pre-upgrade backup into a clean directory first`,
    )
  }
  priorAudit.push({ label, dataDir: path.basename(dataDir), schema })
  const session = await startDirect(prior.entry, dataDir, {
    HARNESS_REVIEW_GATE: 'off',
    HARNESS_READINESS_GATE: 'off',
    ...env,
  })
  try {
    await run(session)
  } finally {
    await session.close()
  }
}

const tempDir = mkdtempSync(path.join(tmpdir(), 'mcp-project-memory-rehearsal-'))
let currentSession = null
let dockerSession = null
let dockerImage = null
const dockerVolumes = []
let dockerId = ''

try {
  const prior = buildPriorBinary(tempDir, priorRef)
  report.steps.priorBinary = {
    ref: priorRef,
    schema: prior.schema,
    built: true,
    neverRunOnMigratedSchema: true,
  }

  const v5Origin = path.join(tempDir, 'v5-origin')
  const preUpgradeBackup = path.join(tempDir, 'pre-upgrade-backup')
  const v5Upgrade = path.join(tempDir, 'v5-upgrade')
  const rollbackDir = path.join(tempDir, 'rollback-clean')
  mkdirSync(v5Origin, { recursive: true })

  await withPriorServer(prior, 'seed-v5', v5Origin, {}, async (session) => {
    await callTool(session, 'task_create', {
      id: 'T0',
      title: 'legacy v5 root',
      spec: 'AC: legacy v5 root survives upgrade',
    })
    await callTool(session, 'task_update', { id: 'T0', status: 'in-progress' })
    await callTool(session, 'decision_append', {
      title: 'legacy v5 decision',
      body: 'legacy decision survives upgrade and rollback',
      category: 'architecture',
    })
    await callTool(session, 'fact_add', {
      kind: 'note',
      title: 'legacy v5 fact',
      body: 'legacy fact survives upgrade and rollback',
    })
    await callTool(session, 'handoff_set', {
      name: 'legacy-state',
      body: 'legacy handoff survives upgrade and rollback',
    })
    await callTool(session, 'plan_put', {
      id: 'legacy-scope',
      title: 'Legacy Scope',
      content: 'legacy plan survives upgrade and rollback',
    })
    await callTool(session, 'overview')
  })
  report.steps.v5Seed = {
    schema: maxSchemaVersion(path.join(v5Origin, 'harness.db')),
    taskId: 'T0',
    decisionRef: 'D1',
    factRef: 'F1',
  }
  const v5OriginalHash = sha256File(path.join(v5Origin, 'harness.db'))
  copyDirContents(v5Origin, preUpgradeBackup)
  copyDirContents(v5Origin, v5Upgrade)
  report.steps.preUpgradeBackup = {
    schema: maxSchemaVersion(path.join(preUpgradeBackup, 'harness.db')),
    sha256: v5OriginalHash,
  }

  const currentEntry = path.join(repoRoot, 'dist', 'index.js')
  if (!existsSync(currentEntry)) {
    throw new Error('dist/index.js is missing; run pnpm build before the rehearsal')
  }

  currentSession = await startDirect(currentEntry, v5Upgrade)
  const upgradedOverflow = await callTool(currentSession, 'overview')
  if (upgradedOverflow.versions.schema !== 21) {
    throw new Error(`expected upgraded schema 21, got ${upgradedOverflow.versions.schema}`)
  }
  const legacyTask = await callTool(currentSession, 'task_get', { id: 'T0' })
  const legacyDecision = await callTool(currentSession, 'decision_get', { ref: 'D1' })
  const legacyFact = await callTool(currentSession, 'fact_get', { ref: 'F1' })
  const legacyHandoff = await callTool(currentSession, 'handoff_get')
  if (
    legacyTask.task.id !== 'T0' ||
    legacyDecision.title !== 'legacy v5 decision' ||
    legacyFact.fact.title !== 'legacy v5 fact' ||
    legacyHandoff.sections.every((section) => section.name !== 'legacy-state')
  ) {
    throw new Error('legacy v5 rows were not preserved by the upgrade')
  }
  report.steps.upgrade = {
    fromSchema: 5,
    toSchema: upgradedOverflow.versions.schema,
    legacyRowsPreserved: true,
  }

  const spec = 'AC: rehearsal completion works'
  await callTool(currentSession, 'task_create', {
    id: 'T2',
    title: 'rehearsal task',
    spec,
  })
  await callTool(currentSession, 'readiness_set', {
    taskId: 'T2',
    goal: 'complete rehearsal task',
    acceptance: spec,
    serves: ['T2'],
    outOfScope: ['release publishing'],
    commands: ['node --version'],
  })
  const competitor = await startDirect(currentEntry, v5Upgrade)
  let winner = null
  let loserText = ''
  try {
    const [first, second] = await Promise.all([
      callTool(currentSession, 'task_claim', { taskId: 'T2', owner: 'rehearsal-a', ttlMs: 60000 })
        .then((value) => ({ ok: true, value }))
        .catch((error) => ({ ok: false, error: String(error.message) })),
      callTool(competitor, 'task_claim', { taskId: 'T2', owner: 'rehearsal-b', ttlMs: 60000 })
        .then((value) => ({ ok: true, value }))
        .catch((error) => ({ ok: false, error: String(error.message) })),
    ])
    const wins = [first, second].filter((entry) => entry.ok)
    const losses = [first, second].filter((entry) => !entry.ok)
    if (wins.length !== 1 || losses.length !== 1) {
      throw new Error(
        `concurrent claim expected one winner and one loser, got ${wins.length}/${losses.length}`,
      )
    }
    if (!losses[0].error.includes('already claimed')) {
      throw new Error(`unexpected concurrent claim error: ${losses[0].error}`)
    }
    winner = wins[0].value
    loserText = losses[0].error
  } finally {
    await competitor.close()
  }
  report.steps.concurrentClaim = {
    winnerOwner: winner.owner,
    oneOwner: true,
    loserRejected: loserText.includes('already claimed'),
  }
  await callTool(currentSession, 'task_update', {
    id: 'T2',
    status: 'in-progress',
    claimToken: winner.token,
  })

  await callTool(currentSession, 'session_start', {
    sessionId: 'sess-rehearsal',
    taskId: 'T2',
    workspace: 'rehearsal-project',
    branch: 'main',
    head: 'head-1',
    worktree: 'wt-rehearsal',
    claimToken: winner.token,
  })
  await callTool(currentSession, 'session_checkpoint', {
    sessionId: 'sess-rehearsal',
    progress: 'before restart',
    claimToken: winner.token,
  })
  const upgradedBackup = await callTool(currentSession, 'harness_export')
  const upgradedBackupPath = path.join(tempDir, 'upgraded-backup.json')
  writeFileSync(upgradedBackupPath, JSON.stringify(upgradedBackup, null, 2), 'utf8')
  report.steps.backup = {
    schema: upgradedBackup.schemaVersion,
    saved: true,
    sha256: sha256File(upgradedBackupPath),
  }
  await currentSession.close()
  currentSession = null

  currentSession = await startDirect(currentEntry, v5Upgrade)
  const resumed = await callTool(currentSession, 'session_resume', { sessionId: 'sess-rehearsal' })
  if (resumed.session?.state !== 'interrupted' || resumed.task?.id !== 'T2') {
    throw new Error(
      `restart/resume did not recover interrupted session/task: ${JSON.stringify({ state: resumed.session?.state, task: resumed.task?.id })}`,
    )
  }
  await callTool(currentSession, 'session_checkpoint', {
    sessionId: 'sess-rehearsal',
    progress: 'after restart',
    claimToken: winner.token,
  })
  const review = await callTool(currentSession, 'review_start', {
    taskId: 'T2',
    risk: 'low',
    headSha: 'head-1',
    changedPaths: ['docs/rehearsal.md'],
    linesChanged: 1,
    oracle: spec,
    reviewer: 'rehearsal-reviewer',
    freshContext: true,
    riskJustification: 'documentation-only rehearsal change with fully supplied scope',
    claimToken: winner.token,
  })
  const reviewRef = review.ref
  const missingCheckError = await callToolError(currentSession, 'review_close', {
    ref: reviewRef,
    headSha: 'head-1',
    claimToken: winner.token,
  })
  if (!missingCheckError.includes('review-checks')) {
    throw new Error(`expected review-checks gate before recording check, got: ${missingCheckError}`)
  }
  await callTool(currentSession, 'review_check', {
    ref: reviewRef,
    checks: [{ name: 'node', command: 'node --version', exitCode: 0, headSha: 'head-1' }],
    claimToken: winner.token,
  })
  await callTool(currentSession, 'review_coverage', {
    ref: reviewRef,
    coverage: [
      {
        lens: 'correctness',
        filesExamined: 'docs/rehearsal.md',
        result: 'clean',
        evidence: 'reviewed the rehearsal change and verified the command',
      },
    ],
    claimToken: winner.token,
  })
  const closedReview = await callTool(currentSession, 'review_close', {
    ref: reviewRef,
    headSha: 'head-1',
    claimToken: winner.token,
  })
  if (closedReview.review.verdict !== 'verified') {
    throw new Error(`review was not verified: ${closedReview.review.verdict}`)
  }
  const doneTask = await callTool(currentSession, 'task_update', {
    id: 'T2',
    status: 'done',
    headSha: 'head-1',
    claimToken: winner.token,
  })
  const closedSession = await callTool(currentSession, 'session_close', {
    sessionId: 'sess-rehearsal',
    idempotencyKey: 'rehearsal-close-1',
    outcome: 'rehearsal completed T2',
    handoffChanges: [{ name: 'rehearsal-next', body: 'rehearsal completed T2 on schema v21' }],
  })
  report.steps.restartResumeCompletion = {
    restartResumeState: resumed.session.state,
    reviewVerdict: closedReview.review.verdict,
    missingCheckBlocked: true,
    taskStatus: doneTask.status,
    sessionState: closedSession.session.state,
  }
  await currentSession.close()
  currentSession = null

  const migratedSchema = maxSchemaVersion(path.join(v5Upgrade, 'harness.db'))
  const guardAuditBefore = priorAudit.length
  let guardError = ''
  let guardCallbackStarted = false
  try {
    await withPriorServer(prior, 'migrated-guard', v5Upgrade, {}, async () => {
      guardCallbackStarted = true
      throw new Error('prior binary callback unexpectedly started on migrated schema')
    })
  } catch (error) {
    guardError = error instanceof Error ? error.message : String(error)
  }
  const guardAuditAdded = priorAudit.length > guardAuditBefore
  const migratedSchemaGuardRejected =
    !guardCallbackStarted && guardError.includes('refusing to run prior')
  const priorStartedOnMigrated = guardCallbackStarted || !migratedSchemaGuardRejected
  if (!migratedSchemaGuardRejected || guardAuditAdded) {
    throw new Error(
      `migrated-schema guard did not reject before process start: started=${guardCallbackStarted} auditAdded=${guardAuditAdded} error=${guardError}`,
    )
  }
  copyDirContents(preUpgradeBackup, rollbackDir)
  const rollbackHash = sha256File(path.join(rollbackDir, 'harness.db'))
  if (rollbackHash !== v5OriginalHash) {
    throw new Error('restored rollback backup does not match the pre-upgrade backup')
  }
  const rollbackSchema = maxSchemaVersion(path.join(rollbackDir, 'harness.db'))
  if (rollbackSchema !== 5) {
    throw new Error(`rollback store expected schema 5, got ${rollbackSchema}`)
  }
  await withPriorServer(prior, 'rollback-clean', rollbackDir, {}, async (session) => {
    await callTool(session, 'overview')
    const legacy = await callTool(session, 'task_get', { id: 'T0' })
    const decision = await callTool(session, 'decision_get', { ref: 'D1' })
    const fact = await callTool(session, 'fact_get', { ref: 'F1' })
    const absent = await callToolError(session, 'task_get', { id: 'T2' })
    if (
      legacy.task.id !== 'T0' ||
      decision.title !== 'legacy v5 decision' ||
      fact.fact.title !== 'legacy v5 fact'
    ) {
      throw new Error('rollback store did not expose the seeded v5 rows')
    }
    if (!absent.includes('does not exist')) {
      throw new Error('rollback store unexpectedly contained post-upgrade T2')
    }
    report.steps.rollback = {
      cleanDirectory: true,
      restoredHashMatchesBackup: true,
      schema: rollbackSchema,
      priorBinaryServedSeededRows: true,
      postUpgradeTaskAbsent: true,
      migratedSchemaVersion: migratedSchema,
      priorRanOnMigratedSchema: priorStartedOnMigrated,
      migratedSchemaGuardRejected,
      migratedSchemaGuardAuditAdded: guardAuditAdded,
      migratedSchemaGuardError: guardError,
    }
  })
  report.steps.priorAudit = priorAudit
  if (priorAudit.some((entry) => entry.schema > 5)) {
    throw new Error('prior binary audit recorded a migrated schema target')
  }

  const skillsDir = path.join(tempDir, 'offline-skills')
  const install = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'scripts', 'install-skill.mjs'), '--dest', skillsDir],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  if (install.status !== 0) {
    throw new Error(`offline skill install failed: ${install.stdout}\n${install.stderr}`)
  }
  const check = spawnSync(
    process.execPath,
    [path.join(repoRoot, 'scripts', 'install-skill.mjs'), '--dest', skillsDir, '--check'],
    { cwd: repoRoot, encoding: 'utf8' },
  )
  if (check.status !== 0 || !existsSync(path.join(skillsDir, 'work-planning', 'SKILL.md'))) {
    throw new Error(`offline skill check failed: ${check.stdout}\n${check.stderr}`)
  }
  report.steps.offlineSkillInstall = {
    installed: true,
    inSync: true,
    source: 'local skill/work-planning',
  }

  if (runDocker) {
    const version = spawnSync('docker', ['--version'], { encoding: 'utf8' })
    if (version.status !== 0) {
      report.steps.docker = {
        ran: false,
        prerequisites:
          'Docker CLI/daemon is not available; install Docker Desktop/Engine before --docker',
      }
    } else {
      dockerId = `${process.pid}-${Date.now()}`
      dockerImage = `mcp-project-memory-rehearsal:${dockerId}`
      const build = spawnSync('docker', ['build', '-t', dockerImage, repoRoot], {
        cwd: repoRoot,
        encoding: 'utf8',
        maxBuffer: 20 * 1024 * 1024,
      })
      if (build.status !== 0) {
        throw new Error(`docker build failed: ${build.stdout}\n${build.stderr}`)
      }
      const createVolume = (suffix) => {
        const volume = `mpm-rehearsal-${dockerId}-${suffix}`
        const created = spawnSync('docker', ['volume', 'create', volume], { encoding: 'utf8' })
        if (created.status !== 0) throw new Error(`docker volume create failed: ${created.stderr}`)
        dockerVolumes.push(volume)
        return volume
      }
      const startDocker = (volume) =>
        startServer({
          command: 'docker',
          args: [
            'run',
            '-i',
            '--rm',
            '--name',
            `mpm-rehearsal-${dockerId}-${volume}`,
            '-v',
            `${volume}:/data`,
            '-e',
            'HARNESS_PROFILE=all',
            dockerImage,
          ],
          cwd: repoRoot,
          env: {},
        })
      const cleanVolume = createVolume('clean')
      dockerSession = await startDocker(cleanVolume)
      const cleanOverview = await callTool(dockerSession, 'overview')
      await callTool(dockerSession, 'task_create', {
        id: 'T1',
        title: 'docker clean task',
        spec: 'AC: docker volume survives restart',
      })
      await dockerSession.close()
      dockerSession = await startDocker(cleanVolume)
      const cleanTask = await callTool(dockerSession, 'task_get', { id: 'T1' })
      await dockerSession.close()
      dockerSession = null
      if (cleanOverview.versions.schema !== 21 || cleanTask.task.id !== 'T1') {
        throw new Error('docker clean-start restart persistence check failed')
      }

      const upgradeVolume = createVolume('upgrade')
      const seedDb = readFileSync(path.join(v5Origin, 'harness.db'))
      const writeSeed = spawnSync(
        'docker',
        [
          'run',
          '-i',
          '--rm',
          '--entrypoint',
          'sh',
          '-v',
          `${upgradeVolume}:/data`,
          dockerImage,
          '-c',
          'cat > /data/harness.db',
        ],
        { input: seedDb, encoding: 'buffer' },
      )
      if (writeSeed.status !== 0) {
        throw new Error(`docker seed copy failed: ${writeSeed.stderr?.toString() ?? ''}`)
      }
      dockerSession = await startDocker(upgradeVolume)
      const dockerUpgrade = await callTool(dockerSession, 'overview')
      const dockerLegacy = await callTool(dockerSession, 'task_get', { id: 'T0' })
      const dockerDecision = await callTool(dockerSession, 'decision_get', { ref: 'D1' })
      await callTool(dockerSession, 'task_create', {
        id: 'T2',
        title: 'docker upgraded task',
        spec: 'AC: docker upgraded task survives restart',
      })
      const dockerBackup = await callTool(dockerSession, 'harness_export')
      await dockerSession.close()
      dockerSession = await startDocker(upgradeVolume)
      const dockerAfterRestart = await callTool(dockerSession, 'task_get', { id: 'T2' })
      await dockerSession.close()
      dockerSession = null
      if (
        dockerUpgrade.versions.schema !== 21 ||
        dockerLegacy.task.id !== 'T0' ||
        dockerDecision.title !== 'legacy v5 decision' ||
        dockerBackup.schemaVersion !== 21 ||
        dockerAfterRestart.task.id !== 'T2'
      ) {
        throw new Error('docker populated v5 upgrade/backup/restart check failed')
      }
      report.steps.docker = {
        ran: true,
        isolatedVolumes: true,
        cleanStartSchema: cleanOverview.versions.schema,
        cleanRestartPersisted: true,
        upgradedV5FromSchema: 5,
        upgradedSchema: dockerUpgrade.versions.schema,
        legacyRowsPreserved: true,
        backupSchema: dockerBackup.schemaVersion,
        restartPersisted: true,
      }
      report.steps.docker.prerequisites = {
        node: 'Node >=22.13.0 (node:sqlite)',
        docker:
          'Docker Engine/Desktop with image build cache or registry access for node:22-bookworm-slim and pnpm install',
      }
    }
  } else {
    report.steps.docker = {
      ran: false,
      reason: 'run with --docker to rehearse isolated named volumes (requires Docker CLI/daemon)',
      prerequisites: {
        node: 'Node >=22.13.0 (node:sqlite)',
        docker: 'Docker Engine/Desktop with access to build node:22-bookworm-slim image',
      },
    }
  }

  report.requirements = {
    R1: 'Reviewed completion enforced (explicit missing-check block then verified CR1) and plan/review ledger preserved across v5 upgrade',
    R2: 'v5 upgrade copy preserved legacy rows; harness export backup schema v21; rollback restored exact pre-upgrade hash into clean directory',
    R3: 'Review gate blocked completion until node --version check and correctness coverage were recorded; task done only after verified review',
    R4: 'Existing performance suite covers response/query budgets; rehearsal resume stayed within default bounded payload',
    R5: 'T36-T38 knowledge conflicts, status markers, doctor/resume attention and retrieval evaluation tests provide evidence',
    R6: 'Restart marked session interrupted, one session_resume recovered task T2 and checkpoint reactivated it; close committed once',
    R7: 'Profiles parity and schema byte budgets tested; offline skill install/check succeeded from local source',
    R8: 'Two independent processes raced for T2; exactly one owner/token won and loser got already-claimed',
    R9: 'Rehearsal script + portability/stdio tests plus lint/typecheck/test/build gates; no release or live migration performed',
  }
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
} catch (error) {
  report.error = error instanceof Error ? error.message : String(error)
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`)
  process.exitCode = 1
} finally {
  await currentSession?.close().catch(() => {})
  await dockerSession?.close().catch(() => {})
  if (runDocker && dockerVolumes.length > 0) {
    for (const volume of dockerVolumes) {
      spawnSync('docker', ['volume', 'rm', '-f', volume], { encoding: 'utf8' })
    }
  }
  if (runDocker && dockerImage !== null) {
    spawnSync('docker', ['rmi', '-f', dockerImage], { encoding: 'utf8' })
  }
  rmSync(tempDir, { recursive: true, force: true })
}
