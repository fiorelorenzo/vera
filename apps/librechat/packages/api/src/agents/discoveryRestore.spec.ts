import type {
  ToolExecuteBatchRequest,
  ToolExecuteResult,
  LCToolRegistry,
  EventHandler,
  AgentInputs,
  LCTool,
} from '@librechat/agents';
import { createDiscoveryRestore } from './discoveryRestore';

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
