export class RequestVersionGuard {
  private version = 0

  next(): number {
    this.version += 1
    return this.version
  }

  isCurrent(version: number): boolean {
    return version === this.version
  }

  invalidate(): void {
    this.version += 1
  }
}

export function isAbortError(error: unknown): boolean {
  if (error instanceof DOMException) return error.name === 'AbortError'
  return error instanceof Error && error.name === 'AbortError'
}
