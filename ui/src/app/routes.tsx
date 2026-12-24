import type { ComponentType } from 'react'
import DecisionDetailPage from '../pages/DecisionDetailPage'
import DecisionsPage from '../pages/DecisionsPage'
import DoctorPage from '../pages/DoctorPage'
import FactDetailPage from '../pages/FactDetailPage'
import FactsPage from '../pages/FactsPage'
import HandoffPage from '../pages/HandoffPage'
import OverviewPage from '../pages/OverviewPage'
import PlanPage from '../pages/PlanPage'
import RequirementsPage from '../pages/RequirementsPage'
import ReviewDetailPage from '../pages/ReviewDetailPage'
import ReviewsPage from '../pages/ReviewsPage'
import SearchPage from '../pages/SearchPage'
import SessionDetailPage from '../pages/SessionDetailPage'
import SessionLogPage from '../pages/SessionLogPage'
import SessionsPage from '../pages/SessionsPage'
import TaskDetailPage from '../pages/TaskDetailPage'
import TasksPage from '../pages/TasksPage'
import { normalizePath, type RouteParams } from './router'

export type AppRoute = {
  path: string
  label: string
  component: ComponentType
  nav: boolean
}

export const ROUTES: readonly AppRoute[] = [
  { path: '/', label: 'Overview', component: OverviewPage, nav: true },
  { path: '/tasks', label: 'Tasks', component: TasksPage, nav: true },
  { path: '/tasks/:id', label: 'Task detail', component: TaskDetailPage, nav: false },
  { path: '/handoff', label: 'Handoff', component: HandoffPage, nav: true },
  { path: '/plan', label: 'Plan', component: PlanPage, nav: true },
  { path: '/decisions', label: 'Decisions', component: DecisionsPage, nav: true },
  {
    path: '/decisions/:ref',
    label: 'Decision detail',
    component: DecisionDetailPage,
    nav: false,
  },
  { path: '/facts', label: 'Facts', component: FactsPage, nav: true },
  { path: '/facts/:ref', label: 'Fact detail', component: FactDetailPage, nav: false },
  { path: '/sessions', label: 'Sessions', component: SessionsPage, nav: true },
  { path: '/sessions/:id', label: 'Session detail', component: SessionDetailPage, nav: false },
  { path: '/session-log', label: 'Session log', component: SessionLogPage, nav: true },
  { path: '/reviews', label: 'Reviews', component: ReviewsPage, nav: true },
  { path: '/reviews/:ref', label: 'Review detail', component: ReviewDetailPage, nav: false },
  { path: '/requirements', label: 'Requirements', component: RequirementsPage, nav: true },
  { path: '/doctor', label: 'Doctor', component: DoctorPage, nav: true },
  { path: '/search', label: 'Search', component: SearchPage, nav: true },
]

export const NAV_ROUTES: readonly AppRoute[] = ROUTES.filter((route) => route.nav)

export type RouteMatch = {
  route: AppRoute
  params: RouteParams
}

function splitPath(pathname: string): string[] {
  const normalized = normalizePath(pathname)
  if (normalized === '/') return []
  return normalized.slice(1).split('/')
}

export function matchRoute(pathname: string): RouteMatch | null {
  const pathParts = splitPath(pathname)
  for (const route of ROUTES) {
    const patternParts = splitPath(route.path)
    if (patternParts.length !== pathParts.length) continue
    const params: RouteParams = {}
    let matched = true
    for (let index = 0; index < patternParts.length; index += 1) {
      const pattern = patternParts[index]
      const segment = pathParts[index]
      if (pattern === undefined || segment === undefined) {
        matched = false
        break
      }
      if (pattern.startsWith(':')) {
        try {
          params[pattern.slice(1)] = decodeURIComponent(segment)
        } catch {
          matched = false
          break
        }
      } else if (pattern !== segment) {
        matched = false
        break
      }
    }
    if (matched) return { route, params }
  }
  return null
}

export function isRouteActive(route: AppRoute, pathname: string): boolean {
  const current = normalizePath(pathname)
  if (route.path === '/') return current === '/'
  return current === route.path || current.startsWith(`${route.path}/`)
}
