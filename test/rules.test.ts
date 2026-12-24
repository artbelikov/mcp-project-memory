import { readFileSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  buildBoundedPage,
  buildLatestPage,
  checkFactAppendInput,
  checkFactEventInput,
  checkFactRef,
  enforceBudget,
  isFactKind,
  isFactOrigin,
  jsonByteLength,
  normalizeConflictField,
  PROTECTED_STRING_KEYS,
  previewTaskFields,
  previewText,
  summarizePreview,
  truncate,
  truncateUtf8,
  utf8Bytes,
  validateFactAppendInput,
  validateFactEventInput,
  validateFactKind,
  validateFactOrigin,
  validateFactRef,
} from '../src/rules.js'

describe('fact append validation rules', () => {
  it('normalizes a full valid fact input', () => {
    const value = validateFactAppendInput({
      kind: 'api-fact',
      title: '  gateway timeout  ',
      body: '  measured at 15s  ',
      origin: 'user',
      confidence: 0.8,
      taskId: 'T3',
      supersedes: ' F12 ',
      validFrom: '2026-01-01',
      validTo: '2026-12-31',
      subject: ' API  Gateway ',
      attribute: 'Timeout',
      value: '15s',
      environment: ' Production ',
      links: [{ rel: 'about', dst: 'entity:gateway' }],
    })
    expect(value).toEqual({
      kind: 'api-fact',
      title: 'gateway timeout',
      body: 'measured at 15s',
      origin: 'user',
      confidence: 0.8,
      taskId: 'T3',
      supersedes: 'F12',
      validFrom: '2026-01-01',
      validTo: '2026-12-31',
      subject: 'api gateway',
      attribute: 'timeout',
      value: '15s',
      environment: 'production',
      links: [{ rel: 'about', dst: 'entity:gateway' }],
    })
  })

  it('applies defaults for a minimal valid fact', () => {
    const value = validateFactAppendInput({ kind: 'note', title: 'title', body: 'body' })
    expect(value).toMatchObject({
      origin: 'agent',
      confidence: 1,
      validFrom: null,
      validTo: null,
      subject: null,
      attribute: null,
      value: null,
      environment: null,
    })
  })

  it.each([
    [{ kind: 'note', title: '   ', body: 'b' }, 'title', 'title must be a non-empty string'],
    [
      { kind: 'note', title: 'a'.repeat(161), body: 'b' },
      'title',
      'title is 161 characters; limit 160 (over by 1)',
    ],
    [{ kind: 'note', title: 't', body: '' }, 'body', 'body must be a non-empty string'],
    [
      { kind: 'note', title: 't', body: 'b'.repeat(8001) },
      'body',
      'body is 8001 characters; limit 8000 (over by 1)',
    ],
    [
      { kind: 'bogus', title: 't', body: 'b' },
      'kind',
      'kind must be one of gotcha, api-fact, insight, note',
    ],
    [
      { kind: 'note', title: 't', body: 'b', origin: 'robot' },
      'origin',
      'origin must be one of user, agent',
    ],
    [
      { kind: 'note', title: 't', body: 'b', confidence: -0.1 },
      'confidence',
      'confidence must be a number between 0 and 1',
    ],
    [
      { kind: 'note', title: 't', body: 'b', confidence: 1.1 },
      'confidence',
      'confidence must be a number between 0 and 1',
    ],
    [
      { kind: 'note', title: 't', body: 'b', confidence: Number.NaN },
      'confidence',
      'confidence must be a number between 0 and 1',
    ],
    [
      { kind: 'note', title: 't', body: 'b', confidence: '0.5' },
      'confidence',
      'confidence must be a number between 0 and 1',
    ],
    [
      { kind: 'note', title: 't', body: 'b', validFrom: '2026-1-1' },
      'validFrom',
      'validFrom must be an ISO date (YYYY-MM-DD)',
    ],
    [
      { kind: 'note', title: 't', body: 'b', validTo: 'nope' },
      'validTo',
      'validTo must be an ISO date (YYYY-MM-DD)',
    ],
    [
      { kind: 'note', title: 't', body: 'b', validFrom: '2026-02-01', validTo: '2026-01-01' },
      'validFrom',
      'validFrom must not be after validTo',
    ],
    [
      { kind: 'note', title: 't', body: 'b', subject: 'gateway', attribute: 'timeout' },
      'value',
      'subject, attribute and value must be provided together to define conflict metadata',
    ],
    [
      { kind: 'note', title: 't', body: 'b', attribute: 'timeout', value: '15s' },
      'subject',
      'subject, attribute and value must be provided together to define conflict metadata',
    ],
    [
      { kind: 'note', title: 't', body: 'b', environment: 'production' },
      'environment',
      'environment requires subject, attribute and value conflict metadata',
    ],
    [
      { kind: 'note', title: 't', body: 'b', subject: 'x'.repeat(201) },
      'subject',
      'subject is 201 characters; limit 200 (over by 1)',
    ],
    [
      { kind: 'note', title: 't', body: 'b', environment: 'e'.repeat(201) },
      'environment',
      'environment is 201 characters; limit 200 (over by 1)',
    ],
    [
      { kind: 'note', title: 't', body: 'b', supersedes: 'X1' },
      'supersedes',
      'supersedes must be an F-ref like F12',
    ],
    [{ kind: 'note', title: 't', body: 'b', taskId: 42 }, 'taskId', 'taskId must be a string'],
    [{ kind: 'note', title: 't', body: 'b', links: 'nope' }, 'links', 'links must be an array'],
    [
      { kind: 'note', title: 't', body: 'b', links: [{ rel: 'about' }] },
      'links',
      'links[0].dst must be a non-empty string',
    ],
  ])('returns a structured coded error for invalid append input %#', (input, field, message) => {
    const result = checkFactAppendInput(input)
    expect(result).toEqual({ ok: false, error: { code: 'invalid', field, message } })
  })

  it('rejects non-object input without throwing', () => {
    expect(checkFactAppendInput(null)).toEqual({
      ok: false,
      error: { code: 'invalid', field: 'input', message: 'input must be an object' },
    })
    expect(validateFactAppendInput).toThrow('input must be an object')
  })

  it('throws HarnessError-compatible messages from the strict validator', () => {
    expect(() => validateFactAppendInput({ kind: 'note', title: '  ', body: 'b' })).toThrow(
      'title must be a non-empty string',
    )
    expect(() =>
      validateFactAppendInput({
        kind: 'note',
        title: 't',
        body: 'b',
        validFrom: '2026-02-01',
        validTo: '2026-01-01',
      }),
    ).toThrow('validFrom must not be after validTo')
  })

  it('accepts empty optional dates as null and treats links as optional', () => {
    const value = validateFactAppendInput({
      kind: 'note',
      title: 't',
      body: 'b',
      validFrom: '   ',
      validTo: '',
    })
    expect(value.validFrom).toBeNull()
    expect(value.validTo).toBeNull()
    expect(value.links).toBeUndefined()
  })

  it('normalizes conflict fields through the exported helper', () => {
    expect(normalizeConflictField(undefined, 'subject')).toBeNull()
    expect(normalizeConflictField('   ', 'subject')).toBeNull()
    expect(normalizeConflictField(' API  Gateway ', 'subject')).toBe('api gateway')
    expect(() => normalizeConflictField(7 as unknown as string, 'subject')).toThrow(
      'subject must be a string',
    )
    expect(() => normalizeConflictField('x'.repeat(201), 'value')).toThrow(
      'value is 201 characters; limit 200 (over by 1)',
    )
  })
})

