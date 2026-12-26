/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * The two placeholders a rendered `librechat.yaml` carries for an installation with several people,
 * which the head fills per person and per request:
 *
 *   `{{VERA_IDENTITY:<aud>}}`  the signed identity of the signed-in person for the service named `aud`
 *   `{{VERA_USER_BANK}}`        the person's own memory bank
 *   `{{VERA_USER_KEY}}`         the person's key (lowercase head id), the author tag of a group memory
 *
 * This package cannot reach `api/server/services/tenantIdentity.js` (the HMAC and the key live there, once), so the
 * api registers one resolver at startup (`setTenantPlaceholderResolver`, `api/server/index.js`) and `processMCPEnv`
 * and the MCP connection call it. With no resolver registered a placeholder stays literal, as an unknown one always
 * has, and a config without these placeholders is never touched: a one-user installation renders none.
 *
 * The user is only ever the verified session's (`req.user`) the caller already holds: nothing here reads a body, a
 * query, a tool argument or an MCP `_meta`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import type { IUser } from '@librechat/data-schemas';

/** What a tool call adds to the placeholders it resolves: the agent whose tool it is (`MCPManager.callTool`), set by the head, never from a tool argument. */
export type TenantCallContext = {
  agentId?: string;
  /** The project of the chat that makes the call, resolved by the head (`projects/context.ts`). */
  projectId?: string;
  /** The paired machine the call is relayed for (`machineConnectors.js`), which has no agent of the head. */
  machineId?: string;
  /** How long the identity signed for this resolution lives, when the call that holds it needs longer than the default minute (the browser guard's file tools, which upload after a fetch that can take minutes). */
  identityTtlSec?: number;
};

/** Fills every tenant placeholder in `value` for `user` (empty for one it cannot fill, a throw for a bank it must refuse); `context` is the running tool call's, when there is one. */
export type TenantPlaceholderResolver = (
  value: string,
  user?: Partial<IUser>,
  context?: TenantCallContext,
) => string;

/**
 * The tool call in flight. A user's connection is shared by every voice's calls and its headers are asked for on each request,
 * so the agent cannot live on the connection (two voices calling at once would see each other's): it follows the call's own
 * async chain, down to the request that reads the headers.
 */
const callContext = new AsyncLocalStorage<TenantCallContext>();

/** Runs `fn` as the call of `context`'s agent: every tenant placeholder resolved inside it, headers included, is for that agent. A call relayed for a machine stays that machine's further in. */
export function withTenantCall<T>(context: TenantCallContext, fn: () => T): T {
  const machineId = context.machineId ?? callContext.getStore()?.machineId;
  return callContext.run(machineId == null ? context : { ...context, machineId }, fn);
}

/** One tenant placeholder, whichever kind. Non-global so `test` stays stateless. */
export const TENANT_PLACEHOLDER_PATTERN: RegExp =
  /\{\{VERA_(?:IDENTITY:[a-z][a-z-]{0,31}|USER_BANK|USER_KEY)\}\}/;

let resolver: TenantPlaceholderResolver | undefined;

/** Registers the process-wide resolver (the api, at startup); `undefined` removes it. */
export function setTenantPlaceholderResolver(fn?: TenantPlaceholderResolver): void {
  resolver = fn;
}

/** `value` with its tenant placeholders filled for `user`; unchanged without a resolver or a placeholder. */
export function resolveTenantPlaceholders(
  value: string,
  user?: Partial<IUser>,
  extra?: Pick<TenantCallContext, 'identityTtlSec'>,
): string {
  if (resolver == null || typeof value !== 'string' || !TENANT_PLACEHOLDER_PATTERN.test(value)) {
    return value;
  }
  return resolver(
    value,
    user,
    extra ? { ...callContext.getStore(), ...extra } : callContext.getStore(),
  );
}

/** The `_meta` key a stdio browser mount's call carries the head-signed workspace identity under (`vera/identity`). */
export const WORKSPACE_IDENTITY_META = 'vera/identity';

/**
 * The shim fetches a file (up to minutes for a cold profile) before it uploads it with this identity, so the value is signed for the longest an identity may live (`MAX_TTL_SEC` of
 * `identity.mjs`) and not the default minute. It stays in the shim's memory for one call and the service still wants its own bearer.
 */
export const WORKSPACE_IDENTITY_TTL_SEC = 300;

