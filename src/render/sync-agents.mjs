#!/usr/bin/env node
// One agent per voice, and the model picker chooses both the register and the tools.
//
// Why an agent and not a plain `modelSpec.preset.promptPrefix`: a promptPrefix carries tone and
// nothing else, and the point of this product is that it can reach the memory layer. Tools
// hang off agents in LibreChat, so the agent is the only object that can hold both the voice
// and the tool set. The modelSpec then just points at it, which is what makes one pick in the
// picker set both.
//
// A voice can spawn other voices as isolated subagents: a root persona holds its own
// life surfaces and can reach a bounded set of DIFFERENT personas, each running in its own
// isolated context with only the tools that persona owns. Every constant this file used to
// hardcode (which servers a voice mounts, what is denied or kept, what is eager, its budget
// ceiling, its subagent wiring, its model and window) is now read from a tenant file (the
// schema's mechanical swap): this script has no per-tenant fact of its own left in it.
//
// The prompt is NOT written here. It is rendered by `render-prompt.mjs` (it used to
// shell out to the corpus's own `bin/render-vera-prompt.sh` before that script moved into
// this package), which still opens with the corpus's own prohibitions so Vera reads
// the same bytes every coding agent on this box reads. This script only carries the result
// across.
//
// Idempotent: it matches an existing agent by name and PATCHes it, so running it after editing
// a voice file updates the instructions in place and keeps the agent id, which the modelSpecs
// in `librechat.yaml` reference.
//
// Usage:
//   node sync-agents.mjs               dry run: print what would change, write nothing
//   node sync-agents.mjs --write       PATCH the agents and rewrite the modelSpecs block
//   node sync-agents.mjs --record      also (re)write tenants/<id>/measurements.json
//   node sync-agents.mjs --avatars     with --write, re-upload avatar art even if unchanged
import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { modelSpecCount, toolApprovalEnabled } from "./librechat-config-check.mjs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { delegatedExtras, voiceTools } from "../shared/voice-tools.mjs";
import { isCodeReaderService } from "../tenant/service-servers.mjs";
import { withGateTools } from "../tenant/memory-gate-tools.mjs";
import { buildToolOptions } from "./tool-options.mjs";
import { collectSchemas, estimateSet, loadToolCosts } from "../shared/tool-cost.mjs";
import { voiceSharing } from "../tenant/voice-sharing.mjs";
import { voiceOwner } from "../tenant/capabilities.mjs";
import { findUserByEmail } from "./sync-roles.mjs";
import { helperTools, withHelpers, withoutHelpers } from "../tenant/helpers.mjs";
import { loadTenant } from "../tenant/tenant.mjs";
import { lendingVoice } from "../tenant/own-voice.mjs";
import { librechatConfigFile, librechatLoginFile, tenantDir } from "../tenant/tenant-dir.mjs";
import { textIn } from "./tenant-text.mjs";
import { agentModelFields, agentToolKeys, offeredToolKeys } from "../providers/model-providers.mjs";
import { BASE_AGENT_CATEGORY, renderBasePrompt, renderPrompt } from "./render-prompt.mjs";
import { skillsDirFor, skillsHomeFor } from "../tenant/skills-dir.mjs";
import { readTeamSkillScopes, skillIdsByVoice } from "../tenant/skills-scope.mjs";
import { headSkillScopes } from "../tenant/skill-trees.mjs";
import { ALL_TOOLS_PIN, isOpenEnded, isOthersConnector, isPinnedPersonal } from "../shared/open-ended-server.mjs";
import { BROWSER_UA, headSession, headSessionFile } from "../tenant/head-session.mjs";
import { headAgents, SYNC_HEADERS } from "../shared/head-agents.mjs";
import { toolReader } from "../tenant/head-tools.mjs";
import { clientsDir } from "../tenant/install.mjs";
import { isOutsideServer, probeServer, readOutages, writeOutages } from "../cli/lib/outside-servers.mjs";
import { liveServers } from "../tenant/assignment-tools.mjs";
import { reportToolContracts } from "../tenant/tool-contracts.mjs";
import { toolWords } from "../shared/tool-pattern.mjs";
import { isWatchedServer, needsLooking, observe, readWatch, summaryOf, updateWatch } from "../shared/tool-watch.mjs";

// The tenant this run syncs: `VERA_TENANT_DIR` (what `veractl sync` sets), else
// `VERA_TENANT` under the tenants root. A second tenant is a second directory there, not a
// second copy of this script.
const TENANT_DIR = tenantDir();
const MEASUREMENTS_PATH = join(TENANT_DIR, "measurements.json");

const declared = loadTenant(TENANT_DIR);
// With each voice's helpers (`helpers.mjs`): synced and shared like a voice, never offered in the picker.
let tenant = withHelpers(declared);
// The product's own head skills are in each eligible voice's allowlist next to the team's, so a
// tenant that turns the skills feature off but keeps the product trees still gets a `selected` list. A person's library skills are in no allowlist.
const SKILL_SCOPE = tenant.features.skills || tenant.skillTrees.head
  ? skillIdsByVoice(
      // The team's skills (`<working copy>/team`) go to every voice.
      [...(tenant.features.skills ? readTeamSkillScopes(skillsDirFor(tenant, skillsHomeFor()), declared.voices.map((v) => v.id)) : []), ...headSkillScopes(declared)],
      declared.voices.map((v) => v.id),
    )
  : null;

const BASE = process.env.LIBRECHAT_URL ?? "http://127.0.0.1:3080";
// The rendered config this script edits: `LIBRECHAT_CONFIG` (`veractl sync` sets it), else the
// `librechat.yaml` `veractl render` wrote in the tenant's state dir (the art it uploads is
// generated straight from `TENANT_DIR`, see `ensureAvatar` below).
const CONFIG = librechatConfigFile(tenant.id);
// The compose project of that state dir, for the one `docker compose exec` that parses a config.
const COMPOSE_ARGS = ["compose", "-f", join(dirname(fileURLToPath(import.meta.url)), "..", "..", "deploy", "compose", "compose.yml"), "--project-directory", dirname(CONFIG), "--env-file", join(dirname(CONFIG), "compose.env")];
// Which LibreChat agent carries which voice, remembered across renders. The rendered
// `librechat.yaml` is regenerated from the tenant with empty `agent_id`s, so it cannot be the
// only memory of the mapping: without this file the first sync after a render would look the
// voice up by label and, after a rename, create a second agent.
// Lives next to the config, in the state dir, never in a repo.
const AGENTS_STATE = process.env.VERA_AGENTS_STATE ?? join(dirname(CONFIG), "agents.json");
const rememberedAgents = existsSync(AGENTS_STATE) ? JSON.parse(readFileSync(AGENTS_STATE, "utf8")) : {};
// The helper agents this sync created, `{ "<helper id>": "<agent id>" }`: the only agents it ever deletes, when their helper is no longer derived.
const HELPERS_STATE = join(dirname(AGENTS_STATE), "helper-agents.json");
const helperAgents = existsSync(HELPERS_STATE) ? JSON.parse(readFileSync(HELPERS_STATE, "utf8")) : {};
const CREDS = librechatLoginFile(tenant.id);

