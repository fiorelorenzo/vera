import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { logger } from '@librechat/data-schemas';
import type {
  TokenMethods,
  MCPLastToolListHolder,
  MCPLastToolListMethods,
} from '@librechat/data-schemas';
import type { LCAvailableTools, ParsedServerConfig } from './types';
import { DEFAULT_LOOKUP_CONCURRENCY } from '~/utils/concurrency';
import { MCP_APPS_CAPABILITY_PROFILE, STANDARD_MCP_CAPABILITY_PROFILE } from './capabilities';
import type { MCPClientCapabilityProfile } from './capabilities';
import { getMCPToolCatalogGeneration } from './toolsChanged';
import { requiresEphemeralUserConnection } from './utils';

/**
 * TENANT-ONLY (LOR-1704). The tool list a person last got from a server, kept in the database so that the first chat after a restart
 * does not connect every server of its voice before it calls the model. A list is served only under the configuration and the release
 * that wrote it, and is refreshed once the turn that was served it has had its first answer from the model.
 */
export interface MCPLastToolLists {
  load: (scope: MCPLastToolListScope) => Promise<LCAvailableTools | null>;
  save: (scope: MCPLastToolListScope & { tools: LCAvailableTools }) => Promise<void>;
  remove: (userId: string, serverNames?: readonly string[]) => Promise<void>;
  /**
   * What a change of the person's credential for a server removes (`store.ts`, `invalidateCachedTools`): the note, and the list
   * unless it stands under the sign-in the person holds now, so that a token refresh keeps it. A list whose sign-in ended or changed
   * after this goes at the next read.
   */
  invalidate: (userId: string, serverName: string) => Promise<void>;
  holders: () => Promise<MCPLastToolListHolder[]>;
  /** The note that a server did not answer (`holds.ts`): in place of the list and removed with it, under the configuration and no
   * release. */
  loadHold: (scope: MCPLastToolListScope) => Promise<MCPKeptHold | null>;
  saveHold: (scope: MCPLastToolListScope & { hold: MCPKeptHold }) => Promise<void>;
  releaseHold: (userId: string, serverName: string) => Promise<void>;
  /**
   * Removes every list and note that is not of one of these servers in one of these configurations, a person's own servers aside, and
   * answers whose they were. A server given without a configuration keeps all of its own.
   */
  prune: (servers: Array<{ serverName: string; configGeneration?: string }>) => Promise<string[]>;
}

export interface MCPKeptHold {
  needsSignIn: boolean;
  failures: number;
  /** Epoch milliseconds before which the server is not tried. */
  retryAt: number;
  /** Epoch milliseconds after which the note no longer stands. */
  expireAt: number;
}

export interface MCPLastToolListScope {
  userId: string;
  serverName: string;
  /** `getMCPToolCatalogGeneration`: address, transport, authentication and capability profile. */
  configGeneration: string;
  /** The profile `configGeneration` was taken under: each keeps its own list and note. */
  capabilityProfile?: MCPClientCapabilityProfile;
  /** The server signs the person in (`signsInByOAuth`): its list stands only under the sign-in that read it, while that holds. */
  underSignIn?: boolean;
  /** The server is a service of somebody else (`isOfAnotherService`): its list is no matter of this program's build. */
  anyRelease?: boolean;
  /** Of a list being saved: the sign-in of the connection that read it (`MCPConnection.getSignInId`). */
  signInId?: string;
}

let builtRelease: string | undefined;
/** A digest of the running build: a list another release wrote is not read. */
function runningRelease(): string {
  builtRelease ??= createHash('sha256').update(readFileSync(__filename)).digest('hex');
  return builtRelease;
}

/**
 * The store's methods, each asked of `models` only when called: the models load through the file that makes the lists. Typed as the
 * whole store, so a method left out does not compile (one was, and the prune at start stopped halfway for it).
 */
