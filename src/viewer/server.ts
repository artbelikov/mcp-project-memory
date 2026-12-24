import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { DatabaseSync } from 'node:sqlite'
import { HarnessError } from '../errors.js'
import {
  isSqliteBusyError,
  openViewerSnapshot,
  type ViewerSnapshotOptions,
  validateViewerDatabase,
} from './database.js'
import { dispatchViewerApi, isViewerApiPath, isViewerHealPath } from './routes.js'
import {
  applySecurityHeaders,
  extractViewerToken,
  isLoopbackHost,
  tokensMatch,
} from './security.js'
import { assertViewerAssets, readViewerAsset } from './static.js'

export type { ViewerHealth } from './shapes.js'

export const VIEWER_HOST = '127.0.0.1'
export const VIEWER_DEFAULT_PORT = 0

export type ViewerSnapshotOpener = (dbPath: string, options?: ViewerSnapshotOptions) => DatabaseSync

export type ViewerServerOptions = {
  dbPath: string
  assetDir: string
  token: string
  port?: number
  busyTimeoutMs?: number
  snapshotOpener?: ViewerSnapshotOpener
  onServerError?: (error: unknown) => void
}

export type ViewerServerHandle = {
  server: Server
  host: string
  port: number
  url: string
  token: string
  dbPath: string
  assetDir: string
  close: () => Promise<void>
}

export type ViewerHttpError = {
  status: number
  code: string
  message: string
}

type ResolvedServerOptions = {
  dbPath: string
  assetDir: string
  token: string
  busyTimeoutMs?: number
  snapshotOpener: ViewerSnapshotOpener
}

type ErrorEnvelope = {
  error: {
    code: string
    message: string
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

export function mapViewerError(error: unknown): ViewerHttpError {
  if (error instanceof HarnessError) {
    if (error.code === 'conflict') {
      return { status: 409, code: 'db-busy', message: error.message }
    }
    if (error.code === 'not-found') {
      return { status: 404, code: 'not-found', message: error.message }
    }
    if (error.code === 'invalid') {
      return { status: 400, code: 'invalid-request', message: error.message }
    }
    return { status: 500, code: 'internal-error', message: error.message }
  }
  if (isSqliteBusyError(error)) {
    return {
      status: 409,
      code: 'db-busy',
      message: `database is busy or locked (SQLITE_BUSY); retry after the competing connection finishes${error instanceof Error ? ` (${error.message})` : ''}`,
    }
  }
  return { status: 500, code: 'internal-error', message: errorMessage(error) }
}

function sendJson(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  body: unknown,
  headers: Record<string, string> = {},
): void {
  if (res.headersSent) {
    res.end()
    return
  }
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
    ...headers,
  })
  if (req.method === 'HEAD') res.end()
  else res.end(payload)
}

function sendError(
  req: IncomingMessage,
  res: ServerResponse,
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): void {
  const envelope: ErrorEnvelope = { error: { code, message } }
  sendJson(req, res, status, envelope, headers)
}

