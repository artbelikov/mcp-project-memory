import { execFile } from 'node:child_process'
import { existsSync, lstatSync, symlinkSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { afterEach, describe, expect, it } from 'vitest'
import { BEGIN_MARKER, END_MARKER, writeFileAtomic } from '../src/init.js'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const builtCli = path.join(repoRoot, 'dist', 'cli.js')
const sourceSkill = path.join(repoRoot, 'skill', 'work-planning')
const sourceRules = path.join(repoRoot, 'rules')

type RunResult = { code: number; stdout: string; stderr: string }

function runCli(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [builtCli, ...args],
      { encoding: 'utf8', cwd: options.cwd ?? repoRoot, env: options.env ?? process.env },
      (error, stdout, stderr) => {
        const code = error === null ? 0 : typeof error.code === 'number' ? error.code : 1
        resolve({ code, stdout, stderr })
      },
    )
  })
}

const tempDirs: string[] = []

async function tempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function isolatedEnv(home: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env }
  delete env.AGENTS_SKILLS_DIR
  delete env.KILO_SKILLS_DIR
  return { ...env, HOME: home, USERPROFILE: home, ...extra }
}

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

function countOccurrences(text: string, needle: string): number {
  let count = 0
  let index = 0
  while (true) {
    const found = text.indexOf(needle, index)
    if (found === -1) return count
    count += 1
    index = found + needle.length
  }
}

function createDirectoryLink(target: string, linkPath: string): void {
  symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir')
}

function tryCreateDirectoryLink(
  context: { skip: () => void },
  target: string,
  linkPath: string,
): boolean {
  try {
    createDirectoryLink(target, linkPath)
    return true
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code ?? ''
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP', 'UNKNOWN'].includes(code)) {
      context.skip()
      return false
    }
    throw error
  }
}

function stripBom(text: string): string {
  return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text
}

