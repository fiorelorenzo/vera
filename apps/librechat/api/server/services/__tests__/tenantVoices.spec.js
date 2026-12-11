const {
  filterModelSpecs,
  filterTenantTexts,
  withoutHiddenVoices,
  voicesNamed,
  startVoice,
  createVoiceGate,
  tenantAgentBuilder,
  tenantVoiceReadOnly,
} = require('../tenantVoices');

const modelSpecs = {
  enforce: false,
  prioritize: true,
  list: [
    {
      name: 'vera',
      label: 'Vera',
      softDefault: true,
      preset: { endpoint: 'agents', agent_id: 'agent_vera' },
    },
    {
      name: 'support',
      label: 'Support',
      preset: { endpoint: 'agents', agent_id: 'agent_support' },
    },
    {
      name: 'finance',
      label: 'Finance',
      preset: { endpoint: 'agents', agent_id: 'agent_finance' },
    },
    { name: 'unsynced', label: 'Unsynced', preset: { endpoint: 'agents', agent_id: '' } },
  ],
};

// The base tenant has the voice picker ON for everyone, so the role rules below are read on their own; the picker's own rules
// (LOR-761) have their describe block, which turns it off.
const ACCESS = {
  owner: 'owner@example.com',
  ownerUserId: 'u0',
  member: { grants: [], voices: ['support'], connectors: ['*'], voicePicker: true },
  roles: [
    {
      name: 'sales',
      admin: false,
      members: ['sam@example.com'],
      grants: [],
      voices: ['support', 'vera'],
      connectors: ['*'],
      voicePicker: true,
    },
  ],
  identityServers: {},
  serverOwners: {},
};

const SAM = { id: 'u-sam', email: 'sam@example.com' };
const OLGA = { id: 'u-olga', email: 'olga@example.com' };
const OWNER = { id: 'u0', email: 'owner@example.com' };

const names = (specs) => specs.list.map((spec) => spec.name);

/**
 * Runs the gate as express would and reports what it did. `convos` is what the conversation store holds, as `<user id>:<conversation
 * id>` to the stored conversation: a conversation is the person's own only when it is there.
 */
const gate = async ({ user, body, language, convos = {} }) => {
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
  const getConvo = jest.fn(async (userId, id) => convos[`${userId}:${id}`] ?? null);
  await createVoiceGate(getConvo)(
    {
      user,
      body,
      config: { modelSpecs },
      headers: language ? { 'accept-language': language } : {},
    },
    res,
    next,
  );
  return { passed: next.mock.calls.length === 1, res, getConvo };
};

beforeEach(() => {
  process.env.TENANT_ACCESS = JSON.stringify(ACCESS);
});

afterEach(() => {
  delete process.env.TENANT_ACCESS;
});

describe('a voice description names only the voices the person may use (LOR-729)', () => {
  const EVERY = ['Vera', 'Support', 'Finance'];
  const text = 'Agenda e memoria, e chiama Support o Finance per una cosa loro.';
  const specs = {
    list: [
      { ...modelSpecs.list[0], description: text },
      { ...modelSpecs.list[1], description: 'Aiuto.' },
      modelSpecs.list[2],
    ],
  };

  it('drops the whole clause when none of the named voices is the person’s', () => {
    expect(withoutHiddenVoices(text, EVERY, new Set(['Vera']))).toBe('Agenda e memoria.');
  });

  it('keeps the voices the person has, joined as the text joined them', () => {
    expect(withoutHiddenVoices(text, EVERY, new Set(['Vera', 'Support']))).toBe(
      'Agenda e memoria, e chiama Support per una cosa loro.',
    );
  });

  it('leaves a text that hides nothing as it was, and a name inside a longer word alone', () => {
    expect(withoutHiddenVoices(text, EVERY, new Set(EVERY))).toBe(text);
    expect(withoutHiddenVoices('Financed by us', EVERY, new Set(['Vera']))).toBe('Financed by us');
  });

  it('cuts the description a person’s picker carries, and not the owner’s', () => {
    const sam = filterModelSpecs(SAM, specs);
    expect(sam.list.find((s) => s.name === 'vera').description).toBe(
      'Agenda e memoria, e chiama Support per una cosa loro.',
    );
    expect(filterModelSpecs(OWNER, specs).list[0].description).toBe(text);
    expect(specs.list[0].description).toBe(text);
  });

  it('drops the translated texts of voices the person may not use, and cuts the ones it keeps', () => {
    const texts = {
      default: 'it',
      voices: {
        vera: { label: { it: 'Vera' }, description: { it: text, en: text } },
        finance: { label: { it: 'Finance' }, description: { it: 'Soldi' } },
      },
    };
    const olga = filterTenantTexts(OLGA, texts, specs);
    expect(Object.keys(olga.voices)).toEqual([]);
    const sam = filterTenantTexts(SAM, texts, specs);
    expect(Object.keys(sam.voices)).toEqual(['vera']);
    expect(sam.voices.vera.description.it).toBe(
      'Agenda e memoria, e chiama Support per una cosa loro.',
    );
    expect(filterTenantTexts(SAM, undefined, specs)).toBeUndefined();
  });
});

