const mockApply = jest.fn();
jest.mock('@librechat/data-schemas', () => ({ logger: { warn: jest.fn() } }));
jest.mock('@librechat/api', () => ({ isScheduleFireRequest: (req) => req.scheduled === true }));
jest.mock('../tenantModel', () => ({
  EFFORT_KEYS: ['effort', 'reasoning_effort', 'thinkingLevel'],
  effortModels: () => ({ 'a/cheap': { quick: { effort: 'low' }, deep: { effort: 'xhigh' } } }),
  applyModelOverride: (params) => mockApply(params),
  refOfAgent: (agent) => `${agent.provider}/${agent.model}`,
  resolveRef: (ref) => {
    if (!ref) {
      return null;
    }
    const [providerId, modelId] = ref.split('/');
    return { ref, providerId, modelId, providerKind: 'anthropic' };
  },
}));
jest.mock('../tenantDelegatedModel', () => ({
  planServes: async () => true,
  onModel: (agent, target) => ({ ...agent, provider: target.providerId, model: target.modelId }),
}));

const { scheduledAgent, scheduleModelsOf } = require('../tenantScheduleModel');

const agent = { provider: 'a', model: 'voice', model_parameters: { effort: 'xhigh' } };
const run = (
  schedule,
  { scheduled = true, chosen = false, resumed, body = { scheduleId: 's1' } } = {},
) =>
  scheduledAgent({
    req: { scheduled, body, resumedScheduleId: resumed, user: { id: 'u1' } },
    agent,
    voiceAgent: agent,
    chosen,
    getScheduleById: async () => schedule,
  });

beforeEach(() => {
  process.env.TENANT_SCHEDULE_JOB = JSON.stringify({ model: 'a/cheap', effort: 'quick' });
  mockApply.mockReset().mockImplementation(async ({ agent: stored, candidates }) => {
    const ref = candidates[0].ref;
    return ref
      ? { agent: { ...stored, model: ref.split('/')[1] }, applied: { account: null } }
      : { agent: stored, applied: null };
  });
});

afterAll(() => delete process.env.TENANT_SCHEDULE_JOB);

it('runs a scheduled chat on the model and effort chosen for scheduled chats', async () => {
  expect(await run({})).toMatchObject({ model: 'cheap', model_parameters: { effort: 'low' } });
});

it("lets the schedule's own model and effort win", async () => {
  expect(await run({ modelOverride: 'a/own', effort: 'deep' })).toMatchObject({ model: 'own' });
  const normal = await run({ effort: 'normal' });
  expect(normal.model_parameters).toEqual({});
});

it('leaves a turn that is no scheduled fire, and a chosen model, alone', async () => {
  expect(await run({ modelOverride: 'a/own' }, { scheduled: false })).toBe(agent);
  expect((await run({}, { chosen: true })).model).toBe('voice');
});

it('keeps a resumed scheduled run on what it was fired with', async () => {
  /** As `resume.js` leaves the request: still marked as a scheduled run, with no schedule in its body. */
  const resumed = await run({ modelOverride: 'a/own' }, { resumed: 's1', body: {} });
  expect(resumed.model).toBe('own');
});

it("keeps the voice's own model when the schedule names it", async () => {
  mockApply.mockImplementation(async ({ agent: stored }) => ({ agent: stored, applied: null }));
  expect((await run({ modelOverride: 'a/voice' })).model).toBe('voice');
});

it('tells the schedule form the chosen model and the models with an effort setting', () => {
  expect(scheduleModelsOf()).toEqual({ model: 'a/cheap', effort: ['a/cheap'] });
});
