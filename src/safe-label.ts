import { HarnessError } from './errors.js'
import { assertMaxLength } from './util.js'

const ABSOLUTE_LABEL_PATTERN = /^(\/|\\|[A-Za-z]:|~|file:|[A-Za-z][A-Za-z0-9+.-]*:\/\/)/

export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

export function assertSafeLabel(value: unknown, label: string, maxLength = 200): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid', `${label} must be a non-empty safe label string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', `${label} must be a non-empty string`)
  }
  assertMaxLength(trimmed, label, maxLength)
  if (hasControlCharacter(trimmed)) {
    throw new HarnessError('invalid', `${label} must not contain control characters`)
  }
  if (ABSOLUTE_LABEL_PATTERN.test(trimmed) || trimmed.includes('\\') || trimmed.includes('..')) {
    throw new HarnessError(
      'invalid',
      `${label} "${trimmed}" must be a safe relative workspace/branch/head/worktree label, not an absolute path, backslash path or traversal`,
    )
  }
  return trimmed
}

export function assertSafeRelativePath(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new HarnessError('invalid', `${label} must be a non-empty relative path string`)
  }
  const trimmed = value.trim()
  if (trimmed.length === 0) {
    throw new HarnessError('invalid', `${label} must be a non-empty string`)
  }
  assertMaxLength(trimmed, label, 300)
  if (hasControlCharacter(trimmed)) {
    throw new HarnessError('invalid', `${label} must not contain control characters`)
  }
  if (ABSOLUTE_LABEL_PATTERN.test(trimmed) || trimmed.includes('\\')) {
    throw new HarnessError(
      'invalid',
      `${label} "${trimmed}" must be a relative path label with forward slashes, not an absolute or platform-specific path`,
    )
  }
  const segments = trimmed.split('/')
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    throw new HarnessError(
      'invalid',
      `${label} "${trimmed}" must be a normalized relative path without empty, "." or ".." segments`,
    )
  }
  return trimmed
}
