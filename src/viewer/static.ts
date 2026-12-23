import { lstatSync, realpathSync } from 'node:fs'
import { lstat, readFile, realpath } from 'node:fs/promises'
import path from 'node:path'
import { HarnessError } from '../errors.js'

const CONTENT_TYPES: Readonly<Record<string, string>> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.map': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.txt': 'text/plain; charset=utf-8',
  '.wasm': 'application/wasm',
}

const IMMUTABLE_CACHE = 'public, max-age=31536000, immutable'
const REVALIDATE_CACHE = 'no-cache'

export type ViewerAssetResolution =
  | {
      kind: 'file'
      filePath: string
      contentType: string
      cacheControl: string
    }
  | {
      kind: 'error'
      status: number
      code: string
      message: string
    }

function assetsMissingMessage(assetDir: string): string {
  return `viewer SPA assets are missing at "${path.join(assetDir, 'index.html')}"; run "pnpm ui:build" to build the UI before starting the viewer`
}

export function assertViewerAssets(assetDir: string): void {
  try {
    const root = realpathSync(assetDir)
    if (lstatSync(path.join(root, 'index.html')).isFile()) return
  } catch {
    void 0
  }
  throw new HarnessError('invalid', assetsMissingMessage(assetDir))
}

export function decodeViewerAssetPath(rawPath: string): string | null {
  if (!rawPath.startsWith('/')) return null
  if (rawPath.includes('\0')) return null
  const lowered = rawPath.toLowerCase()
  if (lowered.includes('%2f') || lowered.includes('%5c') || lowered.includes('%00')) return null
  let decoded: string
  try {
    decoded = decodeURIComponent(rawPath)
  } catch {
    return null
  }
  if (decoded.includes('\0') || decoded.includes('\\')) return null
  const segments = decoded.split('/')
  if (segments.some((segment) => segment === '..' || segment === '.')) return null
  return decoded
}

function contentTypeFor(filePath: string): string {
  const extension = path.extname(filePath).toLowerCase()
  return CONTENT_TYPES[extension] ?? 'application/octet-stream'
}

function isWithinRoot(root: string, target: string): boolean {
  const relative = path.relative(root, target)
  if (relative.length === 0) return false
  if (relative === '..' || relative.startsWith(`..${path.sep}`)) return false
  return !path.isAbsolute(relative)
}

async function realAssetRoot(assetDir: string): Promise<string | null> {
  try {
    return await realpath(assetDir)
  } catch {
    return null
  }
}

async function resolveContainedFile(root: string, candidate: string): Promise<string | null> {
  try {
    const info = await lstat(candidate)
    if (!info.isFile()) return null
    const target = await realpath(candidate)
    return isWithinRoot(root, target) ? target : null
  } catch {
    return null
  }
}

function assetNotFound(): ViewerAssetResolution {
  return { kind: 'error', status: 404, code: 'not-found', message: 'asset not found' }
}

function assetsMissingError(assetDir: string): ViewerAssetResolution {
  return {
    kind: 'error',
    status: 500,
    code: 'assets-missing',
    message: assetsMissingMessage(assetDir),
  }
}

export async function resolveViewerAsset(
  assetDir: string,
  rawPath: string,
): Promise<ViewerAssetResolution> {
  const decoded = decodeViewerAssetPath(rawPath)
  if (decoded === null) return assetNotFound()
  const root = await realAssetRoot(assetDir)
  if (root === null) return assetsMissingError(assetDir)
  const isIndexRequest = decoded === '/' || decoded === ''
  const isAssetRequest = decoded.startsWith('/assets/')
  if (!isIndexRequest) {
    const candidate = path.resolve(root, `.${decoded}`)
    if (!isWithinRoot(root, candidate)) return assetNotFound()
    const filePath = await resolveContainedFile(root, candidate)
    if (filePath !== null) {
      return {
        kind: 'file',
        filePath,
        contentType: contentTypeFor(candidate),
        cacheControl: isAssetRequest ? IMMUTABLE_CACHE : REVALIDATE_CACHE,
      }
    }
    if (isAssetRequest) return assetNotFound()
  }
  const indexFile = await resolveContainedFile(root, path.join(root, 'index.html'))
  if (indexFile === null) return assetsMissingError(assetDir)
  return {
    kind: 'file',
    filePath: indexFile,
    contentType: CONTENT_TYPES['.html'] as string,
    cacheControl: REVALIDATE_CACHE,
  }
}

export async function readViewerAsset(
  assetDir: string,
  rawPath: string,
): Promise<
  | { ok: true; body: Buffer; contentType: string; cacheControl: string }
  | { ok: false; status: number; code: string; message: string }
> {
  const resolution = await resolveViewerAsset(assetDir, rawPath)
  if (resolution.kind === 'error') {
    return {
      ok: false,
      status: resolution.status,
      code: resolution.code,
      message: resolution.message,
    }
  }
  try {
    const body = await readFile(resolution.filePath)
    return {
      ok: true,
      body,
      contentType: resolution.contentType,
      cacheControl: resolution.cacheControl,
    }
  } catch {
    return { ok: false, status: 404, code: 'not-found', message: 'asset not found' }
  }
}
