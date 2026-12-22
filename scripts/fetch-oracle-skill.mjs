import { createHash, randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

export const ORACLE_SKILL_VERSION = '@tanstack/oracles@0.0.8'
export const ORACLE_SKILL_URL = `https://raw.githubusercontent.com/TanStack/oracles/${ORACLE_SKILL_VERSION}/packages/oracles/skills/oracles-explore/SKILL.md`
export const ORACLE_SKILL_SHA256 =
  'ed7558b630bb97de9950c9e457eaffc1a4da7524900f0f41f54be12db6ac59a2'

const SKILL_FILE = 'SKILL.md'
const PROVENANCE_FILE = 'provenance.json'
const PROVENANCE_FORMAT = 'mcp-project-memory-oracle-skill'

const args = process.argv.slice(2)

function argument(name) {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}

function has(name) {
  return args.includes(name)
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

function validateSkillText(text, url) {
  if (text.trim().length === 0) {
    throw new Error(`[FAIL] ${url} returned an empty body`)
  }
  if (!/oracle/i.test(text)) {
    throw new Error(`[FAIL] ${url} does not look like the Oracles skill (no "oracle" in the body)`)
  }
}

async function readValidCache(outDir, expected) {
  const skillPath = path.join(outDir, SKILL_FILE)
  const provenancePath = path.join(outDir, PROVENANCE_FILE)
  try {
    const [text, rawProvenance] = await Promise.all([
      readFile(skillPath, 'utf8'),
      readFile(provenancePath, 'utf8'),
    ])
    validateSkillText(text, skillPath)
    const digest = sha256(text)
    if (expected.sha256 !== null && digest !== expected.sha256) return null
    const parsed = JSON.parse(rawProvenance)
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null
    const provenance = parsed
    if (provenance.sha256 !== digest) return null
    if (provenance.tag !== expected.tag || provenance.url !== expected.url) return null
    if (
      typeof provenance.bytes !== 'number' ||
      provenance.bytes !== Buffer.byteLength(text, 'utf8')
    ) {
      return null
    }
    return { text, digest, provenance, skillPath, provenancePath }
  } catch {
    return null
  }
}

function injectedRenameFailure(label) {
  const requested = process.env.ORACLE_SKILL_TEST_FAIL_RENAME
  if (requested === undefined || requested.trim().length === 0) return
  if (
    requested
      .split(',')
      .map((entry) => entry.trim())
      .includes(label)
  ) {
    throw new Error(`injected rename failure for ${label}`)
  }
}

async function commitPair(outDir, text, provenance, expected) {
  await mkdir(outDir, { recursive: true })
  const token = `${process.pid}-${randomUUID()}`
  const destination = path.join(outDir, SKILL_FILE)
  const provenancePath = path.join(outDir, PROVENANCE_FILE)
  const provenanceText = `${JSON.stringify(provenance, null, 2)}\n`
  const skillTemp = path.join(outDir, `.${SKILL_FILE}.tmp-${token}`)
  const provTemp = path.join(outDir, `.${PROVENANCE_FILE}.tmp-${token}`)
  const skillBackup = path.join(outDir, `.${SKILL_FILE}.bak-${token}`)
  const provBackup = path.join(outDir, `.${PROVENANCE_FILE}.bak-${token}`)
  const hadSkill = existsSync(destination)
  const hadProv = existsSync(provenancePath)
  let backedSkill = false
  let backedProv = false
  let placedSkill = false
  let placedProv = false
  let touched = false
  try {
    await writeFile(skillTemp, text, 'utf8')
    await writeFile(provTemp, provenanceText, 'utf8')
    const stagedSkill = await readFile(skillTemp, 'utf8')
    const stagedProvenance = await readFile(provTemp, 'utf8')
    if (
      stagedSkill !== text ||
      sha256(stagedSkill) !== provenance.sha256 ||
      Buffer.byteLength(stagedSkill, 'utf8') !== provenance.bytes ||
      stagedProvenance !== provenanceText
    ) {
      throw new Error('staged cached pair failed verification')
    }
    touched = true
    if (hadSkill) {
      await rename(destination, skillBackup)
      backedSkill = true
    }
    if (hadProv) {
      await rename(provenancePath, provBackup)
      backedProv = true
    }
    injectedRenameFailure('skill')
    await rename(skillTemp, destination)
    placedSkill = true
    injectedRenameFailure('provenance')
    await rename(provTemp, provenancePath)
    placedProv = true
    const verified = await readValidCache(outDir, expected)
    if (verified === null) throw new Error('committed cached pair failed verification')
    if (backedSkill) await rm(skillBackup, { force: true }).catch(() => {})
    if (backedProv) await rm(provBackup, { force: true }).catch(() => {})
    return { destination, provenancePath }
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    const rollbackErrors = []
    if (placedSkill) {
      try {
        await rm(destination, { force: true })
      } catch (rollbackError) {
        rollbackErrors.push(
          `remove new SKILL.md: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        )
      }
    }
    if (placedProv) {
      try {
        await rm(provenancePath, { force: true })
      } catch (rollbackError) {
        rollbackErrors.push(
          `remove new provenance.json: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        )
      }
    }
    if (backedSkill) {
      try {
        if (existsSync(skillBackup)) await rename(skillBackup, destination)
        else rollbackErrors.push('missing SKILL.md backup')
      } catch (rollbackError) {
        rollbackErrors.push(
          `restore SKILL.md: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        )
      }
    }
    if (backedProv) {
      try {
        if (existsSync(provBackup)) await rename(provBackup, provenancePath)
        else rollbackErrors.push('missing provenance.json backup')
      } catch (rollbackError) {
        rollbackErrors.push(
          `restore provenance.json: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
        )
      }
    }
    await Promise.allSettled([rm(skillTemp, { force: true }), rm(provTemp, { force: true })])
    if (rollbackErrors.length > 0) {
      throw new Error(`${reason}; ROLLBACK FAILED: ${rollbackErrors.join('; ')}`)
    }
    const rollbackText = !touched
      ? 'existing cached pair left untouched'
      : hadSkill || hadProv
        ? 'previous cached pair restored'
        : 'no cached pair was published'
    throw new Error(`${reason}; ${rollbackText}; no mixed pair left`)
  }
}

async function download(url) {
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'cache-control': 'no-cache', pragma: 'no-cache' },
    })
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    throw new Error(`[UNAVAILABLE] could not download ${url}: ${reason}`)
  }
  if (!response.ok) {
    throw new Error(`[FAIL] ${url} returned HTTP ${response.status}`)
  }
  return response.text()
}

