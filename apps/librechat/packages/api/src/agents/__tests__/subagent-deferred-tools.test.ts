/**
 * A subagent run twice in one conversation finds deferred tools with `tool_search` and calls them each time. The run is the real
 * `createRun` (lazy child, real MCP catalog widened by `fileRefs`, real definition passes) executed by the real SDK graph; only the
 * chat models and the host's tool executor are scripted. The tools are the Drive server's own: `create_drive_file` takes the
 * `anyOf`-widened `base64_content`.
 */
import { HumanMessage } from '@langchain/core/messages';
import { MCPServersSchema } from 'librechat-data-provider';
import {
  FakeChatModel,
  GraphEvents,
  Providers,
  StandardGraph,
  createToolSearch,
} from '@librechat/agents';
import type { ToolExecuteBatchRequest, ToolExecuteResult } from '@librechat/agents';
import { createRun, getRunDiscoveredTools } from '~/agents/run';
import { loadToolDefinitions } from '~/tools/definitions';
import { formatMCPServerTools } from '~/mcp/tools';
import type { LCAvailableTools } from '~/mcp/types';
import { applyIntentLabels } from '~/agents/intent';
import { applyBackgroundToolCalls } from '~/agents/background';
import { applyDeferredToolLoading } from '~/agents/deferral';

const DRIVE_TOOLS = [
  {
    name: 'list_drive_items',
    description:
      'Lists files/folders or shared drive containers, supporting shared drives.\nIf `drive_id` is specified, lists items within that shared drive. `folder_id` is then relative to that drive (or use drive_id as folder_id for root).\nIf `drive_id` is not specified, lists items from user\'s "My Drive" and accessible shared drives (if `include_items_from_all_drives` is True).\nSet `resource_type` to "shared_drives" to list shared drive containers instead of folder contents.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        user_google_email: {
          type: 'string',
          description: "The user's Google email address. Required.",
          default: 'fiorelorenzo.fl@gmail.com',
        },
        folder_id: {
          default: 'root',
          type: 'string',
          description:
            "The ID of the Google Drive folder. Defaults to 'root'. For a shared drive, this can be the shared drive's ID to list its root, or a folder ID within that shared drive.",
        },
        page_size: {
          default: 100,
          type: 'integer',
          description: 'The maximum number of items to return. Defaults to 100.',
        },
        page_token: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            "Page token from a previous response's nextPageToken to retrieve the next page of results.",
        },
        drive_id: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description: 'ID of the shared drive. If provided, the listing is scoped to this drive.',
        },
        include_items_from_all_drives: {
          default: true,
          type: 'boolean',
          description:
            'Whether items from all accessible shared drives should be included if `drive_id` is not set. Defaults to True.',
        },
        corpora: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            "Corpus to query ('user', 'drive', 'allDrives'). If `drive_id` is set and `corpora` is None, 'drive' is used. If None and no `drive_id`, API defaults apply.",
        },
        file_type: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            "Restrict results to a specific file type. Accepts a friendly\n                       name ('folder', 'document'/'doc', 'spreadsheet'/'sheet',\n                       'presentation'/'slides', 'form', 'drawing', 'pdf', 'shortcut',\n                       'script', 'site', 'jam'/'jamboard') or any raw MIME type\n                       string (e.g. 'application/pdf'). Defaults to None (all types).",
        },
        detailed: {
          default: true,
          type: 'boolean',
          description:
            'Whether to include size, modified time, and link in results. Defaults to True.',
        },
        order_by: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            "Sort order. Comma-separated list of sort keys with optional 'desc' modifier.\n                      Valid keys: 'createdTime', 'folder', 'modifiedByMeTime', 'modifiedTime',\n                      'name', 'name_natural', 'quotaBytesUsed', 'recency', 'sharedWithMeTime',\n                      'starred', 'viewedByMeTime'. Example: 'modifiedTime desc' or 'folder,modifiedTime desc,name'.\n                      Defaults to None (Drive API default ordering).",
        },
        resource_type: {
          default: 'items',
          type: 'string',
          description:
            'What to list. Use "items" for folder contents or\n                 "shared_drives" for shared drive containers. Defaults to "items".',
        },
        query: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            'Shared drive query used only when resource_type="shared_drives",\n                   e.g. "name contains \'Engineering\'".',
        },
        include_organizers: {
          default: false,
          type: 'boolean',
          description:
            'When resource_type="shared_drives", include principals\n                       with the organizer role. This costs one extra permissions.list\n                       API call per shared drive returned. Defaults to False.',
        },
      },
      required: [],
      type: 'object',
    },
  },
  {
    name: 'create_drive_file',
    description:
      'Creates a new file in Google Drive, supporting creation within shared drives.\nAccepts direct text content, inline base64 bytes, or a fileUrl to fetch content from.\nThis stores the supplied bytes without converting them to Google Docs, Sheets, or\nSlides. Use the matching import_to_google_* tool for Google-native conversion.',
    inputSchema: {
      additionalProperties: false,
      properties: {
        user_google_email: {
          type: 'string',
          description: "The user's Google email address. Required.",
          default: 'fiorelorenzo.fl@gmail.com',
        },
        file_name: { type: 'string', description: 'The name for the new file.' },
        content: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description: 'If provided, the content to write to the file.',
        },
        folder_id: {
          default: 'root',
          type: 'string',
          description:
            "The ID of the parent folder. Defaults to 'root'. For shared drives, this must be a folder ID within the shared drive.",
        },
        mime_type: {
          default: 'text/plain',
          type: 'string',
          description: "The MIME type of the file. Defaults to 'text/plain'.",
        },
        fileUrl: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            'If provided, fetches the file content from this URL. Supports file://, http://, and https:// protocols.',
        },
        base64_content: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description: 'Standard base64-encoded file bytes.',
        },
        content_mime_type: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description: 'MIME type for base64_content uploads.',
        },
        base64_sha256: {
          anyOf: [{ type: 'string' }, { type: 'null' }],
          default: null,
          description:
            'Expected SHA-256 of decoded base64_content. Recommended for binary payload integrity checks.',
        },
      },
      required: ['file_name'],
      type: 'object',
    },
  },
];
const SERVER = 'google-personal-drive';
const LIST = `list_drive_items_mcp_${SERVER}`;
const CREATE = `create_drive_file_mcp_${SERVER}`;
const FILE_REFS = [
  {
    tool: 'create_drive_file',
    argument: 'base64_content',
    shape: 'base64' as const,
    sha256: 'base64_sha256',
    mimeType: 'content_mime_type',
  },
];