const MAX_CONTEXT = Number(process.env.VERA_MAX_CONTEXT ?? tenant.models.defaults.maxContextTokens);
const MAX_OUTPUT = Number(process.env.VERA_MAX_OUTPUT ?? tenant.models.defaults.maxOutputTokens);

// The corpus's own guard (2026-09-15). Once the corpus drafts and calls a
// NAMED write tool in the same turn, trusting `endpoints.agents.toolApproval` to be the actual
// pause, a config with that policy off deploys a prompt whose only confirmation was never real:
// no prose "confermi?" (the corpus stopped asking one), and no structural card either. So this
// runs before the voices loop below renders that prompt and PATCHes it onto a live agent, on
// every invocation and not only `--write`: the render+PATCH is unconditional, so the hazard is
// too. Same class as `enforceCeiling` (refuse and touch nothing) rather than a warning that
// scrolls past.
//
// It is also the reason a client voice is allowed to act at all: every voice this script writes
// inherits this same endpoint-level policy and cannot override it (LibreChat resolves
// `toolApproval` from the endpoint, not the agent), so the pause that makes a client-facing
// write survivable holds on every voice, not on a prompt's promise.
function enforceToolApprovalEnabled(configPath) {
  let enabled;
  try {
    enabled = toolApprovalEnabled(readFileSync(configPath, "utf8"));
  } catch (err) {
    throw new Error(`could not check endpoints.agents.toolApproval.enabled in ${configPath}: ${err.message}`);
  }
  if (!enabled) {
    throw new Error(
      `refusing to sync: endpoints.agents.toolApproval.enabled is not true in ${configPath}, but this tenant's ` +
      `own prompt (${join(TENANT_DIR, "prompts", "surfaces.md")}) drafts and calls a named write tool in the ` +
      `same turn, trusting the structural pause to be the confirmation. Turning the policy off with ` +
      `that prompt live means a send goes out with no confirmation at all. Fix the config, or soften the prompt ` +
      `back to its own prose confirmation first.`,
    );
  }
}
enforceToolApprovalEnabled(CONFIG);

// How far a server's cost may move before it is worth a line of output. Below this a release
// that reworded a description is noise; above it, something changed that the eager set should
// be re-audited against.
const COST_DRIFT = 0.1;

// The measured baseline: tool count and, where a schema is readable, the budget-token cost per
// server. This used to be a hardcoded constant (`EXPECT`); it is now data the sync itself keeps
// current, because a measurement is not something to hand-author and then forget to update.
// Missing on a fresh tenant (no file yet, or a server neither side has ever measured): not
// fatal, just unaudited, and every server's real figures are still computed and printed below
// regardless. `--record` is what persists them back to disk.
let MEASURED = {};
try {
  MEASURED = JSON.parse(readFileSync(MEASUREMENTS_PATH, "utf8"));
} catch (err) {
  if (err.code !== "ENOENT") throw err;
}
// Measured costs of tools no probe can read (a per-user OAuth server), data of this tenant.
const TOOL_COSTS = loadToolCosts(TENANT_DIR);
const RECORD = process.argv.includes("--record");
const measuredNow = {};

// Puts a voice's own subagent children before it. A tenant file lists voices in whatever order
// reads best for a person (its root persona first); this script still needs children synced,
// and therefore holding a real agent id, before the parent that names them can be written.
function orderVoices(voices) {
  const byId = new Map(voices.map((v) => [v.id, v]));
  const ordered = [];
  const seen = new Set();
  function visit(voice) {
    if (seen.has(voice.id)) return;
    for (const childId of voice.subagents?.childVoices ?? []) {
      const child = byId.get(childId);
      if (child) visit(child);
    }
    seen.add(voice.id);
    ordered.push(voice);
  }
  for (const voice of voices) visit(voice);
  return ordered;
}
// The agent record and the picker spec carry one language each (the tenant's default), and the
// record is what the model's own prompt is built from, so it never changes per reader. The other
// languages reach a person through `TENANT_TEXTS`, which the head's client lays over the record's
// name and description by the voice's id (`docs/develop/head/language.md`).
const inSyncOrder = () => orderVoices(
  tenant.voices.map((voice) => ({ ...voice, label: textIn(tenant, voice.label), description: textIn(tenant, voice.description) })),
);

let LIFE = new Map();

// Ask a server for its tools (`head-tools.mjs`: an empty answer is followed by a reinitialize and a second look, and an empty server stops
// the sync rather than writing a set with its tools stripped), drop the denied ones in `resolveLife`, and keep the rest as agent tool keys
// (`<tool>_mcp_<server>`, which is the form an agent stores; `/api/mcp/tools` returns bare names grouped by server).

// The servers outside the installation that do not answer (`outside-servers.mjs`), what the last sync recorded of them and of the lists it read.
const RECORDED = readOutages(dirname(CONFIG));
/** name -> { since, reason } */
const down = {};
/** name -> { tool: budget tokens or null }, of every outside server */
const seen = {};
const isDownKey = (key) => Object.keys(down).some((name) => key.endsWith(`_mcp_${name}`));
/** The name a held "every tool" pin reads as once its server's suffix is taken off. */
const PIN_HELD = ALL_TOOLS_PIN.slice(0, -"_mcp_".length);

/** Every tool key the voices' agents hold now, read once and only when a server does not answer. */
let held;
async function readHeld(headers, agentIds) {
  const keys = new Set();
  for (const id of agentIds) {
    const res = await fetch(`${BASE}/api/agents/${id}/expanded`, { headers });
    if (res.status === 404) continue;
    if (!res.ok) throw new Error(`reading what agent ${id} holds answered ${res.status}, so its tools cannot be kept`);
    for (const key of (await res.json()).tools ?? []) keys.add(key);
  }
  return keys;
}

