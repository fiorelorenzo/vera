import { configSchema } from 'librechat-data-provider';
import rendered from './renderedPolicy.fixture.json';

/* The head exits at start on a file its schema refuses: what the product renders for every connector it knows is read here, by the
 * same strict parse (`app/loader.ts`). `src/render/render-head-schema.test.mjs` keeps the fixture equal to the render. */
it('accepts the approval policy and the message tools of every connector, whole', () => {
  const read = configSchema.strict().safeParse({
    version: '1.3.15',
    endpoints: { agents: { toolApproval: rendered.toolApproval } },
    mcpServers: Object.fromEntries(
      Object.entries(rendered.messageTools).map(([name, messageTools]) => [
        name,
        { type: 'streamable-http', url: 'https://mcp.example.com/mcp', messageTools },
      ]),
    ),
  });

  expect(read.error?.issues ?? []).toEqual([]);
  /* Nothing is stripped on the way in, so what the head runs on is what was written. */
  expect(read.data?.endpoints?.agents?.toolApproval).toEqual(rendered.toolApproval);
  for (const [name, tools] of Object.entries(rendered.messageTools)) {
    expect(read.data?.mcpServers?.[name].messageTools).toEqual(tools);
  }
});
