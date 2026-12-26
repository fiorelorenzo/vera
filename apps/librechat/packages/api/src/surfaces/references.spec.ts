import type { SurfaceRef } from 'librechat-data-provider';
import { MAX_URL_CHARS, callAddresses, resolveSurfaceRefs } from './references';
import type { SurfaceSources } from './references';

const call = (id: string, output: unknown, extra: Record<string, unknown> = {}) => ({
  type: 'tool_call',
  tool_call: {
    id,
    name: 'list_listings_mcp_double',
    output: typeof output === 'string' ? output : JSON.stringify(output),
    ...extra,
  },
});

const sources = (held: Partial<SurfaceSources> = {}): SurfaceSources => ({
  messages: async () => [],
  liveContent: async () => [],
  pendingCalls: async () => [],
  file: async () => null,
  artifact: async () => null,
  workspace: async () => null,
  drive: async () => null,
  ...held,
});

const ref = (target: string, kind: SurfaceRef['kind'], id: string, path?: string): SurfaceRef => ({
  target,
  kind,
  id,
  ...(path != null && { path }),
});

const listings = { items: [{ name: 'Terrace flat', photo: 'https://example.com/a.png?w=640' }] };

describe('what a surface reference resolves to', () => {
  it('is the value the pointer names in the result of that call', async () => {
    const values = await resolveSurfaceRefs(
      [ref('/name', 'call', 'toolu_1', '/items/0/name'), ref('/all', 'call', 'toolu_1')],
      sources({ messages: async () => [{ content: [call('toolu_1', listings)] }] }),
    );
    expect(values).toEqual({ '/name': 'Terrace flat', '/all': listings });
  });

  it('is a file of the workspace by its path, and nothing for a path the person has no file at', async () => {
    const values = await resolveSurfaceRefs(
      [ref('/here', 'workspace', 'chat/plan.md'), ref('/gone', 'workspace', '../other/plan.md')],
      sources({
        workspace: async (path) => (path === 'chat/plan.md' ? { name: 'plan.md' } : null),
      }),
    );
    expect(values).toEqual({ '/here': { name: 'plan.md' } });
  });

  it('reads a call of the turn that is still running', async () => {
    const values = await resolveSurfaceRefs(
      [ref('/name', 'call', 'toolu_2', '/items/0/name')],
      sources({ liveContent: async () => [call('toolu_2', listings)] }),
    );
    expect(values).toEqual({ '/name': 'Terrace flat' });
  });

  it('is nothing for a call the person does not have, or one that failed', async () => {
    const values = await resolveSurfaceRefs(
      [ref('/other', 'call', 'toolu_of_someone_else'), ref('/failed', 'call', 'toolu_3')],
      sources({
        messages: async () => [
          { content: [call('toolu_3', 'Error: nope', { runStepStatus: 'failed' })] },
        ],
      }),
    );
    expect(values).toEqual({});
  });

  it("is the text of a code reader's call, whose structured content only names files", async () => {
    const read = call('toolu_9', 'acme/app@abc', { name: 'repo_read_mcp_code-reader' });
    const values = await resolveSurfaceRefs(
      [ref('/read', 'call', 'toolu_9')],
      sources({
        messages: async () => [
          {
            content: [read],
            attachments: [{ toolCallId: 'toolu_9', structured_content: { code: [] } }],
          },
        ],
      }),
    );
    expect(values).toEqual({ '/read': 'acme/app@abc' });
  });

  it('reads the structured content where the text of the call is not data', async () => {
    const values = await resolveSurfaceRefs(
      [ref('/name', 'call', 'toolu_4', '/items/0/name')],
      sources({
        messages: async () => [
          {
            content: [call('toolu_4', 'Two listings found.')],
            attachments: [
              { type: 'structured_content', toolCallId: 'toolu_4', structured_content: listings },
            ],
          },
        ],
      }),
    );
    expect(values).toEqual({ '/name': 'Terrace flat' });
  });

  it('is the arguments of a held call, an artifact or a file the sources give', async () => {
    const values = await resolveSurfaceRefs(
      [
        ref('/body', 'heldCall', 'toolu_5', '/body'),
        ref('/page', 'artifact', 'cards'),
        ref('/doc', 'file', 'f1'),
        ref('/gone', 'artifact', 'not-mine'),
      ],
      sources({
        pendingCalls: async () => [{ id: 'toolu_5', args: { body: 'Hello' } }],
        artifact: async (slug) => (slug === 'cards' ? { title: 'Cards' } : null),
        file: async () => ({ name: 'plan.pdf' }),
      }),
    );
    expect(values).toEqual({
      '/body': 'Hello',
      '/page': { title: 'Cards' },
      '/doc': { name: 'plan.pdf' },
    });
  });

  it("reads a call's addresses without the sentence's punctuation, and in linear time", async () => {
    const run = `https://example.com/${')'.repeat(80_000)}a`;
    const started = Date.now();
    const held = await callAddresses(
      sources({
        messages: async () => [
          {
            content: [
              call(
                'toolu_2',
                `See (https://example.org/plan.jpg). ${'https://x.test/' + '.'.repeat(1900)} ${run}`,
              ),
              call('toolu_3', 'https://example.net/other.png'),
            ],
          },
        ],
      }),
      'toolu_2',
    );
    expect(Date.now() - started).toBeLessThan(1000);
    expect(held?.server).toBe('double');
    expect(held?.urls.has('https://example.org/plan.jpg')).toBe(true);
    expect(held?.urls.has('https://example.net/other.png')).toBe(false);
    expect([...(held?.urls ?? [])].every((url) => url.length <= MAX_URL_CHARS)).toBe(true);
  });
});
