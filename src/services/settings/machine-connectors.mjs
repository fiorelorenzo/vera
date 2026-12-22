// Which of the installation's connectors a connected machine of a person receives. The head's relay
// (`apps/librechat/api/server/routes/machinesRemote.js`, `/connectors`) asks this for the signed identity of the machine's person and
// answers from it, on every call, so a connector taken away or a role changed takes effect at once.
//
//   GET /v1/machine/connectors?machineId=   { connectors: [{ name, voices: [{ id, label, client, deny, keep }] }] }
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
  const voices = array(tenant?.voices).filter((voice) => voice?.id && canUseVoice(tenant, email, voice.id));
  const connectors = [];
  for (const server of array(tenant?.servers)) {
    if (!server?.name || isOwnService(server) || isMemoryServer(server) || !canReachServer(tenant, { email }, server.name) || !onMachine(server, email, machineId)) continue;
    const mounting = voices
      .filter((voice) => array(voice.servers).includes(server.name))
      .map((voice) => ({
        id: voice.id,
        label: labelOf(voice.label, voice.id),
        client: clientOfVoice(tenant, voice.id),
        deny: array(voice.deny?.[server.name]),
        keep: Array.isArray(voice.keep?.[server.name]) ? voice.keep[server.name] : null,
      }));
    // A connector the file gives a scope reaches its machines even when no voice of the tenant mounts it: every tool, under the person's own.
    // One mounted only on voices this person cannot use does not: those voices' limits would be passed over.
    const unmounted = !array(tenant?.voices).some((voice) => array(voice?.servers).includes(server.name));
    if (unmounted && server.machines !== undefined) mounting.push({ id: "machine", label: "Machine", client: null, deny: [], keep: null });
    if (mounting.length > 0) connectors.push({ name: server.name, voices: mounting });
  }
  return { connectors };
}

/**
 * @param {{ current: () => Promise<{ tenant: object | null }> }} options
 */
export function createMachineConnectors({ current }) {
  return {
    /** The connectors of the signed-in person; none while the configuration does not load (nobody can be checked against it). */
    async list(caller, machineId = null) {
      const { tenant } = await current();
      return tenant === null ? { connectors: [] } : machineConnectors(tenant, caller, machineId);
    },
  };
}
