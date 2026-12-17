/**
 * TENANT-ONLY. Never goes upstream: see docs/fork.md.
 *
 * A deferred tool a `tool_search` found must be callable on the agent's next step. The SDK arranges that by reading the batch's `tool_search`
 * results out of the graph state, but it only looks when the LAST message of the state is a tool result. A batch whose results are followed
 * by an injected message (a `skill` call's body, a hook's context) ends on that message instead, so the names the search found are never
 * marked as discovered: the agent saw them listed, was never given their schemas, and told its parent it only had its eager tools. A model
 * that calls `skill` and `tool_search` in the same step hits it every time, and a subagent is no exception.
 *
 * The SDK's own marking is out of the host's reach (a child graph's agent context is not handed to a handler), but the registry each agent
 * was built with is: the SDK takes a definition's `defer_loading` from its registry entry on every model step, which is also how a discovered
 * tool is restored across turns (`overrideDeferLoadingForDiscoveredTools`). So when a batch holds a successful `tool_search` AND an
 * injected message, the names the search returned are restored in that agent's own registry before the batch resolves. A batch with
 * no injected message is left to the SDK, whose marking keeps a discovered tool behind the prompt-cache breakpoint of the tool list.
 *
 * The same registry loads a tool the model called without ever being shown its schema (LOR-1386). The host runs any tool the agent mounts
 * by name, so a name read in a `tool_search` result, in a skill, or in the history of a child resumed after an approval (the child's
 * discoveries are not carried over) is called with whatever arguments the model guessed, and the refusal that follows reads as "the tool
 * cannot do that". Such a call still runs (an approved call must), the tool is loaded for the agent's next step, and a failed call says
 * so. The SDK hands every batch the tools its own state holds as callable (`callerCapabilityProjection`): a deferred tool outside that
 * set was called blind.
 */
import { logger } from '@librechat/data-schemas';
import { Constants } from '@librechat/agents';
import type {
  ToolExecuteBatchRequest,
  ToolExecuteResult,
  SubagentConfigEntry,
  LCToolRegistry,
  EventHandler,
  AgentInputs,
  LCTool,
} from '@librechat/agents';

/** The registries the SDK holds for a run's agents, by the key a tool batch names them with. */
interface DiscoverableRegistries {
  /** Top-level agents, by agent id. */
  agents: Map<string, LCToolRegistry>;
  /** Eager subagents and graph members, by the agent id their child graph runs under. */
  children: Map<string, LCToolRegistry>;
  /** Lazily resolved subagents, by the id of the execution that resolved them. */
  executions: Map<string, LCToolRegistry>;
}

export interface DiscoveryRestore {
  /**
   * The tool-execute handler, restoring what a batch's `tool_search` found when an injected message would hide it, and loading a deferred
   * tool a call named before its schema was shown. A run no agent of which can hold a deferred tool (none has one, and no subagent
   * resolves later) gets the handler it passed, untouched.
   */
  wrap: (handler: EventHandler) => EventHandler;
}

/** A tool the model reaches directly and the agent holds behind `tool_search`. */
function isDeferredDirectTool(entry: LCTool | undefined): entry is LCTool {
  return (
    entry?.defer_loading === true &&
    (entry.allowed_callers == null || entry.allowed_callers.includes('direct'))
  );
}

interface ToolSearchArtifact {
  tool_references?: Array<{ tool_name?: unknown }>;
}

/** The tool names a `tool_search` result carries as discovered, or none. */
function discoveredNames(result: ToolExecuteResult): string[] {
  if (result.status !== 'success') {
    return [];
  }
  const references = (result.artifact as ToolSearchArtifact | undefined)?.tool_references;
  if (!Array.isArray(references)) {
    return [];
  }
  return references.flatMap((reference) =>
    typeof reference?.tool_name === 'string' ? [reference.tool_name] : [],
  );
}

/**
 * Records the registry of every agent a run was built with, and arranges for each lazily resolved subagent to be recorded when it
 * resolves. Call it on the final agent inputs, before the run is created: it wraps the `resolveAgentInputs` of the lazy configs it finds.
 */
