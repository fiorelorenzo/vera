import { logger } from '@librechat/data-schemas';
import type { LCAvailableTools, ParsedServerConfig } from './types';
import type { MCPServerCatalogRecoveryPolicy } from './catalog/recovery';
import type { MCPClientCapabilityProfile } from './capabilities';
import type { MCPLastToolLists } from './lastTools';
import { DEFAULT_RECOVERY_POLICY } from './catalog/recovery';
import { getMCPToolCatalogGeneration } from './toolsChanged';
import { applyRequestHeaders, requiresEphemeralUserConnection } from './utils';

/**
 * TENANT-ONLY (LOR-1704). The servers a turn found broken: unreachable, refusing the person, or waiting for their sign-in. While the
 * note stands a person's message is not held for such a server; once its back-off is over it is tried behind the answer. A note is one
 * person's and one server's, and stands only for the configuration and the credential generation it was made under, so signing in,
 * reconnecting or re-pointing the server is a server never tried. Kept in memory and beside the kept tool lists (`lastTools.ts`), so a
 * restart forgets neither: the generation is a process's own, a sign-in or reconnect removes the kept note as it moves the generation,
 * and a note read back stands for the generation of the reader.
 */
export interface MCPTurnHold {
  /** What the failed attempt still listed, replayed to the turn that does not try. */
  availableTools: LCAvailableTools | null;
  needsSignIn: boolean;
}

export interface MCPTurnHoldScope {
  userId: string;
  serverName: string;
  serverConfig: ParsedServerConfig;
  /** `getMCPToolsCacheGeneration`: a sign-in, reconnect or credential change moves it. */
  generation: string | undefined;
  capabilityProfile?: MCPClientCapabilityProfile;
}

/** Where the notes outlive a restart. */
export type MCPKeptHolds = Partial<Pick<MCPLastToolLists, 'loadHold' | 'saveHold' | 'releaseHold'>>;

interface HoldRecord extends MCPTurnHold {
  configKey: string;
  generation: string | undefined;
  failures: number;
  retryAt: number;
  expireAt: number;
}

/** A first failure that asks for no sign-in may be a passing one: it is tried again soon, and later only if it goes on failing. */
const FIRST_BACKOFF_MS = 60_000;
/** How long past its retry time a note still stands, so an idle person's next message is not held either. */
const STANDS_AFTER_RETRY_MS = 60 * 60_000;
const MAX_RECORDS = 10_000;
const records = new Map<string, HoldRecord>();

/**
 * Never a server whose credential is the request's own (on behalf of the person, their OpenID or Graph token, a value of the request): what
 * one request could not do says nothing of the next, and no sign-in here would move its generation.
 */
