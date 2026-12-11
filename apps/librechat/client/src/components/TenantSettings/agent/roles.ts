import type { TranslationKeys } from '~/hooks';
import { modelGroups, providersOf } from '../models/ops';
import type { ModelGroup } from '../models/ops';

type Config = Record<string, any>;

/**
 * The roles of the coding agent a model is chosen for (`dispatch.agent.models`, `packages/harness-local/omp-config.mjs`'s `OMP_MODEL_ROLES`: the
 * service refuses any other), in the order they are read: the one that does the work first.
 */
export const AGENT_ROLES = ['default', 'smol', 'slow', 'plan', 'commit', 'task', 'vision'] as const;
export type AgentRole = (typeof AGENT_ROLES)[number];

export const ROLE_WORDS: Record<AgentRole, { name: TranslationKeys; help: TranslationKeys }> = {
  default: {
    name: 'com_tenant_settings_agent_role_default',
    help: 'com_tenant_settings_agent_role_default_help',
  },
  smol: {
    name: 'com_tenant_settings_agent_role_smol',
    help: 'com_tenant_settings_agent_role_smol_help',
  },
  slow: {
    name: 'com_tenant_settings_agent_role_slow',
    help: 'com_tenant_settings_agent_role_slow_help',
  },
  plan: {
    name: 'com_tenant_settings_agent_role_plan',
    help: 'com_tenant_settings_agent_role_plan_help',
  },
  commit: {
    name: 'com_tenant_settings_agent_role_commit',
    help: 'com_tenant_settings_agent_role_commit_help',
  },
  task: {
    name: 'com_tenant_settings_agent_role_task',
    help: 'com_tenant_settings_agent_role_task_help',
  },
  vision: {
    name: 'com_tenant_settings_agent_role_vision',
    help: 'com_tenant_settings_agent_role_vision_help',
  },
};

/** The thinking levels (`dispatch.agent.thinking`, omp's `defaultThinkingLevel`), from the lightest, with `auto` last. */
export const THINKING_LEVELS = [
  'minimal',
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'auto',
] as const;

export const THINKING_WORDS: Record<(typeof THINKING_LEVELS)[number], TranslationKeys> = {
  minimal: 'com_tenant_settings_agent_thinking_minimal',
  low: 'com_tenant_settings_agent_thinking_low',
  medium: 'com_tenant_settings_agent_thinking_medium',
  high: 'com_tenant_settings_agent_thinking_high',
  xhigh: 'com_tenant_settings_agent_thinking_xhigh',
  max: 'com_tenant_settings_agent_thinking_max',
  auto: 'com_tenant_settings_agent_thinking_auto',
};

/**
 * The provider kinds the coding agent reaches inside an assignment's container: an Anthropic, OpenAI or Google key, the omp gateway, and a Claude or a ChatGPT plan of
 * the subscription pool. Bedrock, Vertex and an OpenAI-compatible endpoint have no way in (`ompProviderOf`, `packages/harness-local/omp-config.mjs`, which is what the
 * service refuses on).
 */
const REACHABLE_KINDS = new Set(['anthropic', 'omp-gateway', 'openai', 'google', 'subscription']);

/** The models a role may be given: those of the installation's providers that the coding agent can reach. */
export const agentModelGroups = (config: Config | undefined): ModelGroup[] =>
  modelGroups(providersOf(config).filter((provider) => REACHABLE_KINDS.has(String(provider.kind))));

/** The model a role holds, staged edits over the file: a reference, or undefined when the role is left to the agent. */
export const agentModels = (value: unknown): Partial<Record<AgentRole, string>> =>
  value !== null && typeof value === 'object' ? (value as Partial<Record<AgentRole, string>>) : {};
