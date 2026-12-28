const { Constants, normalizeServerName } = require('librechat-data-provider');
const { buildMcpKeyServers } = require('../mcpKeyServers');
const { reachNote, addReachNote } = require('../tenantReach');

jest.mock('../MCP', () => ({
  resolveMcpServerContext: jest.fn(async () => ({
    serverNames: ['crm', 'wiki', 'browser-sam', 'dispatch'],
    rawServerNames: ['crm', 'wiki', 'browser-sam', 'dispatch'],
  })),
  resolveCollisionAuditNames: jest.fn(async ({ rawServerNames }) => ({
    names: rawServerNames,
    complete: true,
  })),
  resolveAllMcpConfigs: jest.fn(async () => ({ wiki: { title: 'Team wiki' } })),
}));

const CONFIGURED = ['crm', 'wiki', 'browser-sam', 'dispatch'];
const key = (tool, server) => `${tool}${Constants.mcp_delimiter}${server}`;
const wholeServer = (server) => `${Constants.mcp_all}${Constants.mcp_delimiter}${server}`;

const ACCESS = {
  owner: 'owner@example.com',
  ownerUserId: 'u0',
  member: { grants: [], voices: ['*'], connectors: ['wiki'] },
  roles: [
    {
      name: 'sales',
      admin: false,
      members: ['sam@example.com'],
      grants: [],
      voices: ['*'],
      connectors: ['crm', 'wiki', 'dispatch', 'browser-sam'],
    },
  ],
  serverOwners: { 'browser-sam': 'sam@example.com' },
};

const servers = buildMcpKeyServers({
  serverNames: CONFIGURED.map(normalizeServerName),
  auditNames: CONFIGURED,
});
const tools = [key('read', 'crm'), key('read', 'wiki'), wholeServer('dispatch')];
const TITLES = { wiki: 'Team wiki' };
const titleOf = (serverName) => TITLES[serverName] ?? serverName;
const note = (email) => reachNote({ user: { email }, tools, servers, titleOf });

beforeEach(() => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
});

afterEach(() => {
  delete process.env.TENANT_ACCESS;
});

describe('the note about what a person reaches through a voice', () => {
  it('names the services a narrowed person reaches, by title, and says the others are not theirs', () => {
    const text = note('olga@example.com');
    expect(text).toContain('only these services: Team wiki.');
    expect(text).toContain('not available to this person');
    expect(text).not.toMatch(/crm|dispatch/);
  });

  it('says so when nothing the voice mounts is reached', () => {
    const only = reachNote({
      user: { email: 'olga@example.com' },
      tools: [key('read', 'crm')],
      servers,
    });
    expect(only).toContain('reaches none of the services');
  });

  it('is absent for a person who loses nothing, and for the owner', () => {
    expect(note('sam@example.com')).toBeNull();
    expect(note('owner@example.com')).toBeNull();
  });

  it('names what the person turned off, to someone who loses nothing else', () => {
    const text = reachNote({
      user: { email: 'sam@example.com' },
      tools,
      servers,
      titleOf,
      off: new Set(['crm']),
    });
    expect(text).toContain('turned these off for you on the Agents page');
    expect(text).toMatch(/turn them back on: crm\./);
    expect(text).toContain('only these services: Team wiki, dispatch.');
  });

  it('is absent when the voice mounts no service', () => {
    expect(
      reachNote({ user: { email: 'olga@example.com' }, tools: ['execute_code'], servers }),
    ).toBeNull();
  });
});

describe('the note reaches the run, never the stored voice', () => {
  const run = async (email, config) => {
    const agent = { id: 'agent_vera', instructions: 'You use crm and wiki.', tools };
    await addReachNote({ req: { user: { id: 'u', email } }, agent, config });
    return { agent, config };
  };

  it('appends to the turn additional instructions and leaves the instructions alone', async () => {
    const { agent, config } = await run('olga@example.com', {
      instructions: 'You use crm and wiki.',
      additional_instructions: 'Today is Monday.',
    });
    expect(config.additional_instructions).toMatch(
      /^Today is Monday\.\n\nReach of this person: .*Team wiki/,
    );
    expect(config.instructions).toBe('You use crm and wiki.');
    expect(agent.instructions).toBe('You use crm and wiki.');
  });

  it('adds nothing for the owner', async () => {
    const { config } = await run('owner@example.com', { instructions: 'x' });
    expect(config.additional_instructions).toBeUndefined();
  });
});