export function deferMCPLastToolListMethods(
  models: () => MCPLastToolListMethods,
): MCPLastToolListMethods {
  return {
    findMCPLastToolList: (...args) => models().findMCPLastToolList(...args),
    saveMCPLastToolList: (...args) => models().saveMCPLastToolList(...args),
    findMCPLastToolListHolders: () => models().findMCPLastToolListHolders(),
    findMCPKeptRow: (...args) => models().findMCPKeptRow(...args),
    findMCPServerHold: (...args) => models().findMCPServerHold(...args),
    saveMCPServerHold: (...args) => models().saveMCPServerHold(...args),
    deleteMCPServerHold: (...args) => models().deleteMCPServerHold(...args),
    deleteMCPListUnlessUnder: (...args) => models().deleteMCPListUnlessUnder(...args),
    deleteMCPKeptList: (...args) => models().deleteMCPKeptList(...args),
    deleteMCPLastToolLists: (...args) => models().deleteMCPLastToolLists(...args),
    pruneMCPLastToolLists: (...args) => models().pruneMCPLastToolLists(...args),
  };
}

/**
 * How a list is shaped by this program (`formatMCPServerTools`: what it hides, how it names, how it rewrites a schema), part of the
 * key of a list that outlives a build: after a change here such a list is not read. It is the digest of a fixed sample as formatted,
 * which `lastTools.spec.ts` compares, so a change of the formatting cannot pass without a new value here.
 */
export const LIST_FORM: string = 'd42e6a2cfaff0e9fbdec559046ddecc5f4d62ed2fc0e6c90a1691d5864f122a8';

export function createMCPLastToolLists(
  methods: MCPLastToolListMethods,
  release: () => string = runningRelease,
  /** `readMCPSignIn`. Without it no list of a server that signs people in is kept or read. */
  signIn?: (userId: string, serverName: string) => Promise<string | null>,
): MCPLastToolLists {
  const keyOf = (configGeneration: string): string =>
    createHash('sha256')
      .update(JSON.stringify([release(), configGeneration]))
      .digest('hex');
  /** Nor does the list of another's service, which an update of this program does not change. */
  const lastingKeyOf = (configGeneration: string): string =>
    createHash('sha256')
      .update(JSON.stringify(['list', LIST_FORM, configGeneration]))
      .digest('hex');
  const listKeyOf = ({ configGeneration, anyRelease }: MCPLastToolListScope): string =>
    anyRelease ? lastingKeyOf(configGeneration) : keyOf(configGeneration);
  /** A note's key carries no build: that a server wants the person's sign-in, or does not answer, is no matter of this program's
   * version, and an update must not have their next message try it again. */
  const noteKeyOf = (configGeneration: string): string =>
    createHash('sha256')
      .update(JSON.stringify(['note', configGeneration]))
      .digest('hex');

  /**
   * One line for a server that had to be connected for want of its list, with what stood in its place: the row is gone or replaced by
   * the time anybody looks. Digests of the key only, never a tool or a token.
   */
  async function sayMissed(scope: MCPLastToolListScope, reason?: string): Promise<void> {
    try {
      const row = await methods.findMCPKeptRow(scope);
      let found = 'none is kept';
      if (row && !row.list) {
        found = 'a note that it did not answer is kept instead';
      } else if (row && row.key !== listKeyOf(scope)) {
        found = `one is kept under key ${row.key.slice(0, 8)}, looked for under ${listKeyOf(scope).slice(0, 8)}`;
      } else if (row) {
        found = 'one is kept under another sign-in';
      }
      logger.info(
        `[MCP] No kept tool list for ${scope.serverName}: ${reason ? `${reason}; ` : ''}${found}`,
      );
    } catch (error) {
      logger.debug('[MCP] Could not say why a kept tool list was not found', error);
    }
  }

  return {
    async load(scope) {
      const { userId, serverName, capabilityProfile, underSignIn } = scope;
      let credential: string | undefined;
      if (underSignIn) {
        const held = await signIn?.(userId, serverName);
        if (held == null) {
          await sayMissed(scope, 'no sign-in that holds');
          await methods.deleteMCPKeptList({ userId, serverName });
          return null;
        }
        credential = held;
      }
      const tools = await methods.findMCPLastToolList(
        { userId, serverName, capabilityProfile },
        listKeyOf(scope),
        credential,
      );
      if (tools == null) {
        await sayMissed(scope);
        /** Read under another sign-in, or under none that is told apart: nobody's now. A list this sign-in wrote under another
         * configuration (a server whose inspection failed looks re-pointed) stays for when that configuration is back. */
        if (underSignIn) {
          await methods.deleteMCPKeptList({ userId, serverName }, credential);
        }
      }
      return tools == null ? null : (JSON.parse(tools) as LCAvailableTools);
    },
    async save(scope) {
      const { userId, serverName, capabilityProfile, tools, underSignIn, signInId } = scope;
      const credential = underSignIn ? await signIn?.(userId, serverName) : undefined;
      /** A list is kept only when the connection that read it used the sign-in the person holds. */
      if (underSignIn && (credential == null || credential !== signInId)) {
        return;
      }
      await methods.saveMCPLastToolList({
        ...(credential != null && { credential }),
        userId,
        serverName,
        capabilityProfile,
        key: listKeyOf(scope),
        tools: JSON.stringify(tools),
      });
    },
    remove: (userId, serverNames) => methods.deleteMCPLastToolLists(userId, serverNames),
    async invalidate(userId, serverName) {
      /** A sign-in that cannot be read keeps nothing: the list goes, and the sign-out or change that asked does not fail on it. */
      const held = await signIn?.(userId, serverName).catch(() => null);
      if (held == null) {
        await methods.deleteMCPLastToolLists(userId, [serverName]);
        return;
      }
      await methods.deleteMCPListUnlessUnder({ userId, serverName }, held);
    },
    holders: () => methods.findMCPLastToolListHolders(),
    async loadHold({ userId, serverName, capabilityProfile, configGeneration }) {
      const found = await methods.findMCPServerHold(
        { userId, serverName, capabilityProfile },
        noteKeyOf(configGeneration),
      );
      return (
        found && {
          ...found,
          retryAt: found.retryAt.getTime(),
          expireAt: found.expireAt.getTime(),
        }
      );
    },
    async saveHold({ userId, serverName, capabilityProfile, configGeneration, hold }) {
      await methods.saveMCPServerHold({
        userId,
        serverName,
        capabilityProfile,
        key: noteKeyOf(configGeneration),
        needsSignIn: hold.needsSignIn,
        failures: hold.failures,
        retryAt: new Date(hold.retryAt),
        expireAt: new Date(hold.expireAt),
      });
    },
    releaseHold: (userId, serverName) => methods.deleteMCPServerHold({ userId, serverName }),
    prune: (servers) =>
      methods.pruneMCPLastToolLists(
        servers.flatMap(({ serverName, configGeneration }) =>
          configGeneration == null
            ? [{ serverName }]
            : [
                { serverName, key: keyOf(configGeneration) },
                { serverName, key: lastingKeyOf(configGeneration) },
                { serverName, key: noteKeyOf(configGeneration) },
              ],
        ),
      ),
  };
}

