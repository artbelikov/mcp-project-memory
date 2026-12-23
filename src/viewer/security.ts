import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage, ServerResponse } from 'node:http'

export const VIEWER_CSP =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-ancestors 'none'"

export const VIEWER_SECURITY_HEADERS: Readonly<Record<string, string>> = {
  'Content-Security-Policy': VIEWER_CSP,
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
  'Cross-Origin-Opener-Policy': 'same-origin',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
}

export function applySecurityHeaders(res: ServerResponse): void {
  for (const [name, value] of Object.entries(VIEWER_SECURITY_HEADERS)) {
    res.setHeader(name, value)
  }
}

export function isLoopbackHost(hostHeader: string | undefined): boolean {
  if (typeof hostHeader !== 'string') return false
  const value = hostHeader.trim().toLowerCase()
  if (value.length === 0) return false
  let host = value
  let port = ''
  if (value.startsWith('[')) {
    const close = value.indexOf(']')
    if (close < 0) return false
    host = value.slice(1, close)
    const rest = value.slice(close + 1)
    if (rest.length > 0) {
      if (!rest.startsWith(':')) return false
      port = rest.slice(1)
    }
  } else {
    const firstColon = value.indexOf(':')
    if (firstColon >= 0) {
      if (value.indexOf(':', firstColon + 1) >= 0) return false
      host = value.slice(0, firstColon)
      port = value.slice(firstColon + 1)
    }
  }
  if (port.length > 0) {
    if (!/^\d{1,5}$/.test(port)) return false
    if (Number(port) > 65535) return false
  }
  return host === '127.0.0.1' || host === 'localhost' || host === '::1'
}

export function generateViewerToken(): string {
  return randomBytes(32).toString('base64url')
}

export function extractViewerToken(
  req: IncomingMessage,
  searchParams: URLSearchParams,
): string | null {
  const header = req.headers['x-viewer-token']
  const rawHeader = Array.isArray(header) ? header[0] : header
  if (typeof rawHeader === 'string' && rawHeader.length > 0) return rawHeader
  const queryToken = searchParams.get('t')
  return queryToken !== null && queryToken.length > 0 ? queryToken : null
}

export function tokensMatch(expected: string, presented: string | null): boolean {
  if (presented === null || expected.length === 0) return false
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest()
  const presentedDigest = createHash('sha256').update(presented, 'utf8').digest()
  return timingSafeEqual(expectedDigest, presentedDigest)
}
