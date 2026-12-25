import type { ParsedServerConfig } from './types';
import { getMCPTurnHold, holdMCPServer, releaseMCPServer } from './holds';

const scope = {
  userId: 'person',
  serverName: 'held',
  serverConfig: { type: 'streamable-http', url: 'https://held.example.com' } as ParsedServerConfig,
  generation: 'g1',
};
const failed = { availableTools: null, needsSignIn: false };
const policy = { discoveryBackoffMs: [1000, 2000], reauthRetryMs: 5000 };

describe('turn holds (LOR-1704)', () => {
  let now = 1_000_000;
  beforeEach(() => {
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    releaseMCPServer(scope.userId, scope.serverName);
  });
  afterEach(() => jest.restoreAllMocks());

  /** Whether the hold is due a moment before `ms` have passed, and once they have. */
  const dueAround = (ms: number) => {
    now += ms - 1;
    const before = getMCPTurnHold(scope)?.due;
    now += 1;
    return [before, getMCPTurnHold(scope)?.due];
  };

  it('waits longer each time it fails again, and as long as a sign-in for a refusal', () => {
    holdMCPServer(scope, failed, policy);
    expect(dueAround(1000)).toEqual([false, true]);
    holdMCPServer(scope, failed, policy);
    expect(dueAround(2000)).toEqual([false, true]);
    holdMCPServer(scope, { ...failed, needsSignIn: true }, policy);
    expect(dueAround(5000)).toEqual([false, true]);
  });

  it('forgets a server once its configuration or the credential behind it changed', () => {
    holdMCPServer(scope, failed, policy);
    expect(getMCPTurnHold({ ...scope, generation: 'g2' })).toBeUndefined();
    holdMCPServer(scope, failed, policy);
    const moved = { ...scope.serverConfig, url: 'https://moved.example.com' } as ParsedServerConfig;
    expect(getMCPTurnHold({ ...scope, serverConfig: moved })).toBeUndefined();
  });

  it('stops giving the address of a sign-in that expired', () => {
    const signIn = { authURL: 'https://signin.example.com', options: { expiresAt: now + 100 } };
    holdMCPServer(scope, { ...failed, needsSignIn: true, signIn }, policy);
    expect(getMCPTurnHold(scope)?.signIn).toEqual(signIn);
    now += 100;
    expect(getMCPTurnHold(scope)?.signIn).toEqual({});
  });
});