/**
 * The tools of a server that does not answer, by the server's own names: the ones the agents hold of it, else the last list a sync read. A
 * tool nobody has seen is not in either. `pinned` says an agent holds the server's "every tool" pin, which is no name of a tool.
 */
async function knownTools(server, headers, agentIds) {
  const suffix = `_mcp_${server.name}`;
  held ??= readHeld(headers, agentIds);
  const onAgents = [...(await held)].filter((key) => key.endsWith(suffix)).map((key) => key.slice(0, -suffix.length));
  const named = onAgents.filter((name) => name !== PIN_HELD);
  return { names: named.length ? named : Object.keys(RECORDED.tools[server.name] ?? {}), pinned: onAgents.length > named.length };
}

// Resolves `LIFE`: for every server the tenant defines, ask it what it mounts, apply whichever
// voice's own deny- or keep-list names that server, price the survivors, and hand the resulting
// keys to every voice that mounts it. A server no voice mounts is a dead one, exactly the
// failure this function refuses to write silently: it would cost nothing today, but a
// mistyped mount elsewhere pointing at it would be unreachable from every agent with nothing to
// notice it by.
//
// Servers are processed in the order the tenant file lists them, not grouped by voice: that
// order is this function's own console output, one line per server, and reordering the tenant
// file reorders that output. A voice's own `keep` takes priority over a `deny` for the same
// server (memory's allowlist shape is the one exception to every other server's denylist
// shape); when more than one voice mounts a server, they must agree on its allow/deny list,
// which today is always true since no server is shared.
async function resolveLife(headers, costs, listed, agentIds, unread) {
  // One reader for every server: the head answers them all at once.
  const toolsOf = toolReader({ base: BASE, headers });
  const life = new Map(tenant.voices.map((v) => [v.id, []]));
  for (const server of liveServers(tenant)) {
    const owners = tenant.voices.filter((v) => v.servers.includes(server.name));
    if (!owners.length) {
      throw new Error(`${server.name} is a defined server but no agent mounts it: it would be silently unreachable from every agent`);
    }
    const keepOwners = owners.filter((v) => v.keep[server.name]);
    const denyOwners = owners.filter((v) => v.deny[server.name] !== undefined);
    if (new Set(keepOwners.map((v) => JSON.stringify(v.keep[server.name]))).size > 1) {
      throw new Error(`${server.name}: its owning agents disagree on its allowlist`);
    }
    if (new Set(denyOwners.map((v) => JSON.stringify(v.deny[server.name]))).size > 1) {
      throw new Error(`${server.name}: its owning agents disagree on its denylist`);
    }
    const keepList = withGateTools(keepOwners[0]?.keep[server.name], server);
    const denyList = denyOwners[0]?.deny[server.name] ?? [];
    // A connector a person added for themselves is reached by that person alone, the sync account included, so its tools cannot be listed here and asking
    // would only wait out three attempts and stop the sync. Its voices mount the pin, as for a connector each person signs in to. The sync account's own
    // connectors are listed like shared ones (`isOthersConnector`).
    if (isOthersConnector(server, email)) {
      if (!isPinnedPersonal(server, keepOwners, denyOwners)) {
        throw new Error(`${server.name} is a connector of ${server.owner}, reached by them alone, so its tools cannot be listed here: it is mounted as a whole, asking first for every tool nobody classified (gateUnclassified), and no agent narrows it by name`);
      }
      const pin = `${ALL_TOOLS_PIN}${server.name}`;
      measuredNow[server.name] = { tools: 0 };
      console.log(`${server.name}: all of its tools (a pin; a connector of ${server.owner}, listed by their own connection) -> ${owners.map((v) => v.id).join("+")}`);
      for (const owner of owners) life.get(owner.id).push(pin);
      continue;
    }
    const openEnded = isOpenEnded(server, keepOwners, denyOwners);
    const outside = isOutsideServer(server, tenant);
    let verdict;
    const silent = async () => (verdict = await probeServer(server, tenant, clientsDir())).state === "down";
    let tools;
    let failure = null;
    try {
      const back = outside && Boolean(RECORDED.down[server.name]) && !(await silent()) && verdict.state === "up";
      tools = await toolsOf(server.name, outside ? { down: silent, back } : undefined);
      // The head may still list a server that just went down, from memory, while its schemas could not be read: that is an outage too.
      if (outside && tools && unread.has(server.name) && (await silent())) tools = null;
    } catch (err) {
      failure = err;
    }
    // A refusal is said as one, and stops the sync even where the head still lists the tools from memory.
    if (verdict?.state === "refused") failure = new Error(`${server.name} refused our key (${verdict.reason})${failure ? `: ${failure.message}` : ""}`, { cause: failure });
    if (outside && !failure) {
      if (tools === null) {
        const since = RECORDED.down[server.name]?.since ?? new Date().toISOString();
        down[server.name] = { since, reason: verdict.reason };
        seen[server.name] = RECORDED.tools[server.name] ?? {};
        const { names, pinned } = await knownTools(server, headers, agentIds);
        tools = names;
        // The pin lets every tool of the server through, so it is kept or mounted only where it still may be: never past a new deny or keep list.
        // Elsewhere a server with nothing on record is the one the change mounts for the first time, which fails.
        if (openEnded && (pinned || names.length === 0)) failure = new Error(`${server.name} does not answer (${verdict.reason})`);
        else if (names.length === 0) {
          throw new Error(`${server.name} does not answer (${verdict.reason}) and there is no list of its tools on record (no agent holds one and no sync ever read one): the change that mounts it can be applied once it answers. Nothing was written`);
        }
      } else {
        seen[server.name] = Object.fromEntries(tools.map((name) => [name, costs[`${name}_mcp_${server.name}`]?.estimate ?? RECORDED.tools[server.name]?.[name] ?? null]));
        if (RECORDED.down[server.name]) console.log(`${server.name} answers again (it had not since ${RECORDED.down[server.name].since}): its tools are read from it`);
      }
    }
    if (failure) {
      if (!openEnded) throw failure;
      // A connector each person signs in to, added from Settings: the sync account has not signed in to it, so its tools cannot
      // be listed here, and refusing to sync would leave the whole installation on its last voices for want of one sign-in. Its voices mount the
      // server's pin instead (the head expands it, at run time, into the tools of the connection of whoever is asking), which is safe only because the
      // server asks first for every tool nobody classified (`gateUnclassified`) and no voice narrows it by name.
      const pin = `${ALL_TOOLS_PIN}${server.name}`;
      const why = down[server.name] ? `it does not answer (${down[server.name].reason}), since ${down[server.name].since}` : "the sync account has not signed in to it";
      console.warn(`warning: ${server.name}: ${why}, so its tools are not listed here; its agents mount all of its tools through the server pin, and a tool nobody classified asks first`);
      measuredNow[server.name] = { tools: 0 };
      console.log(`${server.name}: all of its tools (a pin, listed by each person's own sign-in) -> ${owners.map((v) => v.id).join("+")}`);
      for (const owner of owners) life.get(owner.id).push(pin);
      continue;
    }
    const unanswered = down[server.name];
    if (!unanswered) listed[server.name] = tools.map((name) => ({ name, readOnly: costs[`${name}_mcp_${server.name}`]?.readOnly }));
    let kept, deniedCount;
    if (keepList) {
      const keyOf = (t) => `${t}_mcp_${server.name}`;
      const stale = keepList.filter((k) => !tools.some((t) => keyOf(t) === k));
      if (!unanswered && stale.length) console.warn(`warning: ${server.name} no longer exposes ${stale.join(", ")} (the keep-list entry may be a rename), check before trusting it`);
      kept = tools.filter((t) => keepList.includes(keyOf(t)));
      deniedCount = tools.length - kept.length;
    } else {
      // A tool a voice may not have stays away from it when its maker writes the name another way.
      const denied = (tool) => denyList.some((d) => d === tool || toolWords(d) === toolWords(tool));
      const stale = denyList.filter((d) => !tools.some((tool) => d === tool || toolWords(d) === toolWords(tool)));
      if (!unanswered && stale.length) console.warn(`warning: ${server.name} no longer exposes ${stale.join(", ")} (the denylist entry may be a rename), check before trusting it`);
      kept = tools.filter((t) => !denied(t));
      deniedCount = tools.length - kept.length;
    }
    const expect = MEASURED[server.name];
    if (unanswered) {
      const next = tenant.features.settings ? "the Settings service asks it again every few minutes and syncs by itself once it answers" : "the next `veractl up`, `apply` or update reads its true list";
      console.warn(`warning: ${server.name} does not answer (${unanswered.reason}), since ${unanswered.since}: its agents keep the ${kept.length} tools they had of it and no tool it may have added since is mounted; ${next}`);
      if (expect) measuredNow[server.name] = expect;
      for (const owner of owners) life.get(owner.id).push(...kept.map((t) => `${t}_mcp_${server.name}`));
      continue;
    }
    if (expect == null) {
      console.warn(`warning: ${server.name} has no measurement on record; run with --record once ${kept.length} tools looks right`);
    } else if (kept.length !== expect.tools) {
      console.warn(`warning: ${server.name} mounts ${kept.length} tools, expected ${expect.tools}: the server's set changed, review and update its measurements.json entry`);
    }
    // The cost of the kept set, which is the dimension a count cannot see.
    const keys = kept.map((t) => `${t}_mcp_${server.name}`);
    const cost = keys.reduce((a, k) => a + (costs[k]?.estimate ?? 0), 0);
    const measurable = keys.filter((k) => costs[k]).length;
    if (expect?.cost != null && measurable === keys.length) {
      const drift = cost / expect.cost - 1;
      if (Math.abs(drift) > COST_DRIFT) {
        console.warn(`warning: ${server.name} schemas now cost ${cost.toLocaleString()} budget tokens, expected ${expect.cost.toLocaleString()} (${(drift * 100).toFixed(0)}%): re-audit the eager set and update its measurements.json entry`);
      }
    }
    measuredNow[server.name] = { tools: kept.length, ...(measurable === keys.length ? { cost } : {}) };
    const shown = measurable === keys.length ? `${cost.toLocaleString()} tokens` : `${cost.toLocaleString()}+ tokens, ${keys.length - measurable} unreadable`;
    console.log(`${server.name}: ${kept.length} of ${tools.length} mounted, ${deniedCount} denied, ${shown} -> ${owners.map((v) => v.id).join("+")}`);
    for (const owner of owners) life.get(owner.id).push(...keys);
  }
  return life;
}

