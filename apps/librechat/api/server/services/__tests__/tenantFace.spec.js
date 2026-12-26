const { IDENTITY_ENV } = require('../../../test/identity');
const mockGetAgents = jest.fn();
jest.mock('~/models', () => ({ getAgents: (...args) => mockGetAgents(...args) }));
jest.mock('@librechat/data-schemas', () => ({
  logger: { warn: jest.fn(), error: jest.fn(), info: jest.fn(), debug: jest.fn() },
}));

/* A head of its own for each test: the face service keeps what it was last answered for as long as the process lives. */
let liveTenantFace;
let liveIcons;
let forgetLiveFace;

const MAIN_VOICE = { list: [{ name: 'chat', softDefault: true }, { name: 'diary' }] };
const PERSON = { id: 'u1', email: 'sam@example.com' };
const rendered = {
  default: 'en',
  palette: {
    fg: '#1f2328',
    bg: '#eaeef2',
    ring: '#1f2328',
    dark: { fg: '#e6edf3', bg: '#2d333b', ring: '#e6edf3' },
  },
  style: 'flat',
  looks: { chat: { character: 'bob' } },
};
const chosen = { style: 'ink', looks: { chat: { character: 'nora', color: 'plum' } } };

/** What the Settings service answers from now on; counts the questions. */
function service(answer, status = 200) {
  return jest
    .spyOn(globalThis, 'fetch')
    .mockImplementation(async () => new Response(JSON.stringify(answer), { status }));
}

beforeEach(() => {
  process.env.TENANT_FACE = JSON.stringify(rendered);
  process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:8340';
  process.env.TENANT_SETTINGS_API_KEY = 'settings-key';
  Object.assign(process.env, IDENTITY_ENV);
  jest.isolateModules(() => {
    ({ liveTenantFace, liveIcons, forgetLiveFace } = require('../tenantFace'));
  });
});

afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  delete process.env.TENANT_FACE;
  delete process.env.TENANT_SETTINGS_URL;
  delete process.env.TENANT_SETTINGS_API_KEY;
  delete process.env.VERA_IDENTITY_SIGNING_KEY_FILE;
});

describe('the faces the head serves', () => {
  it("shows the configuration's faces over the rendered ones, asked at most once in a few seconds", async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate'] });
    const fetch = service(chosen);
    expect(await liveTenantFace(PERSON)).toEqual({ ...rendered, ...chosen });
    expect(fetch.mock.calls[0][0]).toBe('http://127.0.0.1:8340/v1/face');

    service({ style: 'duo', looks: {} });
    expect((await liveTenantFace(PERSON)).style).toBe('ink');
    jest.setSystemTime(1_000_000 + 6000);
    expect((await liveTenantFace(PERSON)).style).toBe('duo');
  });

  it('asks again at once after a change went through this head', async () => {
    service(chosen);
    await liveTenantFace(PERSON);
    service({ style: 'line', looks: {} });
    forgetLiveFace();
    expect(await liveTenantFace(PERSON)).toEqual({ ...rendered, style: 'line', looks: {} });
  });

  it.each([
    ['answers with an error', () => service({ message: 'broken' }, 500)],
    ['is not there', () => jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('refused'))],
    ['has no faces to say', () => service({})],
  ])('falls back to the rendered faces when the service %s', async (_name, arrange) => {
    arrange();
    expect(await liveTenantFace(PERSON)).toEqual(rendered);
  });

  it('asks nothing without a Settings service, or with faces off', async () => {
    const fetch = service(chosen);
    delete process.env.TENANT_SETTINGS_URL;
    expect(await liveTenantFace(PERSON)).toEqual(rendered);
    process.env.TENANT_SETTINGS_URL = 'http://127.0.0.1:8340';
    delete process.env.TENANT_FACE;
    expect(await liveTenantFace(PERSON)).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  it('serves what the service last answered when it then fails, newer than the rendered faces', async () => {
    jest.useFakeTimers({ now: 1_000_000, doNotFake: ['nextTick', 'setImmediate'] });
    service(chosen);
    await liveTenantFace(PERSON);
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('timed out'));
    jest.setSystemTime(1_000_000 + 6000);
    expect(await liveTenantFace(PERSON)).toEqual({ ...rendered, ...chosen });
    forgetLiveFace();
    expect(await liveTenantFace(PERSON)).toEqual({ ...rendered, ...chosen });
  });

  it('gives a guest, for whom nothing is signed, what was last answered for the main voice', async () => {
    const guest = { id: 'g1', email: 'guest@example.com', role: 'GUEST' };
    const fetch = service({
      style: 'ink',
      looks: { chat: { character: 'nora' }, diary: { character: 'fox' } },
    });
    expect(await liveTenantFace(guest, MAIN_VOICE)).toEqual(rendered);
    expect(fetch).not.toHaveBeenCalled();
    await liveTenantFace(PERSON, MAIN_VOICE);
    const sent = await liveTenantFace(guest, MAIN_VOICE);
    expect(sent.style).toBe('ink');
    expect(sent.looks).toEqual({ chat: { character: 'nora' } });
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

describe('the pictures of the picker', () => {
  const specs = {
    list: [
      { name: 'chat', iconURL: '/images/a/old.png', preset: { agent_id: 'agent_a' } },
      { name: 'acme', iconURL: '/images/b/kept.png', preset: { agent_id: 'agent_b' } },
    ],
  };

  it('are the ones the agents have now', async () => {
    mockGetAgents.mockResolvedValue([
      { id: 'agent_a', avatar: { filepath: '/images/a/new.png' } },
      { id: 'agent_b' },
    ]);
    const { list } = await liveIcons(specs);
    expect(list.map((spec) => spec.iconURL)).toEqual(['/images/a/new.png', '/images/b/kept.png']);
  });

  it('are left as the head read them without a Settings service', async () => {
    delete process.env.TENANT_SETTINGS_URL;
    expect(await liveIcons(specs)).toBe(specs);
  });
});
