import { SystemRoles } from 'librechat-data-provider';
import type { PictureRoute } from './routes';
import { createPictureTool } from './tool';

const route: PictureRoute = {
  kind: 'openai',
  providerId: 'key',
  label: 'OpenAI key',
  model: 'gpt-image-2',
  baseURL: 'https://api.example.com/v1',
  keyEnv: 'OPENAI_API_KEY',
};
const send = jest.fn(
  async () => new Response(JSON.stringify({ data: [{ b64_json: 'cGl4ZWxz' }] }), { status: 200 }),
);
const deps = {
  fetch: send as unknown as typeof fetch,
  env: { OPENAI_API_KEY: 'installation-key' } as NodeJS.ProcessEnv,
};
const call = {
  id: 'call-1',
  name: 'generate_picture',
  args: { prompt: 'A boat' },
  type: 'tool_call' as const,
};

beforeEach(() => send.mockClear());

it('returns the picture as an artifact of the call and records it once', async () => {
  const onPicture = jest.fn(async () => undefined);
  const tool = createPictureTool({
    user: { id: 'u1', email: 'ada@example.com' },
    routes: [route],
    deps,
    onPicture,
  });
  const message = await tool.invoke(call);
  expect(message.artifact.content[0].image_url.url).toBe('data:image/png;base64,cGl4ZWxz');
  expect(message.artifact.file_ids).toHaveLength(1);
  expect(JSON.stringify(message.content)).not.toContain('cGl4ZWxz');
  expect(onPicture).toHaveBeenCalledWith(expect.objectContaining({ size: '1024x1024' }));
});

it('makes nothing for a guest', async () => {
  const tool = createPictureTool({
    user: { id: 'g1', email: 'guest@example.com', role: SystemRoles.GUEST },
    routes: [route],
    deps,
  });
  const message = await tool.invoke(call);
  expect(message.content).toMatch(/^Error processing tool/);
  expect(send).not.toHaveBeenCalled();
});
