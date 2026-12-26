/**
 * TENANT-ONLY. Never goes upstream: see docs/develop/fork.md.
 *
 * A deferred tool a `tool_search` found must be callable on the agent's next step. The SDK arranges that by reading the batch's `tool_search`
 * results out of the graph state, but it only looks when the LAST message of the state is a tool result. A batch whose results are followed
 * by an injected message (a `skill` call's body, a hook's context) ends on that message instead, so the names the search found are never
 * marked as discovered: the agent saw them listed, was never given their schemas, and told its parent it only had its eager tools. A model
 * that calls `skill` and `tool_search` in the same step hits it every time, and a subagent is no exception.
 *
 * So when a batch holds a successful `tool_search` AND an injected message, the host loads the names the search returned before the batch
 * resolves. A top-level agent's context is on the run's graph, so they are marked discovered there; a child graph's agent context is not
 * handed to a handler, but the registry each agent was built with is, and the SDK takes a definition's `defer_loading` from it on every
 * model step. A batch with no injected message is left to the SDK.
 *
 * Wherever a discovered tool can stay deferred it does (LOR-1617): the SDK lists such a tool after the tool list's prompt-cache
 * breakpoint, so the tools before it are still read from the cache, on the turn it is found and, through `keepDiscoveredTools`, on the
 * later ones.
 *
 * The same registry loads a tool the model called without ever being shown its schema (LOR-1386). The host runs any tool the agent mounts
 * by name, so a name read in a `tool_search` result, in a skill, or in the history of a child resumed after an approval (the child's
 * discoveries are not carried over) is called with whatever arguments the model guessed, and the refusal that follows reads as "the tool
 * cannot do that". Such a call still runs (an approved call must), the tool is loaded for the agent's next step, and a failed call says
 * so. The SDK hands every batch the tools its own state holds as callable (`callerCapabilityProjection`): a deferred tool outside that
 * set was called blind.
 *
 * A skill names the tools it runs through (LOR-1413: `run_mcp_workspace`, `write_mcp_workspace`), and a voice that follows it calls them at its
 * first step, before any `tool_search` showed their arguments. So when a batch's `skill` call loads a body, the deferred tools of that agent
 * the body names by their exact key, or by their name alone in a code span when only one of its MCP tools has it, are loaded in the agent's registry the same way, before the batch resolves, for the primary agent and for a
 * subagent. Only a tool the agent holds as deferred counts, a whole key delimited by anything but a letter, digit, `_` or `-`; no more than
 * `MAX_SKILL_LOADED_TOOLS` of them per skill, in the order the body names them.
 *
 * A subagent resumed after an approval is built again, with every tool deferred and its discovered set empty (LOR-1608). So what a subagent
 * loaded (by `tool_search`, by a skill, or by calling it) is kept by the child's execution id, which is stable across the pause; the host
 * stores it with the pause (`loadedBySubagents`) and hands it to the resumed run, which loads it again when the child is resolved. What a
 * skill loaded for a top-level agent is read by `getRunDiscoveredTools`, which is what a pause stores and a resume replays.
 */
import { logger } from '@librechat/data-schemas';
import { Constants } from '@librechat/agents';
import { SKILL_LOADED_LINE } from './deferredLoading';
import type { BaseMessage } from '@librechat/agents/langchain/messages';
import type { ToolCall } from '@langchain/core/messages/tool';
import { Constants as mcpConstants } from 'librechat-data-provider';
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

/** What one subagent execution loaded, stored with a pause so the resumed child holds it again. */
export interface SubagentLoadedTools {
  agentId?: string;
  names: string[];
}

/** By subagent execution id. */
export type SubagentTools = Record<string, SubagentLoadedTools>;

/** The part of the SDK's graph that holds what each top-level agent has discovered. */
export interface DiscoveryGraph {
  agentContexts?: Map<string, { markToolsAsDiscovered: (toolNames: string[]) => boolean }>;
  resetValues?: (keepContent?: boolean, checkpointScope?: string) => void;
}

/**
 * Keeps the tools earlier turns (or the paused run) discovered bound on the top-level agents. The SDK is told them when the graph
 * is built and forgets them when the run starts (`resetValues`), so they are marked again after it. A discovered tool stays
 * deferred: the SDK lists it after the tool list's cache breakpoint, where it was when it was found.
 */
