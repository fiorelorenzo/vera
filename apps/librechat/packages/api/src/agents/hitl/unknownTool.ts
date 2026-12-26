import { Constants } from 'librechat-data-provider';
import type { HookCallback } from '@librechat/agents';
import type { MCPToolAlias } from '~/tools/classification';
import { CREATE_FILE_TOOL_NAME, EDIT_FILE_TOOL_NAME } from '~/agents/tools';
import { isSkillFilePath } from '~/agents/skills';

/**
 * The slice of a run agent that says which tool names it can call. `RunAgent` satisfies it
 * structurally; lazy subagent descriptors do not (their tools load when they resolve).
 */
export interface ToolHolder {
  id: string;
  /** Loaded tool instances (named objects) or, on some callers, bare names. */
  tools?: ReadonlyArray<unknown>;
  /** Schemas sent to the model, deferred ones included. */
  toolDefinitions?: ReadonlyArray<{ name: string }>;
  /** Every definition the agent loaded: what `tool_search` can surface. */
  toolRegistry?: ReadonlyMap<string, unknown>;
  mcpToolAliases?: ReadonlyArray<MCPToolAlias>;
  /** Whether LibreChat's code environment is on for this agent: `create_file` then has a sandbox to write to. */
  codeEnvAvailable?: boolean;
  /** Machines a parent may route this agent to per call; any of them gives `create_file` a target. */
  codeExecutionChoices?: ReadonlyArray<unknown> | null;
  subagentAgentConfigs?: ReadonlyArray<ToolHolder | null | undefined>;
  subagentGraphConfigs?: ReadonlyArray<{ memberConfigs: ReadonlyArray<ToolHolder> }>;
}

/** The tool names a run can call, grown as lazy subagents resolve. */
export interface RunToolCatalog {
  /** Records an agent and the eager subagents under it. */
  add: (agent: ToolHolder) => void;
  /**
   * The text the model reads as the tool result when `toolName` names a tool no agent of the
   * run can call, or `undefined` when the call must go on to the approval policy unchanged.
   */
  refusalFor: (toolName: string, executingAgentId?: string) => string | undefined;
  /**
   * The text the model reads as the tool result when `create_file` or `edit_file` is called for a path that is
   * not a skill file by an agent that has nowhere to put it, or has a workspace to put it in; `undefined` for
   * every other call.
   */
  scratchFileRefusalFor: (
    toolName: string,
    toolInput: Record<string, unknown> | undefined,
    executingAgentId?: string,
  ) => string | undefined;
}

/** The proxy's alias shape: `mcp__<word>_<word>__<tool name>`; the middle may be absent. */
const PROXY_ALIAS_PREFIX = /^mcp__(?:[a-z0-9]+_[a-z0-9]+__)?/i;
const MCP_DELIMITER = Constants.mcp_delimiter as string;
const SELF_SPAWN_INFIX = '_sub_';
const MAX_HINTS = 3;
/**
 * The write and edit tools of the person's workspace server, named `workspace` in a tenant (LibreChat drops the
 * `workspace_` prefix, `docs/develop/servers/workspace.md`): an agent that holds them keeps its files there.
 */
const WORKSPACE_FILE_TOOLS = /^(?:write|edit)_mcp_workspace$/;
const MIN_PREFIX_HINT_LENGTH = 4;

/**
 * Whether a name has the shape of an MCP tool: a key with the `_mcp_` server delimiter or the
 * proxy's `mcp__` alias. Built-in tools (the SDK's, code, files, skills, actions, web search)
 * never take it, so no list of them has to be kept in step with the SDK; a name that does not
 * look like an MCP tool is never refused here.
 */
export function looksLikeMCPToolName(name: string): boolean {
  return (
    name.startsWith('mcp__') || (name.includes(MCP_DELIMITER) && !name.startsWith(MCP_DELIMITER))
  );
}

const comparable = (name: string): string => name.toLowerCase().replace(/[_-]/g, '');

function editDistance(a: string, b: string): number {
  let previous = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const current = [i];
    for (let j = 1; j <= b.length; j++) {
      current[j] = Math.min(
        previous[j] + 1,
        current[j - 1] + 1,
        previous[j - 1] + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1),
      );
    }
    previous = current;
  }
  return previous[b.length];
}

