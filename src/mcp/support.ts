import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { HarnessError } from '../errors.js'

export const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  openWorldHint: false,
} as const

export const ADDITIVE_ANNOTATIONS = {
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const

export const DESTRUCTIVE_ANNOTATIONS = {
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
} as const

export const IDEMPOTENT_ADDITIVE_ANNOTATIONS = {
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

export const IDEMPOTENT_DESTRUCTIVE_ANNOTATIONS = {
  destructiveHint: true,
  idempotentHint: true,
  openWorldHint: false,
} as const

export function asToolResult(value: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] }
}

export function asTextResult(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

export function guard<A>(run: (args: A) => CallToolResult): (args: A) => CallToolResult {
  return (args) => {
    try {
      return run(args)
    } catch (error) {
      if (error instanceof HarnessError) {
        return {
          content: [{ type: 'text', text: `${error.code}: ${error.message}` }],
          isError: true,
        }
      }
      throw error
    }
  }
}
