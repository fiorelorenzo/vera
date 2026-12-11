import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { AllMethods, ISchedule } from '@librechat/data-schemas';
import type { SchedulesService, SchedulesServiceDeps } from './service';
import { createSchedulesService } from './service';
import { resolveScheduledTurnOutcome } from './outcome';

/**
 * LOR-742, LOR-552. The deployed head runs one instance, no Redis, with
 * `SCHEDULES_SINGLE_PROCESS=true`: the scheduler arms, a run fires through the durable
 * trigger, and the generation's completion hook calls `recordScheduleOutcome`, which also
 * attempts "erase-on-settle". Live, every settled run lost its `scheduleruns` row within
 * milliseconds (the erase deleted the runs of a schedule nobody had deleted), so the card's
 * `lastRun` said `success` while the collection the push notifier reads stayed empty.
 * These specs run that exact path against real models and a real Mongo.
 */
jest.mock('../stream/GenerationJobManager', () => ({
  GenerationJobManager: {
    getJobStore: () => null,
    abortJob: jest.fn(),
    updateMetadata: jest.fn(),
    isRedis: false,
  },
}));

type Envelope = { event: { occurredAt: number }; run: { conversationId: string } };

let server: MongoMemoryServer;
let methods: AllMethods;
let originalSingleProcess: string | undefined;

const limits = {
  enabled: true,
  maxPerUser: 10,
  minIntervalMinutes: 30,
  autoDisableAfterFailures: 3,
  admissionConcurrency: 20,
  fireConcurrency: 1,
  mcpPreflightConcurrency: 3,
  mcpPreflightTimeoutMs: 300_000,
  requireProject: false,
};

beforeAll(async () => {
  originalSingleProcess = process.env.SCHEDULES_SINGLE_PROCESS;
  process.env.SCHEDULES_SINGLE_PROCESS = 'true';
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
  await methods.ensureScheduleIndexes();
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
  if (originalSingleProcess == null) {
    delete process.env.SCHEDULES_SINGLE_PROCESS;
  } else {
    process.env.SCHEDULES_SINGLE_PROCESS = originalSingleProcess;
  }
}, 60_000);

beforeEach(async () => {
  await mongoose.connection.dropDatabase();
  await methods.ensureScheduleIndexes();
});

function makeService(): {
  service: SchedulesService;
  envelopes: Envelope[];
  user: { _id: mongoose.Types.ObjectId; role: string };
} {
  const envelopes: Envelope[] = [];
  const user = { _id: new mongoose.Types.ObjectId(), role: 'USER' };
  const deps = {
    methods,
    getAppConfig: jest.fn(async () => ({ interfaceConfig: { schedules: limits } })),
    findUserById: jest.fn(async () => user),
    findBalance: jest.fn(async () => null),
    upsertBalance: jest.fn(async () => null),
    initializeNullBalance: jest.fn(async () => null),
    preflightMCP: jest.fn().mockResolvedValue([]),
    resolveAgentFireAccess: jest.fn(async () => 'ok' as const),
    getChatProject: jest.fn(async () => null),
    isUserDeleting: jest.fn(async () => false),
    enqueueAgentTrigger: jest.fn(async (envelope: Envelope) => {
      envelopes.push(envelope);
    }),
    getTriggerDelivery: jest.fn(async () => null),
  } as unknown as SchedulesServiceDeps;
  return { service: createSchedulesService(deps), envelopes, user };
}

async function createDueSchedule(
  user: { _id: mongoose.Types.ObjectId },
  id: string,
): Promise<ISchedule> {
  return methods.createSchedule({
    id,
    user: user._id,
    name: 'LIVECHECK schedule',
    prompt: 'Reply with one word.',
    agent_id: 'agent_test',
    cadence: { frequency: 'daily', hour: 19, minute: 48 },
    timezone: 'Europe/Berlin',
    target: 'new',
    enabled: true,
    nextRunAt: new Date(Date.now() - 60_000),
  } as Partial<ISchedule>);
}

describe('a scheduled run leaves its row on a single instance without Redis', () => {
  it.each([
    ['success', undefined],
    ['error', 'The provider refused the request.'],
  ] as const)('a %s run stays in scheduleruns after the head settles it', async (status, error) => {
    const { service, envelopes, user } = makeService();
    const schedule = await createDueSchedule(user, `sched_${status}`);

    const fired = await service.fireScheduleNow(schedule as never, limits);
    expect(fired).toMatchObject({ fired: true });
    expect(envelopes).toHaveLength(1);
    const scheduledFor = new Date(envelopes[0].event.occurredAt);
    const conversationId = envelopes[0].run.conversationId;

    // The generation's completion hook, exactly what the agents controller calls.
    await expect(
      service.recordScheduleOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        status,
        conversationId,
        ...(error ? { error } : {}),
      }),
    ).resolves.toBe(true);

    const rows = await mongoose.connection
      .collection('scheduleruns')
      .find({ scheduleId: schedule.id })
      .toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status,
      conversationId,
      user: schedule.user,
      ...(error ? { error } : {}),
    });
    expect(await methods.getScheduleById(schedule.id)).toMatchObject({
      lastRun: expect.objectContaining({ status, conversationId }),
    });
  });

  /**
   * Live 2026-10-29 (LOR-742): a voice whose model the account could not serve ended its turn
   * with an `error` content part and nothing thrown. The completion hook settled it `success`,
   * so the notifier announced "completed" for a run that failed. The outcome is decided by
   * `resolveScheduledTurnOutcome` from what the turn persisted, exactly as the controller does.
   */
  it('a turn that ends in an upstream model error leaves one error row and an error lastRun', async () => {
    const upstream =
      'The model provider could not complete this request.\n' +
      JSON.stringify({ type: 'upstream_model_error', status: 400 });
    const { service, envelopes, user } = makeService();
    const schedule = await createDueSchedule(user, 'sched_upstream_error');

    await service.fireScheduleNow(schedule as never, limits);
    expect(envelopes).toHaveLength(1);
    const scheduledFor = new Date(envelopes[0].event.occurredAt);
    const conversationId = envelopes[0].run.conversationId;

    const outcome = resolveScheduledTurnOutcome({
      content: [{ type: 'error', error: upstream }],
    });
    await expect(
      service.recordScheduleOutcome({
        scheduleId: schedule.id,
        scheduledFor,
        conversationId,
        ...outcome,
      }),
    ).resolves.toBe(true);

    const rows = await mongoose.connection
      .collection('scheduleruns')
      .find({ scheduleId: schedule.id })
      .toArray();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'error', conversationId, error: upstream });
    expect(await methods.getScheduleById(schedule.id)).toMatchObject({
      lastRun: expect.objectContaining({ status: 'error', conversationId, error: upstream }),
      failureCount: 1,
    });
  });

  it('settling a run of a schedule the owner is deleting still erases it', async () => {
    const { service, envelopes, user } = makeService();
    const schedule = await createDueSchedule(user, 'sched_deleting');
    await service.fireScheduleNow(schedule as never, limits);
    const scheduledFor = new Date(envelopes[0].event.occurredAt);
    await methods.markScheduleDeleting(schedule.id, schedule.user);

    await service.recordScheduleOutcome({
      scheduleId: schedule.id,
      scheduledFor,
      status: 'success',
      conversationId: envelopes[0].run.conversationId,
    });

    expect(await mongoose.connection.collection('scheduleruns').countDocuments({})).toBe(0);
  });
});
