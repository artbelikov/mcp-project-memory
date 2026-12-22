import { readFileSync } from 'node:fs'
import { isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { applyProfileGates, type ProfileName, resolveProfile } from './profiles.js'

export type { ProfileName } from './profiles.js'
export { PROFILE_CAPABILITIES, PROFILE_NAMES, resolveProfile } from './profiles.js'

export const GATE_MODES = ['off', 'warn', 'enforce'] as const
export type GateMode = (typeof GATE_MODES)[number]

export const REVIEW_GATE_MODES = GATE_MODES
export type ReviewGateMode = GateMode
export type ReadinessGateMode = GateMode

export type HarnessConfig = {
  dataDir: string
  databasePath: string
  profile: ProfileName
  reviewGate: ReviewGateMode
  readinessGate: ReadinessGateMode
}

export const SERVER_NAME = 'project-memory'

export const MAX_PROJECT_NAME_LENGTH = 200

function readPackageVersion(): string {
  const packageUrl = new URL('../package.json', import.meta.url)
  const raw: unknown = JSON.parse(readFileSync(packageUrl, 'utf8'))
  if (
    typeof raw !== 'object' ||
    raw === null ||
    !('version' in raw) ||
    typeof raw.version !== 'string' ||
    raw.version.trim().length === 0
  ) {
    throw new Error(`package.json at ${fileURLToPath(packageUrl)} has no valid version`)
  }
  return raw.version
}

export const SERVER_VERSION = readPackageVersion()

export function resolveClock(env: Record<string, string | undefined>): (() => Date) | undefined {
  const file = env.HARNESS_CLOCK_FILE?.trim()
  if (file !== undefined && file.length > 0) {
    return () => {
      const raw = readFileSync(file, 'utf8').trim()
      const parsed = new Date(raw)
      if (Number.isNaN(parsed.getTime())) {
        throw new Error(`HARNESS_CLOCK_FILE at ${file} does not contain a valid ISO timestamp`)
      }
      return parsed
    }
  }
  const fixed = env.HARNESS_CLOCK_ISO?.trim()
  if (fixed !== undefined && fixed.length > 0) {
    const parsed = new Date(fixed)
    if (Number.isNaN(parsed.getTime())) {
      throw new Error('HARNESS_CLOCK_ISO must be a valid ISO timestamp')
    }
    return () => new Date(parsed.getTime())
  }
  return undefined
}

export function resolveConfig(env: Record<string, string | undefined>, cwd: string): HarnessConfig {
  const raw = (env.DATA_DIR ?? 'data').trim()
  const dataDir = raw.length === 0 ? join(cwd, 'data') : isAbsolute(raw) ? raw : join(cwd, raw)
  const profile = resolveProfile(env.HARNESS_PROFILE)
  const configuredGates = {
    reviewGate: readGate(env.HARNESS_REVIEW_GATE, 'HARNESS_REVIEW_GATE', 'enforce'),
    readinessGate: readGate(env.HARNESS_READINESS_GATE, 'HARNESS_READINESS_GATE', 'warn'),
  }
  const gates = applyProfileGates(profile, configuredGates)
  return {
    dataDir,
    databasePath: join(dataDir, 'harness.db'),
    profile,
    reviewGate: gates.reviewGate,
    readinessGate: gates.readinessGate,
  }
}

function readGate(rawValue: string | undefined, name: string, fallback: GateMode): GateMode {
  const raw = (rawValue ?? fallback).trim().toLowerCase()
  if (!GATE_MODES.includes(raw as GateMode)) {
    throw new Error(`${name} must be one of ${GATE_MODES.join(', ')}; got "${raw}"`)
  }
  return raw as GateMode
}
