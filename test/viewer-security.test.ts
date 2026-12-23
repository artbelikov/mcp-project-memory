import type { IncomingMessage, ServerResponse } from 'node:http'
import { describe, expect, it } from 'vitest'
import {
  applySecurityHeaders,
  extractViewerToken,
  generateViewerToken,
  isLoopbackHost,
  tokensMatch,
  VIEWER_CSP,
  VIEWER_SECURITY_HEADERS,
} from '../src/viewer/security.js'

function fakeRequest(headers: Record<string, string | string[] | undefined>): IncomingMessage {
  return { headers } as unknown as IncomingMessage
}

describe('viewer security headers', () => {
  it('applies strict CSP and security headers without CORS', () => {
    expect(VIEWER_CSP).toBe(
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'",
    )
    expect(Object.keys(VIEWER_SECURITY_HEADERS).map((name) => name.toLowerCase())).not.toContain(
      'access-control-allow-origin',
    )
    const headers = new Map<string, string>()
    const res = {
      setHeader(name: string, value: string) {
        headers.set(name.toLowerCase(), value)
      },
    } as unknown as ServerResponse
    applySecurityHeaders(res)
    expect(headers.get('content-security-policy')).toBe(VIEWER_CSP)
    expect(headers.get('x-content-type-options')).toBe('nosniff')
    expect(headers.get('x-frame-options')).toBe('DENY')
    expect(headers.get('referrer-policy')).toBe('no-referrer')
    expect(headers.get('cross-origin-opener-policy')).toBe('same-origin')
    expect(headers.get('cross-origin-resource-policy')).toBe('same-origin')
    expect(headers.get('permissions-policy')).toBe('camera=(), microphone=(), geolocation=()')
    expect(headers.has('access-control-allow-origin')).toBe(false)
  })
})

describe('viewer loopback Host validation', () => {
  it('accepts loopback hosts with optional ports', () => {
    for (const host of [
      '127.0.0.1',
      '127.0.0.1:4317',
      'localhost',
      'LOCALHOST:4317',
      '[::1]',
      '[::1]:4317',
      ' 127.0.0.1 ',
    ]) {
      expect(isLoopbackHost(host), host).toBe(true)
    }
  })

  it('rejects non-loopback and malformed hosts', () => {
    for (const host of [
      undefined,
      '',
      '   ',
      'evil.example',
      '127.0.0.1.evil.example',
      'localhost.evil.example',
      '192.168.1.2:4317',
      '127.0.0.2:4317',
      '127.0.0.1:abc',
      '127.0.0.1:70000',
      '127.0.0.1:123456',
      '[::1',
      '[::1]x',
      '[::1]:abc',
      '::1',
      '::1:4317',
      ':4317',
    ]) {
      expect(isLoopbackHost(host), String(host)).toBe(false)
    }
  })
})

describe('viewer tokens', () => {
  it('generates random URL-safe per-launch tokens', () => {
    const first = generateViewerToken()
    const second = generateViewerToken()
    expect(first).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(second).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(first).not.toBe(second)
  })

  it('extracts tokens from the header first and falls back to the query', () => {
    expect(
      extractViewerToken(
        fakeRequest({ 'x-viewer-token': 'header-token' }),
        new URLSearchParams('t=query-token'),
      ),
    ).toBe('header-token')
    expect(
      extractViewerToken(
        fakeRequest({ 'x-viewer-token': ['first-token', 'second-token'] }),
        new URLSearchParams(),
      ),
    ).toBe('first-token')
    expect(
      extractViewerToken(
        fakeRequest({ 'x-viewer-token': '' }),
        new URLSearchParams('t=query-token'),
      ),
    ).toBe('query-token')
    expect(extractViewerToken(fakeRequest({}), new URLSearchParams('t=query-token'))).toBe(
      'query-token',
    )
    expect(extractViewerToken(fakeRequest({}), new URLSearchParams('t='))).toBeNull()
    expect(extractViewerToken(fakeRequest({}), new URLSearchParams())).toBeNull()
  })

  it('compares tokens in constant time and rejects missing or empty values', () => {
    expect(tokensMatch('expected-token', 'expected-token')).toBe(true)
    expect(tokensMatch('expected-token', 'different-token')).toBe(false)
    expect(tokensMatch('expected-token', 'short')).toBe(false)
    expect(tokensMatch('expected-token', 'a-much-longer-presented-token')).toBe(false)
    expect(tokensMatch('expected-token', null)).toBe(false)
    expect(tokensMatch('expected-token', '')).toBe(false)
    expect(tokensMatch('', '')).toBe(false)
  })
})
