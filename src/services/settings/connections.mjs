// The Connections page's half of the Settings service. What a signed-in person sees of the connectors and browsers that are theirs,
// and the one change they make to them, without holding `settings.read` or `settings.write`.
//
//   GET  /v1/connections          their own connectors (and what changed on them, `toolWatch`), the installation's connectors they sign in to with their own account, their own browsers, and
//                                 the part of the configuration the wizards need to address them (index-aligned with the real one, see `viewOf`)
//   POST /v1/connections/changes  add, edit or remove their own connectors and choose the voices that use each (`planOps`): the service stamps the owner and
//                                 mounts or unmounts the connector on the voices the person may use; the change goes through the same pipeline as any other
//                                 (revision, schema, preflight, commit as the person, apply job, audit) and is judged by what it did to the file (`personal.mjs`)
//   POST /v1/connections/undo     takes back a change they made this way
//   POST /v1/connections/checks/:name the last check of a connector, from the wizards' Check step (`check`)
//   GET  /v1/connections/jobs/:id the apply job of their own change, without the output of its steps
//   GET  /v1/connections/browsers their own browser profiles
//
// Nothing here takes who the person is from a request: the caller comes from the signed identity, and `owner` is written by the service.
import { isDeepStrictEqual } from "node:util";
import { CONNECTOR_KINDS, accountAccess, cannotConnect, canUseVoice, mayConnectSome, normalizeEmail, ownerEmail } from "../../tenant/capabilities.mjs";
import { canReachServer } from "../../tenant/scope.mjs";
import { ChangeError } from "./changes.mjs";
import { checkProblem } from "./connector-checks.mjs";
import { CAPABILITY } from "./fields.mjs";
import { isClientVoice, isMine, isPersonal, ownerOf } from "./personal.mjs";
import { isInstallServer } from "./servers.mjs";

const array = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
const refuse = (message, code = "forbidden", status = 403) => new ChangeError(message, { code, status });

/** An OAuth connector: each person signs in to it with their own account. */
const signsInThemselves = (server) => server?.auth?.kind === "oauth" || server?.auth?.kind === "oauth-user";

/**
 * The operations a person's own change is made of, and the ones the service adds. The person sends what the wizards build (a server appended, an edit of
 * one of theirs, a removal, the credentials' entries) and, to choose who uses one of theirs, `{ op: "set", path: ["mounts", <name>], value: [<voice id>] }`,
 * never a voice operation. The service puts a connector on exactly the voices picked, among the ones the person may use (a voice they may not use
 * keeps what it has); a new one with no pick goes on every voice of theirs that is not a client's; a removed one leaves every voice that has it. A voice
 * that loses a connector loses what it said about it too (its eager tools, its deny and keep lists). Anything else is refused with a sentence.
 * @param {{ config: object, tenant: object }} cur
 * @param {{ ops?: unknown }} request
 * @param {string} email
 * @returns {object[]}
 */
export function planOps(cur, request, email) {
  const wanted = normalizeEmail(email);
  if (!Array.isArray(request.ops) || request.ops.length === 0) throw refuse("a change needs at least one operation", "invalid", 422);
  const servers = structuredClone(array(cur.config?.servers));
  const ops = [];
  const added = [];
  const removed = [];
  /** @type {Map<string, string[]>} the voices the person picked for a connector of theirs */
  const picked = new Map();
  for (const op of request.ops) {
    if (!isObject(op) || !Array.isArray(op.path) || !["set", "unset", "append"].includes(op.op)) throw refuse("this page makes changes to your own connectors and to their keys, and to nothing else");
    const [head, index, ...rest] = op.path;
    if (head === "credentials" && op.path.length === 2 && typeof index === "string") {
      ops.push(op);
    } else if (head === "servers" && op.path.length === 1 && op.op === "append") {
      if (!isObject(op.value) || typeof op.value.name !== "string") throw refuse("a connector has a name", "invalid", 422);
      if (servers.some((server) => server?.name === op.value.name)) throw refuse("there is already a connector with that name: choose another name", "name_taken", 409);
      // The owner is who is signed in, whatever the request says.
      const value = { ...op.value, owner: wanted };
      servers.push(value);
      added.push(value.name);
      ops.push({ ...op, value });
    } else if (head === "mounts" && op.path.length === 2 && typeof index === "string" && op.op === "set") {
      if (!Array.isArray(op.value) || op.value.length === 0 || op.value.some((id) => typeof id !== "string")) throw refuse("a connector of yours is used by at least one of your agents", "no_voice", 422);
      picked.set(index, [...new Set(op.value)]);
    } else if (head === "servers" && Number.isInteger(index) && index < servers.length) {
      if (!isMine(servers[index], wanted)) throw refuse("that connector is not one of yours: only its owner changes it");
      if (op.op === "unset" && rest.length === 0) {
        removed.push(servers[index].name);
        servers.splice(index, 1);
      } else if (rest.length === 0 || rest[0] === "name" || rest[0] === "owner") {
        throw refuse("a connector's name and owner stay as they are");
      }
      ops.push(op);
    } else {
      throw refuse("this page makes changes to your own connectors and to their keys, and to nothing else");
    }
  }
  const voices = array(cur.config?.voices);
  const usable = (voice) => isObject(voice) && canUseVoice(cur.tenant, wanted, voice.id);
  for (const [name, ids] of picked) {
    if (removed.includes(name) || !servers.some((server) => server?.name === name && isMine(server, wanted))) throw refuse("that connector is not one of yours: only its owner chooses who uses it");
    for (const id of ids) if (!voices.some((voice) => usable(voice) && voice.id === id)) throw refuse(`"${id}" is not an agent you may use`);
  }
  for (const name of added) {
    if (picked.has(name)) continue;
    const mine = voices.filter((voice) => usable(voice) && !isClientVoice(voice, servers)).map((voice) => voice.id);
    if (mine.length === 0) throw refuse("none of your agents can carry a connector of your own", "no_voice", 422);
    picked.set(name, mine);
  }
  // One `set` per voice whose list moved, with what it said about a connector it no longer has taken out with it.
  voices.forEach((voice, at) => {
    if (!isObject(voice)) return;
    const before = array(voice.servers);
    let next = before.filter((name) => !removed.includes(name));
    if (usable(voice)) {
      for (const [name, ids] of picked) {
        if (ids.includes(voice.id)) next = next.includes(name) ? next : [...next, name];
        else next = next.filter((mounted) => mounted !== name);
      }
    }
    if (isDeepStrictEqual(next, before)) return;
    ops.push({ op: "set", path: ["voices", at, "servers"], value: next });
    const gone = before.filter((name) => !next.includes(name));
    const eager = array(voice.eager);
    const kept = eager.filter((key) => !gone.some((name) => key === name || (typeof key === "string" && key.endsWith(`_mcp_${name}`))));
    if (kept.length !== eager.length) ops.push({ op: "set", path: ["voices", at, "eager"], value: kept });
    for (const field of ["deny", "keep"]) for (const name of gone) if (isObject(voice[field]) && Object.hasOwn(voice[field], name)) ops.push({ op: "unset", path: ["voices", at, field, name] });
  });
  return ops;
}

