import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { captureViewerToken, getViewerToken, setViewerToken } from './token'

describe('viewer token memory', () => {
  beforeEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
  })

  afterEach(() => {
    setViewerToken(null)
    window.history.replaceState(null, '', '/')
  })

  it('captures ?t= into memory and strips only that parameter from the URL', () => {
    window.history.replaceState(null, '', '/?t=secret-token&view=tasks#section')

    const token = captureViewerToken()

    expect(token).toBe('secret-token')
    expect(getViewerToken()).toBe('secret-token')
    expect(window.location.search).toBe('?view=tasks')
    expect(window.location.hash).toBe('#section')
    expect(new URLSearchParams(window.location.search).get('t')).toBeNull()
    expect(localStorage.length).toBe(0)
    expect(sessionStorage.length).toBe(0)
  })

  it('removes the token when it is the only query parameter', () => {
    window.history.replaceState(null, '', '/tasks?t=abc123')

    expect(captureViewerToken()).toBe('abc123')
    expect(window.location.pathname).toBe('/tasks')
    expect(window.location.search).toBe('')
  })

  it('keeps an existing memory token when the URL has no token', () => {
    setViewerToken('remembered')
    window.history.replaceState(null, '', '/facts?x=1')

    expect(captureViewerToken()).toBe('remembered')
    expect(getViewerToken()).toBe('remembered')
    expect(window.location.search).toBe('?x=1')
  })

  it('returns null when neither the URL nor memory has a token', () => {
    expect(captureViewerToken()).toBeNull()
    expect(getViewerToken()).toBeNull()
  })
})
