// Which of the installation's connectors a connected machine of a person receives. The head's relay
// (`apps/librechat/api/server/routes/machinesRemote.js`, `/connectors`) asks this for the signed identity of the machine's person and
// answers from it, on every call, so a connector taken away or a role changed takes effect at once.
//
//   GET /v1/machine/connectors?machineId=   { connectors: [{ name, voices: [{ id, label, client, deny, keep }] }] }
//
// An app outside Vera (`/mcp`, docs/develop/outside-doors.md) asks the same of the person it signed in as, with no machine:
//
//   GET  /v1/outside/connectors   the same shape, whatever a connector's machine scope says, and never a database connector
//   POST /v1/outside/levels       { tools: [{ connector, name, annotations?, args? }] } -> { levels }: each tool's level of access
//                                 from outside (`tool-levels.mjs`); with `args`, that one call's
//
// A connector here is any server of the tenant file that is not one of the installation's own services (`isOwnService`: dispatch, skills,
// the memory mounts, a browser mount...: those keep their own doors on a machine), that the machine is in the scope of (`servers[].machines`), that the person reaches (`canReachServer`: a personal
// connector is its owner's alone, a shared one is the roles' `connectors`), and that at least one voice the person may use mounts. `voices`
// are those voices. `client` is the client a voice works for (`clientOfVoice`), or null for a voice that is the person's own: the client
// writes a connector mounted on a voice of the person's own for the whole machine, and one mounted only on a client's voices into the
// folders it maps to that client. `deny` and `keep` are what that voice's tool lists say of the connector: a tool no voice of the person
// holds is neither listed nor callable through the relay (`holdsTool`).
//
// Pure: no I/O.
import { canUseVoice, normalizeEmail } from "../../tenant/capabilities.mjs";
import { isLocalService, isMemoryServer, isOwnService } from "../../tenant/service-servers.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { toolWords } from "../../shared/tool-pattern.mjs";
import { isDatabaseServer } from "./connector-catalog/database.mjs";
import { CARD_WRITES } from "./connector-catalog/levels.mjs";
import { entryOf, listedFrom, toolLevel, googleFiles } from "./tool-levels.mjs";
import { changedOutside } from "../../shared/tool-watch.mjs";

const array = (value) => (Array.isArray(value) ? value : []);

/**
 * The client a voice works for (`voices[].client`), or null for a voice that is the person's own.
 * @param {object} tenant the loaded tenant
 * @param {string} voiceId
 * @returns {string | null}
 */
export function clientOfVoice(tenant, voiceId) {
  const voice = array(tenant?.voices).find((candidate) => candidate?.id === voiceId);
  return typeof voice?.client === "string" && voice.client ? voice.client : null;
}

/** A voice's label as one string: the text itself, else the English one, else the first language the map has. */
function labelOf(label, fallback) {
  if (typeof label === "string") return label;
  if (label !== null && typeof label === "object") return label.en ?? Object.values(label).find((text) => typeof text === "string") ?? fallback;
  return fallback;
}

/**
 * Whether a voice's tool lists hold `tool` of the connector `name`: its allowlist for the server when it has one (`keep` wins over `deny`, as
 * the agent sync reads them; the allowlist names tool KEYS, `<tool>_mcp_<server>`, the denylist bare tool names), else everything its denylist
 * does not name. `voice` is one entry of `connector.voices`.
 */
const voiceHolds = (voice, name, tool) => (voice.keep !== null ? voice.keep.includes(`${tool}_mcp_${name}`) || voice.keep.includes(tool) : !voice.deny.some((denied) => denied === tool || toolWords(denied) === toolWords(tool)));

/** Whether a tool of the connector is held by at least one of the voices that mount it: the rule for what the relay lists and lets through. */
export const holdsTool = (connector, tool) => connector.voices.some((voice) => voiceHolds(voice, connector.name, tool));

/**
 * Off a machine unless the file says otherwise: the web search, since a coding agent brings its own, and anything on the installation's own
 * address that it does not host for a person, so a service added to the installation is reachable from no machine until the file names it.
 */
const scopeOf = (server) => server.machines ?? (server.name === "websearch" || isLocalService(server) ? "none" : "all");

/** Whether the connector goes to the machine `machineId` of `email`. A call that names no machine is given only what every machine gets. */
function onMachine(server, email, machineId) {
  const scope = scopeOf(server);
  if (!Array.isArray(scope)) return scope === "all";
  return machineId !== null && scope.some((entry) => entry.slice(0, entry.indexOf("/")).toLowerCase() === email && entry.slice(entry.indexOf("/") + 1) === machineId);
}

/**
 * The connectors the machine `machineId` of `caller` (`{ email }`) has, in the tenant file's order.
 * @param {object} tenant the loaded tenant
 * @param {{ email?: string }} caller
 * @param {string | null} [machineId]
 * @returns {{ connectors: Array<{ name: string, voices: Array<{ id: string, label: string, client: string | null, deny: string[], keep: string[] | null }> }> }}
 */
