import type { GateMode } from './config.js'

export const PROFILE_NAMES = ['all', 'memory', 'development', 'strict', 'admin', 'core'] as const
export type ProfileName = (typeof PROFILE_NAMES)[number]

const CORE_TOOLS = [
  'session_resume',
  'handoff_get',
  'handoff_set',
  'handoff_append',
  'decision_append',
  'decision_list',
  'decision_get',
  'fact_add',
  'fact_search',
  'fact_get',
  'plan_list',
  'plan_get',
  'plan_put',
  'search',
  'overview',
  'task_next',
  'task_get',
  'session_log_add',
  'session_get',
  'session_log_list',
] as const

const CORE_PROMPTS = ['plan-review'] as const

const CORE_RESOURCES = [
  'overview',
  'tasks',
  'task',
  'resume',
  'session',
  'handoff',
  'decisions',
  'decisions-history',
  'fact',
  'session-log',
  'plan',
] as const

const MEMORY_TOOLS = [
  'task_next',
  'task_list',
  'task_get',
  'session_log_add',
  'session_log_list',
  'decision_append',
  'decision_list',
  'decision_get',
  'handoff_get',
  'handoff_set',
  'handoff_append',
  'plan_list',
  'plan_get',
  'plan_put',
  'plan_delete',
  'plan_export',
  'overview',
  'search',
  'requirement_list',
  'criteria_get',
  'session_get',
  'session_list',
  'fact_add',
  'fact_get',
  'fact_confirm',
  'fact_health',
  'fact_search',
  'fact_dispute',
  'fact_qualify',
  'fact_resolve',
  'fact_supersede',
  'fact_history',
  'fact_link',
  'fact_neighbourhood',
  'context_for_task',
  'session_resume',
] as const

const DEVELOPMENT_EXTRA_TOOLS = [
  'task_create',
  'task_update',
  'task_delete',
  'task_set_deps',
  'task_claim',
  'task_renew',
  'task_release',
  'task_reclaim',
  'requirement_set',
  'criteria_set',
  'readiness_set',
  'readiness_get',
  'review_start',
  'review_record_findings',
  'review_refute',
  'review_resolve',
  'review_check',
  'review_coverage',
  'review_verify_criteria',
  'review_close',
  'review_get',
  'review_list',
  'review_health',
  'session_start',
  'session_checkpoint',
  'session_close',
] as const

const STRICT_EXTRA_TOOLS = ['project_doctor'] as const

const ADMIN_EXTRA_TOOLS = [
  'harness_export',
  'harness_import',
  'project_doctor',
  'entity_merge',
  'fact_unlink',
] as const

const MEMORY_PROMPTS = [
  'session-start',
  'plan-from-requirements',
  'plan-review',
  'drift-report',
] as const

const DEVELOPMENT_EXTRA_PROMPTS = [
  'readiness-brief',
  'code-review',
  'oracle-review',
  'review-refute',
  'review-triage',
  'review-recap',
  'task-completion',
] as const

const MEMORY_RESOURCES = [
  'overview',
  'tasks',
  'task',
  'resume',
  'sessions',
  'session',
  'handoff',
  'decisions',
  'decisions-history',
  'facts',
  'fact',
  'session-log',
  'plan',
] as const

const DEVELOPMENT_EXTRA_RESOURCES = ['reviews', 'review'] as const
const STRICT_EXTRA_RESOURCES = ['doctor'] as const

export const PROFILE_CAPABILITIES: Record<
  ProfileName,
  { tools: readonly string[]; prompts: readonly string[]; resources: readonly string[] }
> = {
  core: {
    tools: CORE_TOOLS,
    prompts: CORE_PROMPTS,
    resources: CORE_RESOURCES,
  },
  memory: {
    tools: MEMORY_TOOLS,
    prompts: MEMORY_PROMPTS,
    resources: MEMORY_RESOURCES,
  },
  development: {
    tools: [...MEMORY_TOOLS, ...DEVELOPMENT_EXTRA_TOOLS],
    prompts: [...MEMORY_PROMPTS, ...DEVELOPMENT_EXTRA_PROMPTS],
    resources: [...MEMORY_RESOURCES, ...DEVELOPMENT_EXTRA_RESOURCES],
  },
  strict: {
    tools: [...MEMORY_TOOLS, ...DEVELOPMENT_EXTRA_TOOLS, ...STRICT_EXTRA_TOOLS],
    prompts: [...MEMORY_PROMPTS, ...DEVELOPMENT_EXTRA_PROMPTS],
    resources: [...MEMORY_RESOURCES, ...DEVELOPMENT_EXTRA_RESOURCES, ...STRICT_EXTRA_RESOURCES],
  },
  admin: {
    tools: [...MEMORY_TOOLS, ...DEVELOPMENT_EXTRA_TOOLS, ...ADMIN_EXTRA_TOOLS],
    prompts: [...MEMORY_PROMPTS, ...DEVELOPMENT_EXTRA_PROMPTS],
    resources: [...MEMORY_RESOURCES, ...DEVELOPMENT_EXTRA_RESOURCES, ...STRICT_EXTRA_RESOURCES],
  },
  all: {
    tools: [...MEMORY_TOOLS, ...DEVELOPMENT_EXTRA_TOOLS, ...ADMIN_EXTRA_TOOLS],
    prompts: [...MEMORY_PROMPTS, ...DEVELOPMENT_EXTRA_PROMPTS],
    resources: [...MEMORY_RESOURCES, ...DEVELOPMENT_EXTRA_RESOURCES, ...STRICT_EXTRA_RESOURCES],
  },
}

const GATE_RANK: Record<GateMode, number> = { off: 0, warn: 1, enforce: 2 }

const PROFILE_GATE_FLOOR: Record<ProfileName, { reviewGate: GateMode; readinessGate: GateMode }> = {
  all: { reviewGate: 'off', readinessGate: 'off' },
  memory: { reviewGate: 'off', readinessGate: 'off' },
  development: { reviewGate: 'off', readinessGate: 'off' },
  strict: { reviewGate: 'enforce', readinessGate: 'enforce' },
  admin: { reviewGate: 'off', readinessGate: 'off' },
  core: { reviewGate: 'off', readinessGate: 'off' },
}

export function resolveProfile(raw: string | undefined): ProfileName {
  const trimmed = (raw ?? '').trim().toLowerCase()
  const value = trimmed.length === 0 ? 'core' : trimmed
  if (!PROFILE_NAMES.includes(value as ProfileName)) {
    throw new Error(`HARNESS_PROFILE must be one of ${PROFILE_NAMES.join(', ')}; got "${value}"`)
  }
  return value as ProfileName
}

export function applyProfileGates(
  profile: ProfileName,
  gates: { reviewGate: GateMode; readinessGate: GateMode },
): { reviewGate: GateMode; readinessGate: GateMode } {
  const floor = PROFILE_GATE_FLOOR[profile]
  return {
    reviewGate: strongerGate(gates.reviewGate, floor.reviewGate),
    readinessGate: strongerGate(gates.readinessGate, floor.readinessGate),
  }
}

function strongerGate(configured: GateMode, floor: GateMode): GateMode {
  return GATE_RANK[configured] >= GATE_RANK[floor] ? configured : floor
}

export function toolsForProfile(profile: ProfileName): readonly string[] {
  return PROFILE_CAPABILITIES[profile].tools
}

export function promptsForProfile(profile: ProfileName): readonly string[] {
  return PROFILE_CAPABILITIES[profile].prompts
}

export function resourcesForProfile(profile: ProfileName): readonly string[] {
  return PROFILE_CAPABILITIES[profile].resources
}