/**
 * A server somebody else runs, reached over https: its tools change when they change it, not when this program is updated. A process
 * of this machine or a service on plain http is the installation's own, which an update may well change.
 */
export function isOfAnotherService(config: ParsedServerConfig): boolean {
  return 'url' in config && typeof config.url === 'string' && config.url.startsWith('https://');
}

/**
 * The head's servers as `prune` takes them, under each capability profile. A server whose inspection failed is a stand-in for its
 * configuration, not the configuration: nothing of it is judged, so a slow or unreachable server at a start loses no list and no note.
 */
export function keptListServers(
  configs: Record<string, ParsedServerConfig>,
): Array<{ serverName: string; configGeneration?: string }> {
  return Object.entries(configs).flatMap(([serverName, config]) =>
    config.inspectionFailed === true
      ? [{ serverName }]
      : [STANDARD_MCP_CAPABILITY_PROFILE, MCP_APPS_CAPABILITY_PROFILE].map((profile) => ({
          serverName,
          configGeneration: getMCPToolCatalogGeneration(config, profile),
        })),
  );
}

/** A server that signs the person in with tokens the head keeps for them. */
export function signsInByOAuth(config: ParsedServerConfig): boolean {
  return config.requiresOAuth === true || config.oauth != null;
}

/**
 * Whether a server's list may be kept, and so read: never one that acts on behalf of the person with the request's own credential, nor
 * a request-scoped one. A server that signs the person in keeps one only under a sign-in that holds (`underSignIn`).
 */
export function isKeptAcrossRestarts(config: ParsedServerConfig): boolean {
  return !(config.obo != null || requiresEphemeralUserConnection(config));
}