export function keepDiscoveredTools(graph: DiscoveryGraph | undefined, names: string[]): void {
  const reset = graph?.resetValues;
  if (graph?.agentContexts == null || reset == null || names.length === 0) {
    return;
  }
  graph.resetValues = (keepContent, checkpointScope) => {
    reset.call(graph, keepContent, checkpointScope);
    for (const context of graph.agentContexts?.values() ?? []) {
      context.markToolsAsDiscovered(names);
    }
  };
}

export interface DiscoveryRestore {
  /**
   * Hands over the run's graph once it exists: a top-level agent's tools are then marked discovered when they load, which keeps the
   * cached part of the tool list as it was. A subagent's graph is out of reach, so its registry entry stops being deferred.
   */
  attach: (graph: DiscoveryGraph | undefined) => void;
  /**
   * The tool-execute handler, restoring what a batch's `tool_search` found when an injected message would hide it, and loading a deferred
   * tool a call named before its schema was shown. A run no agent of which can hold a deferred tool (none has one, and no subagent
   * resolves later) gets the handler it passed, untouched.
   */
  wrap: (handler: EventHandler) => EventHandler;
  /** The deferred tools a skill loaded for the run's top-level agents, to be stored with a pause. */
  loadedByTopLevelSkills: () => string[];
  /** The deferred tools each subagent execution of the run loaded, to be stored with a pause. */
  loadedBySubagents: () => SubagentTools;
}

/** The most deferred tools one skill load can load, so a skill that lists a whole server does not fill the model's tool list. */
export const MAX_SKILL_LOADED_TOOLS = 12;

/**
 * A tool key is made of these; a run of them in a skill's text is a candidate key, so a key inside a longer word never matches. A run
 * alone between backticks (first group) may also be a tool's name without its server, the way skills usually write one.
 */
const TOOL_KEY_CANDIDATE = /`([A-Za-z0-9_-]+)`|[A-Za-z0-9_-]+/g;

/** The text of a message's content, a string or its text parts. */
function textOf(content: string | readonly unknown[]): string {
  return typeof content === 'string'
    ? content
    : content
        .map((part) => (part as { text?: unknown }).text)
        .filter((text): text is string => typeof text === 'string')
        .join('\n');
}

/** The text a skill's loaded messages carry. */
function skillText(result: ToolExecuteResult): string {
  return (result.injectedMessages ?? []).map((message) => textOf(message.content)).join('\n');
}

/** The registry's MCP tools by their name without the server; a name two of them share maps to nothing. */
function mcpKeysByToolName(registry: LCToolRegistry): Map<string, string | null> {
  const keys = new Map<string, string | null>();
  for (const key of registry.keys()) {
    const server = key.indexOf(mcpConstants.mcp_delimiter);
    if (server > 0) {
      const name = key.slice(0, server);
      keys.set(name, keys.has(name) ? null : key);
    }
  }
  return keys;
}

/**
 * The deferred tools of the registry a text names, in the order it names them, at most `MAX_SKILL_LOADED_TOOLS`: by their exact key,
 * or, in a code span, by the name alone when only one of the agent's MCP tools has it and that one is deferred.
 */
export function deferredToolsNamedIn(text: string, registry: LCToolRegistry): string[] {
  const named = new Set<string>();
  const byName = mcpKeysByToolName(registry);
  for (const [candidate, quoted] of text.matchAll(TOOL_KEY_CANDIDATE)) {
    if (named.size >= MAX_SKILL_LOADED_TOOLS) {
      break;
    }
    const key = quoted ?? candidate;
    if (isDeferredDirectTool(registry.get(key))) {
      named.add(key);
    } else if (quoted != null && !registry.has(quoted)) {
      const only = byName.get(quoted);
      if (only != null && isDeferredDirectTool(registry.get(only))) {
        named.add(only);
      }
    }
  }
  return [...named];
}

/**
 * The deferred tools of the registry that the skills loaded in earlier turns named: the history rebuilds what a `skill` call loaded
 * as a message marked `source: 'skill'` (a skill the person picked carries a `trigger` and loads none), and these are the tools
 * that call loaded when it ran.
 */
