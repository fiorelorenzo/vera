import mongoose from 'mongoose';
import { MongoMemoryServer } from 'mongodb-memory-server';
import { createModels, createMethods } from '@librechat/data-schemas';
import type { PictureRoute } from './routes';
import { pictureTransaction } from './spend';
import { createPictureTool } from './tool';

let server: MongoMemoryServer;
let methods: ReturnType<typeof createMethods>;

beforeAll(async () => {
  server = await MongoMemoryServer.create();
  await mongoose.connect(server.getUri());
  createModels(mongoose);
  methods = createMethods(mongoose);
}, 60_000);

afterAll(async () => {
  await mongoose.disconnect();
  await server.stop();
});

const price = { listed: true, usd: { low: 0.006, medium: 0.053, high: 0.211 } };
const gemini = { listed: true, usd: { low: 0.039, medium: 0.039, high: 0.039 } };
const route = (
  kind: PictureRoute['kind'],
  model: string,
  extra: Partial<PictureRoute> = {},
): PictureRoute => ({
  kind,
  providerId: kind,
  label: kind,
  model,
  price,
  baseURL: 'https://api.example.com/v1',
  keyEnv: 'PICTURE_KEY',
  ...extra,
});

/** One fake for every provider shape: the answer of an images endpoint and of a `generateContent`. */
const send = (async () =>
  new Response(
    JSON.stringify({
      data: [{ b64_json: 'cGl4ZWxz' }],
      candidates: [{ content: { parts: [{ inlineData: { data: 'cGl4ZWxz' } }] } }],
    }),
    { status: 200 },
  )) as unknown as typeof fetch;

it('writes a spend row for the right person on each key route, at the price of the picture', async () => {
  const user = new mongoose.Types.ObjectId().toString();
  const routes = [
    route('openai', 'gpt-image-2'),
    route('openai-compatible', 'pictures-eu'),
    route('vertex', 'gemini-3.1-flash-image', { price: gemini }),
    route('google', 'gemini-2.5-flash-image', { price: gemini }),
  ];
  for (const each of routes) {
    const tool = createPictureTool({
      user: { id: user, email: 'ada@example.com', role: 'USER' },
      routes: [each],
      deps: {
        fetch: send,
        env: { PICTURE_KEY: 'key', GOOGLE_SERVICE_KEY_FILE: '/k.json' } as NodeJS.ProcessEnv,
        vertexAccess: async () => ({ token: 't', project: 'acme' }),
      },
      onPicture: async (picture) => {
        await methods.createTransaction(
          pictureTransaction(picture, { userId: user, conversationId: 'c1', agentId: 'agent_1' }),
        );
      },
    });
    await tool.invoke({
      id: each.kind,
      name: 'generate_picture',
      args: { prompt: 'A boat', shape: each.kind === 'openai' ? 'landscape' : 'square' },
      type: 'tool_call',
    });
  }

  const rows = await mongoose.models.Transaction.find({ user }).sort({ createdAt: 1 }).lean();
  expect(
    rows.map((row) => [row.providerKind, row.model, row.valueKey, Math.round(row.tokenValue ?? 0)]),
  ).toEqual([
    ['openai', 'gpt-image-2', 'picture:1536x1024:medium', -79500],
    ['openai-compatible', 'pictures-eu', 'picture:1024x1024:medium', -53000],
    ['vertex', 'gemini-3.1-flash-image', 'picture:1K:medium', -39000],
    ['google', 'gemini-2.5-flash-image', 'picture:1K:medium', -39000],
  ]);
  expect(rows.every((row) => row.context === 'picture' && row.tokenType === 'completion')).toBe(
    true,
  );
});
