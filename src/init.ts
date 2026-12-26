import { randomUUID } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { SERVER_VERSION } from './config.js'
import { PROFILE_NAMES, type ProfileName, resolveProfile } from './profiles.js'

export const BEGIN_MARKER = '<!-- BEGIN:project-memory -->'
export const END_MARKER = '<!-- END:project-memory -->'

export const INIT_CLIENTS = ['claude', 'cursor', 'generic'] as const
export type InitClient = (typeof INIT_CLIENTS)[number]

export class InitError extends Error {
  constructor(
    message: string,
    readonly exitCode = 2,
  ) {
    super(message)
    this.name = 'InitError'
  }
}

export type InitIo = {
  cwd: string
  env: NodeJS.ProcessEnv
  homeDir?: string
  stdout?: (text: string) => void
  stderr?: (text: string) => void
}

type ParsedInit = {
  help: boolean
  version: boolean
  project: string | undefined
  config: string | undefined
  client: InitClient
  profile: ProfileName | undefined
  skillsDir: string | undefined
  rulesDir: string | undefined
  agentsMd: string | undefined
  dryRun: boolean
  check: boolean
  force: boolean
  noConfig: boolean
  noSkill: boolean
  noRules: boolean
  noAgentsMd: boolean
}

type PlannedStatus = 'create' | 'update' | 'skip' | 'conflict' | 'stale'

type Planned = {
  path: string
  status: PlannedStatus
  detail?: string
  forceable?: boolean
  data?: Buffer
  replaceNonRegular?: boolean
  remove?: boolean
  backupTo?: string
  pruneRoot?: string
}

type ManagedBlockResult = { content: string } | { error: string }

type TargetSpec = {
  path: string
  projectLocal: boolean
  label: string
}

type BackupState =
  | { kind: 'absent' }
  | { kind: 'copy'; backupPath: string }
  | { kind: 'moved'; backupPath: string; moved: boolean }

type PreparedOperation = {
  item: Planned
  kind: 'write' | 'remove'
  stagePath?: string
  backup: BackupState
  committed: boolean
}

const VALUE_FLAGS = new Set([
  '--project',
  '--config',
  '--client',
  '--profile',
  '--skills-dir',
  '--rules-dir',
  '--agents-md',
])

const BOOLEAN_FLAGS = new Set([
  '--dry-run',
  '--check',
  '--force',
  '--no-config',
  '--no-skill',
  '--no-rules',
  '--no-agents-md',
])

const DEFAULT_COMMAND = 'npx'
const DEFAULT_ARGS = ['-y', 'mcp-project-memory']

export function mainHelpText(version: string): string {
  return [
    `mcp-project-memory ${version}`,
    '',
    'Usage:',
    '  mcp-project-memory                  Start the MCP stdio server (default)',
    '  mcp-project-memory init [options]   Initialize a project',
    '  mcp-project-memory --help           Show this help',
    '  mcp-project-memory --version        Print the version',
    '',
    'Run "mcp-project-memory init --help" for init options.',
    '',
  ].join('\n')
}

export function initHelpText(): string {
  return [
    'Usage: mcp-project-memory init [options]',
    '',
    'Initialize a project for project-memory: project MCP server config, bundled',
    'work-planning skill, bundled rules, and the managed AGENTS.md protocol block.',
    '',
    'Targets:',
    '  --project <dir>          Project root (default: current working directory)',
    '  --client <name>          claude (default, .mcp.json), cursor (.cursor/mcp.json),',
    '                           or generic (.mcp.json)',
    '  --config <path>          Custom MCP config path (relative to project unless absolute)',
    '  --profile <name>         Set env.HARNESS_PROFILE on the MCP entry',
    `                           (${PROFILE_NAMES.join(', ')})`,
    '  --skills-dir <dir>       Skill target directory (default: $AGENTS_SKILLS_DIR or',
    '                           ~/.agents/skills)',
    '  --rules-dir <dir>        Rules target directory (default: .agents/rules in project)',
    '  --agents-md <path>       AGENTS.md path (default: AGENTS.md in project)',
    '',
    'Modes:',
    '  --dry-run                Print planned actions without writing; exit 1 on conflicts/stale',
    '  --check                  Report current state; exit nonzero when out of sync',
    '  --force                  Overwrite conflicting managed files and final non-regular targets',
    '',
    'Skips:',
    '  --no-config              Do not write MCP config',
    '  --no-skill               Do not copy the work-planning skill',
    '  --no-rules               Do not copy bundled rules',
    '  --no-agents-md           Do not write the managed AGENTS.md block',
    '',
    '  --help, -h               Show this help',
    '  --version, -v            Print the package version',
    '',
  ].join('\n')
}

export function runInit(argv: string[], io: InitIo): number {
  const out = io.stdout ?? ((text: string) => process.stdout.write(text))
  const err = io.stderr ?? ((text: string) => process.stderr.write(text))
  try {
    const parsed = parseInitArgs(argv)
    if (parsed.help) {
      out(initHelpText())
      return 0
    }
    if (parsed.version) {
      out(`${SERVER_VERSION}\n`)
      return 0
    }
    const assetsRoot = resolveAssetsRoot()
    const plan = buildPlan(parsed, io, assetsRoot)
    return executePlan(plan, parsed, out, err)
  } catch (error) {
    const exitCode = error instanceof InitError ? error.exitCode : 1
    err(`[FAIL] ${error instanceof Error ? error.message : String(error)}\n`)
    return exitCode
  }
}

