import type { PictureRoute } from './routes';
import { generatePicture, PictureError } from './generate';

const plan: PictureRoute = {
  kind: 'subscription',
  providerId: 'codex-plan',
  label: 'ChatGPT plan',
  model: 'gpt-image-2',
  endpoint: 'codex-plan',
};
const key: PictureRoute = {
  kind: 'openai',
  providerId: 'key',
  label: 'OpenAI key',
  model: 'gpt-image-2',
  baseURL: 'https://api.example.com/v1',
  keyEnv: 'OPENAI_API_KEY',
};
const vertex: PictureRoute = {
  kind: 'vertex',
  providerId: 'vx',
  label: 'Vertex',
  model: 'gemini-3.1-flash-image',
  location: 'eu',
};

const env = {
  TENANT_SUBSCRIPTION_PROXY_URL: 'http://127.0.0.1:8331',
  SUBSCRIPTION_PROXY_API_KEY: 'proxy-client',
  OPENAI_API_KEY: 'installation-key',
  GOOGLE_SERVICE_KEY_FILE: '/keys/vertex.json',
} as NodeJS.ProcessEnv;

const request = { prompt: 'A lighthouse', shape: 'landscape', quality: 'low' } as const;
const person = { uid: 'u1', email: 'ada@example.com' };

const answer = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const picture = () => answer(200, { data: [{ b64_json: 'cGl4ZWxz' }] });

function provider(...answers: Response[]) {
  const calls: Array<{ url: string; model?: string; auth?: string }> = [];
  const send = jest.fn(async (url: string, init: RequestInit) => {
    const headers = init.headers as Record<string, string>;
    calls.push({
      url,
      model: (JSON.parse(String(init.body)) as { model?: string }).model,
      auth: headers.authorization,
    });
    return answers[calls.length - 1];
  });
  return { calls, fetch: send as unknown as typeof fetch };
}

const run = (
  routes: PictureRoute[],
  deps: Parameters<typeof generatePicture>[0]['deps'],
): ReturnType<typeof generatePicture> =>
  generatePicture({ routes, request, person, deps: { env, ...deps } });

describe('generatePicture', () => {
  it("spends the person's own plan account first", async () => {
    const { calls, fetch } = provider(picture());
    const made = await run([plan, key], { fetch, accounts: async () => ['aPREFIX'] });
    expect(made.route.providerId).toBe('codex-plan');
    expect(made.size).toBe('1536x1024');
    expect(calls).toEqual([
      {
        url: 'http://127.0.0.1:8331/v1/images/generations',
        model: 'aPREFIX/gpt-image-2',
        auth: 'Bearer proxy-client',
      },
    ]);
  });

  it('takes the next account, then the key, when the plan gives the person no picture', async () => {
    const { calls, fetch } = provider(
      answer(429, { error: { message: 'limit' } }),
      answer(400, { error: { message: 'auth_not_found' } }),
      picture(),
    );
    const made = await run([plan, key], { fetch, accounts: async () => ['one', 'two'] });
    expect(made.route.providerId).toBe('key');
    expect(calls.map((call) => call.model)).toEqual([
      'one/gpt-image-2',
      'two/gpt-image-2',
      'gpt-image-2',
    ]);
  });

  it('goes to the key when no account is given to the person', async () => {
    const { calls, fetch } = provider(picture());
    const made = await run([plan, key], { fetch, accounts: async () => [] });
    expect(made.route.providerId).toBe('key');
    expect(calls).toHaveLength(1);
  });

  it('spends a granted key only for the people the grant names', async () => {
    const granted = { ...key, grants: ['role:finance'] };
    const { calls, fetch } = provider(picture());
    await expect(run([granted], { fetch })).rejects.toThrow('not granted');
    await expect(run([granted], { fetch, maySpend: () => false })).rejects.toThrow('not granted');
    expect(calls).toHaveLength(0);
    const made = await run([granted], { fetch, maySpend: (whos) => whos.includes('role:finance') });
    expect(made.route.providerId).toBe('key');
  });

  it('stops at a refused description and takes it to no other provider', async () => {
    const { calls, fetch } = provider(
      answer(400, { error: { message: 'one/ refused by the safety system' } }),
    );
    const refused = run([plan, key], { fetch, accounts: async () => ['one'] });
    await expect(refused).rejects.toThrow('refused by the safety system');
    await expect(refused).rejects.not.toThrow('one/');
    expect(calls).toHaveLength(1);
  });

  it('asks Vertex on its EU endpoint with the installation token', async () => {
    const { calls, fetch } = provider(
      answer(200, {
        candidates: [
          { content: { parts: [{ inlineData: { data: 'cGl4ZWxz', mimeType: 'image/jpeg' } }] } },
        ],
      }),
    );
    const made = await run([vertex], {
      fetch,
      vertexAccess: async () => ({ token: 'access', project: 'acme' }),
    });
    expect(made.mimeType).toBe('image/jpeg');
    expect(calls[0].url).toBe(
      'https://aiplatform.eu.rep.googleapis.com/v1/projects/acme/locations/eu/publishers/google/models/gemini-3.1-flash-image:generateContent',
    );
  });

  it('says why when no route makes the picture', async () => {
    const { fetch } = provider(answer(401, {}));
    await expect(run([key], { fetch })).rejects.toThrow(PictureError);
    await expect(run([], { fetch })).rejects.toThrow('no provider that makes pictures');
  });
});
