import type { LCAvailableTools, ParsedServerConfig } from './types';
import type { MCPServerCatalogRecoveryPolicy } from './catalog/recovery';
import { DEFAULT_RECOVERY_POLICY } from './catalog/recovery';
import { getMCPToolCatalogGeneration } from './toolsChanged';

/**
 * TENANT-ONLY (LOR-1704). The servers a turn found broken: unreachable, refusing the person, or waiting for their sign-in. Until the
 * record is gone a person's message is not held while such a server is tried; once its back-off is over it is tried behind the answer.
 * The schedule is the catalog recovery's. A record is one person's and one server's, and stands only for the configuration and the
 * credential generation it was made under, so signing in, reconnecting or re-pointing the server is a server never tried.
 * In memory: after a restart a broken server is tried once before the answer again.
 */
export interface MCPTurnHold {
  /** What the failed attempt still listed, replayed to the turn that does not try. */
  availableTools: LCAvailableTools | null;
  needsSignIn: boolean;
  /** The sign-in the attempt asked the person for, its address only while it is good. */
  signIn?: { authURL?: string; options?: { expiresAt?: number } };
}

export interface MCPTurnHoldScope {
  userId: string;
  serverName: string;
  serverConfig: ParsedServerConfig;
  /** `getMCPToolsCacheGeneration`: a sign-in, reconnect or credential change moves it. */
  generation: string | undefined;
}

interface HoldRecord extends MCPTurnHold {
  configKey: string;
  generation: string | undefined;
  failures: number;
  retryAt: number;
}

const MAX_RECORDS = 10_000;
const records = new Map<string, HoldRecord>();

const recordKey = (userId: string, serverName: string): string =>
  JSON.stringify([userId, serverName]);

function current({
  userId,
  serverName,
  serverConfig,
  generation,
}: MCPTurnHoldScope): HoldRecord | undefined {
  const key = recordKey(userId, serverName);
  const record = records.get(key);
  if (!record) {
    return undefined;
  }
  if (
    record.generation !== generation ||
    record.configKey !== getMCPToolCatalogGeneration(serverConfig)
  ) {
    records.delete(key);
    return undefined;
  }
  return record;
}

/** The hold on this server for this person, `due` once it may be tried again, behind the answer. */
export function getMCPTurnHold(
  scope: MCPTurnHoldScope,
): (MCPTurnHold & { due: boolean }) | undefined {
  const record = current(scope);
  if (!record) {
    return undefined;
  }
  const expiresAt = record.signIn?.options?.expiresAt;
  return {
    availableTools: record.availableTools,
    needsSignIn: record.needsSignIn,
    ...(record.signIn && {
      signIn: expiresAt == null || expiresAt > Date.now() ? record.signIn : {},
    }),
    due: record.retryAt <= Date.now(),
  };
}

/** Records an attempt that failed or asked for a sign-in. */
export function holdMCPServer(
  scope: MCPTurnHoldScope,
  hold: MCPTurnHold,
  recoveryPolicy?: Partial<MCPServerCatalogRecoveryPolicy>,
): void {
  const policy = { ...DEFAULT_RECOVERY_POLICY, ...recoveryPolicy };
  const backoff = policy.discoveryBackoffMs.length
    ? policy.discoveryBackoffMs
    : DEFAULT_RECOVERY_POLICY.discoveryBackoffMs;
  const failures = (current(scope)?.failures ?? 0) + 1;
  const delay = hold.needsSignIn
    ? policy.reauthRetryMs
    : backoff[Math.min(failures, backoff.length) - 1];
  const key = recordKey(scope.userId, scope.serverName);
  records.delete(key);
  records.set(key, {
    ...hold,
    configKey: getMCPToolCatalogGeneration(scope.serverConfig),
    generation: scope.generation,
    failures,
    retryAt: Date.now() + delay,
  });
  if (records.size > MAX_RECORDS) {
    records.delete(records.keys().next().value as string);
  }
}

/** The server answered, or there is nothing left to hold. */
export function releaseMCPServer(userId: string, serverName: string): void {
  records.delete(recordKey(userId, serverName));
}