function parseInitArgs(argv: string[]): ParsedInit {
  const parsed: ParsedInit = {
    help: false,
    version: false,
    project: undefined,
    config: undefined,
    client: 'claude',
    profile: undefined,
    skillsDir: undefined,
    rulesDir: undefined,
    agentsMd: undefined,
    dryRun: false,
    check: false,
    force: false,
    noConfig: false,
    noSkill: false,
    noRules: false,
    noAgentsMd: false,
  }
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] ?? ''
    if (arg === '--help' || arg === '-h') return { ...parsed, help: true }
    if (arg === '--version' || arg === '-v') return { ...parsed, version: true }
    if (!arg.startsWith('--')) {
      throw new InitError(`unexpected argument: ${arg}`)
    }
    const equalIndex = arg.indexOf('=')
    const flag = equalIndex === -1 ? arg : arg.slice(0, equalIndex)
    if (equalIndex !== -1) {
      if (!VALUE_FLAGS.has(flag)) throw new InitError(`unknown option: ${flag}`)
      const value = arg.slice(equalIndex + 1)
      applyValueFlag(parsed, flag, value)
      continue
    }
    if (BOOLEAN_FLAGS.has(arg)) {
      applyBooleanFlag(parsed, arg)
      continue
    }
    if (VALUE_FLAGS.has(arg)) {
      const value = argv[index + 1]
      if (value === undefined || value.startsWith('--')) {
        throw new InitError(`${arg} requires a value`)
      }
      applyValueFlag(parsed, arg, value)
      index += 1
      continue
    }
    throw new InitError(`unknown option: ${arg}`)
  }
  if (parsed.profile !== undefined) {
    try {
      parsed.profile = resolveProfile(parsed.profile)
    } catch (error) {
      throw new InitError(error instanceof Error ? error.message : String(error))
    }
  }
  if (!INIT_CLIENTS.includes(parsed.client)) {
    throw new InitError(
      `--client must be one of ${INIT_CLIENTS.join(', ')}; got "${parsed.client}"`,
    )
  }
  return parsed
}

function applyValueFlag(parsed: ParsedInit, flag: string, value: string): void {
  if (value.includes('\0')) throw new InitError(`${flag} contains a null byte`)
  switch (flag) {
    case '--project':
      if (value.length === 0) throw new InitError('--project requires a value')
      parsed.project = value
      return
    case '--config':
      if (value.length === 0) throw new InitError('--config requires a value')
      parsed.config = value
      return
    case '--client':
      parsed.client = value.trim().toLowerCase() as InitClient
      return
    case '--profile': {
      const trimmed = value.trim()
      if (trimmed.length === 0) {
        throw new InitError('--profile requires a non-empty profile name')
      }
      parsed.profile = trimmed.toLowerCase() as ProfileName
      return
    }
    case '--skills-dir':
      if (value.length === 0) throw new InitError('--skills-dir requires a value')
      parsed.skillsDir = value
      return
    case '--rules-dir':
      if (value.length === 0) throw new InitError('--rules-dir requires a value')
      parsed.rulesDir = value
      return
    case '--agents-md':
      if (value.length === 0) throw new InitError('--agents-md requires a value')
      parsed.agentsMd = value
      return
    default:
      throw new InitError(`unknown option: ${flag}`)
  }
}

function applyBooleanFlag(parsed: ParsedInit, flag: string): void {
  switch (flag) {
    case '--dry-run':
      parsed.dryRun = true
      return
    case '--check':
      parsed.check = true
      return
    case '--force':
      parsed.force = true
      return
    case '--no-config':
      parsed.noConfig = true
      return
    case '--no-skill':
      parsed.noSkill = true
      return
    case '--no-rules':
      parsed.noRules = true
      return
    case '--no-agents-md':
      parsed.noAgentsMd = true
      return
    default:
      throw new InitError(`unknown option: ${flag}`)
  }
}

function resolveAssetsRoot(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  return path.resolve(moduleDir, '..')
}

function resolveTargetSpec(
  projectRoot: string,
  raw: string | undefined,
  fallbackSegments: readonly string[],
  label: string,
): TargetSpec {
  if (raw === undefined) {
    return { path: path.join(projectRoot, ...fallbackSegments), projectLocal: true, label }
  }
  const normalized = raw.replace(/\\/g, '/')
  if (normalized.includes('\0')) throw new InitError(`${label} contains a null byte`, 1)
  if (path.isAbsolute(normalized)) {
    return { path: path.resolve(normalized), projectLocal: false, label }
  }
  const resolved = path.resolve(projectRoot, normalized)
  const relative = path.relative(projectRoot, resolved)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new InitError(`${label} must stay inside the project directory: ${raw}`, 1)
  }
  return { path: resolved, projectLocal: true, label }
}

function resolveSkillsDir(parsed: ParsedInit, io: InitIo, homeDir: string): string {
  if (parsed.skillsDir !== undefined) {
    return path.resolve(io.cwd, parsed.skillsDir.replace(/\\/g, '/'))
  }
  const configured = io.env.AGENTS_SKILLS_DIR?.trim()
  if (configured !== undefined && configured.length > 0) {
    return path.resolve(io.cwd, configured.replace(/\\/g, '/'))
  }
  return path.join(homeDir, '.agents', 'skills')
}