describe('fact event and ref validation rules', () => {
  it('normalizes a valid event input', () => {
    expect(
      validateFactEventInput({
        ref: 'F1',
        note: '  observed twice  ',
        targetRef: ' F2 ',
        origin: 'user',
        environment: ' Staging ',
      }),
    ).toEqual({ note: 'observed twice', origin: 'user', targetRef: 'F2', environment: 'staging' })
  })

  it.each([
    [{}, 'note', 'note is required'],
    [{ note: '   ' }, 'note', 'note must be non-empty'],
    [{ note: 'n'.repeat(201) }, 'note', 'note is 201 characters; limit 200 (over by 1)'],
    [{ note: 'n', origin: 'robot' }, 'origin', 'origin must be one of user, agent'],
    [{ note: 'n', targetRef: '   ' }, 'targetRef', 'targetRef must be a non-empty fact ref'],
    [{ note: 'n', targetRef: 'X1' }, 'targetRef', 'targetRef must be an F-ref like F12'],
    [
      { ref: 'F1', note: 'n', targetRef: 'F1' },
      'targetRef',
      'an event target cannot be the fact itself',
    ],
    [
      { action: 'supersede', note: 'n' },
      'targetRef',
      'supersede events require a successor targetRef',
    ],
    [
      { note: 'n', environment: 'e'.repeat(201) },
      'environment',
      'environment is 201 characters; limit 200 (over by 1)',
    ],
  ])('returns a structured coded error for invalid event input %#', (input, field, message) => {
    expect(checkFactEventInput(input)).toEqual({
      ok: false,
      error: { code: 'invalid', field, message },
    })
  })

  it('validates fact refs with checkFactRef and validateFactRef', () => {
    expect(validateFactRef(' F42 ')).toBe('F42')
    expect(checkFactRef('F000123')).toEqual({ ok: true, value: 'F000123' })
    expect(checkFactRef('X1')).toEqual({
      ok: false,
      error: { code: 'invalid', field: 'ref', message: 'ref must be an F-ref like F12' },
    })
    expect(checkFactRef('', 'targetRef')).toEqual({
      ok: false,
      error: {
        code: 'invalid',
        field: 'targetRef',
        message: 'targetRef must be an F-ref like F12',
      },
    })
    expect(() => validateFactRef('F1234567')).toThrow('ref must be an F-ref like F12')
  })

  it('exposes kind and origin guards and validators', () => {
    expect(isFactKind('gotcha')).toBe(true)
    expect(isFactKind('bogus')).toBe(false)
    expect(isFactOrigin('user')).toBe(true)
    expect(isFactOrigin(null)).toBe(false)
    expect(validateFactKind('insight')).toBe('insight')
    expect(validateFactOrigin('agent')).toBe('agent')
    expect(() => validateFactKind('bogus')).toThrow(
      'kind must be one of gotcha, api-fact, insight, note',
    )
    expect(() => validateFactOrigin('robot')).toThrow('origin must be one of user, agent')
  })
})

