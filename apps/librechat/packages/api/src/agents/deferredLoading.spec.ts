/** TENANT-ONLY (LOR-1697): what the model client does with a refusal, and which addresses are sent deferred tools. */
import type { LCTool } from '@librechat/agents';
import { createDeferredLoadingFetch, supportsDeferredLoading } from '~/agents/deferredLoading';
import { SUBSCRIPTION_ACCOUNT_CODE } from '~/utils/subscriptionPrefix';

const definitions: LCTool[] = ['good_mcp_a', 'broken_mcp_a'].map((name) => ({
  name,
  description: name,
  defer_loading: true,
}));

const request = {
  body: JSON.stringify({
    tools: [{ name: 'tool_search' }],
    messages: [{ role: 'user', content: 'go' }],
  }),
};

/** A provider that answers with `refusal` whenever `refuses` the listed tool names, and records them. */
function provider(refuses: (names: string[]) => boolean, refusal: string) {
  const seen: string[][] = [];
  const fetch = createDeferredLoadingFetch(
    { definitions, foundNames: () => [], skillNames: () => [], loadedBySkillCall: new Map() },
    async (_input, init) => {
      const { tools } = JSON.parse(init?.body as string) as { tools: Array<{ name: string }> };
      const names = tools.map((tool) => tool.name);
      seen.push(names);
      return refuses(names) ? new Response(refusal, { status: 400 }) : new Response('{}');
    },
  );
  return { seen, send: () => fetch('https://api.anthropic.com/v1/messages', request) };
}

it('leaves out the tool the refusal names and keeps deferring the rest', async () => {
  const { seen, send } = provider(
    (names) => names.includes('broken_mcp_a'),
    'tools.1.custom.input_schema: JSON schema is invalid',
  );
  expect((await send()).status).toBe(200);
  await send();

  expect(seen.slice(1)).toEqual([
    ['tool_search', 'good_mcp_a'],
    ['tool_search', 'good_mcp_a'],
  ]);
});

it('goes without for the rest of the run once only the rewrite is refused', async () => {
  const { seen, send } = provider((names) => names.length > 1, 'defer_loading is not supported');
  expect((await send()).status).toBe(200);
  await send();

  expect(seen.map((names) => names.length)).toEqual([3, 1, 1]);
});

it('keeps deferring after a refusal that has nothing to do with the tools', async () => {
  const account = provider(() => true, JSON.stringify({ code: SUBSCRIPTION_ACCOUNT_CODE }));
  await account.send();
  await account.send();
  expect(account.seen.map((names) => names.length)).toEqual([3, 3]);

  const tooLong = provider(() => true, 'prompt is too long');
  await tooLong.send();
  await tooLong.send();
  expect(tooLong.seen.map((names) => names.length)).toEqual([3, 1, 3, 1]);
});

it('is for Anthropic and the subscription proxy, not another baseURL', () => {
  const claude = { provider: 'anthropic', endpoint: 'anthropic', model: 'claude-opus-5-5' };
  expect(supportsDeferredLoading(claude)).toBe(true);
  expect(supportsDeferredLoading({ ...claude, baseURL: 'https://api.anthropic.com' })).toBe(true);
  expect(supportsDeferredLoading({ ...claude, baseURL: 'https://gateway.example.com' })).toBe(
    false,
  );
});