function buildPlan(parsed: ParsedInit, io: InitIo, assetsRoot: string): Planned[] {
  const projectRoot = path.resolve(io.cwd, (parsed.project ?? '.').replace(/\\/g, '/'))
  if (existsSync(projectRoot) && !statSync(projectRoot).isDirectory()) {
    throw new InitError(`project target is not a directory: ${projectRoot}`)
  }
  const homeDir = io.homeDir ?? homedir()
  const configSpec = resolveTargetSpec(
    projectRoot,
    parsed.config,
    parsed.client === 'cursor' ? ['.cursor', 'mcp.json'] : ['.mcp.json'],
    parsed.config === undefined ? 'MCP config' : '--config',
  )
  const rulesSpec = resolveTargetSpec(
    projectRoot,
    parsed.rulesDir,
    ['.agents', 'rules'],
    parsed.rulesDir === undefined ? 'rules directory' : '--rules-dir',
  )
  const agentsSpec = resolveTargetSpec(
    projectRoot,
    parsed.agentsMd,
    ['AGENTS.md'],
    parsed.agentsMd === undefined ? 'AGENTS.md' : '--agents-md',
  )
  if (!parsed.noConfig && configSpec.projectLocal) {
    assertSafeWithinBase(projectRoot, configSpec.path, configSpec.label, false)
  }
  if (!parsed.noRules) {
    if (rulesSpec.projectLocal) {
      assertSafeWithinBase(projectRoot, rulesSpec.path, rulesSpec.label, true)
    } else {
      assertDirectoryTarget(rulesSpec.path, rulesSpec.label)
    }
  }
  if (!parsed.noAgentsMd && agentsSpec.projectLocal) {
    assertSafeWithinBase(projectRoot, agentsSpec.path, agentsSpec.label, false)
  }
  const skillsDir = resolveSkillsDir(parsed, io, homeDir)
  const skillSource = path.join(assetsRoot, 'skill', 'work-planning')
  const rulesSource = path.join(assetsRoot, 'rules')
  const templatePath = path.join(assetsRoot, 'templates', 'AGENTS.md')

  if (!parsed.noSkill && !isDirectory(skillSource)) {
    throw new InitError(`bundled skill assets not found at ${skillSource}`)
  }
  if (!parsed.noRules && !isDirectory(rulesSource)) {
    throw new InitError(`bundled rules assets not found at ${rulesSource}`)
  }
  if (!parsed.noAgentsMd && !existsSync(templatePath)) {
    throw new InitError(`bundled AGENTS.md template not found at ${templatePath}`)
  }

  const planned: Planned[] = []
  if (!parsed.noConfig) {
    planned.push(planConfig(configSpec.path, parsed.profile, parsed.force))
  }
  if (!parsed.noSkill) {
    const targetRoot = path.join(skillsDir, 'work-planning')
    const rootStat = lstatSafe(targetRoot)
    if (rootStat !== undefined && (rootStat.isSymbolicLink() || !rootStat.isDirectory())) {
      throw new InitError(
        `skill target is a symlink, junction, or non-directory; refusing to write: ${targetRoot}`,
        1,
      )
    }
    const sourceFiles = listAssetFiles(skillSource)
    const rootExists = rootStat !== undefined
    for (const relative of sourceFiles) {
      const sourcePath = path.join(skillSource, ...relative.split('/'))
      const targetPath = path.join(targetRoot, ...relative.split('/'))
      if (rootExists) assertSafeWithinBase(targetRoot, targetPath, 'skill target', false)
      planned.push(planAssetFile(sourcePath, targetPath, parsed.force))
    }
    if (rootExists) {
      const sourceSet = new Set(sourceFiles)
      for (const relative of listExistingFiles(targetRoot)) {
        if (sourceSet.has(relative)) continue
        const stalePath = path.join(targetRoot, ...relative.split('/'))
        planned.push({
          path: stalePath,
          status: 'stale',
          detail: 'not in bundled skill; will be removed',
          remove: true,
          pruneRoot: targetRoot,
        })
      }
    }
  }
  if (!parsed.noRules) {
    for (const name of listRuleFiles(rulesSource)) {
      planned.push(
        planAssetFile(path.join(rulesSource, name), path.join(rulesSpec.path, name), parsed.force),
      )
    }
  }
  if (!parsed.noAgentsMd) {
    const template = readFileSync(templatePath, 'utf8').replace(/\r\n/g, '\n').replace(/\s+$/, '')
    const block = renderAgentsBlock(template, {
      projectRoot,
      rulesDir: rulesSpec.path,
      skillPath: path.join(skillsDir, 'work-planning', 'SKILL.md'),
      homeDir,
    })
    planned.push(planAgentsMd(agentsSpec.path, block, parsed.force))
  }
  return planned
}

function resolveRealPath(targetPath: string): string {
  const absolute = path.resolve(targetPath)
  let current = absolute
  const suffix: string[] = []
  while (true) {
    const currentStat = lstatSafe(current)
    if (currentStat !== undefined) {
      const real = realpathSync.native(current)
      return path.resolve(real, ...suffix.reverse())
    }
    const parent = path.dirname(current)
    if (parent === current) return absolute
    suffix.push(path.basename(current))
    current = parent
  }
}

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.normalize(left)
  const normalizedRight = path.normalize(right)
  if (process.platform === 'win32') {
    return normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
  }
  return normalizedLeft === normalizedRight
}

