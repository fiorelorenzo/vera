const { findShadowedServerNames } = require('@librechat/api');
const { Constants, normalizeServerName, splitMCPToolKey } = require('librechat-data-provider');
const { keepHeldMcpTools } = require('../mcpToolHold');
const { buildMcpKeyServers } = require('../mcpKeyServers');

const entryFor = (server) => `${Constants.mcp_all}${Constants.mcp_delimiter}${server}`;

/** The two inputs the loader splits keys with: configured names (normalized) and the audit set. */
const serversFor = ({ configNames, auditNames }) => ({
  ...buildMcpKeyServers({ serverNames: configNames.map(normalizeServerName), auditNames }),
  healNames: [...new Set([...auditNames, ...configNames])],
});

/**
 * The loader's resolution (`handleTools.js`), with the registry holding every audited server:
 * split with the shared lists, look the segment up as-is, then through its alias. Null when the
 * loader would not execute the name (unknown or shadowed server).
 */
const loaderServer = (name, { configNames, auditNames }) => {
  const { names, aliases } = buildMcpKeyServers({
    serverNames: configNames.map(normalizeServerName),
    auditNames,
  });
  const segment = splitMCPToolKey(name, names)[1];
  if (segment == null || findShadowedServerNames(auditNames).has(segment)) {
    return null;
  }
  if (auditNames.includes(segment)) {
    return segment;
  }
  const aliased = aliases.get(segment);
  return aliased != null && aliased !== segment && auditNames.includes(aliased) ? aliased : null;
};

const keep = ({ agent, toolNames, servers, getAgent }) =>
  keepHeldMcpTools({
    agent,
    toolNames,
    getAgent: getAgent ?? jest.fn().mockResolvedValue(null),
    getServers: async () => servers,
  });

describe('keepHeldMcpTools whole-server entries', () => {
  it('does not admit a tool of a server whose name merely ends with the held server', async () => {
    const configNames = ['serverA', 'bar_mcp_serverA'];

    const kept = await keep({
      agent: { id: 'agent_x', tools: [entryFor('serverA')] },
      toolNames: ['t_mcp_serverA', 't_mcp_bar_mcp_serverA'],
      servers: serversFor({ configNames, auditNames: configNames }),
    });

    expect(kept).toEqual(['t_mcp_serverA']);
  });

  it('holds a server that needs normalizing under its normalized name after a revision move', async () => {
    const configNames = ['My Server', 'Other'];
    const agent = {
      id: 'agent_x',
      tools: [entryFor('My Server')],
      updatedAt: new Date('2026-10-05T10:00:00.000Z'),
    };
    const getAgent = jest.fn().mockResolvedValue({
      tools: [entryFor('My Server')],
      updatedAt: new Date('2026-10-05T10:05:00.000Z'),
    });

    const kept = await keep({
      agent,
      toolNames: ['x_mcp_My_Server', 'x_mcp_Other'],
      servers: serversFor({ configNames, auditNames: configNames }),
      getAgent,
    });

    expect(kept).toEqual(['x_mcp_My_Server']);
  });

  it('holds a user-owned server that is not in the configured or audited names', async () => {
    const configNames = ['double'];

    const kept = await keep({
      agent: { id: 'agent_x', tools: [entryFor('mydb')] },
      toolNames: ['search_mcp_mydb', 'search_mcp_other'],
      servers: serversFor({ configNames, auditNames: configNames }),
    });

    expect(kept).toEqual(['search_mcp_mydb']);
  });
});

/** mulberry32: a small seeded PRNG, so a failing case reproduces. */
const prng = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};

describe('keepHeldMcpTools against the loader (differential)', () => {
  const CASES = Number(process.env.MCP_HOLD_FUZZ_CASES) || 2000;
  const fragments = ['a', 'b', 'c', 'b c', 'Foo', 'foo', 'My Server', 'x!', 'x', 'Cfg One', 'mcp'];
  const joiners = ['_', '_mcp_', ' ', '-', '', '_mcp_'];
  const tools = ['t', 'x_mcp_y', 'a', 'get_mcp_server_version'];

  it(`keeps no name the loader sends to another server and refuses none it sends to the held one (${CASES} cases)`, async () => {
    const random = prng(0x5eed);
    const pick = (list) => list[Math.floor(random() * list.length)];
    const serverName = () => {
      const parts = 1 + Math.floor(random() * 3);
      let name = pick(fragments);
      for (let i = 1; i < parts; i++) {
        name += pick(joiners) + pick(fragments);
      }
      return name;
    };
    const several = (max, min = 0) => [
      ...new Set(Array.from({ length: min + Math.floor(random() * (max - min + 1)) }, serverName)),
    ];
    let kept = 0;
    let refused = 0;
    let misrouted = 0;
    let wronglyRefused = 0;

    for (let i = 0; i < CASES; i++) {
      const configNames = several(3, 1);
      const userNames = several(3).filter((name) => !configNames.includes(name));
      /** Sometimes initialization has no accessible set (safe config names): the audit is then
       *  the configured names alone and a user-owned server is simply not in it. */
      const auditNames = random() < 0.3 ? configNames : [...userNames, ...configNames];
      const known = [...new Set([...configNames, ...userNames])];
      const world = { configNames, auditNames };
      const heldServer = pick(known);
      const heldEntry = entryFor(random() < 0.5 ? heldServer : normalizeServerName(heldServer));
      const spellings = known.flatMap((name) => [
        name,
        normalizeServerName(name),
        `p_mcp_${name}`,
        name.toUpperCase(),
        `${name} `,
      ]);
      const names = [
        ...new Set(
          [pick(tools), pick(tools)].flatMap((tool) =>
            spellings.map((spelling) => `${tool}${Constants.mcp_delimiter}${spelling}`),
          ),
        ),
      ];
      const servers = serversFor(world);
      const moved = random() < 0.5;
      const agent = {
        id: 'agent_x',
        tools: [heldEntry],
        ...(moved ? { updatedAt: new Date(1000) } : {}),
      };
      const getAgent = jest
        .fn()
        .mockResolvedValue({ tools: [heldEntry], updatedAt: new Date(moved ? 2000 : 1000) });

      const keptNames = new Set(await keep({ agent, toolNames: names, servers, getAgent }));
      const heldTarget = loaderServer(heldEntry, world);

      for (const name of names) {
        const target = loaderServer(name, world);
        const sameServer = target != null && target === heldTarget;
        if (keptNames.has(name)) {
          kept++;
          if (target != null && !sameServer) {
            misrouted++;
          }
        } else {
          refused++;
          if (sameServer) {
            wronglyRefused++;
          }
        }
      }
    }

    expect({ misrouted, wronglyRefused }).toEqual({ misrouted: 0, wronglyRefused: 0 });
    expect(kept).toBeGreaterThan(0);
    expect(refused).toBeGreaterThan(kept);
  });
});