describe('the picker lists only the voices a role allows', () => {
  it('filters per person: two users, two lists', () => {
    expect(names(filterModelSpecs(SAM, modelSpecs))).toEqual(['vera', 'support']);
    expect(names(filterModelSpecs(OLGA, modelSpecs))).toEqual(['support']);
    expect(names(filterModelSpecs(OWNER, modelSpecs))).toEqual([
      'vera',
      'support',
      'finance',
      'unsynced',
    ]);
    // everything else the config carries is kept, and the input is not mutated
    expect(filterModelSpecs(OLGA, modelSpecs)).toMatchObject({ enforce: false, prioritize: true });
    expect(modelSpecs.list).toHaveLength(4);
  });

  it('offers nothing to a session with no user, never everything', () => {
    expect(names(filterModelSpecs(undefined, modelSpecs))).toEqual(['support']);
    process.env.TENANT_ACCESS = 'not json';
    expect(names(filterModelSpecs(OWNER, modelSpecs))).toEqual([]);
  });

  it('returns a config with no list as it is', () => {
    expect(filterModelSpecs(OLGA, undefined)).toBeUndefined();
    expect(filterModelSpecs(OLGA, { enforce: false })).toEqual({ enforce: false });
  });
});

describe('a request naming a voice the role does not allow is refused', () => {
  it('refuses by spec and by agent id, for the person asking and nobody else', async () => {
    expect((await gate({ user: OLGA, body: { spec: 'finance' } })).passed).toBe(false);
    expect((await gate({ user: OLGA, body: { agent_id: 'agent_finance' } })).passed).toBe(false);
    expect(
      (await gate({ user: OLGA, body: { spec: 'support', agent_id: 'agent_vera' } })).passed,
    ).toBe(false);
    expect(
      (
        await gate({
          user: OLGA,
          body: { agent_id: 'agent_support', addedConvo: { agent_id: 'agent_vera' } },
        })
      ).passed,
    ).toBe(false);
    // the same bodies are fine for a role that holds the voice
    expect(
      (await gate({ user: SAM, body: { spec: 'support', agent_id: 'agent_vera' } })).passed,
    ).toBe(true);
    expect((await gate({ user: SAM, body: { agent_id: 'agent_finance' } })).passed).toBe(false);
    expect(
      (await gate({ user: OWNER, body: { spec: 'finance', agent_id: 'agent_finance' } })).passed,
    ).toBe(true);
  });

  it('answers 403 with a code and a message in the language asked', async () => {
    const english = (await gate({ user: OLGA, body: { spec: 'finance' } })).res;
    expect([english.statusCode, english.payload.error, english.payload.message]).toEqual([
      403,
      'tenant_voice_forbidden',
      'This voice is not available to you.',
    ]);
    const italian = (
      await gate({ user: OLGA, body: { spec: 'finance' }, language: 'it-IT,it;q=0.9' })
    ).res;
    expect(italian.payload.message).toBe('Questa voce non è disponibile per te.');
  });

  it('judges only voices: an agent that is no voice, an unknown spec and an unsynced voice pass as they did', async () => {
    expect((await gate({ user: OLGA, body: { agent_id: 'agent_her_own' } })).passed).toBe(true);
    expect((await gate({ user: OLGA, body: { spec: 'nothing-like-it' } })).passed).toBe(true);
    expect((await gate({ user: OLGA, body: { agent_id: '' } })).passed).toBe(true);
    expect((await gate({ user: OLGA, body: undefined })).passed).toBe(true);
  });

  it('never reads who is asking from the body', async () => {
    expect(
      (
        await gate({
          user: OLGA,
          body: { spec: 'finance', userId: OWNER.id, user: OWNER, email: OWNER.email },
        })
      ).passed,
    ).toBe(false);
    expect((await gate({ user: undefined, body: { spec: 'finance' } })).passed).toBe(false);
  });

  it('maps a spec name or an agent id to its voice', () => {
    expect(voicesNamed(modelSpecs, { spec: 'vera' })).toEqual(['vera']);
    expect(
      voicesNamed(modelSpecs, { agentIds: ['agent_support', 'agent_finance', undefined] }),
    ).toEqual(['support', 'finance']);
    expect(voicesNamed(undefined, { spec: 'vera' })).toEqual([]);
  });
});

