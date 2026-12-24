import { randomUUID } from 'node:crypto'
import {
  cpSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
} from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const scriptDir = path.dirname(fileURLToPath(import.meta.url))
const defaultSkillRoot = path.resolve(scriptDir, '..', 'skill')

const args = process.argv.slice(2)
const checkOnly = args.includes('--check')
function argument(name) {
  const index = args.indexOf(name)
  if (index === -1) return undefined
  const value = args[index + 1]
  if (value === undefined || value.startsWith('--')) {
    console.error(`[FAIL] ${name} requires a value`)
    process.exit(2)
  }
  return value
}
const customDest = argument('--dest')
const customSource = argument('--source')
const skillRoot = customSource === undefined ? defaultSkillRoot : path.resolve(customSource)
const skillsDir =
  customDest ?? process.env.AGENTS_SKILLS_DIR ?? path.join(homedir(), '.agents', 'skills')

if (!existsSync(skillRoot)) {
  console.error(`[FAIL] skill source directory does not exist: ${skillRoot}`)
  process.exit(2)
}

function yamlError(lineNo, key, message) {
  return new Error(`frontmatter YAML error at line ${lineNo} for "${key}": ${message}`)
}

function parseQuotedDouble(raw, key, lineNo) {
  let end = -1
  for (let index = 1; index < raw.length; index += 1) {
    const char = raw[index]
    if (char === '\\') {
      index += 1
      continue
    }
    if (char === '"') {
      end = index
      break
    }
  }
  if (end === -1) throw yamlError(lineNo, key, 'unterminated double-quoted string')
  const rest = raw.slice(end + 1).trim()
  if (rest.length > 0 && !rest.startsWith('#')) {
    throw yamlError(lineNo, key, 'unexpected content after double-quoted string')
  }
  try {
    return JSON.parse(raw.slice(0, end + 1))
  } catch {
    throw yamlError(lineNo, key, 'invalid double-quoted string')
  }
}

function parseQuotedSingle(raw, key, lineNo) {
  let value = ''
  let index = 1
  let closed = false
  while (index < raw.length) {
    const char = raw[index]
    if (char === "'") {
      if (raw[index + 1] === "'") {
        value += "'"
        index += 2
        continue
      }
      closed = true
      index += 1
      break
    }
    value += char
    index += 1
  }
  if (!closed) throw yamlError(lineNo, key, 'unterminated single-quoted string')
  const rest = raw.slice(index).trim()
  if (rest.length > 0 && !rest.startsWith('#')) {
    throw yamlError(lineNo, key, 'unexpected content after single-quoted string')
  }
  return value
}