// Who may see each voice's agent (`voice-sharing.mjs`). On a multi-user installation a voice is shared, as a
// viewer, with the head roles whose people hold it and taken back from every other role; a one-user installation takes
// back whatever a multi-user run shared. Without a share a member is refused every agent (measured 2026-10-20: an empty
// picker, 403 on the agent); with a share for every role a member read the client voices' prompts.
async function shareWithMembers(agent, voice, headers) {
  if (!agent._id) throw new Error(`${voice.label}: the head answered without the agent's _id, so who may see it cannot be set`);
  // A voice of one person is shared with that person's head user alone, so the head user is looked up by email and any other user the agent carries is taken back.
  let owned = {};
  const owner = voiceOwner(tenant, voice.id);
  if (owner !== null) {
    const user = await findUserByEmail(BASE, headers.authorization.replace(/^Bearer /, ""), owner);
    if (!user) throw new Error(`${voice.label}: its owner ${owner} has no account in the head yet, so the agent cannot be shared with them`);
    const current = await fetch(`${BASE}/api/permissions/agent/${agent._id}`, { headers });
    if (!current.ok) throw new Error(`${voice.label}: reading who holds it answered ${current.status}`);
    const principals = (await current.json()).principals ?? [];
    owned = { ownerUserId: user._id ?? user.id, staleUsers: principals.filter((p) => p.type === "user").map((p) => p.id) };
  }
  const res = await fetch(`${BASE}/api/permissions/agent/${agent._id}`, { method: "PUT", headers, body: JSON.stringify(voiceSharing(tenant, voice.id, owned)) });
  if (!res.ok) throw new Error(`${voice.label}: setting who may see it answered ${res.status} ${(await res.text()).slice(0, 200)}`);
}

// What a tool costs where no schema can be read: the tenant's measured figures, and what the last sync recorded of a server that does not answer now.
let known = TOOL_COSTS;