function assertSafeWithinBase(
  baseDir: string,
  targetPath: string,
  label: string,
  targetIsDirectory: boolean,
): void {
  const relative = path.relative(baseDir, targetPath)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new InitError(`${label} must stay inside the project directory: ${targetPath}`, 1)
  }
  const baseReal = resolveRealPath(baseDir)
  const segments = relative.length === 0 ? [] : relative.split(path.sep).filter((part) => part > '')
  const ancestorSegments = targetIsDirectory ? segments : segments.slice(0, -1)
  let current = baseDir
  const prefix: string[] = []
  for (const segment of ancestorSegments) {
    prefix.push(segment)
    current = path.join(current, segment)
    const currentStat = lstatSafe(current)
    if (currentStat === undefined) break
    if (currentStat.isSymbolicLink()) {
      throw new InitError(`${label} path contains a symlink or junction ancestor: ${current}`, 1)
    }
    if (!currentStat.isDirectory()) {
      throw new InitError(`${label} ancestor is not a directory: ${current}`, 1)
    }
    const real = resolveRealPath(current)
    const expected = path.join(baseReal, ...prefix)
    if (!samePath(real, expected)) {
      throw new InitError(
        `${label} path resolves outside the project directory via a symlink or junction: ${current}`,
        1,
      )
    }
  }
  const parent = path.dirname(targetPath)
  const parentRelative = path.relative(baseDir, parent)
  if (
    parentRelative === '..' ||
    parentRelative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(parentRelative)
  ) {
    throw new InitError(`${label} must stay inside the project directory: ${targetPath}`, 1)
  }
  const expectedParentReal = path.resolve(baseReal, parentRelative)
  const actualParentReal = resolveRealPath(parent)
  if (!samePath(actualParentReal, expectedParentReal)) {
    throw new InitError(
      `${label} path resolves outside the project directory via a symlink or junction: ${parent}`,
      1,
    )
  }
}

function assertDirectoryTarget(targetPath: string, label: string): void {
  const currentStat = lstatSafe(targetPath)
  if (currentStat === undefined) return
  if (currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
    throw new InitError(
      `${label} target must be a directory and must not be a symlink or junction: ${targetPath}`,
      1,
    )
  }
}

function renderAgentsBlock(
  template: string,
  paths: { projectRoot: string; rulesDir: string; skillPath: string; homeDir: string },
): string {
  const rulesRelative = path.relative(paths.projectRoot, paths.rulesDir)
  const rulesInside =
    rulesRelative === '' ||
    (!rulesRelative.startsWith(`..${path.sep}`) &&
      rulesRelative !== '..' &&
      !path.isAbsolute(rulesRelative))
  const rulesBase = rulesInside
    ? rulesRelative === ''
      ? '.'
      : rulesRelative.split(path.sep).join('/')
    : path.resolve(paths.rulesDir).split(path.sep).join('/')
  const rulesGlob = rulesBase === '.' ? '*.md' : `${rulesBase}/*.md`
  const skillDisplay = toHomeDisplayPath(paths.skillPath, paths.homeDir)
  const rendered = template
    .replaceAll('{{WORK_PLANNING_SKILL_PATH}}', skillDisplay)
    .replaceAll('{{RULES_GLOB}}', rulesGlob)
  if (/\{\{[A-Z0-9_]+\}\}/.test(rendered)) {
    throw new InitError('AGENTS.md template contains unresolved placeholders')
  }
  return rendered
}