export function toolsNamedByLoadedSkills(
  messages: readonly BaseMessage[],
  registry: LCToolRegistry | undefined,
): string[] {
  if (registry == null) {
    return [];
  }
  return messages.flatMap(({ additional_kwargs: marks, content }) =>
    marks?.source === 'skill' && marks.trigger == null
      ? deferredToolsNamedIn(textOf(content), registry)
      : [],
  );
}

/** By `skill` call id, what each skill loaded in earlier turns named: the history holds a body apart from its call. */
export function toolsLoadedBySkillCalls(
  messages: readonly BaseMessage[],
  registry: LCToolRegistry | undefined,
): Map<string, string[]> {
  const bodies = new Map<unknown, BaseMessage>();
  for (const message of messages) {
    if (message.additional_kwargs?.source === 'skill') {
      bodies.set(message.additional_kwargs.skillName, message);
    }
  }
  const byCall = new Map<string, string[]>();
  for (const message of messages) {
    for (const call of (message as { tool_calls?: ToolCall[] }).tool_calls ?? []) {
      const body =
        call.name === Constants.SKILL_TOOL ? bodies.get(call.args?.skillName) : undefined;
      if (body != null && call.id != null) {
        byCall.set(call.id, toolsNamedByLoadedSkills([body], registry));
      }
    }
  }
  return byCall;
}