function sendMarkdown(req: IncomingMessage, res: ServerResponse, body: string): void {
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(200, {
    'Content-Type': 'text/markdown; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  })
  if (req.method === 'HEAD') res.end()
  else res.end(body)
}

async function handleRequest(
  req: IncomingMessage,
  res: ServerResponse,
  options: ResolvedServerOptions,
): Promise<void> {
  applySecurityHeaders(res)
  const method = req.method ?? 'GET'
  const rawUrl = req.url ?? '/'
  const queryIndex = rawUrl.indexOf('?')
  const rawPath = queryIndex >= 0 ? rawUrl.slice(0, queryIndex) : rawUrl
  const search = queryIndex >= 0 ? rawUrl.slice(queryIndex + 1) : ''

  if (!isLoopbackHost(req.headers.host)) {
    sendError(req, res, 403, 'forbidden', 'viewer accepts loopback Host headers only')
    return
  }
  const healPath = isViewerHealPath(rawPath)
  const allowedMethods = healPath ? ['POST'] : ['GET', 'HEAD']
  if (!allowedMethods.includes(method)) {
    sendError(
      req,
      res,
      405,
      'method-not-allowed',
      healPath
        ? 'the doctor heal endpoint supports POST only'
        : 'viewer supports GET and HEAD only (POST is limited to /api/doctor/heal)',
      { Allow: allowedMethods.join(', ') },
    )
    return
  }
  if (method === 'POST') req.resume()
  const isApiPath = isViewerApiPath(rawPath)
  if (isApiPath) {
    const params = new URLSearchParams(search)
    if (!tokensMatch(options.token, extractViewerToken(req, params))) {
      sendError(
        req,
        res,
        401,
        'unauthorized',
        'a valid viewer token is required for /api requests; open the URL printed by the viewer CLI',
      )
      return
    }
    const result = dispatchViewerApi({ path: rawPath, method, search: params }, options)
    if (result === null) {
      sendError(req, res, 404, 'not-found', `unknown viewer API endpoint: ${method} ${rawPath}`)
      return
    }
    if (result.kind === 'markdown') sendMarkdown(req, res, result.body)
    else sendJson(req, res, 200, result.body)
    return
  }
  const asset = await readViewerAsset(options.assetDir, rawPath)
  if (!asset.ok) {
    sendError(req, res, asset.status, asset.code, asset.message)
    return
  }
  if (res.headersSent) {
    res.end()
    return
  }
  res.writeHead(200, {
    'Content-Type': asset.contentType,
    'Content-Length': asset.body.byteLength,
    'Cache-Control': asset.cacheControl,
  })
  if (method === 'HEAD') res.end()
  else res.end(asset.body)
}

function listenError(error: unknown, port: number): HarnessError {
  const code =
    error instanceof Error && 'code' in error && typeof error.code === 'string' ? error.code : ''
  if (code === 'EADDRINUSE') {
    return new HarnessError(
      'conflict',
      `viewer cannot listen on ${VIEWER_HOST}:${port}: port is already in use; choose another --port or omit --port for an ephemeral port`,
    )
  }
  if (code === 'EACCES') {
    return new HarnessError(
      'invalid',
      `viewer cannot listen on ${VIEWER_HOST}:${port}: permission denied`,
    )
  }
  return new HarnessError(
    'invalid',
    `viewer failed to listen on ${VIEWER_HOST}:${port}: ${errorMessage(error)}`,
  )
}

export async function createViewerServer(
  options: ViewerServerOptions,
): Promise<ViewerServerHandle> {
  validateViewerDatabase(options.dbPath)
  assertViewerAssets(options.assetDir)
  const port = options.port ?? VIEWER_DEFAULT_PORT
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    throw new HarnessError(
      'invalid',
      `viewer port must be an integer between 0 and 65535; got ${String(options.port)}`,
    )
  }
  const resolved: ResolvedServerOptions = {
    dbPath: options.dbPath,
    assetDir: options.assetDir,
    token: options.token,
    snapshotOpener: options.snapshotOpener ?? openViewerSnapshot,
    ...(options.busyTimeoutMs === undefined ? {} : { busyTimeoutMs: options.busyTimeoutMs }),
  }
  const server = createServer((req, res) => {
    handleRequest(req, res, resolved).catch((error: unknown) => {
      const mapped = mapViewerError(error)
      try {
        applySecurityHeaders(res)
        sendError(req, res, mapped.status, mapped.code, mapped.message)
      } catch {
        try {
          res.destroy()
        } catch {
          void 0
        }
      }
    })
  })
  await new Promise<void>((resolve, reject) => {
    const onError = (error: unknown): void => {
      server.off('listening', onListening)
      reject(listenError(error, port))
    }
    const onListening = (): void => {
      server.off('error', onError)
      resolve()
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, VIEWER_HOST)
  })
  const address = server.address()
  if (address === null || typeof address === 'string') {
    server.close()
    throw new HarnessError('invalid', 'viewer failed to determine its loopback listening address')
  }
  if (address.address !== VIEWER_HOST) {
    server.close()
    throw new HarnessError(
      'invalid',
      `viewer must bind ${VIEWER_HOST} only; bound ${address.address} instead`,
    )
  }
  const actualPort = address.port
  server.on('error', (error: unknown) => {
    options.onServerError?.(error)
  })
  let closed = false
  const close = async (): Promise<void> => {
    if (closed) return
    closed = true
    server.closeIdleConnections()
    server.closeAllConnections()
    await new Promise<void>((resolve) => {
      server.close(() => resolve())
    })
  }
  return {
    server,
    host: VIEWER_HOST,
    port: actualPort,
    url: `http://${VIEWER_HOST}:${actualPort}/?t=${options.token}`,
    token: options.token,
    dbPath: options.dbPath,
    assetDir: options.assetDir,
    close,
  }
}
