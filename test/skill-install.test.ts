import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const scriptPath = path.join(repoRoot, 'scripts', 'install-skill.mjs')
const skillRoot = path.join(repoRoot, 'skill', 'work-planning')

type RunResult = { code: number; stdout: string; stderr: string }

function run(args: string[], env?: NodeJS.ProcessEnv): Promise<RunResult> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [scriptPath, ...args],
      { encoding: 'utf8', env: env ?? process.env },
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

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await rm(dir, { recursive: true, force: true })
  }
})

describe('skill install', () => {
  it('validates frontmatter and stages the full skill into an isolated destination', async () => {
    const dest = await tempDir('skill-dest-')
    const missing = await run(['--dest', dest, '--check'])
    expect(missing.code).not.toBe(0)
    expect(missing.stdout).toContain('[NEEDS INSTALL]')
    expect(missing.stdout).toContain('work-planning')

    const installed = await run(['--dest', dest])
    expect(installed.code).toBe(0)
    expect(installed.stdout).toContain('[OK] work-planning')
    expect(installed.stdout).toContain('frontmatter validated')
    const target = path.join(dest, 'work-planning')
    expect(await readFile(path.join(target, 'SKILL.md'), 'utf8')).toContain('name: work-planning')
    for (const reference of ['planning', 'readiness', 'review', 'knowledge', 'recovery']) {
      expect(await readFile(path.join(target, 'references', `${reference}.md`), 'utf8')).toContain(
        '#',
      )
    }
    const checked = await run(['--dest', dest, '--check'])
    expect(checked.code).toBe(0)
    expect(checked.stdout).toContain('[OK] in sync')
    expect(checked.stdout).toContain('frontmatter validated')
  })

  it('installs into the shared ~/.agents/skills directory by default', async () => {
    const home = await tempDir('skill-home-')
    const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, USERPROFILE: home }
    delete env.AGENTS_SKILLS_DIR
    delete env.KILO_SKILLS_DIR
    const installed = await run([], env)
    expect(installed.code).toBe(0)
    const target = path.join(home, '.agents', 'skills', 'work-planning')
    expect(installed.stdout).toContain(`[OK] work-planning -> ${target}`)
    expect(await readFile(path.join(target, 'SKILL.md'), 'utf8')).toContain('name: work-planning')
    const checked = await run(['--check'], env)
    expect(checked.code).toBe(0)
    expect(checked.stdout).toContain('[OK] in sync')
  })

  it('honors AGENTS_SKILLS_DIR and lets --dest override it', async () => {
    const envDest = await tempDir('skill-env-dest-')
    const env = { ...process.env, AGENTS_SKILLS_DIR: envDest }
    const installed = await run([], env)
    expect(installed.code).toBe(0)
    expect(existsSync(path.join(envDest, 'work-planning', 'SKILL.md'))).toBe(true)

    const customDest = await tempDir('skill-custom-dest-')
    const overridden = await run(['--dest', customDest], env)
    expect(overridden.code).toBe(0)
    expect(existsSync(path.join(customDest, 'work-planning', 'SKILL.md'))).toBe(true)

    const missingValue = await run(['--dest'], env)
    expect(missingValue.code).not.toBe(0)
    expect(missingValue.stderr).toContain('--dest requires a value')
  })

  it('detects stale files in check mode and removes them on staged reinstall', async () => {
    const dest = await tempDir('skill-dest-')
    expect((await run(['--dest', dest])).code).toBe(0)
    const stale = path.join(dest, 'work-planning', 'references', 'obsolete.md')
    await writeFile(stale, 'stale', 'utf8')
    const checked = await run(['--dest', dest, '--check'])
    expect(checked.code).not.toBe(0)
    expect(checked.stdout).toContain('stale in target')
    expect(checked.stdout).toContain('obsolete.md')
    const reinstalled = await run(['--dest', dest])
    expect(reinstalled.code).toBe(0)
    expect(existsSync(stale)).toBe(false)
    expect((await run(['--dest', dest, '--check'])).code).toBe(0)
  })

  it('rejects malformed YAML and bad field types without writing any target', async () => {
    const cases: { label: string; frontmatter: string; expected: RegExp }[] = [
      {
        label: 'unquoted colon',
        frontmatter: '---\nname: bad-skill\ndescription: Foo: bar\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'empty folded block',
        frontmatter: '---\nname: bad-skill\ndescription: >-\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'empty double-quoted string',
        frontmatter: '---\nname: bad-skill\ndescription: ""\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'null description',
        frontmatter: '---\nname: bad-skill\ndescription: null\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'empty description',
        frontmatter: '---\nname: bad-skill\ndescription:\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'number description',
        frontmatter: '---\nname: bad-skill\ndescription: 123\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'boolean description',
        frontmatter: '---\nname: bad-skill\ndescription: true\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'flow collection description',
        frontmatter: '---\nname: bad-skill\ndescription: [a, b]\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'nested list description',
        frontmatter: '---\nname: bad-skill\ndescription:\n  - item\n---\n\n# Body\n',
        expected: /description/,
      },
      {
        label: 'number name',
        frontmatter: '---\nname: 123\ndescription: valid description\n---\n\n# Body\n',
        expected: /name/,
      },
    ]
    for (const fixture of cases) {
      const fixtureRoot = await tempDir('skill-source-')
      const dest = await tempDir('skill-dest-')
      const bad = path.join(fixtureRoot, 'bad-skill')
      await mkdir(bad, { recursive: true })
      await writeFile(path.join(bad, 'SKILL.md'), fixture.frontmatter, 'utf8')
      const result = await run(['--source', fixtureRoot, '--dest', dest])
      expect(result.code, fixture.label).not.toBe(0)
      expect(result.stderr, fixture.label).toContain('[FAIL]')
      expect(result.stderr, fixture.label).toContain('frontmatter')
      expect(result.stderr, fixture.label).toMatch(fixture.expected)
      expect(await readdir(dest), fixture.label).toEqual([])
    }
  })

  it('discovers a directory missing SKILL.md and fails before writing any target', async () => {
    const fixtureRoot = await tempDir('skill-source-')
    const dest = await tempDir('skill-dest-')
    const valid = path.join(fixtureRoot, 'aaa-valid')
    await mkdir(valid, { recursive: true })
    await writeFile(
      path.join(valid, 'SKILL.md'),
      '---\nname: aaa-valid\ndescription: valid skill description\n---\n\n# Valid\n',
      'utf8',
    )
    await mkdir(path.join(fixtureRoot, 'zzz-missing-skill'), { recursive: true })
    const result = await run(['--source', fixtureRoot, '--dest', dest])
    expect(result.code).not.toBe(0)
    expect(result.stderr).toContain('[FAIL]')
    expect(result.stderr).toContain('SKILL.md')
    expect(result.stderr).toContain('zzz-missing-skill')
    expect(await readdir(dest)).toEqual([])
  })

  it('rejects missing, mismatched or empty frontmatter without writing the destination', async () => {
    const fixtureRoot = await tempDir('skill-source-')
    const dest = await tempDir('skill-dest-')
    const bad = path.join(fixtureRoot, 'bad-skill')
    await mkdir(bad, { recursive: true })
    await writeFile(
      path.join(bad, 'SKILL.md'),
      '---\nname: other-name\ndescription: >\n  Some description.\n---\n\n# Body\n',
      'utf8',
    )
    const mismatch = await run(['--source', fixtureRoot, '--dest', dest])
    expect(mismatch.code).not.toBe(0)
    expect(mismatch.stderr).toContain('[FAIL]')
    expect(mismatch.stderr).toContain('frontmatter')
    expect(existsSync(path.join(dest, 'bad-skill'))).toBe(false)

    await writeFile(
      path.join(bad, 'SKILL.md'),
      '---\nname: bad-skill\n---\n\n# Missing description\n',
      'utf8',
    )
    const noDescription = await run(['--source', fixtureRoot, '--dest', dest])
    expect(noDescription.code).not.toBe(0)
    expect(noDescription.stderr).toContain('description')
    expect(existsSync(path.join(dest, 'bad-skill'))).toBe(false)

    await writeFile(path.join(bad, 'SKILL.md'), '# No frontmatter\n', 'utf8')
    const noFrontmatter = await run(['--source', fixtureRoot, '--dest', dest])
    expect(noFrontmatter.code).not.toBe(0)
    expect(noFrontmatter.stderr).toContain('frontmatter')
  })
})

