import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { FactSearchHit } from '../src/repositories/facts.js'
import { createTestHarness, type TestHarness } from './support.js'

let harness: TestHarness

beforeEach(async () => {
  harness = await createTestHarness()
})

afterEach(async () => {
  await harness.dispose()
})

async function addFact(title: string, body: string): Promise<string> {
  const result = (await harness.ok('fact_add', { kind: 'note', title, body })) as {
    fact: { ref: string }
  }
  return result.fact.ref
}

describe('FTS index integrity', () => {
  it('tracks direct updates and deletes against the facts table', async () => {
    const first = await addFact('alpha quirk', 'the alpha behaviour of the store')
    await addFact('beta quirk', 'the beta behaviour of the store')

    harness.db.exec(
      `UPDATE facts SET title = 'renamed quirk', body = 'the renamed behaviour' WHERE ref = '${first}'`,
    )
    harness.db.exec(`DELETE FROM facts WHERE ref = 'F2'`)

    const renamed = (await harness.ok('fact_search', { query: 'renamed' })) as {
      facts: FactSearchHit[]
    }
    expect(renamed.facts.map((fact) => fact.ref)).toEqual([first])

    const staleTitle = (await harness.ok('fact_search', { query: 'alpha' })) as {
      facts: FactSearchHit[]
    }
    expect(staleTitle.facts).toEqual([])

    const deleted = (await harness.ok('fact_search', { query: 'beta' })) as {
      facts: FactSearchHit[]
    }
    expect(deleted.facts).toEqual([])
  })

  it('passes the FTS5 integrity check and row counts after churn', async () => {
    await addFact('first entry', 'some body text one')
    await addFact('second entry', 'some body text two')
    harness.db.exec(`UPDATE facts SET body = 'rewritten body text' WHERE ref = 'F1'`)
    harness.db.exec(`DELETE FROM facts WHERE ref = 'F2'`)
    await addFact('third entry', 'fresh body text')

    expect(() =>
      harness.db.exec(`INSERT INTO facts_fts (facts_fts) VALUES ('integrity-check')`),
    ).not.toThrow()

    const rows = harness.db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM facts) AS facts, (SELECT COUNT(*) FROM facts_fts) AS indexed',
      )
      .get() as { facts: number; indexed: number }
    expect(rows.indexed).toBe(rows.facts)
    expect(rows.facts).toBe(2)
  })

  it('verifies and repairs FTS parity when restoring a backup over a corrupted index', async () => {
    await addFact('restore alpha', 'alpha body')
    await addFact('restore beta', 'beta body')
    const backup = (await harness.ok('harness_export')) as Record<string, unknown>
    harness.db.exec(
      "INSERT INTO facts_fts (rowid, title, body) VALUES (999, 'ghost entry', 'ghost body')",
    )
    const corrupted = harness.db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM facts) AS facts, (SELECT COUNT(*) FROM facts_fts_docsize) AS indexed',
      )
      .get() as { facts: number; indexed: number }
    expect(corrupted.indexed).toBe(corrupted.facts + 1)

    await harness.ok('harness_import', { data: backup, mode: 'replace' })

    expect(() =>
      harness.db.exec(`INSERT INTO facts_fts (facts_fts) VALUES ('integrity-check')`),
    ).not.toThrow()
    const restored = harness.db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM facts) AS facts, (SELECT COUNT(*) FROM facts_fts_docsize) AS indexed',
      )
      .get() as { facts: number; indexed: number }
    expect(restored.indexed).toBe(restored.facts)
    expect(restored.facts).toBe(2)
    const indexedRowIds = (
      harness.db
        .prepare('SELECT rowid AS id FROM facts_fts_docsize ORDER BY rowid')
        .all() as unknown as {
        id: number
      }[]
    ).map((row) => row.id)
    const factIds = (
      harness.db.prepare('SELECT id FROM facts ORDER BY id').all() as unknown as {
        id: number
      }[]
    ).map((row) => row.id)
    expect(indexedRowIds).toEqual(factIds)
    const ghost = (await harness.ok('fact_search', { query: 'ghost' })) as {
      facts: FactSearchHit[]
    }
    expect(ghost.facts).toEqual([])
    const alpha = (await harness.ok('fact_search', { query: 'alpha' })) as {
      facts: FactSearchHit[]
    }
    expect(alpha.facts.map((fact) => fact.ref)).toEqual(['F1'])
  })

  it('rebuilds FTS unconditionally so restore removes stale same-rowid search hits', async () => {
    await addFact('final restore title', 'final restore body')
    const backup = (await harness.ok('harness_export')) as Record<string, unknown>
    const row = harness.db.prepare("SELECT id, title, body FROM facts WHERE ref = 'F1'").get() as {
      id: number
      title: string
      body: string
    }
    harness.db
      .prepare("INSERT INTO facts_fts (facts_fts, rowid, title, body) VALUES ('delete', ?, ?, ?)")
      .run(row.id, row.title, row.body)
    harness.db
      .prepare('INSERT INTO facts_fts (rowid, title, body) VALUES (?, ?, ?)')
      .run(row.id, 'stale restore token', 'stale restore body')
    const sameRowIds = harness.db
      .prepare(
        'SELECT (SELECT COUNT(*) FROM facts) AS facts, (SELECT COUNT(*) FROM facts_fts_docsize) AS indexed',
      )
      .get() as { facts: number; indexed: number }
    expect(sameRowIds.indexed).toBe(sameRowIds.facts)
    const staleBefore = (await harness.ok('fact_search', { query: 'stale' })) as {
      facts: FactSearchHit[]
    }
    expect(staleBefore.facts.map((fact) => fact.ref)).toEqual(['F1'])

    await harness.ok('harness_import', { data: backup, mode: 'replace' })

    const staleAfter = (await harness.ok('fact_search', { query: 'stale' })) as {
      facts: FactSearchHit[]
    }
    expect(staleAfter.facts).toEqual([])
    const finalAfter = (await harness.ok('fact_search', { query: 'final' })) as {
      facts: FactSearchHit[]
    }
    expect(finalAfter.facts.map((fact) => fact.ref)).toEqual(['F1'])
  })
})
