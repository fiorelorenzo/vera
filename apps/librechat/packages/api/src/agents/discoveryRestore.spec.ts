import type {
  ToolExecuteBatchRequest,
  ToolExecuteResult,
  LCToolRegistry,
  EventHandler,
  AgentInputs,
  LCTool,
} from '@librechat/agents';
import { HumanMessage } from '@librechat/agents/langchain/messages';
import {
  createDiscoveryRestore,
  toolsNamedByLoadedSkills,
  MAX_SKILL_LOADED_TOOLS,
} from './discoveryRestore';
import type { SubagentTools } from './discoveryRestore';

const CREATE = 'create_drive_file_mcp_drive';
const LIST = 'list_drive_items_mcp_drive';

const entry = (name: string, extra: Partial<LCTool> = {}): [string, LCTool] => [
  name,
  { name, defer_loading: true, ...extra },
];

/** An agent holding two deferred tools and one that is bound from the start. */
function setup(extra: { registry?: LCToolRegistry } = {}) {
  const toolRegistry: LCToolRegistry =
    extra.registry ??
    new Map([entry(CREATE), entry(LIST), ['click_mcp_browser', { name: 'click_mcp_browser' }]]);
  const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
  const seen: ToolExecuteBatchRequest[] = [];
  /** The host: runs every call, failing the ones named in `fails`. */
  const host = (fails: string[]): EventHandler => ({
    handle: (_event, data) => {
      const batch = data as unknown as ToolExecuteBatchRequest;
      seen.push(batch);
      batch.resolve(
        batch.toolCalls.map(
          (call): ToolExecuteResult =>
            fails.includes(call.id)
              ? { toolCallId: call.id, status: 'error', content: '', errorMessage: 'bad input' }
              : { toolCallId: call.id, status: 'success', content: 'ok' },
        ),
      );
    },
  });
  return { toolRegistry, inputs, seen, host };
}

function batch(
  calls: Array<{ id: string; name: string }>,
  callable: string[] | undefined,
): { request: ToolExecuteBatchRequest; resolved: ToolExecuteResult[][] } {
  const resolved: ToolExecuteResult[][] = [];
  const request = {
    agentId: 'agent_voice',
    toolCalls: calls.map((call) => ({ ...call, args: {} })),
    ...(callable == null
      ? {}
      : {
          callerCapabilityProjection: {
            version: 1,
            directToolNames: callable,
            codeExecutionToolNames: [],
            directOnlyToolNames: callable,
            codeExecutionOnlyToolNames: [],
          },
        }),
    resolve: (results: ToolExecuteResult[]) => resolved.push(results),
    reject: () => undefined,
  } as unknown as ToolExecuteBatchRequest;
  return { request, resolved };
}

const run = (handler: EventHandler, request: ToolExecuteBatchRequest) =>
  handler.handle('on_tool_execute', request as never);