describe('work-planning skill content', () => {
  it('keeps a compact core with on-demand references and no obsolete workflow mandates', async () => {
    const core = await readFile(path.join(skillRoot, 'SKILL.md'), 'utf8')
    expect(core.split('\n').length).toBeLessThan(160)
    expect(core).toContain('references/planning.md')
    expect(core).toContain('references/readiness.md')
    expect(core).toContain('references/review.md')
    expect(core).toContain('references/knowledge.md')
    expect(core).toContain('references/recovery.md')
    expect(core).not.toContain('references/ui.md')
    expect(core).toContain('session_resume')
    expect(core).toContain('session_close')
    expect(core).toContain('D4 conditional fallback')
    expect(core).toContain('HARNESS_PROFILE')
    expect(core).toContain('Rules ownership')
    expect(core).not.toContain('One task = one AI session')
    expect(core).not.toContain('one task per session')
    expect(core).not.toContain('If the MCP server is unavailable, fall back to file artifacts')
    expect(core).not.toContain('Per-task UI acceptance')

    const refs = await readdir(path.join(skillRoot, 'references'))
    expect(refs.sort()).toEqual([
      'knowledge.md',
      'planning.md',
      'readiness.md',
      'recovery.md',
      'review.md',
    ])
    const readiness = await readFile(path.join(skillRoot, 'references', 'readiness.md'), 'utf8')
    expect(readiness).toContain('D14')
    expect(readiness).toContain('readiness_set')
    const review = await readFile(path.join(skillRoot, 'references', 'review.md'), 'utf8')
    expect(review).toContain('D15')
    expect(review).toContain('verification-only')
    expect(review).toContain('review_start')
    expect(review).toContain('review_close')
    const recovery = await readFile(path.join(skillRoot, 'references', 'recovery.md'), 'utf8')
    expect(recovery).toContain('session_resume')
    expect(recovery).toContain('session_close')
    expect(recovery).toContain('session_log_add')
    expect(recovery).toContain('handoff_set')
    expect(recovery).toMatch(/Do \*\*not\*\* duplicate\s+startup\s+reads/)
    expect(recovery).toContain('D4 conditional file fallback')
    expect(recovery).toContain('unavailable')
  })
})