export function isMCPServerHoldable(config: ParsedServerConfig): boolean {
  const sent = applyRequestHeaders(config);
  const { url, headers, env, args } = sent as {
    url?: string;
    headers?: Record<string, string>;
    env?: Record<string, string>;
    args?: string[];
  };
  return !(
    config.obo != null ||
    requiresEphemeralUserConnection(sent) ||
    /\{\{LIBRECHAT_(?:OPENID|GRAPH)_/.test(JSON.stringify([url, headers, env, args]))
  );
}

const recordKey = (userId: string, serverName: string): string =>
  JSON.stringify([userId, serverName]);

const configKeyOf = ({ serverConfig, capabilityProfile }: MCPTurnHoldScope): string =>
  getMCPToolCatalogGeneration(serverConfig, capabilityProfile);

function remember(key: string, record: HoldRecord): void {
  records.delete(key);
  records.set(key, record);
  if (records.size > MAX_RECORDS) {
    records.delete(records.keys().next().value as string);
  }
}

/** Best effort: a note that cannot be kept or read costs a message a connection, never its answer. */
async function kept<T>(work: () => Promise<T> | undefined): Promise<T | undefined> {
  try {
    return await work();
  } catch (error) {
    logger.warn('[MCP] Could not keep or read the note of a server that did not answer', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

function current(scope: MCPTurnHoldScope): HoldRecord | undefined {
  const key = recordKey(scope.userId, scope.serverName);
  const record = records.get(key);
  if (!record) {
    return undefined;
  }
  if (
    record.generation !== scope.generation ||
    record.configKey !== configKeyOf(scope) ||
    record.expireAt <= Date.now()
  ) {
    records.delete(key);
    return undefined;
  }
  return record;
}

async function restore(
  scope: MCPTurnHoldScope,
  store: MCPKeptHolds | undefined,
): Promise<HoldRecord | undefined> {
  const configKey = configKeyOf(scope);
  const saved = await kept(() =>
    store?.loadHold?.({
      userId: scope.userId,
      serverName: scope.serverName,
      capabilityProfile: scope.capabilityProfile,
      configGeneration: configKey,
    }),
  );
  if (!saved || saved.expireAt <= Date.now()) {
    return undefined;
  }
  const record: HoldRecord = {
    availableTools: null,
    ...saved,
    generation: scope.generation,
    configKey,
  };
  remember(recordKey(scope.userId, scope.serverName), record);
  return record;
}

/** The hold on this server for this person, `due` once it may be tried again, behind the answer. */
export async function getMCPTurnHold(
  scope: MCPTurnHoldScope,
  store?: MCPKeptHolds,
): Promise<(MCPTurnHold & { due: boolean }) | undefined> {
  if (!isMCPServerHoldable(scope.serverConfig)) {
    return undefined;
  }
  const record = current(scope) ?? (await restore(scope, store));
  if (!record) {
    return undefined;
  }
  return {
    availableTools: record.availableTools,
    needsSignIn: record.needsSignIn,
    due: record.retryAt <= Date.now(),
  };
}

/**
 * Records an attempt that failed or asked for a sign-in. `guard` runs the write of the kept note where nothing can move the
 * credential generation under it.
 */
export async function holdMCPServer(
  scope: MCPTurnHoldScope,
  hold: MCPTurnHold,
  recoveryPolicy?: Partial<MCPServerCatalogRecoveryPolicy>,
  store?: MCPKeptHolds,
  guard: (write: () => Promise<void>) => Promise<unknown> = (write) => write(),
): Promise<void> {
  if (!isMCPServerHoldable(scope.serverConfig)) {
    return;
  }
  const policy = { ...DEFAULT_RECOVERY_POLICY, ...recoveryPolicy };
  const backoff = [FIRST_BACKOFF_MS, ...policy.discoveryBackoffMs];
  const before = current(scope) ?? (await restore(scope, store));
  const failures = (before?.failures ?? 0) + 1;
  const delay = hold.needsSignIn
    ? policy.reauthRetryMs
    : backoff[Math.min(failures, backoff.length) - 1];
  const retryAt = Date.now() + delay;
  const record: HoldRecord = {
    ...hold,
    configKey: configKeyOf(scope),
    generation: scope.generation,
    failures,
    retryAt,
    expireAt: retryAt + STANDS_AFTER_RETRY_MS,
  };
  remember(recordKey(scope.userId, scope.serverName), record);
  await kept(() =>
    guard(async () => {
      await store?.saveHold?.({
        userId: scope.userId,
        serverName: scope.serverName,
        capabilityProfile: scope.capabilityProfile,
        configGeneration: record.configKey,
        hold: {
          needsSignIn: hold.needsSignIn,
          failures,
          retryAt,
          expireAt: record.expireAt,
        },
      });
    }),
  );
}

/** The server answered, or there is nothing left to hold. */
export async function releaseMCPServer(
  userId: string,
  serverName: string,
  store?: MCPKeptHolds,
): Promise<void> {
  records.delete(recordKey(userId, serverName));
  await kept(() => store?.releaseHold?.(userId, serverName));
}