/**
 * @param {{
 *   current: () => Promise<{ text: string, tenant: object|null, config: object }>,
 *   can: (tenant: object|null, email: string|null, capability: string) => boolean,
 *   change: Function, undo: Function,
 *   head: () => Promise<string>,
 *   credentials: { list: (tenant: object, config: object) => object[] },
 *   connectorChecks: { read: (names: string[]) => object },
 *   jobs: { get: (id: string) => object|undefined },
 *   browsers: { list: (caller: object, options?: object) => Promise<object> },
 *   record: (caller: object, name: string, body: unknown) => Promise<object>,
 *   audit: { record: (entry: object) => unknown },
 *   history: () => Promise<Array<{ personal?: boolean, author?: { email?: string } }>>,
 * }} options
 */
export function createConnections({ current, can, change, undo, head, toolWatch = () => ({}), outages = () => ({}), toolDigestsUnreadable = () => false, toolUse = () => ({}), credentials, connectorChecks, jobs, browsers, record, audit, history }) {
  const notLoading = () => refuse("the current configuration does not load, so nobody can be checked against it; the operator can undo the last change with `veractl config undo`", "broken", 409);

  /**
   * What the Connections page needs, for the caller: `SettingsState` as the wizards read it, plus who is whose.
   * `config.servers` has the real configuration's length and order (an edit addresses `servers[index]`): the caller's own connectors and the connectors they sign in
   * to are whole, every other shared server is `{ name }` (so a new connector avoids a taken name), and another person's own is `{ name: "" }`.
   */
  async function view(caller) {
    const cur = await current();
    if (cur.tenant === null) throw notLoading();
    const email = normalizeEmail(caller?.email);
    const servers = array(cur.config?.servers);
    const mine = servers.filter((server) => isMine(server, email)).map((server) => server.name);
    const signIns = servers.filter((server) => !ownerOf(server) && !isInstallServer(server) && signsInThemselves(server) && canReachServer(cur.tenant, { email, connectors: caller?.connectors }, server.name)).map((server) => server.name);
    const shown = new Set([...mine, ...signIns]);
    const own = servers.filter((server) => isMine(server, email));
    const refs = new Set(own.flatMap((server) => [server.auth?.ref, server.auth?.clientIdRef, server.auth?.clientSecretRef, ...Object.values(server.transport?.env ?? {})]).filter(Boolean));
    // The voices the person may use: who a connector of theirs is given to is chosen among these, and only these are named back to them.
    const usable = array(cur.config?.voices).filter((voice) => isObject(voice) && canUseVoice(cur.tenant, email, voice.id));
    return {
      revision: await head(),
      config: {
        servers: servers.map((server) => (shown.has(server?.name) ? server : isPersonal(server) ? { name: "" } : { name: server?.name })),
        voices: [],
        roles: [],
        credentials: Object.fromEntries(Object.entries(cur.config?.credentials ?? {}).filter(([ref]) => refs.has(ref))),
      },
      credentials: credentials.list(cur.tenant, cur.config).filter((row) => refs.has(row.ref)).map((row) => ({ ...row, usedBy: row.usedBy.filter((use) => mine.includes(use.replace(/^server /, ""))) })),
      connectorChecks: connectorChecks.read(mine),
      outages: outages(mine),
      // What changed on their own connectors since they last looked (`shared/tool-watch.mjs`).
      toolWatch: toolWatch(mine),
      // How many tools of each of their own connectors Vera's own rounds use; the shared ones are the admin area's to read.
      toolUse: toolUse(cur.tenant, mine),
      ...(mine.length > 0 && toolDigestsUnreadable() ? { toolDigestsUnreadable: true } : {}),
      jobs: [],
      capabilities: Object.values(CAPABILITY).filter((capability) => can(cur.tenant, email, capability)),
      ownServices: [],
      mine,
      signIns,
      voices: usable.map((voice) => ({ id: voice.id, label: voice.label, client: isClientVoice(voice, servers) })),
      mounts: Object.fromEntries(mine.map((name) => [name, usable.filter((voice) => array(voice.servers).includes(name)).map((voice) => voice.id)])),
      may: { supported: mayConnectSome(cur.tenant, email), custom: can(cur.tenant, email, CAPABILITY.addCustom), browser: can(cur.tenant, email, CAPABILITY.addBrowser) },
      // The kinds of their own account this person may not connect, and whether the key of one they may is theirs to set.
      cannotConnect: cannotConnect(cur.tenant, email),
      permissionFrom: ownerEmail(cur.tenant),
      // Whether a kind's permission is theirs, so their own connector of it takes a key with no `credentials.write`.
      ownKeys: CONNECTOR_KINDS.some((kind) => accountAccess(cur.tenant, email, kind) === "open"),
      browsers: await browsers.list(caller, { own: true }),
    };
  }

  /**
   * The last check of a connector, as the connector wizards' Check step records it (the head's own route posts it here). Whoever manages the connector (its owner, or
   * `settings.write` or the capability of its kind for a shared one) records it as `recordConnectorCheck` does. A person who only signs in to a shared connector with their own
   * account runs the same check without being able to manage it: the outcome is theirs, about their own sign-in, so it is accepted and NOT recorded as the connector's last check.
   */
  async function check(caller, name, body) {
    const cur = await current();
    if (cur.tenant === null) throw notLoading();
    const email = normalizeEmail(caller?.email);
    const shared = array(cur.tenant.servers).find((server) => server.name === name && !isPersonal(server) && !isInstallServer(server));
    const manages = [CAPABILITY.write, CAPABILITY.addSupported, CAPABILITY.addCustom].some((capability) => email !== "" && can(cur.tenant, email, capability));
    if (shared !== undefined && !manages && signsInThemselves(shared) && canReachServer(cur.tenant, { email, connectors: caller?.connectors }, name)) {
      const why = checkProblem(body);
      if (why) throw refuse(why, "invalid", 422);
      return { ok: true, recorded: false };
    }
    return record(caller, name, body);
  }

  /**
   * Who may use the change and the undo at all, asked before anything is written (a change first commits the hand edits of the tenant's folder): a person who may connect
   * an account or add a connector, or who has one of their own, or who made a change of this kind. Anyone else is told what they lack, and it is audited.
   */
  async function gate(caller, action) {
    const cur = await current();
    if (cur.tenant === null) throw notLoading();
    const email = normalizeEmail(caller?.email);
    const adds = email !== "" && (mayConnectSome(cur.tenant, email) || [CAPABILITY.addSupported, CAPABILITY.addCustom].some((capability) => can(cur.tenant, email, capability)));
    if (adds || array(cur.config?.servers).some((server) => isMine(server, email)) || (email !== "" && (await history()).some((entry) => entry.personal && normalizeEmail(entry.author?.email) === email))) return;
    audit.record({ actor: caller, action, outcome: "denied", detail: { capability: CAPABILITY.addSupported } });
    throw refuse(`this account does not hold ${CAPABILITY.addSupported}`);
  }

  /** A person's own change (`planOps`, then the usual pipeline, judged as theirs). */
  async function changeOwn(caller, request) {
    await gate(caller, "connection.change");
    return change(caller, request, { personal: { action: "connection.change", plan: (cur, asked) => planOps(cur, asked, caller.email) } });
  }

  /** Takes back a change the caller made as their own. */
  async function undoOwn(caller, request) {
    await gate(caller, "connection.undo");
    return undo(caller, request ?? {}, { personal: true });
  }

  /** The apply job of a change the caller made, with what a person needs to follow it and no output of the steps. */
  async function job(caller, id) {
    const found = jobs.get(id);
    if (!found || !caller?.email || normalizeEmail(found.actor?.email) !== normalizeEmail(caller.email)) throw refuse("there is no such job", "not_found", 404);
    const { status, message, summary, restart, steps = [] } = found;
    return { id: found.id, status, message, summary, restart, steps: steps.map(({ label, status: stepStatus }) => ({ label, status: stepStatus })) };
  }

  return { view, change: changeOwn, undo: undoOwn, check, job, browsers: (caller) => browsers.list(caller, { own: true }) };
}
