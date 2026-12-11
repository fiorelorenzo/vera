// LOR-932: the half of "who owns a browser profile and which voices use it" that is a change to the tenant file. A profile's browser mount
// (`browser-<profile>`, a server whose `--browserUrl` names the profile's debugging port) carries its `owner`, and the voices that use it
// are the voices whose `servers` list names the mount (`docs/servers/browser-container.md`, "tenant.yaml"). This file turns "this
// profile is now Alice's, and these voices use it" into the operations of one change on `tenant.yaml`; `browsers.mjs` decides who may ask and makes the change
// through the Settings service's own validated, audited, committed path (`settings.change`, `internal`).
//
// A profile made in Settings has no mount until a voice is given it: the mount is generated here, in the shape of the tenant's other browser mounts (the first one is
// the template; without one, the container browsers' documented shape), and it goes again when the last voice lets go of the profile. A profile of the tenant
// file (the operator's) keeps its mount whatever the voices are: only its owner and its voices change.
import { isDeepStrictEqual } from "node:util";
import { normalizeEmail } from "@assistant/core/capabilities.mjs";
import { isBrowserMount } from "../browser-guard/gated-tools.mjs";

const array = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/** The name of the mount generated for a profile. */
export const mountNameOf = (profile) => `browser-${profile}`;
/** The credential that carries a generated mount's bearer: `CONN_` names are the ones Settings may write (`changes.mjs`, `NEW_REF`). */
export const tokenRefOf = (profile) => `CONN_BROWSER_${profile.toUpperCase().replace(/-/g, "_")}_TOKEN`;
/** Whether `ref` is named the way `tokenRefOf` names a generated mount's bearer. */
export const isBearerRef = (ref) => /^CONN_BROWSER_[A-Z0-9_]+_TOKEN$/.test(String(ref));
/** The file of that credential. */
export const tokenFileOf = (profile) => `conn-browser-${profile}.token`;

/** The first stdio browser mount of the configuration that names a debugging address: what a generated mount looks like. */
function templateOf(config) {
  return array(config?.servers).find((server) => isObject(server) && isBrowserMount(server.name) && server.transport?.kind === "stdio" && array(server.transport.args).map(String).includes("--browserUrl")) ?? null;
}

/** What a mount for `profile` is: the template's shape with the profile's own name, owner, address, identity and bearer; with no template, the container browsers' documented shape. */
export function mountFor({ config, profile, owner, cdpUrl, withToken }) {
  const template = templateOf(config);
  let server;
  if (template) {
    server = structuredClone(template);
    delete server.title;
    const args = array(server.transport.args).map(String);
    args[args.indexOf("--browserUrl") + 1] = cdpUrl;
    server.transport.args = args;
    const bearer = server.transport.env?.BROWSER_TOKEN !== undefined;
    delete server.transport.env;
    if (bearer || withToken) server.transport.env = { BROWSER_TOKEN: tokenRefOf(profile) };
  } else {
    server = {
      transport: { kind: "stdio", command: "node", args: ["/app/browser-guard/mcp-shim.mjs", "--", "node", "/app/browser-guard/mcp-http-client.mjs", "--browserUrl", cdpUrl], env: { BROWSER_TOKEN: tokenRefOf(profile) } },
      auth: { kind: "none" },
      chatMenu: false,
      timeout: 120000,
    };
  }
  return { ...server, name: mountNameOf(profile), owner, identity: profile };
}

/** Whether a mount needs a bearer: its environment names one. */
export const needsToken = (server) => server?.transport?.env?.BROWSER_TOKEN !== undefined;

/**
 * The operations of one change.
 * @param {{
 *   config: object, profile: string, cdpUrl: string, made: boolean,
 *   mount: string|null, owner: string, voices: string[]|null, mayTouch: (voiceId: string) => boolean,
 *   token: string|null,
 * }} input `mount` is the name of the mount that drives the profile now (null: none), `owner` the owner the profile has afterwards (the current one when it does not change), `voices` the voices that should use it
 *   (null: unchanged), `mayTouch` which voices the caller may add it to or take it from (a voice they may not touch keeps what it has), `token` the bearer a new mount needs.
 * @returns {{ ops: object[], credentials: Array<{ref: string, action: string, value?: string}>, problem: { code: string, message: string } | null, mount: string|null, voices: string[] }}
 *   `mount` and `voices` are what the profile has afterwards.
 */
