import type { AppConfig } from '@librechat/data-schemas';
import type { HookCallback } from '@librechat/agents';
import { resolveTenantPlaceholders } from '~/utils/tenantPlaceholders';
import type { GuardAsk } from './question';

/**
 * Per-run context handed to a {@link ToolApprovalHookFactory} when a run is built. It carries
 * the request-scoped facts the SDK's `PreToolUse` hook input does NOT include — the user, the
 * conversation, the tenant, and the resolved app config — so a process-wide hook can
 * specialize its decision per request (e.g. "auto-approve for admins", "stricter for tenant
 * X"). The SDK input already provides the per-call facts (tool name, args, agent, thread,
 * turn); this fills the request-identity gap.
 */
export interface ToolApprovalHookContext {
  /** The requesting user's id, when authenticated. */
  userId?: string;
  /** TENANT-ONLY: the requesting user's email, from the verified session. */
  userEmail?: string;
  /**
   * TENANT-ONLY: the head's signature of the requesting user for the host service `audience`, made now (it lives a minute, a run lasts longer);
   * empty when the head cannot sign. A hook asks a host service as the person with it (`guard/chat-approval-hook.mjs`) and holds no key.
   */
  identityFor?: (audience: string) => string;
  /** The conversation (== LangGraph `thread_id`) the run belongs to. */
  conversationId?: string;
  /** TENANT-ONLY: the project of the run's chat, which a new chat's stored record may not name yet. */
  projectId?: string;
  /** Tenant id, in multi-tenant deployments. */
  tenantId?: string;
  /** The resolved app config for the request. */
  appConfig?: AppConfig;
  /**
   * TENANT-ONLY: a refusal tells the host that a call of the agent `agentId` (`agent`, by name) did not run because nobody
   * could say what it does on `connector`, so that the person is told too (`registerToolRefusal`).
   */
  noteUnasked?: (
    agentId: string,
    agent: string,
    connector: { server: string; label: string },
  ) => void;
  /** TENANT-ONLY: a hook that asks tells the host what it read of the action it asks about, by the call's id. */
  noteAsk?: (toolCallId: string, ask: GuardAsk) => void;
}

/**
 * A programmatic tool-approval hook: a `PreToolUse` callback that decides `allow` / `ask` /
 * `deny` (and may rewrite the tool args via `updatedInput` or restrict the offered decisions
 * via `allowedDecisions`) from the FULL live call — tool name, args, executing agent, thread,
 * turn — not just the static name lists in `endpoints.agents.toolApproval`. Return an empty
 * object (`{}`) to abstain and fall through to the configured policy / other hooks.
 *
 * Hooks COMPOSE with the static policy through the SDK's `PreToolUse` fold, which resolves
 * decisions `deny` > `ask` > `allow`. A hook can therefore only ever TIGHTEN a configured
 * `ask` / `deny` — it can never silently auto-approve past policy. To loosen, change the
 * static policy. (The SDK's own `createWorkspacePolicyHook` is this exact shape.)
 */
export type ToolApprovalHook = HookCallback<'PreToolUse'>;

/**
 * Builds a {@link ToolApprovalHook} for one run from its {@link ToolApprovalHookContext}.
 * Return `undefined` to opt out of this run entirely (e.g. the policy doesn't apply to this
 * user, or the app config disables the hook) — cheaper and clearer than a hook that always
 * abstains. Registered process-wide via {@link registerToolApprovalHook}.
 */
export type ToolApprovalHookFactory = (
  context: ToolApprovalHookContext,
) => ToolApprovalHook | undefined;

export interface ResolvedToolApprovalHook {
  hook: ToolApprovalHook;
  matcher?: string;
  /** Optional admission-only scope for hooks that inspect the executing agent at runtime. */
  agentIds?: ReadonlySet<string>;
  /** Complete set of tool names this hook can ask about; omission means unresolved. */
  toolNames?: readonly string[];
}

interface RegisteredHook {
  factory: ToolApprovalHookFactory;
  /** Optional regex matched against the tool name (the `PreToolUse` matcher `pattern`). */
  matcher?: string;
}

/**
 * Process-wide registry of tool-approval hook factories. Populated once at startup by host
 * code / plugins; read per run by {@link buildToolApprovalHooks}. Kept module-private so the
 * only mutations go through the register/clear API (registration order is preserved, which
 * the SDK's last-writer-wins precedence for `updatedInput` / `allowedDecisions` relies on).
 */
const registeredHooks: RegisteredHook[] = [];

