/** TENANT-ONLY (LOR-1697): what the model client does with a refusal, and which addresses are sent deferred tools. */
import type { LCTool } from '@librechat/agents';
import {
  SKILL_LOADED_LINE,
  createDeferredLoadingFetch,
  supportsDeferredLoading,
} from '~/agents/deferredLoading';
import { SUBSCRIPTION_ACCOUNT_CODE } from '~/utils/subscriptionPrefix';

const definitions: LCTool[] = ['good_mcp_a', 'broken_mcp_a'].map((name) => ({
  name,
  description: name,
  defer_loading: true,
}));

/** A request whose history found both tools. */
const request = {
  body: JSON.stringify({
    tools: [{ name: 'tool_search' }],
    messages: [
      { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'tool_search' }] },
      { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'found' }] },
    ],
  }),
};

/** A provider that answers with `refusal` whenever `refuses` the listed tool names, and records them. */
function provider(refuses: (names: string[]) => boolean, refusal: string) {
  const seen: string[][] = [];
  const fetch = createDeferredLoadingFetch(
    {
      definitions,
      foundNames: () => definitions.map((d) => d.name),
      skillNames: () => [],
      loadedBySkillCall: new Map(),
    },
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
    'tools.3.custom.input_schema: JSON schema is invalid',
  );
  expect((await send()).status).toBe(200);
  await send();

  const kept = ['tool_search', 'deferred_placeholder', 'good_mcp_a'];
  expect(seen.slice(1)).toEqual([kept, kept]);
});

it('goes without for the rest of the run once only the rewrite is refused', async () => {
  const { seen, send } = provider((names) => names.length > 1, 'defer_loading is not supported');
  expect((await send()).status).toBe(200);
  await send();

  expect(seen.map((names) => names.length)).toEqual([4, 1, 1]);
});

it('keeps deferring after a refusal that has nothing to do with the tools', async () => {
  const account = provider(() => true, JSON.stringify({ code: SUBSCRIPTION_ACCOUNT_CODE }));
  await account.send();
  await account.send();
  expect(account.seen.map((names) => names.length)).toEqual([4, 4]);

  const tooLong = provider(() => true, 'prompt is too long');
  await tooLong.send();
  await tooLong.send();
  expect(tooLong.seen.map((names) => names.length)).toEqual([4, 1, 4, 1]);
});

it('still tells the model which tools a skill loaded, beside the references that replace its answer', async () => {
  const line = `${SKILL_LOADED_LINE}good_mcp_a.`;
  let messages: Array<{ content: unknown }> = [];
  const fetch = createDeferredLoadingFetch(
    {
      definitions,
      foundNames: () => [],
      skillNames: () => ['good_mcp_a'],
      loadedBySkillCall: new Map(),
    },
    async (_input, init) => {
      ({ messages } = JSON.parse(init?.body as string));
      return new Response('{}');
    },
  );
  await fetch('https://api.anthropic.com/v1/messages', {
    body: JSON.stringify({
      tools: [{ name: 'tool_search' }],
      messages: [
        { role: 'assistant', content: [{ type: 'tool_use', id: 's1', name: 'skill' }] },
        {
          role: 'user',
          content: [{ type: 'tool_result', tool_use_id: 's1', content: `Loaded.\n${line}` }],
        },
      ],
    }),
  });

  expect(messages[1].content).toEqual([
    {
      type: 'tool_result',
      tool_use_id: 's1',
      content: [{ type: 'tool_reference', tool_name: 'good_mcp_a' }],
    },
    { type: 'text', text: line },
  ]);
});

it('is for Anthropic and the subscription proxy, not another baseURL', () => {
  const claude = { provider: 'anthropic', endpoint: 'anthropic', model: 'claude-opus-5-5' };
  expect(supportsDeferredLoading(claude)).toBe(true);
  expect(supportsDeferredLoading({ ...claude, baseURL: 'https://api.anthropic.com' })).toBe(true);
  expect(supportsDeferredLoading({ ...claude, baseURL: 'https://gateway.example.com' })).toBe(
    false,
  );
});