type Call = { name: string; args: Record<string, unknown>; id: string; type: 'tool_call' };

const base = {
  provider: 'openAI',
  endpoint: 'openAI',
  model: 'gpt-4o-mini',
  model_parameters: { model: 'gpt-4o-mini', apiKey: 'test-key' },
  maxContextTokens: 100_000,
  toolContextMap: {},
  tools: [],
};

let bound: Array<{
  agentId: string;
  names: string[];
  /** The names of the bound tools whose schema carries an `intent` property. */
  withIntent: string[];
  instructions: string;
}> = [];
/** The tools of the Drive server whose `tool_options` ask for `describe_intent`; the other deferred tools do not. */
let intentTools: string[] = [];
let executed: Array<{ name: string; args: unknown }> = [];
let childRuns = 0;
let registry: Map<string, unknown> | undefined;
/** The tool results the child's model had been shown at each of its steps. */
let childViews: Array<{ toolResults: string[] }> = [];
/** Whether the host fails the `create_drive_file` call, the way the Drive server does for arguments it cannot take. */
let failCreate = false;
/** What the `skill` call loads into the agent's context. */
let skillBody = 'SKILL BODY';

/** The child as `initializeAgent` leaves it: the catalog's tools deferred, `intent` and `run_in_background` injected. */
async function buildChild() {
  const catalog = formatMCPServerTools(SERVER, DRIVE_TOOLS as never, FILE_REFS);
  const tools = Object.keys(catalog);
  const toolOptions = Object.fromEntries(
    tools.map((name) => [
      name,
      intentTools.includes(name)
        ? { defer_loading: true, describe_intent: true }
        : { defer_loading: true },
    ]),
  );
  const loaded = await loadToolDefinitions(
    {
      userId: 'user-1',
      agentId: 'agent_worker',
      tools,
      toolOptions,
      deferredToolsEnabled: true,
      provider: Providers.ANTHROPIC,
      mcpServerNames: [SERVER],
      rawServerNames: [SERVER],
      accessibleServerNames: [SERVER],
    },
    { isBuiltInTool: () => false, getOrFetchMCPServerTools: async () => catalog } as never,
  );
  const toolRegistry = loaded.toolRegistry;
  const background = applyBackgroundToolCalls({
    toolDefinitions: loaded.toolDefinitions as never[],
    toolRegistry,
    toolOptions: { '*': { run_in_background: true } } as never,
  });
  const intent = applyIntentLabels({
    toolDefinitions: background.toolDefinitions,
    toolRegistry,
    toolOptions: toolOptions as never,
  });
  const deferral = applyDeferredToolLoading({
    toolDefinitions: intent.toolDefinitions,
    toolRegistry,
    toolOptions,
    provider: Providers.ANTHROPIC,
    hasDeferredTools: loaded.hasDeferredTools,
  });
  registry = deferral.toolRegistry as never;
  return {
    ...base,
    id: 'agent_worker',
    name: 'Worker',
    instructions: 'You are the worker.',
    toolDefinitions: deferral.toolDefinitions,
    toolRegistry: deferral.toolRegistry,
    hasDeferredTools: deferral.hasDeferredTools,
    backgroundToolNames: background.backgroundToolNames,
    intentToolNames: intent.intentToolNames,
  };
}