/**
 * Register a programmatic tool-approval hook (process-wide). Call once at startup. Returns an
 * unregister function that removes exactly this registration.
 *
 * Inert unless tool approval is enabled. Hooks run in the `PreToolUse` fold of
 * both interactive and headless runs (see {@link buildToolApprovalHooks} /
 * `buildHITLRunWiring`). Headless `ask` decisions are denied without pausing.
 * They compose with, and can only tighten, the static policy.
 *
 * @param factory Builds the per-run hook from its context; return `undefined` to opt out.
 * @param options.matcher Optional regex string matched against the tool name — omit to run for
 *   every tool. Patterns are compiled with `new RegExp` by the SDK without a sandbox, so only
 *   register trusted / length-bounded patterns.
 */
export function registerToolApprovalHook(
  factory: ToolApprovalHookFactory,
  options: { matcher?: string } = {},
): () => void {
  const entry: RegisteredHook = { factory, matcher: options.matcher };
  registeredHooks.push(entry);
  return () => {
    const index = registeredHooks.indexOf(entry);
    if (index >= 0) {
      registeredHooks.splice(index, 1);
    }
  };
}

/** Number of currently-registered hook factories (diagnostics / tests). */
export function getRegisteredToolApprovalHookCount(): number {
  return registeredHooks.length;
}

/** Remove every registered hook. Test/teardown helper. */
export function clearToolApprovalHooks(): void {
  registeredHooks.length = 0;
}

/**
 * Resolve the registered hook factories against a run's {@link ToolApprovalHookContext} into
 * concrete `PreToolUse` hooks (each with its optional tool-name matcher). Factories that
 * return `undefined` (opt out for this run) are dropped. Registration order is preserved.
 *
 * Consumed by `buildHITLRunWiring`, which registers these AFTER the static-policy hook so a
 * host hook's `updatedInput` / `allowedDecisions` win the SDK's last-writer-wins precedence.
 */
export function buildToolApprovalHooks(
  context: ToolApprovalHookContext,
): ResolvedToolApprovalHook[] {
  const built: ResolvedToolApprovalHook[] = [];
  /** TENANT-ONLY */
  const identityFor = (audience: string): string => {
    const signed = resolveTenantPlaceholders(`{{VERA_IDENTITY:${audience}}}`, {
      id: context.userId,
      email: context.userEmail,
      tenantId: context.tenantId,
    });
    return signed.includes('{{') ? '' : signed;
  };
  for (const { factory, matcher } of registeredHooks) {
    const hook = factory({ ...context, identityFor });
    if (hook) {
      built.push({ hook, matcher });
    }
  }
  return built;
}

/**
 * TENANT-ONLY: why a call of the run does not run, or undefined to leave it to the hooks. Asked of every call, and again
 * with `asking` where some hook would ask about it.
 */
export type ToolRefusal = (
  input: Parameters<ToolApprovalHook>[0],
  asking: boolean,
) => Promise<string | undefined> | string | undefined;

const registeredRefusals: ((context: ToolApprovalHookContext) => ToolRefusal | undefined)[] = [];

/**
 * TENANT-ONLY: registers a refusal (process-wide, once at startup); returns what removes it. It can only deny, so unlike a
 * registered hook it makes no run one that could pause (`admission.ts`).
 */
export function registerToolRefusal(
  factory: (context: ToolApprovalHookContext) => ToolRefusal | undefined,
): () => void {
  registeredRefusals.push(factory);
  return () => {
    const index = registeredRefusals.indexOf(factory);
    if (index >= 0) {
      registeredRefusals.splice(index, 1);
    }
  };
}

/** TENANT-ONLY: the refusals of one run. */
export function buildToolRefusals(context: ToolApprovalHookContext): ToolRefusal[] {
  return registeredRefusals
    .map((factory) => factory(context))
    .filter((refusal): refusal is ToolRefusal => refusal != null);
}

/** Whether any resolved hook matcher can run for one of the supplied tool names. */
export function resolvedToolApprovalHooksCanMatch(
  hooks: readonly ResolvedToolApprovalHook[],
  toolNames: readonly string[],
  agentId?: string,
): boolean {
  return hooks.some(({ matcher, agentIds }) => {
    if (agentIds != null && (agentId == null || !agentIds.has(agentId))) {
      return false;
    }
    if (matcher == null) {
      return toolNames.length > 0;
    }
    let regex: RegExp;
    try {
      regex = new RegExp(matcher);
    } catch {
      return false;
    }
    return toolNames.some((name) => {
      regex.lastIndex = 0;
      return regex.test(name);
    });
  });
}
