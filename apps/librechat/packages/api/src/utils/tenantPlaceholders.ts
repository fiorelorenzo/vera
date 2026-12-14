/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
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
export type TenantCallContext = { agentId?: string };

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

/** Runs `fn` as the call of `context`'s agent: every tenant placeholder resolved inside it, headers included, is for that agent. */
export function withTenantCall<T>(context: TenantCallContext, fn: () => T): T {
  return callContext.run(context, fn);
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
export function resolveTenantPlaceholders(value: string, user?: Partial<IUser>): string {
  if (resolver == null || typeof value !== 'string' || !TENANT_PLACEHOLDER_PATTERN.test(value)) {
    return value;
  }
  return resolver(value, user, callContext.getStore());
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