describe('the voice picker is a switch of the role, and off starts every chat on the default voice (LOR-761)', () => {
  /** The base tenant with the picker off for the member role and `sales`, on for the administrator role that lists the owner. */
  const picker = ({
    member = false,
    sales = false,
    ops = true,
    memberVoices = ['support', 'vera'],
  } = {}) => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      member: { ...ACCESS.member, voices: memberVoices, voicePicker: member },
      roles: [
        { ...ACCESS.roles[0], voicePicker: sales },
        {
          name: 'ops',
          admin: true,
          members: ['owner@example.com'],
          grants: [],
          voices: ['*'],
          connectors: ['*'],
          voicePicker: ops,
        },
      ],
    });
  };
  const OLIVIA = { id: 'u-olivia', email: 'olivia@example.com' };
  const own = (user, id, convo) => ({ [`${user.id}:${id}`]: convo });
  const defaults = (specs) =>
    specs.list.filter((spec) => spec.default === true).map((spec) => spec.name);

  it('starts the person on the default voice: that spec is the default, and a role with the picker on is left alone', () => {
    picker();
    const sam = filterModelSpecs(SAM, modelSpecs);
    expect(names(sam)).toEqual(['vera', 'support']);
    expect(defaults(sam)).toEqual(['vera']);
    expect(defaults(filterModelSpecs(OWNER, modelSpecs))).toEqual([]);
    expect(modelSpecs.list.some((spec) => 'default' in spec)).toBe(false);
  });

  it('turning it on brings the picker back: no spec is forced a default any more', () => {
    picker({ sales: true });
    expect(defaults(filterModelSpecs(SAM, modelSpecs))).toEqual([]);
  });

  it('starts on the first voice the role holds when it does not hold the default voice', () => {
    picker({ memberVoices: ['support'] });
    expect(startVoice(SAM, modelSpecs)).toBe('vera');
    expect(startVoice(OLGA, modelSpecs)).toBe('support');
    expect(startVoice(OWNER, modelSpecs)).toBe('vera');
    expect(startVoice(OLGA, { list: [] })).toBeNull();
    expect(startVoice(OLGA, undefined)).toBeNull();
    expect(defaults(filterModelSpecs(OLGA, modelSpecs))).toEqual(['support']);
  });

  it('refuses a NEW conversation on another voice, and never moves it to the default one', async () => {
    picker();
    for (const body of [
      { spec: 'support' },
      { agent_id: 'agent_support' },
      { spec: 'vera', agent_id: 'agent_support' },
      { conversationId: 'new', spec: 'support' },
      { conversationId: null, agent_id: 'agent_support' },
      { agent_id: 'agent_vera', addedConvo: { agent_id: 'agent_support' } },
    ]) {
      const refused = await gate({ user: SAM, body });
      expect([JSON.stringify(body), refused.passed]).toEqual([JSON.stringify(body), false]);
      expect(refused.res.statusCode).toBe(403);
      expect(refused.res.payload.error).toBe('tenant_voice_picker_off');
    }
    const english = (await gate({ user: SAM, body: { spec: 'support' } })).res.payload.message;
    expect(english).toBe('New chats start with your assistant. Reload the page and try again.');
    const italian = (
      await gate({ user: SAM, body: { spec: 'support' }, language: 'it-IT,it;q=0.9' })
    ).res.payload.message;
    expect(italian).toBe(
      'Le nuove chat partono con il tuo assistente. Ricarica la pagina e riprova.',
    );
  });

  it('lets a new conversation on the default voice, or on no voice at all, through', async () => {
    picker();
    for (const body of [
      { spec: 'vera' },
      { agent_id: 'agent_vera' },
      { spec: 'vera', agent_id: 'agent_vera', conversationId: 'new' },
      { agent_id: 'agent_her_own' },
      {},
    ]) {
      expect([JSON.stringify(body), (await gate({ user: SAM, body })).passed]).toEqual([
        JSON.stringify(body),
        true,
      ]);
    }
  });

  it('starts a person whose role does not hold the default voice on the one it holds', async () => {
    picker({ memberVoices: ['support'] });
    expect((await gate({ user: OLGA, body: { spec: 'support' } })).passed).toBe(true);
    expect((await gate({ user: OLGA, body: { spec: 'vera' } })).res.payload.error).toBe(
      'tenant_voice_forbidden',
    );
  });

  it('keeps a conversation that is already on another voice working, whatever the switch says', async () => {
    picker();
    const convos = {
      ...own(SAM, 'c-support', { spec: 'support' }),
      ...own(SAM, 'c-agent', { agent_id: 'agent_support' }),
    };
    for (const body of [
      { conversationId: 'c-support', spec: 'support', agent_id: 'agent_support' },
      { conversationId: 'c-agent', agent_id: 'agent_support' },
    ]) {
      const answered = await gate({ user: SAM, body, convos });
      expect([JSON.stringify(body), answered.passed]).toEqual([JSON.stringify(body), true]);
      expect(answered.getConvo).toHaveBeenCalledWith('u-sam', body.conversationId);
    }
  });

  it('does not let an existing conversation be moved to another voice, nor someone else’s be used', async () => {
    picker();
    const convos = {
      ...own(SAM, 'c-vera', { agent_id: 'agent_vera' }),
      ...own(SAM, 'c-support', { spec: 'support' }),
    };
    // a conversation on the default voice posted with another voice: a switch of voice mid-conversation
    const moved = { conversationId: 'c-vera', spec: 'support' };
    expect((await gate({ user: SAM, body: moved, convos })).passed).toBe(false);
    // a conversation on the default voice with a second voice added that is not its own
    const added = {
      conversationId: 'c-vera',
      agent_id: 'agent_vera',
      addedConvo: { agent_id: 'agent_support' },
    };
    expect((await gate({ user: SAM, body: added, convos })).res.payload.error).toBe(
      'tenant_voice_picker_off',
    );
    // a conversation id the person does not own, or one that does not exist, is no conversation of theirs
    const foreign = { conversationId: 'c-support', spec: 'support' };
    expect((await gate({ user: OLIVIA, body: foreign, convos })).res.payload.error).toBe(
      'tenant_voice_picker_off',
    );
    const gone = { ...foreign, conversationId: 'gone' };
    expect((await gate({ user: SAM, body: gone, convos })).passed).toBe(false);
  });

  it('refuses when the conversation cannot be read, and never lets the request through on a failing lookup', async () => {
    picker();
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
    const next = jest.fn();
    const failing = createVoiceGate(async () => {
      throw new Error('db down');
    });
    await failing(
      {
        user: SAM,
        body: { conversationId: 'c-support', spec: 'support' },
        config: { modelSpecs },
        headers: {},
      },
      res,
      next,
    );
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(403);
  });

  it('leaves a person whose role has the picker on to the role’s voices alone, and asks the store nothing', async () => {
    picker({ sales: true });
    const support = await gate({ user: SAM, body: { conversationId: 'c', spec: 'support' } });
    expect(support.passed).toBe(true);
    expect(support.getConvo).not.toHaveBeenCalled();
    expect((await gate({ user: SAM, body: { spec: 'finance' } })).res.payload.error).toBe(
      'tenant_voice_forbidden',
    );
    expect((await gate({ user: OWNER, body: { spec: 'finance' } })).passed).toBe(true);
  });

  it('treats the owner like anyone: the switch of the role that lists them decides, and off refuses', async () => {
    picker({ ops: false });
    expect((await gate({ user: OWNER, body: { spec: 'finance' } })).res.payload.error).toBe(
      'tenant_voice_picker_off',
    );
    expect((await gate({ user: OWNER, body: { spec: 'vera' } })).passed).toBe(true);
  });

  it('judges by the signed-in person, never by the body', async () => {
    picker();
    const body = { spec: 'support', email: OWNER.email, user: OWNER, voicePicker: true };
    expect((await gate({ user: SAM, body })).passed).toBe(false);
  });
});

