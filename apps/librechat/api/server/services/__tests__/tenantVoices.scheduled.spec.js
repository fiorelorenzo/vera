const {
  createVoiceGate,
  createScheduleVoiceGate,
  tenantScheduleVoiceGate,
} = require('../tenantVoices');

/** LOR-761: a routine on another voice keeps running for a person whose role has the voice picker off. */
const modelSpecs = {
  list: [
    {
      name: 'vera',
      softDefault: true,
      preset: { endpoint: 'agents', agent_id: 'agent_vera' },
    },
    { name: 'support', preset: { endpoint: 'agents', agent_id: 'agent_support' } },
  ],
};

const ACCESS = {
  owner: 'owner@example.com',
  member: { grants: [], voices: ['*'], connectors: ['*'], voicePicker: false },
  roles: [],
};
const SAM = { id: 'u-sam', email: 'sam@example.com' };

beforeEach(() => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
});
afterEach(() => {
  delete process.env.TENANT_ACCESS;
});

const run = async (middleware, req) => {
  const res = { statusCode: undefined, payload: undefined };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (payload) => {
    res.payload = payload;
    return res;
  };
  const next = jest.fn();
  await middleware({ headers: {}, config: { modelSpecs }, user: SAM, ...req }, res, next);
  return { passed: next.mock.calls.length === 1, res };
};

describe('a routine the scheduler fires on another voice (LOR-761)', () => {
  const gate = createVoiceGate(async () => null);
  const body = { agent_id: 'agent_support', conversationId: 'new' };

  it('goes through for a person with the picker off, when the request is a verified scheduled fire', async () => {
    const fired = await run(gate, { body, _isAgentTrigger: true, _isScheduledFire: true });
    expect(fired.passed).toBe(true);
  });

  it('still refuses an interactive new chat on that voice', async () => {
    const chat = await run(gate, { body });
    expect([chat.passed, chat.res.payload.error]).toEqual([false, 'tenant_voice_picker_off']);
  });

  it('is not fooled by a flag, a header or a body field the client sends', async () => {
    const forged = {
      headers: { 'x-lc-agent-trigger': '1' },
      body: {
        ...body,
        _isScheduledFire: true,
        _isAgentTrigger: true,
        scheduleId: 's1',
        agentTrigger: { version: 1, event: { type: 'schedule.occurrence' } },
      },
    };
    expect((await run(gate, forged)).passed).toBe(false);
    // a trigger that is not a schedule occurrence is no scheduled fire either
    expect((await run(gate, { body, _isAgentTrigger: true })).passed).toBe(false);
    expect((await run(gate, { body, _isScheduledFire: true })).passed).toBe(false);
  });

  it('is still refused a voice the role does not hold, whoever fires it', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      member: { ...ACCESS.member, voices: ['vera'] },
    });
    const fired = await run(gate, { body, _isAgentTrigger: true, _isScheduledFire: true });
    expect([fired.passed, fired.res.payload.error]).toEqual([false, 'tenant_voice_forbidden']);
  });
});

describe('saving a routine on another voice (LOR-761)', () => {
  const schedules = { 's-support': { agent_id: 'agent_support' } };
  const gate = createScheduleVoiceGate(async (id) => schedules[id] ?? null);

  it('refuses a new routine on another voice where it is saved, and allows the start voice and an agent that is no voice', async () => {
    const refused = await run(gate, { body: { agent_id: 'agent_support' }, params: {} });
    expect([refused.passed, refused.res.statusCode, refused.res.payload.error]).toEqual([
      false,
      403,
      'tenant_voice_picker_off',
    ]);
    expect((await run(gate, { body: { agent_id: 'agent_vera' }, params: {} })).passed).toBe(true);
    expect((await run(gate, { body: { agent_id: 'agent_her_own' }, params: {} })).passed).toBe(
      true,
    );
  });

  it('lets an edit that names no agent, or the routine’s own agent again, through, and refuses a move to another voice', async () => {
    expect(
      (await run(gate, { body: { name: 'renamed' }, params: { id: 's-support' } })).passed,
    ).toBe(true);
    const same = await run(gate, {
      body: { agent_id: 'agent_support' },
      params: { id: 's-support' },
    });
    expect(same.passed).toBe(true);
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      member: { ...ACCESS.member, voices: ['*'] },
    });
    const moved = await run(
      createScheduleVoiceGate(async () => ({ agent_id: 'agent_vera' })),
      {
        body: { agent_id: 'agent_support' },
        params: { id: 's-vera' },
      },
    );
    expect(moved.passed).toBe(false);
  });

  it('refuses when the stored routine cannot be read', async () => {
    const failing = createScheduleVoiceGate(async () => {
      throw new Error('db down');
    });
    expect(
      (await run(failing, { body: { agent_id: 'agent_support' }, params: { id: 's-support' } }))
        .passed,
    ).toBe(false);
  });

  it('is open for a person with the picker on, and the default gate is wired to the head store', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      member: { ...ACCESS.member, voicePicker: true },
    });
    expect((await run(gate, { body: { agent_id: 'agent_support' }, params: {} })).passed).toBe(
      true,
    );
    expect(typeof tenantScheduleVoiceGate).toBe('function');
  });
});