export function planProfile({ config, profile, cdpUrl, made, mount, owner, voices, mayTouch, token }) {
  const servers = array(config?.servers);
  const list = array(config?.voices);
  const ops = [];
  const credentials = [];
  const none = (code, message) => ({ ops: [], credentials: [], problem: { code, message }, mount, voices: [] });
  const usedBy = (name) => list.filter((voice) => isObject(voice) && array(voice.servers).includes(name)).map((voice) => String(voice.id));
  const current = mount ? usedBy(mount) : [];

  let target = voices === null ? current : [...new Set(voices)];
  if (voices !== null) {
    const known = new Set(list.map((voice) => voice?.id));
    for (const id of target) {
      if (!known.has(id)) return none("invalid", `"${id}" is not a voice of this installation`);
      if (!mayTouch(id) && !current.includes(id)) return none("forbidden", `"${id}" is not a voice you may use`);
    }
    // A voice the caller may not touch keeps the profile if it has it.
    target = [...new Set([...target.filter((id) => mayTouch(id)), ...current.filter((id) => !mayTouch(id))])];
  }

  let name = mount;
  const at = mount ? servers.findIndex((server) => server?.name === mount) : -1;
  // A browser mount no voice uses does not load, so an operator's profile always keeps at least one: the operator's mount is theirs to remove.
  if (at >= 0 && !made && voices !== null && target.length === 0) return none("no_voice", "this profile is part of the installation's own configuration and stays used by at least one voice; the operator removes its mount");
  const dropMount = made && at >= 0 && voices !== null && target.length === 0;
  if (at >= 0) {
    if (!dropMount && normalizeEmail(servers[at].owner) !== owner) ops.push({ op: "set", path: ["servers", at, "owner"], value: owner });
    if (dropMount) {
      ops.push({ op: "unset", path: ["servers", at] });
      const ref = servers[at].transport?.env?.BROWSER_TOKEN;
      if (ref === tokenRefOf(profile) && config.credentials?.[ref] !== undefined) {
        ops.push({ op: "unset", path: ["credentials", ref] });
        credentials.push({ ref, action: "remove" });
      }
      name = null;
    }
  } else if (target.length > 0) {
    const created = mountFor({ config, profile, owner, cdpUrl, withToken: token !== null });
    if (servers.some((server) => server?.name === created.name)) return none("name_taken", `a server named ${created.name} exists and does not drive this profile`);
    if (needsToken(created)) {
      if (token === null) return none("token_unavailable", "this installation cannot derive the profile's bearer from here, so the operator runs `assistant browser token` and adds the mount");
      if (config.credentials?.[tokenRefOf(profile)] === undefined) {
        ops.push({ op: "set", path: ["credentials", tokenRefOf(profile)], value: tokenFileOf(profile) });
        credentials.push({ ref: tokenRefOf(profile), action: "set", value: token });
      }
    }
    ops.push({ op: "append", path: ["servers"], value: created });
    name = created.name;
  }

  list.forEach((voice, index) => {
    if (!isObject(voice)) return;
    const before = array(voice.servers);
    let next = before;
    const wants = target.includes(voice.id);
    if (name !== null && wants) next = before.includes(name) ? before : [...before, name];
    else if (mount !== null) next = before.filter((each) => each !== mount);
    if (isDeepStrictEqual(next, before)) return;
    ops.push({ op: "set", path: ["voices", index, "servers"], value: next });
    const gone = before.filter((each) => !next.includes(each));
    const eager = array(voice.eager);
    const kept = eager.filter((key) => !gone.some((each) => key === each || (typeof key === "string" && key.endsWith(`_mcp_${each}`))));
    if (kept.length !== eager.length) ops.push({ op: "set", path: ["voices", index, "eager"], value: kept });
    for (const field of ["deny", "keep"]) for (const each of gone) if (isObject(voice[field]) && Object.hasOwn(voice[field], each)) ops.push({ op: "unset", path: ["voices", index, field, each] });
  });
  return { ops, credentials, problem: null, mount: name, voices: name === null ? [] : list.map((voice) => String(voice?.id)).filter((id) => target.includes(id)) };
}