/** Loads the named deferred tools in the registry; returns the ones that were still deferred. */
function loadInRegistry(registry: LCToolRegistry, names: readonly string[]): string[] {
  const loaded: string[] = [];
  for (const name of names) {
    const entry = registry.get(name);
    if (isDeferredDirectTool(entry)) {
      registry.set(name, { ...entry, defer_loading: false });
      loaded.push(name);
    }
  }
  return loaded;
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
export function createDiscoveryRestore(
  agentInputs: readonly AgentInputs[],
  loadedBefore: SubagentTools = {},
): DiscoveryRestore {
  /** What each subagent execution loaded, this segment and the ones before its pause. */
  const loadedByExecution = new Map<string, { agentId?: string; names: Set<string> }>(
    Object.entries(loadedBefore).map(([executionId, { agentId, names }]) => [
      executionId,
      { agentId, names: new Set(names) },
    ]),
  );

  const rememberExecution = (data: ToolExecuteBatchRequest, names: readonly string[]): boolean => {
    const ancestry = data.executionContext?.ancestry ?? [];
    const executionId = ancestry[ancestry.length - 1]?.subagentRunId;
    if (executionId == null || names.length === 0) {
      return false;
    }
    const known = loadedByExecution.get(executionId) ?? {
      agentId: data.agentId,
      names: new Set<string>(),
    };
    names.forEach((name) => known.names.add(name));
    loadedByExecution.set(executionId, known);
    return true;
  };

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
      /** An eager child has no execution to resolve: what its agent loaded before the pause is loaded now. */
      for (const { agentId, names } of loadedByExecution.values()) {
        if (agentId === inputs.agentId) {
          loadInRegistry(inputs.toolRegistry, [...names]);
        }
      }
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
        const remembered = loadedByExecution.get(context.executionId);
        if (remembered != null) {
          loadInRegistry(inputs.toolRegistry, [...remembered.names]);
        }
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

  /** What skills loaded in the registries of the run's top-level agents, which a pause stores. */
  const loadedByTopLevel = new Set<string>();

  let graph: DiscoveryGraph | undefined;

  /**
   * Loads the named deferred tools for the agent the batch belongs to; returns the ones that were not loaded yet. A top-level agent's
   * are marked discovered; without its context (a subagent) the registry entry stops being deferred.
   */
  const load = (
    data: ToolExecuteBatchRequest,
    registry: LCToolRegistry,
    names: readonly string[],
  ): string[] => {
    const topLevel = (data.executionContext?.ancestry.length ?? 0) === 0;
    const context =
      topLevel && data.agentId != null ? graph?.agentContexts?.get(data.agentId) : undefined;
    if (context == null) {
      return loadInRegistry(registry, names);
    }
    const callable = new Set(data.callerCapabilityProjection?.directToolNames);
    const fresh = names.filter(
      (name) => isDeferredDirectTool(registry.get(name)) && !callable.has(name),
    );
    if (fresh.length > 0) {
      context.markToolsAsDiscovered(fresh);
    }
    return fresh;
  };

  /**
   * Loads what each successful `skill` call of the batch names, in the registry of the agent that called it, and names those tools in
   * the call's answer: told only that the skill loaded, a model searches for the tools it now holds. The line is stored with the
   * answer, so later turns send the same text.
   */
  const loadSkillNamedTools = (
    data: ToolExecuteBatchRequest,
    results: ToolExecuteResult[],
  ): ToolExecuteResult[] => {
    const skillCallIds = new Set(
      data.toolCalls.filter((call) => call.name === Constants.SKILL_TOOL).map((call) => call.id),
    );
    if (skillCallIds.size === 0) {
      return results;
    }
    const registry = registryFor(data);
    if (registry == null) {
      return results;
    }
    const loaded: string[] = [];
    const answered = results.map((result) => {
      if (!skillCallIds.has(result.toolCallId) || result.status !== 'success') {
        return result;
      }
      const names = load(data, registry, deferredToolsNamedIn(skillText(result), registry));
      if (names.length === 0) {
        return result;
      }
      loaded.push(...names);
      return {
        ...result,
        content: `${result.content}\n${SKILL_LOADED_LINE}${names.join(', ')}.`,
      };
    });
    if (loaded.length === 0) {
      return results;
    }
    if (!rememberExecution(data, loaded) && [...registries.agents.values()].includes(registry)) {
      loaded.forEach((name) => loadedByTopLevel.add(name));
    }
    logger.debug(
      `[discoveryRestore] Loaded ${loaded.length} deferred tool(s) a skill names | Agent: ${data.agentId ?? 'unknown'} | Tools: ${loaded.join(', ')}`,
    );
    return answered;
  };

  /** Restores what the batch loaded or discovered, and returns the answers to give back. */
  const restore = (
    data: ToolExecuteBatchRequest,
    results: ToolExecuteResult[],
  ): ToolExecuteResult[] => {
    const answered = loadSkillNamedTools(data, results);
    const searchCallIds = new Set(
      data.toolCalls.filter((call) => call.name === Constants.TOOL_SEARCH).map((call) => call.id),
    );
    if (searchCallIds.size === 0) {
      return answered;
    }
    const names = results
      .filter((result) => searchCallIds.has(result.toolCallId))
      .flatMap(discoveredNames);
    rememberExecution(data, names);
    if (!results.some((r) => (r.injectedMessages?.length ?? 0) > 0)) {
      return answered;
    }
    const registry = names.length > 0 ? registryFor(data) : undefined;
    if (registry == null) {
      return answered;
    }
    const restored = load(data, registry, names);
    if (restored.length > 0) {
      logger.debug(
        `[discoveryRestore] Restored ${restored.length} discovered tool(s) the batch's injected message would have hidden | Agent: ${data.agentId ?? 'unknown'}`,
      );
    }
    return answered;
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
      if (isDeferredDirectTool(registry.get(call.name)) && !callableNames.has(call.name)) {
        unloaded.set(call.id, call.name);
      }
    }
    load(data, registry, [...new Set(unloaded.values())]);
    rememberExecution(data, [...unloaded.values()]);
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
              const mayRestore = batch.toolCalls?.some(
                (call) => call.name === Constants.TOOL_SEARCH || call.name === Constants.SKILL_TOOL,
              );
              let unloaded: ReadonlyMap<string, string> = new Map();
              try {
                unloaded = loadUnloadedCalls(batch);
              } catch (error) {
                logger.error('[discoveryRestore] Could not load called tools:', error);
              }
              if (!mayRestore && unloaded.size === 0) {
                return handler.handle(event, data, metadata, graph);
              }
              const request: ToolExecuteBatchRequest = {
                ...batch,
                resolve: (results) => {
                  let answered = results;
                  try {
                    answered = restore(batch, results);
                  } catch (error) {
                    logger.error('[discoveryRestore] Could not restore discovered tools:', error);
                  }
                  batch.resolve(noteUnloadedFailures(answered, unloaded));
                },
              };
              return handler.handle(event, request as typeof data, metadata, graph);
            },
          },
    loadedByTopLevelSkills: () => [...loadedByTopLevel],
    loadedBySubagents: () =>
      Object.fromEntries(
        [...loadedByExecution].map(([executionId, { agentId, names }]) => [
          executionId,
          { ...(agentId != null && { agentId }), names: [...names] },
        ]),
      ),
    attach: (runGraph) => {
      graph = runGraph;
    },
  };
}
