import path from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { resolveConfig } from '../src/config.js'
import { migrate } from '../src/db/migrations.js'
import { createHarnessStore } from '../src/store.js'
import {
  compareNatural,
  matchesAll,
  naturalOrderKey,
  nextNumberIn,
  searchTerms,
  truncate,
} from '../src/util.js'

const CWD = path.resolve('E:/repo')

describe('resolveConfig', () => {
  it('defaults to ./data under the working directory and the core profile', () => {
    const config = resolveConfig({}, CWD)
    expect(config.dataDir).toBe(path.join(CWD, 'data'))
    expect(config.databasePath).toBe(path.join(CWD, 'data', 'harness.db'))
    expect(config.profile).toBe('core')
    expect(resolveConfig({ HARNESS_PROFILE: '' }, CWD).profile).toBe('core')
    expect(resolveConfig({ HARNESS_PROFILE: 'all' }, CWD).profile).toBe('all')
  })

  it('resolves a relative DATA_DIR against cwd and honors absolute paths', () => {
    const relative = resolveConfig({ DATA_DIR: 'state/db' }, CWD)
    expect(relative.dataDir).toBe(path.join(CWD, 'state', 'db'))
    const absolutePath = path.resolve(CWD, '..', 'external-state')
    const absolute = resolveConfig({ DATA_DIR: absolutePath }, CWD)
    expect(absolute.dataDir).toBe(absolutePath)
  })

  it('falls back to ./data when DATA_DIR is blank', () => {
    const config = resolveConfig({ DATA_DIR: '   ' }, CWD)
    expect(config.dataDir).toBe(path.join(CWD, 'data'))
  })

  it('defaults the review gate to enforce and honors off/warn', () => {
    expect(resolveConfig({}, CWD).reviewGate).toBe('enforce')
    expect(resolveConfig({ HARNESS_REVIEW_GATE: 'warn' }, CWD).reviewGate).toBe('warn')
    expect(resolveConfig({ HARNESS_REVIEW_GATE: 'OFF' }, CWD).reviewGate).toBe('off')
    expect(() => resolveConfig({ HARNESS_REVIEW_GATE: 'sideways' }, CWD)).toThrow(
      /HARNESS_REVIEW_GATE/,
    )
  })

  it('defaults the readiness gate to warn and honors off/enforce', () => {
    expect(resolveConfig({}, CWD).readinessGate).toBe('warn')
    expect(resolveConfig({ HARNESS_READINESS_GATE: 'enforce' }, CWD).readinessGate).toBe('enforce')
    expect(resolveConfig({ HARNESS_READINESS_GATE: 'OFF' }, CWD).readinessGate).toBe('off')
    expect(() => resolveConfig({ HARNESS_READINESS_GATE: 'sideways' }, CWD)).toThrow(
      /HARNESS_READINESS_GATE/,
    )
  })

  it('defaults createHarnessStore to the warn readiness gate', () => {
    const db = new DatabaseSync(':memory:')
    db.exec('PRAGMA foreign_keys = ON')
    migrate(db)
    const store = createHarnessStore(db)
    expect(store.readinessGate).toBe('warn')
    expect(store.reviewGate).toBe('enforce')
    db.close()
  })
})

describe('util primitives', () => {
  it('orders tasks by T-number before slugs', () => {
    expect(naturalOrderKey('T12')).toBe(12)
    expect(naturalOrderKey('review-fixes')).toBe(Number.MAX_SAFE_INTEGER)
    expect(compareNatural('T2', 'T10')).toBeLessThan(0)
    expect(compareNatural('T10', 'T9')).toBeGreaterThan(0)
    expect(compareNatural('review-fixes', 'T9')).toBeGreaterThan(0)
  })

  it('scans for the next free number with a floor', () => {
    expect(nextNumberIn([], /^T(\d{1,4})$/, -1)).toBe(0)
    expect(nextNumberIn(['T1', 'T4'], /^T(\d{1,4})$/, -1)).toBe(5)
    expect(nextNumberIn(['D1'], /^D(\d{1,4})$/)).toBe(2)
    expect(nextNumberIn(['weird'], /^D(\d{1,4})$/)).toBe(1)
    expect(nextNumberIn(['D007'], /^D(\d{1,4})$/)).toBe(8)
  })

  it('truncates with the ellipsis only when needed', () => {
    expect(truncate('short', 100)).toBe('short')
    expect(truncate('abcdefghij', 5)).toBe('abcd…')
  })

  it('splits searches into lowercase terms and requires all of them', () => {
    expect(searchTerms('  Rate   QUEUE ')).toEqual(['rate', 'queue'])
    expect(matchesAll('RateQueue lives here', ['rate', 'queue'])).toBe(true)
    expect(matchesAll('RateQueue lives here', ['rate', 'queue', 'absent'])).toBe(false)
  })
})