describe('the builder and a voice (LOR-695)', () => {
  const BUILDER = {
    owner: 'owner@example.com',
    agents: 'personal',
    member: { grants: [], voices: ['*'], connectors: ['*'], sections: [] },
    roles: [
      {
        name: 'makers',
        admin: false,
        members: ['sam@example.com'],
        grants: [],
        voices: ['*'],
        connectors: ['*'],
        sections: ['agents'],
      },
    ],
  };
  const setAgents = (agents) => {
    process.env.TENANT_ACCESS = JSON.stringify({ ...BUILDER, agents });
  };
  afterEach(() => {
    delete process.env.TENANT_ACCESS;
  });

  const run = (middleware, req) =>
    new Promise((resolve) => {
      const res = { statusCode: undefined, payload: undefined };
      res.status = (code) => {
        res.statusCode = code;
        return res;
      };
      res.json = (payload) => {
        res.payload = payload;
        resolve({ passed: false, res });
        return res;
      };
      Promise.resolve(middleware(req, res, () => resolve({ passed: true, res }))).catch(() => {});
    });

  it('gives the builder to the roles that list the section, with personal, and to no one with central', async () => {
    setAgents('personal');
    expect((await run(tenantAgentBuilder, { user: { ...SAM, role: 'USER' } })).passed).toBe(true);
    const refused = await run(tenantAgentBuilder, { user: { ...OLGA, role: 'USER' } });
    expect(refused.passed).toBe(false);
    expect(refused.res.statusCode).toBe(403);
    expect(refused.res.payload).toEqual({ code: 'SECTION_NOT_GRANTED', section: 'agents' });
    setAgents('central');
    expect((await run(tenantAgentBuilder, { user: { ...SAM, role: 'USER' } })).passed).toBe(false);
    expect((await run(tenantAgentBuilder, { user: { ...OWNER, role: 'USER' } })).passed).toBe(
      false,
    );
  });

  it('keeps the API for LibreChat’s ADMIN role, whose account the sync signs in as', async () => {
    setAgents('central');
    expect((await run(tenantAgentBuilder, { user: { id: 'sync', role: 'ADMIN' } })).passed).toBe(
      true,
    );
  });

  it('refuses to open or change a voice for anyone but its author, an administrator included', async () => {
    setAgents('personal');
    const getAgent = jest.fn(async ({ id }) => ({ id, author: 'u-sync' }));
    const guard = tenantVoiceReadOnly('id', getAgent);
    const req = (user, id) => ({ user, params: { id }, config: { modelSpecs }, headers: {} });
    const sam = await run(guard, req({ ...SAM, role: 'USER' }, 'agent_support'));
    expect(sam.passed).toBe(false);
    expect(sam.res.statusCode).toBe(403);
    expect(sam.res.payload.error).toBe('tenant_voice_readonly');
    const owner = await run(guard, req({ ...OWNER, role: 'ADMIN' }, 'agent_vera'));
    expect(owner.passed).toBe(false);
    const author = await run(guard, req({ id: 'u-sync', role: 'ADMIN' }, 'agent_support'));
    expect(author.passed).toBe(true);
  });

  it('judges an agent that is no voice as it always was, and a request with no spec list as no voice at all', async () => {
    setAgents('personal');
    const getAgent = jest.fn(async ({ id }) => ({ id, author: 'u-other' }));
    const guard = tenantVoiceReadOnly('id', getAgent);
    const own = await run(guard, {
      user: { ...SAM, role: 'USER' },
      params: { id: 'agent_mine' },
      config: { modelSpecs },
      headers: {},
    });
    expect(own.passed).toBe(true);
    const unloaded = await run(guard, {
      user: { ...SAM, role: 'USER' },
      params: { id: 'agent_support' },
      headers: {},
    });
    expect(unloaded.passed).toBe(true);
    expect(getAgent).not.toHaveBeenCalled();
  });

  it('speaks the person’s language when it refuses to edit a voice', async () => {
    setAgents('personal');
    const guard = tenantVoiceReadOnly('id', async () => ({ author: 'u-sync' }));
    const refused = await run(guard, {
      user: { ...SAM, role: 'USER' },
      params: { id: 'agent_support' },
      config: { modelSpecs },
      headers: { 'accept-language': 'it-IT' },
    });
    expect(refused.res.payload.message).toBe('Una voce si modifica nelle Impostazioni, non qui.');
  });
});