describe('a deferred tool called before its schema was shown', () => {
  it('runs, is loaded for the agent next step, and a failed call says it was not loaded', () => {
    const { toolRegistry, inputs, seen, host } = setup();
    const wrapped = createDiscoveryRestore([inputs]).wrap(host(['c1']));
    const { request, resolved } = batch(
      [
        { id: 'c1', name: CREATE },
        { id: 'c2', name: 'click_mcp_browser' },
      ],
      ['click_mcp_browser'],
    );
    run(wrapped, request);

    expect(seen[0].toolCalls.map((call) => call.name)).toEqual([CREATE, 'click_mcp_browser']);
    expect(toolRegistry.get(CREATE)?.defer_loading).toBe(false);
    expect(toolRegistry.get(LIST)?.defer_loading).toBe(true);
    const [failed, fine] = resolved[0];
    expect(failed.errorMessage).toMatch(/^bad input\n`create_drive_file_mcp_drive` was not loaded/);
    expect(fine).toEqual({ toolCallId: 'c2', status: 'success', content: 'ok' });
  });

  it('leaves a successful call as the host answered it', () => {
    const { toolRegistry, inputs, host } = setup();
    const wrapped = createDiscoveryRestore([inputs]).wrap(host([]));
    const { request, resolved } = batch([{ id: 'c1', name: CREATE }], []);
    run(wrapped, request);

    expect(toolRegistry.get(CREATE)?.defer_loading).toBe(false);
    expect(resolved[0]).toEqual([{ toolCallId: 'c1', status: 'success', content: 'ok' }]);
  });

  it('leaves alone a tool the SDK already holds as callable', () => {
    const { toolRegistry, inputs, seen, host } = setup();
    const wrapped = createDiscoveryRestore([inputs]).wrap(host(['c1']));
    const { request, resolved } = batch([{ id: 'c1', name: CREATE }], [CREATE]);
    run(wrapped, request);

    expect(seen[0]).toBe(request);
    expect(toolRegistry.get(CREATE)?.defer_loading).toBe(true);
    expect(resolved[0][0].errorMessage).toBe('bad input');
  });

  it('does nothing when the SDK sent no view of what it holds as callable', () => {
    const { toolRegistry, inputs, seen, host } = setup();
    const wrapped = createDiscoveryRestore([inputs]).wrap(host(['c1']));
    const { request } = batch([{ id: 'c1', name: CREATE }], undefined);
    run(wrapped, request);

    expect(seen[0]).toBe(request);
    expect(toolRegistry.get(CREATE)?.defer_loading).toBe(true);
  });

  it('does not load a tool only code can call, or a name the agent does not hold', () => {
    const programmatic = 'fetch_rows_mcp_db';
    const { toolRegistry, inputs, seen, host } = setup({
      registry: new Map([entry(programmatic, { allowed_callers: ['code_execution'] })]),
    });
    const wrapped = createDiscoveryRestore([inputs]).wrap(host([]));
    const { request } = batch(
      [
        { id: 'c1', name: programmatic },
        { id: 'c2', name: 'invented_mcp_drive' },
      ],
      [],
    );
    run(wrapped, request);

    expect(seen[0]).toBe(request);
    expect(toolRegistry.get(programmatic)?.defer_loading).toBe(true);
  });
});

