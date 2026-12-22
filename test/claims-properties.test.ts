import fc from 'fast-check'
import { describe, expect, it } from 'vitest'
import { createTestHarness } from './support.js'

describe('claim and handoff properties', () => {
  it('keeps section revisions and bodies consistent for arbitrary set/append/stale sequences', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            mode: fc.constantFrom('set', 'append', 'stale-set', 'stale-append'),
            text: fc.string({ minLength: 1, maxLength: 20 }).map((value) => value.trim() || 'x'),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        async (operations) => {
          const harness = await createTestHarness()
          try {
            let revision = 0
            let body = ''
            for (const operation of operations) {
              const stale = operation.mode.startsWith('stale')
              const append = operation.mode.endsWith('append')
              const expectedRevision = stale ? revision + 1 : revision
              if (stale) {
                expect(() =>
                  append
                    ? harness.store.handoff.append('prop', operation.text, { expectedRevision })
                    : harness.store.handoff.set('prop', operation.text, { expectedRevision }),
                ).toThrow(/revision/)
                continue
              }
              if (append) {
                harness.store.handoff.append('prop', operation.text, { expectedRevision })
                body = body === '' ? operation.text : `${body}\n${operation.text}`
              } else {
                harness.store.handoff.set('prop', operation.text, { expectedRevision })
                body = operation.text
              }
              revision += 1
              const section = harness.store.handoff
                .get()
                .sections.find((candidate) => candidate.name === 'prop')
              expect(section).toMatchObject({ body, revision })
            }
          } finally {
            await harness.dispose()
          }
        },
      ),
      { numRuns: 10 },
    )
  })

  it('never lets a stale or expired owner token mutate a claimed task across TTL sequences', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 1000 }), { minLength: 1, maxLength: 8 }),
        fc.array(fc.integer({ min: 0, max: 500 }), { minLength: 1, maxLength: 8 }),
        async (ttls, advances) => {
          let now = Date.parse('2026-12-22T00:00:00.000Z')
          const harness = await createTestHarness({ clock: () => new Date(now) })
          try {
            await harness.ok('task_create', { id: 'T0', title: 'prop claim', spec: 'AC: property' })
            let owner = 'a'
            let token = (
              (await harness.ok('task_claim', {
                taskId: 'T0',
                owner,
                ttlMs: ttls[0] ?? 1,
              })) as { token: string }
            ).token
            let active = true
            for (const advance of advances) {
              now += advance
              const claim = harness.store.claims.get('T0')
              active = claim?.active === true
              if (active) {
                expect(() =>
                  harness.store.tasks.update('T0', { title: 'wrong' }, 'wrong-token'),
                ).toThrow(/stale or does not match/)
              } else {
                expect(() => harness.store.tasks.update('T0', { title: 'stale' }, token)).toThrow(
                  /expired/,
                )
                owner = owner === 'a' ? 'b' : 'a'
                token = harness.store.claims.reclaim({
                  taskId: 'T0',
                  owner,
                  ttlMs: ttls[ttls.length - 1] ?? 1,
                }).token
                active = true
              }
              const updated = harness.store.tasks.update('T0', { title: `owned-${now}` }, token)
              expect(updated.title).toBe(`owned-${now}`)
              token = harness.store.claims.renew({
                taskId: 'T0',
                claimToken: token,
                ttlMs: ttls[0] ?? 1,
              }).token
            }
            expect(harness.store.claims.list()).toHaveLength(1)
            expect(active).toBe(true)
          } finally {
            await harness.dispose()
          }
        },
      ),
      { numRuns: 10 },
    )
  })
})