/** The shim flag the renderer adds to a browser mount whose voice mounts the workspace (`guard/workspace-tools.mjs`). */
const WORKSPACE_TOOLS_FLAG = '--workspace-tools';

/** The shim flag the renderer adds to every browser mount, so the tabs a turn opens are closed when it ends (`guard/mcp-shim.mjs`). */
const TURN_TABS_FLAG = '--turn-tabs';

/** Whether `config` is the browser guard's shim started with `--turn-tabs`: it is told which conversation each call is of. */
export const startsTurnTabs = (config?: unknown): boolean => hasShimFlag(config, TURN_TABS_FLAG);

/** The conversations that have called such a shim and whose tabs are still to be closed, so a turn with no browser asks nothing. */
const browserConversations = new Set<string>();
export const markBrowserConversation = (conversationId: string): void => {
  browserConversations.add(conversationId);
};
/** Whether `conversationId` had such a call, forgetting it: the caller marks it again when its tabs could not all be closed. */
export const takeBrowserConversation = (conversationId: string): boolean =>
  browserConversations.delete(conversationId);

/** Whether `config` is the browser guard's shim started with `--workspace-tools`. */
export const startsWorkspaceTools = (config?: unknown): boolean =>
  hasShimFlag(config, WORKSPACE_TOOLS_FLAG);

/**
 * Whether `config` is the browser guard's shim started with `flag` among its own flags: the arguments between the shim's path and the `--` that starts
 * the browser server's command. The same word after the `--` is an argument of the browser server.
 */
function hasShimFlag(config: unknown, flag: string): boolean {
  const server = config as { command?: unknown; args?: unknown } | null | undefined;
  if (typeof server?.command !== 'string' || !Array.isArray(server.args)) {
    return false;
  }
  const args = server.args.map(String);
  const shim = args.findIndex((arg) => arg.endsWith('browser-guard/mcp-shim.mjs'));
  if (shim < 0) {
    return false;
  }
  const sep = args.indexOf('--', shim + 1);
  return args.slice(shim + 1, sep < 0 ? undefined : sep).includes(flag);
}

/**
 * TENANT-ONLY. The identity the browser guard's workspace tools act as, for one call: the signed-in person, the voice of the agent whose tool this is, for the `workspace`
 * audience, signed by the head exactly as the header of the `workspace` server is (the same placeholder and resolver). A stdio server has no header to carry it, and its process
 * belongs to the person but not to a voice, so it rides in the call's `_meta` and only for a server that asks for it with `--workspace-tools`: no other stdio server is handed a
 * signed identity. Empty when it cannot be signed (no key, no usable session, an agent that is no voice), and the shim then refuses. Call it inside `withTenantCall`.
 */
export function workspaceIdentityMeta(
  config: unknown,
  user?: Partial<IUser>,
): Record<string, string> | undefined {
  if (!startsWorkspaceTools(config)) {
    return undefined;
  }
  const signed = resolveTenantPlaceholders('{{VERA_IDENTITY:workspace}}', user, {
    identityTtlSec: WORKSPACE_IDENTITY_TTL_SEC,
  });
  return signed !== '' && !signed.includes('{{')
    ? { [WORKSPACE_IDENTITY_META]: signed }
    : undefined;
}

/**
 * The headers of a server config that carry a tenant placeholder, recomputed on every call, or `undefined` when
 * there are none or no resolver is registered. The signed identity lives about a minute and a user connection
 * lives longer, so the transport asks for these on every request rather than keeping the value it was built with.
 * Header names are lowercased, as the connection's runtime headers are. Only the person's id and email are kept.
 */
export function tenantHeaderProvider(
  config: { headers?: Record<string, string | undefined> } | undefined,
  user?: Partial<IUser>,
): (() => Record<string, string>) | undefined {
  if (resolver == null) {
    return undefined;
  }
  const templated = Object.entries(config?.headers ?? {}).filter(
    (entry): entry is [string, string] =>
      typeof entry[1] === 'string' && TENANT_PLACEHOLDER_PATTERN.test(entry[1]),
  );
  if (templated.length === 0) {
    return undefined;
  }
  const who = { id: user?.id, _id: user?._id, email: user?.email } as Partial<IUser>;
  return () =>
    Object.fromEntries(
      templated.map(([name, template]) => [
        name.toLowerCase(),
        resolveTenantPlaceholders(template, who),
      ]),
    );
}