describe('a deferred tool a loaded skill names', () => {
  const WRITE = 'write_mcp_workspace';
  const RUN = 'run_mcp_workspace';

  /** The host: a `skill` call answers with `body` as its injected message, or fails. */
  const skillHost = (body: string, status: 'success' | 'error' = 'success'): EventHandler => ({
    handle: (_event, data) => {
      const batch = data as unknown as ToolExecuteBatchRequest;
      batch.resolve(
        batch.toolCalls.map(
          (call): ToolExecuteResult =>
            status === 'error'
              ? { toolCallId: call.id, status, content: '', errorMessage: 'not found' }
              : {
                  toolCallId: call.id,
                  status,
                  content: 'Skill loaded.',
                  injectedMessages: [
                    { role: 'user', content: body, isMeta: true, source: 'skill' },
                  ],
                },
        ),
      );
    },
  });

  const registryOf = (...names: string[]): LCToolRegistry =>
    new Map([
      ...names.map((name) => entry(name)),
      ['click_mcp_browser', { name: 'click_mcp_browser' }],
    ]);

  const loadSkill = (handler: EventHandler, extra: Record<string, unknown> = {}) => {
    const { request } = batch([{ id: 's1', name: 'skill' }], undefined);
    handler.handle('on_tool_execute', { ...request, ...extra } as never);
  };

  it('loads the deferred tools the body names by their exact key, for a primary agent', () => {
    const toolRegistry = registryOf(RUN, WRITE, CREATE);
    const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
    const restore = createDiscoveryRestore([inputs]);
    loadSkill(restore.wrap(skillHost(`Run every job with \`${RUN}\`, then save with ${WRITE}.`)));

    expect(toolRegistry.get(RUN)?.defer_loading).toBe(false);
    expect(toolRegistry.get(WRITE)?.defer_loading).toBe(false);
    expect(toolRegistry.get(CREATE)?.defer_loading).toBe(true);
    expect(restore.loadedByTopLevelSkills().sort()).toEqual([RUN, WRITE]);
  });

  it('names what it loaded in the answer of the skill call, once, and says nothing when nothing was loaded', () => {
    const toolRegistry = registryOf(RUN, WRITE);
    const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
    const wrapped = createDiscoveryRestore([inputs]).wrap(skillHost(`${WRITE} then \`run\``));
    const answer = () => {
      const { request, resolved } = batch([{ id: 's1', name: 'skill' }], undefined);
      run(wrapped, request);
      return resolved[0][0].content;
    };

    expect(answer()).toBe(`Skill loaded.\nLoaded with it, call them directly: ${WRITE}, ${RUN}.`);
    expect(answer()).toBe('Skill loaded.');
  });

  it('ignores a name the agent does not hold, an eager tool, a key inside a longer word and a prefix of a key', () => {
    const toolRegistry = registryOf(RUN);
    const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
    const restore = createDiscoveryRestore([inputs]);
    loadSkill(
      restore.wrap(
        skillHost(
          [
            'click_mcp_browser and invented_mcp_workspace and run_mcp',
            `x${RUN} ${RUN}_v2 ${RUN}-old`,
          ].join('\n'),
        ),
      ),
    );

    expect(toolRegistry.get(RUN)?.defer_loading).toBe(true);
    expect(toolRegistry.get('click_mcp_browser')).toEqual({ name: 'click_mcp_browser' });
    expect(restore.loadedByTopLevelSkills()).toEqual([]);
  });

  it('loads a tool a code span names without its server, when only one tool has that name', () => {
    const search = 'search_files_mcp_drive';
    const toolRegistry = registryOf(RUN, search, 'read_mcp_workspace', 'read_mcp_drive', CREATE);
    /** Eager already, so a `create_drive_file` in a skill may well mean this one. */
    toolRegistry.set('create_drive_file_mcp_other', { name: 'create_drive_file_mcp_other' });
    const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
    loadSkill(
      createDiscoveryRestore([inputs]).wrap(
        skillHost(
          'Then `search_files`, `read` the sheet, `create_drive_file` and write the run down.',
        ),
      ),
    );

    expect(toolRegistry.get(search)?.defer_loading).toBe(false);
    /** Two tools are called `read`, and `run` in a sentence is a word. */
    expect(toolRegistry.get('read_mcp_workspace')?.defer_loading).toBe(true);
    expect(toolRegistry.get('read_mcp_drive')?.defer_loading).toBe(true);
    expect(toolRegistry.get(RUN)?.defer_loading).toBe(true);
    expect(toolRegistry.get(CREATE)?.defer_loading).toBe(true);
  });

  it('recovers from the history what a loaded skill named by its short name', () => {
    const search = 'search_files_mcp_drive';
    const loaded = (content: string, marks: Record<string, unknown> = {}) =>
      new HumanMessage({
        content,
        additional_kwargs: { source: 'skill', isMeta: true, ...marks },
      });
    const history = [
      loaded('Look with `search_files`.'),
      /** A skill the person picked loaded no tool when it ran, and their own words are not a skill. */
      loaded(`Then \`${WRITE}\`.`, { trigger: 'manual' }),
      new HumanMessage(`use ${RUN}`),
    ];

    expect(toolsNamedByLoadedSkills(history, registryOf(RUN, WRITE, search))).toEqual([search]);
  });

  it('does not load a tool only code can call, or anything for a failed skill', () => {
    const programmatic = 'fetch_rows_mcp_db';
    const toolRegistry: LCToolRegistry = new Map([
      entry(programmatic, { allowed_callers: ['code_execution'] }),
      entry(RUN),
    ]);
    const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
    loadSkill(createDiscoveryRestore([inputs]).wrap(skillHost(`${programmatic} ${RUN}`)));
    expect(toolRegistry.get(programmatic)?.defer_loading).toBe(true);
    expect(toolRegistry.get(RUN)?.defer_loading).toBe(false);

    const failing: LCToolRegistry = registryOf(RUN);
    loadSkill(
      createDiscoveryRestore([
        { agentId: 'agent_voice', toolRegistry: failing } as unknown as AgentInputs,
      ]).wrap(skillHost(RUN, 'error')),
    );
    expect(failing.get(RUN)?.defer_loading).toBe(true);
  });

  it('loads no more than the cap from one skill, in the order the body names them', () => {
    const names = Array.from(
      { length: MAX_SKILL_LOADED_TOOLS + 5 },
      (_, i) => `tool_${i}_mcp_wide`,
    );
    const toolRegistry = registryOf(...names);
    const inputs = { agentId: 'agent_voice', toolRegistry } as unknown as AgentInputs;
    loadSkill(createDiscoveryRestore([inputs]).wrap(skillHost([...names].reverse().join(' '))));

    const loaded = names.filter((name) => toolRegistry.get(name)?.defer_loading === false);
    expect(loaded).toEqual(names.slice(5));
    expect(loaded).toHaveLength(MAX_SKILL_LOADED_TOOLS);
  });

  describe('for a subagent', () => {
    /** A parent whose lazily resolved child `agent_child` gets a fresh registry of deferred tools at each resolution. */
    function lazyChild(loadedBefore?: SubagentTools) {
      const registries: LCToolRegistry[] = [];
      const parent = {
        agentId: 'agent_parent',
        toolRegistry: new Map(),
        subagentConfigs: [
          {
            resolveAgentInputs: async () => {
              const toolRegistry = registryOf(RUN, WRITE);
              registries.push(toolRegistry);
              return { agentId: 'agent_child', toolRegistry } as unknown as AgentInputs;
            },
          },
        ],
      } as unknown as AgentInputs;
      const restore = createDiscoveryRestore([parent], loadedBefore);
      const resolve = (executionId: string) =>
        (
          parent.subagentConfigs![0] as unknown as {
            resolveAgentInputs: (context: { executionId: string }) => Promise<AgentInputs>;
          }
        ).resolveAgentInputs({ executionId });
      const inside = (executionId: string) => ({
        agentId: 'agent_child',
        executionContext: {
          ancestry: [{ subagentRunId: executionId, subagentAgentId: 'agent_child' }],
        },
      });
      return { registries, restore, resolve, inside };
    }

    it('loads them in the child own registry and leaves the parent alone', async () => {
      const { registries, restore, resolve, inside } = lazyChild();
      await resolve('exec_a');
      loadSkill(restore.wrap(skillHost(`${RUN} ${WRITE}`)), inside('exec_a'));

      expect(registries[0].get(RUN)?.defer_loading).toBe(false);
      expect(registries[0].get(WRITE)?.defer_loading).toBe(false);
      expect(restore.loadedByTopLevelSkills()).toEqual([]);
    });

    it('loads them again when the same execution is resolved after an approval pause, and no other', async () => {
      const first = lazyChild();
      await first.resolve('exec_pause');
      loadSkill(first.restore.wrap(skillHost(RUN)), first.inside('exec_pause'));

      /** The resume builds the run again from what the pause stored: a new restore, a new child registry, the same execution id. */
      const resumed = lazyChild(first.restore.loadedBySubagents());
      await resumed.resolve('exec_pause');
      await resumed.resolve('exec_other');
      expect(resumed.registries[0].get(RUN)?.defer_loading).toBe(false);
      expect(resumed.registries[0].get(WRITE)?.defer_loading).toBe(true);
      expect(resumed.registries[1].get(RUN)?.defer_loading).toBe(true);
    });
  });
});

