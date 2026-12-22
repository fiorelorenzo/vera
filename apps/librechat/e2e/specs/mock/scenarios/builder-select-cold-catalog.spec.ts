import { expect, test } from '@playwright/test';
import type { Request } from '@playwright/test';
import type { AgentDetail } from '../agents.helpers';
import { cleanupAgent, openAgentBuilder, uniqueAgentName } from '../agents.helpers';
import {
  MOCK_ENDPOINTS,
  NEW_CHAT_PATH,
  getAccessToken,
  replyPrompt,
  requestJson,
} from '../helpers';

type ChatStart = { endpoint?: string; agent_id?: string };

const isChatStart = (request: Request) =>
  request.method() === 'POST' &&
  /^\/api\/agents\/chat\/(?!abort$|resume$)[^/]+$/.test(new URL(request.url()).pathname);

test.describe('builder select on a cold agents catalog', () => {
  test('Select starts a chat with the agent before the agents catalog has warmed @scenario:builder-select-applies-before-agents-catalog-warms', async ({
    page,
  }) => {
    test.setTimeout(60000);
    let agentId: string | undefined;

    try {
      await page.goto(NEW_CHAT_PATH, { timeout: 10000 });
      const token = await getAccessToken(page);
      const agent = await requestJson<AgentDetail>(page, {
        path: '/api/agents',
        token,
        method: 'POST',
        body: {
          name: uniqueAgentName('E2E Cold Catalog Agent'),
          instructions: 'Reply to the deterministic end-to-end request.',
          provider: MOCK_ENDPOINTS[0].label,
          model: MOCK_ENDPOINTS[0].model,
        },
      });
      agentId = agent.id;

      /** The catalog is asked for with the first screen (LOR-1623); holding its answer for the whole test keeps the
       *  agents map cold, the state a slow head leaves a quick user in. */
      let release = () => {};
      const held = new Promise<void>((resolve) => {
        release = resolve;
      });
      let agentsMapAnswered = false;
      await page.route(
        (url) =>
          url.pathname === '/api/agents' && url.searchParams.get('requiredPermission') === '1',
        async (route) => {
          await held;
          agentsMapAnswered = true;
          await route.continue().catch(() => undefined);
        },
      );

      const form = await openAgentBuilder(page);
      await form.getByRole('combobox', { name: 'Agent', exact: true }).click();
      await page.getByRole('option', { name: agent.name! }).click();
      await expect(form.getByLabel('Agent name')).toHaveValue(agent.name!);
      expect(agentsMapAnswered, 'the agents catalog must still be cold').toBe(false);
      await form.getByRole('button', { name: 'Select Agent' }).click();

      const input = page.getByRole('textbox', { name: 'Message input' });
      await expect(input).toHaveAttribute('placeholder', `Message ${agent.name}`);
      await input.fill(replyPrompt(`cold-catalog-${Date.now()}`));
      const [start] = await Promise.all([page.waitForRequest(isChatStart), input.press('Enter')]);

      expect(new URL(start.url()).pathname).toBe('/api/agents/chat/agents');
      expect((start.postDataJSON() as ChatStart).agent_id).toBe(agent.id);
      release();
    } finally {
      await cleanupAgent(page, agentId);
    }
  });
});