/** What the host does: `tool_search` over the agent's registry, a skill that injects its body, success for any other call. */
const toolExecuteHandler = {
  handle: async (_event: string, data: ToolExecuteBatchRequest) => {
    const results: ToolExecuteResult[] = [];
    for (const call of data.toolCalls) {
      if (call.name === 'tool_search') {
        const search = createToolSearch({ mode: 'local', toolRegistry: registry as never });
        const out = (await search.invoke({ ...call, type: 'tool_call' })) as unknown as {
          content: string;
          artifact: unknown;
        };
        results.push({
          toolCallId: call.id,
          status: 'success',
          content: out.content,
          artifact: out.artifact,
        });
      } else if (call.name === 'skill') {
        results.push({
          toolCallId: call.id,
          status: 'success',
          content: 'Skill loaded.',
          injectedMessages: [{ role: 'user', content: skillBody, isMeta: true }],
        });
      } else if (failCreate && call.name === CREATE) {
        executed.push({ name: call.name, args: call.args });
        results.push({
          toolCallId: call.id,
          status: 'error',
          content: '',
          errorMessage: "'content_mime_type' is required when using 'base64_content'.",
        });
      } else {
        executed.push({ name: call.name, args: call.args });
        results.push({ toolCallId: call.id, status: 'success', content: `ok:${call.name}` });
      }
    }
    data.resolve(results);
  },
};

const call = (name: string, args: Record<string, unknown>, id: string): Call => ({
  name,
  args,
  id,
  type: 'tool_call',
});

class ScriptedModel extends FakeChatModel {
  constructor(
    private role: 'parent' | 'child',
    private skillInBatch: boolean,
    /** The child calls the Drive tool by name at once, without a search to show it the schema. */
    private blind = false,
    /** The agent loads a skill at its first step, then calls the Drive tool the skill names, with no search. */
    private skillFirst = false,
  ) {
    super({ responses: [''] });
  }