describe('response budgeting rules', () => {
  it('measures UTF-8 byte length and truncates without splitting code points', () => {
    expect(utf8Bytes('é')).toBe(2)
    expect(utf8Bytes('😀')).toBe(4)
    expect(jsonByteLength({ a: 'é' })).toBe(utf8Bytes(JSON.stringify({ a: 'é' }, null, 2)))
    const truncated = truncateUtf8('😀😀😀😀', 8)
    expect(utf8Bytes(truncated)).toBeLessThanOrEqual(8)
    expect(Array.from(truncated)).not.toContain('\uFFFD')
    expect(truncateUtf8('abc', 10)).toBe('abc')
    expect(truncateUtf8('abc', 0)).toBe('')
    expect(truncateUtf8('abc', 2)).toBe('')
    expect(truncateUtf8('abcdef', 5, '...')).toBe('ab...')
    expect(truncateUtf8('abcdef', 2, '...')).toBe('..')
  })

  it('previews and truncates text with an ellipsis only when needed', () => {
    expect(previewText('short', 10)).toEqual({ text: 'short', truncated: false })
    expect(previewText('abcdef', 4)).toEqual({ text: 'abc…', truncated: true })
    expect(previewText('abcdef', 1)).toEqual({ text: '…', truncated: true })
    expect(previewText('abcdef', 0)).toEqual({ text: '', truncated: true })
    expect(truncate('short', 10)).toBe('short')
    expect(truncate('abcdefghij', 5)).toBe('abcd…')
    expect(truncate('abcdef', 0)).toBe('')
    expect(truncate('abcdef', 1)).toBe('…')
  })

  it('returns in-budget objects unchanged and trims non-protected strings otherwise', () => {
    const small = { note: 'hello', ref: 'F1' }
    expect(enforceBudget(small, 1000, { allowStringTrim: true })).toBe(small)
    expect(Object.hasOwn(small, 'truncated')).toBe(false)
    expect(enforceBudget('text', 1)).toBe('text')

    const value = {
      note: 'n'.repeat(100),
      ref: 'R'.repeat(100),
      items: [1, 2, 3],
      extra: { remove: 'me' },
    }
    const result = enforceBudget(value, 220, {
      allowStringTrim: true,
      arrays: [{ path: ['items'], min: 1 }],
      dropPaths: [['extra']],
    })
    expect(result.ref).toBe('R'.repeat(100))
    expect(result.note.length).toBeLessThan(100)
    expect((result as { truncated?: boolean }).truncated).toBe(true)
  })

  it('drops arrays down to min and applies dropPaths when string trimming is not allowed', () => {
    const value = { items: ['a', 'b', 'c'], extra: 'x', keep: 'y' }
    const result = enforceBudget(value, 40, {
      arrays: [{ path: ['items'], min: 1 }],
      dropPaths: [['extra']],
    })
    expect(result.extra).toBeUndefined()
    expect(result.items.length).toBeGreaterThanOrEqual(1)
    expect((result as { truncated?: boolean }).truncated).toBe(true)
  })

  it('keeps protected keys intact', () => {
    expect(PROTECTED_STRING_KEYS.has('ref')).toBe(true)
    expect(PROTECTED_STRING_KEYS.has('nextCursor')).toBe(true)
    expect(PROTECTED_STRING_KEYS.has('note')).toBe(false)
    const value = { id: 'i'.repeat(80), note: 'n'.repeat(80) }
    const result = enforceBudget(value, 150, { allowStringTrim: true })
    expect(result.id).toBe('i'.repeat(80))
    expect(result.note.length).toBeLessThan(80)
    expect((result as { truncated?: boolean }).truncated).toBe(true)
  })

  it('builds bounded pages that keep total, cursor and truncated consistent', () => {
    const items = [1, 2, 3, 4].map((index) => ({ index, label: 'x'.repeat(40) }))
    const page = buildBoundedPage({
      key: 'items',
      items,
      total: 4,
      hasMore: false,
      cursorOf: (item, index) => `c${item.index}-${index}`,
      maxBytes: 1000,
    })
    expect(page.items).toHaveLength(4)
    expect(page.total).toBe(4)
    expect(page.truncated).toBe(false)
    expect(page.nextCursor).toBeNull()

    const shrunk = buildBoundedPage({
      key: 'items',
      items,
      total: 4,
      hasMore: false,
      cursorOf: (item, index) => `c${item.index}-${index}`,
      maxBytes: 160,
    })
    const shrunkItems = shrunk.items as { index: number; label: string }[]
    expect(shrunkItems.length).toBeLessThan(4)
    expect(shrunkItems.length).toBeGreaterThan(0)
    expect(shrunk.total).toBe(4)
    expect(shrunk.truncated).toBe(true)
    expect(shrunk.nextCursor).toBe(`c${shrunkItems.at(-1)?.index}-${shrunkItems.length - 1}`)

    const empty = buildBoundedPage({
      key: 'items',
      items: [],
      total: 0,
      hasMore: false,
      cursorOf: () => 'never',
      maxBytes: 100,
    })
    expect(empty).toEqual({ items: [], total: 0, nextCursor: null, truncated: false })

    const flagged = buildBoundedPage({
      key: 'items',
      items: [{ index: 1, label: 'short' }],
      total: 1,
      hasMore: false,
      cursorOf: () => 'c1',
      maxBytes: 1000,
      fieldTruncated: true,
      extra: { scope: 'x' },
    })
    expect(flagged.truncated).toBe(true)
    expect(flagged.scope).toBe('x')
  })

  it('trims an oversized single item inside a bounded page', () => {
    const page = buildBoundedPage({
      key: 'items',
      items: [{ index: 1, label: 'x'.repeat(500) }],
      total: 1,
      hasMore: false,
      cursorOf: () => 'c1',
      maxBytes: 150,
    })
    expect(page.truncated).toBe(true)
    expect(jsonByteLength(page)).toBeLessThanOrEqual(150)
  })

  it('builds latest pages by dropping the oldest items and returning their cursor', () => {
    const items = [1, 2, 3, 4].map((index) => ({ index, label: 'x'.repeat(40) }))
    const full = buildLatestPage({
      key: 'items',
      items,
      total: 4,
      hasMore: false,
      cursorOf: (item) => `c${item.index}`,
      maxBytes: 1000,
    })
    const fullItems = full.items as { index: number; label: string }[]
    expect(fullItems.map((item) => item.index)).toEqual([1, 2, 3, 4])
    expect(full.nextCursor).toBeNull()
    expect(full.truncated).toBe(false)

    const shrunk = buildLatestPage({
      key: 'items',
      items,
      total: 4,
      hasMore: false,
      cursorOf: (item) => `c${item.index}`,
      maxBytes: 160,
    })
    const shrunkItems = shrunk.items as { index: number; label: string }[]
    expect(shrunkItems.length).toBeLessThan(4)
    expect(shrunkItems.length).toBeGreaterThan(0)
    expect(shrunkItems.map((item) => item.index)).toEqual(
      [1, 2, 3, 4].slice(4 - shrunkItems.length),
    )
    expect(shrunk.nextCursor).toBe(`c${shrunkItems[0]?.index}`)
    expect(shrunk.truncated).toBe(true)

    const empty = buildLatestPage({
      key: 'items',
      items: [],
      total: 0,
      hasMore: false,
      cursorOf: () => 'never',
      maxBytes: 100,
    })
    expect(empty).toEqual({ items: [], total: 0, nextCursor: null, truncated: false })

    const more = buildLatestPage({
      key: 'items',
      items: [{ index: 2, label: 'short' }],
      total: 5,
      hasMore: true,
      cursorOf: (item) => `c${item.index}`,
      maxBytes: 1000,
    })
    expect(more.nextCursor).toBe('c2')
    expect(more.truncated).toBe(true)
  })

  it('previews task fields using the shared preview helper', () => {
    const shortTask = { title: 'short', blockedReason: null }
    const kept = previewTaskFields(shortTask, 10)
    expect(kept.truncated).toBe(false)
    expect(kept.task).toBe(shortTask)
    expect(summarizePreview('abcdef', 4)).toEqual(previewText('abcdef', 4))

    const longTask = { title: 't'.repeat(20), blockedReason: 'b'.repeat(20) }
    const preview = previewTaskFields(longTask, 10)
    expect(preview.truncated).toBe(true)
    expect(preview.task.title).toBe('ttttttttt…')
    expect(preview.task.blockedReason).toBe('bbbbbbbbb…')
  })
})

describe('public rules entry purity', () => {
  it('imports only the pure error module with no runtime side-effect sources', () => {
    const source = readFileSync(path.resolve('src/rules.ts'), 'utf8')
    const imports = source.split('\n').filter((line) => line.startsWith('import '))
    expect(imports).toEqual(["import { HarnessError } from './errors.js'"])
    expect(source).not.toContain('node:sqlite')
    expect(source).not.toContain('@modelcontextprotocol')
    expect(source).not.toContain('node:fs')
    expect(source).not.toContain('process.env')
    expect(source).not.toContain('node:crypto')
    const errorsSource = readFileSync(path.resolve('src/errors.ts'), 'utf8')
    expect(errorsSource.split('\n').some((line) => line.startsWith('import '))).toBe(false)
  })
})