// The guard. An assistant whose context is full of tool definitions does not crash:
// it quietly stops being able to answer, which is what an empty message budget was. So the
// eager cost is computed BEFORE anything is written, and over the ceiling this throws with
// the expensive tools named rather than writing an agent that is over.
function enforceCeiling(voice, eagerKeys, costs, ownTools, ceiling) {
  const { total, perTool, unmeasured: unpriced } = estimateSet(eagerKeys, costs, known, ownTools);
  // A tool of a server that does not answer keeps its place with no price, where no earlier sync recorded one: it was on the agent already.
  const unmeasured = unpriced.filter((key) => !isDownKey(key));
  if (unpriced.length > unmeasured.length) console.warn(`warning: ${voice}: ${unpriced.filter(isDownKey).join(", ")} not priced while its server does not answer, so the total below leaves it out`);
  if (unmeasured.length) {
    // Never silently lower the total: an unmeasured tool is a hole in exactly the direction
    // that lets the ceiling be crossed.
    throw new Error(`${voice}: cannot price ${unmeasured.join(", ")}. Add the measured figure to the tenant's tool-costs.json (read it from 'node tool-cost.mjs --budget') before syncing`);
  }
  const pct = ((total / ceiling) * 100).toFixed(0);
  if (total > ceiling) {
    const worst = perTool.slice(0, 8).map((t) => `  ${String(t.cost).padStart(6)}  ${t.key}`).join("\n");
    throw new Error(
      `${voice}: the eager set costs ${total.toLocaleString()} budget tokens, over the ceiling of ${ceiling.toLocaleString()}.\n` +
      `Nothing was written. Defer something, or raise the ceiling deliberately in the tenant file, with the reasoning that justifies it.\n` +
      `The most expensive eager tools:\n${worst}`,
    );
  }
  console.log(`${voice}: ${eagerKeys.length} eager tools, ${total.toLocaleString()} of ${ceiling.toLocaleString()} budget tokens (${pct}%)`);
  return total;
}

const creds = readFileSync(CREDS, "utf8");
const email = creds.match(/^email:\s*(.+)$/m)?.[1]?.trim();
const password = creds.match(/^pass:\s*(.+)$/m)?.[1]?.trim();
if (!email || !password) throw new Error(`no credentials in ${CREDS}`);

// One session for every process of a run and the next (`head-session.mjs`): the head limits sign-ins, and a few applies in a row used to reach it.
const { token } = await headSession({ base: BASE, email, password, file: headSessionFile(CREDS), log: console.log });

// LibreChat rejects any request whose user-agent does not look like a normal desktop client
// (`uaParser` middleware answers `{"message":"Illegal request"}` and scores a violation), so a
// script has to look like one.
const H = {
  authorization: `Bearer ${token}`,
  "content-type": "application/json",
  "user-agent": BROWSER_UA,
  ...SYNC_HEADERS,
};

// The schemas, read from the servers themselves, because only their real size can price the
// eager set. Anything unreachable is reported by name: a missing server would otherwise make
// every total smaller, which is the wrong direction for a ceiling to be wrong in.
const { tools: COSTS, unreachable } = await collectSchemas();
for (const u of unreachable) console.warn(`warning: ${u.server} schemas unreadable (${u.reason}); its eager tools are priced from the tenant's tool-costs.json`);

// The sync account sees every agent, the ones people made for themselves (`agent_own_`) included: none of those is ever a voice.
const agents = (await headAgents({ base: BASE, headers: H })).filter((a) => !a.id.startsWith("agent_own_"));
const byName = new Map(agents.map((a) => [a.name, a]));
const byId = new Map(agents.map((a) => [a.id, a]));