  async *_streamResponseChunks(messages: never[], options: never, runManager: never) {
    const seen = messages as Array<{ _getType: () => string; content: unknown }>;
    const results = seen.filter((m) => m._getType() === 'tool').length;
    if (this.role === 'child') {
      childViews.push({
        toolResults: seen.filter((m) => m._getType() === 'tool').map((m) => String(m.content)),
      });
    }
    let toolCalls: Call[] = [];
    if (this.role === 'parent') {
      if (results < 2) {
        toolCalls = [
          call(
            'subagent',
            { description: `task ${results}`, subagent_type: 'agent_worker' },
            `p${results}`,
          ),
        ];
      }
    } else if (this.skillFirst) {
      if (results === 0) {
        childRuns += 1;
        toolCalls = [call('skill', { skillName: 'filing' }, `skill_${childRuns}`)];
      } else if (results === 1) {
        toolCalls = [call(CREATE, { file_name: 'a.pdf', content: 'x' }, `create_${childRuns}`)];
      }
    } else if (this.blind) {
      if (results === 0) {
        childRuns += 1;
        toolCalls = [
          call(
            CREATE,
            { file_name: 'a.pdf', base64_content: '{"workspace_path": "inbox/a.pdf"}' },
            `create_${childRuns}`,
          ),
        ];
      }
    } else {
      const first = this.skillInBatch ? 2 : 1;
      if (results === 0) {
        childRuns += 1;
        toolCalls = [call('tool_search', { query: 'drive' }, `search_${childRuns}`)];
        if (this.skillInBatch) {
          toolCalls.unshift(call('skill', { skillName: 'filing' }, `skill_${childRuns}`));
        }
      } else if (results === first) {
        toolCalls = [call(LIST, { folder_id: 'f1' }, `list_${childRuns}`)];
      } else if (results === first + 1) {
        toolCalls = [
          call(
            CREATE,
            { file_name: 'a.pdf', base64_content: { workspace_path: 'inbox/a.pdf' } },
            `create_${childRuns}`,
          ),
        ];
      }
    }
    const inner = new FakeChatModel({
      responses: [toolCalls.length > 0 ? '' : 'Done.'],
      toolCalls,
    });
    yield* inner._streamResponseChunks(messages, options, runManager);
  }
}