/**
 * The held tool(s) a model most likely meant by `name`: the proxy alias prefix is stripped, then the
 * held names that equal, start with or end with the rest (case, `_` and `-` ignored), the first
 * of those tiers that has any; failing that the closest by edit distance when it is close
 * enough. Empty when nothing is close.
 */
export function suggestHeldTools(name: string, heldNames: Iterable<string>): string[] {
  const wanted = comparable(name.replace(PROXY_ALIAS_PREFIX, ''));
  if (wanted.length === 0) {
    return [];
  }
  const candidates: Array<{ name: string; key: string }> = [];
  for (const held of heldNames) {
    if (held !== name) {
      candidates.push({ name: held, key: comparable(held) });
    }
  }
  const tiers: Array<(key: string) => boolean> = [
    (key) => key === wanted,
    (key) => wanted.length >= MIN_PREFIX_HINT_LENGTH && key.startsWith(wanted),
    (key) => wanted.length >= MIN_PREFIX_HINT_LENGTH && key.endsWith(wanted),
  ];
  for (const matches of tiers) {
    const found = candidates.filter(({ key }) => matches(key));
    if (found.length > 0) {
      return found.slice(0, MAX_HINTS).map(({ name: held }) => held);
    }
  }
  let best: string[] = [];
  let bestDistance = Infinity;
  for (const { name: held, key } of candidates) {
    const allowed = Math.max(2, Math.floor(Math.max(key.length, wanted.length) * 0.25));
    if (Math.abs(key.length - wanted.length) > allowed) {
      continue;
    }
    const distance = editDistance(wanted, key);
    if (distance > allowed || distance > bestDistance) {
      continue;
    }
    if (distance < bestDistance) {
      best = [];
      bestDistance = distance;
    }
    best.push(held);
  }
  return best.slice(0, MAX_HINTS);
}

/** What the model reads when it called a tool no agent of the run holds. */
export function unknownToolReason(name: string, heldNames: Iterable<string>): string {
  const hints = suggestHeldTools(name, heldNames);
  const head = `No tool named "${name}" exists, so nothing was run.`;
  if (hints.length === 0) {
    return `${head} Call only the tools you were given, by their exact names (tool_search finds the deferred ones).`;
  }
  const quoted = hints.map((hint) => `"${hint}"`).join(', ');
  return `${head} You probably meant ${quoted}: call a tool by its exact name, without a prefix.`;
}

/**
 * Builds the catalog of callable names for a run. A name is refused only when it looks like an
 * MCP tool (see {@link looksLikeMCPToolName}) AND the catalog is complete for the agent making
 * the call; anything else falls through to the approval policy, because a refused real tool
 * costs the owner more than one extra approval card. The catalog is incomplete (it refuses
 * nothing) when an agent mounts a whole server by marker, and for a call made by an agent it
 * has not seen (a lazy subagent that has not resolved yet).
 */
