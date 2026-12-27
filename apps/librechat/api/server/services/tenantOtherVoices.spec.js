const { addOtherVoicesNote, otherVoicesNote } = require('./tenantOtherVoices');

const ada = { email: 'ada@example.com' };
const ben = { email: 'ben@example.com' };

const voice = (name, ...servers) => ({
  id: `agent_${name}`,
  name,
  tools: servers.map((server) => `read_mcp_${server}`),
});
const acme = voice('Acme', 'gws-acme', 'ada-notes', 'memory');
const reading = { ...voice('Acme reading', 'gws-acme'), category: 'helper' };

describe('what a voice is told the other voices reach', () => {
  const previous = process.env.TENANT_ACCESS;
  beforeAll(() => {
    process.env.TENANT_ACCESS = JSON.stringify({
      owner: 'owner@example.com',
      member: { voices: ['*'], connectors: ['gws-acme'] },
      serverOwners: { 'ada-notes': 'ada@example.com' },
      serviceServers: { memory: {} },
    });
  });
  afterAll(() => {
    process.env.TENANT_ACCESS = previous;
  });

  it('names a connector somebody owns to them alone, and never a service of the installation', () => {
    expect(otherVoicesNote(ada, [acme])).toContain('- Acme: `ada-notes`, `gws-acme`');
    expect(otherVoicesNote(ben, [acme])).toContain('- Acme: `gws-acme`\n');
    expect(otherVoicesNote(ben, [acme])).not.toContain('ada-notes');
    expect(otherVoicesNote(ada, [acme])).not.toContain('memory');
  });

  it('advertises no voice for a service the person turned off', () => {
    expect(otherVoicesNote(ada, [acme], new Set(['ada-notes']))).toContain('- Acme: `gws-acme`\n');
    expect(otherVoicesNote(ada, [acme], new Set(['ada-notes', 'gws-acme']))).toBe('');
  });

  it('says nothing of a voice with nothing of the person, nor of a helper', () => {
    expect(otherVoicesNote(ben, [voice('Mine', 'ada-notes'), reading])).toBe('');
  });

  it('lists only the voices the turn offers, in the order of the voice, the same text every turn', async () => {
    const records = {
      [acme.id]: acme,
      agent_Zeta: voice('Zeta', 'gws-acme'),
      agent_Hidden: voice('Hidden', 'gws-acme'),
    };
    const config = () => ({
      instructions: 'You are Vera.',
      subagents: { agent_ids: ['agent_Zeta', 'agent_Acme', 'agent_Hidden'] },
      // The turn gave the person two of the three.
      lazySubagentConfigs: [{ id: 'agent_Acme' }],
      subagentAgentConfigs: [{ id: 'agent_Zeta' }],
    });
    const load = jest.fn(async (id) => records[id]);
    const first = config();
    const second = config();
    await addOtherVoicesNote(ben, first, load);
    await addOtherVoicesNote(ben, second, load);
    expect(first.instructions).toBe(second.instructions);
    expect(first.instructions.startsWith('You are Vera.\n\n')).toBe(true);
    expect(first.instructions.indexOf('- Zeta:')).toBeLessThan(
      first.instructions.indexOf('- Acme:'),
    );
    expect(first.instructions).not.toContain('Hidden');
  });
});