describe('a voice with an owner is that person’s alone, administrators included (LOR-1122)', () => {
  const BOSS = { id: 'u-boss', email: 'boss@example.com' };
  const owned = () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      roles: [
        ...ACCESS.roles,
        {
          name: 'root',
          admin: true,
          members: ['boss@example.com'],
          grants: [],
          voices: ['*'],
          connectors: ['*'],
          voicePicker: true,
        },
      ],
      voiceOwners: { finance: 'sam@example.com' },
    });
  };

  it('lists it for its owner and for nobody else, the installation owner and a second administrator included', () => {
    owned();
    expect(names(filterModelSpecs(SAM, modelSpecs))).toEqual(['vera', 'support', 'finance']);
    expect(names(filterModelSpecs(OWNER, modelSpecs))).toEqual(['vera', 'support', 'unsynced']);
    expect(names(filterModelSpecs(BOSS, modelSpecs))).toEqual(['vera', 'support', 'unsynced']);
    expect(names(filterModelSpecs(OLGA, modelSpecs))).toEqual(['support']);
  });

  it('keeps its translated texts and its name in other voices’ descriptions from everyone else', () => {
    owned();
    const texts = {
      default: 'it',
      voices: {
        vera: { label: { it: 'Vera' }, description: { it: 'Chiama Finance per i soldi.' } },
        finance: { label: { it: 'Finance' }, description: { it: 'Soldi' } },
      },
    };
    expect(Object.keys(filterTenantTexts(BOSS, texts, modelSpecs).voices)).toEqual(['vera']);
    expect(filterTenantTexts(BOSS, texts, modelSpecs).voices.vera.description.it).not.toMatch(
      /Finance/,
    );
    expect(Object.keys(filterTenantTexts(SAM, texts, modelSpecs).voices)).toEqual([
      'vera',
      'finance',
    ]);
  });

  it('refuses a run that names the voice of one administrator from another administrator, by spec or by agent', async () => {
    process.env.TENANT_ACCESS = JSON.stringify({
      ...ACCESS,
      roles: [
        ...ACCESS.roles,
        {
          name: 'root',
          admin: true,
          members: ['alpha@example.com', 'beta@example.com'],
          grants: [],
          voices: ['*'],
          connectors: ['*'],
          voicePicker: true,
        },
      ],
      voiceOwners: { finance: 'alpha@example.com' },
    });
    const alpha = { id: 'u-alpha', email: 'alpha@example.com' };
    const beta = { id: 'u-beta', email: 'beta@example.com' };
    for (const body of [
      { spec: 'finance' },
      { agent_id: 'agent_finance' },
      { agent_id: 'agent_vera', addedConvo: { agent_id: 'agent_finance' } },
    ]) {
      const refused = await gate({ user: beta, body });
      expect([JSON.stringify(body), refused.passed]).toEqual([JSON.stringify(body), false]);
      expect(refused.res.statusCode).toBe(403);
      expect(refused.res.payload.error).toBe('tenant_voice_forbidden');
    }
    expect((await gate({ user: alpha, body: { spec: 'finance' } })).passed).toBe(true);
  });

  it('refuses a run that names it from anyone else', async () => {
    owned();
    for (const body of [{ spec: 'finance' }, { agent_id: 'agent_finance' }]) {
      const refused = await gate({ user: BOSS, body });
      expect([JSON.stringify(body), refused.passed]).toEqual([JSON.stringify(body), false]);
      expect(refused.res.payload.error).toBe('tenant_voice_forbidden');
    }
    expect((await gate({ user: SAM, body: { spec: 'finance' } })).passed).toBe(true);
  });
});