function toHomeDisplayPath(targetPath: string, homeDir: string): string {
  const absolute = path.resolve(targetPath)
  const home = path.resolve(homeDir)
  const relative = path.relative(home, absolute)
  if (
    relative === '' ||
    (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
  ) {
    const normalized = relative === '' ? '~' : `~/${relative.split(path.sep).join('/')}`
    return normalized
  }
  return absolute.split(path.sep).join('/')
}

function planConfig(targetPath: string, profile: ProfileName | undefined, force: boolean): Planned {
  const defaultEntry = (): Record<string, unknown> => {
    const entry: Record<string, unknown> = {
      command: DEFAULT_COMMAND,
      args: [...DEFAULT_ARGS],
    }
    if (profile !== undefined) entry.env = { HARNESS_PROFILE: profile }
    return entry
  }
  const freshRoot = (): Record<string, unknown> => ({
    mcpServers: { 'project-memory': defaultEntry() },
  })
  const jsonData = (value: unknown): Buffer =>
    Buffer.from(`${JSON.stringify(value, null, 2)}\n`, 'utf8')
  const existingStat = lstatSafe(targetPath)
  if (existingStat === undefined) {
    return {
      path: targetPath,
      status: 'create',
      data: jsonData(freshRoot()),
    }
  }
  if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
    if (!force) {
      return {
        path: targetPath,
        status: 'conflict',
        forceable: true,
        detail: 'target exists and is not a regular file; re-run with --force to replace it',
      }
    }
    return {
      path: targetPath,
      status: 'update',
      detail: 'replaced non-regular config target (--force)',
      replaceNonRegular: true,
      data: jsonData(freshRoot()),
    }
  }
  const rawBytes = readFileSync(targetPath)
  let text = rawBytes.toString('utf8')
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    if (!force) {
      return {
        path: targetPath,
        status: 'conflict',
        forceable: true,
        detail:
          'existing config is not valid JSON; re-run with --force to replace it (a backup is written)',
      }
    }
    const backupTo = uniqueBackupPath(targetPath)
    return {
      path: targetPath,
      status: 'update',
      detail: `replaced invalid JSON config (--force; backup at ${backupTo})`,
      backupTo,
      data: jsonData(freshRoot()),
    }
  }
  const replaceMalformed = (reason: string, nextRoot: Record<string, unknown>): Planned => {
    if (!force) {
      return {
        path: targetPath,
        status: 'conflict',
        forceable: true,
        detail: `${reason}; re-run with --force to replace it (a backup is written)`,
      }
    }
    const backupTo = uniqueBackupPath(targetPath)
    return {
      path: targetPath,
      status: 'update',
      detail: `${reason}; replaced with --force (backup at ${backupTo})`,
      backupTo,
      data: jsonData(nextRoot),
    }
  }
  if (!isPlainObject(parsed)) {
    return replaceMalformed('existing config JSON root is not an object', freshRoot())
  }
  const serversValue = parsed.mcpServers
  if (serversValue !== undefined && !isPlainObject(serversValue)) {
    return replaceMalformed('existing mcpServers is not an object', {
      ...parsed,
      mcpServers: { 'project-memory': defaultEntry() },
    })
  }
  const servers: Record<string, unknown> = serversValue ?? {}
  const existingEntry = servers['project-memory']
  let nextEntry: Record<string, unknown>
  let changed = false
  if (existingEntry === undefined) {
    nextEntry = defaultEntry()
    changed = true
  } else if (!isPlainObject(existingEntry)) {
    if (!force) {
      return {
        path: targetPath,
        status: 'conflict',
        forceable: true,
        detail:
          'existing mcpServers.project-memory is not an object; re-run with --force to replace it',
      }
    }
    nextEntry = defaultEntry()
    changed = true
  } else {
    nextEntry = { ...existingEntry }
    const commandMatches = existingEntry.command === DEFAULT_COMMAND
    const argsValue = existingEntry.args
    const argsMatch =
      Array.isArray(argsValue) &&
      argsValue.length === DEFAULT_ARGS.length &&
      argsValue.every((value, index) => value === DEFAULT_ARGS[index])
    if (!commandMatches || !argsMatch) {
      if (!force) {
        return {
          path: targetPath,
          status: 'conflict',
          forceable: true,
          detail:
            'existing mcpServers.project-memory command/args differ from the managed default; re-run with --force to reset command/args while preserving other keys',
        }
      }
      nextEntry.command = DEFAULT_COMMAND
      nextEntry.args = [...DEFAULT_ARGS]
      changed = true
    }
    if (profile !== undefined) {
      const envValue = nextEntry.env
      if (envValue !== undefined && !isPlainObject(envValue)) {
        if (!force) {
          return {
            path: targetPath,
            status: 'conflict',
            forceable: true,
            detail:
              'existing project-memory env is not an object; re-run with --force to set HARNESS_PROFILE while preserving other keys',
          }
        }
        nextEntry.env = { HARNESS_PROFILE: profile }
        changed = true
      } else {
        const nextEnv: Record<string, unknown> = { ...(envValue ?? {}) }
        if (nextEnv.HARNESS_PROFILE !== profile) {
          nextEnv.HARNESS_PROFILE = profile
          nextEntry.env = nextEnv
          changed = true
        }
      }
    }
  }
  if (!changed) return { path: targetPath, status: 'skip' }
  const nextServers: Record<string, unknown> = {
    ...servers,
    'project-memory': nextEntry,
  }
  const nextRoot: Record<string, unknown> = {
    ...parsed,
    mcpServers: nextServers,
  }
  return {
    path: targetPath,
    status: 'update',
    data: jsonData(nextRoot),
  }
}

function uniqueBackupPath(targetPath: string): string {
  const first = `${targetPath}.bak`
  if (lstatSafe(first) === undefined) return first
  for (let index = 1; index < 1000; index += 1) {
    const candidate = `${first}.${index}`
    if (lstatSafe(candidate) === undefined) return candidate
  }
  throw new InitError(`could not choose a backup path next to ${targetPath}`, 1)
}

function planAssetFile(sourcePath: string, targetPath: string, force: boolean): Planned {
  const source = readFileSync(sourcePath)
  const targetStat = lstatSafe(targetPath)
  if (targetStat === undefined) {
    return {
      path: targetPath,
      status: 'create',
      data: source,
    }
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    if (force) {
      return {
        path: targetPath,
        status: 'update',
        detail: 'replaced non-regular target (--force)',
        replaceNonRegular: true,
        data: source,
      }
    }
    return {
      path: targetPath,
      status: 'conflict',
      forceable: true,
      detail: 'target exists and is not a regular file; re-run with --force to replace it',
    }
  }
  const existing = readFileSync(targetPath)
  if (existing.equals(source)) return { path: targetPath, status: 'skip' }
  if (force) {
    return {
      path: targetPath,
      status: 'update',
      detail: 'overwrote conflicting file (--force)',
      data: source,
    }
  }
  return {
    path: targetPath,
    status: 'conflict',
    forceable: true,
    detail: 'existing file differs from bundled asset; re-run with --force to overwrite',
  }
}

