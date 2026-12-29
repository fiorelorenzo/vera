/**
 * When a connector signed in to with OAuth counts as lost, on the head's own connection status: only where it waits for the
 * person. A connection being made again, or one that failed, is left to the loader.
 */
const mockState = { reconnecting: false, flow: null };
const mockConnections = new Map();
const mockConfigs = {};

jest.mock('~/config', () => ({
  getOAuthReconnectionManager: () => ({ isReconnecting: () => mockState.reconnecting }),
  getFlowStateManager: () => ({ getFlowState: async () => mockState.flow }),
  getMCPServersRegistry: () => ({ resolveAllowlists: async () => ({}) }),
  getMCPManager: jest.fn(),
}));
jest.mock('~/server/services/MCP', () => ({
  ...jest.requireActual('~/server/services/MCP'),
  resolveAllMcpConfigs: async () => mockConfigs,
  getMCPSetupData: async () => ({
    mcpConfig: mockConfigs,
    appConnections: new Map(),
    userConnections: mockConnections,
    oauthServers: new Set(['crm']),
  }),
}));
jest.mock('~/models', () => ({
  findToken: async () => null,
  findPluginAuthsByKeys: async () => [],
  getUserTeamIds: async (userId) => (userId === 'ada' ? ['red'] : []),
  listTeamGives: async (teams) =>
    teams.includes('red') ? [{ teamId: 'red', kind: 'connector', ref: 'crm' }] : [],
}));
jest.mock('~/cache', () => ({ getLogStores: () => ({ get: async () => undefined }) }));
jest.mock('~/server/services/Config', () => ({}));
jest.mock('~/server/services/Config/app', () => ({ getAppConfig: jest.fn() }));
jest.mock('~/server/services/Tools/mcp', () => ({ reinitMCPServer: jest.fn() }));
jest.mock('~/server/services/GraphTokenService', () => ({}));
jest.mock('~/server/services/OboTokenService', () => ({}));
jest.mock('~/server/services/OboPolicyService', () => ({ createOboTrustChecker: jest.fn() }));

const { lostConnectors } = require('../ownAgentLevels');

const user = { id: 'ada', role: 'USER' };
const lost = async () =>
  (await lostConnectors(user, [{ server: 'crm' }])).map(({ server }) => server);
const connection = (connectionState) => ({
  connectionState,
  isStale: () => false,
  usesOAuth: () => true,
});

beforeEach(() => {
  delete process.env.TENANT_ACCESS;
  Object.assign(mockState, { reconnecting: false, flow: null });
  mockConnections.clear();
  mockConfigs.crm = {
    title: 'CRM',
    type: 'streamable-http',
    url: 'https://crm.test/mcp',
    requiresOAuth: true,
  };
});

/* A scheduled chat is checked for the person as the database holds them: no request has read their teams. */
describe('a connector only a team gives', () => {
  beforeEach(() => mockConnections.set('crm', connection('connected')));

  const access = (teams) =>
    JSON.stringify({ member: { grants: [], connectors: ['wiki'] }, roles: [], ...teams });

  it('is kept for a member of the team, and lost for anybody else and without teams', async () => {
    process.env.TENANT_ACCESS = access({ teams: {} });
    expect(await lostConnectors({ id: 'ada', role: 'USER' }, [{ server: 'crm' }])).toEqual([]);
    expect(await lostConnectors({ id: 'bob', role: 'USER' }, [{ server: 'crm' }])).toHaveLength(1);

    process.env.TENANT_ACCESS = access({});
    expect(await lostConnectors({ id: 'ada', role: 'USER' }, [{ server: 'crm' }])).toHaveLength(1);
  });
});

describe('a connector signed in to', () => {
  it('is lost when the person has to sign in again', async () => {
    expect(await lost()).toEqual(['crm']);
  });

  it.each([
    ['connected', () => mockConnections.set('crm', connection('connected'))],
    ['connecting', () => mockConnections.set('crm', connection('connecting'))],
    ['being reconnected', () => (mockState.reconnecting = true)],
    [
      'with a sign-in under way',
      () => (mockState.flow = { status: 'PENDING', createdAt: Date.now() }),
    ],
    ['whose connection failed', () => mockConnections.set('crm', connection('error'))],
  ])('is kept while it is %s', async (_what, state) => {
    state();
    expect(await lost()).toEqual([]);
  });

  it('is lost while a setting it needs is not filled in', async () => {
    mockConfigs.crm = { ...mockConfigs.crm, customUserVars: { TOKEN: { title: 'Token' } } };
    mockConnections.set('crm', connection('connected'));
    expect(await lost()).toEqual(['crm']);
  });
});