export function createDiscoveryRestore(agentInputs: readonly AgentInputs[]): DiscoveryRestore {
  const registries: DiscoverableRegistries = {
    agents: new Map(),
    children: new Map(),
    executions: new Map(),
  };
  const visited = new WeakSet<AgentInputs>();
  /** A lazily resolved subagent may hold deferred tools nobody can see yet. */
  let hasLazyChildren = false;

  const addChild = (inputs: AgentInputs): void => {
    if (inputs.toolRegistry != null && inputs.agentId != null) {
      registries.children.set(inputs.agentId, inputs.toolRegistry);
    }
    instrument(inputs);
  };

  const instrumentConfig = (config: SubagentConfigEntry): void => {
    if ('kind' in config && config.kind === 'graph') {
      config.agents.forEach(addChild);
      return;
    }
    if (config.agentInputs != null) {
      addChild(config.agentInputs);
      return;
    }
    const resolve = config.resolveAgentInputs;
    if (resolve == null) {
      return;
    }
    hasLazyChildren = true;
    config.resolveAgentInputs = async (context) => {
      const inputs = await resolve(context);
      if (inputs.toolRegistry != null) {
        registries.executions.set(context.executionId, inputs.toolRegistry);
      }
      instrument(inputs);
      return inputs;
    };
  };

  function instrument(inputs: AgentInputs): void {
    if (visited.has(inputs)) {
      return;
    }
    visited.add(inputs);
    inputs.subagentConfigs?.forEach(instrumentConfig);
  }

  for (const inputs of agentInputs) {
    if (inputs.toolRegistry != null && inputs.agentId != null) {
      registries.agents.set(inputs.agentId, inputs.toolRegistry);
    }
    instrument(inputs);
  }

  /** The registry the SDK reads the executing agent's tools from. A self-spawned child shares its parent's. */
  const registryFor = (data: ToolExecuteBatchRequest): LCToolRegistry | undefined => {
    const agentId = data.agentId;
    const ancestry = data.executionContext?.ancestry ?? [];
    const last = ancestry[ancestry.length - 1];
    if (last == null) {
      return agentId == null ? undefined : registries.agents.get(agentId);
    }
    return (
      registries.executions.get(last.subagentRunId) ??
      registries.children.get(agentId ?? last.subagentAgentId) ??
      registries.children.get(last.subagentAgentId) ??
      (agentId == null ? undefined : registries.agents.get(agentId))
    );
  };

  const restore = (data: ToolExecuteBatchRequest, results: ToolExecuteResult[]): void => {
    const searchCallIds = new Set(
      data.toolCalls.filter((call) => call.name === Constants.TOOL_SEARCH).map((call) => call.id),
    );
    if (searchCallIds.size === 0 || !results.some((r) => (r.injectedMessages?.length ?? 0) > 0)) {
      return;
    }
    const names = results
      .filter((result) => searchCallIds.has(result.toolCallId))
      .flatMap(discoveredNames);
    const registry = names.length > 0 ? registryFor(data) : undefined;
    if (registry == null) {
      return;
    }
    const restored: string[] = [];
    for (const name of names) {
      const entry = registry.get(name);
      if (entry?.defer_loading === true) {
        registry.set(name, { ...entry, defer_loading: false });
        restored.push(name);
      }
    }
    if (restored.length > 0) {
      logger.debug(
        `[discoveryRestore] Restored ${restored.length} discovered tool(s) the batch's injected message would have hidden | Agent: ${data.agentId ?? 'unknown'}`,
      );
    }
  };

  /**
   * Loads, in the executing agent's registry, every deferred tool the batch calls although the SDK's own state does not hold it as
   * callable, and returns the ids of those calls. A batch the SDK sent without its caller projection is left alone.
   */
  const loadUnloadedCalls = (data: ToolExecuteBatchRequest): Map<string, string> => {
    const unloaded = new Map<string, string>();
    const callable = data.callerCapabilityProjection?.directToolNames;
    const registry = callable == null ? undefined : registryFor(data);
    if (callable == null || registry == null) {
      return unloaded;
    }
    const callableNames = new Set(callable);
    for (const call of data.toolCalls) {
      const entry = registry.get(call.name);
      if (isDeferredDirectTool(entry) && !callableNames.has(call.name)) {
        registry.set(call.name, { ...entry, defer_loading: false });
        unloaded.set(call.id, call.name);
      }
    }
    if (unloaded.size > 0) {
      logger.debug(
        `[discoveryRestore] Loaded ${unloaded.size} deferred tool(s) called before their schema was shown | Agent: ${data.agentId ?? 'unknown'} | Tools: ${[...unloaded.values()].join(', ')}`,
      );
    }
    return unloaded;
  };

  /**
   * The results, with a note on each failed call of a tool that was not loaded, so the failure is not read as the tool lacking a
   * feature.
   */
  const noteUnloadedFailures = (
    results: ToolExecuteResult[],
    unloaded: ReadonlyMap<string, string>,
  ): ToolExecuteResult[] =>
    unloaded.size === 0
      ? results
      : results.map((result) => {
          const toolName = unloaded.get(result.toolCallId);
          if (toolName == null || result.status !== 'error') {
            return result;
          }
          return {
            ...result,
            errorMessage: [
              result.errorMessage,
              `\`${toolName}\` was not loaded when you called it, so you had not been shown its arguments. It is loaded now: read its schema in your tool list and call it again with the arguments it declares.`,
            ]
              .filter((part) => part != null && part !== '')
              .join('\n'),
          };
        });

  const mayHoldDeferredTools = (): boolean =>
    hasLazyChildren ||
    [...registries.agents.values(), ...registries.children.values()].some((registry) =>
      [...registry.values()].some((entry) => entry.defer_loading === true),
    );

  return {
    wrap: (handler) =>
      !mayHoldDeferredTools()
        ? handler
        : {
            handle: (event, data, metadata, graph) => {
              const batch = data as ToolExecuteBatchRequest;
              const searches = batch.toolCalls?.some((call) => call.name === Constants.TOOL_SEARCH);
              let unloaded: ReadonlyMap<string, string> = new Map();
              try {
                unloaded = loadUnloadedCalls(batch);
              } catch (error) {
                logger.error('[discoveryRestore] Could not load called tools:', error);
              }
              if (!searches && unloaded.size === 0) {
                return handler.handle(event, data, metadata, graph);
              }
              const request: ToolExecuteBatchRequest = {
                ...batch,
                resolve: (results) => {
                  try {
                    restore(batch, results);
                  } catch (error) {
                    logger.error('[discoveryRestore] Could not restore discovered tools:', error);
                  }
                  batch.resolve(noteUnloadedFailures(results, unloaded));
                },
              };
              return handler.handle(event, request as typeof data, metadata, graph);
            },
          },
  };
}