function planAgentsMd(targetPath: string, block: string, force: boolean): Planned {
  const targetStat = lstatSafe(targetPath)
  if (targetStat === undefined) {
    return {
      path: targetPath,
      status: 'create',
      detail: 'managed block created',
      data: Buffer.from(`${block}\n`, 'utf8'),
    }
  }
  if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
    if (force) {
      return {
        path: targetPath,
        status: 'update',
        detail: 'replaced non-regular AGENTS.md target (--force)',
        replaceNonRegular: true,
        data: Buffer.from(`${block}\n`, 'utf8'),
      }
    }
    return {
      path: targetPath,
      status: 'conflict',
      forceable: true,
      detail: 'AGENTS.md exists and is not a regular file; re-run with --force to replace it',
    }
  }
  const existing = readFileSync(targetPath, 'utf8')
  const applied = applyManagedBlock(existing, block)
  if ('error' in applied) {
    return {
      path: targetPath,
      status: 'conflict',
      forceable: false,
      detail: `${applied.error}; repair or remove the project-memory markers in AGENTS.md manually; malformed markers cannot be repaired automatically`,
    }
  }
  if (applied.content === existing) return { path: targetPath, status: 'skip' }
  return {
    path: targetPath,
    status: 'update',
    detail: 'managed block updated',
    data: Buffer.from(applied.content, 'utf8'),
  }
}

function detectLineEnding(content: string): string {
  const crlfCount = (content.match(/\r\n/g) ?? []).length
  const lfCount = (content.match(/(?<!\r)\n/g) ?? []).length
  return crlfCount > lfCount ? '\r\n' : '\n'
}

function convertLineEndings(text: string, eol: string): string {
  const normalized = text.replace(/\r\n/g, '\n')
  return eol === '\n' ? normalized : normalized.replace(/\n/g, eol)
}

export function applyManagedBlock(content: string, block: string): ManagedBlockResult {
  const eol = detectLineEnding(content)
  const normalizedBlock = convertLineEndings(block, eol)
  const ranges: { start: number; end: number }[] = []
  let cursor = 0
  while (cursor <= content.length) {
    const begin = content.indexOf(BEGIN_MARKER, cursor)
    const end = content.indexOf(END_MARKER, cursor)
    if (begin === -1 && end === -1) break
    if (begin === -1) return { error: 'found END marker without a matching BEGIN marker' }
    if (end === -1) return { error: 'found BEGIN marker without a matching END marker' }
    if (end < begin) return { error: 'found END marker before BEGIN marker' }
    const nested = content.indexOf(BEGIN_MARKER, begin + BEGIN_MARKER.length)
    if (nested !== -1 && nested < end) return { error: 'found nested BEGIN marker' }
    ranges.push({ start: begin, end: end + END_MARKER.length })
    cursor = end + END_MARKER.length
  }
  if (ranges.length === 0) {
    const separator =
      content.length === 0
        ? ''
        : content.endsWith(`${eol}${eol}`)
          ? ''
          : content.endsWith(eol)
            ? eol
            : `${eol}${eol}`
    return { content: `${content}${separator}${normalizedBlock}${eol}` }
  }
  let result = ''
  let cursorPosition = 0
  for (let index = 0; index < ranges.length; index += 1) {
    const range = ranges[index]
    if (range === undefined) continue
    if (index === 0) {
      result += content.slice(0, range.start) + normalizedBlock
    } else {
      result += content.slice(cursorPosition, range.start)
    }
    cursorPosition = range.end
  }
  result += content.slice(cursorPosition)
  return { content: result }
}

export function writeFileAtomic(targetPath: string, data: string | Buffer): void {
  const directory = path.dirname(targetPath)
  const temporaryPath = path.join(
    directory,
    `.${path.basename(targetPath)}.${randomUUID()}.atomic.tmp`,
  )
  try {
    mkdirSync(directory, { recursive: true })
    writeFileSync(temporaryPath, data)
    renameSync(temporaryPath, targetPath)
  } catch (error) {
    try {
      rmSync(temporaryPath, { force: true })
    } catch {}
    throw error
  }
}