async function main() {
  const url = argument('--url') ?? ORACLE_SKILL_URL
  const tag = argument('--tag') ?? ORACLE_SKILL_VERSION
  const outDir = argument('--out') ?? path.join(tmpdir(), 'mcp-project-memory', 'oracles')
  const explicitSha = argument('--sha256')
  const print = has('--print')
  const refresh = has('--refresh')
  const offline = has('--offline')

  if (
    url === undefined ||
    tag === undefined ||
    outDir === undefined ||
    !/^https?:\/\//.test(url) ||
    outDir.trim().length === 0 ||
    tag.trim().length === 0
  ) {
    console.error(
      'usage: node scripts/fetch-oracle-skill.mjs [--url <url>] [--tag <version>] [--out <dir>] [--sha256 <hex>] [--refresh] [--offline] [--print]',
    )
    process.exit(2)
  }
  if (explicitSha !== undefined && !/^[0-9a-f]{64}$/i.test(explicitSha.trim())) {
    console.error('[FAIL] --sha256 must be a 64-character hex sha256 digest')
    process.exit(2)
  }

  const expected = {
    url,
    tag,
    sha256:
      explicitSha !== undefined
        ? explicitSha.trim().toLowerCase()
        : url === ORACLE_SKILL_URL
          ? ORACLE_SKILL_SHA256
          : null,
  }

  const cached = await readValidCache(outDir, expected)
  if (cached !== null && !refresh) {
    console.log(`[OK] oracle skill ${tag} from cache (offline-capable)`)
    console.log(
      `     -> ${cached.skillPath} (${Buffer.byteLength(cached.text, 'utf8')} bytes, sha256 ${cached.digest})`,
    )
    console.log(
      `     provenance ${cached.provenancePath}: ${tag}, fetched ${cached.provenance.fetchedAt}; pass --refresh to download again`,
    )
    if (print) {
      process.stdout.write(cached.text)
      if (!cached.text.endsWith('\n')) process.stdout.write('\n')
    }
    return
  }

  if (offline) {
    console.error(
      `[UNAVAILABLE] oracle skill ${tag} has no valid cached copy at ${path.join(outDir, SKILL_FILE)} (expected sha256 ${expected.sha256 ?? 'recorded digest'}) and --offline was requested; run without --offline or with --refresh when online`,
    )
    process.exit(1)
  }

  let text
  try {
    text = await download(url)
    validateSkillText(text, url)
    const digest = sha256(text)
    if (expected.sha256 !== null && digest !== expected.sha256) {
      throw new Error(`[FAIL] ${url} digest mismatch: expected ${expected.sha256}, got ${digest}`)
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const preserved =
      cached === null
        ? `no valid cached copy was written to ${outDir}`
        : `existing cached copy preserved at ${cached.skillPath}`
    console.error(`${message}; ${preserved}`)
    process.exit(1)
  }

  const bytes = Buffer.byteLength(text, 'utf8')
  const digest = sha256(text)
  const fetchedAt = new Date().toISOString()
  const provenance = {
    format: PROVENANCE_FORMAT,
    version: tag,
    tag,
    url,
    sha256: digest,
    bytes,
    fetchedAt,
  }
  let written
  try {
    written = await commitPair(outDir, text, provenance, expected)
  } catch (error) {
    console.error(
      `[FAIL] could not commit cached pair in ${outDir}: ${error instanceof Error ? error.message : String(error)}`,
    )
    process.exit(1)
  }

  console.log(`[OK] oracle skill ${tag} fetched from ${url}`)
  console.log(`     -> ${written.destination} (${bytes} bytes, sha256 ${digest})`)
  console.log(`     provenance ${written.provenancePath}: fetched ${fetchedAt}`)

  if (print) {
    process.stdout.write(text)
    if (!text.endsWith('\n')) process.stdout.write('\n')
  }
}

const invokedDirectly =
  process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href

if (invokedDirectly) {
  main().catch((error) => {
    console.error(
      `[FAIL] ${error instanceof Error ? error.message : String(error)}; previous cached copy was not replaced`,
    )
    process.exit(1)
  })
}
