import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import { SERVER_NAME, SERVER_VERSION } from '../config.js'
import {
  type ProfileName,
  promptsForProfile,
  resolveProfile,
  resourcesForProfile,
  toolsForProfile,
} from '../profiles.js'
import type { HarnessStore } from '../store.js'
import { registerHarnessPrompts } from './prompts.js'
import { registerHarnessResources } from './resources.js'
import { registerContextTools } from './tools/context.js'
import { registerCriteriaTools } from './tools/criteria.js'
import { registerDiagnosticsTools } from './tools/diagnostics.js'
import { registerHandoffTools } from './tools/handoff.js'
import { registerInsightTools } from './tools/insight.js'
import { registerKnowledgeTools } from './tools/knowledge.js'
import { registerPlanTools } from './tools/plan.js'
import { registerPortabilityTools } from './tools/portability.js'
import { registerProgressTools } from './tools/progress.js'
import { registerReadinessTools } from './tools/readiness.js'
import { registerReviewTools } from './tools/reviews.js'
import { registerSessionTools } from './tools/sessions.js'
import { registerTaskTools } from './tools/tasks.js'

export type HarnessServerOptions = {
  profile?: ProfileName | string
}

export const SERVER_INSTRUCTIONS =
  'Use session_resume at session start where appropriate. Record decisions (decision_append), facts (fact_add), and handoffs (handoff_set/handoff_append) as work happens, using the search, plan, and task tools available in your active profile. Follow the active profile and gate settings; task and review lifecycle requires development, strict, all, or admin. The server never captures chats or runs commands. Strict evidence is client-submitted and validated for presence and consistency, not independently verified.'

export function buildHarnessServer(
  store: HarnessStore,
  options: HarnessServerOptions = {},
): McpServer {
  const profile = resolveProfile(options.profile)
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: SERVER_INSTRUCTIONS },
  )
  const registration = profileOnlyServer(server, profile)
  registerTaskTools(registration, store)
  registerCriteriaTools(registration, store)
  registerReadinessTools(registration, store)
  registerProgressTools(registration, store)
  registerHandoffTools(registration, store)
  registerPlanTools(registration, store)
  registerInsightTools(registration, store)
  registerKnowledgeTools(registration, store)
  registerReviewTools(registration, store)
  registerPortabilityTools(registration, store)
  registerDiagnosticsTools(registration, store)
  registerContextTools(registration, store)
  registerSessionTools(registration, store)
  registerHarnessPrompts(registration, store, profile)
  registerHarnessResources(registration, store)
  return server
}

function profileOnlyServer(server: McpServer, profile: ProfileName): McpServer {
  const tools = new Set(toolsForProfile(profile))
  const prompts = new Set(promptsForProfile(profile))
  const resources = new Set(resourcesForProfile(profile))
  return new Proxy(server, {
    get(target, property) {
      if (property === 'registerTool') {
        return (name: string, ...args: unknown[]) => {
          if (!tools.has(name)) return undefined
          return (target.registerTool as (...input: unknown[]) => unknown)(name, ...args)
        }
      }
      if (property === 'registerPrompt') {
        return (name: string, ...args: unknown[]) => {
          if (!prompts.has(name)) return undefined
          return (target.registerPrompt as (...input: unknown[]) => unknown)(name, ...args)
        }
      }
      if (property === 'registerResource') {
        return (name: string, ...args: unknown[]) => {
          if (!resources.has(name)) return undefined
          return (target.registerResource as (...input: unknown[]) => unknown)(name, ...args)
        }
      }
      const value = Reflect.get(target, property, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) as McpServer
}
