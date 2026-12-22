import { createPersonLimit } from './limit';
import { createPictureRule, hostListed } from './trust';
import type { SurfaceSources } from './references';

const sources = (tool: string, output: string): SurfaceSources => ({
  messages: async () => [
    { content: [{ type: 'tool_call', tool_call: { id: 'toolu_1', name: tool, output } }] },
  ],
  liveContent: async () => [],
  pendingCalls: async () => [],
  file: async () => null,
  artifact: async () => null,
  workspace: async () => null,
  drive: async () => null,
});

const PICTURE = 'https://images.example.com/a.png?w=640';
const ask = (tool: string, url = PICTURE, hosts: string[] = ['*.example.com']) =>
  createPictureRule()({
    userId: 'u1',
    conversationId: 'c1',
    callId: 'toolu_1',
    url,
    sources: sources(tool, JSON.stringify({ photo: PICTURE })),
    imageHosts: async () => hosts,
  });

describe('which picture loads by itself', () => {
  it("is one a connector's result holds, on a host that connector lists", async () => {
    await expect(ask('list_listings_mcp_homes')).resolves.toEqual(['*.example.com']);
  });

  it.each(['run_mcp_workspace', 'web_fetch_mcp_websearch', 'web_search'])(
    'never one a result of %s holds, whatever is listed',
    async (tool) => {
      await expect(ask(tool)).resolves.toBeNull();
    },
  );

  it('never one on a host the connector does not list, or with none listed', async () => {
    await expect(ask('list_mcp_homes', PICTURE, ['example.org'])).resolves.toBeNull();
    await expect(ask('list_mcp_homes', PICTURE, [])).resolves.toBeNull();
  });

  it('never an address the call did not return', async () => {
    await expect(ask('list_mcp_homes', `${PICTURE}&secret=1`)).resolves.toBeNull();
  });

  it('matches a suffix on whole labels only', () => {
    expect(hostListed('https://a.example.com/x', ['*.example.com'])).toBe(true);
    expect(hostListed('https://badexample.com/x', ['*.example.com'])).toBe(false);
    expect(hostListed('https://example.com.evil.test/x', ['example.com'])).toBe(false);
  });
});

describe("one person's fetches", () => {
  it('waits past the concurrent places and stops past the rate', async () => {
    const limit = createPersonLimit({ concurrent: 1, perMinute: 3, now: () => 1_000 });
    const first = await limit('u1');
    let started = false;
    const second = limit('u1').then((release) => {
      started = true;
      return release;
    });
    await Promise.resolve();
    expect(started).toBe(false);
    first?.();
    (await second)?.();
    expect(started).toBe(true);
    (await limit('u1'))?.();
    await expect(limit('u1')).resolves.toBeNull();
    await expect(limit('u2')).resolves.not.toBeNull();
  });
});