function executePlan(
  plan: Planned[],
  parsed: ParsedInit,
  out: (text: string) => void,
  err: (text: string) => void,
): number {
  if (parsed.check) {
    let outOfSync = 0
    let ok = 0
    let stale = 0
    let conflicts = 0
    out('project-memory init (check, no files written)\n')
    for (const item of plan) {
      if (item.status === 'skip') {
        out(`[ok] ${item.path}\n`)
        ok += 1
      } else if (item.status === 'stale') {
        out(`[stale] ${item.path}: ${item.detail ?? 'stale file'}\n`)
        stale += 1
      } else if (item.status === 'conflict') {
        out(`[conflict] ${item.path}: ${item.detail ?? 'conflict'}\n`)
        conflicts += 1
      } else {
        out(`[out-of-sync] ${item.path} (would ${item.status})\n`)
        outOfSync += 1
      }
    }
    out(`Summary: ${outOfSync} out-of-sync, ${stale} stale, ${ok} ok, ${conflicts} conflicts\n`)
    return outOfSync > 0 || stale > 0 || conflicts > 0 ? 1 : 0
  }
  if (parsed.dryRun) {
    let changes = 0
    let removals = 0
    let skipped = 0
    let conflicts = 0
    out('project-memory init (dry-run, no files written)\n')
    for (const item of plan) {
      out(`[${item.status}] ${item.path}${item.detail === undefined ? '' : `: ${item.detail}`}\n`)
      if (item.status === 'skip') skipped += 1
      else if (item.status === 'stale') removals += 1
      else if (item.status === 'conflict') conflicts += 1
      else changes += 1
    }
    out(
      `Summary: ${changes} planned changes, ${removals} planned removals, ${skipped} unchanged, ${conflicts} conflicts\n`,
    )
    return conflicts > 0 || removals > 0 ? 1 : 0
  }
  const conflictItems = plan.filter((item) => item.status === 'conflict')
  if (conflictItems.length > 0) {
    let skipped = 0
    out('project-memory init\n')
    for (const item of plan) {
      if (item.status === 'conflict') {
        out(`[conflict] ${item.path}: ${item.detail ?? 'conflict'}\n`)
      } else if (item.status === 'skip') {
        out(`[skip] ${item.path}\n`)
        skipped += 1
      } else if (item.status === 'stale') {
        out(`[stale] ${item.path}: not removed (conflicts must be resolved first)\n`)
      } else {
        out(`[pending] ${item.path}: not ${item.status} (conflicts must be resolved first)\n`)
      }
    }
    out(
      `Summary: 0 changed, ${skipped} unchanged, 0 stale removed, ${conflictItems.length} conflicts (preflight failed; no files were written)\n`,
    )
    if (conflictItems.some((item) => item.forceable === true)) {
      out(
        'Forceable conflicts were left untouched. Re-run with --force to overwrite conflicting managed files.\n',
      )
    }
    return 1
  }
  try {
    applyPlan(plan)
  } catch (error) {
    err(`[FAIL] ${error instanceof Error ? error.message : String(error)}\n`)
    out('Summary: 0 changed, 0 unchanged, 0 stale removed, 0 conflicts (write failed; see error)\n')
    return 1
  }
  let changed = 0
  let skipped = 0
  let staleRemoved = 0
  out('project-memory init\n')
  for (const item of plan) {
    if (item.status === 'skip') {
      out(`[skip] ${item.path}\n`)
      skipped += 1
    } else if (item.status === 'stale') {
      out(`[stale] ${item.path}: removed stale file\n`)
      staleRemoved += 1
      changed += 1
    } else if (item.status === 'conflict') {
    } else {
      out(`[${item.status}] ${item.path}${item.detail === undefined ? '' : `: ${item.detail}`}\n`)
      changed += 1
    }
  }
  out(
    `Summary: ${changed} changed, ${skipped} unchanged, ${staleRemoved} stale removed, 0 conflicts\n`,
  )
  return 0
}

