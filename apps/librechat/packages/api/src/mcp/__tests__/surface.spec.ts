import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { Tools, readSurface } from 'librechat-data-provider';
import type { MCPToolCallResponse } from '../types';
import { formatToolContent } from '../parsers';

const messages = (component: Record<string, unknown>, extra: Record<string, unknown> = {}) => [
  {
    version: '1.0',
    createSurface: { surfaceId: 's', components: [component], ...extra },
  },
];
const sound = messages({ id: 'root', component: 'Text', text: 'Three listings' });
const words = { type: 'text' as const, text: 'Three listings.' };
const resource = (body: unknown) => ({
  type: 'resource' as const,
  resource: {
    uri: 'a2ui://listings',
    mimeType: 'application/a2ui+json',
    text: JSON.stringify(body),
  },
});

/** What a real MCP server's result is once the SDK client has read it. */
async function fromServer(result: Record<string, unknown>): Promise<MCPToolCallResponse> {
  const server = new Server({ name: 'fixture', version: '1.0.0' }, { capabilities: { tools: {} } });
  server.setRequestHandler(CallToolRequestSchema, async () => result as never);
  const client = new Client({ name: 'head', version: '1.0.0' });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  const answer = await client.callTool({ name: 'show' });
  await client.close();
  return answer as MCPToolCallResponse;
}

const surfaceOf = async (result: Record<string, unknown>) => {
  const [text, artifacts] = formatToolContent(await fromServer(result), 'openai');
  return { text, document: artifacts?.[Tools.a2ui]?.data };
};

describe("a surface in an MCP server's tool result", () => {
  it('is read from _meta, with the result’s text as its fallback', async () => {
    const { text, document } = await surfaceOf({
      content: [words],
      _meta: { 'org.a2ui/ui': { messages: sound } },
    });
    expect(text).toBe('Three listings.');
    expect(document).toEqual({ messages: sound, fallback: 'Three listings.' });
    expect(readSurface(document).ok).toBe(true);
  });

  it('is read from a resource, whose list the model is not made to read', async () => {
    const { text, document } = await surfaceOf({ content: [words, resource(sound)] });
    expect(document?.messages).toEqual(sound);
    expect(text).toBe('Three listings.');
  });

  it.each([
    ['is not a surface', [words, resource([{ version: '1.0', nonsense: true }])]],
    [
      'is not JSON',
      [words, { ...resource([]), resource: { ...resource([]).resource, text: '{' } }],
    ],
    [
      'has a field to type in',
      [words, resource(messages({ id: 'root', component: 'TextField', label: 'Code', value: '' }))],
    ],
    [
      'shows a browser of the person',
      [
        words,
        resource(messages({ id: 'root', component: 'vera.BrowserSession', profile: 'work' })),
      ],
    ],
    [
      'draws a delegated run and is not Vera Code',
      [words, resource(messages({ id: 'root', component: 'vera.CodeRun', card: 'APP-1' }))],
    ],
    [
      'binds to a reference',
      [
        words,
        resource(
          messages(
            { id: 'root', component: 'Text', text: { '@path': '/x' } },
            { metadata: { extensions: { vera_refs: { '/x': { call: 'toolu_other' } } } } },
          ),
        ),
      ],
    ],
  ])('keeps only its text when it %s', async (_why, content) => {
    const { document } = await surfaceOf({ content });
    expect(document).toEqual({ messages: [], fallback: 'Three listings.' });
  });

  it('adds nothing to a result that carries none', async () => {
    const { document } = await surfaceOf({ content: [words] });
    expect(document).toBeUndefined();
  });
});