export function machineConnectors(tenant, caller, machineId = null) {
  const email = normalizeEmail(caller?.email);
  return connectorsFor(tenant, email, (server) => onMachine(server, email, machineId), (server) => server.machines !== undefined, caller?.connectors);
}

/** Free SQL on somebody's system is offered to no app: by what the server is, since its tools cannot say what a statement does. */
export const isDatabaseConnector = (server) => isDatabaseServer(server) || entryOf(server)?.auth.kind === "database";

/**
 * The connectors an app signed in as `caller` may be served, before the levels the administrator and the person set.
 * @param {object} tenant the loaded tenant
 * @param {{ email?: string }} caller
 */
export const outsideConnectors = (tenant, caller) => connectorsFor(tenant, normalizeEmail(caller?.email), (server) => !isDatabaseConnector(server), (server) => server.outside !== undefined, caller?.connectors);

/**
 * The connectors `email` has, of those `wanted`. One no voice of the tenant mounts is theirs only where `unmountedToo` says so.
 * @param {(server: object) => boolean} wanted
 * @param {(server: object) => boolean} unmountedToo
 */
function connectorsFor(tenant, email, wanted, unmountedToo, teamConnectors) {
  const voices = array(tenant?.voices).filter((voice) => voice?.id && canUseVoice(tenant, email, voice.id));
  const connectors = [];
  for (const server of array(tenant?.servers)) {
    if (!server?.name || isOwnService(server) || isMemoryServer(server) || !canReachServer(tenant, { email, connectors: teamConnectors }, server.name) || !wanted(server)) continue;
    const mounting = voices
      .filter((voice) => array(voice.servers).includes(server.name))
      .map((voice) => ({
        id: voice.id,
        label: labelOf(voice.label, voice.id),
        client: clientOfVoice(tenant, voice.id),
        deny: array(voice.deny?.[server.name]),
        keep: Array.isArray(voice.keep?.[server.name]) ? voice.keep[server.name] : null,
      }));
    // A connector the file gives a scope (for a machine) or a level (for an app) is theirs even when no voice mounts it: every tool, under the person's own.
    // One mounted only on voices this person cannot use does not: those voices' limits would be passed over.
    const unmounted = !array(tenant?.voices).some((voice) => array(voice?.servers).includes(server.name));
    if (unmounted && unmountedToo(server)) mounting.push({ id: "machine", label: "Machine", client: null, deny: [], keep: null });
    if (mounting.length > 0) connectors.push({ name: server.name, voices: mounting });
  }
  return { connectors };
}

/**
 * @param {{ current: () => Promise<{ tenant: object | null }> }} options
 */
export function createMachineConnectors({ current, stateDir }) {
  const loaded = async () => (await current()).tenant;
  return {
    /** The connectors an app of the signed-in person may be served. */
    async listOutside(caller) {
      const tenant = await loaded();
      return tenant === null ? { connectors: [] } : outsideConnectors(tenant, caller);
    },
    /**
     * Each tool's level of access from outside; `never` for a connector that is not the caller's to be served, `unknown` for one
     * that no longer says of itself what was accepted (`digest`, `shared/tool-watch.mjs`).
     */
    async levels(caller, tools) {
      const tenant = await loaded();
      const mine = new Set(tenant === null ? [] : outsideConnectors(tenant, caller).connectors.map((connector) => connector.name));
      const servers = new Map(array(tenant?.servers).map((server) => [server.name, server]));
      const asked = array(tools);
      /* A delegated card's words steer a run on a person's machine, so where Vera Code is on a card written from outside is sent. */
      const runsCards = tenant?.features?.code === true;
      /* What a call changes of Google's: an edit of an existing file is sent, since its readers get it, unless the head knows the access made that file. */
      const edits = [];
      const makes = [];
      const levels = asked.map(({ connector, name, annotations, args } = {}, at) => {
        edits[at] = null;
        makes[at] = false;
        if (!mine.has(connector) || typeof name !== "string") return "never";
        const server = servers.get(connector);
        if (args === undefined) return listedFrom(server, name, annotations ?? {});
        const level = toolLevel(server, name, annotations ?? {}, args);
        const files = googleFiles(server, name, args);
        makes[at] = files.makes;
        if (level !== "write") return level;
        if (runsCards && CARD_WRITES.has(name)) return "send";
        if (files.changes.length === 0) return level;
        edits[at] = files.changes;
        return "send";
      });
      /* Only a tool that would be served is compared: what nobody is offered has nothing to accept. */
      const compared = asked.flatMap((tool, index) => (["never", "unknown"].includes(levels[index]) || typeof tool.digest !== "string" ? [] : [index]));
      if (stateDir !== undefined && compared.length > 0) {
        changedOutside(stateDir, compared.map((index) => asked[index])).forEach((changed, at) => {
          if (changed) levels[compared[at]] = "unknown";
        });
      }
      return { levels, edits, makes };
    },
    /** The connectors of the signed-in person; none while the configuration does not load (nobody can be checked against it). */
    async list(caller, machineId = null) {
      const { tenant } = await current();
      return tenant === null ? { connectors: [] } : machineConnectors(tenant, caller, machineId);
    },
  };
}
