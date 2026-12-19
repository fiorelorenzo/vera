import { executeHooks } from '@librechat/agents';
import type { HookRegistry } from '@librechat/agents';
import type { ToolHolder } from './unknownTool';
import { looksLikeMCPToolName, suggestHeldTools } from './unknownTool';
import { buildHITLRunWiring } from './runtime';

const GMAIL = 'search_gmail_messages_mcp_google-personal';
const LINEAR = 'list_issues_mcp_linear';

const holder = (overrides: Partial<ToolHolder> = {}): ToolHolder => ({
  id: 'agent_root',
  toolDefinitions: [{ name: GMAIL }, { name: LINEAR }],
  ...overrides,
});

/** `null` sends a call that names no executing agent. */
const decide = (
  registry: HookRegistry,
  toolName: string,
  executingAgentId: string | null = 'agent_root',
  toolInput: Record<string, unknown> = {},
) =>
  executeHooks({
    registry,
    matchQuery: toolName,
    input: {
      hook_event_name: 'PreToolUse',
      runId: 'unknown-tool',
      toolName,
      toolInput,
      toolUseId: 'tool-1',
      ...(executingAgentId != null && { executingAgentId }),
    },
  });

const wire = (...agents: ToolHolder[]) =>
  buildHITLRunWiring({ enabled: true, mode: 'default' }, {}, [], undefined, new Set(), agents)!;

describe('a call to a tool no agent of the run holds', () => {
  test('is denied without a pause, naming the held tool it probably meant', async () => {
    const { hooks } = wire(holder());
    const result = await decide(hooks, 'mcp__relax_describe__searchGmail_messages_mcp_google-pe');
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain(
      'No tool named "mcp__relax_describe__searchGmail_messages_mcp_google-pe" exists',
    );
    expect(result.reason).toContain(`"${GMAIL}"`);
  });

  test('is denied with no hint when nothing held is close', async () => {
    const { hooks } = wire(holder());
    const result = await decide(hooks, 'mcp__relax_describe__web_search');
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('No tool named "mcp__relax_describe__web_search" exists');
    expect(result.reason).not.toContain('probably meant');
  });

  test('a held tool keeps the decision the policy gives it', async () => {
    const { hooks } = wire(holder());
    expect((await decide(hooks, GMAIL)).decision).toBe('ask');
  });

  test('a held tool under an allow rule is still allowed', async () => {
    const { hooks } = buildHITLRunWiring(
      { enabled: true, mode: 'default', allow: [LINEAR] },
      {},
      [],
      undefined,
      new Set(),
      [holder()],
    )!;
    expect((await decide(hooks, LINEAR)).decision).toBe('allow');
  });

  test('a name that does not look like an MCP tool goes to the policy', async () => {
    const { hooks } = wire(holder());
    expect((await decide(hooks, 'skill')).decision).toBe('ask');
    expect((await decide(hooks, 'web_search')).decision).toBe('ask');
  });

  test('a call that names no executing agent goes to the policy', async () => {
    const { hooks } = wire(holder());
    expect((await decide(hooks, 'mcp__relax_describe__web_search', null)).decision).toBe('ask');
  });

  test('a deferred tool (in the registry only) is not denied', async () => {
    const deferred = 'send_message_mcp_telegram';
    const { hooks } = wire(
      holder({ toolRegistry: new Map([[deferred, { name: deferred, defer_loading: true }]]) }),
    );
    expect((await decide(hooks, deferred)).decision).toBe('ask');
  });

  test('a tool of an eager subagent is not denied', async () => {
    const child = 'create_page_mcp_notion';
    const { hooks } = wire(
      holder({ subagentAgentConfigs: [{ id: 'agent_child', toolDefinitions: [{ name: child }] }] }),
    );
    expect((await decide(hooks, child, 'agent_child')).decision).toBe('ask');
  });

  test('a tool added by a lazily resolved subagent is not denied once it resolves', async () => {
    const lazyTool = 'create_page_mcp_notion';
    const wiring = wire(holder());
    wiring.addResolvedAgent({ id: 'agent_lazy', toolDefinitions: [{ name: lazyTool }] });
    expect((await decide(wiring.hooks, lazyTool, 'agent_lazy')).decision).toBe('ask');
    expect((await decide(wiring.hooks, lazyTool)).decision).toBe('ask');
  });

  test('a call from an agent the catalog has not seen goes to the policy', async () => {
    const { hooks } = wire(holder());
    const result = await decide(hooks, 'mcp__relax_describe__web_search', 'agent_lazy_unresolved');
    expect(result.decision).toBe('ask');
  });

  test('a self-spawned child is judged by its parent tools', async () => {
    const { hooks } = wire(holder());
    expect((await decide(hooks, GMAIL, 'agent_root_sub_1')).decision).toBe('ask');
    expect(
      (await decide(hooks, 'mcp__relax_describe__web_search', 'agent_root_sub_1')).decision,
    ).toBe('deny');
  });

  test('the other spelling of an aliased tool is not denied', async () => {
    const { hooks } = wire(
      holder({
        toolDefinitions: [{ name: 'create_issue_mcp_linear' }],
        mcpToolAliases: [
          { name: 'create_issue_mcp_linear', aliasName: 'linear_create_issue_mcp_linear' },
        ],
      }),
    );
    expect((await decide(hooks, 'linear_create_issue_mcp_linear')).decision).toBe('ask');
  });

  test('a whole-server mount makes the set unknowable, so nothing is denied', async () => {
    const { hooks } = wire(holder({ tools: ['sys__all__sys_mcp_notion'] }));
    expect((await decide(hooks, 'mcp__relax_describe__web_search')).decision).toBe('ask');
  });

  test('without the run agents the hook is not installed', async () => {
    const wiring = buildHITLRunWiring({ enabled: true, mode: 'default' })!;
    expect(wiring.hooks.getMatchers('PreToolUse')).toHaveLength(1);
    expect((await decide(wiring.hooks, 'mcp__relax_describe__web_search')).decision).toBe('ask');
  });
});