describe('what a subagent loaded, across an approval pause', () => {
  const ancestry = { ancestry: [{ subagentRunId: 'run-child-1', subagentAgentId: 'agent_voice' }] };
  const lazyParent = (registry: LCToolRegistry) => {
    const config = {
      type: 'voice',
      resolveAgentInputs: async () =>
        ({ agentId: 'agent_voice', toolRegistry: registry }) as unknown as AgentInputs,
    };
    return {
      inputs: {
        agentId: 'agent_parent',
        subagentConfigs: [config],
      } as unknown as AgentInputs,
      config,
    };
  };
  const resolve = (config: ReturnType<typeof lazyParent>['config']) =>
    (
      config.resolveAgentInputs as unknown as (context: { executionId: string }) => Promise<unknown>
    )({ executionId: 'run-child-1' });

  it('is loaded again in the child the resumed run builds, and nothing else is', async () => {
    const first = setup();
    const before = lazyParent(first.toolRegistry);
    const restore = createDiscoveryRestore([before.inputs]);
    await resolve(before.config);
    const search: EventHandler = {
      handle: (_event, data) => {
        const request = data as unknown as ToolExecuteBatchRequest;
        request.resolve([
          {
            toolCallId: 's1',
            status: 'success',
            content: 'found',
            artifact: { tool_references: [{ tool_name: CREATE }] },
          },
        ]);
      },
    };
    const { request } = batch([{ id: 's1', name: 'tool_search' }], []);
    await run(restore.wrap(search), { ...request, executionContext: ancestry } as never);

    /** The pause stores it as JSON, and the resumed run is built from scratch. */
    const stored = JSON.parse(JSON.stringify(restore.loadedBySubagents()));
    const second = setup();
    const after = lazyParent(second.toolRegistry);
    createDiscoveryRestore([after.inputs], stored);
    await resolve(after.config);

    expect(second.toolRegistry.get(CREATE)?.defer_loading).toBe(false);
    expect(second.toolRegistry.get(LIST)?.defer_loading).toBe(true);
  });
});