export function createRunToolCatalog(agents: Iterable<ToolHolder>): RunToolCatalog {
  /** Names to hint at: the tools the run's agents hold under their own key. */
  const held = new Set<string>();
  /** Everything a call may legitimately name: `held` plus each alias's other spelling. */
  const callable = new Set<string>();
  const agentIds = new Set<string>();
  /** What each agent holds on its own, for the calls that depend on who makes them. */
  const facts = new Map<string, { codeEnv: boolean; workspaceFileTools: string[] }>();
  const seen = new Set<ToolHolder>();
  let complete = true;

  const hold = (name: unknown) => {
    if (typeof name === 'string' && name.length > 0) {
      held.add(name);
      callable.add(name);
    }
  };

  const add = (root: ToolHolder) => {
    const pending: ToolHolder[] = [root];
    for (let index = 0; index < pending.length; index++) {
      const agent = pending[index];
      if (seen.has(agent)) {
        continue;
      }
      seen.add(agent);
      agentIds.add(agent.id);
      const own = new Set<string>();
      const holdOwn = (name: unknown) => {
        hold(name);
        if (typeof name === 'string') {
          own.add(name);
        }
      };
      for (const tool of agent.tools ?? []) {
        const name = typeof tool === 'string' ? tool : (tool as { name?: unknown } | null)?.name;
        if (typeof name === 'string' && name.startsWith(Constants.mcp_all)) {
          complete = false;
        }
        holdOwn(name);
      }
      for (const { name } of agent.toolDefinitions ?? []) {
        holdOwn(name);
      }
      for (const name of agent.toolRegistry?.keys() ?? []) {
        holdOwn(name);
      }
      facts.set(agent.id, {
        codeEnv: agent.codeEnvAvailable === true || (agent.codeExecutionChoices?.length ?? 0) > 0,
        workspaceFileTools: [...own].filter((name) => WORKSPACE_FILE_TOOLS.test(name)).sort(),
      });
      for (const { name, aliasName } of agent.mcpToolAliases ?? []) {
        callable.add(name);
        callable.add(aliasName);
      }
      for (const child of agent.subagentAgentConfigs ?? []) {
        if (child != null) {
          pending.push(child);
        }
      }
      for (const graph of agent.subagentGraphConfigs ?? []) {
        pending.push(...graph.memberConfigs);
      }
    }
  };
  for (const agent of agents) {
    add(agent);
  }

  /** The agent the catalog knows by this id: itself, or, for a self-spawned child (`<parent>_sub_<n>`), its parent. */
  const knownAgentId = (agentId: string): string | undefined => {
    if (agentIds.has(agentId)) {
      return agentId;
    }
    const at = agentId.lastIndexOf(SELF_SPAWN_INFIX);
    return at > 0 && agentIds.has(agentId.slice(0, at)) ? agentId.slice(0, at) : undefined;
  };
  const knowsAgent = (agentId: string): boolean => knownAgentId(agentId) !== undefined;

  return {
    add,
    refusalFor(toolName, executingAgentId) {
      // A call that names no executing agent cannot be judged against that agent's tools (the SDK always names one; a
      // host-driven hook run may not), so it keeps the policy's decision, like a call from an agent the run has not seen.
      if (
        !complete ||
        !looksLikeMCPToolName(toolName) ||
        callable.has(toolName) ||
        executingAgentId == null ||
        !knowsAgent(executingAgentId)
      ) {
        return undefined;
      }
      return unknownToolReason(toolName, held);
    },
    scratchFileRefusalFor(toolName, toolInput, executingAgentId) {
      const path = toolInput?.path;
      if (
        (toolName !== CREATE_FILE_TOOL_NAME && toolName !== EDIT_FILE_TOOL_NAME) ||
        typeof path !== 'string' ||
        isSkillFilePath(path) ||
        executingAgentId == null
      ) {
        return undefined;
      }
      const known = knownAgentId(executingAgentId);
      const own = known == null ? undefined : facts.get(known);
      if (own == null) {
        return undefined;
      }
      if (own.workspaceFileTools.length > 0) {
        return scratchFileReason(toolName, own.workspaceFileTools);
      }
      return own.codeEnv ? undefined : scratchFileReason(toolName, []);
    },
  };
}

/**
 * What the model reads when it called `create_file` or `edit_file` for a path that is not a skill file. Those two tools
 * write `skills/<name>/...` here; a scratch file belongs in the workspace the agent holds, or, with none, nowhere.
 */
export function scratchFileReason(toolName: string, workspaceFileTools: readonly string[]): string {
  const head = `${toolName} only writes skill files, at paths that start with "skills/", so nothing was written.`;
  if (workspaceFileTools.length === 0) {
    return `${head} This agent has no code environment to hold another file.`;
  }
  const tools = workspaceFileTools.map((name) => `"${name}"`).join(' or ');
  return `${head} Keep a scratch file in your workspace instead, with ${tools}.`;
}

/**
 * A `PreToolUse` hook that answers `deny` at once, with no approval pause, for a call to a tool
 * no agent of the run holds, and for a `create_file` or `edit_file` of a path that is not a skill file (see
 * `scratchFileRefusalFor`: the call could only fail, or would write where the agent keeps no files, and a
 * card for it would ask the owner about something that is not what it seems); it abstains for every other
 * call, so a held tool keeps the decision the policy gives it. `deny` wins the SDK's `deny` > `ask` > `allow` fold.
 */
export function createUnknownToolHook(catalog: RunToolCatalog): HookCallback<'PreToolUse'> {
  return async (input) => {
    const reason =
      catalog.refusalFor(input.toolName, input.executingAgentId) ??
      catalog.scratchFileRefusalFor(input.toolName, input.toolInput, input.executingAgentId);
    return reason == null ? {} : { decision: 'deny', reason };
  };
}