describe('cli init', () => {
  it('initializes a fresh project and home idempotently', async () => {
    const project = await tempDir('pm-init-project-')
    const home = await tempDir('pm-init-home-')
    const env = isolatedEnv(home)

    const first = await runCli(['init', '--project', project], { env })
    expect(first.code).toBe(0)
    expect(first.stdout).toContain(`[create] ${path.join(project, '.mcp.json')}`)
    expect(first.stdout).toContain(`[create] ${path.join(project, 'AGENTS.md')}`)
    expect(first.stdout).toContain('[create]')
    expect(first.stdout).toMatch(/Summary: 13 changed, 0 unchanged, 0 stale removed, 0 conflicts/)

    const config = JSON.parse(await readFile(path.join(project, '.mcp.json'), 'utf8')) as {
      mcpServers: Record<string, unknown>
    }
    expect(config).toEqual({
      mcpServers: {
        'project-memory': {
          command: 'npx',
          args: ['-y', 'mcp-project-memory'],
        },
      },
    })
    expect(JSON.stringify(config)).not.toContain(repoRoot)

    const installedSkill = path.join(home, '.agents', 'skills', 'work-planning')
    expect(await readFile(path.join(installedSkill, 'SKILL.md'), 'utf8')).toBe(
      await readFile(path.join(sourceSkill, 'SKILL.md'), 'utf8'),
    )
    for (const reference of ['knowledge', 'planning', 'readiness', 'recovery', 'review']) {
      expect(
        await readFile(path.join(installedSkill, 'references', `${reference}.md`), 'utf8'),
      ).toBe(await readFile(path.join(sourceSkill, 'references', `${reference}.md`), 'utf8'))
    }

    const ruleNames = (await readdir(sourceRules)).filter((name) => name.endsWith('.md')).sort()
    expect(ruleNames.length).toBeGreaterThan(0)
    expect((await readdir(path.join(project, '.agents', 'rules'))).sort()).toEqual(ruleNames)
    for (const name of ruleNames) {
      expect(await readFile(path.join(project, '.agents', 'rules', name), 'utf8')).toBe(
        await readFile(path.join(sourceRules, name), 'utf8'),
      )
    }

    const agents = await readFile(path.join(project, 'AGENTS.md'), 'utf8')
    expect(agents.startsWith(`${BEGIN_MARKER}\n`)).toBe(true)
    expect(agents.endsWith(`${END_MARKER}\n`)).toBe(true)
    expect(agents).not.toContain('\r\n')
    expect(countOccurrences(agents, BEGIN_MARKER)).toBe(1)
    expect(countOccurrences(agents, END_MARKER)).toBe(1)
    const blockLines = agents.trimEnd().split('\n')
    expect(blockLines.length).toBeGreaterThanOrEqual(35)
    expect(blockLines.length).toBeLessThanOrEqual(50)
    for (const required of [
      'source of truth',
      'session_resume',
      'task_get',
      'task_claim',
      'readiness_set',
      'review_start',
      'review_close',
      'session_close',
      'session_log_add',
      'decision_append',
      'fact_add',
      'handoff_set',
      'hotfix task',
      'blocked',
      'D4 conditional file fallback',
      'does not capture',
      '`.agents/rules/*.md`',
      '~/.agents/skills/work-planning/SKILL.md',
      'work-planning',
      'default profile is `core`',
      'read-only task views',
      'The store is the report',
    ]) {
      expect(agents).toContain(required)
    }

    const checked = await runCli(['init', '--check', '--project', project], { env })
    expect(checked.code).toBe(0)
    expect(checked.stdout).toContain('[ok]')
    expect(checked.stdout).toContain('0 out-of-sync, 0 stale, 13 ok, 0 conflicts')

    const before = {
      config: await readFile(path.join(project, '.mcp.json'), 'utf8'),
      agents: await readFile(path.join(project, 'AGENTS.md'), 'utf8'),
      skill: await readFile(path.join(installedSkill, 'SKILL.md'), 'utf8'),
      rule: await readFile(path.join(project, '.agents', 'rules', 'comments.md'), 'utf8'),
    }
    const second = await runCli(['init', '--project', project], { env })
    expect(second.code).toBe(0)
    expect(second.stdout).not.toContain('[create]')
    expect(second.stdout).not.toContain('[update]')
    expect(second.stdout).toContain('[skip]')
    expect(second.stdout).toMatch(/Summary: 0 changed, 13 unchanged, 0 stale removed, 0 conflicts/)
    expect(await readFile(path.join(project, '.mcp.json'), 'utf8')).toBe(before.config)
    expect(await readFile(path.join(project, 'AGENTS.md'), 'utf8')).toBe(before.agents)
    expect(await readFile(path.join(installedSkill, 'SKILL.md'), 'utf8')).toBe(before.skill)
    expect(await readFile(path.join(project, '.agents', 'rules', 'comments.md'), 'utf8')).toBe(
      before.rule,
    )
  }, 30_000)

  it('reports a fresh project as out of sync in --check mode without writing', async () => {
    const root = await tempDir('pm-init-check-')
    const project = path.join(root, 'new-project')
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })
    const env = isolatedEnv(home)
    const checked = await runCli(['init', '--check', '--project', project], { env })
    expect(checked.code).not.toBe(0)
    expect(checked.stdout).toContain('[out-of-sync]')
    expect(checked.stdout).toContain('13 out-of-sync, 0 stale, 0 ok, 0 conflicts')
    expect(existsSync(project)).toBe(false)
    expect(existsSync(path.join(home, '.agents'))).toBe(false)

    const initialized = await runCli(['init', '--project', project], { env })
    expect(initialized.code).toBe(0)
    const after = await runCli(['init', '--check', '--project', project], { env })
    expect(after.code).toBe(0)
    expect(after.stdout).toContain('0 out-of-sync, 0 stale, 13 ok, 0 conflicts')
  }, 30_000)

  it('writes nothing in dry-run mode', async () => {
    const root = await tempDir('pm-init-dry-')
    const project = path.join(root, 'new-project')
    const home = path.join(root, 'home')
    await mkdir(home, { recursive: true })
    const result = await runCli(['init', '--project', project, '--dry-run'], {
      env: isolatedEnv(home),
    })
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('dry-run, no files written')
    expect(result.stdout).toContain('[create]')
    expect(result.stdout).toContain(
      '13 planned changes, 0 planned removals, 0 unchanged, 0 conflicts',
    )
    expect(existsSync(project)).toBe(false)
    expect(existsSync(path.join(home, '.agents'))).toBe(false)
  })

  it('does not create an empty project directory when every target is skipped', async () => {
    const root = await tempDir('pm-init-none-')
    const project = path.join(root, 'no-project')
    const home = path.join(root, 'no-home')
    await mkdir(home, { recursive: true })
    const result = await runCli(
      ['init', '--project', project, '--no-config', '--no-skill', '--no-rules', '--no-agents-md'],
      { env: isolatedEnv(home) },
    )
    expect(result.code).toBe(0)
    expect(result.stdout).toContain('0 changed')
    expect(existsSync(project)).toBe(false)
    expect(existsSync(path.join(home, '.agents'))).toBe(false)
  })

  it('preserves existing AGENTS.md content, preserves CRLF, and handles duplicate or malformed markers', async () => {
    const project = await tempDir('pm-init-agents-')
    const home = await tempDir('pm-init-agents-home-')
    const env = isolatedEnv(home)
    const agentsPath = path.join(project, 'AGENTS.md')
    const prefix = '# Custom rules\r\n\r\nKeep this.\r\n\r\n'
    const suffix = '\r\n\r\nTail no newline'
    const existing = `${prefix}${BEGIN_MARKER}\r\nold content\r\n${END_MARKER}${suffix}`
    await writeFile(agentsPath, existing, 'utf8')
    const updated = await runCli(
      ['init', '--project', project, '--no-config', '--no-skill', '--no-rules'],
      { env },
    )
    expect(updated.code).toBe(0)
    expect(updated.stdout).toContain('[update]')
    const after = await readFile(agentsPath, 'utf8')
    expect(after.startsWith(prefix)).toBe(true)
    expect(after.endsWith(suffix)).toBe(true)
    expect(after).not.toContain('old content')
    expect(after.replace(/\r\n/g, '')).not.toContain('\n')
    expect(countOccurrences(after, BEGIN_MARKER)).toBe(1)
    expect(countOccurrences(after, END_MARKER)).toBe(1)

    const skipped = await runCli(
      ['init', '--project', project, '--no-config', '--no-skill', '--no-rules'],
      { env },
    )
    expect(skipped.code).toBe(0)
    expect(skipped.stdout).toContain('[skip]')

    const noMarkerProject = await tempDir('pm-init-agents-append-')
    const noMarkerPath = path.join(noMarkerProject, 'AGENTS.md')
    const original = '# Existing\nNo markers here'
    await writeFile(noMarkerPath, original, 'utf8')
    const appended = await runCli(
      ['init', '--project', noMarkerProject, '--no-config', '--no-skill', '--no-rules'],
      { env },
    )
    expect(appended.code).toBe(0)
    const appendedContent = await readFile(noMarkerPath, 'utf8')
    expect(appendedContent.startsWith(original)).toBe(true)
    expect(countOccurrences(appendedContent, BEGIN_MARKER)).toBe(1)

    const duplicateProject = await tempDir('pm-init-agents-dup-')
    const duplicatePath = path.join(duplicateProject, 'AGENTS.md')
    const head = 'head\n'
    const middle = '\nmiddle\n'
    const tail = '\ntail'
    const duplicate = `${head}${BEGIN_MARKER}\nold\n${END_MARKER}${middle}${BEGIN_MARKER}\nold\n${END_MARKER}${tail}`
    await writeFile(duplicatePath, duplicate, 'utf8')
    const collapsed = await runCli(
      ['init', '--project', duplicateProject, '--no-config', '--no-skill', '--no-rules'],
      { env },
    )
    expect(collapsed.code).toBe(0)
    const collapsedContent = await readFile(duplicatePath, 'utf8')
    expect(collapsedContent.startsWith(head)).toBe(true)
    expect(collapsedContent).toContain(middle)
    expect(collapsedContent.endsWith(tail)).toBe(true)
    expect(countOccurrences(collapsedContent, BEGIN_MARKER)).toBe(1)

    const malformedProject = await tempDir('pm-init-agents-bad-')
    const malformedPath = path.join(malformedProject, 'AGENTS.md')
    const malformed = `${BEGIN_MARKER}\nno end marker\n`
    await writeFile(malformedPath, malformed, 'utf8')
    const failed = await runCli(
      ['init', '--project', malformedProject, '--no-config', '--no-skill', '--no-rules'],
      { env },
    )
    expect(failed.code).not.toBe(0)
    expect(failed.stdout).toContain('[conflict]')
    expect(failed.stdout).toContain('manually')
    expect(failed.stdout).not.toContain('--force')
    expect(await readFile(malformedPath, 'utf8')).toBe(malformed)
  }, 30_000)

  it('preflights conflicts before writing, reports conflicts, and overwrites only with --force', async () => {
    const project = await tempDir('pm-init-conflict-')
    const home = await tempDir('pm-init-conflict-home-')
    const env = isolatedEnv(home)
    expect((await runCli(['init', '--project', project], { env })).code).toBe(0)
    const configPath = path.join(project, '.mcp.json')
    const skillFile = path.join(home, '.agents', 'skills', 'work-planning', 'SKILL.md')
    const ruleFile = path.join(project, '.agents', 'rules', 'comments.md')
    const sourceSkillText = await readFile(path.join(sourceSkill, 'SKILL.md'), 'utf8')
    const sourceRuleText = await readFile(path.join(sourceRules, 'comments.md'), 'utf8')
    await writeFile(skillFile, 'tampered skill', 'utf8')
    await writeFile(ruleFile, 'tampered rule', 'utf8')
    await rm(configPath, { force: true })

    const conflicted = await runCli(['init', '--project', project], { env })
    expect(conflicted.code).not.toBe(0)
    expect(conflicted.stdout).toContain(`[conflict] ${skillFile}`)
    expect(conflicted.stdout).toContain(`[conflict] ${ruleFile}`)
    expect(conflicted.stdout).toContain('Re-run with --force')
    expect(existsSync(configPath)).toBe(false)
    expect(await readFile(skillFile, 'utf8')).toBe('tampered skill')
    expect(await readFile(ruleFile, 'utf8')).toBe('tampered rule')

    const dryRun = await runCli(['init', '--dry-run', '--project', project], { env })
    expect(dryRun.code).not.toBe(0)
    expect(dryRun.stdout).toContain(`[conflict] ${skillFile}`)
    expect(existsSync(configPath)).toBe(false)
    expect(await readFile(skillFile, 'utf8')).toBe('tampered skill')

    const checked = await runCli(['init', '--check', '--project', project], { env })
    expect(checked.code).not.toBe(0)
    expect(checked.stdout).toContain(`[conflict] ${skillFile}`)
    expect(checked.stdout).toContain(`[conflict] ${ruleFile}`)

    const forced = await runCli(['init', '--force', '--project', project], { env })
    expect(forced.code).toBe(0)
    expect(forced.stdout).toContain(`[create] ${configPath}`)
    expect(forced.stdout).toContain(`[update] ${skillFile}`)
    expect(forced.stdout).toContain(`[update] ${ruleFile}`)
    expect(existsSync(configPath)).toBe(true)
    expect(await readFile(skillFile, 'utf8')).toBe(sourceSkillText)
    expect(await readFile(ruleFile, 'utf8')).toBe(sourceRuleText)
    expect((await runCli(['init', '--project', project], { env })).code).toBe(0)
    expect((await runCli(['init', '--check', '--project', project], { env })).code).toBe(0)
  }, 30_000)

  it('detects and removes stale files in the installed skill directory without touching rules directory extras', async () => {
    const project = await tempDir('pm-init-stale-')
    const home = await tempDir('pm-init-stale-home-')
    const env = isolatedEnv(home)
    expect((await runCli(['init', '--project', project], { env })).code).toBe(0)
    const skillRoot = path.join(home, '.agents', 'skills', 'work-planning')
    const obsolete = path.join(skillRoot, 'references', 'obsolete.md')
    const nestedDir = path.join(skillRoot, 'extra')
    const nestedFile = path.join(nestedDir, 'old.txt')
    await writeFile(obsolete, 'stale reference', 'utf8')
    await mkdir(nestedDir, { recursive: true })
    await writeFile(nestedFile, 'stale nested', 'utf8')
    const customRule = path.join(project, '.agents', 'rules', 'custom.md')
    await writeFile(customRule, 'custom rule', 'utf8')

    const checked = await runCli(['init', '--check', '--project', project], { env })
    expect(checked.code).not.toBe(0)
    expect(checked.stdout).toContain(`[stale] ${obsolete}`)
    expect(checked.stdout).toContain(`[stale] ${nestedFile}`)
    expect(checked.stdout).toContain('0 out-of-sync, 2 stale, 13 ok, 0 conflicts')
    expect(existsSync(obsolete)).toBe(true)

    const dryRun = await runCli(['init', '--dry-run', '--project', project], { env })
    expect(dryRun.code).not.toBe(0)
    expect(dryRun.stdout).toContain(`[stale] ${obsolete}`)
    expect(dryRun.stdout).toContain(
      '0 planned changes, 2 planned removals, 13 unchanged, 0 conflicts',
    )
    expect(existsSync(obsolete)).toBe(true)

    const cleaned = await runCli(['init', '--project', project], { env })
    expect(cleaned.code).toBe(0)
    expect(cleaned.stdout).toContain(`[stale] ${obsolete}: removed stale file`)
    expect(cleaned.stdout).toContain('2 changed, 13 unchanged, 2 stale removed, 0 conflicts')
    expect(existsSync(obsolete)).toBe(false)
    expect(existsSync(nestedFile)).toBe(false)
    expect(existsSync(nestedDir)).toBe(false)
    expect(existsSync(path.join(skillRoot, 'references'))).toBe(true)
    expect(await readFile(customRule, 'utf8')).toBe('custom rule')
    expect((await runCli(['init', '--check', '--project', project], { env })).code).toBe(0)
  }, 30_000)

  it('merges MCP config entries without dropping user keys and enforces profile semantics', async () => {
    const project = await tempDir('pm-init-config-')
    const home = await tempDir('pm-init-config-home-')
    const env = isolatedEnv(home)
    const configPath = path.join(project, '.mcp.json')
    await mkdir(project, { recursive: true })
    const originalText = JSON.stringify(
      {
        customKey: { keep: true },
        mcpServers: {
          other: { command: 'other-server', args: ['--flag'] },
          'project-memory': {
            command: 'node',
            args: ['server.js'],
            env: { DATA_DIR: 'C:/data', EXTRA: '1', HARNESS_PROFILE: 'strict' },
            customFlag: true,
          },
        },
      },
      null,
      2,
    )
    await writeFile(configPath, originalText, 'utf8')
    const args = ['init', '--project', project, '--no-skill', '--no-rules', '--no-agents-md']
    const conflicted = await runCli(args, { env })
    expect(conflicted.code).not.toBe(0)
    expect(conflicted.stdout).toContain('[conflict]')
    expect(conflicted.stdout).toContain('command/args differ from the managed default')
    expect(await readFile(configPath, 'utf8')).toBe(originalText)

    const forced = await runCli([...args, '--force'], { env })
    expect(forced.code).toBe(0)
    expect(forced.stdout).toContain('[update]')
    const afterForce = JSON.parse(await readFile(configPath, 'utf8')) as {
      customKey: unknown
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(afterForce.customKey).toEqual({ keep: true })
    expect(afterForce.mcpServers.other).toEqual({ command: 'other-server', args: ['--flag'] })
    expect(afterForce.mcpServers['project-memory']).toEqual({
      command: 'npx',
      args: ['-y', 'mcp-project-memory'],
      env: { DATA_DIR: 'C:/data', EXTRA: '1', HARNESS_PROFILE: 'strict' },
      customFlag: true,
    })

    const profiled = await runCli([...args, '--profile', 'development'], { env })
    expect(profiled.code).toBe(0)
    const afterProfile = JSON.parse(await readFile(configPath, 'utf8')) as {
      customKey: unknown
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(afterProfile.mcpServers['project-memory']).toEqual({
      command: 'npx',
      args: ['-y', 'mcp-project-memory'],
      env: { DATA_DIR: 'C:/data', EXTRA: '1', HARNESS_PROFILE: 'development' },
      customFlag: true,
    })
    expect(afterProfile.customKey).toEqual({ keep: true })
    expect(afterProfile.mcpServers.other).toEqual({ command: 'other-server', args: ['--flag'] })

    const repeat = await runCli([...args, '--profile', 'development'], { env })
    expect(repeat.code).toBe(0)
    expect(repeat.stdout).toContain('[skip]')
    const withoutProfile = await runCli(args, { env })
    expect(withoutProfile.code).toBe(0)
    expect(withoutProfile.stdout).toContain('[skip]')
    const stillProfiled = JSON.parse(await readFile(configPath, 'utf8')) as {
      mcpServers: Record<string, { env?: Record<string, string> }>
    }
    expect(stillProfiled.mcpServers['project-memory']?.env).toEqual({
      DATA_DIR: 'C:/data',
      EXTRA: '1',
      HARNESS_PROFILE: 'development',
    })

    for (const profileArgs of [
      ['--profile', '   '],
      ['--profile='],
      ['--profile', 'not-a-profile'],
    ]) {
      const invalidProfile = await runCli([...args, ...profileArgs], { env })
      expect(invalidProfile.code).not.toBe(0)
      expect(invalidProfile.stderr).toContain('profile')
    }

    const otherProject = await tempDir('pm-init-config-other-')
    const otherConfig = path.join(otherProject, '.mcp.json')
    await writeFile(
      otherConfig,
      JSON.stringify({ rootKey: 1, mcpServers: { other: { command: 'x' } } }),
      'utf8',
    )
    const added = await runCli(
      ['init', '--project', otherProject, '--no-skill', '--no-rules', '--no-agents-md'],
      { env },
    )
    expect(added.code).toBe(0)
    const merged = JSON.parse(await readFile(otherConfig, 'utf8')) as {
      rootKey: unknown
      mcpServers: Record<string, unknown>
    }
    expect(merged.rootKey).toBe(1)
    expect(merged.mcpServers.other).toEqual({ command: 'x' })
    expect(merged.mcpServers['project-memory']).toEqual({
      command: 'npx',
      args: ['-y', 'mcp-project-memory'],
    })

    const freshProfiled = await tempDir('pm-init-config-fresh-profile-')
    const freshResult = await runCli(
      [
        'init',
        '--profile',
        'strict',
        '--project',
        freshProfiled,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(freshResult.code).toBe(0)
    const freshConfig = JSON.parse(
      await readFile(path.join(freshProfiled, '.mcp.json'), 'utf8'),
    ) as { mcpServers: Record<string, { env?: Record<string, string> }> }
    expect(freshConfig.mcpServers['project-memory']?.env).toEqual({ HARNESS_PROFILE: 'strict' })
  }, 30_000)

  it('supports client targets, custom config paths, --no-config, invalid JSON backup, and BOM configs', async () => {
    const home = await tempDir('pm-init-targets-home-')
    const env = isolatedEnv(home)

    const cursorProject = await tempDir('pm-init-cursor-')
    const cursor = await runCli(
      [
        'init',
        '--client',
        'cursor',
        '--project',
        cursorProject,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(cursor.code).toBe(0)
    expect(existsSync(path.join(cursorProject, '.cursor', 'mcp.json'))).toBe(true)
    expect(existsSync(path.join(cursorProject, '.mcp.json'))).toBe(false)

    const genericProject = await tempDir('pm-init-generic-')
    const generic = await runCli(
      [
        'init',
        '--client',
        'generic',
        '--profile',
        'strict',
        '--project',
        genericProject,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(generic.code).toBe(0)
    const genericConfig = JSON.parse(
      await readFile(path.join(genericProject, '.mcp.json'), 'utf8'),
    ) as { mcpServers: Record<string, { env?: Record<string, string> }> }
    expect(genericConfig.mcpServers['project-memory']?.env).toEqual({ HARNESS_PROFILE: 'strict' })

    const customProject = await tempDir('pm-init-custom-config-')
    const custom = await runCli(
      [
        'init',
        '--config',
        'config/mcp.json',
        '--project',
        customProject,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(custom.code).toBe(0)
    expect(existsSync(path.join(customProject, 'config', 'mcp.json'))).toBe(true)
    expect(existsSync(path.join(customProject, '.mcp.json'))).toBe(false)

    const noConfigProject = await tempDir('pm-init-noconfig-')
    const noConfig = await runCli(
      [
        'init',
        '--no-config',
        '--project',
        noConfigProject,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(noConfig.code).toBe(0)
    expect(existsSync(path.join(noConfigProject, '.mcp.json'))).toBe(false)

    const invalidProject = await tempDir('pm-init-invalid-json-')
    const invalidPath = path.join(invalidProject, '.mcp.json')
    await writeFile(invalidPath, '{not json', 'utf8')
    const invalid = await runCli(
      ['init', '--project', invalidProject, '--no-skill', '--no-rules', '--no-agents-md'],
      { env },
    )
    expect(invalid.code).not.toBe(0)
    expect(invalid.stdout).toContain('[conflict]')
    expect(invalid.stdout).toContain('not valid JSON')
    expect(existsSync(`${invalidPath}.bak`)).toBe(false)
    expect(await readFile(invalidPath, 'utf8')).toBe('{not json')
    const repaired = await runCli(
      [
        'init',
        '--force',
        '--project',
        invalidProject,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(repaired.code).toBe(0)
    expect(repaired.stdout).toContain('backup at')
    expect(await readFile(`${invalidPath}.bak`, 'utf8')).toBe('{not json')
    expect(
      (JSON.parse(await readFile(invalidPath, 'utf8')) as { mcpServers: Record<string, unknown> })
        .mcpServers['project-memory'],
    ).toEqual({ command: 'npx', args: ['-y', 'mcp-project-memory'] })

    const bomProject = await tempDir('pm-init-bom-')
    const bomPath = path.join(bomProject, '.mcp.json')
    const bomConfig = {
      customKey: { keep: true },
      mcpServers: {
        other: { command: 'other' },
        'project-memory': {
          command: 'npx',
          args: ['-y', 'mcp-project-memory'],
          env: { DATA_DIR: '/x', EXTRA: '1' },
          customFlag: true,
        },
      },
    }
    await writeFile(bomPath, `\uFEFF${JSON.stringify(bomConfig, null, 2)}\n`, 'utf8')
    const bomSkip = await runCli(
      ['init', '--project', bomProject, '--no-skill', '--no-rules', '--no-agents-md'],
      { env },
    )
    expect(bomSkip.code).toBe(0)
    expect(bomSkip.stdout).toContain('[skip]')
    expect((await readFile(bomPath, 'utf8')).charCodeAt(0)).toBe(0xfeff)
    const bomMerge = await runCli(
      [
        'init',
        '--profile',
        'development',
        '--project',
        bomProject,
        '--no-skill',
        '--no-rules',
        '--no-agents-md',
      ],
      { env },
    )
    expect(bomMerge.code).toBe(0)
    const bomText = await readFile(bomPath, 'utf8')
    expect(bomText.charCodeAt(0)).not.toBe(0xfeff)
    const bomMerged = JSON.parse(stripBom(bomText)) as {
      customKey: unknown
      mcpServers: Record<string, Record<string, unknown>>
    }
    expect(bomMerged.customKey).toEqual({ keep: true })
    expect(bomMerged.mcpServers.other).toEqual({ command: 'other' })
    expect(bomMerged.mcpServers['project-memory']).toEqual({
      command: 'npx',
      args: ['-y', 'mcp-project-memory'],
      env: { DATA_DIR: '/x', EXTRA: '1', HARNESS_PROFILE: 'development' },
      customFlag: true,
    })
    const bomCheck = await runCli(
      ['init', '--check', '--project', bomProject, '--no-skill', '--no-rules', '--no-agents-md'],
      { env },
    )
    expect(bomCheck.code).toBe(0)
  }, 30_000)

  it('honors skills-dir, AGENTS_SKILLS_DIR precedence, and custom rules/AGENTS targets in the block', async () => {
    const project = await tempDir('pm-init-custom-targets-')
    const home = await tempDir('pm-init-custom-home-')
    const explicitSkills = await tempDir('pm-init-skills-')
    const envSkills = await tempDir('pm-init-env-skills-')
    const env = isolatedEnv(home, { AGENTS_SKILLS_DIR: envSkills })
    const fromEnv = await runCli(['init', '--project', project], { env })
    expect(fromEnv.code).toBe(0)
    expect(existsSync(path.join(envSkills, 'work-planning', 'SKILL.md'))).toBe(true)
    expect(existsSync(path.join(home, '.agents'))).toBe(false)

    const overridden = await runCli(
      ['init', '--project', project, '--skills-dir', explicitSkills],
      { env },
    )
    expect(overridden.code).toBe(0)
    expect(existsSync(path.join(explicitSkills, 'work-planning', 'SKILL.md'))).toBe(true)

    const customProject = await tempDir('pm-init-custom-other-')
    const custom = await runCli(
      [
        'init',
        '--project',
        customProject,
        '--skills-dir',
        explicitSkills,
        '--rules-dir',
        'docs/rules',
        '--agents-md',
        'docs/AGENTS.md',
      ],
      { env },
    )
    expect(custom.code).toBe(0)
    expect(existsSync(path.join(customProject, 'docs', 'rules', 'comments.md'))).toBe(true)
    const customAgents = path.join(customProject, 'docs', 'AGENTS.md')
    expect(existsSync(customAgents)).toBe(true)
    expect(existsSync(path.join(customProject, '.agents'))).toBe(false)
    const agentsContent = await readFile(customAgents, 'utf8')
    const skillDisplay = path
      .join(explicitSkills, 'work-planning', 'SKILL.md')
      .split(path.sep)
      .join('/')
    expect(agentsContent).toContain(`\`${skillDisplay}\``)
    expect(agentsContent).toContain('`docs/rules/*.md`')
    expect(agentsContent).not.toContain('{{WORK_PLANNING_SKILL_PATH}}')
    expect(agentsContent).not.toContain('{{RULES_GLOB}}')
    expect(agentsContent).not.toContain('`.agents/rules/*.md`')
  }, 30_000)

  it('rejects unsafe lexical paths and invalid options', async () => {
    const project = await tempDir('pm-init-safe-')
    const home = await tempDir('pm-init-safe-home-')
    const env = isolatedEnv(home)
    const escapeConfig = path.resolve(project, '..', 'pm-escape-config.json')
    const escapeRules = path.resolve(project, '..', 'pm-escape-rules')
    const escapeAgents = path.resolve(project, '..', 'pm-escape-AGENTS.md')
    for (const [args, label] of [
      [
        [
          'init',
          '--project',
          project,
          '--config',
          '../pm-escape-config.json',
          '--no-skill',
          '--no-rules',
          '--no-agents-md',
        ],
        '--config',
      ],
      [
        [
          'init',
          '--project',
          project,
          '--rules-dir',
          '..\\pm-escape-rules',
          '--no-config',
          '--no-skill',
          '--no-agents-md',
        ],
        '--rules-dir',
      ],
      [
        [
          'init',
          '--project',
          project,
          '--agents-md',
          '../pm-escape-AGENTS.md',
          '--no-config',
          '--no-skill',
          '--no-rules',
        ],
        '--agents-md',
      ],
    ] as [string[], string][]) {
      const result = await runCli(args, { env })
      expect(result.code, label).toBe(1)
      expect(result.stderr, label).toContain(`${label} must stay inside the project directory`)
    }
    expect(existsSync(escapeConfig)).toBe(false)
    expect(existsSync(escapeRules)).toBe(false)
    expect(existsSync(escapeAgents)).toBe(false)

    for (const args of [
      ['init', '--config'],
      ['init', '--project'],
      ['init', '--client', 'unknown'],
      ['init', '--profile', 'unknown'],
      ['init', '--profile', '   '],
      ['init', '--profile='],
      ['init', '--bogus'],
      ['init', 'positional'],
    ]) {
      const result = await runCli(args, { env })
      expect(result.code).not.toBe(0)
      expect(result.stderr).toContain('[FAIL]')
    }

    const filePath = path.join(project, 'not-a-dir')
    await writeFile(filePath, 'x', 'utf8')
    const notDir = await runCli(['init', '--project', filePath], { env })
    expect(notDir.code).not.toBe(0)
    expect(notDir.stderr).toContain('not a directory')

    const invalidClient = await runCli(['init', '--client', 'unknown'], { env })
    expect(invalidClient.stderr).toContain('--client')
    const invalidProfile = await runCli(['init', '--profile', 'unknown'], { env })
    expect(invalidProfile.stderr).toContain('HARNESS_PROFILE')
    const whitespaceProfile = await runCli(['init', '--profile', '   '], { env })
    expect(whitespaceProfile.stderr).toContain('non-empty profile')
  }, 30_000)

  it('rejects symlink or junction ancestors for project-local targets even with --force', async (context) => {
    const home = await tempDir('pm-init-link-home-')
    const env = isolatedEnv(home)
    const projectOne = await tempDir('pm-init-link-project-')
    const outsideOne = await tempDir('pm-init-link-outside-')
    if (!tryCreateDirectoryLink(context, outsideOne, path.join(projectOne, '.cursor'))) {
      return
    }
    const cursorArgs = [
      'init',
      '--client',
      'cursor',
      '--project',
      projectOne,
      '--no-skill',
      '--no-rules',
      '--no-agents-md',
    ]
    const cursorFailed = await runCli(cursorArgs, { env })
    expect(cursorFailed.code).toBe(1)
    expect(cursorFailed.stderr).toMatch(/symlink or junction/)
    expect(await readdir(outsideOne)).toEqual([])
    const cursorForced = await runCli([...cursorArgs, '--force'], { env })
    expect(cursorForced.code).toBe(1)
    expect(cursorForced.stderr).toMatch(/symlink or junction/)
    expect(await readdir(outsideOne)).toEqual([])
    expect(lstatSync(path.join(projectOne, '.cursor')).isSymbolicLink()).toBe(true)

    const projectTwo = await tempDir('pm-init-link-project2-')
    const outsideTwo = await tempDir('pm-init-link-outside2-')
    if (!tryCreateDirectoryLink(context, outsideTwo, path.join(projectTwo, '.agents'))) {
      return
    }
    const rulesArgs = [
      'init',
      '--project',
      projectTwo,
      '--no-config',
      '--no-skill',
      '--no-agents-md',
    ]
    const rulesFailed = await runCli(rulesArgs, { env })
    expect(rulesFailed.code).toBe(1)
    expect(rulesFailed.stderr).toMatch(/symlink or junction/)
    expect(await readdir(outsideTwo)).toEqual([])
    const rulesForced = await runCli([...rulesArgs, '--force'], { env })
    expect(rulesForced.code).toBe(1)
    expect(await readdir(outsideTwo)).toEqual([])
  }, 30_000)

  it('replaces final non-regular file targets only with --force', async () => {
    const project = await tempDir('pm-init-nonregular-')
    const home = await tempDir('pm-init-nonregular-home-')
    const env = isolatedEnv(home)
    const agentsPath = path.join(project, 'AGENTS.md')
    await mkdir(agentsPath, { recursive: true })
    const args = ['init', '--project', project, '--no-config', '--no-skill', '--no-rules']
    const conflicted = await runCli(args, { env })
    expect(conflicted.code).toBe(1)
    expect(conflicted.stdout).toContain('[conflict]')
    expect(lstatSync(agentsPath).isDirectory()).toBe(true)
    const forced = await runCli([...args, '--force'], { env })
    expect(forced.code).toBe(0)
    expect(lstatSync(agentsPath).isFile()).toBe(true)
    expect(await readFile(agentsPath, 'utf8')).toContain(BEGIN_MARKER)
  })

  it('writes files atomically and cleans temporary files on failure', async () => {
    const directory = await tempDir('pm-init-atomic-')
    const target = path.join(directory, 'state.json')
    await writeFile(target, 'old', 'utf8')
    writeFileAtomic(target, 'new')
    expect(await readFile(target, 'utf8')).toBe('new')
    expect(await readdir(directory)).toEqual(['state.json'])

    const blockedTarget = path.join(directory, 'as-directory')
    await mkdir(blockedTarget)
    expect(() => writeFileAtomic(blockedTarget, 'data')).toThrow()
    expect(lstatSync(blockedTarget).isDirectory()).toBe(true)
    expect((await readdir(directory)).sort()).toEqual(['as-directory', 'state.json'])
  })

  it('prints help and version, supports init --version, and delegates no-argument invocation to stdio', async () => {
    const pkg = JSON.parse(await readFile(path.join(repoRoot, 'package.json'), 'utf8')) as {
      version: string
    }
    const mainHelp = await runCli(['--help'])
    expect(mainHelp.code).toBe(0)
    expect(mainHelp.stdout).toContain('Usage:')
    expect(mainHelp.stdout).toContain('mcp-project-memory init')
    const initHelp = await runCli(['init', '--help'])
    expect(initHelp.code).toBe(0)
    for (const flag of [
      '--project',
      '--config',
      '--client',
      '--profile',
      '--skills-dir',
      '--rules-dir',
      '--agents-md',
      '--dry-run',
      '--check',
      '--force',
      '--no-config',
      '--no-skill',
      '--no-rules',
      '--no-agents-md',
      '--version',
    ]) {
      expect(initHelp.stdout).toContain(flag)
    }
    const version = await runCli(['--version'])
    expect(version.code).toBe(0)
    expect(version.stdout.trim()).toBe(pkg.version)
    const initVersion = await runCli(['init', '--version'])
    expect(initVersion.code).toBe(0)
    expect(initVersion.stdout.trim()).toBe(pkg.version)
    const unknown = await runCli(['unknown-command'])
    expect(unknown.code).not.toBe(0)
    expect(unknown.stderr).toContain('unknown command')

    const dataDir = await tempDir('pm-init-stdio-')
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [builtCli],
      cwd: repoRoot,
      env: { DATA_DIR: dataDir },
      stderr: 'pipe',
    })
    const client = new Client({ name: 'init-test-client', version: '0.0.0' })
    try {
      await client.connect(transport)
      expect(client.getServerVersion()).toMatchObject({ version: pkg.version })
      const tools = await client.listTools()
      expect(tools.tools).toHaveLength(20)
    } finally {
      await client.close().catch(() => {})
      await transport.close().catch(() => {})
    }
  }, 30_000)

  it('performs init without making network calls', async () => {
    const project = await tempDir('pm-init-offline-')
    const home = await tempDir('pm-init-offline-home-')
    const preload = path.join(home, 'block-network.mjs')
    await writeFile(
      preload,
      [
        "import net from 'node:net'",
        "import tls from 'node:tls'",
        "const fail = () => { throw new Error('network disabled in test') }",
        'net.connect = fail',
        'net.Socket.prototype.connect = fail',
        'tls.connect = fail',
        'globalThis.fetch = fail',
        '',
      ].join('\n'),
      'utf8',
    )
    const existingOptions = process.env.NODE_OPTIONS?.trim()
    const importFlag = `--import=${pathToFileURL(preload).href}`
    const nodeOptions = existingOptions ? `${existingOptions} ${importFlag}` : importFlag
    const env = isolatedEnv(home, { NODE_OPTIONS: nodeOptions })
    const result = await runCli(['init', '--project', project], { env })
    expect(result.code).toBe(0)
    expect(existsSync(path.join(project, '.mcp.json'))).toBe(true)
    expect(existsSync(path.join(project, 'AGENTS.md'))).toBe(true)
    expect(existsSync(path.join(home, '.agents', 'skills', 'work-planning', 'SKILL.md'))).toBe(true)
  }, 30_000)
})
