import { describe, expect, it } from 'vitest'
import { isPlainLeftClick } from './router'
import { isRouteActive, matchRoute, NAV_ROUTES, ROUTES } from './routes'

describe('route table', () => {
  it('maps every ui-spec screen path to a page component', () => {
    const expectedPaths = [
      '/',
      '/tasks',
      '/tasks/T47',
      '/handoff',
      '/plan',
      '/decisions',
      '/decisions/D10',
      '/facts',
      '/facts/F10',
      '/sessions',
      '/sessions/s-1',
      '/session-log',
      '/reviews',
      '/reviews/CR44',
      '/requirements',
      '/doctor',
      '/search',
    ]

    for (const path of expectedPaths) {
      const match = matchRoute(path)
      expect(match, `expected ${path} to match a route`).not.toBeNull()
      expect(match?.route.component).toBeDefined()
    }
  })

  it('decodes params, tolerates trailing slashes and rejects unknown paths', () => {
    expect(matchRoute('/tasks/T%2F1/')?.params).toEqual({ id: 'T/1' })
    expect(matchRoute('/decisions/D%201')?.params).toEqual({ ref: 'D 1' })
    expect(matchRoute('/reviews/CR1')?.route.path).toBe('/reviews/:ref')
    expect(matchRoute('/sessions/s-1')?.route.path).toBe('/sessions/:id')
    expect(matchRoute('/facts/F1')?.route.path).toBe('/facts/:ref')
    expect(matchRoute('/missing')).toBeNull()
    expect(matchRoute('/tasks/T1/extra')).toBeNull()
  })

  it('exposes all twelve sidebar destinations', () => {
    expect(NAV_ROUTES.map((route) => route.path)).toEqual([
      '/',
      '/tasks',
      '/handoff',
      '/plan',
      '/decisions',
      '/facts',
      '/sessions',
      '/session-log',
      '/reviews',
      '/requirements',
      '/doctor',
      '/search',
    ])
    expect(ROUTES).toHaveLength(17)
  })

  it('handles only unmodified left clicks as SPA navigation', () => {
    const base = { button: 0, metaKey: false, ctrlKey: false, shiftKey: false, altKey: false }
    expect(isPlainLeftClick(base)).toBe(true)
    expect(isPlainLeftClick({ ...base, button: 1 })).toBe(false)
    expect(isPlainLeftClick({ ...base, metaKey: true })).toBe(false)
    expect(isPlainLeftClick({ ...base, ctrlKey: true })).toBe(false)
    expect(isPlainLeftClick({ ...base, shiftKey: true })).toBe(false)
    expect(isPlainLeftClick({ ...base, altKey: true })).toBe(false)
  })

  it('computes active nav state for overview and nested paths', () => {
    const overview = ROUTES.find((route) => route.path === '/')
    const tasks = ROUTES.find((route) => route.path === '/tasks')
    const sessions = ROUTES.find((route) => route.path === '/sessions')
    expect(overview).toBeDefined()
    expect(tasks).toBeDefined()
    expect(sessions).toBeDefined()
    if (overview === undefined || tasks === undefined || sessions === undefined) return

    expect(isRouteActive(overview, '/')).toBe(true)
    expect(isRouteActive(overview, '/tasks')).toBe(false)
    expect(isRouteActive(tasks, '/tasks')).toBe(true)
    expect(isRouteActive(tasks, '/tasks/T47')).toBe(true)
    expect(isRouteActive(tasks, '/tasks-other')).toBe(false)
    expect(isRouteActive(sessions, '/session-log')).toBe(false)
  })
})