describe('a create_file or edit_file call for a path that is not a skill file', () => {
  const WRITE = 'write_mcp_workspace';
  const scratch = { path: '/tmp/check.py', content: 'print(1)' };
  const workspaceVoice = (overrides: Partial<ToolHolder> = {}) =>
    holder({
      toolDefinitions: [{ name: 'create_file' }, { name: 'edit_file' }, { name: WRITE }],
      ...overrides,
    });

  test('is denied without a pause for an agent that holds the workspace, pointing at its write tool', async () => {
    const { hooks } = wire(workspaceVoice());
    for (const tool of ['create_file', 'edit_file']) {
      const result = await decide(hooks, tool, 'agent_root', scratch);
      expect(result.decision).toBe('deny');
      expect(result.reason).toContain(`${tool} only writes skill files`);
      expect(result.reason).toContain(`"${WRITE}"`);
    }
  });

  test('is denied for a subagent that holds the workspace while its parent does not', async () => {
    const { hooks } = wire(
      holder({
        toolDefinitions: [{ name: 'create_file' }],
        subagentAgentConfigs: [workspaceVoice({ id: 'agent_client' })],
      }),
    );
    const sub = await decide(hooks, 'create_file', 'agent_client', scratch);
    expect(sub.decision).toBe('deny');
    expect(sub.reason).toContain(`"${WRITE}"`);
  });

  test('is denied, with no workspace to point at, when the agent has no code environment', async () => {
    const { hooks } = wire(holder({ toolDefinitions: [{ name: 'create_file' }] }));
    const result = await decide(hooks, 'create_file', 'agent_root', scratch);
    expect(result.decision).toBe('deny');
    expect(result.reason).toContain('no code environment');
    expect(result.reason).not.toContain('workspace');
  });

  test('a skill file keeps the decision the policy gives it, workspace or not', async () => {
    const { hooks } = wire(workspaceVoice());
    const input = { path: 'skills/weekly-report/SKILL.md', content: '---' };
    expect((await decide(hooks, 'create_file', 'agent_root', input)).decision).toBe('ask');
    expect((await decide(hooks, 'edit_file', 'agent_root', input)).decision).toBe('ask');
  });

  test('an agent with a code environment and no workspace keeps the policy decision for a sandbox path', async () => {
    const { hooks } = wire(
      holder({ toolDefinitions: [{ name: 'create_file' }], codeEnvAvailable: true }),
    );
    expect((await decide(hooks, 'create_file', 'agent_root', scratch)).decision).toBe('ask');
  });

  test('a call from an agent the catalog has not seen, or with no path, goes to the policy', async () => {
    const { hooks } = wire(workspaceVoice());
    expect((await decide(hooks, 'create_file', 'agent_lazy', scratch)).decision).toBe('ask');
    expect((await decide(hooks, 'create_file', 'agent_root', {})).decision).toBe('ask');
    expect((await decide(hooks, 'create_file', null, scratch)).decision).toBe('ask');
  });
});

describe('suggestHeldTools', () => {
  const held = [GMAIL, LINEAR, 'get_page_mcp_notion', 'web_search'];

  test.each([
    ['mcp__relax_describe__search_gmail_messages_mcp_google-personal', GMAIL],
    ['mcp__relax_describe__SearchGmailMessages_mcp_google-personal', GMAIL],
    ['mcp__relax_describe__web_search', 'web_search'],
    ['mcp__relax_describe__issues_mcp_linear', LINEAR],
    ['mcp__relax_describe__list_isues_mcp_linear', LINEAR],
  ])('%s -> %s', (name, expected) => {
    expect(suggestHeldTools(name, held)).toEqual([expected]);
  });

  test('prefers a held tool that starts with the remainder over a looser one', () => {
    expect(
      suggestHeldTools('mcp__relax_describe__list_issues', [
        'x_list_issues',
        'list_issues_mcp_linear',
      ]),
    ).toEqual(['list_issues_mcp_linear']);
  });

  test('suggests nothing when nothing is close', () => {
    expect(suggestHeldTools('mcp__relax_describe__send_fax_mcp_phone', held)).toEqual([]);
  });
});

describe('looksLikeMCPToolName', () => {
  test.each([
    ['mcp__relax_describe__web_search', true],
    ['search_gmail_messages_mcp_google-personal', true],
    ['web_search', false],
    ['read_file', false],
    ['tool_search', false],
    ['lc_transfer_to_agent_x', false],
  ])('%s -> %s', (name, expected) => {
    expect(looksLikeMCPToolName(name)).toBe(expected);
  });
});