// The identity of a voice is the `agent_id` already written in `librechat.yaml`, keyed by the
// spec's `name`, which is the voice's stable id (`chat`, `acme`, ...), never its label: a
// label is editable in the UI and in the tenant file, and a rename once caused this script to
// create a second agent because neither the current nor the previous label matched anything it
// knew to look for (caught in dry run, 2026-09-17). Reading the id back
// from the file keyed by the voice id makes any rename a no-op instead of a fork.
const idInConfig = new Map(
  [...readFileSync(CONFIG, "utf8").matchAll(/- name: (?:'([^']+)'|"((?:[^"\\]|\\.)*)")[\s\S]{0,800}?agent_id: (?:'([^']+)'|"([^"]+)")/g)]
    .map((m) => [JSON.parse(`"${(m[1] ?? m[2] ?? "").replace(/"/g, '\\"')}"`), m[3] ?? m[4]]),
);

/** The agent this sync writes for `voice`, when there is one. A helper is only ever the agent this sync made for it: one found by its name may be somebody's own, and it would be deleted later. */
const agentOf = (voice) =>
  voice.helperOf
    ? byId.get(helperAgents[voice.id])
    : (byId.get(rememberedAgents[voice.id]) ?? byId.get(idInConfig.get(voice.id)) ?? byId.get(idInConfig.get(voice.label)) ?? byName.get(voice.label));

// What each server lists now, whole: the rules of the tenant file are compared with it (`shared/tool-watch.mjs`).
const LISTED = {};
LIFE = await resolveLife(H, COSTS, LISTED, new Set(inSyncOrder().flatMap((voice) => agentOf(voice)?.id ?? [])), new Set(unreachable.map((u) => u.server)));
known = { ...Object.fromEntries(Object.entries(seen).flatMap(([name, prices]) => Object.entries(prices).filter(([, cost]) => cost !== null).map(([tool, cost]) => [`${tool}_mcp_${name}`, cost]))), ...TOOL_COSTS };
// A helper that came out with no tool (all its voice could read is behind each person's own sign-in) is not made; one made before is deleted below.
tenant = withoutHelpers(
  tenant,
  new Set(tenant.voices.filter((voice) => voice.helperOf && helperTools(tenant, voice, offeredToolKeys(tenant, voice, LIFE.get(voice.id) ?? [])).length === 0).map((voice) => voice.id)),
);

// Art is generated from the tenant file, not hand-edited:
// `src/render/brand/render-avatars.mjs`'s `renderAvatars` writes `<tenantDir>/build/
// avatars/<voice>.svg` and `.png` (512, what LibreChat is given, since it stores an uploaded
// raster and does not rasterise anything itself) from `voices[].avatar` and `brand.palette`.
// Regenerate after a tenant file edit, then re-run with `--avatars`.
//
// The upload path is NOT under `/api/agents`: that router is mounted at
// `/api/files/images/agents/:agent_id/avatar`, and the obvious URL answers a plain 404.
async function ensureAvatar(agent, voice, headers, force) {
  const file = join(TENANT_DIR, "build", "avatars", `${voice.id}.png`);
  if (!existsSync(file)) return agent.avatar?.filepath ?? null;
  if (agent.avatar?.filepath && !force) return agent.avatar.filepath;
  const fd = new FormData();
  fd.append("file", new Blob([readFileSync(file)], { type: "image/png" }), `${voice.id}.png`);
  fd.append("agent_id", agent.id);
  const r = await fetch(`${BASE}/api/files/images/agents/${agent.id}/avatar`, {
    method: "POST",
    headers: { authorization: headers.authorization, "user-agent": headers["user-agent"], ...SYNC_HEADERS },
    body: fd,
  });
  if (!r.ok) throw new Error(`avatar ${voice.id}: ${r.status} ${(await r.text()).slice(0, 200)}`);
  const updated = await r.json();
  return updated.avatar?.filepath ?? null;
}

// A bare invocation used to PATCH the live agents anyway, which made the safe-looking call the
// dangerous one: three agents can be working in a deployment at once, and a run meant as "let
// me see how the denylist resolves" can silently rewrite the ones others are measuring,
// invalidating their baselines with nothing to notice it by. So now the flag means
// what it says: without it nothing is written anywhere, and every check still runs, because a
// check that only fires on write is a check that never stops a mistake before it is made.
const WRITE = process.argv.includes("--write");

const synced = [];
const promptTexts = [];
for (const voice of inSyncOrder()) {
  // The websearch server's `web_search` is offered only to a voice whose model cannot search the web itself.
  const offered = helperTools(tenant, voice, offeredToolKeys(tenant, voice, LIFE.get(voice.id) ?? []));
  // A voice that spawns children: their ids are read from `synced`, which this loop
  // has already filled in by the time it reaches a parent, since `inSyncOrder` guarantees
  // children come first. Resolved BEFORE pricing, not after, because whether the spawn tool
  // exists on this agent at all (see `ownTools` below) depends on whether this resolves to a
  // real config. Left unresolved (not thrown) when a child has no id yet, which only happens
  // on the very first ever dry run before either child agent exists: the preview below then
  // says so instead of pretending the wiring already works.
  let subagents;
  if (voice.subagents) {
    const childIds = voice.subagents.childVoices.map((childId) => {
      const child = synced.find((s) => s.id === childId);
      if (!child) throw new Error(`${voice.label}: child agent "${childId}" must appear earlier than its parent in the tenant's agents`);
      return child.agentId;
    });
    if (childIds.every(Boolean)) {
      subagents = { enabled: true, allowSelf: voice.subagents.allowSelf, agent_ids: childIds };
    } else if (WRITE) {
      throw new Error(`${voice.label}: ${voice.subagents.childVoices.join("/")} has no id yet even under --write; children must sync before their parent`);
    }
  }
  // What it holds, loads and asks with (`voice-tools.mjs`); a code reader that does not fit is left out rather than failing the sync.
  const { mounted, eager, asking, noRoom } = voiceTools(voice, offered, { costs: COSTS, known, subagents, reader: tenant.servers.some(isCodeReaderService) });
  if (noRoom) console.log(`${voice.id}: the code reader does not fit under its ceiling of ${voice.ceiling.toLocaleString("en-US")}, so it is left without it (raise voices[].ceiling to give it the reader)`);
  if (voice.asks && !asking.asks) console.log(`${voice.id}: ask_user_question and present do not fit under its ceiling of ${voice.ceiling.toLocaleString("en-US")}, so it is left without them (raise voices[].ceiling to give it both)`);
  // Before the PATCH, deliberately: an agent that is over the ceiling would already be the
  // live one by the time a check after the write noticed.
  enforceCeiling(voice.id, eager, COSTS, asking.ownTools, voice.ceiling);
  // The head loads these per delegated run (`loadedWhenDelegated`), so the eager set above and its ceiling do not hold them: said, with their price.
  const extra = delegatedExtras(tenant, voice, { mounted, eager, costs: COSTS, known });
  if (extra) console.log(`${voice.id}: delegated, it also holds ${extra.keys.join(", ")} from its first step, outside its ceiling: ${extra.total.toLocaleString("en-US")} more budget tokens${extra.unmeasured.length ? ` (${extra.unmeasured.join(", ")} not priced)` : ""}`);
  const agentTools = agentToolKeys(asking, mounted);
  // After the fit, so the prompt never names a tool this agent was left without.
  const instructions = renderPrompt(tenant, voice.id, { tenantDir: TENANT_DIR, asks: asking.asks });
  promptTexts.push({ where: `prompt of ${voice.id}`, text: instructions });
  const body = {
    name: voice.label,
    description: voice.description,
    // A voice's helper is delegated to, never picked: the head's agent lists leave this category out.
    ...(voice.helperOf ? { category: "helper" } : {}),
    // The provider LibreChat expects for this voice's model (`models.providers`), the model id, and the parameters: the
    // window on every provider, `web_search` on an agent whose model searches the web itself (`agentModelFields`).
    ...agentModelFields(tenant, voice, { maxContextTokens: MAX_CONTEXT, maxOutputTokens: MAX_OUTPUT }),
    instructions,
    tools: agentTools,
    // Everything not in this voice's own eager set is discovered through `tool_search` instead
    // of being described up front. The key is the tool id exactly as it appears in `tools`.
    // Everything not in the eager set is deferred; `describeIntent` decides where the `intent` parameter goes (`tool-options.mjs`).
    tool_options: buildToolOptions(voice, mounted, eager),
    // Always said: a PATCH that leaves it out keeps the voices the agent delegated to before.
    subagents: subagents ?? { enabled: false, allowSelf: false, agent_ids: [] },
    // The structural skill scope. `selected` with this voice's own ids, never the
    // default `all`: an empty list under `selected` is an empty catalog, not everyone's skills.
    // `skills` service keeps the same field in step between syncs, from the same helper.
    // The reading helper only reads: with skills off the head gives it no skill and none of the tools that write one (`create_file`, `edit_file`).
    ...(voice.helperKind === "reading"
      ? { skills_enabled: false, skills_scope: "selected", skills: [] }
      : SKILL_SCOPE
        ? { skills_enabled: true, skills_scope: "selected", skills: SKILL_SCOPE[voice.helperOf ?? voice.id] ?? [] }
        : {}),
  };
  // Id from the config first (by voice id, then by label for a block written before the id
  // became the key), then the current label (`agentOf`).
  const found = agentOf(voice);
  if (!WRITE) {
    // `estimateSet`, not a sum over `COSTS`: an entry there is a schema object, not a number,
    // and the ceiling check already owns the one correct way to price a set.
    const { total } = estimateSet(eager, COSTS, known, asking.ownTools);
    // The list route returns `tools: []` for every agent, and the plain per-agent one none at all, so the live set has to come from the
    // expanded route or the diff is pure fiction.
    const live = found
      ? ((await (await fetch(`${BASE}/api/agents/${found.id}/expanded`, { headers: H })).json()).tools ?? [])
      : [];
    const added = agentTools.filter((t) => !live.includes(t));
    const removed = live.filter((t) => !agentTools.includes(t));
    console.log(
      `would ${found ? "update" : "create"} ${voice.label.padEnd(13)} ${found?.id ?? "(new)"}  ` +
        `${mounted.length} tools (+${added.length}/-${removed.length}), ` +
        `${eager.length} eager for ${total.toLocaleString("en-US")} tokens, ` +
        `prompt ${Math.round(instructions.length / 4)} tokens`,
    );
    if (added.length) console.log(`  + ${added.join("\n  + ")}`);
    if (removed.length) console.log(`  - ${removed.join("\n  - ")}`);
    if (voice.subagents) {
      console.log(`  subagents -> ${voice.subagents.childVoices.map((childId) => synced.find((s) => s.id === childId)?.agentId ?? "(pending, run --write first)").join(", ")} (allowSelf: ${voice.subagents.allowSelf})`);
    }
    synced.push({ ...voice, asks: asking.asks, agentId: found?.id ?? null, avatar: null, promptBytes: instructions.length, toolCount: mounted.length });
    continue;
  }
  const res = found
    ? await fetch(`${BASE}/api/agents/${found.id}`, { method: "PATCH", headers: H, body: JSON.stringify(body) })
    : await fetch(`${BASE}/api/agents`, { method: "POST", headers: H, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`${voice.label}: ${res.status} ${(await res.text()).slice(0, 200)}`);
  const agent = await res.json();
  // The avatar is uploaded once, not on every run: each POST writes a new timestamped file
  // under the user's image directory, so re-uploading unchanged art just leaks disk. Pass
  // `--avatars` after editing the SVG to replace it.
  const avatar = await ensureAvatar(agent, voice, H, process.argv.includes("--avatars"));
  await shareWithMembers(agent, voice, H);
  synced.push({ ...voice, asks: asking.asks, agentId: agent.id, avatar, promptBytes: instructions.length, toolCount: (agent.tools ?? []).length });
  rememberedAgents[voice.id] = agent.id;
  // At once, so a sync that fails further on still knows the helper it made and does not make a second one.
  if (voice.helperOf && helperAgents[voice.id] !== agent.id) {
    helperAgents[voice.id] = agent.id;
    writeFileSync(HELPERS_STATE, `${JSON.stringify(helperAgents, null, 2)}\n`);
  }
  console.log(
    `${found ? "updated" : "created"} ${voice.label.padEnd(13)} ${agent.id}  ` +
      `${(agent.tools ?? []).length} tools, prompt ${Math.round(instructions.length / 4)} tokens` +
      `${avatar ? "" : ", no avatar"}` +
      `${agent.subagents?.agent_ids?.length ? `, subagents -> ${agent.subagents.agent_ids.join(", ")}` : ""}`,
  );
}

// A helper whose switch was turned off, or whose voice lost what it was for, is deleted (its shares with it), after no voice names it any more.
for (const [id, agentId] of Object.entries(helperAgents)) {
  if (tenant.voices.some((voice) => voice.id === id)) continue;
  if (!WRITE) {
    console.log(`would delete the helper ${id} (${agentId})`);
    continue;
  }
  const res = await fetch(`${BASE}/api/agents/${agentId}`, { method: "DELETE", headers: H });
  if (!res.ok && res.status !== 404) throw new Error(`${id}: deleting its helper agent answered ${res.status} ${(await res.text()).slice(0, 200)}`);
  delete helperAgents[id];
  delete rememberedAgents[id];
  console.log(`deleted the helper ${id} (${agentId})`);
}

// The voices as the block lists them. Display order is the picker's, not the sync loop's: children have to sync before their
// parent, but a person reads top-to-bottom and expects their own everyday voice first, not last. `softDefault` alone already
// decides which voice a new chat opens on; this sort only fixes what is SEEN in the picker.
const listed = synced.filter((s) => !s.helperOf).sort((a, b) => (b.softDefault ? 1 : 0) - (a.softDefault ? 1 : 0));

// The base of the agents people make for themselves (`renderBasePrompt`): one hidden agent, shared with nobody, that the head
// reads and never runs. Written whether or not the head's `VERA_OWN_AGENTS` is on, which the sync cannot see: a base nobody
// reads costs nothing, and turning the switch on needs no second sync. Its lists leave its category out unless asked for it.
// One voice lends own agents its tools, skills and model (`lendingVoice`): the default, else the first of the tenant file
// that no other voice delegates to. The base names its agent among its subagents, switched off, and the head reads it there
// (`ownAgents.js`); switched off, it is nothing to a release that runs the base as an ordinary agent.
const lender = lendingVoice(declared);
const first = synced.find((s) => s.id === lender.id);
const baseInstructions = renderBasePrompt(tenant, first, { tenantDir: TENANT_DIR, asks: first.asks });
promptTexts.push({ where: "prompt of the base of people's own agents", text: baseInstructions });

/** Creates or updates the base, the one of this account; without `--write` it only says which. */
async function syncBase() {
  const me = await (await fetch(`${BASE}/api/user`, { headers: H })).json();
  const bases = await headAgents({ base: BASE, headers: H, query: `&category=${BASE_AGENT_CATEGORY}` });
  const found = bases.find((a) => a.author === (me.id ?? me._id));
  if (!WRITE) {
    console.log(`would ${found ? "update" : "create"} the base of people's own agents ${found?.id ?? "(new)"}, prompt ${Math.round(baseInstructions.length / 4)} tokens`);
    return;
  }
  const body = {
    name: "Base of personal agents",
    description: "The rules every agent a person made for themselves runs on. Not an agent to chat with.",
    category: BASE_AGENT_CATEGORY,
    ...agentModelFields(tenant, first, { maxContextTokens: MAX_CONTEXT, maxOutputTokens: MAX_OUTPUT }),
    instructions: baseInstructions,
    tools: [],
    tool_options: {},
    subagents: { enabled: false, allowSelf: false, agent_ids: [first.agentId] },
    skills_enabled: false,
    skills_scope: "selected",
    skills: [],
  };
  const res = found
    ? await fetch(`${BASE}/api/agents/${found.id}`, { method: "PATCH", headers: H, body: JSON.stringify(body) })
    : await fetch(`${BASE}/api/agents`, { method: "POST", headers: H, body: JSON.stringify(body) });
  if (!res.ok) throw new Error(`the base of people's own agents: ${res.status} ${(await res.text()).slice(0, 200)}`);
  console.log(`${found ? "updated" : "created"} the base of people's own agents ${(await res.json()).id}`);
}

// Rules that stopped matching and tools nobody sorted: named here, written for the head (which asks for them) only by a sync that writes.
const stateDir = dirname(CONFIG);
const before = readWatch(stateDir);
const watch = WRITE
  ? updateWatch({ stateDir, tenant, listed: LISTED })
  : { servers: Object.fromEntries(liveServers(tenant).filter((s) => isWatchedServer(s) && LISTED[s.name]).map((s) => [s.name, observe(before.servers[s.name], s, tenant.voices, LISTED[s.name])])) };
for (const [name, entry] of Object.entries(watch.servers)) {
  if (needsLooking(entry)) console.warn(`warning: ${name}: ${summaryOf(entry)}`);
}

// The skills and prompts that describe a tool as it no longer is, named and nothing else: the sync goes on (`tool-contracts.mjs`).
reportToolContracts({
  tools: COSTS,
  servers: tenant.servers.map((s) => s.name),
  prompts: promptTexts,
  productDir: join(dirname(fileURLToPath(import.meta.url)), "..", "..", "skills"),
  skillsDir: tenant.features.skills ? skillsDirFor(tenant, skillsHomeFor()) : null,
  stateFile: join(dirname(CONFIG), "tool-contracts.json"),
  write: WRITE,
});

if (RECORD) {
  writeFileSync(MEASUREMENTS_PATH, `${JSON.stringify(measuredNow, null, 2)}\n`);
  console.log(`recorded current measurements to ${MEASUREMENTS_PATH}`);
}

if (!WRITE) {
  await syncBase();
  console.log("\ndry run: nothing was written. No agent was PATCHed and librechat.yaml is untouched.");
  console.log("Pass --write to apply the agents and rewrite the modelSpecs block.");
  process.exit(0);
}

// The block is rewritten between markers rather than appended, so this stays idempotent and a
// hand edit anywhere else in the file survives.
const START = "# >>> generated by sync-agents.mjs, do not edit between the markers";
const END = "# <<< end generated modelSpecs";
const block = [
  START,
  "# The picker is the configuration surface: one pick sets the agent and the tool set together.",
  "# `enforce` is FALSE, and on purpose: a scheduled run posts `agent_id` with no `spec`, which",
  "# enforcement rejects behind a 200, so LibreChat's scheduler and this flag cannot both be on",
  "# (see interface.schedules). With modelSelect, presets and parameters all false the picker",
  "# still offers only these agents; what is gone is the hard stop on the API.",
  "modelSpecs:",
  "  enforce: false",
  "  prioritize: true",
  "  list:",
  // `JSON.stringify`, not `'${...}'`. YAML's double-quoted scalar is a superset of JSON's
  // string, so this is always valid, and it is the only form that survives an apostrophe: a
  // single-quoted YAML scalar closes at the first apostrophe inside it, which serves a broken
  // config with no crash and no visible error in the UI (`enforce: true` goes with it, so the
  // picker offers a bare model with none of the prohibitions).
  ...listed.flatMap((s) => [
    `    - name: ${JSON.stringify(s.id)}`,
    `      label: ${JSON.stringify(s.label)}`,
    `      description: ${JSON.stringify(s.description)}`,
    ...(s.softDefault ? ["      softDefault: true"] : []),
    // The picker draws `iconURL`, and it does not inherit the agent's avatar. The path carries
    // an upload timestamp, so it is written from what the API just returned rather than typed.
    ...(s.avatar ? [`      iconURL: ${JSON.stringify(s.avatar)}`] : []),
    "      preset:",
    // Mirrors the agent's own ceiling so the client shows the same number the server budgets
    // with. The value that decides anything is on the agent, in `model_parameters`.
    `        maxContextTokens: ${MAX_CONTEXT}`,
    "        endpoint: 'agents'",
    `        agent_id: ${JSON.stringify(s.agentId)}`,
  ]),
  END,
].join("\n");

let yaml = readFileSync(CONFIG, "utf8");
const re = new RegExp(`${START.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s\\S]*?${END.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
yaml = re.test(yaml) ? yaml.replace(re, block) : `${yaml.trimEnd()}\n\n${block}\n`;
// A config LibreChat cannot parse is served as an empty one, so the parse has to happen here,
// before the file is written, rather than being discovered as a missing picker.
try {
  console.log(`parsed ok, ${modelSpecCount(yaml)} specs`);
} catch (err) {
  throw new Error(`generated modelSpecs failed to parse: ${err.message}`);
}

writeFileSync(CONFIG, yaml);
writeFileSync(AGENTS_STATE, `${JSON.stringify(rememberedAgents, null, 2)}\n`);
writeFileSync(HELPERS_STATE, `${JSON.stringify(helperAgents, null, 2)}\n`);
writeOutages(dirname(CONFIG), { down, tools: seen });
console.log(`wrote the modelSpecs block into ${CONFIG} and the agent id -> head agent id map into ${AGENTS_STATE}`);
console.log(`restart the api for it to be read: docker ${COMPOSE_ARGS.join(" ")} restart api`);
// Last, once the voices are written down: a base that cannot be written stops nothing else, and still fails the sync.
await syncBase();
