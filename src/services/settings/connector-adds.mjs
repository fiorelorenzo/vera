// Who may ADD a connector, as against who may change the configuration. Adding is the one change a role can be given on its own
// (`connectors.add_supported`, `connectors.add_custom`), so a person who cannot edit a voice or an existing connector can still bring a new one in.
//
// What counts as the addition of a connector, read from the change (the configuration before and after), never from what the request says it is:
//
//   - a server entry whose name the configuration did not have, appended after the ones it had (`servers[i]`, everything inside it);
//   - that server's name added to a voice that already existed: its mount (`voices[j].servers[k]`), its place in the eager list
//     (`voices[j].eager[k]`) and its narrowing (`voices[j].deny.<name>`, `voices[j].keep.<name>`).
//
// Those paths are judged by the capability of the kind of the server (below) and not by `settings.write`. Anything else the change touches (another
// voice field, an existing connector, a role) keeps the capability it always had, so an addition cannot carry an edit with it. A key for the connector is
// still `credentials.write`, as it was.
//
// Which kind a server is: the catalog says. `catalog.match(server)` answers a truthy value only when the server is exactly what a catalog entry
// produces (same address, same sign-in, same classification), so a custom address cannot pass for a supported one by carrying its name. A
// server it does not recognise is custom. Until the catalog exists nothing is recognised, every addition is custom, and `settings.write` holds both.
import { CAPABILITY } from "./fields.mjs";

/** What stands in for the catalog until a catalog is given: it recognises nothing. */
export const NO_CATALOG = Object.freeze({ match: () => null });

/** The capability an addition of a `kind` ("supported" or "custom") needs. */
export const capabilityOfKind = (kind) => (kind === "supported" ? CAPABILITY.addSupported : CAPABILITY.addCustom);

/**
 * Whether `email` may add a connector of `kind` ("supported" or "custom"). The point the catalog wizard calls to decide which door it draws: the
 * catalog's cards need `supported`, the "another service, by address" card needs `custom`. `can` is the capability check of the service.
 * @param {{ tenant: object|null, can: (tenant: object|null, email: string|null, capability: string) => boolean, email: string|null, kind: "supported"|"custom" }} input
 */
export function mayAddConnector({ tenant, can, email, kind }) {
  if (!email) return false;
  return can(tenant, email, capabilityOfKind(kind));
}

const array = (value) => (Array.isArray(value) ? value : []);
const isObject = (value) => value !== null && typeof value === "object" && !Array.isArray(value);

/**
 * The connectors `after` adds to `before` (both parsed configurations).
 * @param {object} before
 * @param {object} after
 * @param {{ match: (server: object) => unknown }} [catalog]
 * @returns {{ servers: Array<{ index: number, name: string, kind: "supported"|"custom" }>, byIndex: Map<number, "supported"|"custom">, byName: Map<string, "supported"|"custom">, voices: object[] }}
 */
export function additionsOf(before, after, catalog = NO_CATALOG) {
  const was = array(before?.servers);
  const known = new Set(was.map((server) => server?.name));
  const servers = [];
  array(after?.servers).forEach((server, index) => {
    if (index < was.length || !isObject(server) || typeof server.name !== "string" || known.has(server.name)) return;
    servers.push({ index, name: server.name, kind: catalog.match(server) ? "supported" : "custom" });
  });
  return { servers, byIndex: new Map(servers.map((entry) => [entry.index, entry.kind])), byName: new Map(servers.map((entry) => [entry.name, entry.kind])), voices: array(before?.voices) };
}

/** The names a changed voice path adds, when the path only adds names (a name appended to the list, a key that was not there); else null. */
function addedNames(path, prior, voice) {
  const field = path[2];
  if (field !== "servers" && field !== "eager" && field !== "deny" && field !== "keep") return null;
  const was = prior[field];
  const now = voice[field];
  if (path.length === 3) {
    // The whole field is new: a voice that had no `eager`, `deny` or `keep` written.
    if (was !== undefined) return null;
    if (field === "servers" || field === "eager") return Array.isArray(now) ? now : null;
    return isObject(now) ? Object.keys(now) : null;
  }
  if (field === "servers" || field === "eager") {
    // One name appended after the ones the voice had, nothing re-ordered or replaced.
    return path.length === 4 && typeof path[3] === "number" && path[3] >= array(was).length ? [array(now)[path[3]]] : null;
  }
  return typeof path[3] === "string" && !(isObject(was) && Object.hasOwn(was, path[3])) ? [path[3]] : null;
}

/**
 * The capabilities a changed `path` needs when it is part of an addition, else null (the path keeps its usual capability). `after` is the parsed
 * configuration the change leaves. A path that adds only the names of added connectors is judged by their kinds; one that adds anything else is not an addition.
 * @returns {string[]|null}
 */
export function additionCapabilities(path, additions, after) {
  if (additions.servers.length === 0) return null;
  if (path[0] === "servers" && typeof path[1] === "number") {
    // What the connector may be opened to outside Vera is the administrator's setting, not a part of adding it.
    if (path[2] === "outside") return null;
    const kind = additions.byIndex.get(path[1]);
    return kind === undefined ? null : [capabilityOfKind(kind)];
  }
  if (path[0] !== "voices" || typeof path[1] !== "number") return null;
  const voice = array(after?.voices)[path[1]];
  const prior = additions.voices[path[1]];
  if (!isObject(voice) || !isObject(prior) || prior.id !== voice.id) return null;
  const names = addedNames(path, prior, voice);
  if (names === null || names.length === 0) return null;
  const kinds = names.map((name) => additions.byName.get(name));
  return kinds.every((kind) => kind !== undefined) ? [...new Set(kinds.map(capabilityOfKind))] : null;
}