/**
 * Which sign-in a person holds for a server (`sign_in_id`), while it holds: an access token that has not expired, or a refresh token
 * that can still mint one. Null once neither is there, when the server refused the credential set or its refresh, and for records older
 * than the identity.
 */
export async function readMCPSignIn({
  userId,
  serverName,
  findToken,
}: {
  userId: string;
  serverName: string;
  findToken: TokenMethods['findToken'];
}): Promise<string | null> {
  const identifier = `mcp:${serverName}`;
  const [access, refresh, client] = await Promise.all([
    findToken({ userId, type: 'mcp_oauth', identifier }),
    findToken({ userId, type: 'mcp_oauth_refresh', identifier: `${identifier}:refresh` }),
    findToken({ userId, type: 'mcp_oauth_client', identifier: `${identifier}:client` }),
  ]);
  const held = [access, refresh].find(
    (token) => token != null && (!token.expiresAt || token.expiresAt > new Date()),
  );
  if (!held) {
    return null;
  }
  const read = (token: typeof held | null, name: string): string | undefined => {
    const metadata = token?.metadata as Map<string, unknown> | Record<string, unknown> | undefined;
    const value = metadata instanceof Map ? metadata.get(name) : metadata?.[name];
    return typeof value === 'string' && value.length > 0 ? value : undefined;
  };
  const set = read(client, 'credential_set_id');
  if (
    set != null &&
    (read(client, 'rejected_credential_set_id') === set ||
      read(client, 'refused_refresh_set_id') === set)
  ) {
    return null;
  }
  return read(held, 'sign_in_id') ?? null;
}

/** How long a refresh waits when the turn it came from reports no model call (a path with no turn timer, a turn that failed). */
const REFRESH_WAIT_LIMIT_MS = 10_000;

export interface RefreshOptions {
  /** A server that is a process of this machine: started after those that are only dialled. */
  stdio?: boolean;
  /** `concurrency.mcpCatalogLookups`: the refreshes of every turn together stay within it. */
  limit?: number;
}

interface Refresh {
  limit: number;
  run: () => Promise<void>;
}

const waiting = new WeakMap<object, Array<() => void>>();
const refreshing = new Set<string>();
const dialled: Refresh[] = [];
const spawned: Refresh[] = [];
let running = 0;

function pump(): void {
  for (;;) {
    const queue = dialled.length > 0 ? dialled : spawned;
    if (queue.length === 0 || running >= queue[0].limit) {
      return;
    }
    const { run } = queue.shift() as Refresh;
    running++;
    void run().finally(() => {
      running--;
      pump();
    });
  }
}

/**
 * Queues `refresh` until `startDeferredRefreshes(turn)`, or ten seconds at the latest. One refresh per `key` is queued or runs at a time.
 */
export function refreshAfterFirstCall(
  turn: object,
  key: string,
  refresh: () => Promise<unknown>,
  { stdio = false, limit = DEFAULT_LOOKUP_CONCURRENCY.mcpCatalogLookups }: RefreshOptions = {},
): void {
  if (refreshing.has(key)) {
    return;
  }
  refreshing.add(key);
  const run = async (): Promise<void> => {
    try {
      await refresh();
    } catch (error) {
      logger.warn('[MCP] Background tool list refresh failed', {
        error: error instanceof Error ? error.message : String(error),
      });
    } finally {
      refreshing.delete(key);
    }
  };
  let started = false;
  const start = (): void => {
    if (started) {
      return;
    }
    started = true;
    clearTimeout(timer);
    (stdio ? spawned : dialled).push({ limit, run });
    /** Once the whole batch of a turn is queued, so that its processes come after its dials. */
    queueMicrotask(pump);
  };
  const timer = setTimeout(start, REFRESH_WAIT_LIMIT_MS);
  timer.unref?.();
  const queued = waiting.get(turn);
  if (queued) {
    queued.push(start);
    return;
  }
  waiting.set(turn, [start]);
}

/** Starts what `refreshAfterFirstCall` queued for `turn`. */
export function startDeferredRefreshes(turn: object): void {
  const queued = waiting.get(turn);
  waiting.delete(turn);
  queued?.forEach((start) => start());
}