function applyPlan(plan: Planned[]): void {
  const operations = plan.filter(
    (item) => item.status === 'create' || item.status === 'update' || item.status === 'stale',
  )
  if (operations.length === 0) return
  const token = randomUUID()
  const prepared: PreparedOperation[] = []
  const stagePaths: string[] = []
  const customBackups: string[] = []
  try {
    for (const item of operations) {
      if (item.status === 'stale') {
        prepared.push({
          item,
          kind: 'remove',
          backup: { kind: 'absent' },
          committed: false,
        })
        continue
      }
      if (item.data === undefined) {
        throw new Error(`internal error: no data planned for ${item.path}`)
      }
      const directory = path.dirname(item.path)
      mkdirSync(directory, { recursive: true })
      const stagePath = path.join(directory, `.${path.basename(item.path)}.${token}.stage.tmp`)
      writeFileSync(stagePath, item.data)
      stagePaths.push(stagePath)
      prepared.push({
        item,
        kind: 'write',
        stagePath,
        backup: { kind: 'absent' },
        committed: false,
      })
    }
    for (const operation of prepared) {
      const target = operation.item.path
      const targetStat = lstatSafe(target)
      if (operation.kind === 'write') {
        if (targetStat === undefined) {
          operation.backup = { kind: 'absent' }
        } else if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
          if (operation.item.replaceNonRegular !== true) {
            throw new Error(`target changed or is not a regular file: ${target}`)
          }
          const backupPath = path.join(
            path.dirname(target),
            `.${path.basename(target)}.${token}.backup.tmp`,
          )
          operation.backup = { kind: 'moved', backupPath, moved: false }
        } else {
          const backupPath = path.join(
            path.dirname(target),
            `.${path.basename(target)}.${token}.backup.tmp`,
          )
          writeFileSync(backupPath, readFileSync(target))
          operation.backup = { kind: 'copy', backupPath }
        }
        if (operation.item.backupTo !== undefined) {
          mkdirSync(path.dirname(operation.item.backupTo), { recursive: true })
          copyFileSync(target, operation.item.backupTo)
          customBackups.push(operation.item.backupTo)
        }
      } else if (targetStat === undefined) {
        operation.backup = { kind: 'absent' }
      } else if (targetStat.isSymbolicLink() || targetStat.isFile()) {
        const backupPath = path.join(
          path.dirname(target),
          `.${path.basename(target)}.${token}.stale.tmp`,
        )
        operation.backup = { kind: 'moved', backupPath, moved: false }
      } else {
        throw new Error(`stale target is not a removable file: ${target}`)
      }
    }
    for (const operation of prepared) {
      const target = operation.item.path
      if (operation.kind === 'write') {
        if (operation.backup.kind === 'moved') {
          renameSync(target, operation.backup.backupPath)
          operation.backup.moved = true
        }
        if (operation.stagePath === undefined) {
          throw new Error(`internal error: no staged file for ${target}`)
        }
        renameSync(operation.stagePath, target)
        operation.committed = true
      } else {
        if (operation.backup.kind === 'moved') {
          renameSync(target, operation.backup.backupPath)
          operation.backup.moved = true
        }
        operation.committed = true
      }
    }
    for (const operation of prepared) {
      if (operation.backup.kind === 'copy') {
        rmSync(operation.backup.backupPath, { force: true })
      } else if (operation.backup.kind === 'moved' && operation.backup.moved) {
        rmSync(operation.backup.backupPath, { recursive: true, force: true })
      }
    }
    for (const stage of stagePaths) rmSync(stage, { force: true })
    const pruneRoots = new Set(
      prepared
        .map((operation) => operation.item.pruneRoot)
        .filter((root): root is string => root !== undefined),
    )
    for (const root of pruneRoots) pruneEmptyDirectories(root)
  } catch (error) {
    const rollbackErrors: string[] = []
    for (let index = prepared.length - 1; index >= 0; index -= 1) {
      const operation = prepared[index]
      if (operation === undefined) continue
      const target = operation.item.path
      try {
        if (operation.kind === 'write') {
          if (operation.committed) {
            if (operation.backup.kind === 'absent') {
              rmSync(target, { force: true })
            } else if (operation.backup.kind === 'copy') {
              writeFileAtomic(target, readFileSync(operation.backup.backupPath))
              rmSync(operation.backup.backupPath, { force: true })
            } else if (operation.backup.kind === 'moved' && operation.backup.moved) {
              rmSync(target, { recursive: true, force: true })
              renameSync(operation.backup.backupPath, target)
            }
          } else if (operation.backup.kind === 'moved' && operation.backup.moved) {
            rmSync(target, { recursive: true, force: true })
            renameSync(operation.backup.backupPath, target)
          }
        } else if (operation.backup.kind === 'moved' && operation.backup.moved) {
          rmSync(target, { force: true })
          renameSync(operation.backup.backupPath, target)
        }
      } catch (rollbackError) {
        rollbackErrors.push(`${target}: ${errorMessage(rollbackError)}`)
      }
    }
    for (const stage of stagePaths) {
      try {
        rmSync(stage, { force: true })
      } catch {}
    }
    for (const operation of prepared) {
      if (operation.backup.kind === 'copy') {
        try {
          rmSync(operation.backup.backupPath, { force: true })
        } catch {}
      } else if (operation.backup.kind === 'moved' && !operation.backup.moved) {
        try {
          rmSync(operation.backup.backupPath, { recursive: true, force: true })
        } catch {}
      }
    }
    if (rollbackErrors.length === 0) {
      for (const backup of customBackups) {
        try {
          rmSync(backup, { force: true })
        } catch {}
      }
    }
    const suffix =
      rollbackErrors.length === 0
        ? '; changes were rolled back'
        : `; rollback errors: ${rollbackErrors.join('; ')}`
    throw new Error(`atomic write failed: ${errorMessage(error)}${suffix}`)
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function pruneEmptyDirectories(root: string): void {
  const rootStat = lstatSafe(root)
  if (rootStat === undefined || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return
  const walk = (directory: string): boolean => {
    let entries: import('node:fs').Dirent[]
    try {
      entries = readdirSync(directory, { withFileTypes: true })
    } catch {
      return false
    }
    let empty = true
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        const child = path.join(directory, entry.name)
        const childEmpty = walk(child)
        if (childEmpty) {
          try {
            rmdirSync(child)
          } catch {
            empty = false
          }
        } else {
          empty = false
        }
      } else {
        empty = false
      }
    }
    return empty
  }
  walk(root)
}

function lstatSafe(targetPath: string) {
  try {
    return lstatSync(targetPath)
  } catch {
    return undefined
  }
}

function isDirectory(targetPath: string): boolean {
  try {
    return statSync(targetPath).isDirectory()
  } catch {
    return false
  }
}

function listAssetFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string, prefix: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )
    for (const entry of entries) {
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const fullPath = path.join(directory, entry.name)
      if (entry.isDirectory()) walk(fullPath, relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  walk(root, '')
  return files.sort()
}

function listExistingFiles(root: string): string[] {
  const files: string[] = []
  const walk = (directory: string, prefix: string): void => {
    const entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) =>
      left.name.localeCompare(right.name),
    )
    for (const entry of entries) {
      const relative = prefix.length === 0 ? entry.name : `${prefix}/${entry.name}`
      const fullPath = path.join(directory, entry.name)
      if (entry.isSymbolicLink()) files.push(relative)
      else if (entry.isDirectory()) walk(fullPath, relative)
      else if (entry.isFile()) files.push(relative)
    }
  }
  walk(root, '')
  return files.sort()
}

function listRuleFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith('.md'))
    .map((entry) => entry.name)
    .sort()
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
