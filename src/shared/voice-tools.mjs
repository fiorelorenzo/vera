// What a voice's agent holds of the tools offered to it: which arrive loaded, what LibreChat's own tools add to them, whether the ask tools
// still fit, and, where the product mounted the code reader by itself, whether there is room for it at all. Pure: `sync-agents.mjs` asks it
// before it writes anything.
import { addWhereRoom, autoEagerKeys, doorKeys } from "../tenant/auto-eager.mjs";
import { askToolsFor, estimateSet, withPictureTool, LIBRECHAT_OWN_TOOLS } from "./tool-cost.mjs";
import { respelled } from "./tool-pattern.mjs";

const READER_KEY = "_mcp_code-reader";

/**
 * `{ mounted, eager, asking, total }` for `voice` holding `mounted`, the `doors` among them loaded.
 * @param {object} voice
 * @param {string[]} mounted the tool keys offered to it
 * @param {{ costs: object, known: object, subagents?: object, doors?: string[] }} pricing
 */
function priced(voice, mounted, { costs, known, subagents, doors = [] }) {
  // The voice's own eager list intersected with what it actually mounts: a key the tenant file names as eager but that is not (or is no
  // longer) mounted cannot be eager on this agent.
  const autoEager = autoEagerKeys(voice);
  // A helper loads all it has, when that fits under its ceiling: a search for its own few tools would be a wasted step.
  const all = voice.helperOf ? estimateSet(mounted, costs, known, {}) : null;
  const eager = all && all.unmeasured.length === 0 && all.total <= voice.ceiling ? mounted : mounted.filter((key) => voice.eager.includes(key) || autoEager.includes(key));
  // A tool the tenant file loads whose maker now writes the name another way (`list_issues`, `ListIssues`) stays loaded, where the voice has room for it.
  for (const key of respelled(voice.eager, mounted, eager)) {
    const { total, unmeasured } = estimateSet([...eager, key], costs, known);
    if (unmeasured.length === 0 && total <= voice.ceiling) eager.push(key);
  }
  eager.push(...doors.filter((key) => mounted.includes(key) && !eager.includes(key) && estimateSet([key], costs, known, {}).unmeasured.length === 0));
  // Which of LibreChat's own two tools this agent actually has (see `tool-cost.mjs`): the discovery tool only when something is
  // deferred, the spawn tool only when `subagents` resolved to a config.
  const own = {
    ...(mounted.length > eager.length ? { tool_search: LIBRECHAT_OWN_TOOLS.tool_search } : {}),
    ...(subagents ? { subagent: LIBRECHAT_OWN_TOOLS.subagent } : {}),
  };
  // The spawn tool a voice has only for its helpers is not charged to its ceiling, so adding helpers never stops a sync.
  const { subagent, ...charged } = own;
  const asking = askToolsFor(voice, eager, costs, known, withPictureTool(voice, voice.helperOnly ? charged : own));
  // The door to planning, where there is still room after everything else.
  addWhereRoom(eager, mounted, (keys) => {
    const { total, unmeasured } = estimateSet(keys, costs, known, asking.ownTools);
    return unmeasured.length === 0 && total <= voice.ceiling;
  });
  return { mounted, eager, asking, total: estimateSet(eager, costs, known, asking.ownTools).total };
}

/**
 * The tools of a server a run another voice delegated holds from its first step, by the server's own names (`loadedWhenDelegated` of
 * `librechat.yaml`): the memory rule has a voice recall first, and its skills run through the sandbox. Without them its model searches
 * for both before it does anything.
 */
export const loadedWhenDelegated = (server) => (server.memory === "personal" ? ["recall"] : server.name === "workspace" ? ["run"] : []);

/**
 * What a delegated run of `voice` loads besides its eager set, so outside the ceiling that prices that set: the keys and their
 * budget tokens. Null for a voice no other delegates to, or one that loads nothing more.
 *
 * @param {object} tenant the loaded tenant
 * @param {object} voice
 * @param {{ mounted: string[], eager: string[], costs: object, known: object }} set
 */
export function delegatedExtras(tenant, voice, { mounted, eager, costs, known }) {
  if (!tenant.voices.some((other) => other.subagents?.childVoices.includes(voice.id))) return null;
  const held = new Set(tenant.servers.flatMap((server) => loadedWhenDelegated(server).map((tool) => `${tool}_mcp_${server.name}`)));
  const keys = mounted.filter((key) => held.has(key) && !eager.includes(key));
  return keys.length === 0 ? null : { keys, ...estimateSet(keys, costs, known, {}) };
}

/**
 * As `priced`, with the code reader where the product mounted it (`reader`): its door loaded, else waiting behind `tool_search`, else
 * left out, whichever is the first that stays under the ceiling and takes away nothing the voice had without it. `noRoom` says it was
 * left out: a server nobody wrote in the file never fails a sync.
 *
 * @param {object} voice
 * @param {string[]} mounted
 * @param {{ costs: object, known: object, subagents?: object, reader?: boolean }} pricing
 */
export function voiceTools(voice, mounted, { reader = false, ...pricing }) {
  if (!reader || !mounted.some((key) => key.endsWith(READER_KEY))) return priced(voice, mounted, pricing);
  const without = priced(voice, mounted.filter((key) => !key.endsWith(READER_KEY)), pricing);
  for (const doors of [doorKeys(voice), []]) {
    const plan = priced(voice, mounted, { ...pricing, doors });
    if (plan.total <= voice.ceiling && plan.asking.asks === without.asking.asks && without.eager.every((key) => plan.eager.includes(key))) return plan;
  }
  return { ...without, noRoom: true };
}