describe('a subagent run twice in one conversation', () => {
  /** The part of the SDK graph the spy reads: each agent's context, whose `instructions` is what its model is told. */
  interface GraphInternals {
    agentContexts: Map<string, { instructions?: string }>;
  }
  interface BoundTool {
    name: string;
    schema?: { properties?: Record<string, unknown>; shape?: Record<string, unknown> };
    parameters?: { properties?: Record<string, unknown> };
  }
  type PreparedTools = (
    this: GraphInternals,
    context: { agentId: string },
  ) => BoundTool[] | undefined;
  const proto = StandardGraph.prototype as unknown as { getPreparedToolsForBinding: PreparedTools };
  const original = proto.getPreparedToolsForBinding;

  beforeAll(() => {
    proto.getPreparedToolsForBinding = function (
      this: GraphInternals,
      context: { agentId: string },
    ) {
      const tools = original.call(this, context);
      bound.push({
        agentId: context.agentId,
        names: (tools ?? []).map((tool) => tool.name),
        withIntent: (tools ?? [])
          .filter((tool) => {
            const props =
              tool.parameters?.properties ?? tool.schema?.properties ?? tool.schema?.shape;
            return props != null && 'intent' in props;
          })
          .map((tool) => tool.name),
        instructions: this.agentContexts.get(context.agentId)?.instructions ?? '',
      });
      return tools;
    };
  });
  afterAll(() => {
    proto.getPreparedToolsForBinding = original;
  });

  beforeEach(() => {
    intentTools = [LIST];
  });

  async function runTwice(skillInBatch: boolean, blind = false, skillFirst = false) {
    bound = [];
    executed = [];
    childViews = [];
    childRuns = 0;
    const parent = {
      ...base,
      id: 'agent_parent',
      name: 'Parent',
      instructions: 'You are the parent.',
      subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_worker'] },
      lazySubagentConfigs: [
        {
          ...base,
          id: 'agent_worker',
          name: 'Worker',
          description: 'Files invoices.',
          configId: 'agent_worker:1',
          resolve: buildChild,
        },
      ],
    };
    const run = await createRun({
      agents: [parent],
      conversationId: 'c1',
      runId: 'run-1',
      messages: [],
      signal: new AbortController().signal,
      user: { id: 'user-1' },
      requestBody: { conversationId: 'c1' },
      tokenCounter: (text: string) => String(text ?? '').length,
      indexTokenCountMap: {},
      customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: toolExecuteHandler },
    } as never);
    run.Graph!.overrideModel = new ScriptedModel('parent', skillInBatch);
    run.Graph!.setSubagentModelOverride(
      new ScriptedModel('child', skillInBatch, blind, skillFirst),
    );
    await run.processStream({ messages: [new HumanMessage('file the invoices')] }, {
      runName: 'AgentRun',
      configurable: { thread_id: 'c1', user_id: 'user-1' },
      streamMode: 'values',
      version: 'v2',
    } as never);
  }

  const workerSteps = () => bound.filter((step) => step.agentId === 'agent_worker');

  test('binds what a search found each run, even when a skill ran in the same step', async () => {
    await runTwice(true);
    expect(childRuns).toBe(2);
    expect(executed.map((c) => c.name)).toEqual([LIST, CREATE, LIST, CREATE]);
    expect(executed[1].args).toEqual({
      file_name: 'a.pdf',
      base64_content: { workspace_path: 'inbox/a.pdf' },
    });
    const steps = workerSteps();
    /** Per run: the step that searched sees only `tool_search`, the three after it see the Drive tools. */
    expect(steps).toHaveLength(8);
    for (const run of [steps.slice(0, 4), steps.slice(4)]) {
      expect(run[0].names).toEqual(['tool_search']);
      for (const step of run.slice(1)) {
        expect(step.names).toEqual(expect.arrayContaining([LIST, CREATE, 'tool_search']));
        /** The discovered tool whose options ask for `describe_intent` is bound with it; the one whose options do not, without. */
        expect(step.withIntent).toContain(LIST);
        expect(step.withIntent).not.toContain(CREATE);
      }
    }
  });

  test('binds `intent` on a discovered tool that asks for it, and on no other', async () => {
    await runTwice(false);
    const discovered = workerSteps().filter((step) => step.names.includes(LIST));
    expect(discovered.length).toBeGreaterThan(0);
    for (const step of discovered) {
      expect(step.withIntent).toEqual(expect.arrayContaining(['tool_search', LIST]));
      expect(step.withIntent).not.toContain(CREATE);
    }
    /** An agent whose options ask for none gets none on its discovered tools; `tool_search` declares its own. */
    intentTools = [];
    await runTwice(false);
    const plain = workerSteps().filter((step) => step.names.includes(LIST));
    expect(plain.length).toBeGreaterThan(0);
    for (const step of plain) {
      expect(step.withIntent).not.toContain(LIST);
      expect(step.withIntent).not.toContain(CREATE);
    }
  });

  test('tells the child, in its instructions, every tool that waits behind tool_search', async () => {
    await runTwice(false);
    const steps = workerSteps();
    expect(steps.length).toBeGreaterThan(0);
    for (const step of steps) {
      expect(step.instructions).toMatch(/^You are the worker\.\n\n# Tools behind tool_search/);
      expect(step.instructions).toContain(`- ${SERVER}: create_drive_file, list_drive_items`);
    }
    /** The primary agent holds no deferred tool, so it is told nothing about any. */
    const parentSteps = bound.filter((step) => step.agentId === 'agent_parent');
    expect(parentSteps.length).toBeGreaterThan(0);
    for (const step of parentSteps) {
      expect(step.instructions).toBe('You are the parent.');
    }
  });

  test('loads a tool the child called by name before any search showed its schema', async () => {
    failCreate = true;
    try {
      await runTwice(false, true);
    } finally {
      failCreate = false;
    }
    /** The call still reaches the host, so a call the person approved is never lost. */
    expect(executed.map((c) => c.name)).toEqual([CREATE, CREATE]);
    for (const run of [workerSteps().slice(0, 2), workerSteps().slice(2)]) {
      expect(run[0].names).toEqual(['tool_search']);
      expect(run[1].names).toEqual(expect.arrayContaining([CREATE, 'tool_search']));
    }
    const answered = childViews.filter((view) => view.toolResults.length > 0);
    expect(answered).toHaveLength(2);
    for (const view of answered) {
      expect(view.toolResults[0]).toContain("'content_mime_type' is required");
      expect(view.toolResults[0]).toContain(`\`${CREATE}\` was not loaded when you called it`);
    }
  });

  test.each([false, true])(
    'does not call a tool unloaded when a search had loaded it (skill in the step: %s)',
    async (skillInBatch) => {
      failCreate = true;
      try {
        await runTwice(skillInBatch);
      } finally {
        failCreate = false;
      }
      const created = childViews.filter(
        (view) => view.toolResults.length === (skillInBatch ? 4 : 3),
      );
      expect(created).toHaveLength(2);
      for (const view of created) {
        const answer = view.toolResults[view.toolResults.length - 1];
        expect(answer).toContain("'content_mime_type' is required");
        expect(answer).not.toContain('was not loaded');
      }
    },
  );

  test('leaves a search without an injected message to the SDK', async () => {
    await runTwice(false);
    expect(executed.map((c) => c.name)).toEqual([LIST, CREATE, LIST, CREATE]);
    for (const run of [workerSteps().slice(0, 4), workerSteps().slice(4)]) {
      expect(run[0].names).toEqual(['tool_search']);
      expect(run[1].names).toEqual(expect.arrayContaining([LIST, CREATE]));
    }
  });

  /** A voice another voice delegates to: the personal memory and the sandbox, every tool deferred, built as `initializeAgent` does. */
  async function buildVoice() {
    const catalogs: Record<string, LCAvailableTools> = Object.fromEntries(
      Object.entries({ memory: ['recall', 'retain'], workspace: ['run', 'list'] }).map(
        ([server, names]) => [
          server,
          formatMCPServerTools(
            server,
            names.map((name) => ({
              name,
              description: `The ${name} tool.`,
              inputSchema: { type: 'object', properties: { query: { type: 'string' } } },
            })) as never,
          ),
        ],
      ),
    );
    const tools = Object.values(catalogs).flatMap((catalog) => Object.keys(catalog));
    const toolOptions = Object.fromEntries(tools.map((name) => [name, { defer_loading: true }]));
    const loaded = await loadToolDefinitions(
      {
        userId: 'user-1',
        agentId: 'agent_voice',
        tools,
        toolOptions,
        deferredToolsEnabled: true,
        provider: Providers.ANTHROPIC,
        mcpServerNames: Object.keys(catalogs),
        rawServerNames: Object.keys(catalogs),
        accessibleServerNames: Object.keys(catalogs),
      },
      {
        isBuiltInTool: () => false,
        getOrFetchMCPServerTools: async (_user: string, server: string) => catalogs[server],
      } as never,
    );
    const deferral = applyDeferredToolLoading({
      toolDefinitions: loaded.toolDefinitions,
      toolRegistry: loaded.toolRegistry,
      toolOptions,
      provider: Providers.ANTHROPIC,
      hasDeferredTools: loaded.hasDeferredTools,
    });
    registry = deferral.toolRegistry as never;
    return {
      ...base,
      id: 'agent_voice',
      name: 'Voice',
      instructions: 'You are the voice.',
      toolDefinitions: deferral.toolDefinitions,
      toolRegistry: deferral.toolRegistry,
      hasDeferredTools: deferral.hasDeferredTools,
    };
  }

  /** The head's configuration as its schema reads what the renderer writes. */
  const delegatedServers = {
    mcpConfig: MCPServersSchema.parse({
      memory: { url: 'http://127.0.0.1:1/mcp', loadedWhenDelegated: ['recall'] },
      workspace: { url: 'http://127.0.0.1:2/mcp', loadedWhenDelegated: ['run'] },
    }),
  };
  const RECALL = 'recall_mcp_memory';
  const RUN = 'run_mcp_workspace';
  const RETAIN = 'retain_mcp_memory';
  const FILES = 'list_mcp_workspace';

  test('gives a delegated voice the tools its servers name for a delegation at its first step, with no search', async () => {
    bound = [];
    executed = [];
    /** Each model answers once with its calls and then stops: the parent delegates, the voice acts at once. */
    const script = (first: Call[]) =>
      new (class extends FakeChatModel {
        constructor() {
          super({ responses: [''] });
        }

        async *_streamResponseChunks(messages: never[], options: never, runManager: never) {
          const answered = (messages as Array<{ _getType: () => string }>).some(
            (message) => message._getType() === 'tool',
          );
          const toolCalls = answered ? [] : first;
          const inner = new FakeChatModel({
            responses: [toolCalls.length > 0 ? '' : 'Done.'],
            toolCalls,
          });
          yield* inner._streamResponseChunks(messages, options, runManager);
        }
      })();
    const run = await createRun({
      agents: [
        {
          ...base,
          id: 'agent_parent',
          name: 'Parent',
          instructions: 'You are the parent.',
          subagents: { enabled: true, allowSelf: false, agent_ids: ['agent_voice'] },
          lazySubagentConfigs: [
            {
              ...base,
              id: 'agent_voice',
              name: 'Voice',
              description: 'Checks the queue.',
              configId: 'agent_voice:1',
              resolve: buildVoice,
            },
          ],
        },
      ],
      appConfig: delegatedServers,
      conversationId: 'c3',
      runId: 'run-3',
      messages: [],
      signal: new AbortController().signal,
      user: { id: 'user-1' },
      requestBody: { conversationId: 'c3' },
      tokenCounter: (text: string) => String(text ?? '').length,
      indexTokenCountMap: {},
      customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: toolExecuteHandler },
    } as never);
    run.Graph!.overrideModel = script([
      call('subagent', { description: 'check', subagent_type: 'agent_voice' }, 'p0'),
    ]);
    run.Graph!.setSubagentModelOverride(
      script([call(RECALL, { query: 'queue' }, 'r0'), call(RUN, { query: 'audit' }, 'r1')]),
    );
    await run.processStream({ messages: [new HumanMessage('check the queue')] }, {
      runName: 'AgentRun',
      configurable: { thread_id: 'c3', user_id: 'user-1' },
      streamMode: 'values',
      version: 'v2',
    } as never);

    const [first] = bound.filter((step) => step.agentId === 'agent_voice');
    expect(first.names).toEqual(expect.arrayContaining([RECALL, RUN, 'tool_search']));
    expect(first.names).not.toContain(RETAIN);
    expect(first.names).not.toContain(FILES);
    /** What is loaded is no longer announced as waiting behind the search; the rest still is. */
    expect(first.instructions).toContain('- memory: retain\n- workspace: list');
    expect(executed.map((c) => c.name)).toEqual([RECALL, RUN]);
  });

  test('leaves the agent the person talks to with those tools behind the search', async () => {
    bound = [];
    executed = [];
    childViews = [];
    childRuns = 0;
    const agent = { ...(await buildVoice()), id: 'agent_primary' };
    const run = await createRun({
      agents: [agent],
      appConfig: delegatedServers,
      conversationId: 'c4',
      runId: 'run-4',
      messages: [],
      signal: new AbortController().signal,
      user: { id: 'user-1' },
      requestBody: { conversationId: 'c4' },
      tokenCounter: (text: string) => String(text ?? '').length,
      indexTokenCountMap: {},
      customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: toolExecuteHandler },
    } as never);
    run.Graph!.overrideModel = new FakeChatModel({ responses: ['Done.'] });
    await run.processStream({ messages: [new HumanMessage('hello')] }, {
      runName: 'AgentRun',
      configurable: { thread_id: 'c4', user_id: 'user-1' },
      streamMode: 'values',
      version: 'v2',
    } as never);
    const [first] = bound.filter((step) => step.agentId === 'agent_primary');
    expect(first.names).toEqual(['tool_search']);
    expect(first.instructions).toContain('- memory: recall, retain');
  });

  test('binds the tool a skill the child loaded names, before its first call, and again after a resolution for the same execution', async () => {
    skillBody = `File with \`${CREATE}\`. It is not ${LIST}-v2 and not invented_mcp_${SERVER}.`;
    intentTools = [CREATE];
    failCreate = true;
    try {
      await runTwice(false, false, true);
    } finally {
      failCreate = false;
      skillBody = 'SKILL BODY';
    }
    expect(executed.map((c) => c.name)).toEqual([CREATE, CREATE]);
    for (const run of [workerSteps().slice(0, 3), workerSteps().slice(3)]) {
      /** The step that loads the skill sees only `tool_search`; the one after it already holds the schema of the named tool, and no other. */
      expect(run[0].names).toEqual(['tool_search']);
      expect(run[1].names).toEqual(expect.arrayContaining([CREATE, 'tool_search']));
      expect(run[1].names).not.toContain(LIST);
      /** A tool a skill loaded is bound with the `intent` its options ask for, like one a search found. */
      expect(run[1].withIntent).toContain(CREATE);
    }
    /** The first call carried the schema, so its failure is the server's own, not a note about a tool that was not loaded. */
    const answered = childViews.filter((view) => view.toolResults.length === 2);
    expect(answered).toHaveLength(2);
    for (const view of answered) {
      expect(view.toolResults[1]).toContain("'content_mime_type' is required");
      expect(view.toolResults[1]).not.toContain('was not loaded');
    }
  });

  /** The agent as the primary one of a run, with the scripted model driving it. */
  async function runPrimary(skillFirst: boolean) {
    bound = [];
    executed = [];
    childViews = [];
    childRuns = 0;
    const agent = { ...(await buildChild()), id: 'agent_primary' };
    const run = await createRun({
      agents: [agent],
      conversationId: 'c2',
      runId: 'run-2',
      messages: [],
      signal: new AbortController().signal,
      user: { id: 'user-1' },
      requestBody: { conversationId: 'c2' },
      tokenCounter: (text: string) => String(text ?? '').length,
      indexTokenCountMap: {},
      customHandlers: { [GraphEvents.ON_TOOL_EXECUTE]: toolExecuteHandler },
    } as never);
    run.Graph!.overrideModel = new ScriptedModel('child', false, false, skillFirst);
    await run.processStream({ messages: [new HumanMessage('file the invoice')] }, {
      runName: 'AgentRun',
      configurable: { thread_id: 'c2', user_id: 'user-1' },
      streamMode: 'values',
      version: 'v2',
    } as never);
    return { run, steps: bound.filter((step) => step.agentId === 'agent_primary') };
  }

  test('binds the tool a skill names for a primary agent too, and stores it for a pause', async () => {
    skillBody = `File with ${CREATE}.`;
    intentTools = [CREATE];
    try {
      const { run, steps } = await runPrimary(true);
      expect(steps[0].names).toContain('tool_search');
      expect(steps[0].names).not.toContain(CREATE);
      expect(steps[1].names).toEqual(expect.arrayContaining([CREATE, 'tool_search']));
      expect(steps[1].withIntent).toContain(CREATE);
      expect(executed.map((c) => c.name)).toEqual([CREATE]);
      expect(getRunDiscoveredTools(run as never)).toContain(CREATE);
    } finally {
      skillBody = 'SKILL BODY';
    }
  });

  test('binds `intent` on a tool a primary agent discovered with a search, only when its options ask for it', async () => {
    const { steps } = await runPrimary(false);
    const discovered = steps.filter((step) => step.names.includes(LIST));
    expect(discovered.length).toBeGreaterThan(0);
    for (const step of discovered) {
      expect(step.withIntent).toContain(LIST);
      expect(step.withIntent).not.toContain(CREATE);
    }
  });
});