function parseYamlScalar(raw, key, lineNo) {
  const trimmed = raw.trim()
  if (trimmed.length === 0 || trimmed.startsWith('#')) {
    return { type: 'null', value: null }
  }
  if (trimmed.startsWith('"')) {
    const value = parseQuotedDouble(trimmed, key, lineNo)
    return { type: 'string', value, empty: value.length === 0 }
  }
  if (trimmed.startsWith("'")) {
    const value = parseQuotedSingle(trimmed, key, lineNo)
    return { type: 'string', value, empty: value.length === 0 }
  }
  if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
    if (!/(\]|\})$/.test(trimmed)) {
      throw yamlError(lineNo, key, 'malformed YAML flow collection')
    }
    return { type: 'collection', value: trimmed }
  }
  if (/^[&*!%@`]/.test(trimmed) || /^-\s/.test(trimmed) || trimmed === '-') {
    throw yamlError(lineNo, key, 'invalid YAML syntax in plain scalar')
  }
  if (/:(?:\s|$)/.test(trimmed)) {
    throw yamlError(
      lineNo,
      key,
      'plain scalar contains an unquoted colon; quote the string or use a block scalar',
    )
  }
  const withoutComment = trimmed.replace(/\s+#.*$/, '').trim()
  if (withoutComment.length === 0) return { type: 'null', value: null }
  if (/^(null|~)$/i.test(withoutComment)) return { type: 'null', value: null }
  if (/^(true|false)$/i.test(withoutComment)) return { type: 'boolean', value: withoutComment }
  if (/^[+-]?(\d+(\.\d*)?|\.\d+)([eE][+-]?\d+)?$/.test(withoutComment)) {
    return { type: 'number', value: withoutComment }
  }
  if (/^[>|]/.test(withoutComment)) {
    throw yamlError(lineNo, key, 'invalid block scalar indicator')
  }
  return { type: 'string', value: withoutComment }
}

function foldBlockScalar(indicator, contentLines) {
  const nonblank = contentLines.filter((line) => line.trim().length > 0)
  if (nonblank.length === 0) return ''
  if (/^\t/.test(nonblank[0])) {
    throw new Error('tabs are not allowed for block scalar indentation')
  }
  const indents = nonblank.map((line) => {
    const match = /^ */.exec(line)
    return match === null ? 0 : match[0].length
  })
  const minIndent = Math.min(...indents)
  const normalized = contentLines.map((line) => {
    if (line.trim().length === 0) return ''
    if (line.includes('\t') && /^\s*\t/.test(line)) {
      throw new Error('tabs are not allowed for block scalar indentation')
    }
    return line.slice(minIndent)
  })
  if (indicator === '>') {
    const paragraphs = normalized
      .join('\n')
      .split(/\n{2,}/)
      .map((paragraph) =>
        paragraph
          .split('\n')
          .map((line) => line.trim())
          .filter((line) => line.length > 0)
          .join(' '),
      )
    return paragraphs.join('\n').trim()
  }
  return normalized.join('\n').trim()
}

function parseFrontmatter(text) {
  const lines = text.split(/\r?\n/)
  if (lines[0]?.trim() !== '---') return null
  let end = -1
  for (let index = 1; index < lines.length; index += 1) {
    if (lines[index]?.trim() === '---') {
      end = index
      break
    }
  }
  if (end === -1) {
    throw new Error('frontmatter YAML error: unterminated frontmatter block')
  }
  const bodyLines = lines.slice(1, end)
  const fields = new Map()
  let index = 0
  while (index < bodyLines.length) {
    const line = bodyLines[index] ?? ''
    const lineNo = index + 2
    if (line.trim().length === 0 || /^\s*#/.test(line)) {
      index += 1
      continue
    }
    if (/^\s*\t/.test(line) || line.startsWith('\t')) {
      throw new Error(`frontmatter YAML error at line ${lineNo}: tabs are not allowed`)
    }
    if (/^\s/.test(line)) {
      throw new Error(
        `frontmatter YAML error at line ${lineNo}: unexpected indented line at top level`,
      )
    }
    const keyMatch = /^([A-Za-z0-9_-]+):(?:[ \t]*(.*))?$/.exec(line)
    if (keyMatch === null) {
      throw new Error(
        `frontmatter YAML error at line ${lineNo}: expected a top-level "key: value" mapping`,
      )
    }
    const key = keyMatch[1] ?? ''
    if (fields.has(key)) {
      throw new Error(`frontmatter YAML error at line ${lineNo}: duplicate key "${key}"`)
    }
    const raw = (keyMatch[2] ?? '').trim()
    index += 1
    if (/^[>|]/.test(raw)) {
      const indicatorMatch = /^([>|])([+-])?(?:[ \t]+#.*)?$/.exec(raw)
      if (indicatorMatch === null) {
        throw yamlError(lineNo, key, 'invalid block scalar indicator')
      }
      const contentLines = []
      while (index < bodyLines.length) {
        const next = bodyLines[index] ?? ''
        if (next.trim().length === 0) {
          contentLines.push('')
          index += 1
          continue
        }
        if (/^\s*\t/.test(next)) {
          throw yamlError(index + 2, key, 'tabs are not allowed for block scalar indentation')
        }
        if (!/^\s/.test(next)) break
        contentLines.push(next)
        index += 1
      }
      let value
      try {
        value = foldBlockScalar(indicatorMatch[1], contentLines)
      } catch (error) {
        throw yamlError(lineNo, key, error instanceof Error ? error.message : String(error))
      }
      fields.set(key, { type: 'string', value, empty: value.length === 0 })
      continue
    }
    if (raw.length === 0 || raw.startsWith('#')) {
      let lookahead = index
      while (lookahead < bodyLines.length && (bodyLines[lookahead] ?? '').trim().length === 0) {
        lookahead += 1
      }
      if (lookahead < bodyLines.length && /^\s/.test(bodyLines[lookahead] ?? '')) {
        throw yamlError(
          lookahead + 2,
          key,
          'nested YAML structures are not supported; expected a string',
        )
      }
      fields.set(key, { type: 'null', value: null })
      continue
    }
    fields.set(key, parseYamlScalar(raw, key, lineNo))
  }
  return fields
}

function requireStringField(fields, skillFile, field) {
  const entry = fields.get(field)
  if (entry === undefined) {
    throw new Error(`${skillFile} frontmatter is missing required field "${field}"`)
  }
  if (entry.type !== 'string') {
    throw new Error(
      `${skillFile} frontmatter field "${field}" must be a non-empty string, got ${entry.type}`,
    )
  }
  if (entry.empty === true || entry.value.trim().length === 0) {
    throw new Error(`${skillFile} frontmatter field "${field}" must be a non-empty string`)
  }
  return entry.value.trim()
}

function validateSkill(name) {
  const source = path.join(skillRoot, name)
  const skillFile = path.join(source, 'SKILL.md')
  if (!existsSync(skillFile)) {
    throw new Error(`${skillFile} is missing (skill directory "${name}" must contain SKILL.md)`)
  }
  const text = readFileSync(skillFile, 'utf8')
  const fields = parseFrontmatter(text)
  if (fields === null) {
    throw new Error(`${skillFile} has no YAML frontmatter block`)
  }
  const skillName = requireStringField(fields, skillFile, 'name')
  if (skillName !== name) {
    throw new Error(
      `${skillFile} frontmatter name "${skillName}" does not match directory "${name}"`,
    )
  }
  requireStringField(fields, skillFile, 'description')
}

function skillDirs() {
  return readdirSync(skillRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort()
}

function listFiles(root) {
  const entries = readdirSync(root, { withFileTypes: true })
  const files = []
  for (const entry of entries) {
    const fullPath = path.join(root, entry.name)
    if (entry.isDirectory()) {
      for (const nested of listFiles(fullPath)) files.push(path.join(entry.name, nested))
    } else {
      files.push(entry.name)
    }
  }
  return files.sort()
}

function difference(source, target) {
  const sourceFiles = listFiles(source)
  const targetFiles = existsSync(target) ? listFiles(target) : []
  const targetSet = new Set(targetFiles)
  const problems = sourceFiles.filter((file) => {
    if (!targetSet.has(file)) return true
    const sourceBytes = readFileSync(path.join(source, file))
    const targetBytes = readFileSync(path.join(target, file))
    return !sourceBytes.equals(targetBytes)
  })
  const sourceSet = new Set(sourceFiles)
  const stale = targetFiles.filter((file) => !sourceSet.has(file))
  return { inSync: problems.length === 0 && stale.length === 0, problems, stale }
}

function installSkill(name) {
  validateSkill(name)
  const source = path.join(skillRoot, name)
  const target = path.join(skillsDir, name)
  mkdirSync(skillsDir, { recursive: true })
  const token = `${process.pid}-${randomUUID()}`
  const stage = path.join(skillsDir, `.${name}.stage-${token}`)
  const backup = path.join(skillsDir, `.${name}.backup-${token}`)
  let hadTarget = false
  let swapped = false
  try {
    cpSync(source, stage, { recursive: true })
    const staged = difference(source, stage)
    if (!staged.inSync) {
      throw new Error(`${name} staged copy is incomplete`)
    }
    if (existsSync(target)) {
      renameSync(target, backup)
      hadTarget = true
    }
    renameSync(stage, target)
    swapped = true
    const verdict = difference(source, target)
    if (!verdict.inSync) {
      throw new Error(`${name} installed incompletely at ${target}`)
    }
    if (hadTarget) rmSync(backup, { recursive: true, force: true })
    console.log(
      `[OK] ${name} -> ${target} (${listFiles(target).length} files, frontmatter validated)`,
    )
  } catch (error) {
    if (swapped && existsSync(target)) rmSync(target, { recursive: true, force: true })
    if (hadTarget && existsSync(backup)) renameSync(backup, target)
    rmSync(stage, { recursive: true, force: true })
    rmSync(backup, { recursive: true, force: true })
    throw error
  }
}

const names = skillDirs()
if (names.length === 0) {
  console.error(`[FAIL] no skills found in ${skillRoot}`)
  process.exit(1)
}

for (const name of names) {
  try {
    validateSkill(name)
  } catch (error) {
    console.error(`[FAIL] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

if (checkOnly) {
  let inSync = true
  for (const name of names) {
    const target = path.join(skillsDir, name)
    const verdict = spaceExists(target)
      ? difference(path.join(skillRoot, name), target)
      : { inSync: false, problems: ['(missing target directory)'], stale: [] }
    console.log(
      `${verdict.inSync ? '[OK] in sync' : '[NEEDS INSTALL]'} ${name} -> ${target} (frontmatter validated)`,
    )
    if (verdict.problems.length > 0)
      console.log(`  differing/missing: ${verdict.problems.join(', ')}`)
    if (verdict.stale.length > 0) console.log(`  stale in target: ${verdict.stale.join(', ')}`)
    inSync = inSync && verdict.inSync
  }
  process.exit(inSync ? 0 : 1)
}

for (const name of names) {
  try {
    installSkill(name)
  } catch (error) {
    console.error(`[FAIL] ${error instanceof Error ? error.message : String(error)}`)
    process.exit(1)
  }
}

function spaceExists(target) {
  try {
    return statSync(target).isDirectory()
  } catch {
    return false
  }
}
