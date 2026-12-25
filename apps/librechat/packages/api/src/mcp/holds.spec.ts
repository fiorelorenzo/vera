import type { MCPKeptHold } from './lastTools';
import type { ParsedServerConfig } from './types';
import { getMCPTurnHold, holdMCPServer, releaseMCPServer, isMCPServerHoldable } from './holds';

const config = { type: 'streamable-http', url: 'https://held.example.com' } as ParsedServerConfig;
const scope = { userId: 'person', serverName: 'held', serverConfig: config, generation: 'g1' };
const failed = { availableTools: null, needsSignIn: false };
const refused = { availableTools: null, needsSignIn: true };
const policy = { discoveryBackoffMs: [300_000, 600_000], reauthRetryMs: 1_800_000 };

/** The kept notes, as a restart finds them. */
function memoryStore() {
  const rows = new Map<string, MCPKeptHold>();
  return {
    rows,
    loadHold: async ({ serverName }: { serverName: string }) => rows.get(serverName) ?? null,
    saveHold: async ({ serverName, hold }: { serverName: string; hold: MCPKeptHold }) => {
      rows.set(serverName, hold);
    },
    releaseHold: async (_userId: string, serverName: string) => {
      rows.delete(serverName);
    },
  };
}

describe('turn holds (LOR-1704)', () => {
  let now = 1_000_000;
  beforeEach(async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    await releaseMCPServer(scope.userId, scope.serverName);
  });
  afterEach(() => jest.restoreAllMocks());

  /** Whether the hold is due a moment before `ms` have passed, and once they have. */
  const dueAround = async (ms: number) => {
    now += ms - 1;
    const before = (await getMCPTurnHold(scope))?.due;
    now += 1;
    return [before, (await getMCPTurnHold(scope))?.due];
  };

  it('tries a first failure again within a minute, and later only while it goes on failing', async () => {
    await holdMCPServer(scope, failed, policy);
    expect(await dueAround(60_000)).toEqual([false, true]);
    await holdMCPServer(scope, failed, policy);
    expect(await dueAround(300_000)).toEqual([false, true]);
    await holdMCPServer(scope, refused, policy);
    expect(await dueAround(1_800_000)).toEqual([false, true]);
  });

  it('forgets a server once its configuration or the credential behind it changed', async () => {
    await holdMCPServer(scope, failed, policy);
    expect(await getMCPTurnHold({ ...scope, generation: 'g2' })).toBeUndefined();
    await holdMCPServer(scope, failed, policy);
    const moved = { ...config, url: 'https://moved.example.com' } as ParsedServerConfig;
    expect(await getMCPTurnHold({ ...scope, serverConfig: moved })).toBeUndefined();
  });

  it('stops standing an hour after it was due', async () => {
    await holdMCPServer(scope, failed, policy);
    now += 60_000 + 60 * 60_000;
    expect(await getMCPTurnHold(scope)).toBeUndefined();
  });

  it('never holds a server whose sent headers carry the request own credential', () => {
    const withHeaders = (extra: object) => ({ ...config, ...extra }) as ParsedServerConfig;

    expect(isMCPServerHoldable(config)).toBe(true);
    expect(
      isMCPServerHoldable(
        withHeaders({ requestHeaders: { Authorization: '{{LIBRECHAT_OPENID_TOKEN}}' } }),
      ),
    ).toBe(false);
    expect(
      isMCPServerHoldable(
        withHeaders({ headers: { Authorization: 'Bearer {{LIBRECHAT_GRAPH_ACCESS_TOKEN}}' } }),
      ),
    ).toBe(false);
  });

  it('is read back after a restart, with its count, until it is released', async () => {
    const store = memoryStore();
    await holdMCPServer(scope, refused, policy, store);
    expect(store.rows.get('held')).toEqual({
      needsSignIn: true,
      failures: 1,
      retryAt: now + 1_800_000,
      expireAt: now + 1_800_000 + 60 * 60_000,
    });
    await releaseMCPServer(scope.userId, scope.serverName);

    await expect(getMCPTurnHold({ ...scope, generation: 'other' }, store)).resolves.toMatchObject({
      needsSignIn: true,
      due: false,
    });

    await releaseMCPServer(scope.userId, scope.serverName, store);
    await expect(getMCPTurnHold(scope, store)).resolves.toBeUndefined();
  });
});
